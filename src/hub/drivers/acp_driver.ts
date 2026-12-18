import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  formatElicitationAnswerPrompt,
  formatElicitationAnswerSummary,
  parseRecommendedLabel,
} from "../../core/elicitation.ts";
import { MangosteenError } from "../../core/errors.ts";
import {
  MAX_ATTACHMENT_BYTES,
  REASONING_EFFORTS,
  type ApprovalKind,
  type ElicitationField,
  type ElicitationOption,
  type ElicitationResponsePayload,
  type ReasoningEffort,
  type RunTokenUsage,
} from "../../core/types.ts";
import { createReplySegmentTracker } from "../../core/reply_segments.ts";
import { sanitizeOutput } from "../../core/validate.ts";
import {
  parseCustomAcpModelId,
  readAcpConfigFile,
  type CustomAcpAgentConfig,
} from "../acp_config.ts";
import type { RunApprovalHandler } from "../approval_policy.ts";
import type { ElicitationRequestInput, ElicitationResolveSource } from "../elicitation_broker.ts";
import { buildHarnessIsolationArgs } from "../harness_cmd.ts";
import type { CapturedGeneratedMedia } from "../media_ingest.ts";
import {
  classifyToolName,
  extractTouchedFiles,
  extractMgsCommand,
  formatToolInputBounded,
  formatToolOutputBounded,
  formatTraceTextBounded,
  summarizeToolInput,
  toSafeCount,
  type PartialTraceEvent,
} from "../stream_adapters.ts";
import type { DiscoveredModel } from "../types.ts";
import { rpcEligible } from "./eligibility.ts";
import type { AcpHarnessProfile } from "./acp_profiles.ts";
import type {
  DriverAttachOptions,
  DriverCapabilities,
  DriverInputAttachment,
  HarnessRunDriver,
  RunDriverSession,
  RunPermissionPolicy,
  SteerResult,
} from "./types.ts";

export interface AcpSessionOptions {
  cwd: string;
  prompt: string;
  fallbackFreshPrompt?: string;
  inputAttachments?: DriverInputAttachment[];
  fallbackInputAttachments?: DriverInputAttachment[];
  extraDirs?: string[];
  model?: string;
  reasoningEffort?: ReasoningEffort;
  resumedSessionId?: string;
  permissionPolicy: RunPermissionPolicy;
  osSandboxActive?: boolean;
  modelInfo?: DiscoveredModel;
  onActivity?: () => void;
  onSessionId?: (sessionId: string) => void;
  onEffectiveModel?: (update: { model?: string; fallback?: boolean }) => void;
  onDelta?: (channel: "text" | "thinking", delta: string) => void;
  onTraceEvent?: (event: PartialTraceEvent) => void;
  onContextUsage?: (update: { contextTokens?: number; usage?: RunTokenUsage }) => void;
  onUsage?: (usage: RunTokenUsage, turnsCount?: number) => void;
  onReplyText?: (text: string) => void;
  onGeneratedMedia?: (media: CapturedGeneratedMedia) => void;
  onDisplayText?: (text: string) => void;
  onWarning?: (line: string) => void;
  onApprovalRequest: RunApprovalHandler;
  onElicitationRequest?: (req: ElicitationRequestInput) => Promise<ElicitationResponsePayload>;
  onCancelElicitation?: (
    elicitationId: string,
    source?: Exclude<ElicitationResolveSource, "human">,
  ) => void;
}

export interface AcpHandle {
  done: Promise<{ exitCode: number; sessionId?: string; errorMessage?: string; handshakeFailed?: boolean; resumed?: boolean }>;
  cancel: () => void;
  steer: (input: { text: string; steerId: string }) => Promise<SteerResult>;
}

interface PendingRpc {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

interface ActiveToolState {
  callId: string;
  toolName: string;
  rawName?: string;
  category: ReturnType<typeof classifyToolName>;
  summary: string;
  startedAt: number;
  files: string[];
  rawInput?: unknown;
  command?: string;
  mgsCommand?: string;
  ended: boolean;
  answeredSynthetically?: boolean;
  syntheticAnswerSummary?: string;
}

const AGY_ASK_QUESTION_DEBOUNCE_MS = 200;
const AGY_ASK_QUESTION_NAME_RE = /^(?:run\s+)?ask_question$/i;

function isAgyAskQuestionTool(rawName: string | undefined, title: string): boolean {
  const n = (rawName ?? "").trim();
  const t = title.trim();
  return AGY_ASK_QUESTION_NAME_RE.test(n) || AGY_ASK_QUESTION_NAME_RE.test(t);
}

/**
 * 将 AGY `ask_question` 工具入参（`{ questions: [{ question, options, is_multi_select }] }`）
 * 解析为标准 `ElicitationField[]`，自动提取 `(Recommended)` 推荐标记并附带内联自定义回答字段。
 */
export function parseAgyAskQuestionFields(rawInput: unknown): ElicitationField[] | null {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const rec = rawInput as Record<string, unknown>;
  let rawQuestions = rec.questions;
  if (typeof rawQuestions === "string") {
    try {
      rawQuestions = JSON.parse(rawQuestions);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;

  const fields: ElicitationField[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const item = rawQuestions[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const qRec = item as Record<string, unknown>;
    const questionText = typeof qRec.question === "string" ? qRec.question.trim() : "";
    if (!questionText) continue;
    const header = typeof qRec.header === "string" && qRec.header.trim() ? qRec.header.trim() : undefined;
    const isMulti = qRec.is_multi_select === true || qRec.isMultiSelect === true;
    const key = `q_${fields.length + 1}`;
    const customFieldKey = `${key}_custom`;
    const rawOpts = Array.isArray(qRec.options) ? qRec.options : [];
    const options: ElicitationOption[] = [];
    for (const rawOpt of rawOpts) {
      if (typeof rawOpt === "string" && rawOpt.trim()) {
        const parsed = parseRecommendedLabel(rawOpt);
        options.push({
          value: rawOpt,
          label: parsed.label || rawOpt.trim(),
          ...(parsed.recommended ? { recommended: true } : {}),
        });
      } else if (rawOpt && typeof rawOpt === "object" && !Array.isArray(rawOpt)) {
        const oRec = rawOpt as Record<string, unknown>;
        const rawVal =
          typeof oRec.value === "string"
            ? oRec.value
            : typeof oRec.label === "string"
              ? oRec.label
              : "";
        if (!rawVal.trim()) continue;
        const rawLabel = typeof oRec.label === "string" && oRec.label.trim() ? oRec.label.trim() : rawVal;
        const parsed = parseRecommendedLabel(rawLabel);
        const description =
          typeof oRec.description === "string" && oRec.description.trim() ? oRec.description.trim() : undefined;
        options.push({
          value: rawVal,
          label: parsed.label || rawVal.trim(),
          ...(description ? { description } : {}),
          ...(parsed.recommended ? { recommended: true } : {}),
        });
      }
    }

    if (options.length > 0) {
      fields.push({
        key,
        kind: isMulti ? "multi_select" : "single_select",
        ...(header ? { header } : {}),
        title: questionText,
        required: true,
        options,
        customFieldKey,
        customPlaceholder: "输入其他自定义回答…",
        customReplacesSelection: true,
      });
    } else {
      fields.push({
        key,
        kind: "text",
        ...(header ? { header } : {}),
        title: questionText,
        required: true,
      });
    }
  }

  return fields.length > 0 ? fields : null;
}

type ToolPermissionClass = "write" | "execute" | "other";

const WRITE_TITLE_RE = /^(?:write|edit|patch|apply_patch|multiedit|delete|rm|mv|move|notebookedit)\b/;
const EXECUTE_TITLE_RE = /^(?:bash|shell|exec|execute|run|terminal|command)\b/;

function classifyPermission(toolKind: string, title: string): ToolPermissionClass {
  const k = toolKind.trim().toLowerCase();
  if (k === "edit" || k === "delete" || k === "write" || k === "move") return "write";
  if (k === "execute") return "execute";
  const t = title.trim().toLowerCase();
  if (WRITE_TITLE_RE.test(t)) return "write";
  if (EXECUTE_TITLE_RE.test(t)) return "execute";
  return "other";
}

function extractCommandFromRawInput(rawInput: unknown): string | undefined {
  if (!rawInput) return undefined;
  if (typeof rawInput === "string" && rawInput.trim()) return rawInput.trim();
  if (typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    for (const key of ["command", "cmd", "CommandLine", "script"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) return val.trim();
      if (Array.isArray(val) && val.every((v) => typeof v === "string")) {
        const joined = val.join(" ").trim();
        if (joined) return joined;
      }
    }
  }
  return undefined;
}

function toApprovalKind(permClass: ToolPermissionClass): ApprovalKind {
  if (permClass === "write") return "file_write";
  if (permClass === "execute") return "command";
  return "other";
}

/**
 * 从 Agent 宣告的会话模式中选择当前操作支持的第一个候选。
 * 写入运行优先匹配 Qoder `yolo`、OpenCode `build` 或 AGY `accept-edits`
 * （AGY 的 `accept-edits` 自动批准工作区内编辑，Shell 命令仍走 `session/request_permission` 守住审批策略）。
 */
export function resolveAcpNativeModeCandidates(
  policy: RunPermissionPolicy,
  osSandboxActive: boolean,
): string[] {
  if (policy === "active_review") return osSandboxActive ? ["plan", "yolo", "dontAsk"] : ["plan", "dontAsk"];
  return ["yolo", "build", "accept-edits"];
}

function extractAcpContentText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((item) => extractAcpContentText(item)).filter(Boolean).join("\n");
  }
  if (typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") return rec.text;
    if (rec.type === "content" && rec.content) return extractAcpContentText(rec.content);
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.newText === "string") return rec.newText;
  }
  return "";
}

function extractAcpContentImages(content: unknown): Array<{ base64Data: string; mimeType?: string }> {
  if (!content || typeof content !== "object") return [];
  if (Array.isArray(content)) {
    return content.flatMap((item) => extractAcpContentImages(item));
  }
  const rec = content as Record<string, unknown>;
  if (rec.type === "image" && typeof rec.data === "string" && rec.data.trim()) {
    return [
      {
        base64Data: rec.data.trim(),
        ...(typeof rec.mimeType === "string" && rec.mimeType.trim() ? { mimeType: rec.mimeType.trim() } : {}),
      },
    ];
  }
  if (rec.type === "content" && rec.content) {
    return extractAcpContentImages(rec.content);
  }
  return [];
}

function parseAcpCommandExitCode(rawOutput: unknown): number | undefined {
  let text = "";
  if (typeof rawOutput === "string") {
    text = rawOutput;
  } else if (rawOutput && typeof rawOutput === "object" && !Array.isArray(rawOutput)) {
    const rec = rawOutput as Record<string, unknown>;
    if (typeof rec.exitCode === "number" && Number.isFinite(rec.exitCode)) return Math.floor(rec.exitCode);
    if (typeof rec.exit_code === "number" && Number.isFinite(rec.exit_code)) return Math.floor(rec.exit_code);
    if (typeof rec.output === "string") text = rec.output;
    else if (typeof rec.content === "string") text = rec.content;
  }
  if (!text) return undefined;
  const head = text.slice(0, 320);
  const match = /(?:^|\r?\n)Command exited with code (\d+)\.(?:\r?\n|$)/.exec(head);
  if (!match?.[1]) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function extractExistingDirs(dirs?: readonly string[]): string[] {
  const out: string[] = [];
  for (const dir of Array.from(new Set(dirs ?? []))) {
    if (!dir) continue;
    try {
      if (fs.existsSync(dir)) out.push(dir);
    } catch {
      // Ignore inaccessible dir.
    }
  }
  return out;
}

function buildAcpPromptBlocks(
  text: string,
  attachments: readonly DriverInputAttachment[] | undefined,
  supportsImage: boolean,
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [{ type: "text", text }];
  if (!supportsImage || !attachments || attachments.length === 0) return blocks;
  for (const att of attachments) {
    if (!att.mimeType.startsWith("image/") || !att.path) continue;
    try {
      const stat = fs.statSync(att.path);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ATTACHMENT_BYTES) continue;
      const base64 = fs.readFileSync(att.path).toString("base64");
      if (!base64) continue;
      blocks.push({
        type: "image",
        mimeType: att.mimeType,
        data: base64,
      });
    } catch {
      // Fall back gracefully to path references already injected in the text prompt.
    }
  }
  return blocks;
}

function pickNearestEffortOption(desired: string, allowedValues: readonly string[]): string | undefined {
  if (allowedValues.length === 0 || allowedValues.includes(desired)) return desired;
  const desiredIdx = REASONING_EFFORTS.indexOf(desired as ReasoningEffort);
  if (desiredIdx < 0) return undefined;
  let best: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const candidate of allowedValues) {
    const idx = REASONING_EFFORTS.indexOf(candidate as ReasoningEffort);
    if (idx < 0) continue;
    const dist = Math.abs(idx - desiredIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

function extractLocations(locations: unknown): string[] {
  if (!Array.isArray(locations)) return [];
  const out: string[] = [];
  for (const loc of locations) {
    if (!loc || typeof loc !== "object") continue;
    const rec = loc as Record<string, unknown>;
    if (typeof rec.path === "string" && rec.path.trim()) out.push(rec.path.trim());
    else if (typeof rec.uri === "string" && rec.uri.trim()) out.push(rec.uri.trim());
  }
  return out;
}

export function normalizeAcpUsage(raw: Record<string, unknown>): RunTokenUsage | undefined {
  // ACP 契约：inputTokens 是输入总量，cachedRead/Write 为其子集，不能重复相加。
  const inputTokens = toSafeCount(raw.inputTokens ?? raw.input_tokens);
  const cacheRead = toSafeCount(
    raw.cachedReadTokens ?? raw.cached_read_tokens ?? raw.cacheReadTokens ?? raw.cache_read_input_tokens,
  );
  const cacheWrite = toSafeCount(
    raw.cachedWriteTokens ?? raw.cached_write_tokens ?? raw.cacheWriteTokens ?? raw.cache_write_input_tokens,
  );
  const rawOutput = toSafeCount(raw.outputTokens ?? raw.output_tokens);
  const reasoning = toSafeCount(
    raw.thoughtTokens ?? raw.thought_tokens ?? raw.reasoningTokens ?? raw.reasoning_tokens,
  );
  const reportedTotal = toSafeCount(raw.totalTokens ?? raw.total_tokens);
  // AGY/Gemini ACP 返回的 outputTokens 已包含 thoughtTokens（totalTokens === inputTokens + outputTokens），
  // 需拆出净输出 token，避免总 token 与费用双倍累加。
  const thoughtIncludedInOutput =
    reasoning > 0 && reportedTotal > 0 && reportedTotal === inputTokens + rawOutput && reasoning <= rawOutput;
  const output = thoughtIncludedInOutput ? Math.max(0, rawOutput - reasoning) : rawOutput;
  const uncachedInputTokens = Math.max(0, inputTokens - cacheRead - cacheWrite);
  const totalTokens = Math.max(reportedTotal, inputTokens + output + reasoning);
  if (totalTokens === 0 && inputTokens === 0 && output === 0) return undefined;
  return {
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
    totalTokens,
  };
}

function addAcpUsage(acc: RunTokenUsage | undefined, next: RunTokenUsage | undefined): RunTokenUsage | undefined {
  if (!next) return acc;
  if (!acc) return { ...next };
  const inputTokens = acc.inputTokens + next.inputTokens;
  const uncachedInputTokens = acc.uncachedInputTokens + next.uncachedInputTokens;
  const cacheReadTokens = acc.cacheReadTokens + next.cacheReadTokens;
  const cacheWriteTokens = acc.cacheWriteTokens + next.cacheWriteTokens;
  const outputTokens = acc.outputTokens + next.outputTokens;
  const reasoningTokens = acc.reasoningTokens + next.reasoningTokens;
  const totalTokens = Math.max(acc.totalTokens + next.totalTokens, inputTokens + outputTokens + reasoningTokens);
  return {
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

function isSteerCancelError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rpcCode = (err as { rpcCode?: unknown }).rpcCode;
  if (rpcCode === -32800) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /cancel|abort|interrupt|-32800/i.test(msg);
}

/**
 * 通用 ACP JSON-RPC 2.0 引擎：按 harness profile 驱动会话，
 * 实时发出 token 级文本/思考增量与结构化工具/回合追踪事件。
 */
export function driveAcpProcess(
  child: ChildProcess,
  options: AcpSessionOptions,
  profile: AcpHarnessProfile,
): AcpHandle {
  let nextId = 1;
  let sessionId: string | undefined;
  let closed = false;
  let cancelled = false;
  let promptDispatched = false;
  let runFinished = false;
  let promptActive = false;
  let steerCancelInFlight = false;
  let turnIndex = 0;
  let turnOpen = false;
  let lineBuf = "";
  let thinkingBuf = "";
  let textBuf = "";
  let latestContextTokens: number | undefined;
  let roundUsage: RunTokenUsage | undefined;
  let accumulatedUsage: RunTokenUsage | undefined;
  let lastInterruptedReply = "";
  let currentConfigOptions: Array<Record<string, unknown>> = [];
  let childExited = false;
  let resolveChildExit!: () => void;
  const childExitPromise = new Promise<void>((resolve) => {
    resolveChildExit = resolve;
  });
  const completedRoundReplies: string[] = [];
  const replyTracker = createReplySegmentTracker();
  const pendingSteers: Array<{ steerId: string; text: string }> = [];
  const pending = new Map<number, PendingRpc>();
  const activeTools = new Map<string, ActiveToolState>();
  const emittedImageDigests = new Set<string>();
  interface SyntheticTimerEntry {
    timer: ReturnType<typeof setTimeout>;
    message: string;
    fieldTitles: string[];
  }
  interface ActiveSyntheticQuestionState {
    callId: string;
    message: string;
    fieldTitles: string[];
    elicitationId?: string;
    invalidated: boolean;
    invalidateReason?: "server_resolved" | "superseded_by_steer" | "run_cleanup";
  }
  const syntheticTimers = new Map<string, SyntheticTimerEntry>();
  const triggeredSyntheticCallIds = new Set<string>();
  const nativeElicitationCallIds = new Set<string>();
  const activeSyntheticQuestions = new Map<string, ActiveSyntheticQuestionState>();

  const clearSyntheticTimers = (targetCallId?: string) => {
    if (targetCallId) {
      const entry = syntheticTimers.get(targetCallId);
      if (entry) {
        clearTimeout(entry.timer);
        syntheticTimers.delete(targetCallId);
      }
      return;
    }
    for (const entry of syntheticTimers.values()) {
      clearTimeout(entry.timer);
    }
    syntheticTimers.clear();
  };

  const invalidateSyntheticQuestion = (
    callId: string,
    reason: "server_resolved" | "superseded_by_steer" | "run_cleanup",
  ) => {
    const state = activeSyntheticQuestions.get(callId);
    if (!state) return;
    state.invalidated = true;
    state.invalidateReason = reason;
    activeSyntheticQuestions.delete(callId);
    if (state.elicitationId) {
      options.onCancelElicitation?.(state.elicitationId, reason);
    }
  };

  const invalidateAllSyntheticQuestions = (
    reason: "server_resolved" | "superseded_by_steer" | "run_cleanup",
  ) => {
    for (const callId of [...activeSyntheticQuestions.keys()]) {
      invalidateSyntheticQuestion(callId, reason);
    }
  };

  const scheduleSyntheticAskQuestion = (callId: string, rawInput: unknown) => {
    if (
      closed ||
      cancelled ||
      runFinished ||
      steerCancelInFlight ||
      !options.onElicitationRequest ||
      nativeElicitationCallIds.has(callId) ||
      triggeredSyntheticCallIds.has(callId) ||
      syntheticTimers.has(callId)
    ) {
      return;
    }
    const fields = parseAgyAskQuestionFields(rawInput);
    if (!fields) return;
    const message =
      fields.length === 1 ? fields[0]!.title : `模型有 ${fields.length} 个问题需要你确认`;
    const fieldTitles = fields.map((f) => f.title.trim().toLowerCase()).filter(Boolean);

    const timer = setTimeout(() => {
      syntheticTimers.delete(callId);
      if (
        closed ||
        cancelled ||
        runFinished ||
        steerCancelInFlight ||
        nativeElicitationCallIds.has(callId) ||
        triggeredSyntheticCallIds.has(callId)
      ) {
        return;
      }
      const tool = activeTools.get(callId);
      if (tool?.ended) return;

      triggeredSyntheticCallIds.add(callId);
      const state: ActiveSyntheticQuestionState = {
        callId,
        message,
        fieldTitles,
        invalidated: false,
      };
      activeSyntheticQuestions.set(callId, state);
      flushBuffers();

      void options
        .onElicitationRequest!({
          toolCallId: callId,
          mode: "form",
          source: "acp_tool_question",
          message,
          fields,
          onCreated: (eid) => {
            state.elicitationId = eid;
            if (state.invalidated) {
              options.onCancelElicitation?.(eid, state.invalidateReason ?? "server_resolved");
            }
          },
        })
        .then((response) => {
          if (activeSyntheticQuestions.get(callId) === state) {
            activeSyntheticQuestions.delete(callId);
          }
          const currentTool = activeTools.get(callId);
          if (
            closed ||
            cancelled ||
            runFinished ||
            state.invalidated ||
            currentTool?.ended ||
            nativeElicitationCallIds.has(callId)
          ) {
            return;
          }

          const summary = formatElicitationAnswerSummary(fields, response);
          if (currentTool) {
            currentTool.answeredSynthetically = true;
            currentTool.syntheticAnswerSummary = summary;
          }
          const promptText = formatElicitationAnswerPrompt(fields, response);
          pendingSteers.push({ steerId: `elicitation-${callId}`, text: promptText });
          if (!steerCancelInFlight && promptActive && sessionId) {
            steerCancelInFlight = true;
            writeJsonLine({
              jsonrpc: "2.0",
              method: "session/cancel",
              params: { sessionId },
            });
          }
        })
        .catch(() => {
          if (activeSyntheticQuestions.get(callId) === state) {
            activeSyntheticQuestions.delete(callId);
          }
        });
    }, AGY_ASK_QUESTION_DEBOUNCE_MS);
    timer.unref?.();
    syntheticTimers.set(callId, { timer, message, fieldTitles });
  };

  const emitContentImages = (content: unknown) => {
    const images = extractAcpContentImages(content);
    for (const img of images) {
      const digest = createHash("sha256").update(img.base64Data).digest("hex");
      if (emittedImageDigests.has(digest)) continue;
      emittedImageDigests.add(digest);
      options.onGeneratedMedia?.({
        base64Data: img.base64Data,
        ...(img.mimeType ? { mimeType: img.mimeType } : {}),
        origin: "acp_content",
      });
    }
  };

  const updateConfigOptions = (raw: unknown) => {
    if (Array.isArray(raw)) {
      currentConfigOptions = raw.filter(
        (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object",
      );
    }
  };

  const ensureTurnStarted = () => {
    if (turnOpen) return;
    turnOpen = true;
    turnIndex += 1;
    options.onTraceEvent?.({ type: "turn.start", turnIndex });
  };

  const flushThinkingBuffer = () => {
    if (thinkingBuf.trim()) {
      ensureTurnStarted();
      const bounded = formatTraceTextBounded(thinkingBuf.trim());
      options.onTraceEvent?.({
        type: "thinking",
        turnIndex: Math.max(1, turnIndex),
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      options.onDisplayText?.(`💭 ${thinkingBuf.trim()}\n`);
    }
    thinkingBuf = "";
  };

  const flushBuffers = () => {
    flushThinkingBuffer();

    if (textBuf.trim()) {
      ensureTurnStarted();
      const clean = textBuf.trim();
      const bounded = formatTraceTextBounded(clean);
      options.onTraceEvent?.({
        type: "assistant.message",
        turnIndex: Math.max(1, turnIndex),
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      options.onDisplayText?.(`${clean}\n`);
      replyTracker.pushAssistantMessage(clean);
    }
    textBuf = "";
  };

  // Ignore async EPIPE/broken-pipe errors when writing to a concurrently exiting child stdin.
  child.stdin?.on("error", () => {});

  const writeJsonLine = (payload: Record<string, unknown>) => {
    if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore write failures if child exited concurrently.
    }
  };

  const sendRequest = <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> => {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      // 已关闭的传输必须立即失败，避免在进程退出后继续等待永不返回的响应。
      if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        reject(new Error(`${profile.logName} 传输已关闭`));
        return;
      }
      pending.set(id, {
        method,
        resolve: (res) => resolve(res as T),
        reject,
      });
      writeJsonLine({ jsonrpc: "2.0", id, method, params });
    });
  };

  const handlePermissionRequest = async (id: unknown, params: Record<string, unknown>) => {
    const toolCall = (params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<
      string,
      unknown
    >;
    const toolCallId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : "";
    const cachedTool = toolCallId ? activeTools.get(toolCallId) : undefined;
    const rawKind = typeof toolCall.kind === "string" ? toolCall.kind : "";
    const title =
      (typeof toolCall.title === "string" && toolCall.title.trim() ? toolCall.title.trim() : "") ||
      cachedTool?.toolName ||
      rawKind;
    const opts = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [];

    const kind = toApprovalKind(classifyPermission(rawKind, title));
    const rawInput = toolCall.rawInput !== undefined ? toolCall.rawInput : cachedTool?.rawInput;
    const command = kind === "command" ? extractCommandFromRawInput(rawInput) ?? cachedTool?.command : undefined;
    const allowed = options.onApprovalRequest({ protocol: "acp", kind, command });
    if (closed || cancelled) return;

    const optionKind = allowed ? "allow_once" : "reject_once";
    const selected = opts.find((o) => o?.kind === optionKind && typeof o.optionId === "string");
    const outcome = selected
      ? { outcome: "selected", optionId: selected.optionId }
      : { outcome: "cancelled" };
    writeJsonLine({ jsonrpc: "2.0", id, result: { outcome } });
  };

  const handleElicitationRequest = async (id: unknown, params: Record<string, unknown>) => {
    const mode = typeof params.mode === "string" ? params.mode : "";
    const message = typeof params.message === "string" ? params.message : "";
    const toolCallId = typeof params.toolCallId === "string" && params.toolCallId.trim() ? params.toolCallId.trim() : undefined;
    const requestedSchema =
      params.requestedSchema && typeof params.requestedSchema === "object" && !Array.isArray(params.requestedSchema)
        ? (params.requestedSchema as Record<string, unknown>)
        : null;

    if (mode !== "form" || !requestedSchema || !options.onElicitationRequest) {
      writeJsonLine({ jsonrpc: "2.0", id, result: { action: "cancel" } });
      return;
    }

    // 原生 ACP `elicitation/create` 优先级最高：精准取代匹配的 synthetic 计时器或已注册提问，
    // 保留其他无关工具调用的计时器与状态不受影响。
    if (toolCallId) {
      nativeElicitationCallIds.add(toolCallId);
      clearSyntheticTimers(toolCallId);
      invalidateSyntheticQuestion(toolCallId, "server_resolved");
    } else {
      const normalizedMsg = message.trim().toLowerCase();
      const candidateTitles = new Set<string>();
      const rawProps = requestedSchema.properties;
      if (rawProps && typeof rawProps === "object" && !Array.isArray(rawProps)) {
        for (const prop of Object.values(rawProps as Record<string, unknown>)) {
          if (prop && typeof prop === "object" && !Array.isArray(prop)) {
            const title = (prop as Record<string, unknown>).title;
            if (typeof title === "string" && title.trim()) {
              candidateTitles.add(title.trim().toLowerCase());
            }
          }
        }
      }
      const matchesMeta = (meta: { message: string; fieldTitles: string[] }) => {
        if (normalizedMsg && meta.message.trim().toLowerCase() === normalizedMsg) return true;
        return meta.fieldTitles.some((t) => candidateTitles.has(t) || (normalizedMsg && t === normalizedMsg));
      };
      const matchedIds = new Set<string>();
      for (const [cid, entry] of syntheticTimers.entries()) {
        if (matchesMeta(entry)) matchedIds.add(cid);
      }
      for (const [cid, state] of activeSyntheticQuestions.entries()) {
        if (matchesMeta(state)) matchedIds.add(cid);
      }
      // 若协议未携带 toolCallId 且文案未精确匹配，仅在当前恰好只有 1 个未结束的 synthetic 提问时取代它。
      if (matchedIds.size === 0) {
        const allIds = new Set<string>([...syntheticTimers.keys(), ...activeSyntheticQuestions.keys()]);
        if (allIds.size === 1) {
          for (const cid of allIds) matchedIds.add(cid);
        }
      }
      for (const cid of matchedIds) {
        nativeElicitationCallIds.add(cid);
        clearSyntheticTimers(cid);
        invalidateSyntheticQuestion(cid, "server_resolved");
      }
    }

    flushBuffers();
    let response: ElicitationResponsePayload;
    try {
      response = await options.onElicitationRequest({
        ...(toolCallId ? { toolCallId } : {}),
        mode: "form",
        source: "acp_elicitation",
        message,
        requestedSchema,
      });
    } catch {
      response = { action: "cancel" };
    }

    if (closed || cancelled) return;
    if (response.action === "accept") {
      writeJsonLine({
        jsonrpc: "2.0",
        id,
        result: { action: "accept", content: response.content ?? {} },
      });
    } else {
      writeJsonLine({
        jsonrpc: "2.0",
        id,
        result: { action: response.action },
      });
    }
  };

  const handleSessionUpdate = (params: Record<string, unknown>) => {
    const update = (params.update && typeof params.update === "object" ? params.update : null) as Record<
      string,
      unknown
    > | null;
    if (!update) return;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

    if (kind === "agent_thought_chunk") {
      const chunk = extractAcpContentText(update.content);
      if (!chunk) return;
      ensureTurnStarted();
      thinkingBuf += chunk;
      options.onDelta?.("thinking", chunk);
      return;
    }

    if (kind === "agent_message_chunk") {
      emitContentImages(update.content);
      const chunk = extractAcpContentText(update.content);
      if (!chunk) return;
      ensureTurnStarted();
      if (thinkingBuf.trim()) {
        flushThinkingBuffer();
      }
      textBuf += chunk;
      options.onDelta?.("text", chunk);
      return;
    }

    if (kind === "tool_call") {
      emitContentImages(update.content);
      flushBuffers();
      ensureTurnStarted();
      const callId =
        typeof update.toolCallId === "string" && update.toolCallId
          ? update.toolCallId
          : `acp-tool-${turnIndex}-${activeTools.size + 1}`;
      if (activeTools.has(callId)) return;
      const rawTitle = typeof update.title === "string" && update.title.trim() ? update.title.trim() : "";
      const rawName = typeof update.name === "string" && update.name.trim() ? update.name.trim() : undefined;
      const toolKind = typeof update.kind === "string" ? update.kind : "";
      const toolName = rawTitle || rawName || toolKind || "tool";
      // 仅过滤工具前简短过渡旁白；实质性正文与交互提问工具前的输出保留在正式答复中。
      replyTracker.onToolCall(rawName || toolName);
      const rawInput = update.rawInput !== undefined ? update.rawInput : update.args;
      const summary = summarizeToolInput(rawInput) || rawTitle || rawName || "";
      const category = classifyToolName(toolKind || rawName || toolName, rawInput);
      const mgsCommand = extractMgsCommand(toolName, rawInput);
      const files = Array.from(
        new Set([...extractTouchedFiles(toolName, rawInput).all, ...extractLocations(update.locations)]),
      ).slice(0, 24);
      const inp = formatToolInputBounded(rawInput);

      activeTools.set(callId, {
        callId,
        toolName,
        ...(rawName ? { rawName } : {}),
        category,
        summary,
        startedAt: Date.now(),
        files,
        rawInput,
        command: extractCommandFromRawInput(rawInput),
        mgsCommand,
        ended: false,
      });

      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: Math.max(1, turnIndex),
        callId,
        toolName,
        category,
        summary,
        ...(inp.text !== undefined ? { inputText: inp.text } : {}),
        ...(inp.truncated ? { inputTruncated: true } : {}),
        ...(files.length > 0 ? { filesTouched: files } : {}),
        ...(mgsCommand ? { mgsCommand } : {}),
      });
      const initialStatus = typeof update.status === "string" ? update.status.toLowerCase() : "";
      if (initialStatus === "pending" && isAgyAskQuestionTool(rawName, toolName)) {
        scheduleSyntheticAskQuestion(callId, rawInput);
      }
      return;
    }

    if (kind === "tool_call_update") {
      emitContentImages(update.content);
      const callId = typeof update.toolCallId === "string" ? update.toolCallId : "";
      const status = typeof update.status === "string" ? update.status.toLowerCase() : "";
      const existing = callId ? activeTools.get(callId) : undefined;
      const isTerminal = status === "completed" || status === "failed" || status === "cancelled";

      if (!existing && callId) {
        flushBuffers();
        const rawTitle = typeof update.title === "string" && update.title.trim() ? update.title.trim() : "";
        const rawName = typeof update.name === "string" && update.name.trim() ? update.name.trim() : undefined;
        const toolKind = typeof update.kind === "string" ? update.kind : "";
        const toolName = rawTitle || rawName || toolKind || "tool";
        replyTracker.onToolCall(rawName || toolName);
        const rawInput = update.rawInput !== undefined ? update.rawInput : update.args;
        const summary = summarizeToolInput(rawInput) || rawTitle || rawName || "";
        const category = classifyToolName(toolKind || rawName || toolName, rawInput);
        const mgsCommand = extractMgsCommand(toolName, rawInput);
        const files = Array.from(
          new Set([...extractTouchedFiles(toolName, rawInput).all, ...extractLocations(update.locations)]),
        ).slice(0, 24);
        const inp = formatToolInputBounded(rawInput);
        ensureTurnStarted();
        const created: ActiveToolState = {
          callId,
          toolName,
          ...(rawName ? { rawName } : {}),
          category,
          summary,
          startedAt: Date.now(),
          files,
          rawInput,
          command: extractCommandFromRawInput(rawInput),
          mgsCommand,
          ended: false,
        };
        activeTools.set(callId, created);
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: Math.max(1, turnIndex),
          callId,
          toolName,
          category,
          summary,
          ...(inp.text !== undefined ? { inputText: inp.text } : {}),
          ...(inp.truncated ? { inputTruncated: true } : {}),
          ...(files.length > 0 ? { filesTouched: files } : {}),
          ...(mgsCommand ? { mgsCommand } : {}),
        });
      }

      const targetTool = callId ? activeTools.get(callId) : undefined;
      if (targetTool && !targetTool.ended) {
        const rawName =
          (typeof update.name === "string" && update.name.trim() ? update.name.trim() : undefined) ??
          targetTool.rawName;
        if (rawName && !targetTool.rawName) targetTool.rawName = rawName;
        const effectiveRawInput =
          update.rawInput !== undefined ? update.rawInput : update.args !== undefined ? update.args : targetTool.rawInput;
        if (effectiveRawInput !== undefined && targetTool.rawInput === undefined) {
          targetTool.rawInput = effectiveRawInput;
        }
        if (status === "pending" && isAgyAskQuestionTool(rawName, targetTool.toolName)) {
          scheduleSyntheticAskQuestion(callId, effectiveRawInput);
        }
      }
      if (isTerminal && targetTool && !targetTool.ended) {
        clearSyntheticTimers(callId);
        invalidateSyntheticQuestion(callId, "server_resolved");
        targetTool.ended = true;
        const rawOut =
          targetTool.answeredSynthetically && targetTool.syntheticAnswerSummary
            ? targetTool.syntheticAnswerSummary
            : update.rawOutput !== undefined
              ? update.rawOutput
              : Array.isArray(update.content) && update.content.length > 0
                ? extractAcpContentText(update.content)
                : undefined;
        const boundedOut = formatToolOutputBounded(rawOut);
        const parsedExitCode = targetTool.category === "bash" ? parseAcpCommandExitCode(rawOut) : undefined;
        const isError = targetTool.answeredSynthetically
          ? false
          : status === "failed" ||
            status === "cancelled" ||
            (parsedExitCode !== undefined && parsedExitCode !== 0);
        const files = Array.from(
          new Set([...targetTool.files, ...extractLocations(update.locations)]),
        ).slice(0, 24);

        options.onTraceEvent?.({
          type: "tool.end",
          turnIndex: Math.max(1, turnIndex),
          callId: targetTool.callId,
          toolName: targetTool.toolName,
          category: targetTool.category,
          summary: targetTool.summary,
          ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
          ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
          ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
          ...(isError ? { isError: true } : {}),
          ...(parsedExitCode !== undefined ? { exitCode: parsedExitCode } : {}),
          durationMs: Math.max(0, Date.now() - targetTool.startedAt),
          ...(files.length > 0 ? { filesTouched: files } : {}),
          ...(targetTool.mgsCommand ? { mgsCommand: targetTool.mgsCommand } : {}),
        });
        options.onDisplayText?.(
          `🔧 调用工具: ${targetTool.toolName}${targetTool.summary ? ` (${targetTool.summary})` : ""}\n`,
        );
      }
      return;
    }

    if (kind === "config_option_update") {
      updateConfigOptions(update.configOptions);
      return;
    }

    if (kind === "usage_update") {
      const used = toSafeCount(update.used);
      if (used > 0) {
        latestContextTokens = used;
      }
      const metaAgy =
        update._meta && typeof update._meta === "object"
          ? ((update._meta as Record<string, unknown>).antigravity as Record<string, unknown> | undefined)
          : undefined;
      const rawUsage =
        metaAgy?.turnUsage && typeof metaAgy.turnUsage === "object"
          ? (metaAgy.turnUsage as Record<string, unknown>)
          : update.usage && typeof update.usage === "object"
            ? (update.usage as Record<string, unknown>)
            : update;
      const normalized = normalizeAcpUsage(rawUsage);
      if (normalized) roundUsage = normalized;
      if (used > 0 || normalized) {
        options.onContextUsage?.({
          ...(used > 0 ? { contextTokens: used } : {}),
          ...(normalized ? { usage: normalized } : {}),
        });
      }
    }
  };

  const handleLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    options.onActivity?.();

    const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // Server -> Client JSON-RPC request (e.g. session/request_permission, elicitation/create)
    if (hasId && hasMethod) {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
      if (msg.method === "session/request_permission") {
        void handlePermissionRequest(msg.id, params);
      } else if (msg.method === "elicitation/create") {
        void handleElicitationRequest(msg.id, params);
      } else {
        writeJsonLine({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${String(msg.method)}` },
        });
      }
      return;
    }

    // Response to one of our requests
    if (hasId && !hasMethod) {
      const idNum = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const req = pending.get(idNum);
      if (!req) return;
      pending.delete(idNum);
      if (msg.error && typeof msg.error === "object") {
        const errRec = msg.error as Record<string, unknown>;
        const errMsg = typeof errRec.message === "string" ? errRec.message : JSON.stringify(msg.error);
        const rpcErr = new Error(`${req.method}: ${errMsg}`) as Error & { rpcCode?: unknown };
        if (typeof errRec.code === "number") rpcErr.rpcCode = errRec.code;
        req.reject(rpcErr);
      } else {
        req.resolve(msg.result);
      }
      return;
    }

    // Notification
    if (hasMethod && msg.method === "session/update") {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
      handleSessionUpdate(params);
    }
  };

  const utf8Decoder = new StringDecoder("utf8");
  const onStdoutData = (buf: Buffer) => {
    if (buf.length > 0) options.onActivity?.();
    const chunk = utf8Decoder.write(buf);
    let nlIdx = chunk.indexOf("\n");
    if (nlIdx === -1) {
      lineBuf += chunk;
      return;
    }
    let start = 0;
    let first = true;
    while (nlIdx !== -1) {
      const piece = chunk.slice(start, nlIdx);
      let line = first ? lineBuf + piece : piece;
      if (first) {
        lineBuf = "";
        first = false;
      }
      if (line.endsWith("\r")) line = line.slice(0, -1);
      handleLine(line);
      start = nlIdx + 1;
      nlIdx = chunk.indexOf("\n", start);
    }
    if (start < chunk.length) {
      lineBuf = chunk.slice(start);
    }
  };

  const rejectAllPending = (err: Error) => {
    for (const req of pending.values()) {
      req.reject(err);
    }
    pending.clear();
  };

  child.stdout?.on("data", onStdoutData);

  const onExitOrClose = (code: number | null) => {
    childExited = true;
    resolveChildExit();
    closed = true;
    const expectedShutdown = runFinished;
    runFinished = true;
    promptActive = false;
    if (!expectedShutdown) {
      rejectAllPending(new Error(`${profile.logName} exited unexpectedly (code=${code ?? "null"})`));
    }
  };
  const onChildError = (err: Error) => {
    childExited = true;
    resolveChildExit();
    closed = true;
    runFinished = true;
    promptActive = false;
    rejectAllPending(err);
  };
  child.once("close", onExitOrClose);
  child.once("error", onChildError);

  const cleanupChild = () => {
    clearSyntheticTimers();
    invalidateAllSyntheticQuestions("run_cleanup");
    closed = true;
    runFinished = true;
    promptActive = false;
    child.stdout?.off("data", onStdoutData);
    child.off("close", onExitOrClose);
    child.off("error", onChildError);
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors.
    }
  };

  const gracefulCloseChild = async () => {
    runFinished = true;
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors.
    }
    if (!childExited) {
      await Promise.race([
        childExitPromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1500);
          t.unref?.();
        }),
      ]);
    }
    cleanupChild();
  };

  const runProtocol = async (): Promise<{
    exitCode: number;
    sessionId?: string;
    errorMessage?: string;
    handshakeFailed?: boolean;
    resumed?: boolean;
  }> => {
    let actuallyResumed: boolean | undefined = options.resumedSessionId ? false : undefined;
    try {
      const initResult = await sendRequest<Record<string, unknown>>("initialize", {
        protocolVersion: 1,
        clientCapabilities: options.onElicitationRequest ? { elicitation: { form: {} } } : {},
        clientInfo: { name: "mangosteen", version: "5.0.0" },
      });

      const agentCaps =
        initResult?.agentCapabilities && typeof initResult.agentCapabilities === "object"
          ? (initResult.agentCapabilities as Record<string, unknown>)
          : undefined;
      const sessionCaps =
        (agentCaps?.sessionCapabilities && typeof agentCaps.sessionCapabilities === "object"
          ? (agentCaps.sessionCapabilities as Record<string, unknown>)
          : undefined) ??
        (agentCaps?.session_capabilities && typeof agentCaps.session_capabilities === "object"
          ? (agentCaps.session_capabilities as Record<string, unknown>)
          : undefined);
      const promptCaps =
        agentCaps?.promptCapabilities && typeof agentCaps.promptCapabilities === "object"
          ? (agentCaps.promptCapabilities as Record<string, unknown>)
          : undefined;
      const supportsAdditionalDirs = Boolean(sessionCaps && "additionalDirectories" in sessionCaps);
      const supportsPromptImage = promptCaps?.image === true;
      const additionalDirectories = supportsAdditionalDirs ? extractExistingDirs(options.extraDirs) : [];

      let sessionResult: Record<string, unknown> | null = null;
      if (options.resumedSessionId) {
        try {
          const resumed = await sendRequest<Record<string, unknown> | null>("session/resume", {
            sessionId: options.resumedSessionId,
            cwd: options.cwd,
            mcpServers: [],
            ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
          });
          // ACP ResumeSessionResponse may omit sessionId (e.g. `{}` or `{ configOptions, models }`);
          // a resolved RPC response means resume succeeded — reuse the requested sessionId when absent.
          const resumedObj = resumed && typeof resumed === "object" ? resumed : {};
          const echoedSessionId =
            typeof resumedObj.sessionId === "string" && resumedObj.sessionId.trim()
              ? resumedObj.sessionId.trim()
              : options.resumedSessionId;
          sessionResult = { ...resumedObj, sessionId: echoedSessionId };
          actuallyResumed = true;
        } catch (err) {
          // 仅“会话不存在/过期”可透明新建；传输中断必须向上抛出并标记握手失败。
          if (closed) throw err;
        }
      }

      if (!sessionResult) {
        if (options.resumedSessionId) {
          actuallyResumed = false;
          options.onWarning?.(`[mangosteen] ⚠️ ${profile.logName} 原生会话已失效，已自动切换为完整交接上下文重建会话\n`);
        }
        sessionResult = await sendRequest<Record<string, unknown>>("session/new", {
          cwd: options.cwd,
          mcpServers: [],
          ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
        });
      }

      const resolvedSessionId =
        sessionResult && typeof sessionResult.sessionId === "string" ? sessionResult.sessionId : undefined;
      if (!resolvedSessionId) {
        throw new Error(`${profile.logName} session/new did not return a sessionId`);
      }
      sessionId = resolvedSessionId;
      options.onSessionId?.(sessionId);

      updateConfigOptions(sessionResult.configOptions);
      const modelConfig = currentConfigOptions.find((c) => c?.id === "model" || c?.category === "model");
      const rawModelsField =
        sessionResult.models && typeof sessionResult.models === "object"
          ? (sessionResult.models as Record<string, unknown>)
          : undefined;
      const modelsCurrentId =
        typeof rawModelsField?.currentModelId === "string" && rawModelsField.currentModelId.trim()
          ? rawModelsField.currentModelId.trim()
          : undefined;
      const availableModelIds = Array.isArray(rawModelsField?.availableModels)
        ? (rawModelsField.availableModels as Array<Record<string, unknown>>)
            .map((m) => (typeof m?.modelId === "string" ? m.modelId : typeof m?.id === "string" ? m.id : ""))
            .filter(Boolean)
        : [];
      const hasAvailableModels = Boolean(modelConfig) || availableModelIds.length > 0;
      const resumedReturnedMinimalEmpty =
        actuallyResumed === true &&
        sessionResult.configOptions === undefined &&
        sessionResult.models === undefined;
      if (profile.requireModelConfig && !hasAvailableModels && !resumedReturnedMinimalEmpty) {
        throw new Error(`${profile.logName} 无法加载可用模型目录，请检查登录状态或网络代理连接`);
      }

      const selection = profile.resolveConfigSelection
        ? profile.resolveConfigSelection(
            {
              harness: profile.harness,
              model: options.model ?? "default",
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
            },
            options.modelInfo,
          )
        : { model: options.model, reasoningEffort: options.reasoningEffort };
      const targetModel = selection.model;
      const targetEffort = selection.reasoningEffort;

      const useModelsOnlyProtocol = !modelConfig && (availableModelIds.length > 0 || Boolean(modelsCurrentId));
      const currentModel =
        typeof modelConfig?.currentValue === "string" ? modelConfig.currentValue : modelsCurrentId;
      let effectiveModel = currentModel;
      let modelFallback = false;

      if (targetModel && targetModel !== "default") {
        const strippedTarget = targetModel.replace(/-(minimal|low|medium|high|xhigh|max)$/i, "");
        if (useModelsOnlyProtocol) {
          // Models-only ACP session (no `model` configOption): match against `models.availableModels`
          // and switch via `session/set_model`.
          const variantCandidate = targetEffort ? `${strippedTarget}-${targetEffort}` : undefined;
          let resolvedTargetModel: string | undefined;
          if (variantCandidate && availableModelIds.includes(variantCandidate)) {
            resolvedTargetModel = variantCandidate;
          } else if (availableModelIds.length === 0 || availableModelIds.includes(targetModel)) {
            resolvedTargetModel = targetModel;
          } else if (strippedTarget !== targetModel && availableModelIds.includes(strippedTarget)) {
            resolvedTargetModel = strippedTarget;
          } else if (targetEffort) {
            const prefix = `${strippedTarget}-`;
            const familyEfforts = availableModelIds
              .filter((id) => id.startsWith(prefix))
              .map((id) => id.slice(prefix.length));
            const nearest = pickNearestEffortOption(targetEffort, familyEfforts);
            if (nearest && availableModelIds.includes(`${prefix}${nearest}`)) {
              resolvedTargetModel = `${prefix}${nearest}`;
            }
          }

          if (resolvedTargetModel) {
            effectiveModel = resolvedTargetModel;
            if (currentModel !== resolvedTargetModel) {
              try {
                await sendRequest("session/set_model", {
                  sessionId,
                  modelId: resolvedTargetModel,
                });
              } catch (err) {
                effectiveModel = currentModel;
                modelFallback = true;
                const note = `[mangosteen] ⚠️ ${profile.logName} 切换模型 ${resolvedTargetModel} 失败，将继续使用当前会话模型 (${err instanceof Error ? err.message : String(err)})\n`;
                options.onWarning?.(note);
              }
            }
          } else {
            modelFallback = true;
            options.onWarning?.(
              `[mangosteen] ⚠️ ${profile.logName} 当前会话不支持模型 ${targetModel}，将继续使用当前会话模型\n`,
            );
          }
        } else {
          const allowedModels = Array.isArray(modelConfig?.options)
            ? (modelConfig.options as Array<Record<string, unknown>>)
                .map((o) => (typeof o?.value === "string" ? o.value : typeof o?.id === "string" ? o.id : ""))
                .filter(Boolean)
            : [];
          const resolvedTargetModel =
            allowedModels.length === 0 || allowedModels.includes(targetModel)
              ? targetModel
              : strippedTarget !== targetModel && allowedModels.includes(strippedTarget)
                ? strippedTarget
                : undefined;
          if (resolvedTargetModel) {
            effectiveModel = resolvedTargetModel;
            if (currentModel !== resolvedTargetModel) {
              try {
                const setRes = await sendRequest<Record<string, unknown>>("session/set_config_option", {
                  sessionId,
                  configId: typeof modelConfig?.id === "string" ? modelConfig.id : "model",
                  value: resolvedTargetModel,
                });
                updateConfigOptions(setRes?.configOptions);
              } catch (err) {
                effectiveModel = currentModel;
                modelFallback = true;
                const note = `[mangosteen] ⚠️ ${profile.logName} 切换模型 ${resolvedTargetModel} 失败，将继续使用当前会话模型 (${err instanceof Error ? err.message : String(err)})\n`;
                options.onWarning?.(note);
              }
            }
          } else {
            modelFallback = true;
            options.onWarning?.(
              `[mangosteen] ⚠️ ${profile.logName} 当前会话不支持模型 ${targetModel}，将继续使用当前会话模型\n`,
            );
          }
        }
      }

      const modeConfig = currentConfigOptions.find((c) => c?.id === "mode" || c?.category === "mode");
      if (modeConfig && typeof modeConfig.id === "string") {
        const availableModes = Array.isArray(modeConfig.options)
          ? (modeConfig.options as Array<Record<string, unknown>>)
              .map((o) => (typeof o?.value === "string" ? o.value : typeof o?.id === "string" ? o.id : ""))
              .filter(Boolean)
          : [];
        const desiredMode = resolveAcpNativeModeCandidates(
          options.permissionPolicy,
          options.osSandboxActive === true,
        ).find((m) => availableModes.includes(m));
        if (desiredMode && modeConfig.currentValue !== desiredMode) {
          try {
            const setRes = await sendRequest<Record<string, unknown>>("session/set_config_option", {
              sessionId,
              configId: modeConfig.id,
              value: desiredMode,
            });
            updateConfigOptions(setRes?.configOptions);
          } catch (err) {
            options.onWarning?.(
              `[mangosteen] ⚠️ ${profile.logName} 切换权限模式 ${desiredMode} 失败 (${err instanceof Error ? err.message : String(err)})\n`,
            );
          }
        }
      }

      if (targetEffort) {
        const effortConfig = currentConfigOptions.find((c) => {
          const id = typeof c?.id === "string" ? c.id.toLowerCase() : "";
          const cat = typeof c?.category === "string" ? c.category.toLowerCase() : "";
          return (
            id === "reasoning_effort" ||
            id === "reasoningeffort" ||
            id === "thought_level" ||
            id === "thinking" ||
            id === "variant" ||
            cat === "thought_level" ||
            cat === "reasoning"
          );
        });
        if (effortConfig && typeof effortConfig.id === "string") {
          const currentEffort =
            typeof effortConfig.currentValue === "string" ? effortConfig.currentValue : undefined;
          const allowedValues = Array.isArray(effortConfig.options)
            ? (effortConfig.options as Array<Record<string, unknown>>)
                .map((o) => (typeof o?.value === "string" ? o.value : typeof o?.id === "string" ? o.id : ""))
                .filter(Boolean)
            : [];
          const desiredEffort = pickNearestEffortOption(targetEffort, allowedValues);
          if (desiredEffort && currentEffort !== desiredEffort) {
            try {
              const setRes = await sendRequest<Record<string, unknown>>("session/set_config_option", {
                sessionId,
                configId: effortConfig.id,
                value: desiredEffort,
              });
              updateConfigOptions(setRes?.configOptions);
            } catch (err) {
              const note = `[mangosteen] ⚠️ ${profile.logName} 设置思考深度 ${desiredEffort} 失败 (${err instanceof Error ? err.message : String(err)})\n`;
              options.onWarning?.(note);
            }
          }
        }
      }

      if (effectiveModel || modelFallback) {
        options.onEffectiveModel?.({
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(modelFallback ? { fallback: true } : {}),
        });
      }

      options.onDisplayText?.(
        `⚡ ${profile.displayName} 引擎已就绪 (model: ${effectiveModel || options.model || "default"}, session: ${sessionId})\n`,
      );

      promptDispatched = true;
      let currentPromptText =
        actuallyResumed === false && options.fallbackFreshPrompt ? options.fallbackFreshPrompt : options.prompt;
      let currentAttachments: readonly DriverInputAttachment[] | undefined =
        actuallyResumed === false && options.fallbackInputAttachments
          ? options.fallbackInputAttachments
          : options.inputAttachments;

      while (true) {
        roundUsage = undefined;
        promptActive = true;
        let promptRes: Record<string, unknown> | null = null;
        let promptErr: unknown = null;
        try {
          const promptBlocks = buildAcpPromptBlocks(currentPromptText, currentAttachments, supportsPromptImage);
          currentAttachments = undefined;
          promptRes = (await sendRequest("session/prompt", {
            sessionId,
            prompt: promptBlocks,
          })) as Record<string, unknown> | null;
        } catch (err) {
          promptErr = err;
        } finally {
          promptActive = false;
        }

        if (lineBuf.trim()) {
          handleLine(lineBuf);
          lineBuf = "";
        }
        flushBuffers();

        if (steerCancelInFlight) {
          const nowTs = Date.now();
          for (const tool of activeTools.values()) {
            if (tool.ended) continue;
            tool.ended = true;
            options.onTraceEvent?.({
              type: "tool.end",
              turnIndex: Math.max(1, turnIndex),
              callId: tool.callId,
              toolName: tool.toolName,
              category: tool.category,
              summary: tool.summary,
              output: tool.answeredSynthetically && tool.syntheticAnswerSummary
                ? tool.syntheticAnswerSummary
                : "cancelled_for_steer",
              ...(tool.answeredSynthetically ? {} : { isError: true }),
              durationMs: Math.max(0, nowTs - tool.startedAt),
              ...(tool.files.length > 0 ? { filesTouched: tool.files } : {}),
              ...(tool.mgsCommand ? { mgsCommand: tool.mgsCommand } : {}),
            });
          }
          activeTools.clear();
        }

        const promptUsage =
          promptRes?.usage && typeof promptRes.usage === "object"
            ? normalizeAcpUsage(promptRes.usage as Record<string, unknown>)
            : undefined;
        const usageForRound = promptUsage ?? roundUsage;
        accumulatedUsage = addAcpUsage(accumulatedUsage, usageForRound);
        const contextTokens = latestContextTokens ?? usageForRound?.inputTokens;
        if (turnOpen || usageForRound || contextTokens !== undefined) {
          options.onTraceEvent?.({
            type: "turn.end",
            turnIndex: Math.max(1, turnIndex),
            ...(contextTokens !== undefined ? { contextTokens } : {}),
            ...(usageForRound ? { usage: usageForRound } : {}),
          });
          turnOpen = false;
        }

        const wasCancelledForSteer = steerCancelInFlight;
        const canContinueForSteer =
          pendingSteers.length > 0 &&
          !cancelled &&
          !closed &&
          (!promptErr || (wasCancelledForSteer && isSteerCancelError(promptErr)));

        const currentRoundReply = replyTracker.buildReply();

        if (canContinueForSteer) {
          const batch = pendingSteers.splice(0);
          steerCancelInFlight = false;
          activeTools.clear();
          if (currentRoundReply) {
            if (wasCancelledForSteer) {
              lastInterruptedReply = currentRoundReply;
            } else {
              completedRoundReplies.push(currentRoundReply);
            }
          }
          replyTracker.reset();
          currentPromptText = batch.length === 1 ? batch[0]!.text : batch.map((item) => item.text).join("\n\n");
          continue;
        }

        steerCancelInFlight = false;
        if (promptErr) {
          throw promptErr;
        }
        if (currentRoundReply) {
          completedRoundReplies.push(currentRoundReply);
        }
        clearSyntheticTimers();
        invalidateAllSyntheticQuestions("server_resolved");
        runFinished = true;
        break;
      }

      const finalReply = completedRoundReplies.join("\n\n").trim() || lastInterruptedReply;
      if (finalReply) {
        options.onReplyText?.(finalReply);
      }
      if (accumulatedUsage) {
        options.onUsage?.(accumulatedUsage, Math.max(1, turnIndex));
      }

      await gracefulCloseChild();
      return {
        exitCode: 0,
        sessionId,
        ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
      };
    } catch (err) {
      flushBuffers();
      const errMsg = sanitizeOutput(err instanceof Error ? err.message : String(err), 1500).text;
      if (!cancelled) {
        options.onTraceEvent?.({ type: "run.error", message: errMsg });
        options.onDisplayText?.(`❌ ${errMsg}\n`);
      }
      cleanupChild();
      return {
        exitCode: 1,
        sessionId,
        errorMessage: errMsg,
        handshakeFailed: !promptDispatched && !cancelled,
        ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
      };
    }
  };

  const steer = async (input: { text: string; steerId: string }): Promise<SteerResult> => {
    if (closed || cancelled || runFinished) {
      return { accepted: false, mode: "cancel_and_continue", reason: "not_running" };
    }
    if (!promptDispatched || !sessionId) {
      return { accepted: false, mode: "cancel_and_continue", reason: "initializing" };
    }
    if (!promptActive && !steerCancelInFlight) {
      return { accepted: false, mode: "cancel_and_continue", reason: "turn_completed" };
    }
    clearSyntheticTimers();
    for (const [cid, superseded] of [...activeSyntheticQuestions.entries()]) {
      const tool = activeTools.get(cid);
      if (tool && !tool.ended) {
        tool.answeredSynthetically = true;
        tool.syntheticAnswerSummary = `已通过直接输入回复：${input.text.trim().slice(0, 200)}`;
      }
      invalidateSyntheticQuestion(superseded.callId, "superseded_by_steer");
    }
    pendingSteers.push({ steerId: input.steerId, text: input.text });
    if (!steerCancelInFlight && promptActive) {
      steerCancelInFlight = true;
      writeJsonLine({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId },
      });
    }
    return {
      accepted: true,
      mode: "cancel_and_continue",
      turnIndex: Math.max(1, turnIndex),
    };
  };

  return {
    done: runProtocol(),
    steer,
    cancel: () => {
      clearSyntheticTimers();
      invalidateAllSyntheticQuestions("run_cleanup");
      cancelled = true;
      runFinished = true;
      promptActive = false;
      steerCancelInFlight = false;
      pendingSteers.length = 0;
      if (sessionId) {
        writeJsonLine({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId },
        });
      }
      rejectAllPending(new Error("cancelled"));
    },
  };
}

const ACP_CAPABILITIES: DriverCapabilities = {
  steerMode: "cancel_and_continue",
  tokenStreaming: true,
  nativeResume: true,
  osSandbox: "none",
};

function dedupeArgs(args: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const arg of args) {
    if (seen.has(arg)) continue;
    seen.add(arg);
    out.push(arg);
  }
  return out;
}

export function createAcpDriver(profile: AcpHarnessProfile): HarnessRunDriver {
  return {
    id: "acp",
    canHandle: (ctx) =>
      ctx.target.harness === profile.harness &&
      profile.supportedActions.includes(ctx.action) &&
      (profile.protocolOnly === true || rpcEligible(ctx)),
    resolveSpawn: (ctx) => {
      const bin = ctx.targetHarnessInfo?.executable || profile.defaultExecutable;
      const modelInfo =
        ctx.targetHarnessInfo?.models.find((m) => m.id === ctx.target.model) ??
        ctx.targetHarnessInfo?.models.find(
          (m) => m.effortVariants && Object.values(m.effortVariants).includes(ctx.target.model),
        );
      const baseArgs = dedupeArgs([
        ...profile.spawnArgs,
        ...buildHarnessIsolationArgs(profile.harness, ctx.isolateGlobalConfig !== false),
        ...(profile.launchModelArgs?.(ctx.target, modelInfo) ?? []),
      ]);
      const extraArgs = profile.extraSpawnArgs?.(ctx) ?? [];
      const args = [...baseArgs, ...extraArgs];
      return {
        command: bin,
        args,
        displayCommand:
          [bin, ...args].join(" ") + (ctx.resumedSessionId ? ` --resume ${ctx.resumedSessionId}` : ""),
        stdioPipe: true,
      };
    },
    capabilities: () => ACP_CAPABILITIES,
    attach: (child, options) => {
      const handle = driveAcpProcess(child, mapAcpAttachOptions(options), profile);
      const session: RunDriverSession = {
        driverId: "acp",
        capabilities: ACP_CAPABILITIES,
        done: handle.done,
        cancel: handle.cancel,
        steer: handle.steer,
        flush: () => {},
        readReplyTail: () => "",
      };
      return session;
    },
  };
}

export function createCustomAcpDriver(options: { hubDir?: string } = {}): HarnessRunDriver {
  const resolveAgentForModel = (modelId: string): { agent: CustomAcpAgentConfig; bareModel?: string } => {
    const parsed = parseCustomAcpModelId(modelId);
    if (!parsed) {
      throw new MangosteenError("invalid_input", `无效的自定义 ACP 模型标识：${modelId}`);
    }
    const cfg = readAcpConfigFile(options.hubDir);
    const agent = cfg.agents.find((a) => a.id === parsed.agentId);
    if (!agent || agent.enabled === false) {
      throw new MangosteenError(
        "not_found",
        `未找到已启用的自定义 ACP Agent：${parsed.agentId}（请检查 ~/.mangosteen-hub/acp.json）`,
      );
    }
    return { agent, bareModel: parsed.model ?? agent.defaultModel };
  };

  return {
    id: "acp",
    canHandle: (ctx) =>
      ctx.target.harness === "acp" &&
      ["turn", "plan", "heal", "review", "summarize"].includes(ctx.action),
    resolveSpawn: (ctx) => {
      const { agent } = resolveAgentForModel(ctx.target.model);
      const bin = path.isAbsolute(agent.command)
        ? agent.command
        : (Bun.which(agent.command) ?? agent.command);
      const args = agent.args ? [...agent.args] : [];
      return {
        command: bin,
        args,
        displayCommand:
          [bin, ...args].join(" ") + (ctx.resumedSessionId ? ` --resume ${ctx.resumedSessionId}` : ""),
        stdioPipe: true,
        ...(agent.env && Object.keys(agent.env).length > 0 ? { env: { ...agent.env } } : {}),
      };
    },
    capabilities: () => ACP_CAPABILITIES,
    attach: (child, attachOptions) => {
      const { agent, bareModel } = resolveAgentForModel(attachOptions.model);
      const dynamicProfile: AcpHarnessProfile = {
        harness: "acp",
        displayName: agent.name,
        logName: `acp:${agent.id}`,
        defaultExecutable: agent.command,
        spawnArgs: agent.args ?? [],
        supportedActions: ["turn", "plan", "heal", "review", "summarize"],
        protocolOnly: true,
        resolveConfigSelection: (target) => ({
          ...(bareModel ? { model: bareModel } : {}),
          ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
        }),
      };
      const handle = driveAcpProcess(
        child,
        mapAcpAttachOptions({
          ...attachOptions,
          model: bareModel ?? attachOptions.model,
        }),
        dynamicProfile,
      );
      return {
        driverId: "acp",
        capabilities: ACP_CAPABILITIES,
        done: handle.done,
        cancel: handle.cancel,
        steer: handle.steer,
        flush: () => {},
        readReplyTail: () => "",
      };
    },
  };
}

function mapAcpAttachOptions(options: DriverAttachOptions): AcpSessionOptions {
  return {
    cwd: options.cwd,
    prompt: options.prompt,
    ...(options.fallbackFreshPrompt ? { fallbackFreshPrompt: options.fallbackFreshPrompt } : {}),
    ...(options.inputAttachments && options.inputAttachments.length > 0
      ? { inputAttachments: options.inputAttachments }
      : {}),
    ...(options.fallbackInputAttachments && options.fallbackInputAttachments.length > 0
      ? { fallbackInputAttachments: options.fallbackInputAttachments }
      : {}),
    ...(options.extraDirs && options.extraDirs.length > 0 ? { extraDirs: options.extraDirs } : {}),
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    resumedSessionId: options.resumedSessionId,
    permissionPolicy: options.permissionPolicy,
    ...(options.osSandboxActive ? { osSandboxActive: true } : {}),
    ...(options.targetModelInfo ? { modelInfo: options.targetModelInfo } : {}),
    onActivity: options.onActivity,
    onSessionId: options.onSessionId,
    ...(options.onEffectiveModel ? { onEffectiveModel: options.onEffectiveModel } : {}),
    onDelta: options.onDelta,
    onTraceEvent: options.onTraceEvent,
    ...(options.onContextUsage ? { onContextUsage: options.onContextUsage } : {}),
    onUsage: (usage, turnsCount) => options.onAuthoritativeTotals({ usage, turnsCount }),
    onReplyText: options.onReplyText,
    ...(options.onGeneratedMedia ? { onGeneratedMedia: options.onGeneratedMedia } : {}),
    onDisplayText: options.onDisplayText,
    onWarning: options.onWarning,
    onApprovalRequest: options.onApprovalRequest,
    ...(options.onElicitationRequest ? { onElicitationRequest: options.onElicitationRequest } : {}),
    ...(options.onCancelElicitation ? { onCancelElicitation: options.onCancelElicitation } : {}),
  };
}
