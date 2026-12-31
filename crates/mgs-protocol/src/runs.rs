//! Agent run records, trace events, elicitations, approvals, token usage, cost, and session cursors.
//!
//! Mirrors `src/core/types/runs.ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::project::OutputLanguage;
use crate::review::ReviewEvidenceCoverage;
use crate::shared::default_schema_v1;
use crate::task::TaskInteractionMode;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentAction {
    Turn,
    Plan,
    Heal,
    Review,
    Ask,
    Summarize,
}

pub const AGENT_ACTIONS: &[AgentAction] = &[
    AgentAction::Turn,
    AgentAction::Plan,
    AgentAction::Heal,
    AgentAction::Review,
    AgentAction::Ask,
    AgentAction::Summarize,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunBillingMode {
    Subscription,
    Api,
    Free,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunCostSource {
    Reported,
    Estimated,
    Free,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunHandoffMode {
    FirstRun,
    NativeResume,
    FreshHandoff,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunWorkerMode {
    ColdSpawn,
    WarmReuse,
    Ephemeral,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SteerMode {
    NativeMidTurn,
    CancelAndContinue,
    None,
}

/// Active steer mode (`Exclude<SteerMode, "none">`) emitted in `user.steer` trace events.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActiveSteerMode {
    NativeMidTurn,
    CancelAndContinue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DriverOsSandboxMode {
    Native,
    HubWrapped,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverCapabilities {
    pub steer_mode: SteerMode,
    pub token_streaming: bool,
    pub native_resume: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os_sandbox: Option<DriverOsSandboxMode>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowForRun,
    AllowAllForRun,
    Deny,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalKind {
    FileWrite,
    Command,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalRiskLevel {
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalResolutionStatus {
    ApprovedOnce,
    ApprovedForRun,
    Denied,
    AutoAllowed,
    AutoDenied,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalResolutionSource {
    PolicyL2,
    Human,
    RunCleanup,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ElicitationAction {
    Accept,
    Decline,
    Cancel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ElicitationMode {
    Form,
    Url,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ElicitationSource {
    AcpElicitation,
    AcpToolQuestion,
    CodexUserInput,
    CodexMcpElicitation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ElicitationFieldKind {
    SingleSelect,
    MultiSelect,
    Text,
    Number,
    Boolean,
}

/// Typed value union `string | number | boolean | string[]` used in elicitation defaults and responses.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ElicitationValue {
    Bool(bool),
    Int(i64),
    Number(f64),
    String(String),
    StringArray(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationOption {
    pub value: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// True when the agent/model marked this option as "(Recommended)".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationField {
    pub key: String,
    pub kind: ElicitationFieldKind,
    /// Short tab label for multi-question stepped UI (e.g. Codex `header`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<ElicitationOption>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_value: Option<ElicitationValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_field_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_placeholder: Option<String>,
    /// True when entering `customFieldKey` may replace a required select answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_replaces_selection: Option<bool>,
    /// Masks input as password and redacts answers in logs/summaries (Codex `isSecret`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<bool>,
    /// Optional JSON Schema string format hint (`email`/`uri`/`date`/`date-time`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_length: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_items: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_items: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maximum: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub integer: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingElicitationItem {
    pub elicitation_id: String,
    pub run_id: String,
    #[serde(default)]
    pub root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub task_id: String,
    pub action: AgentAction,
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<ElicitationMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<ElicitationSource>,
    /// Validated `http(s)` URL when `mode == Some(ElicitationMode::Url)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Optional MCP server name for context display.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    pub message: String,
    #[serde(default)]
    pub fields: Vec<ElicitationField>,
    pub requested_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitationResponsePayload {
    pub action: ElicitationAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<BTreeMap<String, ElicitationValue>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunDispatchReason {
    User,
    QueuedTurn,
    SlashPlan,
    SlashReview,
    SlashAsk,
    AutoHeal,
    AutoReview,
    AutoFallback,
    SessionAffinity,
    SotaEscalate,
    DeliverySuggest,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssistantMessagePhase {
    Commentary,
    FinalAnswer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunToolCategory {
    Read,
    Write,
    Bash,
    Search,
    Mcp,
    MgsCli,
    Subagent,
    Web,
    Media,
    Other,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTokenUsage {
    pub input_tokens: u64,
    pub uncached_input_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub total_tokens: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RunCurrency {
    #[default]
    #[serde(rename = "USD")]
    Usd,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCostSummary {
    pub api_cost_usd: f64,
    pub equivalent_cost_usd: f64,
    pub billing_mode: RunBillingMode,
    pub cost_source: RunCostSource,
    pub quota_pool: String,
    #[serde(default)]
    pub currency: RunCurrency,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffSectionMetric {
    pub key: String,
    pub label: String,
    pub priority: u32,
    pub raw_bytes: u64,
    pub final_bytes: u64,
    pub est_tokens: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTargetSnapshot {
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRouteCandidate {
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunContextSnapshot {
    #[serde(default = "default_schema_v1")]
    pub schema_version: u32,
    pub run_id: String,
    pub task_id: String,
    pub action: AgentAction,
    pub captured_at: i64,
    pub handoff_mode: RunHandoffMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_mode: Option<RunWorkerMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_setup_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resumed_session_id: Option<String>,
    pub dispatch_reason: RunDispatchReason,
    pub selected_target: RunTargetSnapshot,
    #[serde(default)]
    pub route_candidates: Vec<RunRouteCandidate>,
    #[serde(default)]
    pub code_tree_hash_before: Option<String>,
    pub handoff_total_bytes: u64,
    pub handoff_budget_bytes: u64,
    pub handoff_est_tokens: u64,
    pub prompt_bytes: u64,
    pub prompt_est_tokens: u64,
    #[serde(default)]
    pub sections: Vec<HandoffSectionMetric>,
    #[serde(default)]
    pub truncated_sections: Vec<String>,
    pub handoff_markdown: String,
    pub prompt_text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionMode {
    Explicit,
    Inferred,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RawLineStream {
    Stdout,
    Stderr,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunTerminalStatus {
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunUsageSource {
    Reported,
    Estimated,
}

/// Structured trace event written to `.mangosteen/tasks/<id>/runs/<runId>.events.jsonl`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTraceEvent {
    pub seq: u64,
    pub ts: i64,
    #[serde(flatten)]
    pub payload: RunTraceEventPayload,
}

/// Discriminated `type` payload of a [`RunTraceEvent`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum RunTraceEventPayload {
    #[serde(rename = "run.init", rename_all = "camelCase")]
    RunInit {
        action: AgentAction,
        harness: String,
        model: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effective_model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_fallback: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_effort: Option<String>,
        quota_pool: String,
        billing_mode: RunBillingMode,
        dispatch_reason: RunDispatchReason,
        handoff_mode: RunHandoffMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        worker_mode: Option<RunWorkerMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        protocol_setup_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent_run_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resumed_session_id: Option<String>,
        structured_json: bool,
    },
    #[serde(rename = "handoff.snapshot", rename_all = "camelCase")]
    HandoffSnapshot {
        handoff_mode: RunHandoffMode,
        context_path: String,
        handoff_total_bytes: u64,
        handoff_budget_bytes: u64,
        handoff_est_tokens: u64,
        prompt_bytes: u64,
        prompt_est_tokens: u64,
        #[serde(default)]
        sections: Vec<HandoffSectionMetric>,
        #[serde(default)]
        truncated_sections: Vec<String>,
    },
    #[serde(rename = "turn.start", rename_all = "camelCase")]
    TurnStart { turn_index: u64 },
    #[serde(rename = "turn.end", rename_all = "camelCase")]
    TurnEnd {
        turn_index: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context_tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<RunTokenUsage>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
    },
    #[serde(rename = "thinking", rename_all = "camelCase")]
    Thinking {
        turn_index: u64,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        truncated: Option<bool>,
    },
    #[serde(rename = "tool.start", rename_all = "camelCase")]
    ToolStart {
        turn_index: u64,
        call_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent_call_id: Option<String>,
        tool_name: String,
        category: RunToolCategory,
        summary: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_truncated: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        files_touched: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mgs_command: Option<String>,
    },
    #[serde(rename = "tool.progress", rename_all = "camelCase")]
    ToolProgress {
        turn_index: u64,
        call_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_delta: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status_text: Option<String>,
    },
    #[serde(rename = "tool.end", rename_all = "camelCase")]
    ToolEnd {
        turn_index: u64,
        call_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent_call_id: Option<String>,
        tool_name: String,
        category: RunToolCategory,
        summary: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_bytes: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_truncated: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        is_error: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        files_touched: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mgs_command: Option<String>,
    },
    #[serde(rename = "context.compaction", rename_all = "camelCase")]
    ContextCompaction {
        turn_index: u64,
        mode: CompactionMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before_tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reclaimed_tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
    },
    #[serde(rename = "assistant.message", rename_all = "camelCase")]
    AssistantMessage {
        turn_index: u64,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        phase: Option<AssistantMessagePhase>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        truncated: Option<bool>,
    },
    #[serde(rename = "user.steer", rename_all = "camelCase")]
    UserSteer {
        steer_id: String,
        text: String,
        mode: ActiveSteerMode,
        turn_index: u64,
    },
    #[serde(rename = "approval.requested", rename_all = "camelCase")]
    ApprovalRequested {
        approval_id: String,
        kind: ApprovalKind,
        risk_level: ApprovalRiskLevel,
        tool_name: String,
        summary: String,
        rule_key: String,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        paths: Option<Vec<String>>,
    },
    #[serde(rename = "approval.resolved", rename_all = "camelCase")]
    ApprovalResolved {
        approval_id: String,
        resolution: ApprovalResolutionStatus,
        source: ApprovalResolutionSource,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decision: Option<ApprovalDecision>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rule_key: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    #[serde(rename = "raw.line", rename_all = "camelCase")]
    RawLine { stream: RawLineStream, text: String },
    #[serde(rename = "run.error", rename_all = "camelCase")]
    RunError {
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<String>,
    },
    #[serde(rename = "trace.truncated", rename_all = "camelCase")]
    TraceTruncated { max_bytes: u64 },
    #[serde(rename = "run.end", rename_all = "camelCase")]
    RunEnd {
        status: RunTerminalStatus,
        #[serde(default)]
        exit_code: Option<i32>,
        duration_ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        llm_duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttft_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turns_count: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_calls_count: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_error_count: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        compaction_count: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        peak_context_tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context_window: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<RunTokenUsage>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost: Option<RunCostSummary>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code_changed: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_summary: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunFailureCategory {
    RateLimit,
    QuotaExhausted,
    HubInterrupted,
    Timeout,
    ContextOverflow,
    InfraError,
    ExecutionError,
}

pub const RUN_FAILURE_CATEGORIES: &[RunFailureCategory] = &[
    RunFailureCategory::RateLimit,
    RunFailureCategory::QuotaExhausted,
    RunFailureCategory::HubInterrupted,
    RunFailureCategory::Timeout,
    RunFailureCategory::ContextOverflow,
    RunFailureCategory::InfraError,
    RunFailureCategory::ExecutionError,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSnapshotInput {
    pub run_id: String,
    pub commit: String,
    pub manifest_hash: String,
    pub requirements: String,
    pub scope: String,
    pub coverage: ReviewEvidenceCoverage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunReviewInput {
    pub source_message_id: String,
    pub code_tree_hash: String,
    pub baseline_head: String,
    pub base_branch_head: String,
    pub native_read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<ReviewSnapshotInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunReviewRetry {
    pub retry_of_run_id: String,
    pub idempotency_key: String,
    pub request_hash: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunRecord {
    /// Only slash reviews with a verifiable working tree and baseline can be retried.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_input: Option<RunReviewInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_retry: Option<RunReviewRetry>,
    pub id: String,
    pub task_id: String,
    pub action: AgentAction,
    pub harness: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_fallback: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_pid: Option<u32>,
    /// Spawn-time OS process start identity (`linux:<starttime>` or `lstart:...`) used to prevent PID-reuse kills.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_identity: Option<String>,
    pub status: RunStatus,
    pub started_at: i64,
    #[serde(default)]
    pub ended_at: Option<i64>,
    #[serde(default)]
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_limited: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handshake_failed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_category: Option<RunFailureCategory>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_summary: Option<String>,
    pub log_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_pool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<RunBillingMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_reason: Option<RunDispatchReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_mode: Option<RunHandoffMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<RunTokenUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_source: Option<RunUsageSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<RunCostSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turns_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_error_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_context_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub llm_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_changed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wip_commit_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_truncated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewound: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health_warnings: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSessionCursor {
    pub harness: String,
    pub model: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_run_id: Option<String>,
    pub last_synced_at: i64,
    pub last_dispatch_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_seq: Option<u64>,
    pub healthy: bool,
    /// SHA-256 of `plan.md` at last sync (`None` when absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_plan_hash: Option<String>,
    /// Worktree content fingerprint after last sync/WIP commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_code_tree_hash: Option<String>,
    /// Git HEAD commit OID after last sync/WIP commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_head: Option<String>,
    /// Base branch tip commit OID last announced to this session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_base_branch_head: Option<String>,
    /// Interaction mode of the last synced run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_mode: Option<TaskInteractionMode>,
    /// Effective output language of the last synced run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_output_language: Option<OutputLanguage>,
    /// Stable fingerprint of mounted MCP servers at last sync.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_mcp_signature: Option<String>,
    /// Execution environment fingerprint; legacy cursor without proof requires fresh handoff.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reuse_key: Option<String>,
}
