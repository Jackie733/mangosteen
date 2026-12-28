import * as fs from "node:fs";
import * as path from "node:path";
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { createLineFramer } from "./drivers/jsonrpc_process.ts";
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
import { getRuntimeBuildMetadata } from "../core/runtime_binary.ts";
import { sanitizeOutput } from "../core/validate.ts";
import type { RunApprovalHandler } from "./approval_policy.ts";
import type { ElicitationRequestInput, ElicitationResolveSource } from "./elicitation_broker.ts";
import { isSessionExpiredRpcError } from "./harness_cmd.ts";
import type { DriverAttachOptions, RunExecutionPhase, RunPermissionPolicy, SteerResult } from "./drivers/types.ts";
import type { CapturedGeneratedMedia } from "./media_ingest.ts";
import { computeMcpServersSignature, type ResolvedMcpServer } from "./mcp_config.ts";
import {
  classifyToolName,
  extractTouchedFiles,
  formatToolInputBounded,
  formatToolOutputBounded,
  formatTraceTextBounded,
  summarizeToolInput,
  toSafeCount,
  type PartialTraceEvent,
} from "./stream_adapters.ts";

export interface CodexAppServerOptions extends Pick<DriverAttachOptions, "requestDelegation" | "delegationKind"> {
  cwd: string;
  prompt: string;
  /** Optional developer-role instructions delivered via Codex `thread/start` `developerInstructions`. */
  developerInstructions?: string;
  /** Prompt text with `role_prefix` omitted when `developerInstructions` is sent via `thread/start`. */
  promptWithoutRolePrefix?: string;
  fallbackFreshPrompt?: string | (() => string);
  /** Local image file paths to send as native `localImage` items in `turn/start`. */
  inputImages?: string[];
  /** Inherited image paths to send when `thread/resume` fails and falls back to `fallbackFreshPrompt`. */
  fallbackInputImages?: string[];
  /** Effective MCP servers injected via Codex `thread/start` / `thread/resume` `config.mcp_servers`. */
  mcpServers?: ResolvedMcpServer[];
  /** Stable fingerprint of `mcpServers` for hot-thread fencing (never logged). */
  mcpSignature?: string;
  model?: string;
  reasoningEffort?: string;
  resumedSessionId?: string;
  permissionPolicy: RunPermissionPolicy;
  externalSandboxActive: boolean;
  onActivity?: () => void;
  onPhase?: (phase: RunExecutionPhase) => void;
  onProtocolSetupMs?: (ms: number) => void;
  onSessionId?: (sessionId: string) => void;
  onSessionTitle?: (title: string) => void;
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
  /** Structured follow-up questions emitted on non-blocking `agentMessage.questions` (Codex 0.178+). */
  onStructuredQuestions?: (fields: ElicitationField[]) => void;
}

export interface CodexAppServerHandle {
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

export interface CodexClientConnection {
  readonly child: ChildProcess;
  readonly initialized: boolean;
  readonly activeThreadId: string | undefined;
  isReusable(): boolean;
  markTainted(): void;
  executeTurn(options: CodexAppServerOptions): CodexAppServerHandle;
  compactThread(threadId: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<{ ok: boolean; error?: string }>;
  disposeAsync(graceMs?: number, onSettled?: () => void): void;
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

const CODEX_BACKEND_CONNECT_STDERR_RE =
  /Connection failed:\s*error sending request|error sending request for url \(https:\/\/(?:chatgpt\.com|api\.openai\.com)\//i;
const CODEX_WORKSPACE_ROUTING_ERR_RE = /workspace routing discovery failed/i;
const CODEX_CONNECTION_ERR_RE =
  /Connection failed:\s*error sending request|error sending request for url \(https:\/\/(?:chatgpt\.com|api\.openai\.com)\//i;

export function formatCodexTurnError(
  rawMessage: string,
  opts: {
    additionalDetails?: string | null;
    sawBackendConnectionError?: boolean;
  } = {},
): string {
  let base = sanitizeOutput(rawMessage, 1200).text.trim() || "Codex turn failed";
  const details =
    typeof opts.additionalDetails === "string"
      ? sanitizeOutput(opts.additionalDetails, 300).text.trim()
      : "";
  if (details && !base.toLowerCase().includes(details.toLowerCase())) {
    base = `${base}: ${details}`;
  }
  if (CODEX_WORKSPACE_ROUTING_ERR_RE.test(base)) {
    const hint = opts.sawBackendConnectionError
      ? "Codex 无法连接后端服务 chatgpt.com，通常为当前网络或代理出口节点异常所致，请检查代理节点连通性或稍后重试"
      : "Codex 后端路由发现失败，通常由网络/代理到 chatgpt.com 连通异常或上游服务短暂故障引起，请检查网络代理或稍后重试";
    return sanitizeOutput(`${base}（${hint}）`, 1500).text;
  }
  if (CODEX_CONNECTION_ERR_RE.test(base)) {
    return sanitizeOutput(
      `${base}（Codex 无法连接 OpenAI/ChatGPT 后端服务，请检查网络或代理出口节点连通性后重试）`,
      1500,
    ).text;
  }
  return sanitizeOutput(base, 1500).text;
}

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
  if (policy === "plan") {
    return {
      // Open thread with danger-full-access so Plan <-> Auto can hot-switch on the exact same
      // thread via per-turn `sandboxPolicy` without triggering upward-escalation rejection.
      sandbox: "danger-full-access",
      approvalPolicy,
      sandboxPolicy: { type: "readOnly", networkAccess: true },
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

const CODEX_MCP_FORWARD_EXACT_ENV_VARS = new Set<string>([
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
]);

const CODEX_MCP_FORWARD_ENV_PREFIXES = ["MISE_", "NPM_CONFIG_", "npm_config_"] as const;

export function collectCodexMcpForwardEnvVars(hostEnv: NodeJS.ProcessEnv = process.env): string[] {
  const vars: string[] = [];
  for (const [key, val] of Object.entries(hostEnv)) {
    if (!val) continue;
    if (
      CODEX_MCP_FORWARD_EXACT_ENV_VARS.has(key) ||
      CODEX_MCP_FORWARD_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      vars.push(key);
    }
  }
  vars.sort();
  return vars;
}

const MAX_CODEX_CONFIG_TOML_BYTES = 512 * 1024;
const UNSAFE_MCP_SERVER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function extractMcpServerNamesFromToml(raw: string): string[] {
  const names = new Set<string>();
  const bunToml = (globalThis as { Bun?: { TOML?: { parse?: (input: string) => unknown } } }).Bun?.TOML?.parse;
  if (typeof bunToml === "function") {
    try {
      const parsed = bunToml(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const mcpServers = (parsed as Record<string, unknown>).mcp_servers;
        if (mcpServers && typeof mcpServers === "object" && !Array.isArray(mcpServers)) {
          for (const key of Object.keys(mcpServers as Record<string, unknown>)) {
            if (key && !UNSAFE_MCP_SERVER_KEYS.has(key)) names.add(key);
          }
          return Array.from(names).sort();
        }
      }
    } catch {
      // Fall back to line-based header extraction on malformed TOML.
    }
  }
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.|\s*\])/.exec(line);
    const key = match?.[1] ?? match?.[2] ?? match?.[3];
    if (key && !UNSAFE_MCP_SERVER_KEYS.has(key)) names.add(key);
  }
  return Array.from(names).sort();
}

/**
 * Enumerates user-configured `[mcp_servers.<name>]` entries from `$CODEX_HOME/config.toml`
 * and `$HOME/.codex/config.toml` so isolated Codex runs (`active_review` / `remoteCheck`) can
 * explicitly override each server with `{ enabled: false }` (Codex merges `config.mcp_servers` maps,
 * so `{}` alone does not suppress servers declared in `config.toml`).
 */
export function readUserCodexMcpServerNames(hostEnv: NodeJS.ProcessEnv = process.env): string[] {
  const configPaths = new Set<string>();
  const codexHome = hostEnv.CODEX_HOME?.trim();
  if (codexHome) configPaths.add(path.join(codexHome, "config.toml"));
  const home = hostEnv.HOME?.trim();
  if (home) configPaths.add(path.join(home, ".codex", "config.toml"));
  const userProfile = hostEnv.USERPROFILE?.trim();
  if (userProfile) configPaths.add(path.join(userProfile, ".codex", "config.toml"));
  if (configPaths.size === 0) return [];

  const names = new Set<string>();
  for (const cfgPath of configPaths) {
    try {
      const stat = fs.statSync(cfgPath, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > MAX_CODEX_CONFIG_TOML_BYTES) continue;
      const raw = fs.readFileSync(cfgPath, "utf8");
      for (const name of extractMcpServerNamesFromToml(raw)) {
        names.add(name);
      }
    } catch {
      // Best-effort config read.
    }
  }
  return Array.from(names).sort();
}

export function buildCodexMcpServersConfig(
  servers?: readonly ResolvedMcpServer[],
  hostEnv: NodeJS.ProcessEnv = process.env,
  opts: { disableUserMcpServers?: boolean } = {},
): Record<string, Record<string, unknown>> | undefined {
  const map: Record<string, Record<string, unknown>> = {};
  if (opts.disableUserMcpServers) {
    for (const name of readUserCodexMcpServerNames(hostEnv)) {
      map[name] = { enabled: false };
    }
  }
  if (servers && servers.length > 0) {
    const forwardEnvVars = collectCodexMcpForwardEnvVars(hostEnv);
    for (const s of servers) {
      if (s.transport === "stdio" && s.command) {
        const explicitEnvKeys = new Set(Object.keys(s.env ?? {}));
        const envVars = forwardEnvVars.filter((k) => !explicitEnvKeys.has(k));
        map[s.id] = {
          command: s.command,
          ...(s.args && s.args.length > 0 ? { args: s.args } : {}),
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
          ...(envVars.length > 0 ? { env_vars: envVars } : {}),
          startup_timeout_sec: 30,
          enabled: true,
        };
      } else if (s.transport === "http" && s.url) {
        map[s.id] = {
          url: s.url,
          ...(s.headers && Object.keys(s.headers).length > 0 ? { http_headers: s.headers } : {}),
          enabled: true,
        };
      }
    }
  }
  if (opts.disableUserMcpServers) {
    return map;
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

interface CodexActiveThreadState {
  threadId: string;
  cwd: string;
  sandboxMode: CodexNativeSandboxMode;
  mcpSignature: string;
  model?: string;
  inPlanCollaborationMode?: boolean;
}

interface CodexTurnBinding {
  options: CodexAppServerOptions;
  cancelled: boolean;
  interrupting: boolean;
  runFinished: boolean;
  threadId: string | undefined;
  turnId: string | undefined;
  turnDispatched: boolean;
  turnActive: boolean;
  turnCompleted: boolean;
  turnIndex: number;
  sawBackendConnectionError: boolean;
  actuallyResumedSession: boolean;
  threadUsageBaseline: RunTokenUsage | null;
  latestReportedTotal: RunTokenUsage | undefined;
  latestUsage: RunTokenUsage | undefined;
  latestContextTokens: number | undefined;
  activeServerElicitations: Map<string, string>;
  startedToolItems: Map<string, number>;
  startedItemsById: Map<string, Record<string, unknown>>;
  agentMessageDeltas: Map<string, string>;
  reasoningDeltas: Map<string, string>;
  completedAgentItems: Set<string>;
  completedReasoningItems: Set<string>;
  reportedMcpStatuses: Set<string>;
  replyTracker: ReturnType<typeof createReplySegmentTracker>;
  turnCompletionPromise: Promise<Record<string, unknown>>;
  resolveTurnCompletion: (turn: Record<string, unknown>) => void;
  rejectTurnCompletion: (err: Error) => void;
}

function createCodexTurnBinding(options: CodexAppServerOptions): CodexTurnBinding {
  let resolveTurnCompletion!: (turn: Record<string, unknown>) => void;
  let rejectTurnCompletion!: (err: Error) => void;
  const turnCompletionPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveTurnCompletion = resolve;
    rejectTurnCompletion = reject;
  });
  turnCompletionPromise.catch(() => {});
  return {
    options,
    cancelled: false,
    interrupting: false,
    runFinished: false,
    threadId: undefined,
    turnId: undefined,
    turnDispatched: false,
    turnActive: false,
    turnCompleted: false,
    turnIndex: 0,
    sawBackendConnectionError: false,
    actuallyResumedSession: false,
    threadUsageBaseline: null,
    latestReportedTotal: undefined,
    latestUsage: undefined,
    latestContextTokens: undefined,
    activeServerElicitations: new Map<string, string>(),
    startedToolItems: new Map<string, number>(),
    startedItemsById: new Map<string, Record<string, unknown>>(),
    agentMessageDeltas: new Map<string, string>(),
    reasoningDeltas: new Map<string, string>(),
    completedAgentItems: new Set<string>(),
    completedReasoningItems: new Set<string>(),
    reportedMcpStatuses: new Set<string>(),
    replyTracker: createReplySegmentTracker(),
    turnCompletionPromise,
    resolveTurnCompletion,
    rejectTurnCompletion,
  };
}

function isCodexProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isCodexPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function sendCodexProcessGroupSignal(child: ChildProcess, signal: NodeJS.Signals): boolean {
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

function createCodexProcessTerminator(child: ChildProcess): {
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
    !isCodexProcessGroupAlive(pid) && (child.exitCode !== null || child.signalCode !== null || !isCodexPidAlive(pid));

  const startSigtermEscalation = (pid: number) => {
    if (settled) return;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (sigtermSent) return;
    sigtermSent = true;

    sendCodexProcessGroupSignal(child, "SIGTERM");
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
      sendCodexProcessGroupSignal(child, "SIGKILL");
      if (isGroupGone(pid)) {
        finish();
        return;
      }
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
 * L1 长驻 Codex App-Server JSON-RPC 2.0 连接：维护单进程生命周期、协议握手、`activeThread`
 * 热会话状态与每线程 Token 累计基线，并通过 L2 `CodexTurnBinding` 严格隔离每轮回调与状态。
 */
export function createCodexClientConnection(child: ChildProcess): CodexClientConnection {
  let nextId = 1;
  let closed = false;
  let tainted = false;
  let childExited = false;
  let initialized = false;
  let granularApprovalUnsupported = false;
  let activeThread: CodexActiveThreadState | null = null;
  let currentTurn: CodexTurnBinding | null = null;
  const pending = new Map<number, PendingRpc>();
  const lastTotalUsageByThread = new Map<string, RunTokenUsage>();
  const terminator = createCodexProcessTerminator(child);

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
        reject(new Error("codex app-server 传输已关闭"));
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out`));
        }, Math.max(1, timeoutMs));
        timer.unref?.();
      }
      pending.set(id, {
        method,
        resolve: (res) => {
          if (timer) clearTimeout(timer);
          resolve(res as T);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });
      writeJsonLine({ jsonrpc: "2.0", id, method, params });
    });
  };

  const handleServerRequest = async (id: unknown, method: string, params: Record<string, unknown>) => {
    const turn = currentTurn;
    if (!turn) {
      if (COMMAND_APPROVAL_METHODS.has(method) || FILE_CHANGE_APPROVAL_METHODS.has(method)) {
        writeJsonLine({ jsonrpc: "2.0", id, result: { decision: "decline" } });
      } else if (method === "item/tool/requestUserInput") {
        writeJsonLine({ jsonrpc: "2.0", id, result: { answers: {} } });
      } else if (method === "mcpServer/elicitation/request") {
        writeJsonLine({ jsonrpc: "2.0", id, result: { action: "cancel", content: null, _meta: null } });
      } else {
        writeJsonLine({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported client method: ${method}` } });
      }
      return;
    }
    const { options } = turn;

    if (method === "item/tool/call") {
      if (params.tool !== "mangosteen_delegate") {
        writeJsonLine({
          jsonrpc: "2.0",
          id,
          result: { success: false, contentItems: [{ type: "inputText", text: "Unsupported tool." }] },
        });
        return;
      }
      let success = false;
      let text = "Delegation unavailable or request outside the authorized turn.";
      if (options.requestDelegation && turn.turnActive && !turn.cancelled && !turn.turnCompleted &&
          turn.threadId && turn.turnId && params.threadId === turn.threadId && params.turnId === turn.turnId &&
          params.namespace == null && typeof params.callId === "string" && params.callId) {
        try {
          const receipt = await options.requestDelegation(params.arguments);
          text = JSON.stringify({ runId: receipt.runId, status: "accepted" });
          success = true;
        } catch {
          // Do not pass local paths or backend diagnostics back to the provider.
        }
      }
      writeJsonLine({ jsonrpc: "2.0", id, result: { success, contentItems: [{ type: "inputText", text }] } });
      return;
    }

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
            command: extractCodexCommand(params, turn.startedItemsById.get(itemId)),
          })
        : options.onApprovalRequest({ protocol: "codex", kind: "file_write" });
      if (closed || turn.cancelled) return;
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
          : `codex-question-${turn.turnIndex}-${Date.now()}`;
      const turnNum = Math.max(1, turn.turnIndex);
      const startedAt = Date.now();
      turn.replyTracker.onToolCall("request_user_input");
      const inp = formatToolInputBounded({ questions: params.questions });
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turnNum,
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
            turn.activeServerElicitations.set(reqKey, eid);
          },
        });
      } catch {
        response = { action: "cancel" };
      } finally {
        turn.activeServerElicitations.delete(reqKey);
      }

      if (closed || turn.cancelled) return;
      const answers = buildCodexUserInputAnswers(fields, response);
      writeJsonLine({ jsonrpc: "2.0", id, result: { answers } });
      const summary = formatElicitationAnswerSummary(fields, response);
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turnNum,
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
              turn.activeServerElicitations.set(reqKey, eid);
            },
          });
        } catch {
          response = { action: "cancel" };
        } finally {
          turn.activeServerElicitations.delete(reqKey);
        }
        if (closed || turn.cancelled) return;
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
            turn.activeServerElicitations.set(reqKey, eid);
          },
        });
      } catch {
        response = { action: "cancel" };
      } finally {
        turn.activeServerElicitations.delete(reqKey);
      }

      if (closed || turn.cancelled) return;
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

  const extractParentCallId = (item: Record<string, unknown>): string | undefined => {
    const meta = item._meta && typeof item._meta === "object" && !Array.isArray(item._meta)
      ? (item._meta as Record<string, unknown>)
      : undefined;
    const raw =
      item.parentCallId ??
      item.parent_call_id ??
      item.parentToolCallId ??
      item.parent_tool_call_id ??
      meta?.parentCallId ??
      meta?.parentToolCallId;
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  };

  const buildCollabAgentMeta = (item: Record<string, unknown>, toolName: string) => {
    const prompt = typeof item.prompt === "string" && item.prompt.trim() ? item.prompt.trim() : undefined;
    const message =
      typeof item.message === "string" && item.message.trim()
        ? item.message.trim()
        : typeof item.input === "string" && item.input.trim()
          ? item.input.trim()
          : undefined;
    const agentType =
      typeof item.agentType === "string" && item.agentType.trim()
        ? item.agentType.trim()
        : typeof item.agent_type === "string" && item.agent_type.trim()
          ? item.agent_type.trim()
          : undefined;
    const nickname =
      typeof item.nickname === "string" && item.nickname.trim()
        ? item.nickname.trim()
        : typeof item.agentNickname === "string" && item.agentNickname.trim()
          ? item.agentNickname.trim()
          : typeof item.agent_nickname === "string" && item.agent_nickname.trim()
            ? item.agent_nickname.trim()
            : undefined;
    const rawIds = item.receiverThreadIds ?? item.receiver_thread_ids ?? item.ids;
    const receiverThreadIds = Array.isArray(rawIds)
      ? rawIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).slice(0, 32)
      : undefined;

    const payload: Record<string, unknown> = { tool: toolName };
    if (prompt) payload.prompt = prompt;
    if (message) payload.message = message;
    if (agentType) payload.agentType = agentType;
    if (nickname) payload.nickname = nickname;
    if (receiverThreadIds && receiverThreadIds.length > 0) payload.receiverThreadIds = receiverThreadIds;

    const label = nickname || agentType;
    const promptPreview = (prompt || message || "").replace(/\s+/g, " ").trim().slice(0, 90);
    const lowerTool = toolName.trim().toLowerCase();
    let summary: string;
    if (lowerTool === "wait" || lowerTool === "wait_agent") {
      summary =
        receiverThreadIds && receiverThreadIds.length > 0
          ? `等待 ${receiverThreadIds.length} 个子代理`
          : label
            ? `等待 ${label}`
            : "等待子代理";
    } else if (lowerTool === "close_agent" || lowerTool === "close") {
      summary = label
        ? `关闭 ${label}`
        : receiverThreadIds && receiverThreadIds.length > 0
          ? `关闭 ${receiverThreadIds.length} 个子代理`
          : "关闭子代理";
    } else if (label && promptPreview) {
      summary = `${label}: ${promptPreview}`.slice(0, 120);
    } else {
      summary = promptPreview || label || toolName;
    }

    const inp = formatToolInputBounded(payload);
    return { summary, inp, promptPreview };
  };

  const handleItemStarted = (turn: CodexTurnBinding, item: Record<string, unknown>) => {
    const { options } = turn;
    const itemType = typeof item.type === "string" ? item.type : "";
    const callId = typeof item.id === "string" ? item.id : `codex-item-${turn.turnIndex}-${Date.now()}`;
    const parentCallId = extractParentCallId(item);
    if (typeof item.id === "string" && item.id) {
      turn.startedItemsById.set(item.id, item);
    }
    const turnNum = Math.max(1, turn.turnIndex);

    if (itemType === "commandExecution") {
      turn.replyTracker.onToolCall("exec");
      turn.startedToolItems.set(callId, Date.now());
      const command = typeof item.command === "string" ? item.command : "";
      const inp = formatToolInputBounded({ command });
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName: "exec",
        category: "bash",
        summary: command.replace(/\s+/g, " ").trim().slice(0, 90),
        ...(inp.text !== undefined ? { inputText: inp.text } : {}),
        ...(inp.truncated ? { inputTruncated: true } : {}),
      });
      return;
    }

    if (itemType === "mcpToolCall" || itemType === "dynamicToolCall") {
      const toolName = typeof item.tool === "string" ? item.tool : "mcp_tool";
      turn.replyTracker.onToolCall(toolName);
      turn.startedToolItems.set(callId, Date.now());
      const argsObj = item.arguments;
      const files = extractTouchedFiles(toolName, argsObj).all;
      const inp = formatToolInputBounded(argsObj);
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName,
        category: "mcp",
        summary: summarizeToolInput(argsObj),
        ...(inp.text !== undefined ? { inputText: inp.text } : {}),
        ...(inp.truncated ? { inputTruncated: true } : {}),
        ...(files.length > 0 ? { filesTouched: files } : {}),
      });
      return;
    }

    if (itemType === "fileChange") {
      turn.replyTracker.onToolCall("file_change");
      turn.startedToolItems.set(callId, Date.now());
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const files = changes
        .map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "") : ""))
        .filter(Boolean);
      const summary = files.slice(0, 3).join(", ") + (files.length > 3 ? ` (+${files.length - 3})` : "");
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName: "file_change",
        category: "write",
        summary,
        ...(files.length > 0 ? { filesTouched: files } : {}),
      });
      return;
    }

    if (itemType === "collabAgentToolCall" || itemType === "collabToolCall") {
      const toolName = typeof item.tool === "string" ? item.tool : "collab_agent";
      turn.replyTracker.onToolCall(toolName);
      turn.startedToolItems.set(callId, Date.now());
      const { summary, inp } = buildCollabAgentMeta(item, toolName);
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName,
        category: "subagent",
        summary,
        ...(inp.text !== undefined ? { inputText: inp.text } : {}),
        ...(inp.truncated ? { inputTruncated: true } : {}),
      });
      return;
    }

    if (itemType === "webSearch") {
      turn.replyTracker.onToolCall("web_search");
      turn.startedToolItems.set(callId, Date.now());
      const query = typeof item.query === "string" ? item.query : "";
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName: "web_search",
        category: "web",
        summary: query.slice(0, 90),
      });
      return;
    }

    if (isImageGenerationItem(item, itemType)) {
      turn.replyTracker.onToolCall("image_gen");
      turn.startedToolItems.set(callId, Date.now());
      const prompt =
        typeof item.revisedPrompt === "string"
          ? item.revisedPrompt
          : typeof item.revised_prompt === "string"
            ? item.revised_prompt
            : "";
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName: "image_gen",
        category: "media",
        summary: prompt.replace(/\s+/g, " ").trim().slice(0, 90) || "生成图片",
      });
      return;
    }

    if (itemType === "imageView" || itemType === "image_view") {
      turn.replyTracker.onToolCall("view_image");
      turn.startedToolItems.set(callId, Date.now());
      const imgPath = typeof item.path === "string" ? item.path.trim() : "";
      options.onTraceEvent?.({
        type: "tool.start",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName: "view_image",
        category: "read",
        summary: imgPath.slice(0, 90) || "查看图片",
        ...(imgPath ? { filesTouched: [imgPath] } : {}),
      });
    }
  };

  const handleItemCompleted = (turn: CodexTurnBinding, item: Record<string, unknown>) => {
    const { options } = turn;
    const itemType = typeof item.type === "string" ? item.type : "";
    const callId = typeof item.id === "string" ? item.id : `codex-item-${turn.turnIndex}`;
    const parentCallId = extractParentCallId(item);
    turn.startedItemsById.delete(callId);
    const turnNum = Math.max(1, turn.turnIndex);
    const startedAt = turn.startedToolItems.get(callId);
    if (startedAt !== undefined) turn.startedToolItems.delete(callId);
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
      turn.completedAgentItems.add(callId);
      const asyncQuestions = parseCodexAsyncQuestions(item.questions);
      const rawText = typeof item.text === "string" ? item.text : turn.agentMessageDeltas.get(callId) ?? "";
      turn.agentMessageDeltas.delete(callId);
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
        turnIndex: turnNum,
        text: bounded.text,
        ...(phase ? { phase } : {}),
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      options.onDisplayText?.(`${clean}\n`);
      turn.replyTracker.pushAssistantMessage(clean, phase);
      return;
    }

    if (itemType === "plan") {
      turn.completedAgentItems.add(callId);
      const rawText = typeof item.text === "string" ? item.text : turn.agentMessageDeltas.get(callId) ?? "";
      turn.agentMessageDeltas.delete(callId);
      const clean = rawText.trim();
      if (!clean) return;
      const bounded = formatTraceTextBounded(clean);
      options.onTraceEvent?.({
        type: "assistant.message",
        turnIndex: turnNum,
        text: bounded.text,
        phase: "final_answer",
        ...(bounded.truncated ? { truncated: true } : {}),
      });
      options.onDisplayText?.(`${clean}\n`);
      turn.replyTracker.pushAssistantMessage(clean, "final_answer");
      return;
    }

    if (itemType === "reasoning") {
      turn.completedReasoningItems.add(callId);
      const summaryTxt = joinTextSegments(item.summary).trim();
      const contentTxt = joinTextSegments(item.content).trim();
      const rawThink = contentTxt || summaryTxt || (turn.reasoningDeltas.get(callId) ?? "").trim();
      turn.reasoningDeltas.delete(callId);
      if (!rawThink) return;
      const bounded = formatTraceTextBounded(rawThink);
      options.onTraceEvent?.({
        type: "thinking",
        turnIndex: turnNum,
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
      const summary = command.replace(/\s+/g, " ").trim().slice(0, 90);
      if (startedAt === undefined) {
        const inp = formatToolInputBounded({ command });
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turnNum,
          callId,
          ...(parentCallId ? { parentCallId } : {}),
          toolName: "exec",
          category: "bash",
          summary,
          ...(inp.text !== undefined ? { inputText: inp.text } : {}),
          ...(inp.truncated ? { inputTruncated: true } : {}),
        });
      }
      const boundedOut = formatToolOutputBounded(rawOut);
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName: "exec",
        category: "bash",
        summary,
        ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
        ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
        ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
        ...(exitCode !== null && exitCode !== 0 ? { isError: true } : {}),
        exitCode,
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      options.onDisplayText?.(`exec: ${summary}\n`);
      return;
    }

    if (itemType === "mcpToolCall" || itemType === "dynamicToolCall") {
      const toolName = typeof item.tool === "string" ? item.tool : "mcp_tool";
      const argsObj = item.arguments;
      const files = extractTouchedFiles(toolName, argsObj).all;
      const summary = summarizeToolInput(argsObj);
      if (startedAt === undefined) {
        const inp = formatToolInputBounded(argsObj);
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turnNum,
          callId,
          ...(parentCallId ? { parentCallId } : {}),
          toolName,
          category: "mcp",
          summary,
          ...(inp.text !== undefined ? { inputText: inp.text } : {}),
          ...(inp.truncated ? { inputTruncated: true } : {}),
          ...(files.length > 0 ? { filesTouched: files } : {}),
        });
      }
      const boundedOut = formatToolOutputBounded(item.error ?? item.result ?? item.contentItems);
      const isError = Boolean(item.error) || item.status === "failed" || item.success === false;
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName,
        category: "mcp",
        summary,
        ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
        ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
        ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
        ...(isError ? { isError: true } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(files.length > 0 ? { filesTouched: files } : {}),
      });
      options.onDisplayText?.(`🔧 调用工具: ${toolName}\n`);
      return;
    }

    if (itemType === "webSearch") {
      const query = typeof item.query === "string" ? item.query : "";
      if (startedAt === undefined) {
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turnNum,
          callId,
          ...(parentCallId ? { parentCallId } : {}),
          toolName: "web_search",
          category: "web",
          summary: query.slice(0, 90),
        });
      }
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName: "web_search",
        category: "web",
        summary: query.slice(0, 90),
      });
      options.onDisplayText?.(`🔧 web_search (${query.slice(0, 90)})\n`);
      return;
    }

    if (itemType === "collabAgentToolCall" || itemType === "collabToolCall") {
      const toolName = typeof item.tool === "string" ? item.tool : "collab_agent";
      turn.replyTracker.onToolCall(toolName);
      const { summary, inp, promptPreview } = buildCollabAgentMeta(item, toolName);
      const statusStr = typeof item.status === "string" ? item.status : "";
      if (startedAt === undefined) {
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turnNum,
          callId,
          ...(parentCallId ? { parentCallId } : {}),
          toolName,
          category: "subagent",
          summary,
          ...(inp.text !== undefined ? { inputText: inp.text } : {}),
          ...(inp.truncated ? { inputTruncated: true } : {}),
        });
      }
      const boundedOut = formatToolOutputBounded(
        item.agentsStates ?? item.result ?? (statusStr ? `status=${statusStr}` : summary),
      );
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName,
        category: "subagent",
        summary,
        ...(boundedOut.output !== undefined ? { output: boundedOut.output } : {}),
        ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
        ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
        ...(statusStr === "failed" ? { isError: true } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      options.onDisplayText?.(`🤖 ${toolName}${promptPreview ? ` (${promptPreview})` : ""}\n`);
      return;
    }

    if (itemType === "fileChange") {
      turn.replyTracker.onToolCall("file_change");
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const files = changes
        .map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "") : ""))
        .filter(Boolean);
      const diffParts = changes
        .map((c) => {
          if (!c || typeof c !== "object") return "";
          const rec = c as Record<string, unknown>;
          const p = typeof rec.path === "string" ? rec.path : "";
          const d = typeof rec.diff === "string" ? rec.diff : "";
          return d ? (p ? `--- ${p}\n${d}` : d) : "";
        })
        .filter(Boolean);
      const summary = files.slice(0, 3).join(", ") + (files.length > 3 ? ` (+${files.length - 3})` : "");
      const boundedOut = formatToolOutputBounded(diffParts.length > 0 ? diffParts.join("\n\n") : summary);
      if (startedAt === undefined) {
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turnNum,
          callId,
          ...(parentCallId ? { parentCallId } : {}),
          toolName: "file_change",
          category: "write",
          summary,
          ...(files.length > 0 ? { filesTouched: files } : {}),
        });
      }
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turnNum,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        toolName: "file_change",
        category: "write",
        summary,
        ...(boundedOut.output !== undefined ? { output: boundedOut.output } : { output: summary }),
        ...(boundedOut.outputBytes !== undefined ? { outputBytes: boundedOut.outputBytes } : {}),
        ...(boundedOut.outputTruncated ? { outputTruncated: true } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(files.length > 0 ? { filesTouched: files } : {}),
      });
      return;
    }

    if (isImageGenerationItem(item, itemType)) {
      turn.replyTracker.onToolCall("image_gen");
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
          turnIndex: turnNum,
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
        turnIndex: turnNum,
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
      turn.replyTracker.onToolCall("view_image");
      const imgPath = typeof item.path === "string" ? item.path.trim() : "";
      const summary = imgPath.slice(0, 90) || "查看图片";
      if (startedAt === undefined) {
        options.onTraceEvent?.({
          type: "tool.start",
          turnIndex: turnNum,
          callId,
          toolName: "view_image",
          category: "read",
          summary,
          ...(imgPath ? { filesTouched: [imgPath] } : {}),
        });
      }
      options.onTraceEvent?.({
        type: "tool.end",
        turnIndex: turnNum,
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
        turnIndex: turnNum,
        mode: "explicit",
      });
    }
  };

  const handleNotification = (method: string, params: Record<string, unknown>) => {
    const turn = currentTurn;
    if (!turn) return;
    const { options } = turn;

    if (method === "turn/started") {
      turn.turnIndex += 1;
      const tObj = params.turn && typeof params.turn === "object" ? (params.turn as Record<string, unknown>) : null;
      if (tObj && typeof tObj.id === "string") turn.turnId = tObj.id;
      if (!turn.turnCompleted && !turn.cancelled && !closed) {
        turn.turnActive = true;
      }
      options.onTraceEvent?.({ type: "turn.start", turnIndex: turn.turnIndex });
      return;
    }

    if (method === "item/agentMessage/delta" || method === "item/plan/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      if (!delta) return;
      if (itemId) {
        turn.agentMessageDeltas.set(itemId, (turn.agentMessageDeltas.get(itemId) ?? "") + delta);
      }
      options.onDelta?.("text", delta);
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      if (!delta) return;
      if (itemId) {
        turn.reasoningDeltas.set(itemId, (turn.reasoningDeltas.get(itemId) ?? "") + delta);
      }
      options.onDelta?.("thinking", delta);
      return;
    }

    if (
      method === "item/commandExecution/outputDelta" ||
      method === "item/fileChange/outputDelta"
    ) {
      const delta = typeof params.delta === "string" ? params.delta : "";
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      if (delta) {
        options.onActivity?.();
        options.onDisplayText?.(delta);
        if (itemId) {
          options.onTraceEvent?.({
            type: "tool.progress",
            turnIndex: Math.max(1, turn.turnIndex),
            callId: itemId,
            outputDelta: delta.slice(0, 512),
          });
        }
      }
      return;
    }

    if (method === "mcpServer/startupStatus/updated") {
      const name = typeof params.name === "string" ? params.name.trim() : "";
      const status = typeof params.status === "string" ? params.status.trim() : "";
      const configured = name && options.mcpServers?.some((s) => s.id === name);
      if (configured && (status === "ready" || status === "failed")) {
        const errText = typeof params.error === "string" ? params.error.trim() : "";
        const dedupKey = `${name}:${status}:${errText}`;
        if (!turn.reportedMcpStatuses.has(dedupKey)) {
          turn.reportedMcpStatuses.add(dedupKey);
          options.onActivity?.();
          if (status === "failed") {
            activeThread = null;
            const detail = errText ? `：${errText}` : "";
            options.onWarning?.(`[mangosteen] ⚠️ MCP「${name}」启动失败${detail}\n`);
          } else {
            const dur =
              typeof params.durationMs === "number" && Number.isFinite(params.durationMs)
                ? ` (${Math.round(params.durationMs)}ms)`
                : "";
            options.onDisplayText?.(`🔌 MCP 已就绪: ${name}${dur}\n`);
          }
        }
      }
      return;
    }

    if (method === "item/mcpToolCall/progress") {
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      const statusText =
        typeof params.message === "string"
          ? params.message
          : typeof params.status === "string"
            ? params.status
            : "";
      if (itemId && statusText) {
        options.onActivity?.();
        options.onTraceEvent?.({
          type: "tool.progress",
          turnIndex: Math.max(1, turn.turnIndex),
          callId: itemId,
          statusText: statusText.slice(0, 240),
        });
      }
      return;
    }

    if (method === "thread/compacted") {
      options.onTraceEvent?.({
        type: "context.compaction",
        turnIndex: Math.max(1, turn.turnIndex),
        mode: "explicit",
      });
      return;
    }

    if (method === "item/started" && params.item && typeof params.item === "object") {
      handleItemStarted(turn, params.item as Record<string, unknown>);
      return;
    }

    if (method === "item/completed" && params.item && typeof params.item === "object") {
      handleItemCompleted(turn, params.item as Record<string, unknown>);
      return;
    }

    if (method === "thread/tokenUsage/updated" && params.tokenUsage && typeof params.tokenUsage === "object") {
      const tu = params.tokenUsage as Record<string, unknown>;
      const total = tu.total && typeof tu.total === "object" ? (tu.total as Record<string, unknown>) : null;
      const last = tu.last && typeof tu.last === "object" ? (tu.last as Record<string, unknown>) : null;
      const normalizedTotal = total ? normalizeCodexTokenUsage(total) : undefined;
      const normalizedLast = last ? normalizeCodexTokenUsage(last) : undefined;

      if (normalizedTotal) {
        turn.latestReportedTotal = normalizedTotal;
      }

      // thread/resume 可能在 turn/start 之前先推送历史累计 total；将其记作本轮基线而不计入本轮用量。
      if (!turn.turnDispatched) {
        if (normalizedTotal) {
          turn.threadUsageBaseline = normalizedTotal;
        }
        return;
      }

      let runUsage: RunTokenUsage | undefined;
      if (normalizedTotal) {
        if (turn.threadUsageBaseline === null) {
          if (turn.actuallyResumedSession && normalizedLast && normalizedTotal.totalTokens >= normalizedLast.totalTokens) {
            turn.threadUsageBaseline = subtractCodexTokenUsage(normalizedTotal, normalizedLast);
          } else {
            turn.threadUsageBaseline = {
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
        runUsage = subtractCodexTokenUsage(normalizedTotal, turn.threadUsageBaseline);
      } else if (normalizedLast) {
        runUsage = addCodexTokenUsage(turn.latestUsage, normalizedLast);
      }

      if (runUsage && runUsage.totalTokens > 0) {
        turn.latestUsage = runUsage;
        options.onUsage?.(runUsage, Math.max(1, turn.turnIndex));
      }
      const lastInput = last ? toSafeCount(last.inputTokens ?? last.input_tokens) : 0;
      const modelContextWindow = toSafeCount(tu.modelContextWindow ?? tu.model_context_window);
      if (lastInput > 0) turn.latestContextTokens = lastInput;
      if (lastInput > 0 || modelContextWindow > 0 || (runUsage && runUsage.totalTokens > 0)) {
        options.onContextUsage?.({
          ...(lastInput > 0 ? { contextTokens: lastInput } : {}),
          ...(modelContextWindow > 0 ? { contextWindow: modelContextWindow } : {}),
          ...(runUsage && runUsage.totalTokens > 0 ? { usage: runUsage } : {}),
        });
      }
      return;
    }

    if (method === "serverRequest/resolved") {
      if (params.requestId !== undefined && params.requestId !== null) {
        const reqKey = String(params.requestId);
        const eid = turn.activeServerElicitations.get(reqKey);
        if (eid) {
          turn.activeServerElicitations.delete(reqKey);
          options.onCancelElicitation?.(eid, "server_resolved");
        }
      }
      return;
    }

    if (method === "thread/name/updated") {
      const eventThreadId = typeof params.threadId === "string" ? params.threadId : undefined;
      const rawName = typeof params.threadName === "string" ? params.threadName.trim() : "";
      if (rawName && (!eventThreadId || !turn.threadId || eventThreadId === turn.threadId)) {
        options.onSessionTitle?.(rawName);
      }
      return;
    }

    if (method === "turn/completed") {
      turn.turnCompleted = true;
      turn.turnActive = false;
      const tObj = (params.turn && typeof params.turn === "object" ? params.turn : {}) as Record<string, unknown>;
      turn.resolveTurnCompletion(tObj);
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
    currentTurn?.options.onActivity?.();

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

  const stderrDecoder = new StringDecoder("utf8");
  let stderrTail = "";
  const onStderrData = (buf: Buffer) => {
    if (!currentTurn || currentTurn.sawBackendConnectionError) return;
    const chunk = stderrDecoder.write(buf);
    if (!chunk) return;
    const combined = stderrTail + chunk;
    if (CODEX_BACKEND_CONNECT_STDERR_RE.test(combined)) {
      currentTurn.sawBackendConnectionError = true;
      stderrTail = "";
      return;
    }
    stderrTail = combined.length > 512 ? combined.slice(-512) : combined;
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
    currentTurn?.rejectTurnCompletion(err);
  };

  child.stdout?.on("data", onStdoutData);

  const onExitOrClose = (code: number | null) => {
    childExited = true;
    closed = true;
    tainted = true;
    const expectedShutdown = !currentTurn || currentTurn.runFinished;
    if (currentTurn) {
      currentTurn.turnActive = false;
      currentTurn.turnCompleted = true;
      currentTurn.runFinished = true;
    }
    if (pending.size > 0 || !expectedShutdown) {
      rejectAllPending(new Error(`codex app-server exited unexpectedly (code=${code ?? "null"})`));
    }
  };
  const onChildError = (err: Error) => {
    childExited = true;
    closed = true;
    tainted = true;
    if (currentTurn) {
      currentTurn.turnActive = false;
      currentTurn.turnCompleted = true;
      currentTurn.runFinished = true;
    }
    rejectAllPending(err);
  };
  child.once("close", onExitOrClose);
  child.once("error", onChildError);

  const disposeAsync = (graceMs = 300, onSettled?: () => void) => {
    const turn = currentTurn;
    if (turn) {
      turn.turnActive = false;
      turn.turnCompleted = true;
      turn.runFinished = true;
    }
    closed = true;
    tainted = true;
    rejectAllPending(new Error("codex app-server disposed"));
    currentTurn = null;
    stderrTail = "";
    child.stdout?.off("data", onStdoutData);
    child.stderr?.off("data", onStderrData);
    child.off("close", onExitOrClose);
    child.off("error", onChildError);
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors.
    }
    terminator.terminate(graceMs, onSettled);
  };

  const isReusable = () => !closed && !childExited && !tainted && initialized && currentTurn === null;

  const executeTurn = (options: CodexAppServerOptions): CodexAppServerHandle => {
    if (currentTurn !== null) {
      throw new Error("codex app-server connection already has an active turn");
    }
    stderrTail = "";
    const turn = createCodexTurnBinding(options);
    currentTurn = turn;
    child.stderr?.on("data", onStderrData);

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
          await sendRequest("initialize", {
            clientInfo: { name: "mangosteen", title: "Mangosteen", version: getRuntimeBuildMetadata().version },
            capabilities: { experimentalApi: true },
          });
          writeJsonLine({ jsonrpc: "2.0", method: "initialized" });
          initialized = true;
        }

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
        let effectiveApprovalPolicy: CodexNativeApprovalPolicy =
          granularApprovalUnsupported ? "never" : initialApprovalPolicy;

        const sendWithApprovalFallback = async <T>(
          method: string,
          buildParams: (policy: CodexNativeApprovalPolicy) => Record<string, unknown>,
        ): Promise<T> => {
          try {
            return await sendRequest<T>(method, buildParams(effectiveApprovalPolicy));
          } catch (err) {
            if (effectiveApprovalPolicy !== "never" && !closed && isGranularApprovalRejected(err)) {
              effectiveApprovalPolicy = "never";
              granularApprovalUnsupported = true;
              return await sendRequest<T>(method, buildParams("never"));
            }
            throw err;
          }
        };

        const isIsolatedReadOnly = options.permissionPolicy === "active_review";
        const mcpServersConfig = buildCodexMcpServersConfig(
          isIsolatedReadOnly ? [] : options.mcpServers,
          process.env,
          { disableUserMcpServers: isIsolatedReadOnly },
        );
        const currentMcpSignature = options.mcpSignature ?? computeMcpServersSignature(options.mcpServers ?? []);

        // Acquire-Time Thread Fencing:
        // - Hot hit ONLY when `resumedSessionId` matches the live `activeThread` (same threadId, cwd, sandboxMode, mcpSignature).
        // - When `resumedSessionId` is absent (`first_run`, `fresh_handoff`, `review`, `summarize`), ALWAYS call `thread/start`
        //   so read-only reviews and fresh sessions have zero cross-turn context bleed.
        const hotThreadHit = Boolean(
          options.resumedSessionId &&
            activeThread &&
            activeThread.threadId === options.resumedSessionId &&
            activeThread.cwd === options.cwd &&
            activeThread.sandboxMode === sandboxMode &&
            activeThread.mcpSignature === currentMcpSignature,
        );

        let developerInstructionsInjected = false;
        let resolvedThreadId: string | undefined;
        if (hotThreadHit && activeThread) {
          resolvedThreadId = activeThread.threadId;
          actuallyResumed = true;
          turn.actuallyResumedSession = true;
          turn.threadUsageBaseline = lastTotalUsageByThread.get(resolvedThreadId) ?? null;
        } else {
          const prevActiveThread = activeThread;
          activeThread = null;
          let threadResult: Record<string, unknown> | null = null;
          if (options.resumedSessionId) {
            options.onPhase?.("resuming_session");
            try {
              const resumed = await sendWithApprovalFallback<Record<string, unknown>>("thread/resume", (policy) => ({
                threadId: options.resumedSessionId,
                cwd: options.cwd,
                approvalPolicy: policy,
                sandbox: sandboxMode,
                ...(resolvedModel ? { model: resolvedModel } : {}),
                ...(mcpServersConfig !== undefined ? { config: { mcp_servers: mcpServersConfig } } : {}),
              }));
              if (resumed?.thread && typeof (resumed.thread as Record<string, unknown>).id === "string") {
                threadResult = resumed;
                actuallyResumed = true;
                turn.actuallyResumedSession = true;
              }
            } catch (err) {
              // 仅明确“会话不存在/过期”或跨 model_provider 不匹配可透明新建；传输中断、超时或瞬时错误必须向上抛出。
              const errMsg = err instanceof Error ? err.message : String(err);
              const isProviderMismatch = /model[_\s-]?provider|different provider|provider mismatch/i.test(errMsg);
              if (closed || (!isSessionExpiredRpcError(err) && !isProviderMismatch)) throw err;
            }
          }

          if (!threadResult) {
            if (options.resumedSessionId) {
              actuallyResumed = false;
              options.onWarning?.("[mangosteen] ⚠️ Codex 原生会话已失效，已自动切换为完整交接上下文重建会话\n");
            }
            const devInstr = options.developerInstructions?.trim();
            threadResult = await sendWithApprovalFallback<Record<string, unknown>>("thread/start", (policy) => ({
              ...(options.requestDelegation && options.delegationKind ? { dynamicTools: [{
                type: "function", name: "mangosteen_delegate",
                description: "Start the user-authorized read-only job once, on the pre-turn snapshot. Continue working without waiting for the result.",
                inputSchema: { type: "object", additionalProperties: false, required: ["kind"],
                  properties: { kind: { type: "string", enum: [options.delegationKind] } } },
              }] } : {}),
              cwd: options.cwd,
              approvalPolicy: policy,
              sandbox: sandboxMode,
              ...(resolvedModel ? { model: resolvedModel } : {}),
              ...(devInstr ? { developerInstructions: devInstr } : {}),
              ...(mcpServersConfig !== undefined ? { config: { mcp_servers: mcpServersConfig } } : {}),
            }));
            if (devInstr) developerInstructionsInjected = true;
          }

          const threadObj = (threadResult?.thread && typeof threadResult.thread === "object"
            ? threadResult.thread
            : {}) as Record<string, unknown>;
          resolvedThreadId = typeof threadObj.id === "string" ? threadObj.id : undefined;
          if (!resolvedThreadId) {
            throw new Error("codex app-server thread/start did not return thread.id");
          }
          const samePrevThread =
            actuallyResumed && prevActiveThread?.threadId === resolvedThreadId ? prevActiveThread : null;
          const threadModel =
            (typeof threadResult?.model === "string" && threadResult.model.trim()
              ? threadResult.model.trim()
              : undefined) ??
            resolvedModel ??
            samePrevThread?.model;
          const resumedCollab =
            threadResult?.collaborationMode && typeof threadResult.collaborationMode === "object"
              ? (threadResult.collaborationMode as Record<string, unknown>)
              : undefined;
          const preservedInPlan =
            resumedCollab?.mode !== undefined
              ? resumedCollab.mode === "plan"
              : samePrevThread?.inPlanCollaborationMode === true;
          activeThread = {
            threadId: resolvedThreadId,
            cwd: options.cwd,
            sandboxMode,
            mcpSignature: currentMcpSignature,
            ...(threadModel ? { model: threadModel } : {}),
            ...(preservedInPlan ? { inPlanCollaborationMode: true } : {}),
          };
        }

        turn.threadId = resolvedThreadId;
        options.onSessionId?.(resolvedThreadId);

        const protocolSetupMs = Math.max(0, Date.now() - setupStartedAt);
        options.onProtocolSetupMs?.(protocolSetupMs);

        const approvalDisplay =
          typeof effectiveApprovalPolicy === "string" ? effectiveApprovalPolicy : "granular(mcp_elicitations)";
        options.onDisplayText?.(
          `⚡ Codex App-Server 引擎已就绪${hotThreadHit ? " (热复用)" : ""} (model: ${resolvedModel ?? "default"}, thread: ${resolvedThreadId}, sandbox: ${sandboxPolicy.type === "externalSandbox" ? "mangosteen" : sandboxMode}, approval: ${approvalDisplay})\n`,
        );

        options.onPhase?.("awaiting_first_token");
        const collabModel = resolvedModel ?? activeThread?.model;
        const desiredCollaborationMode =
          collabModel && options.permissionPolicy === "plan"
            ? {
                mode: "plan" as const,
                settings: {
                  model: collabModel,
                  reasoning_effort: options.reasoningEffort ?? null,
                  developer_instructions: null,
                },
              }
            : collabModel && activeThread?.inPlanCollaborationMode && options.permissionPolicy !== "plan"
              ? {
                  mode: "default" as const,
                  settings: {
                    model: collabModel,
                    reasoning_effort: options.reasoningEffort ?? null,
                    developer_instructions: null,
                  },
                }
              : undefined;
        const resolvedFallbackPrompt =
          actuallyResumed === false && options.fallbackFreshPrompt
            ? typeof options.fallbackFreshPrompt === "function"
              ? options.fallbackFreshPrompt()
              : options.fallbackFreshPrompt
            : undefined;
        const usingFreshFallback = Boolean(resolvedFallbackPrompt);
        // When sending native `collaborationMode` with `developer_instructions: null`, Codex applies
        // its built-in mode instructions (taking precedence over thread `developerInstructions`), so
        // retain the mode-independent role prefix in the Turn 1 user prompt to preserve workspace rules.
        const effectivePrompt =
          resolvedFallbackPrompt ??
          (developerInstructionsInjected && !desiredCollaborationMode && options.promptWithoutRolePrefix
            ? options.promptWithoutRolePrefix
            : options.prompt);
        const effectiveInputImages =
          usingFreshFallback && options.fallbackInputImages ? options.fallbackInputImages : (options.inputImages ?? []);
        const turnInput: Array<Record<string, unknown>> = [{ type: "text", text: effectivePrompt }];
        for (const imgPath of effectiveInputImages) {
          if (!imgPath || !fs.existsSync(imgPath)) continue;
          turnInput.push({ type: "localImage", path: imgPath });
        }
        turn.turnDispatched = true;
        const buildTurnStartParams = (policy: CodexNativeApprovalPolicy, includeCollaborationMode: boolean) => ({
          threadId: resolvedThreadId,
          cwd: options.cwd,
          approvalPolicy: policy,
          sandboxPolicy,
          ...(includeCollaborationMode && desiredCollaborationMode
            ? { collaborationMode: desiredCollaborationMode }
            : {}),
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(options.reasoningEffort ? { effort: options.reasoningEffort } : {}),
          input: turnInput,
        });
        let turnRes: Record<string, unknown>;
        let collaborationModeApplied = Boolean(desiredCollaborationMode);
        try {
          turnRes = await sendWithApprovalFallback<Record<string, unknown>>("turn/start", (policy) =>
            buildTurnStartParams(policy, true),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (
            desiredCollaborationMode &&
            !closed &&
            /collaborationMode|unknown field|invalid params|unsupported/i.test(msg)
          ) {
            collaborationModeApplied = false;
            turnRes = await sendWithApprovalFallback<Record<string, unknown>>("turn/start", (policy) =>
              buildTurnStartParams(policy, false),
            );
          } else {
            throw err;
          }
        }
        if (activeThread && collaborationModeApplied && desiredCollaborationMode) {
          activeThread.inPlanCollaborationMode = desiredCollaborationMode.mode === "plan";
        }
        const startedTurnObj = (turnRes?.turn && typeof turnRes.turn === "object"
          ? turnRes.turn
          : {}) as Record<string, unknown>;
        if (typeof startedTurnObj.id === "string") {
          turn.turnId = startedTurnObj.id;
          if (!turn.turnCompleted && !turn.cancelled && !closed) {
            turn.turnActive = true;
          }
        }

        const completedTurn = await turn.turnCompletionPromise;
        lineFramer.flush();

        // Flush any trailing deltas if item/completed was skipped for an item.
        for (const [itemId, text] of turn.agentMessageDeltas.entries()) {
          if (turn.completedAgentItems.has(itemId)) continue;
          const clean = text.trim();
          if (!clean) continue;
          const bounded = formatTraceTextBounded(clean);
          options.onTraceEvent?.({
            type: "assistant.message",
            turnIndex: Math.max(1, turn.turnIndex),
            text: bounded.text,
            ...(bounded.truncated ? { truncated: true } : {}),
          });
          options.onDisplayText?.(`${clean}\n`);
          turn.replyTracker.pushAssistantMessage(clean);
        }
        turn.agentMessageDeltas.clear();

        for (const [itemId, text] of turn.reasoningDeltas.entries()) {
          if (turn.completedReasoningItems.has(itemId)) continue;
          const clean = text.trim();
          if (!clean) continue;
          const bounded = formatTraceTextBounded(clean);
          options.onTraceEvent?.({
            type: "thinking",
            turnIndex: Math.max(1, turn.turnIndex),
            text: bounded.text,
            ...(bounded.truncated ? { truncated: true } : {}),
          });
        }
        turn.reasoningDeltas.clear();

        const fullReply = turn.replyTracker.buildReply();
        if (fullReply) {
          options.onReplyText?.(fullReply);
        }

        options.onTraceEvent?.({
          type: "turn.end",
          turnIndex: Math.max(1, turn.turnIndex),
          ...(turn.latestContextTokens !== undefined ? { contextTokens: turn.latestContextTokens } : {}),
          ...(turn.latestUsage ? { usage: turn.latestUsage } : {}),
        });

        if (turn.latestReportedTotal) {
          lastTotalUsageByThread.set(resolvedThreadId, turn.latestReportedTotal);
        }

        turn.runFinished = true;
        const status = typeof completedTurn.status === "string" ? completedTurn.status : "completed";
        if (status === "failed" || status === "interrupted") {
          tainted = true;
        }
        if (currentTurn === turn) currentTurn = null;

        if (status === "failed") {
          const errObj =
            completedTurn.error && typeof completedTurn.error === "object"
              ? (completedTurn.error as Record<string, unknown>)
              : null;
          const errMsg = formatCodexTurnError(
            typeof errObj?.message === "string" ? errObj.message : "Codex turn failed",
            {
              additionalDetails:
                typeof errObj?.additionalDetails === "string" ? errObj.additionalDetails : undefined,
              sawBackendConnectionError: turn.sawBackendConnectionError,
            },
          );
          options.onTraceEvent?.({ type: "run.error", message: errMsg });
          options.onDisplayText?.(`❌ ${errMsg}\n`);
          return {
            exitCode: 1,
            sessionId: resolvedThreadId,
            errorMessage: errMsg,
            ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
            reusable: false,
          };
        }

        if (status === "interrupted") {
          return {
            exitCode: 130,
            sessionId: resolvedThreadId,
            errorMessage: "Codex turn interrupted",
            ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
            reusable: false,
          };
        }

        return {
          exitCode: 0,
          sessionId: resolvedThreadId,
          ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
          reusable: isReusable(),
        };
      } catch (err) {
        tainted = true;
        turn.runFinished = true;
        const errMsg = formatCodexTurnError(err instanceof Error ? err.message : String(err), {
          sawBackendConnectionError: turn.sawBackendConnectionError,
        });
        if (!turn.cancelled) {
          options.onTraceEvent?.({ type: "run.error", message: errMsg });
          options.onDisplayText?.(`❌ ${errMsg}\n`);
        }
        if (currentTurn === turn) currentTurn = null;
        return {
          exitCode: 1,
          sessionId: turn.threadId,
          errorMessage: errMsg,
          handshakeFailed: !turn.turnDispatched && !turn.cancelled,
          ...(actuallyResumed !== undefined ? { resumed: actuallyResumed } : {}),
          reusable: false,
        };
      } finally {
        child.stderr?.off("data", onStderrData);
        stderrTail = "";
      }
    };

    const steer = async (input: { text: string; steerId: string }): Promise<SteerResult> => {
      if (closed || turn.cancelled || turn.runFinished || currentTurn !== turn) {
        return { accepted: false, mode: "native_mid_turn", reason: "not_running" };
      }
      if (!turn.turnDispatched || ((!turn.threadId || !turn.turnId) && !turn.turnCompleted)) {
        return { accepted: false, mode: "native_mid_turn", reason: "initializing" };
      }
      if (!turn.turnActive || turn.turnCompleted || !turn.threadId || !turn.turnId) {
        return { accepted: false, mode: "native_mid_turn", reason: "turn_completed" };
      }
      try {
        await sendRequest("turn/steer", {
          threadId: turn.threadId,
          expectedTurnId: turn.turnId,
          clientUserMessageId: input.steerId,
          input: [{ type: "text", text: input.text }],
        });
        return {
          accepted: true,
          mode: "native_mid_turn",
          turnIndex: Math.max(1, turn.turnIndex),
        };
      } catch (err) {
        return {
          accepted: false,
          mode: "native_mid_turn",
          reason: closed || turn.cancelled ? "not_running" : "turn_completed",
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const donePromise = runProtocol();

    const hardCancel = () => {
      turn.cancelled = true;
      turn.turnActive = false;
      turn.turnCompleted = true;
      tainted = true;
      if (turn.threadId && turn.turnId) {
        const id = nextId++;
        writeJsonLine({
          jsonrpc: "2.0",
          id,
          method: "turn/interrupt",
          params: { threadId: turn.threadId, turnId: turn.turnId },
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
      // Allow caller to resolve pending elicitation RPCs so cancel replies flush over stdio
      // BEFORE we send `turn/interrupt` (while `!turn.cancelled` still permits JSON-RPC replies).
      try {
        onBeforeInterrupt?.();
      } catch {
        // Ignore callback errors.
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (turn.runFinished) return true;
      if (turn.threadId && turn.turnId && !closed) {
        const id = nextId++;
        writeJsonLine({
          jsonrpc: "2.0",
          id,
          method: "turn/interrupt",
          params: { threadId: turn.threadId, turnId: turn.turnId },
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
    get initialized() {
      return initialized;
    },
    get activeThreadId() {
      return activeThread?.threadId;
    },
    isReusable,
    markTainted: () => {
      tainted = true;
    },
    executeTurn,
    compactThread: async (
      threadId: string,
      opts?: { cwd?: string; timeoutMs?: number },
    ): Promise<{ ok: boolean; error?: string }> => {
      if (closed || childExited) return { ok: false, error: "codex connection closed" };
      if (currentTurn !== null) return { ok: false, error: "codex connection busy" };
      const timeoutMs = Math.max(50, opts?.timeoutMs ?? 60_000);
      const deadline = Date.now() + timeoutMs;
      const remainingMs = (label: string): number => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`${label} timed out`);
        return remaining;
      };
      const withRemainingTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
        const remaining = remainingMs(label);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`${label} timed out`)), remaining);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      try {
        if (!initialized) {
          await sendRequest(
            "initialize",
            {
              clientInfo: { name: "mangosteen", title: "Mangosteen", version: getRuntimeBuildMetadata().version },
              capabilities: { experimentalApi: true },
            },
            remainingMs("initialize"),
          );
          writeJsonLine({ jsonrpc: "2.0", method: "initialized", params: {} });
          initialized = true;
        }
        let resolvedThreadId = threadId;
        if (!activeThread || activeThread.threadId !== threadId || activeThread.sandboxMode !== "read-only" ||
            (opts?.cwd && activeThread.cwd !== opts.cwd)) {
          const prevThread = activeThread?.threadId === threadId ? activeThread : null;
          const compactMcpConfig = buildCodexMcpServersConfig([], process.env, { disableUserMcpServers: true });
          const resumed = await sendRequest<Record<string, unknown>>(
            "thread/resume",
            {
              threadId,
              ...(opts?.cwd ? { cwd: opts.cwd } : {}),
              approvalPolicy: "never",
              sandbox: "read-only",
              ...(compactMcpConfig !== undefined ? { config: { mcp_servers: compactMcpConfig } } : {}),
            },
            remainingMs("thread/resume"),
          );
          resolvedThreadId =
            resumed?.thread && typeof (resumed.thread as Record<string, unknown>).id === "string"
              ? ((resumed.thread as Record<string, unknown>).id as string)
              : threadId;
          if (resolvedThreadId !== threadId) return { ok: false, error: "compact thread mismatch" };
          // Compact always resumes in read-only sandbox for safety (the next Auto turn will
          // re-resume with its write sandbox policy); preserve model and collaboration-mode
          // tracking so follow-up turns still know whether to exit Plan collaboration mode.
          activeThread = {
            threadId: resolvedThreadId,
            cwd: opts?.cwd ?? prevThread?.cwd ?? "",
            sandboxMode: "read-only",
            mcpSignature: prevThread?.mcpSignature ?? "",
            ...(prevThread?.model ? { model: prevThread.model } : {}),
            ...(prevThread?.inPlanCollaborationMode !== undefined
              ? { inPlanCollaborationMode: prevThread.inPlanCollaborationMode }
              : {}),
          };
        }
        const compactTurn = createCodexTurnBinding({
          cwd: opts?.cwd ?? activeThread.cwd,
          prompt: "",
          permissionPolicy: "active_review",
          externalSandboxActive: false,
          onApprovalRequest: () => false,
        });
        compactTurn.threadId = resolvedThreadId;
        currentTurn = compactTurn;
        try {
          await sendRequest(
            "thread/compact/start",
            { threadId: resolvedThreadId },
            remainingMs("thread/compact/start"),
          );
          const completedTurn = await withRemainingTimeout(
            compactTurn.turnCompletionPromise,
            "thread/compact/start",
          );
          const status = typeof completedTurn?.status === "string" ? completedTurn.status : "";
          if (status !== "completed") {
            const errObj =
              completedTurn?.error && typeof completedTurn.error === "object"
                ? (completedTurn.error as Record<string, unknown>)
                : null;
            const detail =
              typeof errObj?.message === "string" && errObj.message.trim()
                ? errObj.message.trim()
                : status || "unknown_status";
            tainted = true;
            return { ok: false, error: `thread/compact did not complete (${detail})` };
          }
          // Reset cumulative thread usage baseline so post-compaction deltas never underflow.
          lastTotalUsageByThread.delete(resolvedThreadId);
          return { ok: true };
        } finally {
          if (currentTurn === compactTurn) currentTurn = null;
        }
      } catch (err) {
        tainted = true;
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    disposeAsync,
  };
}

/**
 * Drives a one-shot `codex app-server --stdio` process over newline-delimited JSON-RPC 2.0 (v2 protocol),
 * emitting real-time text/thinking deltas and structured tool/turn trace events.
 */
export function driveCodexAppServerProcess(
  child: ChildProcess,
  options: CodexAppServerOptions,
): CodexAppServerHandle {
  const conn = createCodexClientConnection(child);
  const handle = conn.executeTurn(options);
  return {
    done: handle.done.finally(() => {
      conn.disposeAsync(150);
    }),
    steer: handle.steer,
    gracefulInterrupt: async (graceMs, onBeforeInterrupt, onBeforeHardCancel) => {
      const clean = await handle.gracefulInterrupt(graceMs, onBeforeInterrupt, onBeforeHardCancel);
      if (!clean) conn.disposeAsync(0);
      return clean;
    },
    cancel: () => {
      handle.cancel();
      conn.disposeAsync(0);
    },
  };
}
