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
  getTask,
  getTaskDiff,
  initProject,
  mergeTaskToMain,
  recordTaskDelivery,
  recordTaskReview,
  runTaskChecks,
  taskHandoffPath,
} from "../../src/core/engine.ts";
import { buildLivingHandoffMarkdown, recencyWeightedAllocations } from "../../src/hub/context_brief.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { AgentVerifiedCheckTracker, matchAutoCheckCommands } from "../../src/hub/executor/check_reuse.ts";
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
import { isBackgroundWaitCommentary } from "../../src/core/reply_segments.ts";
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

describe("AGY CLI flags & stream adapter hardening (P1/P2)", () => {
  test("buildHarnessCommand omits conflicting --mode plan when --disable-slash-commands is active and logs conversation/effort", () => {
    const harnesses = makeHarnesses();
    const summarizeCmd = buildHarnessCommand(
      { harness: "agy", model: "gemini-4-neon", reasoningEffort: "low" },
      { root: "/tmp/repo", action: "summarize", prompt: "summarize", harnesses },
    );
    expect(summarizeCmd.args).toContain("--disable-slash-commands");
    expect(summarizeCmd.args).not.toContain("--mode");
    expect(summarizeCmd.args).not.toContain("--dangerously-skip-permissions");
    expect(summarizeCmd.args).toContain("gemini-4-neon-low");
    expect(summarizeCmd.args).not.toContain("--effort");
    expect(summarizeCmd.displayCommand).toContain("effort=low");

    const resumedCmd = buildHarnessCommand(
      { harness: "agy", model: "gemini-4-neon", reasoningEffort: "high" },
      {
        root: "/tmp/repo",
        action: "turn",
        prompt: "next",
        nativeSessionId: "conv-123",
        harnesses,
      },
    );
    expect(resumedCmd.args).toContain("--conversation");
    expect(resumedCmd.args).toContain("gemini-4-neon-high");
    expect(resumedCmd.args).not.toContain("--effort");
    expect(resumedCmd.displayCommand).toContain("--conversation conv-123");
    expect(resumedCmd.displayCommand).toContain("effort=high");

    // Explicit effort-suffixed model IDs (even without catalog metadata) must also omit --effort
    // and report the suffix as the effective effort rather than a conflicting requested depth.
    expect(
      resolveTargetVariant({ harness: "agy", model: "gemini-4-hydrogen-low", reasoningEffort: "high" }, []),
    ).toEqual({ harness: "agy", model: "gemini-4-hydrogen-low", reasoningEffort: "low" });
    expect(resolveAgyVariant("gemini-4-hydrogen-low", "high", undefined)).toEqual({
      model: "gemini-4-hydrogen-low",
      reasoningEffort: "low",
      passEffortFlag: false,
    });

    const explicitVariantCmd = buildHarnessCommand(
      { harness: "agy", model: "gemini-4-hydrogen-low", reasoningEffort: "high" },
      { root: "/tmp/repo", action: "turn", prompt: "pull", harnesses: [] },
    );
    expect(explicitVariantCmd.args).toContain("gemini-4-hydrogen-low");
    expect(explicitVariantCmd.args).not.toContain("--effort");
    expect(explicitVariantCmd.displayCommand).toContain("model=gemini-4-hydrogen-low, effort=low");
    expect(explicitVariantCmd.displayCommand).not.toContain("effort=high");

    const unsuffixedModelCmd = buildHarnessCommand(
      { harness: "agy", model: "gemini-5-custom", reasoningEffort: "high" },
      { root: "/tmp/repo", action: "turn", prompt: "pull", harnesses: [] },
    );
    expect(unsuffixedModelCmd.args).toContain("gemini-5-custom");
    expect(unsuffixedModelCmd.args).toContain("--effort");
    expect(unsuffixedModelCmd.args).toContain("high");
    expect(unsuffixedModelCmd.displayCommand).toContain("model=gemini-5-custom, effort=high");
  });

  test("AgyStreamAdapter parses run_command exit codes and omits cumulative duration on resumed sessions", () => {
    const adapter = createHarnessStreamAdapter("agy", "gemini-4-neon", true, { isResumed: true });
    adapter.feedLine(JSON.stringify({ event: "init", conversation_id: "c1", init: { model: "gemini-4-neon-high" } }));
    adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { parameters: { CommandLine: "bun run typecheck" } },
        },
      }),
    );
    const failedTool = adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { output: "Duration: 4s\nCommand exited with code 2.\n\nerror TS2304" },
        },
      }),
    );
    const endEv = failedTool.events.find((e) => e.type === "tool.end");
    expect(endEv?.type).toBe("tool.end");
    if (endEv?.type === "tool.end") {
      expect(endEv.exitCode).toBe(2);
      expect(endEv.isError).toBe(true);
    }

    adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: {
            parameters: { CommandLine: "bun run typecheck" },
            output: "Command exited with code 0.\n\n$ tsc --noEmit\n",
          },
        },
      }),
    );

    const res = adapter.feedLine(
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", duration_seconds: 13829.1, response: "ok" },
      }),
    );
    expect(res.displayText).not.toContain("13829.1");
  });
});

describe("Platform autoCheck: prompt contract, codeTreeHash-verified reuse, failFast, and handoff sync", () => {
  test("buildTurnPromptWithMetrics injects Platform Auto-Check split contract when enabled", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, {
      automation: { autoCheck: true, autoHeal: true },
      checks: {
        commands: [
          { id: "tc", name: "Typecheck", command: "bun run typecheck", runOnAutoCheck: true },
          { id: "e2e", name: "E2E", command: "bun run test:browser", runOnAutoCheck: false },
        ],
      },
    });
    const task = await createTask(repo, { title: "Feature" });
    const state = getTask(repo, task.id).state;

    const withAutoCheck = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: state,
      userText: "Implement X",
      mode: "auto",
      handoffMode: "first_run",
      automation: { autoCheck: true, autoHeal: true },
      checks: {
        commands: [
          { id: "tc", name: "Typecheck", command: "bun run typecheck", runOnAutoCheck: true },
          { id: "e2e", name: "E2E", command: "bun run test:browser", runOnAutoCheck: false },
        ],
      },
    });
    expect(withAutoCheck.prompt).toContain("Platform Auto-Check is enabled");
    expect(withAutoCheck.prompt).toContain("`bun run typecheck`");
    expect(withAutoCheck.prompt).not.toContain("`bun run test:browser`");

    const withoutAutoCheck = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task: state,
      userText: "Implement X",
      mode: "auto",
      handoffMode: "first_run",
      automation: { autoCheck: false, autoHeal: false },
      checks: {
        commands: [{ id: "tc", name: "Typecheck", command: "bun run typecheck", runOnAutoCheck: true }],
      },
    });
    expect(withoutAutoCheck.prompt).not.toContain("Platform Auto-Check is enabled");
    expect(withoutAutoCheck.prompt).toContain("run relevant checks/tests");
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

  test("autoCheck reuses exact command verified on final codeTreeHash and refreshes handoff.md, but re-runs when edited afterward", async () => {
    const repo = makeTempGitRepo();
    const counterFile = path.join(repo, ".check-counter");
    const checkCmd = `echo run >> ${JSON.stringify(counterFile)}`;
    await initProject(repo, {
      automation: { autoCheck: true, autoHeal: false },
      checks: {
        commands: [{ id: "cnt", name: "Counter Check", command: checkCmd, runOnAutoCheck: true }],
      },
    });
    const task = await createTask(repo, { title: "Reuse test" });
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

    // Turn 1: agent edits then verifies checkCmd with zero subsequent edits -> autoCheck MUST reuse (counterFile untouched!).
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Update value to 2",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    expect(fs.existsSync(counterFile)).toBe(false);
    const state1 = getTask(repo, task.id).state;
    expect(state1.latestChecks?.allPassed).toBe(true);
    expect(state1.latestChecks?.results[0]?.reusedFromRun).toBe(true);
    const sysMsg1 = state1.messages.at(-1);
    expect(sysMsg1?.role).toBe("system");
    expect(sysMsg1?.text).toContain("复用本轮验证");

    // Verify handoff.md was refreshed AFTER autoCheck (not stale, includes latest check message).
    const handoff1 = fs.readFileSync(taskHandoffPath(repo, task.id), "utf8");
    expect(handoff1).toContain("Latest checks: all passed");
    expect(handoff1).not.toContain("Latest checks (stale)");

    // Turn 2: agent runs checkCmd then edits app.ts AFTERWARD -> codeTreeHash changed -> autoCheck MUST NOT reuse and MUST execute!
    editAfterCheck = true;
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "Update value to 4",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    expect(fs.existsSync(counterFile)).toBe(true);
    expect(fs.readFileSync(counterFile, "utf8").trim().split("\n")).toHaveLength(1);
    const state2 = getTask(repo, task.id).state;
    expect(state2.latestChecks?.results[0]?.reusedFromRun).toBeUndefined();
  });

  test("runTaskChecks honors checks.failFast by short-circuiting subsequent checks after first failure", async () => {
    const repo = makeTempGitRepo();
    const secondMarker = path.join(repo, ".second-ran");
    await initProject(repo, {
      automation: { autoCheck: false, autoHeal: false },
      checks: {
        failFast: true,
        commands: [
          { id: "first", name: "First Check", command: "exit 1", runOnAutoCheck: true },
          { id: "second", name: "Second Check", command: `echo ran > ${JSON.stringify(secondMarker)}`, runOnAutoCheck: true },
        ],
      },
    });
    const task = await createTask(repo, { title: "Fail-fast test" });
    await createTaskWorktree(repo, task.id);

    const snap = await runTaskChecks(repo, task.id, { onlyAutoCheck: true });
    expect(snap.allPassed).toBe(false);
    expect(snap.results[0]?.outcome).toBe("failed");
    expect(snap.results[1]?.outcome).toBe("skipped");
    expect(snap.results[1]?.skipReason).toBe("前置检查未通过");
    expect(fs.existsSync(secondMarker)).toBe(false);
  });

  test("pure upstream git pull skips autoCheck and autoHeal, while authored edits still trigger autoCheck", async () => {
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
      automation: { autoCheck: true, autoHeal: true },
      worktree: { enabled: false },
      checks: {
        commands: [
          {
            id: "test",
            name: "Tests",
            command: `echo ran >> ${JSON.stringify(checkMarker)} && exit 1`,
            runOnAutoCheck: true,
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
            if (action === "turn") {
              if (mode === "pull") {
                execFileSync("git", ["-C", options.cwd, "fetch", "origin"], { stdio: "ignore" });
                execFileSync("git", ["-C", options.cwd, "merge", "--ff-only", "@{upstream}"], { stdio: "ignore" });
                options.onReplyText("已拉取最新代码。");
              } else {
                fs.writeFileSync(path.join(options.cwd, "app.ts"), "export const v = 3;\n", "utf8");
                options.onReplyText("已修改 app.ts。");
              }
            } else {
              options.onReplyText("Heal attempted.");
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
    const executor = new HubExecutor({
      initialHarnesses: makeHarnesses(),
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => {
        if (ev.type === "pipeline.phase") {
          emittedPhases.push((ev.phase as string | null) ?? null);
        }
      },
    });

    // Turn 1: pure upstream pull in place -> MUST succeed, advance HEAD, and NOT run autoCheck or autoHeal.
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
    expect(stateAfterPull.latestChecks).toBeNull();

    // Turn 2: real authored file edit -> MUST run autoCheck (and autoHeal on failure).
    mode = "edit";
    await executor.dispatchTaskTurn(repo, task.id, {
      text: "把 v 改成 3",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForIdle(executor, repo, task.id);

    expect(fs.existsSync(checkMarker)).toBe(true);
    expect(getTask(repo, task.id).state.latestChecks?.allPassed).toBe(false);
    expect(emittedPhases).toContain("checks");
  });

  test("linked worktree pure fast-forward with unchanged pre-existing dirty files skips autoCheck even after WIP checkpoint", async () => {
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
      automation: { autoCheck: true, autoHeal: true },
      checks: {
        commands: [
          {
            id: "test",
            name: "Tests",
            command: `echo ran >> ${JSON.stringify(checkMarker)} && exit 1`,
            runOnAutoCheck: true,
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
          execFileSync("git", ["-C", options.cwd, "fetch", "origin"], { stdio: "ignore" });
          execFileSync("git", ["-C", options.cwd, "merge", "--ff-only", `origin/${defaultBranch}`], {
            stdio: "ignore",
          });
          options.onReplyText("已在 Worktree 快进同步上游代码。");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const emittedPhases: Array<string | null> = [];
    const executor = new HubExecutor({
      initialHarnesses: makeHarnesses(),
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => {
        if (ev.type === "pipeline.phase") {
          emittedPhases.push((ev.phase as string | null) ?? null);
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

  test("buildHarnessCommand delivers codex headless prompt over stdin and bounds argv prompts for agy", () => {
    const harnesses = makeHarnesses();
    const codexCmd = buildHarnessCommand(
      { harness: "codex", model: "gpt-6.2-sol" },
      { root: "/repo", action: "turn", prompt: "hello codex prompt", harnesses },
    );
    expect(codexCmd.args[codexCmd.args.length - 1]).toBe("-");
    expect(codexCmd.stdinPrompt).toBe("hello codex prompt");

    const hugePrompt = "A".repeat(MAX_ARGV_PROMPT_BYTES + 20_000);
    const agyCmd = buildHarnessCommand(
      { harness: "agy", model: "gemini-4-carbon" },
      { root: "/repo", action: "turn", prompt: hugePrompt, harnesses },
    );
    const pIdx = agyCmd.args.indexOf("-p");
    expect(pIdx).toBeGreaterThanOrEqual(0);
    expect(Buffer.byteLength(agyCmd.args[pIdx + 1]!, "utf8")).toBeLessThanOrEqual(MAX_ARGV_PROMPT_BYTES);
    expect(clipArgvPromptSafe("short")).toBe("short");
  });

  test("AgyStreamAdapter filters single-paragraph background-wait commentary (>220 chars) while preserving final reply", () => {
    const adapter = createHarnessStreamAdapter("agy", "gemini-4-carbon", true);
    adapter.feedLine(JSON.stringify({ event: "init", conversation_id: "conv-bg", init: { model: "gemini-4-carbon" } }));
    adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          step_type: "tool",
          state: "DONE",
          tool_name: "run_command",
          tool_info: { parameters: { CommandLine: "bun run test:fast" }, output: "Running in background..." },
        },
      }),
    );
    const waitText =
      "The full test suite (`bun run test:fast` and `bun run typecheck`) is now running in the background as an asynchronous task. I will pause here and wait for the completion notification before reporting the final verification summary to you.";
    expect(waitText.length).toBeGreaterThan(220);
    adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 2, step_type: "agent_response", state: "DONE", text: waitText },
      }),
    );
    adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 3,
          step_type: "system_message",
          state: "DONE",
          content: "[Message] sender=task-1 background task finished with code 0",
        },
      }),
    );
    adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 4, step_type: "agent_response", state: "DONE", text: "已完成所有修复，全部测试通过。" },
      }),
    );
    const res = adapter.feedLine(JSON.stringify({ event: "result", result: { status: "OK" } }));
    expect(res.authoritativeReplyText).toBe("已完成所有修复，全部测试通过。");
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
    expect(projEntry?.legacyConfigFields).toEqual(["routing", "automation.autoReview"]);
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

  test("isBackgroundWaitCommentary and AgyStreamAdapter preserve 221-600 char substantive prose before background system_message", () => {
    const substantiveZh =
      "本次排查已经定位到根因并完成修复：首先，附着分支在压缩交付历史时原先未区分人工合并提交与平台自动同步合并，导致人工合并提交的身份、说明与签名被重写，现已限定仅对明确带有平台同步前缀的合并历史执行压缩；其次，旧版检查点未持久化历史交付基线，在阶段提交推进基线后直接回退会产生反向改动，现已按分支模式解析基线并在无法确认时安全阻止代码回退；此外，源码预览接口已对符号链接解析后的真实路径补齐目录校验，并统一采用与 Diff 一致的交付快照读取逻辑。";
    expect(substantiveZh.length).toBeGreaterThan(220);
    expect(substantiveZh.length).toBeLessThan(600);
    expect(isBackgroundWaitCommentary(substantiveZh)).toBe(false);

    const substantiveEn =
      "I traced the regression to workspace_backend.ts where Feishu local delivery only checked isTaskBusy once before pushing, allowing a concurrent web turn to enter the worktree while cleanup ran. Switching local delivery actions to acquire HubExecutor.withExclusiveTaskLock eliminates the race across commit, push, and worktree release.";
    expect(substantiveEn.length).toBeGreaterThan(220);
    expect(substantiveEn.length).toBeLessThan(600);
    expect(isBackgroundWaitCommentary(substantiveEn)).toBe(false);

    const explicitWaitZh =
      "全量回归测试与浏览器端到端检查目前正在后台运行中，我会先在这里暂停等待后台任务完成通知与回执，收到最终结果后再为你汇总本次变更的完整验证结论与后续建议。".repeat(3);
    expect(explicitWaitZh.length).toBeGreaterThan(220);
    expect(isBackgroundWaitCommentary(explicitWaitZh)).toBe(true);

    // End-to-end AgyStreamAdapter check: substantive 221-600 char segment before system_message MUST NOT be dropped!
    const adapter = createHarnessStreamAdapter("agy", "gemini-4-carbon", true);
    adapter.feedLine(JSON.stringify({ event: "init", conversation_id: "conv-keep", init: { model: "gemini-4-carbon" } }));
    adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          step_type: "tool",
          state: "DONE",
          tool_name: "run_command",
          tool_info: { parameters: { CommandLine: "bun run typecheck" }, output: "Running in background..." },
        },
      }),
    );
    adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 2, step_type: "agent_response", state: "DONE", text: substantiveZh },
      }),
    );
    adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 3,
          step_type: "system_message",
          state: "DONE",
          content: "[Message] sender=task-2 background task finished with code 0",
        },
      }),
    );
    adapter.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 4, step_type: "agent_response", state: "DONE", text: "补充确认：typecheck 已 0 错误通过。" },
      }),
    );
    const res = adapter.feedLine(JSON.stringify({ event: "result", result: { status: "OK" } }));
    expect(res.authoritativeReplyText).toContain("本次排查已经定位到根因并完成修复");
    expect(res.authoritativeReplyText).toContain("补充确认：typecheck 已 0 错误通过。");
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
});
