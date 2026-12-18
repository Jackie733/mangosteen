import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile } from "../core/fs.ts";
import type { AgentAction, HarnessId } from "../core/types.ts";
import { clipHeadTailUtf8 } from "../core/validate.ts";
import { resolveHubDir } from "./registry.ts";
import { resolveAgyVariant } from "./routing.ts";
import type { DiscoveredModel, HarnessInfo, ModelTarget, ReasoningEffort } from "./types.ts";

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
  omp: {
    harness: "omp",
    supported: true,
    cliFlags: ["--no-skills", "--no-extensions"],
    envOverrides: {},
    note: "Disables global skills and extension discovery while keeping built-in tools and repo context files.",
  },
  agy: {
    harness: "agy",
    supported: true,
    cliFlags: ["--disable-slash-commands"],
    envOverrides: {},
    note: "Disables user global slash command and skill expansion in print mode while keeping built-in tools.",
  },
  qodercn: {
    harness: "qodercn",
    supported: true,
    cliFlags: ["--setting-sources", "project,local"],
    envOverrides: {},
    note: "Loads project and local setting sources only, isolating unrelated user-global skills and hooks.",
  },
  opencode: {
    harness: "opencode",
    supported: true,
    cliFlags: [],
    envOverrides: {
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
    },
    note: "Disables external Claude Code user-global skill auto-loading via env while preserving OPENCODE_CONFIG_CONTENT tool guards.",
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

export interface QoderModelSelection {
  launchModel?: string;
  launchEffort?: ReasoningEffort;
}

/**
 * qoder 系（qodercn）模型与思考深度选择规则，headless 与 ACP 共用。
 * `default` / `Auto` / `Fast` 等特殊选项不作为具体模型 ID 下发；`Auto` / `Fast`、
 * 锁定或不受支持的思考深度也不下发。
 */
export function resolveQoderModelSelection(
  model: string,
  effort: ReasoningEffort | undefined,
  modelInfo?: DiscoveredModel,
): QoderModelSelection {
  const isSpecialModel = model === "default" || model === "Auto" || model === "Fast";
  const launchModel = model && !isSpecialModel ? model : undefined;
  const effortAllowed =
    Boolean(effort) &&
    model !== "Auto" &&
    model !== "Fast" &&
    !modelInfo?.effortLocked &&
    (!modelInfo?.supportedEfforts || modelInfo.supportedEfforts.length > 0) &&
    (!modelInfo?.supportedEfforts || modelInfo.supportedEfforts.includes(effort!));
  return {
    ...(launchModel ? { launchModel } : {}),
    ...(effortAllowed ? { launchEffort: effort } : {}),
  };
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
    typeof overrides.timeoutMs === "number" && Number.isFinite(overrides.timeoutMs) && overrides.timeoutMs > 0
      ? Math.floor(overrides.timeoutMs)
      : defaults.maxDurationMs;
  const rawIdle =
    typeof overrides.idleTimeoutMs === "number" && Number.isFinite(overrides.idleTimeoutMs) && overrides.idleTimeoutMs > 0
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

const QODER_PRINT_MODE_GUARD =
  "Non-interactive -p print mode: NEVER run Bash/shell commands in the background (never set run_in_background=true, never trail commands with &), and NEVER end your turn waiting for a background notification (ending the turn immediately exits the CLI and kills running child processes). Execute checks synchronously and output the complete final response in this turn.";

export const NON_FATAL_FORM_CANCEL_RE = /Cancelled a request for input this run cannot answer:/i;

const SESSION_EXPIRED_RE =
  /(session[_\s-]?(not[_\s-]?found|expired|invalid|missing|does not exist)|conversation[_\s-]?(not[_\s-]?found|expired|invalid|missing)|thread[_\s-]?(not[_\s-]?found|expired|invalid)|unknown[_\s-]?(session|thread|conversation)|no such (session|thread|conversation)|cannot resume (session|conversation|thread)|会话不存在|会话已过期)/i;

export function isSessionExpiredError(rawLog: string, exitCode: number | null): boolean {
  if (exitCode === 0) return false;
  const tail = rawLog.length > 4096 ? rawLog.slice(-4096) : rawLog;
  return SESSION_EXPIRED_RE.test(tail);
}

/**
 * Builds OPENCODE_CONFIG_CONTENT for headless runs.
 * Preserves websearch capability while enforcing read-only tool guards on ask/review actions.
 */
export function buildOpencodeNonInteractiveConfig(
  existingRaw?: string,
  options: { readOnly?: boolean } = {},
): string {  let baseObj: Record<string, unknown> = {};
  if (existingRaw?.trim()) {
    try {
      const parsed = JSON.parse(existingRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        baseObj = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Ignore malformed inherited JSON.
    }
  }
  const existingTools =
    baseObj.tools && typeof baseObj.tools === "object" && !Array.isArray(baseObj.tools)
      ? (baseObj.tools as Record<string, unknown>)
      : {};
  const tools: Record<string, unknown> = {
    ...existingTools,
    ...(options.readOnly ? { write: false, edit: false, patch: false } : {}),
  };
  return JSON.stringify({
    ...baseObj,
    ...(Object.keys(tools).length > 0 ? { tools } : {}),
  });
}

/**
 * harness 级会话环境：headless 与协议驱动共用。
 * 目前仅 OpenCode 需要注入非交互配置（只读时关闭写入类工具），其余 harness 无额外要求。
 */
export function buildHarnessSessionEnv(
  harness: HarnessId,
  options: { readOnly?: boolean } = {},
): Record<string, string> {
  if (harness === "opencode") {
    return {
      OPENCODE_CONFIG_CONTENT: buildOpencodeNonInteractiveConfig(process.env.OPENCODE_CONFIG_CONTENT, {
        readOnly: options.readOnly,
      }),
    };
  }
  return {};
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
  const isolateGlobal = ctx.isolateGlobalConfig !== false;
  const isolationFlags = buildHarnessIsolationArgs(target.harness, isolateGlobal);
  // The Hub contains Plan at process launch (including fallback); don't add native tool or sandbox restrictions.
  const isReadOnly = ctx.action === "review" || ctx.action === "summarize";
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

    case "qodercn": {
      const bin = exe || "qodercn";
      const modelInfo = info?.models.find((m) => m.id === model);
      const selection = resolveQoderModelSelection(model, effort, modelInfo);
      const permissionFlags = isReadOnly ? ["--permission-mode", "auto"] : ["--dangerously-skip-permissions"];
      const partialFlags = structuredJson && (ctx.action === "turn" || ctx.action === "plan") ? ["--include-partial-messages"] : [];
      const args = [
        "-w",
        ctx.root,
        ...(structuredJson ? ["-o", "stream-json"] : []),
        ...partialFlags,
        ...permissionFlags,
        ...isolationFlags,
        "--append-system-prompt",
        QODER_PRINT_MODE_GUARD,
        ...(selection.launchModel ? ["-m", selection.launchModel] : []),
        ...(selection.launchEffort ? ["--reasoning-effort", selection.launchEffort] : []),
        ...(effectiveSessionId ? ["-r", effectiveSessionId] : []),
        "-p",
        clipArgvPromptSafe(ctx.prompt),
      ];
      return {
        command: bin,
        args,
        displayCommand: `${bin} -p${structuredJson ? " -o stream-json" : ""}${partialFlags.length > 0 ? " --include-partial-messages" : ""} ${permissionFlags.join(" ")} -m ${model}${effectiveSessionId ? ` -r ${effectiveSessionId}` : ""}`,
      };
    }

    case "opencode": {
      const bin = exe || "opencode";
      const args = [
        "run",
        ...(structuredJson ? ["--format", "json"] : []),
        "--standalone",
        ...(isReadOnly ? [] : ["--auto"]),
        ...(model && model !== "default" ? ["--model", model] : []),
        ...(effort && effort !== "minimal" ? ["--thinking"] : []),
        ...(effectiveSessionId ? ["--session", effectiveSessionId] : []),
        clipArgvPromptSafe(ctx.prompt),
      ];
      return {
        command: bin,
        args,
        displayCommand: `${bin} run${structuredJson ? " --format json" : ""} --standalone${isReadOnly ? "" : " --auto"} --model ${model}`,
      };
    }

    case "agy": {
      const bin = exe || "agy";
      const usePlanMode = isReadOnly;
      const modelInfo =
        info?.models.find((m) => m.id === model) ??
        info?.models.find((m) => m.effortVariants && Object.values(m.effortVariants).includes(model));
      // Reuse the shared resolver so cursor lookup selects the same variant this command launches.
      const selection = resolveAgyVariant(model, effort, modelInfo);
      const resolvedModel = selection.model;
      const resolvedEffort = selection.reasoningEffort;
      const cliEffort = selection.passEffortFlag ? resolvedEffort : undefined;

      // AGY ignores `--mode plan` with a warning whenever `--disable-slash-commands` is active;
      // read-only review/summarize runs are already enforced by the Hub's mandatory OS sandbox.
      const allowPlanModeFlag = usePlanMode && !isolationFlags.includes("--disable-slash-commands");
      const modeFlags = allowPlanModeFlag ? ["--mode", "plan"] : [];
      const permissionFlags = usePlanMode ? [] : ["--dangerously-skip-permissions"];
      const addDirFlags: string[] = [];
      for (const dir of Array.from(new Set(ctx.extraDirs ?? []))) {
        if (dir && fs.existsSync(dir)) {
          addDirFlags.push("--add-dir", dir);
        }
      }
      const args = [
        "-p",
        clipArgvPromptSafe(ctx.prompt),
        ...(structuredJson ? ["--output-format", "stream-json"] : []),
        ...modeFlags,
        ...permissionFlags,
        ...isolationFlags,
        ...addDirFlags,
        ...(resolvedModel && resolvedModel !== "default" ? ["--model", resolvedModel] : []),
        ...(cliEffort ? ["--effort", cliEffort] : []),
        ...(effectiveSessionId ? ["--conversation", effectiveSessionId] : []),
      ];
      return {
        command: bin,
        args,
        displayCommand: `${bin} -p${structuredJson ? " --output-format stream-json" : ""}${allowPlanModeFlag ? " --mode plan" : ""}${effectiveSessionId ? ` --conversation ${effectiveSessionId}` : ""} (model=${resolvedModel}${resolvedEffort ? `, effort=${resolvedEffort}` : ""})`,
      };
    }

    case "omp": {
      const bin = exe || "omp";
      const args = [
        "-p",
        ...(structuredJson ? ["--mode=json"] : []),
        ...(isReadOnly ? [] : ["--yolo"]),
        `--cwd=${ctx.root}`,
        ...isolationFlags,
        ...(model && model !== "default" ? [`--model=${model}`] : []),
        ...(effort ? [`--thinking=${effort}`] : []),
        ...(effectiveSessionId ? [`--resume=${effectiveSessionId}`] : []),
        clipArgvPromptSafe(ctx.prompt),
      ];
      return {
        command: bin,
        args,
        displayCommand: `${bin} -p${structuredJson ? " --mode=json" : ""} --model=${model}`,
      };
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
