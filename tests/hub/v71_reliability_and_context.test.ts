import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  allocateTaskDispatchSeq,
  createTask,
  createTaskWorktree,
  detectWorktreeFileOverlaps,
  enqueueTurn,
  getTask,
  HUB_INTERRUPTED_ATTENTION_REASON,
  initProject,
  readTaskState,
  rewindTaskToMessage,
  runTaskChecks,
  taskRunsDir,
  tasksIndexPath,
  updateProjectConfig,
  updateTaskMeta,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { DriverAttachOptions, HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { buildReviewPromptWithMetrics, buildTurnPromptWithMetrics } from "../../src/hub/prompt.ts";
import { resolveQuotaPool } from "../../src/hub/pricing.ts";
import { recoveryHint, classifyRateLimitOrQuotaError, pickEligibleTarget } from "../../src/hub/routing.ts";
import { clearModelCooldown, recordModelRunOutcome } from "../../src/hub/telemetry.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";
import { createTaskInvalidationCoalescer, invalidateProjectTasks, qk, queryClient } from "../../src/web/queries.ts";

const tempDirs: string[] = [];
const serverHandles: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(prefix = "mgs-v71-"): string {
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
  fs.mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "src", "shared.ts"), "export const x = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "src", "other.ts"), "export const y = 2;\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

function makeHarness(
  id: "codex" | "agy" | "acp",
  models: Array<{ id: string; tier?: "sota" | "balanced" | "fast" }>,
  billingMode: "subscription" | "api" | "free" | null = id === "codex" || id === "agy" ? "subscription" : null,
): HarnessInfo {
  return {
    id,
    label: id.toUpperCase(),
    subscription: "test",
    ...(billingMode ? { billingMode } : {}),
    installed: true,
    executable: process.execPath,
    defaultModel: models[0]!.id,
    models: models.map((m) => ({
      id: m.id,
      label: m.id,
      tier: m.tier ?? "balanced",
      source: "detected",
    })),
    detectedAt: Date.now(),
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
  clearModelCooldown();
  while (serverHandles.length > 0) serverHandles.pop()!.stop();
  queryClient.clear();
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

describe("v7.1 Area 1: Multi-worktree performance, index write skipping, and scoped refresh", () => {
  test("allocateTaskDispatchSeq preserves updatedAt and skips redundant tasks/index.json rewrites", async () => {
    const repo = makeTempGitRepo("mgs-v71-index-");
    await initProject(repo);
    const task = await createTask(repo, { title: "No-op index write test" });
    const indexFile = tasksIndexPath(repo);

    // Backdate index mtime so any rewrite would visibly bump it.
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(indexFile, past, past);
    const beforeMtime = fs.statSync(indexFile).mtimeMs;
    const beforeUpdatedAt = readTaskState(repo, task.id).updatedAt;

    const seq1 = await allocateTaskDispatchSeq(repo, task.id);
    const seq2 = await allocateTaskDispatchSeq(repo, task.id);
    expect(seq2).toBe(seq1 + 1);
    expect(readTaskState(repo, task.id).updatedAt).toBe(beforeUpdatedAt);
    expect(fs.statSync(indexFile).mtimeMs).toBe(beforeMtime);
  });

  test("detectWorktreeFileOverlaps uses bounded concurrency and accurately tracks clean/dirty/reverted edits", async () => {
    const repo = makeTempGitRepo("mgs-v71-overlap-");
    await initProject(repo);
    const t1 = await createTask(repo, { title: "WT 1" });
    const t2 = await createTask(repo, { title: "WT 2" });
    const t3 = await createTask(repo, { title: "WT 3" });
    await createTaskWorktree(repo, t1.id);
    await createTaskWorktree(repo, t2.id);
    await createTaskWorktree(repo, t3.id);

    const wt1 = readTaskState(repo, t1.id).worktree.path!;
    const wt2 = readTaskState(repo, t2.id).worktree.path!;
    const wt3 = readTaskState(repo, t3.id).worktree.path!;

    // Commit overlapping edit in wt1 (clean worktree -> eligible for cache) and dirty edit in wt2.
    fs.writeFileSync(path.join(wt1, "src", "shared.ts"), "export const x = 10;\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: wt1, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "edit shared"], { cwd: wt1, stdio: "ignore" });
    fs.writeFileSync(path.join(wt2, "src", "shared.ts"), "export const x = 20;\n", "utf8");
    fs.writeFileSync(path.join(wt3, "src", "other.ts"), "export const y = 99;\n", "utf8");

    const first = await detectWorktreeFileOverlaps(repo, { concurrency: 2 });
    expect(first[t1.id]?.[0]?.taskId).toBe(t2.id);
    expect(first[t1.id]?.[0]?.files).toEqual(["src/shared.ts"]);
    expect(first[t2.id]?.[0]?.taskId).toBe(t1.id);
    expect(first[t3.id]).toBeUndefined();

    // Second call hits clean cache for wt1 and remains exact.
    const second = await detectWorktreeFileOverlaps(repo, { concurrency: 1 });
    expect(second[t1.id]?.[0]?.files).toEqual(["src/shared.ts"]);

    // Reverting wt2 back to base content must immediately clear the overlap (no stale cache).
    fs.writeFileSync(path.join(wt2, "src", "shared.ts"), "export const x = 1;\n", "utf8");
    const third = await detectWorktreeFileOverlaps(repo, { concurrency: 2 });
    expect(third[t1.id]).toBeUndefined();
    expect(third[t2.id]).toBeUndefined();
  });

  test("createTaskInvalidationCoalescer merges burst events and invalidateProjectTasks scopes by projectId", async () => {
    const calls: Array<{ projectId: string | null; taskId?: string | null }> = [];
    const coalescer = createTaskInvalidationCoalescer((projectId, taskId) => {
      calls.push({ projectId, taskId });
    }, 30);

    for (let i = 0; i < 5; i++) {
      coalescer.schedule("proj-a", "task-1");
    }
    coalescer.schedule("proj-b", "task-2");
    await Bun.sleep(60);
    coalescer.dispose();

    expect(calls).toEqual([
      { projectId: "proj-a", taskId: "task-1" },
      { projectId: "proj-b", taskId: "task-2" },
    ]);

    // Seed caches for two different projects and ensure invalidating proj-a leaves proj-b untouched.
    queryClient.setQueryData(qk.tasks("proj-a", "open", ""), { items: [] });
    queryClient.setQueryData(qk.tasks("proj-b", "open", ""), { items: [] });
    queryClient.setQueryData(qk.worktreeOverlaps("proj-a"), { overlaps: {} });
    queryClient.setQueryData(qk.worktreeOverlaps("proj-b"), { overlaps: {} });
    queryClient.setQueryData(qk.task("proj-a", "task-1"), { detail: {} });
    queryClient.setQueryData(qk.task("proj-b", "task-2"), { detail: {} });

    invalidateProjectTasks("proj-a", "task-1");

    expect(queryClient.getQueryState(qk.tasks("proj-a", "open", ""))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.worktreeOverlaps("proj-a"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.task("proj-a", "task-1"))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(qk.tasks("proj-b", "open", ""))?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(qk.worktreeOverlaps("proj-b"))?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(qk.task("proj-b", "task-2"))?.isInvalidated).toBe(false);
  });
});

describe("v7.1 Area 2: Failure classification, cancellable checks/pipeline, cooldowns & recovery APIs", () => {
  test("classifyRateLimitOrQuotaError distinguishes quota exhaustion vs transient rate limit", () => {
    expect(classifyRateLimitOrQuotaError("insufficient_quota: monthly billing limit exceeded", 1)).toBe("quota_exhausted");
    expect(classifyRateLimitOrQuotaError("HTTP 429 Too Many Requests, retry after 30s", 1)).toBe("rate_limit");
    expect(classifyRateLimitOrQuotaError("TypeError: cannot read property foo of undefined", 1)).toBeNull();
    expect(classifyRateLimitOrQuotaError("insufficient_quota", 0)).toBeNull();
  });

  test("pickEligibleTarget skips cooling models/pools and disabled harnesses, preferring another quota pool", () => {
    const now = Date.now();
    const codex = makeHarness("codex", [{ id: "gpt-5.4", tier: "sota" }, { id: "gpt-5.4-mini", tier: "balanced" }]);
    const agy = makeHarness("agy", [{ id: "gemini-3.1-pro-high", tier: "sota" }]);
    const acp = makeHarness("acp", [{ id: "deepseek-acp/deepseek-v4-pro", tier: "balanced" }]);

    expect(pickEligibleTarget({ harnesses: [acp, codex, agy], poolCooldowns: { "openai-codex": now + 60_000 }, now }))
      .toEqual({ harness: "agy", model: "gemini-3.1-pro-high" });
    // With the lead still eligible, prefer another reviewer even within the same subscription.
    expect(pickEligibleTarget({
      current: { harness: "agy", model: "gemini-3.1-pro-high" },
      reviewLead: { harness: "codex", model: "gpt-5.4" },
      harnesses: [codex, agy, acp],
    })).toEqual({ harness: "codex", model: "gpt-5.4-mini" });

    // Codex quota pool cooling; agy healthy -> should pick agy (different pool & sota).
    const picked = pickEligibleTarget({
      current: { harness: "codex", model: "gpt-5.4" },
      harnesses: [codex, agy, acp],
      activeCooldowns: [{ harness: "codex", model: "gpt-5.4", until: now + 60_000 }],
      poolCooldowns: { "openai-codex": now + 60_000 },
      now,
    });
    expect(picked).toEqual({ harness: "agy", model: "gemini-3.1-pro-high" });

    // An unconfirmed API charge cannot be recommended even when the subscription is disabled.
    const pickedRespectingVisibility = pickEligibleTarget({
      current: { harness: "codex", model: "gpt-5.4" },
      harnesses: [codex, agy, acp],
      modelVisibility: { harnesses: { agy: { disabled: true } } },
      activeCooldowns: [{ harness: "codex", model: "gpt-5.4", until: now + 60_000 }],
      poolCooldowns: { "openai-codex": now + 60_000 },
      now,
    });
    expect(pickedRespectingVisibility).toBeNull();
    expect(pickEligibleTarget({
      current: { harness: "codex", model: "gpt-5.4" }, harnesses: [codex, agy, acp],
      allowedTargets: [{ harness: "acp", model: "deepseek-acp/deepseek-v4-pro" }],
      billingOverrides: { "deepseek-acp": "subscription" },
    })).toEqual({ harness: "acp", model: "deepseek-acp/deepseek-v4-pro" });
  });

  test("distinguishes reported waits, unknown quota resets and reconnect instructions", () => {
    const now = Date.parse("2026-12-01T10:00:00Z");
    expect(recoveryHint("429 Retry-After: 30", "rate_limit", now)?.cooldownMs).toBe(30_000);
    expect(recoveryHint("429 try again in 2m", "rate_limit", now)?.message).toContain("120 秒");
    expect(recoveryHint("quota exhausted", "quota_exhausted", now)?.message).toContain("未知");
    expect(recoveryHint("reset_at: 2026-12-01T11:00:00Z", "quota_exhausted", now)?.cooldownMs).toBe(3600_000);
    expect(recoveryHint("401 invalid_token", null, now)?.message).toContain("重新登录");
    expect(recoveryHint("HTTP 401 Unauthorized", null, now)?.message).toContain("模型认证失败");
    expect(recoveryHint("status_code: 401", null, now)?.message).toContain("模型认证失败");
    expect(recoveryHint("timeout", null, now)).toBeUndefined();

    // P1 #1: Ordinary numeric 401 mentions must NOT be misclassified as auth failures.
    expect(recoveryHint("Error on line 401: unexpected token", null, now)).toBeUndefined();
    expect(recoveryHint("completed in 401ms with exit 1", null, now)).toBeUndefined();
    expect(recoveryHint("401 tests failed", null, now)).toBeUndefined();

    // P1 #1: Genuine rate_limit / quota_exhausted must evaluate BEFORE auth heuristics
    // even if an earlier tool log tail mentioned 401 or invalid_token.
    const rateWithEarlier401 = recoveryHint(
      "curl output: HTTP 401 invalid_token\nprovider response: 429 Retry-After: 45",
      "rate_limit",
      now,
    );
    expect(rateWithEarlier401?.message).toContain("429");
    expect(rateWithEarlier401?.message).toContain("45 秒");
    expect(rateWithEarlier401?.cooldownMs).toBe(45_000);

    const quotaWithEarlier401 = recoveryHint(
      "earlier log: HTTP 401 Unauthorized\nquota exceeded reset_at: 2026-12-01T11:00:00Z",
      "quota_exhausted",
      now,
    );
    expect(quotaWithEarlier401?.message).toContain("额度已耗尽");
    expect(quotaWithEarlier401?.cooldownMs).toBe(3600_000);
  });

  test("PostRunPipeline does not misclassify rawLog 401 noise as auth error and preserves 429 cooldown", async () => {
    const repo = makeTempGitRepo("mgs-v71-recovery-401-");
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Recovery classification" });

    let mode: "line401" | "rate429With401Log" = "line401";
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: true }),
      capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: false }),
      attach: (_child, options) => ({
        driverId: "mock",
        capabilities: { steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: false },
        done: (async () => {
          if (mode === "line401") {
            options.onDisplayText("Running test suite... failed at src/app.ts line 401 (401ms)\n");
            return { exitCode: 1, errorMessage: "Build failed at src/app.ts:401" };
          }
          options.onDisplayText("Earlier tool output: HTTP 401 invalid_token\n");
          return { exitCode: 1, errorMessage: "HTTP 429 Too Many Requests, Retry-After: 90" };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", [{ id: "gpt-5.4", tier: "sota" }])],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "run build",
      runnerOverride: { harness: "codex", model: "gpt-5.4" },
    });
    await waitForIdle(executor, repo, task.id);
    const run1 = readTaskState(repo, task.id).runs.at(-1)!;
    expect(run1.status).toBe("failed");
    expect(run1.errorSummary).toBe("Build failed at src/app.ts:401");
    expect(run1.errorSummary).not.toContain("认证失败");

    mode = "rate429With401Log";
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "retry after build",
      runnerOverride: { harness: "codex", model: "gpt-5.4" },
    });
    await waitForIdle(executor, repo, task.id);
    const run2 = readTaskState(repo, task.id).runs.at(-1)!;
    expect(run2.status).toBe("failed");
    expect(run2.failureCategory).toBe("rate_limit");
    expect(run2.rateLimited).toBe(true);
    expect(run2.errorSummary).toContain("429");
    expect(run2.errorSummary).toContain("90 秒");
    executor.shutdownAll();
  });

  test("pickEligibleTarget evaluates all custom ACP agents/pools and rejects unverified API-mode Codex/AGY", () => {
    // P2 #5: Multiple custom ACP agents share one HarnessInfo (`id: "acp"`); do not break after agent-a.
    const acp = makeHarness("acp", [
      { id: "agent-a/fast", tier: "fast" },
      { id: "agent-b/pro", tier: "sota" },
    ]);
    const pickedAcp = pickEligibleTarget({
      current: { harness: "acp", model: "agent-a/main" },
      harnesses: [acp],
      billingOverrides: { "agent-a": "subscription", "agent-b": "subscription" },
    });
    expect(pickedAcp).toEqual({ harness: "acp", model: "agent-b/pro" });

    // C2 Finding #2: Codex/AGY default fail-closed to "api" unless subscription/free is positively verified.
    expect(resolveQuotaPool("codex", "gpt-5.4").billingMode).toBe("api");
    expect(resolveQuotaPool("agy", "gemini-4-hydrogen").billingMode).toBe("api");
    expect(resolveQuotaPool("codex", "gpt-5.4", { detectedBillingMode: "subscription" }).billingMode).toBe("subscription");
    expect(resolveQuotaPool("codex", "gpt-5.4", { detectedBillingMode: "api" }).billingMode).toBe("api");

    const apiCodex = makeHarness("codex", [{ id: "gpt-5.4", tier: "sota" }], "api");
    const unverifiedAgy = makeHarness("agy", [{ id: "gemini-4-hydrogen", tier: "sota" }], null);
    expect(pickEligibleTarget({ harnesses: [apiCodex, unverifiedAgy] })).toBeNull();
    expect(
      pickEligibleTarget({
        current: { harness: "codex", model: "gpt-5.4" },
        harnesses: [apiCodex, unverifiedAgy],
      }),
    ).toBeNull();

    // Explicit billingOverride or verified subscription admits the target cleanly.
    expect(
      pickEligibleTarget({
        harnesses: [apiCodex, makeHarness("agy", [{ id: "gemini-4-hydrogen", tier: "sota" }], "subscription")],
      }),
    ).toEqual({ harness: "agy", model: "gemini-4-hydrogen" });
  });

  test("runTaskChecks aborts running slow check cleanly when AbortSignal fires", async () => {
    const repo = makeTempGitRepo("mgs-v71-abort-check-");
    await initProject(repo, {
      checks: {
        commands: [{ id: "slow", name: "Slow Check", command: "sleep 8" }],
      },
    });
    const task = await createTask(repo, { title: "Abortable check" });
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 150);

    const snap = await runTaskChecks(repo, task.id, { signal: ac.signal, postSystemMessage: true });
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(3_000);
    expect(snap.allPassed).toBe(false);
    expect(snap.results[0]?.cancelled).toBe(true);
    expect(snap.results[0]?.outcome).toBe("cancelled");
  });

  test("HubExecutor.cancelTaskRun aborts manual /check and does not drain queued turns", async () => {
    const repo = makeTempGitRepo("mgs-v71-cancel-pipeline-");
    await initProject(repo, {
      checks: {
        commands: [{ id: "slow", name: "Slow Check", command: "sleep 8" }],
      },
    });
    const task = await createTask(repo, { title: "Cancel checks pipeline" });
    await createTaskWorktree(repo, task.id);

    let runCount = 0;
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: true }),
      capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: false }),
      attach: (_child, options) => ({
        driverId: "mock",
        capabilities: { steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: false },
        done: (async () => {
          runCount += 1;
          options.onReplyText("should not run");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const phases: string[] = [];
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", [{ id: "gpt-5.4" }])],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    executor.subscribe((ev) => {
      if (ev.type === "pipeline.phase") phases.push(String(ev.phase));
    });

    const checkPromise = executor.dispatchTaskTurn(repo, task.id, { text: "/check" });
    await enqueueTurn(repo, task.id, { text: "follow up turn that must wait", mode: "auto" });

    // Wait until /check enters checks phase, then cancel via cancelTaskRun.
    const deadline = Date.now() + 5_000;
    while (!phases.includes("checks") && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(phases).toContain("checks");

    const t0 = Date.now();
    const cancelled = await executor.cancelTaskRun(repo, task.id);
    expect(cancelled).toBe(true);
    await checkPromise;
    await waitForIdle(executor, repo, task.id, 4_000);
    expect(Date.now() - t0).toBeLessThan(3_000);

    const finalState = readTaskState(repo, task.id);
    expect(runCount).toBe(0); // queued turn did NOT auto-drain after cancellation!
    expect(finalState.latestChecks?.results[0]?.outcome).toBe("cancelled");
    expect(finalState.queuedTurns.length).toBe(1);
    executor.shutdownAll();
  });

  test("records failureCategory, exposes cooldowns in /api/hub/state, and supports recovery attention/queue endpoints", async () => {
    const repo = makeTempGitRepo("mgs-v71-recovery-api-");
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Quota failure recovery" });

    let mode: "quota" | "ok" = "quota";
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: true }),
      capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: false }),
      attach: (_child, options) => ({
        driverId: "mock",
        capabilities: { steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: false },
        done: (async () => {
          if (mode === "quota") {
            return { exitCode: 1, errorMessage: "insufficient_quota: usage limit reached" };
          }
          options.onReplyText("Recovered successfully!");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const executor = new HubExecutor({
      initialHarnesses: [
        makeHarness("codex", [{ id: "gpt-5.4", tier: "sota" }]),
        makeHarness("agy", [{ id: "gemini-3.1-pro-high", tier: "sota" }]),
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });

    const server = await startMangosteenServer({
      root: repo,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    serverHandles.push(server);

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "do work",
      runnerOverride: { harness: "codex", model: "gpt-5.4" },
    });
    await waitForIdle(executor, repo, task.id);

    const failedState = readTaskState(repo, task.id);
    const lastRun = failedState.runs[failedState.runs.length - 1]!;
    expect(lastRun.status).toBe("failed");
    expect(lastRun.rateLimited).toBe(true);
    expect(lastRun.failureCategory).toBe("quota_exhausted");
    expect(failedState.attentionReason).toBeTruthy();

    // /api/hub/state should expose activeCooldowns & poolCooldowns.
    const hubRes = await fetch(`${server.url}/api/hub/state`);
    expect(hubRes.status).toBe(200);
    const hubJson = (await hubRes.json()) as {
      activeCooldowns: Array<{ harness: string; model: string; until: number }>;
      poolCooldowns: Record<string, number>;
    };
    expect(hubJson.activeCooldowns.some((c) => c.harness === "codex" && c.model === "gpt-5.4")).toBe(true);
    expect(Object.keys(hubJson.poolCooldowns).length).toBeGreaterThan(0);

    // Dismiss attention via API.
    const dismissRes = await fetch(`${server.url}/api/tasks/${task.id}/attention/dismiss`, { method: "POST" });
    expect(dismissRes.status).toBe(200);
    expect(readTaskState(repo, task.id).attentionReason).toBeFalsy();

    // Enqueue a turn, clear queue, re-enqueue, then trigger drain via API.
    await enqueueTurn(repo, task.id, { text: "throwaway queued message", mode: "auto" });
    const clearRes = await fetch(`${server.url}/api/tasks/${task.id}/queue`, { method: "DELETE" });
    expect(clearRes.status).toBe(200);
    expect(readTaskState(repo, task.id).queuedTurns).toHaveLength(0);

    mode = "ok";
    await enqueueTurn(repo, task.id, { text: "resume this queued turn", mode: "auto" });
    const drainRes = await fetch(`${server.url}/api/tasks/${task.id}/queue/drain`, { method: "POST" });
    expect(drainRes.status).toBe(200);
    await waitForIdle(executor, repo, task.id);
    const finalState = readTaskState(repo, task.id);
    expect(finalState.queuedTurns).toHaveLength(0);
    expect(finalState.messages.some((m) => m.text.includes("Recovered successfully!"))).toBe(true);
  });

  test("recoverOrphanedRuns tags interrupted runs with failureCategory='hub_interrupted'", async () => {
    const repo = makeTempGitRepo("mgs-v71-orphan-cat-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Orphan run category" });
    await upsertTaskRun(repo, task.id, {
      id: "run-orphan-1",
      taskId: task.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5.4",
      status: "running",
      startedAt: Date.now() - 10_000,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      logPath: "runs/run-orphan-1.log",
    });
    const executor = new HubExecutor({ initialHarnesses: [] });
    await executor.recoverOrphanedRuns([repo]);
    const st = readTaskState(repo, task.id);
    expect(st.runs[0]?.status).toBe("failed");
    expect(st.runs[0]?.failureCategory).toBe("hub_interrupted");
    executor.shutdownAll();
  });
});

describe("v7.1 Area 3: Context Inspector Lite (metrics, snapshot persistence & preview API)", () => {
  test("prompt builders populate non-empty sections and truncatedSections", async () => {
    const repo = makeTempGitRepo("mgs-v71-prompt-metrics-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Prompt metrics test" });
    const state = readTaskState(repo, task.id);

    const turnBuilt = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: state,
      userText: "Please update module A",
      mode: "auto",
      handoffMode: "fresh_handoff",
      outputLanguage: "zh-CN",
    });
    expect(turnBuilt.sections.length).toBeGreaterThan(0);
    expect(turnBuilt.sections.some((s) => s.key === "role_prefix")).toBe(true);
    expect(turnBuilt.sections.some((s) => s.key === "user_message")).toBe(true);

    const stateWithSkippedCheck = {
      ...state,
      latestChecks: {
        id: "chk-2",
        ranAt: Date.now(),
        codeTreeHash: "hash-1",
        allPassed: true,
        results: [
          {
            id: "c1",
            checkId: "e2e",
            name: "e2e",
            command: "bun test",
            exitCode: 0,
            passed: true,
            skipped: true,
            outcome: "skipped" as const,
            timedOut: false,
            durationMs: 0,
            logPath: "checks/c1.log",
            ranAt: Date.now(),
            outputPreview: "",
          },
        ],
      },
    };
    const reviewBuilt = buildReviewPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: stateWithSkippedCheck,
      diffText: "diff --git a/src/shared.ts b/src/shared.ts\n+export const z = 3;\n",
      changedFiles: ["src/shared.ts"],
      baselineHead: null,
      codeTreeHash: "hash-1",
    });
    expect(reviewBuilt.sections.some((s) => s.key === "worktree_diff")).toBe(true);
    expect(reviewBuilt.sections.some((s) => s.key === "checks_snapshot")).toBe(true);
    expect(reviewBuilt.prompt).toContain("- e2e: skipped");
  });

  test("persists rich .context.json on run and previews native_resume vs cross-model fresh_handoff", async () => {
    const repo = makeTempGitRepo("mgs-v71-context-api-");
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Context Inspector API" });

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: true }),
      capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => ({
        driverId: "mock",
        capabilities: { steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true },
        done: (async () => {
          options.onSessionId("sess-codex-001");
          options.onReplyText("First turn done.");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const executor = new HubExecutor({
      initialHarnesses: [
        makeHarness("codex", [{ id: "gpt-5.4", tier: "sota" }]),
        makeHarness("agy", [{ id: "gemini-3.1-pro-high", tier: "sota" }]),
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });

    const server = await startMangosteenServer({
      root: repo,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    serverHandles.push(server);

    const dispatched = await executor.dispatchTaskTurn(repo, task.id, {
      text: "Implement initial feature",
      runnerOverride: { harness: "codex", model: "gpt-5.4" },
    });
    await waitForIdle(executor, repo, task.id);

    // 1. Persisted run context endpoint returns real sections + handoffReason + promptText.
    const ctxRes = await fetch(`${server.url}/api/tasks/${task.id}/runs/${dispatched.runId}/context`);
    expect(ctxRes.status).toBe(200);
    const ctxJson = (await ctxRes.json()) as {
      hasContext: boolean;
      context: {
        handoffMode: string;
        handoffReason?: string;
        sections: Array<{ name: string; bytes: number; estTokens: number }>;
        truncatedSections: string[];
        promptText?: string;
        handoffMarkdown?: string;
      } | null;
    };
    expect(ctxJson.hasContext).toBe(true);
    expect(ctxJson.context?.handoffMode).toBe("first_run");
    expect(ctxJson.context?.handoffReason).toBeTruthy();
    expect(ctxJson.context?.sections.length).toBeGreaterThan(0);
    expect(ctxJson.context?.promptText).toContain("Implement initial feature");

    // 2. Preview for the SAME model should plan native_resume with sess-codex-001.
    const sameRes = await fetch(
      `${server.url}/api/tasks/${task.id}/context/preview?harness=codex&model=gpt-5.4&mode=auto`,
    );
    expect(sameRes.status).toBe(200);
    const sameJson = (await sameRes.json()) as {
      preview: {
        handoffMode: string;
        handoffReason: string;
        resumedSessionId?: string;
        sections: Array<{ name: string }>;
        providerSessions: Array<{ sessionId: string; healthy: boolean }>;
      };
    };
    expect(sameJson.preview.handoffMode).toBe("native_resume");
    expect(sameJson.preview.resumedSessionId).toBe("sess-codex-001");
    expect(sameJson.preview.sections.length).toBeGreaterThan(0);
    expect(sameJson.preview.providerSessions[0]?.sessionId).toBe("sess-codex-001");

    // 3. Preview for a DIFFERENT model should plan fresh_handoff with living handoffMarkdown.
    const switchRes = await fetch(
      `${server.url}/api/tasks/${task.id}/context/preview?harness=agy&model=gemini-3.1-pro-high&mode=auto`,
    );
    expect(switchRes.status).toBe(200);
    const switchJson = (await switchRes.json()) as {
      preview: {
        handoffMode: string;
        handoffReason: string;
        handoffMarkdown: string;
        sections: Array<{ key: string }>;
      };
    };
    expect(switchJson.preview.handoffMode).toBe("fresh_handoff");
    expect(switchJson.preview.handoffReason).toBeTruthy();
    expect(switchJson.preview.handoffMarkdown).toContain("Context Inspector API");
    expect(switchJson.preview.sections.some((s) => s.key === "role_prefix")).toBe(true);
  });
});

describe("Review retry API", () => {
  async function failedReview() {
    const root = makeTempGitRepo();
    await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
    const { id } = await createTask(root, { title: "Review retry" });
    const tree = await createTaskWorktree(root, id);
    const file = path.join(tree.path!, "src/shared.ts");
    fs.writeFileSync(file, "original\n");
    const reads: string[] = [];
    let attempts = 0;
    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: ({ target }) => ({
        steerMode: "none", tokenStreaming: true, nativeResume: false,
        osSandbox: target.harness === "codex" ? "native" : "none",
      }),
      attach: (_child, options) => {
        reads.push(fs.readFileSync(path.join(options.cwd, "src/shared.ts"), "utf8"));
        attempts++;
        if (attempts > 1) options.onReplyText("审查完成");
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false },
          done: Promise.resolve(attempts === 1 ? { exitCode: 1, errorMessage: "429 rate limit" } : { exitCode: 0 }),
          cancel() {}, flush() {}, readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", [{ id: "first" }, { id: "second" }]), makeHarness("agy", [{ id: "weak" }])],
      driverRegistry: new RunDriverRegistry([driver]),
    });
    await executor.dispatchTaskTurn(root, id, { text: "/review focus", runnerOverride: { harness: "codex", model: "first" } });
    await waitForIdle(executor, root, id);
    const server = await startMangosteenServer({ root, port: 0, hubMode: false, writeDiscovery: false, executor });
    serverHandles.push(server);
    const state = () => readTaskState(root, id);
    const source = state().runs[0]!;
    expect(source.status).toBe("failed");
    expect(executor.nativeReviewTargets().map(t => t.model)).toEqual(["first", "second"]);
    expect(source.reviewInput?.sourceMessageId).toBe(state().messages[0]!.id);
    const body = { runId: source.id, revision: state().revision, idempotencyKey: "retry-1" };
    const post = (payload: object, taskId = id) => fetch(`${server.url}/api/tasks/${taskId}/retry`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    return { reads, root, id, file, executor, source, body, post, state, count: () => attempts };
  }

  test("coalesces concurrent requests, persists the receipt and leaves queued turns alone", async () => {
    const { root, id, executor, source, body, post, state, count } = await failedReview();
    await enqueueTurn(root, id, { text: "保持排队", mode: "auto" });
    const request = { ...body, revision: state().revision, target: { harness: "codex", model: "second" } };
    const results = await Promise.all([post(request), post(request)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    await waitForIdle(executor, root, id);
    const retry = state().runs.at(-1)!;
    expect(retry.reviewRetry?.retryOfRunId).toBe(source.id);
    expect(retry.reviewInput).toEqual(source.reviewInput);
    expect(retry.model).toBe("second");
    for (const response of [...results, await post(request)]) expect(await response.json()).toEqual({ runId: retry.id });
    expect((await post({ ...request, target: undefined })).status).toBe(409);
    expect((await post({ ...request, revision: state().revision, idempotencyKey: "other" })).status).toBe(409);
    expect(state().queuedTurns.map(t => t.text)).toEqual(["保持排队"]);
    expect(count()).toBe(2);
  }, 20000);

  test("rejects forged fields, wrong task, stale revision, sandbox downgrade and rewind", async () => {
    const { root, id, source, body, post, state, count } = await failedReview();
    const other = await createTask(root, { title: "Another task" });
    expect((await post(body, other.id)).status).toBe(409);
    expect((await post({ ...body, action: "turn" })).status).toBe(400);
    expect((await post({ ...body, target: { harness: "codex", model: "first", cwd: "/" } })).status).toBe(400);
    expect((await post({ ...body, revision: body.revision - 1 })).status).toBe(409);
    expect((await post({ ...body, target: { harness: "codex", model: "missing" } })).status).toBe(403);
    expect((await post({ ...body, target: { harness: "agy", model: "weak" } })).status).toBe(403);
    await rewindTaskToMessage(root, id, { messageId: source.reviewInput!.sourceMessageId, mode: "conversation_only" });
    expect((await post({ ...body, revision: state().revision })).status).toBe(409);
    expect(count()).toBe(1);
  }, 20000);

  test("a retained failed review can retry A after the active checkout changed to B", async () => {
    const { file, root, id, executor, body, post, reads, state } = await failedReview();
    fs.writeFileSync(file, "modified\n");
    expect((await post(body)).status).toBe(200);
    await waitForIdle(executor, root, id);
    expect(reads).toEqual(["original\n", "original\n"]);
    expect(state().messages.some(m => m.role === "reviewer")).toBeTrue();
    expect(state().latestReview).toBeNull();
  }, 20000);

  test("a changed review manifest is rejected before starting a process", async () => {
    const { root, id, source, body, post, count } = await failedReview();
    fs.appendFileSync(path.join(taskRunsDir(root, id), `${source.id}.review.json`), " ");
    expect((await post(body)).status).toBe(409);
    expect(count()).toBe(1);
  }, 20000);

  test("rejects changed base, expired snapshots and legacy records", async () => {
    const { root, id, source, body, post, state, count } = await failedReview();

    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("commit", "--allow-empty", "-m", "advance base");
    expect((await post(body)).status).toBe(409);
    git("reset", "--soft", "HEAD~1");
    git("update-ref", "-d", `refs/mangosteen/reviews/${id}/${source.id}`);
    expect(git("for-each-ref", `refs/mangosteen/reviews/${id}/`).length).toBe(0);
    expect((await post(body)).status).toBe(409);
    await upsertTaskRun(root, id, { ...source, reviewInput: undefined });
    expect((await post({ ...body, revision: state().revision })).status).toBe(409);
    expect(count()).toBe(1);
  }, 20000);

  test("retrying a hub_interrupted review clears attentionReason and transitions through running to clean state", async () => {
    const root = makeTempGitRepo("mgs-v71-review-orphan-");
    await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
    const { id } = await createTask(root, { title: "Hub interrupted review retry" });
    const tree = await createTaskWorktree(root, id);
    fs.writeFileSync(path.join(tree.path!, "src/shared.ts"), "interrupted\n");

    let resolveRetryRun: ((r: { exitCode: number }) => void) | null = null;
    let attempts = 0;
    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" }),
      attach: (_child, options) => {
        attempts++;
        if (attempts === 1) {
          return {
            driverId: "mock",
            capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
            done: Promise.resolve({ exitCode: 1, errorMessage: "initial fail" }),
            cancel() {}, flush() {}, readReplyTail: () => "",
          };
        }
        const done = new Promise<{ exitCode: number }>((resolve) => {
          resolveRetryRun = (res) => {
            options.onReplyText("审查通过");
            resolve(res);
          };
        });
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
          done,
          cancel() {}, flush() {}, readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", [{ id: "first" }])],
      driverRegistry: new RunDriverRegistry([driver]),
    });
    await executor.dispatchTaskTurn(root, id, {
      text: "/review orphan check",
      runnerOverride: { harness: "codex", model: "first" },
    });
    await waitForIdle(executor, root, id);

    // Simulate Hub crash while the review run was still running, then recoverOrphanedRuns on restart.
    const originalRun = readTaskState(root, id).runs[0]!;
    await upsertTaskRun(root, id, {
      ...originalRun,
      status: "running",
      endedAt: null,
      exitCode: null,
      failureCategory: undefined,
      errorSummary: undefined,
      hubPid: 99999999,
    });
    await updateTaskMeta(root, id, { attentionReason: null });
    await executor.recoverOrphanedRuns([root]);

    const afterRecover = readTaskState(root, id);
    expect(afterRecover.runs[0]?.failureCategory).toBe("hub_interrupted");
    expect(afterRecover.attentionReason).toBe(HUB_INTERRUPTED_ATTENTION_REASON);
    expect(getTask(root, id).derivedStatus).toBe("needs_attention");

    const server = await startMangosteenServer({ root, port: 0, hubMode: false, writeDiscovery: false, executor });
    serverHandles.push(server);

    const retryRes = await fetch(`${server.url}/api/tasks/${id}/retry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runId: originalRun.id,
        revision: afterRecover.revision,
        idempotencyKey: "retry-orphan-1",
      }),
    });
    expect(retryRes.status).toBe(200);

    // While retry is in-flight, attentionReason is already cleared and derivedStatus is "running".
    const duringRetry = getTask(root, id, { runtime: executor.getRuntimeSignalsForRoot(root).get(id) });
    expect(duringRetry.state.attentionReason).toBeNull();
    expect(duringRetry.derivedStatus).toBe("running");

    resolveRetryRun!({ exitCode: 0 });
    await waitForIdle(executor, root, id);

    const finalDetail = getTask(root, id);
    expect(finalDetail.state.attentionReason).toBeNull();
    expect(finalDetail.derivedStatus).not.toBe("needs_attention");
    expect(finalDetail.state.runs.at(-1)?.status).toBe("succeeded");
  }, 20000);

  test("cancelling an in-flight retry leaves clean non-attention state with no stale attentionReason", async () => {
    const root = makeTempGitRepo("mgs-v71-review-cancel-");
    await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
    const { id } = await createTask(root, { title: "Cancel retry" });
    const tree = await createTaskWorktree(root, id);
    fs.writeFileSync(path.join(tree.path!, "src/shared.ts"), "cancel-test\n");

    let attempts = 0;
    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" }),
      attach: () => {
        attempts++;
        if (attempts === 1) {
          return {
            driverId: "mock",
            capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
            done: Promise.resolve({ exitCode: 1, errorMessage: "429 rate limit" }),
            cancel() {}, flush() {}, readReplyTail: () => "",
          };
        }
        let finish!: (res: { exitCode: number | null }) => void;
        const done = new Promise<{ exitCode: number | null }>((resolve) => {
          finish = resolve;
        });
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
          done,
          cancel() {
            finish({ exitCode: null });
          },
          flush() {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", [{ id: "first" }])],
      driverRegistry: new RunDriverRegistry([driver]),
    });
    await executor.dispatchTaskTurn(root, id, {
      text: "/review cancel check",
      runnerOverride: { harness: "codex", model: "first" },
    });
    await waitForIdle(executor, root, id);
    const failed = readTaskState(root, id);
    expect(failed.attentionReason).toContain("触发模型限流（429）");

    const retryRunId = await executor.retryReview(root, id, {
      runId: failed.runs[0]!.id,
      revision: failed.revision,
      idempotencyKey: "cancel-retry-1",
    });

    const during = getTask(root, id, { runtime: executor.getRuntimeSignalsForRoot(root).get(id) });
    expect(during.state.attentionReason).toBeNull();
    expect(during.derivedStatus).toBe("running");

    const cancelled = await executor.cancelTaskRun(root, id, retryRunId, { waitForSettleMs: 5000 });
    expect(cancelled).toBe(true);
    await waitForIdle(executor, root, id);

    const afterCancel = getTask(root, id);
    expect(afterCancel.state.runs.at(-1)?.status).toBe("cancelled");
    expect(afterCancel.state.attentionReason).toBeNull();
    expect(afterCancel.derivedStatus).not.toBe("needs_attention");
  }, 20000);

  test("supports chained retry (run1 failed -> run2 failed -> run3 succeeds) and preserves unrelated PR attention", async () => {
    const root = makeTempGitRepo("mgs-v71-review-chain-");
    await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
    const { id } = await createTask(root, { title: "Chained retry" });
    const tree = await createTaskWorktree(root, id);
    fs.writeFileSync(path.join(tree.path!, "src/shared.ts"), "chain-test\n");

    let attempts = 0;
    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" }),
      attach: (_child, options) => {
        attempts++;
        if (attempts === 1) {
          return {
            driverId: "mock",
            capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
            done: Promise.resolve({ exitCode: 1, errorMessage: "429 rate limit" }),
            cancel() {}, flush() {}, readReplyTail: () => "",
          };
        }
        if (attempts === 2) {
          return {
            driverId: "mock",
            capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
            done: Promise.resolve({ exitCode: 1, errorMessage: "upstream 502 bad gateway" }),
            cancel() {}, flush() {}, readReplyTail: () => "",
          };
        }
        options.onReplyText("第三次尝试审查通过");
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
          done: Promise.resolve({ exitCode: 0 }),
          cancel() {}, flush() {}, readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", [{ id: "first" }, { id: "second" }])],
      driverRegistry: new RunDriverRegistry([driver]),
    });

    // run1 fails
    await executor.dispatchTaskTurn(root, id, {
      text: "/review",
      runnerOverride: { harness: "codex", model: "first" },
    });
    await waitForIdle(executor, root, id);
    const s1 = readTaskState(root, id);
    const run1 = s1.runs[0]!;
    expect(run1.status).toBe("failed");
    expect(s1.attentionReason).toContain("触发模型限流（429）");

    // run2 retries run1 and fails with a different error
    const run2Id = await executor.retryReview(root, id, {
      runId: run1.id,
      revision: s1.revision,
      idempotencyKey: "chain-retry-1",
      target: { harness: "codex", model: "second" },
    });
    await waitForIdle(executor, root, id);
    const s2 = readTaskState(root, id);
    const run2 = s2.runs.find((r) => r.id === run2Id)!;
    expect(run2.status).toBe("failed");
    expect(run2.reviewRetry?.retryOfRunId).toBe(run1.id);
    expect(run2.reviewInput).toEqual(run1.reviewInput);
    expect(s2.attentionReason).toBe("upstream 502 bad gateway");

    // run3 retries run2 and succeeds
    const run3Id = await executor.retryReview(root, id, {
      runId: run2.id,
      revision: s2.revision,
      idempotencyKey: "chain-retry-2",
      target: { harness: "codex", model: "first" },
    });
    await waitForIdle(executor, root, id);
    const s3 = readTaskState(root, id);
    const run3 = s3.runs.find((r) => r.id === run3Id)!;
    expect(run3.status).toBe("succeeded");
    expect(run3.reviewRetry?.retryOfRunId).toBe(run2.id);
    expect(run3.reviewInput).toEqual(run1.reviewInput);
    expect(s3.attentionReason).toBeNull();
    expect(s3.latestReview).not.toBeNull();
    expect(attempts).toBe(3);

    // Unrelated PR/CI attention must survive a review retry on another task.
    const { id: prTaskId } = await createTask(root, { title: "Preserve PR attention" });
    const prTree = await createTaskWorktree(root, prTaskId);
    fs.writeFileSync(path.join(prTree.path!, "src/shared.ts"), "pr-attention\n");
    attempts = 0; // next run fails, retry succeeds (attempts=1 fails, wait: make attempts=2 succeed -> set attempts=0 then fail 1, then set attempts=2!)
    await executor.dispatchTaskTurn(root, prTaskId, {
      text: "/review pr check",
      runnerOverride: { harness: "codex", model: "first" },
    });
    await waitForIdle(executor, root, prTaskId);
    attempts = 2; // next attach hits attempts===3 (success)
    const prAttention = "PR #99 远端 CI 失败：unit-tests";
    await updateTaskMeta(root, prTaskId, { attentionReason: prAttention });
    const prStateBefore = readTaskState(root, prTaskId);
    await executor.retryReview(root, prTaskId, {
      runId: prStateBefore.runs[0]!.id,
      revision: prStateBefore.revision,
      idempotencyKey: "pr-preserve-1",
    });
    await waitForIdle(executor, root, prTaskId);
    expect(readTaskState(root, prTaskId).attentionReason).toBe(prAttention);
  }, 20000);

  test("returns 409 on vanished worktree TOCTOU or main-dir worktree, allows cold-catalog defaultModel, avoids snapshot on 403 downgrade, and cleans up post-capture throws", async () => {
    const gitRefs = (root: string, taskId: string) =>
      execFileSync("git", ["for-each-ref", "--format=%(refname)", `refs/mangosteen/reviews/${taskId}/`], {
        cwd: root,
        encoding: "utf8",
      })
        .trim()
        .split("\n")
        .filter(Boolean);

    // 1. Pre-capture nativeReadOnly 403 does not create or leak review refs or context files.
    {
      const { root, id, source, body, post } = await failedReview();
      const refsBefore = gitRefs(root, id);
      const runsDir = taskRunsDir(root, id);
      const ctxBefore = fs.readdirSync(runsDir).filter((f) => f.endsWith(".context.json"));
      expect((await post({ ...body, target: { harness: "agy", model: "weak" } })).status).toBe(403);
      expect(gitRefs(root, id)).toEqual(refsBefore);
      expect(fs.readdirSync(runsDir).filter((f) => f.endsWith(".context.json"))).toEqual(ctxBefore);
      expect(source.reviewInput?.nativeReadOnly).toBe(true);
    }

    // 2. TOCTOU vanished worktree (removed after resolveReviewRetry while waiting on exclusive lock) returns 409, not 400.
    {
      const { root, id, file, executor, body, post } = await failedReview();
      const wtPath = path.dirname(path.dirname(file));
      let releaseLock!: () => void;
      let lockEntered!: () => void;
      const entered = new Promise<void>((r) => {
        lockEntered = r;
      });
      const holdLock = executor.withExclusiveTaskLock(root, id, "busy", async () => {
        lockEntered();
        await new Promise<void>((r) => {
          releaseLock = r;
        });
      });
      await entered;
      // Fire retry request while worktree still exists (passes resolveReviewRetry, then blocks on exclusive lock).
      const pendingRetry = post(body);
      await Bun.sleep(40);
      // Remove worktree directory before releasing the lock -> startRunInternal hits vanished worktree guard.
      fs.rmSync(wtPath, { recursive: true, force: true });
      releaseLock();
      await holdLock;
      const res = await pendingRetry;
      expect(res.status).toBe(409);
    }

    // 3. Worktree path pointing to main repo root (codeRoot === base) returns 409.
    {
      const { root, id, body, post, state } = await failedReview();
      await updateTaskMeta(root, id, { worktree: { ...state().worktree, path: root } });
      const res = await post({ ...body, revision: state().revision });
      expect(res.status).toBe(409);
    }

    // 4. Cold-catalog defaultModel (installed harness with empty models[] and matching defaultModel) succeeds when visible, 403 when hidden.
    {
      const root = makeTempGitRepo("mgs-v71-cold-catalog-");
      await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
      const { id } = await createTask(root, { title: "Cold catalog retry" });
      const tree = await createTaskWorktree(root, id);
      fs.writeFileSync(path.join(tree.path!, "src/shared.ts"), "cold-catalog\n");

      let attempts = 0;
      const driver: HarnessRunDriver = {
        id: "mock",
        canHandle: () => true,
        resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
        capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" }),
        attach: (_child, options) => {
          attempts++;
          if (attempts > 1) options.onReplyText("冷启动默认模型审查完成");
          return {
            driverId: "mock",
            capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
            done: Promise.resolve(attempts === 1 ? { exitCode: 1, errorMessage: "429 rate limit" } : { exitCode: 0 }),
            cancel() {}, flush() {}, readReplyTail: () => "",
          };
        },
      };

      const coldHarness: HarnessInfo = {
        id: "codex",
        label: "CODEX",
        subscription: "test",
        installed: true,
        executable: process.execPath,
        defaultModel: "gpt-5.4",
        models: [],
        detectedAt: Date.now(),
      };
      let hidden = false;
      const executor = new HubExecutor({
        initialHarnesses: [coldHarness],
        driverRegistry: new RunDriverRegistry([driver]),
        getHubPreferences: () => ({
          modelVisibility: hidden
            ? { harnesses: { codex: { mode: "allowlist", allowedModels: ["other-model"] } } }
            : undefined,
        }),
      });
      await executor.dispatchTaskTurn(root, id, {
        text: "/review cold",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });
      await waitForIdle(executor, root, id);
      const server = await startMangosteenServer({ root, port: 0, hubMode: false, writeDiscovery: false, executor });
      serverHandles.push(server);
      const st = readTaskState(root, id);
      const payload = { runId: st.runs[0]!.id, revision: st.revision, idempotencyKey: "cold-1" };

      // Hidden by allowlist -> 403
      hidden = true;
      const denied = await fetch(`${server.url}/api/tasks/${id}/retry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(denied.status).toBe(403);

      // Visible cold-catalog defaultModel -> 200
      hidden = false;
      const allowed = await fetch(`${server.url}/api/tasks/${id}/retry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(allowed.status).toBe(200);
      await waitForIdle(executor, root, id);
      expect(readTaskState(root, id).runs.at(-1)?.status).toBe("succeeded");
    }

    // 5. Throw after captureReview before run persistence cleans up captured review ref and .context.json.
    {
      const root = makeTempGitRepo("mgs-v71-post-capture-throw-");
      await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
      const { id } = await createTask(root, { title: "Post-capture throw cleanup" });
      const tree = await createTaskWorktree(root, id);
      fs.writeFileSync(path.join(tree.path!, "src/shared.ts"), "cleanup-test\n");

      let failResolveSpawn = false;
      const driver: HarnessRunDriver = {
        id: "mock",
        canHandle: () => true,
        resolveSpawn: () => {
          if (failResolveSpawn) {
            throw new Error("simulated post-capture spawn resolution error");
          }
          return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
        },
        capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" }),
        attach: () => ({
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
          done: Promise.resolve({ exitCode: 1, errorMessage: "429 rate limit" }),
          cancel() {}, flush() {}, readReplyTail: () => "",
        }),
      };
      const executor = new HubExecutor({
        initialHarnesses: [makeHarness("codex", [{ id: "first" }])],
        driverRegistry: new RunDriverRegistry([driver]),
      });
      await executor.dispatchTaskTurn(root, id, {
        text: "/review cleanup",
        runnerOverride: { harness: "codex", model: "first" },
      });
      await waitForIdle(executor, root, id);

      const st = readTaskState(root, id);
      const refsBefore = gitRefs(root, id);
      const runsDir = taskRunsDir(root, id);
      const ctxBefore = fs.readdirSync(runsDir).filter((f) => f.endsWith(".context.json"));
      expect(refsBefore).toHaveLength(1);

      failResolveSpawn = true;
      await expect(
        executor.retryReview(root, id, {
          runId: st.runs[0]!.id,
          revision: st.revision,
          idempotencyKey: "cleanup-1",
        }),
      ).rejects.toThrow("simulated post-capture spawn resolution error");

      expect(gitRefs(root, id)).toEqual(refsBefore);
      expect(fs.readdirSync(runsDir).filter((f) => f.endsWith(".context.json"))).toEqual(ctxBefore);
    }
  }, 30000);
});

describe("M5 one-level delegation", () => {
  const grant = { kind: "review" as const, files: ["src/shared.ts"], objective: "Check the function" };
  async function fixture(verified = true) {
    const root = makeTempGitRepo();
    await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
    const { id } = await createTask(root, { title: "Delegate" });
    const tree = await createTaskWorktree(root, id);
    const file = path.join(tree.path!, "src/shared.ts");
    fs.writeFileSync(file, "PINNED_A");
    fs.writeFileSync(path.join(tree.path!, "src/other.ts"), "SECRET_NEIGHBOUR");
    const turns: DriverAttachOptions[] = [];
    let endLead!: () => void;
    let finish!: (result: unknown) => void;
    const requests: unknown[] = [];
    const driver: HarnessRunDriver = {
      id: "mock", canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, controlledDelegation: true }),
      attach: (_, options) => {
        turns.push(options);
        const done = new Promise<{ exitCode: number }>(resolve => {
          endLead = () => { options.onReplyText("ordinary reply"); resolve({ exitCode: 0 }); };
          if (turns.length > 1) endLead();
        });
        return { driverId: "mock", capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false },
          done, cancel: endLead, flush() {}, readReplyTail: () => "" };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("agy", [{ id: "lead" }]), makeHarness("codex", [{ id: "reader" }])],
      driverRegistry: new RunDriverRegistry([driver]),
      delegationBackend: {
        verifiedTargets: verified ? [{ harness: "codex", model: "reader" }] : [],
        runTextOnly: (request, signal) => new Promise(resolve => {
          requests.push(request);
          finish = resolve;
          signal.addEventListener("abort", () => resolve({ summary: "late result" }));
        }),
      },
    });
    const send = (text: string, delegation?: import("../../src/hub/executor/delegation.ts").DelegationGrant) =>
      executor.dispatchTaskTurn(root, id, { text, delegation, runnerOverride: { harness: "agy", model: "lead" } });
    const state = () => readTaskState(root, id);
    const children = () => state().messages.filter(m => m.delegation);
    return { executor, root, id, turns, send, state, children, file, requests,
      end: () => endLead(), finish: (value: unknown) => finish(value) };
  }

  test("AGY writes B while Codex sees only A, child never takes the lead slot or drains the queue", async () => {
    const f = await fixture();
    const parent = await f.send("implement", grant);
    const tool = f.turns[0]!.requestDelegation;
    expect(typeof tool).toBe("function");
    fs.writeFileSync(f.file, "ACTIVE_B");
    await expect(tool!({ kind: "research" })).rejects.toThrow();
    await expect(tool!({ kind: "review", files: [".env"] })).rejects.toThrow();
    const [first, duplicate] = await Promise.allSettled([tool!({ kind: "review" }), tool!({ kind: "review" })]);
    expect(first.status).toBe("fulfilled");
    expect(duplicate.status).toBe("rejected");
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({ target: { harness: "codex", model: "reader" },
      files: [{ path: "src/shared.ts", text: "PINNED_A" }] });
    expect(JSON.stringify(f.requests)).not.toMatch(/ACTIVE_B|SECRET_NEIGHBOUR|MANGOSTEEN_ROOT|cwd/);
    expect(f.executor.listActiveRuns(f.root)[0]?.id).toBe(parent.runId!);
    expect((await f.send("queued")).kind).toBe("queued");
    f.finish({ verdict: "block", summary: "child-only-marker", evidence: "line 1", decision: "confirm" });
    f.finish({ verdict: "pass", summary: "ignored" });
    await waitUntil(() => f.children()[0]?.delegation?.status === "succeeded");
    expect(f.children()).toHaveLength(1);
    expect(f.children()[0]?.reviewReport?.verdict).toBe("block");
    expect(f.state().latestReview).toBeNull();
    expect(f.state().queuedTurns).toHaveLength(1);
    expect(f.state().attentionReason).toBeFalsy();
    expect(f.turns).toHaveLength(1);
    f.end();
    await waitUntil(() => f.turns.length === 2);
    await waitForIdle(f.executor, f.root, f.id);
    expect(f.turns[1]!.prompt.match(/child-only-marker/g)).toHaveLength(1);
    expect(f.turns[1]!.prompt).toContain("stale");
    await f.send("next");
    await waitForIdle(f.executor, f.root, f.id);
    expect(f.turns[2]!.prompt).not.toContain("child-only-marker");
    expect(f.state().runs.every(r => r.harness === "agy")).toBeTrue();
  }, 20000);

  async function waitUntil(check: () => boolean) {
    const deadline = Date.now() + 5000;
    while (!check() && Date.now() < deadline) await Bun.sleep(15);
    expect(check()).toBeTrue();
  }

  test("research outlives a successful lead without blocking the next turn or starting a paid turn", async () => {
    const f = await fixture();
    await f.send("investigate", { ...grant, kind: "research" });
    const child = await f.turns[0]!.requestDelegation!({ kind: "research" });
    f.end();
    await waitUntil(() => f.executor.listActiveRuns(f.root).length === 0 && f.state().runs[0]?.status === "succeeded");
    expect(f.executor.getActiveTaskIdsForRoot(f.root).has(f.id)).toBeTrue();
    expect(f.children()[0]?.runId).toBe(child.runId);
    await f.send("keep working");
    await waitUntil(() => f.turns.length === 2 && f.state().runs.at(-1)?.status === "succeeded");
    f.finish({ summary: "research-result", verdict: "pass" });
    await waitForIdle(f.executor, f.root, f.id);
    expect(f.children()[0]?.reviewReport).toBeUndefined();
    expect(f.state().latestReview).toBeNull();
    expect(f.turns).toHaveLength(2);
    await f.send("continue");
    await waitForIdle(f.executor, f.root, f.id);
    expect(f.turns[2]!.prompt.match(/research-result/g)).toHaveLength(1);
  }, 20000);

  test("stop is scoped to a task and child ID, late completion cannot rewrite the terminal message", async () => {
    const f = await fixture();
    const parent = await f.send("work", grant);
    const child = await f.turns[0]!.requestDelegation!({ kind: "review" });
    expect(await f.executor.cancelTaskRun(f.root, "task-other", child.runId)).toBeFalse();
    expect(await f.executor.cancelTaskRun(f.root, f.id, child.runId)).toBeTrue();
    await waitUntil(() => f.children()[0]?.delegation?.status === "cancelled");
    const { settleDelegation } = await import("../../src/core/task_delegation.ts");
    await settleDelegation(f.root, f.id, child.runId, { status: "succeeded", summary: "late", verdict: "pass" });
    expect(f.children()[0]?.delegation?.status).toBe("cancelled");
    expect(f.children()[0]?.reviewReport).toBeUndefined();
    expect(f.executor.listActiveRuns(f.root)[0]?.id).toBe(parent.runId!);
    f.end();
    await waitForIdle(f.executor, f.root, f.id);
  });

  test("admission is checked again at tool time and cooldown never causes paid fallback", async () => {
    const f = await fixture();
    await f.send("work", grant);
    recordModelRunOutcome({ harness: "codex", model: "reader", action: "review", status: "failed",
      durationMs: 100, rateLimited: true, cooldownMs: 60000 });
    await expect(f.turns[0]!.requestDelegation!({ kind: "review" })).rejects.toThrow("没有合格");
    expect(f.requests).toHaveLength(0);
    f.end();
    await waitForIdle(f.executor, f.root, f.id);
    clearModelCooldown();
    await expect(f.turns[0]!.requestDelegation!({ kind: "review" })).rejects.toThrow();
  });

  test("rejects oversize, linked, or main_dir inputs without leaking phantom user messages or checkpoint refs", async () => {
    const f = await fixture();
    const dir = path.dirname(f.file);
    fs.writeFileSync(f.file, "x".repeat(32769));
    fs.symlinkSync("shared.ts", path.join(dir, "link.ts"));
    await expect(f.send("over budget", grant)).rejects.toThrow();
    await expect(f.send("via symlink", { ...grant, files: ["src/link.ts"] })).rejects.toThrow();
    expect(f.requests).toHaveLength(0);
    expect(f.turns).toHaveLength(0);
    // P1 #3: zero orphaned user messages and zero leaked checkpoint refs
    expect(f.state().messages).toHaveLength(0);
    const leakedRefs = execFileSync(
      "git",
      ["-C", f.root, "for-each-ref", "--format=%(refname)", `refs/mangosteen/checkpoints/${f.id}/`],
      { encoding: "utf8" },
    ).trim();
    expect(leakedRefs).toBe("");

    // P1 #3: main_dir task (worktree.enabled === false) rejected upfront
    const mainDirTask = await createTask(f.root, { title: "MainDir", worktree: { enabled: false } });
    await expect(
      f.executor.dispatchTaskTurn(f.root, mainDirTask.id, {
        text: "delegate on main_dir",
        delegation: grant,
        runnerOverride: { harness: "agy", model: "lead" },
      }),
    ).rejects.toThrow();
    expect(readTaskState(f.root, mainDirTask.id).messages).toHaveLength(0);
  });

  test("no implicit grants, private files or unverified fallback", async () => {
    const f = await fixture();
    await f.send('{"kind":"review","tool":"delegate"}');
    expect(f.turns[0]?.requestDelegation).toBeUndefined();
    f.end();
    await waitForIdle(f.executor, f.root, f.id);
    await expect(f.send("grant", { ...grant, files: [".env.local"] })).rejects.toThrow();
    const blocked = await fixture(false);
    await expect(blocked.send("grant", grant)).rejects.toThrow();
    expect(blocked.requests).toHaveLength(0);
  });

  test("P1 #1 & P2 #8: Stop during ACP transient-handshake retry backoff aborts retry, and retry omits delegation", async () => {
    const prevDelay = process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS;
    process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS = "250";
    try {
      const root = makeTempGitRepo();
      await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
      const { id } = await createTask(root, { title: "ACP Stop Retry" });
      await createTaskWorktree(root, id);

      let launchCount = 0;
      const seenDelegations: boolean[] = [];
      const driver: HarnessRunDriver = {
        id: "acp",
        canHandle: () => true,
        resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-acp", stdioPipe: false }),
        capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, controlledDelegation: true }),
        attach: (_child, options) => {
          launchCount += 1;
          seenDelegations.push(Boolean(options.requestDelegation));
          return {
            driverId: "acp",
            capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false },
            done: Promise.resolve(
              launchCount === 1
                ? { exitCode: 1, handshakeFailed: true, errorMessage: "无法加载可用模型目录" }
                : { exitCode: 0 },
            ),
            cancel() {},
            flush() {},
            readReplyTail: () => "",
          };
        },
      };
      const executor = new HubExecutor({
        initialHarnesses: [makeHarness("agy", [{ id: "lead" }]), makeHarness("codex", [{ id: "reader" }])],
        driverRegistry: new RunDriverRegistry([driver]),
        delegationBackend: {
          verifiedTargets: [{ harness: "codex", model: "reader" }],
          runTextOnly: async () => ({ verdict: "pass", summary: "ok" }),
        },
      });

      // 1. Stop during ACP transient-handshake retry backoff (after activeRunByTask was cleared).
      const dispatched = await executor.dispatchTaskTurn(root, id, {
        text: "first attempt",
        delegation: grant,
        runnerOverride: { harness: "agy", model: "lead" },
      });
      // Wait until activeRun is cleared (first run entered post-run pipeline backoff).
      await waitUntil(() => executor.listActiveRuns(root).length === 0 && executor.isTaskBusy(root, id));
      // Foreign/stale ID must be rejected.
      expect(await executor.cancelTaskRun(root, id, "run-stale-foreign")).toBeFalse();
      // Stopping with the visible first runId must abort the retry backoff!
      expect(await executor.cancelTaskRun(root, id, dispatched.runId)).toBeTrue();
      await waitForIdle(executor, root, id);
      expect(launchCount).toBe(1);
      expect(readTaskState(root, id).runs.find((r) => r.id === dispatched.runId)?.status).toBe("cancelled");

      // 2. Uninterrupted transient handshake retry must omit `delegation` on the retried run (P2 #8).
      launchCount = 0;
      seenDelegations.length = 0;
      process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS = "30";
      await executor.dispatchTaskTurn(root, id, {
        text: "retry without delegation",
        delegation: grant,
        runnerOverride: { harness: "agy", model: "lead" },
      });
      await waitForIdle(executor, root, id);
      expect(launchCount).toBe(2);
      expect(seenDelegations).toEqual([true, false]);
    } finally {
      if (prevDelay === undefined) delete process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS;
      else process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS = prevDelay;
    }
  }, 20000);

  test("P1 #4: timeout settles as failed (not cancelled), hanging backend hits grace barrier, and settle failure retains live guard", async () => {
    const root = makeTempGitRepo();
    await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
    const { id } = await createTask(root, { title: "Timeout & Hang" });
    await createTaskWorktree(root, id);

    let mode: "timeout_coop" | "hang_forever" | "barrier_a" | "barrier_b" = "timeout_coop";
    let releaseHang!: () => void;
    let resolveBackend!: (val: unknown) => void;
    const turns: DriverAttachOptions[] = [];
    let endLead!: () => void;

    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, controlledDelegation: true }),
      attach: (_, options) => {
        turns.push(options);
        const done = new Promise<{ exitCode: number }>((resolve) => {
          endLead = () => {
            options.onReplyText("done");
            resolve({ exitCode: 0 });
          };
        });
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false },
          done,
          cancel: endLead,
          flush() {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("agy", [{ id: "lead" }]), makeHarness("codex", [{ id: "reader" }])],
      driverRegistry: new RunDriverRegistry([driver]),
      delegationTimeouts: { timeoutMs: 60, cancelGraceMs: 60 },
      delegationBackend: {
        verifiedTargets: [{ harness: "codex", model: "reader" }],
        runTextOnly: (_req, signal) =>
          new Promise((resolve) => {
            resolveBackend = resolve;
            if (mode === "timeout_coop") {
              signal.addEventListener("abort", () => {
                // Even if backend returns a late pass after timeout, it must never become pass or cancelled.
                resolve({ verdict: "pass", summary: "late pass" });
              });
            } else if (mode === "hang_forever") {
              // Deliberately ignores AbortSignal until releaseHang() is called!
              releaseHang = () => resolve({ verdict: "pass", summary: "way too late" });
            }
          }),
      },
    });

    // 1. Timeout must settle as `failed` (NOT `cancelled`), with NO reviewReport.
    await executor.dispatchTaskTurn(root, id, {
      text: "timeout test",
      delegation: grant,
      runnerOverride: { harness: "agy", model: "lead" },
    });
    const child1 = await turns[0]!.requestDelegation!({ kind: "review" });
    await waitUntil(() => readTaskState(root, id).messages.find((m) => m.runId === child1.runId)?.delegation?.status === "failed");
    const msg1 = readTaskState(root, id).messages.find((m) => m.runId === child1.runId)!;
    expect(msg1.delegation?.status).toBe("failed");
    expect(msg1.reviewReport).toBeUndefined();
    endLead();
    await waitForIdle(executor, root, id);

    // 2. Hanging backend (ignores AbortSignal): cancel hits bounded cancelGraceMs -> settles cancelled + needsVerification,
    //    and withTaskDrainLock fails with conflict until backend promise finally finishes!
    mode = "hang_forever";
    await executor.dispatchTaskTurn(root, id, {
      text: "hang test",
      delegation: grant,
      runnerOverride: { harness: "agy", model: "lead" },
    });
    const child2 = await turns[1]!.requestDelegation!({ kind: "review" });
    endLead();
    await waitUntil(() => executor.listActiveRuns(root).length === 0);
    expect(await executor.cancelTaskRun(root, id, child2.runId)).toBeTrue();
    // Repeated cancel returns false.
    expect(await executor.cancelTaskRun(root, id, child2.runId)).toBeFalse();
    const msg2 = readTaskState(root, id).messages.find((m) => m.runId === child2.runId)!;
    expect(msg2.delegation?.status).toBe("cancelled");
    expect(msg2.delegation?.needsVerification).toBeTrue();
    expect(msg2.reviewReport).toBeUndefined();
    // While backend promise is still dangling, task remains busy and drain lock rejects with conflict!
    expect(executor.isTaskBusy(root, id)).toBeTrue();
    await expect(
      executor.withTaskDrainLock(root, id, { waitForSettleMs: 60 }, async () => "should-not-run"),
    ).rejects.toThrow();
    // Once the hanging promise eventually resolves, live entry cleans up and task becomes idle.
    releaseHang();
    await waitForIdle(executor, root, id);
    expect(readTaskState(root, id).messages.find((m) => m.runId === child2.runId)?.delegation?.status).toBe("cancelled");

    // 3. Barrier A: backend resolves with `pass` at the exact tick cancelTaskRun fires -> cancelled, NO reviewReport.
    mode = "barrier_a";
    await executor.dispatchTaskTurn(root, id, {
      text: "barrier a",
      delegation: grant,
      runnerOverride: { harness: "agy", model: "lead" },
    });
    const child3 = await turns[2]!.requestDelegation!({ kind: "review" });
    const cancelP = executor.cancelTaskRun(root, id, child3.runId);
    resolveBackend({ verdict: "pass", summary: "raced pass" });
    expect(await cancelP).toBeTrue();
    const msg3 = readTaskState(root, id).messages.find((m) => m.runId === child3.runId)!;
    expect(msg3.delegation?.status).toBe("cancelled");
    expect(msg3.reviewReport).toBeUndefined();
    endLead();
    await waitForIdle(executor, root, id);

    // 4. Barrier B: backend already committed `succeeded` -> cancelTaskRun returns false, disk remains succeeded.
    mode = "barrier_b";
    await executor.dispatchTaskTurn(root, id, {
      text: "barrier b",
      delegation: grant,
      runnerOverride: { harness: "agy", model: "lead" },
    });
    const child4 = await turns[3]!.requestDelegation!({ kind: "review" });
    resolveBackend({ verdict: "pass", summary: "already won" });
    await waitUntil(() => readTaskState(root, id).messages.find((m) => m.runId === child4.runId)?.delegation?.status === "succeeded");
    expect(await executor.cancelTaskRun(root, id, child4.runId)).toBeFalse();
    expect(readTaskState(root, id).messages.find((m) => m.runId === child4.runId)?.delegation?.status).toBe("succeeded");
    endLead();
    await waitForIdle(executor, root, id);
  }, 20000);

  test("P1 #5 & P2 #9: same-PID crash recovery via hubBootId and deliveryAttemptRunId reconciliation", async () => {
    const f = await fixture();
    // 1. Reserve a running delegation in executor #1 (hubBootId #1, same process.pid!), simulate crash without settling.
    await f.send("crash window 1", grant);
    const child = await f.turns[0]!.requestDelegation!({ kind: "review" });
    await waitUntil(() => f.children()[0]?.delegation?.status === "running");
    expect(f.children()[0]?.delegation?.hubBootId).toBeTruthy();
    expect(f.children()[0]?.delegation?.hubPid).toBe(process.pid);

    // Create a brand new HubExecutor instance in the SAME OS PID and recover orphaned runs!
    const restarted = new HubExecutor({
      initialHarnesses: [makeHarness("agy", [{ id: "lead" }]), makeHarness("codex", [{ id: "reader" }])],
      driverRegistry: new RunDriverRegistry([]),
    });
    await restarted.recoverOrphanedRuns([f.root]);
    const recovered = readTaskState(f.root, f.id).messages.find((m) => m.runId === child.runId)!;
    expect(recovered.delegation?.status).toBe("failed");
    expect(recovered.delegation?.needsVerification).toBeTrue();
    expect(readTaskState(f.root, f.id).attentionReason).toBeFalsy();
    // Clean up executor #1's mock lead/child.
    f.finish({ verdict: "pass", summary: "late after crash" });
    f.end();
    await waitForIdle(f.executor, f.root, f.id);

    // 2. Ambiguous delivery crash (deliveryAttemptRunId set on succeeded delegation, run has NO childPid):
    //    recoverOrphanedRuns marks needsVerification and does NOT auto-redeliver in pendingBrief!
    const { mutateTask } = await import("../../src/core/task_store.ts");
    const { pendingBrief } = await import("../../src/hub/executor/delegation.ts");
    const s = readTaskState(f.root, f.id);
    const existing = s.messages.find((m) => m.runId === child.runId)!;
    const baseDelegation = existing.delegation!;
    await mutateTask(f.root, f.id, undefined, (cur, now) => ({
      state: {
        ...cur,
        runs: [
          ...cur.runs,
          {
            id: "run-ambiguous-crash",
            taskId: f.id,
            action: "turn",
            harness: "agy",
            model: "lead",
            hubPid: 999999,
            status: "running",
            startedAt: now,
            endedAt: null,
            exitCode: null,
            durationMs: 0,
            logPath: "runs/run-ambiguous-crash.log",
            codeChanged: false,
          },
          {
            id: "run-executed-crash",
            taskId: f.id,
            action: "turn",
            harness: "agy",
            model: "lead",
            hubPid: 999999,
            childPid: 888888,
            status: "running",
            startedAt: now,
            endedAt: null,
            exitCode: null,
            durationMs: 0,
            logPath: "runs/run-executed-crash.log",
            codeChanged: false,
          },
          {
            id: "run-handshake-failed",
            taskId: f.id,
            action: "turn",
            harness: "agy",
            model: "lead",
            status: "failed",
            handshakeFailed: true,
            startedAt: now,
            endedAt: now + 10,
            exitCode: 1,
            durationMs: 10,
            logPath: "runs/run-handshake-failed.log",
            codeChanged: false,
          },
        ],
        messages: [
          ...cur.messages,
          {
            id: "msg-del-ambig",
            runId: "run-del-ambig",
            role: "system",
            at: now,
            text: "ambig summary",
            harness: "codex",
            model: "reader",
            delegation: {
              ...baseDelegation,
              kind: "research",
              status: "succeeded",
              needsVerification: undefined,
              deliveryAttemptRunId: "run-ambiguous-crash",
            },
          },
          {
            id: "msg-del-exec",
            runId: "run-del-exec",
            role: "system",
            at: now,
            text: "exec summary",
            harness: "codex",
            model: "reader",
            delegation: {
              ...baseDelegation,
              kind: "research",
              status: "succeeded",
              needsVerification: undefined,
              deliveryAttemptRunId: "run-executed-crash",
            },
          },
          {
            id: "msg-del-hs",
            runId: "run-del-hs",
            role: "system",
            at: now,
            text: "handshake summary",
            harness: "codex",
            model: "reader",
            delegation: {
              ...baseDelegation,
              kind: "research",
              status: "succeeded",
              needsVerification: undefined,
              deliveryAttemptRunId: "run-handshake-failed",
            },
          },
        ],
      },
    }));

    await restarted.recoverOrphanedRuns([f.root]);
    const afterRec = readTaskState(f.root, f.id);
    const ambig = afterRec.messages.find((m) => m.runId === "run-del-ambig")!;
    const execd = afterRec.messages.find((m) => m.runId === "run-del-exec")!;
    const hs = afterRec.messages.find((m) => m.runId === "run-del-hs")!;

    // Ambiguous: needsVerification=true, deliveryAttemptRunId kept, NOT included in pendingBrief!
    expect(ambig.delegation?.needsVerification).toBeTrue();
    expect(ambig.delegation?.deliveredToRunId).toBeUndefined();
    expect(ambig.delegation?.deliveryAttemptRunId).toBe("run-ambiguous-crash");

    // Executed (had childPid): promoted to deliveredToRunId, NOT included in pendingBrief!
    expect(execd.delegation?.deliveredToRunId).toBe("run-executed-crash");
    expect(execd.delegation?.deliveryAttemptRunId).toBeUndefined();

    // Proven pre-dispatch handshake failure: rolled back so next turn delivers it once!
    expect(hs.delegation?.deliveryAttemptRunId).toBeUndefined();
    expect(hs.delegation?.deliveredToRunId).toBeUndefined();
    const brief = pendingBrief(afterRec.messages, baseDelegation.tree, baseDelegation.tip, baseDelegation.baseline);
    expect(brief.ids).toEqual(["run-del-hs"]);
  }, 20000);

  test("P2 #7, #8, #12: targeted checkpointTexts, trimTaskMessages, and parseResult empty/long CJK handling", async () => {
    const f = await fixture();
    // P2 #12: empty optional strings ("", "   ") and verbose CJK summary (>2000 UTF-8 bytes) succeed cleanly.
    await f.send("cjk and empty optionals", grant);
    const child = await f.turns[0]!.requestDelegation!({ kind: "review" });
    f.finish({
      verdict: "concern",
      summary: "中文边界审查结论测试".repeat(120),
      evidence: "",
      decision: "   ",
    });
    await waitUntil(() => f.children()[0]?.delegation?.status === "succeeded");
    const msg = f.children().find((m) => m.runId === child.runId)!;
    expect(msg.delegation?.status).toBe("succeeded");
    expect(msg.delegation?.evidence).toBeUndefined();
    expect(msg.delegation?.decision).toBeUndefined();
    expect(Buffer.byteLength(msg.text, "utf8")).toBeLessThanOrEqual(2000);
    expect(msg.reviewReport?.verdict).toBe("concern");
    f.end();
    await waitForIdle(f.executor, f.root, f.id);

    // P2 #7: checkpointTexts reads targeted regular blobs and rejects directories/symlinks/hidden files.
    const { checkpointTexts } = await import("../../src/hub/executor/review_workspace.ts");
    const commit = msg.delegation!.commit;
    const ok = await checkpointTexts(f.root, commit, ["src/shared.ts"]);
    expect(ok).toEqual([{ path: "src/shared.ts", text: "PINNED_A" }]);
    await expect(checkpointTexts(f.root, commit, ["src"])).rejects.toThrow();
    await expect(checkpointTexts(f.root, commit, ["src/missing.ts"])).rejects.toThrow();

    // P2 #8: trimTaskMessages preserves index 0 original user request, running delegation, and undelivered succeeded delegation.
    const { trimTaskMessages } = await import("../../src/core/task_delegation.ts");
    const { MAX_TASK_MESSAGES } = await import("../../src/core/types.ts");
    const baseDel = msg.delegation!;
    const bloated = [
      { id: "msg-orig", role: "user" as const, at: 1, text: "original request" },
      {
        id: "msg-undeliv",
        runId: "run-undeliv",
        role: "system" as const,
        at: 2,
        text: "undelivered",
        delegation: { ...baseDel, kind: "research" as const, status: "succeeded" as const, deliveredToRunId: undefined },
      },
      {
        id: "msg-running",
        runId: "run-running",
        role: "system" as const,
        at: 3,
        text: "running",
        delegation: { ...baseDel, kind: "research" as const, status: "running" as const },
      },
      ...Array.from({ length: MAX_TASK_MESSAGES + 5 }, (_, i) => ({
        id: `msg-fill-${i}`,
        role: "assistant" as const,
        at: 10 + i,
        text: `fill ${i}`,
      })),
    ];
    const trimmed = trimTaskMessages(bloated);
    expect(trimmed.length).toBe(MAX_TASK_MESSAGES);
    expect(trimmed[0]?.id).toBe("msg-orig");
    expect(trimmed.some((m) => m.id === "msg-undeliv")).toBeTrue();
    expect(trimmed.some((m) => m.id === "msg-running")).toBeTrue();
  }, 20000);

  test("C2 Finding #4: backend version drift and verifyAvailability fail closed at dispatch and tool-call time", async () => {
    const root = makeTempGitRepo();
    await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
    const { id } = await createTask(root, { title: "Version Drift" });
    await createTaskWorktree(root, id);

    let currentVersion = "0.180.0";
    let available = true;
    const turns: DriverAttachOptions[] = [];
    const requests: unknown[] = [];
    let endLead!: () => void;

    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, controlledDelegation: true }),
      attach: (_, options) => {
        turns.push(options);
        const done = new Promise<{ exitCode: number }>((resolve) => {
          endLead = () => {
            options.onReplyText("ok");
            resolve({ exitCode: 0 });
          };
        });
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false },
          done,
          cancel: endLead,
          flush() {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("agy", [{ id: "lead" }]), makeHarness("codex", [{ id: "reader" }])],
      driverRegistry: new RunDriverRegistry([driver]),
      delegationBackend: {
        verifiedTargets: [{ harness: "codex", model: "reader" }],
        verifiedVersion: "0.180.0",
        getCurrentVersion: () => currentVersion,
        verifyAvailability: () => available,
        runTextOnly: async (req) => {
          requests.push(req);
          return { verdict: "pass", summary: "ok" };
        },
      },
    });

    // 1. Version drift at dispatch time -> rejected closed.
    currentVersion = "0.181.0";
    await expect(
      executor.dispatchTaskTurn(root, id, {
        text: "drifted at dispatch",
        delegation: grant,
        runnerOverride: { harness: "agy", model: "lead" },
      }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(0);

    // 2. verifyAvailability returning false at dispatch time -> rejected closed.
    currentVersion = "0.180.0";
    available = false;
    await expect(
      executor.dispatchTaskTurn(root, id, {
        text: "unavailable at dispatch",
        delegation: grant,
        runnerOverride: { harness: "agy", model: "lead" },
      }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(0);

    // 3. Version valid at dispatch, then drifts before tool-call time -> rejected closed at tool-call time!
    available = true;
    await executor.dispatchTaskTurn(root, id, {
      text: "drifts before tool call",
      delegation: grant,
      runnerOverride: { harness: "agy", model: "lead" },
    });
    currentVersion = "0.182.0";
    await expect(turns[0]!.requestDelegation!({ kind: "review" })).rejects.toThrow("没有合格");
    expect(requests).toHaveLength(0);
    endLead();
    await waitForIdle(executor, root, id);
  }, 20000);

  test("M6 T09: settleDelegation persistence failure retains live guard, post-settle restart consumes once, and legacy task.json loads cleanly", async () => {
    const f = await fixture();
    const researchGrant = { ...grant, kind: "research" as const };
    // 1. Crash after settleDelegation (succeeded), before next turn -> restart preserves summary and next normal turn consumes it once.
    await f.send("work before restart", researchGrant);
    await f.turns[0]!.requestDelegation!({ kind: "research" });
    f.finish({ summary: "survived-restart-summary" });
    await waitUntil(() => f.children()[0]?.delegation?.status === "succeeded");
    f.end();
    await waitForIdle(f.executor, f.root, f.id);

    // New HubExecutor instance simulates Hub restart after child settled and before next turn.
    const promptsAfterRestart: string[] = [];
    const restartDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, controlledDelegation: true }),
      attach: (_, options) => {
        promptsAfterRestart.push(options.prompt);
        options.onReplyText("post-restart reply");
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false },
          done: Promise.resolve({ exitCode: 0 }),
          cancel() {},
          flush() {},
          readReplyTail: () => "",
        };
      },
    };
    const executor2 = new HubExecutor({
      initialHarnesses: [makeHarness("agy", [{ id: "lead" }]), makeHarness("codex", [{ id: "reader" }])],
      driverRegistry: new RunDriverRegistry([restartDriver]),
    });
    await executor2.recoverOrphanedRuns([f.root]);
    await executor2.dispatchTaskTurn(f.root, f.id, {
      text: "turn 1 after restart",
      runnerOverride: { harness: "agy", model: "lead" },
    });
    await waitForIdle(executor2, f.root, f.id);
    await executor2.dispatchTaskTurn(f.root, f.id, {
      text: "turn 2 after restart",
      runnerOverride: { harness: "agy", model: "lead" },
    });
    await waitForIdle(executor2, f.root, f.id);
    expect(promptsAfterRestart[0]).toContain("survived-restart-summary");
    expect(promptsAfterRestart[1]).not.toContain("survived-restart-summary");

    // 2. settleDelegation persistence failure (read-only task dir): retries once, does NOT silently drop from live!
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const f2 = await fixture();
      const { taskDir } = await import("../../src/core/task_store.ts");
      await f2.send("persist fail test", researchGrant);
      const child = await f2.turns[0]!.requestDelegation!({ kind: "research" });
      await waitUntil(() => f2.children()[0]?.delegation?.status === "running");
      const dir = taskDir(f2.root, f2.id);
      fs.chmodSync(dir, 0o500);
      try {
        f2.finish({ summary: "cannot-write-this" });
        await Bun.sleep(150);
        // Must remain busy (retained in live) so new delegations / cleanup fail closed instead of leaking stuck running on disk.
        expect(f2.executor.isTaskBusy(f2.root, f2.id)).toBeTrue();
        expect(f2.children().find((m) => m.runId === child.runId)?.delegation?.status).toBe("running");
      } finally {
        fs.chmodSync(dir, 0o755);
      }
      f2.end();
    }

    // 3. Legacy M4/pre-M5 task.json without any delegation fields loads cleanly and validates.
    const { validateTaskState } = await import("../../src/core/validate.ts");
    const legacy = readTaskState(f.root, f.id);
    const stripped = {
      ...legacy,
      messages: legacy.messages
        .filter((m) => !m.delegation)
        .map(({ delegation: _d, ...rest }) => rest),
    };
    expect(() => validateTaskState(stripped)).not.toThrow();
  }, 20000);
});
