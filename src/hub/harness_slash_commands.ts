import type { HarnessId, HarnessSlashCommand } from "./types.ts";

/**
 * Core slash commands owned by the Mangosteen control plane.
 * Never duplicated into harness-native lists or bypassed as raw pass-through commands.
 */
export const MGS_CORE_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "plan",
  "review",
  "check",
  "compact",
]);

/**
 * Harness-native commands intentionally filtered out.
 * Kept empty by default so native agent capabilities (including `/swarm` and `/schedule`) remain available.
 */
export const BLOCKED_HARNESS_SLASH_COMMANDS: ReadonlySet<string> = new Set();

/**
 * Zero-argument query commands (e.g. AGY `/usage`) that should not have a trailing
 * space auto-inserted and must be delivered without trailing context text.
 */
export const NO_ARG_HARNESS_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "usage",
]);

const VALID_SLASH_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const LEADING_SLASH_CMD_RE = /^\/([a-z0-9][a-z0-9_-]{0,47})(?:(?:\s+([\s\S]*))|$)/i;
const MAX_SLASH_DESCRIPTION_CHARS = 200;

/**
 * Lightweight cold-start seed for AGY before the first ACP session pushes
 * `available_commands_update`. Replaced authoritatively once live ACP commands arrive.
 */
export const AGY_BUILTIN_SLASH_COMMANDS: readonly HarnessSlashCommand[] = [
  { name: "goal", description: "持续执行直到指定目标彻底完成", source: "builtin" },
  { name: "browser", description: "调用浏览器代理执行网页任务", source: "builtin" },
  { name: "grill-me", description: "通过交互式追问对齐方案细节", source: "builtin" },
  { name: "teamwork", description: "调用多代理协作处理复杂任务", source: "builtin" },
  { name: "swarm", description: "启动多代理 Swarm 协同执行", source: "builtin" },
  { name: "schedule", description: "创建定时提醒或周期任务", source: "builtin" },
  { name: "learn", description: "复盘经验与纠偏，沉淀为可复用技能或规则", source: "builtin" },
  { name: "boost", description: "启用 Boost 深度规划与多视角验证", source: "builtin" },
  { name: "usage", description: "查看当前会话用量与账号配额", source: "builtin" },
];

export function builtinSlashCommandsForHarness(harnessId: HarnessId): HarnessSlashCommand[] | undefined {
  if (harnessId === "agy") {
    return AGY_BUILTIN_SLASH_COMMANDS.map((cmd) => ({ ...cmd }));
  }
  return undefined;
}

export function normalizeSlashCommandName(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!trimmed || !VALID_SLASH_NAME_RE.test(trimmed)) return null;
  return trimmed;
}

export function filterHarnessSlashCommands(
  _harnessId: HarnessId,
  rawCommands: readonly Partial<HarnessSlashCommand>[],
  source: "runtime" | "builtin" = "runtime",
): HarnessSlashCommand[] {
  const seen = new Set<string>();
  const out: HarnessSlashCommand[] = [];
  for (const item of rawCommands) {
    if (!item || typeof item.name !== "string") continue;
    const name = normalizeSlashCommandName(item.name);
    if (!name) continue;
    const lower = name.toLowerCase();
    if (MGS_CORE_SLASH_COMMANDS.has(lower) || BLOCKED_HARNESS_SLASH_COMMANDS.has(lower)) {
      continue;
    }
    if (seen.has(lower)) continue;
    seen.add(lower);
    const desc =
      typeof item.description === "string"
        ? item.description.replace(/\s+/g, " ").trim().slice(0, MAX_SLASH_DESCRIPTION_CHARS)
        : "";
    const inputHint =
      typeof item.inputHint === "string" && item.inputHint.trim()
        ? item.inputHint.trim().slice(0, 80)
        : undefined;
    out.push({
      name,
      description: desc,
      ...(inputHint ? { inputHint } : {}),
      source: item.source ?? source,
    });
  }
  return out;
}

export function areHarnessSlashCommandsEqual(
  a: readonly HarnessSlashCommand[] | undefined,
  b: readonly HarnessSlashCommand[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === 0 && (b?.length ?? 0) === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.name !== right.name ||
      left.description !== right.description ||
      (left.inputHint ?? "") !== (right.inputHint ?? "") ||
      (left.source ?? "") !== (right.source ?? "")
    ) {
      return false;
    }
  }
  return true;
}

export interface MatchedNativeSlashCommand {
  command: string;
  rawUserText: string;
  isNoArgCommand: boolean;
}

/**
 * Checks whether `rawText` starts with an allowed native slash command for the active harness.
 * Core MGS commands and blocked commands always return `null`.
 */
export function matchNativeHarnessSlashCommand(
  rawText: string,
  commands: readonly HarnessSlashCommand[] | undefined,
): MatchedNativeSlashCommand | null {
  if (!commands || commands.length === 0) return null;
  const trimmed = rawText.trim();
  const match = LEADING_SLASH_CMD_RE.exec(trimmed);
  if (!match?.[1]) return null;
  const candidate = match[1].toLowerCase();
  if (MGS_CORE_SLASH_COMMANDS.has(candidate) || BLOCKED_HARNESS_SLASH_COMMANDS.has(candidate)) {
    return null;
  }
  const found = commands.find((cmd) => cmd.name.toLowerCase() === candidate);
  if (!found) return null;
  const rest = (match[2] ?? "").trim();
  return {
    command: found.name,
    rawUserText: trimmed,
    isNoArgCommand: NO_ARG_HARNESS_SLASH_COMMANDS.has(candidate) && rest.length === 0,
  };
}
