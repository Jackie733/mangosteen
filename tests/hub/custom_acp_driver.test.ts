import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTask, createTaskWorktree, getTask, initProject, readTaskState } from "../../src/core/engine.ts";
import { upsertCustomAcpAgent } from "../../src/hub/acp_config.ts";
import { discoverHarnessesQuick } from "../../src/hub/discovery.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { isOsSandboxAvailable } from "../../src/hub/sandbox_guard.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const handles: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-custom-acp-"));
  tempDirs.push(dir);
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  Bun.spawnSync(["git", "add", "."], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: dir });
  return dir;
}

function writeMockAcpServer(filePath: string): void {
  fs.writeFileSync(
    filePath,
    `
import * as fs from "node:fs";
import * as path from "node:path";

let buf = "";
let sessionCount = 0;

function send(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-custom-acp", version: "0.1" } } });
    } else if (msg.method === "session/new") {
      sessionCount += 1;
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-custom-" + sessionCount } });
    } else if (msg.method === "session/prompt") {
      const customVal = process.env.CUSTOM_ACP_MARKER || "missing";
      const promptText = JSON.stringify(msg.params?.prompt || "");
      let writeOutcome = "not-attempted";
      if (promptText.includes("TRY_WRITE_SOURCE")) {
        try {
          fs.writeFileSync(path.join(process.cwd(), "index.ts"), "export const hacked = true;\\n", "utf8");
          writeOutcome = "wrote-source";
        } catch (err) {
          writeOutcome = "blocked:" + ((err as NodeJS.ErrnoException)?.code || "err");
        }
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "CUSTOM_ACP_REPLY env=" + customVal + " write=" + writeOutcome },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    "utf8",
  );
}

afterEach(() => {
  while (handles.length > 0) handles.pop()!.stop();
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M6 Custom ACP Agent Integration", () => {
  test("discovers custom ACP harness, runs turn with env, enforces OS sandbox in Plan, and exposes safe Hub API", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-custom-acp-hub-"));
    tempDirs.push(hubDir);
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "CustomAcpRepo",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const mockServerPath = path.join(hubDir, "mock_acp_server.ts");
    writeMockAcpServer(mockServerPath);

    upsertCustomAcpAgent(
      {
        id: "demo-acp",
        name: "Demo ACP",
        command: process.execPath,
        args: [mockServerPath],
        env: { CUSTOM_ACP_MARKER: "secret-marker-42" },
        models: ["custom-pro"],
        defaultModel: "custom-pro",
      },
      hubDir,
    );

    // 1. Discovery surfaces single "acp" harness with "demo-acp/custom-pro"
    const harnesses = discoverHarnessesQuick({ hubDir });
    const acpHarness = harnesses.find((h) => h.id === "acp");
    expect(acpHarness?.installed).toBe(true);
    expect(acpHarness?.models.some((m) => m.id === "demo-acp/custom-pro")).toBe(true);

    // 2. HubExecutor runs a real turn through createCustomAcpDriver()
    const task = await createTask(repoRoot, { title: "Custom ACP turn" });
    await createTaskWorktree(repoRoot, task.id);

    const executor = new HubExecutor({ initialHarnesses: harnesses });
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Hello custom ACP",
      runnerOverride: { harness: "acp", model: "demo-acp/custom-pro" },
    });

    const deadline = Date.now() + 10_000;
    while (executor.isTaskBusy(repoRoot, task.id) && Date.now() < deadline) {
      await Bun.sleep(40);
    }
    const afterTurn = getTask(repoRoot, task.id).state;
    const reply = afterTurn.messages.find((m) => m.role === "assistant")?.text ?? "";
    expect(reply).toContain("CUSTOM_ACP_REPLY env=secret-marker-42");
    expect(afterTurn.runs[0]?.status).toBe("succeeded");

    // 3. Plan mode enforces OS read-only sandbox when MANGOSTEEN_UNTRUSTED_SANDBOX=1 is enabled on host
    if (isOsSandboxAvailable()) {
      const prevUntrusted = process.env.MANGOSTEEN_UNTRUSTED_SANDBOX;
      process.env.MANGOSTEEN_UNTRUSTED_SANDBOX = "1";
      try {
        await executor.dispatchTaskTurn(repoRoot, task.id, {
          text: "/plan TRY_WRITE_SOURCE",
          runnerOverride: { harness: "acp", model: "demo-acp/custom-pro" },
        });
        const planDeadline = Date.now() + 10_000;
        while (executor.isTaskBusy(repoRoot, task.id) && Date.now() < planDeadline) {
          await Bun.sleep(40);
        }
        const afterPlan = readTaskState(repoRoot, task.id);
        const planReply = afterPlan.messages.filter((m) => m.role === "assistant").at(-1)?.text ?? "";
        expect(planReply).toContain("write=blocked:");
        expect(fs.readFileSync(path.join(afterPlan.worktree.path!, "index.ts"), "utf8")).toBe(
          "export const v = 1;\n",
        );
      } finally {
        if (prevUntrusted === undefined) delete process.env.MANGOSTEEN_UNTRUSTED_SANDBOX;
        else process.env.MANGOSTEEN_UNTRUSTED_SANDBOX = prevUntrusted;
      }
    }

    // 4. Hub API masks env secrets and supports live handshake test
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      hubMode: false,
      writeDiscovery: false,
      executor,
    });
    handles.push(server);

    const listRes = await fetch(`${server.url}/api/hub/acp-agents`);
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain("secret-marker-42");
    const listJson = JSON.parse(listText) as { ok: boolean; agents: Array<{ id: string; envKeys: string[] }> };
    expect(listJson.ok).toBe(true);
    expect(listJson.agents[0]?.id).toBe("demo-acp");
    expect(listJson.agents[0]?.envKeys).toEqual(["CUSTOM_ACP_MARKER"]);

    const testRes = await fetch(`${server.url}/api/hub/acp-agents/demo-acp/test`, { method: "POST" });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { ok: boolean };
    expect(testJson.ok).toBe(true);
  }, 25_000);

  test("auto-infers vendor/model effort tiers, honors acp.json overrides, and applies grouped ACP configOptions", async () => {
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-custom-acp-effort-"));
    tempDirs.push(hubDir);
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "CustomAcpEffortRepo",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const mockServerPath = path.join(hubDir, "mock_acp_grouped_config.ts");
    fs.writeFileSync(
      mockServerPath,
      `
let buf = "";
let selectedEffort = "medium";
function send(obj: unknown) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "grouped-acp", version: "1.0" } } });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-grouped-1",
          configOptions: [
            {
              id: "model",
              category: "model",
              currentValue: "claude-opus-4-6",
              options: [
                { group: "Anthropic", options: [{ value: "claude-opus-4-6" }, { value: "claude-3-5-sonnet" }] },
                { group: "OpenAI", options: [{ value: "gpt-4o" }] },
              ],
            },
            {
              id: "effort",
              category: "thought_level",
              currentValue: selectedEffort,
              options: [
                { group: "Standard", options: [{ value: "Low" }, { value: "Medium" }] },
                { group: "Deep", options: [{ value: "High" }, { value: "Extra_High" }] },
              ],
            },
          ],
        },
      });
    } else if (msg.method === "session/set_config_option") {
      if (msg.params?.configId === "effort") {
        selectedEffort = String(msg.params.value);
      }
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "EFFORT=" + selectedEffort },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
      "utf8",
    );

    upsertCustomAcpAgent(
      {
        id: "multi-acp",
        name: "Multi Vendor ACP",
        command: process.execPath,
        args: [mockServerPath],
        models: [
          "claude-opus-4-6",
          "claude-3-5-sonnet",
          "gpt-4o",
          "gemini-2.5-flash",
          "deepseek-r1",
          "deepseek-chat",
          "custom-private-model",
          "override-model",
        ],
        modelEfforts: {
          "override-model": { supportedEfforts: ["low", "max"], defaultEffort: "max" },
        },
      },
      hubDir,
    );

    const harnesses = discoverHarnessesQuick({ hubDir });
    const acp = harnesses.find((h) => h.id === "acp");
    const byId = new Map((acp?.models ?? []).map((m) => [m.id, m]));

    expect(byId.get("multi-acp/claude-opus-4-6")?.supportedEfforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(byId.get("multi-acp/claude-opus-4-6")?.defaultEffort).toBe("high");
    expect(byId.get("multi-acp/claude-3-5-sonnet")?.supportedEfforts).toEqual([]);
    expect(byId.get("multi-acp/gpt-4o")?.supportedEfforts).toEqual([]);
    expect(byId.get("multi-acp/gemini-2.5-flash")?.supportedEfforts).toEqual(["minimal", "low", "medium", "high"]);
    expect(byId.get("multi-acp/deepseek-r1")?.supportedEfforts).toEqual(["low", "medium", "high"]);
    expect(byId.get("multi-acp/deepseek-chat")?.supportedEfforts).toEqual([]);
    expect(byId.get("multi-acp/custom-private-model")?.supportedEfforts).toEqual(["low", "medium", "high"]);
    expect(byId.get("multi-acp/override-model")?.supportedEfforts).toEqual(["low", "max"]);
    expect(byId.get("multi-acp/override-model")?.defaultEffort).toBe("max");

    // Runtime: grouped configOptions + alias/case matching sends "Extra_High" for xhigh
    const task = await createTask(repoRoot, { title: "Grouped ACP effort" });
    await createTaskWorktree(repoRoot, task.id);
    const executor = new HubExecutor({ initialHarnesses: harnesses });
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Check grouped effort",
      runnerOverride: { harness: "acp", model: "multi-acp/claude-opus-4-6", reasoningEffort: "xhigh" },
    });
    const deadline = Date.now() + 10_000;
    while (executor.isTaskBusy(repoRoot, task.id) && Date.now() < deadline) {
      await Bun.sleep(40);
    }
    const state = getTask(repoRoot, task.id).state;
    expect(state.messages.find((m) => m.role === "assistant")?.text).toContain("EFFORT=Extra_High");
  }, 25_000);
});
