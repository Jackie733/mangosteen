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
import { buildHarnessCommand } from "../../src/hub/harness_cmd.ts";
import { resolveAgyVariant, resolveTargetVariant } from "../../src/hub/routing.ts";
import {
  buildDeliverySummaryPromptWithMetrics,
  buildTurnPromptWithMetrics,
} from "../../src/hub/prompt.ts";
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
    expect(built.prompt).toContain("middle diff hunks were omitted");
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
});
