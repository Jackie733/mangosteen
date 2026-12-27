import {
  HARNESS_IDS,
  REASONING_EFFORTS,
  type AgentRunRecord,
  type ModelTarget,
  type ReasoningEffort,
} from "../core/types.ts";
import { parseCustomAcpModelId } from "./acp_config.ts";
import { resolveQuotaPool } from "./pricing.ts";
import { isHarnessDisabled, isModelVisible, pickDefaultVisibleModel } from "./model_visibility.ts";
import type { DiscoveredModel, HarnessInfo, HubModelVisibilityConfig } from "./types.ts";

function supportedEffortsFor(model: DiscoveredModel): ReasoningEffort[] | undefined {
  if (model.supportedEfforts) return model.supportedEfforts;
  if (model.effortVariants) return Object.keys(model.effortVariants) as ReasoningEffort[];
  return undefined;
}

/**
 * Clamp a desired reasoning depth to a model's supported range so the persisted run record always
 * matches the variant the CLI actually launches. Unknown capabilities leave the depth untouched;
 * a locked or fixed-policy model drops it.
 */
export function clampEffortToModel(
  effort: ReasoningEffort | undefined,
  model: DiscoveredModel | undefined,
): ReasoningEffort | undefined {
  if (!effort || !model) return effort;
  if (model.effortLocked) return model.defaultEffort;
  const supported = supportedEffortsFor(model);
  if (supported === undefined) return effort;
  if (supported.length === 0) return undefined;
  if (supported.includes(effort)) return effort;
  const desiredIdx = REASONING_EFFORTS.indexOf(effort);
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

const AGY_EFFORT_VALUES: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const AGY_EFFORT_SUFFIX_RE = /^.+-(minimal|low|medium|high|xhigh|max)$/i;

function extractAgyEffortSuffix(model: string): ReasoningEffort | undefined {
  const match = AGY_EFFORT_SUFFIX_RE.exec(model.trim());
  if (!match) return undefined;
  return match[1]!.toLowerCase() as ReasoningEffort;
}

/**
 * Resolve a configured model id that names an AGY-style effort variant (e.g.
 * `gemini-4-hydrogen-low`) back to its family model plus the implied reasoning effort. Without
 * this, the command builder matches the family and silently launches its default variant.
 * Explicit depths are clamped to the family's current supported range so the run record mirrors
 * the actually launched variant.
 */
export function resolveTargetVariant(target: ModelTarget, harnesses: HarnessInfo[]): ModelTarget {
  const harnessInfo = harnesses.find((harness) => harness.id === target.harness);
  if (harnessInfo) {
    const exact = harnessInfo.models.find((model) => model.id === target.model);
    if (exact) {
      if (!target.reasoningEffort) return target;
      const adapted = clampEffortToModel(target.reasoningEffort, exact);
      return {
        harness: target.harness,
        model: target.model,
        ...(adapted ? { reasoningEffort: adapted } : {}),
      };
    }

    for (const family of harnessInfo.models) {
      if (!family.effortVariants) continue;
      const implied = (Object.entries(family.effortVariants) as Array<[ReasoningEffort, string]>).find(
        ([, variantId]) => variantId === target.model,
      )?.[0];
      if (!implied) continue;
      const adapted = clampEffortToModel(target.reasoningEffort ?? implied, family) ?? implied;
      return {
        harness: target.harness,
        model: family.id,
        reasoningEffort: adapted,
      };
    }
  }

  // Without catalog metadata, an explicit AGY suffixed model (e.g. `gemini-4-hydrogen-low`)
  // always runs the variant baked into its ID; align reasoningEffort with the suffix so persisted
  // run records and UI/log displays never contradict the launched variant.
  if (target.harness === "agy") {
    const suffixEffort = extractAgyEffortSuffix(target.model);
    if (suffixEffort) {
      return {
        harness: target.harness,
        model: target.model,
        reasoningEffort: suffixEffort,
      };
    }
  }
  return target;
}

export interface ResolvedVariant {
  model: string;
  reasoningEffort?: ReasoningEffort;
}

/**
 * Resolve the concrete effort-suffixed variant id associated with an AGY family model.
 * Used for historical provider-session cursor lookup so tasks created before family-keyed
 * ACP sessions still locate and resume their existing native conversation.
 */
export function resolveAgyVariant(
  model: string,
  effort: ReasoningEffort | undefined,
  modelInfo: DiscoveredModel | undefined,
): ResolvedVariant {
  const suffixEffort = extractAgyEffortSuffix(model);
  let resolvedModel = model;
  let resolvedEffort = effort && AGY_EFFORT_VALUES.includes(effort) ? effort : undefined;
  if (modelInfo?.effortVariants) {
    const targetEff = clampEffortToModel(effort, modelInfo) ?? modelInfo.defaultEffort;
    if (targetEff && modelInfo.effortVariants[targetEff]) {
      resolvedModel = modelInfo.effortVariants[targetEff]!;
      resolvedEffort = AGY_EFFORT_VALUES.includes(targetEff) ? targetEff : undefined;
    } else if (modelInfo.defaultEffort && modelInfo.effortVariants[modelInfo.defaultEffort]) {
      resolvedModel = modelInfo.effortVariants[modelInfo.defaultEffort]!;
      resolvedEffort = AGY_EFFORT_VALUES.includes(modelInfo.defaultEffort) ? modelInfo.defaultEffort : undefined;
    } else {
      const firstEntry = Object.entries(modelInfo.effortVariants)[0] as [ReasoningEffort, string] | undefined;
      if (firstEntry) {
        resolvedModel = firstEntry[1];
        resolvedEffort = AGY_EFFORT_VALUES.includes(firstEntry[0]) ? firstEntry[0] : undefined;
      } else {
        resolvedEffort = undefined;
      }
    }
  } else if (modelInfo?.effortLocked) {
    resolvedEffort =
      modelInfo.defaultEffort && AGY_EFFORT_VALUES.includes(modelInfo.defaultEffort)
        ? modelInfo.defaultEffort
        : undefined;
  } else if (modelInfo?.supportedEfforts && modelInfo.supportedEfforts.length === 0) {
    resolvedEffort = undefined;
  } else if (suffixEffort) {
    resolvedEffort = suffixEffort;
  }
  return {
    model: resolvedModel,
    ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
  };
}

/**
 * Stable runtime process identity for warm-worker pooling, slash-command isolation,
 * and provider session bucketing:
 * - Codex -> `codex`
 * - AGY   -> `agy`
 * - Custom ACP `<agentId>/<model>` -> `acp::<agentId>`
 */
export function resolveRuntimeIdentity(target: { harness: string; model: string }): string {
  if (target.harness === "acp") {
    const parsed = parseCustomAcpModelId(target.model);
    if (parsed?.agentId) return `acp::${parsed.agentId}`;
  }
  return target.harness;
}

/**
 * Provider-session runtime bucket identifier. For multi-provider custom ACP agents whose
 * bare model encodes an upstream provider prefix (e.g. `anthropic/claude-...` vs `google/gemini-...`),
 * includes the provider segment so cross-provider switches don't corrupt session thought signatures.
 */
export function resolveSessionRuntimeBucket(target: { harness: string; model: string }): string {
  if (target.harness === "acp") {
    const parsed = parseCustomAcpModelId(target.model);
    if (parsed?.agentId) {
      const bare = parsed.model?.trim() ?? "";
      const slashIdx = bare.indexOf("/");
      if (slashIdx > 0) {
        const provider = bare.slice(0, slashIdx).toLowerCase();
        if (/^[a-z0-9][a-z0-9._-]{0,31}$/.test(provider)) {
          return `acp::${parsed.agentId}::${provider}`;
        }
      }
      return `acp::${parsed.agentId}`;
    }
  }
  return target.harness;
}

/**
 * Provider-session bucket keys to consult for a target, most preferred first:
 * 1. Runtime-scoped bucket (`lead::codex`, `lead::agy`, `lead::acp::<agentId>[::<provider>]`)
 *    so hot-switching fast/slow models within the same CLI/provider reuses the native session.
 * 2. Legacy exact-model key (`scope::harness::model`) for seamless upgrade of existing tasks.
 * 3. Legacy AGY effort-suffixed variant key.
 */
export function providerSessionBucketKeys(
  scope: "lead" | "review",
  target: ModelTarget,
  harnesses: HarnessInfo[],
): string[] {
  const keys: string[] = [];
  const pushUnique = (k: string) => {
    if (!keys.includes(k)) keys.push(k);
  };
  pushUnique(`${scope}::${resolveSessionRuntimeBucket(target)}`);
  pushUnique(`${scope}::${target.harness}::${target.model}`);
  const family = harnesses
    .find((harness) => harness.id === target.harness)
    ?.models.find((model) => model.id === target.model);
  if (!family?.effortVariants) return keys;
  const launchedModel =
    target.harness === "agy"
      ? resolveAgyVariant(family.id, target.reasoningEffort, family).model
      : target.reasoningEffort
        ? family.effortVariants[target.reasoningEffort]
        : undefined;
  if (launchedModel && launchedModel !== target.model) {
    pushUnique(`${scope}::${target.harness}::${launchedModel}`);
  }
  return keys;
}

export function resolveConversationTarget(
  harnesses: HarnessInfo[],
  runs: AgentRunRecord[] = [],
  visibility?: HubModelVisibilityConfig | null,
): ModelTarget {
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!;
    if (run.action !== "turn" && run.action !== "plan") continue;
    const harness = HARNESS_IDS.find((id) => id === run.harness);
    if (!harness) continue;
    const reasoningEffort = REASONING_EFFORTS.find((effort) => effort === run.reasoningEffort);
    // Historical AGY runs may store the effort-suffixed variant id without a separate depth; resolve
    // it (and clamp stale depths) so resuming keeps launching the same variant.
    return resolveTargetVariant(
      { harness, model: run.model, ...(reasoningEffort ? { reasoningEffort } : {}) },
      harnesses,
    );
  }
  if (visibility) {
    for (const item of harnesses) {
      if (!item.installed) continue;
      const model = pickDefaultVisibleModel(item, visibility);
      if (model) return { harness: item.id, model };
    }
  }
  const harness = harnesses.find((item) => item.installed && (item.defaultModel || item.models.length));
  return harness
    ? { harness: harness.id, model: harness.defaultModel || harness.models[0]!.id }
    : { harness: "codex", model: "default" };
}

const QUOTA_EXHAUSTED_RE =
  /(quota[_\s-]?(exceeded|exhausted|limit)|insufficient[_\s_]?quota|usage limit|credit balance|out of credits|billing|额度不足|配额已用完|额度已用完)/i;

const RATE_LIMIT_RE =
  /(rate[_\s-]?limit|too many requests|\b429\b|触发限流|已限流|请求过于频繁)/i;

export function classifyRateLimitOrQuotaError(
  output: string,
  exitCode: number | null,
): "quota_exhausted" | "rate_limit" | null {
  if (exitCode === 0) return null;
  const tail = output.slice(-4096);
  if (QUOTA_EXHAUSTED_RE.test(tail)) return "quota_exhausted";
  if (RATE_LIMIT_RE.test(tail)) return "rate_limit";
  return null;
}

export function detectRateLimitOrQuotaError(output: string, exitCode: number | null): boolean {
  return classifyRateLimitOrQuotaError(output, exitCode) !== null;
}

/**
 * Recommends a non-cooling alternative model for manual one-click failover.
 * Strongly prefers a different quota pool so switching away from a rate-limited
 * or quota-exhausted subscription succeeds cleanly.
 */
export function pickRecommendedFailoverTarget(input: {
  current: ModelTarget;
  allowedTargets?: readonly ModelTarget[];
  harnesses: HarnessInfo[];
  modelVisibility?: HubModelVisibilityConfig | null;
  activeCooldowns?: Array<{ harness: string; model: string; until: number }>;
  poolCooldowns?: Record<string, number>;
  now?: number;
}): ModelTarget | null {
  const now = input.now ?? Date.now();
  const currentPool = resolveQuotaPool(input.current.harness, input.current.model).quotaPool;
  const currentKey = `${input.current.harness}::${input.current.model}`;

  const isCooling = (harnessId: string, modelId: string): boolean => {
    const modelUntil = input.activeCooldowns?.find((c) => c.harness === harnessId && c.model === modelId)?.until ?? 0;
    if (modelUntil > now) return true;
    const pool = resolveQuotaPool(harnessId, modelId).quotaPool;
    const poolUntil = input.poolCooldowns?.[pool] ?? 0;
    return poolUntil > now;
  };

  const candidates: Array<{ target: ModelTarget; diffPool: boolean; tierScore: number }> = [];
  for (const h of input.harnesses) {
    if (!h.installed) continue;
    if (isHarnessDisabled(input.modelVisibility, h.id)) continue;
    const preferredModel = input.modelVisibility
      ? pickDefaultVisibleModel(h, input.modelVisibility)
      : (h.defaultModel ?? h.models[0]?.id ?? null);
    const modelIds = preferredModel
      ? [preferredModel, ...h.models.map((m) => m.id).filter((id) => id !== preferredModel)]
      : h.models.map((m) => m.id);
    for (const modelId of modelIds) {
      if (!modelId) continue;
      const info = h.models.find((m) => m.id === modelId);
      if (info && !isModelVisible(input.modelVisibility, h.id, info)) continue;
      if (`${h.id}::${modelId}` === currentKey) continue;
      if (input.allowedTargets && !input.allowedTargets.some(t => t.harness === h.id && t.model === modelId)) continue;
      if (isCooling(h.id, modelId)) continue;
      const pool = resolveQuotaPool(h.id, modelId).quotaPool;
      const tierScore = info?.tier === "sota" ? 2 : info?.tier === "balanced" ? 1 : 0;
      candidates.push({
        target: { harness: h.id, model: modelId },
        diffPool: pool !== currentPool,
        tierScore,
      });
      // Only take the top healthy model per harness to keep selection predictable.
      break;
    }
  }

  candidates.sort((a, b) => Number(b.diffPool) - Number(a.diffPool) || b.tierScore - a.tierScore);
  return candidates[0]?.target ?? null;
}
