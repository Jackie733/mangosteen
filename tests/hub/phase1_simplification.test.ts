import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTask, createTaskWorktree, initProject, readTaskPlanMarkdown } from "../../src/core/engine.ts";
import { upsertCustomAcpAgent } from "../../src/hub/acp_config.ts";
import { discoverHarnessesQuick } from "../../src/hub/discovery.ts";
import { buildSanitizedChildEnv } from "../../src/hub/env_sanitizer.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import {
  buildSandboxedHtmlDoc,
  detectSandboxVendorNeeds,
  SANDBOX_HTML_CSP,
} from "../../src/web/lib/htmlSandbox.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(): string {
  const dir = makeTempDir("mgs-p1-repo-");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

async function waitForIdle(executor: HubExecutor, root: string, taskId: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!executor.isTaskBusy(root, taskId)) return;
    await Bun.sleep(30);
  }
  throw new Error(`Task ${taskId} did not settle within ${timeoutMs}ms`);
}

afterEach(() => {
  delete process.env.MANGOSTEEN_HUB_DIR;
  delete process.env.MANGOSTEEN_UNTRUSTED_SANDBOX;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1: Local High-Trust Mode, Plan Persistence, Custom ACP Warm Pool & Offline HTML Sandbox", () => {
  test("default buildSanitizedChildEnv uses minimal blacklist (preserves developer/MCP/proxy env, strips Hub control secrets)", () => {
    const env = buildSanitizedChildEnv({
      purpose: "agent",
      harness: "acp",
      baseEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/home/dev",
        SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
        GH_TOKEN: "ghp_dev_token",
        NPM_TOKEN: "npm_priv_token",
        HTTP_PROXY: "http://alice:pw@corp-proxy:8080",
        DATABASE_URL: "postgres://user:pass@localhost:5432/app",
        LINEAR_API_KEY: "lin_api_123",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        MANGOSTEEN_AUTH_TOKEN: "hub-secret-1",
        MANGOSTEEN_SESSION_SECRET: "hub-secret-2",
        MANGOSTEEN_NODE_TOKEN: "hub-secret-3",
        MANGOSTEEN_FEISHU_APP_SECRET: "hub-secret-4",
      },
    });
    expect(env.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
    expect(env.GH_TOKEN).toBe("ghp_dev_token");
    expect(env.NPM_TOKEN).toBe("npm_priv_token");
    expect(env.HTTP_PROXY).toBe("http://alice:pw@corp-proxy:8080");
    expect(env.DATABASE_URL).toBe("postgres://user:pass@localhost:5432/app");
    expect(env.LINEAR_API_KEY).toBe("lin_api_123");
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");

    expect(env.MANGOSTEEN_AUTH_TOKEN).toBeUndefined();
    expect(env.MANGOSTEEN_SESSION_SECRET).toBeUndefined();
    expect(env.MANGOSTEEN_NODE_TOKEN).toBeUndefined();
    expect(env.MANGOSTEEN_FEISHU_APP_SECRET).toBeUndefined();
  });

  test("Custom ACP enters Warm Pool with per-runtimeIdentity isolation, bareModel stripping, Plan auto-save, and Plan <-> Auto hot reuse", async () => {
    const hubDir = makeTempDir("mgs-p1-hub-");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    const repo = makeTempGitRepo();
    await initProject(repo, { name: "p1-acp-pool", privacyMode: "local" });

    const traceA = path.join(hubDir, "trace-a.jsonl");
    const traceB = path.join(hubDir, "trace-b.jsonl");
    const makeMockAcp = (traceFile: string, name: string) => {
      const scriptPath = path.join(hubDir, `mock-${name}.ts`);
      fs.writeFileSync(
        scriptPath,
        `import * as fs from "node:fs";
const traceFile = ${JSON.stringify(traceFile)};
const record = (o: Record<string, unknown>) => fs.appendFileSync(traceFile, JSON.stringify({ pid: process.pid, ...o }) + "\\n");
record({ event: "spawn" });
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
let currentMode = "yolo";
let currentModel = "fast-1";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-${name}-1",
          modes: { currentModeId: currentMode, availableModes: [{ id: "plan" }, { id: "yolo" }] },
          configOptions: [{ id: "model", category: "model", currentValue: currentModel, options: [{ value: "fast-1" }, { value: "pro-1" }] }],
        },
      });
    } else if (msg.method === "session/set_mode") {
      currentMode = String(msg.params.modeId);
      record({ event: "set_mode", modeId: currentMode });
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/set_config_option") {
      if (msg.params.configId === "model") {
        currentModel = String(msg.params.value);
        record({ event: "set_model", value: currentModel });
      }
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      record({ event: "prompt", mode: currentMode, model: currentModel });
      const text = currentMode === "plan"
        ? "# Implementation Plan\\n\\n1. Refactor auth middleware\\n2. Update route handlers\\n3. Add regression tests for token validation"
        : "Auto done on " + currentModel;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});`,
      );
      return scriptPath;
    };

    const scriptA = makeMockAcp(traceA, "agent-a");
    const scriptB = makeMockAcp(traceB, "agent-b");

    upsertCustomAcpAgent({ id: "agent-a", name: "Agent A", command: process.execPath, args: [scriptA], models: ["fast-1", "pro-1"], defaultModel: "fast-1" }, hubDir);
    upsertCustomAcpAgent({ id: "agent-b", name: "Agent B", command: process.execPath, args: [scriptB], models: ["fast-1"], defaultModel: "fast-1" }, hubDir);

    const harnesses = discoverHarnessesQuick({ hubDir });
    const executor = new HubExecutor({ initialHarnesses: harnesses, workerPoolOptions: { registryFilePath: null } });
    try {
      const task = await createTask(repo, { title: "Custom ACP Pool & Plan" });
      await createTaskWorktree(repo, task.id);

      // Turn 1: Auto on agent-a/pro-1 (verifies bareModel `pro-1` stripped, not `agent-a/pro-1`)
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "Auto turn 1",
        mode: "auto",
        runnerOverride: { harness: "acp", model: "agent-a/pro-1" },
      });
      await waitForIdle(executor, repo, task.id);

      // Turn 2: Plan on agent-a/pro-1 -> MUST reuse same warm PID, switch via session/set_mode("plan"), and Hub auto-saves plan.md!
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "/plan design auth refactor",
        mode: "plan",
        runnerOverride: { harness: "acp", model: "agent-a/pro-1" },
      });
      await waitForIdle(executor, repo, task.id);

      // Turn 3: Auto on agent-b/fast-1 -> MUST NOT evict agent-a's warm worker!
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "Check with agent B",
        mode: "auto",
        runnerOverride: { harness: "acp", model: "agent-b/fast-1" },
      });
      await waitForIdle(executor, repo, task.id);

      const eventsA = fs.readFileSync(traceA, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const eventsB = fs.readFileSync(traceB, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(eventsA.filter((e) => e.event === "spawn")).toHaveLength(1);
      expect(eventsA.some((e) => e.event === "set_model" && e.value === "pro-1")).toBe(true);
      expect(eventsA.some((e) => e.event === "set_mode" && e.modeId === "plan")).toBe(true);
      expect(eventsB.filter((e) => e.event === "spawn")).toHaveLength(1);
      expect(executor.getWorkerPoolStats().idle).toBe(2);

      // Hub automatically saved the read-only Plan response into plan.md
      const savedPlan = readTaskPlanMarkdown(repo, task.id);
      expect(savedPlan).toContain("# Implementation Plan");
    } finally {
      await executor.shutdownAll();
    }
  });

  test("offline HTML sandbox strips external CDN tags and injects local Chart.js + utility CSS under strict connect-src 'none'", () => {
    const rawHtml = `<!doctype html><html><head>
      <script src="https://cdn.tailwindcss.com"></script>
      <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
    </head><body class="p-4 bg-white"><canvas id="c"></canvas><script>new Chart(c, {});</script></body></html>`;

    const needs = detectSandboxVendorNeeds(rawHtml);
    expect(needs.needsChartJs).toBe(true);
    expect(needs.needsUtilityCss).toBe(true);

    const doc = buildSandboxedHtmlDoc(rawHtml, {
      token: "tok-1",
      theme: "dark",
      vendorChartJs: "window.Chart=function(){};",
    });
    expect(doc).toContain(SANDBOX_HTML_CSP);
    expect(doc).not.toContain("cdn.tailwindcss.com");
    expect(doc).not.toContain("cdn.jsdelivr.net");
    expect(doc).toContain("window.Chart=function(){};");
    expect(doc).toContain(".grid-cols-2");
  });
});
