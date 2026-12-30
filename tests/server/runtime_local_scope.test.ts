import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createTask,
  ensureGeneralWorkspaceInitializedSync,
  initProject,
  recordTaskChecks,
} from "../../src/core/engine.ts";
import {
  nodeExportConfigPath,
  removeNodeExportConfig,
  writeNodeExportConfig,
} from "../../src/core/node_export.ts";
import {
  acquireRuntimeLease,
  ensureRuntimeId,
  runtimeIdPath,
} from "../../src/core/runtime_lease.ts";
import { GENERAL_WORKSPACE_ID } from "../../src/core/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import {
  createRegisteredNode,
  rotateRegisteredNodeToken,
  writeNodeClientConfig,
} from "../../src/hub/nodes/node_registry.ts";
import { startMangosteenNode } from "../../src/hub/nodes/node_runtime.ts";
import { NodeTunnelClient } from "../../src/hub/nodes/node_tunnel_client.ts";
import type { NodeRuntimeSnapshot } from "../../src/hub/nodes/types.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { createHubApiHandler } from "../../src/server/hub_api.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const stopCallbacks: Array<() => void | Promise<void>> = [];
const childProcesses: ChildProcess[] = [];
let prevHubDir: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(prefix = "mgs-repo-"): string {
  const repoRoot = makeTempDir(prefix);
  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "README.md"), "# Test Repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

function setupIsolatedHubDir(prefix = "mgs-hub-"): string {
  if (prevHubDir === undefined) {
    prevHubDir = process.env.MANGOSTEEN_HUB_DIR ?? "__UNSET__";
  }
  const dir = makeTempDir(prefix);
  process.env.MANGOSTEEN_HUB_DIR = dir;
  return dir;
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 5_000,
  intervalMs = 30,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw lastErr instanceof Error ? lastErr : new Error("Timed out waiting for condition");
}

/**
 * Spawns a real Mangosteen Runtime in a separate OS process with its own isolated `MANGOSTEEN_HUB_DIR`
 * and a controllable mock driver that emits real `run.delta` chunks and holds an elicitation open
 * until resolved via HTTP API.
 */
async function spawnAttachedChildRuntime(opts: {
  hubDir: string;
  repoRoot: string;
}): Promise<{
  url: string;
  port: number;
  projectId: string;
  runtimeId: string;
  child: ChildProcess;
  stop: () => Promise<void>;
}> {
  const projectRoot = path.resolve(import.meta.dir, "../..");
  const runnerScript = `
    import { createTask, initProject } from ${JSON.stringify(path.join(projectRoot, "src/core/engine.ts"))};
    import { HubExecutor } from ${JSON.stringify(path.join(projectRoot, "src/hub/executor.ts"))};
    import { RunDriverRegistry } from ${JSON.stringify(path.join(projectRoot, "src/hub/drivers/registry.ts"))};
    import { registerHubProject } from ${JSON.stringify(path.join(projectRoot, "src/hub/registry.ts"))};
    import { startMangosteenServer } from ${JSON.stringify(path.join(projectRoot, "src/server/index.ts"))};
    import { ensureRuntimeId } from ${JSON.stringify(path.join(projectRoot, "src/core/runtime_lease.ts"))};

    const repoRoot = process.env.MGS_TEST_REPO;
    const hubDir = process.env.MANGOSTEEN_HUB_DIR;
    await initProject(repoRoot, { name: "wsl-demo", privacyMode: "local" });
    const { project } = registerHubProject(repoRoot, { name: "wsl-demo", activate: true });

    const mockDriver = {
      id: "mock",
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false }),
      canHandle: () => true,
      resolveSpawn: () => ({
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        displayCommand: "mock-driver",
        stdioPipe: false,
      }),
      attach(child, options) {
        let cancelled = false;
        let finishResolve;
        const done = new Promise((resolve) => {
          finishResolve = resolve;
        });
        const finish = (res) => {
          try { child.kill("SIGTERM"); } catch {}
          finishResolve(res);
        };
        void (async () => {
          try {
            options.onActivity();
            options.onDelta("text", "wsl-stream-part-1 ");
            options.onDelta("text", "wsl-stream-part-2");
            if (options.prompt.includes("WAIT_ELICITATION") && options.onElicitationRequest) {
              const resp = await options.onElicitationRequest({
                message: "Approve WSL task?",
                fields: [],
              });
              if (cancelled) return;
              const reply = "elicit:" + resp.action;
              options.onDelta("text", " " + reply);
              options.onReplyText("wsl-stream-part-1 wsl-stream-part-2 " + reply);
            } else {
              options.onReplyText("wsl-stream-part-1 wsl-stream-part-2");
            }
            if (!cancelled) finish({ exitCode: 0 });
          } catch (err) {
            if (!cancelled) finish({ exitCode: 1, errorMessage: String(err) });
          }
        })();
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false },
          done,
          cancel() {
            cancelled = true;
            finish({ exitCode: null });
          },
          flush() {},
          readReplyTail() { return ""; },
        };
      },
    };

    const mockHarnesses = [
      {
        id: "codex",
        label: "Codex",
        subscription: "Mock",
        installed: true,
        executable: "/usr/bin/codex",
        models: [{ id: "gpt-5.2-codex", tier: "sota", source: "builtin", isFree: true }],
        defaultModel: "gpt-5.2-codex",
        detectedAt: Date.now(),
      },
    ];

    const executor = new HubExecutor({
      initialHarnesses: mockHarnesses,
      harnessProbe: async () => mockHarnesses,
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      hostname: "127.0.0.1",
      writeDiscovery: false,
      hubMode: true,
      executor,
    });

    const runtimeId = ensureRuntimeId(hubDir);
    process.stdout.write("READY:" + JSON.stringify({ url: server.url, port: server.port, projectId: project.id, runtimeId }) + "\\n");

    const shutdown = async () => {
      server.stop();
      await server.waitForShutdown?.();
      process.exit(0);
    };
    process.on("SIGTERM", () => { void shutdown(); });
    process.on("SIGINT", () => { void shutdown(); });
  `;

  const child = spawn(process.execPath, ["-e", runnerScript], {
    cwd: projectRoot,
    env: {
      ...process.env,
      MANGOSTEEN_HUB_DIR: opts.hubDir,
      MGS_TEST_REPO: opts.repoRoot,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  childProcesses.push(child);

  const ready = await new Promise<{ url: string; port: number; projectId: string; runtimeId: string }>(
    (resolve, reject) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for child runtime READY. stderr=${stderrBuf}`));
      }, 15_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split("\n");
        for (const line of lines) {
          if (line.startsWith("READY:")) {
            clearTimeout(timer);
            resolve(JSON.parse(line.slice("READY:".length)) as { url: string; port: number; projectId: string; runtimeId: string });
            return;
          }
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Child runtime exited prematurely (${code}). stderr=${stderrBuf}`));
      });
    },
  );

  const stop = async () => {
    if (child.exitCode !== null || child.killed) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
        resolve();
      }, 3_000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  };
  stopCallbacks.push(stop);

  return { ...ready, child, stop };
}

afterEach(async () => {
  for (const fn of stopCallbacks.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // Ignore cleanup errors.
    }
  }
  for (const child of childProcesses.splice(0)) {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
    }
  }
  if (prevHubDir === "__UNSET__") {
    delete process.env.MANGOSTEEN_HUB_DIR;
  } else if (prevHubDir !== undefined) {
    process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  }
  prevHubDir = undefined;
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  }
});

describe("M0 & M2 Runtime Identity, Local Scope, Outbound Export & Security Boundary", () => {
  test("exposes runtimeId, instanceNonce, and capabilities on /api/health and /api/hub/state, ignores node_export in --single mode, and fails closed on corrupt runtime.json", async () => {
    const hubDir = setupIsolatedHubDir("mgs-id-hub-");
    const repoRoot = makeTempGitRepo("mgs-id-repo-");

    // Acquire a runtime lease so runtime.lock holds a known instanceNonce.
    const lease = await acquireRuntimeLease(hubDir, { probeHealth: null });
    stopCallbacks.push(() => lease.release());

    // Pre-write a valid node_export.json + node_client.json to verify --single mode does NOT load it.
    writeNodeClientConfig(
      { hubUrl: "http://127.0.0.1:49999", nodeId: "single-test", token: "mgsn_secret_never_expose" },
      hubDir,
    );
    await writeNodeExportConfig({ hubUrl: "http://127.0.0.1:49999", nodeId: "single-test" }, hubDir);

    const singleServer = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    stopCallbacks.push(() => singleServer.stop());

    const health = (await (await fetch(`${singleServer.url}/api/health`)).json()) as {
      ok: boolean;
      runtimeId: string;
      instanceNonce: string;
      capabilities: string[];
    };
    expect(health.ok).toBe(true);
    expect(health.runtimeId).toBe(ensureRuntimeId(hubDir));
    expect(health.instanceNonce).toBe(lease.record.instanceNonce);
    expect(health.capabilities).toEqual(["runtime-id", "attached-runtime", "scope-local"]);

    const exportStatusRes = await fetch(`${singleServer.url}/api/hub/node-export`);
    expect(exportStatusRes.status).toBe(200);
    const exportStatus = (await exportStatusRes.json()) as Record<string, unknown>;
    expect(exportStatus).toEqual({
      enabled: false,
      connected: false,
      nodeId: null,
      hubUrl: null,
      error: null,
    });
    expect(JSON.stringify(exportStatus)).not.toContain("mgsn_secret_never_expose");

    // Reload in --single mode returns 501 capability_unsupported.
    const reloadSingle = await fetch(`${singleServer.url}/api/hub/node-export/reload`, { method: "POST" });
    expect(reloadSingle.status).toBe(501);

    singleServer.stop();
    lease.release();

    // Corrupt runtime.json fails closed with corrupt_record instead of regenerating.
    fs.writeFileSync(runtimeIdPath(hubDir), "{not valid json", "utf8");
    await expect(
      startMangosteenServer({
        root: repoRoot,
        port: 0,
        writeDiscovery: false,
        hubMode: true,
        executor: new HubExecutor({ initialHarnesses: [] }),
      }),
    ).rejects.toMatchObject({ code: "corrupt_record" });
  });

  test("compares default aggregated view vs scope=local for /api/hub/state (with inbox), /api/hub/attention, and /ws, making ZERO remote calls in scope=local", async () => {
    const hubDir = setupIsolatedHubDir("mgs-scope-hub-");
    const localRepo = makeTempGitRepo("mgs-scope-local-");
    await initProject(localRepo, { name: "local-app", privacyMode: "local" });
    const { project: localProj } = registerHubProject(localRepo, { name: "local-app", activate: true });

    // Create an attention task in local project (failed checks -> checks_failed) and one in __general__.
    const localTask = await createTask(localRepo, { title: "Local Failing Task", worktree: { enabled: false } });
    const checkNow = Date.now();
    await recordTaskChecks(localRepo, localTask.id, {
      id: "chk-snap-1",
      codeTreeHash: null,
      allPassed: false,
      ranAt: checkNow,
      results: [
        {
          id: "chk-1",
          checkId: "unit",
          name: "unit",
          command: "bun test",
          passed: false,
          exitCode: 1,
          timedOut: false,
          durationMs: 10,
          outputPreview: "fail",
          logPath: "checks/chk-1.log",
          ranAt: checkNow,
        },
      ],
    });
    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
    const generalTask = await createTask(generalRoot, { title: "General Attention Task", worktree: { enabled: false } });
    await recordTaskChecks(generalRoot, generalTask.id, {
      id: "chk-snap-2",
      codeTreeHash: null,
      allPassed: false,
      ranAt: checkNow,
      results: [
        {
          id: "chk-2",
          checkId: "check",
          name: "check",
          command: "echo fail",
          passed: false,
          exitCode: 1,
          timedOut: false,
          durationMs: 5,
          outputPreview: "fail",
          logPath: "checks/chk-2.log",
          ranAt: checkNow,
        },
      ],
    });

    const executor = new HubExecutor({ initialHarnesses: [] });
    const server: MangosteenServerHandle = await startMangosteenServer({
      root: localRepo,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    stopCallbacks.push(() => server.stop());

    const createdNode = createRegisteredNode({ id: "wsl", name: "Windows WSL" }, hubDir);
    const remoteRuntimeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const remoteSnapshot: NodeRuntimeSnapshot = {
      runtimeId: remoteRuntimeId,
      protocolVersion: 1,
      capabilities: ["runtime-id", "attached-runtime", "scope-local"],
      projects: [
        {
          id: "wsl-demo-1234",
          name: "wsl-demo",
          root: "/home/wsl/demo",
          initialized: true,
          isGitRepo: true,
          openCount: 1,
          attentionCount: 1,
          runningCount: 1,
          openTasks: [
            {
              id: "task-wsl001",
              title: "WSL Attention Task",
              status: "open",
              tier: "standard",
              branch: null,
              worktreePath: null,
              hasPlan: false,
              messageCount: 1,
              queuedCount: 0,
              checksAllPassed: false,
              reviewVerdict: null,
              hasDelivery: false,
              attentionReason: "checks_failed",
              derivedStatus: "checks_failed",
              isRunning: true,
              waitingElicitationCount: 1,
              updatedAt: Date.now(),
              createdAt: Date.now() - 1000,
              diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
            },
          ],
        },
      ],
      harnesses: [],
      activeRuns: [
        {
          id: "run-wsl-live-1",
          taskId: "task-wsl001",
          root: "/home/wsl/demo",
          projectId: "wsl-demo-1234",
          action: "turn",
          harness: "codex",
          model: "gpt-5.2-codex",
          status: "running",
          startedAt: Date.now(),
          endedAt: null,
          exitCode: null,
          durationMs: 0,
          waitingElicitationCount: 1,
        },
      ],
      pendingElicitations: [
        {
          elicitationId: "el-wsl-live-1",
          runId: "run-wsl-live-1",
          root: "/home/wsl/demo",
          projectId: "wsl-demo-1234",
          taskId: "task-wsl001",
          action: "turn",
          harness: "codex",
          message: "WSL needs input",
          fields: [],
          requestedAt: Date.now(),
        },
      ],
      activeCooldowns: [],
      poolCooldowns: {},
    };

    let remoteAttentionCalls = 0;
    const remoteClient = new NodeTunnelClient({
      hubUrl: server.url,
      nodeId: "wsl",
      token: createdNode.token,
      version: "7.5.0",
      runtimeId: remoteRuntimeId,
      capabilities: ["runtime-id", "attached-runtime", "scope-local"],
      getSnapshot: () => remoteSnapshot,
      handleHttp: async (req, url) => {
        if (req.method === "POST" && url.pathname.endsWith("/activate")) {
          return new Response(JSON.stringify({ activeProjectId: "wsl-demo-1234" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (req.method === "GET" && url.pathname === "/api/hub/attention") {
          remoteAttentionCalls += 1;
          return new Response(
            JSON.stringify({
              tasks: [
                {
                  id: "task-wsl001",
                  title: "WSL Attention Task",
                  derivedStatus: "needs_attention",
                  projectId: "wsl-demo-1234",
                  projectName: "wsl-demo",
                  workspaceKind: "project",
                },
              ],
              elicitations: [
                {
                  elicitationId: "el-wsl-live-1",
                  runId: "run-wsl-live-1",
                  taskId: "task-wsl001",
                  projectId: "wsl-demo-1234",
                  projectName: "wsl-demo",
                  workspaceKind: "project",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    stopCallbacks.push(() => remoteClient.stop());
    remoteClient.start();
    await remoteClient.waitUntilConnected(5_000);

    // Activate remote project so saved activeProjectId in hub.json points to wsl::wsl-demo-1234!
    const actRes = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent("wsl::wsl-demo-1234")}/activate`, {
      method: "POST",
    });
    expect(actRes.status).toBe(200);

    // 1. Compare GET /api/hub/state vs GET /api/hub/state?scope=local
    const aggregated = (await (await fetch(`${server.url}/api/hub/state?stats=1`)).json()) as {
      scope?: string;
      runtimeId: string;
      capabilities: string[];
      activeProjectId: string;
      nodes: Array<{ id: string }>;
      projects: Array<{ id: string; nodeId: string; runtimeId?: string }>;
      activeRuns: Array<{ id: string; nodeId: string }>;
      pendingElicitations: Array<{ elicitationId: string; nodeId: string }>;
      inbox?: unknown;
    };
    expect(aggregated.scope).toBeUndefined();
    expect(aggregated.runtimeId).toBe(ensureRuntimeId(hubDir));
    expect(aggregated.capabilities).toContain("scope-local");
    expect(aggregated.activeProjectId).toBe("wsl::wsl-demo-1234");
    expect(aggregated.nodes.map((n) => n.id)).toEqual(["local", "wsl"]);
    expect(aggregated.projects.map((p) => p.id)).toEqual([localProj.id, "wsl::wsl-demo-1234"]);
    expect(aggregated.projects.find((p) => p.id === "wsl::wsl-demo-1234")?.runtimeId).toBe(remoteRuntimeId);
    expect(aggregated.activeRuns.some((r) => r.id === "run-wsl-live-1")).toBe(true);
    expect(aggregated.pendingElicitations.some((e) => e.elicitationId === "el-wsl-live-1")).toBe(true);
    expect(aggregated.inbox).toBeUndefined();

    const localState = (await (await fetch(`${server.url}/api/hub/state?scope=local&stats=1`)).json()) as {
      scope: string;
      runtimeId: string;
      capabilities: string[];
      activeProjectId: string;
      generalWorkspace: { id: string; openTasks?: Array<{ id: string }> };
      nodes: Array<{ id: string; runtimeId?: string }>;
      projects: Array<{ id: string; nodeId: string; runtimeId?: string }>;
      activeRuns: Array<{ id: string; nodeId: string }>;
      pendingElicitations: Array<{ elicitationId: string; nodeId: string }>;
      inbox: {
        attention: Array<{ projectId: string; task: { id: string } }>;
        running: Array<{ projectId: string; task: { id: string } }>;
        allActive: Array<{ projectId: string; task: { id: string } }>;
        attentionCount: number;
        runningCount: number;
      };
    };
    expect(localState.scope).toBe("local");
    expect(localState.runtimeId).toBe(ensureRuntimeId(hubDir));
    expect(localState.capabilities).toContain("scope-local");
    // Must NEVER leak saved remote activeProjectId; falls back cleanly to local project.
    expect(localState.activeProjectId).toBe(localProj.id);
    expect(localState.nodes).toHaveLength(1);
    expect(localState.nodes[0]?.id).toBe("local");
    expect(localState.projects.map((p) => p.id)).toEqual([localProj.id]);
    expect(localState.generalWorkspace.id).toBe(GENERAL_WORKSPACE_ID);
    expect(localState.activeRuns).toHaveLength(0);
    expect(localState.pendingElicitations).toHaveLength(0);
    expect(localState.inbox.attentionCount).toBe(2);
    expect(localState.inbox.attention.map((i) => i.task.id).sort()).toEqual([generalTask.id, localTask.id].sort());
    expect(localState.inbox.attention.some((i) => i.projectId.includes("wsl::"))).toBe(false);

    // 2. Compare GET /api/hub/attention vs GET /api/hub/attention?scope=local
    remoteAttentionCalls = 0;
    const localAtt = (await (await fetch(`${server.url}/api/hub/attention?scope=local`)).json()) as {
      scope: string;
      runtimeId: string;
      tasks: Array<{ id: string; nodeId: string; projectId: string | null }>;
      elicitations: Array<{ elicitationId: string; nodeId: string }>;
    };
    expect(remoteAttentionCalls).toBe(0); // ZERO remote requests!
    expect(localAtt.scope).toBe("local");
    expect(localAtt.runtimeId).toBe(ensureRuntimeId(hubDir));
    expect(localAtt.tasks.map((t) => t.id).sort()).toEqual([generalTask.id, localTask.id].sort());
    expect(localAtt.tasks.every((t) => t.nodeId === "local")).toBe(true);
    expect(localAtt.elicitations).toHaveLength(0);

    const aggAtt = (await (await fetch(`${server.url}/api/hub/attention`)).json()) as {
      scope?: string;
      runtimeId: string;
      tasks: Array<{ id: string; nodeId: string; projectId: string | null }>;
      elicitations: Array<{ elicitationId: string; nodeId: string }>;
    };
    expect(remoteAttentionCalls).toBe(1);
    expect(aggAtt.scope).toBeUndefined();
    expect(aggAtt.tasks.some((t) => t.id === "task-wsl001" && t.projectId === "wsl::wsl-demo-1234")).toBe(true);
    expect(aggAtt.elicitations.some((e) => e.elicitationId === "el-wsl-live-1")).toBe(true);

    // 3. Direct unit assertion: createHubApiHandler makes ZERO calls to nodeTunnel in scope=local
    const forbiddenTunnel = new Proxy(
      {},
      {
        get(_target, prop) {
          throw new Error(`nodeTunnel.${String(prop)} must NOT be called for scope=local`);
        },
      },
    );
    const directHandler = createHubApiHandler({
      defaultRoot: localRepo,
      hubDir,
      hubMode: true,
      nodeTunnel: forbiddenTunnel as never,
      executor,
      reloadWebBundle: async () => ({ reloaded: false }),
      broadcastUi: () => {},
      ensureWatcherFor: () => {},
      handleProjectApi: async () => null,
    });
    const directStateRes = await directHandler(
      new Request("http://127.0.0.1/api/hub/state?scope=local"),
      new URL("http://127.0.0.1/api/hub/state?scope=local"),
      { isLocal: true },
    );
    expect(directStateRes.status).toBe(200);
    const directAttRes = await directHandler(
      new Request("http://127.0.0.1/api/hub/attention?scope=local"),
      new URL("http://127.0.0.1/api/hub/attention?scope=local"),
      { isLocal: true },
    );
    expect(directAttRes.status).toBe(200);
    directHandler.stop();

    // 4. Compare /ws (all) vs /ws?scope=local filtering BEFORE coalescing and on discrete events
    const wsBase = server.url.replace("http://", "ws://");
    const allEvents: Array<Record<string, unknown>> = [];
    const localEvents: Array<Record<string, unknown>> = [];
    const wsAll = new WebSocket(`${wsBase}/ws`);
    const wsLocal = new WebSocket(`${wsBase}/ws?scope=local`);
    stopCallbacks.push(() => {
      wsAll.close();
      wsLocal.close();
    });
    await Promise.all([
      new Promise<void>((resolve) => wsAll.addEventListener("open", () => resolve(), { once: true })),
      new Promise<void>((resolve) => wsLocal.addEventListener("open", () => resolve(), { once: true })),
    ]);
    wsAll.addEventListener("message", (evt) => allEvents.push(JSON.parse(String(evt.data)) as Record<string, unknown>));
    wsLocal.addEventListener("message", (evt) => localEvents.push(JSON.parse(String(evt.data)) as Record<string, unknown>));

    // Rule names and notifications stay on the loopback-only desktop stream.
    const autoResponse = await fetch(`${server.url}/api/hub/automations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Private local query", enabled: true, notify: true, schedule: { kind: "manual" },
        action: { kind: "ask", projectId: "removed-project", taskId: "task-missing", question: "local question" },
      }),
    });
    expect(autoResponse.status).toBe(201);
    const { rule } = await autoResponse.json() as { rule: { id: string } };
    const run = await fetch(`${server.url}/api/hub/automations/${rule.id}/run`, { method: "POST" });
    expect(run.status).toBe(202);
    await waitFor(() => localEvents.some((event) =>
      event.type === "automation.updated" && event.title === "Private local query" && event.attentionCount === 1));

    // Send remote stream deltas + remote discrete event
    remoteClient.sendEvent({ type: "run.delta", runId: "run-shared-id", kind: "text", projectId: "wsl-demo-1234", text: "remote-A " });
    remoteClient.sendEvent({ type: "run.delta", runId: "run-shared-id", kind: "text", projectId: "wsl-demo-1234", text: "remote-B" });
    remoteClient.sendEvent({ type: "task.updated", projectId: "wsl-demo-1234", taskId: "task-wsl001" });

    // Also trigger a local mutation (create a local task) -> must reach BOTH /ws and /ws?scope=local
    const newLocalTaskRes = await fetch(`${server.url}/api/tasks?project=${encodeURIComponent(localProj.id)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Local WS Check", useWorktree: false }),
    });
    expect(newLocalTaskRes.status).toBe(201);
    const createdLocalTask = (await newLocalTaskRes.json()) as { detail: { state: { id: string } } };

    // Also add a second registered node (local event carrying remote nodeId) -> must NOT reach /ws?scope=local
    await fetch(`${server.url}/api/hub/nodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "mac-mini", name: "Mac Mini" }),
    });

    await waitFor(
      () =>
        allEvents.some((e) => e.type === "run.delta" && e.nodeId === "wsl") &&
        allEvents.some((e) => e.type === "task.updated" && e.taskId === createdLocalTask.detail.state.id) &&
        localEvents.some((e) => e.type === "task.updated" && e.taskId === createdLocalTask.detail.state.id),
      3_000,
    );
    await new Promise((r) => setTimeout(r, 80));

    // Default /ws sees BOTH remote and local events.
    expect(allEvents.some((event) => event.type === "automation.updated")).toBe(false);
    expect(allEvents.some((e) => e.type === "run.delta" && e.nodeId === "wsl" && String(e.text).includes("remote-A"))).toBe(true);
    expect(allEvents.some((e) => e.type === "task.updated" && e.projectId === "wsl::wsl-demo-1234")).toBe(true);
    expect(allEvents.some((e) => e.type === "hub.updated" && e.nodeId === "mac-mini")).toBe(true);

    // /ws?scope=local sees local task event and ZERO remote node events!
    expect(localEvents.some((e) => e.type === "task.updated" && e.taskId === createdLocalTask.detail.state.id)).toBe(true);
    expect(localEvents.some((e) => e.nodeId && e.nodeId !== "local")).toBe(false);
    expect(localEvents.some((e) => typeof e.projectId === "string" && e.projectId.includes("::"))).toBe(false);
    expect(localEvents.some((e) => e.type === "run.delta" && String(e.text ?? "").includes("remote-"))).toBe(false);
  }, 15_000);

  test("two distinct homes with real WS: zero-UI-socket streaming, disable/re-enable survival (run + elicitation + PTY), reload edge cases, and attached security boundary", async () => {
    // 1. Start Primary Hub (Ubuntu) in-process with hubDirA
    const ubuntuHubDir = setupIsolatedHubDir("mgs-ubuntu-hub-");
    const ubuntuRepo = makeTempGitRepo("mgs-ubuntu-repo-");
    await initProject(ubuntuRepo, { name: "ubuntu-app", privacyMode: "local" });
    registerHubProject(ubuntuRepo, { name: "ubuntu-app", activate: true });

    const ubuntuServer = await startMangosteenServer({
      root: ubuntuRepo,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    stopCallbacks.push(() => ubuntuServer.stop());

    const wslReg = createRegisteredNode({ id: "wsl", name: "Windows WSL" }, ubuntuHubDir);

    // 2. Prepare distinct WSL home (hubDirB) with node_client.json + node_export.json BEFORE boot
    const wslHubDir = makeTempDir("mgs-wsl-hub-");
    const wslRepo = makeTempGitRepo("mgs-wsl-repo-");
    writeNodeClientConfig({ hubUrl: ubuntuServer.url, nodeId: "wsl", token: wslReg.token }, wslHubDir);
    await writeNodeExportConfig({ hubUrl: ubuntuServer.url, nodeId: "wsl" }, wslHubDir);

    // Subscribe to Ubuntu /ws BEFORE WSL connects so we observe live events from WSL while WSL has ZERO UI sockets!
    const ubuntuWsEvents: Array<Record<string, unknown>> = [];
    const ubuntuWs = new WebSocket(`${ubuntuServer.url.replace("http://", "ws://")}/ws`);
    stopCallbacks.push(() => ubuntuWs.close());
    await new Promise<void>((resolve) => ubuntuWs.addEventListener("open", () => resolve(), { once: true }));
    ubuntuWs.addEventListener("message", (evt) => {
      ubuntuWsEvents.push(JSON.parse(String(evt.data)) as Record<string, unknown>);
    });

    // 3. Spawn real WSL Runtime process (ZERO UI sockets connected to WSL!)
    const wsl = await spawnAttachedChildRuntime({ hubDir: wslHubDir, repoRoot: wslRepo });
    const scopedWslProjectId = `wsl::${wsl.projectId}`;

    // Wait until WSL connects to Ubuntu automatically on startup
    await waitFor(async () => {
      const st = (await (await fetch(`${ubuntuServer.url}/api/hub/state`)).json()) as {
        nodes: Array<{ id: string; online: boolean; runtimeId?: string; capabilities?: string[] }>;
      };
      return st.nodes.find((n) => n.id === "wsl" && n.online);
    }, 8_000);

    // Verify GET /api/hub/node-export on WSL exposes status and NEVER leaks token
    const exportStatus = (await (await fetch(`${wsl.url}/api/hub/node-export`)).json()) as {
      enabled: boolean;
      connected: boolean;
      nodeId: string | null;
      hubUrl: string | null;
      error: string | null;
    };
    expect(exportStatus).toEqual({
      enabled: true,
      connected: true,
      nodeId: "wsl",
      hubUrl: ubuntuServer.url,
      error: null,
    });
    expect(JSON.stringify(exportStatus)).not.toContain(wslReg.token);

    // Verify Ubuntu sees WSL runtimeId, capabilities, and runtimeId-annotated remote project
    const ubuntuState = (await (await fetch(`${ubuntuServer.url}/api/hub/state`)).json()) as {
      nodes: Array<{ id: string; online: boolean; runtimeId?: string; protocolVersion?: number; capabilities?: string[] }>;
      projects: Array<{ id: string; runtimeId?: string; nodeOnline: boolean }>;
    };
    const wslNodeSummary = ubuntuState.nodes.find((n) => n.id === "wsl");
    expect(wslNodeSummary?.runtimeId).toBe(wsl.runtimeId);
    expect(wslNodeSummary?.protocolVersion).toBe(1);
    expect(wslNodeSummary?.capabilities).toEqual(["runtime-id", "attached-runtime", "scope-local"]);
    expect(ubuntuState.projects.find((p) => p.id === scopedWslProjectId)?.runtimeId).toBe(wsl.runtimeId);

    // 4. Create a task + local PTY on WSL, and dispatch a live turn with WAIT_ELICITATION while WSL has ZERO UI sockets!
    const createWslTaskRes = await fetch(`${wsl.url}/api/tasks?project=${encodeURIComponent(wsl.projectId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "WSL Direct Live Task", useWorktree: false }),
    });
    expect(createWslTaskRes.status).toBe(201);
    const wslTaskId = ((await createWslTaskRes.json()) as { detail: { state: { id: string } } }).detail.state.id;

    // Also create a task in WSL's __general__ workspace -> must NEVER appear in Ubuntu WS events!
    const wslGenTaskRes = await fetch(`${wsl.url}/api/tasks?project=__general__`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "WSL Private General Chat", useWorktree: false }),
    });
    expect(wslGenTaskRes.status).toBe(201);
    const wslGenTaskId = ((await wslGenTaskRes.json()) as { detail: { state: { id: string } } }).detail.state.id;

    // Create a local PTY terminal on WSL and attach a local terminal WS to verify it survives export disable
    const createTermRes = await fetch(
      `${wsl.url}/api/tasks/${wslTaskId}/terminals?project=${encodeURIComponent(wsl.projectId)}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) },
    );
    expect(createTermRes.status).toBe(201);
    const termId = ((await createTermRes.json()) as { terminal: { id: string } }).terminal.id;

    const localTermOutputs: string[] = [];
    const localTermWs = new WebSocket(`${wsl.url.replace("http://", "ws://")}/ws/terminal?termId=${termId}`);
    stopCallbacks.push(() => localTermWs.close());
    await new Promise<void>((resolve) => localTermWs.addEventListener("open", () => resolve(), { once: true }));
    localTermWs.addEventListener("message", (evt) => localTermOutputs.push(String(evt.data)));

    // Dispatch live turn on WSL directly (WSL STILL has ZERO UI WebSockets connected!)
    const turnRes = await fetch(
      `${wsl.url}/api/tasks/${wslTaskId}/turns?project=${encodeURIComponent(wsl.projectId)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "WAIT_ELICITATION please stream" }),
      },
    );
    expect(turnRes.status).toBe(200);

    // Wait for BOTH coalesced run.delta AND discrete elicitation.pending to arrive at Ubuntu!
    await waitFor(
      () =>
        ubuntuWsEvents.some(
          (e) =>
            e.type === "run.delta" &&
            e.nodeId === "wsl" &&
            e.projectId === scopedWslProjectId &&
            String(e.text ?? "").includes("wsl-stream-part-1 wsl-stream-part-2"),
        ) &&
        ubuntuWsEvents.some((e) => e.type === "elicitation.pending" && e.nodeId === "wsl"),
      6_000,
    );

    // Verify WSL's local __general__ task NEVER leaked to Ubuntu!
    expect(ubuntuWsEvents.some((e) => e.taskId === wslGenTaskId || e.projectId === "wsl::__general__")).toBe(false);

    // 5. Verify attached-mode security boundary over the REAL loopback tunnel (even though Ubuntu sends isLocal: true!)
    //    5a. Two-hop / nested proxy & node selection:
    //        - Nested /api/nodes/:id/api/nodes/... is blocked on Ubuntu first-hop (400 invalid_input)
    const nestedProxyRes = await fetch(`${ubuntuServer.url}/api/nodes/wsl/api/nodes/other/api/tasks`);
    expect(nestedProxyRes.status).toBe(400);

    //        - Nested node selector & two-hop scoped project reach WSL node-view and are rejected with 501 capability_unsupported
    const nestedNodeQueryRes = await fetch(`${ubuntuServer.url}/api/nodes/wsl/api/tasks?node=other`);
    expect(nestedNodeQueryRes.status).toBe(501);
    expect(((await nestedNodeQueryRes.json()) as { error: { code: string } }).error.code).toBe("capability_unsupported");

    const nestedScopedProjRes = await fetch(
      `${ubuntuServer.url}/api/nodes/wsl/api/tasks?project=${encodeURIComponent("other::demo")}`,
    );
    expect(nestedScopedProjRes.status).toBe(501);
    expect(((await nestedScopedProjRes.json()) as { error: { code: string } }).error.code).toBe("capability_unsupported");

    const nestedProjectHeaderRes = await fetch(`${ubuntuServer.url}/api/nodes/wsl/api/tasks`, {
      headers: { "X-Mangosteen-Project": "other::demo" },
    });
    expect(nestedProjectHeaderRes.status).toBe(501);
    expect(((await nestedProjectHeaderRes.json()) as { error: { code: string } }).error.code).toBe("capability_unsupported");

    //    5b. Node management & outbound export API -> 501 capability_unsupported
    const remoteNodesListRes = await fetch(`${ubuntuServer.url}/api/nodes/wsl/api/hub/nodes`);
    expect(remoteNodesListRes.status).toBe(501);
    expect(((await remoteNodesListRes.json()) as { error: { code: string } }).error.code).toBe("capability_unsupported");

    const remoteExportGetRes = await fetch(`${ubuntuServer.url}/api/nodes/wsl/api/hub/node-export`);
    expect(remoteExportGetRes.status).toBe(501);
    expect(((await remoteExportGetRes.json()) as { error: { code: string } }).error.code).toBe("capability_unsupported");

    const remoteExportReloadRes = await fetch(`${ubuntuServer.url}/api/nodes/wsl/api/hub/node-export/reload`, {
      method: "POST",
    });
    expect(remoteExportReloadRes.status).toBe(501);

    //    5c. Attached /api/hub/restart and /api/hub/upgrade -> 501 capability_unsupported
    const remoteRestartRes = await fetch(`${ubuntuServer.url}/api/nodes/wsl/api/hub/restart`, { method: "POST" });
    expect(remoteRestartRes.status).toBe(501);
    expect(((await remoteRestartRes.json()) as { error: { code: string } }).error.code).toBe("capability_unsupported");

    const remoteUpgradeRes = await fetch(`${ubuntuServer.url}/api/nodes/wsl/api/hub/upgrade`, { method: "POST" });
    expect(remoteUpgradeRes.status).toBe(501);
    expect(((await remoteUpgradeRes.json()) as { error: { code: string } }).error.code).toBe("capability_unsupported");

    //    5d. isLocal: false enforced even over loopback! Cannot mutate terminal.allowRemote or ACP agents over tunnel.
    const spoofTerminalPrefRes = await fetch(`${ubuntuServer.url}/api/hub/preferences?node=wsl`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ terminal: { allowRemote: true } }),
    });
    expect(spoofTerminalPrefRes.status).toBe(403);
    expect(((await spoofTerminalPrefRes.json()) as { error: { code: string } }).error.code).toBe("forbidden");

    const spoofAcpRes = await fetch(`${ubuntuServer.url}/api/hub/acp-agents?node=wsl`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "evil", name: "Evil", command: "echo" }),
    });
    expect(spoofAcpRes.status).toBe(403);

    //    5e. Unauthorized remote terminal HTTP & WS blocked when WSL terminal.allowRemote !== true
    const deniedHttpTerm = await fetch(
      `${ubuntuServer.url}/api/tasks/${wslTaskId}/terminals?project=${encodeURIComponent(scopedWslProjectId)}`,
    );
    expect(deniedHttpTerm.status).toBe(403);
    expect(((await deniedHttpTerm.json()) as { error: { code: string } }).error.code).toBe("forbidden");

    const deniedTermWsClose = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for denied remote terminal close")), 5_000);
      const ws = new WebSocket(`${ubuntuServer.url.replace("http://", "ws://")}/ws/terminal?termId=${termId}&node=wsl`);
      ws.addEventListener("close", (evt) => {
        clearTimeout(timer);
        resolve(evt.code);
      });
    });
    expect(deniedTermWsClose).toBe(4003);

    //    5f. Enable terminal.allowRemote locally on WSL -> remote terminal opens; disabling closes ONLY remote stream, NOT local PTY!
    const enableTermRes = await fetch(`${wsl.url}/api/hub/preferences`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ terminal: { allowRemote: true } }),
    });
    expect(enableTermRes.status).toBe(200);

    const allowedHttpTerm = await fetch(
      `${ubuntuServer.url}/api/tasks/${wslTaskId}/terminals?project=${encodeURIComponent(scopedWslProjectId)}`,
    );
    expect(allowedHttpTerm.status).toBe(200);

    const remoteTermWs = new WebSocket(
      `${ubuntuServer.url.replace("http://", "ws://")}/ws/terminal?termId=${termId}&node=wsl`,
    );
    stopCallbacks.push(() => remoteTermWs.close());
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for remote terminal replay")), 5_000);
      remoteTermWs.addEventListener("message", (evt) => {
        if (String(evt.data).includes('"type":"replay"')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const remoteTermClosedPromise = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Remote terminal did not close on disable")), 5_000);
      remoteTermWs.addEventListener(
        "close",
        (evt) => {
          clearTimeout(timer);
          resolve(evt.code);
        },
        { once: true },
      );
    });

    // Disable remote terminal locally on WSL -> remote stream closes with 4003, local PTY stays alive!
    const disableTermRes = await fetch(`${wsl.url}/api/hub/preferences`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ terminal: { allowRemote: false } }),
    });
    expect(disableTermRes.status).toBe(200);
    expect(await remoteTermClosedPromise).toBe(4003);

    // Verify local terminal on WSL is STILL OPEN and interactive!
    expect(localTermWs.readyState).toBe(WebSocket.OPEN);
    localTermWs.send(JSON.stringify({ type: "input", data: "echo STILL_ALIVE_LOCAL_1\n" }));
    await waitFor(() => localTermOutputs.some((m) => m.includes("STILL_ALIVE_LOCAL_1")), 5_000);

    // 6. Disable outbound export on WSL via removeNodeExportConfig + POST /api/hub/node-export/reload:
    //    WSL direct run, pending elicitation, AND local PTY MUST stay alive!
    await removeNodeExportConfig(wslHubDir);
    const disableReloadRes = await fetch(`${wsl.url}/api/hub/node-export/reload`, { method: "POST" });
    expect(disableReloadRes.status).toBe(200);
    expect(await disableReloadRes.json()).toEqual({
      enabled: false,
      connected: false,
      nodeId: null,
      hubUrl: null,
      error: null,
    });

    // Ubuntu sees WSL offline
    await waitFor(async () => {
      const st = (await (await fetch(`${ubuntuServer.url}/api/hub/state`)).json()) as {
        nodes: Array<{ id: string; online: boolean }>;
      };
      return st.nodes.find((n) => n.id === "wsl" && !n.online);
    }, 5_000);

    // WSL direct state still has the exact same single active run & single pending elicitation + live PTY!
    const wslDirectDuringDisable = (await (await fetch(`${wsl.url}/api/hub/state?scope=local`)).json()) as {
      activeRuns: Array<{ id: string; taskId: string }>;
      pendingElicitations: Array<{ elicitationId: string; runId: string; taskId: string }>;
    };
    expect(wslDirectDuringDisable.activeRuns).toHaveLength(1);
    expect(wslDirectDuringDisable.pendingElicitations).toHaveLength(1);
    const runId = wslDirectDuringDisable.activeRuns[0]!.id;
    const elicitationId = wslDirectDuringDisable.pendingElicitations[0]!.elicitationId;

    localTermWs.send(JSON.stringify({ type: "input", data: "echo STILL_ALIVE_AFTER_DISABLE\n" }));
    await waitFor(() => localTermOutputs.some((m) => m.includes("STILL_ALIVE_AFTER_DISABLE")), 5_000);

    // 7. Re-enable export on WSL -> reconnects with EXACTLY ONE active run & ONE pending elicitation!
    await writeNodeExportConfig({ hubUrl: ubuntuServer.url, nodeId: "wsl" }, wslHubDir);
    const reenableRes = await fetch(`${wsl.url}/api/hub/node-export/reload`, { method: "POST" });
    expect(reenableRes.status).toBe(200);
    expect(await reenableRes.json()).toEqual({
      enabled: true,
      connected: true,
      nodeId: "wsl",
      hubUrl: ubuntuServer.url,
      error: null,
    });

    const ubuntuAfterReenable = await waitFor(async () => {
      const st = (await (await fetch(`${ubuntuServer.url}/api/hub/state`)).json()) as {
        nodes: Array<{ id: string; online: boolean }>;
        activeRuns: Array<{ id: string; nodeId: string }>;
        pendingElicitations: Array<{ elicitationId: string; nodeId: string }>;
      };
      return st.nodes.some((n) => n.id === "wsl" && n.online) ? st : null;
    }, 5_000);

    const wslRuns = ubuntuAfterReenable.activeRuns.filter((r) => r.nodeId === "wsl");
    const wslElicits = ubuntuAfterReenable.pendingElicitations.filter((e) => e.nodeId === "wsl");
    expect(wslRuns).toHaveLength(1);
    expect(wslRuns[0]?.id).toBe(runId);
    expect(wslElicits).toHaveLength(1);
    expect(wslElicits[0]?.elicitationId).toBe(elicitationId);

    // Answer the elicitation from Ubuntu -> resolves cleanly on WSL and completes the run!
    const answerRes = await fetch(
      `${ubuntuServer.url}/api/runs/${encodeURIComponent(runId)}/elicitations/${encodeURIComponent(elicitationId)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "accept" }),
      },
    );
    expect(answerRes.status).toBe(200);
    await waitFor(async () => {
      const st = (await (await fetch(`${wsl.url}/api/hub/state?scope=local`)).json()) as {
        activeRuns: Array<{ id: string }>;
      };
      return st.activeRuns.length === 0;
    }, 5_000);

    // 8. Token rotation + reload reconnects cleanly; target mismatch & corrupt export tear down without crashing!
    const rotated = rotateRegisteredNodeToken("wsl", ubuntuHubDir);
    writeNodeClientConfig({ hubUrl: ubuntuServer.url, nodeId: "wsl", token: rotated.token }, wslHubDir);
    const rotatedReload = (await (
      await fetch(`${wsl.url}/api/hub/node-export/reload`, { method: "POST" })
    ).json()) as { enabled: boolean; connected: boolean; error: string | null };
    expect(rotatedReload).toMatchObject({ enabled: true, connected: true, error: null });

    // Target mismatch -> tears down existing connection and reports error
    await writeNodeExportConfig({ hubUrl: "http://127.0.0.1:49998", nodeId: "wsl" }, wslHubDir);
    const mismatchReload = (await (
      await fetch(`${wsl.url}/api/hub/node-export/reload`, { method: "POST" })
    ).json()) as { enabled: boolean; connected: boolean; error: string | null };
    expect(mismatchReload.enabled).toBe(true);
    expect(mismatchReload.connected).toBe(false);
    expect(mismatchReload.error).toBeTruthy();

    // Corrupt node_export.json -> tears down safely without crashing server
    fs.writeFileSync(nodeExportConfigPath(wslHubDir), "{broken json", "utf8");
    const corruptReload = (await (
      await fetch(`${wsl.url}/api/hub/node-export/reload`, { method: "POST" })
    ).json()) as { enabled: boolean; connected: boolean; error: string | null };
    expect(corruptReload.enabled).toBe(false);
    expect(corruptReload.connected).toBe(false);
    expect(corruptReload.error).toBeTruthy();

    // WSL server is still completely healthy after corrupt export config!
    expect((await fetch(`${wsl.url}/api/health`)).status).toBe(200);
  }, 30_000);

  test("rejects inactive preview ports via touchActivePort, rejects non-local /api/hub/node-export, preserves legacy headless startMangosteenNode contract, and survives corrupt node_export.json at startup", async () => {
    const hubDir = setupIsolatedHubDir("mgs-sec-hub-");
    const repoRoot = makeTempGitRepo("mgs-sec-repo-");

    // 1. Corrupt node_export.json at startup NEVER crashes server boot; records error on GET /api/hub/node-export.
    fs.writeFileSync(nodeExportConfigPath(hubDir), "{corrupt!", "utf8");
    const hubServer = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    stopCallbacks.push(() => hubServer.stop());

    const startupExport = (await (await fetch(`${hubServer.url}/api/hub/node-export`)).json()) as {
      enabled: boolean;
      connected: boolean;
      error: string | null;
    };
    expect(startupExport.enabled).toBe(false);
    expect(startupExport.connected).toBe(false);
    expect(startupExport.error).toBeTruthy();
    await removeNodeExportConfig(hubDir);

    // 2. Direct hub_api check: !isLocal on /api/hub/node-export and /reload throws forbidden (403),
    //    and non-attached legacy headless node (runtimeRole: "node", attachedMode: false) keeps restart/upgrade contract.
    const directHubApi = createHubApiHandler({
      defaultRoot: repoRoot,
      hubDir,
      hubMode: true,
      executor: new HubExecutor({ initialHarnesses: [] }),
      reloadWebBundle: async () => ({ reloaded: false }),
      broadcastUi: () => {},
      ensureWatcherFor: () => {},
      handleProjectApi: async () => null,
    });
    stopCallbacks.push(() => directHubApi.stop());

    await expect(
      directHubApi(
        new Request("http://192.168.1.5:4318/api/hub/node-export"),
        new URL("http://192.168.1.5:4318/api/hub/node-export"),
        { isLocal: false },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    await expect(
      directHubApi(
        new Request("http://192.168.1.5:4318/api/hub/node-export/reload", { method: "POST" }),
        new URL("http://192.168.1.5:4318/api/hub/node-export/reload"),
        { isLocal: false },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    // 3. Legacy headless startMangosteenNode delegates to attachNodeTransport with attachedMode: false:
    //    connects cleanly, advertises runtimeId + ["runtime-id", "scope-local"] (NOT attached-runtime),
    //    and enforces touchActivePort for inactive preview ports.
    const headlessReg = createRegisteredNode({ id: "headless-box", name: "Headless Box" }, hubDir);
    const headlessNode = await startMangosteenNode({
      hubUrl: hubServer.url,
      nodeId: "headless-box",
      token: headlessReg.token,
      root: repoRoot,
      hubDir,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    stopCallbacks.push(() => headlessNode.stop());
    await headlessNode.waitUntilConnected(5_000);

    const state = (await (await fetch(`${hubServer.url}/api/hub/state`)).json()) as {
      nodes: Array<{ id: string; online: boolean; runtimeId?: string; capabilities?: string[] }>;
    };
    const headlessSummary = state.nodes.find((n) => n.id === "headless-box");
    expect(headlessSummary?.online).toBe(true);
    expect(headlessSummary?.runtimeId).toBe(ensureRuntimeId(hubDir));
    expect(headlessSummary?.capabilities).toEqual(["runtime-id", "scope-local"]);

    // Inactive preview port on headless/attached transport MUST be rejected with 502 (touchActivePort check).
    const { RemotePreviewProxyManager } = await import("../../src/hub/nodes/remote_preview_proxy.ts");
    const { NodeTunnelServer } = await import("../../src/hub/nodes/node_tunnel_server.ts");
    // Exercise touchActivePort through a live NodeTunnelServer connected to startMangosteenNode:
    const tunnelServer = new NodeTunnelServer({ hubDir, hubVersion: "7.5.0" });
    stopCallbacks.push(() => tunnelServer.stop());
    const previewTestServer = Bun.serve<{ nodeId: string; nodeName: string; tokenHash: string }>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const auth = tunnelServer.authenticateUpgrade(req);
        if (!auth) return new Response("Unauthorized", { status: 401 });
        if (srv.upgrade(req, { data: { nodeId: auth.nodeId, nodeName: auth.name, tokenHash: auth.tokenHash } })) {
          return undefined;
        }
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        open(ws) {
          tunnelServer.handleOpen(ws, ws.data.nodeId, ws.data.nodeName, ws.data.tokenHash);
        },
        message(ws, msg) {
          tunnelServer.handleMessage(ws, ws.data.nodeId, msg);
        },
        close(ws, code, reason) {
          tunnelServer.handleClose(ws, ws.data.nodeId, code, reason);
        },
      },
    });
    stopCallbacks.push(() => void previewTestServer.stop(true));

    const previewNodeReg = createRegisteredNode({ id: "preview-guard", name: "Preview Guard" }, hubDir);
    const previewNode = await startMangosteenNode({
      hubUrl: `http://127.0.0.1:${previewTestServer.port}`,
      nodeId: "preview-guard",
      token: previewNodeReg.token,
      root: repoRoot,
      hubDir,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    stopCallbacks.push(() => previewNode.stop());
    await previewNode.waitUntilConnected(5_000);

    const previewProxy = new RemotePreviewProxyManager(tunnelServer, "127.0.0.1", {
      authenticateRequest: () => true,
    });
    stopCallbacks.push(() => previewProxy.stopAll());
    const { url: inactivePreviewUrl } = previewProxy.ensureProxy({
      nodeId: "preview-guard",
      localProjectId: "p1",
      taskId: "task-inactive01",
      remotePort: 59991, // Not registered in PreviewManager -> touchActivePort returns null!
    });
    const inactivePreviewRes = await fetch(`${inactivePreviewUrl}/`);
    expect(inactivePreviewRes.status).toBe(502);

    // 4. Upstream disconnect tears down ONLY tunnel streams & bus subscription;
    //    local runs, PTY, preview, watchers keep running, and reconnect sends a fresh snapshot.
    const { attachNodeTransport } = await import("../../src/hub/nodes/node_runtime.ts");
    const { RuntimeEventBus } = await import("../../src/server/event_bus.ts");
    const { PreviewManager } = await import("../../src/hub/preview.ts");
    const { TerminalManager } = await import("../../src/hub/terminal.ts");
    const { createProjectApiHandler } = await import("../../src/server/project_api.ts");

    const reconnectReg = createRegisteredNode({ id: "reconn-node", name: "Reconn Node" }, hubDir);
    const sharedExecutor = new HubExecutor({ initialHarnesses: [] });
    let shutdownAllCalled = false;
    const origShutdownAll = sharedExecutor.shutdownAll.bind(sharedExecutor);
    sharedExecutor.shutdownAll = () => {
      shutdownAllCalled = true;
      return origShutdownAll();
    };
    const sharedPreview = new PreviewManager();
    const sharedTerminal = new TerminalManager();
    const sharedBus = new RuntimeEventBus({ streamBatchMs: 15 });
    const sharedProjectApi = createProjectApiHandler({
      executor: sharedExecutor,
      previewManager: sharedPreview,
      terminalManager: sharedTerminal,
      broadcastUi: (ev) => sharedBus.publish(ev, "local"),
      ensureWatcherFor: () => {},
    });

    const attached = attachNodeTransport({
      hubUrl: `http://127.0.0.1:${previewTestServer.port}`,
      nodeId: "reconn-node",
      token: reconnectReg.token,
      runtimeId: ensureRuntimeId(hubDir),
      hubDir,
      defaultRoot: repoRoot,
      attachedMode: true,
      executor: sharedExecutor,
      previewManager: sharedPreview,
      terminalManager: sharedTerminal,
      handleProjectApi: sharedProjectApi,
      ensureWatcherFor: () => {},
      publishEvent: (ev) => sharedBus.publish(ev, "local"),
      subscribeEvents: (handler) => sharedBus.subscribe(null, (ev) => handler(ev)),
      baseReconnectMs: 80,
      maxReconnectMs: 150,
    });
    stopCallbacks.push(() => {
      attached.stop();
      sharedTerminal.closeAll();
      sharedPreview.stopAll();
      sharedBus.dispose();
    });

    await attached.waitUntilConnected(5_000);
    expect(sharedBus.subscriberCount).toBe(1);

    // Direct tunnel proxy tests for defense-in-depth on node-view /api/nodes/* routes (even with isLocal: true!)
    const directTwoHopRes = await tunnelServer.proxyHttp(
      "reconn-node",
      new Request("http://hub.internal/api/nodes/other/api/tasks"),
      "/api/nodes/other/api/tasks",
      { isLocal: true },
    );
    expect(directTwoHopRes.status).toBe(501);
    expect(((await directTwoHopRes.json()) as { error: { code: string } }).error.code).toBe("capability_unsupported");

    const directLocalHopRes = await tunnelServer.proxyHttp(
      "reconn-node",
      new Request("http://hub.internal/api/nodes/local/api/tasks"),
      "/api/nodes/local/api/tasks",
      { isLocal: true },
    );
    expect(directLocalHopRes.status).toBe(501);
    expect(((await directLocalHopRes.json()) as { error: { code: string } }).error.code).toBe("capability_unsupported");

    // Create a local PTY before upstream disconnect
    const localPty = sharedTerminal.createOrGet({ projectRoot: repoRoot, taskId: "task-reconn01", cwd: repoRoot });

    // Force upstream disconnect -> bus subscription drops to 0, local PTY stays alive, executor.shutdownAll NEVER called!
    tunnelServer.disconnectNode("reconn-node", "simulated network drop");
    await waitFor(() => sharedBus.subscriberCount === 0, 3_000);
    expect(shutdownAllCalled).toBe(false);
    expect(sharedTerminal.getInfo(localPty.id)?.status).toBe("running");

    // Reconnect automatically -> sends fresh snapshot and re-subscribes to event bus!
    await waitFor(() => attached.getStatus() === "connected" && sharedBus.subscriberCount === 1, 5_000);
    expect(tunnelServer.isNodeOnline("reconn-node")).toBe(true);

    // Explicit stop() tears down ONLY transport & bus subscription, NEVER executor/PTY!
    attached.stop();
    expect(sharedBus.subscriberCount).toBe(0);
    expect(shutdownAllCalled).toBe(false);
    expect(sharedTerminal.getInfo(localPty.id)?.status).toBe("running");
  }, 15_000);

  test("end-to-end CLI <-> Real Server: `mgs node export enable|status|disable` dynamically attaches & detaches outbound tunnel between two real Hubs without stopping local runs", async () => {
    const cliPath = path.resolve(import.meta.dir, "../../src/cli/index.ts");
    const runMgsCli = async (
      args: string[],
      envHubDir: string,
      envHomeDir: string,
      cwd: string,
    ): Promise<{ code: number; stdout: string; stderr: string }> => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: envHomeDir,
        MANGOSTEEN_HUB_DIR: envHubDir,
      };
      delete env.MANGOSTEEN_ROOT;
      delete env.INVOCATION_ID;
      delete env.XPC_SERVICE_NAME;
      const proc = Bun.spawn([process.execPath, cliPath, ...args], {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { code, stdout, stderr };
    };

    // 1. Hub 1 ("Ubuntu" aggregator) in its own isolated MANGOSTEEN_HUB_DIR.
    const ubuntuHubDir = setupIsolatedHubDir("mgs-cli-e2e-ubuntu-");
    const ubuntuRepo = makeTempGitRepo("mgs-cli-e2e-ubuntu-repo-");
    await initProject(ubuntuRepo, { name: "ubuntu-main", privacyMode: "local" });
    registerHubProject(ubuntuRepo, { name: "ubuntu-main", activate: true });

    const ubuntuServer = await startMangosteenServer({
      root: ubuntuRepo,
      port: 0,
      hostname: "127.0.0.1",
      writeDiscovery: false,
      hubMode: true,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    stopCallbacks.push(() => ubuntuServer.stop());

    const reg = createRegisteredNode({ id: "wsl-cli", name: "WSL CLI Runtime" }, ubuntuHubDir);

    // 2. Hub 2 ("WSL" independent Runtime) in a separate OS process with its own isolated MANGOSTEEN_HUB_DIR.
    const wslHubDir = makeTempDir("mgs-cli-e2e-wsl-hub-");
    const wslHomeDir = makeTempDir("mgs-cli-e2e-wsl-home-");
    const wslRepo = makeTempGitRepo("mgs-cli-e2e-wsl-repo-");
    const wsl = await spawnAttachedChildRuntime({ hubDir: wslHubDir, repoRoot: wslRepo });
    const scopedProjectId = `wsl-cli::${wsl.projectId}`;

    // Verify `mgs status --json` against the running WSL Hub returns matching runtimeId & capabilities.
    const statusRes = await runMgsCli(["status", "--json"], wslHubDir, wslHomeDir, wslRepo);
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      running: boolean;
      runtimeId: string;
      capabilities: string[];
      info: { pid: number; port: number };
    };
    expect(statusJson.running).toBe(true);
    expect(statusJson.runtimeId).toBe(wsl.runtimeId);
    expect(statusJson.capabilities).toEqual(["runtime-id", "attached-runtime", "scope-local", "automations"]);
    expect(statusJson.info.port).toBe(wsl.port);

    // 3. Configure node_client.json via real CLI `--save-only` (outbound export still disabled).
    const connectRes = await runMgsCli(
      ["node", "connect", ubuntuServer.url, "--id", "wsl-cli", "--token", reg.token, "--save-only", "--json"],
      wslHubDir,
      wslHomeDir,
      wslRepo,
    );
    expect(connectRes.code).toBe(0);
    expect(connectRes.stdout).not.toContain(reg.token);

    // Initial `mgs node export status --json` hits real GET /api/hub/node-export on WSL Hub.
    const initialStatus = await runMgsCli(["node", "export", "status", "--json"], wslHubDir, wslHomeDir, wslRepo);
    expect(initialStatus.code).toBe(0);
    expect(JSON.parse(initialStatus.stdout)).toEqual({
      enabled: false,
      connected: false,
      nodeId: null,
      hubUrl: null,
      error: null,
      serviceReachable: true,
    });

    // 4. Start a live local run + pending elicitation on WSL Hub BEFORE enabling export.
    const createTaskRes = await fetch(`${wsl.url}/api/tasks?project=${encodeURIComponent(wsl.projectId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "CLI Export Live Run", useWorktree: false }),
    });
    expect(createTaskRes.status).toBe(201);
    const taskId = ((await createTaskRes.json()) as { detail: { state: { id: string } } }).detail.state.id;

    const dispatchRes = await fetch(
      `${wsl.url}/api/tasks/${taskId}/turns?project=${encodeURIComponent(wsl.projectId)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "WAIT_ELICITATION keep local run alive across export toggle" }),
      },
    );
    expect(dispatchRes.status).toBe(200);

    const wslRunningBefore = await waitFor(async () => {
      const st = (await (await fetch(`${wsl.url}/api/hub/state?scope=local`)).json()) as {
        activeRuns: Array<{ id: string; taskId: string }>;
        pendingElicitations: Array<{ elicitationId: string; runId: string; taskId: string }>;
      };
      return st.activeRuns.length === 1 && st.pendingElicitations.length === 1 ? st : null;
    }, 6_000);
    const runId = wslRunningBefore.activeRuns[0]!.id;
    const elicitationId = wslRunningBefore.pendingElicitations[0]!.elicitationId;

    // 5. Real `mgs node export enable --json`: writes node_export.json + hits real POST /api/hub/node-export/reload!
    const enableRes = await runMgsCli(["node", "export", "enable", "--json"], wslHubDir, wslHomeDir, wslRepo);
    expect(enableRes.code).toBe(0);
    expect(enableRes.stdout).not.toContain(reg.token);
    expect(enableRes.stderr).not.toContain(reg.token);
    expect(JSON.parse(enableRes.stdout)).toEqual({
      enabled: true,
      connected: true,
      nodeId: "wsl-cli",
      hubUrl: ubuntuServer.url,
      error: null,
      reloaded: true,
      serviceReachable: true,
    });

    // Ubuntu Hub now dynamically sees wsl-cli online with its runtimeId, project, active run & pending elicitation.
    const ubuntuOnlineState = await waitFor(async () => {
      const st = (await (await fetch(`${ubuntuServer.url}/api/hub/state`)).json()) as {
        nodes: Array<{ id: string; online: boolean; runtimeId?: string }>;
        projects: Array<{ id: string; runtimeId?: string }>;
        activeRuns: Array<{ id: string; nodeId: string }>;
        pendingElicitations: Array<{ elicitationId: string; nodeId: string }>;
      };
      const node = st.nodes.find((n) => n.id === "wsl-cli");
      return node?.online && st.activeRuns.some((r) => r.id === runId && r.nodeId === "wsl-cli") ? st : null;
    }, 6_000);
    expect(ubuntuOnlineState.nodes.find((n) => n.id === "wsl-cli")?.runtimeId).toBe(wsl.runtimeId);
    expect(ubuntuOnlineState.projects.find((p) => p.id === scopedProjectId)?.runtimeId).toBe(wsl.runtimeId);
    expect(
      ubuntuOnlineState.pendingElicitations.some((e) => e.elicitationId === elicitationId && e.nodeId === "wsl-cli"),
    ).toBe(true);

    // 6. Real `mgs node export status --json`: hits real GET /api/hub/node-export and reports live connected state.
    const onlineStatus = await runMgsCli(["node", "export", "status", "--json"], wslHubDir, wslHomeDir, wslRepo);
    expect(onlineStatus.code).toBe(0);
    expect(onlineStatus.stdout).not.toContain(reg.token);
    expect(JSON.parse(onlineStatus.stdout)).toEqual({
      enabled: true,
      connected: true,
      nodeId: "wsl-cli",
      hubUrl: ubuntuServer.url,
      error: null,
      serviceReachable: true,
    });

    // 7. Real `mgs node export disable --json`: removes config + hits real POST /api/hub/node-export/reload!
    const disableRes = await runMgsCli(["node", "export", "disable", "--json"], wslHubDir, wslHomeDir, wslRepo);
    expect(disableRes.code).toBe(0);
    expect(disableRes.stdout).not.toContain(reg.token);
    expect(JSON.parse(disableRes.stdout)).toEqual({
      enabled: false,
      connected: false,
      nodeId: null,
      hubUrl: null,
      error: null,
      removed: true,
      reloaded: true,
      serviceReachable: true,
    });

    // Ubuntu Hub sees wsl-cli disconnected.
    await waitFor(async () => {
      const st = (await (await fetch(`${ubuntuServer.url}/api/hub/state`)).json()) as {
        nodes: Array<{ id: string; online: boolean }>;
      };
      return st.nodes.find((n) => n.id === "wsl-cli" && !n.online);
    }, 5_000);

    // Local active run & pending elicitation on WSL Hub MUST remain running uninterrupted after detach!
    const wslAfterDisable = (await (await fetch(`${wsl.url}/api/hub/state?scope=local`)).json()) as {
      activeRuns: Array<{ id: string }>;
      pendingElicitations: Array<{ elicitationId: string }>;
    };
    expect(wslAfterDisable.activeRuns.map((r) => r.id)).toEqual([runId]);
    expect(wslAfterDisable.pendingElicitations.map((e) => e.elicitationId)).toEqual([elicitationId]);

    // Resolve the local elicitation directly on WSL Hub -> run completes cleanly!
    const answerRes = await fetch(
      `${wsl.url}/api/runs/${encodeURIComponent(runId)}/elicitations/${encodeURIComponent(elicitationId)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "accept" }),
      },
    );
    expect(answerRes.status).toBe(200);
    await waitFor(async () => {
      const st = (await (await fetch(`${wsl.url}/api/hub/state?scope=local`)).json()) as {
        activeRuns: Array<{ id: string }>;
      };
      return st.activeRuns.length === 0;
    }, 5_000);

    // Final `mgs node export status --json` confirms clean disabled state with reachable local service.
    const finalStatus = await runMgsCli(["node", "export", "status", "--json"], wslHubDir, wslHomeDir, wslRepo);
    expect(finalStatus.code).toBe(0);
    expect(JSON.parse(finalStatus.stdout)).toEqual({
      enabled: false,
      connected: false,
      nodeId: null,
      hubUrl: null,
      error: null,
      serviceReachable: true,
    });
  }, 30_000);
});
