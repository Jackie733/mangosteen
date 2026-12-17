import type { CapturedGeneratedMedia } from "../media_ingest.ts";
import {
  MAX_TOOL_INPUT_BYTES,
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TRACE_TEXT_BYTES,
  type RunTokenUsage,
  type RunToolCategory,
  type RunTraceEvent,
} from "../../core/types.ts";
import { clipHeadTailUtf8, sanitizeOutput } from "../../core/validate.ts";

export const CLI_NOISE_RE =
  /^Model ".*" is not available right now; using ".*" instead\.?(?: Use \/model to choose another model\.?)?$/i;

const UNSUPPORTED_JSON_FLAG_RE =
  /(?:unknown|unexpected|unrecognized|invalid)\s+(?:option|argument|flag)[^\n]*(?:--json|--format|--output-format|--mode|--include-partial-messages)/i;

export function stripCliNoise(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !CLI_NOISE_RE.test(line.trim()))
    .join("\n");
}

export function isUnsupportedJsonFlagError(text: string): boolean {
  return UNSUPPORTED_JSON_FLAG_RE.test(text);
}

export type PartialTraceEvent =
  | Omit<Extract<RunTraceEvent, { type: "turn.start" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "turn.end" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "thinking" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "tool.start" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "tool.end" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "context.compaction" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "assistant.message" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "raw.line" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "run.error" }>, "seq" | "ts">;

export interface AdapterLineResult {
  events: PartialTraceEvent[];
  displayText: string;
  replyText: string | null;
  /** Optional authoritative reply text that replaces accumulated intermediate commentary chunks. */
  authoritativeReplyText?: string;
  /** Optional generated media captured natively from structured protocol items. */
  generatedMedia?: CapturedGeneratedMedia[];
  /** Optional incremental streaming text delta (ephemeral UI streaming, not persisted per-token). */
  textDelta?: string;
  /** Optional incremental streaming thinking delta (ephemeral UI streaming). */
  thinkingDelta?: string;
  sessionId?: string;
  effectiveModel?: string;
  modelFallback?: boolean;
  /** Authoritative run-level totals emitted by CLIs like qodercn/agy `result`. */
  authoritativeUsage?: RunTokenUsage;
  authoritativeCostUsd?: number;
  authoritativeTurnsCount?: number;
}

export interface HarnessStreamAdapter {
  feedLine(rawLine: string): AdapterLineResult;
  flush(): AdapterLineResult | null;
}

function clipToolSummary(raw: string, isPath: boolean): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat.length <= 90) return flat;
  if (isPath) {
    // Preserve the filename/tail for long absolute paths (e.g. worktree files).
    return `…${flat.slice(-88)}`;
  }
  return flat.slice(0, 90);
}

export function summarizeToolInput(inp: unknown): string {
  if (typeof inp === "string") {
    const trimmed = inp.trim();
    return clipToolSummary(trimmed, trimmed.startsWith("/") && !trimmed.includes(" "));
  }
  if (!inp || typeof inp !== "object") return "";
  const rec = inp as Record<string, unknown>;
  const cmdRaw =
    typeof rec.command === "string"
      ? rec.command
      : typeof rec.cmd === "string"
        ? rec.cmd
        : typeof rec.CommandLine === "string"
          ? rec.CommandLine
          : "";
  if (cmdRaw) return clipToolSummary(cmdRaw, false);

  const pathRaw =
    typeof rec.file_path === "string"
      ? rec.file_path
      : typeof rec.TargetFile === "string"
        ? rec.TargetFile
        : typeof rec.Path === "string"
          ? rec.Path
          : typeof rec.AbsolutePath === "string"
            ? rec.AbsolutePath
            : typeof rec.path === "string"
              ? rec.path
              : typeof rec.DirectoryPath === "string"
                ? rec.DirectoryPath
                : typeof rec.SearchPath === "string"
                  ? rec.SearchPath
                  : "";
  if (pathRaw) return clipToolSummary(pathRaw, true);

  const otherRaw =
    typeof rec.pattern === "string"
      ? rec.pattern
      : typeof rec.Pattern === "string"
        ? rec.Pattern
        : typeof rec.query === "string"
          ? rec.query
          : typeof rec.Query === "string"
            ? rec.Query
            : typeof rec.url === "string"
              ? rec.url
              : typeof rec.Url === "string"
                ? rec.Url
                : "";
  return clipToolSummary(otherRaw, false);
}

export function formatToolInputBounded(inp: unknown): { text?: string; truncated?: boolean } {
  if (inp === undefined || inp === null) return {};
  let raw: string;
  if (typeof inp === "string") {
    raw = inp;
  } else {
    try {
      raw = JSON.stringify(inp, null, 2);
    } catch {
      raw = String(inp);
    }
  }
  if (!raw.trim()) return {};
  const clipped = clipHeadTailUtf8(raw, 10 * 1024, MAX_TOOL_INPUT_BYTES - 10 * 1024);
  return {
    text: clipped.text,
    ...(clipped.truncated ? { truncated: true } : {}),
  };
}

export function formatToolOutputBounded(rawOut: unknown): {
  output?: string;
  outputBytes?: number;
  outputTruncated?: boolean;
} {
  if (rawOut === undefined || rawOut === null) return {};
  let raw: string;
  if (typeof rawOut === "string") {
    raw = rawOut;
  } else if (Array.isArray(rawOut)) {
    const parts = rawOut.map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
        return (item as { text: string }).text;
      }
      try {
        return JSON.stringify(item);
      } catch {
        return String(item);
      }
    });
    raw = parts.join("\n");
  } else {
    try {
      raw = JSON.stringify(rawOut, null, 2);
    } catch {
      raw = String(rawOut);
    }
  }
  const clipped = clipHeadTailUtf8(raw, 20 * 1024, MAX_TOOL_OUTPUT_BYTES - 20 * 1024);
  return {
    output: clipped.text,
    outputBytes: clipped.bytes,
    ...(clipped.truncated ? { outputTruncated: true } : {}),
  };
}

export function formatTraceTextBounded(raw: string): { text: string; truncated: boolean } {
  const head = 40 * 1024;
  const tail = MAX_TRACE_TEXT_BYTES - head;
  const clipped = clipHeadTailUtf8(raw, head, tail);
  return { text: clipped.text, truncated: clipped.truncated };
}

export function extractMgsCommand(toolName: string, input: unknown): string | undefined {
  const lower = toolName.trim().toLowerCase();
  if (/^(?:mcp__.*__)?mgs_(list|get|propose|update_tasks|verify|screenshot)$/.test(lower)) {
    const sub = lower.replace(/^.*mgs_/, "");
    return `mgs_${sub}`;
  }
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    const cmd =
      typeof rec.command === "string"
        ? rec.command
        : typeof rec.cmd === "string"
          ? rec.cmd
          : typeof rec.CommandLine === "string"
            ? rec.CommandLine
            : "";
    const match = /(?:^|[;&|\s(])mgs\s+(propose|verify|tasks|screenshot|get|list|show)\b/.exec(cmd);
    if (match) return `mgs ${match[1]}`;
  } else if (typeof input === "string") {
    const match = /(?:^|[;&|\s(])mgs\s+(propose|verify|tasks|screenshot|get|list|show)\b/.exec(input);
    if (match) return `mgs ${match[1]}`;
  }
  return undefined;
}

export function classifyToolName(toolName: string, input?: unknown): RunToolCategory {
  if (extractMgsCommand(toolName, input)) return "mgs_cli";
  const lower = toolName.trim().toLowerCase();
  if (/^(?:bash|sh|shell|exec|command_execution|run_command|execute|terminal)$/.test(lower)) return "bash";
  if (lower.startsWith("mcp__") || lower.includes("mcp")) return "mcp";
  if (/subagent|invoke_subagent|delegate|spawn_agent|task(?:_tool)?$/.test(lower)) return "subagent";
  if (/web_search|search_web|fetch|read_url|webfetch|browser/.test(lower)) return "web";
  if (/write|edit|replace|patch|file_change|create_file|delete_file|notebookedit|notebook_edit|sed_file/.test(lower)) return "write";
  if (/grep|glob|search|find|list_dir|ls$/.test(lower)) return "search";
  if (/read|view|cat|open_file/.test(lower)) return "read";
  return "other";
}

export function extractTouchedFiles(toolName: string, input: unknown): {
  all: string[];
  read: string[];
  written: string[];
} {
  const cat = classifyToolName(toolName, input);
  const paths: string[] = [];
  const collect = (v: unknown) => {
    if (typeof v === "string" && v.trim() && v.length < 400 && !v.includes("\n")) {
      paths.push(v.trim());
    }
  };
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    collect(rec.file_path);
    collect(rec.path);
    collect(rec.Path);
    collect(rec.AbsolutePath);
    collect(rec.TargetFile);
    collect(rec.target_file);
    collect(rec.targetFile);
    collect(rec.file);
    collect(rec.DirectoryPath);
    collect(rec.SearchPath);
    if (Array.isArray(rec.paths)) for (const p of rec.paths) collect(p);
    if (Array.isArray(rec.files)) for (const p of rec.files) collect(p);
    if (Array.isArray(rec.changes)) {
      for (const ch of rec.changes) {
        if (ch && typeof ch === "object") collect((ch as Record<string, unknown>).path);
      }
    }
  }
  const uniq = Array.from(new Set(paths)).slice(0, 24);
  if (cat === "write") return { all: uniq, read: [], written: uniq };
  if (cat === "read" || cat === "search") return { all: uniq, read: uniq, written: [] };
  return { all: uniq, read: [], written: [] };
}

export function toSafeCount(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

export function normalizeUsageAnthropic(raw: Record<string, unknown>): RunTokenUsage {
  const uncached = toSafeCount(raw.input_tokens ?? raw.inputTokens);
  const cacheRead = toSafeCount(raw.cache_read_input_tokens ?? raw.cacheReadInputTokens ?? raw.cacheRead);
  const cacheWrite = toSafeCount(raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens ?? raw.cacheWrite);
  const output = toSafeCount(raw.output_tokens ?? raw.outputTokens);
  const reasoning = toSafeCount(raw.reasoning_tokens ?? raw.reasoningTokens);
  const inputTokens = uncached + cacheRead + cacheWrite;
  return {
    inputTokens,
    uncachedInputTokens: uncached,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
    totalTokens: inputTokens + output + reasoning,
  };
}

export function normalizeUsageOpenAi(raw: Record<string, unknown>): RunTokenUsage {
  const rawInput = toSafeCount(raw.input_tokens ?? raw.inputTokens);
  const inputDetails = raw.input_tokens_details as Record<string, unknown> | undefined;
  const cacheRead = Math.min(rawInput, toSafeCount(raw.cached_input_tokens ?? raw.cachedInputTokens ?? raw.cache_read_tokens ?? inputDetails?.cached_tokens));
  const uncached = Math.max(0, rawInput - cacheRead);
  const inputTokens = Math.max(rawInput, uncached + cacheRead);
  const rawOutput = toSafeCount(raw.output_tokens ?? raw.outputTokens);
  const outputDetails = raw.output_tokens_details as Record<string, unknown> | undefined;
  // OpenAI output_tokens already includes reasoning; our normalized components are disjoint.
  const reasoning = Math.min(rawOutput, toSafeCount(raw.reasoning_output_tokens ?? raw.reasoningOutputTokens ?? raw.reasoning_tokens ?? outputDetails?.reasoning_tokens));
  const output = rawOutput - reasoning;
  return {
    inputTokens,
    uncachedInputTokens: uncached,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: 0,
    outputTokens: output,
    reasoningTokens: reasoning,
    totalTokens: inputTokens + output + reasoning,
  };
}

/**
 * Normalizes AGY `usage` payloads (`input_tokens` is uncached, `cache_read_tokens` is separate,
 * and `thinking_tokens` is already included in `output_tokens` when `total_tokens === input_tokens + output_tokens`).
 */
export function normalizeUsageAgy(raw: Record<string, unknown>): RunTokenUsage {
  const uncached = toSafeCount(raw.input_tokens ?? raw.inputTokens);
  const cacheRead = toSafeCount(
    raw.cache_read_tokens ?? raw.cacheReadTokens ?? raw.cache_read_input_tokens ?? raw.cacheReadInputTokens,
  );
  const cacheWrite = toSafeCount(
    raw.cache_write_tokens ?? raw.cacheWriteTokens ?? raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens,
  );
  const rawOutput = toSafeCount(raw.output_tokens ?? raw.outputTokens);
  const thinking = toSafeCount(raw.thinking_tokens ?? raw.thinkingTokens ?? raw.reasoning_tokens ?? raw.reasoningTokens);
  const rawTotal = toSafeCount(raw.total_tokens ?? raw.totalTokens);
  const thinkingIncludedInOutput =
    thinking > 0 && (rawTotal === uncached + rawOutput || (rawTotal === 0 && thinking <= rawOutput));
  const output = thinkingIncludedInOutput ? Math.max(0, rawOutput - thinking) : rawOutput;
  const inputTokens = uncached + cacheRead + cacheWrite;
  return {
    inputTokens,
    uncachedInputTokens: uncached,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: thinking,
    totalTokens: inputTokens + output + thinking,
  };
}

export interface PendingToolInfo {
  name: string;
  category: RunToolCategory;
  summary: string;
  startedAt: number;
  files: string[];
  mgsCommand?: string;
  turnIndex?: number;
}

export function emptyResult(sessionId?: string): AdapterLineResult {
  return sessionId !== undefined
    ? { events: [], displayText: "", replyText: null, sessionId }
    : { events: [], displayText: "", replyText: null };
}

export function rawLineResult(
  trimmed: string,
  opts?: { replyText?: string | null; maxLen?: number; displayText?: string; sessionId?: string },
): AdapterLineResult {
  const maxLen = opts?.maxLen ?? 8192;
  return {
    events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(trimmed, maxLen).text }],
    displayText: opts?.displayText ?? `${trimmed}\n`,
    replyText: opts?.replyText ?? null,
    ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
  };
}

export function errorLineResult(msg: string, sessionId?: string): AdapterLineResult {
  return {
    events: [{ type: "run.error", message: sanitizeOutput(msg, 2000).text }],
    displayText: `❌ ${msg}\n`,
    replyText: null,
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

export function parseJsonEventLine(
  rawLine: string,
  opts?: { nonJsonReply?: boolean },
): { evt: Record<string, unknown>; trimmed: string } | { result: AdapterLineResult } {
  const trimmed = rawLine.trim();
  if (!trimmed || CLI_NOISE_RE.test(trimmed)) return { result: emptyResult() };
  if (!trimmed.startsWith("{")) {
    return { result: rawLineResult(trimmed, { replyText: opts?.nonJsonReply ? trimmed : null }) };
  }
  try {
    return { evt: JSON.parse(trimmed) as Record<string, unknown>, trimmed };
  } catch {
    return { result: rawLineResult(trimmed, { replyText: opts?.nonJsonReply ? trimmed : null }) };
  }
}

export function buildTextEvent(
  type: "thinking" | "assistant.message",
  turnIndex: number,
  text: string,
): PartialTraceEvent {
  const bounded = formatTraceTextBounded(text);
  return { type, turnIndex, text: bounded.text, ...(bounded.truncated ? { truncated: true } : {}) };
}

export function formatToolDisplay(toolName: string, summary: string): string {
  return `🔧 调用工具: ${toolName}${summary ? ` (${summary})` : ""}`;
}

export function buildToolStartEvent(opts: {
  turnIndex: number;
  callId: string;
  toolName: string;
  category: RunToolCategory;
  summary: string;
  rawInput?: unknown;
  files?: string[];
  mgsCommand?: string;
}): PartialTraceEvent {
  const inp = opts.rawInput !== undefined ? formatToolInputBounded(opts.rawInput) : {};
  return {
    type: "tool.start",
    turnIndex: opts.turnIndex,
    callId: opts.callId,
    toolName: opts.toolName,
    category: opts.category,
    summary: opts.summary,
    ...(inp.text !== undefined ? { inputText: inp.text } : {}),
    ...(inp.truncated ? { inputTruncated: true } : {}),
    ...(opts.files && opts.files.length > 0 ? { filesTouched: opts.files } : {}),
    ...(opts.mgsCommand ? { mgsCommand: opts.mgsCommand } : {}),
  };
}

export function buildToolEndEvent(opts: {
  turnIndex: number;
  callId: string;
  toolName: string;
  category: RunToolCategory;
  summary: string;
  rawOutput?: unknown;
  isError?: boolean;
  exitCode?: number | null;
  durationMs?: number;
  files?: string[];
  mgsCommand?: string;
}): PartialTraceEvent {
  const boundedOut = opts.rawOutput !== undefined ? formatToolOutputBounded(opts.rawOutput) : {};
  return {
    type: "tool.end",
    turnIndex: opts.turnIndex,
    callId: opts.callId,
    toolName: opts.toolName,
    category: opts.category,
    summary: opts.summary,
    ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
    ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
    ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
    ...(opts.isError ? { isError: true } : {}),
    ...(opts.exitCode !== undefined ? { exitCode: opts.exitCode } : {}),
    ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
    ...(opts.files && opts.files.length > 0 ? { filesTouched: opts.files } : {}),
    ...(opts.mgsCommand ? { mgsCommand: opts.mgsCommand } : {}),
  };
}

export class PendingToolTracker {
  private readonly map = new Map<string, PendingToolInfo>();

  has(callId: string): boolean {
    return this.map.has(callId);
  }

  start(
    turnIndex: number,
    callId: string,
    toolName: string,
    rawInput: unknown,
  ): { event: PartialTraceEvent; display: string; info: PendingToolInfo } {
    const summary = summarizeToolInput(rawInput);
    const category = classifyToolName(toolName, rawInput);
    const files = extractTouchedFiles(toolName, rawInput).all;
    const mgsCommand = extractMgsCommand(toolName, rawInput);
    const info: PendingToolInfo = { name: toolName, category, summary, startedAt: Date.now(), files, mgsCommand, turnIndex };
    this.map.set(callId, info);
    return {
      event: buildToolStartEvent({ turnIndex, callId, toolName, category, summary, rawInput, files, mgsCommand }),
      display: formatToolDisplay(toolName, summary),
      info,
    };
  }

  take(callId: string): PendingToolInfo | undefined {
    const info = this.map.get(callId);
    if (info) this.map.delete(callId);
    return info;
  }

  end(opts: {
    turnIndex: number;
    callId: string;
    fallbackName?: string;
    rawOutput?: unknown;
    isError?: boolean;
    durationMs?: number;
  }): PartialTraceEvent {
    const pending = this.take(opts.callId);
    const durationMs = opts.durationMs ?? (pending ? Math.max(0, Date.now() - pending.startedAt) : undefined);
    return buildToolEndEvent({
      turnIndex: opts.turnIndex,
      callId: opts.callId,
      toolName: pending?.name ?? opts.fallbackName ?? "tool",
      category: pending?.category ?? "other",
      summary: pending?.summary ?? "",
      rawOutput: opts.rawOutput,
      isError: opts.isError,
      durationMs,
      files: pending?.files,
      mgsCommand: pending?.mgsCommand,
    });
  }
}
