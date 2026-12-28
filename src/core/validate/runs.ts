import { MangosteenError } from "../errors.ts";
import {
  AGENT_ACTIONS,
  RUN_FAILURE_CATEGORIES,
  type AgentAction,
  type AgentRunRecord,
  type ProviderSessionCursor,
  type RunBillingMode,
  type RunCostSource,
  type RunCostSummary,
  type RunDispatchReason,
  type RunFailureCategory,
  type RunHandoffMode,
  type RunTokenUsage,
} from "../types/runs.ts";
import { GIT_REF_RE } from "./git.ts";
import { assertSafeExtensionKeys, isRecord, isSafeInt, isSafeText, SHA256_RE, TASK_ID_RE, TOKEN_ID_RE } from "./primitives.ts";

export const RUN_HANDOFF_MODES: readonly RunHandoffMode[] = ["first_run", "native_resume", "fresh_handoff"];

const RUN_BILLING_MODES: readonly RunBillingMode[] = ["subscription", "api", "free"];

const RUN_COST_SOURCES: readonly RunCostSource[] = ["reported", "estimated", "free", "unknown"];

const RUN_DISPATCH_REASONS: readonly RunDispatchReason[] = [
  "user",
  "queued_turn",
  "slash_plan",
  "slash_review",
  "slash_ask",
  "auto_heal",
  "auto_review",
  "auto_fallback",
  "session_affinity",
  "sota_escalate",
  "delivery_suggest",
];

export function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function validateRunTokenUsage(raw: unknown): RunTokenUsage {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "agentRun.usage 必须是对象");
  assertSafeExtensionKeys(raw, "agentRun.usage");
  if (
    !isSafeInt(raw.inputTokens, 0) ||
    !isSafeInt(raw.uncachedInputTokens, 0) ||
    !isSafeInt(raw.cacheReadTokens, 0) ||
    !isSafeInt(raw.cacheWriteTokens, 0) ||
    !isSafeInt(raw.outputTokens, 0) ||
    !isSafeInt(raw.reasoningTokens, 0) ||
    !isSafeInt(raw.totalTokens, 0)
  ) {
    throw new MangosteenError("corrupt_record", "agentRun.usage 数值损坏");
  }
  return raw as unknown as RunTokenUsage;
}

function validateRunCostSummary(raw: unknown): RunCostSummary {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "agentRun.cost 必须是对象");
  assertSafeExtensionKeys(raw, "agentRun.cost");
  if (
    !isFiniteNonNeg(raw.apiCostUsd) ||
    !isFiniteNonNeg(raw.equivalentCostUsd) ||
    !RUN_BILLING_MODES.includes(raw.billingMode as RunBillingMode) ||
    !RUN_COST_SOURCES.includes(raw.costSource as RunCostSource) ||
    !isSafeText(raw.quotaPool, 128) ||
    raw.currency !== "USD"
  ) {
    throw new MangosteenError("corrupt_record", "agentRun.cost 数值或枚举损坏");
  }
  return raw as unknown as RunCostSummary;
}

export function validateAgentRunRecord(raw: unknown): AgentRunRecord {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "agentRun 记录必须是对象");
  assertSafeExtensionKeys(raw, "agentRun");
  const input = raw.reviewInput;
  const retry = raw.reviewRetry;
  if (input !== undefined) {
    if (
      raw.action !== "review" ||
      !isRecord(input) ||
      typeof input.sourceMessageId !== "string" ||
      !TOKEN_ID_RE.test(input.sourceMessageId) ||
      typeof input.codeTreeHash !== "string" ||
      !SHA256_RE.test(input.codeTreeHash) ||
      typeof input.baselineHead !== "string" ||
      !GIT_REF_RE.test(input.baselineHead) ||
      typeof input.baseBranchHead !== "string" ||
      !GIT_REF_RE.test(input.baseBranchHead) ||
      typeof input.nativeReadOnly !== "boolean" ||
      (input.snapshot !== undefined &&
        (!isRecord(input.snapshot) ||
          typeof input.snapshot.runId !== "string" ||
          !TOKEN_ID_RE.test(input.snapshot.runId) ||
          typeof input.snapshot.commit !== "string" ||
          !GIT_REF_RE.test(input.snapshot.commit) ||
          ![input.snapshot.requirements, input.snapshot.scope, input.snapshot.manifestHash].every(
            (v) => typeof v === "string" && SHA256_RE.test(v),
          ) ||
          !["full", "partial"].includes(String(input.snapshot.coverage))))
    ) {
      throw new MangosteenError("corrupt_record", "审查输入记录损坏");
    }
    assertSafeExtensionKeys(input, "agentRun.reviewInput");
    if (input.snapshot !== undefined && isRecord(input.snapshot)) {
      assertSafeExtensionKeys(input.snapshot, "agentRun.reviewInput.snapshot");
    }
  }
  if (retry !== undefined) {
    if (
      !input ||
      !isRecord(retry) ||
      typeof retry.retryOfRunId !== "string" ||
      !TOKEN_ID_RE.test(retry.retryOfRunId) ||
      typeof retry.idempotencyKey !== "string" ||
      !TOKEN_ID_RE.test(retry.idempotencyKey) ||
      typeof retry.requestHash !== "string" ||
      !SHA256_RE.test(retry.requestHash)
    ) {
      throw new MangosteenError("corrupt_record", "审查重试记录损坏");
    }
    assertSafeExtensionKeys(retry, "agentRun.reviewRetry");
  }
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    typeof raw.taskId !== "string" ||
    !TASK_ID_RE.test(raw.taskId) ||
    !AGENT_ACTIONS.includes(raw.action as AgentAction) ||
    !isSafeText(raw.harness, 64) ||
    !isSafeText(raw.model, 200) ||
    (raw.effectiveModel !== undefined && !isSafeText(raw.effectiveModel, 200)) ||
    (raw.modelFallback !== undefined && typeof raw.modelFallback !== "boolean") ||
    (raw.hubPid !== undefined && !isSafeInt(raw.hubPid, 1)) ||
    (raw.childPid !== undefined && !isSafeInt(raw.childPid, 1)) ||
    (raw.childIdentity !== undefined && !isSafeText(raw.childIdentity, 128)) ||
    !["running", "succeeded", "failed", "cancelled"].includes(String(raw.status)) ||
    !isSafeInt(raw.startedAt, 0) ||
    (raw.endedAt !== null && !isSafeInt(raw.endedAt, 0)) ||
    (raw.exitCode !== null && !Number.isSafeInteger(raw.exitCode)) ||
    !isSafeInt(raw.durationMs, 0) ||
    (raw.failureCategory !== undefined &&
      !(RUN_FAILURE_CATEGORIES as readonly string[]).includes(String(raw.failureCategory))) ||
    (raw.handshakeFailed !== undefined && typeof raw.handshakeFailed !== "boolean") ||
    typeof raw.logPath !== "string" ||
    (raw.quotaPool !== undefined && !isSafeText(raw.quotaPool, 128)) ||
    (raw.billingMode !== undefined && !RUN_BILLING_MODES.includes(raw.billingMode as RunBillingMode)) ||
    (raw.dispatchReason !== undefined && !RUN_DISPATCH_REASONS.includes(raw.dispatchReason as RunDispatchReason)) ||
    (raw.handoffMode !== undefined && !RUN_HANDOFF_MODES.includes(raw.handoffMode as RunHandoffMode)) ||
    (raw.parentRunId !== undefined && (typeof raw.parentRunId !== "string" || !TOKEN_ID_RE.test(raw.parentRunId))) ||
    (raw.usageSource !== undefined && raw.usageSource !== "reported" && raw.usageSource !== "estimated") ||
    (raw.turnsCount !== undefined && !isSafeInt(raw.turnsCount, 0)) ||
    (raw.toolCallsCount !== undefined && !isSafeInt(raw.toolCallsCount, 0)) ||
    (raw.toolErrorCount !== undefined && !isSafeInt(raw.toolErrorCount, 0)) ||
    (raw.compactionCount !== undefined && !isSafeInt(raw.compactionCount, 0)) ||
    (raw.peakContextTokens !== undefined && !isSafeInt(raw.peakContextTokens, 0)) ||
    (raw.contextWindow !== undefined && !isSafeInt(raw.contextWindow, 0)) ||
    (raw.llmDurationMs !== undefined && !isSafeInt(raw.llmDurationMs, 0)) ||
    (raw.toolDurationMs !== undefined && !isSafeInt(raw.toolDurationMs, 0)) ||
    (raw.ttftMs !== undefined && !isSafeInt(raw.ttftMs, 0)) ||
    (raw.codeChanged !== undefined && typeof raw.codeChanged !== "boolean") ||
    (raw.wipCommitHash !== undefined && (typeof raw.wipCommitHash !== "string" || !GIT_REF_RE.test(raw.wipCommitHash))) ||
    (raw.tracePath !== undefined && !isSafeText(raw.tracePath, 260, true)) ||
    (raw.contextPath !== undefined && !isSafeText(raw.contextPath, 260, true)) ||
    (raw.traceTruncated !== undefined && typeof raw.traceTruncated !== "boolean") ||
    (raw.rewound !== undefined && typeof raw.rewound !== "boolean") ||
    (raw.healthWarnings !== undefined &&
      (!Array.isArray(raw.healthWarnings) ||
        raw.healthWarnings.length > 20 ||
        raw.healthWarnings.some((w) => !isSafeText(w, 300))))
  ) {
    throw new MangosteenError("corrupt_record", "agentRun 记录损坏");
  }
  if (raw.usage !== undefined) validateRunTokenUsage(raw.usage);
  if (raw.cost !== undefined) validateRunCostSummary(raw.cost);
  return raw as unknown as AgentRunRecord;
}

export function validateProviderSessions(raw: unknown): Record<string, ProviderSessionCursor> {
  if (!isRecord(raw)) {
    throw new MangosteenError("corrupt_record", "providerSessions 必须是对象");
  }
  assertSafeExtensionKeys(raw, "providerSessions", "corrupt_record", 260);
  const out: Record<string, ProviderSessionCursor> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) {
      throw new MangosteenError("corrupt_record", `providerSessions[${key}] 必须是对象`);
    }
    assertSafeExtensionKeys(entry, `providerSessions[${key}]`);
    if (
      !isSafeText(entry.harness, 64) ||
      !isSafeText(entry.model, 200) ||
      !isSafeText(entry.sessionId, 256) ||
      !isSafeInt(entry.lastSyncedAt, 0) ||
      !isSafeText(entry.lastDispatchId, 128) ||
      (entry.dispatchSeq !== undefined && !isSafeInt(entry.dispatchSeq, 0)) ||
      typeof entry.healthy !== "boolean" ||
      (entry.lastSyncedPlanHash !== undefined &&
        entry.lastSyncedPlanHash !== null &&
        !isSafeText(entry.lastSyncedPlanHash, 128)) ||
      (entry.lastSyncedCodeTreeHash !== undefined &&
        entry.lastSyncedCodeTreeHash !== null &&
        !isSafeText(entry.lastSyncedCodeTreeHash, 128)) ||
      (entry.lastSyncedHead !== undefined &&
        entry.lastSyncedHead !== null &&
        !isSafeText(entry.lastSyncedHead, 128)) ||
      (entry.lastSyncedBaseBranchHead !== undefined &&
        entry.lastSyncedBaseBranchHead !== null &&
        !isSafeText(entry.lastSyncedBaseBranchHead, 128)) ||
      (entry.lastSyncedMode !== undefined &&
        entry.lastSyncedMode !== "auto" &&
        entry.lastSyncedMode !== "plan") ||
      (entry.lastSyncedOutputLanguage !== undefined &&
        entry.lastSyncedOutputLanguage !== "zh-CN" &&
        entry.lastSyncedOutputLanguage !== "en" &&
        entry.lastSyncedOutputLanguage !== "auto") ||
      (entry.reuseKey !== undefined && (typeof entry.reuseKey !== "string" || !/^[a-f0-9]{64}$/.test(entry.reuseKey))) ||
      (entry.lastSyncedMcpSignature !== undefined &&
        entry.lastSyncedMcpSignature !== null &&
        !isSafeText(entry.lastSyncedMcpSignature, 128))
    ) {
      throw new MangosteenError("corrupt_record", `providerSessions[${key}] 字段损坏`);
    }
    out[key] = entry as unknown as ProviderSessionCursor;
  }
  return out;
}
