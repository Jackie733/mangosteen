import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTask, createTaskWorktree, getTask, initProject, taskRunsDir } from "../../src/core/engine.ts";
import { isProcessAlive } from "../../src/core/fs.ts";
import { AGY_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import {
  computeEnvSignature,
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_WARM_WORKER_HARNESSES,
  ProtocolWorkerPool,
  resolveIdleTtlMsFromEnv,
} from "../../src/hub/executor/worker_pool.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];
const activeExecutors: HubExecutor[] = [];
const activePools: ProtocolWorkerPool[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(): string {
  const dir = makeTempDir("mgs-pool-repo-");
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  Bun.spawnSync(["git", "add", "."], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: dir });
  return dir;
}

function writeMockPoolAcpBinary(binPath: string, traceFilePath: string): void {
  const script = `#!${process.execPath}
import * as fs from "node:fs";

const traceFile = ${JSON.stringify(traceFilePath)};
const failMode = process.env.MOCK_POOL_FAIL || "";

function record(entry: Record<string, unknown>) {
  fs.appendFileSync(traceFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n", "utf8");
}

record({ event: "spawn", argv: process.argv.slice(2), hasRunId: Boolean(process.env.MANGOSTEEN_RUN_ID), hasWorkerId: Boolean(process.env.MANGOSTEEN_WORKER_ID) });

const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let sessionCounter = 0;
let currentModel = "gemini-4-neon";
let currentEffort = "medium";

function configOptions() {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

function handleMsg(msg: Record<string, unknown>) {
  const id = msg.id;
  const method = String(msg.method || "");
  const params = (msg.params || {}) as Record<string, unknown>;

  if (method === "initialize") {
    record({ event: "initialize" });
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, additionalDirectories: {} } },
      },
    });
    return;
  }

  if (method === "session/new") {
    sessionCounter += 1;
    const sid = "sess-" + process.pid + "-" + sessionCounter;
    record({ event: "session/new", sessionId: sid });
    send({
      jsonrpc: "2.0",
      id,
      result: { sessionId: sid, configOptions: configOptions() },
    });
    return;
  }

  if (method === "session/resume") {
    const sid = String(params.sessionId || "sess-resumed");
    record({ event: "session/resume", sessionId: sid });
    if (failMode === "resume_error") {
      send({ jsonrpc: "2.0", id, error: { code: -32004, message: "session expired" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: { sessionId: sid, configOptions: configOptions() },
    });
    return;
  }

  if (method === "session/set_config_option") {
    const configId = String(params.configId || "");
    const value = String(params.value || "");
    if (configId === "model") currentModel = value;
    if (configId === "thought_level") currentEffort = value;
    record({ event: "session/set_config_option", configId, value });
    send({ jsonrpc: "2.0", id, result: { configOptions: configOptions() } });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const promptBlocks = Array.isArray(params.prompt) ? (params.prompt as Array<Record<string, unknown>>) : [];
    const promptText = promptBlocks
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => String(b.text))
      .join("\\n");
    record({ event: "session/prompt", sessionId: sid, promptText });
    if (failMode === "rpc_error") {
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "simulated rpc failure" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "reply from pid " + process.pid + " effort=" + currentEffort },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
    });
    return;
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      handleMsg(JSON.parse(line));
    } catch {
      // ignore
    }
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
}

function readTrace(tracePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(tracePath)) return [];
  return fs
    .readFileSync(tracePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForIdle(executor: HubExecutor, root: string, taskId: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!executor.isTaskBusy(root, taskId)) return;
    await Bun.sleep(15);
  }
  throw new Error(`Timed out waiting for task ${taskId} to settle`);
}

function makeAgyHarnesses(binPath: string): HarnessInfo[] {
  return [
    {
      id: "agy",
      label: "AGY",
      subscription: "test",
      detectedAt: Date.now(),
      installed: true,
      executable: binPath,
      defaultModel: "gemini-4-neon",
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          tier: "sota",
          source: "detected",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
      ],
    },
  ];
}

afterEach(async () => {
  delete process.env.MOCK_POOL_FAIL;
  while (activeExecutors.length > 0) {
    await activeExecutors.pop()!.shutdownAll();
  }
  while (activePools.length > 0) {
    activePools.pop()!.shutdownAll();
  }
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("ProtocolWorkerPool & warm ACP worker reuse", () => {
  test("reuses warm ACP worker across turns (0 re-spawn, 0 re-init, 0ms settle) and hot-switches reasoningEffort", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-pool-bin-");
    const tracePath = path.join(binDir, "trace.jsonl");
    const binPath = path.join(binDir, "mock-agy");
    writeMockPoolAcpBinary(binPath, tracePath);

    await initProject(repo, { privacyMode: "local" });
    const task = await createTask(repo, { title: "Warm reuse test", mode: "auto" });
    await createTaskWorktree(repo, task.id);

    const events: Array<Record<string, unknown>> = [];
    const executor = new HubExecutor({
      initialHarnesses: makeAgyHarnesses(binPath),
      workerPoolOptions: { registryFilePath: null },
      onBroadcast: (ev) => events.push(ev),
    });
    activeExecutors.push(executor);

    // Turn 1: cold_spawn
    const t1 = await executor.dispatchTaskTurn(repo, task.id, {
      text: "First turn",
      mode: "auto",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
    });
    await waitForIdle(executor, repo, task.id);
    expect(executor.getWorkerPoolStats().idle).toBe(1);

    // Turn 2: warm_reuse (same PID, zero initialize/session/resume, fast settlement)
    const t2Start = Date.now();
    const t2 = await executor.dispatchTaskTurn(repo, task.id, {
      text: "Second turn",
      mode: "auto",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
    });
    await waitForIdle(executor, repo, task.id);
    const t2Elapsed = Date.now() - t2Start;
    expect(t2Elapsed).toBeLessThan(1200);

    // Turn 3: change reasoningEffort medium -> high on same warm worker
    const t3 = await executor.dispatchTaskTurn(repo, task.id, {
      text: "Third turn high effort",
      mode: "auto",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" },
    });
    await waitForIdle(executor, repo, task.id);

    const trace = readTrace(tracePath);
    const spawns = trace.filter((e) => e.event === "spawn");
    const inits = trace.filter((e) => e.event === "initialize");
    const resumes = trace.filter((e) => e.event === "session/resume");
    const prompts = trace.filter((e) => e.event === "session/prompt");
    const configChanges = trace.filter((e) => e.event === "session/set_config_option");

    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.hasRunId).toBe(false);
    expect(spawns[0]!.hasWorkerId).toBe(true);
    expect(inits).toHaveLength(1);
    expect(resumes).toHaveLength(0);
    expect(prompts).toHaveLength(3);
    expect(new Set(prompts.map((p) => p.pid)).size).toBe(1);
    expect(configChanges.some((c) => c.configId === "thought_level" && c.value === "high")).toBe(true);

    const ctx1 = executor.readRunContext(repo, task.id, t1.runId!);
    const ctx2 = executor.readRunContext(repo, task.id, t2.runId!);
    const ctx3 = executor.readRunContext(repo, task.id, t3.runId!);
    expect(ctx1?.workerMode).toBe("cold_spawn");
    expect(ctx2?.workerMode).toBe("warm_reuse");
    expect(ctx3?.workerMode).toBe("warm_reuse");
    expect(typeof ctx2?.protocolSetupMs).toBe("number");

    // Verify run.phase emitted warm_reuse awaiting_first_token on turn 2
    const warmPhases = events.filter(
      (ev) => ev.type === "run.phase" && ev.runId === t2.runId && ev.phase === "awaiting_first_token",
    );
    expect(warmPhases.length).toBeGreaterThanOrEqual(1);
    expect(warmPhases[0]!.workerMode).toBe("warm_reuse");

    const latest = getTask(repo, task.id);
    const assistantReplies = latest.state.messages.filter((m) => m.role === "assistant");
    expect(assistantReplies).toHaveLength(3);
    expect(assistantReplies[2]!.text).toContain("effort=high");
  });

  test("evicts warm worker on /compact and taints/destroys on RPC error", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-pool-evict-");
    const tracePath = path.join(binDir, "trace.jsonl");
    const binPath = path.join(binDir, "mock-agy");
    writeMockPoolAcpBinary(binPath, tracePath);

    await initProject(repo, { privacyMode: "local" });
    const task = await createTask(repo, { title: "Evict test", mode: "auto" });
    await createTaskWorktree(repo, task.id);

    const executor = new HubExecutor({
      initialHarnesses: makeAgyHarnesses(binPath),
      workerPoolOptions: { registryFilePath: null },
    });
    activeExecutors.push(executor);

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Before compact",
      mode: "auto",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
    });
    await waitForIdle(executor, repo, task.id);
    expect(executor.getWorkerPoolStats().idle).toBe(1);

    // /compact with focus argument uses Tier-3 deterministic compaction and evicts the warm worker immediately
    const compactRes = await executor.dispatchTaskTurn(repo, task.id, { text: "/compact focus on auth" });
    expect(compactRes.kind).toBe("compacted");
    expect(executor.getWorkerPoolStats().total).toBe(0);

    // Next turn cold-spawns a new PID with a brand-new session/new
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "After compact",
      mode: "auto",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
    });
    await waitForIdle(executor, repo, task.id);

    const traceAfterCompact = readTrace(tracePath);
    const spawns = traceAfterCompact.filter((e) => e.event === "spawn");
    const newSessions = traceAfterCompact.filter((e) => e.event === "session/new");
    expect(spawns).toHaveLength(2);
    expect(spawns[0]!.pid).not.toBe(spawns[1]!.pid);
    expect(newSessions).toHaveLength(2);
    expect(newSessions[0]!.sessionId).not.toBe(newSessions[1]!.sessionId);

    // RPC error taints & destroys worker instead of returning it to idle
    process.env.MOCK_POOL_FAIL = "rpc_error";
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Trigger rpc error",
      mode: "auto",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
    });
    await waitForIdle(executor, repo, task.id);
    expect(executor.getWorkerPoolStats().total).toBe(0);
  });

  test("enforces sandboxSignature isolation, single-slot task replacement, LRU cap, and idle TTL", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-pool-unit-");
    const tracePath = path.join(binDir, "trace.jsonl");
    const binPath = path.join(binDir, "mock-agy");
    writeMockPoolAcpBinary(binPath, tracePath);

    const pool = new ProtocolWorkerPool({
      enabledHarnesses: new Set(["agy"]),
      maxIdlePerHarness: { agy: 1 },
      maxIdleGlobal: 2,
      idleTtlMs: 220,
      registryFilePath: null,
    });
    activePools.push(pool);

    const envSigA = computeEnvSignature({ TEST_PROFILE: "a" });
    const envSigB = computeEnvSignature({ TEST_PROFILE: "b" });
    expect(envSigA).not.toBe(envSigB);

    // Acquire worker for task-a with TEST_PROFILE=a, then release to idle
    const w1 = pool.acquire({
      harness: "agy",
      profile: AGY_ACP_PROFILE,
      root: repo,
      taskId: "task-a",
      codeRoot: repo,
      command: binPath,
      args: ["acp"],
      env: { ...process.env, TEST_PROFILE: "a" },
    });
    expect(w1.workerMode).toBe("cold_spawn");
    // Mark connection initialized by running one quick turn so isReusable() becomes true
    const turn1 = w1.worker.connection.executeTurn({
      cwd: repo,
      prompt: "hi",
      permissionPolicy: "write",
      onApprovalRequest: () => true,
    });
    expect((await turn1.done).exitCode).toBe(0);
    pool.release(w1.worker.id, { healthy: true });
    expect(pool.snapshotStats().idle).toBe(1);

    // Switching task-a to a different env MUST NOT reuse old worker and MUST evict old slot
    const w2 = pool.acquire({
      harness: "agy",
      profile: AGY_ACP_PROFILE,
      root: repo,
      taskId: "task-a",
      codeRoot: repo,
      command: binPath,
      args: ["acp"],
      env: { ...process.env, TEST_PROFILE: "b" },
    });
    expect(w2.workerMode).toBe("cold_spawn");
    expect(w2.worker.id).not.toBe(w1.worker.id);
    expect(pool.snapshotStats().idle).toBe(0);
    expect(pool.snapshotStats().leased).toBe(1);

    const turn2 = w2.worker.connection.executeTurn({
      cwd: repo,
      prompt: "plan",
      permissionPolicy: "write",
      onApprovalRequest: () => true,
    });
    expect((await turn2.done).exitCode).toBe(0);
    pool.release(w2.worker.id, { healthy: true });
    expect(pool.snapshotStats().idle).toBe(1);

    // Acquire task-b and release -> maxIdlePerHarness=1 evicts task-a via LRU
    const w3 = pool.acquire({
      harness: "agy",
      profile: AGY_ACP_PROFILE,
      root: repo,
      taskId: "task-b",
      codeRoot: repo,
      command: binPath,
      args: ["acp"],
      env: { ...process.env, TEST_PROFILE: "a" },
    });
    const turn3 = w3.worker.connection.executeTurn({
      cwd: repo,
      prompt: "task b",
      permissionPolicy: "write",
      onApprovalRequest: () => true,
    });
    expect((await turn3.done).exitCode).toBe(0);
    pool.release(w3.worker.id, { healthy: true });
    expect(pool.snapshotStats().idle).toBe(1);

    // Wait past idleTtlMs (220ms) -> auto-disposed
    await Bun.sleep(320);
    expect(pool.snapshotStats().total).toBe(0);
  });

  test("switching Auto -> Plan replaces an ACP worker with no verified plan mode", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-pool-plan-");
    const tracePath = path.join(binDir, "trace.jsonl");
    const binPath = path.join(binDir, "mock-agy");
    writeMockPoolAcpBinary(binPath, tracePath);

    await initProject(repo, { privacyMode: "local" });
    const task = await createTask(repo, { title: "Auto to Plan test", mode: "auto" });
    await createTaskWorktree(repo, task.id);

    const executor = new HubExecutor({
      initialHarnesses: makeAgyHarnesses(binPath),
      workerPoolOptions: { registryFilePath: null },
    });
    activeExecutors.push(executor);

    // This mock advertises no mode switch. A write worker cannot serve the restricted turn.
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Auto turn",
      mode: "auto",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
    });
    await waitForIdle(executor, repo, task.id);

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "/plan draft a plan",
      mode: "plan",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
    });
    await waitForIdle(executor, repo, task.id);

    const localSpawns = readTrace(tracePath).filter((e) => e.event === "spawn");
    expect(localSpawns).toHaveLength(2);
    expect(readTrace(tracePath).filter(e => e.event === "session/new")).toHaveLength(2);
    expect(executor.getWorkerPoolStats().idle).toBeLessThanOrEqual(1);
  });

  test("kills surviving same-pgid descendants when ACP leader exits first on cancel and clears registry only after cleanup", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-pool-cancel-pgid-");
    const descendantPidFile = path.join(binDir, "descendant.pid");
    const registryPath = path.join(binDir, "warm-workers.json");
    const binPath = path.join(binDir, "mock-agy-descendant");

    const script = `#!${process.execPath}
import { spawn } from "node:child_process";
import * as fs from "node:fs";

const descendantPidFile = ${JSON.stringify(descendantPidFile)};
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";

process.stdin.on("end", () => {
  // 模拟 ACP 组长收到 stdin EOF 后立即退出，但遗留同进程组后代工具进程仍在运行。
  process.exit(0);
});

function handleMsg(msg: Record<string, unknown>) {
  const id = msg.id;
  const method = String(msg.method || "");
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
    });
    return;
  }
  if (method === "session/new") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "sess-pgid-1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          },
        ],
      },
    });
    return;
  }
  if (method === "session/cancel") {
    // 组长在收到 session/cancel 时先自行退出，故意留下同进程组子进程。
    process.exit(0);
  }
  if (method === "session/prompt") {
    // 非 detached：子进程继承组长 PGID，并且保持存活 30s 除非进程组收到终止信号。
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    if (child.pid) {
      fs.writeFileSync(descendantPidFile, String(child.pid), "utf8");
    }
    child.unref();
    return;
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      handleMsg(JSON.parse(line));
    } catch {
      // ignore
    }
  }
});
`;
    fs.writeFileSync(binPath, script, { mode: 0o755 });

    await initProject(repo, { privacyMode: "local" });
    const task = await createTask(repo, { title: "Cancel pgid descendant test", mode: "auto" });
    await createTaskWorktree(repo, task.id);

    const executor = new HubExecutor({
      initialHarnesses: makeAgyHarnesses(binPath),
      workerPoolOptions: { registryFilePath: registryPath },
    });
    activeExecutors.push(executor);

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Spawn descendant tool",
      mode: "auto",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
    });

    // 等待组长派生出后台工具后代进程并记录其 PID
    let descendantPid = 0;
    const waitDeadline = Date.now() + 5_000;
    while (Date.now() < waitDeadline) {
      if (fs.existsSync(descendantPidFile)) {
        const parsed = Number(fs.readFileSync(descendantPidFile, "utf8").trim());
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          descendantPid = parsed;
          break;
        }
      }
      await Bun.sleep(20);
    }
    expect(descendantPid).toBeGreaterThan(0);
    expect(isProcessAlive(descendantPid)).toBe(true);
    expect(fs.existsSync(registryPath)).toBe(true);

    try {
      const cancelled = await executor.cancelTaskRun(repo, task.id);
      expect(cancelled).toBe(true);
      await waitForIdle(executor, repo, task.id);

      // 即使组长先退出，同进程组后代进程也必须被立即发送的 -pgid 信号终止，随后登记文件才被移除。
      const killDeadline = Date.now() + 3_000;
      while (Date.now() < killDeadline && (isProcessAlive(descendantPid) || fs.existsSync(registryPath))) {
        await Bun.sleep(30);
      }
      expect(isProcessAlive(descendantPid)).toBe(false);
      expect(fs.existsSync(registryPath)).toBe(false);
    } finally {
      if (descendantPid > 0 && isProcessAlive(descendantPid)) {
        try {
          process.kill(descendantPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });

  test("shutdownAll signals warm workers immediately and keeps registry until process group actually exits", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-pool-shutdown-reg-");
    const registryPath = path.join(binDir, "warm-workers.json");
    const sigtermMarker = path.join(binDir, "sigterm.seen");
    const binPath = path.join(binDir, "mock-agy-slow-term");

    const script = `#!${process.execPath}
import * as fs from "node:fs";

const sigtermMarker = ${JSON.stringify(sigtermMarker)};
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";

process.on("SIGTERM", () => {
  fs.writeFileSync(sigtermMarker, "received", "utf8");
  // 延迟 200ms 退出，验证 shutdownAll 同步发信号且在进程真正退出前不提前删登记。
  setTimeout(() => process.exit(0), 200);
});

function handleMsg(msg: Record<string, unknown>) {
  const id = msg.id;
  const method = String(msg.method || "");
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (method === "session/new") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "sess-shutdown-1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          },
        ],
      },
    });
    return;
  }
  if (method === "session/prompt") {
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      handleMsg(JSON.parse(line));
    } catch {
      // ignore
    }
  }
});
`;
    fs.writeFileSync(binPath, script, { mode: 0o755 });

    const pool = new ProtocolWorkerPool({
      enabledHarnesses: new Set(["agy"]),
      registryFilePath: registryPath,
    });
    activePools.push(pool);

    const acquired = pool.acquire({
      harness: "agy",
      profile: AGY_ACP_PROFILE,
      root: repo,
      taskId: "task-shutdown",
      codeRoot: repo,
      command: binPath,
      args: ["acp"],
      env: { ...process.env },
    });
    const workerPid = acquired.worker.child.pid!;
    const turn = acquired.worker.connection.executeTurn({
      cwd: repo,
      prompt: "hello",
      permissionPolicy: "write",
      onApprovalRequest: () => true,
    });
    expect((await turn.done).exitCode).toBe(0);
    pool.release(acquired.worker.id, { healthy: true });
    expect(fs.existsSync(registryPath)).toBe(true);

    // 同步调用 shutdownAll：应立即发 SIGTERM，同时因进程还在 200ms 退出窗口内，登记表必须尚未删除。
    pool.shutdownAll();
    expect(fs.existsSync(registryPath)).toBe(true);

    // 等待清理确认完成：进程已退出、收到 SIGTERM 且登记文件已干净移除。
    await pool.waitForDisposed(2_000);
    expect(fs.existsSync(sigtermMarker)).toBe(true);
    expect(isProcessAlive(workerPid)).toBe(false);
    expect(fs.existsSync(registryPath)).toBe(false);
  });

  test("defers fallbackFreshPrompt on native_resume so warm resume avoids scanning trace files until resume fails", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-pool-lazy-fallback-");
    const tracePath = path.join(binDir, "trace.jsonl");
    const binPath = path.join(binDir, "mock-agy");
    writeMockPoolAcpBinary(binPath, tracePath);

    await initProject(repo, { privacyMode: "local" });
    const task = await createTask(repo, { title: "Lazy fallback prompt test", mode: "auto" });
    await createTaskWorktree(repo, task.id);

    // 预先写入历史 trace，包含文件修改记录以验证回退 fresh_handoff 时确实会构造完整工作集。
    const runsDir = taskRunsDir(repo, task.id);
    fs.mkdirSync(runsDir, { recursive: true });
    const historicalTrace = path.join(runsDir, "run-hist-001.events.jsonl");
    fs.writeFileSync(
      historicalTrace,
      JSON.stringify({
        type: "tool.end",
        category: "write",
        filesTouched: ["src/lazy_marker.ts"],
      }) + "\n",
      "utf8",
    );

    const executor = new HubExecutor({
      initialHarnesses: makeAgyHarnesses(binPath),
      workerPoolOptions: { registryFilePath: null },
    });
    activeExecutors.push(executor);

    // Turn 1: 建立原生会话与温热进程
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "First turn",
      mode: "auto",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
    });
    await waitForIdle(executor, repo, task.id);

    // Turn 2: 热续聊命中，不应同步读取任何历史 `.events.jsonl` 来构造备用 fresh_handoff prompt
    const readSpy = spyOn(fs, "readFileSync");
    try {
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "Second warm turn",
        mode: "auto",
        runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
      });
      await waitForIdle(executor, repo, task.id);

      const traceReadsDuringWarmResume = readSpy.mock.calls.filter(([filePath]) =>
        String(filePath).endsWith(".events.jsonl"),
      );
      expect(traceReadsDuringWarmResume).toHaveLength(0);
    } finally {
      readSpy.mockRestore();
    }

    // 驱逐温热进程并模拟 session/resume 失败，验证惰性 fallbackFreshPrompt 会在确认续聊失败后构造并生效
    executor.evictTaskWorkers(repo, task.id, "test_resume_fallback");
    process.env.MOCK_POOL_FAIL = "resume_error";
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Third turn resume fails",
      mode: "auto",
      runnerOverride: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "medium" },
    });
    await waitForIdle(executor, repo, task.id);

    const prompts = readTrace(tracePath).filter((e) => e.event === "session/prompt");
    expect(prompts).toHaveLength(3);
    const fallbackSentPrompt = String(prompts[2]!.promptText || "");
    expect(fallbackSentPrompt).toContain("src/lazy_marker.ts");
    expect(fallbackSentPrompt).toContain("Third turn resume fails");
  });

  test("Slice 2.1-2.2: defaults to 20min TTL with env override, pools lead and summary separately and isolates each pinned review, and records protocolSetupMs", async () => {
    expect(DEFAULT_IDLE_TTL_MS).toBe(20 * 60_000);
    expect(DEFAULT_WARM_WORKER_HARNESSES.has("agy")).toBe(true);
    expect(DEFAULT_WARM_WORKER_HARNESSES.has("codex")).toBe(true);
    expect(resolveIdleTtlMsFromEnv("90000")).toBe(90_000);
    expect(resolveIdleTtlMsFromEnv(undefined)).toBe(DEFAULT_IDLE_TTL_MS);

    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-codex-pool-");
    const tracePath = path.join(binDir, "codex-trace.jsonl");
    const codexBin = path.join(binDir, "mock-codex");
    const codexScript = `#!${process.execPath}
import * as fs from "node:fs";

const traceFile = ${JSON.stringify(tracePath)};
function record(entry: Record<string, unknown>) {
  fs.appendFileSync(traceFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n", "utf8");
}
record({ event: "spawn", argv: process.argv.slice(2), cwd: process.cwd(),
  marker: process.env.MGS_TEST_PRIVATE_MARKER ?? null, hubRoot: process.env.MANGOSTEEN_ROOT ?? null,
  hidden: fs.existsSync(".env.local") || fs.existsSync(".git") });

const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let threadCounter = 0;
let turnCounter = 0;
let cumulativeInput = 0;
let cumulativeOutput = 0;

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
    const { id, method, params = {} } = msg;
    if (method === "initialize") {
      record({ event: "initialize" });
      send({ jsonrpc: "2.0", id, result: { serverInfo: { name: "mock-codex" } } });
      continue;
    }
    if (method === "thread/start") {
      threadCounter += 1;
      const tid = "codex-th-" + process.pid + "-" + threadCounter;
      record({ event: "thread/start", threadId: tid, sandbox: params.sandbox });
      send({ jsonrpc: "2.0", id, result: { thread: { id: tid } } });
      continue;
    }
    if (method === "thread/resume") {
      record({ event: "thread/resume", threadId: params.threadId });
      send({ jsonrpc: "2.0", id, result: { thread: { id: params.threadId } } });
      continue;
    }
    if (method === "turn/start") {
      turnCounter += 1;
      const tid = String(params.threadId || "codex-th-0");
      const turnId = "turn-" + turnCounter;
      const promptText = String((params.input && params.input[0] && params.input[0].text) || "");
      record({ event: "turn/start", threadId: tid, turnId, sandboxType: params.sandboxPolicy && params.sandboxPolicy.type });
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
      cumulativeInput += 1000;
      cumulativeOutput += 100;
      send({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: {
          threadId: tid,
          tokenUsage: {
            total: { inputTokens: cumulativeInput, cachedInputTokens: 600, outputTokens: cumulativeOutput, totalTokens: cumulativeInput + cumulativeOutput },
            last: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 100, totalTokens: 1100 },
          },
        },
      });
      const reply = promptText.includes("mangosteen-review")
        ? 'Review ok.\\n\`\`\`mangosteen-review\\n{"verdict":"pass","summary":"Looks solid","findings":[]}\\n\`\`\`'
        : promptText.includes("mangosteen-delivery")
          ? '\`\`\`mangosteen-delivery\\n{"subject":"feat: demo change","body":"- demo"}\\n\`\`\`'
          : "CODEX_OK_" + turnCounter;
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { item: { type: "agentMessage", id: "msg-" + turnCounter, text: reply } },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      continue;
    }
  }
});
`;
    fs.writeFileSync(codexBin, codexScript, { mode: 0o755 });

    await initProject(repo, { privacyMode: "local", checks: { commands: [] } });
    const task = await createTask(repo, { title: "Codex warm pool test", mode: "auto" });
    await createTaskWorktree(repo, task.id);
    const wtPath = getTask(repo, task.id).state.worktree.path!;

    const codexHarnesses: HarnessInfo[] = [
      {
        id: "codex",
        label: "Codex",
        subscription: "ChatGPT Plus",
        detectedAt: Date.now(),
        installed: true,
        executable: codexBin,
        defaultModel: "gpt-6.2-sol",
        models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", tier: "balanced", source: "detected" }],
      },
    ];

    const executor = new HubExecutor({
      initialHarnesses: codexHarnesses,
      workerPoolOptions: { registryFilePath: null },
    });
    activeExecutors.push(executor);

    // 1. Lead Turn 1 (cold_spawn) -> Lead Turn 2 (warm_reuse on same PID + hot thread, zero extra initialize/thread/resume!)
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Lead turn 1",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Lead turn 2",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    const afterLead = getTask(repo, task.id).state;
    expect(afterLead.runs).toHaveLength(2);
    // Token delta on Turn 2 must NOT double-count Turn 1's cumulative tokens!
    expect(afterLead.runs[0]?.usage?.totalTokens).toBe(1100);
    expect(afterLead.runs[1]?.usage?.totalTokens).toBe(1100);
    const ctx1 = executor.readRunContext(repo, task.id, afterLead.runs[0]!.id);
    const ctx2 = executor.readRunContext(repo, task.id, afterLead.runs[1]!.id);
    expect(ctx1?.workerMode).toBe("cold_spawn");
    expect(typeof ctx1?.protocolSetupMs).toBe("number");
    expect(ctx2?.workerMode).toBe("warm_reuse");
    expect(typeof ctx2?.protocolSetupMs).toBe("number");

    // Each opt-in pinned review owns its files and process. The lead remains warm.
    fs.writeFileSync(path.join(wtPath, "index.ts"), "export const v = 2;\n", "utf8");
    const previous = process.env.MGS_TEST_PRIVATE_MARKER;
    const prevPinned = process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
    process.env.MGS_TEST_PRIVATE_MARKER = "never-forward";
    process.env.MANGOSTEEN_REVIEW_PINNED_COPY = "1";
    fs.writeFileSync(path.join(wtPath, ".env.local"), "private");
    try {
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "/review",
        runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
      });
      await waitForIdle(executor, repo, task.id);

      await executor.dispatchTaskTurn(repo, task.id, {
        text: "/review check again",
        runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
      });
      await waitForIdle(executor, repo, task.id);

    } finally {
      if (previous === undefined) delete process.env.MGS_TEST_PRIVATE_MARKER;
      else process.env.MGS_TEST_PRIVATE_MARKER = previous;
      if (prevPinned === undefined) delete process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
      else process.env.MANGOSTEEN_REVIEW_PINNED_COPY = prevPinned;
    }

    const summary = await executor.summarizeDelivery(repo, task.id, {
      target: { harness: "codex", model: "gpt-6.2-sol" },
      force: true,
    });
    expect(summary.source).toBe("model");

    // Lead Turn 3 should STILL hit the original warm lead worker!
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Lead turn 3 after readonly runs",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    const events = readTrace(tracePath);
    const spawns = events.filter((e) => e.event === "spawn");
    const inits = events.filter((e) => e.event === "initialize");
    const threadStarts = events.filter((e) => e.event === "thread/start");
    const threadResumes = events.filter((e) => e.event === "thread/resume");

    // Lead, two pinned reviews and a summary.
    expect(spawns).toHaveLength(4);
    expect(spawns[1]!.pid).not.toBe(spawns[2]!.pid);
    expect(spawns[1]!.cwd).not.toBe(spawns[2]!.cwd);
    for (const child of spawns.slice(1, 3)) {
      expect(child).toMatchObject({ marker: null, hubRoot: null, hidden: false });
      expect(child.cwd).not.toBe(wtPath);
      expect(fs.existsSync(String(child.cwd))).toBeFalse();
    }
    expect(inits).toHaveLength(4);
    expect(threadResumes).toHaveLength(0);
    // 1 thread/start for lead + 3 separate fresh thread/starts for review #1, review #2, summarize!
    expect(threadStarts).toHaveLength(4);
    const readonlyThreads = threadStarts.filter((e) => e.sandbox === "read-only").map((e) => e.threadId);
    expect(new Set(readonlyThreads).size).toBe(3);

    const finalState = getTask(repo, task.id).state;
    const rev1Ctx = executor.readRunContext(repo, task.id, finalState.runs[2]!.id);
    const rev2Ctx = executor.readRunContext(repo, task.id, finalState.runs[3]!.id);
    const lead3Ctx = executor.readRunContext(repo, task.id, finalState.runs[5]!.id);
    expect(rev1Ctx?.workerMode).toBe("ephemeral");
    expect(rev2Ctx?.workerMode).toBe("ephemeral");
    expect(lead3Ctx?.workerMode).toBe("warm_reuse");
  });

  test("ACP Auto -> Plan keeps write and plan reuseKeys distinct across idle TTL cold resume and warm-expiry TOCTOU", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-pool-plan-isolation-");
    const tracePath = path.join(binDir, "trace.jsonl");
    const binPath = path.join(binDir, "mock-agy-modes");

    const script = `#!${process.execPath}
import * as fs from "node:fs";
const traceFile = ${JSON.stringify(tracePath)};
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const record = (entry: Record<string, unknown>) =>
  fs.appendFileSync(traceFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n", "utf8");
record({ event: "spawn" });
let buf = "";
let sessionCounter = 0;
let currentMode = "auto";
let currentModel = "gemini-4-neon";
let currentEffort = "medium";
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: currentEffort,
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];
const modes = {
  currentModeId: "auto",
  availableModes: [
    { id: "auto", name: "Auto" },
    { id: "plan", name: "Plan" },
  ],
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    const id = msg.id;
    const method = String(msg.method || "");
    const params = (msg.params || {}) as Record<string, unknown>;
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    } else if (method === "session/new") {
      sessionCounter += 1;
      const sid = "sess-" + process.pid + "-" + sessionCounter;
      record({ event: "session/new", sessionId: sid });
      send({ jsonrpc: "2.0", id, result: { sessionId: sid, configOptions: configOptions(), modes: { ...modes, currentModeId: currentMode } } });
    } else if (method === "session/resume") {
      const sid = String(params.sessionId || "");
      record({ event: "session/resume", sessionId: sid });
      send({ jsonrpc: "2.0", id, result: { sessionId: sid, configOptions: configOptions(), modes: { ...modes, currentModeId: currentMode } } });
    } else if (method === "session/set_config_option") {
      const configId = String(params.configId || "");
      const value = String(params.value || "");
      if (configId === "model") currentModel = value;
      if (configId === "thought_level") currentEffort = value;
      send({ jsonrpc: "2.0", id, result: { configOptions: configOptions() } });
    } else if (method === "session/set_mode") {
      currentMode = String(params.modeId || "auto");
      record({ event: "session/set_mode", modeId: currentMode });
      send({ jsonrpc: "2.0", id, result: {} });
    } else if (method === "session/prompt") {
      const sid = String(params.sessionId || "");
      record({ event: "session/prompt", sessionId: sid, mode: currentMode });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + currentMode } } },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
    fs.writeFileSync(binPath, script, { mode: 0o755 });

    await initProject(repo, { privacyMode: "local" });
    const task = await createTask(repo, { title: "ACP Auto Plan isolation", mode: "auto" });
    await createTaskWorktree(repo, task.id);

    const executor = new HubExecutor({
      initialHarnesses: makeAgyHarnesses(binPath).map((h) => ({ ...h, billingMode: "subscription" })),
      workerPoolOptions: { registryFilePath: null, idleTtlMs: 800 },
    });
    activeExecutors.push(executor);

    const waitForPoolEmpty = async (timeoutMs = 3_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && executor.getWorkerPoolStats().total > 0) {
        await Bun.sleep(40);
      }
      expect(executor.getWorkerPoolStats().total).toBe(0);
    };

    const target = { harness: "agy" as const, model: "gemini-4-neon", reasoningEffort: "medium" as const };

    // 1. Auto turn -> cold spawn PID1, persists writeKey cursor.
    await executor.dispatchTaskTurn(repo, task.id, { text: "Auto 1", mode: "auto", runnerOverride: target });
    await waitForIdle(executor, repo, task.id);
    const cursorAfterAuto = getTask(repo, task.id).state.providerSessions["lead::agy"]!;
    expect(cursorAfterAuto.lastSyncedMode).toBe("auto");
    expect(cursorAfterAuto.reuseKey).toBeTruthy();

    // 2. Plan turn while PID1 is warm -> warm reuses PID1 via session/set_mode("plan"),
    //    persisting a DISTINCT planKey (never aliasing writeKey).
    await executor.dispatchTaskTurn(repo, task.id, { text: "/plan Plan 1", mode: "plan", runnerOverride: target });
    await waitForIdle(executor, repo, task.id);
    const cursorAfterPlan = getTask(repo, task.id).state.providerSessions["lead::agy"]!;
    expect(cursorAfterPlan.lastSyncedMode).toBe("plan");
    expect(cursorAfterPlan.reuseKey).toBeTruthy();
    expect(cursorAfterPlan.reuseKey).not.toBe(cursorAfterAuto.reuseKey);

    const eventsAfterPlan = readTrace(tracePath);
    expect(eventsAfterPlan.filter((e) => e.event === "spawn")).toHaveLength(1);
    expect(eventsAfterPlan.some((e) => e.event === "session/set_mode" && e.modeId === "plan")).toBe(true);

    // 3. Wait for idle TTL to expire PID1 -> cold Plan -> Plan MUST preserve continuity (native_resume).
    await waitForPoolEmpty();

    await executor.dispatchTaskTurn(repo, task.id, { text: "/plan Plan 2 cold", mode: "plan", runnerOverride: target });
    await waitForIdle(executor, repo, task.id);
    const stateAfterColdPlan = getTask(repo, task.id).state;
    expect(stateAfterColdPlan.runs.at(-1)?.handoffMode).toBe("native_resume");
    expect(stateAfterColdPlan.providerSessions["lead::agy"]?.reuseKey).toBe(cursorAfterPlan.reuseKey);
    expect(readTrace(tracePath).some((e) => e.event === "session/resume" && e.sessionId === cursorAfterPlan.sessionId)).toBe(true);

    // 4. Wait for idle TTL again -> cold Plan -> Auto MUST NOT silently resume the plan cursor (fresh_handoff).
    await waitForPoolEmpty();

    await executor.dispatchTaskTurn(repo, task.id, { text: "Auto 2 cold", mode: "auto", runnerOverride: target });
    await waitForIdle(executor, repo, task.id);
    const stateAfterColdAuto = getTask(repo, task.id).state;
    expect(stateAfterColdAuto.runs.at(-1)?.handoffMode).toBe("fresh_handoff");
    expect(stateAfterColdAuto.providerSessions["lead::agy"]?.reuseKey).toBe(cursorAfterAuto.reuseKey);
    expect(stateAfterColdAuto.providerSessions["lead::agy"]?.lastSyncedMode).toBe("auto");

    // 5. TOCTOU: Warm Auto worker expires between startRunInternal and launchRun acquire ->
    //    MUST NOT throw 409 conflict; cleanly downgrades to cold fresh_handoff Plan turn.
    const supervisor = (executor as unknown as { supervisor: { launchRun: (...args: unknown[]) => Promise<unknown> } }).supervisor;
    const origLaunchRun = supervisor.launchRun.bind(supervisor);
    let evictedOnce = false;
    supervisor.launchRun = async (...args: unknown[]) => {
      if (!evictedOnce) {
        evictedOnce = true;
        executor.evictTaskWorkers(repo, task.id, "simulated_toctou_ttl");
      }
      return origLaunchRun(...args);
    };
    try {
      await executor.dispatchTaskTurn(repo, task.id, { text: "/plan TOCTOU safe", mode: "plan", runnerOverride: target });
      await waitForIdle(executor, repo, task.id);
    } finally {
      supervisor.launchRun = origLaunchRun;
    }
    const stateAfterToctou = getTask(repo, task.id).state;
    expect(stateAfterToctou.runs.at(-1)?.status).toBe("succeeded");
    expect(stateAfterToctou.runs.at(-1)?.handoffMode).toBe("fresh_handoff");
    expect(stateAfterToctou.providerSessions["lead::agy"]?.reuseKey).toBe(cursorAfterPlan.reuseKey);
    expect(stateAfterToctou.providerSessions["lead::agy"]?.lastSyncedMode).toBe("plan");
  }, 15_000);
});
