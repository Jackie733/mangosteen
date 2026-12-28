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
  async function failedReview(opts?: { pinnedCopy?: boolean }) {
    const prevPinned = process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
    if (opts?.pinnedCopy) process.env.MANGOSTEEN_REVIEW_PINNED_COPY = "1";
    else delete process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
    const root = makeTempGitRepo();
    await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
    const { id } = await createTask(root, { title: "Review retry" });
    const tree = await createTaskWorktree(root, id);
    const file = path.join(tree.path!, "src/shared.ts");
    fs.writeFileSync(file, "original\n");
    const reads: string[] = [];
    const cwds: string[] = [];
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
        cwds.push(options.cwd);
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
    try {
      await executor.dispatchTaskTurn(root, id, { text: "/review focus", runnerOverride: { harness: "codex", model: "first" } });
      await waitForIdle(executor, root, id);
    } finally {
      if (prevPinned === undefined) delete process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
      else process.env.MANGOSTEEN_REVIEW_PINNED_COPY = prevPinned;
    }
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
    return { reads, cwds, root, id, file, treePath: tree.path!, executor, source, body, post, state, count: () => attempts };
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

  test("direct-mode default /review returns 409 on retry if checkout changed A -> B", async () => {
    const { file, cwds, treePath, body, post, count, source } = await failedReview();
    expect(source.reviewInput?.snapshot).toBeUndefined();
    expect(cwds).toEqual([fs.realpathSync(treePath)]);
    fs.writeFileSync(file, "modified\n");
    expect((await post(body)).status).toBe(409);
    expect(count()).toBe(1);
  }, 20000);

  test("opt-in MANGOSTEEN_REVIEW_PINNED_COPY=1 allows retrying A after checkout changed to B", async () => {
    const { file, root, id, executor, body, post, reads, cwds, treePath, state, source } = await failedReview({ pinnedCopy: true });
    expect(source.reviewInput?.snapshot).toBeDefined();
    expect(cwds[0]).not.toBe(fs.realpathSync(treePath));
    fs.writeFileSync(file, "modified\n");
    expect((await post(body)).status).toBe(200);
    await waitForIdle(executor, root, id);
    expect(reads).toEqual(["original\n", "original\n"]);
    expect(state().messages.some(m => m.role === "reviewer")).toBeTrue();
    expect(state().latestReview).toBeNull();
  }, 20000);

  test("opt-in MANGOSTEEN_REVIEW_PINNED_COPY=1 rejects a tampered review manifest before starting a process", async () => {
    const { root, id, source, body, post, count } = await failedReview({ pinnedCopy: true });
    fs.appendFileSync(path.join(taskRunsDir(root, id), `${source.id}.review.json`), " ");
    expect((await post(body)).status).toBe(409);
    expect(count()).toBe(1);
  }, 20000);

  test("rejects changed base, expired snapshots (pinned mode) and legacy records", async () => {
    const { root, id, source, body, post, state, count } = await failedReview({ pinnedCopy: true });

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


describe("Stage 3.2: Zero-Copy Default /review & Opt-In Pinned Copy", () => {
  test("default /review runs directly in codeRoot with zero /tmp/mgs-review-* copies and zero .review.json manifests, preserving full vs partial evidence coverage", async () => {
    const prevPinned = process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
    delete process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
    try {
      const root = makeTempGitRepo("mgs-s32-zerocopy-");
      await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
      const { id } = await createTask(root, { title: "Zero copy review" });
      const wt = await createTaskWorktree(root, id);
      const wtReal = fs.realpathSync(wt.path!);
      const sharedFile = path.join(wtReal, "src/shared.ts");
      fs.writeFileSync(sharedFile, "export const a = 1;\n", "utf8");

      const observedCwds: string[] = [];
      let mutateMidReview = false;
      const driver: HarnessRunDriver = {
        id: "mock",
        canHandle: () => true,
        resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
        capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" }),
        attach: (_child, options) => {
          observedCwds.push(options.cwd);
          const done = (async () => {
            if (mutateMidReview) {
              fs.writeFileSync(sharedFile, "export const a = 2; // external edit mid-review\n", "utf8");
            }
            options.onReplyText(
              '```mangosteen-review\n{"verdict":"pass","summary":"Looks good","findings":[]}\n```',
            );
            return { exitCode: 0 };
          })();
          return {
            driverId: "mock",
            capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
            done,
            cancel() {},
            flush() {},
            readReplyTail: () => "",
          };
        },
      };

      const executor = new HubExecutor({
        initialHarnesses: [makeHarness("codex", [{ id: "reviewer-1" }])],
        driverRegistry: new RunDriverRegistry([driver]),
      });

      const tmpBefore = new Set(
        fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("mgs-review-")),
      );

      // 1. Unchanged working tree & base branch -> direct codeRoot cwd, zero manifests, evidence.coverage === "full".
      await executor.dispatchTaskTurn(root, id, {
        text: "/review",
        runnerOverride: { harness: "codex", model: "reviewer-1" },
      });
      await waitForIdle(executor, root, id);

      expect(observedCwds).toEqual([wtReal]);
      const runsDir = taskRunsDir(root, id);
      expect(fs.readdirSync(runsDir).filter((f) => f.endsWith(".review.json"))).toEqual([]);
      const tmpAfter1 = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("mgs-review-") && !tmpBefore.has(name));
      expect(tmpAfter1).toEqual([]);

      const state1 = readTaskState(root, id);
      const run1 = state1.runs.at(-1)!;
      expect(run1.reviewInput?.snapshot).toBeUndefined();
      expect(state1.latestReview?.verdict).toBe("pass");
      expect(state1.latestReview?.evidence?.coverage).toBe("full");

      // 2. External edit mid-review -> post-run re-verification before lock release marks evidence.coverage === "partial"!
      mutateMidReview = true;
      await executor.dispatchTaskTurn(root, id, {
        text: "/review check mid-review edit",
        runnerOverride: { harness: "codex", model: "reviewer-1" },
      });
      await waitForIdle(executor, root, id);

      expect(observedCwds).toEqual([wtReal, wtReal]);
      expect(fs.readdirSync(runsDir).filter((f) => f.endsWith(".review.json"))).toEqual([]);
      const state2 = readTaskState(root, id);
      const lastReviewMsg = state2.messages.filter((m) => m.role === "reviewer").at(-1);
      expect(lastReviewMsg?.reviewReport?.evidence?.coverage).toBe("partial");
      // Partial mid-review report must NOT be selected as an applicable full review for the mutated tree!
      expect(state2.latestReview).toBeNull();
    } finally {
      if (prevPinned === undefined) delete process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
      else process.env.MANGOSTEEN_REVIEW_PINNED_COPY = prevPinned;
    }
  }, 20000);

  test("opt-in MANGOSTEEN_REVIEW_PINNED_COPY=1 materializes isolated /tmp/mgs-review-* copy and cleans up after run", async () => {
    const prevPinned = process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
    process.env.MANGOSTEEN_REVIEW_PINNED_COPY = "1";
    try {
      const root = makeTempGitRepo("mgs-s32-pinned-");
      await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
      const { id } = await createTask(root, { title: "Opt-in pinned copy review" });
      const wt = await createTaskWorktree(root, id);
      const wtReal = fs.realpathSync(wt.path!);
      fs.writeFileSync(path.join(wtReal, "src/shared.ts"), "export const pinned = true;\n", "utf8");

      let reviewCwd = "";
      let sawPatch = false;
      const driver: HarnessRunDriver = {
        id: "mock",
        canHandle: () => true,
        resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
        capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" }),
        attach: (_child, options) => {
          reviewCwd = options.cwd;
          sawPatch = fs.existsSync(path.join(options.cwd, ".mgs-review", "changes.patch"));
          options.onReplyText('```mangosteen-review\n{"verdict":"pass","summary":"Pinned ok","findings":[]}\n```');
          return {
            driverId: "mock",
            capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
            done: Promise.resolve({ exitCode: 0 }),
            cancel() {},
            flush() {},
            readReplyTail: () => "",
          };
        },
      };

      const executor = new HubExecutor({
        initialHarnesses: [makeHarness("codex", [{ id: "reviewer-1" }])],
        driverRegistry: new RunDriverRegistry([driver]),
      });
      await executor.dispatchTaskTurn(root, id, {
        text: "/review",
        runnerOverride: { harness: "codex", model: "reviewer-1" },
      });
      await waitForIdle(executor, root, id);

      expect(reviewCwd).not.toBe(wtReal);
      expect(path.basename(reviewCwd).startsWith("mgs-review-")).toBeTrue();
      expect(sawPatch).toBeTrue();
      // Temp directory is disposed after run finishes.
      expect(fs.existsSync(reviewCwd)).toBeFalse();
      const state = readTaskState(root, id);
      expect(state.runs.at(-1)?.reviewInput?.snapshot).toBeDefined();
      expect(state.latestReview?.evidence?.coverage).toBe("full");
    } finally {
      if (prevPinned === undefined) delete process.env.MANGOSTEEN_REVIEW_PINNED_COPY;
      else process.env.MANGOSTEEN_REVIEW_PINNED_COPY = prevPinned;
    }
  }, 20000);
});

describe("Stage 3.3: Retained reliability & legacy delegation compatibility", () => {
  test("Stop during ACP transient-handshake retry backoff aborts retry cleanly", async () => {
    const prevDelay = process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS;
    process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS = "250";
    try {
      const root = makeTempGitRepo();
      await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
      const { id } = await createTask(root, { title: "ACP Stop Retry" });
      await createTaskWorktree(root, id);

      let launchCount = 0;
      const driver: HarnessRunDriver = {
        id: "acp",
        canHandle: () => true,
        resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-acp", stdioPipe: false }),
        capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false }),
        attach: () => {
          launchCount += 1;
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
        initialHarnesses: [makeHarness("agy", [{ id: "lead" }])],
        driverRegistry: new RunDriverRegistry([driver]),
      });

      const dispatched = await executor.dispatchTaskTurn(root, id, {
        text: "first attempt",
        runnerOverride: { harness: "agy", model: "lead" },
      });
      const deadline = Date.now() + 5_000;
      while (!(executor.listActiveRuns(root).length === 0 && executor.isTaskBusy(root, id))) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for retry backoff");
        await Bun.sleep(15);
      }
      expect(await executor.cancelTaskRun(root, id, "run-stale-foreign")).toBeFalse();
      expect(await executor.cancelTaskRun(root, id, dispatched.runId)).toBeTrue();
      await waitForIdle(executor, root, id);
      expect(launchCount).toBe(1);
      expect(readTaskState(root, id).runs.find((r) => r.id === dispatched.runId)?.status).toBe("cancelled");
    } finally {
      if (prevDelay === undefined) delete process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS;
      else process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS = prevDelay;
    }
  }, 20000);

  test("trimTaskMessages preserves original user request and recoverOrphanedRuns cleans legacy running delegations", async () => {
    const { trimTaskMessages } = await import("../../src/core/task_engine.ts");
    const { MAX_TASK_MESSAGES } = await import("../../src/core/types.ts");
    const { validateTaskState } = await import("../../src/core/validate.ts");
    const { mutateTask } = await import("../../src/core/task_store.ts");

    const bloated = [
      { id: "msg-orig", role: "user" as const, at: 1, text: "original request" },
      ...Array.from({ length: MAX_TASK_MESSAGES + 10 }, (_, i) => ({
        id: `msg-fill-${i}`,
        role: "assistant" as const,
        at: 10 + i,
        text: `fill ${i}`,
      })),
    ];
    const trimmed = trimTaskMessages(bloated);
    expect(trimmed.length).toBe(MAX_TASK_MESSAGES);
    expect(trimmed[0]?.id).toBe("msg-orig");

    // Legacy stuck running TaskMessage.delegation is marked failed + needsVerification on recoverOrphanedRuns,
    // and legacy task.json with delegation validates cleanly under schemaVersion 7.
    const root = makeTempGitRepo("mgs-s33-legacy-del-");
    await initProject(root, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
    const { id } = await createTask(root, { title: "Legacy delegation recovery" });
    await createTaskWorktree(root, id);
    const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const fakeHash = "c".repeat(64);
    await mutateTask(root, id, undefined, (cur, now) => ({
      state: {
        ...cur,
        messages: [
          ...cur.messages,
          { id: "msg-u-leg", role: "user", at: now, text: "hello" },
          {
            id: "msg-del-stuck",
            runId: "run-del-stuck",
            role: "system",
            at: now + 1,
            text: "running",
            harness: "codex",
            model: "reader",
            delegation: {
              kind: "research",
              status: "running",
              delegatedByRunId: "run-p-leg",
              sourceMessageId: "msg-u-leg",
              dispatchSeq: 1,
              commit: head,
              tree: fakeHash,
              baseline: head,
              tip: head,
              files: ["src/shared.ts"],
              objective: "inspect",
            },
          },
        ],
      },
    }));

    const executor = new HubExecutor({ initialHarnesses: [makeHarness("codex", [{ id: "reader" }])] });
    await executor.recoverOrphanedRuns([root]);
    const recovered = readTaskState(root, id);
    expect(() => validateTaskState(recovered)).not.toThrow();
    const legMsg = recovered.messages.find((m) => m.id === "msg-del-stuck");
    expect(legMsg?.delegation?.status).toBe("failed");
    expect(legMsg?.delegation?.needsVerification).toBeTrue();
  }, 20000);
});
