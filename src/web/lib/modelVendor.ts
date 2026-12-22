/**
 * Resolve which vendor a catalog model belongs to.
 *
 * Harness discovery data is inconsistent: `agy` reports every model under
 * `google-antigravity`, while multi-provider catalogs (such as `omp` or custom
 * ACP agents) may expose `provider/model` ids without a separate provider field.
 * Bare model names are therefore the primary signal, followed by provider aliases
 * (the explicit field, then the id prefix), and finally the harness as fallback.
 */
export type ModelVendorId =
  | "openai"
  | "anthropic"
  | "google"
  | "qwen"
  | "deepseek"
  | "zhipu"
  | "moonshot"
  | "minimax"
  | "stepfun"
  | "xiaomi"
  | "nvidia"
  | "meituan"
  | "tencent"
  | "meta"
  | "xai"
  | "mistral"
  | "cohere"
  | "antigravity"
  | "openrouter"
  | "generic";

export interface ModelVendorInput {
  harnessId?: string;
  modelId: string;
  provider?: string;
}

export const MODEL_VENDOR_LABELS: Record<ModelVendorId, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  qwen: "Qwen",
  deepseek: "DeepSeek",
  zhipu: "Z.ai / 智谱",
  moonshot: "Moonshot / Kimi",
  minimax: "MiniMax",
  stepfun: "StepFun",
  xiaomi: "Xiaomi MiMo",
  nvidia: "NVIDIA",
  meituan: "Meituan LongCat",
  tencent: "Tencent Hunyuan",
  meta: "Meta",
  xai: "xAI",
  mistral: "Mistral",
  cohere: "Cohere",
  antigravity: "Antigravity",
  openrouter: "OpenRouter",
  generic: "模型",
};

const BARE_NAME_RULES: ReadonlyArray<{ vendor: ModelVendorId; pattern: RegExp }> = [
  { vendor: "openai", pattern: /^(?:gpt|chatgpt|codex|o[134])(?:[-_.]|$)/ },
  { vendor: "anthropic", pattern: /^claude(?:[-_.]|$)/ },
  { vendor: "google", pattern: /^(?:gemini|gemma)(?:[-_.]|$|\d)/ },
  { vendor: "qwen", pattern: /^qwen/ },
  { vendor: "deepseek", pattern: /^deepseek(?:[-_.]|$)/ },
  { vendor: "zhipu", pattern: /^(?:glm|chatglm|zai-glm|zhipu-glm)(?:[-_.]|$)/ },
  { vendor: "moonshot", pattern: /^(?:kimi|moonshot)(?:[-_.]|$)/ },
  { vendor: "minimax", pattern: /^minimax(?:[-_.]|$)/ },
  { vendor: "stepfun", pattern: /^step(?:[-_.]|$)/ },
  { vendor: "xiaomi", pattern: /^mimo(?:[-_.]|$)/ },
  { vendor: "nvidia", pattern: /^nemotron(?:[-_.]|$)/ },
  { vendor: "meituan", pattern: /^longcat(?:[-_.]|$)/ },
  { vendor: "tencent", pattern: /^hunyuan(?:[-_.]|$)/ },
  { vendor: "meta", pattern: /^(?:llama|codellama)(?:[-_.]|$|\d)/ },
  { vendor: "xai", pattern: /^grok(?:[-_.]|$)/ },
  { vendor: "mistral", pattern: /^(?:mistral|codestral|devstral|magistral|ministral|leanstral)(?:[-_.]|$)/ },
  { vendor: "cohere", pattern: /^command(?:[-_.]|$)/ },
];

const PROVIDER_ALIASES: Record<string, ModelVendorId> = {
  openai: "openai",
  "openai-codex": "openai",
  anthropic: "anthropic",
  claude: "anthropic",
  google: "google",
  "google-vertex": "google",
  "google-ai": "google",
  "google-cloud": "google",
  vertex: "google",
  "vertex-ai": "google",
  qwen: "qwen",
  alibaba: "qwen",
  "alibaba-coding-plan": "qwen",
  dashscope: "qwen",
  aliyun: "qwen",
  deepseek: "deepseek",
  zai: "zhipu",
  zhipu: "zhipu",
  "z-ai": "zhipu",
  bigmodel: "zhipu",
  glm: "zhipu",
  moonshot: "moonshot",
  "moonshot-ai": "moonshot",
  kimi: "moonshot",
  minimax: "minimax",
  "minimax-cn": "minimax",
  stepfun: "stepfun",
  step: "stepfun",
  xiaomi: "xiaomi",
  "xiaomi-mimo": "xiaomi",
  mimo: "xiaomi",
  nvidia: "nvidia",
  "nvidia-nim": "nvidia",
  meituan: "meituan",
  longcat: "meituan",
  tencent: "tencent",
  hunyuan: "tencent",
  meta: "meta",
  llama: "meta",
  xai: "xai",
  "x-ai": "xai",
  grok: "xai",
  mistral: "mistral",
  "mistral-ai": "mistral",
  cohere: "cohere",
  antigravity: "antigravity",
  "google-antigravity": "antigravity",
  openrouter: "openrouter",
};

const HARNESS_FALLBACKS: Record<string, ModelVendorId> = {
  codex: "openai",
  agy: "google",
};

const PROVIDER_PREFIX_ALIASES: ReadonlyArray<[prefix: string, vendor: ModelVendorId]> = [
  ["minimax", "minimax"],
  ["xiaomi", "xiaomi"],
  ["moonshot", "moonshot"],
  ["deepseek", "deepseek"],
  ["mistral", "mistral"],
  ["meta-llama", "meta"],
  ["zai-org", "zhipu"],
  ["zhipu", "zhipu"],
  ["openrouter", "openrouter"],
  ["anthropic", "anthropic"],
  ["cohere", "cohere"],
  ["nvidia", "nvidia"],
  ["stepfun", "stepfun"],
  ["meituan", "meituan"],
  ["tencent", "tencent"],
  ["google-", "google"],
  ["alibaba", "qwen"],
  ["qwen", "qwen"],
];

/**
 * Returns the model's tail after aggregator prefixes, plus progressively
 * shorter suffixes split on dots. This lets Bedrock ids such as
 * `apac.anthropic.claude-…` fall through to the `claude` rule while keeping
 * every match anchored to the start of a candidate.
 */
function bareModelCandidates(modelId: string): string[] {
  const normalized = modelId.trim().toLowerCase();
  const slash = normalized.lastIndexOf("/");
  const tail = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  if (!tail) return [];
  const parts = tail.split(".");
  return Array.from(
    new Set(parts.map((_, index) => parts.slice(index).join(".")).filter(Boolean)),
  );
}

function normalizeProvider(provider: string): string {
  return provider.trim().toLowerCase().split(":")[0] ?? "";
}

/**
 * Aggregator catalogs expose ids such as `openrouter/auto` without a separate
 * provider field. Use the leading path segment as a provider signal once the
 * bare model name has failed to identify a vendor.
 */
function modelIdProviderPrefix(modelId: string): string | undefined {
  const normalized = modelId.trim().toLowerCase();
  const slash = normalized.indexOf("/");
  if (slash <= 0) return undefined;
  return normalized.slice(0, slash);
}

function resolveProviderVendor(provider: string): ModelVendorId | undefined {
  const normalized = normalizeProvider(provider);
  const exact = PROVIDER_ALIASES[normalized];
  if (exact) return exact;
  for (const [prefix, vendor] of PROVIDER_PREFIX_ALIASES) {
    if (normalized.startsWith(prefix)) return vendor;
  }
  return undefined;
}

export function resolveModelVendor(input: ModelVendorInput): ModelVendorId {
  const candidates = bareModelCandidates(input.modelId);
  if (candidates.length === 0) return "generic";
  const bare = candidates[0]!;

  for (const candidate of candidates) {
    for (const rule of BARE_NAME_RULES) {
      if (rule.pattern.test(candidate)) return rule.vendor;
    }
  }

  if (input.provider) {
    const vendor = resolveProviderVendor(input.provider);
    if (vendor) return vendor;
  }

  // Some multi-provider catalogs carry the provider as a path prefix and omit the field itself.
  const prefix = modelIdProviderPrefix(input.modelId);
  if (prefix) {
    const vendor = resolveProviderVendor(prefix);
    if (vendor) return vendor;
  }

  if (input.harnessId) {
    const fallback = HARNESS_FALLBACKS[input.harnessId];
    if (fallback) return fallback;
  }

  return "generic";
}
