import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execGit } from "../../src/core/git/commands.ts";
import {
  cleanupTaskWorktree,
  createTask,
  createTaskWorktree,
  ensureTaskWorktreeMounted,
  initProject,
  listCodeRootFiles,
  readTaskState,
} from "../../src/core/engine.ts";
import { upsertCustomAcpAgent } from "../../src/hub/acp_config.ts";
import { createCodexClientConnection } from "../../src/hub/codex_app_server.ts";
import { createAcpClientConnection } from "../../src/hub/drivers/acp_driver.ts";
import type { AcpHarnessProfile } from "../../src/hub/drivers/acp_profiles.ts";
import { HarnessCatalog } from "../../src/hub/harness_catalog.ts";
import { buildSteerPromptText, buildTurnPromptWithMetrics } from "../../src/hub/prompt.ts";
import { createProjectWatchers } from "../../src/hub/project_watchers.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(prefix = "mgs-triage-repo-"): string {
  const dir = makeTempDir(prefix);
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "keep.ts"), "export const keep = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "remove-me.ts"), "export const gone = 2;\n", "utf8");
  Bun.spawnSync(["git", "add", "."], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Code review triage P1/P2 fixes", () => {
  test("P1-1: execGit rejects signal-terminated / timed-out git processes instead of resolving exit code 0", async () => {
    const repo = makeTempGitRepo();
    let rejected = false;
    try {
      await execGit(repo, ["-c", "alias.hang=!sleep 5", "hang"], 80);
    } catch (err) {
      rejected = true;
      expect(err).toBeTruthy();
    }
    expect(rejected).toBe(true);
  });

  test("P1-2: concurrent ensureTaskWorktreeMounted calls coalesce cleanly without destroying an initializing worktree", async () => {
    const hubDir = makeTempDir("mgs-triage-hub-");
    const prevHub = process.env.MANGOSTEEN_HUB_DIR;
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    try {
      const repo = makeTempGitRepo();
      await initProject(repo, {
        worktree: {
          enabled: true,
          setupScript: "sleep 0.2 && echo ready > .setup-done",
        },
      });
      const task = await createTask(repo, { title: "Concurrent remount test" });
      await createTaskWorktree(repo, task.id);
      await cleanupTaskWorktree(repo, task.id, { force: true, markRecycled: true });

      const [m1, m2] = await Promise.all([
        ensureTaskWorktreeMounted(repo, task.id),
        ensureTaskWorktreeMounted(repo, task.id),
      ]);
      expect(m1.codeRoot).toBe(m2.codeRoot);
      expect(fs.existsSync(path.join(m1.codeRoot, ".setup-done"))).toBe(true);
      expect(m1.worktree.setupStatus).toBe("ok");
    } finally {
      if (prevHub === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHub;
    }
  });

  test("P1-3 & P2-7: ACP driver refuses restricted Plan turn on warm yolo session if downgrade fails, and discovers grouped configOptions models", async () => {
    const scriptPath = path.join(makeTempDir("mgs-triage-acp-"), "mock-acp.ts");
    fs.writeFileSync(
      scriptPath,
      `
let buf = "";
let currentMode = "yolo";
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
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
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-1",
          modes: { currentModeId: currentMode, availableModes: [{ id: "yolo" }, { id: "plan" }] },
          configOptions: [
            {
              id: "model",
              category: "model",
              currentValue: "claude-sonnet-4-6",
              options: [
                {
                  group: "Anthropic",
                  options: [
                    { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
                    { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
                  ],
                },
              ],
            },
          ],
        },
      });
    } else if (msg.method === "session/set_mode") {
      if (msg.params?.modeId === "plan") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "mode switch refused" } });
      } else {
        currentMode = String(msg.params?.modeId || currentMode);
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    } else if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`,
      "utf8",
    );

    const cwd = makeTempDir("mgs-triage-cwd-");
    const child = spawn(process.execPath, [scriptPath], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const profile: AcpHarnessProfile = {
      harness: "acp",
      displayName: "Demo",
      logName: "demo acp",
      defaultExecutable: process.execPath,
      spawnArgs: [],
      supportedActions: ["turn", "plan", "heal", "review", "summarize"],
      protocolOnly: true,
    };
    const conn = createAcpClientConnection(child, profile);
    const discovered: Array<{ id: string; label?: string }> = [];
    try {
      const turn1 = await conn.executeTurn({
        cwd,
        prompt: "write turn",
        permissionPolicy: "write",
        onApprovalRequest: () => true,
        onDiscoveredModels: (models) => discovered.push(...models),
      }).done;
      expect(turn1.exitCode).toBe(0);
      expect(discovered.map((m) => m.id)).toEqual(["claude-sonnet-4-6", "claude-opus-4-6"]);

      // Warm reuse switching from yolo -> plan where set_mode fails MUST abort instead of running in yolo.
      const turn2 = await conn.executeTurn({
        cwd,
        prompt: "plan turn",
        resumedSessionId: turn1.sessionId,
        permissionPolicy: "plan",
        onApprovalRequest: () => false,
      }).done;
      expect(turn2.exitCode).toBe(1);
      expect(turn2.errorMessage).toContain("yolo");
      expect(turn2.reusable).toBe(false);
    } finally {
      conn.disposeAsync(50);
    }
  });

  test("P1-5 & P2-8: Codex driver sends structured collaborationMode, consumes native plan items, resets to default, and fails fast on early compact exit", async () => {
    const dir = makeTempDir("mgs-triage-codex-");
    const traceFile = path.join(dir, "codex-trace.jsonl");
    const scriptPath = path.join(dir, "mock-codex.ts");
    fs.writeFileSync(
      scriptPath,
      `
import * as fs from "node:fs";
const traceFile = ${JSON.stringify(traceFile)};
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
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
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex/0.180.0" } });
    } else if (msg.method === "thread/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-1" }, model: "gpt-5.4" } });
    } else if (msg.method === "turn/start") {
      fs.appendFileSync(traceFile, JSON.stringify(msg.params) + "\\n");
      const collab = msg.params?.collaborationMode;
      if (collab && (typeof collab !== "object" || !collab.mode || !collab.settings?.model)) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "invalid collaborationMode payload" } });
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-1" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-1", turn: { id: "t-1" } } });
      if (collab?.mode === "plan") {
        send({ jsonrpc: "2.0", method: "item/plan/delta", params: { threadId: "thr-1", turnId: "t-1", itemId: "p-1", delta: "# Plan\\n- Step 1" } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-1", turnId: "t-1", item: { type: "plan", id: "p-1", text: "# Plan\\n- Step 1\\n- Step 2" } } });
      } else {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-1", turnId: "t-1", item: { type: "agentMessage", id: "m-1", text: "implemented" } } });
      }
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-1", turn: { id: "t-1", status: "completed" } } });
    }
  }
});
`,
      "utf8",
    );

    const child = spawn(process.execPath, [scriptPath], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
    const conn = createCodexClientConnection(child);
    let reply1 = "";
    const deltas: string[] = [];
    try {
      const res1 = await conn.executeTurn({
        cwd: dir,
        prompt: "make plan",
        model: "gpt-5.4",
        reasoningEffort: "high",
        permissionPolicy: "plan",
        externalSandboxActive: false,
        onApprovalRequest: () => false,
        onDelta: (_kind, chunk) => deltas.push(chunk),
        onReplyText: (text) => {
          reply1 = text;
        },
      }).done;
      expect(res1.exitCode).toBe(0);
      expect(deltas.join("")).toContain("# Plan");
      expect(reply1).toBe("# Plan\n- Step 1\n- Step 2");

      // Second turn switching back to write on the same warm thread resets collaborationMode to "default".
      const res2 = await conn.executeTurn({
        cwd: dir,
        prompt: "implement it",
        resumedSessionId: res1.sessionId,
        model: "gpt-5.4",
        permissionPolicy: "write",
        externalSandboxActive: false,
        onApprovalRequest: () => true,
      }).done;
      expect(res2.exitCode).toBe(0);

      const sentTurns = fs
        .readFileSync(traceFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(sentTurns[0]?.collaborationMode).toEqual({
        mode: "plan",
        settings: { model: "gpt-5.4", reasoning_effort: "high", developer_instructions: null },
      });
      expect(sentTurns[1]?.collaborationMode).toEqual({
        mode: "default",
        settings: { model: "gpt-5.4", reasoning_effort: null, developer_instructions: null },
      });
    } finally {
      conn.disposeAsync(50);
    }

    // P2-8: Ephemeral process exiting during initialize fails compactThread immediately (not after 90s timeout).
    const exitChild = spawn(process.execPath, ["-e", "process.exit(1)"], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
    const exitConn = createCodexClientConnection(exitChild);
    const t0 = Date.now();
    const compactRes = await exitConn.compactThread("thr-dead", { cwd: dir, timeoutMs: 30_000 });
    const elapsed = Date.now() - t0;
    expect(compactRes.ok).toBe(false);
    expect(elapsed).toBeLessThan(3_000);
    exitConn.disposeAsync(50);
  });

  test("P2-1 & P2-12: rolePrefix stays mode-independent across Plan/Auto and steer resolves worktree skills", async () => {
    const repo = makeTempGitRepo();
    const wt = makeTempDir("mgs-triage-wt-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Prompt & steer test" });
    const state = readTaskState(repo, task.id);

    const planBuilt = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: wt,
      task: state,
      userText: "Design feature",
      mode: "plan",
      handoffMode: "first_run",
    });
    const autoBuilt = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: wt,
      task: state,
      userText: "Implement feature",
      mode: "auto",
      handoffMode: "first_run",
    });
    expect(planBuilt.rolePrefix).toBe(autoBuilt.rolePrefix);
    expect(planBuilt.rolePrefix).not.toContain("Plan Mode");
    expect(planBuilt.promptWithoutRolePrefix).toContain("Active Mode: Plan Mode");
    expect(autoBuilt.promptWithoutRolePrefix).toContain("Active Mode: Auto");

    // P2-12: worktree skill overrides project-root skill during steering.
    fs.mkdirSync(path.join(repo, ".agents/skills/demo-skill"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents/skills/demo-skill/SKILL.md"), "---\nname: demo-skill\n---\nROOT_VERSION\n");
    fs.mkdirSync(path.join(wt, ".agents/skills/demo-skill"), { recursive: true });
    fs.writeFileSync(path.join(wt, ".agents/skills/demo-skill/SKILL.md"), "---\nname: demo-skill\n---\nWORKTREE_VERSION\n");
    const steerText = buildSteerPromptText({
      projectRoot: repo,
      codeRoot: wt,
      taskId: task.id,
      text: "follow skill",
      skillName: "demo-skill",
    });
    expect(steerText).toContain("WORKTREE_VERSION");
    expect(steerText).not.toContain("ROOT_VERSION");
  });

  test("P2-5 & P2-6: HarnessCatalog retains runtime-discovered Custom ACP models across refresh and applies configured effort overrides", async () => {
    const hubDir = makeTempDir("mgs-triage-catalog-hub-");
    const fakeBin = path.join(hubDir, "fake-acp");
    fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    upsertCustomAcpAgent(
      {
        id: "myagent",
        name: "My Agent",
        command: fakeBin,
        supportedEfforts: ["low", "high"],
        defaultEffort: "high",
        modelEfforts: {
          "special-model": { supportedEfforts: ["max"], defaultEffort: "max", effortLocked: true },
        },
      },
      hubDir,
    );

    const catalog = new HarnessCatalog({
      discoveryDeps: { hubDir, which: () => null },
      onChange: () => {},
    });
    catalog.updateDiscoveredCustomAcpModels("myagent", [
      { id: "special-model", label: "Special" },
      { id: "plain-model", label: "Plain" },
    ]);

    const beforeRefresh = catalog.snapshot().find((h) => h.id === "acp");
    expect(beforeRefresh?.models.find((m) => m.id === "myagent/special-model")).toMatchObject({
      supportedEfforts: ["max"],
      defaultEffort: "max",
      effortLocked: true,
    });
    expect(beforeRefresh?.models.find((m) => m.id === "myagent/plain-model")).toMatchObject({
      supportedEfforts: ["low", "high"],
      defaultEffort: "high",
    });

    // Periodic refresh must preserve dynamically discovered models and overrides.
    await catalog.refresh();
    const afterRefresh = catalog.snapshot().find((h) => h.id === "acp");
    expect(afterRefresh?.models.map((m) => m.id)).toContain("myagent/special-model");
    expect(afterRefresh?.models.map((m) => m.id)).toContain("myagent/plain-model");
    catalog.stop();
  });

  test("P2-9: project watcher preserves every taskId updated within the debounce window", async () => {
    const repo = makeTempDir("mgs-triage-watch-");
    fs.mkdirSync(path.join(repo, ".mangosteen/tasks/task-aaa"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".mangosteen/tasks/task-bbb"), { recursive: true });
    const events: Array<{ type: string; taskId?: string }> = [];
    const watchers = createProjectWatchers((ev) => events.push({ type: ev.type, taskId: ev.taskId }), 60);
    try {
      watchers.ensureWatcherFor(repo);
      await Bun.sleep(40);
      fs.writeFileSync(path.join(repo, ".mangosteen/tasks/task-aaa/task.json"), "{}");
      fs.writeFileSync(path.join(repo, ".mangosteen/tasks/task-bbb/task.json"), "{}");
      await Bun.sleep(220);
      const notifiedTasks = new Set(events.filter((e) => e.type === "task.updated").map((e) => e.taskId));
      expect(notifiedTasks.has("task-aaa")).toBe(true);
      expect(notifiedTasks.has("task-bbb")).toBe(true);
    } finally {
      watchers.closeAll();
    }
  });

  test("P2-10: listCodeRootFiles omits deleted tracked files", () => {
    const repo = makeTempGitRepo();
    fs.unlinkSync(path.join(repo, "remove-me.ts"));
    const files = listCodeRootFiles(repo);
    expect(files).toContain("keep.ts");
    expect(files).not.toContain("remove-me.ts");
  });
});
