import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentRunRecord } from "../../src/core/types.ts";
import { HarnessCatalog } from "../../src/hub/harness_catalog.ts";
import {
  areModelVisibilityConfigsEqual,
  collectHarnessSubProviders,
  countVisibleModels,
  getModelVisibilityStatus,
  getVisibleModelsForHarness,
  isModelVisible,
  normalizeModelVisibilityConfig,
  pickDefaultVisibleModel,
  resolveModelSubProvider,
} from "../../src/hub/model_visibility.ts";
import { readHubConfig, updateHubPreferences } from "../../src/hub/registry.ts";
import { resolveConversationTarget } from "../../src/hub/routing.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../../src/hub/types.ts";
import {
  collectModelOptions,
  collectRoutingModelOptions,
  resolveRememberedModelTarget,
} from "../../src/web/lib/models.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

afterEach(() => {
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_HARNESSES: HarnessInfo[] = [
  {
    id: "codex",
    label: "Codex CLI",
    subscription: "ChatGPT Plus",
    installed: true,
    executable: "/usr/local/bin/codex",
    defaultModel: "gpt-6.2-sol",
    detectedAt: 1,
    models: [
      { id: "gpt-6.2-sol", provider: "openai-codex", tier: "sota", source: "detected" },
      { id: "gpt-6.1-terra", provider: "openai-codex", tier: "balanced", source: "detected", isLegacy: true },
    ],
  },
  {
    id: "agy",
    label: "Antigravity (agy)",
    subscription: "Google AI Pro",
    installed: true,
    executable: "/usr/local/bin/agy",
    defaultModel: "gemini-4-argon",
    detectedAt: 1,
    models: [
      { id: "gemini-4-argon", provider: "google-antigravity", tier: "sota", source: "detected" },
      { id: "claude-opus-5-5", provider: "google-antigravity", tier: "sota", source: "detected" },
    ],
  },
  {
    id: "omp",
    label: "oh-my-pi (omp)",
    subscription: "OMP Multi-Provider",
    installed: true,
    executable: "/usr/local/bin/omp",
    defaultModel: "openai-codex/gpt-6.2-sol",
    detectedAt: 1,
    models: [
      { id: "openai-codex/gpt-6.2-sol", provider: "openai-codex", tier: "sota", source: "detected" },
      { id: "anthropic/claude-opus-5-5", provider: "anthropic", tier: "sota", source: "detected" },
      { id: "qoder-cn/Qwen4-Max", provider: "qoder-cn", tier: "sota", source: "detected" },
    ],
  },
  {
    id: "opencode",
    label: "OpenCode",
    subscription: "OpenCode Go / Free",
    installed: true,
    executable: "/usr/local/bin/opencode",
    defaultModel: "opencode/beam-free",
    detectedAt: 1,
    models: [
      { id: "opencode/beam-free", tier: "fast", source: "detected" },
      { id: "openrouter/auto", tier: "balanced", source: "detected" },
    ],
  },
];

describe("model visibility helpers", () => {
  test("normalizes rules, strips default no-op entries, and keeps explicit empty allowlist", () => {
    expect(normalizeModelVisibilityConfig({})).toBeUndefined();
    expect(
      normalizeModelVisibilityConfig({
        harnesses: {
          codex: { disabled: false, mode: "all", allowedModels: ["ignored"] },
          unknown: { disabled: true },
        },
      }),
    ).toBeUndefined();

    const normalized = normalizeModelVisibilityConfig({
      harnesses: {
        codex: { mode: "allowlist", allowedModels: [] },
        omp: { disabledProviders: ["qoder-cn", " qoder-cn ", ""], mode: "allowlist", allowedModels: ["anthropic/claude-opus-5-5"] },
        agy: { disabled: true },
      },
    });
    expect(normalized).toEqual({
      harnesses: {
        codex: { mode: "allowlist", allowedModels: [] },
        agy: { disabled: true },
        omp: {
          disabledProviders: ["qoder-cn"],
          mode: "allowlist",
          allowedModels: ["anthropic/claude-opus-5-5"],
        },
      },
    });

    expect(
      areModelVisibilityConfigsEqual(
        { harnesses: { omp: { mode: "allowlist", allowedModels: ["b", "a"] } } },
        { harnesses: { omp: { mode: "allowlist", allowedModels: ["a", "b"] } } },
      ),
    ).toBe(true);
  });

  test("resolves sub-providers from explicit provider field and opencode prefix", () => {
    expect(resolveModelSubProvider({ id: "openai-codex/gpt-6.2-sol", provider: "openai-codex:oauth" })).toBe("openai-codex");
    expect(resolveModelSubProvider({ id: "openrouter/auto" })).toBe("openrouter");
    expect(resolveModelSubProvider({ id: "Qwen4-Max" })).toBeUndefined();
    expect(collectHarnessSubProviders(SAMPLE_HARNESSES[2]!)).toEqual(["openai-codex", "anthropic", "qoder-cn"]);
    expect(collectHarnessSubProviders(SAMPLE_HARNESSES[3]!)).toEqual(["opencode", "openrouter"]);
  });

  test("filters models by harness toggle, sub-provider toggle, and allowlist", () => {
    const visibility: HubModelVisibilityConfig = {
      harnesses: {
        codex: { mode: "allowlist", allowedModels: ["gpt-6.2-sol"] },
        agy: { disabled: true },
        omp: { disabledProviders: ["qoder-cn"] },
        opencode: { disabledProviders: ["openrouter"] },
      },
    };

    expect(getModelVisibilityStatus(visibility, "agy", { id: "gemini-4-argon" })).toBe("harness_disabled");
    expect(getModelVisibilityStatus(visibility, "omp", { id: "qoder-cn/Qwen4-Max", provider: "qoder-cn" })).toBe(
      "provider_disabled",
    );
    expect(getModelVisibilityStatus(visibility, "codex", { id: "gpt-6.1-terra" })).toBe("model_hidden");
    expect(isModelVisible(visibility, "codex", { id: "gpt-6.2-sol" })).toBe(true);

    expect(getVisibleModelsForHarness(SAMPLE_HARNESSES[0]!, visibility).map((m) => m.id)).toEqual(["gpt-6.2-sol"]);
    expect(getVisibleModelsForHarness(SAMPLE_HARNESSES[1]!, visibility)).toEqual([]);
    expect(getVisibleModelsForHarness(SAMPLE_HARNESSES[2]!, visibility).map((m) => m.id)).toEqual([
      "openai-codex/gpt-6.2-sol",
      "anthropic/claude-opus-5-5",
    ]);
    expect(getVisibleModelsForHarness(SAMPLE_HARNESSES[3]!, visibility).map((m) => m.id)).toEqual(["opencode/beam-free"]);
    expect(countVisibleModels(SAMPLE_HARNESSES, visibility, { installedOnly: true })).toEqual({ visible: 4, total: 9 });
  });

  test("routing and remembered targets skip disabled/hidden defaults while preserving historical runs", () => {
    const visibility: HubModelVisibilityConfig = {
      harnesses: {
        codex: { disabled: true },
        agy: { mode: "allowlist", allowedModels: ["claude-opus-5-5"] },
      },
    };

    // New task skips disabled codex and hidden agy default (gemini-4-argon), picks first visible agy model.
    expect(pickDefaultVisibleModel(SAMPLE_HARNESSES[1]!, visibility)).toBe("claude-opus-5-5");
    expect(resolveConversationTarget(SAMPLE_HARNESSES, [], visibility)).toEqual({
      harness: "agy",
      model: "claude-opus-5-5",
    });

    // Remembered target on disabled harness or hidden model returns null so UI falls back cleanly.
    expect(
      resolveRememberedModelTarget(SAMPLE_HARNESSES, { harness: "codex", model: "gpt-6.2-sol" }, visibility),
    ).toBeNull();
    expect(
      resolveRememberedModelTarget(SAMPLE_HARNESSES, { harness: "agy", model: "gemini-4-argon" }, visibility),
    ).toBeNull();
    expect(
      resolveRememberedModelTarget(SAMPLE_HARNESSES, { harness: "agy", model: "claude-opus-5-5" }, visibility),
    ).toEqual({ harness: "agy", model: "claude-opus-5-5" });

    // Soft disable: historical conversation runs still resolve to the prior model.
    const priorRuns: AgentRunRecord[] = [
      {
        id: "run-1",
        taskId: "task-1",
        action: "turn",
        harness: "codex",
        model: "gpt-6.2-sol",
        status: "succeeded",
        startedAt: 1,
        endedAt: 2,
        durationMs: 1,
        exitCode: 0,
        logPath: "runs/run-1.log",
      },
    ];
    expect(resolveConversationTarget(SAMPLE_HARNESSES, priorRuns, visibility)).toEqual({
      harness: "codex",
      model: "gpt-6.2-sol",
    });
  });

  test("collectModelOptions and collectRoutingModelOptions filter and preserve historical selection badges", () => {
    const visibility: HubModelVisibilityConfig = {
      harnesses: {
        codex: { mode: "allowlist", allowedModels: ["gpt-6.2-sol"] },
        agy: { disabled: true },
        omp: { disabledProviders: ["qoder-cn"] },
      },
    };

    const composerOpts = collectModelOptions(SAMPLE_HARNESSES, visibility, "agy::gemini-4-argon");
    expect(composerOpts.map((o) => o.key)).toEqual([
      "codex::gpt-6.2-sol",
      "omp::openai-codex/gpt-6.2-sol",
      "omp::anthropic/claude-opus-5-5",
      "opencode::opencode/beam-free",
      "opencode::openrouter/auto",
      "agy::gemini-4-argon",
    ]);
    const preservedAgy = composerOpts.find((o) => o.key === "agy::gemini-4-argon");
    expect(preservedAgy?.preserved).toBe(true);
    expect(preservedAgy?.visibilityBadge).toBe("已关闭");

    const routingOpts = collectRoutingModelOptions(SAMPLE_HARNESSES, "codex::gpt-6.1-terra", visibility);
    const preservedCodex = routingOpts.find((o) => o.key === "codex::gpt-6.1-terra");
    expect(preservedCodex?.preserved).toBe(true);
    expect(preservedCodex?.visibilityBadge).toBe("已隐藏");
  });
});

describe("hub persistence and catalog probe skipping", () => {
  test("persists and clears modelVisibility in hub.json", () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-vis-hub-"));
    tempDirs.push(hubDir);
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    updateHubPreferences({
      modelVisibility: {
        harnesses: {
          opencode: { disabled: true },
          codex: { mode: "allowlist", allowedModels: ["gpt-6.2-sol"] },
        },
      },
    });
    expect(readHubConfig().modelVisibility).toEqual({
      harnesses: {
        codex: { mode: "allowlist", allowedModels: ["gpt-6.2-sol"] },
        opencode: { disabled: true },
      },
    });

    updateHubPreferences({ modelVisibility: null });
    expect(readHubConfig().modelVisibility).toBeUndefined();
  });

  test("HarnessCatalog skips background probes for disabled harnesses until re-enabled or force-refreshed", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-vis-catalog-"));
    tempDirs.push(root);
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const fakeOpencode = path.join(binDir, "opencode");
    const fakeQoder = path.join(binDir, "qodercn");
    fs.writeFileSync(fakeOpencode, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(fakeQoder, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const probed: string[] = [];
    let opencodeDisabled = true;

    const catalog = new HarnessCatalog({
      discoveryDeps: {
        homeDir,
        hubDir,
        which: (cmd) => (cmd === "opencode" ? fakeOpencode : cmd === "qodercn" ? fakeQoder : null),
        runCmd: async (cmd) => {
          const name = path.basename(cmd);
          probed.push(name);
          if (name === "opencode") return { code: 0, stdout: "opencode/beam-free\n" };
          return { code: 0, stdout: "MODEL\nQwen4-Max\n" };
        },
      },
      isHarnessDisabled: (id) => id === "opencode" && opencodeDisabled,
      onChange: () => {},
    });

    try {
      catalog.start();
      await new Promise((r) => setTimeout(r, 80));
      expect(probed).toEqual(["qodercn"]);

      // Re-enabling triggers background probe on checkNow().
      opencodeDisabled = false;
      catalog.checkNow();
      await new Promise((r) => setTimeout(r, 80));
      expect(probed).toEqual(["qodercn", "opencode"]);

      // Manual force refresh probes even if disabled again.
      opencodeDisabled = true;
      probed.length = 0;
      await catalog.refresh();
      expect(probed.sort()).toEqual(["opencode", "qodercn"]);
    } finally {
      catalog.stop();
    }
  });
});
