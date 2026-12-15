import type { ChildProcess } from "node:child_process";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { MangosteenError } from "../../core/errors.ts";
import type {
  ApprovalKind,
  ElicitationResponsePayload,
  ReasoningEffort,
  RunTokenUsage,
} from "../../core/types.ts";
import { createReplySegmentTracker } from "../../core/reply_segments.ts";
import { sanitizeOutput } from "../../core/validate.ts";
import {
  parseCustomAcpModelId,
  readAcpConfigFile,
  type CustomAcpAgentConfig,
} from "../acp_config.ts";
import type { RunApprovalHandler } from "../approval_policy.ts";
import type { ElicitationRequestInput } from "../elicitation_broker.ts";
import { buildHarnessIsolationArgs } from "../harness_cmd.ts";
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
  HarnessRunDriver,
  RunDriverSession,
  RunPermissionPolicy,
  SteerResult,
} from "./types.ts";

export interface AcpSessionOptions {
  cwd: string;
  prompt: string;
  fallbackFreshPrompt?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  resumedSessionId?: string;
  permissionPolicy: RunPermissionPolicy;
  osSandboxActive?: boolean;
  modelInfo?: DiscoveredModel;
  onActivity?: () => void;
  onSessionId?: (sessionId: string) => void;
  onDelta?: (channel: "text" | "thinking", delta: string) => void;
  onTraceEvent?: (event: PartialTraceEvent) => void;
  onContextUsage?: (update: { contextTokens?: number; usage?: RunTokenUsage }) => void;
  onUsage?: (usage: RunTokenUsage, turnsCount?: number) => void;
  onReplyText?: (text: string) => void;
  onDisplayText?: (text: string) => void;
  onWarning?: (line: string) => void;
  onApprovalRequest: RunApprovalHandler;
  onElicitationRequest?: (req: ElicitationRequestInput) => Promise<ElicitationResponsePayload>;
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
  category: ReturnType<typeof classifyToolName>;
  summary: string;
  startedAt: number;
  files: string[];
  rawInput?: unknown;
  command?: string;
  mgsCommand?: string;
  ended: boolean;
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
 * 写入运行使用 Qoder 的 `yolo` 或 OpenCode 的 `build`。
 */
export function resolveAcpNativeModeCandidates(
  policy: RunPermissionPolicy,
  osSandboxActive: boolean,
): string[] {
  if (policy === "active_review") return osSandboxActive ? ["plan", "yolo", "dontAsk"] : ["plan", "dontAsk"];
  return ["yolo", "build"];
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

function normalizeAcpUsage(raw: Record<string, unknown>): RunTokenUsage | undefined {
  // ACP 契约：inputTokens 是输入总量，cachedRead/Write 为其子集，不能重复相加。
  const inputTokens = toSafeCount(raw.inputTokens ?? raw.input_tokens);
  const cacheRead = toSafeCount(
    raw.cachedReadTokens ?? raw.cached_read_tokens ?? raw.cacheReadTokens ?? raw.cache_read_input_tokens,
  );
  const cacheWrite = toSafeCount(
    raw.cachedWriteTokens ?? raw.cached_write_tokens ?? raw.cacheWriteTokens ?? raw.cache_write_input_tokens,
  );
  const output = toSafeCount(raw.outputTokens ?? raw.output_tokens);
  const reasoning = toSafeCount(
    raw.thoughtTokens ?? raw.thought_tokens ?? raw.reasoningTokens ?? raw.reasoning_tokens,
  );
  const reportedTotal = toSafeCount(raw.totalTokens ?? raw.total_tokens);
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
  const completedRoundReplies: string[] = [];
  const replyTracker = createReplySegmentTracker();
  const pendingSteers: Array<{ steerId: string; text: string }> = [];
  const pending = new Map<number, PendingRpc>();
  const activeTools = new Map<string, ActiveToolState>();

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

    flushBuffers();
    let response: ElicitationResponsePayload;
    try {
      response = await options.onElicitationRequest({
        ...(toolCallId ? { toolCallId } : {}),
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
      flushBuffers();
      ensureTurnStarted();
      const callId =
        typeof update.toolCallId === "string" && update.toolCallId
          ? update.toolCallId
          : `acp-tool-${turnIndex}-${activeTools.size + 1}`;
      if (activeTools.has(callId)) return;
      const rawTitle = typeof update.title === "string" && update.title.trim() ? update.title.trim() : "";
      const toolKind = typeof update.kind === "string" ? update.kind : "";
      const toolName = rawTitle || toolKind || "tool";
      // 仅过滤工具前简短过渡旁白；实质性正文与交互提问工具前的输出保留在正式答复中。
      replyTracker.onToolCall(toolName);
      const rawInput = update.rawInput;
      const summary = summarizeToolInput(rawInput) || rawTitle;
      const category = classifyToolName(toolKind || toolName, rawInput);
      const mgsCommand = extractMgsCommand(toolName, rawInput);
      const files = Array.from(
        new Set([...extractTouchedFiles(toolName, rawInput).all, ...extractLocations(update.locations)]),
      ).slice(0, 24);
      const inp = formatToolInputBounded(rawInput);

      activeTools.set(callId, {
        callId,
        toolName,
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
      return;
    }

    if (kind === "tool_call_update") {
      const callId = typeof update.toolCallId === "string" ? update.toolCallId : "";
      const status = typeof update.status === "string" ? update.status.toLowerCase() : "";
      const existing = callId ? activeTools.get(callId) : undefined;
      const isTerminal = status === "completed" || status === "failed" || status === "cancelled";

      if (!existing && callId) {
        flushBuffers();
        const rawTitle = typeof update.title === "string" && update.title.trim() ? update.title.trim() : "";
        const toolKind = typeof update.kind === "string" ? update.kind : "";
        const toolName = rawTitle || toolKind || "tool";
        replyTracker.onToolCall(toolName);
        const rawInput = update.rawInput;
        const summary = summarizeToolInput(rawInput) || rawTitle;
        const category = classifyToolName(toolKind || toolName, rawInput);
        const mgsCommand = extractMgsCommand(toolName, rawInput);
        const files = Array.from(
          new Set([...extractTouchedFiles(toolName, rawInput).all, ...extractLocations(update.locations)]),
        ).slice(0, 24);
        const inp = formatToolInputBounded(rawInput);
        ensureTurnStarted();
        const created: ActiveToolState = {
          callId,
          toolName,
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
      if (isTerminal && targetTool && !targetTool.ended) {
        targetTool.ended = true;
        const rawOut =
          update.rawOutput !== undefined
            ? update.rawOutput
            : Array.isArray(update.content) && update.content.length > 0
              ? extractAcpContentText(update.content)
              : undefined;
        const boundedOut = formatToolOutputBounded(rawOut);
        const isError = status === "failed" || status === "cancelled";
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

    if (kind === "usage_update") {
      const used = toSafeCount(update.used);
      if (used > 0) {
        latestContextTokens = used;
      }
      const rawUsage =
        update.usage && typeof update.usage === "object" ? (update.usage as Record<string, unknown>) : update;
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
    closed = true;
    runFinished = true;
    promptActive = false;
    rejectAllPending(new Error(`${profile.logName} exited unexpectedly (code=${code ?? "null"})`));
  };
  const onChildError = (err: Error) => {
    closed = true;
    runFinished = true;
    promptActive = false;
    rejectAllPending(err);
  };
  child.once("close", onExitOrClose);
  child.once("error", onChildError);

  const cleanupChild = () => {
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
        protocolVersion: 1,
        clientCapabilities: options.onElicitationRequest ? { elicitation: { form: {} } } : {},
        clientInfo: { name: "mangosteen", version: "5.0.0" },
      });

      let sessionResult: Record<string, unknown> | null = null;
      if (options.resumedSessionId) {
        try {
          const resumed = await sendRequest<Record<string, unknown>>("session/resume", {
            sessionId: options.resumedSessionId,
            cwd: options.cwd,
            mcpServers: [],
          });
          if (resumed && typeof resumed.sessionId === "string" && resumed.sessionId) {
            sessionResult = resumed;
            actuallyResumed = true;
          }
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
        });
      }

      const resolvedSessionId =
        sessionResult && typeof sessionResult.sessionId === "string" ? sessionResult.sessionId : undefined;
      if (!resolvedSessionId) {
        throw new Error(`${profile.logName} session/new did not return a sessionId`);
      }
      sessionId = resolvedSessionId;
      options.onSessionId?.(sessionId);

      const configOptions = Array.isArray(sessionResult.configOptions)
        ? (sessionResult.configOptions as Array<Record<string, unknown>>)
        : [];
      const modelConfig = configOptions.find((c) => c?.id === "model" || c?.category === "model");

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

      if (targetModel && targetModel !== "default") {
        const currentModel = typeof modelConfig?.currentValue === "string" ? modelConfig.currentValue : undefined;
        const allowedModels = Array.isArray(modelConfig?.options)
          ? (modelConfig.options as Array<Record<string, unknown>>)
              .map((o) => (typeof o?.value === "string" ? o.value : typeof o?.id === "string" ? o.id : ""))
              .filter(Boolean)
          : [];
        const modelSupported = allowedModels.length === 0 || allowedModels.includes(targetModel);
        if (modelSupported && currentModel !== targetModel) {
          try {
            await sendRequest("session/set_config_option", {
              sessionId,
              configId: typeof modelConfig?.id === "string" ? modelConfig.id : "model",
              value: targetModel,
            });
          } catch (err) {
            const note = `[mangosteen] ⚠️ ${profile.logName} 切换模型 ${targetModel} 失败，将继续使用当前会话模型 (${err instanceof Error ? err.message : String(err)})\n`;
            options.onWarning?.(note);
          }
        } else if (!modelSupported) {
          options.onWarning?.(
            `[mangosteen] ⚠️ ${profile.logName} 当前会话不支持模型 ${targetModel}，将继续使用当前会话模型\n`,
          );
        }
      }

      const modeConfig = configOptions.find((c) => c?.id === "mode" || c?.category === "mode");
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
            await sendRequest("session/set_config_option", {
              sessionId,
              configId: modeConfig.id,
              value: desiredMode,
            });
          } catch (err) {
            options.onWarning?.(
              `[mangosteen] ⚠️ ${profile.logName} 切换权限模式 ${desiredMode} 失败 (${err instanceof Error ? err.message : String(err)})\n`,
            );
          }
        }
      }

      if (targetEffort) {
        const effortConfig = configOptions.find((c) => {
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
          const effortSupported = allowedValues.length === 0 || allowedValues.includes(targetEffort);
          if (effortSupported && currentEffort !== targetEffort) {
            try {
              await sendRequest("session/set_config_option", {
                sessionId,
                configId: effortConfig.id,
                value: targetEffort,
              });
            } catch (err) {
              const note = `[mangosteen] ⚠️ ${profile.logName} 设置思考深度 ${targetEffort} 失败 (${err instanceof Error ? err.message : String(err)})\n`;
              options.onWarning?.(note);
            }
          }
        }
      }

      options.onDisplayText?.(
        `⚡ ${profile.displayName} 引擎已就绪 (model: ${options.model || "default"}, session: ${sessionId})\n`,
      );

      promptDispatched = true;
      let currentPromptText =
        actuallyResumed === false && options.fallbackFreshPrompt ? options.fallbackFreshPrompt : options.prompt;

      while (true) {
        roundUsage = undefined;
        promptActive = true;
        let promptRes: Record<string, unknown> | null = null;
        let promptErr: unknown = null;
        try {
          promptRes = (await sendRequest("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: currentPromptText }],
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
              output: "cancelled_for_steer",
              isError: true,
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

      cleanupChild();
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
      rpcEligible(ctx),
    resolveSpawn: (ctx) => {
      const bin = ctx.targetHarnessInfo?.executable || profile.defaultExecutable;
      const modelInfo =
        ctx.targetHarnessInfo?.models.find((m) => m.id === ctx.target.model) ??
        ctx.targetHarnessInfo?.models.find(
          (m) => m.effortVariants && Object.values(m.effortVariants).includes(ctx.target.model),
        );
      const args = dedupeArgs([
        ...profile.spawnArgs,
        ...buildHarnessIsolationArgs(profile.harness, ctx.isolateGlobalConfig !== false),
        ...(profile.launchModelArgs?.(ctx.target, modelInfo) ?? []),
      ]);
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
      ["turn", "plan", "heal", "review"].includes(ctx.action) &&
      !ctx.disableRpcStdio,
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
        supportedActions: ["turn", "plan", "heal", "review"],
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
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    resumedSessionId: options.resumedSessionId,
    permissionPolicy: options.permissionPolicy,
    ...(options.osSandboxActive ? { osSandboxActive: true } : {}),
    ...(options.targetModelInfo ? { modelInfo: options.targetModelInfo } : {}),
    onActivity: options.onActivity,
    onSessionId: options.onSessionId,
    onDelta: options.onDelta,
    onTraceEvent: options.onTraceEvent,
    ...(options.onContextUsage ? { onContextUsage: options.onContextUsage } : {}),
    onUsage: (usage, turnsCount) => options.onAuthoritativeTotals({ usage, turnsCount }),
    onReplyText: options.onReplyText,
    onDisplayText: options.onDisplayText,
    onWarning: options.onWarning,
    onApprovalRequest: options.onApprovalRequest,
    ...(options.onElicitationRequest ? { onElicitationRequest: options.onElicitationRequest } : {}),
  };
}
