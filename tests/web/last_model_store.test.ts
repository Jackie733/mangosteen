import { describe, expect, test } from "bun:test";
import type { HarnessInfo, ModelTarget } from "../../src/hub/types.ts";
import {
  cycleReasoningEffort,
  formatEffortTriggerSuffix,
  getModelEffortCapability,
  resolveNextEffortForModelSwitch,
  resolveRememberedModelTarget,
} from "../../src/web/lib/models.ts";
import {
  createLastModelStore,
  LAST_MODEL_KEY_PREFIX,
  MODEL_EFFORT_KEY_PREFIX,
  normalizeLastModelTarget,
  normalizeModelEffortKey,
  normalizeRememberedModelEffort,
  REVIEWER_MODEL_KEY_PREFIX,
  SUMMARIZER_MODEL_KEY_PREFIX,
} from "../../src/web/stores/lastModelStore.ts";

class FakeStorage {
  private items = new Map<string, string>();

  get length(): number {
    return this.items.size;
  }

  key(index: number): string | null {
    return Array.from(this.items.keys())[index] ?? null;
  }

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }

  removeItem(key: string): void {
    this.items.delete(key);
  }
}

describe("lastModelStore", () => {
  test("remembers targets per project and restores them from storage", () => {
    const storage = new FakeStorage();
    const store = createLastModelStore(storage);
    store.getState().rememberModel("proj-a", { harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" });
    store.getState().rememberModel("proj-b", { harness: "codex", model: "gpt-6.2-sol" });

    const expected: Record<string, ModelTarget> = {
      "proj-a": { harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" },
      "proj-b": { harness: "codex", model: "gpt-6.2-sol" },
    };
    expect(store.getState().targetsByProject).toEqual(expected);
    expect(JSON.parse(storage.getItem(`${LAST_MODEL_KEY_PREFIX}proj-a`)!)).toEqual(expected["proj-a"]);

    const restored = createLastModelStore(storage);
    expect(restored.getState().targetsByProject).toEqual(expected);
  });

  test("overwrites the same project without touching others", () => {
    const storage = new FakeStorage();
    const store = createLastModelStore(storage);
    store.getState().rememberModel("proj-a", { harness: "codex", model: "gpt-6.2-sol" });
    store.getState().rememberModel("proj-b", { harness: "codex", model: "gpt-6.2-sol" });
    store.getState().rememberModel("proj-a", { harness: "agy", model: "gemini-4-neon", reasoningEffort: "max" });

    expect(store.getState().targetsByProject["proj-a"]).toEqual({
      harness: "agy",
      model: "gemini-4-neon",
      reasoningEffort: "max",
    });
    expect(store.getState().targetsByProject["proj-b"]).toEqual({ harness: "codex", model: "gpt-6.2-sol" });
  });

  test("ignores malformed stored entries", () => {
    const storage = new FakeStorage();
    storage.setItem(`${LAST_MODEL_KEY_PREFIX}bad-json`, "{not json");
    storage.setItem(`${LAST_MODEL_KEY_PREFIX}bad-harness`, JSON.stringify({ harness: "nope", model: "x" }));
    storage.setItem(`${LAST_MODEL_KEY_PREFIX}empty-model`, JSON.stringify({ harness: "agy", model: "  " }));
    storage.setItem(
      `${LAST_MODEL_KEY_PREFIX}bad-effort`,
      JSON.stringify({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "insane" }),
    );
    storage.setItem(
      `${LAST_MODEL_KEY_PREFIX}good`,
      JSON.stringify({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" }),
    );

    const store = createLastModelStore(storage);
    expect(store.getState().targetsByProject).toEqual({
      good: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" },
    });
  });

  test("normalizes and drops invalid targets before persisting", () => {
    const storage = new FakeStorage();
    const store = createLastModelStore(storage);
    store.getState().rememberModel("p", { harness: "nope" as never, model: "x" });
    expect(store.getState().targetsByProject).toEqual({});
    expect(storage.length).toBe(0);

    expect(normalizeLastModelTarget({ harness: "agy", model: " gemini-4-neon " })).toEqual({
      harness: "agy",
      model: "gemini-4-neon",
    });
    expect(normalizeLastModelTarget({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "insane" })).toBeNull();
    expect(normalizeLastModelTarget("junk")).toBeNull();
  });

  test("remembers reviewer and summarizer targets independently per project", () => {
    const storage = new FakeStorage();
    const store = createLastModelStore(storage);
    store.getState().rememberModel("proj-a", { harness: "codex", model: "gpt-6.2-sol" });
    store.getState().rememberReviewerModel("proj-a", { harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" });
    store.getState().rememberSummarizerModel("proj-a", { harness: "codex", model: "gpt-6.1-terra", reasoningEffort: "low" });

    expect(JSON.parse(storage.getItem(`${REVIEWER_MODEL_KEY_PREFIX}proj-a`)!)).toEqual({
      harness: "agy",
      model: "gemini-4-neon",
      reasoningEffort: "high",
    });
    expect(JSON.parse(storage.getItem(`${SUMMARIZER_MODEL_KEY_PREFIX}proj-a`)!)).toEqual({
      harness: "codex",
      model: "gpt-6.1-terra",
      reasoningEffort: "low",
    });

    const restored = createLastModelStore(storage);
    expect(restored.getState().targetsByProject["proj-a"]).toEqual({ harness: "codex", model: "gpt-6.2-sol" });
    expect(restored.getState().reviewerTargetsByProject["proj-a"]).toEqual({
      harness: "agy",
      model: "gemini-4-neon",
      reasoningEffort: "high",
    });
    expect(restored.getState().summarizerTargetsByProject["proj-a"]).toEqual({
      harness: "codex",
      model: "gpt-6.1-terra",
      reasoningEffort: "low",
    });
  });

  test("remembers explicit effort and default preference per model key", () => {
    const storage = new FakeStorage();
    const store = createLastModelStore(storage);
    store.getState().rememberModelEffort("agy::gemini-4-neon", "xhigh");
    store.getState().rememberModelEffort("codex::gpt-6.2-sol", undefined);
    store.getState().rememberModelEffort("invalid-key", "high");
    store.getState().rememberModelEffort("agy::gemini-4-neon", "insane" as never);

    expect(storage.getItem(`${MODEL_EFFORT_KEY_PREFIX}agy::gemini-4-neon`)).toBe("xhigh");
    expect(storage.getItem(`${MODEL_EFFORT_KEY_PREFIX}codex::gpt-6.2-sol`)).toBe("default");
    expect(store.getState().effortByModelKey).toEqual({
      "agy::gemini-4-neon": "xhigh",
      "codex::gpt-6.2-sol": "default",
    });

    storage.setItem(`${MODEL_EFFORT_KEY_PREFIX}bad::model`, "high");
    storage.setItem(`${MODEL_EFFORT_KEY_PREFIX}codex::bad-effort`, "bogus");
    const restored = createLastModelStore(storage);
    expect(restored.getState().effortByModelKey).toEqual({
      "agy::gemini-4-neon": "xhigh",
      "codex::gpt-6.2-sol": "default",
    });

    expect(normalizeModelEffortKey(" agy::gemini-4-neon ")).toBe("agy::gemini-4-neon");
    expect(normalizeModelEffortKey("unknown::m")).toBeNull();
    expect(normalizeRememberedModelEffort("default")).toBe("default");
    expect(normalizeRememberedModelEffort("xhigh")).toBe("xhigh");
    expect(normalizeRememberedModelEffort("insane")).toBeNull();
  });
});

describe("unified model + effort helpers", () => {
  const harnesses: HarnessInfo[] = [
    {
      id: "agy",
      label: "AGY",
      subscription: "none",
      installed: true,
      executable: "agy",
      defaultModel: "gemini-4-neon",
      detectedAt: 0,
      models: [
        {
          id: "gemini-4-hydrogen",
          tier: "sota",
          source: "detected",
          supportedEfforts: ["low", "high"],
          defaultEffort: "high",
        },
        {
          id: "gpt-oss-120b-medium",
          tier: "balanced",
          source: "detected",
          supportedEfforts: ["medium"],
          defaultEffort: "medium",
          effortLocked: true,
        },
        {
          id: "locked-plain",
          tier: "balanced",
          source: "detected",
          supportedEfforts: ["high"],
          defaultEffort: "high",
          effortLocked: true,
        },
        {
          id: "fixed-orchestrator",
          tier: "sota",
          source: "detected",
          supportedEfforts: [],
        },
      ],
    },
    {
      id: "codex",
      label: "Codex",
      subscription: "none",
      installed: true,
      executable: "codex",
      defaultModel: "gpt-6.2-sol",
      detectedAt: 0,
      models: [
        {
          id: "gpt-6.2-sol",
          tier: "sota",
          source: "detected",
          supportedEfforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: "medium",
        },
      ],
    },
  ];

  test("resolveNextEffortForModelSwitch prioritizes per-model memory, then clamps current effort", () => {
    // Explicit remembered effort wins over current effort.
    expect(
      resolveNextEffortForModelSwitch({
        harnesses,
        harnessId: "codex",
        modelId: "gpt-6.2-sol",
        currentEffort: "low",
        rememberedModelEffort: "xhigh",
      }),
    ).toBe("xhigh");

    // Explicit remembered "default" clears inherited effort.
    expect(
      resolveNextEffortForModelSwitch({
        harnesses,
        harnessId: "codex",
        modelId: "gpt-6.2-sol",
        currentEffort: "xhigh",
        rememberedModelEffort: "default",
      }),
    ).toBeUndefined();

    // Without memory, clamps unsupported effort to nearest valid effort.
    expect(
      resolveNextEffortForModelSwitch({
        harnesses,
        harnessId: "agy",
        modelId: "gemini-4-hydrogen",
        currentEffort: "xhigh",
      }),
    ).toBe("high");

    // Locked or unsupported models drop effort override.
    expect(
      resolveNextEffortForModelSwitch({
        harnesses,
        harnessId: "agy",
        modelId: "gpt-oss-120b-medium",
        currentEffort: "high",
        rememberedModelEffort: "high",
      }),
    ).toBeUndefined();
    expect(
      resolveNextEffortForModelSwitch({
        harnesses,
        harnessId: "agy",
        modelId: "fixed-orchestrator",
        currentEffort: "high",
      }),
    ).toBeUndefined();
  });

  test("formatEffortTriggerSuffix handles configurable, locked, and unsupported modes", () => {
    const configCap = getModelEffortCapability(harnesses, "codex", "gpt-6.2-sol");
    expect(formatEffortTriggerSuffix(configCap, undefined, "gpt-6.2-sol")).toEqual({
      text: "默认",
      explicit: false,
    });
    expect(formatEffortTriggerSuffix(configCap, "xhigh", "gpt-6.2-sol")).toEqual({
      text: "极高",
      explicit: true,
    });

    const lockedSuffixed = getModelEffortCapability(harnesses, "agy", "gpt-oss-120b-medium");
    expect(formatEffortTriggerSuffix(lockedSuffixed, undefined, "gpt-oss-120b-medium")).toBeNull();

    const lockedPlain = getModelEffortCapability(harnesses, "agy", "locked-plain");
    expect(formatEffortTriggerSuffix(lockedPlain, undefined, "locked-plain")).toEqual({
      text: "高",
      explicit: false,
    });

    const unsupported = getModelEffortCapability(harnesses, "agy", "fixed-orchestrator");
    expect(formatEffortTriggerSuffix(unsupported, undefined, "fixed-orchestrator")).toBeNull();
  });

  test("cycleReasoningEffort walks default -> supported efforts -> default", () => {
    const cap = getModelEffortCapability(harnesses, "agy", "gemini-4-hydrogen");
    expect(cycleReasoningEffort(undefined, cap)).toBe("low");
    expect(cycleReasoningEffort("low", cap)).toBe("high");
    expect(cycleReasoningEffort("high", cap)).toBeUndefined();

    const locked = getModelEffortCapability(harnesses, "agy", "gpt-oss-120b-medium");
    expect(cycleReasoningEffort(undefined, locked)).toBeUndefined();
  });
});

describe("resolveRememberedModelTarget", () => {
  const harnesses: HarnessInfo[] = [
    {
      id: "agy",
      label: "AGY",
      subscription: "none",
      installed: true,
      executable: "agy",
      defaultModel: "gemini-4-neon",
      detectedAt: 0,
      models: [
        {
          id: "gemini-4-hydrogen",
          tier: "sota",
          source: "detected",
          effortVariants: { low: "gemini-4-hydrogen-low", high: "gemini-4-hydrogen-high" },
          defaultEffort: "high",
        },
        { id: "gemini-4-neon", tier: "sota", source: "detected" },
      ],
    },
    {
      id: "codex",
      label: "Codex",
      subscription: "none",
      installed: false,
      executable: null,
      defaultModel: null,
      detectedAt: 0,
      models: [{ id: "gpt-6.2-sol", tier: "sota", source: "detected" }],
    },
  ];

  test("trusts local memory before harness discovery finishes", () => {
    expect(resolveRememberedModelTarget([], { harness: "agy", model: "gemini-4-neon" })).toEqual({
      harness: "agy",
      model: "gemini-4-neon",
    });
    expect(resolveRememberedModelTarget([], null)).toBeNull();
  });

  test("normalizes effort variant ids back to the family model", () => {
    expect(resolveRememberedModelTarget(harnesses, { harness: "agy", model: "gemini-4-hydrogen-low" })).toEqual({
      harness: "agy",
      model: "gemini-4-hydrogen",
      reasoningEffort: "low",
    });
  });

  test("clamps stale depths to the supported range", () => {
    expect(
      resolveRememberedModelTarget(harnesses, {
        harness: "agy",
        model: "gemini-4-hydrogen",
        reasoningEffort: "max",
      }),
    ).toEqual({ harness: "agy", model: "gemini-4-hydrogen", reasoningEffort: "high" });
  });

  test("keeps the explicit target when the catalog omits its model or harness", () => {
    for (const target of [
      { harness: "codex", model: "gpt-6.2-sol" },
      { harness: "agy", model: "new-model" },
      { harness: "acp", model: "custom-agent/model" },
    ] as const) {
      expect(resolveRememberedModelTarget(harnesses, target)).toEqual(target);
    }
  });
});
