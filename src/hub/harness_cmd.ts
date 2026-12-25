import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteFile } from "../core/fs.ts";
import type { AgentAction, HarnessId } from "../core/types.ts";
import { clipHeadTailUtf8 } from "../core/validate.ts";
import { resolveHubDir } from "./registry.ts";
import type { HarnessInfo, ModelTarget } from "./types.ts";

/** Conservative per-argv byte ceiling (Linux MAX_ARG_STRLEN=128KiB, Windows CreateProcess=32KiB). */
export const MAX_ARGV_PROMPT_BYTES = process.platform === "win32" ? 24 * 1024 : 96 * 1024;

export function clipArgvPromptSafe(prompt: string, maxBytes = MAX_ARGV_PROMPT_BYTES): string {
  if (Buffer.byteLength(prompt, "utf8") <= maxBytes) return prompt;
  const headBytes = Math.max(1024, Math.floor(maxBytes * 0.65));
  const tailBytes = Math.max(1024, Math.floor(maxBytes * 0.3));
  return clipHeadTailUtf8(prompt, headBytes, tailBytes).text;
}

export interface BuiltCommand {
  command: string;
  args: string[];
  displayCommand: string;
  /** Optional prompt delivered via child stdin instead of argv (eliminates OS ARG_MAX / E2BIG limits). */
  stdinPrompt?: string;
}

export interface HarnessIsolationCapability {
  harness: HarnessId;
  supported: boolean;
  cliFlags: readonly string[];
  envOverrides: Readonly<Record<string, string>>;
  note: string;
}

/**
 * Explicit per-harness support matrix for isolating unrelated user-global skills/hooks/extensions
 * during headless Mangosteen runs while preserving repository instructions and normal read/write tools (FLOW §1.6).
 */
export const HARNESS_ISOLATION_MATRIX: Readonly<Record<HarnessId, HarnessIsolationCapability>> = {
  agy: {
    harness: "agy",
    supported: false,
    cliFlags: [],
    envOverrides: {},
    note: "AGY runs exclusively via `agy acp`; workspace writes and shell commands are governed by Mangosteen's OS sandbox and native ACP permission policy.",
  },
  codex: {
    harness: "codex",
    supported: false,
    cliFlags: [],
    envOverrides: {},
    note: "codex exec reads auth and provider settings from ~/.codex/config.toml and exposes no standalone skill-isolation flag.",
  },
  acp: {
    harness: "acp",
    supported: false,
    cliFlags: [],
    envOverrides: {},
    note: "Custom ACP agents manage their own configuration; Plan and Review runs remain enclosed in the mandatory OS read-only sandbox.",
  },
};

export function buildHarnessIsolationEnv(
  harness: HarnessId,
  options: { isolateGlobalConfig?: boolean } = {},
): Record<string, string> {
  if (options.isolateGlobalConfig === false) return {};
  const cap = HARNESS_ISOLATION_MATRIX[harness];
  return cap?.supported ? { ...cap.envOverrides } : {};
}

/** 命令行隔离参数的单一事实源：headless 与协议驱动共用同一矩阵，避免行为漂移。 */
export function buildHarnessIsolationArgs(
  harness: HarnessId,
  isolateGlobalConfig = true,
): string[] {
  if (!isolateGlobalConfig) return [];
  return [...HARNESS_ISOLATION_MATRIX[harness].cliFlags];
}

export type TimeoutReason = "idle" | "max_duration";

export type CustomCommandBuilder = (
  target: ModelTarget,
  ctx: {
    root: string;
    requirementId: string;
    action: AgentAction;
    prompt: string;
    nativeSessionId?: string;
    allowResumeOnReview?: boolean;
    harnesses: HarnessInfo[];
    structuredJson?: boolean;
  },
) => BuiltCommand;

const ACTION_TIMEOUT_DEFAULTS: Record<AgentAction, { idleTimeoutMs: number; maxDurationMs: number }> = {
  plan: { idleTimeoutMs: 10 * 60_000, maxDurationMs: 60 * 60_000 },
  review: { idleTimeoutMs: 4 * 60_000, maxDurationMs: 15 * 60_000 },
  turn: { idleTimeoutMs: 15 * 60_000, maxDurationMs: 2 * 60 * 60_000 },
  heal: { idleTimeoutMs: 15 * 60_000, maxDurationMs: 2 * 60 * 60_000 },
  summarize: { idleTimeoutMs: 60_000, maxDurationMs: 60_000 },
};

/** Resolves sliding inactivity watchdog and protective wall-clock ceiling for a run. */
export function resolveRunTimeouts(
  action: AgentAction,
  overrides: { timeoutMs?: number; idleTimeoutMs?: number } = {},
): { idleTimeoutMs: number; maxDurationMs: number } {
  const defaults = ACTION_TIMEOUT_DEFAULTS[action] ?? ACTION_TIMEOUT_DEFAULTS.turn;
  const maxDurationMs =
    typeof overrides.timeoutMs === "number" && Number.isFinite(overrides.timeoutMs) && overrides.timeoutMs >= 1
      ? Math.floor(overrides.timeoutMs)
      : defaults.maxDurationMs;
  const rawIdle =
    typeof overrides.idleTimeoutMs === "number" && Number.isFinite(overrides.idleTimeoutMs) && overrides.idleTimeoutMs >= 1
      ? Math.floor(overrides.idleTimeoutMs)
      : Math.min(defaults.idleTimeoutMs, maxDurationMs);
  return {
    idleTimeoutMs: Math.min(rawIdle, maxDurationMs),
    maxDurationMs,
  };
}

export function ensureMgsShim(cliEntryPath: string): string {
  const binDir = path.join(resolveHubDir(), "bin");
  fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const shimPath = path.join(binDir, "mgs");
  const content = `#!/usr/bin/env bash\nexec bun run ${JSON.stringify(cliEntryPath)} "$@"\n`;
  if (!fs.existsSync(shimPath) || fs.readFileSync(shimPath, "utf8") !== content) {
    atomicWriteFile(shimPath, content, 0o755);
  }
  return binDir;
}

export const DEFAULT_ELICITATION_TTL_MS = 30 * 60_000;

export function resolveElicitationTtlMs(raw = process.env.MANGOSTEEN_ELICITATION_TTL_MS): number {
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 50) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_ELICITATION_TTL_MS;
}

export const NON_FATAL_FORM_CANCEL_RE = /Cancelled a request for input this run cannot answer:/i;

const SESSION_EXPIRED_RE =
  /(session[_\s-]?(not[_\s-]?found|expired|invalid|missing|does not exist)|conversation[_\s-]?(not[_\s-]?found|expired|invalid|missing)|thread[_\s-]?(not[_\s-]?found|expired|invalid)|unknown[_\s-]?(session|thread|conversation)|no such (session|thread|conversation)|no rollout found|rollout not found|cannot resume (session|conversation|thread)|会话不存在|会话已过期)/i;

const TRANSIENT_RESUME_ERROR_RE =
  /(timed?\s*out|超时|etimedout|econnreset|econnrefused|enotfound|epipe|fetch failed|socket|network|proxy|tls|50[234]|rate[_\s-]?limit|quota|temporar|busy|lock|传输已关闭)/i;

export function isSessionExpiredError(rawLog: string, exitCode: number | null): boolean {
  if (exitCode === 0) return false;
  const tail = rawLog.length > 4096 ? rawLog.slice(-4096) : rawLog;
  return SESSION_EXPIRED_RE.test(tail);
}

/**
 * Distinguishes explicit session-not-found/expired/unsupported RPC errors (safe to rebuild via
 * fresh handoff) from transient RPC timeouts, transport drops, rate limits, or lock errors
 * (must surface as an error instead of silently wiping native session state).
 */
export function isSessionExpiredRpcError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (TRANSIENT_RESUME_ERROR_RE.test(msg)) return false;
  const rpcCode =
    err && typeof err === "object" && "rpcCode" in err
      ? (err as { rpcCode?: unknown }).rpcCode
      : undefined;
  // JSON-RPC -32601 (method not found) or -32002 / -32004 (resource/session not found/expired).
  if (rpcCode === -32601 || rpcCode === -32002 || rpcCode === -32004) {
    return true;
  }
  return SESSION_EXPIRED_RE.test(msg) || /\bnot found\b|\bdoes not exist\b|\bmethod not found\b/i.test(msg);
}

export function buildHarnessCommand(
  target: ModelTarget,
  ctx: {
    root: string;
    action: AgentAction;
    prompt: string;
    nativeSessionId?: string;
    allowResumeOnReview?: boolean;
    harnesses: HarnessInfo[];
    structuredJson?: boolean;
    /** Defaults to true: inject harness-specific global skill/hook isolation flags where supported. */
    isolateGlobalConfig?: boolean;
    /** Additional readable workspace directories (e.g. task attachments dir for AGY `--add-dir`). */
    extraDirs?: string[];
  },
): BuiltCommand {
  const info = ctx.harnesses.find((h) => h.id === target.harness);
  const exe = info?.executable;
  const model = target.model;
  const effort = target.reasoningEffort;
  const structuredJson = ctx.structuredJson !== false;
  const isReadOnly = ctx.action === "review" || ctx.action === "summarize" || ctx.action === "plan";
  const effectiveSessionId =
    ctx.nativeSessionId && ctx.action !== "summarize" && (ctx.action !== "review" || ctx.allowResumeOnReview === true)
      ? ctx.nativeSessionId
      : undefined;

  switch (target.harness) {
    case "codex": {
      const bin = exe || "codex";
      const modelFlags = model && model !== "default" ? ["-m", model] : [];
      const effortFlags = effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : [];
      const summarySelection = `(model=${model}${effort ? `, effort=${effort}` : ""})`;

      if (effectiveSessionId) {
        const resumeSafetyFlags = isReadOnly
          ? ["-c", 'sandbox_mode="read-only"']
          : ["--dangerously-bypass-approvals-and-sandbox"];
        const args = [
          "exec",
          "resume",
          ...(structuredJson ? ["--json"] : []),
          "--skip-git-repo-check",
          ...modelFlags,
          ...effortFlags,
          ...resumeSafetyFlags,
          effectiveSessionId,
          "-",
        ];
        return {
          command: bin,
          args,
          stdinPrompt: ctx.prompt,
          displayCommand: `${bin} exec resume ${structuredJson ? "--json " : ""}${effectiveSessionId} - ${summarySelection}`,
        };
      }
      const safetyFlags = isReadOnly ? ["-s", "read-only"] : ["--dangerously-bypass-approvals-and-sandbox"];
      const args = [
        "exec",
        ...(structuredJson ? ["--json"] : []),
        "-C",
        ctx.root,
        "--skip-git-repo-check",
        ...modelFlags,
        ...effortFlags,
        ...safetyFlags,
        "-",
      ];
      return {
        command: bin,
        args,
        stdinPrompt: ctx.prompt,
        displayCommand: `${bin} exec ${structuredJson ? "--json " : ""}-C ${ctx.root} ${safetyFlags.join(" ")} - ${summarySelection}`,
      };
    }

    case "agy": {
      throw new MangosteenError("invalid_input", "AGY 仅支持 ACP 协议驱动（agy acp），不支持命令行 headless 模式");
    }

    case "acp": {
      const bin = exe || "acp";
      return {
        command: bin,
        args: [],
        displayCommand: `${bin} (acp ${model})`,
      };
    }
  }
}
