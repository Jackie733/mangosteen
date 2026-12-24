import { describe, expect, test } from "bun:test";
import { resolveModelVendor, type ModelVendorId } from "../../src/web/lib/modelVendor.ts";

interface VendorCase {
  name: string;
  harnessId?: string;
  modelId: string;
  provider?: string;
  expected: ModelVendorId;
}

const CASES: VendorCase[] = [
  // Bare model names win over misleading providers.
  { name: "codex models", harnessId: "codex", modelId: "gpt-6.2-sol", provider: "openai-codex", expected: "openai" },
  { name: "gpt-oss", harnessId: "agy", modelId: "gpt-oss-120b-medium", provider: "google-antigravity", expected: "openai" },
  { name: "claude on agy", harnessId: "agy", modelId: "claude-opus-5-5", provider: "google-antigravity", expected: "anthropic" },
  { name: "gemini on agy", harnessId: "agy", modelId: "gemini-4-hydrogen", provider: "google-antigravity", expected: "google" },
  { name: "gemma", modelId: "gemma-4-27b", expected: "google" },
  { name: "gemma3 tag", harnessId: "acp", modelId: "gemma3:12b", provider: "ollama-cloud", expected: "google" },
  { name: "orchestrator", harnessId: "agy", modelId: "gemini-pro-orchestrator-g1-pro", provider: "google-antigravity", expected: "google" },
  { name: "o3", harnessId: "codex", modelId: "o3-mini", expected: "openai" },
  { name: "codex review alias", harnessId: "codex", modelId: "codex-auto-review", provider: "openai-codex", expected: "openai" },

  // Bare model names without provider fields.
  { name: "qwen without provider", modelId: "Qwen4-Max", expected: "qwen" },
  { name: "deepseek without provider", modelId: "DeepSeek-V4-Pro", expected: "deepseek" },
  { name: "glm without provider", modelId: "GLM-5.3", expected: "zhipu" },
  { name: "kimi without provider", modelId: "Kimi-K3.1-Pro", expected: "moonshot" },
  { name: "step without provider", modelId: "Step-5-Preview", expected: "stepfun" },
  { name: "minimax without provider", modelId: "MiniMax-M3.1-Flash", expected: "minimax" },

  // Aggregator-prefixed ids without a separate provider field.
  { name: "prefixed deepseek", modelId: "openrouter/deepseek-v4.1-flash-free", expected: "deepseek" },
  { name: "prefixed nemotron", modelId: "openrouter/nemotron-3.5-super-vl-free", expected: "nvidia" },
  { name: "prefixed mimo", modelId: "openrouter/mimo-v2.6-flash-free", expected: "xiaomi" },
  { name: "prefixed longcat", modelId: "openrouter/longcat-2.5-free", expected: "meituan" },
  { name: "prefixed minimax", modelId: "openrouter/minimax-m3.1-flash-free", expected: "minimax" },
  { name: "prefixed glm", modelId: "openrouter/glm-5.3-flash-free", expected: "zhipu" },
  { name: "openrouter auto", modelId: "openrouter/auto", expected: "openrouter" },
  { name: "openrouter free", modelId: "openrouter/free", expected: "openrouter" },
  {
    name: "openrouter nested unknown",
    modelId: "openrouter/some-org/future-model",
    expected: "openrouter",
  },
  {
    name: "openrouter nested claude",
    modelId: "openrouter/anthropic/claude-opus-5-5",
    expected: "anthropic",
  },

  // Custom ACP agents expose provider/model ids, where the provider may be an aggregator.
  { name: "acp anthropic", harnessId: "acp", modelId: "anthropic/claude-sonnet-4", expected: "anthropic" },
  { name: "acp openai", harnessId: "acp", modelId: "openai-codex/gpt-6.2-sol", expected: "openai" },
  { name: "acp google", harnessId: "acp", modelId: "google/gemini-4-hydrogen", expected: "google" },
  { name: "acp zai", harnessId: "acp", modelId: "zai/glm-5.3", expected: "zhipu" },
  { name: "acp qwen", harnessId: "acp", modelId: "alibaba/Qwen4-Max", expected: "qwen" },
  { name: "acp openrouter claude", harnessId: "acp", modelId: "openrouter/anthropic/claude-opus-5-5", provider: "openrouter", expected: "anthropic" },
  { name: "acp openrouter auto", harnessId: "acp", modelId: "openrouter/auto", provider: "openrouter", expected: "openrouter" },
  { name: "acp unknown", harnessId: "acp", modelId: "some-provider/unknown-xyz", expected: "generic" },

  // Provider-only fallbacks.
  { name: "antigravity unknown", harnessId: "agy", modelId: "future-model", provider: "google-antigravity", expected: "antigravity" },
  { name: "openrouter unknown", harnessId: "acp", modelId: "some-org/future-model", provider: "openrouter", expected: "openrouter" },
  { name: "xiaomi provider", modelId: "future-mimo", provider: "xiaomi", expected: "xiaomi" },
  { name: "hunyuan bare", modelId: "hunyuan-t1", expected: "tencent" },
  { name: "llama bare", modelId: "llama-4-scout", expected: "meta" },
  { name: "grok bare", modelId: "grok-4", expected: "xai" },
  { name: "mistral bare", modelId: "mistral-large-3", expected: "mistral" },
  { name: "ministral bare", modelId: "ministral-8b-latest", expected: "mistral" },
  { name: "codestral bare", modelId: "codestral-2508", expected: "mistral" },
  { name: "command bare", modelId: "command-r-plus", expected: "cohere" },

  // Dot-prefixed provider names appear in Bedrock-style catalogs.
  {
    name: "bedrock anthropic",
    harnessId: "acp",
    modelId: "anthropic.claude-3-5-sonnet-20241022-v1:0",
    provider: "amazon-bedrock",
    expected: "anthropic",
  },
  {
    name: "bedrock regional anthropic",
    harnessId: "acp",
    modelId: "apac.anthropic.claude-sonnet-4-20250514-v1:0",
    provider: "amazon-bedrock",
    expected: "anthropic",
  },
  {
    name: "bedrock meta",
    harnessId: "acp",
    modelId: "meta.llama-4-scout-17b-16e-instruct",
    provider: "amazon-bedrock",
    expected: "meta",
  },
  {
    name: "bedrock cohere",
    harnessId: "acp",
    modelId: "cohere.command-r-plus-v1:0",
    provider: "amazon-bedrock",
    expected: "cohere",
  },
  {
    name: "bedrock nova stays generic",
    harnessId: "acp",
    modelId: "apac.amazon.nova-pro-v1:0",
    provider: "amazon-bedrock",
    expected: "generic",
  },
  { name: "cerebras zai-glm", harnessId: "acp", modelId: "zai-glm-4.6", provider: "cerebras", expected: "zhipu" },
  { name: "codelama", harnessId: "acp", modelId: "codellama-7b-instruct", provider: "kilo", expected: "meta" },

  // Provider-name variants seen in local model catalogs.
  { name: "qwen portal", harnessId: "acp", modelId: "coder-model", provider: "qwen-portal", expected: "qwen" },
  { name: "xiaomi token plan", harnessId: "acp", modelId: "future-model", provider: "xiaomi-token-plan-cn", expected: "xiaomi" },
  { name: "minimax code cn", harnessId: "acp", modelId: "future-model", provider: "minimax-code-cn", expected: "minimax" },
  { name: "moonshotai provider", harnessId: "acp", modelId: "future-model", provider: "moonshotai", expected: "moonshot" },
  { name: "zai-org provider", harnessId: "acp", modelId: "future-model", provider: "zai-org", expected: "zhipu" },

  // Harness fallbacks and total fallback.
  { name: "codex fallback", harnessId: "codex", modelId: "mystery", expected: "openai" },
  { name: "agy fallback", harnessId: "agy", modelId: "mystery", expected: "google" },
  { name: "acp fallback", harnessId: "acp", modelId: "mystery", expected: "generic" },
  { name: "empty model id", modelId: "   ", expected: "generic" },
];

describe("resolveModelVendor", () => {
  for (const item of CASES) {
    test(item.name, () => {
      expect(
        resolveModelVendor({
          harnessId: item.harnessId,
          modelId: item.modelId,
          provider: item.provider,
        }),
      ).toBe(item.expected);
    });
  }

  test("does not guess a vendor from an unrelated bare substring", () => {
    expect(resolveModelVendor({ harnessId: "acp", modelId: "acme/not-glm-model", provider: "acme" })).toBe("generic");
    expect(resolveModelVendor({ harnessId: "acp", modelId: "acme/unknown-mistral", provider: "acme" })).toBe("generic");
  });
});
