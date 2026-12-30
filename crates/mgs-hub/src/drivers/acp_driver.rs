//! ACP (Agent Client Protocol) JSON-RPC 2.0 stdio driver for built-in AGY ACP
//! and user-configured Custom ACP agents, including persistent warm-worker connections.
//!
//! Mirrors `src/hub/drivers/acp_driver.ts`.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use mgs_core::elicitation::{
    format_elicitation_answer_prompt, format_elicitation_answer_summary, parse_recommended_label,
    parse_safe_http_url,
};
use mgs_core::fs::is_process_alive;
use mgs_core::process_tree::is_process_group_alive;
use mgs_core::shell::which_in_path;
use mgs_core::validate::{sanitize_harness_session_title, sanitize_output};
use mgs_protocol::{
    AgentAction, ApprovalKind, CompactionMode, DriverCapabilities, DriverOsSandboxMode,
    ElicitationAction, ElicitationField, ElicitationFieldKind, ElicitationMode, ElicitationOption,
    ElicitationSource, HarnessId, MAX_ATTACHMENT_BYTES, MangosteenError, MangosteenErrorCode,
    MangosteenResult, McpTransportType, ModelTarget, REASONING_EFFORTS, ReasoningEffort,
    ReplySegmentTracker, ResolvedMcpServer, RunTokenUsage, RunToolCategory, RunTraceEventPayload,
    SteerMode,
};
use regex::Regex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, watch};

use crate::drivers::acp_profiles::{
    AcpConfigSelection, AcpHarnessProfile, reasoning_effort_as_str,
};
use crate::drivers::jsonrpc_process::LineFramer;
use crate::drivers::types::{
    BoxGracefulInterruptFn, BoxSteerFn, CancelElicitationHandler, CapturedGeneratedMedia,
    ContextUsageUpdate, CustomAcpAgentConfig, CustomAcpAgentLookup, DeltaChannel,
    DiscoveredAcpModel, DiscoveredModel, DriverApprovalProtocol, DriverApprovalRequest,
    DriverAttachOptions, DriverAuthoritativeTotals, DriverElicitationRequest,
    DriverElicitationResolveSource, DriverInputAttachment, DriverResolveContext, DriverRunResult,
    DriverSpawn, EffectiveModelUpdate, FallbackNativeSlashBuilder, FallbackPromptBuilder,
    GeneratedMediaOrigin, HarnessRunDriver, HarnessSlashCommand, HarnessSlashCommandSource,
    NativeSlashPromptPayload, RunApprovalHandler, RunDriverId, RunDriverSession,
    RunElicitationHandler, RunExecutionPhase, RunPermissionPolicy, SteerInput, SteerRejectReason,
    SteerResult, WarmPoolProtocol, clamp_effort_to_model, compute_mcp_servers_signature,
    is_session_expired_rpc_error, now_ms, parse_custom_acp_model_id,
};
use crate::stream_adapters::{
    PartialTraceEvent, classify_tool_name, extract_touched_files, format_tool_input_bounded,
    format_tool_output_bounded, format_trace_text_bounded, summarize_tool_input, to_safe_count,
};

const AGY_ASK_QUESTION_DEBOUNCE_MS: u64 = 200;

pub const ACP_CAPABILITIES: DriverCapabilities = DriverCapabilities {
    steer_mode: SteerMode::CancelAndContinue,
    token_streaming: true,
    native_resume: true,
    os_sandbox: Some(DriverOsSandboxMode::None),
};

fn runtime_client_version() -> &'static str {
    option_env!("MANGOSTEEN_BUILD_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

fn current_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

// ============================================================================
// Public Session Options & Handle Types
// ============================================================================

pub type OnActivityFn = Arc<dyn Fn() + Send + Sync>;
pub type OnPhaseFn = Arc<dyn Fn(RunExecutionPhase) + Send + Sync>;
pub type OnProtocolSetupMsFn = Arc<dyn Fn(u64) + Send + Sync>;
pub type OnStringFn = Arc<dyn Fn(&str) + Send + Sync>;
pub type OnEffectiveModelFn = Arc<dyn Fn(EffectiveModelUpdate) + Send + Sync>;
pub type OnAvailableCommandsFn = Arc<dyn Fn(Vec<HarnessSlashCommand>) + Send + Sync>;
pub type OnDiscoveredModelsFn = Arc<dyn Fn(Vec<DiscoveredAcpModel>) + Send + Sync>;
pub type OnDeltaFn = Arc<dyn Fn(DeltaChannel, &str) + Send + Sync>;
pub type OnTraceEventFn = Arc<dyn Fn(PartialTraceEvent) + Send + Sync>;
pub type OnContextUsageFn = Arc<dyn Fn(ContextUsageUpdate) + Send + Sync>;
pub type OnUsageFn = Arc<dyn Fn(RunTokenUsage, Option<u64>) + Send + Sync>;
pub type OnGeneratedMediaFn = Arc<dyn Fn(CapturedGeneratedMedia) + Send + Sync>;

pub struct AcpSessionOptions {
    pub cwd: String,
    pub prompt: String,
    pub developer_instructions: Option<String>,
    pub prompt_without_role_prefix: Option<String>,
    pub fallback_fresh_prompt: Option<FallbackPromptBuilder>,
    pub native_slash_prompt: Option<NativeSlashPromptPayload>,
    pub fallback_native_slash_prompt: Option<FallbackNativeSlashBuilder>,
    pub input_attachments: Vec<DriverInputAttachment>,
    pub fallback_input_attachments: Vec<DriverInputAttachment>,
    pub extra_dirs: Vec<String>,
    pub mcp_servers: Vec<ResolvedMcpServer>,
    pub mcp_signature: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<ReasoningEffort>,
    pub resumed_session_id: Option<String>,
    pub permission_policy: RunPermissionPolicy,
    pub os_sandbox_active: bool,
    pub model_info: Option<DiscoveredModel>,
    pub collect_session_title: bool,
    pub custom_acp_lookup: Option<CustomAcpAgentLookup>,

    pub on_activity: Option<OnActivityFn>,
    pub on_phase: Option<OnPhaseFn>,
    pub on_protocol_setup_ms: Option<OnProtocolSetupMsFn>,
    pub on_session_id: Option<OnStringFn>,
    pub on_session_title: Option<OnStringFn>,
    pub on_effective_model: Option<OnEffectiveModelFn>,
    pub on_available_commands: Option<OnAvailableCommandsFn>,
    pub on_discovered_models: Option<OnDiscoveredModelsFn>,
    pub on_delta: Option<OnDeltaFn>,
    pub on_trace_event: Option<OnTraceEventFn>,
    pub on_context_usage: Option<OnContextUsageFn>,
    pub on_usage: Option<OnUsageFn>,
    pub on_reply_text: Option<OnStringFn>,
    pub on_replace_reply_text: Option<OnStringFn>,
    pub on_generated_media: Option<OnGeneratedMediaFn>,
    pub on_display_text: Option<OnStringFn>,
    pub on_warning: Option<OnStringFn>,
    pub on_approval_request: RunApprovalHandler,
    pub on_elicitation_request: Option<RunElicitationHandler>,
    pub on_cancel_elicitation: Option<CancelElicitationHandler>,
}

pub struct AcpHandle {
    pub done: Pin<Box<dyn Future<Output = DriverRunResult> + Send>>,
    cancel_fn: Arc<dyn Fn() + Send + Sync>,
    graceful_interrupt_fn: BoxGracefulInterruptFn,
    steer_fn: BoxSteerFn,
}

impl AcpHandle {
    pub fn cancel(&self) {
        (self.cancel_fn)();
    }

    pub async fn graceful_interrupt(
        &self,
        grace_ms: Option<u64>,
        on_before_interrupt: Option<Arc<dyn Fn() + Send + Sync>>,
        on_before_hard_cancel: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> bool {
        (self.graceful_interrupt_fn)(grace_ms, on_before_interrupt, on_before_hard_cancel).await
    }

    pub async fn steer(&self, input: SteerInput) -> SteerResult {
        (self.steer_fn)(input).await
    }
}

/// Alias for persistent L1 ACP connections managed by the warm worker pool.
pub type AcpPersistentWorker = AcpClientConnection;

// ============================================================================
// Pure Protocol & Parsing Helpers (exact parity with `acp_driver.ts`)
// ============================================================================

fn extract_acp_parent_call_id(update: &Map<String, Value>) -> Option<String> {
    let meta = update.get("_meta").and_then(Value::as_object);
    let raw = update
        .get("parentToolCallId")
        .or_else(|| update.get("parent_tool_call_id"))
        .or_else(|| update.get("parentCallId"))
        .or_else(|| update.get("parent_call_id"))
        .or_else(|| meta.and_then(|m| m.get("parentToolCallId")))
        .or_else(|| meta.and_then(|m| m.get("parentCallId")));
    raw.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn agy_ask_question_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^(?:run\s+)?ask_question$").unwrap())
}

fn is_agy_ask_question_tool(raw_name: Option<&str>, title: &str) -> bool {
    let re = agy_ask_question_name_re();
    let n = raw_name.unwrap_or("").trim();
    let t = title.trim();
    re.is_match(n) || re.is_match(t)
}

/// Parses AGY `ask_question` tool input (`{ questions: [{ question, options, is_multi_select }] }`)
/// into standard `Vec<ElicitationField>`, extracting `(Recommended)` markers and adding inline custom answer fields.
pub fn parse_agy_ask_question_fields(raw_input: &Value) -> Option<Vec<ElicitationField>> {
    let rec = raw_input.as_object()?;
    let owned_parsed: Value;
    let raw_questions = match rec.get("questions")? {
        Value::String(s) => {
            owned_parsed = serde_json::from_str(s).ok()?;
            owned_parsed.as_array()?
        }
        Value::Array(arr) => arr,
        _ => return None,
    };
    if raw_questions.is_empty() {
        return None;
    }

    let mut fields = Vec::new();
    for item in raw_questions {
        let Some(q_rec) = item.as_object() else {
            continue;
        };
        let question_text = q_rec
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if question_text.is_empty() {
            continue;
        }
        let header = q_rec
            .get("header")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let is_multi = q_rec.get("is_multi_select") == Some(&Value::Bool(true))
            || q_rec.get("isMultiSelect") == Some(&Value::Bool(true));
        let key = format!("q_{}", fields.len() + 1);
        let custom_field_key = format!("{key}_custom");
        let raw_opts = q_rec
            .get("options")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        let mut options = Vec::new();
        for raw_opt in raw_opts {
            if let Some(s) = raw_opt.as_str() {
                if !s.trim().is_empty() {
                    let parsed = parse_recommended_label(s);
                    options.push(ElicitationOption {
                        value: s.to_string(),
                        label: if parsed.label.is_empty() {
                            s.trim().to_string()
                        } else {
                            parsed.label
                        },
                        description: None,
                        recommended: parsed.recommended.then_some(true),
                    });
                }
            } else if let Some(o_rec) = raw_opt.as_object() {
                let raw_val = o_rec
                    .get("value")
                    .and_then(Value::as_str)
                    .or_else(|| o_rec.get("label").and_then(Value::as_str))
                    .unwrap_or("");
                if raw_val.trim().is_empty() {
                    continue;
                }
                let raw_label = o_rec
                    .get("label")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(raw_val);
                let parsed = parse_recommended_label(raw_label);
                let description = o_rec
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                options.push(ElicitationOption {
                    value: raw_val.to_string(),
                    label: if parsed.label.is_empty() {
                        raw_val.trim().to_string()
                    } else {
                        parsed.label
                    },
                    description,
                    recommended: parsed.recommended.then_some(true),
                });
            }
        }

        if !options.is_empty() {
            fields.push(ElicitationField {
                key,
                kind: if is_multi {
                    ElicitationFieldKind::MultiSelect
                } else {
                    ElicitationFieldKind::SingleSelect
                },
                header,
                title: question_text.to_string(),
                description: None,
                required: true,
                options: Some(options),
                default_value: None,
                custom_field_key: Some(custom_field_key),
                custom_placeholder: Some("输入其他自定义回答…".to_string()),
                custom_replaces_selection: Some(true),
                secret: None,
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
                key,
                kind: ElicitationFieldKind::Text,
                header,
                title: question_text.to_string(),
                description: None,
                required: true,
                options: None,
                default_value: None,
                custom_field_key: None,
                custom_placeholder: None,
                custom_replaces_selection: None,
                secret: None,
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
    }

    (!fields.is_empty()).then_some(fields)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ToolPermissionClass {
    Write,
    Execute,
    Other,
}

fn write_title_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^(?:write|edit|patch|apply_patch|multiedit|delete|rm|mv|move|notebookedit)\b")
            .unwrap()
    })
}

fn execute_title_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(?:bash|shell|exec|execute|run|terminal|command)\b").unwrap())
}

fn classify_permission(tool_kind: &str, title: &str) -> ToolPermissionClass {
    let k = tool_kind.trim().to_ascii_lowercase();
    if matches!(k.as_str(), "edit" | "delete" | "write" | "move") {
        return ToolPermissionClass::Write;
    }
    if k == "execute" {
        return ToolPermissionClass::Execute;
    }
    let t = title.trim().to_ascii_lowercase();
    if write_title_re().is_match(&t) {
        return ToolPermissionClass::Write;
    }
    if execute_title_re().is_match(&t) {
        return ToolPermissionClass::Execute;
    }
    ToolPermissionClass::Other
}

fn extract_command_from_raw_input(raw_input: Option<&Value>) -> Option<String> {
    let val = raw_input?;
    if let Some(s) = val.as_str() {
        let t = s.trim();
        return (!t.is_empty()).then(|| t.to_string());
    }
    let rec = val.as_object()?;
    for key in ["command", "cmd", "CommandLine", "script"] {
        let Some(v) = rec.get(key) else {
            continue;
        };
        if let Some(s) = v.as_str() {
            let t = s.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        } else if let Some(arr) = v.as_array()
            && arr.iter().all(Value::is_string)
        {
            let joined = arr
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" ");
            let t = joined.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

fn to_approval_kind(perm_class: ToolPermissionClass) -> ApprovalKind {
    match perm_class {
        ToolPermissionClass::Write => ApprovalKind::FileWrite,
        ToolPermissionClass::Execute => ApprovalKind::Command,
        ToolPermissionClass::Other => ApprovalKind::Other,
    }
}

const ACP_WRITE_AUTO_MODES: &[&str] = &[
    "yolo",
    "bypassPermissions",
    "bypass-permissions",
    "acceptEdits",
    "accept-edits",
    "build",
    "full-auto",
    "auto-edit",
];

fn is_restricted_acp_policy(policy: RunPermissionPolicy) -> bool {
    matches!(
        policy,
        RunPermissionPolicy::Plan | RunPermissionPolicy::ActiveReview
    )
}

/// Returns ordered candidate native ACP session modes for the given permission policy.
pub fn resolve_acp_native_mode_candidates(
    policy: RunPermissionPolicy,
    _os_sandbox_active: bool,
) -> Vec<&'static str> {
    if is_restricted_acp_policy(policy) {
        vec!["plan", "readOnly", "read-only", "ask", "default"]
    } else {
        vec![
            "yolo",
            "bypassPermissions",
            "build",
            "acceptEdits",
            "accept-edits",
        ]
    }
}

fn extract_acp_content_text(content: Option<&Value>) -> String {
    let Some(val) = content else {
        return String::new();
    };
    match val {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(|item| extract_acp_content_text(Some(item)))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(rec) => {
            if rec.get("type").and_then(Value::as_str) == Some("diff") {
                let file_path = rec.get("path").and_then(Value::as_str).unwrap_or("");
                let old_text = rec.get("oldText").and_then(Value::as_str).unwrap_or("");
                let new_text = rec.get("newText").and_then(Value::as_str).unwrap_or("");
                let header = if !file_path.is_empty() {
                    format!("--- a/{file_path}\n+++ b/{file_path}\n")
                } else {
                    String::new()
                };
                if !old_text.is_empty() && !new_text.is_empty() {
                    let old_lines = old_text
                        .split('\n')
                        .map(|l| format!("- {l}"))
                        .collect::<Vec<_>>()
                        .join("\n");
                    let new_lines = new_text
                        .split('\n')
                        .map(|l| format!("+ {l}"))
                        .collect::<Vec<_>>()
                        .join("\n");
                    return format!("{header}{old_lines}\n{new_lines}");
                }
                if !new_text.is_empty() {
                    return format!("{header}{new_text}");
                }
                if !old_text.is_empty() {
                    let old_lines = old_text
                        .split('\n')
                        .map(|l| format!("- {l}"))
                        .collect::<Vec<_>>()
                        .join("\n");
                    return format!("{header}{old_lines}");
                }
            }
            if rec.get("type").and_then(Value::as_str) == Some("text")
                && let Some(t) = rec.get("text").and_then(Value::as_str)
            {
                return t.to_string();
            }
            if rec.get("type").and_then(Value::as_str) == Some("content")
                && let Some(inner) = rec.get("content")
            {
                return extract_acp_content_text(Some(inner));
            }
            if let Some(t) = rec.get("text").and_then(Value::as_str) {
                return t.to_string();
            }
            if let Some(t) = rec.get("newText").and_then(Value::as_str) {
                return t.to_string();
            }
            String::new()
        }
        _ => String::new(),
    }
}

struct ExtractedContentImage {
    base64_data: String,
    mime_type: Option<String>,
}

fn extract_acp_content_images(content: Option<&Value>) -> Vec<ExtractedContentImage> {
    let Some(val) = content else {
        return Vec::new();
    };
    match val {
        Value::Array(arr) => arr
            .iter()
            .flat_map(|item| extract_acp_content_images(Some(item)))
            .collect(),
        Value::Object(rec) => {
            if rec.get("type").and_then(Value::as_str) == Some("image")
                && let Some(data) = rec.get("data").and_then(Value::as_str)
                && !data.trim().is_empty()
            {
                let mime_type = rec
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                return vec![ExtractedContentImage {
                    base64_data: data.trim().to_string(),
                    mime_type,
                }];
            }
            if rec.get("type").and_then(Value::as_str) == Some("content")
                && let Some(inner) = rec.get("content")
            {
                return extract_acp_content_images(Some(inner));
            }
            Vec::new()
        }
        _ => Vec::new(),
    }
}

fn parse_acp_command_exit_code(raw_output: Option<&Value>) -> Option<i32> {
    static EXIT_CODE_RE: OnceLock<Regex> = OnceLock::new();
    let val = raw_output?;
    let text: &str = match val {
        Value::String(s) => s.as_str(),
        Value::Object(rec) => {
            if let Some(n) = rec.get("exitCode").and_then(Value::as_f64)
                && n.is_finite()
            {
                return Some(n.floor() as i32);
            }
            if let Some(n) = rec.get("exit_code").and_then(Value::as_f64)
                && n.is_finite()
            {
                return Some(n.floor() as i32);
            }
            if let Some(s) = rec.get("output").and_then(Value::as_str) {
                s
            } else {
                rec.get("content")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
            }
        }
        _ => "",
    };
    if text.is_empty() {
        return None;
    }
    let head = truncate_chars(text, 320);
    let re = EXIT_CODE_RE.get_or_init(|| {
        Regex::new(r"(?:^|\r?\n)Command exited with code (\d+)\.(?:\r?\n|$)").unwrap()
    });
    let caps = re.captures(&head)?;
    caps.get(1)?.as_str().parse::<i32>().ok()
}

fn extract_existing_dirs(dirs: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for dir in dirs {
        if dir.is_empty() || !seen.insert(dir.as_str()) {
            continue;
        }
        if Path::new(dir).exists() {
            out.push(dir.clone());
        }
    }
    out
}

fn build_acp_prompt_blocks(
    text: &str,
    attachments: &[DriverInputAttachment],
    supports_image: bool,
) -> Vec<Value> {
    let mut blocks = vec![json!({ "type": "text", "text": text })];
    if !supports_image || attachments.is_empty() {
        return blocks;
    }
    for att in attachments {
        if !att.mime_type.starts_with("image/") || att.path.is_empty() {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&att.path) else {
            continue;
        };
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_ATTACHMENT_BYTES as u64 {
            continue;
        }
        let Ok(bytes) = std::fs::read(&att.path) else {
            continue;
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        if b64.is_empty() {
            continue;
        }
        blocks.push(json!({
            "type": "image",
            "mimeType": att.mime_type,
            "data": b64,
        }));
    }
    blocks
}

fn extract_config_option_entries(options: Option<&Value>) -> Vec<DiscoveredAcpModel> {
    let Some(arr) = options.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    fn push_option(entry: &Value, seen: &mut HashSet<String>, out: &mut Vec<DiscoveredAcpModel>) {
        let Some(rec) = entry.as_object() else {
            return;
        };
        if let Some(nested) = rec.get("options").and_then(Value::as_array) {
            for item in nested {
                push_option(item, seen, out);
            }
            return;
        }
        let id = rec
            .get("value")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                rec.get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        let Some(id) = id else {
            return;
        };
        if !seen.insert(id.to_string()) {
            return;
        }
        let label = rec
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                rec.get("label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(ToString::to_string);
        out.push(DiscoveredAcpModel {
            id: id.to_string(),
            label,
        });
    }

    for item in arr {
        push_option(item, &mut seen, &mut out);
    }
    out
}

fn extract_config_option_values(options: Option<&Value>) -> Vec<String> {
    extract_config_option_entries(options)
        .into_iter()
        .map(|entry| entry.id)
        .collect()
}

fn normalize_effort_alias(raw: &str) -> Option<ReasoningEffort> {
    let lower: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
        .collect();
    match lower.as_str() {
        "minimal" | "min" => Some(ReasoningEffort::Minimal),
        "low" => Some(ReasoningEffort::Low),
        "medium" | "med" | "normal" | "standard" => Some(ReasoningEffort::Medium),
        "high" => Some(ReasoningEffort::High),
        "xhigh" | "extrahigh" | "veryhigh" => Some(ReasoningEffort::Xhigh),
        "max" | "maximum" => Some(ReasoningEffort::Max),
        "ultra" => Some(ReasoningEffort::Ultra),
        "auto" | "adaptive" => Some(ReasoningEffort::Auto),
        _ => None,
    }
}

fn pick_nearest_effort_option(desired: &str, allowed_values: &[String]) -> Option<String> {
    if allowed_values.is_empty() || allowed_values.iter().any(|v| v == desired) {
        return Some(desired.to_string());
    }
    let desired_lower = desired.trim().to_ascii_lowercase();
    if let Some(exact) = allowed_values
        .iter()
        .find(|v| v.trim().to_ascii_lowercase() == desired_lower)
    {
        return Some(exact.clone());
    }
    let desired_canonical = normalize_effort_alias(desired)?;
    let desired_idx = REASONING_EFFORTS
        .iter()
        .position(|e| *e == desired_canonical)? as isize;
    let mut best: Option<&str> = None;
    let mut best_dist = isize::MAX;
    for candidate in allowed_values {
        let Some(canonical) = normalize_effort_alias(candidate) else {
            continue;
        };
        let Some(idx) = REASONING_EFFORTS.iter().position(|e| *e == canonical) else {
            continue;
        };
        let dist = (idx as isize - desired_idx).abs();
        if dist < best_dist {
            best_dist = dist;
            best = Some(candidate.as_str());
        }
    }
    best.map(ToString::to_string)
}

fn extract_locations(locations: Option<&Value>) -> Vec<String> {
    let Some(arr) = locations.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for loc in arr {
        let Some(rec) = loc.as_object() else {
            continue;
        };
        if let Some(p) = rec
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.push(p.to_string());
        } else if let Some(u) = rec
            .get("uri")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.push(u.to_string());
        }
    }
    out
}

/// Normalizes ACP token usage across inclusive (standard ACP) and disjoint (AGY/Gemini) contracts,
/// preventing double counting when `outputTokens` includes `thoughtTokens`.
pub fn normalize_acp_usage(raw: &Map<String, Value>) -> Option<RunTokenUsage> {
    let raw_input = to_safe_count(raw.get("inputTokens").or_else(|| raw.get("input_tokens")));
    let cache_read = to_safe_count(
        raw.get("cachedReadTokens")
            .or_else(|| raw.get("cached_read_tokens"))
            .or_else(|| raw.get("cacheReadTokens"))
            .or_else(|| raw.get("cache_read_input_tokens")),
    );
    let cache_write = to_safe_count(
        raw.get("cachedWriteTokens")
            .or_else(|| raw.get("cached_write_tokens"))
            .or_else(|| raw.get("cacheWriteTokens"))
            .or_else(|| raw.get("cache_write_input_tokens")),
    );
    let raw_output = to_safe_count(raw.get("outputTokens").or_else(|| raw.get("output_tokens")));
    let reasoning = to_safe_count(
        raw.get("thoughtTokens")
            .or_else(|| raw.get("thought_tokens"))
            .or_else(|| raw.get("reasoningTokens"))
            .or_else(|| raw.get("reasoning_tokens")),
    );
    let reported_total = to_safe_count(raw.get("totalTokens").or_else(|| raw.get("total_tokens")));

    let cache_total = cache_read.saturating_add(cache_write);
    let disjoint_input_total = raw_input.saturating_add(cache_total);
    let inclusive_matches_total = reported_total > 0
        && (reported_total == raw_input.saturating_add(raw_output)
            || (reasoning > 0
                && reported_total
                    == raw_input
                        .saturating_add(raw_output)
                        .saturating_add(reasoning)));
    let disjoint_matches_total = cache_total > 0
        && reported_total > 0
        && (reported_total == disjoint_input_total.saturating_add(raw_output)
            || (reasoning > 0
                && reported_total
                    == disjoint_input_total
                        .saturating_add(raw_output)
                        .saturating_add(reasoning)));
    let cache_disjoint = cache_total > 0
        && (cache_total > raw_input || (disjoint_matches_total && !inclusive_matches_total));

    let input_tokens = if cache_disjoint {
        disjoint_input_total
    } else {
        raw_input
    };
    let uncached_input_tokens = if cache_disjoint {
        raw_input
    } else {
        raw_input.saturating_sub(cache_total)
    };

    let thought_included_in_output = reasoning > 0
        && reasoning <= raw_output
        && reported_total > 0
        && reported_total == input_tokens.saturating_add(raw_output);
    let output = if thought_included_in_output {
        raw_output.saturating_sub(reasoning)
    } else {
        raw_output
    };
    let total_tokens = reported_total.max(
        input_tokens
            .saturating_add(output)
            .saturating_add(reasoning),
    );
    if total_tokens == 0 && input_tokens == 0 && output == 0 {
        return None;
    }
    Some(RunTokenUsage {
        input_tokens,
        uncached_input_tokens,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        output_tokens: output,
        reasoning_tokens: reasoning,
        total_tokens,
    })
}

fn add_acp_usage(acc: Option<RunTokenUsage>, next: Option<RunTokenUsage>) -> Option<RunTokenUsage> {
    let Some(next) = next else {
        return acc;
    };
    let Some(acc) = acc else {
        return Some(next);
    };
    let input_tokens = acc.input_tokens.saturating_add(next.input_tokens);
    let uncached_input_tokens = acc
        .uncached_input_tokens
        .saturating_add(next.uncached_input_tokens);
    let cache_read_tokens = acc.cache_read_tokens.saturating_add(next.cache_read_tokens);
    let cache_write_tokens = acc
        .cache_write_tokens
        .saturating_add(next.cache_write_tokens);
    let output_tokens = acc.output_tokens.saturating_add(next.output_tokens);
    let reasoning_tokens = acc.reasoning_tokens.saturating_add(next.reasoning_tokens);
    let total_tokens = acc.total_tokens.saturating_add(next.total_tokens).max(
        input_tokens
            .saturating_add(output_tokens)
            .saturating_add(reasoning_tokens),
    );
    Some(RunTokenUsage {
        input_tokens,
        uncached_input_tokens,
        cache_read_tokens,
        cache_write_tokens,
        output_tokens,
        reasoning_tokens,
        total_tokens,
    })
}

#[derive(Debug, Clone)]
struct RpcError {
    message: String,
    rpc_code: Option<i64>,
}

impl RpcError {
    fn new(message: impl Into<String>, rpc_code: Option<i64>) -> Self {
        Self {
            message: message.into(),
            rpc_code,
        }
    }
}

fn is_steer_cancel_error(err: &RpcError) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    if err.rpc_code == Some(-32800) {
        return true;
    }
    let re = RE.get_or_init(|| Regex::new(r"(?i)cancel|abort|interrupt|-32800").unwrap());
    re.is_match(&err.message)
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct FormattedAcpMcpServers {
    pub wire_servers: Vec<Value>,
    pub skipped_http_ids: Vec<String>,
    pub skipped_cwd_ids: Vec<String>,
}

/// Formats resolved MCP servers for ACP `session/new` / `session/load` / `session/resume`.
pub fn format_acp_mcp_servers(
    servers: &[ResolvedMcpServer],
    supports_http: bool,
    platform: Option<&str>,
) -> FormattedAcpMcpServers {
    if servers.is_empty() {
        return FormattedAcpMcpServers::default();
    }
    let platform = platform.unwrap_or(current_platform());
    let mut wire_servers = Vec::new();
    let mut skipped_http_ids = Vec::new();
    let mut skipped_cwd_ids = Vec::new();

    for s in servers {
        match s.transport {
            McpTransportType::Stdio => {
                let Some(command) = s.command.as_deref().filter(|c| !c.is_empty()) else {
                    continue;
                };
                let env: Vec<Value> = s
                    .env
                    .as_ref()
                    .map(|m| {
                        m.iter()
                            .map(|(name, value)| json!({ "name": name, "value": value }))
                            .collect()
                    })
                    .unwrap_or_default();
                let extra_args = s.args.as_deref().unwrap_or(&[]);
                if let Some(cwd) = s.cwd.as_deref().filter(|c| !c.is_empty()) {
                    if platform == "win32" {
                        skipped_cwd_ids.push(s.id.clone());
                        continue;
                    }
                    let mut sh_args = vec![
                        "-c".to_string(),
                        "cd -- \"$1\" && shift && exec \"$@\"".to_string(),
                        "_".to_string(),
                        cwd.to_string(),
                        command.to_string(),
                    ];
                    sh_args.extend(extra_args.iter().cloned());
                    wire_servers.push(json!({
                        "name": s.id,
                        "command": "/bin/sh",
                        "args": sh_args,
                        "env": env,
                    }));
                } else {
                    wire_servers.push(json!({
                        "name": s.id,
                        "command": command,
                        "args": extra_args,
                        "env": env,
                    }));
                }
            }
            McpTransportType::Http => {
                let Some(url) = s.url.as_deref().filter(|u| !u.is_empty()) else {
                    continue;
                };
                if !supports_http {
                    skipped_http_ids.push(s.id.clone());
                    continue;
                }
                let headers: Vec<Value> = s
                    .headers
                    .as_ref()
                    .map(|m| {
                        m.iter()
                            .map(|(name, value)| json!({ "name": name, "value": value }))
                            .collect()
                    })
                    .unwrap_or_default();
                wire_servers.push(json!({
                    "type": "http",
                    "name": s.id,
                    "url": url,
                    "headers": headers,
                }));
            }
        }
    }

    FormattedAcpMcpServers {
        wire_servers,
        skipped_http_ids,
        skipped_cwd_ids,
    }
}

// ============================================================================
// Process Group Terminator (mirrors `createAcpProcessTerminator`)
// ============================================================================

struct DisposeRequest {
    grace_ms: u64,
    on_settled: Option<Box<dyn FnOnce() + Send>>,
}

enum WriterCommand {
    Line(String),
    Close,
}

#[cfg(unix)]
fn send_process_group_signal(pid: u32, child_exited: bool, sig: libc::c_int) -> bool {
    if pid <= 1 || pid == std::process::id() {
        return false;
    }
    let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: `killpg` targets the child's dedicated process group (never our own PID/group).
    let rc = unsafe { libc::killpg(raw_pid, sig) };
    if rc == 0 {
        return true;
    }
    let err = std::io::Error::last_os_error().raw_os_error();
    if err == Some(libc::ESRCH) {
        if !child_exited {
            // SAFETY: fallback signal to the child PID when it is not a process group leader.
            return unsafe { libc::kill(raw_pid, sig) } == 0;
        }
        return false;
    }
    // SAFETY: fallback signal to the child PID.
    unsafe { libc::kill(raw_pid, sig) == 0 }
}

#[cfg(windows)]
fn send_windows_terminate(pid: u32, force: bool) {
    mgs_core::process_tree::terminate_windows_process_tree(pid, force, None);
}

fn is_group_gone(pid: u32, child_exited: bool) -> bool {
    !is_process_group_alive(pid) && (child_exited || !is_process_alive(pid))
}

// ============================================================================
// L1 AcpClientConnection & L2 AcpTurnBinding
// ============================================================================

struct PendingRpc {
    method: String,
    tx: oneshot::Sender<Result<Value, RpcError>>,
}

struct ActiveToolState {
    call_id: String,
    parent_call_id: Option<String>,
    tool_name: String,
    raw_name: Option<String>,
    category: RunToolCategory,
    summary: String,
    started_at: i64,
    files: Vec<String>,
    raw_input: Option<Value>,
    command: Option<String>,
    mgs_command: Option<String>,
    ended: bool,
    answered_synthetically: bool,
    synthetic_answer_summary: Option<String>,
}

#[derive(Clone)]
struct AcpActiveSessionState {
    session_id: String,
    cwd: String,
    mcp_signature: String,
    current_config_options: Vec<Map<String, Value>>,
    available_model_ids: Vec<String>,
    models_current_id: Option<String>,
    available_mode_ids: Vec<String>,
    current_mode_id: Option<String>,
    effective_model: Option<String>,
    latest_context_tokens: Option<u64>,
}

struct SyntheticTimerEntry {
    abort_handle: tokio::task::AbortHandle,
    message: String,
    field_titles: Vec<String>,
}

struct ActiveSyntheticQuestionState {
    message: String,
    field_titles: Vec<String>,
    elicitation_id: Option<String>,
    invalidated: bool,
    invalidate_reason: Option<DriverElicitationResolveSource>,
}

struct TitleWatch {
    session_id: String,
    cwd: String,
    callback: OnStringFn,
    resolved: bool,
    retry_abort: Option<tokio::task::AbortHandle>,
}

struct PendingSteer {
    _steer_id: String,
    text: String,
}

struct AcpTurnBinding {
    turn_id: u64,
    options: Arc<AcpSessionOptions>,
    cancelled: bool,
    interrupting: bool,
    run_finished: bool,
    prompt_dispatched: bool,
    prompt_active: bool,
    suppress_replay_updates: bool,
    steer_cancel_in_flight: bool,
    turn_index: u64,
    turn_open: bool,
    thinking_buf: String,
    text_buf: String,
    round_usage: Option<RunTokenUsage>,
    accumulated_usage: Option<RunTokenUsage>,
    last_interrupted_reply: String,
    completed_round_replies: Vec<String>,
    reply_tracker: ReplySegmentTracker,
    pending_steers: Vec<PendingSteer>,
    active_tools: HashMap<String, ActiveToolState>,
    emitted_image_digests: HashSet<String>,
    synthetic_timers: HashMap<String, SyntheticTimerEntry>,
    triggered_synthetic_call_ids: HashSet<String>,
    native_elicitation_call_ids: HashSet<String>,
    active_synthetic_questions: HashMap<String, Arc<Mutex<ActiveSyntheticQuestionState>>>,
}

impl AcpTurnBinding {
    fn new(turn_id: u64, options: Arc<AcpSessionOptions>) -> Self {
        Self {
            turn_id,
            options,
            cancelled: false,
            interrupting: false,
            run_finished: false,
            prompt_dispatched: false,
            prompt_active: false,
            suppress_replay_updates: false,
            steer_cancel_in_flight: false,
            turn_index: 0,
            turn_open: false,
            thinking_buf: String::new(),
            text_buf: String::new(),
            round_usage: None,
            accumulated_usage: None,
            last_interrupted_reply: String::new(),
            completed_round_replies: Vec::new(),
            reply_tracker: ReplySegmentTracker::new(),
            pending_steers: Vec::new(),
            active_tools: HashMap::new(),
            emitted_image_digests: HashSet::new(),
            synthetic_timers: HashMap::new(),
            triggered_synthetic_call_ids: HashSet::new(),
            native_elicitation_call_ids: HashSet::new(),
            active_synthetic_questions: HashMap::new(),
        }
    }
}

enum DeferredAction {
    Trace(OnTraceEventFn, PartialTraceEvent),
    Display(OnStringFn, String),
    Delta(OnDeltaFn, DeltaChannel, String),
    GeneratedMedia(OnGeneratedMediaFn, CapturedGeneratedMedia),
    ContextUsage(OnContextUsageFn, ContextUsageUpdate),
    SessionTitle(OnStringFn, String),
    AvailableCommands(OnAvailableCommandsFn, Vec<HarnessSlashCommand>),
    DiscoveredModels(OnDiscoveredModelsFn, Vec<DiscoveredAcpModel>),
    CancelElicitation(
        CancelElicitationHandler,
        String,
        DriverElicitationResolveSource,
    ),
    ScheduleSyntheticAskQuestion {
        turn_id: u64,
        call_id: String,
        raw_input: Value,
    },
}

fn run_deferred_actions(actions: Vec<DeferredAction>, conn: Option<&Arc<AcpConnectionInner>>) {
    for action in actions {
        match action {
            DeferredAction::Trace(cb, ev) => cb(ev),
            DeferredAction::Display(cb, text) => cb(&text),
            DeferredAction::Delta(cb, ch, delta) => cb(ch, &delta),
            DeferredAction::GeneratedMedia(cb, media) => cb(media),
            DeferredAction::ContextUsage(cb, upd) => cb(upd),
            DeferredAction::SessionTitle(cb, title) => cb(&title),
            DeferredAction::AvailableCommands(cb, cmds) => cb(cmds),
            DeferredAction::DiscoveredModels(cb, models) => cb(models),
            DeferredAction::CancelElicitation(cb, eid, source) => cb(&eid, source),
            DeferredAction::ScheduleSyntheticAskQuestion {
                turn_id,
                call_id,
                raw_input,
            } => {
                if let Some(inner) = conn {
                    inner.schedule_synthetic_ask_question(turn_id, call_id, raw_input);
                }
            }
        }
    }
}

struct AcpConnState {
    next_id: i64,
    next_turn_id: u64,
    closed: bool,
    tainted: bool,
    child_exited: bool,
    initialized: bool,
    supports_additional_dirs: bool,
    supports_prompt_image: bool,
    supports_session_list: bool,
    supports_session_load: bool,
    supports_session_resume: bool,
    supports_system_prompt_append: bool,
    supports_http_mcp: bool,
    active_session: Option<AcpActiveSessionState>,
    current_turn: Option<AcpTurnBinding>,
    title_watch: Option<TitleWatch>,
    pending_title_lookup_rx: Option<watch::Receiver<bool>>,
    pending_title_lookup_seq: u64,
    pending: HashMap<i64, PendingRpc>,
    stderr_tail: String,
}

impl AcpConnState {
    fn new() -> Self {
        Self {
            next_id: 1,
            next_turn_id: 1,
            closed: false,
            tainted: false,
            child_exited: false,
            initialized: false,
            supports_additional_dirs: false,
            supports_prompt_image: false,
            supports_session_list: false,
            supports_session_load: false,
            supports_session_resume: false,
            supports_system_prompt_append: false,
            supports_http_mcp: false,
            active_session: None,
            current_turn: None,
            title_watch: None,
            pending_title_lookup_rx: None,
            pending_title_lookup_seq: 0,
            pending: HashMap::new(),
            stderr_tail: String::new(),
        }
    }

    fn is_reusable(&self) -> bool {
        !self.closed
            && !self.child_exited
            && !self.tainted
            && self.initialized
            && self.current_turn.is_none()
    }

    fn clear_title_watch(&mut self) {
        if let Some(mut watch) = self.title_watch.take()
            && let Some(handle) = watch.retry_abort.take()
        {
            handle.abort();
        }
    }

    fn emit_session_title(
        &mut self,
        auto_generates_session_title: bool,
        raw_title: Option<&Value>,
        event_session_id: Option<&str>,
        actions: &mut Vec<DeferredAction>,
    ) -> bool {
        if !auto_generates_session_title {
            return false;
        }
        let Some(watch) = self.title_watch.as_mut() else {
            return false;
        };
        if watch.resolved {
            return false;
        }
        if let Some(ev_sid) = event_session_id
            && ev_sid != watch.session_id
        {
            return false;
        }
        let Some(raw_str) = raw_title.and_then(Value::as_str) else {
            return false;
        };
        let Some(clean) = sanitize_harness_session_title(raw_str) else {
            return false;
        };
        watch.resolved = true;
        if let Some(handle) = watch.retry_abort.take() {
            handle.abort();
        }
        actions.push(DeferredAction::SessionTitle(watch.callback.clone(), clean));
        true
    }

    fn reject_all_pending(&mut self, err: RpcError) {
        for (_, req) in self.pending.drain() {
            let _ = req.tx.send(Err(err.clone()));
        }
    }
}

fn clear_synthetic_timers(turn: &mut AcpTurnBinding, target_call_id: Option<&str>) {
    if let Some(cid) = target_call_id {
        if let Some(entry) = turn.synthetic_timers.remove(cid) {
            entry.abort_handle.abort();
        }
        return;
    }
    for (_, entry) in turn.synthetic_timers.drain() {
        entry.abort_handle.abort();
    }
}

fn invalidate_synthetic_question(
    turn: &mut AcpTurnBinding,
    call_id: &str,
    reason: DriverElicitationResolveSource,
    actions: &mut Vec<DeferredAction>,
) {
    let Some(state_arc) = turn.active_synthetic_questions.remove(call_id) else {
        return;
    };
    let eid = {
        let mut st = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        st.invalidated = true;
        st.invalidate_reason = Some(reason);
        st.elicitation_id.clone()
    };
    if let Some(eid) = eid
        && let Some(cb) = &turn.options.on_cancel_elicitation
    {
        actions.push(DeferredAction::CancelElicitation(cb.clone(), eid, reason));
    }
}

fn invalidate_all_synthetic_questions(
    turn: &mut AcpTurnBinding,
    reason: DriverElicitationResolveSource,
    actions: &mut Vec<DeferredAction>,
) {
    let keys: Vec<String> = turn.active_synthetic_questions.keys().cloned().collect();
    for cid in keys {
        invalidate_synthetic_question(turn, &cid, reason, actions);
    }
}

fn ensure_turn_started(turn: &mut AcpTurnBinding, actions: &mut Vec<DeferredAction>) {
    if turn.turn_open {
        return;
    }
    turn.turn_open = true;
    turn.turn_index += 1;
    if let Some(cb) = &turn.options.on_trace_event {
        actions.push(DeferredAction::Trace(
            cb.clone(),
            RunTraceEventPayload::TurnStart {
                turn_index: turn.turn_index,
            },
        ));
    }
}

fn flush_thinking_buffer(turn: &mut AcpTurnBinding, actions: &mut Vec<DeferredAction>) {
    let trimmed = turn.thinking_buf.trim().to_string();
    if !trimmed.is_empty() {
        ensure_turn_started(turn, actions);
        let bounded = format_trace_text_bounded(&trimmed);
        if let Some(cb) = &turn.options.on_trace_event {
            actions.push(DeferredAction::Trace(
                cb.clone(),
                RunTraceEventPayload::Thinking {
                    turn_index: turn.turn_index.max(1),
                    text: bounded.text,
                    duration_ms: None,
                    truncated: bounded.truncated.then_some(true),
                },
            ));
        }
        if let Some(cb) = &turn.options.on_display_text {
            actions.push(DeferredAction::Display(
                cb.clone(),
                format!("💭 {trimmed}\n"),
            ));
        }
    }
    turn.thinking_buf.clear();
}

fn flush_buffers(turn: &mut AcpTurnBinding, actions: &mut Vec<DeferredAction>) {
    flush_thinking_buffer(turn, actions);
    let clean = turn.text_buf.trim().to_string();
    if !clean.is_empty() {
        ensure_turn_started(turn, actions);
        let bounded = format_trace_text_bounded(&clean);
        if let Some(cb) = &turn.options.on_trace_event {
            actions.push(DeferredAction::Trace(
                cb.clone(),
                RunTraceEventPayload::AssistantMessage {
                    turn_index: turn.turn_index.max(1),
                    text: bounded.text,
                    phase: None,
                    truncated: bounded.truncated.then_some(true),
                },
            ));
        }
        if let Some(cb) = &turn.options.on_display_text {
            actions.push(DeferredAction::Display(cb.clone(), format!("{clean}\n")));
        }
        turn.reply_tracker.push_assistant_message(&clean, None);
    }
    turn.text_buf.clear();
}

fn emit_content_images(
    turn: &mut AcpTurnBinding,
    content: Option<&Value>,
    actions: &mut Vec<DeferredAction>,
) {
    let images = extract_acp_content_images(content);
    for img in images {
        let digest = hex::encode(Sha256::digest(img.base64_data.as_bytes()));
        if !turn.emitted_image_digests.insert(digest) {
            continue;
        }
        if let Some(cb) = &turn.options.on_generated_media {
            actions.push(DeferredAction::GeneratedMedia(
                cb.clone(),
                CapturedGeneratedMedia {
                    saved_path: None,
                    base64_data: Some(img.base64_data),
                    mime_type: img.mime_type,
                    file_name: None,
                    caption: None,
                    origin: GeneratedMediaOrigin::AcpContent,
                },
            ));
        }
    }
}

fn update_config_options(
    state: &mut AcpConnState,
    harness: HarnessId,
    raw: Option<&Value>,
    actions: &mut Vec<DeferredAction>,
) {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return;
    };
    let Some(active) = state.active_session.as_mut() else {
        return;
    };
    active.current_config_options = arr
        .iter()
        .filter_map(|item| item.as_object().cloned())
        .collect();
    if harness == HarnessId::Acp
        && let Some(cb) = state
            .current_turn
            .as_ref()
            .and_then(|t| t.options.on_discovered_models.as_ref())
        && let Some(model_config) = active.current_config_options.iter().find(|c| {
            c.get("id").and_then(Value::as_str) == Some("model")
                || c.get("category").and_then(Value::as_str) == Some("model")
        })
    {
        let discovered = extract_config_option_entries(model_config.get("options"));
        if !discovered.is_empty() {
            actions.push(DeferredAction::DiscoveredModels(cb.clone(), discovered));
        }
    }
}

struct AcpConnectionInner {
    pid: Option<u32>,
    profile: AcpHarnessProfile,
    writer_tx: mpsc::UnboundedSender<WriterCommand>,
    dispose_tx: mpsc::UnboundedSender<DisposeRequest>,
    state: Mutex<AcpConnState>,
}

impl AcpConnectionInner {
    fn write_json_line(&self, payload: &Value) {
        let closed = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.closed
        };
        if closed {
            return;
        }
        if let Ok(mut serialized) = serde_json::to_string(payload) {
            serialized.push('\n');
            let _ = self.writer_tx.send(WriterCommand::Line(serialized));
        }
    }

    async fn send_request(
        &self,
        method: &str,
        params: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, RpcError> {
        let (id, rx) = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.closed {
                return Err(RpcError::new(
                    format!("{} 传输已关闭", self.profile.log_name),
                    None,
                ));
            }
            let id = st.next_id;
            st.next_id += 1;
            let (tx, rx) = oneshot::channel();
            st.pending.insert(
                id,
                PendingRpc {
                    method: method.to_string(),
                    tx,
                },
            );
            (id, rx)
        };

        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Ok(mut serialized) = serde_json::to_string(&payload) {
            serialized.push('\n');
            if self
                .writer_tx
                .send(WriterCommand::Line(serialized))
                .is_err()
            {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                st.pending.remove(&id);
                return Err(RpcError::new(
                    format!("{} 传输已关闭", self.profile.log_name),
                    None,
                ));
            }
        }

        if let Some(ms) = timeout_ms.filter(|&m| m > 0) {
            match tokio::time::timeout(Duration::from_millis(ms), rx).await {
                Ok(Ok(res)) => res,
                Ok(Err(_)) => Err(RpcError::new(
                    format!("{} 传输已关闭", self.profile.log_name),
                    None,
                )),
                Err(_) => {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.pending.remove(&id);
                    Err(RpcError::new(
                        format!("{} {} 超时", self.profile.log_name, method),
                        None,
                    ))
                }
            }
        } else {
            match rx.await {
                Ok(res) => res,
                Err(_) => Err(RpcError::new(
                    format!("{} 传输已关闭", self.profile.log_name),
                    None,
                )),
            }
        }
    }

    async fn query_session_list_title(
        self: &Arc<Self>,
        session_id: &str,
        cwd: &str,
        timeout_ms: u64,
    ) -> bool {
        let can_query = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            !st.closed
                && !st.child_exited
                && !st.tainted
                && st.initialized
                && st.supports_session_list
                && self.profile.auto_generates_session_title
                && st
                    .title_watch
                    .as_ref()
                    .is_some_and(|w| !w.resolved && w.session_id == session_id)
        };
        if !can_query {
            return false;
        }
        let Ok(res) = self
            .send_request("session/list", json!({ "cwd": cwd }), Some(timeout_ms))
            .await
        else {
            return false;
        };
        let Some(sessions) = res.get("sessions").and_then(Value::as_array) else {
            return false;
        };
        for item in sessions {
            let Some(rec) = item.as_object() else {
                continue;
            };
            if rec.get("sessionId").and_then(Value::as_str) != Some(session_id) {
                continue;
            }
            let mut actions = Vec::new();
            let emitted = {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                st.emit_session_title(
                    self.profile.auto_generates_session_title,
                    rec.get("title"),
                    Some(session_id),
                    &mut actions,
                )
            };
            run_deferred_actions(actions, Some(self));
            return emitted;
        }
        false
    }

    fn schedule_synthetic_ask_question(
        self: &Arc<Self>,
        turn_id: u64,
        call_id: String,
        raw_input: Value,
    ) {
        let Some(fields) = parse_agy_ask_question_fields(&raw_input) else {
            return;
        };
        let message = if fields.len() == 1 {
            fields[0].title.clone()
        } else {
            format!("模型有 {} 个问题需要你确认", fields.len())
        };
        let field_titles: Vec<String> = fields
            .iter()
            .map(|f| f.title.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();

        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.closed {
            return;
        }
        let Some(turn) = st.current_turn.as_mut() else {
            return;
        };
        if turn.turn_id != turn_id
            || turn.cancelled
            || turn.run_finished
            || turn.steer_cancel_in_flight
            || turn.options.on_elicitation_request.is_none()
            || turn.native_elicitation_call_ids.contains(&call_id)
            || turn.triggered_synthetic_call_ids.contains(&call_id)
            || turn.synthetic_timers.contains_key(&call_id)
        {
            return;
        }

        let inner = Arc::clone(self);
        let cid_for_task = call_id.clone();
        let msg_for_task = message.clone();
        let titles_for_task = field_titles.clone();

        let join_handle = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(AGY_ASK_QUESTION_DEBOUNCE_MS)).await;

            let (on_elicit, on_cancel, state_arc, flush_actions) = {
                let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.closed {
                    return;
                }
                let Some(turn) = st.current_turn.as_mut() else {
                    return;
                };
                turn.synthetic_timers.remove(&cid_for_task);
                if turn.turn_id != turn_id
                    || turn.cancelled
                    || turn.run_finished
                    || turn.steer_cancel_in_flight
                    || turn.native_elicitation_call_ids.contains(&cid_for_task)
                    || turn.triggered_synthetic_call_ids.contains(&cid_for_task)
                {
                    return;
                }
                if turn
                    .active_tools
                    .get(&cid_for_task)
                    .is_some_and(|t| t.ended)
                {
                    return;
                }
                let Some(on_elicit) = turn.options.on_elicitation_request.clone() else {
                    return;
                };
                let on_cancel = turn.options.on_cancel_elicitation.clone();
                turn.triggered_synthetic_call_ids
                    .insert(cid_for_task.clone());
                let state_arc = Arc::new(Mutex::new(ActiveSyntheticQuestionState {
                    message: msg_for_task.clone(),
                    field_titles: titles_for_task,
                    elicitation_id: None,
                    invalidated: false,
                    invalidate_reason: None,
                }));
                turn.active_synthetic_questions
                    .insert(cid_for_task.clone(), Arc::clone(&state_arc));
                let mut actions = Vec::new();
                flush_buffers(turn, &mut actions);
                (on_elicit, on_cancel, state_arc, actions)
            };

            run_deferred_actions(flush_actions, Some(&inner));

            let state_for_created = Arc::clone(&state_arc);
            let on_created: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(move |eid: &str| {
                let maybe_cancel = {
                    let mut s = state_for_created.lock().unwrap_or_else(|e| e.into_inner());
                    s.elicitation_id = Some(eid.to_string());
                    if s.invalidated {
                        Some(
                            s.invalidate_reason
                                .unwrap_or(DriverElicitationResolveSource::ServerResolved),
                        )
                    } else {
                        None
                    }
                };
                if let Some(reason) = maybe_cancel
                    && let Some(cancel_cb) = &on_cancel
                {
                    cancel_cb(eid, reason);
                }
            });

            let response = on_elicit(DriverElicitationRequest {
                tool_call_id: Some(cid_for_task.clone()),
                mode: Some(ElicitationMode::Form),
                source: Some(ElicitationSource::AcpToolQuestion),
                url: None,
                server_name: None,
                message: msg_for_task,
                fields: Some(fields.clone()),
                requested_schema: None,
                on_created: Some(on_created),
            })
            .await;

            let cancel_payload = {
                let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                let active_sid = st.active_session.as_ref().map(|a| a.session_id.clone());
                let closed = st.closed;
                let Some(turn) = st.current_turn.as_mut() else {
                    return;
                };
                if let Some(existing) = turn.active_synthetic_questions.get(&cid_for_task)
                    && Arc::ptr_eq(existing, &state_arc)
                {
                    turn.active_synthetic_questions.remove(&cid_for_task);
                }
                let invalidated = state_arc
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .invalidated;
                let tool_ended = turn
                    .active_tools
                    .get(&cid_for_task)
                    .is_some_and(|t| t.ended);
                if closed
                    || turn.turn_id != turn_id
                    || turn.cancelled
                    || turn.interrupting
                    || turn.run_finished
                    || invalidated
                    || tool_ended
                    || turn.native_elicitation_call_ids.contains(&cid_for_task)
                {
                    return;
                }

                let summary = format_elicitation_answer_summary(&fields, &response);
                if let Some(tool) = turn.active_tools.get_mut(&cid_for_task) {
                    tool.answered_synthetically = true;
                    tool.synthetic_answer_summary = Some(summary);
                }
                let prompt_text = format_elicitation_answer_prompt(&fields, &response);
                turn.pending_steers.push(PendingSteer {
                    _steer_id: format!("elicitation-{cid_for_task}"),
                    text: prompt_text,
                });
                if !turn.steer_cancel_in_flight
                    && turn.prompt_active
                    && let Some(sid) = active_sid
                {
                    turn.steer_cancel_in_flight = true;
                    Some(json!({
                        "jsonrpc": "2.0",
                        "method": "session/cancel",
                        "params": { "sessionId": sid },
                    }))
                } else {
                    None
                }
            };

            if let Some(payload) = cancel_payload {
                inner.write_json_line(&payload);
            }
        });

        turn.synthetic_timers.insert(
            call_id,
            SyntheticTimerEntry {
                abort_handle: join_handle.abort_handle(),
                message,
                field_titles,
            },
        );
    }

    fn handle_permission_request(self: &Arc<Self>, id: Value, params: Map<String, Value>) {
        let inner = Arc::clone(self);
        tokio::spawn(async move {
            let prep = {
                let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.closed {
                    None
                } else {
                    st.current_turn.as_ref().and_then(|t| {
                        if t.cancelled {
                            return None;
                        }
                        let tool_call = params
                            .get("toolCall")
                            .and_then(Value::as_object)
                            .cloned()
                            .unwrap_or_default();
                        let tool_call_id = tool_call
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let cached_tool = if !tool_call_id.is_empty() {
                            t.active_tools.get(tool_call_id)
                        } else {
                            None
                        };
                        let raw_kind = tool_call.get("kind").and_then(Value::as_str).unwrap_or("");
                        let title = tool_call
                            .get("title")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .or_else(|| cached_tool.map(|c| c.tool_name.clone()))
                            .unwrap_or_else(|| raw_kind.to_string());
                        let kind = to_approval_kind(classify_permission(raw_kind, &title));
                        let raw_input = tool_call
                            .get("rawInput")
                            .cloned()
                            .or_else(|| cached_tool.and_then(|c| c.raw_input.clone()));
                        let command = if kind == ApprovalKind::Command {
                            extract_command_from_raw_input(raw_input.as_ref())
                                .or_else(|| cached_tool.and_then(|c| c.command.clone()))
                        } else {
                            None
                        };
                        let target_paths = if kind == ApprovalKind::FileWrite {
                            let label = if !title.is_empty() {
                                title.as_str()
                            } else {
                                raw_kind
                            };
                            let files = extract_touched_files(label, raw_input.as_ref()).all;
                            (!files.is_empty()).then_some(files)
                        } else {
                            None
                        };
                        let req = DriverApprovalRequest {
                            protocol: DriverApprovalProtocol::Acp,
                            kind,
                            command,
                            target_paths,
                        };
                        Some((t.turn_id, t.options.on_approval_request.clone(), req))
                    })
                }
            };

            let Some((turn_id, approval_handler, req)) = prep else {
                inner.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "outcome": { "outcome": "cancelled" } },
                }));
                return;
            };

            let allowed = approval_handler(&req);
            let still_active = {
                let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                !st.closed
                    && st
                        .current_turn
                        .as_ref()
                        .is_some_and(|t| t.turn_id == turn_id && !t.cancelled)
            };
            if !still_active {
                return;
            }

            let opts = params
                .get("options")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let option_kind = if allowed { "allow_once" } else { "reject_once" };
            let selected_id = opts.iter().find_map(|o| {
                let obj = o.as_object()?;
                if obj.get("kind").and_then(Value::as_str) == Some(option_kind) {
                    obj.get("optionId")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                } else {
                    None
                }
            });
            let outcome = match selected_id {
                Some(option_id) => json!({ "outcome": "selected", "optionId": option_id }),
                None => json!({ "outcome": "cancelled" }),
            };
            inner.write_json_line(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "outcome": outcome },
            }));
        });
    }

    fn handle_elicitation_request(self: &Arc<Self>, id: Value, params: Map<String, Value>) {
        let inner = Arc::clone(self);
        tokio::spawn(async move {
            let mode_str = params.get("mode").and_then(Value::as_str).unwrap_or("");
            let message = params
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let tool_call_id = params
                .get("toolCallId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let server_name = params
                .get("serverName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let requested_schema = params
                .get("requestedSchema")
                .and_then(Value::as_object)
                .cloned();
            let safe_url = if mode_str == "url" {
                parse_safe_http_url(params.get("url").and_then(Value::as_str))
            } else {
                None
            };

            let valid_mode = (mode_str == "form" && requested_schema.is_some())
                || (mode_str == "url" && safe_url.is_some());

            let prep = if !valid_mode {
                None
            } else {
                let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                let mut actions = Vec::new();
                let res = st.current_turn.as_mut().and_then(|turn| {
                    let on_elicit = turn.options.on_elicitation_request.clone()?;

                    // Native ACP `elicitation/create` supersedes matching synthetic timers/questions
                    // without disturbing unrelated tool calls.
                    if let Some(cid) = tool_call_id.as_deref() {
                        turn.native_elicitation_call_ids.insert(cid.to_string());
                        clear_synthetic_timers(turn, Some(cid));
                        invalidate_synthetic_question(
                            turn,
                            cid,
                            DriverElicitationResolveSource::ServerResolved,
                            &mut actions,
                        );
                    } else {
                        let normalized_msg = message.trim().to_ascii_lowercase();
                        let mut candidate_titles = HashSet::new();
                        if let Some(raw_props) = requested_schema
                            .as_ref()
                            .and_then(|s| s.get("properties"))
                            .and_then(Value::as_object)
                        {
                            for prop in raw_props.values() {
                                if let Some(title) = prop
                                    .as_object()
                                    .and_then(|o| o.get("title"))
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                {
                                    candidate_titles.insert(title.to_ascii_lowercase());
                                }
                            }
                        }
                        let matches_meta = |meta_msg: &str, field_titles: &[String]| -> bool {
                            if !normalized_msg.is_empty()
                                && meta_msg.trim().to_ascii_lowercase() == normalized_msg
                            {
                                return true;
                            }
                            field_titles.iter().any(|t| {
                                candidate_titles.contains(t)
                                    || (!normalized_msg.is_empty() && t == &normalized_msg)
                            })
                        };
                        let mut matched_ids = HashSet::new();
                        for (cid, entry) in &turn.synthetic_timers {
                            if matches_meta(&entry.message, &entry.field_titles) {
                                matched_ids.insert(cid.clone());
                            }
                        }
                        for (cid, state_arc) in &turn.active_synthetic_questions {
                            let st_q = state_arc.lock().unwrap_or_else(|e| e.into_inner());
                            if matches_meta(&st_q.message, &st_q.field_titles) {
                                matched_ids.insert(cid.clone());
                            }
                        }
                        if matched_ids.is_empty() {
                            let mut all_ids: HashSet<String> =
                                turn.synthetic_timers.keys().cloned().collect();
                            all_ids.extend(turn.active_synthetic_questions.keys().cloned());
                            if all_ids.len() == 1 {
                                matched_ids = all_ids;
                            }
                        }
                        for cid in matched_ids {
                            turn.native_elicitation_call_ids.insert(cid.clone());
                            clear_synthetic_timers(turn, Some(&cid));
                            invalidate_synthetic_question(
                                turn,
                                &cid,
                                DriverElicitationResolveSource::ServerResolved,
                                &mut actions,
                            );
                        }
                    }

                    flush_buffers(turn, &mut actions);
                    Some((turn.turn_id, on_elicit))
                });
                drop(st);
                run_deferred_actions(actions, Some(&inner));
                res
            };

            let Some((turn_id, on_elicit)) = prep else {
                inner.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "action": "cancel" },
                }));
                return;
            };

            let req = if mode_str == "url" {
                let effective_msg = if !message.is_empty() {
                    message
                } else if let Some(sn) = &server_name {
                    format!("{sn} 需要你完成网页授权")
                } else {
                    "需要你完成网页授权".to_string()
                };
                DriverElicitationRequest {
                    tool_call_id,
                    mode: Some(ElicitationMode::Url),
                    source: Some(ElicitationSource::AcpElicitation),
                    url: safe_url,
                    server_name,
                    message: effective_msg,
                    fields: None,
                    requested_schema: None,
                    on_created: None,
                }
            } else {
                DriverElicitationRequest {
                    tool_call_id,
                    mode: Some(ElicitationMode::Form),
                    source: Some(ElicitationSource::AcpElicitation),
                    url: None,
                    server_name,
                    message,
                    fields: None,
                    requested_schema,
                    on_created: None,
                }
            };

            let response = on_elicit(req).await;

            let still_active = {
                let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                !st.closed
                    && st
                        .current_turn
                        .as_ref()
                        .is_some_and(|t| t.turn_id == turn_id && !t.cancelled)
            };
            if !still_active {
                return;
            }

            let result_val = if response.action == ElicitationAction::Accept {
                if mode_str == "url" {
                    json!({ "action": "accept" })
                } else {
                    json!({
                        "action": "accept",
                        "content": response.content.unwrap_or_default(),
                    })
                }
            } else {
                json!({ "action": response.action })
            };
            inner.write_json_line(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": result_val,
            }));
        });
    }

    fn handle_session_update(self: &Arc<Self>, params: &Map<String, Value>) {
        let Some(update) = params.get("update").and_then(Value::as_object) else {
            return;
        };
        let kind = update
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or("");

        let mut actions = Vec::new();
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());

            match kind {
                "config_option_update" => {
                    update_config_options(
                        &mut st,
                        self.profile.harness,
                        update.get("configOptions"),
                        &mut actions,
                    );
                }
                "session_info_update" => {
                    let event_session_id = params.get("sessionId").and_then(Value::as_str);
                    st.emit_session_title(
                        self.profile.auto_generates_session_title,
                        update.get("title"),
                        event_session_id,
                        &mut actions,
                    );
                }
                "available_commands_update" => {
                    if let Some(arr) = update.get("availableCommands").and_then(Value::as_array) {
                        let mut parsed = Vec::new();
                        for raw in arr {
                            let Some(rec) = raw.as_object() else {
                                continue;
                            };
                            let name = rec
                                .get("name")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .unwrap_or("");
                            if name.is_empty() {
                                continue;
                            }
                            let description = rec
                                .get("description")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .unwrap_or("")
                                .to_string();
                            let input_hint = rec
                                .get("input")
                                .and_then(Value::as_object)
                                .and_then(|i| i.get("hint"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(ToString::to_string);
                            parsed.push(HarnessSlashCommand {
                                name: name.to_string(),
                                description,
                                input_hint,
                                source: Some(HarnessSlashCommandSource::Runtime),
                            });
                        }
                        if let Some(cb) = st
                            .current_turn
                            .as_ref()
                            .and_then(|t| t.options.on_available_commands.as_ref())
                        {
                            actions.push(DeferredAction::AvailableCommands(cb.clone(), parsed));
                        }
                    }
                }
                "current_mode_update" => {
                    let next_mode = update
                        .get("currentModeId")
                        .and_then(Value::as_str)
                        .or_else(|| update.get("modeId").and_then(Value::as_str))
                        .unwrap_or("");
                    if !next_mode.is_empty()
                        && let Some(active) = st.active_session.as_mut()
                    {
                        active.current_mode_id = Some(next_mode.to_string());
                    }
                }
                _ => {
                    let active_session = st.active_session.as_mut();
                    // Split borrow carefully: for `usage_update` we may update `active_session.latest_context_tokens`.
                    let mut updated_context_tokens: Option<u64> = None;
                    let _ = active_session;

                    if let Some(turn) = st.current_turn.as_mut()
                        && !turn.suppress_replay_updates
                    {
                        match kind {
                            "agent_thought_chunk" => {
                                let chunk = extract_acp_content_text(update.get("content"));
                                if !chunk.is_empty() {
                                    ensure_turn_started(turn, &mut actions);
                                    turn.thinking_buf.push_str(&chunk);
                                    if let Some(cb) = &turn.options.on_delta {
                                        actions.push(DeferredAction::Delta(
                                            cb.clone(),
                                            DeltaChannel::Thinking,
                                            chunk,
                                        ));
                                    }
                                }
                            }
                            "agent_message_chunk" => {
                                emit_content_images(turn, update.get("content"), &mut actions);
                                let chunk = extract_acp_content_text(update.get("content"));
                                if !chunk.is_empty() {
                                    ensure_turn_started(turn, &mut actions);
                                    if !turn.thinking_buf.trim().is_empty() {
                                        flush_thinking_buffer(turn, &mut actions);
                                    }
                                    turn.text_buf.push_str(&chunk);
                                    if let Some(cb) = &turn.options.on_delta {
                                        actions.push(DeferredAction::Delta(
                                            cb.clone(),
                                            DeltaChannel::Text,
                                            chunk,
                                        ));
                                    }
                                }
                            }
                            "tool_call" => {
                                emit_content_images(turn, update.get("content"), &mut actions);
                                flush_buffers(turn, &mut actions);
                                ensure_turn_started(turn, &mut actions);
                                let call_id = update
                                    .get("toolCallId")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                                    .map(ToString::to_string)
                                    .unwrap_or_else(|| {
                                        format!(
                                            "acp-tool-{}-{}",
                                            turn.turn_index,
                                            turn.active_tools.len() + 1
                                        )
                                    });
                                if !turn.active_tools.contains_key(&call_id) {
                                    let raw_title = update
                                        .get("title")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .unwrap_or("");
                                    let raw_name = update
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(ToString::to_string);
                                    let tool_kind =
                                        update.get("kind").and_then(Value::as_str).unwrap_or("");
                                    let tool_name = if !raw_title.is_empty() {
                                        raw_title.to_string()
                                    } else if let Some(rn) = &raw_name {
                                        rn.clone()
                                    } else if !tool_kind.is_empty() {
                                        tool_kind.to_string()
                                    } else {
                                        "tool".to_string()
                                    };
                                    turn.reply_tracker.on_tool_call(Some(
                                        raw_name.as_deref().unwrap_or(&tool_name),
                                    ));
                                    let raw_input = update
                                        .get("rawInput")
                                        .or_else(|| update.get("args"))
                                        .cloned();
                                    let summary = {
                                        let s = summarize_tool_input(raw_input.as_ref());
                                        if !s.is_empty() {
                                            s
                                        } else if !raw_title.is_empty() {
                                            raw_title.to_string()
                                        } else {
                                            raw_name.clone().unwrap_or_default()
                                        }
                                    };
                                    let cat_key = if !tool_kind.is_empty() {
                                        tool_kind
                                    } else {
                                        raw_name.as_deref().unwrap_or(&tool_name)
                                    };
                                    let category = classify_tool_name(cat_key, raw_input.as_ref());
                                    let files = merge_unique_files(
                                        extract_touched_files(&tool_name, raw_input.as_ref()).all,
                                        extract_locations(update.get("locations")),
                                    );
                                    let inp = format_tool_input_bounded(raw_input.as_ref());
                                    let parent_call_id = extract_acp_parent_call_id(update);
                                    let command =
                                        extract_command_from_raw_input(raw_input.as_ref());

                                    turn.active_tools.insert(
                                        call_id.clone(),
                                        ActiveToolState {
                                            call_id: call_id.clone(),
                                            parent_call_id: parent_call_id.clone(),
                                            tool_name: tool_name.clone(),
                                            raw_name: raw_name.clone(),
                                            category,
                                            summary: summary.clone(),
                                            started_at: now_ms(),
                                            files: files.clone(),
                                            raw_input: raw_input.clone(),
                                            command,
                                            mgs_command: None,
                                            ended: false,
                                            answered_synthetically: false,
                                            synthetic_answer_summary: None,
                                        },
                                    );

                                    if let Some(cb) = &turn.options.on_trace_event {
                                        actions.push(DeferredAction::Trace(
                                            cb.clone(),
                                            RunTraceEventPayload::ToolStart {
                                                turn_index: turn.turn_index.max(1),
                                                call_id: call_id.clone(),
                                                parent_call_id,
                                                tool_name: tool_name.clone(),
                                                category,
                                                summary,
                                                input_text: inp.text,
                                                input_truncated: inp.truncated,
                                                files_touched: (!files.is_empty()).then_some(files),
                                                mgs_command: None,
                                            },
                                        ));
                                    }

                                    let initial_status = update
                                        .get("status")
                                        .and_then(Value::as_str)
                                        .map(str::to_ascii_lowercase)
                                        .unwrap_or_default();
                                    if initial_status == "pending"
                                        && is_agy_ask_question_tool(raw_name.as_deref(), &tool_name)
                                        && let Some(ri) = raw_input
                                    {
                                        actions.push(
                                            DeferredAction::ScheduleSyntheticAskQuestion {
                                                turn_id: turn.turn_id,
                                                call_id,
                                                raw_input: ri,
                                            },
                                        );
                                    }
                                }
                            }
                            "tool_call_update" => {
                                emit_content_images(turn, update.get("content"), &mut actions);
                                let call_id = update
                                    .get("toolCallId")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                let status = update
                                    .get("status")
                                    .and_then(Value::as_str)
                                    .map(str::to_ascii_lowercase)
                                    .unwrap_or_default();
                                let is_terminal =
                                    matches!(status.as_str(), "completed" | "failed" | "cancelled");

                                if !call_id.is_empty() && !turn.active_tools.contains_key(&call_id)
                                {
                                    flush_buffers(turn, &mut actions);
                                    let raw_title = update
                                        .get("title")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .unwrap_or("");
                                    let raw_name = update
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(ToString::to_string);
                                    let tool_kind =
                                        update.get("kind").and_then(Value::as_str).unwrap_or("");
                                    let tool_name = if !raw_title.is_empty() {
                                        raw_title.to_string()
                                    } else if let Some(rn) = &raw_name {
                                        rn.clone()
                                    } else if !tool_kind.is_empty() {
                                        tool_kind.to_string()
                                    } else {
                                        "tool".to_string()
                                    };
                                    turn.reply_tracker.on_tool_call(Some(
                                        raw_name.as_deref().unwrap_or(&tool_name),
                                    ));
                                    let raw_input = update
                                        .get("rawInput")
                                        .or_else(|| update.get("args"))
                                        .cloned();
                                    let summary = {
                                        let s = summarize_tool_input(raw_input.as_ref());
                                        if !s.is_empty() {
                                            s
                                        } else if !raw_title.is_empty() {
                                            raw_title.to_string()
                                        } else {
                                            raw_name.clone().unwrap_or_default()
                                        }
                                    };
                                    let cat_key = if !tool_kind.is_empty() {
                                        tool_kind
                                    } else {
                                        raw_name.as_deref().unwrap_or(&tool_name)
                                    };
                                    let category = classify_tool_name(cat_key, raw_input.as_ref());
                                    let files = merge_unique_files(
                                        extract_touched_files(&tool_name, raw_input.as_ref()).all,
                                        extract_locations(update.get("locations")),
                                    );
                                    let inp = format_tool_input_bounded(raw_input.as_ref());
                                    let parent_call_id = extract_acp_parent_call_id(update);
                                    let command =
                                        extract_command_from_raw_input(raw_input.as_ref());

                                    ensure_turn_started(turn, &mut actions);
                                    turn.active_tools.insert(
                                        call_id.clone(),
                                        ActiveToolState {
                                            call_id: call_id.clone(),
                                            parent_call_id: parent_call_id.clone(),
                                            tool_name: tool_name.clone(),
                                            raw_name,
                                            category,
                                            summary: summary.clone(),
                                            started_at: now_ms(),
                                            files: files.clone(),
                                            raw_input,
                                            command,
                                            mgs_command: None,
                                            ended: false,
                                            answered_synthetically: false,
                                            synthetic_answer_summary: None,
                                        },
                                    );
                                    if let Some(cb) = &turn.options.on_trace_event {
                                        actions.push(DeferredAction::Trace(
                                            cb.clone(),
                                            RunTraceEventPayload::ToolStart {
                                                turn_index: turn.turn_index.max(1),
                                                call_id: call_id.clone(),
                                                parent_call_id,
                                                tool_name,
                                                category,
                                                summary,
                                                input_text: inp.text,
                                                input_truncated: inp.truncated,
                                                files_touched: (!files.is_empty()).then_some(files),
                                                mgs_command: None,
                                            },
                                        ));
                                    }
                                }

                                let mut pending_synthetic: Option<Value> = None;
                                let mut terminal_ready = false;
                                let turn_index_now = turn.turn_index.max(1);
                                let trace_cb = turn.options.on_trace_event.clone();

                                if !call_id.is_empty()
                                    && let Some(target_tool) = turn.active_tools.get_mut(&call_id)
                                    && !target_tool.ended
                                {
                                    if target_tool.parent_call_id.is_none() {
                                        target_tool.parent_call_id =
                                            extract_acp_parent_call_id(update);
                                    }
                                    let upd_raw_name = update
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(ToString::to_string);
                                    if target_tool.raw_name.is_none() {
                                        target_tool.raw_name = upd_raw_name.clone();
                                    }
                                    let effective_raw_name =
                                        upd_raw_name.as_deref().or(target_tool.raw_name.as_deref());
                                    let effective_raw_input = update
                                        .get("rawInput")
                                        .or_else(|| update.get("args"))
                                        .cloned()
                                        .or_else(|| target_tool.raw_input.clone());
                                    if target_tool.raw_input.is_none() {
                                        target_tool.raw_input = effective_raw_input.clone();
                                    }
                                    if status == "pending"
                                        && is_agy_ask_question_tool(
                                            effective_raw_name,
                                            &target_tool.tool_name,
                                        )
                                    {
                                        pending_synthetic = effective_raw_input;
                                    }
                                    if !is_terminal
                                        && (status == "in_progress"
                                            || update.get("content").is_some_and(Value::is_array))
                                    {
                                        let progress_text =
                                            if update.get("content").is_some_and(Value::is_array) {
                                                extract_acp_content_text(update.get("content"))
                                                    .trim()
                                                    .to_string()
                                            } else {
                                                String::new()
                                            };
                                        let status_title = update
                                            .get("title")
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                            .unwrap_or("");
                                        if (!progress_text.is_empty() || !status_title.is_empty())
                                            && let Some(cb) = &trace_cb
                                        {
                                            actions.push(DeferredAction::Trace(
                                                cb.clone(),
                                                RunTraceEventPayload::ToolProgress {
                                                    turn_index: turn_index_now,
                                                    call_id: target_tool.call_id.clone(),
                                                    output_delta: (!progress_text.is_empty()).then(
                                                        || truncate_chars(&progress_text, 512),
                                                    ),
                                                    status_text: (!status_title.is_empty()
                                                        && status_title != target_tool.tool_name)
                                                        .then(|| truncate_chars(status_title, 200)),
                                                },
                                            ));
                                        }
                                    }
                                    if is_terminal {
                                        terminal_ready = true;
                                    }
                                }

                                if let Some(ri) = pending_synthetic {
                                    actions.push(DeferredAction::ScheduleSyntheticAskQuestion {
                                        turn_id: turn.turn_id,
                                        call_id: call_id.clone(),
                                        raw_input: ri,
                                    });
                                }

                                if terminal_ready {
                                    clear_synthetic_timers(turn, Some(&call_id));
                                    invalidate_synthetic_question(
                                        turn,
                                        &call_id,
                                        DriverElicitationResolveSource::ServerResolved,
                                        &mut actions,
                                    );
                                    if let Some(target_tool) = turn.active_tools.get_mut(&call_id) {
                                        target_tool.ended = true;
                                        let raw_out: Option<Value> = if target_tool
                                            .answered_synthetically
                                            && target_tool.synthetic_answer_summary.is_some()
                                        {
                                            target_tool
                                                .synthetic_answer_summary
                                                .clone()
                                                .map(Value::String)
                                        } else if let Some(ro) = update.get("rawOutput") {
                                            Some(ro.clone())
                                        } else if update
                                            .get("content")
                                            .and_then(Value::as_array)
                                            .is_some_and(|a| !a.is_empty())
                                        {
                                            Some(Value::String(extract_acp_content_text(
                                                update.get("content"),
                                            )))
                                        } else {
                                            None
                                        };
                                        let bounded_out =
                                            format_tool_output_bounded(raw_out.as_ref());
                                        let parsed_exit_code =
                                            if target_tool.category == RunToolCategory::Bash {
                                                parse_acp_command_exit_code(raw_out.as_ref())
                                            } else {
                                                None
                                            };
                                        let is_error = if target_tool.answered_synthetically {
                                            false
                                        } else {
                                            status == "failed"
                                                || status == "cancelled"
                                                || parsed_exit_code.is_some_and(|code| code != 0)
                                        };
                                        let files = merge_unique_files(
                                            target_tool.files.clone(),
                                            extract_locations(update.get("locations")),
                                        );
                                        let duration_ms =
                                            now_ms().saturating_sub(target_tool.started_at).max(0)
                                                as u64;

                                        if let Some(cb) = &turn.options.on_trace_event {
                                            actions.push(DeferredAction::Trace(
                                                cb.clone(),
                                                RunTraceEventPayload::ToolEnd {
                                                    turn_index: turn.turn_index.max(1),
                                                    call_id: target_tool.call_id.clone(),
                                                    parent_call_id: target_tool
                                                        .parent_call_id
                                                        .clone(),
                                                    tool_name: target_tool.tool_name.clone(),
                                                    category: target_tool.category,
                                                    summary: target_tool.summary.clone(),
                                                    output: bounded_out.output,
                                                    output_bytes: bounded_out.output_bytes,
                                                    output_truncated: bounded_out.output_truncated,
                                                    is_error: is_error.then_some(true),
                                                    exit_code: parsed_exit_code,
                                                    duration_ms: Some(duration_ms),
                                                    files_touched: (!files.is_empty())
                                                        .then_some(files),
                                                    mgs_command: target_tool.mgs_command.clone(),
                                                },
                                            ));
                                        }
                                        if let Some(cb) = &turn.options.on_display_text {
                                            let suffix = if target_tool.summary.is_empty() {
                                                String::new()
                                            } else {
                                                format!(" ({})", target_tool.summary)
                                            };
                                            actions.push(DeferredAction::Display(
                                                cb.clone(),
                                                format!(
                                                    "🔧 调用工具: {}{suffix}\n",
                                                    target_tool.tool_name
                                                ),
                                            ));
                                        }
                                    }
                                }
                            }
                            "plan" => {
                                if let Some(entries) =
                                    update.get("entries").and_then(Value::as_array)
                                    && !entries.is_empty()
                                {
                                    let lines: Vec<String> = entries
                                        .iter()
                                        .filter_map(|e| {
                                            let rec = e.as_object()?;
                                            let status = rec
                                                .get("status")
                                                .and_then(Value::as_str)
                                                .unwrap_or("pending");
                                            let content = rec
                                                .get("content")
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .unwrap_or("");
                                            (!content.is_empty())
                                                .then(|| format!("[{status}] {content}"))
                                        })
                                        .collect();
                                    if !lines.is_empty() {
                                        let formatted = format!("📋 Plan:\n{}", lines.join("\n"));
                                        if let Some(cb) = &turn.options.on_display_text {
                                            actions.push(DeferredAction::Display(
                                                cb.clone(),
                                                format!("{formatted}\n"),
                                            ));
                                        }
                                        if let Some(cb) = &turn.options.on_trace_event {
                                            actions.push(DeferredAction::Trace(
                                                cb.clone(),
                                                RunTraceEventPayload::Thinking {
                                                    turn_index: turn.turn_index.max(1),
                                                    text: formatted,
                                                    duration_ms: None,
                                                    truncated: None,
                                                },
                                            ));
                                        }
                                    }
                                }
                            }
                            "compaction_update" | "compaction_summary_chunk" => {
                                let summary = update
                                    .get("summary")
                                    .and_then(Value::as_str)
                                    .or_else(|| update.get("text").and_then(Value::as_str))
                                    .map(|s| truncate_chars(s, 500));
                                let after_tokens = to_safe_count(
                                    update
                                        .get("afterTokens")
                                        .or_else(|| update.get("after_tokens")),
                                );
                                if let Some(cb) = &turn.options.on_trace_event {
                                    actions.push(DeferredAction::Trace(
                                        cb.clone(),
                                        RunTraceEventPayload::ContextCompaction {
                                            turn_index: turn.turn_index.max(1),
                                            mode: CompactionMode::Explicit,
                                            before_tokens: None,
                                            after_tokens: (after_tokens > 0)
                                                .then_some(after_tokens),
                                            reclaimed_tokens: None,
                                            summary,
                                        },
                                    ));
                                }
                            }
                            "usage_update" => {
                                let used = to_safe_count(update.get("used"));
                                let size = to_safe_count(update.get("size"));
                                if used > 0 {
                                    updated_context_tokens = Some(used);
                                }
                                let meta_agy = update
                                    .get("_meta")
                                    .and_then(Value::as_object)
                                    .and_then(|m| m.get("antigravity"))
                                    .and_then(Value::as_object);
                                let raw_usage = meta_agy
                                    .and_then(|a| a.get("turnUsage"))
                                    .and_then(Value::as_object)
                                    .or_else(|| update.get("usage").and_then(Value::as_object))
                                    .unwrap_or(update);
                                let normalized = normalize_acp_usage(raw_usage);
                                if let Some(ref u) = normalized {
                                    turn.round_usage = Some(u.clone());
                                }
                                if (used > 0 || size > 0 || normalized.is_some())
                                    && let Some(cb) = &turn.options.on_context_usage
                                {
                                    actions.push(DeferredAction::ContextUsage(
                                        cb.clone(),
                                        ContextUsageUpdate {
                                            context_tokens: (used > 0).then_some(used),
                                            context_window: (size > 0).then_some(size),
                                            usage: normalized,
                                        },
                                    ));
                                }
                            }
                            _ => {}
                        }
                    }

                    if let Some(used) = updated_context_tokens
                        && let Some(active) = st.active_session.as_mut()
                    {
                        active.latest_context_tokens = Some(used);
                    }
                }
            }
        }

        run_deferred_actions(actions, Some(self));
    }

    fn handle_line(self: &Arc<Self>, raw_line: &str) {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(Value::Object(msg)) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };

        let activity_cb = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.current_turn
                .as_ref()
                .and_then(|t| t.options.on_activity.clone())
        };
        if let Some(cb) = activity_cb {
            cb();
        }

        let id_val = msg.get("id").filter(|v| !v.is_null()).cloned();
        let method = msg.get("method").and_then(Value::as_str);

        // Server -> Client JSON-RPC request
        if let (Some(id), Some(method_name)) = (id_val.clone(), method) {
            let params = msg
                .get("params")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if method_name == "session/request_permission" {
                self.handle_permission_request(id, params);
            } else if method_name == "elicitation/create" {
                self.handle_elicitation_request(id, params);
            } else {
                self.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {
                        "code": -32601,
                        "message": format!("Unsupported client method: {method_name}"),
                    },
                }));
            }
            return;
        }

        // Response to one of our requests
        if let (Some(id), None) = (id_val, method) {
            let id_num = id
                .as_i64()
                .or_else(|| id.as_u64().and_then(|u| i64::try_from(u).ok()))
                .or_else(|| id.as_str().and_then(|s| s.parse::<i64>().ok()));
            let Some(id_num) = id_num else {
                return;
            };
            let req = {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                st.pending.remove(&id_num)
            };
            let Some(req) = req else {
                return;
            };
            if let Some(err_val) = msg.get("error").filter(|v| v.is_object()) {
                let err_rec = err_val.as_object().unwrap();
                let err_msg = err_rec
                    .get("message")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .unwrap_or_else(|| err_val.to_string());
                let rpc_code = err_rec.get("code").and_then(Value::as_i64);
                let _ = req.tx.send(Err(RpcError::new(
                    format!("{}: {err_msg}", req.method),
                    rpc_code,
                )));
            } else {
                let result = msg.get("result").cloned().unwrap_or(Value::Null);
                let _ = req.tx.send(Ok(result));
            }
            return;
        }

        // Notification
        if method == Some("session/update") {
            let params = msg
                .get("params")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            self.handle_session_update(&params);
        }
    }

    fn on_process_exit(&self, code: Option<i32>, error_detail: Option<String>) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.child_exited = true;
        st.closed = true;
        st.tainted = true;
        st.clear_title_watch();
        let expected_shutdown = st.current_turn.as_ref().is_none_or(|t| t.run_finished);
        if let Some(turn) = st.current_turn.as_mut() {
            turn.run_finished = true;
            turn.prompt_active = false;
        }
        if !st.pending.is_empty() || !expected_shutdown {
            let msg = match error_detail {
                Some(e) => e,
                None => {
                    let code_label = code
                        .map(|c| c.to_string())
                        .unwrap_or_else(|| "null".to_string());
                    let stderr_note = st.stderr_tail.trim();
                    if stderr_note.is_empty() {
                        format!(
                            "{} exited unexpectedly (code={code_label})",
                            self.profile.log_name
                        )
                    } else {
                        format!(
                            "{} exited unexpectedly (code={code_label}): {}",
                            self.profile.log_name,
                            truncate_chars(stderr_note, 400)
                        )
                    }
                }
            };
            st.reject_all_pending(RpcError::new(msg, None));
        }
    }

    fn dispose_async(&self, grace_ms: u64, on_settled: Option<Box<dyn FnOnce() + Send>>) {
        let mut actions = Vec::new();
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.clear_title_watch();
            if let Some(turn) = st.current_turn.as_mut() {
                clear_synthetic_timers(turn, None);
                invalidate_all_synthetic_questions(
                    turn,
                    DriverElicitationResolveSource::RunCleanup,
                    &mut actions,
                );
                turn.run_finished = true;
                turn.prompt_active = false;
            }
            st.closed = true;
            st.tainted = true;
            st.current_turn = None;
            st.reject_all_pending(RpcError::new(
                format!("{} disposed", self.profile.log_name),
                None,
            ));
        }
        run_deferred_actions(actions, None);
        let _ = self.writer_tx.send(WriterCommand::Close);
        let _ = self.dispose_tx.send(DisposeRequest {
            grace_ms,
            on_settled,
        });
    }
}

fn merge_unique_files(first: Vec<String>, second: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in first.into_iter().chain(second) {
        if out.len() >= 24 {
            break;
        }
        if seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}

/// Long-lived L1 ACP JSON-RPC 2.0 connection managing child lifecycle, protocol handshake,
/// warm `activeSession` fencing, and per-turn L2 `AcpTurnBinding` isolation.
#[derive(Clone)]
pub struct AcpClientConnection {
    inner: Arc<AcpConnectionInner>,
}

impl AcpClientConnection {
    pub fn new(mut child: tokio::process::Child, profile: AcpHarnessProfile) -> Self {
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<WriterCommand>();
        let (dispose_tx, mut dispose_rx) = mpsc::unbounded_channel::<DisposeRequest>();

        let inner = Arc::new(AcpConnectionInner {
            pid,
            profile,
            writer_tx,
            dispose_tx,
            state: Mutex::new(AcpConnState::new()),
        });

        // Dedicated stdin writer task (FIFO line ordering, closes stdin immediately on Close).
        tokio::spawn(async move {
            let Some(mut stdin_pipe) = stdin else {
                return;
            };
            while let Some(cmd) = writer_rx.recv().await {
                match cmd {
                    WriterCommand::Line(line) => {
                        if stdin_pipe.write_all(line.as_bytes()).await.is_err() {
                            break;
                        }
                        let _ = stdin_pipe.flush().await;
                    }
                    WriterCommand::Close => {
                        let _ = stdin_pipe.shutdown().await;
                        break;
                    }
                }
            }
        });

        // Drain stderr into a bounded buffer so child processes never deadlock on pipe capacity.
        if let Some(mut err_pipe) = stderr {
            let inner_err = Arc::clone(&inner);
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                loop {
                    match err_pipe.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let chunk = String::from_utf8_lossy(&buf[..n]);
                            let mut st = inner_err.state.lock().unwrap_or_else(|e| e.into_inner());
                            st.stderr_tail.push_str(&chunk);
                            if st.stderr_tail.len() > 4096 {
                                let keep_from = st.stderr_tail.len() - 4096;
                                let mut boundary = keep_from;
                                while boundary < st.stderr_tail.len()
                                    && !st.stderr_tail.is_char_boundary(boundary)
                                {
                                    boundary += 1;
                                }
                                st.stderr_tail.drain(..boundary);
                            }
                        }
                    }
                }
            });
        }

        // Dedicated stdout JSON-RPC LineFramer reader task.
        let (stdout_eof_tx, mut stdout_eof_rx) = watch::channel(stdout.is_none());
        if let Some(mut out_pipe) = stdout {
            let inner_out = Arc::clone(&inner);
            tokio::spawn(async move {
                let inner_for_line = Arc::clone(&inner_out);
                let inner_for_act = Arc::clone(&inner_out);
                let on_activity: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                    let cb = {
                        let st = inner_for_act
                            .state
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        st.current_turn
                            .as_ref()
                            .and_then(|t| t.options.on_activity.clone())
                    };
                    if let Some(f) = cb {
                        f();
                    }
                });
                let mut framer = LineFramer::new(
                    move |line| {
                        inner_for_line.handle_line(line);
                    },
                    Some(on_activity),
                    None,
                );
                let mut buf = [0u8; 8192];
                loop {
                    match out_pipe.read(&mut buf).await {
                        Ok(0) => {
                            framer.flush();
                            break;
                        }
                        Ok(n) => {
                            framer.push(&buf[..n]);
                        }
                        Err(_) => {
                            framer.flush();
                            break;
                        }
                    }
                }
                let _ = stdout_eof_tx.send(true);
            });
        }

        // Child lifecycle + process-group terminator task (mirrors `createAcpProcessTerminator`).
        {
            let inner_life = Arc::clone(&inner);
            tokio::spawn(async move {
                let mut child_exited = false;
                let mut settled = false;
                let mut settled_callbacks: Vec<Box<dyn FnOnce() + Send>> = Vec::new();
                let mut grace_deadline: Option<tokio::time::Instant> = None;

                let fire_settled = |settled: &mut bool, cbs: &mut Vec<Box<dyn FnOnce() + Send>>| {
                    if *settled {
                        return;
                    }
                    *settled = true;
                    for cb in cbs.drain(..) {
                        cb();
                    }
                };

                loop {
                    if !child_exited {
                        let wait_sleep = grace_deadline.map(tokio::time::sleep_until);
                        tokio::select! {
                            status_res = child.wait() => {
                                child_exited = true;
                                // Allow the stdout reader to finish draining buffered pipe output
                                // (Node's `close` vs `exit` semantics) before rejecting pending RPCs.
                                let _ = tokio::time::timeout(
                                    Duration::from_millis(200),
                                    stdout_eof_rx.wait_for(|done| *done),
                                )
                                .await;
                                match status_res {
                                    Ok(status) => inner_life.on_process_exit(status.code(), None),
                                    Err(err) => inner_life.on_process_exit(None, Some(err.to_string())),
                                }
                                if let Some(p) = pid {
                                    if grace_deadline.is_some() && is_group_gone(p, true) {
                                        fire_settled(&mut settled, &mut settled_callbacks);
                                        break;
                                    }
                                } else {
                                    fire_settled(&mut settled, &mut settled_callbacks);
                                    break;
                                }
                            }
                            maybe_req = dispose_rx.recv() => {
                                let Some(req) = maybe_req else {
                                    break;
                                };
                                if let Some(cb) = req.on_settled {
                                    if settled {
                                        cb();
                                    } else {
                                        settled_callbacks.push(cb);
                                    }
                                }
                                if settled {
                                    continue;
                                }
                                let Some(p) = pid else {
                                    fire_settled(&mut settled, &mut settled_callbacks);
                                    break;
                                };
                                if is_group_gone(p, child_exited) {
                                    fire_settled(&mut settled, &mut settled_callbacks);
                                    break;
                                }
                                if req.grace_ms == 0 {
                                    grace_deadline = Some(tokio::time::Instant::now());
                                } else if grace_deadline.is_none() {
                                    grace_deadline = Some(
                                        tokio::time::Instant::now() + Duration::from_millis(req.grace_ms),
                                    );
                                }
                            }
                            _ = async {
                                if let Some(s) = wait_sleep {
                                    s.await;
                                } else {
                                    std::future::pending::<()>().await;
                                }
                            } => {
                                // Grace period elapsed; escalate to SIGTERM -> SIGKILL below.
                                break;
                            }
                        }
                    } else {
                        // Child already exited; wait briefly for dispose request if not yet requested.
                        if grace_deadline.is_some() {
                            break;
                        }
                        let Some(req) = dispose_rx.recv().await else {
                            break;
                        };
                        if let Some(cb) = req.on_settled {
                            settled_callbacks.push(cb);
                        }
                        let Some(p) = pid else {
                            fire_settled(&mut settled, &mut settled_callbacks);
                            break;
                        };
                        if is_group_gone(p, true) {
                            fire_settled(&mut settled, &mut settled_callbacks);
                            break;
                        }
                        if req.grace_ms == 0 {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(req.grace_ms)).await;
                        break;
                    }
                }

                // Escalation phase: SIGTERM -> poll 50ms up to 1000ms -> SIGKILL -> poll 50ms up to 2000ms.
                if !settled {
                    let Some(p) = pid else {
                        fire_settled(&mut settled, &mut settled_callbacks);
                        return;
                    };
                    #[cfg(unix)]
                    {
                        send_process_group_signal(p, child_exited, libc::SIGTERM);
                    }
                    #[cfg(windows)]
                    {
                        send_windows_terminate(p, false);
                    }
                    if !child_exited && matches!(child.try_wait(), Ok(Some(_))) {
                        child_exited = true;
                    }
                    if is_group_gone(p, child_exited) {
                        fire_settled(&mut settled, &mut settled_callbacks);
                        return;
                    }

                    let kill_deadline = tokio::time::Instant::now() + Duration::from_millis(1000);
                    while tokio::time::Instant::now() < kill_deadline {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        if !child_exited && matches!(child.try_wait(), Ok(Some(_))) {
                            child_exited = true;
                        }
                        if is_group_gone(p, child_exited) {
                            fire_settled(&mut settled, &mut settled_callbacks);
                            return;
                        }
                    }

                    #[cfg(unix)]
                    {
                        if !send_process_group_signal(p, child_exited, libc::SIGKILL)
                            && !child_exited
                        {
                            let _ = child.start_kill();
                        }
                    }
                    #[cfg(windows)]
                    {
                        send_windows_terminate(p, true);
                        if !child_exited {
                            let _ = child.start_kill();
                        }
                    }

                    if !child_exited && matches!(child.try_wait(), Ok(Some(_))) {
                        child_exited = true;
                    }
                    if is_group_gone(p, child_exited) {
                        fire_settled(&mut settled, &mut settled_callbacks);
                        return;
                    }

                    let max_poll_deadline =
                        tokio::time::Instant::now() + Duration::from_millis(2000);
                    while tokio::time::Instant::now() < max_poll_deadline {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        if !child_exited && matches!(child.try_wait(), Ok(Some(_))) {
                            child_exited = true;
                        }
                        if is_group_gone(p, child_exited) {
                            fire_settled(&mut settled, &mut settled_callbacks);
                            return;
                        }
                    }
                    if !child_exited && matches!(child.try_wait(), Ok(Some(_))) {
                        child_exited = true;
                    }
                    if is_group_gone(p, child_exited) {
                        fire_settled(&mut settled, &mut settled_callbacks);
                    }
                }
            });
        }

        Self { inner }
    }

    pub fn pid(&self) -> Option<u32> {
        self.inner.pid
    }

    pub fn profile(&self) -> &AcpHarnessProfile {
        &self.inner.profile
    }

    pub fn initialized(&self) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .initialized
    }

    pub fn supports_plan_switch(&self) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_session
            .as_ref()
            .is_some_and(|s| s.available_mode_ids.iter().any(|m| m == "plan"))
    }

    pub fn active_session_id(&self) -> Option<String> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_session
            .as_ref()
            .map(|s| s.session_id.clone())
    }

    pub fn is_reusable(&self) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_reusable()
    }

    pub fn mark_tainted(&self) {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tainted = true;
    }

    /// Returns a future that resolves once the in-flight initial `session/list` title lookup settles
    /// (if any), allowing one-shot drivers to wait before closing stdin/disposing.
    pub fn get_pending_title_lookup(&self) -> Option<Pin<Box<dyn Future<Output = ()> + Send>>> {
        let mut rx = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending_title_lookup_rx
            .clone()?;
        Some(Box::pin(async move {
            let _ = rx.wait_for(|done| *done).await;
        }))
    }

    pub fn dispose_async(
        &self,
        grace_ms: Option<u64>,
        on_settled: Option<Box<dyn FnOnce() + Send>>,
    ) {
        self.inner
            .dispose_async(grace_ms.unwrap_or(300), on_settled);
    }

    pub fn execute_turn(&self, options: AcpSessionOptions) -> AcpHandle {
        let options = Arc::new(options);
        let turn_id = {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.current_turn.is_some() {
                panic!(
                    "{} connection already has an active turn",
                    self.inner.profile.log_name
                );
            }
            let id = st.next_turn_id;
            st.next_turn_id += 1;
            st.current_turn = Some(AcpTurnBinding::new(id, Arc::clone(&options)));
            id
        };

        let (done_watch_tx, done_watch_rx) = watch::channel(false);
        let (done_tx, done_rx) = oneshot::channel::<DriverRunResult>();

        let inner_proto = Arc::clone(&self.inner);
        let options_proto = Arc::clone(&options);
        tokio::spawn(async move {
            let result = run_acp_turn_protocol(inner_proto, turn_id, options_proto).await;
            let _ = done_watch_tx.send(true);
            let _ = done_tx.send(result);
        });

        let inner_cancel = Arc::clone(&self.inner);
        let hard_cancel: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let mut actions = Vec::new();
            let cancel_payload = {
                let mut st = inner_cancel.state.lock().unwrap_or_else(|e| e.into_inner());
                st.tainted = true;
                let active_sid = st.active_session.as_ref().map(|a| a.session_id.clone());
                if let Some(turn) = st.current_turn.as_mut()
                    && turn.turn_id == turn_id
                {
                    clear_synthetic_timers(turn, None);
                    invalidate_all_synthetic_questions(
                        turn,
                        DriverElicitationResolveSource::RunCleanup,
                        &mut actions,
                    );
                    turn.cancelled = true;
                    turn.run_finished = true;
                    turn.prompt_active = false;
                    turn.steer_cancel_in_flight = false;
                    turn.pending_steers.clear();
                }
                st.reject_all_pending(RpcError::new("cancelled", None));
                active_sid.map(|sid| {
                    json!({
                        "jsonrpc": "2.0",
                        "method": "session/cancel",
                        "params": { "sessionId": sid },
                    })
                })
            };
            run_deferred_actions(actions, None);
            if let Some(payload) = cancel_payload {
                inner_cancel.write_json_line(&payload);
            }
        });

        let inner_steer = Arc::clone(&self.inner);
        let steer_fn: BoxSteerFn = Arc::new(move |input: SteerInput| {
            let inner_s = Arc::clone(&inner_steer);
            Box::pin(async move {
                let mut actions = Vec::new();
                let (result, cancel_payload) = {
                    let mut st = inner_s.state.lock().unwrap_or_else(|e| e.into_inner());
                    let closed = st.closed;
                    let active_sid = st.active_session.as_ref().map(|a| a.session_id.clone());
                    let Some(turn) = st.current_turn.as_mut() else {
                        return SteerResult {
                            accepted: false,
                            mode: SteerMode::CancelAndContinue,
                            turn_index: None,
                            reason: Some(SteerRejectReason::NotRunning),
                            detail: None,
                        };
                    };
                    if closed || turn.cancelled || turn.run_finished || turn.turn_id != turn_id {
                        return SteerResult {
                            accepted: false,
                            mode: SteerMode::CancelAndContinue,
                            turn_index: None,
                            reason: Some(SteerRejectReason::NotRunning),
                            detail: None,
                        };
                    }
                    let Some(sid) = active_sid else {
                        return SteerResult {
                            accepted: false,
                            mode: SteerMode::CancelAndContinue,
                            turn_index: None,
                            reason: Some(SteerRejectReason::Initializing),
                            detail: None,
                        };
                    };
                    if !turn.prompt_dispatched {
                        return SteerResult {
                            accepted: false,
                            mode: SteerMode::CancelAndContinue,
                            turn_index: None,
                            reason: Some(SteerRejectReason::Initializing),
                            detail: None,
                        };
                    }
                    if !turn.prompt_active && !turn.steer_cancel_in_flight {
                        return SteerResult {
                            accepted: false,
                            mode: SteerMode::CancelAndContinue,
                            turn_index: None,
                            reason: Some(SteerRejectReason::TurnCompleted),
                            detail: None,
                        };
                    }

                    clear_synthetic_timers(turn, None);
                    let superseded_ids: Vec<String> =
                        turn.active_synthetic_questions.keys().cloned().collect();
                    let summary_text = format!(
                        "已通过直接输入回复：{}",
                        truncate_chars(input.text.trim(), 200)
                    );
                    for cid in superseded_ids {
                        if let Some(tool) = turn.active_tools.get_mut(&cid)
                            && !tool.ended
                        {
                            tool.answered_synthetically = true;
                            tool.synthetic_answer_summary = Some(summary_text.clone());
                        }
                        invalidate_synthetic_question(
                            turn,
                            &cid,
                            DriverElicitationResolveSource::SupersededBySteer,
                            &mut actions,
                        );
                    }
                    turn.pending_steers.push(PendingSteer {
                        _steer_id: input.steer_id,
                        text: input.text,
                    });
                    let cancel_payload = if !turn.steer_cancel_in_flight && turn.prompt_active {
                        turn.steer_cancel_in_flight = true;
                        Some(json!({
                            "jsonrpc": "2.0",
                            "method": "session/cancel",
                            "params": { "sessionId": sid },
                        }))
                    } else {
                        None
                    };
                    (
                        SteerResult {
                            accepted: true,
                            mode: SteerMode::CancelAndContinue,
                            turn_index: Some(turn.turn_index.max(1)),
                            reason: None,
                            detail: None,
                        },
                        cancel_payload,
                    )
                };
                run_deferred_actions(actions, Some(&inner_s));
                if let Some(payload) = cancel_payload {
                    inner_s.write_json_line(&payload);
                }
                result
            })
        });

        let inner_int = Arc::clone(&self.inner);
        let hard_cancel_for_int = Arc::clone(&hard_cancel);
        let graceful_interrupt_fn: BoxGracefulInterruptFn = Arc::new(
            move |grace_ms, on_before_interrupt, on_before_hard_cancel| {
                let inner_i = Arc::clone(&inner_int);
                let hc = Arc::clone(&hard_cancel_for_int);
                let mut watch_rx = done_watch_rx.clone();
                Box::pin(async move {
                    let already_finished = {
                        let mut st = inner_i.state.lock().unwrap_or_else(|e| e.into_inner());
                        st.tainted = true;
                        match st.current_turn.as_mut() {
                            Some(turn) if turn.turn_id == turn_id => {
                                if turn.run_finished {
                                    true
                                } else {
                                    turn.interrupting = true;
                                    clear_synthetic_timers(turn, None);
                                    turn.pending_steers.clear();
                                    false
                                }
                            }
                            _ => true,
                        }
                    };
                    if already_finished {
                        return true;
                    }
                    if let Some(cb) = on_before_interrupt {
                        cb();
                    }
                    // Yield so resolved elicitation responses flush to `writer_tx` BEFORE `session/cancel`.
                    tokio::task::yield_now().await;
                    tokio::task::yield_now().await;

                    let cancel_payload = {
                        let st = inner_i.state.lock().unwrap_or_else(|e| e.into_inner());
                        let finished = st
                            .current_turn
                            .as_ref()
                            .is_none_or(|t| t.turn_id != turn_id || t.run_finished);
                        if finished {
                            return true;
                        }
                        if !st.closed {
                            st.active_session.as_ref().map(|a| {
                                json!({
                                    "jsonrpc": "2.0",
                                    "method": "session/cancel",
                                    "params": { "sessionId": a.session_id },
                                })
                            })
                        } else {
                            None
                        }
                    };
                    if let Some(payload) = cancel_payload {
                        inner_i.write_json_line(&payload);
                    }

                    let wait_ms = grace_ms.unwrap_or(4000).max(100);
                    let settled = tokio::time::timeout(
                        Duration::from_millis(wait_ms),
                        watch_rx.wait_for(|done| *done),
                    )
                    .await
                    .is_ok();

                    if !settled {
                        if let Some(cb) = on_before_hard_cancel {
                            cb();
                        }
                        hc();
                    }
                    settled
                })
            },
        );

        let done = Box::pin(async move {
            done_rx.await.unwrap_or_else(|_| DriverRunResult {
                exit_code: Some(1),
                session_id: None,
                error_message: Some("ACP turn task aborted".to_string()),
                handshake_failed: Some(false),
                resumed: None,
                reusable: Some(false),
            })
        });

        AcpHandle {
            done,
            cancel_fn: hard_cancel,
            graceful_interrupt_fn,
            steer_fn,
        }
    }
}

/// Convenience factory mirroring TS `createAcpClientConnection`.
pub fn create_acp_client_connection(
    child: tokio::process::Child,
    profile: AcpHarnessProfile,
) -> AcpClientConnection {
    AcpClientConnection::new(child, profile)
}

// ============================================================================
// Turn Protocol Execution (mirrors `runProtocol` in `acp_driver.ts`)
// ============================================================================

fn strip_effort_suffix(model: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)-(minimal|low|medium|high|xhigh|max)$").unwrap());
    re.replace(model, "").into_owned()
}

fn resolve_turn_config_selection(
    profile: &AcpHarnessProfile,
    options: &AcpSessionOptions,
) -> AcpConfigSelection {
    // Dynamic per-turn resolution for Custom ACP so warm-pooled workers honor model switches
    // and agent `default_model` fallbacks without closure capture on `AcpHarnessProfile`.
    if profile.harness == HarnessId::Acp {
        let agent_id = profile.log_name.strip_prefix("acp:").unwrap_or("");
        let raw_target = options.model.as_deref().unwrap_or("").trim();
        let mut dynamic_bare_model: Option<String> = None;
        if !raw_target.is_empty() && raw_target != "default" {
            let prefix = format!("{agent_id}/");
            if !agent_id.is_empty() && raw_target.starts_with(&prefix) {
                let rest = raw_target[prefix.len()..].trim();
                if !rest.is_empty() && rest != "default" {
                    dynamic_bare_model = Some(rest.to_string());
                }
            } else {
                dynamic_bare_model = Some(raw_target.to_string());
            }
        }
        let default_model = if dynamic_bare_model.is_none() && !agent_id.is_empty() {
            options
                .custom_acp_lookup
                .as_ref()
                .and_then(|lookup| lookup(agent_id))
                .and_then(|a| a.default_model)
        } else {
            None
        };
        let resolved_model = dynamic_bare_model.or(default_model);
        let adapted_effort = match options.model_info.as_ref() {
            Some(info) => {
                if info.effort_locked == Some(true) {
                    info.default_effort
                } else if info.supported_efforts.as_ref().is_some_and(Vec::is_empty) {
                    None
                } else {
                    clamp_effort_to_model(options.reasoning_effort, Some(info))
                }
            }
            None => options.reasoning_effort,
        };
        return AcpConfigSelection {
            model: resolved_model,
            reasoning_effort: adapted_effort.map(|e| reasoning_effort_as_str(e).to_string()),
        };
    }

    if let Some(resolver) = profile.resolve_config_selection {
        let target = ModelTarget {
            harness: profile.harness,
            model: options
                .model
                .clone()
                .unwrap_or_else(|| "default".to_string()),
            reasoning_effort: options.reasoning_effort,
        };
        return resolver(&target, options.model_info.as_ref());
    }

    AcpConfigSelection {
        model: options.model.clone(),
        reasoning_effort: options
            .reasoning_effort
            .map(|e| reasoning_effort_as_str(e).to_string()),
    }
}

fn parse_session_state_from_result(
    session_id: String,
    cwd: String,
    mcp_signature: String,
    result_obj: &Map<String, Value>,
    profile_harness: HarnessId,
    on_discovered_models: Option<&OnDiscoveredModelsFn>,
) -> (AcpActiveSessionState, Option<Value>) {
    let raw_models_field = result_obj.get("models").and_then(Value::as_object);
    let models_current_id = raw_models_field
        .and_then(|m| m.get("currentModelId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let raw_available_models = raw_models_field
        .and_then(|m| m.get("availableModels"))
        .and_then(Value::as_array);
    let available_model_ids: Vec<String> = raw_available_models
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let obj = m.as_object()?;
                    let id = obj
                        .get("modelId")
                        .and_then(Value::as_str)
                        .or_else(|| obj.get("id").and_then(Value::as_str))?;
                    (!id.is_empty()).then(|| id.to_string())
                })
                .collect()
        })
        .unwrap_or_default();

    if profile_harness == HarnessId::Acp
        && let Some(cb) = on_discovered_models
        && let Some(arr) = raw_available_models
        && !arr.is_empty()
    {
        let discovered: Vec<DiscoveredAcpModel> = arr
            .iter()
            .filter_map(|m| {
                let obj = m.as_object()?;
                let id = obj
                    .get("modelId")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("id").and_then(Value::as_str))?;
                if id.is_empty() {
                    return None;
                }
                let label = obj
                    .get("name")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("label").and_then(Value::as_str))
                    .map(ToString::to_string);
                Some(DiscoveredAcpModel {
                    id: id.to_string(),
                    label,
                })
            })
            .collect();
        if !discovered.is_empty() {
            cb(discovered);
        }
    }

    let raw_modes_field = result_obj.get("modes").and_then(Value::as_object);
    let current_mode_id = raw_modes_field
        .and_then(|m| m.get("currentModeId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let available_mode_ids: Vec<String> = raw_modes_field
        .and_then(|m| m.get("availableModes"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let obj = m.as_object()?;
                    let id = obj
                        .get("id")
                        .and_then(Value::as_str)
                        .or_else(|| obj.get("modeId").and_then(Value::as_str))?;
                    (!id.is_empty()).then(|| id.to_string())
                })
                .collect()
        })
        .unwrap_or_default();

    let state = AcpActiveSessionState {
        session_id,
        cwd,
        mcp_signature,
        current_config_options: Vec::new(),
        available_model_ids,
        models_current_id,
        available_mode_ids,
        current_mode_id,
        effective_model: None,
        latest_context_tokens: None,
    };
    (state, result_obj.get("configOptions").cloned())
}

async fn run_acp_turn_protocol(
    inner: Arc<AcpConnectionInner>,
    turn_id: u64,
    options: Arc<AcpSessionOptions>,
) -> DriverRunResult {
    let setup_started = Instant::now();
    let mut actually_resumed: Option<bool> = options.resumed_session_id.as_ref().map(|_| false);

    let outcome = run_acp_turn_protocol_inner(
        &inner,
        turn_id,
        &options,
        setup_started,
        &mut actually_resumed,
    )
    .await;

    match outcome {
        Ok(res) => res,
        Err(err) => {
            let mut actions = Vec::new();
            let (cancelled, prompt_dispatched, active_sid) = {
                let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                st.tainted = true;
                let active_sid = st.active_session.as_ref().map(|a| a.session_id.clone());
                let mut cancelled = false;
                let mut prompt_dispatched = false;
                if let Some(turn) = st.current_turn.as_mut()
                    && turn.turn_id == turn_id
                {
                    flush_buffers(turn, &mut actions);
                    clear_synthetic_timers(turn, None);
                    invalidate_all_synthetic_questions(
                        turn,
                        DriverElicitationResolveSource::RunCleanup,
                        &mut actions,
                    );
                    cancelled = turn.cancelled;
                    prompt_dispatched = turn.prompt_dispatched;
                    turn.run_finished = true;
                    turn.prompt_active = false;
                }
                if st
                    .current_turn
                    .as_ref()
                    .is_some_and(|t| t.turn_id == turn_id)
                {
                    st.current_turn = None;
                }
                (cancelled, prompt_dispatched, active_sid)
            };
            run_deferred_actions(actions, Some(&inner));

            let err_msg = sanitize_output(&err.message, 1500).text;
            if !cancelled {
                if let Some(cb) = &options.on_trace_event {
                    cb(RunTraceEventPayload::RunError {
                        message: err_msg.clone(),
                        code: None,
                    });
                }
                if let Some(cb) = &options.on_display_text {
                    cb(&format!("❌ {err_msg}\n"));
                }
            }
            DriverRunResult {
                exit_code: Some(1),
                session_id: active_sid,
                error_message: Some(err_msg),
                handshake_failed: Some(!prompt_dispatched && !cancelled),
                resumed: actually_resumed,
                reusable: Some(false),
            }
        }
    }
}

async fn apply_target_model_on_active_session(
    inner: &Arc<AcpConnectionInner>,
    options: &Arc<AcpSessionOptions>,
    sid: &str,
    target_model: Option<&str>,
    target_effort: Option<&str>,
    effective_model: &mut Option<String>,
    model_fallback: &mut bool,
) -> Result<bool, RpcError> {
    let (cur_cfg_opts, avail_models, m_cur_id, active_eff_model) = {
        let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let a = st.active_session.as_ref().unwrap();
        (
            a.current_config_options.clone(),
            a.available_model_ids.clone(),
            a.models_current_id.clone(),
            a.effective_model.clone(),
        )
    };
    let m_config = cur_cfg_opts.iter().find(|c| {
        c.get("id").and_then(Value::as_str) == Some("model")
            || c.get("category").and_then(Value::as_str) == Some("model")
    });
    let models_only = m_config.is_none() && (!avail_models.is_empty() || m_cur_id.is_some());
    let cur_model = m_config
        .and_then(|c| c.get("currentValue"))
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .or(active_eff_model)
        .or(m_cur_id);
    *effective_model = cur_model.clone();

    let Some(tm) = target_model.filter(|m| !m.is_empty() && *m != "default") else {
        return Ok(true);
    };

    let stripped_target = strip_effort_suffix(tm);
    if models_only {
        let variant_candidate = target_effort.map(|e| format!("{stripped_target}-{e}"));
        let mut resolved_target_model: Option<String> = None;
        if let Some(vc) = variant_candidate
            && avail_models.iter().any(|id| id == &vc)
        {
            resolved_target_model = Some(vc);
        } else if avail_models.is_empty() || avail_models.iter().any(|id| id == tm) {
            resolved_target_model = Some(tm.to_string());
        } else if stripped_target != tm && avail_models.iter().any(|id| id == &stripped_target) {
            resolved_target_model = Some(stripped_target);
        } else if let Some(te) = target_effort {
            let prefix = format!("{stripped_target}-");
            let family_efforts: Vec<String> = avail_models
                .iter()
                .filter_map(|id| id.strip_prefix(&prefix).map(ToString::to_string))
                .collect();
            if let Some(nearest) = pick_nearest_effort_option(te, &family_efforts) {
                let cand = format!("{prefix}{nearest}");
                if avail_models.iter().any(|id| id == &cand) {
                    resolved_target_model = Some(cand);
                }
            }
        }

        if let Some(rtm) = resolved_target_model {
            *effective_model = Some(rtm.clone());
            if cur_model.as_deref() != Some(rtm.as_str()) {
                match inner
                    .send_request(
                        "session/set_model",
                        json!({ "sessionId": sid, "modelId": rtm }),
                        None,
                    )
                    .await
                {
                    Ok(_) => {
                        let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(a) = st.active_session.as_mut() {
                            a.models_current_id = Some(rtm);
                        }
                    }
                    Err(err) => {
                        let closed = inner.state.lock().unwrap_or_else(|e| e.into_inner()).closed;
                        if closed {
                            return Err(err);
                        }
                        *effective_model = cur_model;
                        *model_fallback = true;
                        if let Some(cb) = &options.on_warning {
                            cb(&format!(
                                "[mangosteen] ⚠️ {} 切换模型 {} 失败 ({})\n",
                                inner.profile.log_name, rtm, err.message
                            ));
                        }
                        return Ok(false);
                    }
                }
            }
            return Ok(true);
        }

        *model_fallback = true;
        if let Some(cb) = &options.on_warning {
            cb(&format!(
                "[mangosteen] ⚠️ {} 当前会话不支持模型 {}\n",
                inner.profile.log_name, tm
            ));
        }
        return Ok(false);
    }

    let allowed_models = extract_config_option_values(m_config.and_then(|c| c.get("options")));
    let resolved_target_model =
        if allowed_models.is_empty() || allowed_models.iter().any(|id| id == tm) {
            Some(tm.to_string())
        } else if stripped_target != tm && allowed_models.iter().any(|id| id == &stripped_target) {
            Some(stripped_target)
        } else {
            None
        };

    if let Some(rtm) = resolved_target_model {
        *effective_model = Some(rtm.clone());
        if cur_model.as_deref() != Some(rtm.as_str()) {
            let config_id = m_config
                .and_then(|c| c.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("model");
            match inner
                .send_request(
                    "session/set_config_option",
                    json!({
                        "sessionId": sid,
                        "configId": config_id,
                        "value": rtm,
                    }),
                    None,
                )
                .await
            {
                Ok(set_res) => {
                    let mut actions = Vec::new();
                    {
                        let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                        update_config_options(
                            &mut st,
                            inner.profile.harness,
                            set_res.get("configOptions"),
                            &mut actions,
                        );
                    }
                    run_deferred_actions(actions, Some(inner));
                }
                Err(err) => {
                    let closed = inner.state.lock().unwrap_or_else(|e| e.into_inner()).closed;
                    if closed {
                        return Err(err);
                    }
                    *effective_model = cur_model;
                    *model_fallback = true;
                    if let Some(cb) = &options.on_warning {
                        cb(&format!(
                            "[mangosteen] ⚠️ {} 切换模型 {} 失败 ({})\n",
                            inner.profile.log_name, rtm, err.message
                        ));
                    }
                    return Ok(false);
                }
            }
        }
        return Ok(true);
    }

    *model_fallback = true;
    if let Some(cb) = &options.on_warning {
        cb(&format!(
            "[mangosteen] ⚠️ {} 当前会话不支持模型 {}\n",
            inner.profile.log_name, tm
        ));
    }
    Ok(false)
}

async fn run_acp_turn_protocol_inner(
    inner: &Arc<AcpConnectionInner>,
    turn_id: u64,
    options: &Arc<AcpSessionOptions>,
    setup_started: Instant,
    actually_resumed: &mut Option<bool>,
) -> Result<DriverRunResult, RpcError> {
    let need_init = {
        let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        !st.initialized
    };

    if need_init {
        if let Some(cb) = &options.on_phase {
            cb(RunExecutionPhase::Initializing);
        }
        let client_caps = if options.on_elicitation_request.is_some() {
            json!({ "elicitation": { "form": {}, "url": {} } })
        } else {
            json!({})
        };
        let init_val = inner
            .send_request(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": client_caps,
                    "clientInfo": {
                        "name": "mangosteen",
                        "version": runtime_client_version(),
                    },
                }),
                None,
            )
            .await?;

        let init_obj = init_val.as_object();
        let agent_caps = init_obj
            .and_then(|o| o.get("agentCapabilities"))
            .and_then(Value::as_object);
        let session_caps = agent_caps
            .and_then(|a| {
                a.get("sessionCapabilities")
                    .or_else(|| a.get("session_capabilities"))
            })
            .and_then(Value::as_object);
        let prompt_caps = agent_caps
            .and_then(|a| a.get("promptCapabilities"))
            .and_then(Value::as_object);
        let sys_prompt_meta = agent_caps
            .and_then(|a| a.get("_meta"))
            .and_then(Value::as_object)
            .and_then(|m| m.get("antigravity"))
            .and_then(Value::as_object)
            .and_then(|ag| ag.get("systemPrompt"))
            .and_then(Value::as_object);
        let mcp_caps = agent_caps
            .and_then(|a| a.get("mcpCapabilities"))
            .and_then(Value::as_object);

        let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        st.supports_additional_dirs =
            session_caps.is_some_and(|s| s.contains_key("additionalDirectories"));
        st.supports_prompt_image =
            prompt_caps.and_then(|p| p.get("image")) == Some(&Value::Bool(true));
        st.supports_session_list = session_caps.is_some_and(|s| s.contains_key("list"));
        st.supports_session_load = agent_caps.and_then(|a| a.get("loadSession"))
            == Some(&Value::Bool(true))
            || session_caps.is_some_and(|s| s.contains_key("load"));
        st.supports_session_resume = session_caps.is_some_and(|s| s.contains_key("resume"));
        st.supports_system_prompt_append =
            sys_prompt_meta.and_then(|s| s.get("append")) == Some(&Value::Bool(true));
        st.supports_http_mcp = mcp_caps.and_then(|m| m.get("http")) == Some(&Value::Bool(true));
        st.initialized = true;
    }

    let (
        supports_additional_dirs,
        supports_prompt_image,
        supports_session_list,
        supports_session_load,
        supports_session_resume,
        supports_system_prompt_append,
        supports_http_mcp,
    ) = {
        let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        (
            st.supports_additional_dirs,
            st.supports_prompt_image,
            st.supports_session_list,
            st.supports_session_load,
            st.supports_session_resume,
            st.supports_system_prompt_append,
            st.supports_http_mcp,
        )
    };

    let additional_directories = if supports_additional_dirs {
        extract_existing_dirs(&options.extra_dirs)
    } else {
        Vec::new()
    };

    let mut resolved_fallback_native_slash: Option<NativeSlashPromptPayload> = None;
    let get_effective_native_slash = |resumed: Option<bool>,
                                      cache: &mut Option<NativeSlashPromptPayload>|
     -> Option<NativeSlashPromptPayload> {
        if resumed == Some(false)
            && let Some(builder) = &options.fallback_native_slash_prompt
        {
            if cache.is_none() {
                *cache = Some(builder());
            }
            return cache.clone();
        }
        options.native_slash_prompt.clone()
    };

    let mut context_injected_via_system_prompt = false;

    let formatted_mcp = format_acp_mcp_servers(&options.mcp_servers, supports_http_mcp, None);
    if !formatted_mcp.skipped_http_ids.is_empty()
        && let Some(cb) = &options.on_warning
    {
        cb(&format!(
            "[mangosteen] ⚠️ {} 不支持 HTTP MCP，已跳过：{}\n",
            inner.profile.log_name,
            formatted_mcp.skipped_http_ids.join(", ")
        ));
    }
    if !formatted_mcp.skipped_cwd_ids.is_empty()
        && let Some(cb) = &options.on_warning
    {
        cb(&format!(
            "[mangosteen] ⚠️ 当前平台上的 {} 不支持自定义 MCP 工作目录，已跳过：{}\n",
            inner.profile.log_name,
            formatted_mcp.skipped_cwd_ids.join(", ")
        ));
    }
    let current_mcp_signature = options
        .mcp_signature
        .clone()
        .unwrap_or_else(|| compute_mcp_servers_signature(&options.mcp_servers));

    let hot_session_id = {
        let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        match (&options.resumed_session_id, &st.active_session) {
            (Some(resumed_sid), Some(active))
                if active.session_id == *resumed_sid
                    && active.cwd == options.cwd
                    && active.mcp_signature == current_mcp_signature =>
            {
                Some(active.session_id.clone())
            }
            _ => None,
        }
    };
    let hot_session_hit = hot_session_id.is_some();

    let mut session_id: String;
    if let Some(sid) = hot_session_id {
        session_id = sid;
        *actually_resumed = Some(true);
        if let Some(cb) = &options.on_session_id {
            cb(&session_id);
        }
    } else {
        {
            let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.active_session = None;
        }

        let mut session_result: Option<Map<String, Value>> = None;
        if let Some(resumed_sid) = options.resumed_session_id.as_deref() {
            if let Some(cb) = &options.on_phase {
                cb(RunExecutionPhase::ResumingSession);
            }

            let build_resume_params = || {
                let mut m = Map::new();
                m.insert("sessionId".into(), Value::String(resumed_sid.to_string()));
                m.insert("cwd".into(), Value::String(options.cwd.clone()));
                m.insert(
                    "mcpServers".into(),
                    Value::Array(formatted_mcp.wire_servers.clone()),
                );
                if !additional_directories.is_empty() {
                    m.insert(
                        "additionalDirectories".into(),
                        json!(additional_directories),
                    );
                }
                Value::Object(m)
            };

            let try_load_session = || async {
                {
                    let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(turn) = st.current_turn.as_mut()
                        && turn.turn_id == turn_id
                    {
                        turn.suppress_replay_updates = true;
                    }
                }
                let res = inner
                    .send_request("session/load", build_resume_params(), None)
                    .await;
                {
                    let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(turn) = st.current_turn.as_mut()
                        && turn.turn_id == turn_id
                    {
                        turn.suppress_replay_updates = false;
                    }
                }
                let loaded = res?;
                let mut obj = loaded.as_object().cloned().unwrap_or_default();
                let echoed_id = obj
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| resumed_sid.to_string());
                obj.insert("sessionId".into(), Value::String(echoed_id));
                Ok::<Map<String, Value>, RpcError>(obj)
            };

            let try_resume_session = || async {
                let resumed = inner
                    .send_request("session/resume", build_resume_params(), None)
                    .await?;
                let mut obj = resumed.as_object().cloned().unwrap_or_default();
                let echoed_id = obj
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| resumed_sid.to_string());
                obj.insert("sessionId".into(), Value::String(echoed_id));
                Ok::<Map<String, Value>, RpcError>(obj)
            };

            let resume_attempt = if supports_session_load && !supports_session_resume {
                try_load_session().await
            } else {
                match try_resume_session().await {
                    Ok(obj) => Ok(obj),
                    Err(resume_err) => {
                        let is_closed =
                            inner.state.lock().unwrap_or_else(|e| e.into_inner()).closed;
                        if !is_closed
                            && supports_session_load
                            && resume_err.rpc_code == Some(-32601)
                        {
                            try_load_session().await
                        } else {
                            Err(resume_err)
                        }
                    }
                }
            };

            match resume_attempt {
                Ok(obj) => {
                    session_result = Some(obj);
                    *actually_resumed = Some(true);
                }
                Err(err) => {
                    let is_closed = inner.state.lock().unwrap_or_else(|e| e.into_inner()).closed;
                    if is_closed || !is_session_expired_rpc_error(&err.message, err.rpc_code) {
                        return Err(err);
                    }
                }
            }
        }

        if session_result.is_none() {
            if options
                .native_slash_prompt
                .as_ref()
                .and_then(|s| s.require_existing_session)
                == Some(true)
            {
                return Err(RpcError::new(
                    "native_compact_session_expired: 原生会话已失效，无法执行原生 /compact",
                    None,
                ));
            }
            if options.resumed_session_id.is_some() {
                *actually_resumed = Some(false);
                if let Some(cb) = &options.on_warning {
                    cb(&format!(
                        "[mangosteen] ⚠️ {} 原生会话已失效，已自动切换为完整交接上下文重建会话\n",
                        inner.profile.log_name
                    ));
                }
            }
            let native_slash_for_new =
                get_effective_native_slash(*actually_resumed, &mut resolved_fallback_native_slash);
            let append_system_prompt = if supports_system_prompt_append {
                native_slash_for_new
                    .as_ref()
                    .map(|s| s.context_prefix.trim())
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .or_else(|| {
                        options
                            .developer_instructions
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                    })
            } else {
                None
            };
            let mut new_params = Map::new();
            new_params.insert("cwd".into(), Value::String(options.cwd.clone()));
            new_params.insert(
                "mcpServers".into(),
                Value::Array(formatted_mcp.wire_servers.clone()),
            );
            if !additional_directories.is_empty() {
                new_params.insert(
                    "additionalDirectories".into(),
                    json!(additional_directories),
                );
            }
            if let Some(ref append_text) = append_system_prompt {
                new_params.insert(
                    "_meta".into(),
                    json!({ "antigravity": { "systemPrompt": { "append": append_text } } }),
                );
                context_injected_via_system_prompt = true;
            }
            let new_val = inner
                .send_request("session/new", Value::Object(new_params), None)
                .await?;
            session_result = Some(new_val.as_object().cloned().unwrap_or_default());
        }

        let result_obj = session_result.unwrap_or_default();
        let resolved_session_id = result_obj
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .ok_or_else(|| {
                RpcError::new(
                    format!(
                        "{} session/new did not return a sessionId",
                        inner.profile.log_name
                    ),
                    None,
                )
            })?;
        session_id = resolved_session_id.clone();
        if let Some(cb) = &options.on_session_id {
            cb(&session_id);
        }

        let (active_state, raw_cfg_opts) = parse_session_state_from_result(
            session_id.clone(),
            options.cwd.clone(),
            current_mcp_signature.clone(),
            &result_obj,
            inner.profile.harness,
            options.on_discovered_models.as_ref(),
        );
        let available_model_ids_empty = active_state.available_model_ids.is_empty();
        let mut actions = Vec::new();
        let has_model_config = {
            let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.active_session = Some(active_state);
            update_config_options(
                &mut st,
                inner.profile.harness,
                raw_cfg_opts.as_ref(),
                &mut actions,
            );
            st.active_session.as_ref().is_some_and(|a| {
                a.current_config_options.iter().any(|c| {
                    c.get("id").and_then(Value::as_str) == Some("model")
                        || c.get("category").and_then(Value::as_str) == Some("model")
                })
            })
        };
        run_deferred_actions(actions, Some(inner));

        let has_available_models = has_model_config || !available_model_ids_empty;
        let resumed_returned_minimal_empty = *actually_resumed == Some(true)
            && !result_obj.contains_key("configOptions")
            && !result_obj.contains_key("models");
        if inner.profile.require_model_config
            && !has_available_models
            && !resumed_returned_minimal_empty
        {
            return Err(RpcError::new(
                format!(
                    "{} 无法加载可用模型目录，请检查登录状态或网络代理连接",
                    inner.profile.log_name
                ),
                None,
            ));
        }
    }

    // Configure session title watch
    {
        let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if inner.profile.auto_generates_session_title
            && options.collect_session_title
            && let Some(cb) = &options.on_session_title
        {
            let needs_new = st
                .title_watch
                .as_ref()
                .is_none_or(|w| w.session_id != session_id);
            if needs_new {
                st.clear_title_watch();
                st.title_watch = Some(TitleWatch {
                    session_id: session_id.clone(),
                    cwd: options.cwd.clone(),
                    callback: cb.clone(),
                    resolved: false,
                    retry_abort: None,
                });
            } else if let Some(w) = st.title_watch.as_mut() {
                w.callback = cb.clone();
            }
        } else if st
            .title_watch
            .as_ref()
            .is_some_and(|w| w.session_id != session_id)
        {
            st.clear_title_watch();
        }
    }

    let selection = resolve_turn_config_selection(&inner.profile, options);
    let target_model = selection.model;
    let target_effort = selection.reasoning_effort;

    let mut effective_model: Option<String> = None;
    let mut model_fallback = false;

    let switched_ok = apply_target_model_on_active_session(
        inner,
        options,
        &session_id,
        target_model.as_deref(),
        target_effort.as_deref(),
        &mut effective_model,
        &mut model_fallback,
    )
    .await?;

    // Calibration 5: If explicit model switching fails on a resumed session, transparently fall back to a fresh session/new.
    if !switched_ok
        && *actually_resumed == Some(true)
        && let Some(tm) = target_model
            .as_deref()
            .filter(|m| !m.is_empty() && *m != "default")
    {
        if let Some(ns) = &options.native_slash_prompt
            && ns.require_existing_session == Some(true)
        {
            return Err(RpcError::new(
                format!(
                    "{} 续聊会话无法切换至目标模型 {}，无法在空会话上执行 /{}",
                    inner.profile.log_name, tm, ns.command
                ),
                None,
            ));
        }
        *actually_resumed = Some(false);
        model_fallback = false;
        if let Some(cb) = &options.on_warning {
            cb(&format!(
                "[mangosteen] ⚠️ {} 续聊会话无法切换至目标模型 {}，已自动新建干净会话并注入交接上下文\n",
                inner.profile.log_name, tm
            ));
        }
        let native_slash_for_new =
            get_effective_native_slash(*actually_resumed, &mut resolved_fallback_native_slash);
        let append_system_prompt = if supports_system_prompt_append {
            native_slash_for_new
                .as_ref()
                .map(|s| s.context_prefix.trim())
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| {
                    options
                        .developer_instructions
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                })
        } else {
            None
        };
        let mut fresh_params = Map::new();
        fresh_params.insert("cwd".into(), Value::String(options.cwd.clone()));
        fresh_params.insert(
            "mcpServers".into(),
            Value::Array(formatted_mcp.wire_servers.clone()),
        );
        if !additional_directories.is_empty() {
            fresh_params.insert(
                "additionalDirectories".into(),
                json!(additional_directories),
            );
        }
        if let Some(ref append_text) = append_system_prompt {
            fresh_params.insert(
                "_meta".into(),
                json!({ "antigravity": { "systemPrompt": { "append": append_text } } }),
            );
            context_injected_via_system_prompt = true;
        }
        let fresh_val = inner
            .send_request("session/new", Value::Object(fresh_params), None)
            .await?;
        let fresh_obj = fresh_val.as_object().cloned().unwrap_or_default();
        let fresh_id = fresh_obj
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .ok_or_else(|| {
                RpcError::new(
                    format!(
                        "{} session/new fallback did not return a sessionId",
                        inner.profile.log_name
                    ),
                    None,
                )
            })?;
        session_id = fresh_id;
        if let Some(cb) = &options.on_session_id {
            cb(&session_id);
        }
        let (fresh_state, fresh_cfg_opts) = parse_session_state_from_result(
            session_id.clone(),
            options.cwd.clone(),
            current_mcp_signature.clone(),
            &fresh_obj,
            inner.profile.harness,
            None,
        );
        let mut actions = Vec::new();
        {
            let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.active_session = Some(fresh_state);
            update_config_options(
                &mut st,
                inner.profile.harness,
                fresh_cfg_opts.as_ref(),
                &mut actions,
            );
        }
        run_deferred_actions(actions, Some(inner));
        let _ = apply_target_model_on_active_session(
            inner,
            options,
            &session_id,
            target_model.as_deref(),
            target_effort.as_deref(),
            &mut effective_model,
            &mut model_fallback,
        )
        .await?;
    }

    if model_fallback
        && let Some(tm) = target_model
            .as_deref()
            .filter(|m| !m.is_empty() && *m != "default")
    {
        {
            let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            st.tainted = true;
        }
        if let Some(cb) = &options.on_effective_model {
            cb(EffectiveModelUpdate {
                model: None,
                fallback: Some(true),
            });
        }
        return Err(RpcError::new(
            format!(
                "{} 无法使用指定模型 {}，已暂停，请确认后重新选择模型",
                inner.profile.log_name, tm
            ),
            None,
        ));
    }

    {
        let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(a) = st.active_session.as_mut() {
            a.effective_model = effective_model.clone();
        }
    }

    // Apply native session mode
    let mode_candidates =
        resolve_acp_native_mode_candidates(options.permission_policy, options.os_sandbox_active);
    let (mode_config_opt, avail_mode_ids, cur_mode_id) = {
        let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let a = st.active_session.as_ref().unwrap();
        let mc = a
            .current_config_options
            .iter()
            .find(|c| {
                c.get("id").and_then(Value::as_str) == Some("mode")
                    || c.get("category").and_then(Value::as_str) == Some("mode")
            })
            .cloned();
        (mc, a.available_mode_ids.clone(), a.current_mode_id.clone())
    };

    if let Some(mode_cfg) = mode_config_opt
        && let Some(cfg_id) = mode_cfg.get("id").and_then(Value::as_str)
    {
        let available_modes = extract_config_option_values(mode_cfg.get("options"));
        let desired_mode = mode_candidates
            .iter()
            .copied()
            .find(|m| available_modes.iter().any(|am| am == m));
        let cur_val = mode_cfg.get("currentValue").and_then(Value::as_str);
        if let Some(desired) = desired_mode
            && cur_val != Some(desired)
        {
            match inner
                .send_request(
                    "session/set_config_option",
                    json!({
                        "sessionId": session_id,
                        "configId": cfg_id,
                        "value": desired,
                    }),
                    None,
                )
                .await
            {
                Ok(set_res) => {
                    let mut actions = Vec::new();
                    {
                        let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                        update_config_options(
                            &mut st,
                            inner.profile.harness,
                            set_res.get("configOptions"),
                            &mut actions,
                        );
                        if let Some(a) = st.active_session.as_mut() {
                            a.current_mode_id = Some(desired.to_string());
                        }
                    }
                    run_deferred_actions(actions, Some(inner));
                }
                Err(err) => {
                    let closed = inner.state.lock().unwrap_or_else(|e| e.into_inner()).closed;
                    if closed {
                        return Err(err);
                    }
                    if let Some(cb) = &options.on_warning {
                        cb(&format!(
                            "[mangosteen] ⚠️ {} 切换权限模式 {} 失败 ({})\n",
                            inner.profile.log_name, desired, err.message
                        ));
                    }
                }
            }
        }
    } else if !avail_mode_ids.is_empty() {
        let desired_mode = mode_candidates
            .iter()
            .copied()
            .find(|m| avail_mode_ids.iter().any(|am| am == m));
        if let Some(desired) = desired_mode
            && cur_mode_id.as_deref() != Some(desired)
        {
            match inner
                .send_request(
                    "session/set_mode",
                    json!({
                        "sessionId": session_id,
                        "modeId": desired,
                    }),
                    None,
                )
                .await
            {
                Ok(_) => {
                    let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(a) = st.active_session.as_mut() {
                        a.current_mode_id = Some(desired.to_string());
                    }
                }
                Err(err) => {
                    let closed = inner.state.lock().unwrap_or_else(|e| e.into_inner()).closed;
                    if closed {
                        return Err(err);
                    }
                    if let Some(cb) = &options.on_warning {
                        cb(&format!(
                            "[mangosteen] ⚠️ {} session/set_mode 切换模式 {} 失败 ({})\n",
                            inner.profile.log_name, desired, err.message
                        ));
                    }
                }
            }
        }
    }

    // Guard restricted turns (Plan / ActiveReview) against remaining stuck in an auto-write mode.
    if is_restricted_acp_policy(options.permission_policy) {
        let (effective_mode, has_plan_mode) = {
            let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let a = st.active_session.as_ref().unwrap();
            let latest_mc = a.current_config_options.iter().find(|c| {
                c.get("id").and_then(Value::as_str) == Some("mode")
                    || c.get("category").and_then(Value::as_str) == Some("mode")
            });
            let eff = latest_mc
                .and_then(|c| c.get("currentValue"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| a.current_mode_id.clone());
            let has_plan = a.available_mode_ids.iter().any(|m| m == "plan");
            (eff, has_plan)
        };
        let stuck_in_write = effective_mode
            .as_deref()
            .is_some_and(|m| ACP_WRITE_AUTO_MODES.contains(&m));
        let failed_plan_switch = options.resumed_session_id.is_some()
            && has_plan_mode
            && effective_mode.as_deref() != Some("plan");
        if stuck_in_write || failed_plan_switch {
            {
                let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                st.tainted = true;
            }
            let mode_label = effective_mode.as_deref().unwrap_or("undefined");
            return Err(RpcError::new(
                format!(
                    "{} 无法从自动写入模式 ({mode_label}) 切换到只读/方案模式，已中止本次只读执行以防意外改动代码",
                    inner.profile.log_name
                ),
                None,
            ));
        }
    }

    // Apply reasoning effort / thought level
    if let Some(ref target_eff) = target_effort {
        let effort_cfg = {
            let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let a = st.active_session.as_ref().unwrap();
            a.current_config_options
                .iter()
                .find(|c| {
                    let id = c
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::to_ascii_lowercase)
                        .unwrap_or_default();
                    let cat = c
                        .get("category")
                        .and_then(Value::as_str)
                        .map(str::to_ascii_lowercase)
                        .unwrap_or_default();
                    matches!(
                        id.as_str(),
                        "reasoning_effort"
                            | "reasoningeffort"
                            | "thought_level"
                            | "thinking_level"
                            | "thinkinglevel"
                            | "thinking"
                            | "effort"
                            | "reasoning"
                            | "variant"
                    ) || matches!(
                        cat.as_str(),
                        "thought_level" | "reasoning" | "reasoning_effort" | "thinking"
                    )
                })
                .cloned()
        };
        if let Some(ecfg) = effort_cfg
            && let Some(cfg_id) = ecfg.get("id").and_then(Value::as_str)
        {
            let current_effort = ecfg.get("currentValue").and_then(Value::as_str);
            let allowed_values = extract_config_option_values(ecfg.get("options"));
            if let Some(desired_effort) = pick_nearest_effort_option(target_eff, &allowed_values)
                && current_effort != Some(desired_effort.as_str())
            {
                match inner
                    .send_request(
                        "session/set_config_option",
                        json!({
                            "sessionId": session_id,
                            "configId": cfg_id,
                            "value": desired_effort,
                        }),
                        None,
                    )
                    .await
                {
                    Ok(set_res) => {
                        let mut actions = Vec::new();
                        {
                            let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                            update_config_options(
                                &mut st,
                                inner.profile.harness,
                                set_res.get("configOptions"),
                                &mut actions,
                            );
                        }
                        run_deferred_actions(actions, Some(inner));
                    }
                    Err(err) => {
                        let closed = inner.state.lock().unwrap_or_else(|e| e.into_inner()).closed;
                        if closed {
                            return Err(err);
                        }
                        if let Some(cb) = &options.on_warning {
                            cb(&format!(
                                "[mangosteen] ⚠️ {} 设置思考深度 {} 失败 ({})\n",
                                inner.profile.log_name, desired_effort, err.message
                            ));
                        }
                    }
                }
            }
        }
    }

    if (effective_model.is_some() || model_fallback)
        && let Some(cb) = &options.on_effective_model
    {
        cb(EffectiveModelUpdate {
            model: effective_model.clone(),
            fallback: model_fallback.then_some(true),
        });
    }

    let protocol_setup_ms = setup_started.elapsed().as_millis() as u64;
    if let Some(cb) = &options.on_protocol_setup_ms {
        cb(protocol_setup_ms);
    }

    if let Some(cb) = &options.on_display_text {
        let model_label = effective_model
            .as_deref()
            .or(options.model.as_deref())
            .unwrap_or("default");
        let hot_label = if hot_session_hit { " (热复用)" } else { "" };
        cb(&format!(
            "⚡ {} 引擎已就绪{hot_label} (model: {model_label}, session: {session_id})\n",
            inner.profile.display_name
        ));
    }

    {
        let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(turn) = st.current_turn.as_mut()
            && turn.turn_id == turn_id
        {
            turn.prompt_dispatched = true;
        }
    }
    if let Some(cb) = &options.on_phase {
        cb(RunExecutionPhase::AwaitingFirstToken);
    }

    let effective_native_slash =
        get_effective_native_slash(*actually_resumed, &mut resolved_fallback_native_slash);
    let resolved_fallback_prompt = if effective_native_slash.is_none()
        && *actually_resumed == Some(false)
        && let Some(builder) = &options.fallback_fresh_prompt
    {
        Some(builder())
    } else {
        None
    };

    let mut current_prompt_text = if let Some(ns) = &effective_native_slash {
        if context_injected_via_system_prompt
            || ns.context_prefix.trim().is_empty()
            || ns.is_no_arg_command == Some(true)
        {
            ns.raw_user_text.clone()
        } else {
            format!("{}\n\n{}", ns.raw_user_text, ns.context_prefix.trim())
        }
    } else if let Some(fb) = resolved_fallback_prompt {
        fb
    } else if context_injected_via_system_prompt
        && let Some(no_role) = &options.prompt_without_role_prefix
    {
        no_role.clone()
    } else {
        options.prompt.clone()
    };

    let mut current_attachments: Vec<DriverInputAttachment> =
        if *actually_resumed == Some(false) && !options.fallback_input_attachments.is_empty() {
            options.fallback_input_attachments.clone()
        } else {
            options.input_attachments.clone()
        };

    loop {
        {
            let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(turn) = st.current_turn.as_mut()
                && turn.turn_id == turn_id
            {
                turn.round_usage = None;
                turn.prompt_active = true;
            }
        }

        let prompt_blocks = build_acp_prompt_blocks(
            &current_prompt_text,
            &current_attachments,
            supports_prompt_image,
        );
        current_attachments.clear();

        let prompt_outcome = inner
            .send_request(
                "session/prompt",
                json!({
                    "sessionId": session_id,
                    "prompt": prompt_blocks,
                }),
                None,
            )
            .await;

        let (prompt_res, prompt_err) = match prompt_outcome {
            Ok(val) => (Some(val), None),
            Err(err) => (None, Some(err)),
        };

        let mut actions = Vec::new();
        let loop_decision: Result<Option<String>, RpcError> = {
            let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            let closed = st.closed;
            let latest_ctx_tokens = st
                .active_session
                .as_ref()
                .and_then(|a| a.latest_context_tokens);

            let Some(turn) = st.current_turn.as_mut() else {
                return Err(prompt_err.unwrap_or_else(|| RpcError::new("turn unbound", None)));
            };
            turn.prompt_active = false;
            flush_buffers(turn, &mut actions);

            if turn.steer_cancel_in_flight {
                let now_ts = now_ms();
                let mut open_tools: Vec<ActiveToolState> = Vec::new();
                for (_, mut tool) in turn.active_tools.drain() {
                    if !tool.ended {
                        tool.ended = true;
                        open_tools.push(tool);
                    }
                }
                for tool in open_tools {
                    let duration_ms = now_ts.saturating_sub(tool.started_at).max(0) as u64;
                    if let Some(cb) = &turn.options.on_trace_event {
                        let output = if tool.answered_synthetically {
                            tool.synthetic_answer_summary
                                .unwrap_or_else(|| "cancelled_for_steer".to_string())
                        } else {
                            "cancelled_for_steer".to_string()
                        };
                        actions.push(DeferredAction::Trace(
                            cb.clone(),
                            RunTraceEventPayload::ToolEnd {
                                turn_index: turn.turn_index.max(1),
                                call_id: tool.call_id,
                                parent_call_id: None,
                                tool_name: tool.tool_name,
                                category: tool.category,
                                summary: tool.summary,
                                output: Some(output),
                                output_bytes: None,
                                output_truncated: None,
                                is_error: (!tool.answered_synthetically).then_some(true),
                                exit_code: None,
                                duration_ms: Some(duration_ms),
                                files_touched: (!tool.files.is_empty()).then_some(tool.files),
                                mgs_command: tool.mgs_command,
                            },
                        ));
                    }
                }
            }

            let prompt_usage = prompt_res
                .as_ref()
                .and_then(|v| v.get("usage"))
                .and_then(Value::as_object)
                .and_then(normalize_acp_usage);
            let usage_for_round = prompt_usage.or_else(|| turn.round_usage.clone());
            turn.accumulated_usage =
                add_acp_usage(turn.accumulated_usage.take(), usage_for_round.clone());
            let context_tokens =
                latest_ctx_tokens.or_else(|| usage_for_round.as_ref().map(|u| u.input_tokens));
            if turn.turn_open || usage_for_round.is_some() || context_tokens.is_some() {
                if let Some(cb) = &turn.options.on_trace_event {
                    actions.push(DeferredAction::Trace(
                        cb.clone(),
                        RunTraceEventPayload::TurnEnd {
                            turn_index: turn.turn_index.max(1),
                            duration_ms: None,
                            context_tokens,
                            usage: usage_for_round,
                            cost_usd: None,
                        },
                    ));
                }
                turn.turn_open = false;
            }

            let was_cancelled_for_steer = turn.steer_cancel_in_flight;
            let can_continue_for_steer = !turn.pending_steers.is_empty()
                && !turn.cancelled
                && !closed
                && match &prompt_err {
                    None => true,
                    Some(err) => was_cancelled_for_steer && is_steer_cancel_error(err),
                };

            let current_round_reply = turn.reply_tracker.build_reply();

            if can_continue_for_steer {
                let batch: Vec<PendingSteer> = std::mem::take(&mut turn.pending_steers);
                turn.steer_cancel_in_flight = false;
                turn.active_tools.clear();
                if !current_round_reply.is_empty() {
                    if was_cancelled_for_steer {
                        turn.last_interrupted_reply = current_round_reply;
                    } else {
                        turn.completed_round_replies.push(current_round_reply);
                    }
                }
                turn.reply_tracker.reset();
                let next_prompt = if batch.len() == 1 {
                    batch.into_iter().next().unwrap().text
                } else {
                    batch
                        .into_iter()
                        .map(|item| item.text)
                        .collect::<Vec<_>>()
                        .join("\n\n")
                };
                Ok(Some(next_prompt))
            } else {
                turn.steer_cancel_in_flight = false;
                if let Some(err) = prompt_err {
                    Err(err)
                } else {
                    if !current_round_reply.is_empty() {
                        turn.completed_round_replies.push(current_round_reply);
                    }
                    clear_synthetic_timers(turn, None);
                    invalidate_all_synthetic_questions(
                        turn,
                        DriverElicitationResolveSource::ServerResolved,
                        &mut actions,
                    );
                    turn.run_finished = true;
                    Ok(None)
                }
            }
        };

        run_deferred_actions(actions, Some(inner));

        match loop_decision {
            Ok(Some(next_prompt)) => {
                current_prompt_text = next_prompt;
                continue;
            }
            Ok(None) => break,
            Err(err) => return Err(err),
        }
    }

    // Extract final reply & usage and unbind turn immediately (0ms settlement).
    let (final_reply, accumulated_usage, turns_count, reusable, title_lookup_args) = {
        let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
        let (final_reply, accumulated_usage, turns_count) =
            if let Some(turn) = st.current_turn.take() {
                let joined = turn.completed_round_replies.join("\n\n");
                let trimmed = joined.trim().to_string();
                let reply = if !trimmed.is_empty() {
                    trimmed
                } else {
                    turn.last_interrupted_reply
                };
                (reply, turn.accumulated_usage, turn.turn_index.max(1))
            } else {
                (String::new(), None, 1)
            };

        let reusable = st.is_reusable();
        let title_lookup_args = if reusable
            && inner.profile.auto_generates_session_title
            && supports_session_list
            && st.title_watch.as_ref().is_some_and(|w| !w.resolved)
        {
            let (watch_sid, watch_cwd) = {
                let w = st.title_watch.as_ref().unwrap();
                (w.session_id.clone(), w.cwd.clone())
            };
            let seq = st.pending_title_lookup_seq.wrapping_add(1);
            st.pending_title_lookup_seq = seq;
            let (tx, rx) = watch::channel(false);
            st.pending_title_lookup_rx = Some(rx);
            Some((watch_sid, watch_cwd, seq, tx))
        } else {
            None
        };
        (
            final_reply,
            accumulated_usage,
            turns_count,
            reusable,
            title_lookup_args,
        )
    };

    if !final_reply.is_empty()
        && let Some(cb) = &options.on_reply_text
    {
        cb(&final_reply);
    }
    if let Some(usage) = accumulated_usage
        && let Some(cb) = &options.on_usage
    {
        cb(usage, Some(turns_count));
    }

    if let Some((watch_sid, watch_cwd, lookup_seq, done_tx)) = title_lookup_args {
        let inner_title = Arc::clone(inner);
        tokio::spawn(async move {
            let found = inner_title
                .query_session_list_title(&watch_sid, &watch_cwd, 2000)
                .await;
            if !found {
                let mut st = inner_title.state.lock().unwrap_or_else(|e| e.into_inner());
                let should_retry = !st.closed
                    && !st.child_exited
                    && !st.tainted
                    && st
                        .title_watch
                        .as_ref()
                        .is_some_and(|w| !w.resolved && w.session_id == watch_sid);
                if should_retry {
                    let inner_retry = Arc::clone(&inner_title);
                    let sid_retry = watch_sid.clone();
                    let cwd_retry = watch_cwd.clone();
                    let retry_handle = tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(2500)).await;
                        let _ = inner_retry
                            .query_session_list_title(&sid_retry, &cwd_retry, 2000)
                            .await;
                    });
                    if let Some(w) = st.title_watch.as_mut() {
                        w.retry_abort = Some(retry_handle.abort_handle());
                    }
                }
            }
            let _ = done_tx.send(true);
            let mut st = inner_title.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.pending_title_lookup_seq == lookup_seq {
                st.pending_title_lookup_rx = None;
            }
        });
    }

    Ok(DriverRunResult {
        exit_code: Some(0),
        session_id: Some(session_id),
        error_message: None,
        handshake_failed: None,
        resumed: *actually_resumed,
        reusable: Some(reusable),
    })
}

// ============================================================================
// One-Shot Driver Wrapper & `HarnessRunDriver` Implementations
// ============================================================================

/// One-shot ACP driver wrapper: settles immediately (0ms) after the turn completes and
/// disposes the child process once any initial `session/list` title lookup finishes.
pub fn drive_acp_process(
    child: tokio::process::Child,
    options: AcpSessionOptions,
    profile: AcpHarnessProfile,
) -> AcpHandle {
    let conn = create_acp_client_connection(child, profile);
    let handle = conn.execute_turn(options);

    let conn_done = conn.clone();
    let inner_done = handle.done;
    let done = Box::pin(async move {
        let result = inner_done.await;
        let pending_title = if result.exit_code == Some(0) {
            conn_done.get_pending_title_lookup()
        } else {
            None
        };
        if let Some(fut) = pending_title {
            let conn_dispose = conn_done.clone();
            tokio::spawn(async move {
                fut.await;
                conn_dispose.dispose_async(Some(300), None);
            });
        } else {
            conn_done.dispose_async(Some(300), None);
        }
        result
    });

    let conn_int = conn.clone();
    let inner_int = handle.graceful_interrupt_fn;
    let graceful_interrupt_fn: BoxGracefulInterruptFn = Arc::new(
        move |grace_ms, on_before_interrupt, on_before_hard_cancel| {
            let c = conn_int.clone();
            let f = Arc::clone(&inner_int);
            Box::pin(async move {
                let clean = f(grace_ms, on_before_interrupt, on_before_hard_cancel).await;
                if !clean {
                    c.dispose_async(Some(0), None);
                }
                clean
            })
        },
    );

    let conn_cancel = conn;
    let inner_cancel = handle.cancel_fn;
    let cancel_fn: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        inner_cancel();
        conn_cancel.dispose_async(Some(0), None);
    });

    AcpHandle {
        done,
        cancel_fn,
        graceful_interrupt_fn,
        steer_fn: handle.steer_fn,
    }
}

fn dedupe_args(args: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for arg in args {
        if seen.insert(arg.clone()) {
            out.push(arg);
        }
    }
    out
}

struct BuiltinAcpDriver {
    profile: AcpHarnessProfile,
}

impl HarnessRunDriver for BuiltinAcpDriver {
    fn id(&self) -> RunDriverId {
        RunDriverId::Acp
    }

    fn warm_pool_protocol(&self) -> Option<WarmPoolProtocol> {
        Some(WarmPoolProtocol::Acp)
    }

    fn can_handle(&self, ctx: &DriverResolveContext) -> bool {
        ctx.target.harness == self.profile.harness
            && self.profile.supported_actions.contains(&ctx.action)
    }

    fn resolve_spawn(&self, ctx: &DriverResolveContext) -> MangosteenResult<DriverSpawn> {
        let bin = ctx
            .target_harness_info
            .as_ref()
            .and_then(|info| info.executable.as_deref())
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.profile.default_executable)
            .to_string();
        let model_info = ctx.target_harness_info.as_ref().and_then(|info| {
            info.models
                .iter()
                .find(|m| m.id == ctx.target.model)
                .or_else(|| {
                    info.models.iter().find(|m| {
                        m.effort_variants
                            .as_ref()
                            .is_some_and(|v| v.values().any(|val| val == &ctx.target.model))
                    })
                })
        });
        let mut raw_base = self.profile.spawn_args.clone();
        if let Some(launch_fn) = self.profile.launch_model_args {
            raw_base.extend(launch_fn(&ctx.target, model_info));
        }
        let mut args = dedupe_args(raw_base);
        if let Some(extra_fn) = self.profile.extra_spawn_args {
            args.extend(extra_fn(ctx));
        }
        let mut display_parts = Vec::with_capacity(args.len() + 1);
        display_parts.push(bin.clone());
        display_parts.extend(args.iter().cloned());
        let mut display_command = display_parts.join(" ");
        if let Some(sid) = &ctx.resumed_session_id {
            display_command.push_str(&format!(" --resume {sid}"));
        }
        Ok(DriverSpawn {
            command: bin,
            args,
            display_command,
            stdio_pipe: true,
            env: None,
        })
    }

    fn capabilities(&self, _ctx: &DriverResolveContext) -> DriverCapabilities {
        ACP_CAPABILITIES
    }

    fn attach(
        &self,
        child: tokio::process::Child,
        options: DriverAttachOptions,
    ) -> RunDriverSession {
        let handle =
            drive_acp_process(child, map_acp_attach_options(options), self.profile.clone());
        RunDriverSession::new(
            RunDriverId::Acp,
            ACP_CAPABILITIES,
            handle.done,
            handle.cancel_fn,
            Some(handle.graceful_interrupt_fn),
            Arc::new(|| {}),
            Arc::new(String::new),
            Some(handle.steer_fn),
        )
    }
}

pub fn create_acp_driver(profile: AcpHarnessProfile) -> Arc<dyn HarnessRunDriver> {
    Arc::new(BuiltinAcpDriver { profile })
}

#[derive(Clone)]
pub struct CustomAcpRuntimeTarget {
    pub agent: CustomAcpAgentConfig,
    pub bare_model: Option<String>,
    pub profile: AcpHarnessProfile,
}

fn custom_acp_resolve_config_selection(
    target: &ModelTarget,
    model_info: Option<&DiscoveredModel>,
) -> AcpConfigSelection {
    let raw = target.model.trim();
    let dynamic_bare_model = if raw.is_empty() || raw == "default" {
        None
    } else if raw.contains('/') {
        parse_custom_acp_model_id(raw).and_then(|p| p.model)
    } else {
        Some(raw.to_string())
    };
    let adapted_effort = match model_info {
        Some(info) => {
            if info.effort_locked == Some(true) {
                info.default_effort
            } else if info.supported_efforts.as_ref().is_some_and(Vec::is_empty) {
                None
            } else {
                clamp_effort_to_model(target.reasoning_effort, Some(info))
            }
        }
        None => target.reasoning_effort,
    };
    AcpConfigSelection {
        model: dynamic_bare_model,
        reasoning_effort: adapted_effort.map(|e| reasoning_effort_as_str(e).to_string()),
    }
}

pub fn resolve_custom_acp_runtime_target(
    model_id: &str,
    custom_acp_lookup: Option<&CustomAcpAgentLookup>,
) -> MangosteenResult<CustomAcpRuntimeTarget> {
    let parsed = parse_custom_acp_model_id(model_id).ok_or_else(|| {
        MangosteenError::new(
            MangosteenErrorCode::InvalidInput,
            format!("无效的自定义 ACP 模型标识：{model_id}"),
        )
    })?;
    let agent = custom_acp_lookup
        .and_then(|lookup| lookup(&parsed.agent_id))
        .filter(|a| a.enabled != Some(false))
        .ok_or_else(|| {
            MangosteenError::new(
                MangosteenErrorCode::NotFound,
                format!(
                    "未找到已启用的自定义 ACP Agent：{}（请检查 ~/.mangosteen-hub/acp.json）",
                    parsed.agent_id
                ),
            )
        })?;
    let bare_model = parsed.model.or_else(|| agent.default_model.clone());
    let profile = AcpHarnessProfile {
        harness: HarnessId::Acp,
        display_name: agent.name.clone(),
        log_name: format!("acp:{}", agent.id),
        default_executable: agent.command.clone(),
        spawn_args: agent.args.clone().unwrap_or_default(),
        supported_actions: vec![
            AgentAction::Turn,
            AgentAction::Plan,
            AgentAction::Heal,
            AgentAction::Review,
            AgentAction::Summarize,
        ],
        protocol_only: true,
        require_model_config: false,
        auto_generates_session_title: false,
        launch_model_args: None,
        extra_spawn_args: None,
        resolve_config_selection: Some(custom_acp_resolve_config_selection),
    };
    Ok(CustomAcpRuntimeTarget {
        agent,
        bare_model,
        profile,
    })
}

struct CustomAcpDriver {
    default_lookup: Option<CustomAcpAgentLookup>,
}

const CUSTOM_ACP_ACTIONS: &[AgentAction] = &[
    AgentAction::Turn,
    AgentAction::Plan,
    AgentAction::Heal,
    AgentAction::Review,
    AgentAction::Summarize,
];

impl HarnessRunDriver for CustomAcpDriver {
    fn id(&self) -> RunDriverId {
        RunDriverId::Acp
    }

    fn warm_pool_protocol(&self) -> Option<WarmPoolProtocol> {
        Some(WarmPoolProtocol::Acp)
    }

    fn can_handle(&self, ctx: &DriverResolveContext) -> bool {
        ctx.target.harness == HarnessId::Acp && CUSTOM_ACP_ACTIONS.contains(&ctx.action)
    }

    fn resolve_spawn(&self, ctx: &DriverResolveContext) -> MangosteenResult<DriverSpawn> {
        let lookup = ctx
            .custom_acp_lookup
            .as_ref()
            .or(self.default_lookup.as_ref());
        let resolved = resolve_custom_acp_runtime_target(&ctx.target.model, lookup)?;
        let bin = if Path::new(&resolved.agent.command).is_absolute() {
            resolved.agent.command.clone()
        } else {
            which_in_path(&resolved.agent.command).unwrap_or_else(|| resolved.agent.command.clone())
        };
        let args = resolved.agent.args.unwrap_or_default();
        let mut display_parts = Vec::with_capacity(args.len() + 1);
        display_parts.push(bin.clone());
        display_parts.extend(args.iter().cloned());
        let mut display_command = display_parts.join(" ");
        if let Some(sid) = &ctx.resumed_session_id {
            display_command.push_str(&format!(" --resume {sid}"));
        }
        let env = resolved.agent.env.filter(|m| !m.is_empty());
        Ok(DriverSpawn {
            command: bin,
            args,
            display_command,
            stdio_pipe: true,
            env,
        })
    }

    fn capabilities(&self, _ctx: &DriverResolveContext) -> DriverCapabilities {
        ACP_CAPABILITIES
    }

    fn attach(
        &self,
        mut child: tokio::process::Child,
        mut options: DriverAttachOptions,
    ) -> RunDriverSession {
        let lookup = options
            .custom_acp_lookup
            .clone()
            .or_else(|| self.default_lookup.clone());
        match resolve_custom_acp_runtime_target(&options.model, lookup.as_ref()) {
            Ok(resolved) => {
                if let Some(bare) = resolved.bare_model {
                    options.model = bare;
                }
                if options.custom_acp_lookup.is_none() {
                    options.custom_acp_lookup = lookup;
                }
                let handle =
                    drive_acp_process(child, map_acp_attach_options(options), resolved.profile);
                RunDriverSession::new(
                    RunDriverId::Acp,
                    ACP_CAPABILITIES,
                    handle.done,
                    handle.cancel_fn,
                    Some(handle.graceful_interrupt_fn),
                    Arc::new(|| {}),
                    Arc::new(String::new),
                    Some(handle.steer_fn),
                )
            }
            Err(err) => {
                let err_msg = err.message;
                let done = Box::pin(async move {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    DriverRunResult {
                        exit_code: Some(1),
                        session_id: None,
                        error_message: Some(err_msg),
                        handshake_failed: Some(true),
                        resumed: None,
                        reusable: Some(false),
                    }
                });
                RunDriverSession::new(
                    RunDriverId::Acp,
                    ACP_CAPABILITIES,
                    done,
                    Arc::new(|| {}),
                    None,
                    Arc::new(|| {}),
                    Arc::new(String::new),
                    None,
                )
            }
        }
    }
}

pub fn create_custom_acp_driver() -> Arc<dyn HarnessRunDriver> {
    Arc::new(CustomAcpDriver {
        default_lookup: None,
    })
}

pub fn create_custom_acp_driver_with_lookup(
    lookup: CustomAcpAgentLookup,
) -> Arc<dyn HarnessRunDriver> {
    Arc::new(CustomAcpDriver {
        default_lookup: Some(lookup),
    })
}

pub fn map_acp_attach_options(options: DriverAttachOptions) -> AcpSessionOptions {
    let on_totals = options.on_authoritative_totals;
    let on_usage: OnUsageFn = Arc::new(move |usage, turns_count| {
        on_totals(DriverAuthoritativeTotals {
            usage: Some(usage),
            cost_usd: None,
            turns_count,
        });
    });

    AcpSessionOptions {
        cwd: options.cwd,
        prompt: options.prompt,
        developer_instructions: options.developer_instructions,
        prompt_without_role_prefix: options.prompt_without_role_prefix,
        fallback_fresh_prompt: options.fallback_fresh_prompt,
        native_slash_prompt: options.native_slash_prompt,
        fallback_native_slash_prompt: options.fallback_native_slash_prompt,
        input_attachments: options.input_attachments,
        fallback_input_attachments: options.fallback_input_attachments,
        extra_dirs: options.extra_dirs,
        mcp_servers: options.mcp_servers,
        mcp_signature: options.mcp_signature,
        model: (!options.model.is_empty()).then_some(options.model),
        reasoning_effort: options.reasoning_effort,
        resumed_session_id: options.resumed_session_id,
        permission_policy: options.permission_policy,
        os_sandbox_active: options.os_sandbox_active,
        model_info: options.target_model_info,
        collect_session_title: options.collect_session_title,
        custom_acp_lookup: options.custom_acp_lookup,
        on_activity: Some(options.on_activity),
        on_phase: options.on_phase,
        on_protocol_setup_ms: options.on_protocol_setup_ms,
        on_session_id: Some(options.on_session_id),
        on_session_title: options.on_session_title,
        on_effective_model: options.on_effective_model,
        on_available_commands: options.on_available_commands,
        on_discovered_models: options.on_discovered_models,
        on_delta: Some(options.on_delta),
        on_trace_event: Some(options.on_trace_event),
        on_context_usage: options.on_context_usage,
        on_usage: Some(on_usage),
        on_reply_text: Some(options.on_reply_text),
        on_replace_reply_text: options.on_replace_reply_text,
        on_generated_media: options.on_generated_media,
        on_display_text: Some(options.on_display_text),
        on_warning: Some(options.on_warning),
        on_approval_request: options.on_approval_request,
        on_elicitation_request: options.on_elicitation_request,
        on_cancel_elicitation: options.on_cancel_elicitation,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mgs_protocol::McpScope;
    use std::collections::BTreeMap;

    #[test]
    fn normalizes_inclusive_and_disjoint_acp_usage_and_deduplicates_thought_tokens() {
        // AGY/Gemini style: outputTokens includes thoughtTokens, inputTokens includes cacheRead.
        let raw_agy = json!({
            "inputTokens": 13053,
            "outputTokens": 34,
            "cachedReadTokens": 1000,
            "cachedWriteTokens": 0,
            "thoughtTokens": 30,
            "totalTokens": 13087,
        });
        let u = normalize_acp_usage(raw_agy.as_object().unwrap()).unwrap();
        assert_eq!(
            u,
            RunTokenUsage {
                input_tokens: 13053,
                uncached_input_tokens: 12053,
                cache_read_tokens: 1000,
                cache_write_tokens: 0,
                output_tokens: 4,
                reasoning_tokens: 30,
                total_tokens: 13087,
            }
        );

        // Disjoint cache style: rawInput is uncached only.
        let raw_disjoint = json!({
            "inputTokens": 500,
            "cachedReadTokens": 1500,
            "outputTokens": 100,
            "totalTokens": 2100,
        });
        let u2 = normalize_acp_usage(raw_disjoint.as_object().unwrap()).unwrap();
        assert_eq!(u2.input_tokens, 2000);
        assert_eq!(u2.uncached_input_tokens, 500);
        assert_eq!(u2.cache_read_tokens, 1500);
        assert_eq!(u2.output_tokens, 100);
        assert_eq!(u2.total_tokens, 2100);
    }

    #[test]
    fn parses_agy_ask_question_fields_with_recommended_markers_and_multi_select() {
        let raw = json!({
            "questions": [
                {
                    "is_multi_select": false,
                    "question": "归档入口放哪里？",
                    "options": ["(Recommended) 顶部按钮旁", "底部工具栏"]
                },
                {
                    "is_multi_select": true,
                    "question": "还要附带哪些优化？",
                    "options": ["(Recommended) 隐藏空项目", "显示返回活跃按钮"]
                }
            ]
        });
        let fields = parse_agy_ask_question_fields(&raw).unwrap();
        assert_eq!(fields.len(), 2);
        assert_eq!(fields[0].kind, ElicitationFieldKind::SingleSelect);
        assert_eq!(fields[0].key, "q_1");
        assert_eq!(fields[0].custom_field_key.as_deref(), Some("q_1_custom"));
        let opt0 = &fields[0].options.as_ref().unwrap()[0];
        assert_eq!(opt0.value, "(Recommended) 顶部按钮旁");
        assert_eq!(opt0.label, "顶部按钮旁");
        assert_eq!(opt0.recommended, Some(true));
        assert_eq!(fields[1].kind, ElicitationFieldKind::MultiSelect);
    }

    #[test]
    fn formats_acp_mcp_servers_for_stdio_cwd_and_http() {
        let mut env = BTreeMap::new();
        env.insert("TOKEN".to_string(), "abc".to_string());
        let servers = vec![
            ResolvedMcpServer {
                id: "fs".to_string(),
                name: "FS".to_string(),
                transport: McpTransportType::Stdio,
                scope: McpScope::Global,
                command: Some("mcp-fs".to_string()),
                args: Some(vec!["--ro".to_string()]),
                cwd: Some("/tmp/work".to_string()),
                env: Some(env),
                url: None,
                headers: None,
            },
            ResolvedMcpServer {
                id: "remote".to_string(),
                name: "Remote".to_string(),
                transport: McpTransportType::Http,
                scope: McpScope::Project,
                command: None,
                args: None,
                cwd: None,
                env: None,
                url: Some("https://mcp.example.com".to_string()),
                headers: None,
            },
        ];

        let posix_no_http = format_acp_mcp_servers(&servers, false, Some("linux"));
        assert_eq!(posix_no_http.wire_servers.len(), 1);
        assert_eq!(posix_no_http.wire_servers[0]["command"], "/bin/sh");
        assert_eq!(posix_no_http.skipped_http_ids, vec!["remote"]);
        assert!(posix_no_http.skipped_cwd_ids.is_empty());

        let win_with_http = format_acp_mcp_servers(&servers, true, Some("win32"));
        assert_eq!(win_with_http.wire_servers.len(), 1);
        assert_eq!(win_with_http.wire_servers[0]["type"], "http");
        assert_eq!(win_with_http.skipped_cwd_ids, vec!["fs"]);
        assert!(win_with_http.skipped_http_ids.is_empty());
    }

    #[test]
    fn picks_nearest_effort_option_including_grouped_and_aliased_labels() {
        let grouped = json!([
            { "group": "Standard", "options": [{ "value": "Low" }, { "value": "Medium" }] },
            { "group": "Deep", "options": [{ "value": "High" }, { "value": "Extra_High" }] }
        ]);
        let vals = extract_config_option_values(Some(&grouped));
        assert_eq!(vals, vec!["Low", "Medium", "High", "Extra_High"]);
        assert_eq!(
            pick_nearest_effort_option("xhigh", &vals).as_deref(),
            Some("Extra_High")
        );
        assert_eq!(
            pick_nearest_effort_option("high", &vals).as_deref(),
            Some("High")
        );
    }

    #[test]
    fn resolves_native_mode_candidates_by_policy() {
        assert_eq!(
            resolve_acp_native_mode_candidates(RunPermissionPolicy::Plan, false),
            vec!["plan", "readOnly", "read-only", "ask", "default"]
        );
        assert_eq!(
            resolve_acp_native_mode_candidates(RunPermissionPolicy::ActiveReview, false),
            vec!["plan", "readOnly", "read-only", "ask", "default"]
        );
        assert_eq!(
            resolve_acp_native_mode_candidates(RunPermissionPolicy::Write, false),
            vec![
                "yolo",
                "bypassPermissions",
                "build",
                "acceptEdits",
                "accept-edits"
            ]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn end_to_end_acp_connection_handles_handshake_tools_permissions_titles_and_warm_reuse() {
        use crate::drivers::acp_profiles::agy_acp_profile;
        use mgs_core::process_tree::configure_tokio_process_group;
        use std::process::Stdio;

        let script = r#"
import sys, json

current_model = "gemini-4-neon"
current_effort = "high"
current_mode = "default"
next_req_id = 1000
pending_perm = False

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

def cfg_opts():
    return [
        {
            "id": "model", "category": "model", "type": "select", "currentValue": current_model,
            "options": [
                {"value": "gemini-4-neon", "name": "Gemini 4 Neon"},
                {"value": "gemini-4-carbon", "name": "Gemini 4 Carbon"},
            ],
        },
        {
            "id": "thought_level", "category": "thought_level", "type": "select", "currentValue": current_effort,
            "options": [{"value": "low"}, {"value": "medium"}, {"value": "high"}],
        },
        {
            "id": "mode", "category": "mode", "type": "select", "currentValue": current_mode,
            "options": [{"value": "default"}, {"value": "accept-edits"}, {"value": "plan"}],
        },
    ]

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    if "id" in msg and "method" not in msg:
        if pending_perm:
            pending_perm = False
        continue
    method = msg.get("method", "")
    params = msg.get("params") or {}
    if method == "initialize":
        send({
            "jsonrpc": "2.0", "id": msg["id"],
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": True,
                    "promptCapabilities": {"image": True},
                    "sessionCapabilities": {"resume": {}, "list": {}, "additionalDirectories": {}},
                },
            },
        })
    elif method == "session/new":
        send({
            "jsonrpc": "2.0", "id": msg["id"],
            "result": {
                "sessionId": "sess-rust-1",
                "configOptions": cfg_opts(),
                "modes": {"currentModeId": current_mode, "availableModes": [{"id": "default"}, {"id": "accept-edits"}, {"id": "plan"}]},
            },
        })
        send({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {
                "sessionId": "sess-rust-1",
                "update": {
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [{"name": "goal", "description": "Run goal"}],
                },
            },
        })
    elif method == "session/set_config_option":
        cid = params.get("configId")
        val = params.get("value")
        if cid == "model": current_model = val
        elif cid == "thought_level": current_effort = val
        elif cid == "mode": current_mode = val
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"configOptions": cfg_opts()}})
    elif method == "session/prompt":
        sid = params["sessionId"]
        send({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "tc-1",
                    "kind": "execute",
                    "title": "run_command",
                    "rawInput": {"CommandLine": "echo hi"},
                },
            },
        })
        send({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "tc-1",
                    "status": "completed",
                    "rawOutput": "Command exited with code 0.\nhi\n",
                },
            },
        })
        send({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": f"OK model={current_model} mode={current_mode} effort={current_effort}"},
                },
            },
        })
        send({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "usage_update",
                    "used": 1034, "size": 100000,
                    "_meta": {"antigravity": {"turnUsage": {"inputTokens": 1000, "outputTokens": 34, "thoughtTokens": 30, "cachedReadTokens": 200, "totalTokens": 1034}}},
                },
            },
        })
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
    elif method == "session/list":
        send({
            "jsonrpc": "2.0", "id": msg["id"],
            "result": {"sessions": [{"sessionId": "sess-rust-1", "cwd": params.get("cwd", ""), "title": "Rust ACP 测试标题"}]},
        })
"#;

        let mut cmd = tokio::process::Command::new("python3");
        cmd.args(["-u", "-c", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_tokio_process_group(&mut cmd);
        let child = cmd.spawn().expect("spawn mock python3 acp server");

        let conn = create_acp_client_connection(child, agy_acp_profile());
        let replies: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let titles: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let cmds: Arc<Mutex<Vec<HarnessSlashCommand>>> = Arc::new(Mutex::new(Vec::new()));
        let usages: Arc<Mutex<Vec<RunTokenUsage>>> = Arc::new(Mutex::new(Vec::new()));

        let replies_cb = Arc::clone(&replies);
        let titles_cb = Arc::clone(&titles);
        let cmds_cb = Arc::clone(&cmds);
        let usages_cb = Arc::clone(&usages);

        let handle1 = conn.execute_turn(AcpSessionOptions {
            cwd: "/tmp".to_string(),
            prompt: "hello".to_string(),
            developer_instructions: None,
            prompt_without_role_prefix: None,
            fallback_fresh_prompt: None,
            native_slash_prompt: None,
            fallback_native_slash_prompt: None,
            input_attachments: Vec::new(),
            fallback_input_attachments: Vec::new(),
            extra_dirs: Vec::new(),
            mcp_servers: Vec::new(),
            mcp_signature: None,
            model: Some("gemini-4-carbon".to_string()),
            reasoning_effort: Some(ReasoningEffort::Xhigh),
            resumed_session_id: None,
            permission_policy: RunPermissionPolicy::Write,
            os_sandbox_active: false,
            model_info: None,
            collect_session_title: true,
            custom_acp_lookup: None,
            on_activity: None,
            on_phase: None,
            on_protocol_setup_ms: None,
            on_session_id: None,
            on_session_title: Some(Arc::new(move |t| {
                titles_cb.lock().unwrap().push(t.to_string());
            })),
            on_effective_model: None,
            on_available_commands: Some(Arc::new(move |list| {
                cmds_cb.lock().unwrap().extend(list);
            })),
            on_discovered_models: None,
            on_delta: None,
            on_trace_event: None,
            on_context_usage: None,
            on_usage: Some(Arc::new(move |u, _| {
                usages_cb.lock().unwrap().push(u);
            })),
            on_reply_text: Some(Arc::new(move |text| {
                replies_cb.lock().unwrap().push(text.to_string());
            })),
            on_replace_reply_text: None,
            on_generated_media: None,
            on_display_text: None,
            on_warning: None,
            on_approval_request: Arc::new(|_| true),
            on_elicitation_request: None,
            on_cancel_elicitation: None,
        });

        let res1 = handle1.done.await;
        assert_eq!(res1.exit_code, Some(0));
        assert_eq!(res1.session_id.as_deref(), Some("sess-rust-1"));
        assert_eq!(res1.reusable, Some(true));
        assert!(conn.is_reusable());
        assert!(conn.supports_plan_switch());

        if let Some(title_fut) = conn.get_pending_title_lookup() {
            title_fut.await;
        }
        assert_eq!(titles.lock().unwrap().as_slice(), &["Rust ACP 测试标题"]);
        assert_eq!(cmds.lock().unwrap().len(), 1);
        assert_eq!(cmds.lock().unwrap()[0].name, "goal");
        assert_eq!(
            replies.lock().unwrap().as_slice(),
            &["OK model=gemini-4-carbon mode=accept-edits effort=high"]
        );
        {
            let guard = usages.lock().unwrap();
            let u = &guard[0];
            assert_eq!(u.output_tokens, 4);
            assert_eq!(u.reasoning_tokens, 30);
        }

        // Turn 2: warm reuse switching to Plan mode!
        let replies2: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let replies2_cb = Arc::clone(&replies2);
        let handle2 = conn.execute_turn(AcpSessionOptions {
            cwd: "/tmp".to_string(),
            prompt: "plan it".to_string(),
            developer_instructions: None,
            prompt_without_role_prefix: None,
            fallback_fresh_prompt: None,
            native_slash_prompt: None,
            fallback_native_slash_prompt: None,
            input_attachments: Vec::new(),
            fallback_input_attachments: Vec::new(),
            extra_dirs: Vec::new(),
            mcp_servers: Vec::new(),
            mcp_signature: None,
            model: Some("gemini-4-carbon".to_string()),
            reasoning_effort: Some(ReasoningEffort::Medium),
            resumed_session_id: Some("sess-rust-1".to_string()),
            permission_policy: RunPermissionPolicy::Plan,
            os_sandbox_active: false,
            model_info: None,
            collect_session_title: false,
            custom_acp_lookup: None,
            on_activity: None,
            on_phase: None,
            on_protocol_setup_ms: None,
            on_session_id: None,
            on_session_title: None,
            on_effective_model: None,
            on_available_commands: None,
            on_discovered_models: None,
            on_delta: None,
            on_trace_event: None,
            on_context_usage: None,
            on_usage: None,
            on_reply_text: Some(Arc::new(move |text| {
                replies2_cb.lock().unwrap().push(text.to_string());
            })),
            on_replace_reply_text: None,
            on_generated_media: None,
            on_display_text: None,
            on_warning: None,
            on_approval_request: Arc::new(|_| true),
            on_elicitation_request: None,
            on_cancel_elicitation: None,
        });
        let res2 = handle2.done.await;
        assert_eq!(res2.exit_code, Some(0));
        assert_eq!(res2.resumed, Some(true));
        assert_eq!(
            replies2.lock().unwrap().as_slice(),
            &["OK model=gemini-4-carbon mode=plan effort=medium"]
        );

        conn.dispose_async(Some(100), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn end_to_end_acp_handles_permissions_synthetic_ask_question_and_expired_resume_fallback()
    {
        use std::collections::BTreeMap;
        use std::process::Stdio;

        use mgs_core::process_tree::configure_tokio_process_group;
        use mgs_protocol::{ElicitationResponsePayload, ElicitationValue};

        use crate::drivers::acp_profiles::agy_acp_profile;

        let script = r#"
import sys, json

next_req_id = 500
prompt_count = 0
active_cancel = None
pending_perm_id = None
perm_outcomes = []

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    if "id" in msg and "method" not in msg:
        if msg["id"] == pending_perm_id:
            perm_outcomes.append(msg.get("result", {}).get("outcome", {}).get("optionId"))
            pending_perm_id = None
            if len(perm_outcomes) == 1:
                next_req_id += 1
                pending_perm_id = next_req_id
                send({
                    "jsonrpc": "2.0", "id": pending_perm_id,
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": "sess-fresh-1",
                        "toolCall": {"toolCallId": "p2", "kind": "execute", "title": "run_command", "rawInput": {"CommandLine": "rm -rf /"}},
                        "options": [
                            {"optionId": "allow_once", "kind": "allow_once"},
                            {"optionId": "reject_once", "kind": "reject_once"},
                        ],
                    },
                })
            else:
                send({
                    "jsonrpc": "2.0", "method": "session/update",
                    "params": {
                        "sessionId": "sess-fresh-1",
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": "tc-ask-1",
                            "name": "ask_question",
                            "status": "pending",
                            "kind": "other",
                            "title": "Run ask_question",
                            "rawInput": {"questions": [{"is_multi_select": False, "question": "选择方案？", "options": ["(Recommended) 方案A", "方案B"]}]},
                        },
                    },
                })
        continue

    method = msg.get("method", "")
    params = msg.get("params") or {}
    if method == "initialize":
        send({
            "jsonrpc": "2.0", "id": msg["id"],
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {"loadSession": True, "sessionCapabilities": {"resume": {}}},
            },
        })
    elif method == "session/resume":
        send({
            "jsonrpc": "2.0", "id": msg["id"],
            "error": {"code": -32004, "message": "session not found"},
        })
    elif method == "session/new":
        send({
            "jsonrpc": "2.0", "id": msg["id"],
            "result": {
                "sessionId": "sess-fresh-1",
                "configOptions": [
                    {"id": "model", "category": "model", "currentValue": "gemini-4-neon", "options": [{"value": "gemini-4-neon"}]},
                ],
            },
        })
    elif method == "session/cancel":
        if active_cancel:
            cid, sid = active_cancel
            active_cancel = None
            send({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": {"sessionUpdate": "tool_call_update", "toolCallId": "tc-ask-1", "status": "failed"},
                },
            })
            send({"jsonrpc": "2.0", "id": cid, "result": {"stopReason": "cancelled"}})
    elif method == "session/prompt":
        prompt_count += 1
        sid = params["sessionId"]
        prompt_text = params["prompt"][0]["text"]
        if prompt_count == 1:
            active_cancel = (msg["id"], sid)
            next_req_id += 1
            pending_perm_id = next_req_id
            send({
                "jsonrpc": "2.0", "id": pending_perm_id,
                "method": "session/request_permission",
                "params": {
                    "sessionId": sid,
                    "toolCall": {"toolCallId": "p1", "kind": "execute", "title": "run_command", "rawInput": {"CommandLine": "cargo test"}},
                    "options": [
                        {"optionId": "allow_once", "kind": "allow_once"},
                        {"optionId": "reject_once", "kind": "reject_once"},
                    ],
                },
            })
        else:
            send({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {
                    "sessionId": sid,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": f"PERMS={','.join(perm_outcomes)} FOLLOWUP={prompt_text}"},
                    },
                },
            })
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"stopReason": "end_turn"}})
"#;

        let mut cmd = tokio::process::Command::new("python3");
        cmd.args(["-u", "-c", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_tokio_process_group(&mut cmd);
        let child = cmd.spawn().expect("spawn mock python3 acp server");

        let replies: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let replies_cb = Arc::clone(&replies);
        let warnings: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let warnings_cb = Arc::clone(&warnings);
        let trace_events: Arc<Mutex<Vec<PartialTraceEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let trace_cb = Arc::clone(&trace_events);

        let handle = drive_acp_process(
            child,
            AcpSessionOptions {
                cwd: "/tmp".to_string(),
                prompt: "initial prompt".to_string(),
                developer_instructions: None,
                prompt_without_role_prefix: None,
                fallback_fresh_prompt: Some(Arc::new(|| "FALLBACK_HANDOFF_PROMPT".to_string())),
                native_slash_prompt: None,
                fallback_native_slash_prompt: None,
                input_attachments: Vec::new(),
                fallback_input_attachments: Vec::new(),
                extra_dirs: Vec::new(),
                mcp_servers: Vec::new(),
                mcp_signature: None,
                model: Some("gemini-4-neon".to_string()),
                reasoning_effort: None,
                resumed_session_id: Some("expired-sess-999".to_string()),
                permission_policy: RunPermissionPolicy::Write,
                os_sandbox_active: false,
                model_info: None,
                collect_session_title: false,
                custom_acp_lookup: None,
                on_activity: None,
                on_phase: None,
                on_protocol_setup_ms: None,
                on_session_id: None,
                on_session_title: None,
                on_effective_model: None,
                on_available_commands: None,
                on_discovered_models: None,
                on_delta: None,
                on_trace_event: Some(Arc::new(move |ev| {
                    trace_cb.lock().unwrap().push(ev);
                })),
                on_context_usage: None,
                on_usage: None,
                on_reply_text: Some(Arc::new(move |text| {
                    replies_cb.lock().unwrap().push(text.to_string());
                })),
                on_replace_reply_text: None,
                on_generated_media: None,
                on_display_text: None,
                on_warning: Some(Arc::new(move |w| {
                    warnings_cb.lock().unwrap().push(w.to_string());
                })),
                on_approval_request: Arc::new(|req| req.command.as_deref() != Some("rm -rf /")),
                on_elicitation_request: Some(Arc::new(|req| {
                    assert_eq!(req.source, Some(ElicitationSource::AcpToolQuestion));
                    if let Some(cb) = &req.on_created {
                        cb("elicit-1");
                    }
                    let mut content = BTreeMap::new();
                    content.insert(
                        "q_1".to_string(),
                        ElicitationValue::String("(Recommended) 方案A".to_string()),
                    );
                    Box::pin(async move {
                        ElicitationResponsePayload {
                            action: ElicitationAction::Accept,
                            content: Some(content),
                        }
                    })
                })),
                on_cancel_elicitation: None,
            },
            agy_acp_profile(),
        );

        let res = handle.done.await;
        assert_eq!(res.exit_code, Some(0));
        assert_eq!(res.resumed, Some(false));
        assert_eq!(res.session_id.as_deref(), Some("sess-fresh-1"));
        assert!(
            warnings
                .lock()
                .unwrap()
                .iter()
                .any(|w| w.contains("原生会话已失效"))
        );

        let reply = replies.lock().unwrap().join("");
        assert!(reply.contains("PERMS=allow_once,reject_once"));
        assert!(reply.contains("方案A"));

        // Verify the synthetically answered ask_question tool ended cleanly (not is_error).
        let ask_end = trace_events.lock().unwrap().iter().find_map(|ev| match ev {
            RunTraceEventPayload::ToolEnd {
                call_id,
                is_error,
                output,
                ..
            } if call_id == "tc-ask-1" => Some((*is_error, output.clone())),
            _ => None,
        });
        let (is_error, output) = ask_end.expect("expected tc-ask-1 tool.end");
        assert_eq!(is_error, None);
        assert!(output.unwrap_or_default().contains("方案A"));
    }
}
