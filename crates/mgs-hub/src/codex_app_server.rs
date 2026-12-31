//! Codex App-Server JSON-RPC 2.0 protocol client, persistent worker connection,
//! and one-shot process driver.
//!
//! Mirrors `src/hub/codex_app_server.ts` with full protocol, sandbox/approval policy,
//! interactive elicitation, warm thread reuse, native mid-turn steering, compaction,
//! multimodal image input/output, and error diagnostics parity.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use mgs_core::elicitation::{
    format_elicitation_answer_summary, normalize_persisted_questions, parse_recommended_label,
    parse_safe_http_url,
};
use mgs_core::fs::is_process_alive;
use mgs_core::process_tree::is_process_group_alive;
#[cfg(not(unix))]
use mgs_core::process_tree::{KillProcessTreeOptions, kill_tokio_child_process_tree};
use mgs_core::validate::{sanitize_harness_session_title, sanitize_output};
use mgs_protocol::{
    ApprovalKind, AssistantMessagePhase, CompactionMode, ElicitationAction, ElicitationField,
    ElicitationFieldKind, ElicitationMode, ElicitationOption, ElicitationResponsePayload,
    ElicitationSource, ElicitationValue, McpTransportType, ReplySegmentTracker, ResolvedMcpServer,
    RunTokenUsage, RunToolCategory, RunTraceEventPayload, SteerMode,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Child;
use tokio::sync::{mpsc, oneshot, watch};

use crate::drivers::jsonrpc_process::LineFramer;
use crate::drivers::types::{
    BoxGracefulInterruptFn, BoxSteerFn, CancelElicitationHandler, CapturedGeneratedMedia,
    ContextUsageUpdate, DeltaChannel, DriverApprovalProtocol, DriverApprovalRequest,
    DriverElicitationRequest, DriverElicitationResolveSource, DriverRunResult,
    FallbackPromptBuilder, GeneratedMediaOrigin, RunApprovalHandler, RunElicitationHandler,
    RunExecutionPhase, RunPermissionPolicy, SteerInput, SteerRejectReason, SteerResult,
    compute_mcp_servers_signature, is_session_expired_rpc_error, now_ms,
};
use crate::stream_adapters::{
    PartialTraceEvent, extract_touched_files, format_tool_input_bounded,
    format_tool_output_bounded, format_trace_text_bounded, summarize_tool_input, to_safe_count,
};

const MAX_CODEX_CONFIG_TOML_BYTES: u64 = 512 * 1024;
const UNSAFE_MCP_SERVER_KEYS: &[&str] = &["__proto__", "constructor", "prototype"];

const COMMAND_APPROVAL_METHODS: &[&str] = &[
    "item/commandExecution/requestApproval",
    "execCommandApproval",
];
const FILE_CHANGE_APPROVAL_METHODS: &[&str] =
    &["item/fileChange/requestApproval", "applyPatchApproval"];

const CODEX_MCP_FORWARD_EXACT_ENV_VARS: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "NVM_DIR",
    "FNM_DIR",
    "FNM_MULTISHELL_PATH",
    "VOLTA_HOME",
    "PNPM_HOME",
    "BUN_INSTALL",
    "GOPATH",
    "GOBIN",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "UV_CACHE_DIR",
    "UV_PYTHON_INSTALL_DIR",
];

const CODEX_MCP_FORWARD_ENV_PREFIXES: &[&str] = &["MISE_", "NPM_CONFIG_", "npm_config_"];

fn runtime_client_version() -> &'static str {
    option_env!("MANGOSTEEN_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

fn codex_backend_connect_stderr_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)Connection failed:\s*error sending request|error sending request for url \(https://(?:chatgpt\.com|api\.openai\.com)/",
        )
        .expect("valid CODEX_BACKEND_CONNECT_STDERR_RE")
    })
}

fn codex_workspace_routing_err_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)workspace routing discovery failed")
            .expect("valid CODEX_WORKSPACE_ROUTING_ERR_RE")
    })
}

fn codex_connection_err_re() -> &'static Regex {
    codex_backend_connect_stderr_re()
}

fn granular_approval_rejected_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)granular|approvalPolicy|approval_policy|unknown variant|invalid params")
            .expect("valid granular approval regex")
    })
}

fn provider_mismatch_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)model[_\s-]?provider|different provider|provider mismatch")
            .expect("valid provider mismatch regex")
    })
}

fn collaboration_mode_rejected_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)collaborationMode|unknown field|invalid params|unsupported")
            .expect("valid collaboration mode regex")
    })
}

// ============================================================================
// Public Types
// ============================================================================

pub type CodexActivityCb = Arc<dyn Fn() + Send + Sync>;
pub type CodexPhaseCb = Arc<dyn Fn(RunExecutionPhase) + Send + Sync>;
pub type CodexProtocolSetupMsCb = Arc<dyn Fn(u64) + Send + Sync>;
pub type CodexStringCb = Arc<dyn Fn(&str) + Send + Sync>;
pub type CodexDeltaCb = Arc<dyn Fn(DeltaChannel, &str) + Send + Sync>;
pub type CodexTraceEventCb = Arc<dyn Fn(PartialTraceEvent) + Send + Sync>;
pub type CodexContextUsageCb = Arc<dyn Fn(ContextUsageUpdate) + Send + Sync>;
pub type CodexUsageCb = Arc<dyn Fn(RunTokenUsage, Option<u64>) + Send + Sync>;
pub type CodexGeneratedMediaCb = Arc<dyn Fn(CapturedGeneratedMedia) + Send + Sync>;
pub type CodexStructuredQuestionsCb = Arc<dyn Fn(Vec<ElicitationField>) + Send + Sync>;
pub type CodexTurnDoneFuture = Pin<Box<dyn Future<Output = CodexTurnResult> + Send>>;

/// Options passed to `CodexClientConnection::execute_turn` and `drive_codex_app_server_process`.
pub struct CodexAppServerOptions {
    pub cwd: String,
    pub prompt: String,
    /// Optional developer-role instructions delivered via Codex `thread/start` `developerInstructions`.
    pub developer_instructions: Option<String>,
    /// Prompt text with `role_prefix` omitted when `developer_instructions` is sent via `thread/start`.
    pub prompt_without_role_prefix: Option<String>,
    pub fallback_fresh_prompt: Option<FallbackPromptBuilder>,
    /// Local image file paths to send as native `localImage` items in `turn/start`.
    pub input_images: Vec<String>,
    /// Inherited image paths to send when `thread/resume` fails and falls back to `fallback_fresh_prompt`.
    pub fallback_input_images: Option<Vec<String>>,
    /// Effective MCP servers injected via Codex `thread/start` / `thread/resume` `config.mcp_servers`.
    pub mcp_servers: Vec<ResolvedMcpServer>,
    /// Stable fingerprint of `mcp_servers` for hot-thread fencing (never logged).
    pub mcp_signature: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub resumed_session_id: Option<String>,
    pub permission_policy: RunPermissionPolicy,
    pub external_sandbox_active: bool,
    pub on_activity: Option<CodexActivityCb>,
    pub on_phase: Option<CodexPhaseCb>,
    pub on_protocol_setup_ms: Option<CodexProtocolSetupMsCb>,
    pub on_session_id: Option<CodexStringCb>,
    pub on_session_title: Option<CodexStringCb>,
    pub on_delta: Option<CodexDeltaCb>,
    pub on_trace_event: Option<CodexTraceEventCb>,
    pub on_context_usage: Option<CodexContextUsageCb>,
    pub on_usage: Option<CodexUsageCb>,
    pub on_reply_text: Option<CodexStringCb>,
    pub on_generated_media: Option<CodexGeneratedMediaCb>,
    pub on_display_text: Option<CodexStringCb>,
    pub on_warning: Option<CodexStringCb>,
    pub on_approval_request: RunApprovalHandler,
    pub on_elicitation_request: Option<RunElicitationHandler>,
    pub on_cancel_elicitation: Option<CancelElicitationHandler>,
    /// Structured follow-up questions emitted on non-blocking `agentMessage.questions` (Codex 0.178+).
    pub on_structured_questions: Option<CodexStructuredQuestionsCb>,
}

/// Terminal outcome of a single Codex turn.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexTurnResult {
    pub exit_code: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handshake_failed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resumed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reusable: Option<bool>,
}

impl From<CodexTurnResult> for DriverRunResult {
    fn from(res: CodexTurnResult) -> Self {
        Self {
            exit_code: Some(res.exit_code),
            session_id: res.session_id,
            error_message: res.error_message,
            handshake_failed: res.handshake_failed,
            resumed: res.resumed,
            reusable: res.reusable,
        }
    }
}

/// Handle controlling an active Codex turn.
pub struct CodexAppServerHandle {
    pub done: Pin<Box<dyn Future<Output = CodexTurnResult> + Send>>,
    cancel_fn: Arc<dyn Fn() + Send + Sync>,
    graceful_interrupt_fn: BoxGracefulInterruptFn,
    steer_fn: BoxSteerFn,
}

impl CodexAppServerHandle {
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

    pub fn into_parts(
        self,
    ) -> (
        CodexTurnDoneFuture,
        CodexActivityCb,
        BoxGracefulInterruptFn,
        BoxSteerFn,
    ) {
        (
            self.done,
            self.cancel_fn,
            self.graceful_interrupt_fn,
            self.steer_fn,
        )
    }
}

/// Options for [`CodexClientConnection::compact_thread`].
#[derive(Debug, Clone, Default)]
pub struct CodexCompactOptions {
    pub cwd: Option<String>,
    pub timeout_ms: Option<u64>,
}

/// Result of [`CodexClientConnection::compact_thread`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexCompactResult {
    pub ok: bool,
    pub error: Option<String>,
}

/// Options for [`format_codex_turn_error`].
#[derive(Debug, Clone, Copy, Default)]
pub struct FormatCodexTurnErrorOptions<'a> {
    pub additional_details: Option<&'a str>,
    pub saw_backend_connection_error: bool,
}

/// Native Codex `sandbox` mode sent on `thread/start` and `thread/resume`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum CodexNativeSandboxMode {
    #[serde(rename = "read-only")]
    ReadOnly,
    #[serde(rename = "danger-full-access")]
    DangerFullAccess,
}

impl CodexNativeSandboxMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::DangerFullAccess => "danger-full-access",
        }
    }
}

/// Granular approval settings supported by newer Codex App-Server builds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct CodexGranularApprovalPolicy {
    pub sandbox_approval: bool,
    pub rules: bool,
    pub skill_approval: bool,
    pub request_permissions: bool,
    pub mcp_elicitations: bool,
}

/// Native Codex `approvalPolicy` value sent on `thread/start`, `thread/resume`, and `turn/start`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CodexNativeApprovalPolicy {
    Never,
    Granular(CodexGranularApprovalPolicy),
}

impl CodexNativeApprovalPolicy {
    pub fn to_json_value(self) -> Value {
        match self {
            Self::Never => Value::String("never".to_string()),
            Self::Granular(g) => json!({
                "granular": {
                    "sandbox_approval": g.sandbox_approval,
                    "rules": g.rules,
                    "skill_approval": g.skill_approval,
                    "request_permissions": g.request_permissions,
                    "mcp_elicitations": g.mcp_elicitations,
                }
            }),
        }
    }

    pub const fn display_label(self) -> &'static str {
        match self {
            Self::Never => "never",
            Self::Granular(_) => "granular(mcp_elicitations)",
        }
    }
}

/// Native Codex per-turn `sandboxPolicy` sent on `turn/start`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CodexNativeSandboxPolicy {
    DangerFullAccess,
    ReadOnly { network_access: bool },
    ExternalSandboxEnabled,
}

impl CodexNativeSandboxPolicy {
    pub fn to_json_value(self) -> Value {
        match self {
            Self::DangerFullAccess => json!({ "type": "dangerFullAccess" }),
            Self::ReadOnly { network_access } => json!({
                "type": "readOnly",
                "networkAccess": network_access,
            }),
            Self::ExternalSandboxEnabled => json!({
                "type": "externalSandbox",
                "networkAccess": "enabled",
            }),
        }
    }
}

/// Combined Codex native sandbox and approval policies resolved from a Mangosteen permission policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodexNativePolicies {
    pub sandbox: CodexNativeSandboxMode,
    pub approval_policy: CodexNativeApprovalPolicy,
    pub sandbox_policy: CodexNativeSandboxPolicy,
}

/// Alias for persistent warm-pool worker naming.
pub type CodexPersistentWorker = CodexClientConnection;

// ============================================================================
// Pure Protocol & Diagnostics Helpers
// ============================================================================

/// Formats a Codex turn error, preserving the raw diagnostic while attaching Chinese
/// connectivity hints for known workspace-routing and upstream connection errors.
pub fn format_codex_turn_error(raw_message: &str, opts: FormatCodexTurnErrorOptions<'_>) -> String {
    let sanitized_base = sanitize_output(raw_message, 1200).text;
    let mut base = sanitized_base.trim().to_string();
    if base.is_empty() {
        base = "Codex turn failed".to_string();
    }
    let details = opts
        .additional_details
        .map(|d| sanitize_output(d, 300).text.trim().to_string())
        .unwrap_or_default();
    if !details.is_empty() && !base.to_lowercase().contains(&details.to_lowercase()) {
        base = format!("{base}: {details}");
    }
    if codex_workspace_routing_err_re().is_match(&base) {
        let hint = if opts.saw_backend_connection_error {
            "Codex 无法连接后端服务 chatgpt.com，通常为当前网络或代理出口节点异常所致，请检查代理节点连通性或稍后重试"
        } else {
            "Codex 后端路由发现失败，通常由网络/代理到 chatgpt.com 连通异常或上游服务短暂故障引起，请检查网络代理或稍后重试"
        };
        return sanitize_output(&format!("{base}（{hint}）"), 1500).text;
    }
    if codex_connection_err_re().is_match(&base) {
        return sanitize_output(
            &format!(
                "{base}（Codex 无法连接 OpenAI/ChatGPT 后端服务，请检查网络或代理出口节点连通性后重试）"
            ),
            1500,
        )
        .text;
    }
    sanitize_output(&base, 1500).text
}

/// Resolves Codex native thread sandbox, approval policy, and per-turn sandbox policy.
pub fn resolve_codex_native_policies(
    policy: RunPermissionPolicy,
    external_sandbox_active: bool,
    allow_mcp_elicitations: bool,
) -> CodexNativePolicies {
    let approval_policy = if allow_mcp_elicitations {
        CodexNativeApprovalPolicy::Granular(CodexGranularApprovalPolicy {
            sandbox_approval: false,
            rules: false,
            skill_approval: false,
            request_permissions: false,
            mcp_elicitations: true,
        })
    } else {
        CodexNativeApprovalPolicy::Never
    };

    match policy {
        RunPermissionPolicy::ActiveReview => CodexNativePolicies {
            sandbox: CodexNativeSandboxMode::ReadOnly,
            approval_policy: CodexNativeApprovalPolicy::Never,
            sandbox_policy: CodexNativeSandboxPolicy::ReadOnly {
                network_access: false,
            },
        },
        RunPermissionPolicy::Plan => CodexNativePolicies {
            // Open thread with danger-full-access so Plan <-> Auto can hot-switch on the exact same
            // thread via per-turn `sandboxPolicy` without triggering upward-escalation rejection.
            sandbox: CodexNativeSandboxMode::DangerFullAccess,
            approval_policy,
            sandbox_policy: CodexNativeSandboxPolicy::ReadOnly {
                network_access: true,
            },
        },
        RunPermissionPolicy::Write => CodexNativePolicies {
            sandbox: CodexNativeSandboxMode::DangerFullAccess,
            approval_policy,
            // Thread start/resume only accepts legacy modes; turn/start can delegate to the Hub sandbox.
            sandbox_policy: if external_sandbox_active {
                CodexNativeSandboxPolicy::ExternalSandboxEnabled
            } else {
                CodexNativeSandboxPolicy::DangerFullAccess
            },
        },
    }
}

/// Parses Codex `item/tool/requestUserInput` `questions` array into standard `ElicitationField` entries.
pub fn parse_codex_user_input_questions(raw_questions: Option<&Value>) -> Vec<ElicitationField> {
    let Some(arr) = raw_questions.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut fields = Vec::new();
    for (i, raw) in arr.iter().enumerate() {
        let Some(rec) = raw.as_object() else {
            continue;
        };
        let id = rec
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("q_{}", i + 1));
        let question = rec
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if question.is_empty() {
            continue;
        }
        let header = rec
            .get("header")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let is_other = rec.get("isOther").and_then(Value::as_bool) != Some(false);
        let is_secret = rec.get("isSecret").and_then(Value::as_bool) == Some(true);

        let mut options = Vec::new();
        if let Some(raw_opts) = rec.get("options").and_then(Value::as_array) {
            for raw_opt in raw_opts {
                let Some(o_rec) = raw_opt.as_object() else {
                    continue;
                };
                let raw_label = o_rec
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if raw_label.is_empty() {
                    continue;
                }
                let parsed = parse_recommended_label(raw_label);
                let description = o_rec
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                options.push(ElicitationOption {
                    value: raw_label.to_string(),
                    label: if parsed.label.is_empty() {
                        raw_label.to_string()
                    } else {
                        parsed.label
                    },
                    description,
                    recommended: parsed.recommended.then_some(true),
                });
            }
        }

        if !options.is_empty() {
            let custom_field_key = is_other.then(|| format!("{id}_custom"));
            let custom_placeholder = is_other.then(|| "输入其他自定义回答…".to_string());
            let custom_replaces_selection = is_other.then_some(true);
            fields.push(ElicitationField {
                key: id,
                kind: ElicitationFieldKind::SingleSelect,
                header,
                title: question.to_string(),
                description: None,
                required: true,
                options: Some(options),
                default_value: None,
                custom_field_key,
                custom_placeholder,
                custom_replaces_selection,
                secret: is_secret.then_some(true),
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
                key: id,
                kind: ElicitationFieldKind::Text,
                header,
                title: question.to_string(),
                description: None,
                required: true,
                options: None,
                default_value: None,
                custom_field_key: None,
                custom_placeholder: None,
                custom_replaces_selection: None,
                secret: is_secret.then_some(true),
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
    fields
}

/// Parses Codex 0.178+ non-blocking `agentMessage.questions` (`AsyncUserInputQuestion[]`).
pub fn parse_codex_async_questions(raw_questions: Option<&Value>) -> Vec<ElicitationField> {
    let Some(arr) = raw_questions.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut fields = Vec::new();
    for raw in arr {
        let Some(rec) = raw.as_object() else {
            continue;
        };
        let title = rec
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if title.is_empty() {
            continue;
        }
        let key = format!("q_{}", fields.len() + 1);
        let mut options = Vec::new();
        if let Some(raw_opts) = rec.get("options").and_then(Value::as_array) {
            for raw_opt in raw_opts {
                let Some(opt_str) = raw_opt.as_str() else {
                    continue;
                };
                if opt_str.trim().is_empty() {
                    continue;
                }
                let parsed = parse_recommended_label(opt_str);
                options.push(ElicitationOption {
                    value: opt_str.to_string(),
                    label: if parsed.label.is_empty() {
                        opt_str.trim().to_string()
                    } else {
                        parsed.label
                    },
                    description: None,
                    recommended: parsed.recommended.then_some(true),
                });
            }
        }
        if !options.is_empty() {
            fields.push(ElicitationField {
                key: key.clone(),
                kind: ElicitationFieldKind::SingleSelect,
                header: None,
                title: title.to_string(),
                description: None,
                required: true,
                options: Some(options),
                default_value: None,
                custom_field_key: Some(format!("{key}_custom")),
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
                header: None,
                title: title.to_string(),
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
    normalize_persisted_questions(Some(&fields))
}

fn build_codex_user_input_answers(
    fields: &[ElicitationField],
    response: &ElicitationResponsePayload,
) -> Map<String, Value> {
    if response.action != ElicitationAction::Accept {
        return Map::new();
    }
    let empty_map = BTreeMap::new();
    let content = response.content.as_ref().unwrap_or(&empty_map);
    let mut answers = Map::new();
    for field in fields {
        let custom_text = field
            .custom_field_key
            .as_deref()
            .and_then(|k| content.get(k))
            .and_then(|v| match v {
                ElicitationValue::String(s) => Some(s.trim()),
                _ => None,
            })
            .unwrap_or("");
        if !custom_text.is_empty() {
            answers.insert(field.key.clone(), json!({ "answers": [custom_text] }));
            continue;
        }
        match content.get(&field.key) {
            Some(ElicitationValue::String(s)) if !s.trim().is_empty() => {
                answers.insert(field.key.clone(), json!({ "answers": [s] }));
            }
            Some(ElicitationValue::StringArray(arr)) => {
                let list: Vec<&String> = arr.iter().filter(|v| !v.trim().is_empty()).collect();
                if !list.is_empty() {
                    answers.insert(field.key.clone(), json!({ "answers": list }));
                }
            }
            Some(ElicitationValue::Int(n)) => {
                answers.insert(field.key.clone(), json!({ "answers": [n.to_string()] }));
            }
            Some(ElicitationValue::Number(n)) => {
                answers.insert(field.key.clone(), json!({ "answers": [n.to_string()] }));
            }
            Some(ElicitationValue::Bool(b)) => {
                answers.insert(field.key.clone(), json!({ "answers": [b.to_string()] }));
            }
            _ => {}
        }
    }
    answers
}

/// Collects host environment variable names that should be forwarded via Codex `env_vars`.
pub fn collect_codex_mcp_forward_env_vars(host_env: &BTreeMap<String, String>) -> Vec<String> {
    let mut vars = Vec::new();
    for (key, val) in host_env {
        if val.is_empty() {
            continue;
        }
        if CODEX_MCP_FORWARD_EXACT_ENV_VARS.contains(&key.as_str())
            || CODEX_MCP_FORWARD_ENV_PREFIXES
                .iter()
                .any(|prefix| key.starts_with(prefix))
        {
            vars.push(key.clone());
        }
    }
    vars.sort();
    vars
}

fn current_host_env() -> BTreeMap<String, String> {
    std::env::vars().collect()
}

fn strip_toml_comment(line: &str) -> &str {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
        } else if in_single {
            if ch == '\'' {
                in_single = false;
            }
        } else {
            match ch {
                '"' => in_double = true,
                '\'' => in_single = true,
                '#' => return &line[..idx],
                _ => {}
            }
        }
    }
    line
}

fn parse_toml_key_token(input: &str) -> Option<(String, &str)> {
    let s = input.trim_start();
    if let Some(rest) = s.strip_prefix('"') {
        let mut out = String::new();
        let mut escaped = false;
        for (idx, ch) in rest.char_indices() {
            if escaped {
                match ch {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    'n' => out.push('\n'),
                    't' => out.push('\t'),
                    'r' => out.push('\r'),
                    other => out.push(other),
                }
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                return Some((out, &rest[idx + 1..]));
            } else {
                out.push(ch);
            }
        }
        None
    } else if let Some(rest) = s.strip_prefix('\'') {
        let end = rest.find('\'')?;
        Some((rest[..end].to_string(), &rest[end + 1..]))
    } else {
        let end = s
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
            .unwrap_or(s.len());
        if end == 0 {
            return None;
        }
        Some((s[..end].to_string(), &s[end..]))
    }
}

fn extract_mcp_server_names_from_toml(raw: &str) -> Vec<String> {
    let mut names = BTreeSet::new();
    let mut in_mcp_servers_root = false;

    for raw_line in raw.lines() {
        let line = strip_toml_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            in_mcp_servers_root = false;
            let inner = if let Some(stripped) =
                line.strip_prefix("[[").and_then(|s| s.strip_suffix("]]"))
            {
                stripped.trim()
            } else if let Some(stripped) = line.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
            {
                stripped.trim()
            } else {
                continue;
            };
            let Some((first_seg, rest)) = parse_toml_key_token(inner) else {
                continue;
            };
            if first_seg != "mcp_servers" {
                continue;
            }
            let rest = rest.trim_start();
            if rest.is_empty() {
                in_mcp_servers_root = true;
                continue;
            }
            if let Some(after_dot) = rest.strip_prefix('.')
                && let Some((server_key, _)) = parse_toml_key_token(after_dot)
                && !server_key.is_empty()
                && !UNSAFE_MCP_SERVER_KEYS.contains(&server_key.as_str())
            {
                names.insert(server_key);
            }
            continue;
        }

        if in_mcp_servers_root
            && let Some((key, rest)) = parse_toml_key_token(line)
            && rest.trim_start().starts_with('=')
            && !key.is_empty()
            && !UNSAFE_MCP_SERVER_KEYS.contains(&key.as_str())
        {
            names.insert(key);
        }
    }

    names.into_iter().collect()
}

/// Enumerates user-configured `[mcp_servers.<name>]` entries from `$CODEX_HOME/config.toml`
/// and `$HOME/.codex/config.toml` so isolated Codex runs (`active_review` / `remoteCheck`) can
/// explicitly override each server with `{ enabled: false }`.
pub fn read_user_codex_mcp_server_names(host_env: &BTreeMap<String, String>) -> Vec<String> {
    let mut config_paths = BTreeSet::new();
    if let Some(codex_home) = host_env
        .get("CODEX_HOME")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        config_paths.insert(PathBuf::from(codex_home).join("config.toml"));
    }
    if let Some(home) = host_env
        .get("HOME")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        config_paths.insert(PathBuf::from(home).join(".codex").join("config.toml"));
    }
    if let Some(user_profile) = host_env
        .get("USERPROFILE")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        config_paths.insert(
            PathBuf::from(user_profile)
                .join(".codex")
                .join("config.toml"),
        );
    }
    if config_paths.is_empty() {
        return Vec::new();
    }

    let mut names = BTreeSet::new();
    for cfg_path in config_paths {
        // Follows symlinks intentionally (matching TS `fs.statSync` for dotfile configs).
        let Ok(meta) = std::fs::metadata(&cfg_path) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_CODEX_CONFIG_TOML_BYTES {
            continue;
        }
        if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
            for name in extract_mcp_server_names_from_toml(&raw) {
                names.insert(name);
            }
        }
    }
    names.into_iter().collect()
}

/// Builds the `config.mcp_servers` map injected into Codex `thread/start` and `thread/resume`.
pub fn build_codex_mcp_servers_config(
    servers: &[ResolvedMcpServer],
    host_env: &BTreeMap<String, String>,
    disable_user_mcp_servers: bool,
) -> Option<Map<String, Value>> {
    let mut map = Map::new();
    if disable_user_mcp_servers {
        for name in read_user_codex_mcp_server_names(host_env) {
            map.insert(name, json!({ "enabled": false }));
        }
    }
    if !servers.is_empty() {
        let forward_env_vars = collect_codex_mcp_forward_env_vars(host_env);
        for s in servers {
            match s.transport {
                McpTransportType::Stdio => {
                    let Some(command) = s.command.as_deref().filter(|c| !c.is_empty()) else {
                        continue;
                    };
                    let mut entry = Map::new();
                    entry.insert("command".to_string(), Value::String(command.to_string()));
                    if let Some(args) = &s.args
                        && !args.is_empty()
                    {
                        entry.insert("args".to_string(), json!(args));
                    }
                    if let Some(cwd) = s.cwd.as_deref().filter(|c| !c.is_empty()) {
                        entry.insert("cwd".to_string(), Value::String(cwd.to_string()));
                    }
                    let explicit_env_keys: HashSet<&str> = s
                        .env
                        .as_ref()
                        .map(|m| m.keys().map(String::as_str).collect())
                        .unwrap_or_default();
                    if let Some(env_map) = &s.env
                        && !env_map.is_empty()
                    {
                        entry.insert("env".to_string(), json!(env_map));
                    }
                    let env_vars: Vec<&String> = forward_env_vars
                        .iter()
                        .filter(|k| !explicit_env_keys.contains(k.as_str()))
                        .collect();
                    if !env_vars.is_empty() {
                        entry.insert("env_vars".to_string(), json!(env_vars));
                    }
                    entry.insert("startup_timeout_sec".to_string(), json!(30));
                    entry.insert("enabled".to_string(), Value::Bool(true));
                    map.insert(s.id.clone(), Value::Object(entry));
                }
                McpTransportType::Http => {
                    let Some(url) = s.url.as_deref().filter(|u| !u.is_empty()) else {
                        continue;
                    };
                    let mut entry = Map::new();
                    entry.insert("url".to_string(), Value::String(url.to_string()));
                    if let Some(headers) = &s.headers
                        && !headers.is_empty()
                    {
                        entry.insert("http_headers".to_string(), json!(headers));
                    }
                    entry.insert("enabled".to_string(), Value::Bool(true));
                    map.insert(s.id.clone(), Value::Object(entry));
                }
            }
        }
    }
    if disable_user_mcp_servers {
        return Some(map);
    }
    (!map.is_empty()).then_some(map)
}

fn extract_codex_command(
    params: &Map<String, Value>,
    started_item: Option<&Map<String, Value>>,
) -> Option<String> {
    for src in [Some(params), started_item].into_iter().flatten() {
        for key in ["command", "cmd", "argv", "parsedCmd"] {
            let Some(val) = src.get(key) else {
                continue;
            };
            if let Some(s) = val.as_str() {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            } else if let Some(arr) = val.as_array()
                && !arr.is_empty()
                && arr.iter().all(Value::is_string)
            {
                let joined = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" ");
                let trimmed = joined.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

fn normalize_codex_token_usage(raw: &Map<String, Value>) -> Option<RunTokenUsage> {
    let input_tokens = to_safe_count(raw.get("inputTokens").or_else(|| raw.get("input_tokens")));
    let cached_input = to_safe_count(
        raw.get("cachedInputTokens")
            .or_else(|| raw.get("cached_input_tokens")),
    );
    let cache_write = to_safe_count(
        raw.get("cacheWriteInputTokens")
            .or_else(|| raw.get("cache_write_input_tokens")),
    );
    let output_tokens = to_safe_count(raw.get("outputTokens").or_else(|| raw.get("output_tokens")));
    let reasoning_tokens = to_safe_count(
        raw.get("reasoningOutputTokens")
            .or_else(|| raw.get("reasoning_output_tokens")),
    );
    let reported_total = to_safe_count(raw.get("totalTokens").or_else(|| raw.get("total_tokens")));
    // OpenAI/Codex inputTokens already includes cachedInputTokens; derive uncached without double-counting.
    let uncached_input_tokens = input_tokens.saturating_sub(cached_input);
    let total_tokens = reported_total.max(
        input_tokens
            .saturating_add(output_tokens)
            .saturating_add(reasoning_tokens),
    );
    if total_tokens == 0 && input_tokens == 0 && output_tokens == 0 {
        return None;
    }
    Some(RunTokenUsage {
        input_tokens,
        uncached_input_tokens,
        cache_read_tokens: cached_input,
        cache_write_tokens: cache_write,
        output_tokens,
        reasoning_tokens,
        total_tokens,
    })
}

fn subtract_codex_token_usage(current: &RunTokenUsage, baseline: &RunTokenUsage) -> RunTokenUsage {
    let input_tokens = current.input_tokens.saturating_sub(baseline.input_tokens);
    let cache_read_tokens = input_tokens.min(
        current
            .cache_read_tokens
            .saturating_sub(baseline.cache_read_tokens),
    );
    let cache_write_tokens = current
        .cache_write_tokens
        .saturating_sub(baseline.cache_write_tokens);
    let uncached_input_tokens = input_tokens.saturating_sub(cache_read_tokens);
    let output_tokens = current.output_tokens.saturating_sub(baseline.output_tokens);
    let reasoning_tokens = current
        .reasoning_tokens
        .saturating_sub(baseline.reasoning_tokens);
    let raw_total_delta = current.total_tokens.saturating_sub(baseline.total_tokens);
    let total_tokens = raw_total_delta.max(
        input_tokens
            .saturating_add(output_tokens)
            .saturating_add(reasoning_tokens),
    );
    RunTokenUsage {
        input_tokens,
        uncached_input_tokens,
        cache_read_tokens,
        cache_write_tokens,
        output_tokens,
        reasoning_tokens,
        total_tokens,
    }
}

fn add_codex_token_usage(acc: Option<&RunTokenUsage>, delta: &RunTokenUsage) -> RunTokenUsage {
    let Some(acc) = acc else {
        return delta.clone();
    };
    let input_tokens = acc.input_tokens.saturating_add(delta.input_tokens);
    let cache_read_tokens = acc
        .cache_read_tokens
        .saturating_add(delta.cache_read_tokens);
    let cache_write_tokens = acc
        .cache_write_tokens
        .saturating_add(delta.cache_write_tokens);
    let uncached_input_tokens = input_tokens.saturating_sub(cache_read_tokens);
    let output_tokens = acc.output_tokens.saturating_add(delta.output_tokens);
    let reasoning_tokens = acc.reasoning_tokens.saturating_add(delta.reasoning_tokens);
    let total_tokens = acc.total_tokens.saturating_add(delta.total_tokens).max(
        input_tokens
            .saturating_add(output_tokens)
            .saturating_add(reasoning_tokens),
    );
    RunTokenUsage {
        input_tokens,
        uncached_input_tokens,
        cache_read_tokens,
        cache_write_tokens,
        output_tokens,
        reasoning_tokens,
        total_tokens,
    }
}

fn is_image_generation_item(item: &Map<String, Value>, item_type: &str) -> bool {
    matches!(
        item_type,
        "imageGeneration" | "image_generation" | "image_generation_call"
    ) || (item_type == "Extension"
        && item.get("kind").and_then(Value::as_str) == Some("image_gen.generation"))
}

fn extract_image_generation_failure_text(failure: Option<&Value>) -> Option<String> {
    let failure = failure?;
    if failure.is_null() {
        return None;
    }
    if let Some(s) = failure.as_str() {
        let trimmed = s.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    let rec = failure.as_object()?;
    let ty = rec.get("type").and_then(Value::as_str).unwrap_or("");
    let msg = rec.get("message").and_then(Value::as_str).unwrap_or("");
    if !ty.is_empty() && !msg.is_empty() {
        return Some(format!("{ty}: {msg}"));
    }
    if !msg.is_empty() {
        return Some(msg.to_string());
    }
    if ty == "usageLimitExceeded" {
        return Some("图片生成额度已达上限 (usageLimitExceeded)".to_string());
    }
    if !ty.is_empty() {
        return Some(ty.to_string());
    }
    None
}

fn join_text_segments(v: Option<&Value>) -> String {
    let Some(v) = v else {
        return String::new();
    };
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    let Some(arr) = v.as_array() else {
        return String::new();
    };
    let mut parts = Vec::new();
    for item in arr {
        if let Some(s) = item.as_str() {
            if !s.is_empty() {
                parts.push(s);
            }
        } else if let Some(text) = item
            .as_object()
            .and_then(|o| o.get("text"))
            .and_then(Value::as_str)
            && !text.is_empty()
        {
            parts.push(text);
        }
    }
    parts.join("\n")
}

fn clip_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn collapse_ws_clip(s: &str, max_chars: usize) -> String {
    let flat = s.split_whitespace().collect::<Vec<_>>().join(" ");
    clip_chars(&flat, max_chars)
}

fn tail_chars(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        s.chars().skip(count - max_chars).collect()
    }
}

fn is_truthy_json(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn json_id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn json_id_to_i64(id: &Value) -> Option<i64> {
    match id {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn extract_parent_call_id(item: &Map<String, Value>) -> Option<String> {
    let meta = item.get("_meta").and_then(Value::as_object);
    let raw = item
        .get("parentCallId")
        .or_else(|| item.get("parent_call_id"))
        .or_else(|| item.get("parentToolCallId"))
        .or_else(|| item.get("parent_tool_call_id"))
        .or_else(|| meta.and_then(|m| m.get("parentCallId")))
        .or_else(|| meta.and_then(|m| m.get("parentToolCallId")));
    raw.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

struct CollabAgentMeta {
    summary: String,
    input_text: Option<String>,
    input_truncated: Option<bool>,
    prompt_preview: String,
}

fn build_collab_agent_meta(item: &Map<String, Value>, tool_name: &str) -> CollabAgentMeta {
    let prompt = item
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let message = item
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            item.get("input")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let agent_type = item
        .get("agentType")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            item.get("agent_type")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let nickname = item
        .get("nickname")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            item.get("agentNickname")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            item.get("agent_nickname")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let receiver_thread_ids: Option<Vec<String>> = item
        .get("receiverThreadIds")
        .or_else(|| item.get("receiver_thread_ids"))
        .or_else(|| item.get("ids"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .take(32)
                .map(ToString::to_string)
                .collect()
        });

    let mut payload = Map::new();
    payload.insert("tool".to_string(), Value::String(tool_name.to_string()));
    if let Some(p) = prompt {
        payload.insert("prompt".to_string(), Value::String(p.to_string()));
    }
    if let Some(m) = message {
        payload.insert("message".to_string(), Value::String(m.to_string()));
    }
    if let Some(at) = agent_type {
        payload.insert("agentType".to_string(), Value::String(at.to_string()));
    }
    if let Some(nn) = nickname {
        payload.insert("nickname".to_string(), Value::String(nn.to_string()));
    }
    if let Some(ids) = &receiver_thread_ids
        && !ids.is_empty()
    {
        payload.insert("receiverThreadIds".to_string(), json!(ids));
    }

    let label = nickname.or(agent_type);
    let prompt_preview = collapse_ws_clip(prompt.or(message).unwrap_or(""), 90);
    let lower_tool = tool_name.trim().to_ascii_lowercase();
    let recv_len = receiver_thread_ids.as_ref().map_or(0, Vec::len);

    let summary = if lower_tool == "wait" || lower_tool == "wait_agent" {
        if recv_len > 0 {
            format!("等待 {recv_len} 个子代理")
        } else if let Some(lbl) = label {
            format!("等待 {lbl}")
        } else {
            "等待子代理".to_string()
        }
    } else if lower_tool == "close_agent" || lower_tool == "close" {
        if let Some(lbl) = label {
            format!("关闭 {lbl}")
        } else if recv_len > 0 {
            format!("关闭 {recv_len} 个子代理")
        } else {
            "关闭子代理".to_string()
        }
    } else if let (Some(lbl), false) = (label, prompt_preview.is_empty()) {
        clip_chars(&format!("{lbl}: {prompt_preview}"), 120)
    } else if !prompt_preview.is_empty() {
        prompt_preview.clone()
    } else if let Some(lbl) = label {
        lbl.to_string()
    } else {
        tool_name.to_string()
    };

    let payload_val = Value::Object(payload);
    let inp = format_tool_input_bounded(Some(&payload_val));
    CollabAgentMeta {
        summary,
        input_text: inp.text,
        input_truncated: inp.truncated,
        prompt_preview,
    }
}

// ============================================================================
// Streaming UTF-8 Helper for Stderr Diagnostics
// ============================================================================

#[derive(Default)]
struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    fn decode(&mut self, bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }
        let mut combined;
        let slice = if self.pending.is_empty() {
            bytes
        } else {
            combined = std::mem::take(&mut self.pending);
            combined.extend_from_slice(bytes);
            combined.as_slice()
        };
        let mut out = String::new();
        let mut rest = slice;
        while !rest.is_empty() {
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    out.push_str(valid);
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        // SAFETY: `from_utf8` verified `..valid_up_to` is valid UTF-8.
                        out.push_str(unsafe {
                            std::str::from_utf8_unchecked(&rest[..valid_up_to])
                        });
                    }
                    match err.error_len() {
                        Some(invalid_len) => {
                            out.push('\u{FFFD}');
                            rest = &rest[valid_up_to + invalid_len..];
                        }
                        None => {
                            self.pending.extend_from_slice(&rest[valid_up_to..]);
                            break;
                        }
                    }
                }
            }
        }
        out
    }
}

// ============================================================================
// Internal RPC / Connection / Turn State
// ============================================================================

#[derive(Debug, Clone)]
struct RpcError {
    message: String,
    rpc_code: Option<i64>,
}

impl RpcError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            rpc_code: None,
        }
    }

    fn with_code(message: impl Into<String>, rpc_code: Option<i64>) -> Self {
        Self {
            message: message.into(),
            rpc_code,
        }
    }

    fn is_granular_approval_rejected(&self) -> bool {
        self.rpc_code == Some(-32602) || granular_approval_rejected_re().is_match(&self.message)
    }
}

struct PendingRpc {
    method: String,
    tx: oneshot::Sender<Result<Value, RpcError>>,
}

#[derive(Debug, Clone)]
struct CodexActiveThreadState {
    thread_id: String,
    cwd: String,
    sandbox_mode: CodexNativeSandboxMode,
    mcp_signature: String,
    model: Option<String>,
    in_plan_collaboration_mode: bool,
}

struct CodexTurnState {
    cancelled: bool,
    interrupting: bool,
    run_finished: bool,
    thread_id: Option<String>,
    turn_id: Option<String>,
    turn_dispatched: bool,
    turn_active: bool,
    turn_completed: bool,
    turn_index: u64,
    saw_backend_connection_error: bool,
    actually_resumed_session: bool,
    thread_usage_baseline: Option<RunTokenUsage>,
    latest_reported_total: Option<RunTokenUsage>,
    latest_usage: Option<RunTokenUsage>,
    latest_context_tokens: Option<u64>,
    active_server_elicitations: HashMap<String, String>,
    started_tool_items: HashMap<String, i64>,
    started_items_by_id: HashMap<String, Map<String, Value>>,
    agent_message_deltas: BTreeMap<String, String>,
    reasoning_deltas: BTreeMap<String, String>,
    completed_agent_items: HashSet<String>,
    completed_reasoning_items: HashSet<String>,
    reported_mcp_statuses: HashSet<String>,
    reply_tracker: ReplySegmentTracker,
    turn_completion_tx: Option<oneshot::Sender<Result<Map<String, Value>, RpcError>>>,
}

struct CodexTurnBinding {
    options: Arc<CodexAppServerOptions>,
    state: Mutex<CodexTurnState>,
}

type TurnCompletedRx = oneshot::Receiver<Result<Map<String, Value>, RpcError>>;

impl CodexTurnBinding {
    fn new(options: Arc<CodexAppServerOptions>) -> (Arc<Self>, TurnCompletedRx) {
        let (tx, rx) = oneshot::channel();
        let binding = Arc::new(Self {
            options,
            state: Mutex::new(CodexTurnState {
                cancelled: false,
                interrupting: false,
                run_finished: false,
                thread_id: None,
                turn_id: None,
                turn_dispatched: false,
                turn_active: false,
                turn_completed: false,
                turn_index: 0,
                saw_backend_connection_error: false,
                actually_resumed_session: false,
                thread_usage_baseline: None,
                latest_reported_total: None,
                latest_usage: None,
                latest_context_tokens: None,
                active_server_elicitations: HashMap::new(),
                started_tool_items: HashMap::new(),
                started_items_by_id: HashMap::new(),
                agent_message_deltas: BTreeMap::new(),
                reasoning_deltas: BTreeMap::new(),
                completed_agent_items: HashSet::new(),
                completed_reasoning_items: HashSet::new(),
                reported_mcp_statuses: HashSet::new(),
                reply_tracker: ReplySegmentTracker::new(),
                turn_completion_tx: Some(tx),
            }),
        });
        (binding, rx)
    }

    fn resolve_turn_completion(&self, turn_obj: Map<String, Value>) {
        let tx = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.turn_completed = true;
            st.turn_active = false;
            st.turn_completion_tx.take()
        };
        if let Some(tx) = tx {
            let _ = tx.send(Ok(turn_obj));
        }
    }

    fn reject_turn_completion(&self, err: RpcError) {
        let tx = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.turn_completion_tx.take()
        };
        if let Some(tx) = tx {
            let _ = tx.send(Err(err));
        }
    }
}

struct TerminateRequest {
    grace_ms: u64,
    on_settled: Option<Arc<dyn Fn() + Send + Sync>>,
}

struct SharedConnectionState {
    next_id: i64,
    closed: bool,
    tainted: bool,
    child_exited: bool,
    initialized: bool,
    granular_approval_unsupported: bool,
    active_thread: Option<CodexActiveThreadState>,
    current_turn: Option<Arc<CodexTurnBinding>>,
    pending: HashMap<i64, PendingRpc>,
    last_total_usage_by_thread: HashMap<String, RunTokenUsage>,
    stdin_tx: Option<mpsc::UnboundedSender<String>>,
    stderr_tail: String,
}

struct ConnectionInner {
    pid: Option<u32>,
    state: Mutex<SharedConnectionState>,
    terminate_tx: mpsc::UnboundedSender<TerminateRequest>,
}

impl ConnectionInner {
    fn write_json_line(&self, payload: &Value) {
        let line = match serde_json::to_string(payload) {
            Ok(mut s) => {
                s.push('\n');
                s
            }
            Err(_) => return,
        };
        let tx = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.closed {
                return;
            }
            st.stdin_tx.clone()
        };
        if let Some(tx) = tx {
            let _ = tx.send(line);
        }
    }

    fn is_closed(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).closed
    }

    fn is_reusable(&self) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        !st.closed && !st.child_exited && !st.tainted && st.initialized && st.current_turn.is_none()
    }

    fn next_request_id(&self) -> i64 {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let id = st.next_id;
        st.next_id += 1;
        id
    }

    fn reject_all_pending(&self, err: RpcError) {
        let (pending, turn) = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let pending: Vec<PendingRpc> = st.pending.drain().map(|(_, p)| p).collect();
            let turn = st.current_turn.clone();
            (pending, turn)
        };
        for req in pending {
            let _ = req.tx.send(Err(err.clone()));
        }
        if let Some(turn) = turn {
            turn.reject_turn_completion(err);
        }
    }

    async fn send_request(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, RpcError> {
        let (id, rx, tx_line) = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.closed || st.stdin_tx.is_none() {
                return Err(RpcError::new("codex app-server 传输已关闭"));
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
            (id, rx, st.stdin_tx.clone())
        };

        let line = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            })
        );
        if let Some(tx) = tx_line {
            if tx.send(line).is_err() {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                st.pending.remove(&id);
                return Err(RpcError::new("codex app-server 传输已关闭"));
            }
        } else {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.pending.remove(&id);
            return Err(RpcError::new("codex app-server 传输已关闭"));
        }

        match timeout_ms {
            Some(ms) => match tokio::time::timeout(Duration::from_millis(ms.max(1)), rx).await {
                Ok(Ok(res)) => res,
                Ok(Err(_)) => Err(RpcError::new("codex app-server 传输已关闭")),
                Err(_) => {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.pending.remove(&id);
                    Err(RpcError::new(format!("{method} timed out")))
                }
            },
            None => match rx.await {
                Ok(res) => res,
                Err(_) => Err(RpcError::new("codex app-server 传输已关闭")),
            },
        }
    }

    fn handle_line(self: &Arc<Self>, raw_line: &str) {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(Value::Object(msg)) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };

        let current_turn = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.current_turn.clone()
        };
        if let Some(turn) = &current_turn
            && let Some(cb) = &turn.options.on_activity
        {
            cb();
        }

        let id_val = msg.get("id").filter(|v| !v.is_null()).cloned();
        let method = msg
            .get("method")
            .and_then(Value::as_str)
            .map(ToString::to_string);

        match (id_val, method) {
            (Some(id), Some(method)) => {
                let params = msg
                    .get("params")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let inner = Arc::clone(self);
                tokio::spawn(async move {
                    inner.handle_server_request(id, method, params).await;
                });
            }
            (Some(id), None) => {
                let Some(id_num) = json_id_to_i64(&id) else {
                    return;
                };
                let pending_req = {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.pending.remove(&id_num)
                };
                let Some(req) = pending_req else {
                    return;
                };
                if let Some(err_val) = msg.get("error").filter(|v| v.is_object()) {
                    let err_rec = err_val.as_object().expect("checked is_object");
                    let err_msg = err_rec
                        .get("message")
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                        .unwrap_or_else(|| err_val.to_string());
                    let rpc_code = err_rec.get("code").and_then(Value::as_i64);
                    let _ = req.tx.send(Err(RpcError::with_code(
                        format!("{}: {err_msg}", req.method),
                        rpc_code,
                    )));
                } else {
                    let result = msg.get("result").cloned().unwrap_or(Value::Null);
                    let _ = req.tx.send(Ok(result));
                }
            }
            (None, Some(method)) => {
                let params = msg
                    .get("params")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                self.handle_notification(&method, &params);
            }
            (None, None) => {}
        }
    }

    async fn handle_server_request(
        self: &Arc<Self>,
        id: Value,
        method: String,
        params: Map<String, Value>,
    ) {
        let turn = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.current_turn.clone()
        };
        let Some(turn) = turn else {
            if COMMAND_APPROVAL_METHODS.contains(&method.as_str())
                || FILE_CHANGE_APPROVAL_METHODS.contains(&method.as_str())
            {
                self.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "decision": "decline" },
                }));
            } else if method == "item/tool/requestUserInput" {
                self.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "answers": {} },
                }));
            } else if method == "mcpServer/elicitation/request" {
                self.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "action": "cancel", "content": null, "_meta": null },
                }));
            } else {
                self.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": format!("Unsupported client method: {method}") },
                }));
            }
            return;
        };

        let options = Arc::clone(&turn.options);

        if COMMAND_APPROVAL_METHODS.contains(&method.as_str())
            || FILE_CHANGE_APPROVAL_METHODS.contains(&method.as_str())
        {
            let is_command = COMMAND_APPROVAL_METHODS.contains(&method.as_str());
            let item_id = params
                .get("itemId")
                .and_then(Value::as_str)
                .or_else(|| params.get("callId").and_then(Value::as_str))
                .unwrap_or("");
            let started_item = if !item_id.is_empty() {
                let st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.started_items_by_id.get(item_id).cloned()
            } else {
                None
            };
            let req = if is_command {
                DriverApprovalRequest {
                    protocol: DriverApprovalProtocol::Codex,
                    kind: ApprovalKind::Command,
                    command: extract_codex_command(&params, started_item.as_ref()),
                    target_paths: None,
                }
            } else {
                DriverApprovalRequest {
                    protocol: DriverApprovalProtocol::Codex,
                    kind: ApprovalKind::FileWrite,
                    command: None,
                    target_paths: None,
                }
            };
            let allowed = (options.on_approval_request)(&req);
            let cancelled = turn
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .cancelled;
            if self.is_closed() || cancelled {
                return;
            }
            self.write_json_line(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "decision": if allowed { "accept" } else { "decline" } },
            }));
            return;
        }

        if method == "item/tool/requestUserInput" {
            let fields = parse_codex_user_input_questions(params.get("questions"));
            let Some(on_elicit) = options.on_elicitation_request.clone() else {
                self.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "answers": {} },
                }));
                return;
            };
            if fields.is_empty() {
                self.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "answers": {} },
                }));
                return;
            }

            let started_at = now_ms();
            let (item_id, turn_num) = {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                let item_id = params
                    .get("itemId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("codex-question-{}-{started_at}", st.turn_index));
                let turn_num = st.turn_index.max(1);
                st.reply_tracker.on_tool_call(Some("request_user_input"));
                (item_id, turn_num)
            };

            let inp_val =
                json!({ "questions": params.get("questions").cloned().unwrap_or(Value::Null) });
            let inp = format_tool_input_bounded(Some(&inp_val));
            let summary_title = if fields.len() == 1 {
                clip_chars(&fields[0].title, 90)
            } else {
                format!("{} 个问题", fields.len())
            };
            if let Some(cb) = &options.on_trace_event {
                cb(RunTraceEventPayload::ToolStart {
                    turn_index: turn_num,
                    call_id: item_id.clone(),
                    parent_call_id: None,
                    tool_name: "request_user_input".to_string(),
                    category: RunToolCategory::Other,
                    summary: summary_title.clone(),
                    input_text: inp.text,
                    input_truncated: inp.truncated,
                    files_touched: None,
                    mgs_command: None,
                });
            }

            let req_key = json_id_key(&id);
            let message = if fields.len() == 1 {
                fields[0].title.clone()
            } else {
                format!("模型有 {} 个问题需要你确认", fields.len())
            };

            let turn_for_created = Arc::clone(&turn);
            let req_key_for_created = req_key.clone();
            let response = on_elicit(DriverElicitationRequest {
                tool_call_id: Some(item_id.clone()),
                mode: Some(ElicitationMode::Form),
                source: Some(ElicitationSource::CodexUserInput),
                url: None,
                server_name: None,
                message,
                fields: Some(fields.clone()),
                requested_schema: None,
                on_created: Some(Arc::new(move |eid: &str| {
                    let mut st = turn_for_created
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    st.active_server_elicitations
                        .insert(req_key_for_created.clone(), eid.to_string());
                })),
            })
            .await;

            let cancelled = {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.active_server_elicitations.remove(&req_key);
                st.cancelled
            };
            if self.is_closed() || cancelled {
                return;
            }

            let answers = build_codex_user_input_answers(&fields, &response);
            self.write_json_line(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "answers": answers },
            }));
            let summary_out = format_elicitation_answer_summary(&fields, &response);
            if let Some(cb) = &options.on_trace_event {
                cb(RunTraceEventPayload::ToolEnd {
                    turn_index: turn_num,
                    call_id: item_id,
                    parent_call_id: None,
                    tool_name: "request_user_input".to_string(),
                    category: RunToolCategory::Other,
                    summary: summary_title,
                    output: Some(summary_out),
                    output_bytes: None,
                    output_truncated: None,
                    is_error: None,
                    exit_code: None,
                    duration_ms: Some((now_ms() - started_at).max(0) as u64),
                    files_touched: None,
                    mgs_command: None,
                });
            }
            return;
        }

        if method == "mcpServer/elicitation/request" {
            let Some(on_elicit) = options.on_elicitation_request.clone() else {
                self.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "action": "decline", "content": null, "_meta": null },
                }));
                return;
            };
            let mode = params.get("mode").and_then(Value::as_str).unwrap_or("");
            let server_name = params
                .get("serverName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let raw_message = params.get("message").and_then(Value::as_str).unwrap_or("");
            let req_key = json_id_key(&id);

            if mode == "url" {
                let Some(safe_url) = parse_safe_http_url(params.get("url").and_then(Value::as_str))
                else {
                    self.write_json_line(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "action": "cancel", "content": null, "_meta": null },
                    }));
                    return;
                };
                let message = if !raw_message.is_empty() {
                    raw_message.to_string()
                } else if let Some(srv) = &server_name {
                    format!("{srv} 需要你完成网页授权")
                } else {
                    "需要你完成网页授权".to_string()
                };
                let turn_for_created = Arc::clone(&turn);
                let req_key_for_created = req_key.clone();
                let response = on_elicit(DriverElicitationRequest {
                    tool_call_id: None,
                    mode: Some(ElicitationMode::Url),
                    source: Some(ElicitationSource::CodexMcpElicitation),
                    url: Some(safe_url),
                    server_name,
                    message,
                    fields: None,
                    requested_schema: None,
                    on_created: Some(Arc::new(move |eid: &str| {
                        let mut st = turn_for_created
                            .state
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        st.active_server_elicitations
                            .insert(req_key_for_created.clone(), eid.to_string());
                    })),
                })
                .await;

                let cancelled = {
                    let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.active_server_elicitations.remove(&req_key);
                    st.cancelled
                };
                if self.is_closed() || cancelled {
                    return;
                }
                self.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "action": response.action, "content": null, "_meta": null },
                }));
                return;
            }

            let requested_schema = params
                .get("requestedSchema")
                .and_then(Value::as_object)
                .cloned();
            let is_form_mode = matches!(mode, "form" | "openai/form" | "openaiForm");
            let Some(requested_schema) = requested_schema.filter(|_| is_form_mode) else {
                self.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "action": "cancel", "content": null, "_meta": null },
                }));
                return;
            };

            let message = if !raw_message.is_empty() {
                raw_message.to_string()
            } else if let Some(srv) = &server_name {
                format!("{srv} 请求补充信息")
            } else {
                "需要你补充表单信息".to_string()
            };
            let turn_for_created = Arc::clone(&turn);
            let req_key_for_created = req_key.clone();
            let response = on_elicit(DriverElicitationRequest {
                tool_call_id: None,
                mode: Some(ElicitationMode::Form),
                source: Some(ElicitationSource::CodexMcpElicitation),
                url: None,
                server_name,
                message,
                fields: None,
                requested_schema: Some(requested_schema),
                on_created: Some(Arc::new(move |eid: &str| {
                    let mut st = turn_for_created
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    st.active_server_elicitations
                        .insert(req_key_for_created.clone(), eid.to_string());
                })),
            })
            .await;

            let cancelled = {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.active_server_elicitations.remove(&req_key);
                st.cancelled
            };
            if self.is_closed() || cancelled {
                return;
            }
            let content_val = if response.action == ElicitationAction::Accept {
                serde_json::to_value(response.content.unwrap_or_default())
                    .unwrap_or_else(|_| Value::Object(Map::new()))
            } else {
                Value::Null
            };
            self.write_json_line(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "action": response.action,
                    "content": content_val,
                    "_meta": null,
                },
            }));
            return;
        }

        self.write_json_line(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Unsupported client method: {method}") },
        }));
    }

    fn handle_item_started(&self, turn: &Arc<CodexTurnBinding>, item: &Map<String, Value>) {
        let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
        let parent_call_id = extract_parent_call_id(item);
        let now = now_ms();

        let (call_id, turn_num) = {
            let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
            let call_id = item
                .get("id")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("codex-item-{}-{now}", st.turn_index));
            if let Some(id_str) = item.get("id").and_then(Value::as_str)
                && !id_str.is_empty()
            {
                st.started_items_by_id
                    .insert(id_str.to_string(), item.clone());
            }
            (call_id, st.turn_index.max(1))
        };

        let emit_trace = |ev: PartialTraceEvent| {
            if let Some(cb) = &turn.options.on_trace_event {
                cb(ev);
            }
        };

        if item_type == "commandExecution" {
            {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.reply_tracker.on_tool_call(Some("exec"));
                st.started_tool_items.insert(call_id.clone(), now);
            }
            let command = item.get("command").and_then(Value::as_str).unwrap_or("");
            let inp_val = json!({ "command": command });
            let inp = format_tool_input_bounded(Some(&inp_val));
            emit_trace(RunTraceEventPayload::ToolStart {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: "exec".to_string(),
                category: RunToolCategory::Bash,
                summary: collapse_ws_clip(command, 90),
                input_text: inp.text,
                input_truncated: inp.truncated,
                files_touched: None,
                mgs_command: None,
            });
            return;
        }

        if item_type == "mcpToolCall" || item_type == "dynamicToolCall" {
            let tool_name = item
                .get("tool")
                .and_then(Value::as_str)
                .unwrap_or("mcp_tool");
            {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.reply_tracker.on_tool_call(Some(tool_name));
                st.started_tool_items.insert(call_id.clone(), now);
            }
            let args_obj = item.get("arguments");
            let files = extract_touched_files(tool_name, args_obj).all;
            let inp = format_tool_input_bounded(args_obj);
            emit_trace(RunTraceEventPayload::ToolStart {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: tool_name.to_string(),
                category: RunToolCategory::Mcp,
                summary: summarize_tool_input(args_obj),
                input_text: inp.text,
                input_truncated: inp.truncated,
                files_touched: (!files.is_empty()).then_some(files),
                mgs_command: None,
            });
            return;
        }

        if item_type == "fileChange" {
            {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.reply_tracker.on_tool_call(Some("file_change"));
                st.started_tool_items.insert(call_id.clone(), now);
            }
            let files: Vec<String> = item
                .get("changes")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| c.as_object().and_then(|o| o.get("path")))
                        .filter_map(|v| match v {
                            Value::String(s) if !s.is_empty() => Some(s.clone()),
                            _ => None,
                        })
                        .collect()
                })
                .unwrap_or_default();
            let summary = format_file_change_summary(&files);
            emit_trace(RunTraceEventPayload::ToolStart {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: "file_change".to_string(),
                category: RunToolCategory::Write,
                summary,
                input_text: None,
                input_truncated: None,
                files_touched: (!files.is_empty()).then_some(files),
                mgs_command: None,
            });
            return;
        }

        if item_type == "collabAgentToolCall" || item_type == "collabToolCall" {
            let tool_name = item
                .get("tool")
                .and_then(Value::as_str)
                .unwrap_or("collab_agent");
            {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.reply_tracker.on_tool_call(Some(tool_name));
                st.started_tool_items.insert(call_id.clone(), now);
            }
            let meta = build_collab_agent_meta(item, tool_name);
            emit_trace(RunTraceEventPayload::ToolStart {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: tool_name.to_string(),
                category: RunToolCategory::Subagent,
                summary: meta.summary,
                input_text: meta.input_text,
                input_truncated: meta.input_truncated,
                files_touched: None,
                mgs_command: None,
            });
            return;
        }

        if item_type == "webSearch" {
            {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.reply_tracker.on_tool_call(Some("web_search"));
                st.started_tool_items.insert(call_id.clone(), now);
            }
            let query = item.get("query").and_then(Value::as_str).unwrap_or("");
            emit_trace(RunTraceEventPayload::ToolStart {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: "web_search".to_string(),
                category: RunToolCategory::Web,
                summary: clip_chars(query, 90),
                input_text: None,
                input_truncated: None,
                files_touched: None,
                mgs_command: None,
            });
            return;
        }

        if is_image_generation_item(item, item_type) {
            {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.reply_tracker.on_tool_call(Some("image_gen"));
                st.started_tool_items.insert(call_id.clone(), now);
            }
            let prompt = item
                .get("revisedPrompt")
                .or_else(|| item.get("revised_prompt"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let clipped = collapse_ws_clip(prompt, 90);
            let summary = if clipped.is_empty() {
                "生成图片".to_string()
            } else {
                clipped
            };
            emit_trace(RunTraceEventPayload::ToolStart {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: "image_gen".to_string(),
                category: RunToolCategory::Media,
                summary,
                input_text: None,
                input_truncated: None,
                files_touched: None,
                mgs_command: None,
            });
            return;
        }

        if item_type == "imageView" || item_type == "image_view" {
            {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.reply_tracker.on_tool_call(Some("view_image"));
                st.started_tool_items.insert(call_id.clone(), now);
            }
            let img_path = item
                .get("path")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let summary = if img_path.is_empty() {
                "查看图片".to_string()
            } else {
                clip_chars(img_path, 90)
            };
            emit_trace(RunTraceEventPayload::ToolStart {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: "view_image".to_string(),
                category: RunToolCategory::Read,
                summary,
                input_text: None,
                input_truncated: None,
                files_touched: (!img_path.is_empty()).then(|| vec![img_path.to_string()]),
                mgs_command: None,
            });
        }
    }

    fn handle_item_completed(&self, turn: &Arc<CodexTurnBinding>, item: &Map<String, Value>) {
        let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
        let parent_call_id = extract_parent_call_id(item);

        let (call_id, turn_num, started_at) = {
            let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
            let call_id = item
                .get("id")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("codex-item-{}", st.turn_index));
            st.started_items_by_id.remove(&call_id);
            let started_at = st.started_tool_items.remove(&call_id);
            (call_id, st.turn_index.max(1), started_at)
        };

        let started_at_ms = item
            .get("startedAtMs")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite());
        let completed_at_ms = item
            .get("completedAtMs")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite());
        let item_span_duration = match (started_at_ms, completed_at_ms) {
            (Some(s), Some(e)) if e >= s => Some((e - s).round() as u64),
            _ => None,
        };
        let raw_reported_duration = item
            .get("durationMs")
            .or_else(|| item.get("duration_ms"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| v.round() as u64)
            .or(item_span_duration);
        let wall_clock_duration = started_at.map(|s| (now_ms() - s).max(0) as u64);
        let duration_ms = match (raw_reported_duration, wall_clock_duration) {
            (Some(r), _) if r > 0 => Some(r),
            (_, Some(w)) if w > 0 => Some(w),
            (r, w) => r.or(w),
        };

        let emit_trace = |ev: PartialTraceEvent| {
            if let Some(cb) = &turn.options.on_trace_event {
                cb(ev);
            }
        };
        let emit_display = |text: &str| {
            if let Some(cb) = &turn.options.on_display_text {
                cb(text);
            }
        };

        if item_type == "agentMessage" {
            let async_questions = parse_codex_async_questions(item.get("questions"));
            let raw_text = {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.completed_agent_items.insert(call_id.clone());
                let delta_fallback = st.agent_message_deltas.remove(&call_id).unwrap_or_default();
                item.get("text")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .unwrap_or(delta_fallback)
            };
            let phase = match item.get("phase").and_then(Value::as_str) {
                Some("commentary") => Some(AssistantMessagePhase::Commentary),
                Some("final_answer") => Some(AssistantMessagePhase::FinalAnswer),
                _ => None,
            };
            let clean = raw_text.trim();
            if !async_questions.is_empty() {
                if let Some(cb) = &turn.options.on_structured_questions {
                    cb(async_questions);
                }
            } else if !clean.is_empty() {
                // Subsequent substantive assistant message without questions supersedes earlier ones,
                // while preserving questions captured before Codex 0.178+ trailing empty agentMessage.
                if let Some(cb) = &turn.options.on_structured_questions {
                    cb(Vec::new());
                }
            }
            if clean.is_empty() {
                return;
            }
            let bounded = format_trace_text_bounded(clean);
            emit_trace(RunTraceEventPayload::AssistantMessage {
                turn_index: turn_num,
                text: bounded.text,
                phase,
                truncated: bounded.truncated.then_some(true),
            });
            emit_display(&format!("{clean}\n"));
            turn.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .reply_tracker
                .push_assistant_message(clean, phase);
            return;
        }

        if item_type == "plan" {
            let raw_text = {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.completed_agent_items.insert(call_id.clone());
                let delta_fallback = st.agent_message_deltas.remove(&call_id).unwrap_or_default();
                item.get("text")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .unwrap_or(delta_fallback)
            };
            let clean = raw_text.trim();
            if clean.is_empty() {
                return;
            }
            let bounded = format_trace_text_bounded(clean);
            emit_trace(RunTraceEventPayload::AssistantMessage {
                turn_index: turn_num,
                text: bounded.text,
                phase: Some(AssistantMessagePhase::FinalAnswer),
                truncated: bounded.truncated.then_some(true),
            });
            emit_display(&format!("{clean}\n"));
            turn.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .reply_tracker
                .push_assistant_message(clean, Some(AssistantMessagePhase::FinalAnswer));
            return;
        }

        if item_type == "reasoning" {
            let delta_fallback = {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.completed_reasoning_items.insert(call_id.clone());
                st.reasoning_deltas.remove(&call_id).unwrap_or_default()
            };
            let summary_txt = join_text_segments(item.get("summary"));
            let summary_txt = summary_txt.trim();
            let content_txt = join_text_segments(item.get("content"));
            let content_txt = content_txt.trim();
            let raw_think = if !content_txt.is_empty() {
                content_txt
            } else if !summary_txt.is_empty() {
                summary_txt
            } else {
                delta_fallback.trim()
            };
            if raw_think.is_empty() {
                return;
            }
            let bounded = format_trace_text_bounded(raw_think);
            emit_trace(RunTraceEventPayload::Thinking {
                turn_index: turn_num,
                text: bounded.text,
                duration_ms: None,
                truncated: bounded.truncated.then_some(true),
            });
            emit_display(&format!("💭 {raw_think}\n"));
            return;
        }

        if item_type == "commandExecution" {
            let command = item.get("command").and_then(Value::as_str).unwrap_or("");
            let raw_out = item
                .get("aggregatedOutput")
                .and_then(Value::as_str)
                .unwrap_or("");
            let exit_code = item
                .get("exitCode")
                .and_then(Value::as_i64)
                .and_then(|c| i32::try_from(c).ok());
            let summary = collapse_ws_clip(command, 90);
            if started_at.is_none() {
                let inp_val = json!({ "command": command });
                let inp = format_tool_input_bounded(Some(&inp_val));
                emit_trace(RunTraceEventPayload::ToolStart {
                    turn_index: turn_num,
                    call_id: call_id.clone(),
                    parent_call_id: parent_call_id.clone(),
                    tool_name: "exec".to_string(),
                    category: RunToolCategory::Bash,
                    summary: summary.clone(),
                    input_text: inp.text,
                    input_truncated: inp.truncated,
                    files_touched: None,
                    mgs_command: None,
                });
            }
            let out_val = Value::String(raw_out.to_string());
            let bounded_out = format_tool_output_bounded(Some(&out_val));
            emit_trace(RunTraceEventPayload::ToolEnd {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: "exec".to_string(),
                category: RunToolCategory::Bash,
                summary: summary.clone(),
                output: bounded_out.output,
                output_bytes: bounded_out.output_bytes,
                output_truncated: bounded_out.output_truncated,
                is_error: exit_code.filter(|&c| c != 0).map(|_| true),
                exit_code,
                duration_ms,
                files_touched: None,
                mgs_command: None,
            });
            emit_display(&format!("exec: {summary}\n"));
            return;
        }

        if item_type == "mcpToolCall" || item_type == "dynamicToolCall" {
            let tool_name = item
                .get("tool")
                .and_then(Value::as_str)
                .unwrap_or("mcp_tool");
            let args_obj = item.get("arguments");
            let files = extract_touched_files(tool_name, args_obj).all;
            let summary = summarize_tool_input(args_obj);
            if started_at.is_none() {
                let inp = format_tool_input_bounded(args_obj);
                emit_trace(RunTraceEventPayload::ToolStart {
                    turn_index: turn_num,
                    call_id: call_id.clone(),
                    parent_call_id: parent_call_id.clone(),
                    tool_name: tool_name.to_string(),
                    category: RunToolCategory::Mcp,
                    summary: summary.clone(),
                    input_text: inp.text,
                    input_truncated: inp.truncated,
                    files_touched: (!files.is_empty()).then(|| files.clone()),
                    mgs_command: None,
                });
            }
            let raw_out = item
                .get("error")
                .filter(|v| !v.is_null())
                .or_else(|| item.get("result").filter(|v| !v.is_null()))
                .or_else(|| item.get("contentItems").filter(|v| !v.is_null()));
            let bounded_out = format_tool_output_bounded(raw_out);
            let is_error = is_truthy_json(item.get("error"))
                || item.get("status").and_then(Value::as_str) == Some("failed")
                || item.get("success").and_then(Value::as_bool) == Some(false);
            emit_trace(RunTraceEventPayload::ToolEnd {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: tool_name.to_string(),
                category: RunToolCategory::Mcp,
                summary,
                output: bounded_out.output,
                output_bytes: bounded_out.output_bytes,
                output_truncated: bounded_out.output_truncated,
                is_error: is_error.then_some(true),
                exit_code: None,
                duration_ms,
                files_touched: (!files.is_empty()).then_some(files),
                mgs_command: None,
            });
            emit_display(&format!("🔧 调用工具: {tool_name}\n"));
            return;
        }

        if item_type == "webSearch" {
            let query = item.get("query").and_then(Value::as_str).unwrap_or("");
            let summary = clip_chars(query, 90);
            if started_at.is_none() {
                emit_trace(RunTraceEventPayload::ToolStart {
                    turn_index: turn_num,
                    call_id: call_id.clone(),
                    parent_call_id: parent_call_id.clone(),
                    tool_name: "web_search".to_string(),
                    category: RunToolCategory::Web,
                    summary: summary.clone(),
                    input_text: None,
                    input_truncated: None,
                    files_touched: None,
                    mgs_command: None,
                });
            }
            emit_trace(RunTraceEventPayload::ToolEnd {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: "web_search".to_string(),
                category: RunToolCategory::Web,
                summary: summary.clone(),
                output: None,
                output_bytes: None,
                output_truncated: None,
                is_error: None,
                exit_code: None,
                duration_ms: None,
                files_touched: None,
                mgs_command: None,
            });
            emit_display(&format!("🔧 web_search ({summary})\n"));
            return;
        }

        if item_type == "collabAgentToolCall" || item_type == "collabToolCall" {
            let tool_name = item
                .get("tool")
                .and_then(Value::as_str)
                .unwrap_or("collab_agent");
            turn.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .reply_tracker
                .on_tool_call(Some(tool_name));
            let meta = build_collab_agent_meta(item, tool_name);
            let status_str = item.get("status").and_then(Value::as_str).unwrap_or("");
            if started_at.is_none() {
                emit_trace(RunTraceEventPayload::ToolStart {
                    turn_index: turn_num,
                    call_id: call_id.clone(),
                    parent_call_id: parent_call_id.clone(),
                    tool_name: tool_name.to_string(),
                    category: RunToolCategory::Subagent,
                    summary: meta.summary.clone(),
                    input_text: meta.input_text,
                    input_truncated: meta.input_truncated,
                    files_touched: None,
                    mgs_command: None,
                });
            }
            let fallback_out_val = Value::String(if !status_str.is_empty() {
                format!("status={status_str}")
            } else {
                meta.summary.clone()
            });
            let raw_out = item
                .get("agentsStates")
                .filter(|v| !v.is_null())
                .or_else(|| item.get("result").filter(|v| !v.is_null()))
                .unwrap_or(&fallback_out_val);
            let bounded_out = format_tool_output_bounded(Some(raw_out));
            emit_trace(RunTraceEventPayload::ToolEnd {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: tool_name.to_string(),
                category: RunToolCategory::Subagent,
                summary: meta.summary,
                output: bounded_out.output,
                output_bytes: bounded_out.output_bytes,
                output_truncated: bounded_out.output_truncated,
                is_error: (status_str == "failed").then_some(true),
                exit_code: None,
                duration_ms,
                files_touched: None,
                mgs_command: None,
            });
            if meta.prompt_preview.is_empty() {
                emit_display(&format!("🤖 {tool_name}\n"));
            } else {
                emit_display(&format!("🤖 {tool_name} ({})\n", meta.prompt_preview));
            }
            return;
        }

        if item_type == "fileChange" {
            turn.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .reply_tracker
                .on_tool_call(Some("file_change"));
            let changes = item.get("changes").and_then(Value::as_array);
            let mut files = Vec::new();
            let mut diff_parts = Vec::new();
            if let Some(arr) = changes {
                for c in arr {
                    let Some(rec) = c.as_object() else {
                        continue;
                    };
                    let p = rec.get("path").and_then(Value::as_str).unwrap_or("");
                    if !p.is_empty() {
                        files.push(p.to_string());
                    }
                    let d = rec.get("diff").and_then(Value::as_str).unwrap_or("");
                    if !d.is_empty() {
                        if !p.is_empty() {
                            diff_parts.push(format!("--- {p}\n{d}"));
                        } else {
                            diff_parts.push(d.to_string());
                        }
                    }
                }
            }
            let summary = format_file_change_summary(&files);
            let raw_out_val = Value::String(if !diff_parts.is_empty() {
                diff_parts.join("\n\n")
            } else {
                summary.clone()
            });
            let bounded_out = format_tool_output_bounded(Some(&raw_out_val));
            if started_at.is_none() {
                emit_trace(RunTraceEventPayload::ToolStart {
                    turn_index: turn_num,
                    call_id: call_id.clone(),
                    parent_call_id: parent_call_id.clone(),
                    tool_name: "file_change".to_string(),
                    category: RunToolCategory::Write,
                    summary: summary.clone(),
                    input_text: None,
                    input_truncated: None,
                    files_touched: (!files.is_empty()).then(|| files.clone()),
                    mgs_command: None,
                });
            }
            emit_trace(RunTraceEventPayload::ToolEnd {
                turn_index: turn_num,
                call_id,
                parent_call_id,
                tool_name: "file_change".to_string(),
                category: RunToolCategory::Write,
                summary: summary.clone(),
                output: bounded_out.output.or(Some(summary)),
                output_bytes: bounded_out.output_bytes,
                output_truncated: bounded_out.output_truncated,
                is_error: None,
                exit_code: None,
                duration_ms,
                files_touched: (!files.is_empty()).then_some(files),
                mgs_command: None,
            });
            return;
        }

        if is_image_generation_item(item, item_type) {
            turn.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .reply_tracker
                .on_tool_call(Some("image_gen"));
            let revised_prompt = item
                .get("revisedPrompt")
                .or_else(|| item.get("revised_prompt"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let saved_path = item
                .get("savedPath")
                .or_else(|| item.get("saved_path"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let base64_data = item
                .get("result")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| s.len() > 64)
                .map(ToString::to_string);
            let file_id = item
                .get("fileId")
                .or_else(|| item.get("file_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let failure_text = extract_image_generation_failure_text(item.get("failure"));
            let status_str = item
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let is_error =
                failure_text.is_some() || status_str == "failed" || status_str == "error";
            let clipped = collapse_ws_clip(revised_prompt, 90);
            let summary = if clipped.is_empty() {
                "生成图片".to_string()
            } else {
                clipped
            };

            if started_at.is_none() {
                emit_trace(RunTraceEventPayload::ToolStart {
                    turn_index: turn_num,
                    call_id: call_id.clone(),
                    parent_call_id: None,
                    tool_name: "image_gen".to_string(),
                    category: RunToolCategory::Media,
                    summary: summary.clone(),
                    input_text: (!revised_prompt.is_empty()).then(|| revised_prompt.to_string()),
                    input_truncated: None,
                    files_touched: None,
                    mgs_command: None,
                });
            }
            let output_text = if is_error {
                failure_text.unwrap_or_else(|| "图片生成失败".to_string())
            } else if let Some(sp) = &saved_path {
                sp.clone()
            } else if base64_data.is_some() {
                "图片已生成".to_string()
            } else if let Some(fid) = &file_id {
                format!("远程图片 fileId: {fid}（未提供本地文件或内联图像数据）")
            } else {
                "图片已生成".to_string()
            };
            emit_trace(RunTraceEventPayload::ToolEnd {
                turn_index: turn_num,
                call_id,
                parent_call_id: None,
                tool_name: "image_gen".to_string(),
                category: RunToolCategory::Media,
                summary: summary.clone(),
                output: Some(output_text.clone()),
                output_bytes: None,
                output_truncated: None,
                is_error: is_error.then_some(true),
                exit_code: None,
                duration_ms,
                files_touched: saved_path.as_ref().map(|p| vec![p.clone()]),
                mgs_command: None,
            });
            if !is_error
                && (saved_path.is_some() || base64_data.is_some())
                && let Some(cb) = &turn.options.on_generated_media
            {
                cb(CapturedGeneratedMedia {
                    saved_path: saved_path.clone(),
                    base64_data: base64_data.clone(),
                    mime_type: None,
                    file_name: None,
                    caption: (!revised_prompt.is_empty()).then(|| revised_prompt.to_string()),
                    origin: GeneratedMediaOrigin::CodexImageGen,
                });
            }
            if is_error {
                emit_display(&format!("❌ image_gen: {output_text}\n"));
            } else {
                let label = if let Some(sp) = &saved_path {
                    sp.as_str()
                } else if file_id.is_some() && base64_data.is_none() {
                    output_text.as_str()
                } else {
                    summary.as_str()
                };
                emit_display(&format!("🖼️ 生成图片: {label}\n"));
            }
            return;
        }

        if item_type == "imageView" || item_type == "image_view" {
            turn.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .reply_tracker
                .on_tool_call(Some("view_image"));
            let img_path = item
                .get("path")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let summary = if img_path.is_empty() {
                "查看图片".to_string()
            } else {
                clip_chars(img_path, 90)
            };
            if started_at.is_none() {
                emit_trace(RunTraceEventPayload::ToolStart {
                    turn_index: turn_num,
                    call_id: call_id.clone(),
                    parent_call_id: None,
                    tool_name: "view_image".to_string(),
                    category: RunToolCategory::Read,
                    summary: summary.clone(),
                    input_text: None,
                    input_truncated: None,
                    files_touched: (!img_path.is_empty()).then(|| vec![img_path.to_string()]),
                    mgs_command: None,
                });
            }
            emit_trace(RunTraceEventPayload::ToolEnd {
                turn_index: turn_num,
                call_id,
                parent_call_id: None,
                tool_name: "view_image".to_string(),
                category: RunToolCategory::Read,
                summary: summary.clone(),
                output: (!img_path.is_empty()).then(|| img_path.to_string()),
                output_bytes: None,
                output_truncated: None,
                is_error: None,
                exit_code: None,
                duration_ms,
                files_touched: (!img_path.is_empty()).then(|| vec![img_path.to_string()]),
                mgs_command: None,
            });
            emit_display(&format!("🖼️ view_image ({summary})\n"));
            return;
        }

        if item_type == "contextCompaction" {
            emit_trace(RunTraceEventPayload::ContextCompaction {
                turn_index: turn_num,
                mode: CompactionMode::Explicit,
                before_tokens: None,
                after_tokens: None,
                reclaimed_tokens: None,
                summary: None,
            });
        }
    }

    fn handle_notification(&self, method: &str, params: &Map<String, Value>) {
        let turn = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.current_turn.clone()
        };
        let Some(turn) = turn else {
            return;
        };

        if method == "thread/started" {
            if let Some(tid) = params
                .get("thread")
                .and_then(Value::as_object)
                .and_then(|t| t.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.thread_id.is_none() {
                    st.thread_id = Some(tid.to_string());
                }
            }
            return;
        }

        if method == "turn/started" {
            let closed = self.is_closed();
            let turn_index = {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.turn_index += 1;
                if let Some(tid) = params
                    .get("turn")
                    .and_then(Value::as_object)
                    .and_then(|t| t.get("id"))
                    .and_then(Value::as_str)
                {
                    st.turn_id = Some(tid.to_string());
                }
                if !st.turn_completed && !st.cancelled && !closed {
                    st.turn_active = true;
                }
                st.turn_index
            };
            if let Some(cb) = &turn.options.on_trace_event {
                cb(RunTraceEventPayload::TurnStart { turn_index });
            }
            return;
        }

        if method == "item/agentMessage/delta" || method == "item/plan/delta" {
            let delta = params.get("delta").and_then(Value::as_str).unwrap_or("");
            if delta.is_empty() {
                return;
            }
            let item_id = params.get("itemId").and_then(Value::as_str).unwrap_or("");
            if !item_id.is_empty() {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.agent_message_deltas
                    .entry(item_id.to_string())
                    .or_default()
                    .push_str(delta);
            }
            if let Some(cb) = &turn.options.on_delta {
                cb(DeltaChannel::Text, delta);
            }
            return;
        }

        if method == "item/reasoning/summaryTextDelta" || method == "item/reasoning/textDelta" {
            let delta = params.get("delta").and_then(Value::as_str).unwrap_or("");
            if delta.is_empty() {
                return;
            }
            let item_id = params.get("itemId").and_then(Value::as_str).unwrap_or("");
            if !item_id.is_empty() {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                st.reasoning_deltas
                    .entry(item_id.to_string())
                    .or_default()
                    .push_str(delta);
            }
            if let Some(cb) = &turn.options.on_delta {
                cb(DeltaChannel::Thinking, delta);
            }
            return;
        }

        if method == "item/commandExecution/outputDelta" || method == "item/fileChange/outputDelta"
        {
            let delta = params.get("delta").and_then(Value::as_str).unwrap_or("");
            let item_id = params.get("itemId").and_then(Value::as_str).unwrap_or("");
            if !delta.is_empty() {
                if let Some(cb) = &turn.options.on_activity {
                    cb();
                }
                if let Some(cb) = &turn.options.on_display_text {
                    cb(delta);
                }
                if !item_id.is_empty() {
                    let turn_num = turn
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .turn_index
                        .max(1);
                    if let Some(cb) = &turn.options.on_trace_event {
                        cb(RunTraceEventPayload::ToolProgress {
                            turn_index: turn_num,
                            call_id: item_id.to_string(),
                            output_delta: Some(clip_chars(delta, 512)),
                            status_text: None,
                        });
                    }
                }
            }
            return;
        }

        if method == "mcpServer/startupStatus/updated" {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let status = params
                .get("status")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let configured =
                !name.is_empty() && turn.options.mcp_servers.iter().any(|s| s.id == name);
            if configured && (status == "ready" || status == "failed") {
                let err_text = params
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let dedup_key = format!("{name}:{status}:{err_text}");
                let inserted = {
                    let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.reported_mcp_statuses.insert(dedup_key)
                };
                if inserted {
                    if let Some(cb) = &turn.options.on_activity {
                        cb();
                    }
                    if status == "failed" {
                        self.state
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .active_thread = None;
                        let detail = if err_text.is_empty() {
                            String::new()
                        } else {
                            format!("：{err_text}")
                        };
                        if let Some(cb) = &turn.options.on_warning {
                            cb(&format!("[mangosteen] ⚠️ MCP「{name}」启动失败{detail}\n"));
                        }
                    } else {
                        let dur = params
                            .get("durationMs")
                            .and_then(Value::as_f64)
                            .filter(|v| v.is_finite())
                            .map(|v| format!(" ({}ms)", v.round() as i64))
                            .unwrap_or_default();
                        if let Some(cb) = &turn.options.on_display_text {
                            cb(&format!("🔌 MCP 已就绪: {name}{dur}\n"));
                        }
                    }
                }
            }
            return;
        }

        if method == "item/mcpToolCall/progress" {
            let item_id = params.get("itemId").and_then(Value::as_str).unwrap_or("");
            let status_text = params
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| params.get("status").and_then(Value::as_str))
                .unwrap_or("");
            if !item_id.is_empty() && !status_text.is_empty() {
                if let Some(cb) = &turn.options.on_activity {
                    cb();
                }
                let turn_num = turn
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .turn_index
                    .max(1);
                if let Some(cb) = &turn.options.on_trace_event {
                    cb(RunTraceEventPayload::ToolProgress {
                        turn_index: turn_num,
                        call_id: item_id.to_string(),
                        output_delta: None,
                        status_text: Some(clip_chars(status_text, 240)),
                    });
                }
            }
            return;
        }

        if method == "thread/compacted" {
            let turn_num = turn
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .turn_index
                .max(1);
            if let Some(cb) = &turn.options.on_trace_event {
                cb(RunTraceEventPayload::ContextCompaction {
                    turn_index: turn_num,
                    mode: CompactionMode::Explicit,
                    before_tokens: None,
                    after_tokens: None,
                    reclaimed_tokens: None,
                    summary: None,
                });
            }
            return;
        }

        if method == "item/started"
            && let Some(item) = params.get("item").and_then(Value::as_object)
        {
            self.handle_item_started(&turn, item);
            return;
        }

        if method == "item/completed"
            && let Some(item) = params.get("item").and_then(Value::as_object)
        {
            self.handle_item_completed(&turn, item);
            return;
        }

        if method == "thread/tokenUsage/updated"
            && let Some(tu) = params.get("tokenUsage").and_then(Value::as_object)
        {
            let total = tu.get("total").and_then(Value::as_object);
            let last = tu.get("last").and_then(Value::as_object);
            let normalized_total = total.and_then(normalize_codex_token_usage);
            let normalized_last = last.and_then(normalize_codex_token_usage);

            let last_input = last
                .map(|l| to_safe_count(l.get("inputTokens").or_else(|| l.get("input_tokens"))))
                .unwrap_or(0);
            let model_context_window = to_safe_count(
                tu.get("modelContextWindow")
                    .or_else(|| tu.get("model_context_window")),
            );

            let (run_usage, turn_num, should_emit) = {
                let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(nt) = &normalized_total {
                    st.latest_reported_total = Some(nt.clone());
                }
                // `thread/resume` may push historical cumulative totals before `turn/start`;
                // record them as baseline without counting them as this turn's usage.
                if !st.turn_dispatched {
                    if let Some(nt) = normalized_total {
                        st.thread_usage_baseline = Some(nt);
                    }
                    (None, 1, false)
                } else {
                    let run_usage = if let Some(nt) = normalized_total {
                        if st.thread_usage_baseline.is_none() {
                            if st.actually_resumed_session
                                && let Some(nl) = &normalized_last
                                && nt.total_tokens >= nl.total_tokens
                            {
                                st.thread_usage_baseline =
                                    Some(subtract_codex_token_usage(&nt, nl));
                            } else {
                                st.thread_usage_baseline = Some(RunTokenUsage::default());
                            }
                        }
                        let baseline = st
                            .thread_usage_baseline
                            .as_ref()
                            .expect("baseline initialized");
                        Some(subtract_codex_token_usage(&nt, baseline))
                    } else {
                        normalized_last
                            .as_ref()
                            .map(|nl| add_codex_token_usage(st.latest_usage.as_ref(), nl))
                    };

                    if let Some(ru) = &run_usage
                        && ru.total_tokens > 0
                    {
                        st.latest_usage = Some(ru.clone());
                    }
                    if last_input > 0 {
                        st.latest_context_tokens = Some(last_input);
                    }
                    (run_usage, st.turn_index.max(1), true)
                }
            };

            if !should_emit {
                return;
            }
            if let Some(ru) = &run_usage
                && ru.total_tokens > 0
                && let Some(cb) = &turn.options.on_usage
            {
                cb(ru.clone(), Some(turn_num));
            }
            let valid_usage = run_usage.filter(|u| u.total_tokens > 0);
            if (last_input > 0 || model_context_window > 0 || valid_usage.is_some())
                && let Some(cb) = &turn.options.on_context_usage
            {
                cb(ContextUsageUpdate {
                    context_tokens: (last_input > 0).then_some(last_input),
                    context_window: (model_context_window > 0).then_some(model_context_window),
                    usage: valid_usage,
                });
            }
            return;
        }

        if method == "serverRequest/resolved" {
            if let Some(req_id) = params.get("requestId").filter(|v| !v.is_null()) {
                let req_key = json_id_key(req_id);
                let eid = {
                    let mut st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.active_server_elicitations.remove(&req_key)
                };
                if let Some(eid) = eid
                    && let Some(cb) = &turn.options.on_cancel_elicitation
                {
                    cb(&eid, DriverElicitationResolveSource::ServerResolved);
                }
            }
            return;
        }

        if method == "thread/name/updated" {
            let event_thread_id = params.get("threadId").and_then(Value::as_str);
            let raw_name = params
                .get("threadName")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !raw_name.is_empty() {
                let matches_thread = {
                    let st = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                    match (event_thread_id, st.thread_id.as_deref()) {
                        (Some(ev_tid), Some(cur_tid)) => ev_tid == cur_tid,
                        _ => true,
                    }
                };
                if matches_thread
                    && let Some(clean_title) = sanitize_harness_session_title(raw_name)
                    && let Some(cb) = &turn.options.on_session_title
                {
                    cb(&clean_title);
                }
            }
            return;
        }

        if method == "turn/completed" {
            let t_obj = params
                .get("turn")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            turn.resolve_turn_completion(t_obj);
            return;
        }

        if method == "error" {
            let msg = params
                .get("error")
                .and_then(Value::as_object)
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .or_else(|| params.get("message").and_then(Value::as_str))
                .unwrap_or("");
            let will_retry = params.get("willRetry").and_then(Value::as_bool) == Some(true);
            if !msg.is_empty()
                && !will_retry
                && let Some(cb) = &turn.options.on_warning
            {
                cb(&format!("[codex] {msg}\n"));
            }
        }
    }

    fn handle_stderr_chunk(&self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        let turn = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.current_turn.clone()
        };
        let Some(turn) = turn else {
            return;
        };
        {
            let tst = turn.state.lock().unwrap_or_else(|e| e.into_inner());
            if tst.saw_backend_connection_error {
                return;
            }
        }
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut combined = std::mem::take(&mut st.stderr_tail);
        combined.push_str(chunk);
        if codex_backend_connect_stderr_re().is_match(&combined) {
            drop(st);
            turn.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .saw_backend_connection_error = true;
            return;
        }
        st.stderr_tail = tail_chars(&combined, 512);
    }

    fn handle_child_exit(&self, code: Option<i32>) {
        let (should_reject, turn) = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.child_exited = true;
            st.closed = true;
            st.tainted = true;
            st.stdin_tx = None;
            let turn = st.current_turn.clone();
            let expected_shutdown = match &turn {
                None => true,
                Some(t) => {
                    t.state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .run_finished
                }
            };
            if let Some(t) = &turn {
                let mut tst = t.state.lock().unwrap_or_else(|e| e.into_inner());
                tst.turn_active = false;
                tst.turn_completed = true;
                tst.run_finished = true;
            }
            (!st.pending.is_empty() || !expected_shutdown, turn)
        };
        let _ = turn;
        if should_reject {
            let code_label = code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "null".to_string());
            self.reject_all_pending(RpcError::new(format!(
                "codex app-server exited unexpectedly (code={code_label})"
            )));
        }
    }

    fn dispose_async(&self, grace_ms: u64, on_settled: Option<Arc<dyn Fn() + Send + Sync>>) {
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(turn) = &st.current_turn {
                let mut tst = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                tst.turn_active = false;
                tst.turn_completed = true;
                tst.run_finished = true;
            }
            st.closed = true;
            st.tainted = true;
            st.stdin_tx = None;
            st.stderr_tail.clear();
        }
        self.reject_all_pending(RpcError::new("codex app-server disposed"));
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.current_turn = None;
        }
        let _ = self.terminate_tx.send(TerminateRequest {
            grace_ms,
            on_settled,
        });
    }
}

fn format_file_change_summary(files: &[String]) -> String {
    let head: Vec<&str> = files.iter().take(3).map(String::as_str).collect();
    let mut s = head.join(", ");
    if files.len() > 3 {
        s.push_str(&format!(" (+{})", files.len() - 3));
    }
    s
}

#[cfg(unix)]
fn send_codex_process_group_signal(pid: u32, sig: libc::c_int) -> bool {
    if pid <= 1 || pid == std::process::id() {
        return false;
    }
    let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: sends signal to child's dedicated process group (`-pid`), never our own group.
    if unsafe { libc::killpg(raw_pid, sig) } == 0 {
        return true;
    }
    // SAFETY: fallback to signaling child PID directly if process group already dissolved.
    unsafe { libc::kill(raw_pid, sig) == 0 }
}

fn is_codex_group_gone(pid: u32, child_exited: bool) -> bool {
    !is_process_group_alive(pid) && (child_exited || !is_process_alive(pid))
}

async fn run_child_supervisor(
    mut child: Child,
    inner: Arc<ConnectionInner>,
    mut terminate_rx: mpsc::UnboundedReceiver<TerminateRequest>,
    mut stdout_done_rx: oneshot::Receiver<()>,
) {
    let pid = child.id();
    let mut child_exited = false;
    let mut exit_code: Option<i32> = None;
    let mut settled_callbacks: Vec<Arc<dyn Fn() + Send + Sync>> = Vec::new();

    // Phase 1: wait for either natural child exit or an explicit `dispose_async` request.
    let mut first_grace_ms: Option<u64> = None;
    tokio::select! {
        status = child.wait() => {
            child_exited = true;
            exit_code = status.ok().and_then(|s| s.code());
            // Allow the stdout reader task to finish draining any final buffered JSON-RPC
            // frames (e.g. `turn/completed`) before declaring unexpected exit.
            let _ = tokio::time::timeout(Duration::from_millis(50), &mut stdout_done_rx).await;
            inner.handle_child_exit(exit_code);
        }
        req = terminate_rx.recv() => {
            match req {
                Some(req) => {
                    if let Some(cb) = req.on_settled {
                        settled_callbacks.push(cb);
                    }
                    first_grace_ms = Some(req.grace_ms);
                }
                None => {
                    // All handles dropped: clean up child immediately if still alive.
                    first_grace_ms = Some(0);
                }
            }
        }
    }

    // Drain any queued terminate callbacks.
    while let Ok(req) = terminate_rx.try_recv() {
        if let Some(cb) = req.on_settled {
            settled_callbacks.push(cb);
        }
        if first_grace_ms.is_none() {
            first_grace_ms = Some(req.grace_ms);
        }
    }

    // Phase 2: if disposal was requested and the process group is still running, escalate cleanly.
    if let Some(grace_ms) = first_grace_ms {
        let Some(pid) = pid else {
            run_settled_callbacks(&mut settled_callbacks);
            return;
        };

        if !child_exited && let Ok(Some(st)) = child.try_wait() {
            child_exited = true;
            exit_code = st.code();
        }

        if !is_codex_group_gone(pid, child_exited) {
            if grace_ms > 0 && !child_exited {
                let sleep = tokio::time::sleep(Duration::from_millis(grace_ms));
                tokio::pin!(sleep);
                loop {
                    tokio::select! {
                        status = child.wait() => {
                            child_exited = true;
                            exit_code = status.ok().and_then(|s| s.code());
                            break;
                        }
                        req = terminate_rx.recv() => {
                            if let Some(req) = req {
                                if let Some(cb) = req.on_settled {
                                    settled_callbacks.push(cb);
                                }
                                if req.grace_ms == 0 {
                                    break;
                                }
                            } else {
                                break;
                            }
                        }
                        () = &mut sleep => {
                            break;
                        }
                    }
                }
            }

            if !is_codex_group_gone(pid, child_exited) {
                #[cfg(unix)]
                {
                    if !send_codex_process_group_signal(pid, libc::SIGTERM) && !child_exited {
                        let _ = child.start_kill();
                    }
                    let sigkill_deadline = Instant::now() + Duration::from_millis(1000);
                    while Instant::now() < sigkill_deadline {
                        if !child_exited && let Ok(Some(st)) = child.try_wait() {
                            child_exited = true;
                            exit_code = st.code();
                        }
                        if is_codex_group_gone(pid, child_exited) {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    if !is_codex_group_gone(pid, child_exited) {
                        if !send_codex_process_group_signal(pid, libc::SIGKILL) && !child_exited {
                            let _ = child.start_kill();
                        }
                        let final_deadline = Instant::now() + Duration::from_millis(2000);
                        while Instant::now() < final_deadline {
                            if !child_exited && let Ok(Some(st)) = child.try_wait() {
                                child_exited = true;
                                exit_code = st.code();
                            }
                            if is_codex_group_gone(pid, child_exited) {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
                #[cfg(not(unix))]
                {
                    kill_tokio_child_process_tree(
                        &mut child,
                        KillProcessTreeOptions {
                            grace_ms: 1000,
                            ..KillProcessTreeOptions::default()
                        },
                    )
                    .await;
                    child_exited = true;
                }
            }
        }
        if !child_exited {
            let _ = tokio::time::timeout(Duration::from_millis(100), child.wait()).await;
        }
    }

    run_settled_callbacks(&mut settled_callbacks);

    // If additional dispose_async calls arrive after settlement, invoke their callbacks immediately.
    while let Some(req) = terminate_rx.recv().await {
        if let Some(cb) = req.on_settled {
            cb();
        }
    }
    let _ = exit_code;
}

fn run_settled_callbacks(callbacks: &mut Vec<Arc<dyn Fn() + Send + Sync>>) {
    for cb in callbacks.drain(..) {
        cb();
    }
}

// ============================================================================
// Persistent Connection & One-Shot Driver
// ============================================================================

/// L1 persistent Codex App-Server JSON-RPC 2.0 connection.
///
/// Maintains a single `codex app-server --stdio` child lifecycle, handshake state,
/// warm `active_thread` fencing, and per-thread token usage baselines while isolating
/// every turn's callbacks and mutable state inside an L2 `CodexTurnBinding`.
#[derive(Clone)]
pub struct CodexClientConnection {
    inner: Arc<ConnectionInner>,
}

impl CodexClientConnection {
    pub fn pid(&self) -> Option<u32> {
        self.inner.pid
    }

    pub fn initialized(&self) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .initialized
    }

    pub fn active_thread_id(&self) -> Option<String> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_thread
            .as_ref()
            .map(|t| t.thread_id.clone())
    }

    pub fn is_reusable(&self) -> bool {
        self.inner.is_reusable()
    }

    pub fn mark_tainted(&self) {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tainted = true;
    }

    pub fn dispose_async(
        &self,
        grace_ms: Option<u64>,
        on_settled: Option<Arc<dyn Fn() + Send + Sync>>,
    ) {
        self.inner
            .dispose_async(grace_ms.unwrap_or(300), on_settled);
    }

    /// Executes a single Codex turn on this connection.
    pub fn execute_turn(&self, options: CodexAppServerOptions) -> CodexAppServerHandle {
        self.execute_turn_internal(options, None)
    }

    fn execute_turn_internal(
        &self,
        options: CodexAppServerOptions,
        auto_dispose_grace_ms: Option<u64>,
    ) -> CodexAppServerHandle {
        let options = Arc::new(options);
        let (turn, turn_completion_rx) = CodexTurnBinding::new(Arc::clone(&options));

        {
            let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.current_turn.is_some() {
                drop(st);
                let res = CodexTurnResult {
                    exit_code: 1,
                    session_id: None,
                    error_message: Some(
                        "codex app-server connection already has an active turn".to_string(),
                    ),
                    handshake_failed: Some(true),
                    resumed: None,
                    reusable: Some(false),
                };
                return CodexAppServerHandle {
                    done: Box::pin(async move { res }),
                    cancel_fn: Arc::new(|| {}),
                    graceful_interrupt_fn: Arc::new(|_, _, _| Box::pin(async { true })),
                    steer_fn: Arc::new(|_| {
                        Box::pin(async {
                            SteerResult {
                                accepted: false,
                                mode: SteerMode::NativeMidTurn,
                                turn_index: None,
                                reason: Some(SteerRejectReason::NotRunning),
                                detail: None,
                            }
                        })
                    }),
                };
            }
            st.stderr_tail.clear();
            st.current_turn = Some(Arc::clone(&turn));
        }

        let (done_tx, done_rx) = oneshot::channel::<CodexTurnResult>();
        let (settled_tx, settled_rx) = watch::channel(false);

        let inner_run = Arc::clone(&self.inner);
        let turn_run = Arc::clone(&turn);
        tokio::spawn(async move {
            let result = run_turn_protocol(&inner_run, &turn_run, turn_completion_rx).await;
            let _ = settled_tx.send(true);
            if let Some(grace) = auto_dispose_grace_ms {
                inner_run.dispose_async(grace, None);
            }
            let _ = done_tx.send(result);
        });

        let inner_cancel = Arc::clone(&self.inner);
        let turn_cancel = Arc::clone(&turn);
        let hard_cancel: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let (thread_id, turn_id) = {
                let mut tst = turn_cancel.state.lock().unwrap_or_else(|e| e.into_inner());
                tst.cancelled = true;
                tst.turn_active = false;
                tst.turn_completed = true;
                (tst.thread_id.clone(), tst.turn_id.clone())
            };
            inner_cancel
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .tainted = true;
            if let (Some(tid), Some(turn_id)) = (thread_id, turn_id) {
                let id = inner_cancel.next_request_id();
                inner_cancel.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "turn/interrupt",
                    "params": { "threadId": tid, "turnId": turn_id },
                }));
            }
            inner_cancel.reject_all_pending(RpcError::new("cancelled"));
        });

        let inner_gi = Arc::clone(&self.inner);
        let turn_gi = Arc::clone(&turn);
        let hard_cancel_gi = Arc::clone(&hard_cancel);
        let graceful_interrupt_fn: BoxGracefulInterruptFn = Arc::new(
            move |grace_ms, on_before_interrupt, on_before_hard_cancel| {
                let inner = Arc::clone(&inner_gi);
                let turn = Arc::clone(&turn_gi);
                let hard_cancel = Arc::clone(&hard_cancel_gi);
                let mut settled_rx = settled_rx.clone();
                Box::pin(async move {
                    if turn
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .run_finished
                    {
                        return true;
                    }
                    turn.state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .interrupting = true;
                    inner
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .tainted = true;

                    // Allow caller to resolve pending elicitation RPCs so cancel replies flush over
                    // stdio BEFORE we send `turn/interrupt` (while `!turn.cancelled` still permits replies).
                    if let Some(cb) = on_before_interrupt {
                        cb();
                    }
                    tokio::task::yield_now().await;
                    tokio::task::yield_now().await;

                    if turn
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .run_finished
                    {
                        return true;
                    }
                    let (thread_id, turn_id) = {
                        let tst = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                        (tst.thread_id.clone(), tst.turn_id.clone())
                    };
                    if let (Some(tid), Some(turn_id)) = (thread_id, turn_id)
                        && !inner.is_closed()
                    {
                        let id = inner.next_request_id();
                        inner.write_json_line(&json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "method": "turn/interrupt",
                            "params": { "threadId": tid, "turnId": turn_id },
                        }));
                    }

                    let wait_ms = grace_ms.unwrap_or(4000).max(100);
                    let settled = tokio::time::timeout(
                        Duration::from_millis(wait_ms),
                        settled_rx.wait_for(|&v| v),
                    )
                    .await
                    .is_ok();

                    if !settled {
                        if let Some(cb) = on_before_hard_cancel {
                            cb();
                        }
                        hard_cancel();
                    }
                    settled
                })
            },
        );

        let inner_steer = Arc::clone(&self.inner);
        let turn_steer = Arc::clone(&turn);
        let steer_fn: BoxSteerFn = Arc::new(move |input: SteerInput| {
            let inner = Arc::clone(&inner_steer);
            let turn = Arc::clone(&turn_steer);
            Box::pin(async move {
                let (closed, is_current) = {
                    let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    let is_cur = st
                        .current_turn
                        .as_ref()
                        .is_some_and(|cur| Arc::ptr_eq(cur, &turn));
                    (st.closed, is_cur)
                };
                let (
                    cancelled,
                    run_finished,
                    turn_dispatched,
                    turn_active,
                    turn_completed,
                    thread_id,
                    turn_id,
                    turn_index,
                ) = {
                    let tst = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                    (
                        tst.cancelled,
                        tst.run_finished,
                        tst.turn_dispatched,
                        tst.turn_active,
                        tst.turn_completed,
                        tst.thread_id.clone(),
                        tst.turn_id.clone(),
                        tst.turn_index,
                    )
                };

                if closed || cancelled || run_finished || !is_current {
                    return SteerResult {
                        accepted: false,
                        mode: SteerMode::NativeMidTurn,
                        turn_index: None,
                        reason: Some(SteerRejectReason::NotRunning),
                        detail: None,
                    };
                }
                if !turn_dispatched
                    || ((thread_id.is_none() || turn_id.is_none()) && !turn_completed)
                {
                    return SteerResult {
                        accepted: false,
                        mode: SteerMode::NativeMidTurn,
                        turn_index: None,
                        reason: Some(SteerRejectReason::Initializing),
                        detail: None,
                    };
                }
                let (Some(tid), Some(turn_id)) = (thread_id, turn_id) else {
                    return SteerResult {
                        accepted: false,
                        mode: SteerMode::NativeMidTurn,
                        turn_index: None,
                        reason: Some(SteerRejectReason::TurnCompleted),
                        detail: None,
                    };
                };
                if !turn_active || turn_completed {
                    return SteerResult {
                        accepted: false,
                        mode: SteerMode::NativeMidTurn,
                        turn_index: None,
                        reason: Some(SteerRejectReason::TurnCompleted),
                        detail: None,
                    };
                }

                match inner
                    .send_request(
                        "turn/steer",
                        json!({
                            "threadId": tid,
                            "expectedTurnId": turn_id,
                            "clientUserMessageId": input.steer_id,
                            "input": [{ "type": "text", "text": input.text }],
                        }),
                        None,
                    )
                    .await
                {
                    Ok(_) => SteerResult {
                        accepted: true,
                        mode: SteerMode::NativeMidTurn,
                        turn_index: Some(turn_index.max(1)),
                        reason: None,
                        detail: None,
                    },
                    Err(err) => {
                        let is_stopped = inner.is_closed()
                            || turn
                                .state
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .cancelled;
                        SteerResult {
                            accepted: false,
                            mode: SteerMode::NativeMidTurn,
                            turn_index: None,
                            reason: Some(if is_stopped {
                                SteerRejectReason::NotRunning
                            } else {
                                SteerRejectReason::TurnCompleted
                            }),
                            detail: Some(err.message),
                        }
                    }
                }
            })
        });

        let done = Box::pin(async move {
            done_rx.await.unwrap_or_else(|_| CodexTurnResult {
                exit_code: 1,
                session_id: None,
                error_message: Some("codex app-server task aborted".to_string()),
                handshake_failed: Some(false),
                resumed: None,
                reusable: Some(false),
            })
        });

        CodexAppServerHandle {
            done,
            cancel_fn: hard_cancel,
            graceful_interrupt_fn,
            steer_fn,
        }
    }

    /// Runs `thread/compact/start` on a thread using a read-only sandbox for safety while
    /// preserving `active_thread.model` and `in_plan_collaboration_mode`.
    pub async fn compact_thread(
        &self,
        thread_id: &str,
        opts: Option<CodexCompactOptions>,
    ) -> CodexCompactResult {
        {
            let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.closed || st.child_exited {
                return CodexCompactResult {
                    ok: false,
                    error: Some("codex connection closed".to_string()),
                };
            }
            if st.current_turn.is_some() {
                return CodexCompactResult {
                    ok: false,
                    error: Some("codex connection busy".to_string()),
                };
            }
        }

        let opts = opts.unwrap_or_default();
        let timeout_ms = opts.timeout_ms.unwrap_or(60_000).max(50);
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);

        let remaining_ms = |label: &str| -> Result<u64, String> {
            let now = Instant::now();
            if now >= deadline {
                return Err(format!("{label} timed out"));
            }
            let rem = deadline.saturating_duration_since(now).as_millis() as u64;
            if rem == 0 {
                return Err(format!("{label} timed out"));
            }
            Ok(rem)
        };

        let result: Result<CodexCompactResult, String> = async {
            let initialized = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .initialized;
            if !initialized {
                let rem = remaining_ms("initialize")?;
                self.inner
                    .send_request(
                        "initialize",
                        json!({
                            "clientInfo": {
                                "name": "mangosteen",
                                "title": "Mangosteen",
                                "version": runtime_client_version(),
                            },
                            "capabilities": { "experimentalApi": true },
                        }),
                        Some(rem),
                    )
                    .await
                    .map_err(|e| e.message)?;
                self.inner.write_json_line(&json!({
                    "jsonrpc": "2.0",
                    "method": "initialized",
                    "params": {},
                }));
                self.inner
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .initialized = true;
            }

            let (needs_resume, prev_thread, existing_cwd) = {
                let st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                let needs = match &st.active_thread {
                    None => true,
                    Some(at) => {
                        at.thread_id != thread_id
                            || at.sandbox_mode != CodexNativeSandboxMode::ReadOnly
                            || opts.cwd.as_deref().is_some_and(|c| at.cwd != c)
                    }
                };
                let prev = st
                    .active_thread
                    .as_ref()
                    .filter(|at| at.thread_id == thread_id)
                    .cloned();
                let cwd = st
                    .active_thread
                    .as_ref()
                    .map(|at| at.cwd.clone())
                    .unwrap_or_default();
                (needs, prev, cwd)
            };

            let mut resolved_thread_id = thread_id.to_string();
            let active_cwd;
            if needs_resume {
                let compact_mcp_config =
                    build_codex_mcp_servers_config(&[], &current_host_env(), true);
                let mut params = Map::new();
                params.insert("threadId".to_string(), Value::String(thread_id.to_string()));
                if let Some(cwd) = &opts.cwd {
                    params.insert("cwd".to_string(), Value::String(cwd.clone()));
                }
                params.insert(
                    "approvalPolicy".to_string(),
                    Value::String("never".to_string()),
                );
                params.insert(
                    "sandbox".to_string(),
                    Value::String(CodexNativeSandboxMode::ReadOnly.as_str().to_string()),
                );
                if let Some(mcp_cfg) = compact_mcp_config {
                    params.insert("config".to_string(), json!({ "mcp_servers": mcp_cfg }));
                }

                let rem = remaining_ms("thread/resume")?;
                let resumed = self
                    .inner
                    .send_request("thread/resume", Value::Object(params), Some(rem))
                    .await
                    .map_err(|e| e.message)?;

                if let Some(tid) = resumed
                    .as_object()
                    .and_then(|o| o.get("thread"))
                    .and_then(Value::as_object)
                    .and_then(|t| t.get("id"))
                    .and_then(Value::as_str)
                {
                    resolved_thread_id = tid.to_string();
                }
                if resolved_thread_id != thread_id {
                    return Ok(CodexCompactResult {
                        ok: false,
                        error: Some("compact thread mismatch".to_string()),
                    });
                }

                active_cwd = opts
                    .cwd
                    .clone()
                    .or_else(|| prev_thread.as_ref().map(|p| p.cwd.clone()))
                    .unwrap_or_default();
                let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                st.active_thread = Some(CodexActiveThreadState {
                    thread_id: resolved_thread_id.clone(),
                    cwd: active_cwd.clone(),
                    sandbox_mode: CodexNativeSandboxMode::ReadOnly,
                    mcp_signature: prev_thread
                        .as_ref()
                        .map(|p| p.mcp_signature.clone())
                        .unwrap_or_default(),
                    model: prev_thread.as_ref().and_then(|p| p.model.clone()),
                    in_plan_collaboration_mode: prev_thread
                        .as_ref()
                        .is_some_and(|p| p.in_plan_collaboration_mode),
                });
            } else {
                active_cwd = opts.cwd.clone().unwrap_or(existing_cwd);
            }

            let compact_opts = Arc::new(CodexAppServerOptions {
                cwd: active_cwd,
                prompt: String::new(),
                developer_instructions: None,
                prompt_without_role_prefix: None,
                fallback_fresh_prompt: None,
                input_images: Vec::new(),
                fallback_input_images: None,
                mcp_servers: Vec::new(),
                mcp_signature: None,
                model: None,
                reasoning_effort: None,
                resumed_session_id: None,
                permission_policy: RunPermissionPolicy::ActiveReview,
                external_sandbox_active: false,
                on_activity: None,
                on_phase: None,
                on_protocol_setup_ms: None,
                on_session_id: None,
                on_session_title: None,
                on_delta: None,
                on_trace_event: None,
                on_context_usage: None,
                on_usage: None,
                on_reply_text: None,
                on_generated_media: None,
                on_display_text: None,
                on_warning: None,
                on_approval_request: Arc::new(|_| false),
                on_elicitation_request: None,
                on_cancel_elicitation: None,
                on_structured_questions: None,
            });
            let (compact_turn, completion_rx) = CodexTurnBinding::new(compact_opts);
            compact_turn
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .thread_id = Some(resolved_thread_id.clone());

            {
                let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.current_turn.is_some() {
                    return Ok(CodexCompactResult {
                        ok: false,
                        error: Some("codex connection busy".to_string()),
                    });
                }
                st.current_turn = Some(Arc::clone(&compact_turn));
            }

            let compact_outcome: Result<CodexCompactResult, String> = async {
                let rem = remaining_ms("thread/compact/start")?;
                self.inner
                    .send_request(
                        "thread/compact/start",
                        json!({ "threadId": resolved_thread_id }),
                        Some(rem),
                    )
                    .await
                    .map_err(|e| e.message)?;

                let rem = remaining_ms("thread/compact/start")?;
                let completed_turn =
                    match tokio::time::timeout(Duration::from_millis(rem), completion_rx).await {
                        Ok(Ok(Ok(turn_obj))) => turn_obj,
                        Ok(Ok(Err(rpc_err))) => return Err(rpc_err.message),
                        Ok(Err(_)) => return Err("codex app-server 传输已关闭".to_string()),
                        Err(_) => return Err("thread/compact/start timed out".to_string()),
                    };

                let status = completed_turn
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if status != "completed" {
                    let detail = completed_turn
                        .get("error")
                        .and_then(Value::as_object)
                        .and_then(|e| e.get("message"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(if status.is_empty() {
                            "unknown_status"
                        } else {
                            status
                        });
                    self.inner
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .tainted = true;
                    return Ok(CodexCompactResult {
                        ok: false,
                        error: Some(format!("thread/compact did not complete ({detail})")),
                    });
                }
                // Reset cumulative thread usage baseline so post-compaction deltas never underflow.
                self.inner
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .last_total_usage_by_thread
                    .remove(&resolved_thread_id);
                Ok(CodexCompactResult {
                    ok: true,
                    error: None,
                })
            }
            .await;

            // Always release `current_turn` when compact finishes.
            {
                let mut st = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if st
                    .current_turn
                    .as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(cur, &compact_turn))
                {
                    st.current_turn = None;
                }
            }

            compact_outcome
        }
        .await;

        match result {
            Ok(res) => res,
            Err(err_msg) => {
                self.inner
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .tainted = true;
                CodexCompactResult {
                    ok: false,
                    error: Some(err_msg),
                }
            }
        }
    }
}

async fn run_turn_protocol(
    inner: &Arc<ConnectionInner>,
    turn: &Arc<CodexTurnBinding>,
    turn_completion_rx: oneshot::Receiver<Result<Map<String, Value>, RpcError>>,
) -> CodexTurnResult {
    let options = Arc::clone(&turn.options);
    let setup_started = Instant::now();
    let mut actually_resumed: Option<bool> = options.resumed_session_id.as_ref().map(|_| false);

    let step_result: Result<CodexTurnResult, RpcError> = async {
        let already_initialized = inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .initialized;
        if !already_initialized {
            if let Some(cb) = &options.on_phase {
                cb(RunExecutionPhase::Initializing);
            }
            inner
                .send_request(
                    "initialize",
                    json!({
                        "clientInfo": {
                            "name": "mangosteen",
                            "title": "Mangosteen",
                            "version": runtime_client_version(),
                        },
                        "capabilities": { "experimentalApi": true },
                    }),
                    None,
                )
                .await?;
            inner.write_json_line(&json!({
                "jsonrpc": "2.0",
                "method": "initialized",
            }));
            inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .initialized = true;
        }

        let resolved_model = options
            .model
            .as_deref()
            .filter(|m| !m.is_empty() && *m != "default")
            .map(ToString::to_string);
        let native_policies = resolve_codex_native_policies(
            options.permission_policy,
            options.external_sandbox_active,
            options.on_elicitation_request.is_some(),
        );
        let sandbox_mode = native_policies.sandbox;
        let sandbox_policy = native_policies.sandbox_policy;
        let mut effective_approval_policy = {
            let unsupported = inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .granular_approval_unsupported;
            if unsupported {
                CodexNativeApprovalPolicy::Never
            } else {
                native_policies.approval_policy
            }
        };

        let send_with_approval_fallback =
            async |method: &str,
                   effective_policy: &mut CodexNativeApprovalPolicy,
                   build_params: &(dyn Fn(CodexNativeApprovalPolicy) -> Value + Sync)|
                   -> Result<Value, RpcError> {
                match inner.send_request(method, build_params(*effective_policy), None).await {
                    Ok(v) => Ok(v),
                    Err(err) => {
                        if *effective_policy != CodexNativeApprovalPolicy::Never
                            && !inner.is_closed()
                            && err.is_granular_approval_rejected()
                        {
                            *effective_policy = CodexNativeApprovalPolicy::Never;
                            inner
                                .state
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .granular_approval_unsupported = true;
                            inner
                                .send_request(
                                    method,
                                    build_params(CodexNativeApprovalPolicy::Never),
                                    None,
                                )
                                .await
                        } else {
                            Err(err)
                        }
                    }
                }
            };

        let is_isolated_read_only = options.permission_policy == RunPermissionPolicy::ActiveReview;
        let mcp_servers_config = build_codex_mcp_servers_config(
            if is_isolated_read_only {
                &[]
            } else {
                &options.mcp_servers
            },
            &current_host_env(),
            is_isolated_read_only,
        );
        let current_mcp_signature = options
            .mcp_signature
            .clone()
            .unwrap_or_else(|| compute_mcp_servers_signature(&options.mcp_servers));

        // Acquire-Time Thread Fencing:
        // - Hot hit ONLY when `resumed_session_id` matches the live `active_thread`
        //   (same threadId, cwd, sandboxMode, mcpSignature).
        // - When `resumed_session_id` is absent, ALWAYS call `thread/start`.
        let hot_hit_info = {
            let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            options.resumed_session_id.as_deref().and_then(|resumed_id| {
                st.active_thread.as_ref().and_then(|at| {
                    (at.thread_id == resumed_id
                        && at.cwd == options.cwd
                        && at.sandbox_mode == sandbox_mode
                        && at.mcp_signature == current_mcp_signature)
                        .then(|| {
                            (
                                at.thread_id.clone(),
                                st.last_total_usage_by_thread.get(&at.thread_id).cloned(),
                            )
                        })
                })
            })
        };

        let hot_thread_hit = hot_hit_info.is_some();
        let mut developer_instructions_injected = false;
        let resolved_thread_id: String;

        if let Some((tid, baseline)) = hot_hit_info {
            resolved_thread_id = tid;
            actually_resumed = Some(true);
            let mut tst = turn.state.lock().unwrap_or_else(|e| e.into_inner());
            tst.actually_resumed_session = true;
            tst.thread_usage_baseline = baseline;
        } else {
            let prev_active_thread = inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .active_thread
                .take();
            let mut thread_result: Option<Map<String, Value>> = None;

            if let Some(resumed_id) = options.resumed_session_id.as_deref() {
                if let Some(cb) = &options.on_phase {
                    cb(RunExecutionPhase::ResumingSession);
                }
                let build_resume = |policy: CodexNativeApprovalPolicy| -> Value {
                    let mut p = Map::new();
                    p.insert("threadId".to_string(), Value::String(resumed_id.to_string()));
                    p.insert("cwd".to_string(), Value::String(options.cwd.clone()));
                    p.insert("approvalPolicy".to_string(), policy.to_json_value());
                    p.insert(
                        "sandbox".to_string(),
                        Value::String(sandbox_mode.as_str().to_string()),
                    );
                    if let Some(m) = &resolved_model {
                        p.insert("model".to_string(), Value::String(m.clone()));
                    }
                    if let Some(mcp_cfg) = &mcp_servers_config {
                        p.insert("config".to_string(), json!({ "mcp_servers": mcp_cfg }));
                    }
                    Value::Object(p)
                };
                match send_with_approval_fallback(
                    "thread/resume",
                    &mut effective_approval_policy,
                    &build_resume,
                )
                .await
                {
                    Ok(Value::Object(resumed)) => {
                        if resumed
                            .get("thread")
                            .and_then(Value::as_object)
                            .and_then(|t| t.get("id"))
                            .and_then(Value::as_str)
                            .is_some()
                        {
                            thread_result = Some(resumed);
                            actually_resumed = Some(true);
                            turn.state
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .actually_resumed_session = true;
                        }
                    }
                    Ok(_) => {}
                    Err(err) => {
                        let is_provider_mismatch = provider_mismatch_re().is_match(&err.message);
                        if inner.is_closed()
                            || (!is_session_expired_rpc_error(&err.message, err.rpc_code)
                                && !is_provider_mismatch)
                        {
                            return Err(err);
                        }
                    }
                }
            }

            if thread_result.is_none() {
                if options.resumed_session_id.is_some() {
                    actually_resumed = Some(false);
                    if let Some(cb) = &options.on_warning {
                        cb("[mangosteen] ⚠️ Codex 原生会话已失效，已自动切换为完整交接上下文重建会话\n");
                    }
                }
                let dev_instr = options
                    .developer_instructions
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let build_start = |policy: CodexNativeApprovalPolicy| -> Value {
                    let mut p = Map::new();
                    p.insert("cwd".to_string(), Value::String(options.cwd.clone()));
                    p.insert("approvalPolicy".to_string(), policy.to_json_value());
                    p.insert(
                        "sandbox".to_string(),
                        Value::String(sandbox_mode.as_str().to_string()),
                    );
                    if let Some(m) = &resolved_model {
                        p.insert("model".to_string(), Value::String(m.clone()));
                    }
                    if let Some(di) = dev_instr {
                        p.insert(
                            "developerInstructions".to_string(),
                            Value::String(di.to_string()),
                        );
                    }
                    if let Some(mcp_cfg) = &mcp_servers_config {
                        p.insert("config".to_string(), json!({ "mcp_servers": mcp_cfg }));
                    }
                    Value::Object(p)
                };
                let started = send_with_approval_fallback(
                    "thread/start",
                    &mut effective_approval_policy,
                    &build_start,
                )
                .await?;
                if let Value::Object(obj) = started {
                    thread_result = Some(obj);
                }
                if dev_instr.is_some() {
                    developer_instructions_injected = true;
                }
            }

            let thread_res = thread_result.unwrap_or_default();
            let tid = thread_res
                .get("thread")
                .and_then(Value::as_object)
                .and_then(|t| t.get("id"))
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .ok_or_else(|| {
                    RpcError::new("codex app-server thread/start did not return thread.id")
                })?;
            resolved_thread_id = tid;

            let same_prev_thread = if actually_resumed == Some(true) {
                prev_active_thread
                    .as_ref()
                    .filter(|p| p.thread_id == resolved_thread_id)
            } else {
                None
            };
            let thread_model = thread_res
                .get("model")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| resolved_model.clone())
                .or_else(|| same_prev_thread.and_then(|p| p.model.clone()));
            let resumed_collab_mode = thread_res
                .get("collaborationMode")
                .and_then(Value::as_object)
                .and_then(|c| c.get("mode"))
                .and_then(Value::as_str);
            let preserved_in_plan = match resumed_collab_mode {
                Some(m) => m == "plan",
                None => same_prev_thread.is_some_and(|p| p.in_plan_collaboration_mode),
            };

            inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .active_thread = Some(CodexActiveThreadState {
                thread_id: resolved_thread_id.clone(),
                cwd: options.cwd.clone(),
                sandbox_mode,
                mcp_signature: current_mcp_signature,
                model: thread_model,
                in_plan_collaboration_mode: preserved_in_plan,
            });
        }

        turn.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .thread_id = Some(resolved_thread_id.clone());
        if let Some(cb) = &options.on_session_id {
            cb(&resolved_thread_id);
        }

        let protocol_setup_ms = setup_started.elapsed().as_millis() as u64;
        if let Some(cb) = &options.on_protocol_setup_ms {
            cb(protocol_setup_ms);
        }

        let sandbox_display = match sandbox_policy {
            CodexNativeSandboxPolicy::ExternalSandboxEnabled => "mangosteen",
            _ => sandbox_mode.as_str(),
        };
        if let Some(cb) = &options.on_display_text {
            cb(&format!(
                "⚡ Codex App-Server 引擎已就绪{} (model: {}, thread: {}, sandbox: {}, approval: {})\n",
                if hot_thread_hit { " (热复用)" } else { "" },
                resolved_model.as_deref().unwrap_or("default"),
                resolved_thread_id,
                sandbox_display,
                effective_approval_policy.display_label(),
            ));
        }

        if let Some(cb) = &options.on_phase {
            cb(RunExecutionPhase::AwaitingFirstToken);
        }

        let (active_model, active_in_plan) = {
            let st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            (
                st.active_thread.as_ref().and_then(|at| at.model.clone()),
                st.active_thread
                    .as_ref()
                    .is_some_and(|at| at.in_plan_collaboration_mode),
            )
        };
        let collab_model = resolved_model.clone().or(active_model);
        let desired_collaboration_mode: Option<(&'static str, Value)> =
            if let Some(cm) = &collab_model {
                if options.permission_policy == RunPermissionPolicy::Plan {
                    Some((
                        "plan",
                        json!({
                            "mode": "plan",
                            "settings": {
                                "model": cm,
                                "reasoning_effort": options.reasoning_effort,
                                "developer_instructions": null,
                            }
                        }),
                    ))
                } else if active_in_plan {
                    Some((
                        "default",
                        json!({
                            "mode": "default",
                            "settings": {
                                "model": cm,
                                "reasoning_effort": options.reasoning_effort,
                                "developer_instructions": null,
                            }
                        }),
                    ))
                } else {
                    None
                }
            } else {
                None
            };

        let resolved_fallback_prompt = if actually_resumed == Some(false) {
            options.fallback_fresh_prompt.as_ref().map(|f| f())
        } else {
            None
        };
        let using_fresh_fallback = resolved_fallback_prompt
            .as_deref()
            .is_some_and(|s| !s.is_empty());
        let effective_prompt = if let Some(fb) = resolved_fallback_prompt {
            fb
        } else if developer_instructions_injected && desired_collaboration_mode.is_none() {
            options
                .prompt_without_role_prefix
                .clone()
                .unwrap_or_else(|| options.prompt.clone())
        } else {
            options.prompt.clone()
        };

        let effective_input_images: &[String] = match (using_fresh_fallback, &options.fallback_input_images) {
            (true, Some(fb_imgs)) => fb_imgs.as_slice(),
            _ => options.input_images.as_slice(),
        };
        let mut turn_input = vec![json!({ "type": "text", "text": effective_prompt })];
        for img_path in effective_input_images {
            if img_path.is_empty() || !Path::new(img_path).exists() {
                continue;
            }
            turn_input.push(json!({ "type": "localImage", "path": img_path }));
        }

        turn.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .turn_dispatched = true;

        let build_turn_start =
            |policy: CodexNativeApprovalPolicy, include_collab: bool| -> Value {
                let mut p = Map::new();
                p.insert(
                    "threadId".to_string(),
                    Value::String(resolved_thread_id.clone()),
                );
                p.insert("cwd".to_string(), Value::String(options.cwd.clone()));
                p.insert("approvalPolicy".to_string(), policy.to_json_value());
                p.insert("sandboxPolicy".to_string(), sandbox_policy.to_json_value());
                if include_collab
                    && let Some((_, collab_val)) = &desired_collaboration_mode
                {
                    p.insert("collaborationMode".to_string(), collab_val.clone());
                }
                if let Some(m) = &resolved_model {
                    p.insert("model".to_string(), Value::String(m.clone()));
                }
                if let Some(effort) = options.reasoning_effort.as_deref().filter(|e| !e.is_empty())
                {
                    p.insert("effort".to_string(), Value::String(effort.to_string()));
                }
                p.insert("input".to_string(), Value::Array(turn_input.clone()));
                Value::Object(p)
            };

        let mut collaboration_mode_applied = desired_collaboration_mode.is_some();
        let turn_res = match send_with_approval_fallback(
            "turn/start",
            &mut effective_approval_policy,
            &|policy| build_turn_start(policy, true),
        )
        .await
        {
            Ok(v) => v,
            Err(err) => {
                if desired_collaboration_mode.is_some()
                    && !inner.is_closed()
                    && collaboration_mode_rejected_re().is_match(&err.message)
                {
                    collaboration_mode_applied = false;
                    send_with_approval_fallback(
                        "turn/start",
                        &mut effective_approval_policy,
                        &|policy| build_turn_start(policy, false),
                    )
                    .await?
                } else {
                    return Err(err);
                }
            }
        };

        if collaboration_mode_applied
            && let Some((mode_str, _)) = desired_collaboration_mode
            && let Some(at) = inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .active_thread
                .as_mut()
        {
            at.in_plan_collaboration_mode = mode_str == "plan";
        }

        if let Some(tid) = turn_res
            .as_object()
            .and_then(|o| o.get("turn"))
            .and_then(Value::as_object)
            .and_then(|t| t.get("id"))
            .and_then(Value::as_str)
        {
            let closed = inner.is_closed();
            let mut tst = turn.state.lock().unwrap_or_else(|e| e.into_inner());
            tst.turn_id = Some(tid.to_string());
            if !tst.turn_completed && !tst.cancelled && !closed {
                tst.turn_active = true;
            }
        }

        let completed_turn = match turn_completion_rx.await {
            Ok(Ok(turn_obj)) => turn_obj,
            Ok(Err(rpc_err)) => return Err(rpc_err),
            Err(_) => return Err(RpcError::new("codex app-server 传输已关闭")),
        };

        // Flush any trailing deltas if `item/completed` was skipped for an item.
        let (
            trailing_agent_deltas,
            trailing_reasoning_deltas,
            turn_num,
            latest_context_tokens,
            latest_usage,
            latest_reported_total,
            saw_backend_conn_err,
        ) = {
            let mut tst = turn.state.lock().unwrap_or_else(|e| e.into_inner());
            let completed_agents = tst.completed_agent_items.clone();
            let completed_reasonings = tst.completed_reasoning_items.clone();
            let agent_deltas: Vec<String> = std::mem::take(&mut tst.agent_message_deltas)
                .into_iter()
                .filter(|(id, _)| !completed_agents.contains(id))
                .map(|(_, text)| text)
                .collect();
            let reasoning_deltas: Vec<String> = std::mem::take(&mut tst.reasoning_deltas)
                .into_iter()
                .filter(|(id, _)| !completed_reasonings.contains(id))
                .map(|(_, text)| text)
                .collect();
            (
                agent_deltas,
                reasoning_deltas,
                tst.turn_index.max(1),
                tst.latest_context_tokens,
                tst.latest_usage.clone(),
                tst.latest_reported_total.clone(),
                tst.saw_backend_connection_error,
            )
        };

        for text in trailing_agent_deltas {
            let clean = text.trim();
            if clean.is_empty() {
                continue;
            }
            let bounded = format_trace_text_bounded(clean);
            if let Some(cb) = &options.on_trace_event {
                cb(RunTraceEventPayload::AssistantMessage {
                    turn_index: turn_num,
                    text: bounded.text,
                    phase: None,
                    truncated: bounded.truncated.then_some(true),
                });
            }
            if let Some(cb) = &options.on_display_text {
                cb(&format!("{clean}\n"));
            }
            turn.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .reply_tracker
                .push_assistant_message(clean, None);
        }

        for text in trailing_reasoning_deltas {
            let clean = text.trim();
            if clean.is_empty() {
                continue;
            }
            let bounded = format_trace_text_bounded(clean);
            if let Some(cb) = &options.on_trace_event {
                cb(RunTraceEventPayload::Thinking {
                    turn_index: turn_num,
                    text: bounded.text,
                    duration_ms: None,
                    truncated: bounded.truncated.then_some(true),
                });
            }
        }

        let full_reply = turn
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .reply_tracker
            .build_reply();
        if !full_reply.is_empty()
            && let Some(cb) = &options.on_reply_text
        {
            cb(&full_reply);
        }

        if let Some(cb) = &options.on_trace_event {
            cb(RunTraceEventPayload::TurnEnd {
                turn_index: turn_num,
                duration_ms: None,
                context_tokens: latest_context_tokens,
                usage: latest_usage,
                cost_usd: None,
            });
        }

        let status = completed_turn
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("completed");

        let reusable = {
            turn.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .run_finished = true;
            let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(total) = latest_reported_total {
                st.last_total_usage_by_thread
                    .insert(resolved_thread_id.clone(), total);
            }
            if status == "failed" || status == "interrupted" {
                st.tainted = true;
            }
            if st
                .current_turn
                .as_ref()
                .is_some_and(|cur| Arc::ptr_eq(cur, turn))
            {
                st.current_turn = None;
            }
            st.stderr_tail.clear();
            !st.closed && !st.child_exited && !st.tainted && st.initialized && st.current_turn.is_none()
        };

        if status == "failed" {
            let err_obj = completed_turn.get("error").and_then(Value::as_object);
            let raw_msg = err_obj
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("Codex turn failed");
            let additional_details = err_obj
                .and_then(|e| e.get("additionalDetails"))
                .and_then(Value::as_str);
            let err_msg = format_codex_turn_error(
                raw_msg,
                FormatCodexTurnErrorOptions {
                    additional_details,
                    saw_backend_connection_error: saw_backend_conn_err,
                },
            );
            if let Some(cb) = &options.on_trace_event {
                cb(RunTraceEventPayload::RunError {
                    message: err_msg.clone(),
                    code: None,
                });
            }
            if let Some(cb) = &options.on_display_text {
                cb(&format!("❌ {err_msg}\n"));
            }
            return Ok(CodexTurnResult {
                exit_code: 1,
                session_id: Some(resolved_thread_id),
                error_message: Some(err_msg),
                handshake_failed: None,
                resumed: actually_resumed,
                reusable: Some(false),
            });
        }

        if status == "interrupted" {
            return Ok(CodexTurnResult {
                exit_code: 130,
                session_id: Some(resolved_thread_id),
                error_message: Some("Codex turn interrupted".to_string()),
                handshake_failed: None,
                resumed: actually_resumed,
                reusable: Some(false),
            });
        }

        Ok(CodexTurnResult {
            exit_code: 0,
            session_id: Some(resolved_thread_id),
            error_message: None,
            handshake_failed: None,
            resumed: actually_resumed,
            reusable: Some(reusable),
        })
    }
    .await;

    match step_result {
        Ok(res) => res,
        Err(err) => {
            let (cancelled, turn_dispatched, thread_id, saw_backend_conn_err) = {
                let mut tst = turn.state.lock().unwrap_or_else(|e| e.into_inner());
                tst.run_finished = true;
                (
                    tst.cancelled,
                    tst.turn_dispatched,
                    tst.thread_id.clone(),
                    tst.saw_backend_connection_error,
                )
            };
            {
                let mut st = inner.state.lock().unwrap_or_else(|e| e.into_inner());
                st.tainted = true;
                st.stderr_tail.clear();
                if st
                    .current_turn
                    .as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(cur, turn))
                {
                    st.current_turn = None;
                }
            }
            let err_msg = format_codex_turn_error(
                &err.message,
                FormatCodexTurnErrorOptions {
                    additional_details: None,
                    saw_backend_connection_error: saw_backend_conn_err,
                },
            );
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
            CodexTurnResult {
                exit_code: 1,
                session_id: thread_id,
                error_message: Some(err_msg),
                handshake_failed: Some(!turn_dispatched && !cancelled),
                resumed: actually_resumed,
                reusable: Some(false),
            }
        }
    }
}

/// Creates a persistent L1 Codex App-Server JSON-RPC 2.0 client connection over a spawned child's stdio.
pub fn create_codex_client_connection(mut child: Child) -> CodexClientConnection {
    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
    let (terminate_tx, terminate_rx) = mpsc::unbounded_channel::<TerminateRequest>();
    let (stdout_done_tx, stdout_done_rx) = oneshot::channel::<()>();

    let inner = Arc::new(ConnectionInner {
        pid,
        state: Mutex::new(SharedConnectionState {
            next_id: 1,
            closed: false,
            tainted: false,
            child_exited: false,
            initialized: false,
            granular_approval_unsupported: false,
            active_thread: None,
            current_turn: None,
            pending: HashMap::new(),
            last_total_usage_by_thread: HashMap::new(),
            stdin_tx: stdin.is_some().then_some(stdin_tx),
            stderr_tail: String::new(),
        }),
        terminate_tx,
    });

    // Dedicated stdin writer task (closes stdin cleanly when `stdin_tx` is dropped).
    if let Some(mut writer) = stdin {
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                if writer.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                let _ = writer.flush().await;
            }
            let _ = writer.shutdown().await;
        });
    }

    // Dedicated stdout reader task using shared `LineFramer`.
    let inner_out = Arc::clone(&inner);
    tokio::spawn(async move {
        if let Some(mut out_stream) = stdout {
            let inner_line = Arc::clone(&inner_out);
            let inner_act = Arc::clone(&inner_out);
            let activity_cb: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                let turn = {
                    let st = inner_act.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.current_turn.clone()
                };
                if let Some(t) = turn
                    && let Some(cb) = &t.options.on_activity
                {
                    cb();
                }
            });
            let mut framer = LineFramer::new(
                move |line| {
                    inner_line.handle_line(line);
                },
                Some(activity_cb),
                None,
            );
            let mut buf = [0u8; 8192];
            loop {
                match out_stream.read(&mut buf).await {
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
        }
        let _ = stdout_done_tx.send(());
    });

    // Dedicated stderr diagnostic reader task.
    if let Some(mut err_stream) = stderr {
        let inner_err = Arc::clone(&inner);
        tokio::spawn(async move {
            let mut decoder = Utf8StreamDecoder::default();
            let mut buf = [0u8; 4096];
            loop {
                match err_stream.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let chunk = decoder.decode(&buf[..n]);
                        inner_err.handle_stderr_chunk(&chunk);
                    }
                }
            }
        });
    }

    // Dedicated child exit watcher & process-group terminator task.
    let inner_sup = Arc::clone(&inner);
    tokio::spawn(async move {
        run_child_supervisor(child, inner_sup, terminate_rx, stdout_done_rx).await;
    });

    CodexClientConnection { inner }
}

/// Drives a one-shot `codex app-server --stdio` process over newline-delimited JSON-RPC 2.0
/// (v2 protocol), emitting real-time text/thinking deltas and structured tool/turn trace events.
pub fn drive_codex_app_server_process(
    child: Child,
    options: CodexAppServerOptions,
) -> CodexAppServerHandle {
    let conn = create_codex_client_connection(child);
    let handle = conn.execute_turn_internal(options, Some(150));
    let (done, inner_cancel, inner_gi, steer_fn) = handle.into_parts();

    let conn_gi = conn.clone();
    let graceful_interrupt_fn: BoxGracefulInterruptFn = Arc::new(
        move |grace_ms, on_before_interrupt, on_before_hard_cancel| {
            let inner_gi = Arc::clone(&inner_gi);
            let conn = conn_gi.clone();
            Box::pin(async move {
                let clean = inner_gi(grace_ms, on_before_interrupt, on_before_hard_cancel).await;
                if !clean {
                    conn.dispose_async(Some(0), None);
                }
                clean
            })
        },
    );

    let conn_cancel = conn;
    let cancel_fn: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        inner_cancel();
        conn_cancel.dispose_async(Some(0), None);
    });

    CodexAppServerHandle {
        done,
        cancel_fn,
        graceful_interrupt_fn,
        steer_fn,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;
    use tokio::process::Command;

    #[test]
    fn format_codex_turn_error_enriches_routing_and_connection_errors() {
        let with_stderr = format_codex_turn_error(
            "workspace routing discovery failed",
            FormatCodexTurnErrorOptions {
                additional_details: None,
                saw_backend_connection_error: true,
            },
        );
        assert!(with_stderr.contains("workspace routing discovery failed"));
        assert!(with_stderr.contains("chatgpt.com"));
        assert!(with_stderr.contains("代理出口节点"));

        let without_stderr = format_codex_turn_error(
            "workspace routing discovery failed",
            FormatCodexTurnErrorOptions {
                additional_details: None,
                saw_backend_connection_error: false,
            },
        );
        assert!(without_stderr.contains("后端路由发现失败"));
        assert!(without_stderr.contains("chatgpt.com"));

        let connect_err = format_codex_turn_error(
            "Connection failed: error sending request",
            FormatCodexTurnErrorOptions::default(),
        );
        assert!(connect_err.contains("OpenAI/ChatGPT"));

        let with_details = format_codex_turn_error(
            "workspace routing discovery failed",
            FormatCodexTurnErrorOptions {
                additional_details: Some("tls handshake eof"),
                saw_backend_connection_error: true,
            },
        );
        assert!(with_details.contains("tls handshake eof"));
        assert!(with_details.contains("代理出口节点"));

        assert_eq!(
            format_codex_turn_error("Model not found", FormatCodexTurnErrorOptions::default()),
            "Model not found"
        );
    }

    #[test]
    fn resolve_codex_native_policies_matches_ts_matrix() {
        let write = resolve_codex_native_policies(RunPermissionPolicy::Write, false, false);
        assert_eq!(write.sandbox, CodexNativeSandboxMode::DangerFullAccess);
        assert_eq!(write.approval_policy, CodexNativeApprovalPolicy::Never);
        assert_eq!(
            write.sandbox_policy,
            CodexNativeSandboxPolicy::DangerFullAccess
        );

        let write_ext = resolve_codex_native_policies(RunPermissionPolicy::Write, true, true);
        assert_eq!(write_ext.sandbox, CodexNativeSandboxMode::DangerFullAccess);
        assert_eq!(
            write_ext.sandbox_policy,
            CodexNativeSandboxPolicy::ExternalSandboxEnabled
        );
        assert_eq!(
            write_ext.approval_policy.to_json_value(),
            json!({
                "granular": {
                    "sandbox_approval": false,
                    "rules": false,
                    "skill_approval": false,
                    "request_permissions": false,
                    "mcp_elicitations": true,
                }
            })
        );

        let plan = resolve_codex_native_policies(RunPermissionPolicy::Plan, false, false);
        assert_eq!(plan.sandbox, CodexNativeSandboxMode::DangerFullAccess);
        assert_eq!(
            plan.sandbox_policy,
            CodexNativeSandboxPolicy::ReadOnly {
                network_access: true
            }
        );

        let review = resolve_codex_native_policies(RunPermissionPolicy::ActiveReview, true, true);
        assert_eq!(review.sandbox, CodexNativeSandboxMode::ReadOnly);
        assert_eq!(review.approval_policy, CodexNativeApprovalPolicy::Never);
        assert_eq!(
            review.sandbox_policy,
            CodexNativeSandboxPolicy::ReadOnly {
                network_access: false
            }
        );
    }

    #[test]
    fn parse_user_input_and_async_questions_and_build_answers() {
        let raw = json!([
            {
                "id": "placement",
                "header": "归档入口",
                "question": "归档按钮放哪里？",
                "isOther": true,
                "isSecret": false,
                "options": [
                    { "label": "(Recommended) 顶部按钮旁", "description": "不占额外纵向高度" },
                    { "label": "底部工具栏", "description": "和设置并排" }
                ]
            },
            {
                "id": "api_token",
                "header": "API Token",
                "question": "请输入部署 Token",
                "isOther": false,
                "isSecret": true,
                "options": null
            }
        ]);
        let fields = parse_codex_user_input_questions(Some(&raw));
        assert_eq!(fields.len(), 2);
        assert_eq!(fields[0].header.as_deref(), Some("归档入口"));
        assert_eq!(fields[0].kind, ElicitationFieldKind::SingleSelect);
        assert_eq!(
            fields[0].custom_field_key.as_deref(),
            Some("placement_custom")
        );
        let opt0 = &fields[0].options.as_ref().unwrap()[0];
        assert_eq!(opt0.value, "(Recommended) 顶部按钮旁");
        assert_eq!(opt0.label, "顶部按钮旁");
        assert_eq!(opt0.description.as_deref(), Some("不占额外纵向高度"));
        assert_eq!(opt0.recommended, Some(true));
        assert_eq!(fields[1].kind, ElicitationFieldKind::Text);
        assert_eq!(fields[1].secret, Some(true));

        let mut content = BTreeMap::new();
        content.insert(
            "placement".to_string(),
            ElicitationValue::String("(Recommended) 顶部按钮旁".to_string()),
        );
        content.insert(
            "api_token".to_string(),
            ElicitationValue::String("secret-999".to_string()),
        );
        let answers = build_codex_user_input_answers(
            &fields,
            &ElicitationResponsePayload {
                action: ElicitationAction::Accept,
                content: Some(content),
            },
        );
        assert_eq!(
            Value::Object(answers),
            json!({
                "placement": { "answers": ["(Recommended) 顶部按钮旁"] },
                "api_token": { "answers": ["secret-999"] }
            })
        );

        let async_raw = json!([
            { "title": "Which language?", "options": ["(Recommended) Go", "Rust"] },
            { "title": "Free text?", "options": [] }
        ]);
        let async_fields = parse_codex_async_questions(Some(&async_raw));
        assert_eq!(async_fields.len(), 2);
        assert_eq!(async_fields[0].key, "q_1");
        assert_eq!(
            async_fields[0].options.as_ref().unwrap()[0].recommended,
            Some(true)
        );
        assert_eq!(async_fields[0].options.as_ref().unwrap()[0].label, "Go");
        assert_eq!(async_fields[1].kind, ElicitationFieldKind::Text);
    }

    #[test]
    fn read_user_codex_mcp_server_names_and_build_config() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.toml");
        std::fs::write(
            &cfg_path,
            r#"
model = "gpt-5"

[mcp_servers.alpha_srv]
command = "npx"
args = ["-y", "alpha"]

[mcp_servers."beta.srv"]
url = "http://127.0.0.1:9001/mcp"

[mcp_servers.alpha_srv.env]
FOO = "bar"
"#,
        )
        .unwrap();

        let mut env = BTreeMap::new();
        env.insert(
            "CODEX_HOME".to_string(),
            dir.path().to_string_lossy().into_owned(),
        );
        env.insert(
            "HTTPS_PROXY".to_string(),
            "http://127.0.0.1:7890".to_string(),
        );
        env.insert("NPM_CONFIG_REGISTRY".to_string(), "https://reg".to_string());

        assert_eq!(
            read_user_codex_mcp_server_names(&env),
            vec!["alpha_srv".to_string(), "beta.srv".to_string()]
        );

        let disabled = build_codex_mcp_servers_config(&[], &env, true).unwrap();
        assert_eq!(
            Value::Object(disabled),
            json!({
                "alpha_srv": { "enabled": false },
                "beta.srv": { "enabled": false },
            })
        );

        let empty_dir = tempfile::tempdir().unwrap();
        let mut empty_env = BTreeMap::new();
        empty_env.insert(
            "CODEX_HOME".to_string(),
            empty_dir.path().to_string_lossy().into_owned(),
        );
        assert_eq!(
            build_codex_mcp_servers_config(&[], &empty_env, true),
            Some(Map::new())
        );
        assert_eq!(build_codex_mcp_servers_config(&[], &empty_env, false), None);

        let mut explicit_env = BTreeMap::new();
        explicit_env.insert("HTTPS_PROXY".to_string(), "http://override".to_string());
        let servers = vec![ResolvedMcpServer {
            id: "my_stdio".to_string(),
            name: "My Stdio".to_string(),
            transport: McpTransportType::Stdio,
            scope: mgs_protocol::McpScope::Global,
            command: Some("/usr/bin/mcp".to_string()),
            args: Some(vec!["--flag".to_string()]),
            cwd: None,
            env: Some(explicit_env),
            url: None,
            headers: None,
        }];
        let built = build_codex_mcp_servers_config(&servers, &env, false).unwrap();
        assert_eq!(
            built.get("my_stdio").unwrap(),
            &json!({
                "command": "/usr/bin/mcp",
                "args": ["--flag"],
                "env": { "HTTPS_PROXY": "http://override" },
                "env_vars": ["NPM_CONFIG_REGISTRY"],
                "startup_timeout_sec": 30,
                "enabled": true,
            })
        );
    }

    #[tokio::test]
    async fn end_to_end_mock_codex_warm_reuse_steer_elicit_and_diagnostics() {
        let dir = tempfile::tempdir().unwrap();
        let script_path = dir.path().join("mock_codex.py");
        std::fs::write(
            &script_path,
            r#"import json, sys, time

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

turn_num = 0
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"userAgent": "mock-codex/0.178"}})
    elif method == "initialized":
        pass
    elif method == "thread/start":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"thread": {"id": "thr-1"}, "model": "gpt-5.4"}})
    elif method == "thread/resume":
        tid = msg["params"].get("threadId")
        if tid == "expired-thread":
            send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32004, "message": "thread not found"}})
        else:
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"thread": {"id": tid}, "model": "gpt-5.4"}})
    elif method == "turn/start":
        turn_num += 1
        tid = msg["params"]["threadId"]
        turn_id = f"turn-{turn_num}"
        prompt = msg["params"]["input"][0]["text"]
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"turn": {"id": turn_id}}})
        send({"jsonrpc": "2.0", "method": "turn/started", "params": {"turn": {"id": turn_id}}})
        if prompt == "fail_routing":
            sys.stderr.write("ERROR: Connection failed: error sending request for url (https://chatgpt.com/backend)\n")
            sys.stderr.flush()
            time.sleep(0.05)
            send({"jsonrpc": "2.0", "method": "turn/completed", "params": {"turn": {"id": turn_id, "status": "failed", "error": {"message": "workspace routing discovery failed"}}}})
        else:
            send({"jsonrpc": "2.0", "method": "thread/name/updated", "params": {"threadId": tid, "threadName": "Codex 原生推送标题"}})
            send({"jsonrpc": "2.0", "method": "item/agentMessage/delta", "params": {"itemId": "m-1", "delta": "Hello "}})
            send({"jsonrpc": "2.0", "method": "item/completed", "params": {"item": {"type": "agentMessage", "id": "m-1", "text": f"Echo: {prompt}", "phase": "final_answer"}}})
            send({"jsonrpc": "2.0", "method": "thread/tokenUsage/updated", "params": {"tokenUsage": {"total": {"inputTokens": 100 * turn_num, "cachedInputTokens": 20 * turn_num, "outputTokens": 50 * turn_num, "totalTokens": 150 * turn_num}, "last": {"inputTokens": 100, "outputTokens": 50, "totalTokens": 150}, "modelContextWindow": 200000}}})
            send({"jsonrpc": "2.0", "method": "turn/completed", "params": {"turn": {"id": turn_id, "status": "completed"}}})
    elif method == "thread/compact/start":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
        send({"jsonrpc": "2.0", "method": "turn/completed", "params": {"turn": {"id": "compact-1", "status": "completed"}}})
"#,
        )
        .unwrap();

        let mut cmd = Command::new("python3");
        cmd.arg(&script_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(_) => return, // Skip if python3 is unavailable in the test environment.
        };

        let conn = create_codex_client_connection(child);
        let titles = Arc::new(Mutex::new(Vec::<String>::new()));
        let replies = Arc::new(Mutex::new(Vec::<String>::new()));
        let usages = Arc::new(Mutex::new(Vec::<RunTokenUsage>::new()));

        let titles_c = Arc::clone(&titles);
        let replies_c = Arc::clone(&replies);
        let usages_c = Arc::clone(&usages);
        let res1 = conn
            .execute_turn(CodexAppServerOptions {
                cwd: dir.path().to_string_lossy().into_owned(),
                prompt: "initial".to_string(),
                developer_instructions: None,
                prompt_without_role_prefix: None,
                fallback_fresh_prompt: Some(Arc::new(|| "fallback_prompt".to_string())),
                input_images: Vec::new(),
                fallback_input_images: None,
                mcp_servers: Vec::new(),
                mcp_signature: None,
                model: Some("gpt-5.4".to_string()),
                reasoning_effort: Some("high".to_string()),
                resumed_session_id: Some("expired-thread".to_string()),
                permission_policy: RunPermissionPolicy::Write,
                external_sandbox_active: false,
                on_activity: None,
                on_phase: None,
                on_protocol_setup_ms: None,
                on_session_id: None,
                on_session_title: Some(Arc::new(move |t| {
                    titles_c.lock().unwrap().push(t.to_string());
                })),
                on_delta: None,
                on_trace_event: None,
                on_context_usage: None,
                on_usage: Some(Arc::new(move |u, _| {
                    usages_c.lock().unwrap().push(u);
                })),
                on_reply_text: Some(Arc::new(move |r| {
                    replies_c.lock().unwrap().push(r.to_string());
                })),
                on_generated_media: None,
                on_display_text: None,
                on_warning: None,
                on_approval_request: Arc::new(|_| true),
                on_elicitation_request: None,
                on_cancel_elicitation: None,
                on_structured_questions: None,
            })
            .done
            .await;

        assert_eq!(res1.exit_code, 0);
        assert_eq!(res1.session_id.as_deref(), Some("thr-1"));
        assert_eq!(res1.resumed, Some(false));
        assert_eq!(res1.reusable, Some(true));
        assert_eq!(
            replies.lock().unwrap().as_slice(),
            &["Echo: fallback_prompt"]
        );
        assert_eq!(titles.lock().unwrap().as_slice(), &["Codex 原生推送标题"]);
        assert_eq!(usages.lock().unwrap()[0].total_tokens, 150);

        // Turn 2: hot thread reuse + delta token subtraction
        let usages2 = Arc::new(Mutex::new(Vec::<RunTokenUsage>::new()));
        let usages2_c = Arc::clone(&usages2);
        let res2 = conn
            .execute_turn(CodexAppServerOptions {
                cwd: dir.path().to_string_lossy().into_owned(),
                prompt: "second".to_string(),
                developer_instructions: None,
                prompt_without_role_prefix: None,
                fallback_fresh_prompt: None,
                input_images: Vec::new(),
                fallback_input_images: None,
                mcp_servers: Vec::new(),
                mcp_signature: None,
                model: Some("gpt-5.4".to_string()),
                reasoning_effort: None,
                resumed_session_id: Some("thr-1".to_string()),
                permission_policy: RunPermissionPolicy::Write,
                external_sandbox_active: false,
                on_activity: None,
                on_phase: None,
                on_protocol_setup_ms: None,
                on_session_id: None,
                on_session_title: None,
                on_delta: None,
                on_trace_event: None,
                on_context_usage: None,
                on_usage: Some(Arc::new(move |u, _| {
                    usages2_c.lock().unwrap().push(u);
                })),
                on_reply_text: None,
                on_generated_media: None,
                on_display_text: None,
                on_warning: None,
                on_approval_request: Arc::new(|_| true),
                on_elicitation_request: None,
                on_cancel_elicitation: None,
                on_structured_questions: None,
            })
            .done
            .await;

        assert_eq!(res2.exit_code, 0);
        assert_eq!(res2.resumed, Some(true));
        assert_eq!(res2.reusable, Some(true));
        assert_eq!(usages2.lock().unwrap()[0].total_tokens, 150);

        // Compact thread
        let compact = conn
            .compact_thread(
                "thr-1",
                Some(CodexCompactOptions {
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    timeout_ms: Some(5000),
                }),
            )
            .await;
        assert!(compact.ok, "compact failed: {:?}", compact.error);

        // Turn 3: workspace routing failure correlated with stderr backend connect error
        let res3 = conn
            .execute_turn(CodexAppServerOptions {
                cwd: dir.path().to_string_lossy().into_owned(),
                prompt: "fail_routing".to_string(),
                developer_instructions: None,
                prompt_without_role_prefix: None,
                fallback_fresh_prompt: None,
                input_images: Vec::new(),
                fallback_input_images: None,
                mcp_servers: Vec::new(),
                mcp_signature: None,
                model: Some("gpt-5.4".to_string()),
                reasoning_effort: None,
                resumed_session_id: Some("thr-1".to_string()),
                permission_policy: RunPermissionPolicy::Write,
                external_sandbox_active: false,
                on_activity: None,
                on_phase: None,
                on_protocol_setup_ms: None,
                on_session_id: None,
                on_session_title: None,
                on_delta: None,
                on_trace_event: None,
                on_context_usage: None,
                on_usage: None,
                on_reply_text: None,
                on_generated_media: None,
                on_display_text: None,
                on_warning: None,
                on_approval_request: Arc::new(|_| true),
                on_elicitation_request: None,
                on_cancel_elicitation: None,
                on_structured_questions: None,
            })
            .done
            .await;

        assert_eq!(res3.exit_code, 1);
        assert_eq!(res3.reusable, Some(false));
        let err = res3.error_message.unwrap_or_default();
        assert!(err.contains("workspace routing discovery failed"));
        assert!(err.contains("代理出口节点"));

        conn.dispose_async(Some(50), None);
    }

    #[tokio::test]
    async fn end_to_end_elicitations_steer_media_collab_and_legacy_approval() {
        let dir = tempfile::tempdir().unwrap();
        let script_path = dir.path().join("mock_codex_full.py");
        std::fs::write(
            &script_path,
            r#"import json, sys, time

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

pending_client = {}
next_req = 500
legacy_rejected = False
turn_state = {}

def ask_client(method, params):
    global next_req
    rid = next_req
    next_req += 1
    send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
    while True:
        raw = sys.stdin.readline()
        if not raw:
            return None
        msg = json.loads(raw.strip())
        if msg.get("id") == rid and "method" not in msg:
            return msg.get("result")

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"userAgent": "mock-codex/0.178"}})
    elif method == "initialized":
        pass
    elif method == "thread/start":
        if not isinstance(msg["params"].get("approvalPolicy"), str) and not legacy_rejected:
            legacy_rejected = True
            send({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32602, "message": "invalid params: unknown variant granular"}})
        else:
            send({"jsonrpc": "2.0", "id": msg["id"], "result": {"thread": {"id": "thr-elicit"}, "model": "gpt-5.4"}})
    elif method == "turn/start":
        turn_id = "turn-elicit-1"
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"turn": {"id": turn_id}}})
        send({"jsonrpc": "2.0", "method": "turn/started", "params": {"turn": {"id": turn_id}}})

        # 1. Server-initiated requestUserInput with secret field
        ans = ask_client("item/tool/requestUserInput", {
            "itemId": "req-ui-1",
            "questions": [
                {"id": "tok", "header": "Token", "question": "Enter secret", "isOther": False, "isSecret": True, "options": None}
            ],
        })
        assert ans == {"answers": {"tok": {"answers": ["top-secret-42"]}}}, f"bad ans: {ans}"

        # 2. MCP form & url elicitations
        form_res = ask_client("mcpServer/elicitation/request", {
            "serverName": "cf",
            "mode": "form",
            "message": "Pick env",
            "requestedSchema": {"type": "object", "properties": {"env": {"type": "string"}}},
        })
        assert form_res == {"action": "accept", "content": {"env": "staging"}, "_meta": None}, f"bad form: {form_res}"

        url_res = ask_client("mcpServer/elicitation/request", {
            "serverName": "cf",
            "mode": "url",
            "message": "OAuth",
            "url": "https://dash.cloudflare.com/oauth",
        })
        assert url_res == {"action": "accept", "content": None, "_meta": None}, f"bad url: {url_res}"

        # 3. serverRequest/resolved auto-cancellation
        auto_id = 999
        send({
            "jsonrpc": "2.0",
            "id": auto_id,
            "method": "item/tool/requestUserInput",
            "params": {
                "itemId": "req-auto",
                "questions": [{"id": "q1", "question": "Auto?", "options": [{"label": "Yes"}]}],
            },
        })
        time.sleep(0.05)
        send({"jsonrpc": "2.0", "method": "serverRequest/resolved", "params": {"threadId": "thr-elicit", "requestId": auto_id}})

        # 4. Collab subagent + imageGeneration + async questions + trailing empty agentMessage
        send({"jsonrpc": "2.0", "method": "item/started", "params": {"item": {"type": "collabAgentToolCall", "id": "sub-1", "tool": "spawn_agent", "nickname": "researcher", "prompt": "check api"}}})
        send({"jsonrpc": "2.0", "method": "item/completed", "params": {"item": {"type": "collabAgentToolCall", "id": "sub-1", "tool": "spawn_agent", "nickname": "researcher", "status": "completed", "durationMs": 42}}})
        send({"jsonrpc": "2.0", "method": "item/completed", "params": {"item": {"type": "imageGeneration", "id": "img-1", "revisedPrompt": "a cute mango", "savedPath": "/tmp/mango.png"}}})
        send({"jsonrpc": "2.0", "method": "item/completed", "params": {"item": {"type": "agentMessage", "id": "msg-q", "text": "Which DB?", "phase": "final_answer", "questions": [{"title": "DB?", "options": ["(Recommended) SQLite", "Postgres"]}]}}})
        send({"jsonrpc": "2.0", "method": "item/completed", "params": {"item": {"type": "agentMessage", "id": "msg-empty", "text": "", "questions": None}}})

        # Wait for native mid-turn steer (ignoring late replies to already-resolved server requests)
        while True:
            raw_steer = sys.stdin.readline()
            if not raw_steer:
                break
            smsg = json.loads(raw_steer.strip())
            if smsg.get("method") == "turn/steer":
                send({"jsonrpc": "2.0", "id": smsg["id"], "result": {}})
                break
        send({"jsonrpc": "2.0", "method": "turn/completed", "params": {"turn": {"id": turn_id, "status": "completed"}}})
"#,
        )
        .unwrap();

        let mut cmd = Command::new("python3");
        cmd.arg(&script_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(_) => return,
        };

        let trace_events = Arc::new(Mutex::new(Vec::<PartialTraceEvent>::new()));
        let generated_media = Arc::new(Mutex::new(Vec::<CapturedGeneratedMedia>::new()));
        let structured_questions = Arc::new(Mutex::new(Vec::<Vec<ElicitationField>>::new()));
        let cancelled_elicitations = Arc::new(Mutex::new(Vec::<(
            String,
            DriverElicitationResolveSource,
        )>::new()));
        let auto_cancel_tx = Arc::new(Mutex::new(
            Option::<oneshot::Sender<ElicitationResponsePayload>>::None,
        ));

        let trace_c = Arc::clone(&trace_events);
        let media_c = Arc::clone(&generated_media);
        let questions_c = Arc::clone(&structured_questions);
        let cancelled_c = Arc::clone(&cancelled_elicitations);
        let auto_tx_for_elicit = Arc::clone(&auto_cancel_tx);
        let auto_tx_for_cancel = Arc::clone(&auto_cancel_tx);

        let handle = drive_codex_app_server_process(
            child,
            CodexAppServerOptions {
                cwd: dir.path().to_string_lossy().into_owned(),
                prompt: "run full".to_string(),
                developer_instructions: None,
                prompt_without_role_prefix: None,
                fallback_fresh_prompt: None,
                input_images: Vec::new(),
                fallback_input_images: None,
                mcp_servers: Vec::new(),
                mcp_signature: None,
                model: Some("gpt-5.4".to_string()),
                reasoning_effort: None,
                resumed_session_id: None,
                permission_policy: RunPermissionPolicy::Write,
                external_sandbox_active: false,
                on_activity: None,
                on_phase: None,
                on_protocol_setup_ms: None,
                on_session_id: None,
                on_session_title: None,
                on_delta: None,
                on_trace_event: Some(Arc::new(move |ev| {
                    trace_c.lock().unwrap().push(ev);
                })),
                on_context_usage: None,
                on_usage: None,
                on_reply_text: None,
                on_generated_media: Some(Arc::new(move |m| {
                    media_c.lock().unwrap().push(m);
                })),
                on_display_text: None,
                on_warning: None,
                on_approval_request: Arc::new(|_| true),
                on_elicitation_request: Some(Arc::new(move |req| {
                    let auto_tx_c = Arc::clone(&auto_tx_for_elicit);
                    Box::pin(async move {
                        if req.tool_call_id.as_deref() == Some("req-ui-1") {
                            let mut content = BTreeMap::new();
                            content.insert(
                                "tok".to_string(),
                                ElicitationValue::String("top-secret-42".to_string()),
                            );
                            return ElicitationResponsePayload {
                                action: ElicitationAction::Accept,
                                content: Some(content),
                            };
                        }
                        if req.tool_call_id.as_deref() == Some("req-auto") {
                            if let Some(cb) = &req.on_created {
                                cb("eid-auto-1");
                            }
                            let (tx, rx) = oneshot::channel();
                            *auto_tx_c.lock().unwrap() = Some(tx);
                            return rx.await.unwrap_or(ElicitationResponsePayload {
                                action: ElicitationAction::Cancel,
                                content: None,
                            });
                        }
                        if req.mode == Some(ElicitationMode::Form) {
                            let mut content = BTreeMap::new();
                            content.insert(
                                "env".to_string(),
                                ElicitationValue::String("staging".to_string()),
                            );
                            return ElicitationResponsePayload {
                                action: ElicitationAction::Accept,
                                content: Some(content),
                            };
                        }
                        ElicitationResponsePayload {
                            action: ElicitationAction::Accept,
                            content: None,
                        }
                    })
                })),
                on_cancel_elicitation: Some(Arc::new(move |eid, src| {
                    cancelled_c.lock().unwrap().push((eid.to_string(), src));
                    if let Some(tx) = auto_tx_for_cancel.lock().unwrap().take() {
                        let _ = tx.send(ElicitationResponsePayload {
                            action: ElicitationAction::Cancel,
                            content: None,
                        });
                    }
                })),
                on_structured_questions: Some(Arc::new(move |qs| {
                    questions_c.lock().unwrap().push(qs);
                })),
            },
        );

        // Wait until async questions arrive, then send native mid-turn steer!
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if !structured_questions.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let steer_res = handle
            .steer(SteerInput {
                text: "also add tests".to_string(),
                steer_id: "steer-1".to_string(),
            })
            .await;
        assert!(steer_res.accepted, "steer rejected: {steer_res:?}");
        assert_eq!(steer_res.mode, SteerMode::NativeMidTurn);

        let res = handle.done.await;
        assert_eq!(
            res.exit_code, 0,
            "unexpected error: {:?}",
            res.error_message
        );

        // Secret answer must be redacted in persisted tool.end trace output!
        let events = trace_events.lock().unwrap();
        let req_end = events.iter().find(|ev| {
            matches!(ev, RunTraceEventPayload::ToolEnd { call_id, .. } if call_id == "req-ui-1")
        });
        match req_end {
            Some(RunTraceEventPayload::ToolEnd { output, .. }) => {
                let out = output.as_deref().unwrap_or("");
                assert!(out.contains("••••••"), "missing redaction mask: {out}");
                assert!(!out.contains("top-secret-42"), "secret leaked: {out}");
            }
            other => panic!("expected ToolEnd for req-ui-1, got {other:?}"),
        }

        // Subagent collab tool emitted with Subagent category and durationMs=42
        assert!(events.iter().any(|ev| matches!(
            ev,
            RunTraceEventPayload::ToolEnd {
                call_id,
                category: RunToolCategory::Subagent,
                duration_ms: Some(42),
                ..
            } if call_id == "sub-1"
        )));

        // Image generation captured
        let media = generated_media.lock().unwrap();
        assert_eq!(media.len(), 1);
        assert_eq!(media[0].saved_path.as_deref(), Some("/tmp/mango.png"));
        assert_eq!(media[0].origin, GeneratedMediaOrigin::CodexImageGen);

        // serverRequest/resolved cancelled eid-auto-1
        assert_eq!(
            cancelled_elicitations.lock().unwrap().as_slice(),
            &[(
                "eid-auto-1".to_string(),
                DriverElicitationResolveSource::ServerResolved
            )]
        );

        // Trailing empty agentMessage did NOT clear structured questions!
        let qs = structured_questions.lock().unwrap();
        assert_eq!(qs.len(), 1);
        assert_eq!(qs[0].len(), 1);
        assert_eq!(qs[0][0].title, "DB?");
    }
}
