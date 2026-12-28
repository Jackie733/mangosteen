import type { HarnessInfo } from "../src/hub/types.ts";

/** A discovered default model for tests that dispatch without a Composer selection. */
export function mockCodexHarness(): HarnessInfo {
  return {
    id: "codex", label: "Codex", installed: true, executable: "codex", subscription: "test",
    billingMode: "subscription",
    detectedAt: Date.now(), defaultModel: "gpt",
    models: [{ id: "gpt", label: "GPT", tier: "balanced", source: "detected" }],
  };
}
