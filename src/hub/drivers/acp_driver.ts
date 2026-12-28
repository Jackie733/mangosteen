import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isProcessAlive } from "../../core/fs.ts";
import { isProcessGroupAlive } from "../executor/types.ts";
import { createLineFramer } from "./jsonrpc_process.ts";
import {
  formatElicitationAnswerPrompt,
  formatElicitationAnswerSummary,
  parseRecommendedLabel,
  parseSafeHttpUrl,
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
import { getRuntimeBuildMetadata } from "../../core/runtime_binary.ts";
import { sanitizeHarnessSessionTitle, sanitizeOutput } from "../../core/validate.ts";
import {
  parseCustomAcpModelId,
  readAcpConfigFile,
  type CustomAcpAgentConfig,
} from "../acp_config.ts";
import type { RunApprovalHandler } from "../approval_policy.ts";
import type { ElicitationRequestInput, ElicitationResolveSource } from "../elicitation_broker.ts";
import { isSessionExpiredRpcError } from "../harness_cmd.ts";
import type { CapturedGeneratedMedia } from "../media_ingest.ts";
import { computeMcpServersSignature, type ResolvedMcpServer } from "../mcp_config.ts";
import { clampEffortToModel } from "../routing.ts";
import {
  classifyToolName,
  extractTouchedFiles,
  formatToolInputBounded,
  formatToolOutputBounded,
  formatTraceTextBounded,
  summarizeToolInput,
  toSafeCount,
  type PartialTraceEvent,
} from "../stream_adapters.ts";
import type { DiscoveredModel, HarnessSlashCommand } from "../types.ts";
import type { AcpHarnessProfile } from "./acp_profiles.ts";
import type {
  DriverAttachOptions,
  DriverCapabilities,
  DriverInputAttachment,
  HarnessRunDriver,
  NativeSlashPromptPayload,
  RunDriverSession,
  RunExecutionPhase,
  RunPermissionPolicy,
  SteerResult,
} from "./types.ts";

export interface AcpSessionOptions {
  cwd: string;
  prompt: string;
  developerInstructions?: string;
  promptWithoutRolePrefix?: string;
  fallbackFreshPrompt?: string | (() => string);
  nativeSlashPrompt?: NativeSlashPromptPayload;
  fallbackNativeSlashPrompt?: () => NativeSlashPromptPayload;
  inputAttachments?: DriverInputAttachment[];
  fallbackInputAttachments?: DriverInputAttachment[];
  extraDirs?: string[];
  mcpServers?: ResolvedMcpServer[];
  mcpSignature?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  resumedSessionId?: string;
  permissionPolicy: RunPermissionPolicy;
  osSandboxActive?: boolean;
  modelInfo?: DiscoveredModel;
  onActivity?: () => void;
  onPhase?: (phase: RunExecutionPhase) => void;
  onProtocolSetupMs?: (ms: number) => void;
  onSessionId?: (sessionId: string) => void;
  collectSessionTitle?: boolean;
  onSessionTitle?: (title: string) => void;
  onEffectiveModel?: (update: { model?: string; fallback?: boolean }) => void;
  onAvailableCommands?: (commands: HarnessSlashCommand[]) => void;
  onDiscoveredModels?: (models: Array<{ id: string; label?: string }>) => void;
  onDelta?: (channel: "text" | "thinking", delta: string) => void;
  onTraceEvent?: (event: PartialTraceEvent) => void;
  onContextUsage?: (update: { contextTokens?: number; contextWindow?: number; usage?: RunTokenUsage }) => void;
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
  done: Promise<{
    exitCode: number;
    sessionId?: string;
    errorMessage?: string;
    handshakeFailed?: boolean;
    resumed?: boolean;
    reusable?: boolean;
  }>;
  cancel: () => void;
  gracefulInterrupt: (
    graceMs?: number,
    onBeforeInterrupt?: () => void,
    onBeforeHardCancel?: () => void,
  ) => Promise<boolean>;
  steer: (input: { text: string; steerId: string }) => Promise<SteerResult>;
}

export interface AcpClientConnection {
  readonly child: ChildProcess;
  readonly profile: AcpHarnessProfile;
  readonly initialized: boolean;
  readonly activeSessionId: string | undefined;
  readonly supportsPlanSwitch: boolean;
  isReusable(): boolean;
  markTainted(): void;
  executeTurn(options: AcpSessionOptions): AcpHandle;
  /** Returns the in-flight initial session/list title lookup promise (if any) so one-shot drivers can settle before closing. */
  getPendingTitleLookup(): Promise<void> | null;
  disposeAsync(graceMs?: number, onSettled?: () => void): void;
}

interface PendingRpc {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

interface ActiveToolState {
  callId: string;
  parentCallId?: string;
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

function extractAcpParentCallId(update: Record<string, unknown>): string | undefined {
  const meta =
    update._meta && typeof update._meta === "object" && !Array.isArray(update._meta)
      ? (update._meta as Record<string, unknown>)
      : undefined;
  const raw =
    update.parentToolCallId ??
    update.parent_tool_call_id ??
    update.parentCallId ??
    update.parent_call_id ??
    meta?.parentToolCallId ??
    meta?.parentCallId;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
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

const ACP_WRITE_AUTO_MODES = new Set([
  "yolo",
  "bypassPermissions",
  "bypass-permissions",
  "acceptEdits",
  "accept-edits",
  "build",
  "full-auto",
  "auto-edit",
]);

function isRestrictedAcpPolicy(policy: RunPermissionPolicy): boolean {
  return policy === "plan" || policy === "active_review";
}

/**
 * 从 Agent 宣告的会话模式中选择当前操作支持的第一个候选。
 * 写入运行优先匹配通用 ACP 的 `yolo`、`build` 或 AGY `accept-edits`
 * （AGY 的 `accept-edits` 自动批准工作区内编辑，Shell 命令仍走 `session/request_permission` 守住审批策略）。
 * 只读/方案模式优先匹配 `plan`，并回退到 `readOnly`/`ask`/`default` 以脱离热会话上的全自动写入模式。
 */
export function resolveAcpNativeModeCandidates(
  policy: RunPermissionPolicy,
  _osSandboxActive = false,
): string[] {
  if (isRestrictedAcpPolicy(policy)) {
    return ["plan", "readOnly", "read-only", "ask", "default"];
  }
  return ["yolo", "bypassPermissions", "build", "acceptEdits", "accept-edits"];
}

function extractAcpContentText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((item) => extractAcpContentText(item)).filter(Boolean).join("\n");
  }
  if (typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (rec.type === "diff") {
      const filePath = typeof rec.path === "string" ? rec.path : "";
      const oldText = typeof rec.oldText === "string" ? rec.oldText : "";
      const newText = typeof rec.newText === "string" ? rec.newText : "";
      const header = filePath ? `--- a/${filePath}\n+++ b/${filePath}\n` : "";
      if (oldText && newText) {
        const oldLines = oldText.split("\n").map((l) => `- ${l}`).join("\n");
        const newLines = newText.split("\n").map((l) => `+ ${l}`).join("\n");
        return `${header}${oldLines}\n${newLines}`;
      }
      if (newText) return `${header}${newText}`;
      if (oldText) return `${header}${oldText.split("\n").map((l) => `- ${l}`).join("\n")}`;
    }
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

function extractConfigOptionEntries(options: unknown): Array<{ id: string; label?: string }> {
  if (!Array.isArray(options)) return [];
  const out: Array<{ id: string; label?: string }> = [];
  const seen = new Set<string>();
  const pushOption = (entry: unknown) => {
    if (!entry || typeof entry !== "object") return;
    const rec = entry as Record<string, unknown>;
    if (Array.isArray(rec.options)) {
      for (const nested of rec.options) pushOption(nested);
      return;
    }
    const id =
      typeof rec.value === "string"
        ? rec.value.trim()
        : typeof rec.id === "string"
          ? rec.id.trim()
          : "";
    if (!id || seen.has(id)) return;
    seen.add(id);
    const label =
      typeof rec.name === "string" && rec.name.trim()
        ? rec.name.trim()
        : typeof rec.label === "string" && rec.label.trim()
          ? rec.label.trim()
          : undefined;
    out.push(label ? { id, label } : { id });
  };
  for (const item of options) pushOption(item);
  return out;
}

function extractConfigOptionValues(options: unknown): string[] {
  return extractConfigOptionEntries(options).map((entry) => entry.id);
}

function normalizeEffortAlias(raw: string): ReasoningEffort | undefined {
  const lower = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (lower === "minimal" || lower === "min") return "minimal";
  if (lower === "low") return "low";
  if (lower === "medium" || lower === "med" || lower === "normal" || lower === "standard") return "medium";
  if (lower === "high") return "high";
  if (lower === "xhigh" || lower === "extrahigh" || lower === "veryhigh") return "xhigh";
  if (lower === "max" || lower === "maximum") return "max";
  if (lower === "ultra") return "ultra";
  if (lower === "auto" || lower === "adaptive") return "auto";
  return undefined;
}

function pickNearestEffortOption(desired: string, allowedValues: readonly string[]): string | undefined {
  if (allowedValues.length === 0 || allowedValues.includes(desired)) return desired;
  const desiredLower = desired.trim().toLowerCase();
  const exactCaseInsensitive = allowedValues.find((v) => v.trim().toLowerCase() === desiredLower);
  if (exactCaseInsensitive) return exactCaseInsensitive;
  const desiredCanonical = normalizeEffortAlias(desired) ?? (desiredLower as ReasoningEffort);
  const desiredIdx = REASONING_EFFORTS.indexOf(desiredCanonical);
  if (desiredIdx < 0) return undefined;
  let best: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const candidate of allowedValues) {
    const canonical = normalizeEffortAlias(candidate);
    if (!canonical) continue;
    const idx = REASONING_EFFORTS.indexOf(canonical);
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
  // 兼容两种 ACP 用量契约：
  // 1) 包含式（标准 ACP）：rawInput 已包含 cachedRead/Write；
  // 2) 非包含式（如 AGY/Gemini）：rawInput 仅表示未缓存输入，totalTokens = rawInput + cachedRead + cachedWrite + rawOutput。
  const rawInput = toSafeCount(raw.inputTokens ?? raw.input_tokens);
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

  const cacheTotal = cacheRead + cacheWrite;
  const disjointInputTotal = rawInput + cacheTotal;
  const inclusiveMatchesTotal =
    reportedTotal > 0 &&
    (reportedTotal === rawInput + rawOutput ||
      (reasoning > 0 && reportedTotal === rawInput + rawOutput + reasoning));
  const disjointMatchesTotal =
    cacheTotal > 0 &&
    reportedTotal > 0 &&
    (reportedTotal === disjointInputTotal + rawOutput ||
      (reasoning > 0 && reportedTotal === disjointInputTotal + rawOutput + reasoning));
  const cacheDisjoint =
    cacheTotal > 0 &&
    (cacheTotal > rawInput || (disjointMatchesTotal && !inclusiveMatchesTotal));

  const inputTokens = cacheDisjoint ? disjointInputTotal : rawInput;
  const uncachedInputTokens = cacheDisjoint ? rawInput : Math.max(0, rawInput - cacheTotal);

  // AGY/Gemini ACP 返回的 outputTokens 已包含 thoughtTokens（totalTokens === inputTokens + rawOutput），
  // 需按归一化后的总 inputTokens 判定并拆出净输出 token，避免总 token 与费用双倍累加。
  const thoughtIncludedInOutput =
    reasoning > 0 &&
    reasoning <= rawOutput &&
    reportedTotal > 0 &&
    reportedTotal === inputTokens + rawOutput;
  const output = thoughtIncludedInOutput ? Math.max(0, rawOutput - reasoning) : rawOutput;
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

export function formatAcpMcpServers(
  servers: readonly ResolvedMcpServer[] | undefined,
  opts: { supportsHttp: boolean; platform?: NodeJS.Platform },
): { wireServers: Array<Record<string, unknown>>; skippedHttpIds: string[]; skippedCwdIds: string[] } {
  if (!servers || servers.length === 0) {
    return { wireServers: [], skippedHttpIds: [], skippedCwdIds: [] };
  }
  const platform = opts.platform ?? process.platform;
  const wireServers: Array<Record<string, unknown>> = [];
  const skippedHttpIds: string[] = [];
  const skippedCwdIds: string[] = [];
  for (const s of servers) {
    if (s.transport === "stdio" && s.command) {
      const env = Object.entries(s.env ?? {}).map(([name, value]) => ({ name, value }));
      if (s.cwd) {
        if (platform === "win32") {
          skippedCwdIds.push(s.id);
          continue;
        }
        // ACP McpServerStdio has no native `cwd` field; switch directory safely via positional
        // args (`cd -- "$1" && shift && exec "$@"`) so there is zero shell injection and no
        // lingering wrapper process.
        wireServers.push({
          name: s.id,
          command: "/bin/sh",
          args: ["-c", 'cd -- "$1" && shift && exec "$@"', "_", s.cwd, s.command, ...(s.args ?? [])],
          env,
        });
      } else {
        wireServers.push({
          name: s.id,
          command: s.command,
          args: s.args ?? [],
          env,
        });
      }
    } else if (s.transport === "http" && s.url) {
      if (!opts.supportsHttp) {
        skippedHttpIds.push(s.id);
        continue;
      }
      wireServers.push({
        type: "http",
        name: s.id,
        url: s.url,
        headers: Object.entries(s.headers ?? {}).map(([name, value]) => ({ name, value })),
      });
    }
  }
  return { wireServers, skippedHttpIds, skippedCwdIds };
}

interface AcpActiveSessionState {
  sessionId: string;
  cwd: string;
  mcpSignature: string;
  currentConfigOptions: Array<Record<string, unknown>>;
  availableModelIds: string[];
  modelsCurrentId?: string;
  availableModeIds: string[];
  currentModeId?: string;
  effectiveModel?: string;
  latestContextTokens?: number;
}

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

interface AcpTurnBinding {
  options: AcpSessionOptions;
  cancelled: boolean;
  interrupting: boolean;
  runFinished: boolean;
  promptDispatched: boolean;
  promptActive: boolean;
  suppressReplayUpdates: boolean;
  steerCancelInFlight: boolean;
  turnIndex: number;
  turnOpen: boolean;
  thinkingBuf: string;
  textBuf: string;
  roundUsage: RunTokenUsage | undefined;
  accumulatedUsage: RunTokenUsage | undefined;
  lastInterruptedReply: string;
  completedRoundReplies: string[];
  replyTracker: ReturnType<typeof createReplySegmentTracker>;
  pendingSteers: Array<{ steerId: string; text: string }>;
  activeTools: Map<string, ActiveToolState>;
  emittedImageDigests: Set<string>;
  syntheticTimers: Map<string, SyntheticTimerEntry>;
  triggeredSyntheticCallIds: Set<string>;
  nativeElicitationCallIds: Set<string>;
  activeSyntheticQuestions: Map<string, ActiveSyntheticQuestionState>;
}

function createTurnBinding(options: AcpSessionOptions): AcpTurnBinding {
  return {
    options,
    cancelled: false,
    interrupting: false,
    runFinished: false,
    promptDispatched: false,
    promptActive: false,
    suppressReplayUpdates: false,
    steerCancelInFlight: false,
    turnIndex: 0,
    turnOpen: false,
    thinkingBuf: "",
    textBuf: "",
    roundUsage: undefined,
    accumulatedUsage: undefined,
    lastInterruptedReply: "",
    completedRoundReplies: [],
    replyTracker: createReplySegmentTracker(),
    pendingSteers: [],
    activeTools: new Map<string, ActiveToolState>(),
    emittedImageDigests: new Set<string>(),
    syntheticTimers: new Map<string, SyntheticTimerEntry>(),
    triggeredSyntheticCallIds: new Set<string>(),
    nativeElicitationCallIds: new Set<string>(),
    activeSyntheticQuestions: new Map<string, ActiveSyntheticQuestionState>(),
  };
}

const isPidAlive = isProcessAlive;

function sendProcessGroupSignal(child: ChildProcess, signal: NodeJS.Signals): boolean {
  const pid = child.pid;
  if (!pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(signal);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
    try {
      child.kill(signal);
      return true;
    } catch {
      return false;
    }
  }
}

function createAcpProcessTerminator(child: ChildProcess): {
  terminate(graceMs: number, onSettled?: () => void): void;
} {
  let settled = false;
  let sigtermSent = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let maxPollTimer: ReturnType<typeof setTimeout> | null = null;
  let exitListener: (() => void) | null = null;
  const settledCallbacks = new Set<() => void>();

  const clearTimers = () => {
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (maxPollTimer) {
      clearTimeout(maxPollTimer);
      maxPollTimer = null;
    }
    if (exitListener) {
      child.off("exit", exitListener);
      exitListener = null;
    }
  };

  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimers();
    for (const cb of Array.from(settledCallbacks)) {
      settledCallbacks.delete(cb);
      try {
        cb();
      } catch {
        // Ignore callback errors.
      }
    }
  };

  const isGroupGone = (pid: number) =>
    !isProcessGroupAlive(pid) && (child.exitCode !== null || child.signalCode !== null || !isPidAlive(pid));

  const startSigtermEscalation = (pid: number) => {
    if (settled) return;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (sigtermSent) return;
    sigtermSent = true;

    // 无论组长是否已经退出，都直接向整个进程组 `-pgid` 发送 SIGTERM，避免残留同组后代子进程。
    sendProcessGroupSignal(child, "SIGTERM");
    if (isGroupGone(pid)) {
      finish();
      return;
    }

    pollTimer = setInterval(() => {
      if (isGroupGone(pid)) {
        finish();
      }
    }, 50);
    pollTimer.unref?.();

    killTimer = setTimeout(() => {
      killTimer = null;
      if (settled) return;
      if (isGroupGone(pid)) {
        finish();
        return;
      }
      sendProcessGroupSignal(child, "SIGKILL");
      if (isGroupGone(pid)) {
        finish();
        return;
      }
      // 最多继续观察 2s，若进程组仍因内核不可中断状态未消失则停止轮询（不触发 onSettled，保留登记供重启恢复）。
      maxPollTimer = setTimeout(() => {
        maxPollTimer = null;
        if (isGroupGone(pid)) {
          finish();
        } else if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }, 2000);
      maxPollTimer.unref?.();
    }, 1000);
    killTimer.unref?.();
  };

  return {
    terminate(graceMs: number, onSettled?: () => void) {
      if (onSettled) {
        if (settled) {
          onSettled();
          return;
        }
        settledCallbacks.add(onSettled);
      }
      if (settled) return;

      const pid = child.pid;
      if (!pid || isGroupGone(pid)) {
        finish();
        return;
      }

      const delay = Math.max(0, graceMs);
      if (delay <= 0) {
        startSigtermEscalation(pid);
        return;
      }

      if (sigtermSent || graceTimer) return;

      exitListener = () => {
        if (isGroupGone(pid)) {
          finish();
        }
      };
      child.once("exit", exitListener);

      graceTimer = setTimeout(() => {
        graceTimer = null;
        startSigtermEscalation(pid);
      }, delay);
      graceTimer.unref?.();
    },
  };
}

/**
 * L1 长驻 ACP JSON-RPC 2.0 连接：管理单进程生命周期、协议握手、常驻 `activeSession` 状态，
 * 并通过 L2 `AcpTurnBinding` 严格隔离每轮的回调、工具状态与 Token 计量。
 */
export function createAcpClientConnection(
  child: ChildProcess,
  profile: AcpHarnessProfile,
): AcpClientConnection {
  let nextId = 1;
  let closed = false;
  let tainted = false;
  let childExited = false;
  let initialized = false;
  let supportsAdditionalDirs = false;
  let supportsPromptImage = false;
  let supportsSessionList = false;
  let supportsSessionLoad = false;
  let supportsSessionResume = false;
  let supportsSystemPromptAppend = false;
  let supportsHttpMcp = false;
  let activeSession: AcpActiveSessionState | null = null;
  let currentTurn: AcpTurnBinding | null = null;
  let titleWatch: {
    sessionId: string;
    cwd: string;
    callback: (title: string) => void;
    resolved: boolean;
    retryTimer?: ReturnType<typeof setTimeout>;
  } | null = null;
  let pendingInitialTitleLookup: Promise<void> | null = null;
  const pending = new Map<number, PendingRpc>();
  const terminator = createAcpProcessTerminator(child);

  const clearTitleWatch = () => {
    if (titleWatch?.retryTimer) {
      clearTimeout(titleWatch.retryTimer);
      titleWatch.retryTimer = undefined;
    }
    titleWatch = null;
  };

  const emitSessionTitle = (rawTitle: unknown, eventSessionId?: string): boolean => {
    if (!profile.autoGeneratesSessionTitle || !titleWatch || titleWatch.resolved) return false;
    if (eventSessionId && eventSessionId !== titleWatch.sessionId) return false;
    if (typeof rawTitle !== "string") return false;
    const clean = sanitizeHarnessSessionTitle(rawTitle);
    if (!clean) return false;
    const watch = titleWatch;
    watch.resolved = true;
    if (watch.retryTimer) {
      clearTimeout(watch.retryTimer);
      watch.retryTimer = undefined;
    }
    try {
      watch.callback(clean);
    } catch {
      // Title reporting is best-effort and must never disturb connection health.
    }
    return true;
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

  const sendRequest = <T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> => {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      // 已关闭的传输必须立即失败，避免在进程退出后继续等待永不返回的响应。
      if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        reject(new Error(`${profile.logName} 传输已关闭`));
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanupTimer = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          timer = undefined;
          if (!pending.delete(id)) return;
          reject(new Error(`${profile.logName} ${method} 超时`));
        }, timeoutMs);
        timer.unref?.();
      }
      pending.set(id, {
        method,
        resolve: (res) => {
          cleanupTimer();
          resolve(res as T);
        },
        reject: (err) => {
          cleanupTimer();
          reject(err);
        },
      });
      writeJsonLine({ jsonrpc: "2.0", id, method, params });
    });
  };

  const querySessionListTitle = async (sessionId: string, cwd: string, timeoutMs = 2000): Promise<boolean> => {
    if (
      closed ||
      childExited ||
      tainted ||
      !initialized ||
      !supportsSessionList ||
      !profile.autoGeneratesSessionTitle ||
      !titleWatch ||
      titleWatch.resolved ||
      titleWatch.sessionId !== sessionId
    ) {
      return false;
    }
    try {
      const res = await sendRequest<Record<string, unknown> | null>("session/list", { cwd }, timeoutMs);
      const sessions = Array.isArray(res?.sessions) ? res.sessions : [];
      for (const item of sessions) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (rec.sessionId !== sessionId) continue;
        return emitSessionTitle(rec.title, sessionId);
      }
      return false;
    } catch {
      return false;
    }
  };

  const clearSyntheticTimers = (turn: AcpTurnBinding, targetCallId?: string) => {
    if (targetCallId) {
      const entry = turn.syntheticTimers.get(targetCallId);
      if (entry) {
        clearTimeout(entry.timer);
        turn.syntheticTimers.delete(targetCallId);
      }
      return;
    }
    for (const entry of turn.syntheticTimers.values()) {
      clearTimeout(entry.timer);
    }
    turn.syntheticTimers.clear();
  };

  const invalidateSyntheticQuestion = (
    turn: AcpTurnBinding,
    callId: string,
    reason: "server_resolved" | "superseded_by_steer" | "run_cleanup",
  ) => {
    const state = turn.activeSyntheticQuestions.get(callId);
    if (!state) return;
    state.invalidated = true;
    state.invalidateReason = reason;
    turn.activeSyntheticQuestions.delete(callId);
    if (state.elicitationId) {
      turn.options.onCancelElicitation?.(state.elicitationId, reason);
    }
  };

  const invalidateAllSyntheticQuestions = (
    turn: AcpTurnBinding,
    reason: "server_resolved" | "superseded_by_steer" | "run_cleanup",
  ) => {
    for (const callId of [...turn.activeSyntheticQuestions.keys()]) {
      invalidateSyntheticQuestion(turn, callId, reason);
    }
  };

  const ensureTurnStarted = (turn: AcpTurnBinding) => {
    if (turn.turnOpen) return;
    turn.turnOpen = true;
    turn.turnIndex += 1;
    turn.options.onTraceEvent?.({ type: "turn.start", turnIndex: turn.turnIndex });
  };

  const flushThinkingBuffer = (turn: AcpTurnBinding) => {
    if (turn.thinkingBuf.trim()) {
      ensureTurnStarted(turn);
      const bounded = formatTraceTextBounded(turn.thinkingBuf.trim());
      turn.options.onTraceEvent?.({
        type: "thinking",
        turnIndex: Math.max(1, turn.turnIndex),
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      turn.options.onDisplayText?.(`💭 ${turn.thinkingBuf.trim()}\n`);
    }
    turn.thinkingBuf = "";
  };

  const flushBuffers = (turn: AcpTurnBinding) => {
    flushThinkingBuffer(turn);

    if (turn.textBuf.trim()) {
      ensureTurnStarted(turn);
      const clean = turn.textBuf.trim();
      const bounded = formatTraceTextBounded(clean);
      turn.options.onTraceEvent?.({
        type: "assistant.message",
        turnIndex: Math.max(1, turn.turnIndex),
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      turn.options.onDisplayText?.(`${clean}\n`);
      turn.replyTracker.pushAssistantMessage(clean);
    }
    turn.textBuf = "";
  };

  const emitContentImages = (turn: AcpTurnBinding, content: unknown) => {
    const images = extractAcpContentImages(content);
    for (const img of images) {
      const digest = createHash("sha256").update(img.base64Data).digest("hex");
      if (turn.emittedImageDigests.has(digest)) continue;
      turn.emittedImageDigests.add(digest);
      turn.options.onGeneratedMedia?.({
        base64Data: img.base64Data,
        ...(img.mimeType ? { mimeType: img.mimeType } : {}),
        origin: "acp_content",
      });
    }
  };

  const updateConfigOptions = (raw: unknown) => {
    if (Array.isArray(raw) && activeSession) {
      activeSession.currentConfigOptions = raw.filter(
        (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object",
      );
      if (profile.harness === "acp" && currentTurn?.options.onDiscoveredModels) {
        const modelConfig = activeSession.currentConfigOptions.find(
          (c) => c?.id === "model" || c?.category === "model",
        );
        if (modelConfig) {
          const discovered = extractConfigOptionEntries(modelConfig.options);
          if (discovered.length > 0) {
            currentTurn.options.onDiscoveredModels(discovered);
          }
        }
      }
    }
  };

  const scheduleSyntheticAskQuestion = (turn: AcpTurnBinding, callId: string, rawInput: unknown) => {
    if (
      closed ||
      turn.cancelled ||
      turn.runFinished ||
      turn.steerCancelInFlight ||
      !turn.options.onElicitationRequest ||
      turn.nativeElicitationCallIds.has(callId) ||
      turn.triggeredSyntheticCallIds.has(callId) ||
      turn.syntheticTimers.has(callId)
    ) {
      return;
    }
    const fields = parseAgyAskQuestionFields(rawInput);
    if (!fields) return;
    const message =
      fields.length === 1 ? fields[0]!.title : `模型有 ${fields.length} 个问题需要你确认`;
    const fieldTitles = fields.map((f) => f.title.trim().toLowerCase()).filter(Boolean);

    const timer = setTimeout(() => {
      turn.syntheticTimers.delete(callId);
      if (
        closed ||
        currentTurn !== turn ||
        turn.cancelled ||
        turn.runFinished ||
        turn.steerCancelInFlight ||
        turn.nativeElicitationCallIds.has(callId) ||
        turn.triggeredSyntheticCallIds.has(callId)
      ) {
        return;
      }
      const tool = turn.activeTools.get(callId);
      if (tool?.ended) return;

      turn.triggeredSyntheticCallIds.add(callId);
      const state: ActiveSyntheticQuestionState = {
        callId,
        message,
        fieldTitles,
        invalidated: false,
      };
      turn.activeSyntheticQuestions.set(callId, state);
      flushBuffers(turn);

      void turn.options
        .onElicitationRequest!({
          toolCallId: callId,
          mode: "form",
          source: "acp_tool_question",
          message,
          fields,
          onCreated: (eid) => {
            state.elicitationId = eid;
            if (state.invalidated) {
              turn.options.onCancelElicitation?.(eid, state.invalidateReason ?? "server_resolved");
            }
          },
        })
        .then((response) => {
          if (turn.activeSyntheticQuestions.get(callId) === state) {
            turn.activeSyntheticQuestions.delete(callId);
          }
          const currentTool = turn.activeTools.get(callId);
          if (
            closed ||
            currentTurn !== turn ||
            turn.cancelled ||
            turn.interrupting ||
            turn.runFinished ||
            state.invalidated ||
            currentTool?.ended ||
            turn.nativeElicitationCallIds.has(callId)
          ) {
            return;
          }

          const summary = formatElicitationAnswerSummary(fields, response);
          if (currentTool) {
            currentTool.answeredSynthetically = true;
            currentTool.syntheticAnswerSummary = summary;
          }
          const promptText = formatElicitationAnswerPrompt(fields, response);
          turn.pendingSteers.push({ steerId: `elicitation-${callId}`, text: promptText });
          if (!turn.steerCancelInFlight && turn.promptActive && activeSession?.sessionId) {
            turn.steerCancelInFlight = true;
            writeJsonLine({
              jsonrpc: "2.0",
              method: "session/cancel",
              params: { sessionId: activeSession.sessionId },
            });
          }
        })
        .catch(() => {
          if (turn.activeSyntheticQuestions.get(callId) === state) {
            turn.activeSyntheticQuestions.delete(callId);
          }
        });
    }, AGY_ASK_QUESTION_DEBOUNCE_MS);
    timer.unref?.();
    turn.syntheticTimers.set(callId, { timer, message, fieldTitles });
  };

  const handlePermissionRequest = async (id: unknown, params: Record<string, unknown>) => {
    const turn = currentTurn;
    if (!turn || closed || turn.cancelled) {
      writeJsonLine({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
      return;
    }
    const toolCall = (params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<
      string,
      unknown
    >;
    const toolCallId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : "";
    const cachedTool = toolCallId ? turn.activeTools.get(toolCallId) : undefined;
    const rawKind = typeof toolCall.kind === "string" ? toolCall.kind : "";
    const title =
      (typeof toolCall.title === "string" && toolCall.title.trim() ? toolCall.title.trim() : "") ||
      cachedTool?.toolName ||
      rawKind;
    const opts = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [];

    const kind = toApprovalKind(classifyPermission(rawKind, title));
    const rawInput = toolCall.rawInput !== undefined ? toolCall.rawInput : cachedTool?.rawInput;
    const command = kind === "command" ? extractCommandFromRawInput(rawInput) ?? cachedTool?.command : undefined;
    const targetPaths = kind === "file_write" ? extractTouchedFiles(title || rawKind, rawInput).all : undefined;
    const allowed = turn.options.onApprovalRequest({
      protocol: "acp",
      kind,
      command,
      ...(targetPaths && targetPaths.length > 0 ? { targetPaths } : {}),
    });
    if (closed || turn.cancelled) return;

    const optionKind = allowed ? "allow_once" : "reject_once";
    const selected = opts.find((o) => o?.kind === optionKind && typeof o.optionId === "string");
    const outcome = selected
      ? { outcome: "selected", optionId: selected.optionId }
      : { outcome: "cancelled" };
    writeJsonLine({ jsonrpc: "2.0", id, result: { outcome } });
  };

  const handleElicitationRequest = async (id: unknown, params: Record<string, unknown>) => {
    const turn = currentTurn;
    const mode = typeof params.mode === "string" ? params.mode : "";
    const message = typeof params.message === "string" ? params.message : "";
    const toolCallId = typeof params.toolCallId === "string" && params.toolCallId.trim() ? params.toolCallId.trim() : undefined;
    const serverName =
      typeof params.serverName === "string" && params.serverName.trim() ? params.serverName.trim() : undefined;
    const requestedSchema =
      params.requestedSchema && typeof params.requestedSchema === "object" && !Array.isArray(params.requestedSchema)
        ? (params.requestedSchema as Record<string, unknown>)
        : null;
    const safeUrl = mode === "url" ? parseSafeHttpUrl(params.url) : null;

    if (
      !turn ||
      !turn.options.onElicitationRequest ||
      (mode !== "form" && mode !== "url") ||
      (mode === "form" && !requestedSchema) ||
      (mode === "url" && !safeUrl)
    ) {
      writeJsonLine({ jsonrpc: "2.0", id, result: { action: "cancel" } });
      return;
    }

    // 原生 ACP `elicitation/create` 优先级最高：精准取代匹配的 synthetic 计时器或已注册提问，
    // 保留其他无关工具调用的计时器与状态不受影响。
    if (toolCallId) {
      turn.nativeElicitationCallIds.add(toolCallId);
      clearSyntheticTimers(turn, toolCallId);
      invalidateSyntheticQuestion(turn, toolCallId, "server_resolved");
    } else {
      const normalizedMsg = message.trim().toLowerCase();
      const candidateTitles = new Set<string>();
      const rawProps = requestedSchema?.properties;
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
      for (const [cid, entry] of turn.syntheticTimers.entries()) {
        if (matchesMeta(entry)) matchedIds.add(cid);
      }
      for (const [cid, state] of turn.activeSyntheticQuestions.entries()) {
        if (matchesMeta(state)) matchedIds.add(cid);
      }
      if (matchedIds.size === 0) {
        const allIds = new Set<string>([...turn.syntheticTimers.keys(), ...turn.activeSyntheticQuestions.keys()]);
        if (allIds.size === 1) {
          for (const cid of allIds) matchedIds.add(cid);
        }
      }
      for (const cid of matchedIds) {
        turn.nativeElicitationCallIds.add(cid);
        clearSyntheticTimers(turn, cid);
        invalidateSyntheticQuestion(turn, cid, "server_resolved");
      }
    }

    flushBuffers(turn);
    let response: ElicitationResponsePayload;
    try {
      response =
        mode === "url"
          ? await turn.options.onElicitationRequest({
              ...(toolCallId ? { toolCallId } : {}),
              mode: "url",
              source: "acp_elicitation",
              url: safeUrl!,
              ...(serverName ? { serverName } : {}),
              message: message || (serverName ? `${serverName} 需要你完成网页授权` : "需要你完成网页授权"),
            })
          : await turn.options.onElicitationRequest({
              ...(toolCallId ? { toolCallId } : {}),
              mode: "form",
              source: "acp_elicitation",
              ...(serverName ? { serverName } : {}),
              message,
              requestedSchema: requestedSchema!,
            });
    } catch {
      response = { action: "cancel" };
    }

    if (closed || turn.cancelled) return;
    if (response.action === "accept") {
      writeJsonLine({
        jsonrpc: "2.0",
        id,
        result: mode === "url" ? { action: "accept" } : { action: "accept", content: response.content ?? {} },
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

    if (kind === "config_option_update") {
      updateConfigOptions(update.configOptions);
      return;
    }

    if (kind === "session_info_update") {
      const eventSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
      emitSessionTitle(update.title, eventSessionId);
      return;
    }

    if (kind === "available_commands_update") {
      if (Array.isArray(update.availableCommands)) {
        const parsed: HarnessSlashCommand[] = [];
        for (const raw of update.availableCommands) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
          const rec = raw as Record<string, unknown>;
          const name = typeof rec.name === "string" ? rec.name.trim() : "";
          if (!name) continue;
          const description = typeof rec.description === "string" ? rec.description.trim() : "";
          const inputObj =
            rec.input && typeof rec.input === "object" && !Array.isArray(rec.input)
              ? (rec.input as Record<string, unknown>)
              : undefined;
          const inputHint =
            typeof inputObj?.hint === "string" && inputObj.hint.trim()
              ? inputObj.hint.trim()
              : undefined;
          parsed.push({
            name,
            description,
            ...(inputHint ? { inputHint } : {}),
            source: "runtime",
          });
        }
        currentTurn?.options.onAvailableCommands?.(parsed);
      }
      return;
    }

    if (kind === "current_mode_update") {
      const nextMode =
        typeof update.currentModeId === "string"
          ? update.currentModeId
          : typeof update.modeId === "string"
            ? update.modeId
            : "";
      if (nextMode && activeSession) {
        activeSession.currentModeId = nextMode;
      }
      return;
    }

    const turn = currentTurn;
    if (!turn) return;
    // Ignore historical `session/load` replay chunks (messages, thoughts, tool calls, plans, media)
    // while keeping session metadata updates above active.
    if (turn.suppressReplayUpdates) return;

    if (kind === "agent_thought_chunk") {
      const chunk = extractAcpContentText(update.content);
      if (!chunk) return;
      ensureTurnStarted(turn);
      turn.thinkingBuf += chunk;
      turn.options.onDelta?.("thinking", chunk);
      return;
    }

    if (kind === "agent_message_chunk") {
      emitContentImages(turn, update.content);
      const chunk = extractAcpContentText(update.content);
      if (!chunk) return;
      ensureTurnStarted(turn);
      if (turn.thinkingBuf.trim()) {
        flushThinkingBuffer(turn);
      }
      turn.textBuf += chunk;
      turn.options.onDelta?.("text", chunk);
      return;
    }

    if (kind === "tool_call") {
      emitContentImages(turn, update.content);
      flushBuffers(turn);
      ensureTurnStarted(turn);
      const callId =
        typeof update.toolCallId === "string" && update.toolCallId
          ? update.toolCallId
          : `acp-tool-${turn.turnIndex}-${turn.activeTools.size + 1}`;
      if (turn.activeTools.has(callId)) return;
      const rawTitle = typeof update.title === "string" && update.title.trim() ? update.title.trim() : "";
      const rawName = typeof update.name === "string" && update.name.trim() ? update.name.trim() : undefined;
      const toolKind = typeof update.kind === "string" ? update.kind : "";
      const toolName = rawTitle || rawName || toolKind || "tool";
      turn.replyTracker.onToolCall(rawName || toolName);
      const rawInput = update.rawInput !== undefined ? update.rawInput : update.args;
      const summary = summarizeToolInput(rawInput) || rawTitle || rawName || "";
      const category = classifyToolName(toolKind || rawName || toolName, rawInput);
      const files = Array.from(
        new Set([...extractTouchedFiles(toolName, rawInput).all, ...extractLocations(update.locations)]),
      ).slice(0, 24);
      const inp = formatToolInputBounded(rawInput);
      const parentCallId = extractAcpParentCallId(update);

      turn.activeTools.set(callId, {
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName,
        ...(rawName ? { rawName } : {}),
        category,
        summary,
        startedAt: Date.now(),
        files,
        rawInput,
        command: extractCommandFromRawInput(rawInput),
        ended: false,
      });

      turn.options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: Math.max(1, turn.turnIndex),
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName,
        category,
        summary,
        ...(inp.text !== undefined ? { inputText: inp.text } : {}),
        ...(inp.truncated ? { inputTruncated: true } : {}),
        ...(files.length > 0 ? { filesTouched: files } : {}),
      });
      const initialStatus = typeof update.status === "string" ? update.status.toLowerCase() : "";
      if (initialStatus === "pending" && isAgyAskQuestionTool(rawName, toolName)) {
        scheduleSyntheticAskQuestion(turn, callId, rawInput);
      }
      return;
    }

    if (kind === "tool_call_update") {
      emitContentImages(turn, update.content);
      const callId = typeof update.toolCallId === "string" ? update.toolCallId : "";
      const status = typeof update.status === "string" ? update.status.toLowerCase() : "";
      const existing = callId ? turn.activeTools.get(callId) : undefined;
      const isTerminal = status === "completed" || status === "failed" || status === "cancelled";

      if (!existing && callId) {
        flushBuffers(turn);
        const rawTitle = typeof update.title === "string" && update.title.trim() ? update.title.trim() : "";
        const rawName = typeof update.name === "string" && update.name.trim() ? update.name.trim() : undefined;
        const toolKind = typeof update.kind === "string" ? update.kind : "";
        const toolName = rawTitle || rawName || toolKind || "tool";
        turn.replyTracker.onToolCall(rawName || toolName);
        const rawInput = update.rawInput !== undefined ? update.rawInput : update.args;
        const summary = summarizeToolInput(rawInput) || rawTitle || rawName || "";
        const category = classifyToolName(toolKind || rawName || toolName, rawInput);
        const files = Array.from(
          new Set([...extractTouchedFiles(toolName, rawInput).all, ...extractLocations(update.locations)]),
        ).slice(0, 24);
        const inp = formatToolInputBounded(rawInput);
        const parentCallId = extractAcpParentCallId(update);
        ensureTurnStarted(turn);
        const created: ActiveToolState = {
          callId,
          ...(parentCallId ? { parentCallId } : {}),
          toolName,
          ...(rawName ? { rawName } : {}),
          category,
          summary,
          startedAt: Date.now(),
          files,
          rawInput,
          command: extractCommandFromRawInput(rawInput),
          ended: false,
        };
        turn.activeTools.set(callId, created);
        turn.options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: Math.max(1, turn.turnIndex),
          callId,
          ...(parentCallId ? { parentCallId } : {}),
          toolName,
          category,
          summary,
          ...(inp.text !== undefined ? { inputText: inp.text } : {}),
          ...(inp.truncated ? { inputTruncated: true } : {}),
          ...(files.length > 0 ? { filesTouched: files } : {}),
        });
      }

      const targetTool = callId ? turn.activeTools.get(callId) : undefined;
      if (targetTool && !targetTool.ended) {
        const updatedParentCallId = extractAcpParentCallId(update);
        if (updatedParentCallId && !targetTool.parentCallId) {
          targetTool.parentCallId = updatedParentCallId;
        }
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
          scheduleSyntheticAskQuestion(turn, callId, effectiveRawInput);
        }
        if (!isTerminal && (status === "in_progress" || Array.isArray(update.content))) {
          const progressText = Array.isArray(update.content) ? extractAcpContentText(update.content).trim() : "";
          const statusTitle = typeof update.title === "string" && update.title.trim() ? update.title.trim() : "";
          if (progressText || statusTitle) {
            turn.options.onTraceEvent?.({
              type: "tool.progress",
              turnIndex: Math.max(1, turn.turnIndex),
              callId: targetTool.callId,
              ...(progressText ? { outputDelta: progressText.slice(0, 512) } : {}),
              ...(statusTitle && statusTitle !== targetTool.toolName ? { statusText: statusTitle.slice(0, 200) } : {}),
            });
          }
        }
      }
      if (isTerminal && targetTool && !targetTool.ended) {
        clearSyntheticTimers(turn, callId);
        invalidateSyntheticQuestion(turn, callId, "server_resolved");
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

        turn.options.onTraceEvent?.({
          type: "tool.end",
          turnIndex: Math.max(1, turn.turnIndex),
          callId: targetTool.callId,
          ...(targetTool.parentCallId ? { parentCallId: targetTool.parentCallId } : {}),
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
        turn.options.onDisplayText?.(
          `🔧 调用工具: ${targetTool.toolName}${targetTool.summary ? ` (${targetTool.summary})` : ""}\n`,
        );
      }
      return;
    }

    if (kind === "plan") {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      if (entries.length > 0 && currentTurn) {
        const lines = entries
          .map((e) => {
            if (!e || typeof e !== "object") return "";
            const rec = e as Record<string, unknown>;
            const status = typeof rec.status === "string" ? rec.status : "pending";
            const content = typeof rec.content === "string" ? rec.content.trim() : "";
            return content ? `[${status}] ${content}` : "";
          })
          .filter(Boolean);
        if (lines.length > 0) {
          const formatted = `📋 Plan:\n${lines.join("\n")}`;
          currentTurn.options.onDisplayText?.(`${formatted}\n`);
          currentTurn.options.onTraceEvent?.({
            type: "thinking",
            turnIndex: Math.max(1, currentTurn.turnIndex),
            text: formatted,
          });
        }
      }
      return;
    }

    if (kind === "compaction_update" || kind === "compaction_summary_chunk") {
      if (currentTurn) {
        const summary =
          typeof update.summary === "string"
            ? update.summary
            : typeof update.text === "string"
              ? update.text
              : undefined;
        const afterTokens = toSafeCount(update.afterTokens ?? update.after_tokens);
        currentTurn.options.onTraceEvent?.({
          type: "context.compaction",
          turnIndex: Math.max(1, currentTurn.turnIndex),
          mode: "explicit",
          ...(afterTokens > 0 ? { afterTokens } : {}),
          ...(summary ? { summary: summary.slice(0, 500) } : {}),
        });
      }
      return;
    }

    if (kind === "usage_update") {
      const used = toSafeCount(update.used);
      const size = toSafeCount(update.size);
      if (used > 0 && activeSession) {
        activeSession.latestContextTokens = used;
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
      if (normalized) turn.roundUsage = normalized;
      if (used > 0 || size > 0 || normalized) {
        turn.options.onContextUsage?.({
          ...(used > 0 ? { contextTokens: used } : {}),
          ...(size > 0 ? { contextWindow: size } : {}),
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
    currentTurn?.options.onActivity?.();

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

  const lineFramer = createLineFramer(handleLine, {
    onActivity: () => currentTurn?.options.onActivity?.(),
  });
  const onStdoutData = (buf: Buffer) => lineFramer.push(buf);

  const rejectAllPending = (err: Error) => {
    for (const req of pending.values()) {
      req.reject(err);
    }
    pending.clear();
  };

  child.stdout?.on("data", onStdoutData);

  const onExitOrClose = (code: number | null) => {
    childExited = true;
    closed = true;
    tainted = true;
    clearTitleWatch();
    const expectedShutdown = !currentTurn || currentTurn.runFinished;
    if (currentTurn) {
      currentTurn.runFinished = true;
      currentTurn.promptActive = false;
    }
    if (pending.size > 0 || !expectedShutdown) {
      rejectAllPending(new Error(`${profile.logName} exited unexpectedly (code=${code ?? "null"})`));
    }
  };
  const onChildError = (err: Error) => {
    childExited = true;
    closed = true;
    tainted = true;
    clearTitleWatch();
    if (currentTurn) {
      currentTurn.runFinished = true;
      currentTurn.promptActive = false;
    }
    rejectAllPending(err);
  };
  child.once("close", onExitOrClose);
  child.once("error", onChildError);

  const disposeAsync = (graceMs = 300, onSettled?: () => void) => {
    clearTitleWatch();
    const turn = currentTurn;
    if (turn) {
      clearSyntheticTimers(turn);
      invalidateAllSyntheticQuestions(turn, "run_cleanup");
      turn.runFinished = true;
      turn.promptActive = false;
    }
    closed = true;
    tainted = true;
    currentTurn = null;
    child.stdout?.off("data", onStdoutData);
    child.off("close", onExitOrClose);
    child.off("error", onChildError);
    rejectAllPending(new Error(`${profile.logName} disposed`));
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors.
    }
    terminator.terminate(graceMs, onSettled);
  };

  const isReusable = () => !closed && !childExited && !tainted && initialized && currentTurn === null;

  const executeTurn = (options: AcpSessionOptions): AcpHandle => {
    if (currentTurn !== null) {
      throw new Error(`${profile.logName} connection already has an active turn`);
    }
    const turn = createTurnBinding(options);
    currentTurn = turn;

    const runProtocol = async (): Promise<{
      exitCode: number;
      sessionId?: string;
      errorMessage?: string;
      handshakeFailed?: boolean;
      resumed?: boolean;
      reusable?: boolean;
    }> => {
      const setupStartedAt = Date.now();
      let actuallyResumed: boolean | undefined = options.resumedSessionId ? false : undefined;
      try {
        if (!initialized) {
          options.onPhase?.("initializing");
          const initResult = await sendRequest<Record<string, unknown>>("initialize", {
            protocolVersion: 1,
            clientCapabilities: options.onElicitationRequest ? { elicitation: { form: {}, url: {} } } : {},
            clientInfo: { name: "mangosteen", version: getRuntimeBuildMetadata().version },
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
          const agentMeta =
            agentCaps?._meta && typeof agentCaps._meta === "object"
              ? (agentCaps._meta as Record<string, unknown>)
              : undefined;
          const agyMeta =
            agentMeta?.antigravity && typeof agentMeta.antigravity === "object"
              ? (agentMeta.antigravity as Record<string, unknown>)
              : undefined;
          const sysPromptMeta =
            agyMeta?.systemPrompt && typeof agyMeta.systemPrompt === "object"
              ? (agyMeta.systemPrompt as Record<string, unknown>)
              : undefined;
          const mcpCaps =
            agentCaps?.mcpCapabilities && typeof agentCaps.mcpCapabilities === "object"
              ? (agentCaps.mcpCapabilities as Record<string, unknown>)
              : undefined;
          supportsAdditionalDirs = Boolean(sessionCaps && "additionalDirectories" in sessionCaps);
          supportsPromptImage = promptCaps?.image === true;
          supportsSessionList = Boolean(sessionCaps && "list" in sessionCaps);
          supportsSessionLoad = agentCaps?.loadSession === true || Boolean(sessionCaps && "load" in sessionCaps);
          supportsSessionResume = Boolean(sessionCaps && "resume" in sessionCaps);
          supportsSystemPromptAppend = sysPromptMeta?.append === true;
          supportsHttpMcp = mcpCaps?.http === true;
          initialized = true;
        }

        const additionalDirectories = supportsAdditionalDirs ? extractExistingDirs(options.extraDirs) : [];
        let resolvedFallbackNativeSlash: NativeSlashPromptPayload | undefined;
        const getEffectiveNativeSlash = (): NativeSlashPromptPayload | undefined => {
          if (actuallyResumed === false && options.fallbackNativeSlashPrompt) {
            if (!resolvedFallbackNativeSlash) {
              resolvedFallbackNativeSlash = options.fallbackNativeSlashPrompt();
            }
            return resolvedFallbackNativeSlash;
          }
          return options.nativeSlashPrompt;
        };
        let contextInjectedViaSystemPrompt = false;

        // Acquire-Time Session Fencing:
        // - Hot hit ONLY when `resumedSessionId` matches the connection's live `activeSession.sessionId` and `cwd`.
        // - When `resumedSessionId` is absent (`first_run` or `fresh_handoff` after /compact or Rewind), ALWAYS create a fresh `session/new`.
        const { wireServers: acpMcpServers, skippedHttpIds, skippedCwdIds } = formatAcpMcpServers(options.mcpServers, {
          supportsHttp: supportsHttpMcp,
        });
        if (skippedHttpIds.length > 0) {
          options.onWarning?.(
            `[mangosteen] ⚠️ ${profile.logName} 不支持 HTTP MCP，已跳过：${skippedHttpIds.join(", ")}\n`,
          );
        }
        if (skippedCwdIds.length > 0) {
          options.onWarning?.(
            `[mangosteen] ⚠️ 当前平台上的 ${profile.logName} 不支持自定义 MCP 工作目录，已跳过：${skippedCwdIds.join(", ")}\n`,
          );
        }
        const currentMcpSignature = options.mcpSignature ?? computeMcpServersSignature(options.mcpServers ?? []);

        const hotSessionHit = Boolean(
          options.resumedSessionId &&
            activeSession &&
            activeSession.sessionId === options.resumedSessionId &&
            activeSession.cwd === options.cwd &&
            activeSession.mcpSignature === currentMcpSignature,
        );

        let sessionId: string;
        if (hotSessionHit && activeSession) {
          sessionId = activeSession.sessionId;
          actuallyResumed = true;
          options.onSessionId?.(sessionId);
        } else {
          activeSession = null;
          let sessionResult: Record<string, unknown> | null = null;
          if (options.resumedSessionId) {
            options.onPhase?.("resuming_session");
            const tryLoadSession = async (): Promise<Record<string, unknown> | null> => {
              turn.suppressReplayUpdates = true;
              try {
                const loaded = await sendRequest<Record<string, unknown> | null>("session/load", {
                  sessionId: options.resumedSessionId,
                  cwd: options.cwd,
                  mcpServers: acpMcpServers,
                  ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
                });
                const loadedObj = loaded && typeof loaded === "object" ? loaded : {};
                const echoedId =
                  typeof loadedObj.sessionId === "string" && loadedObj.sessionId.trim()
                    ? loadedObj.sessionId.trim()
                    : options.resumedSessionId!;
                return { ...loadedObj, sessionId: echoedId };
              } finally {
                turn.suppressReplayUpdates = false;
              }
            };
            const tryResumeSession = async (): Promise<Record<string, unknown> | null> => {
              const resumed = await sendRequest<Record<string, unknown> | null>("session/resume", {
                sessionId: options.resumedSessionId,
                cwd: options.cwd,
                mcpServers: acpMcpServers,
                ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
              });
              const resumedObj = resumed && typeof resumed === "object" ? resumed : {};
              const echoedSessionId =
                typeof resumedObj.sessionId === "string" && resumedObj.sessionId.trim()
                  ? resumedObj.sessionId.trim()
                  : options.resumedSessionId!;
              return { ...resumedObj, sessionId: echoedSessionId };
            };

            try {
              if (supportsSessionLoad && !supportsSessionResume) {
                sessionResult = await tryLoadSession();
              } else {
                try {
                  sessionResult = await tryResumeSession();
                } catch (resumeErr) {
                  const rpcCode =
                    resumeErr && typeof resumeErr === "object" && "rpcCode" in resumeErr
                      ? (resumeErr as { rpcCode?: unknown }).rpcCode
                      : undefined;
                  if (!closed && supportsSessionLoad && rpcCode === -32601) {
                    sessionResult = await tryLoadSession();
                  } else {
                    throw resumeErr;
                  }
                }
              }
              actuallyResumed = true;
            } catch (err) {
              // 仅明确“会话不存在/过期/不支持”可透明新建；传输中断、超时或瞬时错误必须向上抛出。
              if (closed || !isSessionExpiredRpcError(err)) throw err;
            }
          }

          if (!sessionResult) {
            if (options.nativeSlashPrompt?.requireExistingSession) {
              throw new Error("native_compact_session_expired: 原生会话已失效，无法执行原生 /compact");
            }
            if (options.resumedSessionId) {
              actuallyResumed = false;
              options.onWarning?.(`[mangosteen] ⚠️ ${profile.logName} 原生会话已失效，已自动切换为完整交接上下文重建会话\n`);
            }
            const nativeSlashForNew = getEffectiveNativeSlash();
            const appendSystemPrompt = supportsSystemPromptAppend
              ? nativeSlashForNew?.contextPrefix.trim() || options.developerInstructions?.trim() || undefined
              : undefined;
            sessionResult = await sendRequest<Record<string, unknown>>("session/new", {
              cwd: options.cwd,
              mcpServers: acpMcpServers,
              ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
              ...(appendSystemPrompt
                ? { _meta: { antigravity: { systemPrompt: { append: appendSystemPrompt } } } }
                : {}),
            });
            if (appendSystemPrompt) {
              contextInjectedViaSystemPrompt = true;
            }
          }

          const resolvedSessionId =
            sessionResult && typeof sessionResult.sessionId === "string" ? sessionResult.sessionId : undefined;
          if (!resolvedSessionId) {
            throw new Error(`${profile.logName} session/new did not return a sessionId`);
          }
          sessionId = resolvedSessionId;
          options.onSessionId?.(sessionId);

          const rawModelsField =
            sessionResult.models && typeof sessionResult.models === "object"
              ? (sessionResult.models as Record<string, unknown>)
              : undefined;
          const modelsCurrentId =
            typeof rawModelsField?.currentModelId === "string" && rawModelsField.currentModelId.trim()
              ? rawModelsField.currentModelId.trim()
              : undefined;
          const rawAvailableModels = Array.isArray(rawModelsField?.availableModels)
            ? (rawModelsField.availableModels as Array<Record<string, unknown>>)
            : [];
          const availableModelIds = rawAvailableModels
            .map((m) => (typeof m?.modelId === "string" ? m.modelId : typeof m?.id === "string" ? m.id : ""))
            .filter(Boolean);
          if (profile.harness === "acp" && options.onDiscoveredModels && rawAvailableModels.length > 0) {
            const discovered = rawAvailableModels
              .map((m) => {
                const id = typeof m?.modelId === "string" ? m.modelId : typeof m?.id === "string" ? m.id : "";
                const label = typeof m?.name === "string" ? m.name : typeof m?.label === "string" ? m.label : undefined;
                return id ? { id, ...(label ? { label } : {}) } : null;
              })
              .filter((m): m is { id: string; label?: string } => Boolean(m));
            if (discovered.length > 0) options.onDiscoveredModels(discovered);
          }

          const rawModesField =
            sessionResult.modes && typeof sessionResult.modes === "object"
              ? (sessionResult.modes as Record<string, unknown>)
              : undefined;
          const currentModeId =
            typeof rawModesField?.currentModeId === "string" && rawModesField.currentModeId.trim()
              ? rawModesField.currentModeId.trim()
              : undefined;
          const availableModeIds = Array.isArray(rawModesField?.availableModes)
            ? (rawModesField.availableModes as Array<Record<string, unknown>>)
                .map((m) => (typeof m?.id === "string" ? m.id : typeof m?.modeId === "string" ? m.modeId : ""))
                .filter(Boolean)
            : [];

          activeSession = {
            sessionId,
            cwd: options.cwd,
            mcpSignature: currentMcpSignature,
            currentConfigOptions: [],
            availableModelIds,
            ...(modelsCurrentId ? { modelsCurrentId } : {}),
            availableModeIds,
            ...(currentModeId ? { currentModeId } : {}),
          };
          updateConfigOptions(sessionResult.configOptions);

          const modelConfigCheck = activeSession.currentConfigOptions.find(
            (c) => c?.id === "model" || c?.category === "model",
          );
          const hasAvailableModels = Boolean(modelConfigCheck) || availableModelIds.length > 0;
          const resumedReturnedMinimalEmpty =
            actuallyResumed === true &&
            sessionResult.configOptions === undefined &&
            sessionResult.models === undefined;
          if (profile.requireModelConfig && !hasAvailableModels && !resumedReturnedMinimalEmpty) {
            throw new Error(`${profile.logName} 无法加载可用模型目录，请检查登录状态或网络代理连接`);
          }
        }

        if (profile.autoGeneratesSessionTitle && options.collectSessionTitle && options.onSessionTitle) {
          if (!titleWatch || titleWatch.sessionId !== sessionId) {
            clearTitleWatch();
            titleWatch = {
              sessionId,
              cwd: options.cwd,
              callback: options.onSessionTitle,
              resolved: false,
            };
          } else {
            titleWatch.callback = options.onSessionTitle;
          }
        } else if (titleWatch && titleWatch.sessionId !== sessionId) {
          clearTitleWatch();
        }

        const currentConfigOptions = activeSession.currentConfigOptions;
        const availableModelIds = activeSession.availableModelIds;
        const modelsCurrentId = activeSession.modelsCurrentId;
        const modelConfig = currentConfigOptions.find((c) => c?.id === "model" || c?.category === "model");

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
          typeof modelConfig?.currentValue === "string"
            ? modelConfig.currentValue
            : (activeSession.effectiveModel ?? modelsCurrentId);
        let effectiveModel = currentModel;
        let modelFallback = false;

        let modelSwitchFailedOnResume = false;
        const applyTargetModelOnActiveSession = async (): Promise<boolean> => {
          const curCfgOpts = activeSession!.currentConfigOptions;
          const availModels = activeSession!.availableModelIds;
          const mCurId = activeSession!.modelsCurrentId;
          const mConfig = curCfgOpts.find((c) => c?.id === "model" || c?.category === "model");
          const modelsOnly = !mConfig && (availModels.length > 0 || Boolean(mCurId));
          const curModel =
            typeof mConfig?.currentValue === "string"
              ? mConfig.currentValue
              : (activeSession!.effectiveModel ?? mCurId);
          effectiveModel = curModel;
          if (!targetModel || targetModel === "default") return true;

          const strippedTarget = targetModel.replace(/-(minimal|low|medium|high|xhigh|max)$/i, "");
          if (modelsOnly) {
            const variantCandidate = targetEffort ? `${strippedTarget}-${targetEffort}` : undefined;
            let resolvedTargetModel: string | undefined;
            if (variantCandidate && availModels.includes(variantCandidate)) {
              resolvedTargetModel = variantCandidate;
            } else if (availModels.length === 0 || availModels.includes(targetModel)) {
              resolvedTargetModel = targetModel;
            } else if (strippedTarget !== targetModel && availModels.includes(strippedTarget)) {
              resolvedTargetModel = strippedTarget;
            } else if (targetEffort) {
              const prefix = `${strippedTarget}-`;
              const familyEfforts = availModels
                .filter((id) => id.startsWith(prefix))
                .map((id) => id.slice(prefix.length));
              const nearest = pickNearestEffortOption(targetEffort, familyEfforts);
              if (nearest && availModels.includes(`${prefix}${nearest}`)) {
                resolvedTargetModel = `${prefix}${nearest}`;
              }
            }
            if (resolvedTargetModel) {
              effectiveModel = resolvedTargetModel;
              if (curModel !== resolvedTargetModel) {
                try {
                  await sendRequest("session/set_model", { sessionId, modelId: resolvedTargetModel });
                  activeSession!.modelsCurrentId = resolvedTargetModel;
                } catch (err) {
                  if (closed) throw err;
                  effectiveModel = curModel;
                  modelFallback = true;
                  options.onWarning?.(
                    `[mangosteen] ⚠️ ${profile.logName} 切换模型 ${resolvedTargetModel} 失败 (${err instanceof Error ? err.message : String(err)})\n`,
                  );
                  return false;
                }
              }
              return true;
            }
            modelFallback = true;
            options.onWarning?.(`[mangosteen] ⚠️ ${profile.logName} 当前会话不支持模型 ${targetModel}\n`);
            return false;
          }

          const allowedModels = extractConfigOptionValues(mConfig?.options);
          const resolvedTargetModel =
            allowedModels.length === 0 || allowedModels.includes(targetModel)
              ? targetModel
              : strippedTarget !== targetModel && allowedModels.includes(strippedTarget)
                ? strippedTarget
                : undefined;
          if (resolvedTargetModel) {
            effectiveModel = resolvedTargetModel;
            if (curModel !== resolvedTargetModel) {
              try {
                const setRes = await sendRequest<Record<string, unknown>>("session/set_config_option", {
                  sessionId,
                  configId: typeof mConfig?.id === "string" ? mConfig.id : "model",
                  value: resolvedTargetModel,
                });
                updateConfigOptions(setRes?.configOptions);
              } catch (err) {
                if (closed) throw err;
                effectiveModel = curModel;
                modelFallback = true;
                options.onWarning?.(
                  `[mangosteen] ⚠️ ${profile.logName} 切换模型 ${resolvedTargetModel} 失败 (${err instanceof Error ? err.message : String(err)})\n`,
                );
                return false;
              }
            }
            return true;
          }
          modelFallback = true;
          options.onWarning?.(`[mangosteen] ⚠️ ${profile.logName} 当前会话不支持模型 ${targetModel}\n`);
          return false;
        };

        const switchedOk = await applyTargetModelOnActiveSession();
        // Calibration 5: Never silently trap a user on the old model after resuming a shared runtime session!
        // If explicit model switching fails on a resumed session, transparently fall back to a fresh session/new.
        if (!switchedOk && actuallyResumed === true && targetModel && targetModel !== "default") {
          if (options.nativeSlashPrompt?.requireExistingSession) {
            throw new Error(
              `${profile.logName} 续聊会话无法切换至目标模型 ${targetModel}，无法在空会话上执行 /${options.nativeSlashPrompt.command}`,
            );
          }
          modelSwitchFailedOnResume = true;
          actuallyResumed = false;
          modelFallback = false;
          options.onWarning?.(
            `[mangosteen] ⚠️ ${profile.logName} 续聊会话无法切换至目标模型 ${targetModel}，已自动新建干净会话并注入交接上下文\n`,
          );
          const nativeSlashForNew = getEffectiveNativeSlash();
          const appendSystemPrompt = supportsSystemPromptAppend
            ? nativeSlashForNew?.contextPrefix.trim() || options.developerInstructions?.trim() || undefined
            : undefined;
          const freshResult = await sendRequest<Record<string, unknown>>("session/new", {
            cwd: options.cwd,
            mcpServers: acpMcpServers,
            ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
            ...(appendSystemPrompt
              ? { _meta: { antigravity: { systemPrompt: { append: appendSystemPrompt } } } }
              : {}),
          });
          if (appendSystemPrompt) contextInjectedViaSystemPrompt = true;
          const freshId = typeof freshResult?.sessionId === "string" ? freshResult.sessionId : undefined;
          if (!freshId) {
            throw new Error(`${profile.logName} session/new fallback did not return a sessionId`);
          }
          sessionId = freshId;
          options.onSessionId?.(sessionId);
          const freshModelsField =
            freshResult.models && typeof freshResult.models === "object"
              ? (freshResult.models as Record<string, unknown>)
              : undefined;
          const freshModesField =
            freshResult.modes && typeof freshResult.modes === "object"
              ? (freshResult.modes as Record<string, unknown>)
              : undefined;
          activeSession = {
            sessionId,
            cwd: options.cwd,
            mcpSignature: currentMcpSignature,
            currentConfigOptions: [],
            availableModelIds: Array.isArray(freshModelsField?.availableModels)
              ? (freshModelsField.availableModels as Array<Record<string, unknown>>)
                  .map((m) => (typeof m?.modelId === "string" ? m.modelId : typeof m?.id === "string" ? m.id : ""))
                  .filter(Boolean)
              : [],
            ...(typeof freshModelsField?.currentModelId === "string" && freshModelsField.currentModelId.trim()
              ? { modelsCurrentId: freshModelsField.currentModelId.trim() }
              : {}),
            availableModeIds: Array.isArray(freshModesField?.availableModes)
              ? (freshModesField.availableModes as Array<Record<string, unknown>>)
                  .map((m) => (typeof m?.id === "string" ? m.id : typeof m?.modeId === "string" ? m.modeId : ""))
                  .filter(Boolean)
              : [],
            ...(typeof freshModesField?.currentModeId === "string" && freshModesField.currentModeId.trim()
              ? { currentModeId: freshModesField.currentModeId.trim() }
              : {}),
          };
          updateConfigOptions(freshResult.configOptions);
          await applyTargetModelOnActiveSession();
        }
        if (modelFallback && targetModel && targetModel !== "default") {
          tainted = true;
          options.onEffectiveModel?.({ fallback: true });
          throw new Error(`${profile.logName} 无法使用指定模型 ${targetModel}，已暂停，请确认后重新选择模型`);
        }
        void modelSwitchFailedOnResume;
        activeSession.effectiveModel = effectiveModel;

        const modeConfig = activeSession.currentConfigOptions.find((c) => c?.id === "mode" || c?.category === "mode");
        const modeCandidates = resolveAcpNativeModeCandidates(
          options.permissionPolicy,
          options.osSandboxActive === true,
        );
        if (modeConfig && typeof modeConfig.id === "string") {
          const availableModes = extractConfigOptionValues(modeConfig.options);
          const desiredMode = modeCandidates.find((m) => availableModes.includes(m));
          if (desiredMode && modeConfig.currentValue !== desiredMode) {
            try {
              const setRes = await sendRequest<Record<string, unknown>>("session/set_config_option", {
                sessionId,
                configId: modeConfig.id,
                value: desiredMode,
              });
              updateConfigOptions(setRes?.configOptions);
              activeSession.currentModeId = desiredMode;
            } catch (err) {
              if (closed) throw err;
              options.onWarning?.(
                `[mangosteen] ⚠️ ${profile.logName} 切换权限模式 ${desiredMode} 失败 (${err instanceof Error ? err.message : String(err)})\n`,
              );
            }
          }
        } else if (activeSession.availableModeIds.length > 0) {
          const desiredMode = modeCandidates.find((m) => activeSession!.availableModeIds.includes(m));
          if (desiredMode && activeSession.currentModeId !== desiredMode) {
            try {
              await sendRequest("session/set_mode", {
                sessionId,
                modeId: desiredMode,
              });
              activeSession.currentModeId = desiredMode;
            } catch (err) {
              if (closed) throw err;
              options.onWarning?.(
                `[mangosteen] ⚠️ ${profile.logName} session/set_mode 切换模式 ${desiredMode} 失败 (${err instanceof Error ? err.message : String(err)})\n`,
              );
            }
          }
        }

        // Guard restricted turns (Plan / Review / Read-Only): never dispatch a restricted turn
        // on a session that remains stuck in an auto-write/full-access mode (e.g. a warm `yolo`
        // session whose downgrade RPC failed or that advertises no non-write mode).
        if (isRestrictedAcpPolicy(options.permissionPolicy)) {
          const latestModeConfig = activeSession.currentConfigOptions.find(
            (c) => c?.id === "mode" || c?.category === "mode",
          );
          const effectiveMode =
            (typeof latestModeConfig?.currentValue === "string" && latestModeConfig.currentValue.trim()
              ? latestModeConfig.currentValue.trim()
              : undefined) ?? activeSession.currentModeId;
          if ((effectiveMode && ACP_WRITE_AUTO_MODES.has(effectiveMode)) ||
              (options.resumedSessionId && activeSession.availableModeIds.includes("plan") && effectiveMode !== "plan")) {
            tainted = true;
            throw new Error(
              `${profile.logName} 无法从自动写入模式 (${effectiveMode}) 切换到只读/方案模式，已中止本次只读执行以防意外改动代码`,
            );
          }
        }

        if (targetEffort) {
          const effortConfig = activeSession.currentConfigOptions.find((c) => {
            const id = typeof c?.id === "string" ? c.id.toLowerCase() : "";
            const cat = typeof c?.category === "string" ? c.category.toLowerCase() : "";
            return (
              id === "reasoning_effort" ||
              id === "reasoningeffort" ||
              id === "thought_level" ||
              id === "thinking_level" ||
              id === "thinkinglevel" ||
              id === "thinking" ||
              id === "effort" ||
              id === "reasoning" ||
              id === "variant" ||
              cat === "thought_level" ||
              cat === "reasoning" ||
              cat === "reasoning_effort" ||
              cat === "thinking"
            );
          });
          if (effortConfig && typeof effortConfig.id === "string") {
            const currentEffort =
              typeof effortConfig.currentValue === "string" ? effortConfig.currentValue : undefined;
            const allowedValues = extractConfigOptionValues(effortConfig.options);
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
                if (closed) throw err;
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

        const protocolSetupMs = Math.max(0, Date.now() - setupStartedAt);
        options.onProtocolSetupMs?.(protocolSetupMs);

        options.onDisplayText?.(
          `⚡ ${profile.displayName} 引擎已就绪${hotSessionHit ? " (热复用)" : ""} (model: ${effectiveModel || options.model || "default"}, session: ${sessionId})\n`,
        );

        turn.promptDispatched = true;
        options.onPhase?.("awaiting_first_token");
        const effectiveNativeSlash = getEffectiveNativeSlash();
        const resolvedFallbackPrompt =
          !effectiveNativeSlash && actuallyResumed === false && options.fallbackFreshPrompt
            ? typeof options.fallbackFreshPrompt === "function"
              ? options.fallbackFreshPrompt()
              : options.fallbackFreshPrompt
            : undefined;
        let currentPromptText = effectiveNativeSlash
          ? contextInjectedViaSystemPrompt ||
            !effectiveNativeSlash.contextPrefix.trim() ||
            effectiveNativeSlash.isNoArgCommand
            ? effectiveNativeSlash.rawUserText
            : `${effectiveNativeSlash.rawUserText}\n\n${effectiveNativeSlash.contextPrefix.trim()}`
          : (resolvedFallbackPrompt ??
            (contextInjectedViaSystemPrompt && options.promptWithoutRolePrefix
              ? options.promptWithoutRolePrefix
              : options.prompt));
        let currentAttachments: readonly DriverInputAttachment[] | undefined =
          actuallyResumed === false && options.fallbackInputAttachments
            ? options.fallbackInputAttachments
            : options.inputAttachments;

        while (true) {
          turn.roundUsage = undefined;
          turn.promptActive = true;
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
            turn.promptActive = false;
          }

          lineFramer.flush();
          flushBuffers(turn);

          if (turn.steerCancelInFlight) {
            const nowTs = Date.now();
            for (const tool of turn.activeTools.values()) {
              if (tool.ended) continue;
              tool.ended = true;
              options.onTraceEvent?.({
                type: "tool.end",
                turnIndex: Math.max(1, turn.turnIndex),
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
            turn.activeTools.clear();
          }

          const promptUsage =
            promptRes?.usage && typeof promptRes.usage === "object"
              ? normalizeAcpUsage(promptRes.usage as Record<string, unknown>)
              : undefined;
          const usageForRound = promptUsage ?? turn.roundUsage;
          turn.accumulatedUsage = addAcpUsage(turn.accumulatedUsage, usageForRound);
          const contextTokens = activeSession?.latestContextTokens ?? usageForRound?.inputTokens;
          if (turn.turnOpen || usageForRound || contextTokens !== undefined) {
            options.onTraceEvent?.({
              type: "turn.end",
              turnIndex: Math.max(1, turn.turnIndex),
              ...(contextTokens !== undefined ? { contextTokens } : {}),
              ...(usageForRound ? { usage: usageForRound } : {}),
            });
            turn.turnOpen = false;
          }

          const wasCancelledForSteer = turn.steerCancelInFlight;
          const canContinueForSteer =
            turn.pendingSteers.length > 0 &&
            !turn.cancelled &&
            !closed &&
            (!promptErr || (wasCancelledForSteer && isSteerCancelError(promptErr)));

          const currentRoundReply = turn.replyTracker.buildReply();

          if (canContinueForSteer) {
            const batch = turn.pendingSteers.splice(0);
            turn.steerCancelInFlight = false;
            turn.activeTools.clear();
            if (currentRoundReply) {
              if (wasCancelledForSteer) {
                turn.lastInterruptedReply = currentRoundReply;
              } else {
                turn.completedRoundReplies.push(currentRoundReply);
              }
            }
            turn.replyTracker.reset();
            currentPromptText = batch.length === 1 ? batch[0]!.text : batch.map((item) => item.text).join("\n\n");
            continue;
          }

          turn.steerCancelInFlight = false;
          if (promptErr) {
            throw promptErr;
          }
          if (currentRoundReply) {
            turn.completedRoundReplies.push(currentRoundReply);
          }
          clearSyntheticTimers(turn);
          invalidateAllSyntheticQuestions(turn, "server_resolved");
          turn.runFinished = true;
          break;
        }

        const finalReply = turn.completedRoundReplies.join("\n\n").trim() || turn.lastInterruptedReply;
        if (finalReply) {
          options.onReplyText?.(finalReply);
        }
        if (turn.accumulatedUsage) {
          options.onUsage?.(turn.accumulatedUsage, Math.max(1, turn.turnIndex));
        }

        // Unbind turn immediately (0ms settlement; caller decides whether to pool or disposeAsync).
        if (currentTurn === turn) currentTurn = null;
        const reusable = isReusable();
        if (reusable && profile.autoGeneratesSessionTitle && supportsSessionList && titleWatch && !titleWatch.resolved) {
          const watch = titleWatch;
          const initialLookup = querySessionListTitle(watch.sessionId, watch.cwd, 2000).then((found) => {
            if (found || watch.resolved || titleWatch !== watch || closed || childExited || tainted) return;
            watch.retryTimer = setTimeout(() => {
              watch.retryTimer = undefined;
              if (watch.resolved || titleWatch !== watch || closed || childExited || tainted) return;
              void querySessionListTitle(watch.sessionId, watch.cwd, 2000);
            }, 2500);
            watch.retryTimer.unref?.();
          });
          const tracked = initialLookup.finally(() => {
            if (pendingInitialTitleLookup === tracked) {
              pendingInitialTitleLookup = null;
            }
          });
          pendingInitialTitleLookup = tracked;
        }
        return {
          exitCode: 0,
          sessionId,
          ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
          reusable,
        };
      } catch (err) {
        flushBuffers(turn);
        clearSyntheticTimers(turn);
        invalidateAllSyntheticQuestions(turn, "run_cleanup");
        tainted = true;
        const errMsg = sanitizeOutput(err instanceof Error ? err.message : String(err), 1500).text;
        if (!turn.cancelled) {
          options.onTraceEvent?.({ type: "run.error", message: errMsg });
          options.onDisplayText?.(`❌ ${errMsg}\n`);
        }
        if (currentTurn === turn) currentTurn = null;
        return {
          exitCode: 1,
          sessionId: activeSession?.sessionId,
          errorMessage: errMsg,
          handshakeFailed: !turn.promptDispatched && !turn.cancelled,
          ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
          reusable: false,
        };
      }
    };

    const steer = async (input: { text: string; steerId: string }): Promise<SteerResult> => {
      if (closed || turn.cancelled || turn.runFinished || currentTurn !== turn) {
        return { accepted: false, mode: "cancel_and_continue", reason: "not_running" };
      }
      const sid = activeSession?.sessionId;
      if (!turn.promptDispatched || !sid) {
        return { accepted: false, mode: "cancel_and_continue", reason: "initializing" };
      }
      if (!turn.promptActive && !turn.steerCancelInFlight) {
        return { accepted: false, mode: "cancel_and_continue", reason: "turn_completed" };
      }
      clearSyntheticTimers(turn);
      for (const [cid, superseded] of [...turn.activeSyntheticQuestions.entries()]) {
        const tool = turn.activeTools.get(cid);
        if (tool && !tool.ended) {
          tool.answeredSynthetically = true;
          tool.syntheticAnswerSummary = `已通过直接输入回复：${input.text.trim().slice(0, 200)}`;
        }
        invalidateSyntheticQuestion(turn, superseded.callId, "superseded_by_steer");
      }
      turn.pendingSteers.push({ steerId: input.steerId, text: input.text });
      if (!turn.steerCancelInFlight && turn.promptActive) {
        turn.steerCancelInFlight = true;
        writeJsonLine({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: sid },
        });
      }
      return {
        accepted: true,
        mode: "cancel_and_continue",
        turnIndex: Math.max(1, turn.turnIndex),
      };
    };

    const donePromise = runProtocol();

    const hardCancel = () => {
      tainted = true;
      clearSyntheticTimers(turn);
      invalidateAllSyntheticQuestions(turn, "run_cleanup");
      turn.cancelled = true;
      turn.runFinished = true;
      turn.promptActive = false;
      turn.steerCancelInFlight = false;
      turn.pendingSteers.length = 0;
      if (activeSession?.sessionId) {
        writeJsonLine({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: activeSession.sessionId },
        });
      }
      rejectAllPending(new Error("cancelled"));
    };

    const gracefulInterrupt = async (
      graceMs = 4000,
      onBeforeInterrupt?: () => void,
      onBeforeHardCancel?: () => void,
    ): Promise<boolean> => {
      if (turn.runFinished) return true;
      turn.interrupting = true;
      tainted = true;
      clearSyntheticTimers(turn);
      turn.pendingSteers.length = 0;
      // Allow caller to resolve pending elicitation RPCs so `{ action: "cancel" }` flushes over stdio
      // BEFORE we send `session/cancel` (while `!turn.cancelled` still allows JSON-RPC responses).
      try {
        onBeforeInterrupt?.();
      } catch {
        // Ignore callback errors.
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (turn.runFinished) return true;
      if (activeSession?.sessionId && !closed) {
        writeJsonLine({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: activeSession.sessionId },
        });
      }
      const settled = await Promise.race<boolean>([
        donePromise.then(() => true, () => false),
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), Math.max(100, graceMs));
          timer.unref?.();
        }),
      ]);
      if (!settled) {
        try {
          onBeforeHardCancel?.();
        } catch {
          // Ignore callback errors.
        }
        hardCancel();
      }
      return settled;
    };

    return {
      done: donePromise,
      steer,
      cancel: hardCancel,
      gracefulInterrupt,
    };
  };

  return {
    child,
    profile,
    get initialized() {
      return initialized;
    },
    get supportsPlanSwitch() {
      return activeSession?.availableModeIds.includes("plan") === true;
    },
    get activeSessionId() {
      return activeSession?.sessionId;
    },
    isReusable,
    markTainted: () => {
      tainted = true;
    },
    executeTurn,
    getPendingTitleLookup: () => pendingInitialTitleLookup,
    disposeAsync,
  };
}

/**
 * 一次性 ACP 驱动封装：执行单轮后立即结算（0ms），并在首次标题查询完成或超时后异步关闭子进程。
 */
export function driveAcpProcess(
  child: ChildProcess,
  options: AcpSessionOptions,
  profile: AcpHarnessProfile,
): AcpHandle {
  const conn = createAcpClientConnection(child, profile);
  const handle = conn.executeTurn(options);
  const done = handle.done.then((result) => {
    const pendingTitle = result.exitCode === 0 ? conn.getPendingTitleLookup() : null;
    if (pendingTitle) {
      void pendingTitle.finally(() => {
        conn.disposeAsync(300);
      });
    } else {
      conn.disposeAsync(300);
    }
    return result;
  });
  return {
    done,
    steer: handle.steer,
    gracefulInterrupt: async (graceMs, onBeforeInterrupt) => {
      const clean = await handle.gracefulInterrupt(graceMs, onBeforeInterrupt);
      if (!clean) conn.disposeAsync(0);
      return clean;
    },
    cancel: () => {
      handle.cancel();
      conn.disposeAsync(0);
    },
  };
}

export const ACP_CAPABILITIES: DriverCapabilities = {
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
    warmPoolProtocol: "acp",
    canHandle: (ctx) =>
      ctx.target.harness === profile.harness &&
      profile.supportedActions.includes(ctx.action),
    resolveSpawn: (ctx) => {
      const bin = ctx.targetHarnessInfo?.executable || profile.defaultExecutable;
      const modelInfo =
        ctx.targetHarnessInfo?.models.find((m) => m.id === ctx.target.model) ??
        ctx.targetHarnessInfo?.models.find(
          (m) => m.effortVariants && Object.values(m.effortVariants).includes(ctx.target.model),
        );
      const baseArgs = dedupeArgs([
        ...profile.spawnArgs,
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
        gracefulInterrupt: handle.gracefulInterrupt,
        steer: handle.steer,
        flush: () => {},
        readReplyTail: () => "",
      };
      return session;
    },
  };
}

export function resolveCustomAcpRuntimeTarget(
  modelId: string,
  hubDir?: string,
): { agent: CustomAcpAgentConfig; bareModel?: string; profile: AcpHarnessProfile } {
  const parsed = parseCustomAcpModelId(modelId);
  if (!parsed) {
    throw new MangosteenError("invalid_input", `无效的自定义 ACP 模型标识：${modelId}`);
  }
  const cfg = readAcpConfigFile(hubDir);
  const agent = cfg.agents.find((a) => a.id === parsed.agentId);
  if (!agent || agent.enabled === false) {
    throw new MangosteenError(
      "not_found",
      `未找到已启用的自定义 ACP Agent：${parsed.agentId}（请检查 ~/.mangosteen-hub/acp.json）`,
    );
  }
  const bareModel = parsed.model ?? agent.defaultModel;
  const profile: AcpHarnessProfile = {
    harness: "acp",
    displayName: agent.name,
    logName: `acp:${agent.id}`,
    defaultExecutable: agent.command,
    spawnArgs: agent.args ?? [],
    supportedActions: ["turn", "plan", "heal", "review", "summarize"],
    protocolOnly: true,
    resolveConfigSelection: (target, modelInfo) => {
      // Resolve dynamically per turn so warm-pooled custom ACP workers honor model switches
      // instead of staying pinned to Turn 1's closure-captured `bareModel`.
      const rawTargetModel = target.model?.trim() ?? "";
      let dynamicBareModel: string | undefined;
      if (rawTargetModel && rawTargetModel !== "default") {
        const prefix = `${agent.id}/`;
        if (rawTargetModel.startsWith(prefix)) {
          const rest = rawTargetModel.slice(prefix.length).trim();
          dynamicBareModel = rest && rest !== "default" ? rest : undefined;
        } else {
          dynamicBareModel = rawTargetModel;
        }
      }
      const resolvedModel = dynamicBareModel ?? agent.defaultModel;
      const adaptedEffort = modelInfo
        ? modelInfo.effortLocked
          ? modelInfo.defaultEffort
          : modelInfo.supportedEfforts?.length === 0
            ? undefined
            : clampEffortToModel(target.reasoningEffort, modelInfo)
        : target.reasoningEffort;
      return {
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(adaptedEffort ? { reasoningEffort: adaptedEffort } : {}),
      };
    },
  };
  return { agent, bareModel, profile };
}

export function createCustomAcpDriver(options: { hubDir?: string } = {}): HarnessRunDriver {
  return {
    id: "acp",
    warmPoolProtocol: "acp",
    canHandle: (ctx) =>
      ctx.target.harness === "acp" &&
      ["turn", "plan", "heal", "review", "summarize"].includes(ctx.action),
    resolveSpawn: (ctx) => {
      const { agent } = resolveCustomAcpRuntimeTarget(ctx.target.model, options.hubDir);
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
      const { bareModel, profile } = resolveCustomAcpRuntimeTarget(attachOptions.model, options.hubDir);
      const handle = driveAcpProcess(
        child,
        mapAcpAttachOptions({
          ...attachOptions,
          model: bareModel ?? attachOptions.model,
        }),
        profile,
      );
      return {
        driverId: "acp",
        capabilities: ACP_CAPABILITIES,
        done: handle.done,
        cancel: handle.cancel,
        gracefulInterrupt: handle.gracefulInterrupt,
        steer: handle.steer,
        flush: () => {},
        readReplyTail: () => "",
      };
    },
  };
}

export function mapAcpAttachOptions(options: DriverAttachOptions): AcpSessionOptions {
  return {
    cwd: options.cwd,
    prompt: options.prompt,
    ...(options.developerInstructions ? { developerInstructions: options.developerInstructions } : {}),
    ...(options.promptWithoutRolePrefix ? { promptWithoutRolePrefix: options.promptWithoutRolePrefix } : {}),
    ...(options.fallbackFreshPrompt ? { fallbackFreshPrompt: options.fallbackFreshPrompt } : {}),
    ...(options.nativeSlashPrompt ? { nativeSlashPrompt: options.nativeSlashPrompt } : {}),
    ...(options.fallbackNativeSlashPrompt ? { fallbackNativeSlashPrompt: options.fallbackNativeSlashPrompt } : {}),
    ...(options.inputAttachments && options.inputAttachments.length > 0
      ? { inputAttachments: options.inputAttachments }
      : {}),
    ...(options.fallbackInputAttachments && options.fallbackInputAttachments.length > 0
      ? { fallbackInputAttachments: options.fallbackInputAttachments }
      : {}),
    ...(options.extraDirs && options.extraDirs.length > 0 ? { extraDirs: options.extraDirs } : {}),
    ...(options.mcpServers && options.mcpServers.length > 0 ? { mcpServers: options.mcpServers } : {}),
    ...(options.mcpSignature ? { mcpSignature: options.mcpSignature } : {}),
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    resumedSessionId: options.resumedSessionId,
    permissionPolicy: options.permissionPolicy,
    ...(options.osSandboxActive ? { osSandboxActive: true } : {}),
    ...(options.targetModelInfo ? { modelInfo: options.targetModelInfo } : {}),
    onActivity: options.onActivity,
    ...(options.onPhase ? { onPhase: options.onPhase } : {}),
    ...(options.onProtocolSetupMs ? { onProtocolSetupMs: options.onProtocolSetupMs } : {}),
    onSessionId: options.onSessionId,
    ...(options.collectSessionTitle ? { collectSessionTitle: true } : {}),
    ...(options.onSessionTitle ? { onSessionTitle: options.onSessionTitle } : {}),
    ...(options.onEffectiveModel ? { onEffectiveModel: options.onEffectiveModel } : {}),
    ...(options.onAvailableCommands ? { onAvailableCommands: options.onAvailableCommands } : {}),
    ...(options.onDiscoveredModels ? { onDiscoveredModels: options.onDiscoveredModels } : {}),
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
