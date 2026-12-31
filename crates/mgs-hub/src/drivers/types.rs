//! Shared driver contracts, capability/steer/spawn types, and decoupled bridge structs
//! so Wave 1 driver & context modules do not import `hub-runtime` modules directly.
//!
//! Mirrors `src/hub/drivers/types.ts` plus clean minimal bridges for `approval_policy`,
//! `elicitation_broker`, `media_ingest`, `acp_config`, `mcp_config`, `harness_cmd`,
//! `routing`, `pricing`, and `hub/types`.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use mgs_protocol::{
    AgentAction, ApprovalKind, DriverCapabilities, ElicitationField, ElicitationMode,
    ElicitationResponsePayload, ElicitationSource, HarnessId, ModelTarget, ReasoningEffort,
    ResolvedMcpServer, RunBillingMode, RunTokenUsage, SteerMode,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::stream_adapters::PartialTraceEvent;

pub use mgs_protocol::{DriverCapabilities as RunDriverCapabilities, SteerMode as DriverSteerMode};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SteerRejectReason {
    Unsupported,
    Initializing,
    TurnCompleted,
    NotRunning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SteerResult {
    pub accepted: bool,
    pub mode: SteerMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_index: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<SteerRejectReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunPermissionPolicy {
    ActiveReview,
    Plan,
    Write,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunDriverId {
    CodexAppServer,
    Acp,
    Mock,
}

impl RunDriverId {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CodexAppServer => "codex_app_server",
            Self::Acp => "acp",
            Self::Mock => "mock",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunExecutionPhase {
    Spawning,
    Initializing,
    ResumingSession,
    AwaitingFirstToken,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WarmPoolProtocol {
    Acp,
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeltaChannel {
    Text,
    Thinking,
}

// ============================================================================
// Decoupled Bridge Types (replacing direct imports of hub-runtime modules)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoveredModelTier {
    Sota,
    Balanced,
    Fast,
    Review,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoveredModelSource {
    Detected,
    Builtin,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredModelCost {
    pub input: f64,
    pub output: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write: Option<f64>,
}

/// Mirror of `DiscoveredModel` in `src/hub/types.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredModel {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub tier: DiscoveredModelTier,
    pub source: DiscoveredModelSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_efforts: Option<Vec<ReasoningEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intelligence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<DiscoveredModelCost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_free: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_legacy: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_locked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_variants: Option<HashMap<ReasoningEffort, String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessSlashCommandSource {
    Runtime,
    Builtin,
}

/// Mirror of `HarnessSlashCommand` in `src/hub/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSlashCommand {
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<HarnessSlashCommandSource>,
}

/// Mirror of `HarnessInfo` in `src/hub/types.ts` (richer than protocol mobile `HarnessInfo`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverHarnessInfo {
    pub id: HarnessId,
    pub label: String,
    pub subscription: String,
    pub installed: bool,
    pub executable: Option<String>,
    #[serde(default)]
    pub models: Vec<DiscoveredModel>,
    pub default_model: Option<String>,
    pub detected_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<RunBillingMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slash_commands: Option<Vec<HarnessSlashCommand>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DriverApprovalProtocol {
    Acp,
    Codex,
}

/// Mirror of `ApprovalRequestInput` in `src/hub/approval_policy.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverApprovalRequest {
    pub protocol: DriverApprovalProtocol,
    pub kind: ApprovalKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_paths: Option<Vec<String>>,
}

pub type RunApprovalHandler = Arc<dyn Fn(&DriverApprovalRequest) -> bool + Send + Sync>;

/// Mirror of `ElicitationResolveSource` in `src/hub/elicitation_broker.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DriverElicitationResolveSource {
    Human,
    RunCleanup,
    ServerResolved,
    SupersededBySteer,
    Timeout,
}

/// Mirror of `ElicitationRequestInput` in `src/hub/elicitation_broker.ts`.
pub struct DriverElicitationRequest {
    pub tool_call_id: Option<String>,
    pub mode: Option<ElicitationMode>,
    pub source: Option<ElicitationSource>,
    pub url: Option<String>,
    pub server_name: Option<String>,
    pub message: String,
    pub fields: Option<Vec<ElicitationField>>,
    pub requested_schema: Option<serde_json::Map<String, Value>>,
    pub on_created: Option<OnElicitationCreatedFn>,
}

pub type BoxElicitationFuture = Pin<Box<dyn Future<Output = ElicitationResponsePayload> + Send>>;
pub type OnElicitationCreatedFn = Arc<dyn Fn(&str) + Send + Sync>;
pub type OnPhaseCallback = Arc<dyn Fn(RunExecutionPhase) + Send + Sync>;
pub type OnProtocolSetupMsCallback = Arc<dyn Fn(u64) + Send + Sync>;
pub type OnStringCallback = Arc<dyn Fn(&str) + Send + Sync>;
pub type OnDeltaCallback = Arc<dyn Fn(DeltaChannel, &str) + Send + Sync>;
pub type OnTraceEventCallback = Arc<dyn Fn(PartialTraceEvent) + Send + Sync>;
pub type OnContextUsageCallback = Arc<dyn Fn(ContextUsageUpdate) + Send + Sync>;
pub type OnAuthoritativeTotalsCallback = Arc<dyn Fn(DriverAuthoritativeTotals) + Send + Sync>;
pub type OnGeneratedMediaCallback = Arc<dyn Fn(CapturedGeneratedMedia) + Send + Sync>;
pub type OnEffectiveModelCallback = Arc<dyn Fn(EffectiveModelUpdate) + Send + Sync>;
pub type OnAvailableCommandsCallback = Arc<dyn Fn(Vec<HarnessSlashCommand>) + Send + Sync>;
pub type OnDiscoveredModelsCallback = Arc<dyn Fn(Vec<DiscoveredAcpModel>) + Send + Sync>;
pub type OnStructuredQuestionsCallback = Arc<dyn Fn(Vec<ElicitationField>) + Send + Sync>;
pub type DriverRunDoneFuture = Pin<Box<dyn Future<Output = DriverRunResult> + Send>>;
pub type DriverUnitCallback = Arc<dyn Fn() + Send + Sync>;
pub type DriverReadReplyTailCallback = Arc<dyn Fn() -> String + Send + Sync>;
pub type RunElicitationHandler =
    Arc<dyn Fn(DriverElicitationRequest) -> BoxElicitationFuture + Send + Sync>;
pub type CancelElicitationHandler = Arc<dyn Fn(&str, DriverElicitationResolveSource) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GeneratedMediaOrigin {
    CodexImageGen,
    AcpContent,
    MarkdownRef,
    TrustedDirScan,
}

/// Mirror of `CapturedGeneratedMedia` in `src/hub/media_ingest.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedGeneratedMedia {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base64_data: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    pub origin: GeneratedMediaOrigin,
}

/// Mirror of `CustomAcpModelEffortSpec` in `src/hub/acp_config.ts`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAcpModelEffortSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_efforts: Option<Vec<ReasoningEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_locked: Option<bool>,
}

/// Mirror of `CustomAcpAgentConfig` in `src/hub/acp_config.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAcpAgentConfig {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_efforts: Option<Vec<ReasoningEffort>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ReasoningEffort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_efforts: Option<BTreeMap<String, CustomAcpModelEffortSpec>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warm_pool: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

/// Callback lookup for resolving a custom ACP agent config by ID (bridged by Wave 2 `hub-executor`
/// to `crate::acp_config::read_acp_config_file`).
pub type CustomAcpAgentLookup = Arc<dyn Fn(&str) -> Option<CustomAcpAgentConfig> + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCustomAcpModelId {
    pub agent_id: String,
    pub model: Option<String>,
}

pub fn custom_acp_agent_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,31}$").unwrap())
}

pub fn format_custom_acp_model_id(agent_id: &str, model: Option<&str>) -> String {
    let suffix = model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    format!("{agent_id}/{suffix}")
}

pub fn parse_custom_acp_model_id(model_id: &str) -> Option<ParsedCustomAcpModelId> {
    let trimmed = model_id.trim();
    let re = custom_acp_agent_id_re();
    let Some(slash) = trimmed.find('/') else {
        return re.is_match(trimmed).then(|| ParsedCustomAcpModelId {
            agent_id: trimmed.to_string(),
            model: None,
        });
    };
    if slash == 0 {
        return None;
    }
    let agent_id = &trimmed[..slash];
    let rest = trimmed[slash + 1..].trim();
    if !re.is_match(agent_id) {
        return None;
    }
    Some(ParsedCustomAcpModelId {
        agent_id: agent_id.to_string(),
        model: (!rest.is_empty() && rest != "default").then(|| rest.to_string()),
    })
}

/// Clamps a desired reasoning effort to a model's supported range.
/// Mirrors `clampEffortToModel` in `src/hub/routing.ts`.
pub fn clamp_effort_to_model(
    effort: Option<ReasoningEffort>,
    model: Option<&DiscoveredModel>,
) -> Option<ReasoningEffort> {
    let desired = effort?;
    let Some(model) = model else {
        return Some(desired);
    };
    if model.effort_locked == Some(true) {
        return model.default_effort;
    }
    let supported: Vec<ReasoningEffort> = if let Some(list) = &model.supported_efforts {
        list.clone()
    } else if let Some(variants) = &model.effort_variants {
        variants.keys().copied().collect()
    } else {
        return Some(desired);
    };
    if supported.is_empty() {
        return None;
    }
    if supported.contains(&desired) {
        return Some(desired);
    }
    let order = mgs_protocol::REASONING_EFFORTS;
    let desired_idx = order.iter().position(|e| *e == desired).unwrap_or(0) as isize;
    let mut best = supported[0];
    let mut best_dist = isize::MAX;
    for candidate in supported {
        let idx = order.iter().position(|e| *e == candidate).unwrap_or(0) as isize;
        let dist = (idx - desired_idx).abs();
        if dist < best_dist {
            best_dist = dist;
            best = candidate;
        }
    }
    Some(best)
}

/// Computes the stable 24-hex-char SHA-256 fingerprint of effective MCP servers.
/// Mirrors `computeMcpServersSignature` in `src/hub/mcp_config.ts`.
pub fn compute_mcp_servers_signature(servers: &[ResolvedMcpServer]) -> String {
    if servers.is_empty() {
        return String::new();
    }
    let mut sorted: Vec<&ResolvedMcpServer> = servers.iter().collect();
    sorted.sort_by(|a, b| a.id.cmp(&b.id));

    let mut hasher = Sha256::new();
    for s in sorted {
        let env_pairs: Vec<(&String, &String)> = s
            .env
            .as_ref()
            .map(|m| m.iter().collect())
            .unwrap_or_default();
        let header_pairs: Vec<(&String, &String)> = s
            .headers
            .as_ref()
            .map(|m| m.iter().collect())
            .unwrap_or_default();
        let mut obj = serde_json::Map::new();
        obj.insert("id".into(), Value::String(s.id.clone()));
        obj.insert(
            "transport".into(),
            serde_json::to_value(s.transport).unwrap_or(Value::Null),
        );
        if let Some(cmd) = &s.command {
            obj.insert("command".into(), Value::String(cmd.clone()));
        }
        obj.insert(
            "args".into(),
            serde_json::to_value(s.args.as_deref().unwrap_or(&[])).unwrap_or(Value::Array(vec![])),
        );
        if let Some(cwd) = &s.cwd {
            obj.insert("cwd".into(), Value::String(cwd.clone()));
        }
        obj.insert(
            "env".into(),
            serde_json::to_value(env_pairs).unwrap_or(Value::Array(vec![])),
        );
        if let Some(url) = &s.url {
            obj.insert("url".into(), Value::String(url.clone()));
        }
        obj.insert(
            "headers".into(),
            serde_json::to_value(header_pairs).unwrap_or(Value::Array(vec![])),
        );
        let serialized = serde_json::to_string(&Value::Object(obj)).unwrap_or_default();
        hasher.update(serialized.as_bytes());
        hasher.update([0u8]);
    }
    let hex_str = hex::encode(hasher.finalize());
    hex_str[..24].to_string()
}

/// Distinguishes explicit session-not-found/expired/unsupported RPC errors from transient
/// timeouts, transport drops, rate limits, or lock errors.
/// Mirrors `isSessionExpiredRpcError` in `src/hub/harness_cmd.ts`.
pub fn is_session_expired_rpc_error(message: &str, rpc_code: Option<i64>) -> bool {
    static SESSION_EXPIRED_RE: OnceLock<Regex> = OnceLock::new();
    static TRANSIENT_RE: OnceLock<Regex> = OnceLock::new();
    static FALLBACK_NOT_FOUND_RE: OnceLock<Regex> = OnceLock::new();

    let transient_re = TRANSIENT_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(timed?\s*out|超时|etimedout|econnreset|econnrefused|enotfound|epipe|fetch failed|socket|network|proxy|tls|50[234]|rate[_\s-]?limit|quota|temporar|busy|lock|传输已关闭)",
        )
        .unwrap()
    });
    if transient_re.is_match(message) {
        return false;
    }
    if matches!(rpc_code, Some(-32601 | -32002 | -32004)) {
        return true;
    }
    let expired_re = SESSION_EXPIRED_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(session[_\s-]?(not[_\s-]?found|expired|invalid|missing|does not exist)|conversation[_\s-]?(not[_\s-]?found|expired|invalid|missing)|thread[_\s-]?(not[_\s-]?found|expired|invalid)|unknown[_\s-]?(session|thread|conversation)|no such (session|thread|conversation)|no rollout found|rollout not found|cannot resume (session|conversation|thread)|会话不存在|会话已过期)",
        )
        .unwrap()
    });
    if expired_re.is_match(message) {
        return true;
    }
    let fallback_re = FALLBACK_NOT_FOUND_RE.get_or_init(|| {
        Regex::new(r"(?i)\bnot found\b|\bdoes not exist\b|\bmethod not found\b").unwrap()
    });
    fallback_re.is_match(message)
}

/// Fast CJK-aware token count estimator matching `estimateTokens` in `src/hub/pricing.ts`.
pub fn estimate_tokens(text: &str) -> u64 {
    if text.is_empty() {
        return 0;
    }
    let mut cjk = 0usize;
    let mut total_utf16 = 0usize;
    for ch in text.chars() {
        let code = ch as u32;
        let units = ch.len_utf16();
        total_utf16 += units;
        if (0x4e00..=0x9fff).contains(&code)
            || (0x3400..=0x4dbf).contains(&code)
            || (0x3040..=0x30ff).contains(&code)
            || (0xac00..=0xd7af).contains(&code)
        {
            cjk += 1;
        }
    }
    let non_cjk = total_utf16.saturating_sub(cjk);
    let est = (cjk as f64 * 0.72 + non_cjk as f64 * 0.26).ceil() as u64;
    est.max(1)
}

// ============================================================================
// Core Driver Interfaces (mirrors `src/hub/drivers/types.ts`)
// ============================================================================

#[derive(Clone)]
pub struct DriverResolveContext {
    pub target: ModelTarget,
    pub action: AgentAction,
    pub target_harness_info: Option<DriverHarnessInfo>,
    pub resumed_session_id: Option<String>,
    pub extra_dirs: Vec<String>,
    /// Optional resolver for custom ACP agents (`harness == HarnessId::Acp`).
    pub custom_acp_lookup: Option<CustomAcpAgentLookup>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverSpawn {
    pub command: String,
    pub args: Vec<String>,
    pub display_command: String,
    pub stdio_pipe: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct DriverAuthoritativeTotals {
    pub usage: Option<RunTokenUsage>,
    pub cost_usd: Option<f64>,
    pub turns_count: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverInputAttachment {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSlashPromptPayload {
    pub command: String,
    pub raw_user_text: String,
    pub context_prefix: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_no_arg_command: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_existing_session: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ContextUsageUpdate {
    pub context_tokens: Option<u64>,
    pub context_window: Option<u64>,
    pub usage: Option<RunTokenUsage>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EffectiveModelUpdate {
    pub model: Option<String>,
    pub fallback: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredAcpModel {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

pub type FallbackPromptBuilder = Arc<dyn Fn() -> String + Send + Sync>;
pub type FallbackNativeSlashBuilder = Arc<dyn Fn() -> NativeSlashPromptPayload + Send + Sync>;

pub struct DriverAttachOptions {
    pub harness: HarnessId,
    pub cwd: String,
    pub prompt: String,
    pub developer_instructions: Option<String>,
    pub prompt_without_role_prefix: Option<String>,
    pub stdin_prompt: Option<String>,
    pub fallback_fresh_prompt: Option<FallbackPromptBuilder>,
    pub native_slash_prompt: Option<NativeSlashPromptPayload>,
    pub fallback_native_slash_prompt: Option<FallbackNativeSlashBuilder>,
    pub input_attachments: Vec<DriverInputAttachment>,
    pub fallback_input_attachments: Vec<DriverInputAttachment>,
    pub extra_dirs: Vec<String>,
    pub mcp_servers: Vec<ResolvedMcpServer>,
    pub mcp_signature: Option<String>,
    pub model: String,
    pub reasoning_effort: Option<ReasoningEffort>,
    pub resumed_session_id: Option<String>,
    pub permission_policy: RunPermissionPolicy,
    pub os_sandbox_active: bool,
    pub target_model_info: Option<DiscoveredModel>,
    pub structured_json_enabled: bool,
    pub collect_session_title: bool,
    pub custom_acp_lookup: Option<CustomAcpAgentLookup>,

    pub on_activity: DriverUnitCallback,
    pub on_phase: Option<OnPhaseCallback>,
    pub on_protocol_setup_ms: Option<OnProtocolSetupMsCallback>,
    pub on_session_id: OnStringCallback,
    pub on_session_title: Option<OnStringCallback>,
    pub on_delta: OnDeltaCallback,
    pub on_trace_event: OnTraceEventCallback,
    pub on_context_usage: Option<OnContextUsageCallback>,
    pub on_authoritative_totals: OnAuthoritativeTotalsCallback,
    pub on_reply_text: OnStringCallback,
    pub on_replace_reply_text: Option<OnStringCallback>,
    pub on_generated_media: Option<OnGeneratedMediaCallback>,
    pub on_display_text: OnStringCallback,
    pub on_warning: OnStringCallback,
    pub on_effective_model: Option<OnEffectiveModelCallback>,
    pub on_available_commands: Option<OnAvailableCommandsCallback>,
    pub on_discovered_models: Option<OnDiscoveredModelsCallback>,
    pub on_approval_request: RunApprovalHandler,
    pub on_elicitation_request: Option<RunElicitationHandler>,
    pub on_cancel_elicitation: Option<CancelElicitationHandler>,
    pub on_structured_questions: Option<OnStructuredQuestionsCallback>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverRunResult {
    pub exit_code: Option<i32>,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SteerInput {
    pub text: String,
    pub steer_id: String,
}

pub type BoxGracefulInterruptFn = Arc<
    dyn Fn(
            Option<u64>,
            Option<DriverUnitCallback>,
            Option<DriverUnitCallback>,
        ) -> Pin<Box<dyn Future<Output = bool> + Send>>
        + Send
        + Sync,
>;

pub type BoxSteerFn =
    Arc<dyn Fn(SteerInput) -> Pin<Box<dyn Future<Output = SteerResult> + Send>> + Send + Sync>;

/// Active attached driver session handle, mirroring `RunDriverSession` in `src/hub/drivers/types.ts`.
pub struct RunDriverSession {
    pub driver_id: RunDriverId,
    pub capabilities: DriverCapabilities,
    pub done: Pin<Box<dyn Future<Output = DriverRunResult> + Send>>,
    cancel_fn: Arc<dyn Fn() + Send + Sync>,
    graceful_interrupt_fn: Option<BoxGracefulInterruptFn>,
    flush_fn: Arc<dyn Fn() + Send + Sync>,
    read_reply_tail_fn: Arc<dyn Fn() -> String + Send + Sync>,
    steer_fn: Option<BoxSteerFn>,
}

impl RunDriverSession {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        driver_id: RunDriverId,
        capabilities: DriverCapabilities,
        done: Pin<Box<dyn Future<Output = DriverRunResult> + Send>>,
        cancel_fn: Arc<dyn Fn() + Send + Sync>,
        graceful_interrupt_fn: Option<BoxGracefulInterruptFn>,
        flush_fn: Arc<dyn Fn() + Send + Sync>,
        read_reply_tail_fn: Arc<dyn Fn() -> String + Send + Sync>,
        steer_fn: Option<BoxSteerFn>,
    ) -> Self {
        Self {
            driver_id,
            capabilities,
            done,
            cancel_fn,
            graceful_interrupt_fn,
            flush_fn,
            read_reply_tail_fn,
            steer_fn,
        }
    }

    pub fn cancel(&self) {
        (self.cancel_fn)();
    }

    pub async fn graceful_interrupt(
        &self,
        grace_ms: Option<u64>,
        on_before_interrupt: Option<Arc<dyn Fn() + Send + Sync>>,
        on_before_hard_cancel: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> bool {
        if let Some(f) = &self.graceful_interrupt_fn {
            f(grace_ms, on_before_interrupt, on_before_hard_cancel).await
        } else {
            if let Some(cb) = on_before_hard_cancel {
                cb();
            }
            self.cancel();
            false
        }
    }

    pub fn flush(&self) {
        (self.flush_fn)();
    }

    pub fn read_reply_tail(&self) -> String {
        (self.read_reply_tail_fn)()
    }

    pub async fn steer(&self, input: SteerInput) -> SteerResult {
        if let Some(f) = &self.steer_fn {
            f(input).await
        } else {
            SteerResult {
                accepted: false,
                mode: SteerMode::None,
                turn_index: None,
                reason: Some(SteerRejectReason::Unsupported),
                detail: None,
            }
        }
    }
}

/// Multi-CLI driver trait mirroring `HarnessRunDriver` in `src/hub/drivers/types.ts`.
pub trait HarnessRunDriver: Send + Sync {
    fn id(&self) -> RunDriverId;
    fn warm_pool_protocol(&self) -> Option<WarmPoolProtocol> {
        None
    }
    fn capabilities(&self, ctx: &DriverResolveContext) -> DriverCapabilities;
    fn can_handle(&self, ctx: &DriverResolveContext) -> bool;
    fn resolve_spawn(
        &self,
        ctx: &DriverResolveContext,
    ) -> mgs_protocol::MangosteenResult<DriverSpawn>;
    fn attach(
        &self,
        child: tokio::process::Child,
        options: DriverAttachOptions,
    ) -> RunDriverSession;
}
