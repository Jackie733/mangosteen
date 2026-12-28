import type { OutputLanguage } from "./project.ts";

export const AGENT_ACTIONS = ["turn", "plan", "heal", "review", "ask", "summarize"] as const;

export type AgentAction = (typeof AGENT_ACTIONS)[number];

export type RunBillingMode = "subscription" | "api" | "free";

export type RunCostSource = "reported" | "estimated" | "free" | "unknown";

export type RunHandoffMode = "first_run" | "native_resume" | "fresh_handoff";

export type RunWorkerMode = "cold_spawn" | "warm_reuse" | "ephemeral";

export type SteerMode = "native_mid_turn" | "cancel_and_continue" | "none";

export type DriverOsSandboxMode = "native" | "hub_wrapped" | "none";

export interface DriverCapabilities {
  /** Only drivers implementing a structured, turn-bound request channel may opt in. */
  controlledDelegation?: boolean;
  steerMode: SteerMode;
  tokenStreaming: boolean;
  nativeResume: boolean;
  osSandbox?: DriverOsSandboxMode;
}

export type ApprovalDecision = "allow_once" | "allow_for_run" | "allow_all_for_run" | "deny";
export type ApprovalKind = "file_write" | "command" | "other";
export type ApprovalRiskLevel = "medium" | "high";
export type ApprovalResolutionStatus =
  | "approved_once"
  | "approved_for_run"
  | "denied"
  | "auto_allowed"
  | "auto_denied"
  | "cancelled";

export type ElicitationAction = "accept" | "decline" | "cancel";

export type ElicitationMode = "form" | "url";

export type ElicitationSource =
  | "acp_elicitation"
  | "acp_tool_question"
  | "codex_user_input"
  | "codex_mcp_elicitation";

export type ElicitationFieldKind = "single_select" | "multi_select" | "text" | "number" | "boolean";

export interface ElicitationOption {
  value: string;
  label: string;
  description?: string;
  /** True when the agent/model marked this option as "(Recommended)". */
  recommended?: boolean;
}

export interface ElicitationField {
  key: string;
  kind: ElicitationFieldKind;
  /** Short tab label for multi-question stepped UI (e.g. Codex `header`). */
  header?: string;
  title: string;
  description?: string;
  required: boolean;
  options?: ElicitationOption[];
  defaultValue?: string | number | boolean | string[];
  customFieldKey?: string;
  customPlaceholder?: string;
  /**
   * True when entering `customFieldKey` may replace a required select answer (AGY ask_question,
   * Codex requestUserInput `isOther`, Codex async questions, optional ACP `_custom`).
   * Set to `false` when `customFieldKey` is strictly supplementary and cannot satisfy `required` on `key`.
   */
  customReplacesSelection?: boolean;
  /** Masks input as password and redacts answers in logs/summaries (Codex `isSecret`). */
  secret?: boolean;
  /** Optional JSON Schema string format hint (email/uri/date/date-time). */
  format?: string;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  integer?: boolean;
}

export interface PendingElicitationItem {
  elicitationId: string;
  runId: string;
  root: string;
  projectId?: string;
  taskId: string;
  action: AgentAction;
  harness: string;
  toolCallId?: string;
  mode?: ElicitationMode;
  source?: ElicitationSource;
  /** Validated http(s) URL when `mode === "url"` (e.g. MCP OAuth elicitation). */
  url?: string;
  /** Optional MCP server name for context display. */
  serverName?: string;
  message: string;
  fields: ElicitationField[];
  requestedAt: number;
}

export interface ElicitationResponsePayload {
  action: ElicitationAction;
  content?: Record<string, string | number | boolean | string[]>;
}

export type RunDispatchReason =
  | "user"
  | "queued_turn"
  | "slash_plan"
  | "slash_review"
  | "slash_ask"
  | "auto_heal"
  | "auto_review"
  | "auto_fallback"
  | "session_affinity"
  | "sota_escalate"
  | "delivery_suggest";

export type AssistantMessagePhase = "commentary" | "final_answer";

export type RunToolCategory =
  | "read"
  | "write"
  | "bash"
  | "search"
  | "mcp"
  | "mgs_cli"
  | "subagent"
  | "web"
  | "media"
  | "other";

export interface RunTokenUsage {
  inputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface RunCostSummary {
  apiCostUsd: number;
  equivalentCostUsd: number;
  billingMode: RunBillingMode;
  costSource: RunCostSource;
  quotaPool: string;
  currency: "USD";
}

export interface HandoffSectionMetric {
  key: string;
  label: string;
  priority: number;
  rawBytes: number;
  finalBytes: number;
  estTokens: number;
  truncated: boolean;
}

export interface RunContextSnapshot {
  schemaVersion: 1;
  runId: string;
  taskId: string;
  action: AgentAction;
  capturedAt: number;
  handoffMode: RunHandoffMode;
  handoffReason?: string;
  workerMode?: RunWorkerMode;
  protocolSetupMs?: number;
  parentRunId?: string;
  resumedSessionId?: string;
  dispatchReason: RunDispatchReason;
  selectedTarget: { harness: string; model: string; reasoningEffort?: string };
  routeCandidates: Array<{ harness: string; model: string; reasoningEffort?: string; skippedReason?: string }>;
  codeTreeHashBefore: string | null;
  handoffTotalBytes: number;
  handoffBudgetBytes: number;
  handoffEstTokens: number;
  promptBytes: number;
  promptEstTokens: number;
  sections: HandoffSectionMetric[];
  truncatedSections: string[];
  handoffMarkdown: string;
  promptText: string;
}

export type RunTraceEvent =
  | {
      seq: number;
      ts: number;
      type: "run.init";
      action: AgentAction;
      harness: string;
      model: string;
      effectiveModel?: string;
      modelFallback?: boolean;
      reasoningEffort?: string;
      quotaPool: string;
      billingMode: RunBillingMode;
      dispatchReason: RunDispatchReason;
      handoffMode: RunHandoffMode;
      workerMode?: RunWorkerMode;
      protocolSetupMs?: number;
      parentRunId?: string;
      resumedSessionId?: string;
      structuredJson: boolean;
    }
  | {
      seq: number;
      ts: number;
      type: "handoff.snapshot";
      handoffMode: RunHandoffMode;
      contextPath: string;
      handoffTotalBytes: number;
      handoffBudgetBytes: number;
      handoffEstTokens: number;
      promptBytes: number;
      promptEstTokens: number;
      sections: HandoffSectionMetric[];
      truncatedSections: string[];
    }
  | {
      seq: number;
      ts: number;
      type: "turn.start";
      turnIndex: number;
    }
  | {
      seq: number;
      ts: number;
      type: "turn.end";
      turnIndex: number;
      durationMs?: number;
      contextTokens?: number;
      usage?: RunTokenUsage;
      costUsd?: number;
    }
  | {
      seq: number;
      ts: number;
      type: "thinking";
      turnIndex: number;
      text: string;
      durationMs?: number;
      truncated?: boolean;
    }
  | {
      seq: number;
      ts: number;
      type: "tool.start";
      turnIndex: number;
      callId: string;
      parentCallId?: string;
      toolName: string;
      category: RunToolCategory;
      summary: string;
      inputText?: string;
      inputTruncated?: boolean;
      filesTouched?: string[];
      mgsCommand?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "tool.progress";
      turnIndex: number;
      callId: string;
      outputDelta?: string;
      statusText?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "tool.end";
      turnIndex: number;
      callId: string;
      parentCallId?: string;
      toolName: string;
      category: RunToolCategory;
      summary: string;
      output?: string;
      outputBytes?: number;
      outputTruncated?: boolean;
      isError?: boolean;
      exitCode?: number | null;
      durationMs?: number;
      filesTouched?: string[];
      mgsCommand?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "context.compaction";
      turnIndex: number;
      mode: "explicit" | "inferred";
      beforeTokens?: number;
      afterTokens?: number;
      reclaimedTokens?: number;
      summary?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "assistant.message";
      turnIndex: number;
      text: string;
      phase?: AssistantMessagePhase;
      truncated?: boolean;
    }
  | {
      seq: number;
      ts: number;
      type: "user.steer";
      steerId: string;
      text: string;
      mode: Exclude<SteerMode, "none">;
      turnIndex: number;
    }
  | {
      seq: number;
      ts: number;
      type: "approval.requested";
      approvalId: string;
      kind: ApprovalKind;
      riskLevel: ApprovalRiskLevel;
      toolName: string;
      summary: string;
      ruleKey: string;
      reason: string;
      command?: string;
      paths?: string[];
    }
  | {
      seq: number;
      ts: number;
      type: "approval.resolved";
      approvalId: string;
      resolution: ApprovalResolutionStatus;
      source: "policy_l2" | "human" | "run_cleanup";
      decision?: ApprovalDecision;
      ruleKey?: string;
      reason?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "raw.line";
      stream: "stdout" | "stderr" | "system";
      text: string;
    }
  | {
      seq: number;
      ts: number;
      type: "run.error";
      message: string;
      code?: string;
    }
  | {
      seq: number;
      ts: number;
      type: "trace.truncated";
      maxBytes: number;
    }
  | {
      seq: number;
      ts: number;
      type: "run.end";
      status: "succeeded" | "failed" | "cancelled";
      exitCode: number | null;
      durationMs: number;
      llmDurationMs?: number;
      toolDurationMs?: number;
      ttftMs?: number;
      turnsCount?: number;
      toolCallsCount?: number;
      toolErrorCount?: number;
      compactionCount?: number;
      peakContextTokens?: number;
      contextWindow?: number;
      usage?: RunTokenUsage;
      cost?: RunCostSummary;
      codeChanged?: boolean;
      errorSummary?: string;
    };

export const RUN_FAILURE_CATEGORIES = [
  "rate_limit",
  "quota_exhausted",
  "hub_interrupted",
  "timeout",
  "context_overflow",
  "infra_error",
  "execution_error",
] as const;
export type RunFailureCategory = (typeof RUN_FAILURE_CATEGORIES)[number];

export interface AgentRunRecord {
  /** Only slash reviews with a verifiable working tree and baseline can be retried. */
  reviewInput?: {
    sourceMessageId: string;
    codeTreeHash: string;
    baselineHead: string;
    baseBranchHead: string;
    nativeReadOnly: boolean;
    snapshot?: {
      runId: string;
      commit: string;
      manifestHash: string;
      requirements: string;
      scope: string;
      coverage: "full" | "partial";
    };
  };
  reviewRetry?: { retryOfRunId: string; idempotencyKey: string; requestHash: string };
  id: string;
  taskId: string;
  action: AgentAction;
  harness: string;
  model: string;
  effectiveModel?: string;
  modelFallback?: boolean;
  reasoningEffort?: string;
  nativeSessionId?: string;
  hubPid?: number;
  childPid?: number;
  /** Spawn-time OS process start identity (`linux:<starttime>` or `lstart:...`) used to prevent PID-reuse kills. */
  childIdentity?: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  durationMs: number;
  rateLimited?: boolean;
  handshakeFailed?: boolean;
  failureCategory?: RunFailureCategory;
  errorSummary?: string;
  logPath: string;
  quotaPool?: string;
  billingMode?: RunBillingMode;
  dispatchReason?: RunDispatchReason;
  handoffMode?: RunHandoffMode;
  parentRunId?: string;
  usage?: RunTokenUsage;
  usageSource?: "reported" | "estimated";
  cost?: RunCostSummary;
  turnsCount?: number;
  toolCallsCount?: number;
  toolErrorCount?: number;
  compactionCount?: number;
  peakContextTokens?: number;
  contextWindow?: number;
  llmDurationMs?: number;
  toolDurationMs?: number;
  ttftMs?: number;
  codeChanged?: boolean;
  wipCommitHash?: string;
  tracePath?: string;
  contextPath?: string;
  traceTruncated?: boolean;
  rewound?: boolean;
  healthWarnings?: string[];
}

export interface ProviderSessionCursor {
  harness: string;
  model: string;
  sessionId: string;
  lastSyncedMessageId?: string;
  lastSyncedRunId?: string;
  lastSyncedAt: number;
  lastDispatchId: string;
  dispatchSeq?: number;
  healthy: boolean;
  /** SHA-256 of plan.md at last sync (null when absent); avoids re-injecting unchanged plans on native_resume. */
  lastSyncedPlanHash?: string | null;
  /** Worktree content fingerprint after last sync/WIP commit; detects external edits between turns. */
  lastSyncedCodeTreeHash?: string | null;
  /** Git HEAD commit OID after last sync/WIP commit; enables exact `git diff --name-status` of external changes. */
  lastSyncedHead?: string | null;
  /** Base branch tip commit OID last announced to this session; suppresses repeat upstream-drift notices on native_resume. */
  lastSyncedBaseBranchHead?: string | null;
  /** Interaction mode of the last synced run; emits mode-switch notice only on actual auto <-> plan transitions. */
  lastSyncedMode?: "auto" | "plan";
  /** Effective output language of the last synced run; emits a language reminder on native_resume when changed. */
  lastSyncedOutputLanguage?: OutputLanguage;
  /** Stable fingerprint of mounted MCP servers at last sync (null/"" when none); announces MCP changes on native_resume. */
  lastSyncedMcpSignature?: string | null;
  /** Execution environment fingerprint. A legacy cursor without proof requires a fresh handoff. */
  reuseKey?: string;
}
