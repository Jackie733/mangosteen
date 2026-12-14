import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTask, initProject, upsertTaskRun } from "../../src/core/engine.ts";
import {
  collectDiagnostics,
  scrubSecrets,
  writeDiagnosticsBundle,
} from "../../src/hub/diagnostics.ts";
import { writeDaemonInfo, writeHubConfig } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("M4 Diagnostics & Secret Scrubbing", () => {
  test("scrubSecrets redacts tokens, keys, JWTs, URL creds, webhooks, auth JSON, and $HOME", () => {
    const fakeHome = "/Users/alice";
    const sample = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig123456789",
      "OPENAI_API_KEY=sk-proj-abc1234567890xyz999",
      "gh token ghp_1234567890abcdef1234567890abcdef",
      "url https://admin:supersecret@git.example.com/org/repo.git",
      "hook https://hooks.slack.com/services/T000/B000/SECRET12345",
      '{"passwordHash":"abcdef123456","salt":"somesalt","webhookUrl":"https://example.com/hook?token=abc999"}',
      `cwd=${fakeHome}/code/my-app`,
    ].join("\n");

    const scrubbed = scrubSecrets(sample, { homeDir: fakeHome });
    expect(scrubbed).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(scrubbed).not.toContain("sk-proj-abc1234567890xyz999");
    expect(scrubbed).not.toContain("ghp_1234567890abcdef1234567890abcdef");
    expect(scrubbed).not.toContain("supersecret");
    expect(scrubbed).not.toContain("SECRET12345");
    expect(scrubbed).not.toContain("abcdef123456");
    expect(scrubbed).not.toContain("somesalt");
    expect(scrubbed).not.toContain("abc999");
    expect(scrubbed).not.toContain(fakeHome);
    expect(scrubbed).toContain("cwd=~/code/my-app");

    const keptHome = scrubSecrets(`cwd=${fakeHome}/code/my-app`, {
      keepHome: true,
      homeDir: fakeHome,
    });
    expect(keptHome).toContain(`${fakeHome}/code/my-app`);
  });

  test("collectDiagnostics works offline, scrubs failed run logs, excludes auth.json values, and enforces size cap", async () => {
    const hubDir = makeTempDir("mgs-diag-hub-");
    const repoDir = makeTempDir("mgs-diag-repo-");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    await initProject(repoDir, { name: "DiagRepo" });
    const task = await createTask(repoDir, { title: "Broken run" });
    const runId = "run-diag001";
    await upsertTaskRun(repoDir, task.id, {
      id: runId,
      taskId: task.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "failed",
      startedAt: Date.now() - 5000,
      endedAt: Date.now() - 1000,
      durationMs: 4000,
      exitCode: 1,
      logPath: `runs/${runId}.log`,
      errorSummary: "Failed with Bearer secret_token_1234567890",
    });

    const runsDir = path.join(repoDir, ".mangosteen", "tasks", task.id, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, `${runId}.log`),
      "Calling API with sk-proj-supersecretkey123456\nFatal error\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(runsDir, `${runId}.events.jsonl`),
      '{"seq":1,"type":"run.init","token":"secret_trace_val"}\n',
      "utf8",
    );

    // Seed auth.json and webhook URL in hub.json + stale daemon.json + hub.log
    fs.writeFileSync(
      path.join(hubDir, "auth.json"),
      JSON.stringify({ passwordHash: "HASH_NEVER_EXPORT", salt: "SALT_NEVER_EXPORT" }),
      "utf8",
    );
    writeHubConfig({
      schemaVersion: 1,
      activeProjectId: "p1",
      projects: [
        {
          id: "p1",
          name: "DiagRepo",
          root: repoDir,
          addedAt: Date.now(),
          lastOpenedAt: Date.now(),
        },
      ],
      outputLanguage: "zh-CN",
      notifications: {
        webhookEnabled: true,
        webhookUrl: "https://hooks.slack.com/services/T1/B2/NEVER_LEAK",
      },
    });
    fs.writeFileSync(
      path.join(hubDir, "hub.log"),
      '{"ts":"2026-01-01T00:00:00.000Z","event":"unclean_shutdown","stalePid":999999}\n' +
        "Normal line with Bearer log_secret_token_99999\n",
      "utf8",
    );
    writeDaemonInfo({
      pid: 999999,
      port: 4318,
      hostname: "127.0.0.1",
      url: "http://127.0.0.1:4318",
      startedAt: Date.now() - 60_000,
      version: "0.7.0",
    });

    const bundle = await collectDiagnostics({ harnesses: [] });
    const serialized = JSON.stringify(bundle);
    expect(bundle.daemon.present).toBe(true);
    expect(bundle.daemon.alive).toBe(false);
    expect(bundle.hub.authConfigured).toBe(true);
    expect(bundle.hub.webhookConfigured).toBe(true);
    expect(bundle.uncleanShutdownCount).toBe(1);
    expect(bundle.failedRuns).toHaveLength(1);
    expect(bundle.failedRuns[0]!.runId).toBe(runId);

    // Zero secret leakage anywhere in exported JSON
    expect(serialized).not.toContain("HASH_NEVER_EXPORT");
    expect(serialized).not.toContain("SALT_NEVER_EXPORT");
    expect(serialized).not.toContain("NEVER_LEAK");
    expect(serialized).not.toContain("secret_token_1234567890");
    expect(serialized).not.toContain("sk-proj-supersecretkey123456");
    expect(serialized).not.toContain("secret_trace_val");
    expect(serialized).not.toContain("log_secret_token_99999");

    // Verify strict size cap trims large logs cleanly
    fs.writeFileSync(path.join(hubDir, "hub.log"), "x".repeat(40_000) + "\n", "utf8");
    const capped = await collectDiagnostics({ harnesses: [], maxBytes: 8_192 });
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(capped, null, 2), "utf8")).toBeLessThanOrEqual(8_192);

    // Verify writeDiagnosticsBundle supports both .json and .json.gz
    const outJson = path.join(hubDir, "diag.json");
    const writtenJson = await writeDiagnosticsBundle({ harnesses: [], outPath: outJson });
    expect(fs.existsSync(writtenJson.path)).toBe(true);
    expect(JSON.parse(fs.readFileSync(writtenJson.path, "utf8")).schemaVersion).toBe(1);

    const outGz = path.join(hubDir, "diag.json.gz");
    const writtenGz = await writeDiagnosticsBundle({ harnesses: [], outPath: outGz });
    expect(fs.existsSync(writtenGz.path)).toBe(true);
    const inflated = Buffer.from(Bun.gunzipSync(fs.readFileSync(writtenGz.path))).toString("utf8");
    expect(JSON.parse(inflated).schemaVersion).toBe(1);
  });

  test("server startup in hubMode logs unclean_shutdown when stale daemon.json PID is dead", async () => {
    const hubDir = makeTempDir("mgs-unclean-hub-");
    const repoDir = makeTempDir("mgs-unclean-repo-");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    await initProject(repoDir);
    writeDaemonInfo({
      pid: 999998,
      port: 4999,
      hostname: "127.0.0.1",
      url: "http://127.0.0.1:4999",
      startedAt: Date.now() - 120_000,
      version: "0.7.0",
    });

    const server = await startMangosteenServer({
      root: repoDir,
      port: 0,
      hubMode: true,
      writeDiscovery: false,
    });
    try {
      const logContent = fs.readFileSync(path.join(hubDir, "hub.log"), "utf8");
      expect(logContent).toContain('"event":"unclean_shutdown"');
      expect(logContent).toContain('"stalePid":999998');
    } finally {
      server.stop();
    }
  });
});
