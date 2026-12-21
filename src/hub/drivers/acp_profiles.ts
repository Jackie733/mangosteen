import * as fs from "node:fs";
import type { AgentAction, ModelTarget, ReasoningEffort } from "../../core/types.ts";
import { resolveQoderModelSelection } from "../harness_cmd.ts";
import { clampEffortToModel } from "../routing.ts";
import type { DiscoveredModel, HarnessId } from "../types.ts";
import type { DriverResolveContext } from "./types.ts";

export interface AcpConfigSelection {
  model?: string;
  reasoningEffort?: string;
}

export interface AcpHarnessProfile {
  harness: HarnessId;
  /** 展示名，如 "OpenCode ACP"；用于引擎就绪提示。 */
  displayName: string;
  /** 日志前缀，如 "opencode acp"；用于警告与错误信息，保持原文案。 */
  logName: string;
  defaultExecutable: string;
  spawnArgs: readonly string[];
  /** 协议驱动适用的 Action；纯协议 CLI（如 AGY）覆盖全部五个阶段。 */
  supportedActions: readonly AgentAction[];
  /** true 表示该 harness 仅支持协议驱动，严禁降级到 headless CLI。 */
  protocolOnly?: boolean;
  /** true 表示建会话/续聊必须返回可用模型配置（防止上游网络/鉴权异常导致静默假成功）。 */
  requireModelConfig?: boolean;
  /** true 表示该 harness 会在服务端自动生成精炼的语义会话标题，可通过 ACP 事件或 session/list 采集。 */
  autoGeneratesSessionTitle?: boolean;
  /** 启动期模型 / 思考深度参数；opencode / agy 不声明，改走会话配置。 */
  launchModelArgs?(target: ModelTarget, modelInfo?: DiscoveredModel): string[];
  /** 启动期附加可重复参数（如 AGY `--add-dir <dir>`），追加在去重标志之后。 */
  extraSpawnArgs?(ctx: DriverResolveContext): string[];
  /** 会话建立后 config option 的选择；缺省取目标原值。 */
  resolveConfigSelection?(target: ModelTarget, modelInfo?: DiscoveredModel): AcpConfigSelection;
}

const ALL_ACTIONS: readonly AgentAction[] = ["turn", "plan", "heal", "review"];
const FULL_PROTOCOL_ACTIONS: readonly AgentAction[] = ["turn", "plan", "heal", "review", "summarize"];
const AGY_ACP_EFFORT_VALUES: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const AGY_EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;

/** 返回该 harness 是否为纯协议驱动（无 headless CLI 降级路径）。 */
export function isProtocolOnlyHarness(harness: HarnessId): boolean {
  return harness === "agy" || harness === "acp";
}

/**
 * 将 AGY 目标模型与思考深度规范化为 ACP `configOptions` 的 `model`（基础模型族 ID）与 `thought_level`。
 * 兼容逻辑模型族（如 `gemini-4-neon` + `high`）与历史带后缀变体 ID（如 `gemini-4-hydrogen-low`）。
 */
export function resolveAgyAcpSelection(
  model: string,
  effort: ReasoningEffort | undefined,
  modelInfo?: DiscoveredModel,
): AcpConfigSelection {
  const trimmed = model.trim();
  const suffixMatch = AGY_EFFORT_SUFFIX_RE.exec(trimmed);
  const suffixBase = suffixMatch?.[1];
  const suffixEffort = suffixMatch?.[2]?.toLowerCase() as ReasoningEffort | undefined;

  let resolvedModel = trimmed;
  let resolvedEffort: ReasoningEffort | undefined =
    effort && AGY_ACP_EFFORT_VALUES.includes(effort) ? effort : undefined;

  if (modelInfo?.effortVariants) {
    resolvedModel = modelInfo.id;
    const clamped = clampEffortToModel(effort ?? suffixEffort, modelInfo) ?? modelInfo.defaultEffort;
    resolvedEffort = clamped && AGY_ACP_EFFORT_VALUES.includes(clamped) ? clamped : undefined;
  } else if (modelInfo?.effortLocked) {
    resolvedModel = suffixBase ?? modelInfo.id;
    const lockedEffort = modelInfo.defaultEffort ?? suffixEffort;
    resolvedEffort = lockedEffort && AGY_ACP_EFFORT_VALUES.includes(lockedEffort) ? lockedEffort : undefined;
  } else if (modelInfo?.supportedEfforts && modelInfo.supportedEfforts.length === 0) {
    resolvedModel = modelInfo.id;
    resolvedEffort = undefined;
  } else if (modelInfo) {
    resolvedModel = modelInfo.id;
    const clamped = clampEffortToModel(effort ?? suffixEffort, modelInfo) ?? modelInfo.defaultEffort;
    resolvedEffort = clamped && AGY_ACP_EFFORT_VALUES.includes(clamped) ? clamped : undefined;
  } else if (suffixBase && suffixEffort) {
    resolvedModel = suffixBase;
    resolvedEffort = AGY_ACP_EFFORT_VALUES.includes(suffixEffort) ? suffixEffort : undefined;
  }

  return {
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
  };
}

export const OPENCODE_ACP_PROFILE: AcpHarnessProfile = {
  harness: "opencode",
  displayName: "OpenCode ACP",
  logName: "opencode acp",
  defaultExecutable: "opencode",
  spawnArgs: ["acp"],
  supportedActions: ALL_ACTIONS,
  autoGeneratesSessionTitle: true,
};

export const QODERCN_ACP_PROFILE: AcpHarnessProfile = {
  harness: "qodercn",
  displayName: "Qoder CN ACP",
  logName: "qodercn acp",
  defaultExecutable: "qodercn",
  spawnArgs: ["--acp"],
  supportedActions: ALL_ACTIONS,
  launchModelArgs: (target, modelInfo) => {
    const selection = resolveQoderModelSelection(target.model, target.reasoningEffort, modelInfo);
    return [
      ...(selection.launchModel ? ["-m", selection.launchModel] : []),
      ...(selection.launchEffort ? ["--reasoning-effort", selection.launchEffort] : []),
    ];
  },
  resolveConfigSelection: (target, modelInfo) => {
    const selection = resolveQoderModelSelection(target.model, target.reasoningEffort, modelInfo);
    return {
      ...(selection.launchModel ? { model: selection.launchModel } : {}),
      ...(selection.launchEffort ? { reasoningEffort: selection.launchEffort } : {}),
    };
  },
};

export const AGY_ACP_PROFILE: AcpHarnessProfile = {
  harness: "agy",
  displayName: "Antigravity ACP",
  logName: "agy acp",
  defaultExecutable: "agy",
  spawnArgs: ["acp"],
  supportedActions: FULL_PROTOCOL_ACTIONS,
  protocolOnly: true,
  requireModelConfig: true,
  autoGeneratesSessionTitle: true,
  extraSpawnArgs: (ctx) => {
    const out: string[] = [];
    for (const dir of Array.from(new Set(ctx.extraDirs ?? []))) {
      if (dir && fs.existsSync(dir)) {
        out.push("--add-dir", dir);
      }
    }
    return out;
  },
  resolveConfigSelection: (target, modelInfo) =>
    resolveAgyAcpSelection(target.model, target.reasoningEffort, modelInfo),
};

export const ACP_PROFILES: readonly AcpHarnessProfile[] = [
  OPENCODE_ACP_PROFILE,
  QODERCN_ACP_PROFILE,
  AGY_ACP_PROFILE,
];
