import { ensureTaskWorktreeMounted } from "../../src/core/task_worktree.ts";
import { reviewKeys } from "../../src/core/review_evidence.ts";
import { readTaskIndex } from "../../src/core/task_store.ts";
import { buildDeterministicDeliveryDraft } from "../../src/web/lib/taskDelivery.ts";
import type { ReviewReport } from "../../src/core/types.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireCodeRootLock } from "../../src/core/code_lock.ts";
import {
  appendTaskMessage,
  inspectTaskWorktree,
  listTasks,
  composePrBody,
  createTask,
  createTaskWorktree,
  getTask,
  getTaskDiff,
  initProject,
  readTaskState,
  recordTaskDelivery,
  runTaskChecks,
  syncTaskPrStatus,
  updateProjectConfig,
  updateTaskProviderSession,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import type { GitHubCommandDeps } from "../../src/core/github.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { DriverAttachOptions, DriverResolveContext, HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const serverHandles: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(prefix = "mgs-p0-"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.mkdirSync(path.join(repoRoot, "src", "core"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "src", "web"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "src", "core", "app.ts"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "src", "web", "ui.tsx"), "export const Ui = () => null;\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

function makeHarness(id: "codex" | "acp" = "codex", model = "gpt"): HarnessInfo {
  return {
    id,
    label: id === "codex" ? "Codex" : "Custom ACP",
    subscription: "test",
    billingMode: id === "codex" ? "subscription" : "api",
    installed: true,
    executable: process.execPath,
    defaultModel: model,
    models: [{ id: model, label: model, tier: "balanced", source: "detected" }],
    detectedAt: Date.now(),
  };
}

function makeMergedPrGithubDeps(prNumber: number, headBranch: string, headRefOid?: string): GitHubCommandDeps {
  return {
    whichGh: () => "/usr/bin/gh",
    runGh: async () => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        number: prNumber,
        url: `https://github.com/acme/demo/pull/${prNumber}`,
        title: `PR #${prNumber}`,
        state: "MERGED",
        mergedAt: new Date().toISOString(),
        mergeCommit: { oid: "f".repeat(40) },
        baseRefName: "main",
        headRefName: headBranch,
        ...(headRefOid ? { headRefOid } : {}),
      }),
    }),
  };
}

async function waitForIdle(executor: HubExecutor, root: string, taskId: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!executor.isTaskBusy(root, taskId)) {
      await Bun.sleep(30);
      if (!executor.isTaskBusy(root, taskId)) return;
    }
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for task ${taskId} to become idle`);
}

afterEach(() => {
  while (serverHandles.length > 0) serverHandles.pop()!.stop();
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("P0-1: Safe unified PR sync and fail-closed worktree cleanup", () => {
  test("manual syncTaskPrStatus retains dirty worktree by default instead of force-deleting local edits", async () => {
    const repo = makeTempGitRepo("mgs-p01-dirty-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Manual sync dirty PR" });
    await createTaskWorktree(repo, task.id);
    const wt = readTaskState(repo, task.id).worktree.path!;
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt, encoding: "utf8" }).trim();

    await recordTaskDelivery(repo, task.id, {
      deliveredAt: Date.now(),
      mode: "pr",
      commitHash: head,
      pr: {
        provider: "github",
        repo: "acme/demo",
        number: 301,
        url: "https://github.com/acme/demo/pull/301",
        title: "Manual sync dirty PR",
        headBranch: `task/${task.id}`,
        baseBranch: "main",
        state: "open",
        lastSyncedAt: Date.now(),
      },
    });

    const editPath = path.join(wt, "unsaved-after-pr.ts");
    fs.writeFileSync(editPath, "export const keepMe = true;\n", "utf8");

    // Manual path (no safeAutoCleanup flag) must still protect local uncommitted changes.
    const res = await syncTaskPrStatus(repo, task.id, {
      githubDeps: makeMergedPrGithubDeps(301, `task/${task.id}`, head),
    });
    expect(res.merged).toBe(true);
    expect(res.cleanedWorktree).toBe(false);
    expect(res.retainedWorktree).toBe(true);
    expect(res.retainReason).toBe("dirty_or_diverged");
    expect(fs.existsSync(editPath)).toBe(true);
    const after = readTaskState(repo, task.id);
    expect(after.status).toBe("open");
    expect(after.worktree.path).toBe(wt);
    expect(after.delivery?.pr?.state).toBe("merged");
  });

  test("manual syncTaskPrStatus retains worktree when local HEAD advanced beyond delivered commit", async () => {
    const repo = makeTempGitRepo("mgs-p01-diverged-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Manual sync diverged PR" });
    await createTaskWorktree(repo, task.id);
    const wt = readTaskState(repo, task.id).worktree.path!;
    const deliveredHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt, encoding: "utf8" }).trim();

    await recordTaskDelivery(repo, task.id, {
      deliveredAt: Date.now(),
      mode: "pr",
      commitHash: deliveredHead,
      pr: {
        provider: "github",
        repo: "acme/demo",
        number: 302,
        url: "https://github.com/acme/demo/pull/302",
        title: "Manual sync diverged PR",
        headBranch: `task/${task.id}`,
        baseBranch: "main",
        state: "open",
        lastSyncedAt: Date.now(),
      },
    });

    // Commit additional local work after PR creation.
    fs.writeFileSync(path.join(wt, "followup.ts"), "export const followup = 1;\n", "utf8");
    execFileSync("git", ["add", "followup.ts"], { cwd: wt, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "follow-up work"], { cwd: wt, stdio: "ignore" });

    const res = await syncTaskPrStatus(repo, task.id, {
      githubDeps: makeMergedPrGithubDeps(302, `task/${task.id}`, deliveredHead),
    });
    expect(res.merged).toBe(true);
    expect(res.cleanedWorktree).toBe(false);
    expect(res.retainedWorktree).toBe(true);
    expect(res.retainReason).toBe("dirty_or_diverged");
    expect(fs.existsSync(path.join(wt, "followup.ts"))).toBe(true);
  });

  test("PR sync fails closed when Git state is unreadable or when worktree is locked/busy", async () => {
    const repo = makeTempGitRepo("mgs-p01-failclosed-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Fail-closed PR sync" });
    await createTaskWorktree(repo, task.id);
    const wt = readTaskState(repo, task.id).worktree.path!;
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt, encoding: "utf8" }).trim();

    await recordTaskDelivery(repo, task.id, {
      deliveredAt: Date.now(),
      mode: "pr",
      commitHash: head,
      pr: {
        provider: "github",
        repo: "acme/demo",
        number: 303,
        url: "https://github.com/acme/demo/pull/303",
        title: "Fail-closed PR sync",
        headBranch: `task/${task.id}`,
        baseBranch: "main",
        state: "open",
        lastSyncedAt: Date.now(),
      },
    });

    // 1. Busy task blocks cleanup.
    const busyRes = await syncTaskPrStatus(repo, task.id, {
      isTaskBusy: true,
      githubDeps: makeMergedPrGithubDeps(303, `task/${task.id}`, head),
    });
    expect(busyRes.retainedWorktree).toBe(true);
    expect(busyRes.retainReason).toBe("task_busy");
    expect(fs.existsSync(wt)).toBe(true);

    // 2. Active code-root lock blocks cleanup.
    const lease = acquireCodeRootLock(wt, "write", { kind: "test-active-writer", taskId: task.id });
    try {
      const lockedRes = await syncTaskPrStatus(repo, task.id, {
        githubDeps: makeMergedPrGithubDeps(303, `task/${task.id}`, head),
      });
      expect(lockedRes.retainedWorktree).toBe(true);
      expect(lockedRes.retainReason).toBe("worktree_locked");
      expect(fs.existsSync(wt)).toBe(true);
    } finally {
      lease.release();
    }

    // 3. Unreadable Git metadata (corrupt .git pointer) must fail closed, never delete.
    const dotGit = path.join(wt, ".git");
    const originalDotGit = fs.readFileSync(dotGit, "utf8");
    fs.writeFileSync(dotGit, "gitdir: /nonexistent/corrupt/gitdir\n", "utf8");
    try {
      const unreadableRes = await syncTaskPrStatus(repo, task.id, {
        safeAutoCleanup: true,
        githubDeps: makeMergedPrGithubDeps(303, `task/${task.id}`, head),
      });
      expect(unreadableRes.retainedWorktree).toBe(true);
      expect(unreadableRes.retainReason).toBe("git_unreadable");
      expect(fs.existsSync(wt)).toBe(true);
    } finally {
      fs.writeFileSync(dotGit, originalDotGit, "utf8");
    }

    // 4. Clean matching worktree cleans up cleanly when unlocked & idle.
    const cleanRes = await syncTaskPrStatus(repo, task.id, {
      githubDeps: makeMergedPrGithubDeps(303, `task/${task.id}`, head),
    });
    expect(cleanRes.merged).toBe(true);
    expect(cleanRes.cleanedWorktree).toBe(true);
    expect(cleanRes.retainedWorktree).toBeUndefined();
    expect(readTaskState(repo, task.id).status).toBe("closed");
  });

  test("POST /api/tasks/:id/deliver/sync-pr protects dirty worktree by default and only discards on explicit opt-in", async () => {
    const repo = makeTempGitRepo("mgs-p01-http-");
    await initProject(repo);
    const task = await createTask(repo, { title: "HTTP manual PR sync" });
    await createTaskWorktree(repo, task.id);
    const wt = readTaskState(repo, task.id).worktree.path!;
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt, encoding: "utf8" }).trim();

    await recordTaskDelivery(repo, task.id, {
      deliveredAt: Date.now(),
      mode: "pr",
      commitHash: head,
      pr: {
        provider: "github",
        repo: "acme/demo",
        number: 304,
        url: "https://github.com/acme/demo/pull/304",
        title: "HTTP manual PR sync",
        headBranch: `task/${task.id}`,
        baseBranch: "main",
        state: "open",
        lastSyncedAt: Date.now(),
      },
    });

    fs.writeFileSync(path.join(wt, "extra.ts"), "export const extra = 1;\n", "utf8");

    const server = await startMangosteenServer({
      root: repo,
      port: 0,
      hubMode: false,
      writeDiscovery: false,
      githubDeps: makeMergedPrGithubDeps(304, `task/${task.id}`, head),
    });
    serverHandles.push(server);

    // Default manual sync retains dirty worktree.
    const safeResp = await fetch(`${server.url}/api/tasks/${task.id}/deliver/sync-pr`, { method: "POST" });
    expect(safeResp.status).toBe(200);
    const safeJson = (await safeResp.json()) as {
      merged: boolean;
      cleanedWorktree: boolean;
      retainedWorktree?: boolean;
      retainReason?: string;
    };
    expect(safeJson.merged).toBe(true);
    expect(safeJson.cleanedWorktree).toBe(false);
    expect(safeJson.retainedWorktree).toBe(true);
    expect(safeJson.retainReason).toBe("dirty_or_diverged");
    expect(fs.existsSync(path.join(wt, "extra.ts"))).toBe(true);

    // Explicit opt-in forceDiscardWorktree cleans up.
    const forceResp = await fetch(`${server.url}/api/tasks/${task.id}/deliver/sync-pr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ forceDiscardWorktree: true }),
    });
    expect(forceResp.status).toBe(200);
    const forceJson = (await forceResp.json()) as { merged: boolean; cleanedWorktree: boolean };
    expect(forceJson.merged).toBe(true);
    expect(forceJson.cleanedWorktree).toBe(true);
    expect(readTaskState(repo, task.id).status).toBe("closed");
  });
});

describe("P0-2: Persistent monotonic dispatchSeq across Hub restarts", () => {
  test("new HubExecutor instance after restart updates provider session cursor above high historical dispatchSeq", async () => {
    const repo = makeTempGitRepo("mgs-p02-seq-");
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Restart cursor continuity" });
    await createTaskWorktree(repo, task.id);

    // Simulate pre-restart state where a long-running Hub had reached dispatchSeq = 98.
    await updateTaskProviderSession(repo, task.id, "lead::codex::gpt", {
      harness: "codex",
      model: "gpt",
      sessionId: "sess-before-restart",
      lastSyncedAt: Date.now() - 10_000,
      lastDispatchId: "run-old-98",
      dispatchSeq: 98,
      healthy: true,
    });

    let emittedSession = "sess-after-restart-1";
    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      attach: (_child, options) => ({
        driverId: "mock",
        capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
        done: (async () => {
          options.onSessionId(emittedSession);
          options.onReplyText(`reply from ${emittedSession}`);
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    // Fresh HubExecutor #1 (simulates Hub restart)
    const executor1 = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([driver]),
    });
    await executor1.dispatchTaskTurn(repo, task.id, {
      text: "重启后第一轮",
      runnerOverride: { harness: "codex", model: "gpt" },
    });
    await waitForIdle(executor1, repo, task.id);

    const after1 = readTaskState(repo, task.id);
    expect(after1.nextDispatchSeq).toBe(99);
    expect(after1.providerSessions["lead::codex"]?.sessionId).toBe("sess-after-restart-1");
    expect(after1.providerSessions["lead::codex"]?.dispatchSeq).toBe(99);

    // Fresh HubExecutor #2 (simulates a second Hub restart)
    emittedSession = "sess-after-restart-2";
    const executor2 = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([driver]),
    });
    await executor2.dispatchTaskTurn(repo, task.id, {
      text: "重启后第二轮",
      runnerOverride: { harness: "codex", model: "gpt" },
    });
    await waitForIdle(executor2, repo, task.id);

    const after2 = readTaskState(repo, task.id);
    expect(after2.nextDispatchSeq).toBe(100);
    expect(after2.providerSessions["lead::codex"]?.sessionId).toBe("sess-after-restart-2");
    expect(after2.providerSessions["lead::codex"]?.dispatchSeq).toBe(100);
  });
});

describe("P0-3: Reliable persistent queue (non-LLM commands & startup failure preservation)", () => {
  test("queued /check and /compact execute in order and continue draining subsequent LLM turns", async () => {
    const repo = makeTempGitRepo("mgs-p03-slash-");
    await initProject(repo, {
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [{ id: "smoke", name: "Smoke", command: "echo ok" }] },
    });
    const task = await createTask(repo, { title: "Queue with slash commands" });
    await createTaskWorktree(repo, task.id);

    let releaseFirstRun!: () => void;
    const promptsSeen: string[] = [];
    let callIndex = 0;

    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      attach: (_child, options) => {
        const idx = ++callIndex;
        promptsSeen.push(options.prompt);
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
          done: (async () => {
            if (idx === 1) {
              await new Promise<void>((resolve) => {
                releaseFirstRun = resolve;
              });
              options.onReplyText("第一轮完成");
            } else {
              options.onReplyText("第二轮排队消息完成");
            }
            return { exitCode: 0 };
          })(),
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([driver]),
    });

    await executor.dispatchTaskTurn(repo, task.id, { text: "初始任务" });
    const q1 = await executor.dispatchTaskTurn(repo, task.id, { text: "/check" });
    const q2 = await executor.dispatchTaskTurn(repo, task.id, { text: "/compact 聚焦剩余问题" });
    const q3 = await executor.dispatchTaskTurn(repo, task.id, { text: "继续修复剩余问题" });
    expect(q1.kind).toBe("queued");
    expect(q2.kind).toBe("queued");
    expect(q3.kind).toBe("queued");

    releaseFirstRun();
    await waitForIdle(executor, repo, task.id);

    const state = readTaskState(repo, task.id);
    expect(state.queuedTurns).toHaveLength(0);
    expect(state.latestChecks?.allPassed).toBe(true);
    expect(state.compactedSummary).toBeTruthy();
    expect(state.messages.some((m) => m.role === "assistant" && m.text.includes("第二轮排队消息完成"))).toBe(true);
    expect(promptsSeen).toHaveLength(2);
    expect(promptsSeen[1]).toContain("继续修复剩余问题");
  });

  test("queued turn is preserved (not lost and no duplicate user message) if startup fails, and lock stays clean", async () => {
    const repo = makeTempGitRepo("mgs-p03-fail-");
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Queue startup failure preservation" });
    await createTaskWorktree(repo, task.id);
    const wt = readTaskState(repo, task.id).worktree.path!;

    let releaseFirstRun!: () => void;
    let shouldFailResolve = false;
    let runCount = 0;

    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: (ctx: DriverResolveContext) => {
        if (shouldFailResolve && ctx.target.harness === "acp") {
          throw new Error("模拟自定义 ACP 配置失效");
        }
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      attach: (_child, options) => {
        const idx = ++runCount;
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
          done: (async () => {
            if (idx === 1) {
              await new Promise<void>((resolve) => {
                releaseFirstRun = resolve;
              });
            }
            options.onReplyText(`run-${idx}-ok`);
            return { exitCode: 0 };
          })(),
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt"), makeHarness("acp", "broken/pro")],
      driverRegistry: new RunDriverRegistry([driver]),
    });

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "第一轮",
      runnerOverride: { harness: "codex", model: "gpt" },
    });
    const queued = await executor.dispatchTaskTurn(repo, task.id, {
      text: "不能丢的排队任务",
      runnerOverride: { harness: "acp", model: "broken/pro" },
    });
    expect(queued.kind).toBe("queued");

    shouldFailResolve = true;
    releaseFirstRun();
    await waitForIdle(executor, repo, task.id);

    const afterFail = readTaskState(repo, task.id);
    // Queued turn must still be intact on disk!
    expect(afterFail.queuedTurns).toHaveLength(1);
    expect(afterFail.queuedTurns[0]?.text).toBe("不能丢的排队任务");
    // Uncommitted user message must have been rolled back so there is no duplicate.
    expect(afterFail.messages.filter((m) => m.text === "不能丢的排队任务")).toHaveLength(0);
    expect(afterFail.attentionReason).toContain("模拟自定义 ACP 配置失效");

    // Worktree lock must NOT be leaked.
    const lease = acquireCodeRootLock(wt, "write", { kind: "verify-no-lock-leak" });
    lease.release();
  });

  test("interactive /check holds busy reservation so concurrent turns queue and drain cleanly afterwards", async () => {
    const repo = makeTempGitRepo("mgs-p03-check-busy-");
    await initProject(repo, {
      automation: { autoCheck: false, autoHeal: false },
      checks: {
        commands: [{ id: "slow-check", name: "Slow Check", command: "sleep 0.25 && echo ok" }],
      },
    });
    const task = await createTask(repo, { title: "Interactive /check busy guard" });
    await createTaskWorktree(repo, task.id);

    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      attach: (_child, options) => ({
        driverId: "mock",
        capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
        done: (async () => {
          options.onReplyText("在 /check 之后顺利执行");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([driver]),
    });

    const checkPromise = executor.dispatchTaskTurn(repo, task.id, { text: "/check" });
    // Immediately send a message while /check is still running -> must queue, not race!
    const followUp = await executor.dispatchTaskTurn(repo, task.id, { text: "检查完请继续" });
    expect(followUp.kind).toBe("queued");

    const checkRes = await checkPromise;
    expect(checkRes.kind).toBe("checks");
    expect(checkRes.checksAllPassed).toBe(true);

    await waitForIdle(executor, repo, task.id);
    const after = readTaskState(repo, task.id);
    expect(after.queuedTurns).toHaveLength(0);
    expect(after.messages.some((m) => m.role === "assistant" && m.text.includes("在 /check 之后顺利执行"))).toBe(true);
  });
});

describe("P0-4: Check skipped transparency and immutable pre-review code snapshot", () => {
  test("skipped checks record outcome='skipped' and are never reported as passed in PR body or delivery suggest", async () => {
    const repo = makeTempGitRepo("mgs-p04-skipped-");
    await initProject(repo, {
      automation: { autoCheck: false, autoHeal: false },
      checks: {
        commands: [
          { id: "core", name: "Core Unit", command: "echo core-ok" },
          { id: "e2e", name: "E2E", command: "echo e2e-ok", matchPaths: ["src/web/**"] },
        ],
      },
    });
    const task = await createTask(repo, { title: "Skipped check PR body" });
    const wt = await createTaskWorktree(repo, task.id);
    fs.writeFileSync(path.join(wt.path!, "src", "core", "app.ts"), "export const v = 2;\n", "utf8");

    const snap = await runTaskChecks(repo, task.id, { postSystemMessage: false });
    const core = snap.results.find((r) => r.checkId === "core")!;
    const e2e = snap.results.find((r) => r.checkId === "e2e")!;
    expect(core.outcome).toBe("passed");
    expect(e2e.outcome).toBe("skipped");
    expect(e2e.skipped).toBe(true);

    const prBody = composePrBody({
      body: "- 更新 app.ts",
      verification: {
        checks: snap.results.map((r) => ({
          name: r.name,
          passed: r.passed,
          skipped: r.skipped,
          skipReason: r.skipReason,
          timedOut: r.timedOut,
        })),
      },
    });
    expect(prBody).toContain("- Core Unit：通过");
    expect(prBody).toContain("- E2E：已跳过（未命中触发路径）");
    expect(prBody).not.toContain("- E2E：通过");

    // HubExecutor.summarizeDelivery fallback must also preserve skipped status.
    const executor = new HubExecutor({ initialHarnesses: [] });
    const suggestion = await executor.summarizeDelivery(repo, task.id);
    expect(suggestion.prBody).toContain("- Core Unit：通过");
    expect(suggestion.prBody).toContain("- E2E：已跳过（未命中触发路径）");
    expect(suggestion.prBody).not.toContain("- E2E：通过");
  });

  test("opt-in pinned review binds to immutable pre-review snapshot so mid-review edits mark review stale", async () => {
    const prevPinned = process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
    process.env.MANGOSTEEN_REVIEW_PINNED_COPY = "1";
    try {
    const repo = makeTempGitRepo("mgs-p04-review-");
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Mid-review edit staleness" });
    const wt = await createTaskWorktree(repo, task.id);
    fs.writeFileSync(path.join(wt.path!, "src", "core", "app.ts"), "export const v = 2;\n", "utf8");

    fs.writeFileSync(path.join(wt.path!, "new.ts"), "UNTRACKED_A");
    fs.writeFileSync(path.join(wt.path!, "staged.ts"), "STAGED_A");
    execFileSync("git", ["add", "staged.ts"], { cwd: wt.path! });
    fs.writeFileSync(path.join(wt.path!, ".env.local"), "PRIVATE_MARKER");
    fs.symlinkSync(path.join(wt.path!, ".env.local"), path.join(wt.path!, "outside"));
    let observed: string[] = [];
    let reviewDir = "";
    const diffBefore = await getTaskDiff(repo, task.id);
    const fingerprintBefore = diffBefore.observation.fingerprint;
    expect(fingerprintBefore).toBeTruthy();

    let releaseReview!: () => void;
    let reviewStarted!: () => void;
    const reviewStartedPromise = new Promise<void>((resolve) => {
      reviewStarted = resolve;
    });

    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      attach: (_child, options: DriverAttachOptions) => ({
        driverId: "mock",
        capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
        done: (async () => {
          reviewStarted();
          await new Promise<void>((resolve) => {
            releaseReview = resolve;
          });
          reviewDir = options.cwd;
          observed = [
            ...["src/core/app.ts", "new.ts", "staged.ts"].map(file => fs.readFileSync(path.join(options.cwd, file), "utf8")),
            ...[".env.local", "outside", ".git", ".mangosteen"].map(file => String(fs.existsSync(path.join(options.cwd, file)))),
            String(options.prompt.includes("PRIVATE_MARKER")), String(options.extraDirs?.length ?? 0),
            String(options.mcpServers?.length ?? 0),
            String(options.onApprovalRequest({ protocol: "codex", kind: "command", command: "bun test" })),
          ];
          options.onReplyText("```mangosteen-review\n{\"verdict\":\"pass\",\"summary\":\"Looks good on version A\",\"findings\":[]}\n```");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([driver]),
    });

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "/review",
      runnerOverride: { harness: "codex", model: "gpt" },
    });
    await reviewStartedPromise;

    // Simulate user editing the worktree in an external editor while /review is still running!
    fs.writeFileSync(path.join(wt.path!, "src", "core", "app.ts"), "export const v = 999;\n", "utf8");
    fs.writeFileSync(path.join(wt.path!, "new.ts"), "UNTRACKED_B");
    fs.writeFileSync(path.join(wt.path!, "staged.ts"), "STAGED_B");
    const diffAfter = await getTaskDiff(repo, task.id);
    expect(diffAfter.observation.fingerprint).not.toBe(fingerprintBefore);

    releaseReview();
    await waitForIdle(executor, repo, task.id);

    const detail = getTask(repo, task.id, { currentCodeTreeHash: diffAfter.observation.fingerprint });
    expect(observed).toEqual(["export const v = 2;\n", "UNTRACKED_A", "STAGED_A", "false", "false", "false", "false", "false", "0", "0", "false"]);
    expect(fs.existsSync(reviewDir)).toBe(false);
    const historical = detail.state.messages.find(m => m.role === "reviewer")?.reviewReport;
    expect(historical?.reviewedCodeTreeHash).toBe(fingerprintBefore);
    expect(historical?.evidence?.coverage).toBe("partial");
    const kept = execFileSync("git", ["ls-tree", "-r", "--name-only", historical!.reviewedCommit!], { cwd: repo, encoding: "utf8" });
    expect(kept).toContain("staged.ts");
    expect(kept).not.toContain(".env.local");
    expect(kept).not.toContain("outside");
    expect(detail.state.latestReview).toBeNull();
    expect(detail.reviewStale).toBe(true);
    } finally {
      if (prevPinned === undefined) delete process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
      else process.env.MANGOSTEEN_REVIEW_PINNED_COPY = prevPinned;
    }
  });
});

describe("P0-5: Run handle eviction, startup lock safety, and childPid persistence", () => {
  test("completed runs are evicted from memory while persisted logs and traces remain readable from disk", async () => {
    const repo = makeTempGitRepo("mgs-p05-evict-");
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Memory eviction" });
    await createTaskWorktree(repo, task.id);

    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      attach: (_child, options) => ({
        driverId: "mock",
        capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
        done: (async () => {
          options.onDisplayText("persisted-log-line\n");
          options.onTraceEvent({ type: "thinking", turnIndex: 1, text: "checking" });
          options.onReplyText("done");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([driver]),
    });

    const first = await executor.dispatchTaskTurn(repo, task.id, { text: "turn 1" });
    await waitForIdle(executor, repo, task.id);
    const second = await executor.dispatchTaskTurn(repo, task.id, { text: "turn 2" });
    await waitForIdle(executor, repo, task.id);

    // No completed handles may linger in memory!
    expect(executor.getLiveRunCount()).toBe(0);
    expect(executor.listActiveRuns(repo)).toHaveLength(0);

    // Logs & traces remain fully readable from disk.
    expect(executor.readRunLog(repo, task.id, first.runId!)).toContain("persisted-log-line");
    expect(executor.readRunTrace(repo, task.id, second.runId!).hasTrace).toBe(true);
  });

  test("faults during resolveSpawn or driver.attach release code-root lock and leave zero lingering active state", async () => {
    const repo = makeTempGitRepo("mgs-p05-fault-");
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Startup fault rollback" });
    const wt = await createTaskWorktree(repo, task.id);

    let faultMode: "resolve" | "attach" | "none" = "resolve";
    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => {
        if (faultMode === "resolve") {
          throw new Error("resolveSpawn boom");
        }
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      attach: (_child, options) => {
        if (faultMode === "attach") {
          throw new Error("driver.attach boom");
        }
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
          done: (async () => {
            options.onReplyText("recovered ok");
            return { exitCode: 0 };
          })(),
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([driver]),
    });

    // 1. Throw during resolveSpawn -> lock never leaked!
    await expect(executor.dispatchTaskTurn(repo, task.id, { text: "boom 1" })).rejects.toThrow("resolveSpawn boom");
    expect(executor.isTaskBusy(repo, task.id)).toBe(false);
    expect(executor.getLiveRunCount()).toBe(0);
    const lease1 = acquireCodeRootLock(wt.path!, "write", { kind: "probe-after-resolve-fail" });
    lease1.release();

    // 2. Throw synchronously during driver.attach (after lock + spawn + map registration) -> full rollback!
    faultMode = "attach";
    await expect(executor.dispatchTaskTurn(repo, task.id, { text: "boom 2" })).rejects.toThrow("driver.attach boom");
    expect(executor.isTaskBusy(repo, task.id)).toBe(false);
    expect(executor.getLiveRunCount()).toBe(0);
    const lease2 = acquireCodeRootLock(wt.path!, "write", { kind: "probe-after-attach-fail" });
    lease2.release();

    // 3. Subsequent normal turn succeeds cleanly on the same worktree!
    faultMode = "none";
    await executor.dispatchTaskTurn(repo, task.id, { text: "recover now" });
    await waitForIdle(executor, repo, task.id);
    expect(readTaskState(repo, task.id).messages.some((m) => m.text === "recovered ok")).toBe(true);
    expect(executor.getLiveRunCount()).toBe(0);
  });

  test("persists childPid on live runs and recoverOrphanedRuns marks dead-hub runs failed with attentionReason", async () => {
    const repo = makeTempGitRepo("mgs-p05-orphan-");
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Orphan recovery & childPid" });
    await createTaskWorktree(repo, task.id);

    let releaseLive!: () => void;
    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "sleep", args: ["10"], displayCommand: "sleep 10", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      attach: (_child, options) => ({
        driverId: "mock",
        capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
        done: (async () => {
          await new Promise<void>((resolve) => {
            releaseLive = resolve;
          });
          options.onReplyText("finished");
          return { exitCode: 0 };
        })(),
        cancel: () => {
          releaseLive?.();
        },
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([driver]),
    });

    const dispatched = await executor.dispatchTaskTurn(repo, task.id, { text: "check childPid" });
    const runningRecord = readTaskState(repo, task.id).runs.find((r) => r.id === dispatched.runId);
    expect(typeof runningRecord?.childPid).toBe("number");
    expect(runningRecord!.childPid!).toBeGreaterThan(1);

    await executor.cancelTaskRun(repo, task.id, dispatched.runId);
    await waitForIdle(executor, repo, task.id);
    expect(executor.getLiveRunCount()).toBe(0);

    // Simulate an orphaned running record left behind by a dead Hub PID.
    await upsertTaskRun(repo, task.id, {
      id: "run-orphan-1",
      taskId: task.id,
      action: "turn",
      harness: "codex",
      model: "gpt",
      hubPid: 999_999_999,
      childPid: 999_999_998,
      status: "running",
      startedAt: Date.now() - 60_000,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      logPath: "runs/run-orphan-1.log",
    });

    await executor.recoverOrphanedRuns([repo]);
    const recovered = readTaskState(repo, task.id);
    const orphan = recovered.runs.find((r) => r.id === "run-orphan-1");
    expect(orphan?.status).toBe("failed");
    expect(orphan?.errorSummary).toContain("孤儿运行");
    expect(recovered.attentionReason).toContain("重启导致运行中断");
  });
});

describe("M4 pinned review evidence", () => {
  test("review-only mounts defer host setup until the first ordinary turn", async () => {
    const repo = makeTempGitRepo("mgs-setup-");
    await initProject(repo, { worktree: { enabled: true, setupScript: "echo setup >> .setup-marker" } });
    const { id } = await createTask(repo, { title: "Review before setup" });
    const first = await ensureTaskWorktreeMounted(repo, id, { skipSetup: true });
    const marker = path.join(first.codeRoot, ".setup-marker");
    expect(first.worktree.setupStatus).toBe("pending");
    expect(fs.existsSync(marker)).toBeFalse();
    await ensureTaskWorktreeMounted(repo, id, { skipSetup: true });
    expect(fs.existsSync(marker)).toBeFalse();
    await ensureTaskWorktreeMounted(repo, id);
    await ensureTaskWorktreeMounted(repo, id);
    expect(fs.readFileSync(marker, "utf8").trim()).toBe("setup");
  });

  test("late A, older B and partial passes cannot displace a verified B block in list, detail, summary or PR", async () => {
    const repo = makeTempGitRepo("mgs-evidence-");
    await initProject(repo);
    const { id } = await createTask(repo, { title: "Review order" });
    const wt = await createTaskWorktree(repo, id);
    const file = path.join(wt.path!, "src/core/app.ts");
    fs.writeFileSync(file, "A");
    const a = await inspectTaskWorktree(repo, id);
    fs.writeFileSync(file, "B");
    const b = await inspectTaskWorktree(repo, id);
    await appendTaskMessage(repo, id, { role: "user", slashCommand: "review", text: "/review" });
    const keys = reviewKeys(readTaskState(repo, id));
    const complete = async (seq: number, tree: string, verdict: "pass" | "block", partial = false) => {
      const report: ReviewReport = {
        id: "review-" + seq, reviewerHarness: "codex", reviewerModel: "gpt", verdict,
        summary: "result-" + seq, markdown: "report", reviewedAt: Date.now(),
        reviewedCodeTreeHash: tree, reviewedBaseBranchHead: b.currentBaseBranchHead,
        evidence: { ...keys, dispatchSeq: seq, baselineHead: b.baseHead!, coverage: partial ? "partial" : "full" },
      };
      await appendTaskMessage(repo, id, {
        role: "reviewer", text: report.summary, reviewReport: report, reviewObservation: b,
      });
    };
    await complete(3, b.codeTreeHash!, "block");
    await complete(1, a.codeTreeHash!, "pass");
    await complete(2, b.codeTreeHash!, "pass");
    await complete(4, b.codeTreeHash!, "pass", true);
    const observed = { currentCodeTreeHash: b.codeTreeHash, currentBaseBranchHead: b.currentBaseBranchHead };
    const detail = getTask(repo, id, observed);
    expect(detail.state.messages.filter(m => m.reviewReport)).toHaveLength(4);
    expect(detail.state.latestReview?.id).toBe("review-3");
    expect(detail.derivedStatus).toBe("review_concern");
    expect(listTasks(repo)[0]?.reviewVerdict).toBe("block");
    expect(readTaskIndex(repo).tasks[0]?.observedCodeTreeHash).toBe(b.codeTreeHash);
    const draft = buildDeterministicDeliveryDraft({
      title: "test", fingerprint: b.codeTreeHash, latestReview: detail.state.latestReview,
    });
    expect(draft.prBody).toContain("result-3");
    expect(draft.prBody).not.toContain("result-1");
    const hub = new HubExecutor({ initialHarnesses: [] });
    const suggestion = await hub.summarizeDelivery(repo, id, {});
    expect(suggestion.prBody).toContain("result-3");
    const drifted = getTask(repo, id, { ...observed, currentBaselineHead: "f".repeat(40) });
    expect(drifted.state.latestReview).toBeNull();
    expect(drifted.reviewBaseDrifted).toBeTrue();
    expect(getTask(repo, id, { ...observed, currentBaseBranchHead: null }).reviewStale).toBe(true);
    expect(getTask(repo, id, { ...observed, currentBaseBranchHead: "f".repeat(40) }).state.latestReview).toBeNull();
    // A focused /review request (pending, failed, partial, or even passing with narrowed scope)
    // must NEVER erase an active full-project block verdict on the same code version.
    await appendTaskMessage(repo, id, { role: "user", slashCommand: "review", text: "/review API only" });
    expect(getTask(repo, id, observed).state.latestReview?.id).toBe("review-3");
    expect(listTasks(repo)[0]?.reviewVerdict).toBe("block");
    const focusedKeys = reviewKeys(readTaskState(repo, id), "API only");
    await appendTaskMessage(repo, id, {
      role: "reviewer",
      text: "focused pass",
      reviewReport: {
        id: "review-5",
        reviewerHarness: "codex",
        reviewerModel: "gpt",
        verdict: "pass",
        summary: "focused-api-ok",
        markdown: "report",
        reviewedAt: Date.now(),
        reviewedCodeTreeHash: b.codeTreeHash!,
        reviewedBaseBranchHead: b.currentBaseBranchHead,
        evidence: { ...focusedKeys, dispatchSeq: 5, baselineHead: b.baseHead!, coverage: "full" },
      },
      reviewObservation: b,
    });
    expect(getTask(repo, id, observed).state.latestReview?.id).toBe("review-3");
    expect(listTasks(repo)[0]?.reviewVerdict).toBe("block");
    expect((await hub.summarizeDelivery(repo, id, {})).prBody).toContain("result-3");
    await appendTaskMessage(repo, id, { role: "user", slashCommand: "review", text: "/review" });
    await appendTaskMessage(repo, id, { role: "user", text: "New acceptance criteria" });
    expect(listTasks(repo)[0]?.reviewVerdict).toBeNull();
    expect((await hub.summarizeDelivery(repo, id, {})).prBody).not.toContain("result-3");
  });
});
