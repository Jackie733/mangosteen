import {
  getModelVisibilityStatus,
  isHarnessDisabled,
  isModelVisible,
} from "../../hub/model_visibility.ts";
import { resolveTargetVariant } from "../../hub/routing.ts";
import {
  REASONING_EFFORTS,
  type DiscoveredModel,
  type HarnessInfo,
  type HubModelVisibilityConfig,
  type ModelTarget,
  type ReasoningEffort,
} from "../../hub/types.ts";

export function parseRunnerKey(key: string): { harness: string; model: string } | null {
  const sepIdx = key.indexOf("::");
  if (sepIdx <= 0) return null;
  const harness = key.slice(0, sepIdx);
  const model = key.slice(sepIdx + 2);
  return harness && model ? { harness, model } : null;
}

export function formatModelLabel(
  harnesses: readonly HarnessInfo[],
  harnessId: string,
  modelId: string,
): string {
  const h = harnesses.find((item) => item.id === harnessId);
  const m = h?.models.find((item) => item.id === modelId);
  return `${h?.label ?? harnessId} · ${m?.label ?? modelId}`;
}

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  minimal: "极简",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
  ultra: "超深度",
  auto: "自动",
};

const EFFORT_DESCRIPTIONS: Record<ReasoningEffort, string> = {
  minimal: "最快响应",
  low: "轻量快速",
  medium: "均衡日常",
  high: "深度推理",
  xhigh: "复杂重构",
  max: "极限深度",
  ultra: "超长思考",
  auto: "模型自适应",
};

export function effortLabel(effort: ReasoningEffort): string {
  return EFFORT_LABELS[effort] ?? effort;
}

export function effortDescription(effort: ReasoningEffort): string {
  return EFFORT_DESCRIPTIONS[effort] ?? effort;
}

export interface EffortTriggerSuffix {
  text: string;
  explicit: boolean;
}

export function formatEffortTriggerSuffix(
  capability: ModelEffortCapability,
  currentEffort: ReasoningEffort | undefined,
  modelId?: string,
): EffortTriggerSuffix | null {
  if (capability.mode === "configurable") {
    if (currentEffort && capability.efforts.includes(currentEffort)) {
      return { text: effortLabel(currentEffort), explicit: true };
    }
    return { text: "默认", explicit: false };
  }
  if (capability.mode === "locked") {
    const locked = capability.defaultEffort ?? capability.efforts[0];
    if (locked && modelId && modelId.trim().toLowerCase().endsWith(`-${locked}`)) {
      return null;
    }
    return { text: locked ? effortLabel(locked) : "固定", explicit: false };
  }
  return null;
}

function clampEffortToList(
  effort: ReasoningEffort,
  supported: readonly ReasoningEffort[],
): ReasoningEffort | undefined {
  if (supported.length === 0) return undefined;
  if (supported.includes(effort)) return effort;
  const desiredIdx = REASONING_EFFORTS.indexOf(effort);
  if (desiredIdx < 0) return supported[0];
  let best = supported[0]!;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const candidate of supported) {
    const dist = Math.abs(REASONING_EFFORTS.indexOf(candidate) - desiredIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

export function resolveNextEffortForModelSwitch(input: {
  harnesses: HarnessInfo[];
  harnessId: string;
  modelId: string;
  currentEffort?: ReasoningEffort;
  rememberedModelEffort?: ReasoningEffort | "default" | null;
}): ReasoningEffort | undefined {
  const nextCap = getModelEffortCapability(input.harnesses, input.harnessId, input.modelId);
  if (nextCap.mode !== "configurable" || nextCap.efforts.length === 0) {
    return undefined;
  }
  if (input.rememberedModelEffort === "default") {
    return undefined;
  }
  if (input.rememberedModelEffort) {
    if (nextCap.efforts.includes(input.rememberedModelEffort)) {
      return input.rememberedModelEffort;
    }
    return clampEffortToList(input.rememberedModelEffort, nextCap.efforts);
  }
  if (input.currentEffort) {
    return clampEffortToList(input.currentEffort, nextCap.efforts);
  }
  return undefined;
}

export function cycleReasoningEffort(
  current: ReasoningEffort | undefined,
  capability: ModelEffortCapability,
): ReasoningEffort | undefined {
  if (capability.mode !== "configurable" || capability.efforts.length === 0) {
    return current;
  }
  const sequence: Array<ReasoningEffort | undefined> = [undefined, ...capability.efforts];
  const currentIndex =
    current === undefined
      ? 0
      : (() => {
          const idx = capability.efforts.indexOf(current);
          return idx >= 0 ? idx + 1 : 0;
        })();
  return sequence[(currentIndex + 1) % sequence.length];
}

export interface ModelEffortCapability {
  mode: "configurable" | "locked" | "unsupported";
  efforts: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
}

export function getModelEffortCapability(
  harnesses: HarnessInfo[],
  harnessId?: string,
  modelId?: string,
): ModelEffortCapability {
  if (!harnessId || !modelId) {
    return { mode: "configurable", efforts: ["low", "medium", "high", "xhigh"] };
  }
  const h = harnesses.find((x) => x.id === harnessId);
  const exact = h?.models.find((x) => x.id === modelId);
  if (exact) {
    if (exact.effortLocked) {
      const lockedEff = exact.defaultEffort ?? exact.supportedEfforts?.[0];
      return {
        mode: "locked",
        efforts: lockedEff ? [lockedEff] : [],
        defaultEffort: lockedEff,
      };
    }
    if (exact.supportedEfforts !== undefined) {
      if (exact.supportedEfforts.length === 0) {
        return { mode: "unsupported", efforts: [] };
      }
      if (exact.supportedEfforts.length === 1) {
        return {
          mode: "locked",
          efforts: exact.supportedEfforts,
          defaultEffort: exact.defaultEffort ?? exact.supportedEfforts[0],
        };
      }
      return {
        mode: "configurable",
        efforts: exact.supportedEfforts,
        defaultEffort: exact.defaultEffort,
      };
    }
  } else if (h) {
    for (const candidate of h.models) {
      if (!candidate.effortVariants) continue;
      for (const [eff, variantId] of Object.entries(candidate.effortVariants) as Array<[ReasoningEffort, string]>) {
        if (variantId === modelId) {
          return {
            mode: "locked",
            efforts: [eff],
            defaultEffort: eff,
          };
        }
      }
    }
  }

  if (harnessId === "codex" || harnessId === "agy") {
    return { mode: "configurable", efforts: ["low", "medium", "high", "xhigh", "max"] };
  }
  if (harnessId === "acp") {
    return { mode: "configurable", efforts: ["low", "medium", "high"] };
  }
  return { mode: "configurable", efforts: [...REASONING_EFFORTS] };
}

/** Preserve the explicit choice unless global visibility hides or disables it. */
export function resolveRememberedModelTarget(
  harnesses: HarnessInfo[],
  target: ModelTarget | null | undefined,
  visibility?: HubModelVisibilityConfig | null,
): ModelTarget | null {
  if (!target) return null;
  const resolved = resolveTargetVariant(target, harnesses);
  if (!visibility) return resolved;
  const harness = harnesses.find((item) => item.id === resolved.harness);
  if (harness && !harness.installed) return null;
  if (isHarnessDisabled(visibility, resolved.harness)) return null;
  const matched = harness?.models.find((item) => item.id === resolved.model);
  if (!isModelVisible(visibility, resolved.harness, matched ?? { id: resolved.model })) {
    return null;
  }
  return resolved;
}

export interface RunnerModelOption {
  key: string;
  label: string;
  harnessId: string;
  harnessLabel: string;
  modelId: string;
  displayLabel: string;
  tier: DiscoveredModel["tier"] | "custom";
  provider?: string;
  intelligence?: number;
  isLegacy?: boolean;
  unverified?: boolean;
  preserved?: boolean;
  visibilityBadge?: "已隐藏" | "已关闭";
}

export interface RunnerModelGroup {
  key: string;
  label: string;
  items: RunnerModelOption[];
}

export interface RunnerModelSections {
  favorites: RunnerModelOption[];
  groups: RunnerModelGroup[];
}

export function runnerModelSearchText(option: RunnerModelOption): string {
  return [
    option.harnessId,
    option.harnessLabel,
    option.modelId,
    option.displayLabel,
    option.provider ?? "",
    option.unverified ? "未验证 unverified" : "",
    option.preserved ? "保留 preserved" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function matchesModelQuery(text: string, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const haystack = text.toLowerCase();
  if (haystack.includes(trimmed)) return true;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((token) => haystack.includes(token))) return true;
  const compactQuery = trimmed.replace(/\s+/g, "");
  let qi = 0;
  for (let i = 0; i < haystack.length && qi < compactQuery.length; i += 1) {
    if (haystack[i] === compactQuery[qi]) qi += 1;
  }
  return qi === compactQuery.length;
}

export function filterRunnerModelOptions(
  options: RunnerModelOption[],
  query: string,
): RunnerModelOption[] {
  const trimmed = query.trim();
  if (!trimmed) return options;
  return options.filter((option) => matchesModelQuery(runnerModelSearchText(option), trimmed));
}

function visibilityBadgeFor(
  visibility: HubModelVisibilityConfig | null | undefined,
  harnessId: string,
  model: Pick<DiscoveredModel, "id" | "provider">,
): "已隐藏" | "已关闭" | undefined {
  const status = getModelVisibilityStatus(visibility, harnessId, model);
  if (status === "harness_disabled" || status === "provider_disabled") return "已关闭";
  if (status === "model_hidden") return "已隐藏";
  return undefined;
}

export function collectModelOptions(
  harnesses: HarnessInfo[],
  visibility?: HubModelVisibilityConfig | null,
  preserveKey?: string,
): RunnerModelOption[] {
  const opts: RunnerModelOption[] = [];
  for (const h of harnesses) {
    if (!h.installed) continue;
    if (isHarnessDisabled(visibility, h.id)) continue;
    for (const m of h.models) {
      if (!isModelVisible(visibility, h.id, m)) continue;
      opts.push({
        key: `${h.id}::${m.id}`,
        label: `${h.label} · ${m.id}`,
        harnessId: h.id,
        harnessLabel: h.label,
        modelId: m.id,
        displayLabel: m.label ?? m.id,
        tier: m.tier,
        ...(m.provider ? { provider: m.provider } : {}),
        ...(typeof m.intelligence === "number" ? { intelligence: m.intelligence } : {}),
        ...(m.isLegacy ? { isLegacy: true } : {}),
      });
    }
  }
  if (preserveKey && !opts.some((option) => option.key === preserveKey)) {
    const parsed = parseRunnerKey(preserveKey);
    if (parsed) {
      const h = harnesses.find((item) => item.id === parsed.harness);
      const m = h?.models.find((item) => item.id === parsed.model);
      const badge = visibilityBadgeFor(visibility, parsed.harness, m ?? { id: parsed.model });
      if (badge || m) {
        opts.push({
          key: preserveKey,
          label: `${h?.label ?? parsed.harness} · ${parsed.model}`,
          harnessId: parsed.harness,
          harnessLabel: h ? `${h.label}${badge ? ` (${badge})` : ""}` : `${parsed.harness} (已保留配置)`,
          modelId: parsed.model,
          displayLabel: m?.label ?? parsed.model,
          tier: m?.tier ?? "custom",
          ...(m?.provider ? { provider: m.provider } : {}),
          preserved: true,
          ...(badge ? { visibilityBadge: badge } : {}),
        });
      }
    }
  }
  return opts;
}

export function collectRoutingModelOptions(
  harnesses: HarnessInfo[],
  currentKey?: string,
  visibility?: HubModelVisibilityConfig | null,
): RunnerModelOption[] {
  const opts: RunnerModelOption[] = [];
  for (const h of harnesses) {
    if (isHarnessDisabled(visibility, h.id)) continue;
    const harnessLabel = h.installed ? h.label : `${h.label} · 未安装`;
    for (const m of h.models) {
      if (!isModelVisible(visibility, h.id, m)) continue;
      opts.push({
        key: `${h.id}::${m.id}`,
        label: `${h.id} · ${m.id}`,
        harnessId: h.id,
        harnessLabel,
        modelId: m.id,
        displayLabel: m.label ?? m.id,
        tier: m.tier,
        ...(m.provider ? { provider: m.provider } : {}),
        ...(m.source === "builtin" ? { unverified: true } : {}),
      });
    }
  }
  if (currentKey && !opts.some((option) => option.key === currentKey)) {
    const parsed = parseRunnerKey(currentKey);
    if (parsed) {
      const h = harnesses.find((item) => item.id === parsed.harness);
      const m = h?.models.find((item) => item.id === parsed.model);
      const badge = visibilityBadgeFor(visibility, parsed.harness, m ?? { id: parsed.model });
      opts.push({
        key: currentKey,
        label: `${parsed.harness} · ${parsed.model}`,
        harnessId: parsed.harness,
        harnessLabel: `${h?.label ?? parsed.harness} (${badge ?? "已保留配置"})`,
        modelId: parsed.model,
        displayLabel: m?.label ?? parsed.model,
        tier: m?.tier ?? "custom",
        ...(m?.provider ? { provider: m.provider } : {}),
        preserved: true,
        ...(badge ? { visibilityBadge: badge } : {}),
      });
    }
  }
  return opts;
}

export function groupRunnerModelOptions(options: RunnerModelOption[]): RunnerModelGroup[] {
  const groups = new Map<string, RunnerModelGroup>();
  for (const option of options) {
    let group = groups.get(option.harnessId);
    if (!group) {
      group = { key: option.harnessId, label: option.harnessLabel, items: [] };
      groups.set(option.harnessId, group);
    }
    group.items.push(option);
  }
  return Array.from(groups.values());
}

export function splitFavoriteRunnerModelOptions(
  options: RunnerModelOption[],
  favoriteSet: ReadonlySet<string>,
): RunnerModelSections {
  const favorites: RunnerModelOption[] = [];
  const rest: RunnerModelOption[] = [];
  for (const option of options) {
    if (favoriteSet.has(option.key)) favorites.push(option);
    else rest.push(option);
  }
  return {
    favorites,
    groups: groupRunnerModelOptions(rest),
  };
}

/**
 * Picks a heterogeneous default Oracle model for `/ask` consultations:
 * 1. Explicit remembered oracle model (if installed & visible)
 * 2. Installed, visible, non-cooling model from a DIFFERENT harness than the lead model
 * 3. Installed, visible, non-cooling DIFFERENT model on the same harness
 * 4. Fallback to lead model / first available model
 */
export function pickDefaultOracleTarget(input: {
  harnesses: HarnessInfo[];
  leadTarget: ModelTarget;
  rememberedOracle?: ModelTarget | null;
  modelVisibility?: HubModelVisibilityConfig | null;
  cooldownUntilByOptionKey?: Record<string, number>;
}): ModelTarget {
  const remembered = resolveRememberedModelTarget(
    input.harnesses,
    input.rememberedOracle,
    input.modelVisibility,
  );
  if (remembered) return remembered;

  const options = collectModelOptions(input.harnesses, input.modelVisibility);
  const now = Date.now();
  const isCooling = (opt: RunnerModelOption) =>
    (input.cooldownUntilByOptionKey?.[opt.key] ?? 0) > now;

  const nonCooling = options.filter((o) => !isCooling(o));
  const pool = nonCooling.length > 0 ? nonCooling : options;

  const diffHarness = pool.find((o) => o.harnessId !== input.leadTarget.harness);
  if (diffHarness) {
    return { harness: diffHarness.harnessId as ModelTarget["harness"], model: diffHarness.modelId };
  }
  const diffModel = pool.find(
    (o) => o.harnessId !== input.leadTarget.harness || o.modelId !== input.leadTarget.model,
  );
  if (diffModel) {
    return { harness: diffModel.harnessId as ModelTarget["harness"], model: diffModel.modelId };
  }
  const first = pool[0];
  if (first) {
    return { harness: first.harnessId as ModelTarget["harness"], model: first.modelId };
  }
  return input.leadTarget;
}
