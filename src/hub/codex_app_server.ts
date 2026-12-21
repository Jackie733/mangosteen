import * as fs from "node:fs";
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  formatElicitationAnswerSummary,
  normalizePersistedQuestions,
  parseRecommendedLabel,
  parseSafeHttpUrl,
} from "../core/elicitation.ts";
import type {
  ElicitationField,
  ElicitationOption,
  ElicitationResponsePayload,
  RunTokenUsage,
} from "../core/types.ts";
import { createReplySegmentTracker } from "../core/reply_segments.ts";
import { sanitizeOutput } from "../core/validate.ts";
import type { RunApprovalHandler } from "./approval_policy.ts";
import type { ElicitationRequestInput, ElicitationResolveSource } from "./elicitation_broker.ts";
import type { RunPermissionPolicy, SteerResult } from "./drivers/types.ts";
import type { CapturedGeneratedMedia } from "./media_ingest.ts";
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
} from "./stream_adapters.ts";

export interface CodexAppServerOptions {
  cwd: string;
  prompt: string;
  fallbackFreshPrompt?: string | (() => string);
  /** Local image file paths to send as native `localImage` items in `turn/start`. */
  inputImages?: string[];
  /** Inherited image paths to send when `thread/resume` fails and falls back to `fallbackFreshPrompt`. */
  fallbackInputImages?: string[];
  model?: string;
  reasoningEffort?: string;
  resumedSessionId?: string;
  permissionPolicy: RunPermissionPolicy;
  externalSandboxActive: boolean;
  onActivity?: () => void;
  onSessionId?: (sessionId: string) => void;
  onSessionTitle?: (title: string) => void;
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
  /** Structured follow-up questions emitted on non-blocking `agentMessage.questions` (Codex 0.178+). */
  onStructuredQuestions?: (fields: ElicitationField[]) => void;
}

export interface CodexAppServerHandle {
  done: Promise<{ exitCode: number; sessionId?: string; errorMessage?: string; handshakeFailed?: boolean; resumed?: boolean }>;
  cancel: () => void;
  steer: (input: { text: string; steerId: string }) => Promise<SteerResult>;
}

interface PendingRpc {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

const COMMAND_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "execCommandApproval",
]);
const FILE_CHANGE_APPROVAL_METHODS = new Set(["item/fileChange/requestApproval", "applyPatchApproval"]);

export type CodexNativeSandboxMode = "read-only" | "danger-full-access";
export type CodexNativeApprovalPolicy =
  | "never"
  | {
      granular: {
        sandbox_approval: boolean;
        rules: boolean;
        skill_approval: boolean;
        request_permissions: boolean;
        mcp_elicitations: boolean;
      };
    };
export type CodexNativeSandboxPolicy =
  | { type: "dangerFullAccess" }
  | { type: "readOnly"; networkAccess: boolean }
  | { type: "externalSandbox"; networkAccess: "enabled" };

export function resolveCodexNativePolicies(
  policy: RunPermissionPolicy,
  externalSandboxActive = false,
  allowMcpElicitations = false,
): {
  sandbox: CodexNativeSandboxMode;
  approvalPolicy: CodexNativeApprovalPolicy;
  sandboxPolicy: CodexNativeSandboxPolicy;
} {
  const approvalPolicy: CodexNativeApprovalPolicy = allowMcpElicitations
    ? {
        granular: {
          sandbox_approval: false,
          rules: false,
          skill_approval: false,
          request_permissions: false,
          mcp_elicitations: true,
        },
      }
    : "never";
  if (policy === "active_review") {
    return {
      sandbox: "read-only",
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    };
  }
  return {
    sandbox: "danger-full-access",
    approvalPolicy,
    // Thread start/resume only accepts legacy modes; turn/start can delegate to the Hub sandbox.
    sandboxPolicy: externalSandboxActive ? { type: "externalSandbox", networkAccess: "enabled" } : { type: "dangerFullAccess" },
  };
}

function isGranularApprovalRejected(err: unknown): boolean {
  const rpcCode =
    err && typeof err === "object" && "rpcCode" in err ? (err as { rpcCode?: unknown }).rpcCode : undefined;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return rpcCode === -32602 || /granular|approvalPolicy|approval_policy|unknown variant|invalid params/i.test(msg);
}

/**
 * 解析 Codex `item/tool/requestUserInput` 的 `questions` 列表为标准 `ElicitationField[]`。
 */
export function parseCodexUserInputQuestions(rawQuestions: unknown): ElicitationField[] {
  if (!Array.isArray(rawQuestions)) return [];
  const fields: ElicitationField[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const raw = rawQuestions[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `q_${i + 1}`;
    const question = typeof rec.question === "string" ? rec.question.trim() : "";
    if (!question) continue;
    const header = typeof rec.header === "string" && rec.header.trim() ? rec.header.trim() : undefined;
    const isOther = rec.isOther !== false;
    const isSecret = rec.isSecret === true;
    const rawOpts = Array.isArray(rec.options) ? rec.options : null;
    const options: ElicitationOption[] = [];
    if (rawOpts) {
      for (const rawOpt of rawOpts) {
        if (!rawOpt || typeof rawOpt !== "object" || Array.isArray(rawOpt)) continue;
        const oRec = rawOpt as Record<string, unknown>;
        const rawLabel = typeof oRec.label === "string" ? oRec.label.trim() : "";
        if (!rawLabel) continue;
        const parsed = parseRecommendedLabel(rawLabel);
        const description =
          typeof oRec.description === "string" && oRec.description.trim() ? oRec.description.trim() : undefined;
        options.push({
          value: rawLabel,
          label: parsed.label || rawLabel,
          ...(description ? { description } : {}),
          ...(parsed.recommended ? { recommended: true } : {}),
        });
      }
    }
    if (options.length > 0) {
      fields.push({
        key: id,
        kind: "single_select",
        ...(header ? { header } : {}),
        title: question,
        required: true,
        options,
        ...(isOther
          ? {
              customFieldKey: `${id}_custom`,
              customPlaceholder: "输入其他自定义回答…",
              customReplacesSelection: true,
            }
          : {}),
        ...(isSecret ? { secret: true } : {}),
      });
    } else {
      fields.push({
        key: id,
        kind: "text",
        ...(header ? { header } : {}),
        title: question,
        required: true,
        ...(isSecret ? { secret: true } : {}),
      });
    }
  }
  return fields;
}

/**
 * 解析 Codex 0.178+ 非阻塞异步提问 `agentMessage.questions`（`AsyncUserInputQuestion[]`）。
 */
export function parseCodexAsyncQuestions(rawQuestions: unknown): ElicitationField[] {
  if (!Array.isArray(rawQuestions)) return [];
  const fields: ElicitationField[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const raw = rawQuestions[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    if (!title) continue;
    const key = `q_${fields.length + 1}`;
    const rawOpts = Array.isArray(rec.options) ? rec.options : null;
    const options: ElicitationOption[] = [];
    if (rawOpts) {
      for (const rawOpt of rawOpts) {
        if (typeof rawOpt !== "string" || !rawOpt.trim()) continue;
        const parsed = parseRecommendedLabel(rawOpt);
        options.push({
          value: rawOpt,
          label: parsed.label || rawOpt.trim(),
          ...(parsed.recommended ? { recommended: true } : {}),
        });
      }
    }
    if (options.length > 0) {
      fields.push({
        key,
        kind: "single_select",
        title,
        required: true,
        options,
        customFieldKey: `${key}_custom`,
        customPlaceholder: "输入其他自定义回答…",
        customReplacesSelection: true,
      });
    } else {
      fields.push({
        key,
        kind: "text",
        title,
        required: true,
      });
    }
  }
  return normalizePersistedQuestions(fields);
}

function buildCodexUserInputAnswers(
  fields: readonly ElicitationField[],
  response: ElicitationResponsePayload,
): Record<string, { answers: string[] }> {
  if (response.action !== "accept") return {};
  const content = response.content ?? {};
  const answers: Record<string, { answers: string[] }> = {};
  for (const field of fields) {
    const customRaw = field.customFieldKey ? content[field.customFieldKey] : undefined;
    const customText = typeof customRaw === "string" ? customRaw.trim() : "";
    const val = content[field.key];
    if (customText) {
      answers[field.key] = { answers: [customText] };
    } else if (typeof val === "string" && val.trim()) {
      answers[field.key] = { answers: [val] };
    } else if (Array.isArray(val)) {
      const list = val.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
      if (list.length > 0) answers[field.key] = { answers: list };
    } else if (typeof val === "number" || typeof val === "boolean") {
      answers[field.key] = { answers: [String(val)] };
    }
  }
  return answers;
}

function extractCodexCommand(
  params: Record<string, unknown>,
  startedItem?: Record<string, unknown>,
): string | undefined {
  for (const src of [params, startedItem]) {
    if (!src) continue;
    for (const key of ["command", "cmd", "argv", "parsedCmd"]) {
      const val = src[key];
      if (typeof val === "string" && val.trim()) return val.trim();
      if (Array.isArray(val) && val.length > 0 && val.every((v) => typeof v === "string")) {
        const joined = val.join(" ").trim();
        if (joined) return joined;
      }
    }
  }
  return undefined;
}

function normalizeCodexTokenUsage(raw: Record<string, unknown>): RunTokenUsage | undefined {
  const inputTokens = toSafeCount(raw.inputTokens ?? raw.input_tokens);
  const cachedInput = toSafeCount(raw.cachedInputTokens ?? raw.cached_input_tokens);
  const cacheWrite = toSafeCount(raw.cacheWriteInputTokens ?? raw.cache_write_input_tokens);
  const outputTokens = toSafeCount(raw.outputTokens ?? raw.output_tokens);
  const reasoningTokens = toSafeCount(raw.reasoningOutputTokens ?? raw.reasoning_output_tokens);
  const reportedTotal = toSafeCount(raw.totalTokens ?? raw.total_tokens);
  // OpenAI/Codex inputTokens already includes cachedInputTokens; derive uncached without double-counting.
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInput);
  const totalTokens = Math.max(reportedTotal, inputTokens + outputTokens + reasoningTokens);
  if (totalTokens === 0 && inputTokens === 0 && outputTokens === 0) return undefined;
  return {
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens: cachedInput,
    cacheWriteTokens: cacheWrite,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

function subtractCodexTokenUsage(
  current: RunTokenUsage,
  baseline: RunTokenUsage,
): RunTokenUsage {
  const inputTokens = Math.max(0, current.inputTokens - baseline.inputTokens);
  const cacheReadTokens = Math.min(inputTokens, Math.max(0, current.cacheReadTokens - baseline.cacheReadTokens));
  const cacheWriteTokens = Math.max(0, current.cacheWriteTokens - baseline.cacheWriteTokens);
  const uncachedInputTokens = Math.max(0, inputTokens - cacheReadTokens);
  const outputTokens = Math.max(0, current.outputTokens - baseline.outputTokens);
  const reasoningTokens = Math.max(0, current.reasoningTokens - baseline.reasoningTokens);
  const rawTotalDelta = Math.max(0, current.totalTokens - baseline.totalTokens);
  const totalTokens = Math.max(rawTotalDelta, inputTokens + outputTokens + reasoningTokens);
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

function addCodexTokenUsage(
  acc: RunTokenUsage | undefined,
  delta: RunTokenUsage,
): RunTokenUsage {
  if (!acc) return { ...delta };
  const inputTokens = acc.inputTokens + delta.inputTokens;
  const cacheReadTokens = acc.cacheReadTokens + delta.cacheReadTokens;
  const cacheWriteTokens = acc.cacheWriteTokens + delta.cacheWriteTokens;
  const uncachedInputTokens = Math.max(0, inputTokens - cacheReadTokens);
  const outputTokens = acc.outputTokens + delta.outputTokens;
  const reasoningTokens = acc.reasoningTokens + delta.reasoningTokens;
  const totalTokens = Math.max(acc.totalTokens + delta.totalTokens, inputTokens + outputTokens + reasoningTokens);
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

function isImageGenerationItem(item: Record<string, unknown>, itemType: string): boolean {
  return (
    itemType === "imageGeneration" ||
    itemType === "image_generation" ||
    itemType === "image_generation_call" ||
    (itemType === "Extension" && item.kind === "image_gen.generation")
  );
}

function extractImageGenerationFailureText(failure: unknown): string | undefined {
  if (!failure) return undefined;
  if (typeof failure === "string" && failure.trim()) return failure.trim();
  if (typeof failure === "object") {
    const rec = failure as Record<string, unknown>;
    const type = typeof rec.type === "string" ? rec.type : "";
    const msg = typeof rec.message === "string" ? rec.message : "";
    if (type && msg) return `${type}: ${msg}`;
    if (msg) return msg;
    if (type === "usageLimitExceeded") return "图片生成额度已达上限 (usageLimitExceeded)";
    if (type) return type;
  }
  return undefined;
}

function joinTextSegments(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    return v
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
          return (item as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * Drives `codex app-server --stdio` over newline-delimited JSON-RPC 2.0 (v2 protocol),
 * emitting real-time text/thinking deltas and structured tool/turn trace events.
 */
export function driveCodexAppServerProcess(
  child: ChildProcess,
  options: CodexAppServerOptions,
): CodexAppServerHandle {
  let nextId = 1;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let closed = false;
  let cancelled = false;
  let turnDispatched = false;
  let turnActive = false;
  let turnCompleted = false;
  let turnIndex = 0;
  let lineBuf = "";
  let actuallyResumedSession = false;
  let threadUsageBaseline: RunTokenUsage | null = null;
  let latestUsage: RunTokenUsage | undefined;
  let latestContextTokens: number | undefined;
  const pending = new Map<number, PendingRpc>();
  const activeServerElicitations = new Map<string, string>();
  const startedToolItems = new Map<string, number>();
  const startedItemsById = new Map<string, Record<string, unknown>>();
  const agentMessageDeltas = new Map<string, string>();
  const reasoningDeltas = new Map<string, string>();
  const completedAgentItems = new Set<string>();
  const completedReasoningItems = new Set<string>();
  const replyTracker = createReplySegmentTracker();

  let resolveTurnCompletion: ((turn: Record<string, unknown>) => void) | null = null;
  let rejectTurnCompletion: ((err: Error) => void) | null = null;
  const turnCompletionPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveTurnCompletion = resolve;
    rejectTurnCompletion = reject;
  });
  // Prevent unhandled rejection if child exits or is cancelled before turnCompletionPromise is awaited.
  turnCompletionPromise.catch(() => {});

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
        reject(new Error("codex app-server 传输已关闭"));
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

  const handleServerRequest = async (id: unknown, method: string, params: Record<string, unknown>) => {
    if (COMMAND_APPROVAL_METHODS.has(method) || FILE_CHANGE_APPROVAL_METHODS.has(method)) {
      const isCommand = COMMAND_APPROVAL_METHODS.has(method);
      const itemId =
        typeof params.itemId === "string"
          ? params.itemId
          : typeof params.callId === "string"
            ? params.callId
            : "";
      const allowed = isCommand
        ? options.onApprovalRequest({
            protocol: "codex",
            kind: "command",
            command: extractCodexCommand(params, startedItemsById.get(itemId)),
          })
        : options.onApprovalRequest({ protocol: "codex", kind: "file_write" });
      if (closed || cancelled) return;
      writeJsonLine({ jsonrpc: "2.0", id, result: { decision: allowed ? "accept" : "decline" } });
      return;
    }
    if (method === "item/tool/requestUserInput") {
      const fields = parseCodexUserInputQuestions(params.questions);
      if (fields.length === 0 || !options.onElicitationRequest) {
        writeJsonLine({ jsonrpc: "2.0", id, result: { answers: {} } });
        return;
      }
      const itemId =
        typeof params.itemId === "string" && params.itemId.trim()
          ? params.itemId.trim()
          : `codex-question-${turnIndex}-${Date.now()}`;
      const turn = Math.max(1, turnIndex);
      const startedAt = Date.now();
      replyTracker.onToolCall("request_user_input");
      const inp = formatToolInputBounded({ questions: params.questions });
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turn,
        callId: itemId,
        toolName: "request_user_input",
        category: "other",
        summary: fields.length === 1 ? fields[0]!.title.slice(0, 90) : `${fields.length} 个问题`,
        ...(inp.text !== undefined ? { inputText: inp.text } : {}),
        ...(inp.truncated ? { inputTruncated: true } : {}),
      });

      const reqKey = String(id);
      const message =
        fields.length === 1 ? fields[0]!.title : `模型有 ${fields.length} 个问题需要你确认`;
      let response: ElicitationResponsePayload;
      try {
        response = await options.onElicitationRequest({
          toolCallId: itemId,
          mode: "form",
          source: "codex_user_input",
          message,
          fields,
          onCreated: (eid) => {
            activeServerElicitations.set(reqKey, eid);
          },
        });
      } catch {
        response = { action: "cancel" };
      } finally {
        activeServerElicitations.delete(reqKey);
      }

      if (closed || cancelled) return;
      const answers = buildCodexUserInputAnswers(fields, response);
      writeJsonLine({ jsonrpc: "2.0", id, result: { answers } });
      const summary = formatElicitationAnswerSummary(fields, response);
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId: itemId,
        toolName: "request_user_input",
        category: "other",
        summary: fields.length === 1 ? fields[0]!.title.slice(0, 90) : `${fields.length} 个问题`,
        output: summary,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
      return;
    }

    if (method === "mcpServer/elicitation/request") {
      if (!options.onElicitationRequest) {
        writeJsonLine({ jsonrpc: "2.0", id, result: { action: "decline", content: null, _meta: null } });
        return;
      }
      const mode = typeof params.mode === "string" ? params.mode : "";
      const serverName =
        typeof params.serverName === "string" && params.serverName.trim() ? params.serverName.trim() : undefined;
      const message = typeof params.message === "string" ? params.message : "";
      const reqKey = String(id);

      if (mode === "url") {
        const safeUrl = parseSafeHttpUrl(params.url);
        if (!safeUrl) {
          writeJsonLine({ jsonrpc: "2.0", id, result: { action: "cancel", content: null, _meta: null } });
          return;
        }
        let response: ElicitationResponsePayload;
        try {
          response = await options.onElicitationRequest({
            mode: "url",
            source: "codex_mcp_elicitation",
            url: safeUrl,
            ...(serverName ? { serverName } : {}),
            message: message || (serverName ? `${serverName} 需要你完成网页授权` : "需要你完成网页授权"),
            onCreated: (eid) => {
              activeServerElicitations.set(reqKey, eid);
            },
          });
        } catch {
          response = { action: "cancel" };
        } finally {
          activeServerElicitations.delete(reqKey);
        }
        if (closed || cancelled) return;
        writeJsonLine({
          jsonrpc: "2.0",
          id,
          result: { action: response.action, content: null, _meta: null },
        });
        return;
      }

      const requestedSchema =
        params.requestedSchema && typeof params.requestedSchema === "object" && !Array.isArray(params.requestedSchema)
          ? (params.requestedSchema as Record<string, unknown>)
          : null;
      if (
        (mode !== "form" && mode !== "openai/form" && mode !== "openaiForm") ||
        !requestedSchema
      ) {
        writeJsonLine({ jsonrpc: "2.0", id, result: { action: "cancel", content: null, _meta: null } });
        return;
      }

      let response: ElicitationResponsePayload;
      try {
        response = await options.onElicitationRequest({
          mode: "form",
          source: "codex_mcp_elicitation",
          ...(serverName ? { serverName } : {}),
          message: message || (serverName ? `${serverName} 请求补充信息` : "需要你补充表单信息"),
          requestedSchema,
          onCreated: (eid) => {
            activeServerElicitations.set(reqKey, eid);
          },
        });
      } catch {
        response = { action: "cancel" };
      } finally {
        activeServerElicitations.delete(reqKey);
      }

      if (closed || cancelled) return;
      writeJsonLine({
        jsonrpc: "2.0",
        id,
        result: {
          action: response.action,
          content: response.action === "accept" ? (response.content ?? {}) : null,
          _meta: null,
        },
      });
      return;
    }

    writeJsonLine({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    });
  };

  const handleItemStarted = (item: Record<string, unknown>) => {
    const itemType = typeof item.type === "string" ? item.type : "";
    const callId = typeof item.id === "string" ? item.id : `codex-item-${turnIndex}-${Date.now()}`;
    if (typeof item.id === "string" && item.id) {
      startedItemsById.set(item.id, item);
    }
    const turn = Math.max(1, turnIndex);

    if (itemType === "commandExecution") {
      replyTracker.onToolCall("exec");
      startedToolItems.set(callId, Date.now());
      const command = typeof item.command === "string" ? item.command : "";
      const mgsCommand = extractMgsCommand("bash", { command });
      const inp = formatToolInputBounded({ command });
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turn,
        callId,
        toolName: "exec",
        category: mgsCommand ? "mgs_cli" : "bash",
        summary: command.replace(/\s+/g, " ").trim().slice(0, 90),
        ...(inp.text !== undefined ? { inputText: inp.text } : {}),
        ...(inp.truncated ? { inputTruncated: true } : {}),
        ...(mgsCommand ? { mgsCommand } : {}),
      });
      return;
    }

    if (itemType === "mcpToolCall" || itemType === "dynamicToolCall") {
      const toolName = typeof item.tool === "string" ? item.tool : "mcp_tool";
      replyTracker.onToolCall(toolName);
      startedToolItems.set(callId, Date.now());
      const argsObj = item.arguments;
      const mgsCommand = extractMgsCommand(toolName, argsObj);
      const files = extractTouchedFiles(toolName, argsObj).all;
      const inp = formatToolInputBounded(argsObj);
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turn,
        callId,
        toolName,
        category: mgsCommand ? "mgs_cli" : "mcp",
        summary: summarizeToolInput(argsObj),
        ...(inp.text !== undefined ? { inputText: inp.text } : {}),
        ...(inp.truncated ? { inputTruncated: true } : {}),
        ...(files.length > 0 ? { filesTouched: files } : {}),
        ...(mgsCommand ? { mgsCommand } : {}),
      });
      return;
    }

    if (itemType === "webSearch") {
      replyTracker.onToolCall("web_search");
      startedToolItems.set(callId, Date.now());
      const query = typeof item.query === "string" ? item.query : "";
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turn,
        callId,
        toolName: "web_search",
        category: "web",
        summary: query.slice(0, 90),
      });
      return;
    }

    if (isImageGenerationItem(item, itemType)) {
      replyTracker.onToolCall("image_gen");
      startedToolItems.set(callId, Date.now());
      const prompt =
        typeof item.revisedPrompt === "string"
          ? item.revisedPrompt
          : typeof item.revised_prompt === "string"
            ? item.revised_prompt
            : "";
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turn,
        callId,
        toolName: "image_gen",
        category: "media",
        summary: prompt.replace(/\s+/g, " ").trim().slice(0, 90) || "生成图片",
      });
      return;
    }

    if (itemType === "imageView" || itemType === "image_view") {
      replyTracker.onToolCall("view_image");
      startedToolItems.set(callId, Date.now());
      const imgPath = typeof item.path === "string" ? item.path.trim() : "";
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turn,
        callId,
        toolName: "view_image",
        category: "read",
        summary: imgPath.slice(0, 90) || "查看图片",
        ...(imgPath ? { filesTouched: [imgPath] } : {}),
      });
    }
  };

  const handleItemCompleted = (item: Record<string, unknown>) => {
    const itemType = typeof item.type === "string" ? item.type : "";
    const callId = typeof item.id === "string" ? item.id : `codex-item-${turnIndex}`;
    startedItemsById.delete(callId);
    const turn = Math.max(1, turnIndex);
    const startedAt = startedToolItems.get(callId);
    if (startedAt !== undefined) startedToolItems.delete(callId);
    const startedAtMs = typeof item.startedAtMs === "number" && Number.isFinite(item.startedAtMs) ? item.startedAtMs : undefined;
    const completedAtMs =
      typeof item.completedAtMs === "number" && Number.isFinite(item.completedAtMs) ? item.completedAtMs : undefined;
    const itemSpanDuration =
      startedAtMs !== undefined && completedAtMs !== undefined && completedAtMs >= startedAtMs
        ? Math.round(completedAtMs - startedAtMs)
        : undefined;
    const rawReportedDuration =
      typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0
        ? Math.round(item.durationMs)
        : typeof item.duration_ms === "number" && Number.isFinite(item.duration_ms) && item.duration_ms >= 0
          ? Math.round(item.duration_ms)
          : itemSpanDuration;
    const wallClockDuration = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;
    const durationMs =
      rawReportedDuration !== undefined && rawReportedDuration > 0
        ? rawReportedDuration
        : wallClockDuration !== undefined && wallClockDuration > 0
          ? wallClockDuration
          : rawReportedDuration ?? wallClockDuration;

    if (itemType === "agentMessage") {
      completedAgentItems.add(callId);
      const asyncQuestions = parseCodexAsyncQuestions(item.questions);
      const rawText = typeof item.text === "string" ? item.text : agentMessageDeltas.get(callId) ?? "";
      agentMessageDeltas.delete(callId);
      const rawPhase = typeof item.phase === "string" ? item.phase : undefined;
      const phase =
        rawPhase === "commentary" || rawPhase === "final_answer" ? rawPhase : undefined;
      const clean = rawText.trim();
      if (asyncQuestions.length > 0) {
        options.onStructuredQuestions?.(asyncQuestions);
      } else if (clean.length > 0) {
        // 后续有实质文本且未附带问题的助手消息应覆盖清除先前问题；
        // 但保留 Codex 0.178+ 在 turn/completed 前附带的空文本占位 agentMessage 之前已捕获的问题。
        options.onStructuredQuestions?.([]);
      }
      if (!clean) return;
      const bounded = formatTraceTextBounded(clean);
      options.onTraceEvent?.({
        type: "assistant.message",
        turnIndex: turn,
        text: bounded.text,
        ...(phase ? { phase } : {}),
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      options.onDisplayText?.(`${clean}\n`);
      replyTracker.pushAssistantMessage(clean, phase);
      return;
    }

    if (itemType === "reasoning") {
      completedReasoningItems.add(callId);
      const summaryTxt = joinTextSegments(item.summary).trim();
      const contentTxt = joinTextSegments(item.content).trim();
      const rawThink = contentTxt || summaryTxt || (reasoningDeltas.get(callId) ?? "").trim();
      reasoningDeltas.delete(callId);
      if (!rawThink) return;
      const bounded = formatTraceTextBounded(rawThink);
      options.onTraceEvent?.({
        type: "thinking",
        turnIndex: turn,
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      options.onDisplayText?.(`💭 ${rawThink}\n`);
      return;
    }

    if (itemType === "commandExecution") {
      const command = typeof item.command === "string" ? item.command : "";
      const rawOut = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
      const mgsCommand = extractMgsCommand("bash", { command });
      const cat = mgsCommand ? "mgs_cli" : "bash";
      const summary = command.replace(/\s+/g, " ").trim().slice(0, 90);
      if (startedAt === undefined) {
        const inp = formatToolInputBounded({ command });
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turn,
          callId,
          toolName: "exec",
          category: cat,
          summary,
          ...(inp.text !== undefined ? { inputText: inp.text } : {}),
          ...(inp.truncated ? { inputTruncated: true } : {}),
          ...(mgsCommand ? { mgsCommand } : {}),
        });
      }
      const boundedOut = formatToolOutputBounded(rawOut);
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId,
        toolName: "exec",
        category: cat,
        summary,
        ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
        ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
        ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
        ...(exitCode !== null && exitCode !== 0 ? { isError: true } : {}),
        exitCode,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(mgsCommand ? { mgsCommand } : {}),
      });
      options.onDisplayText?.(`exec: ${summary}\n`);
      return;
    }

    if (itemType === "mcpToolCall" || itemType === "dynamicToolCall") {
      const toolName = typeof item.tool === "string" ? item.tool : "mcp_tool";
      const argsObj = item.arguments;
      const mgsCommand = extractMgsCommand(toolName, argsObj);
      const files = extractTouchedFiles(toolName, argsObj).all;
      const summary = summarizeToolInput(argsObj);
      if (startedAt === undefined) {
        const inp = formatToolInputBounded(argsObj);
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turn,
          callId,
          toolName,
          category: mgsCommand ? "mgs_cli" : "mcp",
          summary,
          ...(inp.text !== undefined ? { inputText: inp.text } : {}),
          ...(inp.truncated ? { inputTruncated: true } : {}),
          ...(files.length > 0 ? { filesTouched: files } : {}),
          ...(mgsCommand ? { mgsCommand } : {}),
        });
      }
      const boundedOut = formatToolOutputBounded(item.error ?? item.result ?? item.contentItems);
      const isError = Boolean(item.error) || item.status === "failed" || item.success === false;
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId,
        toolName,
        category: mgsCommand ? "mgs_cli" : "mcp",
        summary,
        ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
        ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
        ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
        ...(isError ? { isError: true } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(files.length > 0 ? { filesTouched: files } : {}),
        ...(mgsCommand ? { mgsCommand } : {}),
      });
      options.onDisplayText?.(`🔧 调用工具: ${toolName}\n`);
      return;
    }

    if (itemType === "webSearch") {
      const query = typeof item.query === "string" ? item.query : "";
      if (startedAt === undefined) {
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turn,
          callId,
          toolName: "web_search",
          category: "web",
          summary: query.slice(0, 90),
        });
      }
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId,
        toolName: "web_search",
        category: "web",
        summary: query.slice(0, 90),
      });
      options.onDisplayText?.(`🔧 web_search (${query.slice(0, 90)})\n`);
      return;
    }

    if (itemType === "fileChange") {
      replyTracker.onToolCall("file_change");
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const files = changes
        .map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "") : ""))
        .filter(Boolean);
      const summary = files.slice(0, 3).join(", ") + (files.length > 3 ? ` (+${files.length - 3})` : "");
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId,
        toolName: "file_change",
        category: "write",
        summary,
        output: summary,
        ...(files.length > 0 ? { filesTouched: files } : {}),
      });
      return;
    }

    if (isImageGenerationItem(item, itemType)) {
      replyTracker.onToolCall("image_gen");
      const revisedPrompt =
        typeof item.revisedPrompt === "string"
          ? item.revisedPrompt.trim()
          : typeof item.revised_prompt === "string"
            ? item.revised_prompt.trim()
            : "";
      const savedPath =
        typeof item.savedPath === "string" && item.savedPath.trim()
          ? item.savedPath.trim()
          : typeof item.saved_path === "string" && item.saved_path.trim()
            ? item.saved_path.trim()
            : undefined;
      const base64Data =
        typeof item.result === "string" && item.result.trim().length > 64 ? item.result.trim() : undefined;
      const fileId =
        typeof item.fileId === "string" && item.fileId.trim()
          ? item.fileId.trim()
          : typeof item.file_id === "string" && item.file_id.trim()
            ? item.file_id.trim()
            : undefined;
      const failureText = extractImageGenerationFailureText(item.failure);
      const statusStr = typeof item.status === "string" ? item.status.toLowerCase() : "";
      const isError = Boolean(failureText) || statusStr === "failed" || statusStr === "error";
      const summary = revisedPrompt.replace(/\s+/g, " ").trim().slice(0, 90) || "生成图片";

      if (startedAt === undefined) {
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turn,
          callId,
          toolName: "image_gen",
          category: "media",
          summary,
          ...(revisedPrompt ? { inputText: revisedPrompt } : {}),
        });
      }
      const outputText = isError
        ? failureText || "图片生成失败"
        : savedPath || (base64Data ? "图片已生成" : fileId ? `远程图片 fileId: ${fileId}（未提供本地文件或内联图像数据）` : "图片已生成");
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId,
        toolName: "image_gen",
        category: "media",
        summary,
        output: outputText,
        ...(isError ? { isError: true } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(savedPath ? { filesTouched: [savedPath] } : {}),
      });
      if (!isError && (savedPath || base64Data)) {
        options.onGeneratedMedia?.({
          ...(savedPath ? { savedPath } : {}),
          ...(base64Data ? { base64Data } : {}),
          ...(revisedPrompt ? { caption: revisedPrompt } : {}),
          origin: "codex_image_gen",
        });
      }
      options.onDisplayText?.(
        isError ? `❌ image_gen: ${outputText}\n` : `🖼️ 生成图片: ${savedPath ?? (fileId && !base64Data ? outputText : summary)}\n`,
      );
      return;
    }

    if (itemType === "imageView" || itemType === "image_view") {
      replyTracker.onToolCall("view_image");
      const imgPath = typeof item.path === "string" ? item.path.trim() : "";
      const summary = imgPath.slice(0, 90) || "查看图片";
      if (startedAt === undefined) {
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turn,
          callId,
          toolName: "view_image",
          category: "read",
          summary,
          ...(imgPath ? { filesTouched: [imgPath] } : {}),
        });
      }
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turn,
        callId,
        toolName: "view_image",
        category: "read",
        summary,
        ...(imgPath ? { output: imgPath, filesTouched: [imgPath] } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      options.onDisplayText?.(`🖼️ view_image (${summary})\n`);
      return;
    }

    if (itemType === "contextCompaction") {
      options.onTraceEvent?.({
        type: "context.compaction",
        turnIndex: turn,
        mode: "explicit",
      });
    }
  };

  const handleNotification = (method: string, params: Record<string, unknown>) => {
    if (method === "turn/started") {
      turnIndex += 1;
      const tObj = params.turn && typeof params.turn === "object" ? (params.turn as Record<string, unknown>) : null;
      if (tObj && typeof tObj.id === "string") turnId = tObj.id;
      if (!turnCompleted && !cancelled && !closed) {
        turnActive = true;
      }
      options.onTraceEvent?.({ type: "turn.start", turnIndex });
      return;
    }

    if (method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      if (!delta) return;
      if (itemId) {
        agentMessageDeltas.set(itemId, (agentMessageDeltas.get(itemId) ?? "") + delta);
      }
      options.onDelta?.("text", delta);
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      if (!delta) return;
      if (itemId) {
        reasoningDeltas.set(itemId, (reasoningDeltas.get(itemId) ?? "") + delta);
      }
      options.onDelta?.("thinking", delta);
      return;
    }

    if (method === "item/started" && params.item && typeof params.item === "object") {
      handleItemStarted(params.item as Record<string, unknown>);
      return;
    }

    if (method === "item/completed" && params.item && typeof params.item === "object") {
      handleItemCompleted(params.item as Record<string, unknown>);
      return;
    }

    if (method === "thread/tokenUsage/updated" && params.tokenUsage && typeof params.tokenUsage === "object") {
      const tu = params.tokenUsage as Record<string, unknown>;
      const total = tu.total && typeof tu.total === "object" ? (tu.total as Record<string, unknown>) : null;
      const last = tu.last && typeof tu.last === "object" ? (tu.last as Record<string, unknown>) : null;
      const normalizedTotal = total ? normalizeCodexTokenUsage(total) : undefined;
      const normalizedLast = last ? normalizeCodexTokenUsage(last) : undefined;

      // thread/resume 可能在 turn/start 之前先推送历史累计 total；将其记作本轮基线而不计入本轮用量。
      if (!turnDispatched) {
        if (normalizedTotal) {
          threadUsageBaseline = normalizedTotal;
        }
        return;
      }

      let runUsage: RunTokenUsage | undefined;
      if (normalizedTotal) {
        if (threadUsageBaseline === null) {
          if (actuallyResumedSession && normalizedLast && normalizedTotal.totalTokens >= normalizedLast.totalTokens) {
            threadUsageBaseline = subtractCodexTokenUsage(normalizedTotal, normalizedLast);
          } else {
            threadUsageBaseline = {
              inputTokens: 0,
              uncachedInputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
            };
          }
        }
        runUsage = subtractCodexTokenUsage(normalizedTotal, threadUsageBaseline);
      } else if (normalizedLast) {
        runUsage = addCodexTokenUsage(latestUsage, normalizedLast);
      }

      if (runUsage && runUsage.totalTokens > 0) {
        latestUsage = runUsage;
        options.onUsage?.(runUsage, Math.max(1, turnIndex));
      }
      const lastInput = last ? toSafeCount(last.inputTokens ?? last.input_tokens) : 0;
      if (lastInput > 0) latestContextTokens = lastInput;
      if (lastInput > 0 || (runUsage && runUsage.totalTokens > 0)) {
        options.onContextUsage?.({
          ...(lastInput > 0 ? { contextTokens: lastInput } : {}),
          ...(runUsage && runUsage.totalTokens > 0 ? { usage: runUsage } : {}),
        });
      }
      return;
    }

    if (method === "serverRequest/resolved") {
      if (params.requestId !== undefined && params.requestId !== null) {
        const reqKey = String(params.requestId);
        const eid = activeServerElicitations.get(reqKey);
        if (eid) {
          activeServerElicitations.delete(reqKey);
          options.onCancelElicitation?.(eid, "server_resolved");
        }
      }
      return;
    }

    if (method === "thread/name/updated") {
      const eventThreadId = typeof params.threadId === "string" ? params.threadId : undefined;
      const rawName = typeof params.threadName === "string" ? params.threadName.trim() : "";
      if (rawName && (!eventThreadId || !threadId || eventThreadId === threadId)) {
        options.onSessionTitle?.(rawName);
      }
      return;
    }

    if (method === "turn/completed") {
      turnCompleted = true;
      turnActive = false;
      const tObj = (params.turn && typeof params.turn === "object" ? params.turn : {}) as Record<string, unknown>;
      resolveTurnCompletion?.(tObj);
      return;
    }

    if (method === "error") {
      const errObj = params.error && typeof params.error === "object" ? (params.error as Record<string, unknown>) : null;
      const msg =
        typeof errObj?.message === "string"
          ? errObj.message
          : typeof params.message === "string"
            ? params.message
            : "";
      if (msg && params.willRetry !== true) {
        options.onWarning?.(`[codex] ${msg}\n`);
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

    if (hasId && hasMethod) {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
      void handleServerRequest(msg.id, String(msg.method), params);
      return;
    }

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

    if (hasMethod) {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
      handleNotification(String(msg.method), params);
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
    rejectTurnCompletion?.(err);
  };

  child.stdout?.on("data", onStdoutData);

  const onExitOrClose = (code: number | null) => {
    closed = true;
    turnActive = false;
    turnCompleted = true;
    rejectAllPending(new Error(`codex app-server exited unexpectedly (code=${code ?? "null"})`));
  };
  const onChildError = (err: Error) => {
    closed = true;
    turnActive = false;
    turnCompleted = true;
    rejectAllPending(err);
  };
  child.once("close", onExitOrClose);
  child.once("error", onChildError);

  const cleanupChild = () => {
    closed = true;
    turnActive = false;
    turnCompleted = true;
    for (const req of pending.values()) {
      req.reject(new Error("codex app-server session finished"));
    }
    pending.clear();
    child.stdout?.off("data", onStdoutData);
    child.off("close", onExitOrClose);
    child.off("error", onChildError);
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors.
    }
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
      await sendRequest("initialize", {
        clientInfo: { name: "mangosteen", title: "Mangosteen", version: "5.0.0" },
        capabilities: { experimentalApi: true },
      });
      writeJsonLine({ jsonrpc: "2.0", method: "initialized" });

      const resolvedModel = options.model && options.model !== "default" ? options.model : undefined;
      const {
        sandbox: sandboxMode,
        approvalPolicy: initialApprovalPolicy,
        sandboxPolicy,
      } = resolveCodexNativePolicies(
        options.permissionPolicy,
        options.externalSandboxActive,
        Boolean(options.onElicitationRequest),
      );
      let effectiveApprovalPolicy: CodexNativeApprovalPolicy = initialApprovalPolicy;

      const sendWithApprovalFallback = async <T>(
        method: string,
        buildParams: (policy: CodexNativeApprovalPolicy) => Record<string, unknown>,
      ): Promise<T> => {
        try {
          return await sendRequest<T>(method, buildParams(effectiveApprovalPolicy));
        } catch (err) {
          if (effectiveApprovalPolicy !== "never" && !closed && isGranularApprovalRejected(err)) {
            effectiveApprovalPolicy = "never";
            return await sendRequest<T>(method, buildParams("never"));
          }
          throw err;
        }
      };

      let threadResult: Record<string, unknown> | null = null;
      if (options.resumedSessionId) {
        try {
          const resumed = await sendWithApprovalFallback<Record<string, unknown>>("thread/resume", (policy) => ({
            threadId: options.resumedSessionId,
            cwd: options.cwd,
            approvalPolicy: policy,
            sandbox: sandboxMode,
            ...(resolvedModel ? { model: resolvedModel } : {}),
          }));
          if (resumed?.thread && typeof (resumed.thread as Record<string, unknown>).id === "string") {
            threadResult = resumed;
            actuallyResumed = true;
            actuallyResumedSession = true;
          }
        } catch (err) {
          // 仅“会话不存在/过期”可透明新建；传输中断必须向上抛出并标记握手失败。
          if (closed) throw err;
        }
      }

      if (!threadResult) {
        if (options.resumedSessionId) {
          actuallyResumed = false;
          options.onWarning?.("[mangosteen] ⚠️ Codex 原生会话已失效，已自动切换为完整交接上下文重建会话\n");
        }
        threadResult = await sendWithApprovalFallback<Record<string, unknown>>("thread/start", (policy) => ({
          cwd: options.cwd,
          approvalPolicy: policy,
          sandbox: sandboxMode,
          ...(resolvedModel ? { model: resolvedModel } : {}),
        }));
      }

      const threadObj = (threadResult?.thread && typeof threadResult.thread === "object"
        ? threadResult.thread
        : {}) as Record<string, unknown>;
      const resolvedThreadId = typeof threadObj.id === "string" ? threadObj.id : undefined;
      if (!resolvedThreadId) {
        throw new Error("codex app-server thread/start did not return thread.id");
      }
      threadId = resolvedThreadId;
      options.onSessionId?.(threadId);

      const approvalDisplay =
        typeof effectiveApprovalPolicy === "string" ? effectiveApprovalPolicy : "granular(mcp_elicitations)";
      options.onDisplayText?.(
        `⚡ Codex App-Server 引擎已就绪 (model: ${resolvedModel ?? "default"}, thread: ${threadId}, sandbox: ${sandboxPolicy.type === "externalSandbox" ? "mangosteen" : sandboxMode}, approval: ${approvalDisplay})\n`,
      );

      turnDispatched = true;
      const resolvedFallbackPrompt =
        actuallyResumed === false && options.fallbackFreshPrompt
          ? typeof options.fallbackFreshPrompt === "function"
            ? options.fallbackFreshPrompt()
            : options.fallbackFreshPrompt
          : undefined;
      const usingFreshFallback = Boolean(resolvedFallbackPrompt);
      const effectivePrompt = resolvedFallbackPrompt ?? options.prompt;
      const effectiveInputImages =
        usingFreshFallback && options.fallbackInputImages ? options.fallbackInputImages : (options.inputImages ?? []);
      const turnInput: Array<Record<string, unknown>> = [{ type: "text", text: effectivePrompt }];
      for (const imgPath of effectiveInputImages) {
        if (!imgPath || !fs.existsSync(imgPath)) continue;
        turnInput.push({ type: "localImage", path: imgPath });
      }
      const turnRes = await sendWithApprovalFallback<Record<string, unknown>>("turn/start", (policy) => ({
        threadId,
        cwd: options.cwd,
        approvalPolicy: policy,
        sandboxPolicy,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(options.reasoningEffort ? { effort: options.reasoningEffort } : {}),
        input: turnInput,
      }));
      const startedTurnObj = (turnRes?.turn && typeof turnRes.turn === "object"
        ? turnRes.turn
        : {}) as Record<string, unknown>;
      if (typeof startedTurnObj.id === "string") {
        turnId = startedTurnObj.id;
        if (!turnCompleted && !cancelled && !closed) {
          turnActive = true;
        }
      }

      const completedTurn = await turnCompletionPromise;
      if (lineBuf.trim()) {
        handleLine(lineBuf);
        lineBuf = "";
      }

      // Flush any trailing deltas if item/completed was skipped for an item.
      for (const [itemId, text] of agentMessageDeltas.entries()) {
        if (completedAgentItems.has(itemId)) continue;
        const clean = text.trim();
        if (!clean) continue;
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
      agentMessageDeltas.clear();

      for (const [itemId, text] of reasoningDeltas.entries()) {
        if (completedReasoningItems.has(itemId)) continue;
        const clean = text.trim();
        if (!clean) continue;
        const bounded = formatTraceTextBounded(clean);
        options.onTraceEvent?.({
          type: "thinking",
          turnIndex: Math.max(1, turnIndex),
          text: bounded.text,
          ...(bounded.truncated ? { truncated: true } : {}),
        });
      }
      reasoningDeltas.clear();

      const fullReply = replyTracker.buildReply();
      if (fullReply) {
        options.onReplyText?.(fullReply);
      }

      options.onTraceEvent?.({
        type: "turn.end",
        turnIndex: Math.max(1, turnIndex),
        ...(latestContextTokens !== undefined ? { contextTokens: latestContextTokens } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
      });

      const status = typeof completedTurn.status === "string" ? completedTurn.status : "completed";
      cleanupChild();

      if (status === "failed") {
        const errObj =
          completedTurn.error && typeof completedTurn.error === "object"
            ? (completedTurn.error as Record<string, unknown>)
            : null;
        const errMsg = sanitizeOutput(
          typeof errObj?.message === "string" ? errObj.message : "Codex turn failed",
          1500,
        ).text;
        options.onTraceEvent?.({ type: "run.error", message: errMsg });
        options.onDisplayText?.(`❌ ${errMsg}\n`);
        return {
          exitCode: 1,
          sessionId: threadId,
          errorMessage: errMsg,
          ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
        };
      }

      if (status === "interrupted") {
        return {
          exitCode: 130,
          sessionId: threadId,
          errorMessage: "Codex turn interrupted",
          ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
        };
      }

      return {
        exitCode: 0,
        sessionId: threadId,
        ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
      };
    } catch (err) {
      const errMsg = sanitizeOutput(err instanceof Error ? err.message : String(err), 1500).text;
      if (!cancelled) {
        options.onTraceEvent?.({ type: "run.error", message: errMsg });
        options.onDisplayText?.(`❌ ${errMsg}\n`);
      }
      cleanupChild();
      return {
        exitCode: 1,
        sessionId: threadId,
        errorMessage: errMsg,
        handshakeFailed: !turnDispatched && !cancelled,
        ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
      };
    }
  };

  const steer = async (input: { text: string; steerId: string }): Promise<SteerResult> => {
    if (closed || cancelled) {
      return { accepted: false, mode: "native_mid_turn", reason: "not_running" };
    }
    if (!turnDispatched || ((!threadId || !turnId) && !turnCompleted)) {
      return { accepted: false, mode: "native_mid_turn", reason: "initializing" };
    }
    if (!turnActive || turnCompleted || !threadId || !turnId) {
      return { accepted: false, mode: "native_mid_turn", reason: "turn_completed" };
    }
    try {
      await sendRequest("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        clientUserMessageId: input.steerId,
        input: [{ type: "text", text: input.text }],
      });
      return {
        accepted: true,
        mode: "native_mid_turn",
        turnIndex: Math.max(1, turnIndex),
      };
    } catch (err) {
      return {
        accepted: false,
        mode: "native_mid_turn",
        reason: closed || cancelled ? "not_running" : "turn_completed",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  };

  return {
    done: runProtocol(),
    steer,
    cancel: () => {
      cancelled = true;
      turnActive = false;
      turnCompleted = true;
      if (threadId && turnId) {
        const id = nextId++;
        writeJsonLine({
          jsonrpc: "2.0",
          id,
          method: "turn/interrupt",
          params: { threadId, turnId },
        });
      }
      rejectAllPending(new Error("cancelled"));
    },
  };
}
