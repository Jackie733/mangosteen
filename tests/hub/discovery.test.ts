import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverHarnesses, discoverHarnessesQuick, harnessesSnapshotPath } from "../../src/hub/discovery.ts";
import { detectAgyBillingMode, detectCodexBillingMode } from "../../src/hub/discovery/catalog.ts";
import { HarnessCatalog } from "../../src/hub/harness_catalog.ts";
import type { HarnessId } from "../../src/hub/types.ts";

const envKeys = ["HOME", "MANGOSTEEN_HUB_DIR", "SSH_CONNECTION", "SSH_CLIENT"] as const;
const catalogs: HarnessCatalog[] = [];
const changeEvents = new WeakMap<HarnessCatalog, EventEmitter>();
const watchers = new Set<fs.FSWatcher>();
let originalEnv: Record<string, string | undefined>;
let home: string;
let bin: string;
let hubDir: string;

beforeEach(() => {
  originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-discovery-"));
  bin = path.join(home, "bin");
  hubDir = path.join(home, "hub");
  fs.mkdirSync(bin);
  process.env.HOME = home;
  process.env.MANGOSTEEN_HUB_DIR = hubDir;
  delete process.env.SSH_CONNECTION;
  delete process.env.SSH_CLIENT;
});

afterEach(() => {
  for (const catalog of catalogs.splice(0)) catalog.stop();
  for (const watcher of watchers) watcher.close();
  watchers.clear();
  for (const key of envKeys) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

function createCatalog(): HarnessCatalog {
  const events = new EventEmitter();
  const catalog = new HarnessCatalog({
    onChange: () => { events.emit("change"); },
    discoveryDeps: {
      homeDir: home,
      hubDir,
      which: (id) => {
        const executable = path.join(bin, id);
        return fs.existsSync(executable) ? executable : null;
      },
    },
  });
  changeEvents.set(catalog, events);
  catalogs.push(catalog);
  return catalog;
}

function cli(id: "agy", body: string, executable = path.join(bin, id)): void {
  fs.writeFileSync(executable, `#!/bin/sh\nprintf '%s\\n' invoked >> "$HOME/${id}.calls"\n${body}\n`, { mode: 0o700 });
}

function invocations(id: "agy"): number {
  const log = path.join(home, `${id}.calls`);
  return fs.existsSync(log) ? (fs.readFileSync(log, "utf8").match(/\n/g)?.length ?? 0) : 0;
}

function detected(catalog: HarnessCatalog, id: HarnessId) {
  return catalog.snapshot().find((harness) => harness.id === id)!;
}

async function waitForModel(catalog: HarnessCatalog, id: HarnessId, model: string): Promise<void> {
  while (detected(catalog, id).defaultModel !== model) await once(changeEvents.get(catalog)!, "change");
}

async function waitForAgyInvocation(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const check = () => { if (invocations("agy") > 0) resolve(); };
  const watcher = fs.watch(home, check);
  watchers.add(watcher);
  try {
    check();
    await promise;
  } finally {
    watcher.close();
    watchers.delete(watcher);
  }
}

function blockAgy(model: string): string {
  const gate = path.join(home, "agy-gate");
  expect(Bun.spawnSync(["/usr/bin/mkfifo", gate]).exitCode).toBe(0);
  cli("agy", `IFS= read -r release < "$HOME/agy-gate" || exit 1\nprintf '%s\\n' ${model}`);
  return gate;
}

describe("harness discovery catalog", () => {
  test("serves cold defaults, joins in-flight probes, and persists durable cache", async () => {
    const gate = blockAgy("gemini-fixture-slow");
    const catalog = createCatalog();
    expect([...(await catalog.installedIds())]).toEqual(["agy"]);
    expect(detected(catalog, "agy").models[0]?.source).toBe("builtin");
    expect(invocations("agy")).toBe(0);

    catalog.start();
    const firstRefresh = catalog.refresh();
    const secondRefresh = catalog.refresh();
    await waitForAgyInvocation();
    expect(detected(catalog, "agy").models[0]?.source).toBe("builtin");

    await fs.promises.writeFile(gate, "release\n");
    for (const snapshot of await Promise.all([firstRefresh, secondRefresh])) {
      expect(snapshot.find((harness) => harness.id === "agy")?.defaultModel).toBe("gemini-fixture-slow");
    }
    expect(invocations("agy")).toBe(1);
    expect(detected(createCatalog(), "agy").defaultModel).toBe("gemini-fixture-slow");
  });

  test("reuses same-identity AGY across restart and expiry, but refreshes it explicitly", async () => {
    cli("agy", "printf '%s\\n' gemini-fixture-cached");
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const first = createCatalog();
      await first.refresh();
      const saved = detected(first, "agy");
      first.stop();

      now += 31 * 60_000;
      const restarted = createCatalog();
      expect(detected(restarted, "agy")).toEqual(saved);
      restarted.start();
      await Bun.sleep(60);
      expect(detected(restarted, "agy").detectedAt).toBe(saved.detectedAt);
      expect(invocations("agy")).toBe(1);

      await restarted.refresh();
      expect(detected(restarted, "agy").detectedAt).toBe(now);
      expect(invocations("agy")).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  test("invalidates AGY on executable replacement and a different credential context", async () => {
    const installed = path.join(bin, "agy");
    cli("agy", "printf '%s\\n' gemini-fixture-original");
    const first = createCatalog();
    await first.refresh();
    first.stop();
    expect(detected(first, "agy").defaultModel).toBe("gemini-fixture-original");

    const replacement = path.join(home, "agy-replacement");
    cli("agy", "printf '%s\\n' gemini-fixture-replacement", replacement);
    fs.renameSync(replacement, installed);
    const updated = createCatalog();
    expect(detected(updated, "agy").models[0]?.source).toBe("builtin");
    updated.start();
    await waitForModel(updated, "agy", "gemini-fixture-replacement");
    updated.stop();

    process.env.SSH_CLIENT = "test-session";
    const remoteSession = createCatalog();
    expect(detected(remoteSession, "agy").models[0]?.source).toBe("builtin");
    remoteSession.start();
    await waitForModel(remoteSession, "agy", "gemini-fixture-replacement");
    expect(invocations("agy")).toBe(3);
  });

  test("retains the last good catalog and detection time through failure, cooldown and retry", async () => {
    cli("agy", '[ ! -f "$HOME/agy-fail" ] || exit 1\nIFS= read -r model < "$HOME/agy-model"; printf \'%s\\n\' "$model"');
    fs.writeFileSync(path.join(home, "agy-model"), "gemini-fixture-last-good\n");
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const catalog = createCatalog();
      await catalog.refresh();
      const saved = detected(catalog, "agy");
      now += 1000;
      fs.writeFileSync(path.join(home, "agy-fail"), "");
      await catalog.refresh();
      const stale = detected(catalog, "agy");
      expect(stale.models).toEqual(saved.models);
      expect(stale.detectedAt).toBe(saved.detectedAt);
      expect(stale.note).toContain("保留上次探测快照");
      catalog.stop();

      const cooling = createCatalog();
      expect(detected(cooling, "agy")).toEqual(stale);
      cooling.start();
      await Bun.sleep(60);
      expect(invocations("agy")).toBe(2);
      cooling.stop();

      fs.unlinkSync(path.join(home, "agy-fail"));
      fs.writeFileSync(path.join(home, "agy-model"), "gemini-fixture-recovered\n");
      now += 60_000;
      const recovered = createCatalog();
      recovered.start();
      await waitForModel(recovered, "agy", "gemini-fixture-recovered");
      expect(detected(recovered, "agy").detectedAt).toBe(now);
      expect(detected(recovered, "agy").note).toBeUndefined();
      expect(invocations("agy")).toBe(3);
    } finally {
      clock.mockRestore();
    }
  });

  test("stopping an unfinished refresh does not publish or save its result", async () => {
    blockAgy("gemini-fixture-cancelled");
    const catalog = createCatalog();
    const refresh = catalog.refresh();
    await waitForAgyInvocation();
    catalog.stop();
    expect((await refresh).find((harness) => harness.id === "agy")?.models[0]?.source).toBe("builtin");
    expect(fs.existsSync(harnessesSnapshotPath(hubDir))).toBe(false);
  });

  test("foreground discovery populates the same durable cache consumed by quick discovery", async () => {
    cli("agy", "exit 1");
    const executable = path.join(bin, "agy");
    const deps = { homeDir: home, hubDir, which: (id: string) => id === "agy" ? executable : null };
    const harnesses = await discoverHarnesses({
      ...deps,
      runCmd: async () => ({ code: 0, stdout: "gemini-fixture-cli\tFixture CLI Model\n" }),
    });
    const agy = harnesses.find((harness) => harness.id === "agy");
    expect(agy?.models[0]).toMatchObject({ id: "gemini-fixture-cli", label: "Fixture CLI Model", source: "detected" });
    expect(discoverHarnessesQuick(deps).find((harness) => harness.id === "agy")).toEqual(agy);
  });

  test("preserves empty supported_reasoning_levels from Codex cache and omits retired omp harness", () => {
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-5.4",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }],
            default_reasoning_level: "medium",
          },
          {
            slug: "gpt-4o-plain",
            supported_reasoning_levels: [],
          },
        ],
      }),
      "utf8",
    );
    const fakeCodex = path.join(bin, "codex");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

    const harnesses = discoverHarnessesQuick({
      homeDir: home,
      hubDir,
      which: (id) => (id === "codex" ? fakeCodex : null),
    });
    expect(harnesses.some((h) => (h.id as string) === "omp")).toBe(false);
    const codex = harnesses.find((h) => h.id === "codex");
    expect(codex?.models.find((m) => m.id === "gpt-5.4")?.supportedEfforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(codex?.models.find((m) => m.id === "gpt-4o-plain")?.supportedEfforts).toEqual([]);
  });

  test("detects Codex and AGY auth modes and fails closed to api when unverified or using API keys", () => {
    const cleanEnv = { HOME: home };

    // Missing auth files -> fail closed to "api"
    expect(detectCodexBillingMode(home, cleanEnv)).toBe("api");
    expect(detectAgyBillingMode(home, cleanEnv)).toBe("api");

    // Codex auth.json with chatgpt mode & no API key -> "subscription"
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null }),
      "utf8",
    );
    expect(detectCodexBillingMode(home, cleanEnv)).toBe("subscription");

    // OPENAI_API_KEY env overrides chatgpt auth.json -> "api"
    expect(detectCodexBillingMode(home, { ...cleanEnv, OPENAI_API_KEY: "sk-test-key" })).toBe("api");

    // Codex auth.json with apikey mode -> "api"
    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-stored" }),
      "utf8",
    );
    expect(detectCodexBillingMode(home, cleanEnv)).toBe("api");

    // AGY settings.json with oauth-personal -> "subscription", overridden to "api" by GEMINI_API_KEY
    const geminiDir = path.join(home, ".gemini");
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(
      path.join(geminiDir, "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
      "utf8",
    );
    expect(detectAgyBillingMode(home, cleanEnv)).toBe("subscription");
    expect(detectAgyBillingMode(home, { ...cleanEnv, GEMINI_API_KEY: "AIza-test" })).toBe("api");

    // AGY settings.json with gemini-api-key -> "api"
    fs.writeFileSync(
      path.join(geminiDir, "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } } }),
      "utf8",
    );
    expect(detectAgyBillingMode(home, cleanEnv)).toBe("api");

    // discoverHarnessesQuick propagates detected billingMode onto HarnessInfo
    const fakeCodex = path.join(bin, "codex");
    const fakeAgy = path.join(bin, "agy");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    fs.writeFileSync(fakeAgy, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null }),
      "utf8",
    );
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevCodexHome = process.env.CODEX_HOME;
    const prevGemini = process.env.GEMINI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.CODEX_HOME;
    delete process.env.GEMINI_API_KEY;
    try {
      const discovered = discoverHarnessesQuick({
        homeDir: home,
        hubDir,
        which: (id) => (id === "codex" ? fakeCodex : id === "agy" ? fakeAgy : null),
      });
      expect(discovered.find((h) => h.id === "codex")?.billingMode).toBe("subscription");
      expect(discovered.find((h) => h.id === "agy")?.billingMode).toBe("api");

      process.env.OPENAI_API_KEY = "sk-env-override";
      const discoveredApi = discoverHarnessesQuick({
        homeDir: home,
        hubDir,
        which: (id) => (id === "codex" ? fakeCodex : id === "agy" ? fakeAgy : null),
      });
      expect(discoveredApi.find((h) => h.id === "codex")?.billingMode).toBe("api");
    } finally {
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
    }
  });
});
