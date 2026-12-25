import { REASONING_EFFORTS, type DiscoveredModel, type ReasoningEffort } from "../types.ts";

const VALID_EFFORTS = new Set<string>(REASONING_EFFORTS);
const EFFORT_ORDER: ReasoningEffort[] = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "auto"];

export function isReasoningEffort(v: unknown): v is ReasoningEffort {
  return typeof v === "string" && VALID_EFFORTS.has(v);
}

export function sortEfforts(efforts: Iterable<ReasoningEffort>): ReasoningEffort[] {
  const uniq = new Set<ReasoningEffort>(efforts);
  return Array.from(uniq).sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
}

export const REVIEW_TOKEN_RE = /(?:^|[-_/])(auto-review|code-review|reviewer)(?:$|[-_/])/i;
const FAST_TOKEN_RE = /(?:^|[-_/])(flash|fast|small|mini|lite|luna|haiku|free|lightning)(?:$|[-_/])/i;
const SOTA_TOKEN_RE = /(?:^|[-_/])(sol|astra|hydrogen|opus|ultra|pro|max|orchestrator|sonnet|argon)(?:$|[-_/])/i;

export interface ModelCapabilityMeta {
  contextWindow?: number;
  isLegacy?: boolean;
  priority?: number;
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
}

export function classifyTier(modelId: string): DiscoveredModel["tier"] {
  const clean = modelId.trim();
  const lower = clean.toLowerCase();
  if (REVIEW_TOKEN_RE.test(lower)) return "review";
  if (lower === "fast" || FAST_TOKEN_RE.test(lower)) return "fast";
  if (SOTA_TOKEN_RE.test(lower)) return "sota";
  return "balanced";
}

export interface RawModelSpec {
  id: string;
  label?: string;
  provider?: string;
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  contextWindow?: number;
  isLegacy?: boolean;
  priority?: number;
  effortLocked?: boolean;
  effortVariants?: Partial<Record<ReasoningEffort, string>>;
}

function canonicalModelKey(rawId: string): string {
  const trimmed = rawId.trim().toLowerCase();
  const slashIdx = trimmed.indexOf("/");
  const bare = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  return bare.replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "");
}

function stripEffortSuffix(id: string): { baseId: string; effort?: ReasoningEffort } {
  const match = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i.exec(id.trim());
  if (!match) return { baseId: id.trim() };
  const effort = match[2]!.toLowerCase();
  if (!isReasoningEffort(effort)) return { baseId: id.trim() };
  return { baseId: match[1]!, effort };
}

export type CapabilityIndex = Map<string, ModelCapabilityMeta>;

export function createCapabilityIndex(): CapabilityIndex {
  return new Map();
}

export interface InferredEffortSpec {
  supportedEfforts: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  effortLocked?: boolean;
}

const CUSTOM_ACP_DEFAULT_EFFORTS: ReasoningEffort[] = ["low", "medium", "high"];

/**
 * Infers vendor/model-family reasoning effort tiers for models without explicit CLI capability metadata
 * (especially Custom ACP agents that declare model IDs without per-model effort overrides).
 * Returns `null` when the model name is generic/unknown so callers can apply a sensible fallback.
 */
export function inferVendorModelEffortSpec(
  modelId: string,
  _provider?: string,
): InferredEffortSpec | null {
  const trimmed = modelId.trim();
  if (!trimmed || trimmed.toLowerCase() === "default") return null;

  const slashIdx = trimmed.lastIndexOf("/");
  const bare = (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed).trim();
  if (!bare || bare.toLowerCase() === "default") return null;

  const stripped = stripEffortSuffix(bare);
  if (stripped.effort) {
    return {
      supportedEfforts: [stripped.effort],
      defaultEffort: stripped.effort,
      effortLocked: true,
    };
  }

  const lower = bare.toLowerCase();

  // Anthropic Claude family
  if (/^claude(?:[-_.]|$)/.test(lower)) {
    // Claude 3 / 3.5 legacy non-adaptive models (before 3.7 extended thinking)
    if (/^claude-3(?:[.-]0|[.-]5)?-(?:opus|sonnet|haiku)\b/.test(lower)) {
      return { supportedEfforts: [] };
    }
    // Claude Opus 4.6+ / 5+ support full 5-tier effort including xhigh & max
    if (/^claude-opus-(?:4[.-][6-9]|[5-9])/.test(lower)) {
      return { supportedEfforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" };
    }
    // Claude Haiku 4.5+ supports lightweight 3-tier effort
    if (/^claude-haiku-/.test(lower)) {
      return { supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium" };
    }
    // Claude Opus 4 / Sonnet 3.7 / 4.x / 5.x
    return { supportedEfforts: ["low", "medium", "high", "max"], defaultEffort: "medium" };
  }

  // OpenAI GPT / o-series / Codex family
  if (/^(?:gpt|chatgpt|codex|o[134])(?:[-_.]|$)/.test(lower)) {
    // Non-reasoning legacy GPT models
    if (/^(?:gpt-3\.5|gpt-4(?:o|[-.]1|-turbo)?(?:[-_.]|$)|chatgpt-4o)/.test(lower)) {
      return { supportedEfforts: [] };
    }
    // o1 / o3 / o4 reasoning series
    if (/^o[134](?:[-_.]|$)/.test(lower)) {
      return { supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium" };
    }
    // GPT-6 / GPT-5.2+ / Codex frontier models
    if (/^(?:gpt-6|gpt-5\.[2-9]|gpt-5-codex|codex)/.test(lower)) {
      return { supportedEfforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" };
    }
    // GPT-5 / mini / nano
    return { supportedEfforts: ["minimal", "low", "medium", "high"], defaultEffort: "medium" };
  }

  // Google Gemini family
  if (/^gemini(?:[-_.]|$|\d)/.test(lower)) {
    // Legacy non-thinking Gemini 1.x / 2.0 (except explicit thinking-exp)
    if (/^gemini-(?:1\.|2\.0)(?!.*thinking)/.test(lower)) {
      return { supportedEfforts: [] };
    }
    if (/orchestrator/.test(lower)) {
      return { supportedEfforts: [] };
    }
    if (/hydrogen|ultra/.test(lower)) {
      return { supportedEfforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" };
    }
    if (/flash/.test(lower)) {
      return { supportedEfforts: ["minimal", "low", "medium", "high"], defaultEffort: "medium" };
    }
    return { supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium" };
  }

  // DeepSeek family
  if (/^deepseek(?:[-_.]|$)/.test(lower)) {
    if (/deepseek-(?:r\d|reasoner|v4-pro)/.test(lower)) {
      return { supportedEfforts: ["low", "medium", "high"], defaultEffort: "high" };
    }
    if (/deepseek-(?:chat|v2|v3)(?:$|[-_.](?!reasoner))/.test(lower)) {
      return { supportedEfforts: [] };
    }
    return { supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium" };
  }

  // Qwen / QwQ family
  if (/^(?:qwen|qwq)/.test(lower)) {
    if (/^qwen-?2(?:\.5)?(?:[-_.]|$)/.test(lower)) {
      return { supportedEfforts: [] };
    }
    return { supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium" };
  }

  // Zhipu GLM / Moonshot Kimi / MiniMax / xAI Grok / StepFun reasoning models
  if (/^(?:glm-?(?:4\.[5-9]|[5-9])|zai-glm|kimi-?k[2-9]|moonshot|minimax-?m[1-9]|grok-(?:3-mini|[4-9])|step-?[3-9])/.test(lower)) {
    return { supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium" };
  }

  // Known non-reasoning older open models
  if (/^(?:llama-?[23]|codellama|mistral-7b|mixtral|glm-?4(?:\.0)?(?:$|[-_.]))/.test(lower)) {
    return { supportedEfforts: [] };
  }

  return null;
}

export function resolveCustomAcpModelEffort(input: {
  bareModel: string;
  agentId: string;
  modelOverride?: {
    supportedEfforts?: ReasoningEffort[];
    defaultEffort?: ReasoningEffort;
    effortLocked?: boolean;
  };
  agentDefaults?: {
    supportedEfforts?: ReasoningEffort[];
    defaultEffort?: ReasoningEffort;
  };
  capIndex?: CapabilityIndex;
}): InferredEffortSpec {
  // 1. Explicit per-model override in acp.json
  if (input.modelOverride) {
    const efforts = input.modelOverride.supportedEfforts
      ? sortEfforts(input.modelOverride.supportedEfforts)
      : undefined;
    if (input.modelOverride.effortLocked) {
      const locked = input.modelOverride.defaultEffort ?? efforts?.[0];
      return {
        supportedEfforts: locked ? [locked] : [],
        ...(locked ? { defaultEffort: locked } : {}),
        effortLocked: true,
      };
    }
    if (efforts !== undefined) {
      const def =
        input.modelOverride.defaultEffort && efforts.includes(input.modelOverride.defaultEffort)
          ? input.modelOverride.defaultEffort
          : undefined;
      return {
        supportedEfforts: efforts,
        ...(def ? { defaultEffort: def } : {}),
      };
    }
  }

  // 2. Explicit agent-level supportedEfforts in acp.json
  if (input.agentDefaults?.supportedEfforts !== undefined) {
    const efforts = sortEfforts(input.agentDefaults.supportedEfforts);
    const def =
      (input.modelOverride?.defaultEffort && efforts.includes(input.modelOverride.defaultEffort)
        ? input.modelOverride.defaultEffort
        : undefined) ??
      (input.agentDefaults.defaultEffort && efforts.includes(input.agentDefaults.defaultEffort)
        ? input.agentDefaults.defaultEffort
        : undefined);
    return {
      supportedEfforts: efforts,
      ...(def ? { defaultEffort: def } : {}),
    };
  }

  // 3. Local capability cache match (e.g. ~/.codex/models_cache.json)
  if (input.capIndex) {
    const meta = lookupCapability(input.capIndex, input.bareModel);
    if (meta?.supportedEfforts !== undefined) {
      const efforts = sortEfforts(meta.supportedEfforts);
      const def =
        (input.modelOverride?.defaultEffort && efforts.includes(input.modelOverride.defaultEffort)
          ? input.modelOverride.defaultEffort
          : undefined) ??
        (meta.defaultEffort && efforts.includes(meta.defaultEffort)
          ? meta.defaultEffort
          : undefined);
      return {
        supportedEfforts: efforts,
        ...(def ? { defaultEffort: def } : {}),
      };
    }
  }

  // 4. Automatic vendor / model-family effort inference
  const inferred = inferVendorModelEffortSpec(input.bareModel, input.agentId);
  if (inferred) {
    const def =
      input.modelOverride?.defaultEffort && inferred.supportedEfforts.includes(input.modelOverride.defaultEffort)
        ? input.modelOverride.defaultEffort
        : input.agentDefaults?.defaultEffort && inferred.supportedEfforts.includes(input.agentDefaults.defaultEffort)
          ? input.agentDefaults.defaultEffort
          : inferred.defaultEffort;
    return {
      ...inferred,
      ...(def ? { defaultEffort: def } : {}),
    };
  }

  // 5. Sensible 3-tier default for unrecognized / generic "default" custom ACP models
  const def =
    (input.modelOverride?.defaultEffort && CUSTOM_ACP_DEFAULT_EFFORTS.includes(input.modelOverride.defaultEffort)
      ? input.modelOverride.defaultEffort
      : undefined) ??
    (input.agentDefaults?.defaultEffort && CUSTOM_ACP_DEFAULT_EFFORTS.includes(input.agentDefaults.defaultEffort)
      ? input.agentDefaults.defaultEffort
      : undefined);
  return {
    supportedEfforts: [...CUSTOM_ACP_DEFAULT_EFFORTS],
    ...(def ? { defaultEffort: def } : {}),
  };
}

function lookupCapability(index: CapabilityIndex, modelId: string): ModelCapabilityMeta | undefined {
  const clean = modelId.trim();
  const slashIdx = clean.indexOf("/");
  const bareLower = (slashIdx > 0 ? clean.slice(slashIdx + 1) : clean).toLowerCase();
  const canonical = canonicalModelKey(clean);
  const strippedCanonical = canonicalModelKey(stripEffortSuffix(clean).baseId);
  return index.get(bareLower) ?? index.get(canonical) ?? index.get(strippedCanonical);
}

function mergeCapability(
  spec: RawModelSpec,
  index: CapabilityIndex,
  preferredProvider?: string,
): RawModelSpec {
  const meta = lookupCapability(index, spec.id);
  if (!meta) return spec;
  const isCodex = (spec.provider ?? preferredProvider) === "openai-codex";
  const supportedEfforts =
    spec.supportedEfforts !== undefined ? spec.supportedEfforts : isCodex ? meta.supportedEfforts : undefined;
  const defaultEffort = spec.defaultEffort ?? (isCodex ? meta.defaultEffort : undefined);
  const contextWindow = spec.contextWindow ?? meta.contextWindow;
  const priority = spec.priority ?? (isCodex ? meta.priority : undefined);
  return {
    ...spec,
    ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(typeof contextWindow === "number" && contextWindow > 0 ? { contextWindow } : {}),
    ...(spec.isLegacy ?? meta.isLegacy ? { isLegacy: spec.isLegacy ?? meta.isLegacy } : {}),
    ...(priority !== undefined ? { priority } : {}),
  };
}

export function mergeModels(
  detected: Array<string | RawModelSpec>,
  source: DiscoveredModel["source"] = "detected",
  capIndex?: CapabilityIndex,
  preferredProvider?: string,
): DiscoveredModel[] {
  const seen = new Set<string>();
  const out: DiscoveredModel[] = [];

  for (const entry of detected) {
    const rawSpec: RawModelSpec = typeof entry === "string" ? { id: entry } : entry;
    const clean = rawSpec.id.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);

    const spec = capIndex ? mergeCapability({ ...rawSpec, id: clean }, capIndex, preferredProvider) : { ...rawSpec, id: clean };
    out.push({
      id: clean,
      ...(spec.label ? { label: spec.label } : {}),
      ...(spec.provider ? { provider: spec.provider } : {}),
      tier: classifyTier(clean),
      source,
      ...(spec.supportedEfforts !== undefined ? { supportedEfforts: spec.supportedEfforts } : {}),
      ...(spec.defaultEffort ? { defaultEffort: spec.defaultEffort } : {}),
      ...(typeof spec.contextWindow === "number" ? { contextWindow: spec.contextWindow } : {}),
      ...(spec.isLegacy ? { isLegacy: true } : {}),
      ...(typeof spec.priority === "number" ? { priority: spec.priority } : {}),
      ...(spec.effortLocked ? { effortLocked: true } : {}),
      ...(spec.effortVariants ? { effortVariants: spec.effortVariants } : {}),
    });
  }

  return out;
}

/**
 * Aggregates AGY effort-suffixed variant IDs (e.g. `gemini-4-hydrogen-high`) into
 * a single logical family model (`gemini-4-hydrogen`) when multiple variants exist,
 * while locking single-variant models (`gpt-oss-120b-medium`) and leaving fixed-policy
 * models (`gemini-pro-orchestrator-g1-pro`) with no effort selector.
 */
export function normalizeAgyModels(specs: RawModelSpec[]): RawModelSpec[] {
  const groups = new Map<string, Array<{ raw: RawModelSpec; effort?: ReasoningEffort }>>();
  const order: string[] = [];

  for (const spec of specs) {
    const { baseId, effort } = stripEffortSuffix(spec.id);
    const groupKey = effort ? baseId : spec.id;
    let bucket = groups.get(groupKey);
    if (!bucket) {
      bucket = [];
      groups.set(groupKey, bucket);
      order.push(groupKey);
    }
    bucket.push({ raw: spec, effort });
  }

  const out: RawModelSpec[] = [];
  for (const groupKey of order) {
    const entries = groups.get(groupKey)!;
    const effortEntries = entries.filter((e): e is { raw: RawModelSpec; effort: ReasoningEffort } => Boolean(e.effort));

    if (effortEntries.length >= 2) {
      const variants: Partial<Record<ReasoningEffort, string>> = {};
      for (const item of effortEntries) {
        if (!variants[item.effort]) variants[item.effort] = item.raw.id;
      }
      const supportedEfforts = sortEfforts(Object.keys(variants) as ReasoningEffort[]);
      const firstLabel = effortEntries[0]?.raw.label;
      const cleanLabel = firstLabel
        ? firstLabel.replace(/\s*\((minimal|low|medium|high|xhigh|max)\)\s*$/i, "").trim()
        : undefined;
      const defaultEffort: ReasoningEffort =
        (groupKey.includes("hydrogen") || groupKey.includes("opus")) && supportedEfforts.includes("high")
          ? "high"
          : supportedEfforts.includes("medium")
            ? "medium"
            : supportedEfforts[0]!;
      out.push({
        id: groupKey,
        ...(cleanLabel ? { label: cleanLabel } : {}),
        provider: "google-antigravity",
        supportedEfforts,
        defaultEffort,
        effortVariants: variants,
      });
    } else if (effortEntries.length === 1) {
      const only = effortEntries[0]!;
      out.push({
        ...only.raw,
        provider: "google-antigravity",
        supportedEfforts: [only.effort],
        defaultEffort: only.effort,
        effortLocked: true,
      });
    } else {
      const single = entries[0]!.raw;
      // Preserve explicit metadata from live CLI/ACP discovery; only lock fixed-policy models
      // (e.g. orchestrator) to empty efforts, and leave brand-new unknown models permissive
      // instead of locking out their reasoning-effort selector.
      const inferred =
        single.supportedEfforts !== undefined
          ? undefined
          : /orchestrator/i.test(single.id)
            ? { supportedEfforts: [] as ReasoningEffort[] }
            : inferVendorModelEffortSpec(single.id);
      const effectiveEfforts = single.supportedEfforts ?? inferred?.supportedEfforts;
      const effectiveDefault = single.defaultEffort ?? inferred?.defaultEffort;
      out.push({
        ...single,
        provider: "google-antigravity",
        ...(effectiveEfforts !== undefined ? { supportedEfforts: effectiveEfforts } : {}),
        ...(effectiveDefault !== undefined ? { defaultEffort: effectiveDefault } : {}),
      });
    }
  }
  return out;
}

export function enrichCodexIndex(index: CapabilityIndex, codexModels: RawModelSpec[]): void {
  for (const m of codexModels) {
    const meta: ModelCapabilityMeta = {
      ...(m.priority !== undefined ? { priority: m.priority } : {}),
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(m.isLegacy ? { isLegacy: true } : {}),
      ...(m.supportedEfforts ? { supportedEfforts: m.supportedEfforts } : {}),
      ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
    };
    index.set(m.id.trim().toLowerCase(), meta);
    index.set(canonicalModelKey(m.id), meta);
  }
}
