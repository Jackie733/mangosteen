import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  closeTask,
  commitTaskWipCheckpoint,
  createTask,
  createTaskWorktree,
  ensureTaskWorktreeMounted,
  formatReviewFixPrompt,
  getTask,
  getTaskDiff,
  initProject,
  inspectTaskWorktree,
  mergeTaskToMain,
  readTaskState,
  recordTaskDelivery,
  recordTaskReview,
  runTaskChecks,
  taskHandoffPath,
  updateReviewFindingDisposition,
} from "../../src/core/engine.ts";
import { buildLivingHandoffMarkdown, recencyWeightedAllocations } from "../../src/hub/context_brief.ts";
import { DEFAULT_RUN_DRIVERS, RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { AgentVerifiedCheckTracker, isReadOnlyInspectionBashCommand, matchAutoCheckCommands } from "../../src/hub/executor/check_reuse.ts";
import { computeRunCost, estimateTokens } from "../../src/hub/pricing.ts";
import { readModelTelemetry, recordModelRunOutcome } from "../../src/hub/telemetry.ts";
import { collectDiagnostics } from "../../src/hub/diagnostics.ts";
import { buildHarnessCommand, clipArgvPromptSafe, MAX_ARGV_PROMPT_BYTES } from "../../src/hub/harness_cmd.ts";
import { resolveModelSpec } from "../../src/hub/pricing.ts";
import { resolveAgyVariant, resolveTargetVariant } from "../../src/hub/routing.ts";
import {
  buildDeliverySummaryPromptWithMetrics,
  buildReviewPromptWithMetrics,
  buildTieredDiffForPrompt,
  buildTurnPromptWithMetrics,
  summarizeTraceSteps,
} from "../../src/hub/prompt.ts";
import { normalizeAcpUsage } from "../../src/hub/drivers/acp_driver.ts";
import { AGY_ACP_PROFILE, resolveAgyAcpSelection } from "../../src/hub/drivers/acp_profiles.ts";
import { headlessCliDriver, shouldFallbackToHeadless } from "../../src/hub/drivers/headless_driver.ts";
import { createHarnessStreamAdapter } from "../../src/hub/stream_adapters.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const servers: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(prefix = "mgs-hardening-"): string {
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
  fs.writeFileSync(path.join(repoRoot, "app.ts"), "export const value = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

function makeHarnesses(): HarnessInfo[] {
  return [
    {
      id: "codex",
      label: "Codex",
      subscription: "test",
      detectedAt: Date.now(),
      installed: true,
      executable: process.execPath,
      defaultModel: "gpt-6.2-sol",
      models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", tier: "balanced", source: "detected" }],
    },
    {
      id: "agy",
      label: "AGY",
      subscription: "test",
      detectedAt: Date.now(),
      installed: true,
      executable: "/usr/local/bin/agy",
      defaultModel: "gemini-4-neon",
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          tier: "sota",
          source: "detected",
          defaultEffort: "high",
          effortVariants: { low: "gemini-4-neon-low", high: "gemini-4-neon-high" },
        },
      ],
    },
  ];
}

async function waitForIdle(executor: HubExecutor, root: string, taskId: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!executor.isTaskBusy(root, taskId)) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for task ${taskId} to settle`);
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.stop();
  }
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

describe("Cross-model handoff & prompt integrity (P0/P1)", () => {
  test("fresh_handoff protects latest long assistant reply with recency priority instead of gutting it", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Design discussion" });
    await appendTaskMessage(repo, task.id, { role: "user", text: "Original request" });
    await appendTaskMessage(repo, task.id, { role: "user", text: "Evaluate design" });
    await appendTaskMessage(repo, task.id, {
      role: "assistant",
      harness: "agy",
      model: "gemini-4-neon",
      text: `OLDER_DESIGN_START\n${"A".repeat(12_000)}\nOLDER_DESIGN_END`,
    });
    await appendTaskMessage(repo, task.id, { role: "user", text: "What tradeoffs remain?" });
    const latestReply = `LATEST_TRADEOFFS_START\n${"B".repeat(6_000)}\nUNIQUE_DECISION_ANCHOR_XYZ\nLATEST_TRADEOFFS_END`;
    await appendTaskMessage(repo, task.id, {
      role: "assistant",
      harness: "agy",
      model: "gemini-4-neon",
      text: latestReply,
    });

    const state = getTask(repo, task.id).state;
    const built = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: state,
      userText: "How should we decide on the tradeoffs above?",
      mode: "auto",
      handoffMode: "fresh_handoff",
    });

    // Latest assistant turn (6KB) MUST survive intact without middle truncation.
    expect(built.prompt).toContain("LATEST_TRADEOFFS_START");
    expect(built.prompt).toContain("UNIQUE_DECISION_ANCHOR_XYZ");
    expect(built.prompt).toContain("LATEST_TRADEOFFS_END");
    expect(built.truncatedSections).toContain("prior_context");

    // Living handoff archive keeps even larger budget and preserves latest turn completely.
    const handoffMd = buildLivingHandoffMarkdown({ projectRoot: repo, task: state });
    expect(handoffMd).toContain("UNIQUE_DECISION_ANCHOR_XYZ");
  });

  test("recencyWeightedAllocations never lets a huge final reply starve the preceding user request", () => {
    const alloc = recencyWeightedAllocations([8_000, 8_000, 500, 15_000], 16_000);
    // Preceding user request (500 chars) MUST remain 100% intact, not omitted!
    expect(alloc[2]).toBe(500);
    expect(alloc[3]).toBeGreaterThan(10_000);
    expect(alloc[0]).toBeGreaterThan(1_000);
    expect(alloc[1]).toBeGreaterThan(1_000);

    // Even when the second-to-last message is also large, it keeps a meaningful slice.
    const allocTwoLarge = recencyWeightedAllocations([8_000, 8_000, 6_000, 15_000], 16_000);
    expect(allocTwoLarge[2]).toBeGreaterThanOrEqual(3_000);
    expect(allocTwoLarge[3]).toBeGreaterThan(allocTwoLarge[2]!);
  });

  test("buildLivingHandoffMarkdown omits stale latestReview findings when codeTreeHash advanced", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Review stale test" });
    await recordTaskReview(repo, task.id, {
      id: "rev-1",
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      verdict: "concern",
      summary: "Old issue",
      markdown: "Old issue",
      findings: [{ id: "F-1", severity: "medium", title: "ALREADY_FIXED_FINDING" }],
      reviewedCodeTreeHash: "hash-old",
      reviewedAt: Date.now(),
    });
    const state = getTask(repo, task.id).state;

    const freshMd = buildLivingHandoffMarkdown({
      projectRoot: repo,
      task: state,
      workspace: { codeTreeHash: "hash-old" },
    });
    expect(freshMd).toContain("ALREADY_FIXED_FINDING");

    const staleMd = buildLivingHandoffMarkdown({
      projectRoot: repo,
      task: state,
      workspace: { codeTreeHash: "hash-new" },
    });
    expect(staleMd).not.toContain("ALREADY_FIXED_FINDING");
  });

  test("buildDeliverySummaryPromptWithMetrics reports real diff truncation and skipped check status", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Big diff task" });
    const state = getTask(repo, task.id).state;
    const stateWithSkipped = {
      ...state,
      latestChecks: {
        id: "chk-1",
        ranAt: Date.now(),
        codeTreeHash: "hash-1",
        allPassed: true,
        results: [
          {
            id: "chk-1-e2e",
            checkId: "e2e",
            name: "Browser E2E",
            command: "bun run test:browser",
            passed: true,
            outcome: "skipped" as const,
            skipped: true,
            exitCode: 0,
            timedOut: false,
            durationMs: 0,
            outputPreview: "",
            logPath: "checks/chk-1-e2e.log",
            ranAt: Date.now(),
          },
        ],
      },
    };

    const bigDiff = `diff --git a/a.ts b/a.ts\n+${"x".repeat(70_000)}\n`;
    const built = buildDeliverySummaryPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: stateWithSkipped,
      diffText: bigDiff,
      changedFiles: ["a.ts", "b.ts"],
      baselineHead: "abc123",
      codeTreeHash: "hash-1",
    });

    expect(built.truncatedSections).toContain("worktree_diff");
    expect(built.sections.find((s) => s.key === "worktree_diff")?.truncated).toBe(true);
    expect(built.prompt).toContain("- Browser E2E: skipped");
    expect(built.prompt).not.toContain("- Browser E2E: failed");
    expect(built.prompt).toContain("tiered per-file compaction");
  });
});

describe("Closed-task worktree & merge conflict safety (P0/P1)", () => {
  test("closed delivered task refuses terminal/worktree resurrection and preserves delivered commit diff", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Deliver and close" });
    const wt = await createTaskWorktree(repo, task.id);

    fs.writeFileSync(path.join(wt.path!, "feature.ts"), "export const delivered = true;\n", "utf8");
    await mergeTaskToMain(repo, task.id, { commitMessage: "feat: deliver feature" });

    // 1. Direct ensureTaskWorktreeMounted refuses to recreate worktree for closed task.
    await expect(ensureTaskWorktreeMounted(repo, task.id)).rejects.toThrow("任务已关闭");
    expect(fs.existsSync(wt.path!)).toBe(false);

    // 2. HTTP POST /terminals refuses to resurrect worktree on closed task.
    const server = await startMangosteenServer({
      root: repo,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: makeHarnesses() }),
    });
    servers.push(server);

    const termRes = await fetch(`${server.url}/api/tasks/${task.id}/terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cols: 80, rows: 24 }),
    });
    expect(termRes.status).toBe(409);
    expect(fs.existsSync(wt.path!)).toBe(false);

    // 3. Even if an empty directory exists at worktree path, getTaskDiff still serves the delivered commit diff.
    const diffRes = await getTaskDiff(repo, task.id);
    expect(diffRes.observation.files.some((f) => f.path === "feature.ts")).toBe(true);
  });

  test("mergeTaskToMain pre-checks conflict BEFORE squashing so WIP commits stay intact on conflict", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Conflict task" });
    const wt = await createTaskWorktree(repo, task.id);

    // Create 2 distinct WIP commits on the task branch.
    fs.writeFileSync(path.join(wt.path!, "app.ts"), "export const value = 2;\n", "utf8");
    const wip1 = await commitTaskWipCheckpoint(repo, task.id, "turn-1");
    fs.writeFileSync(path.join(wt.path!, "app.ts"), "export const value = 3;\n", "utf8");
    const wip2 = await commitTaskWipCheckpoint(repo, task.id, "turn-2");
    expect(wip1.committed && wip2.committed).toBe(true);
    const headBefore = execFileSync("git", ["-C", wt.path!, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    // Advance main with a conflicting change on app.ts.
    fs.writeFileSync(path.join(repo, "app.ts"), "export const value = 999;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "main conflict"], { cwd: repo, stdio: "ignore" });

    await expect(mergeTaskToMain(repo, task.id, { commitMessage: "should conflict" })).rejects.toThrow(/冲突/);

    // Task branch HEAD & WIP history MUST NOT have been rewritten/squashed!
    const headAfter = execFileSync("git", ["-C", wt.path!, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    expect(headAfter).toBe(headBefore);
    expect(wip2.commitHash).toBeDefined();
    expect(headAfter).toBe(wip2.commitHash!);
  });

  test("concurrent mergeTaskToMain serializes pre-check and squash under main lock so losing task keeps WIP history", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const t1 = await createTask(repo, { title: "Concurrent 1" });
    const t2 = await createTask(repo, { title: "Concurrent 2" });
    const wt1 = await createTaskWorktree(repo, t1.id);
    const wt2 = await createTaskWorktree(repo, t2.id);

    fs.writeFileSync(path.join(wt1.path!, "app.ts"), "export const value = 10;\n", "utf8");
    await commitTaskWipCheckpoint(repo, t1.id, "t1-wip1");
    fs.writeFileSync(path.join(wt1.path!, "app.ts"), "export const value = 11;\n", "utf8");
    const t1Wip2 = await commitTaskWipCheckpoint(repo, t1.id, "t1-wip2");

    fs.writeFileSync(path.join(wt2.path!, "app.ts"), "export const value = 20;\n", "utf8");
    await commitTaskWipCheckpoint(repo, t2.id, "t2-wip1");
    fs.writeFileSync(path.join(wt2.path!, "app.ts"), "export const value = 21;\n", "utf8");
    const t2Wip2 = await commitTaskWipCheckpoint(repo, t2.id, "t2-wip2");

    const [r1, r2] = await Promise.allSettled([
      mergeTaskToMain(repo, t1.id, { commitMessage: "feat: task 1" }),
      mergeTaskToMain(repo, t2.id, { commitMessage: "feat: task 2" }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual(["fulfilled", "rejected"]);
    const loserWt = r1.status === "rejected" ? wt1.path! : wt2.path!;
    const loserExpectedHead = r1.status === "rejected" ? t1Wip2.commitHash! : t2Wip2.commitHash!;
    const loserActualHead = execFileSync("git", ["-C", loserWt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    expect(loserActualHead).toBe(loserExpectedHead);
  });

  test("closed task with PR delivery and retained dirty worktree still shows post-PR live diff", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "PR then keep worktree" });
    const wt = await createTaskWorktree(repo, task.id);

    fs.writeFileSync(path.join(wt.path!, "pr_file.ts"), "export const pr = 1;\n", "utf8");
    const prCommit = await commitTaskWipCheckpoint(repo, task.id, "pr-base");
    await recordTaskDelivery(
      repo,
      task.id,
      {
        deliveredAt: Date.now(),
        mode: "pr",
        commitHash: prCommit.commitHash!,
        shortHash: prCommit.commitHash!.slice(0, 8),
        commitMessage: "feat: open pr",
        targetBranch: "main",
        filesCount: 1,
      },
      { closeTask: false, clearWorktree: false },
    );

    // User makes additional edits after PR creation, then closes while keeping the worktree.
    fs.writeFileSync(path.join(wt.path!, "post_pr.ts"), "export const extra = 2;\n", "utf8");
    await closeTask(repo, task.id);

    const diffRes = await getTaskDiff(repo, task.id);
    expect(diffRes.observation.files.some((f) => f.path === "post_pr.ts")).toBe(true);
  });
});

describe("AGY ACP protocol-only routing, config selection & usage normalization", () => {
  test("routes all 5 AGY actions exclusively to ACP with zero headless fallback", () => {
    const harnesses = makeHarnesses();
    const agyInfo = harnesses.find((h) => h.id === "agy");
    const registry = new RunDriverRegistry(DEFAULT_RUN_DRIVERS);

    for (const action of ["turn", "plan", "heal", "review", "summarize"] as const) {
      const plan = registry.resolve({
        target: { harness: "agy", model: "gemini-4-neon", reasoningEffort: "low" },
        targetHarnessInfo: agyInfo,
        action,
        structuredJsonEnabled: true,
        disableRpcStdio: true,
        rpcFallbackHarnesses: new Set(["agy"]),
        commandBuilderAvailable: true,
        resumedSessionId: "conv-123",
      });
      expect(plan.driver.id).toBe("acp");
      expect(plan.spawn.args).toEqual(["acp"]);
      expect(plan.spawn.stdioPipe).toBe(true);
    }

    expect(
      headlessCliDriver.canHandle({
        target: { harness: "agy", model: "gemini-4-neon" },
        action: "turn",
        structuredJsonEnabled: true,
        rpcFallbackHarnesses: new Set(),
        commandBuilderAvailable: false,
      }),
    ).toBe(false);

    expect(
      shouldFallbackToHeadless({
        harness: "agy",
        rpcStdio: true,
        cancelled: false,
        timedOut: false,
        exitCode: 1,
        handshakeFailed: true,
      }),
    ).toBe(false);

    expect(() =>
      buildHarnessCommand(
        { harness: "agy", model: "gemini-4-neon", reasoningEffort: "low" },
        { root: "/tmp/repo", action: "turn", prompt: "hello", harnesses },
      ),
    ).toThrow("ACP");

    // Family, explicit variant, and historical variant resolution all map to ACP base model + thought_level.
    expect(
      resolveTargetVariant({ harness: "agy", model: "gemini-4-hydrogen-low", reasoningEffort: "high" }, []),
    ).toEqual({ harness: "agy", model: "gemini-4-hydrogen-low", reasoningEffort: "low" });
    expect(resolveAgyVariant("gemini-4-hydrogen-low", "high", undefined)).toEqual({
      model: "gemini-4-hydrogen-low",
      reasoningEffort: "low",
    });
    expect(resolveAgyAcpSelection("gemini-4-hydrogen-low", "high", undefined)).toEqual({
      model: "gemini-4-hydrogen",
      reasoningEffort: "low",
    });
    expect(resolveAgyAcpSelection("gemini-4-neon", "low", agyInfo?.models[0])).toEqual({
      model: "gemini-4-neon",
      reasoningEffort: "low",
    });
    expect(resolveAgyAcpSelection("gemini-5-custom", "high", undefined)).toEqual({
      model: "gemini-5-custom",
      reasoningEffort: "high",
    });
    expect(AGY_ACP_PROFILE.protocolOnly).toBe(true);
    expect(AGY_ACP_PROFILE.requireModelConfig).toBe(true);
  });

  test("normalizeAcpUsage avoids double-counting AGY thoughtTokens included in outputTokens", () => {
    // AGY ACP payload: totalTokens === inputTokens + outputTokens (outputTokens includes thoughtTokens).
    expect(
      normalizeAcpUsage({
        inputTokens: 13053,
        outputTokens: 34,
        cachedReadTokens: 2000,
        cachedWriteTokens: 0,
        thoughtTokens: 30,
        totalTokens: 13087,
      }),
    ).toEqual({
      inputTokens: 13053,
      uncachedInputTokens: 11053,
      cacheReadTokens: 2000,
      cacheWriteTokens: 0,
      outputTokens: 4,
      reasoningTokens: 30,
      totalTokens: 13087,
    });

    // Standard ACP agent where outputTokens and thoughtTokens are disjoint.
    expect(
      normalizeAcpUsage({
        inputTokens: 1000,
        outputTokens: 120,
        thoughtTokens: 80,
        totalTokens: 1200,
      }),
    ).toEqual({
      inputTokens: 1000,
      uncachedInputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 120,
      reasoningTokens: 80,
      totalTokens: 1200,
    });

    // Real AGY disjoint cached payload (cacheRead > uncached rawInput, outputTokens includes thoughtTokens).
    const agyDisjoint = normalizeAcpUsage({
      inputTokens: 1200,
      cachedReadTokens: 80_000,
      outputTokens: 500,
      thoughtTokens: 400,
      totalTokens: 81_700,
    })!;
    expect(agyDisjoint).toEqual({
      inputTokens: 81_200,
      uncachedInputTokens: 1200,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 0,
      outputTokens: 100,
      reasoningTokens: 400,
      totalTokens: 81_700,
    });
    // Ensure pricing does not double-count reasoningTokens (output + reasoning === 500, not 900).
    const spec = resolveModelSpec("agy", "gemini-4-neon");
    const cost = computeRunCost(agyDisjoint, spec, "api", "google-antigravity");
    const expectedUsd = Number(
      (((1200 * spec.input) + (80_000 * spec.cacheRead) + (500 * spec.output)) / 1_000_000).toFixed(6),
    );
    expect(cost.apiCostUsd).toBe(expectedUsd);

    // Real AGY disjoint cached payload where cacheRead <= rawInput (distinguished via reportedTotal).
    expect(
      normalizeAcpUsage({
        inputTokens: 5000,
        cachedReadTokens: 2000,
        outputTokens: 300,
        thoughtTokens: 200,
        totalTokens: 7300,
      }),
    ).toEqual({
      inputTokens: 7000,
      uncachedInputTokens: 5000,
      cacheReadTokens: 2000,
      cacheWriteTokens: 0,
      outputTokens: 100,
      reasoningTokens: 200,
      totalTokens: 7300,
    });

    // Telemetry computes normalized cacheHitRatio <= 1 and isolates inside temp MANGOSTEEN_HUB_DIR.
    const isoHub = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-telemetry-iso-"));
    tempDirs.push(isoHub);
    process.env.MANGOSTEEN_HUB_DIR = isoHub;
    const snap = recordModelRunOutcome({
      harness: "agy",
      model: "gemini-4-neon",
      action: "turn",
      status: "succeeded",
      durationMs: 1200,
      quotaPool: "google-antigravity",
      tokens: agyDisjoint.totalTokens,
      inputTokens: agyDisjoint.inputTokens,
      cacheReadTokens: agyDisjoint.cacheReadTokens,
    });
    const entry = snap.entries["agy::gemini-4-neon::turn"]!;
    expect(entry.totalInputTokens).toBe(81_200);
    expect(entry.totalCacheReadTokens).toBe(80_000);
    expect(entry.cacheHitSampleReadTokens).toBe(80_000);
    expect(entry.cacheHitRatio).toBeGreaterThan(0.98);
    expect(entry.cacheHitRatio).toBeLessThanOrEqual(1);
    expect(readModelTelemetry().entries["agy::gemini-4-neon::turn"]?.cacheHitRatio).toBe(entry.cacheHitRatio);
  });

  test("F-5: legacy model-stats.json upgrade does not mix historical cache reads with new input-tracked cacheHitRatio", () => {
    const isoHub = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-telemetry-upgrade-"));
    tempDirs.push(isoHub);
    process.env.MANGOSTEEN_HUB_DIR = isoHub;

    // Seed legacy v1 model-stats.json that accumulated totalCacheReadTokens without totalInputTokens.
    const telemetryDir = path.join(isoHub, "telemetry");
    fs.mkdirSync(telemetryDir, { recursive: true });
    fs.writeFileSync(
      path.join(telemetryDir, "model-stats.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          updatedAt: Date.now() - 10_000,
          entries: {
            "codex::gpt-6.2-sol::turn": {
              harness: "codex",
              model: "gpt-6.2-sol",
              action: "turn",
              totalRuns: 10,
              succeededRuns: 10,
              failedRuns: 0,
              timedOutRuns: 0,
              rateLimitedRuns: 0,
              degradedRuns: 0,
              totalDurationMs: 50_000,
              avgDurationMs: 5_000,
              lastRunAt: Date.now() - 10_000,
              totalTokens: 500_000,
              totalCacheReadTokens: 200_000,
            },
          },
          cooldowns: {},
          poolCooldowns: {},
        },
        null,
        2,
      ),
      "utf8",
    );

    // First post-upgrade run reports 1,000 input tokens and 0 cache read -> cacheHitRatio MUST be 0 (not 1!).
    const snap1 = recordModelRunOutcome({
      harness: "codex",
      model: "gpt-6.2-sol",
      action: "turn",
      status: "succeeded",
      durationMs: 1000,
      tokens: 1_200,
      inputTokens: 1_000,
      cacheReadTokens: 0,
    });
    const e1 = snap1.entries["codex::gpt-6.2-sol::turn"]!;
    expect(e1.totalCacheReadTokens).toBe(200_000);
    expect(e1.totalInputTokens).toBe(1_000);
    expect(e1.cacheHitSampleReadTokens).toBe(0);
    expect(e1.cacheHitRatio).toBe(0);

    // Second post-upgrade run reports 3,000 input and 2,000 cache read -> ratio across matched samples = 2,000 / 4,000 = 0.5.
    const snap2 = recordModelRunOutcome({
      harness: "codex",
      model: "gpt-6.2-sol",
      action: "turn",
      status: "succeeded",
      durationMs: 1000,
      tokens: 3_500,
      inputTokens: 3_000,
      cacheReadTokens: 2_000,
    });
    const e2 = snap2.entries["codex::gpt-6.2-sol::turn"]!;
    expect(e2.totalCacheReadTokens).toBe(202_000);
    expect(e2.totalInputTokens).toBe(4_000);
    expect(e2.cacheHitSampleReadTokens).toBe(2_000);
    expect(e2.cacheHitRatio).toBe(0.5);

    // Third run reporting cacheReadTokens WITHOUT inputTokens preserves totalCacheReadTokens without skewing cacheHitRatio.
    const snap3 = recordModelRunOutcome({
      harness: "codex",
      model: "gpt-6.2-sol",
      action: "turn",
      status: "succeeded",
      durationMs: 1000,
      cacheReadTokens: 5_000,
    });
    const e3 = snap3.entries["codex::gpt-6.2-sol::turn"]!;
    expect(e3.totalCacheReadTokens).toBe(207_000);
    expect(e3.totalInputTokens).toBe(4_000);
    expect(e3.cacheHitSampleInputTokens).toBe(4_000);
    expect(e3.cacheHitSampleReadTokens).toBe(2_000);
    expect(e3.cacheHitRatio).toBe(0.5);

    // Legacy entry that ALREADY recorded totalInputTokens (100k) and totalCacheReadTokens (80k)
    // without paired sample fields initializes both sample counters cleanly on the first new run.
    const rawStatsPath = path.join(telemetryDir, "model-stats.json");
    const parsedStats = JSON.parse(fs.readFileSync(rawStatsPath, "utf8")) as { entries: Record<string, unknown> };
    parsedStats.entries["agy::gemini-4-neon::turn"] = {
      harness: "agy",
      model: "gemini-4-neon",
      action: "turn",
      totalRuns: 5,
      succeededRuns: 5,
      failedRuns: 0,
      timedOutRuns: 0,
      rateLimitedRuns: 0,
      degradedRuns: 0,
      totalDurationMs: 25_000,
      avgDurationMs: 5_000,
      lastRunAt: Date.now() - 5_000,
      totalTokens: 120_000,
      totalInputTokens: 100_000,
      totalCacheReadTokens: 80_000,
      cacheHitRatio: 0.8,
    };
    fs.writeFileSync(rawStatsPath, JSON.stringify(parsedStats, null, 2), "utf8");

    const snap4 = recordModelRunOutcome({
      harness: "agy",
      model: "gemini-4-neon",
      action: "turn",
      status: "succeeded",
      durationMs: 1000,
      tokens: 1_200,
      inputTokens: 1_000,
      cacheReadTokens: 800,
    });
    const e4 = snap4.entries["agy::gemini-4-neon::turn"]!;
    expect(e4.totalInputTokens).toBe(101_000);
    expect(e4.totalCacheReadTokens).toBe(80_800);
    expect(e4.cacheHitSampleInputTokens).toBe(1_000);
    expect(e4.cacheHitSampleReadTokens).toBe(800);
    expect(e4.cacheHitRatio).toBe(0.8);
  });
});

describe("Agent-driven verification: prompt contract, passive claiming, failFast, and pure-sync detection", () => {
  test("buildTurnPromptWithMetrics injects agent-driven proportional verification contract with configured checks", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, {
      checks: {
        commands: [
          { id: "tc", name: "Typecheck", command: "bun run typecheck" },
          { id: "e2e", name: "E2E", command: "bun run test:browser", matchPaths: ["src/web/**"] },
        ],
      },
    });
    const task = await createTask(repo, { title: "Feature" });
    const state = getTask(repo, task.id).state;

    const withChecks = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: state,
      userText: "Implement X",
      mode: "auto",
      handoffMode: "first_run",
      checks: {
        commands: [
          { id: "tc", name: "Typecheck", command: "bun run typecheck" },
          { id: "e2e", name: "E2E", command: "bun run test:browser", matchPaths: ["src/web/**"] },
        ],
      },
    });
    expect(withChecks.prompt).toContain("Verification is agent-driven");
    expect(withChecks.prompt).not.toContain("Platform Auto-Check is enabled");
    expect(withChecks.prompt).toContain("`bun run typecheck`");
    expect(withChecks.prompt).toContain("`bun run test:browser` (when matching src/web/**)");
    expect(withChecks.prompt).toContain("automatically claimed by Mangosteen");

    const withoutChecks = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: state,
      userText: "Implement X",
      mode: "auto",
      handoffMode: "first_run",
      checks: { commands: [] },
    });
    expect(withoutChecks.prompt).not.toContain("Platform Auto-Check is enabled");
    expect(withoutChecks.prompt).toContain("run relevant checks/tests proportional to the change");
  });

  test("matchAutoCheckCommands conservatively matches exact commands and pure && chains only", () => {
    const cmds = [
      { id: "tc", name: "Typecheck", command: "bun run typecheck", runOnAutoCheck: true },
      { id: "tf", name: "Fast Tests", command: "bun run test:fast", runOnAutoCheck: true },
    ];
    expect(matchAutoCheckCommands("bun run typecheck", "/repo", cmds).map((c) => c.id)).toEqual(["tc"]);
    expect(
      matchAutoCheckCommands("/usr/bin/zsh -lc 'bun run typecheck && bun run test:fast'", "/repo", cmds).map((c) => c.id),
    ).toEqual(["tc", "tf"]);
    expect(matchAutoCheckCommands("cd /repo && bun run typecheck", "/repo", cmds).map((c) => c.id)).toEqual(["tc"]);

    // Unsafe / non-equivalent invocations MUST NOT match (including quoted && literals!).
    expect(matchAutoCheckCommands('echo "before && bun run typecheck && after"', "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("echo 'bun run typecheck && bun run test:fast'", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands('printf "x && bun run typecheck" && true', "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands('bun run typecheck && echo "ok"', "/repo", cmds).map((c) => c.id)).toEqual(["tc"]);
    expect(matchAutoCheckCommands('bun run typecheck && echo "$(rm -rf /)"', "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("cd /repo/sub && bun run typecheck", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun run typecheck | head -n 5", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun run typecheck; echo ok", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun run typecheck || true", "/repo", cmds)).toEqual([]);

    // Read-only git inspection tail segments are allowed; unsafe git flags/subcommands remain rejected.
    expect(
      matchAutoCheckCommands("bun run typecheck && bun run test:fast && git status -sb && git diff --stat", "/repo", cmds).map(
        (c) => c.id,
      ),
    ).toEqual(["tc", "tf"]);
    expect(
      matchAutoCheckCommands("bun run typecheck && git diff --check && git rev-parse --short HEAD && git log -n 3 --oneline", "/repo", cmds).map(
        (c) => c.id,
      ),
    ).toEqual(["tc"]);
    expect(matchAutoCheckCommands("bun run typecheck && git -c core.pager=sh diff", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun run typecheck && git diff --output=leak.patch", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun run typecheck && git diff --ext-diff", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun run typecheck && git checkout -- .", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun run typecheck && git status > out.txt", "/repo", cmds)).toEqual([]);
    expect(isReadOnlyInspectionBashCommand("git status -sb && git diff --stat", "/repo")).toBe(true);
    expect(isReadOnlyInspectionBashCommand("git status > out.txt", "/repo")).toBe(false);
    expect(isReadOnlyInspectionBashCommand("git -c core.editor=vi status", "/repo")).toBe(false);
  });

  test("AgentVerifiedCheckTracker ignores standalone read-only git inspection calls so in-flight captures survive", async () => {
    const repo = makeTempGitRepo();
    const cmds = [{ id: "tc", name: "Typecheck", command: "bun run typecheck", runOnAutoCheck: true }];
    let releaseSnapshot!: (val: { fingerprint: string } | null) => void;
    const delayedSnapshot = () =>
      new Promise<{ fingerprint: string } | null>((resolve) => {
        releaseSnapshot = resolve;
      });

    const tracker = new AgentVerifiedCheckTracker(repo, cmds, delayedSnapshot);
    tracker.observeEvent({
      type: "tool.start",
      callId: "c1",
      category: "bash",
      inputText: JSON.stringify({ command: "bun run typecheck" }),
    });
    tracker.observeEvent({
      type: "tool.end",
      callId: "c1",
      category: "bash",
      exitCode: 0,
      durationMs: 100,
      output: "ok",
    });
    // Follow-up read-only git inspection while async observeSnapshot is still in flight MUST NOT abort claiming.
    tracker.observeEvent({
      type: "tool.start",
      callId: "c2",
      category: "bash",
      inputText: JSON.stringify({ command: "git status -sb && git diff --stat" }),
    });
    tracker.observeEvent({
      type: "tool.end",
      callId: "c2",
      category: "bash",
      exitCode: 0,
      durationMs: 12,
      output: "## main",
    });
    releaseSnapshot({ fingerprint: "stable-hash" });

    const reusable = await tracker.resolveReusableForHash("stable-hash");
    expect(reusable.has("tc")).toBe(true);
  });

  test("F-4: standalone configured read-only Git check (`git diff --check`) is passively claimed without aborting prior captures", async () => {
    const repo = makeTempGitRepo();
    const cmds = [
      { id: "tc", name: "Typecheck", command: "bun run typecheck", runOnAutoCheck: true },
      { id: "diff-check", name: "Git Diff Check", command: "git diff --check", runOnAutoCheck: true },
    ];
    expect(matchAutoCheckCommands("git diff --check", repo, cmds).map((c) => c.id)).toEqual(["diff-check"]);

    let releaseFirstSnapshot!: (val: { fingerprint: string } | null) => void;
    let callCount = 0;
    const observeSnapshot = () => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<{ fingerprint: string } | null>((resolve) => {
          releaseFirstSnapshot = resolve;
        });
      }
      return Promise.resolve({ fingerprint: "stable-hash" });
    };

    const tracker = new AgentVerifiedCheckTracker(repo, cmds, observeSnapshot);
    // 1. Standalone `bun run typecheck` starts an in-flight snapshot capture.
    tracker.observeEvent({
      type: "tool.start",
      callId: "c-tc",
      category: "bash",
      inputText: JSON.stringify({ command: "bun run typecheck" }),
    });
    tracker.observeEvent({
      type: "tool.end",
      callId: "c-tc",
      category: "bash",
      exitCode: 0,
      durationMs: 80,
      output: "ok",
    });

    // 2. Standalone configured `git diff --check` runs right after and exits 0.
    tracker.observeEvent({
      type: "tool.start",
      callId: "c-diff",
      category: "bash",
      inputText: JSON.stringify({ command: "git diff --check" }),
    });
    tracker.observeEvent({
      type: "tool.end",
      callId: "c-diff",
      category: "bash",
      exitCode: 0,
      durationMs: 15,
      output: "",
    });
    releaseFirstSnapshot({ fingerprint: "stable-hash" });

    const reusable = await tracker.resolveReusableForHash("stable-hash");
    expect(reusable.has("tc")).toBe(true);
    expect(reusable.has("diff-check")).toBe(true);
    expect(reusable.get("diff-check")?.command).toBe("git diff --check");

    // 3. Standalone `git diff --check` that fails (exitCode 1) or overlaps a write call MUST NOT be claimed.
    const tracker2 = new AgentVerifiedCheckTracker(repo, cmds, async () => ({ fingerprint: "stable-hash" }));
    tracker2.observeEvent({
      type: "tool.start",
      callId: "c-fail",
      category: "bash",
      inputText: JSON.stringify({ command: "git diff --check" }),
    });
    tracker2.observeEvent({
      type: "tool.end",
      callId: "c-fail",
      category: "bash",
      exitCode: 1,
      durationMs: 10,
      output: "trailing whitespace",
    });
    expect((await tracker2.resolveReusableForHash("stable-hash")).size).toBe(0);
  });

  test("Slice 1.4 trims summarize and re-review diff budgets, keeps role_prefix task-invariant, and uses CJK-aware estimateTokens", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { checks: { commands: [] } });
    const t1 = await createTask(repo, { title: "Task A" });
    const t2 = await createTask(repo, { title: "Task B" });
    const s1 = getTask(repo, t1.id).state;
    const s2 = getTask(repo, t2.id).state;

    // Task-invariant static role prefix across distinct taskIds and codeRoots.
    const p1 = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: path.join(repo, "wt-a"),
      task: s1,
      userText: "分析中文需求并优化性能",
      mode: "auto",
      handoffMode: "first_run",
    });
    const p2 = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: path.join(repo, "wt-b"),
      task: s2,
      userText: "分析中文需求并优化性能",
      mode: "auto",
      handoffMode: "first_run",
    });
    const role1 = p1.sections.find((s) => s.key === "role_prefix")!;
    const role2 = p2.sections.find((s) => s.key === "role_prefix")!;
    expect(role1.finalBytes).toBe(role2.finalBytes);
    expect(Buffer.from(p1.prompt, "utf8").subarray(0, role1.finalBytes).toString("utf8")).toBe(
      Buffer.from(p2.prompt, "utf8").subarray(0, role2.finalBytes).toString("utf8"),
    );
    expect(p1.prompt).toContain(t1.id);
    expect(p1.prompt).toContain(path.join(repo, "wt-a"));
    const userSec = p1.sections.find((s) => s.key === "user_message")!;
    expect(userSec.estTokens).toBe(estimateTokens("### User Message\n分析中文需求并优化性能"));

    // Summarize diff budget trimmed to <= 20KB.
    const hugeDiff = `diff --git a/src/a.ts b/src/a.ts\n@@ -1,1 +1,200 @@\n${"+const x = 'abcdefghij1234567890';\n".repeat(1500)}`;
    const sumBuilt = buildDeliverySummaryPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: s1,
      diffText: hugeDiff,
      changedFiles: ["src/a.ts"],
      baselineHead: "abc",
      codeTreeHash: "hash-1",
    });
    const sumDiffSec = sumBuilt.sections.find((s) => s.key === "worktree_diff")!;
    expect(sumDiffSec.finalBytes).toBeLessThanOrEqual(21_000);
    expect(sumDiffSec.truncated).toBe(true);

    // Re-review with incrementalDiffText compresses cumulative worktree_diff to <= 15KB.
    const stateWithPrevReview = {
      ...s1,
      latestReview: {
        id: "rev-1",
        reviewerHarness: "codex",
        reviewerModel: "gpt-6.2-sol",
        verdict: "concern" as const,
        summary: "Minor issue",
        markdown: "Minor issue",
        reviewedCodeTreeHash: "hash-0",
        reviewedCommit: "oldcommit",
        reviewedAt: Date.now() - 1000,
      },
    };
    const reReviewBuilt = buildReviewPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: stateWithPrevReview,
      diffText: hugeDiff,
      changedFiles: ["src/a.ts"],
      baselineHead: "abc",
      codeTreeHash: "hash-1",
      incrementalDiffText: "diff --git a/src/a.ts b/src/a.ts\n@@ -1,1 +1,2 @@\n+export const fix = 1;\n",
      incrementalFiles: ["src/a.ts"],
      previousReviewedCommit: "oldcommit",
    });
    const cumSec = reReviewBuilt.sections.find((s) => s.key === "worktree_diff")!;
    expect(cumSec.finalBytes).toBeLessThanOrEqual(15_000);
  });

  test("AgentVerifiedCheckTracker rejects reuse when a post-check edit lands before async snapshot finishes (zero-delay TOCTOU)", async () => {
    const repo = makeTempGitRepo();
    const cmds = [{ id: "tc", name: "Typecheck", command: "bun run typecheck", runOnAutoCheck: true }];
    let releaseSnapshot!: (val: { fingerprint: string } | null) => void;
    const delayedSnapshot = () =>
      new Promise<{ fingerprint: string } | null>((resolve) => {
        releaseSnapshot = resolve;
      });

    const tracker = new AgentVerifiedCheckTracker(repo, cmds, delayedSnapshot);
    tracker.observeEvent({
      type: "tool.start",
      callId: "c1",
      category: "bash",
      inputText: JSON.stringify({ command: "bun run typecheck" }),
    });
    tracker.observeEvent({
      type: "tool.end",
      callId: "c1",
      category: "bash",
      exitCode: 0,
      durationMs: 100,
      output: "ok",
    });

    // Mutate file IMMEDIATELY after tool.end (before async observeSnapshot resolves!).
    fs.writeFileSync(path.join(repo, "app.ts"), "export const value = 999;\n", "utf8");
    // Now async snapshot resolves with the NEW code hash — sync token mismatch MUST reject it!
    releaseSnapshot({ fingerprint: "new-code-hash" });

    const reusable = await tracker.resolveReusableForHash("new-code-hash");
    expect(reusable.size).toBe(0);
  });

  test("failed review run still sets attentionReason and emits task.attention while skipping dead review cursor", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Review failure attention" });
    await createTaskWorktree(repo, task.id);

    let failReview = true;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "native" }),
      attach: (_child, options) => ({
        driverId: "headless_cli",
        capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "native" },
        done: (async () => {
          options.onSessionId("rev-sess-1");
          if (failReview) {
            return { exitCode: 1, errorMessage: "reviewer crashed" };
          }
          options.onReplyText('Looks good.\n```mangosteen-review\n{"verdict":"pass","summary":"OK","findings":[]}\n```');
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const attentionEvents: Array<Record<string, unknown>> = [];
    const executor = new HubExecutor({
      initialHarnesses: makeHarnesses(),
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => {
        if (ev.type === "task.attention") attentionEvents.push(ev);
      },
    });

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "/review check diff",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    const failedState = getTask(repo, task.id).state;
    expect(failedState.attentionReason).toContain("reviewer crashed");
    expect(attentionEvents.some((e) => e.kind === "attention" && e.taskId === task.id)).toBe(true);

    // Succeeding review should NOT store a dead `review::...` cursor in providerSessions.
    failReview = false;
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "/review check diff again",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    const passedState = getTask(repo, task.id).state;
    expect(Object.keys(passedState.providerSessions).some((k) => k.startsWith("review::"))).toBe(false);
  });

  test("passively claims exact command verified on final codeTreeHash without system spam, and never auto-runs or falsely claims after post-check edits", async () => {
    const repo = makeTempGitRepo();
    // Place check counter file in temp dir outside read-only main repo root (write-scoped OS sandbox).
    const counterDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-check-counter-"));
    tempDirs.push(counterDir);
    const counterFile = path.join(counterDir, ".check-counter");
    const checkCmd = `echo run >> ${JSON.stringify(counterFile)}`;
    await initProject(repo, {
      checks: {
        commands: [{ id: "cnt", name: "Counter Check", command: checkCmd }],
      },
    });
    const task = await createTask(repo, { title: "Passive claim test" });
    await createTaskWorktree(repo, task.id);

    let editAfterCheck = false;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "none" }),
      attach: (_child, options) => ({
        driverId: "headless_cli",
        capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "none" },
        done: (async () => {
          fs.writeFileSync(path.join(options.cwd, "app.ts"), `export const value = ${editAfterCheck ? 3 : 2};\n`, "utf8");
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "c1",
            toolName: "run_command",
            category: "bash",
            summary: checkCmd,
            inputText: JSON.stringify({ CommandLine: checkCmd }),
          });
          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "c1",
            toolName: "run_command",
            category: "bash",
            summary: checkCmd,
            output: "Command exited with code 0.\n",
            exitCode: 0,
            durationMs: 120,
          });
          // Zero-delay post-check edit (no artificial sleep): tests the real TOCTOU window!
          if (editAfterCheck) {
            fs.writeFileSync(path.join(options.cwd, "app.ts"), "export const value = 4;\n", "utf8");
          }
          options.onReplyText("Done.");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const executor = new HubExecutor({
      initialHarnesses: makeHarnesses(),
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });

    // Turn 1: agent edits then verifies checkCmd with zero subsequent edits -> silently claimed (counterFile untouched, no system spam).
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Update value to 2",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    expect(fs.existsSync(counterFile)).toBe(false);
    const state1 = getTask(repo, task.id).state;
    expect(state1.latestChecks?.allPassed).toBe(true);
    expect(state1.latestChecks?.partial).toBeUndefined();
    expect(state1.latestChecks?.results[0]?.reusedFromRun).toBe(true);
    expect(state1.messages.at(-1)?.role).toBe("assistant");

    // Verify handoff.md was refreshed AFTER passive claim (not stale).
    const handoff1 = fs.readFileSync(taskHandoffPath(repo, task.id), "utf8");
    expect(handoff1).toContain("Latest checks: all passed");
    expect(handoff1).not.toContain("Latest checks (stale)");

    // Turn 2: agent runs checkCmd then edits app.ts AFTERWARD -> codeTreeHash changed -> MUST NOT claim AND MUST NOT auto-execute!
    editAfterCheck = true;
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Update value to 4",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    expect(fs.existsSync(counterFile)).toBe(false);
    const inspAfterTurn2 = await inspectTaskWorktree(repo, task.id, { syncIndex: false });
    const detailAfterTurn2 = getTask(repo, task.id, {
      diffStats: inspAfterTurn2.diffStats,
      currentCodeTreeHash: inspAfterTurn2.codeTreeHash,
    });
    expect(detailAfterTurn2.checksStale).toBe(true);

    // Manual runTaskChecks executes fresh on the updated tree.
    const manualSnap = await runTaskChecks(repo, task.id, { postSystemMessage: false });
    expect(manualSnap.allPassed).toBe(true);
    expect(manualSnap.results[0]?.reusedFromRun).toBeUndefined();
    expect(fs.readFileSync(counterFile, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("runTaskChecks honors checks.failFast by short-circuiting subsequent checks after first failure", async () => {
    const repo = makeTempGitRepo();
    const secondMarker = path.join(repo, ".second-ran");
    await initProject(repo, {
      checks: {
        failFast: true,
        commands: [
          { id: "first", name: "First Check", command: "exit 1" },
          { id: "second", name: "Second Check", command: `echo ran > ${JSON.stringify(secondMarker)}` },
        ],
      },
    });
    const task = await createTask(repo, { title: "Fail-fast test" });
    await createTaskWorktree(repo, task.id);

    const snap = await runTaskChecks(repo, task.id);
    expect(snap.allPassed).toBe(false);
    expect(snap.results[0]?.outcome).toBe("failed");
    expect(snap.results[1]?.outcome).toBe("skipped");
    expect(snap.results[1]?.skipReason).toBe("前置检查未通过");
    expect(fs.existsSync(secondMarker)).toBe(false);
  });

  test("pure upstream git pull emits no ready_to_deliver alert, while authored edits finish immediately without autoCheck or autoHeal", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-pull-autocheck-"));
    tempDirs.push(root);
    const origin = path.join(root, "origin.git");
    const upstream = path.join(root, "upstream");
    const repo = path.join(root, "local");
    fs.mkdirSync(origin);
    execFileSync("git", ["-C", origin, "init", "--bare"], { stdio: "ignore" });
    execFileSync("git", ["clone", origin, upstream], { stdio: "ignore" });
    execFileSync("git", ["-C", upstream, "config", "user.email", "test@example.com"], { stdio: "ignore" });
    execFileSync("git", ["-C", upstream, "config", "user.name", "Test"], { stdio: "ignore" });
    fs.writeFileSync(path.join(upstream, "app.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(upstream, "config.js"), "export default { env: 'dev' };\n", "utf8");
    execFileSync("git", ["-C", upstream, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", upstream, "commit", "-m", "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", upstream, "push", "-u", "origin", "HEAD"], { stdio: "ignore" });

    execFileSync("git", ["clone", origin, repo], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"], { stdio: "ignore" });

    // Pre-existing local modification & untracked file preserved across pull.
    fs.writeFileSync(path.join(repo, "config.js"), "export default { env: 'local' };\n", "utf8");
    fs.writeFileSync(path.join(repo, "untracked.zip"), "zip-data", "utf8");

    // Push a new upstream commit.
    fs.writeFileSync(path.join(upstream, "app.ts"), "export const v = 2;\n", "utf8");
    execFileSync("git", ["-C", upstream, "commit", "-am", "upstream update"], { stdio: "ignore" });
    execFileSync("git", ["-C", upstream, "push"], { stdio: "ignore" });
    const upstreamHead = execFileSync("git", ["-C", upstream, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    const checkMarker = path.join(root, "check-ran.log");
    await initProject(repo, {
      worktree: { enabled: false },
      checks: {
        commands: [
          {
            id: "test",
            name: "Tests",
            command: `echo ran >> ${JSON.stringify(checkMarker)} && exit 1`,
          },
        ],
      },
    });
    const task = await createTask(repo, { title: "Pull latest code", worktree: { enabled: false } });

    let mode: "pull" | "edit" = "pull";
    let lastAction: string = "turn";
    const runActions: string[] = [];
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: (ctx) => {
        lastAction = ctx.action;
        return {
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          displayCommand: "mock",
          stdioPipe: false,
        };
      },
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "none" }),
      attach: (_child, options) => {
        const action = lastAction;
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "none" },
          done: (async () => {
            runActions.push(action);
            if (mode === "pull") {
              execFileSync("git", ["-C", options.cwd, "fetch", "origin"], { stdio: "ignore" });
              execFileSync("git", ["-C", options.cwd, "merge", "--ff-only", "@{upstream}"], { stdio: "ignore" });
              options.onReplyText("已拉取最新代码。");
            } else {
              fs.writeFileSync(path.join(options.cwd, "app.ts"), "export const v = 3;\n", "utf8");
              options.onReplyText("已修改 app.ts。");
            }
            return { exitCode: 0 };
          })(),
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const emittedPhases: Array<string | null> = [];
    const attentionKinds: string[] = [];
    const executor = new HubExecutor({
      initialHarnesses: makeHarnesses(),
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => {
        if (ev.type === "pipeline.phase") {
          emittedPhases.push((ev.phase as string | null) ?? null);
        } else if (ev.type === "task.attention") {
          attentionKinds.push(String(ev.kind));
        }
      },
    });

    // Turn 1: pure upstream pull in place -> succeeds, advances HEAD, emits no checks and no ready_to_deliver alert.
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "拉取最新代码",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    const stateAfterPull = getTask(repo, task.id).state;
    expect(stateAfterPull.runs).toHaveLength(1);
    expect(stateAfterPull.runs[0]?.status).toBe("succeeded");
    expect(stateAfterPull.runs[0]?.codeChanged).toBe(true);
    expect(execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(upstreamHead);
    expect(fs.existsSync(checkMarker)).toBe(false);
    expect(runActions).toEqual(["turn"]);
    expect(emittedPhases).not.toContain("checks");
    expect(attentionKinds).not.toContain("ready_to_deliver");
    expect(stateAfterPull.latestChecks).toBeNull();

    // Turn 2: real authored file edit -> emits ready_to_deliver immediately without running post-turn autoCheck or autoHeal.
    mode = "edit";
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "把 v 改成 3",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    expect(fs.existsSync(checkMarker)).toBe(false);
    expect(runActions).toEqual(["turn", "turn"]);
    expect(emittedPhases).not.toContain("checks");
    expect(attentionKinds).toContain("ready_to_deliver");
    expect(getTask(repo, task.id).state.latestChecks).toBeNull();
  });

  test("linked worktree pure fast-forward with unchanged pre-existing dirty files emits no ready_to_deliver alert even after WIP checkpoint", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-wt-pull-autocheck-"));
    tempDirs.push(root);
    const origin = path.join(root, "origin.git");
    const upstream = path.join(root, "upstream");
    const repo = path.join(root, "local");
    fs.mkdirSync(origin);
    execFileSync("git", ["-C", origin, "init", "--bare"], { stdio: "ignore" });
    execFileSync("git", ["clone", origin, upstream], { stdio: "ignore" });
    execFileSync("git", ["-C", upstream, "config", "user.email", "test@example.com"], { stdio: "ignore" });
    execFileSync("git", ["-C", upstream, "config", "user.name", "Test"], { stdio: "ignore" });
    fs.writeFileSync(path.join(upstream, "app.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(upstream, "config.js"), "export default { env: 'dev' };\n", "utf8");
    execFileSync("git", ["-C", upstream, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", upstream, "commit", "-m", "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", upstream, "push", "-u", "origin", "HEAD"], { stdio: "ignore" });
    const defaultBranch = execFileSync("git", ["-C", upstream, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
    }).trim();

    execFileSync("git", ["clone", origin, repo], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"], { stdio: "ignore" });

    // Push a new upstream commit on origin/<defaultBranch>.
    fs.writeFileSync(path.join(upstream, "app.ts"), "export const v = 2;\n", "utf8");
    execFileSync("git", ["-C", upstream, "commit", "-am", "upstream update"], { stdio: "ignore" });
    execFileSync("git", ["-C", upstream, "push"], { stdio: "ignore" });

    const checkMarker = path.join(root, "wt-check-ran.log");
    await initProject(repo, {
      checks: {
        commands: [
          {
            id: "test",
            name: "Tests",
            command: `echo ran >> ${JSON.stringify(checkMarker)} && exit 1`,
          },
        ],
      },
    });
    const task = await createTask(repo, { title: "Worktree pull with dirty files" });
    const wt = await createTaskWorktree(repo, task.id);

    // Seed pre-existing dirty edit inside the linked worktree before the pull turn.
    fs.writeFileSync(path.join(wt.path!, "config.js"), "export default { env: 'local-wt' };\n", "utf8");

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({
        command: "/bin/sh",
        args: ["-c", `git fetch origin && git merge --ff-only origin/${defaultBranch}`],
        displayCommand: `git fetch origin && git merge --ff-only origin/${defaultBranch}`,
        stdioPipe: false,
      }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "none" }),
      attach: (child, options) => ({
        driverId: "headless_cli",
        capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "none" },
        done: new Promise((resolve) => {
          let stderr = "";
          child.stderr?.on("data", (buf: Buffer) => {
            stderr += buf.toString("utf8");
          });
          child.once("close", (code) => {
            if (code === 0) {
              options.onReplyText("已在 Worktree 快进同步上游代码。");
            }
            resolve({ exitCode: code ?? 1, ...(code !== 0 && stderr ? { errorMessage: stderr.trim() } : {}) });
          });
          child.once("error", (err) => {
            resolve({ exitCode: 1, errorMessage: err.message });
          });
        }),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const emittedPhases: Array<string | null> = [];
    const attentionKinds: string[] = [];
    const executor = new HubExecutor({
      initialHarnesses: makeHarnesses(),
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => {
        if (ev.type === "pipeline.phase") {
          emittedPhases.push((ev.phase as string | null) ?? null);
        } else if (ev.type === "task.attention") {
          attentionKinds.push(String(ev.kind));
        }
      },
    });

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "同步上游代码",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    const state = getTask(repo, task.id).state;
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]?.status).toBe("succeeded");
    expect(state.runs[0]?.codeChanged).toBe(true);
    expect(fs.readFileSync(path.join(wt.path!, "app.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(fs.existsSync(checkMarker)).toBe(false);
    expect(emittedPhases).not.toContain("checks");
    expect(attentionKinds).not.toContain("ready_to_deliver");
    expect(state.latestChecks).toBeNull();
  });

  test("rejects HTTP deliver/merge while task is busy and syncs persisted task.mode to auto when draining a queued auto turn", async () => {
    const repo = makeTempGitRepo("mgs-busy-and-mode-");
    await initProject(repo, {
      name: "BusyAndQueuedModeDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    let releaseFirstRun!: () => void;
    let firstRunStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => (firstRunStarted = r));
    const gate = new Promise<void>((r) => (releaseFirstRun = r));
    let runSeq = 0;

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        displayCommand: "mock",
        stdioPipe: false,
      }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "none" }),
      attach: (_child, options) => ({
        driverId: "headless_cli",
        capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "none" },
        done: (async () => {
          const idx = ++runSeq;
          if (idx === 1) {
            firstRunStarted();
            await gate;
            options.onReplyText("Plan drafted.");
          } else {
            fs.writeFileSync(path.join(options.cwd, "app.ts"), "export const value = 99;\n", "utf8");
            options.onReplyText("Auto implemented.");
          }
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const executor = new HubExecutor({
      initialHarnesses: makeHarnesses(),
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const server = await startMangosteenServer({
      root: repo,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    servers.push(server);

    const task = await createTask(repo, { title: "Plan then queue auto", mode: "plan" });
    const wt = await createTaskWorktree(repo, task.id);
    fs.writeFileSync(path.join(wt.path!, "draft.ts"), "export const draft = 1;\n", "utf8");

    await executor.dispatchTaskTurn(repo, task.id, {
      text: "/plan 梳理方案",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await firstStartedPromise;

    // 1. HTTP POST /deliver/merge MUST reject with 409 while the task is actively running!
    const mergeWhileBusy = await fetch(`${server.url}/api/tasks/${task.id}/deliver/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commitMessage: "should reject" }),
    });
    expect(mergeWhileBusy.status).toBe(409);
    expect(fs.existsSync(wt.path!)).toBe(true);

    // 2. Enqueue a Web-style explicit mode: "auto" turn while the plan run is still active.
    const queuedRes = await executor.dispatchTaskTurn(repo, task.id, {
      text: "按方案直接实施",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    expect(queuedRes.kind).toBe("queued");
    expect(getTask(repo, task.id).state.mode).toBe("plan");

    // Release plan run -> drainNextQueuedTurn consumes the queued auto turn and flips persisted task.mode to "auto".
    releaseFirstRun();
    await waitForIdle(executor, repo, task.id);
    const afterDrain = getTask(repo, task.id).state;
    expect(afterDrain.mode).toBe("auto");
    expect(afterDrain.runs).toHaveLength(2);
    expect(afterDrain.runs[1]?.action).toBe("turn");
  });

  test("matchAutoCheckCommands rejects post-check mutating/unknown commands, pushd/popd, and export in && chains", () => {
    const cmds = [
      { id: "tc", name: "Typecheck", command: "bun run typecheck", runOnAutoCheck: true },
      { id: "tf", name: "Fast Tests", command: "bun run test:fast", runOnAutoCheck: true },
    ];
    expect(matchAutoCheckCommands("bun run typecheck && sed -i 's/a/b/' x.ts", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun run typecheck && bun test foo.test.ts", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun run typecheck && node fix.js", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("pushd packages/a && bun run typecheck", "/repo", cmds)).toEqual([]);
    expect(matchAutoCheckCommands("export CI=0 && bun run typecheck", "/repo", cmds)).toEqual([]);
    // Commands running BEFORE a configured check still allow reusing the trailing check
    expect(matchAutoCheckCommands("bun test foo.test.ts && bun run typecheck", "/repo", cmds).map((c) => c.id)).toEqual([
      "tc",
    ]);
  });

  test("buildTieredDiffForPrompt collapses lockfiles and preserves headers + hunk anchors across files fairly", () => {
    const lockSection = `diff --git a/bun.lock b/bun.lock\n--- a/bun.lock\n+++ b/bun.lock\n@@ -1,2 +1,200 @@\n${"+lockline\n".repeat(400)}`;
    const srcA = `diff --git a/src/alpha.ts b/src/alpha.ts\n--- a/src/alpha.ts\n+++ b/src/alpha.ts\n@@ -1,2 +1,50 @@ export function alpha()\n${"+const a = 1;\n".repeat(200)}@@ -200,2 +250,4 @@ export function alphaTail()\n+return true;\n`;
    const srcB = `diff --git a/src/zeta.ts b/src/zeta.ts\n--- a/src/zeta.ts\n+++ b/src/zeta.ts\n@@ -10,2 +10,5 @@ export function zeta()\n+export const z = 42;\n`;
    const testSec = `diff --git a/tests/huge.test.ts b/tests/huge.test.ts\n--- a/tests/huge.test.ts\n+++ b/tests/huge.test.ts\n@@ -1,2 +1,200 @@\n${"+expect(1).toBe(1);\n".repeat(300)}`;
    const combined = [lockSection, srcA, testSec, srcB].join("\n");

    const res = buildTieredDiffForPrompt(combined, 4_000);
    expect(res.truncated).toBe(true);
    expect(res.collapsedLockfilesCount).toBe(1);
    expect(res.text).toContain("collapsed lock/generated file");
    expect(res.text).toContain("diff --git a/src/alpha.ts b/src/alpha.ts");
    expect(res.text).toContain("@@ -200,2 +250,4 @@ export function alphaTail()");
    expect(res.text).toContain("diff --git a/src/zeta.ts b/src/zeta.ts");
    expect(res.text).toContain("export const z = 42;");
    expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(4_200);
  });

  test("buildHarnessCommand delivers codex headless prompt over stdin and bounds argv prompts for headless CLIs", () => {
    const harnesses = makeHarnesses();
    const codexCmd = buildHarnessCommand(
      { harness: "codex", model: "gpt-6.2-sol" },
      { root: "/repo", action: "turn", prompt: "hello codex prompt", harnesses },
    );
    expect(codexCmd.args[codexCmd.args.length - 1]).toBe("-");
    expect(codexCmd.stdinPrompt).toBe("hello codex prompt");

    const hugePrompt = "A".repeat(MAX_ARGV_PROMPT_BYTES + 20_000);
    const ompCmd = buildHarnessCommand(
      { harness: "omp", model: "anthropic/claude-sonnet-4" },
      { root: "/repo", action: "turn", prompt: hugePrompt, harnesses },
    );
    expect(Buffer.byteLength(ompCmd.args[ompCmd.args.length - 1]!, "utf8")).toBeLessThanOrEqual(MAX_ARGV_PROMPT_BYTES);
    expect(clipArgvPromptSafe("short")).toBe("short");
  });

  test("summarizeTraceSteps normalizes repo-relative paths, retains >20 edited files, and records editedFilesCount", () => {
    const events = Array.from({ length: 28 }, (_, i) => ({
      seq: i + 1,
      ts: 1000 + i,
      type: "tool.start" as const,
      turnIndex: 1,
      callId: `w-${i}`,
      toolName: "edit_file",
      category: "write" as const,
      summary: `edit f${i}.ts`,
      filesTouched: [`/tmp/worktree-xyz/src/mod/file-${i}.ts`],
    }));
    const summary = summarizeTraceSteps(events, "/tmp/worktree-xyz");
    expect(summary).toBeDefined();
    expect(summary!.editedFilesCount).toBe(28);
    expect(summary!.editedFiles).toHaveLength(28);
    expect(summary!.editedFiles[0]).toBe("src/mod/file-0.ts");
  });

  test("resolveModelSpec recognizes gemini-4-carbon builtin pricing and diagnostics reports legacy project.json fields", async () => {
    const spec = resolveModelSpec("agy", "gemini-4-carbon");
    expect(spec.source).toBe("builtin");
    expect(spec.input).toBeGreaterThan(0);
    expect(spec.contextWindow).toBe(1_000_000);

    const repo = makeTempGitRepo("mgs-legacy-diag-");
    await initProject(repo, { name: "LegacyDiag" });
    const projPath = path.join(repo, ".mangosteen", "project.json");
    const raw = JSON.parse(fs.readFileSync(projPath, "utf8")) as Record<string, unknown>;
    raw.routing = { defaultHarness: "codex" };
    raw.automation = { ...(raw.automation as Record<string, unknown>), autoReview: true };
    fs.writeFileSync(projPath, JSON.stringify(raw, null, 2), "utf8");

    const bundle = await collectDiagnostics({ root: repo, harnesses: [] });
    const projEntry = bundle.hub.projects.find((p) => p.id === "cli-root");
    expect(projEntry?.legacyConfigFields).toEqual(["routing", "automation", "automation.autoReview"]);
  });

  test("buildTieredDiffForPrompt enforces maxBytes on a 2,000-hunk file without starving a small second file", () => {
    const bigHunks = Array.from({ length: 2_000 }, (_, i) => [
      `@@ -${i * 10 + 1},2 +${i * 10 + 1},2 @@ function f${i}()`,
      `-const old${i} = ${i};`,
      `+const next${i} = ${i + 1};`,
    ].join("\n")).join("\n");
    const bigFile = [
      "diff --git a/src/giant.ts b/src/giant.ts",
      "--- a/src/giant.ts",
      "+++ b/src/giant.ts",
      bigHunks,
    ].join("\n");
    const smallFile = [
      "diff --git a/src/small.ts b/src/small.ts",
      "--- a/src/small.ts",
      "+++ b/src/small.ts",
      "@@ -1,2 +1,3 @@",
      " export const ok = true;",
      "+export const preservedSmallChange = 'must-not-be-starved';",
    ].join("\n");

    const res = buildTieredDiffForPrompt(`${bigFile}\n${smallFile}`, 52_000);
    expect(res.truncated).toBe(true);
    expect(res.omittedFilesCount).toBe(0);
    expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(52_000);
    expect(res.text).toContain("diff --git a/src/giant.ts b/src/giant.ts");
    expect(res.text).toContain("more hunk(s) omitted");
    expect(res.text).toContain("diff --git a/src/small.ts b/src/small.ts");
    expect(res.text).toContain("preservedSmallChange");
  });

  test("buildReviewPromptWithMetrics guides reviewer to run git diff <baselineHead> -- <path> when compacted", async () => {
    const hugeLines = Array.from({ length: 2_000 }, (_, i) => `+export const line_${i} = "${"x".repeat(40)}";`).join("\n");
    const diffText = [
      "diff --git a/src/big.ts b/src/big.ts",
      "--- a/src/big.ts",
      "+++ b/src/big.ts",
      "@@ -1,1 +1,2001 @@",
      hugeLines,
    ].join("\n");
    const baselineHead = "0123456789abcdef0123456789abcdef01234567";
    const repo = makeTempGitRepo("mgs-rev-hint-");
    await initProject(repo, { name: "ReviewHint" });
    const created = await createTask(repo, { title: "Review baseline hint" });
    const built = buildReviewPromptWithMetrics({
      projectRoot: repo,
      task: created,
      codeRoot: "/tmp/wt",
      changedFiles: ["src/big.ts"],
      diffText,
      baselineHead,
      codeTreeHash: null,
    });
    expect(built.prompt).toContain(`git diff ${baselineHead} -- <path>`);
  });

  test("buildTieredDiffForPrompt enforces maxBytes on a diff containing ONLY 500 collapsed .snap files", () => {
    const snapDiff = Array.from({ length: 500 }, (_, i) => [
      `diff --git a/__snapshots__/case_${String(i).padStart(4, "0")}.snap b/__snapshots__/case_${String(i).padStart(4, "0")}.snap`,
      `--- a/__snapshots__/case_${String(i).padStart(4, "0")}.snap`,
      `+++ b/__snapshots__/case_${String(i).padStart(4, "0")}.snap`,
      "@@ -1,2 +1,2 @@",
      `-old snapshot ${i}`,
      `+new snapshot ${i}`,
    ].join("\n")).join("\n");

    const res = buildTieredDiffForPrompt(snapDiff, 52_000);
    expect(res.truncated).toBe(true);
    expect(res.collapsedLockfilesCount).toBe(500);
    expect(res.omittedFilesCount).toBeGreaterThan(0);
    expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(52_000);
  });

  test("buildTurnPromptWithMetrics sends language update on empty-context native_resume when outputLanguage changes", async () => {
    const repo = makeTempGitRepo("mgs-lang-resume-");
    await initProject(repo, { name: "LangResume" });
    const created = await createTask(repo, { title: "Native resume language switch" });
    const baseCursor = {
      harness: "codex",
      model: "gpt-6.2-sol",
      sessionId: "sess-lang",
      lastSyncedAt: Date.now(),
      lastDispatchId: "run-1",
      healthy: true,
      lastSyncedMode: "auto" as const,
      lastSyncedPlanHash: null,
      lastSyncedCodeTreeHash: null,
      lastSyncedOutputLanguage: "zh-CN" as const,
    };

    // Unchanged language with empty context keeps clean zero-boilerplate bare user message
    const sameLang = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: created,
      userText: "continue please",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: baseCursor,
      outputLanguage: "zh-CN",
    });
    expect(sameLang.prompt).toBe("continue please");

    // Changed outputLanguage (zh-CN -> en) emits [Language Updated] even with zero extra context
    const switchedLang = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: created,
      userText: "continue please",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: baseCursor,
      outputLanguage: "en",
    });
    expect(switchedLang.prompt).toContain("[Language Updated]");
    expect(switchedLang.prompt).toContain("Respond in English.");
    expect(switchedLang.prompt).toContain("continue please");

    // Pre-upgrade legacy cursor missing `lastSyncedOutputLanguage` must sync language on first resume
    const legacyCursor = { ...baseCursor };
    delete (legacyCursor as { lastSyncedOutputLanguage?: string }).lastSyncedOutputLanguage;
    const legacyResumed = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: created,
      userText: "continue please",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: legacyCursor,
      outputLanguage: "en",
    });
    expect(legacyResumed.prompt).toContain("[Language]");
    expect(legacyResumed.prompt).toContain("Respond in English.");
    expect(legacyResumed.prompt).toContain("continue please");
  });

  test("re-review prompt uses incremental diff, respects waived findings, and excludes batch fix prompts from recent_requests", async () => {
    const repo = makeTempGitRepo("mgs-rereview-conv-");
    await initProject(repo, { name: "ReviewConvergence" });
    const created = await createTask(repo, {
      title: "Add safe archive toggle",
      initialPrompt: "转入项目后默认关闭原会话",
    });
    await appendTaskMessage(repo, created.id, {
      role: "user",
      text: "非目标：本地工作台不需要分布式两阶段提交，失败提示手动关闭即可",
    });

    const report = {
      id: "rev-round-1",
      reviewerHarness: "codex",
      reviewerModel: "gpt-6.2-sol",
      verdict: "concern" as const,
      summary: "两项问题待确认",
      markdown: "审查意见正文",
      findings: [
        {
          id: "F-1",
          severity: "high" as const,
          title: "排队指令在归档时被清空",
          files: ["src/core/task_engine.ts"],
        },
        {
          id: "F-2",
          severity: "medium" as const,
          title: "双标签页同时写入会互相覆盖",
          files: ["src/web/stores/uiStore.ts"],
        },
      ],
      reviewedCodeTreeHash: "hash-1",
      reviewedCommit: "abcdef1234567890abcdef1234567890abcdef12",
      reviewedAt: Date.now(),
    };
    await recordTaskReview(repo, created.id, report);
    const { message: reviewMsg } = await appendTaskMessage(repo, created.id, {
      role: "reviewer",
      text: report.markdown,
      reviewReport: report,
    });
    // Waive F-2 and verify persistence across both reviewer message and latestReview
    await updateReviewFindingDisposition(repo, created.id, {
      messageId: reviewMsg.id,
      findingId: "F-2",
      findingIndex: 1,
      disposition: "waived",
      reason: "单机低概率边界，接受风险",
    });
    // Simulate clicking "Fix F-1" batch prompt (should be filtered out of recent_requests on re-review)
    await appendTaskMessage(repo, created.id, {
      role: "user",
      text: formatReviewFixPrompt([report.findings[0]!]),
    });

    const reloaded = readTaskState(repo, created.id);
    expect(reloaded.latestReview?.findings?.[1]?.disposition).toBe("waived");
    expect(reloaded.messages.find((m) => m.id === reviewMsg.id)?.reviewReport?.findings?.[1]?.disposition).toBe("waived");

    const built = buildReviewPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: reloaded,
      diffText: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      changedFiles: ["src/a.ts"],
      baselineHead: "0000000000000000000000000000000000000000",
      codeTreeHash: "hash-2",
      incrementalDiffText: "diff --git a/src/core/task_engine.ts b/src/core/task_engine.ts\n--- a/src/core/task_engine.ts\n+++ b/src/core/task_engine.ts\n@@ -1 +1 @@\n-a\n+b\n",
      incrementalFiles: ["src/core/task_engine.ts"],
      previousReviewedCommit: report.reviewedCommit,
    });

    expect(built.prompt).toContain("Re-review Round #2");
    expect(built.prompt).toContain("Re-review convergence rule");
    expect(built.prompt).toContain("Severity & verdict calibration");
    expect(built.prompt).toContain("### Previous Open Findings to Recheck");
    expect(built.prompt).toContain("[high] [F-1] 排队指令在归档时被清空");
    expect(built.prompt).toContain("### Explicitly Waived Findings (Accepted Risk — Do NOT Re-raise)");
    expect(built.prompt).toContain("[medium] [F-2] 双标签页同时写入会互相覆盖 — 单机低概率边界，接受风险");
    expect(built.prompt).toContain("### Incremental Diff Since Last Review (since `abcdef123`)");
    expect(built.prompt).toContain("### Cumulative Worktree Diff (Background Context)");
    // Genuine user clarification is preserved, while auto-generated review-fix prompt is excluded from recent_requests
    expect(built.prompt).toContain("非目标：本地工作台不需要分布式两阶段提交");
    expect(built.prompt).not.toContain("请修复审查中指出的问题 [F-1]");

    // #4: mismatched messageId/reviewId is rejected, while findingId-only updates BOTH message card and latestReview.
    await expect(
      updateReviewFindingDisposition(repo, created.id, {
        messageId: reviewMsg.id,
        reviewId: "rev-other",
        findingId: "F-2",
        disposition: "open",
      }),
    ).rejects.toThrow(/指向不同的审查报告/);
    await updateReviewFindingDisposition(repo, created.id, {
      findingId: "F-2",
      disposition: "open",
    });
    const afterRestore = readTaskState(repo, created.id);
    expect(afterRestore.latestReview?.findings?.[1]?.disposition).toBeUndefined();
    expect(afterRestore.messages.find((m) => m.id === reviewMsg.id)?.reviewReport?.findings?.[1]?.disposition).toBeUndefined();

    // #6 & #8: a newer open finding overrides an earlier waiver of the same key, and incrementalDiffTruncated emits guidance.
    await updateReviewFindingDisposition(repo, created.id, {
      messageId: reviewMsg.id,
      findingId: "F-2",
      disposition: "waived",
    });
    const round2Report = {
      ...report,
      id: "rev-round-2",
      findings: [
        {
          id: "F-2",
          severity: "medium" as const,
          title: "双标签页同时写入会互相覆盖",
          files: ["src/web/stores/uiStore.ts"],
        },
      ],
    };
    await recordTaskReview(repo, created.id, round2Report);
    await appendTaskMessage(repo, created.id, {
      role: "reviewer",
      text: "Round 2",
      reviewReport: round2Report,
    });
    const builtRound3 = buildReviewPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: readTaskState(repo, created.id),
      diffText: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      changedFiles: ["src/a.ts"],
      baselineHead: "0000000000000000000000000000000000000000",
      codeTreeHash: "hash-3",
      incrementalDiffText: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n",
      incrementalFiles: ["src/a.ts"],
      incrementalDiffTruncated: true,
      previousReviewedCommit: report.reviewedCommit,
    });
    expect(builtRound3.prompt).toContain("### Previous Open Findings to Recheck");
    expect(builtRound3.prompt).toContain("[F-2] 双标签页同时写入会互相覆盖");
    expect(builtRound3.prompt).not.toContain("### Explicitly Waived Findings");
    expect(builtRound3.prompt).toContain(`git diff ${report.reviewedCommit} -- <path>`);
    expect(builtRound3.truncatedSections).toContain("incremental_diff");
  });

  test("dirty review omits reviewedCommit and upstream merge falls back to cumulative task-scoped diff", async () => {
    const repo = makeTempGitRepo("mgs-inc-diff-guards-");
    await initProject(repo, { name: "IncDiffGuards" });
    const created = await createTask(repo, { title: "Guard incremental review diff" });
    const wt = await createTaskWorktree(repo, created.id);
    const wtPath = wt.path!;

    const reviewPrompts: string[] = [];
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-review", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false }),
      attach: (_child, options) => {
        reviewPrompts.push(options.prompt);
        const reply = [
          "审查发现一项问题。",
          "```mangosteen-review",
          JSON.stringify({
            verdict: "concern",
            summary: "1 finding",
            findings: [{ id: "F-1", severity: "medium", title: "Need check" }],
          }),
          "```",
        ].join("\n");
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false },
          done: (async () => {
            options.onReplyText(reply);
            return { exitCode: 0 };
          })(),
          cancel: () => {},
          steer: async () => ({ accepted: false, mode: "none" as const }),
          flush: () => {},
          readReplyTail: () => reply,
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const waitIdle = async () => {
      const deadline = Date.now() + 5_000;
      while (executor.isTaskBusy(repo, created.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    // #1: Uncommitted dirty edit during review -> reviewedCommit must be omitted so re-review falls back cleanly.
    fs.writeFileSync(path.join(wtPath, "dirty.ts"), "export const dirty = 1;\n", "utf8");
    await executor.dispatchTaskTurn(repo, created.id, {
      text: "/review",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitIdle();
    expect(readTaskState(repo, created.id).latestReview?.reviewedCommit).toBeUndefined();

    // Commit task edit cleanly -> review records exact reviewedCommit.
    await commitTaskWipCheckpoint(repo, created.id, "turn");
    await executor.dispatchTaskTurn(repo, created.id, {
      text: "/review",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitIdle();
    expect(readTaskState(repo, created.id).latestReview?.reviewedCommit).toBeTruthy();

    // Normal task follow-up commit -> re-review includes Incremental Diff Since Last Review.
    fs.writeFileSync(path.join(wtPath, "dirty.ts"), "export const dirty = 2;\n", "utf8");
    await commitTaskWipCheckpoint(repo, created.id, "turn");
    await executor.dispatchTaskTurn(repo, created.id, {
      text: "/review",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitIdle();
    expect(reviewPrompts.at(-1)).toContain("### Incremental Diff Since Last Review");
    expect(reviewPrompts.at(-1)).toContain("dirty.ts");

    // #3: Advance main with an upstream-only commit and merge main into the worktree ->
    // re-review must NOT emit an incremental diff containing upstream-only files.
    fs.writeFileSync(path.join(repo, "upstream_only.ts"), "export const upstreamOnly = true;\n", "utf8");
    execFileSync("git", ["add", "upstream_only.ts"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "upstream change"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["merge", "--no-edit", "main"], { cwd: wtPath, stdio: "ignore" });
    await executor.dispatchTaskTurn(repo, created.id, {
      text: "/review",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitIdle();
    expect(reviewPrompts.at(-1)).not.toContain("### Incremental Diff Since Last Review");
    expect(reviewPrompts.at(-1)).not.toContain("upstream_only.ts");
  });
});
