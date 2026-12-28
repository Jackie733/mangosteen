import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  clearTaskProviderSessions,
  createTask,
  createTaskWorktree,
  getTask,
  initProject,
  rewindTaskToMessage,
  saveTaskPlan,
  taskHandoffPath,
} from "../../src/core/engine.ts";
import type { AgentRunRecord, HarnessId, TaskMessage } from "../../src/core/types.ts";
import {
  buildDeterministicCompaction,
  buildLivingHandoffMarkdown,
  computePlanHash,
  extractPlanOutline,
  LIVING_HANDOFF_CAP_BYTES,
  LIVING_HANDOFF_MAX_BYTES,
  maxMinFairAllocations,
  PLAN_INLINE_MAX_CHARS,
  PLAN_INLINE_MAX_LINES,
  shouldInlinePlan,
} from "../../src/hub/context_brief.ts";
import { MAX_HANDOFF_BYTES } from "../../src/core/types.ts";
import { readBoundedText } from "../../src/core/fs.ts";
import { validateMarkdownContent } from "../../src/core/validate.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { DriverAttachOptions, HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { upsertProjectMcpServer, deleteProjectMcpServer } from "../../src/hub/mcp_config.ts";
import {
  buildDeliverySummaryPromptWithMetrics,
  buildReviewPromptWithMetrics,
  buildTurnPrompt,
  buildTurnPromptWithMetrics,
  promptBudgetBytes,
  WORKTREE_DIFF_INLINE_MAX_BYTES,
} from "../../src/hub/prompt.ts";
import { clearModelCooldown, recordModelRunOutcome } from "../../src/hub/telemetry.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { computeLatestContextUsage } from "../../src/web/lib/runUsage.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-m0-ctx-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "foo.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

function makeHarnessCatalog(): HarnessInfo[] {
  return [
    {
      id: "codex",
      label: "Codex",
      subscription: "test",
      billingMode: "subscription",
      detectedAt: Date.now(),
      installed: true,
      executable: process.execPath,
      defaultModel: "gpt-6.2-sol",
      models: [
        { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", tier: "balanced", source: "detected" },
        { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", tier: "sota", source: "detected" },
      ],
    },
    {
      id: "agy",
      label: "AGY",
      subscription: "test",
      billingMode: "subscription",
      detectedAt: Date.now(),
      installed: true,
      executable: process.execPath,
      defaultModel: "gemini-4-hydrogen",
      models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", tier: "sota", source: "detected" }],
    },
  ];
}

async function waitForTaskIdle(executor: HubExecutor, root: string, taskId: string, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!executor.isTaskBusy(root, taskId)) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for task ${taskId} to settle`);
}

afterEach(() => {
  clearModelCooldown();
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

describe("M0 context_brief pure utilities", () => {
  test("plan.md dual threshold inlines short plans and switches to outline+pointer beyond 120 lines or 4,000 chars", () => {
    const shortPlan = "# Short Plan\n\n## Steps\n- Edit foo.ts\n";
    expect(shouldInlinePlan(shortPlan)).toBe(true);

    const tooManyLines = Array.from({ length: PLAN_INLINE_MAX_LINES + 5 }, (_, i) => `- step ${i + 1}`).join("\n");
    expect(shouldInlinePlan(tooManyLines)).toBe(false);

    const tooManyChars = `# Long Plan\n\n${"x".repeat(PLAN_INLINE_MAX_CHARS + 50)}`;
    expect(shouldInlinePlan(tooManyChars)).toBe(false);

    const outline = extractPlanOutline("# Main Title\nIntro summary line.\n\n## Phase 1\n### Sub 1.1\nBody text\n## Phase 2\n");
    expect(outline).toContain("Main Title");
    expect(outline).toContain("Phase 1");
    expect(outline).toContain("Phase 2");
  });

  test("maxMinFairAllocations protects short messages from being starved by one huge message", () => {
    const alloc = maxMinFairAllocations([50, 80, 10_000], 500);
    expect(alloc[0]).toBe(50);
    expect(alloc[1]).toBe(80);
    expect(alloc[2]).toBe(370);
  });

  test("computeLatestContextUsage hides unreported usage and resets after /compact", () => {
    const runWithCtx: AgentRunRecord = {
      id: "run-1",
      taskId: "task-1",
      action: "turn",
      harness: "codex",
      model: "gpt-6.2-sol",
      status: "succeeded",
      startedAt: 1000,
      endedAt: 2000,
      exitCode: 0,
      durationMs: 1000,
      logPath: "runs/run-1.log",
      peakContextTokens: 175_000,
      contextWindow: 200_000,
    };
    const reading = computeLatestContextUsage([runWithCtx], []);
    expect(reading).not.toBeNull();
    expect(reading!.percent).toBe(88);
    expect(reading!.level).toBe("high");

    const compactMsg: TaskMessage = {
      id: "msg-c",
      role: "user",
      at: 3000,
      text: "/compact",
      slashCommand: "compact",
    };
    expect(computeLatestContextUsage([runWithCtx], [compactMsg])).toBeNull();

    const unreportedRun: AgentRunRecord = { ...runWithCtx, peakContextTokens: undefined };
    expect(computeLatestContextUsage([unreportedRun], [])).toBeNull();
  });

  test("buildTurnPrompt native_resume handles missing afterMessageId safely without scanning full history", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repoRoot, { title: "Long task" });
    for (let i = 1; i <= 20; i++) {
      await appendTaskMessage(repoRoot, task.id, { role: "user", text: `turn-marker-${i}` });
    }
    const state = getTask(repoRoot, task.id).state;
    const prompt = buildTurnPrompt({
      projectRoot: repoRoot,
      codeRoot: repoRoot,
      task: state,
      userText: "follow up",
      mode: "auto",
      handoffMode: "native_resume",
      lastSyncedMessageId: "msg-rotated-out-id",
      cursor: {
        harness: "codex",
        model: "gpt-6.2-sol",
        sessionId: "sess-1",
        lastSyncedMessageId: "msg-rotated-out-id",
        lastSyncedAt: Date.now(),
        lastDispatchId: "run-1",
        healthy: true,
        lastSyncedMode: "auto",
        lastSyncedPlanHash: null,
        lastSyncedCodeTreeHash: "hash-1",
      },
    });
    expect(prompt).toContain("turn-marker-20");
    expect(prompt).not.toContain("turn-marker-1\n");
  });
});

describe("M0 end-to-end HubExecutor context continuity", () => {
  test("1-4: 4-watermark native_resume avoids redundant plan/role, detects external plan & code edits, ignores self WIP commits", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repoRoot, { title: "Continuity" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    await saveTaskPlan(repoRoot, task.id, "# Initial Plan\n- Step 1\n");

    const observedPrompts: Array<{ model: string; prompt: string; fallbackFreshPrompt?: string }> = [];
    let nextBehavior: "noop" | "self_edit" | "other_edit" = "self_edit";

    const fakeDriver: HarnessRunDriver = {
      id: "codex_app_server",
      canHandle: () => true,
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: true }),
      attach: (_child, options: DriverAttachOptions) => {
        observedPrompts.push({
          model: options.model,
          prompt: options.prompt,
          fallbackFreshPrompt:
            typeof options.fallbackFreshPrompt === "function"
              ? options.fallbackFreshPrompt()
              : options.fallbackFreshPrompt,
        });
        const sid = options.resumedSessionId ?? `sess-${options.model}`;
        options.onSessionId(sid);
        if (nextBehavior === "self_edit") {
          fs.writeFileSync(path.join(wt.path!, "foo.ts"), "export const v = 2;\n", "utf8");
        } else if (nextBehavior === "other_edit") {
          fs.writeFileSync(path.join(wt.path!, "foo.ts"), "export const v = 3;\n", "utf8");
        }
        options.onReplyText(`Reply from ${options.model}`);
        return {
          driverId: "codex_app_server",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
          done: Promise.resolve({ exitCode: 0, sessionId: sid, ...(options.resumedSessionId ? { resumed: true } : {}) }),
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: makeHarnessCatalog(),
      driverRegistry: new RunDriverRegistry([fakeDriver]),
    });

    // Turn 1 (Model A): first_run edits foo.ts -> auto WIP commit recorded in cursor watermarks.
    nextBehavior = "self_edit";
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Implement step 1",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);
    expect(observedPrompts[0]!.prompt).toContain("# Initial Plan");

    // Turn 2 (Same Model A): native_resume -> NO duplicated plan.md, NO role boilerplate, NO false external edit warning!
    nextBehavior = "noop";
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Looks good, check edge cases",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);
    expect(observedPrompts[1]!.prompt).toBe("Looks good, check edge cases");
    expect(observedPrompts[1]!.fallbackFreshPrompt).toContain("# Initial Plan");

    // Turn 3 (User updates plan.md externally, then Model A continues): triggers [Plan Updated].
    await saveTaskPlan(repoRoot, task.id, "# Updated Plan\n- Step 2\n");
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Proceed with updated plan",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);
    expect(observedPrompts[2]!.prompt).toContain("[Plan Updated]");
    expect(observedPrompts[2]!.prompt).toContain("# Updated Plan");

    // Turn 4 (Switch to different runtime AGY -> triggers fresh_handoff + edits foo.ts).
    nextBehavior = "other_edit";
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Refactor foo.ts",
      runnerOverride: { harness: "agy", model: "gemini-4-hydrogen" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);
    expect(observedPrompts[3]!.prompt).toContain("foo.ts");
    expect(observedPrompts[3]!.prompt).toContain(taskHandoffPath(repoRoot, task.id));

    // Turn 5 (Switch BACK to Codex -> Codex gets [Workspace Modified Externally] listing foo.ts + AGY's message delta!).
    nextBehavior = "noop";
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Review B's edit and continue",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);
    expect(observedPrompts[4]!.prompt).toContain("[Workspace Modified Externally]");
    expect(observedPrompts[4]!.prompt).toContain("foo.ts");
    expect(observedPrompts[4]!.prompt).toContain("Reply from gemini-4-hydrogen");

    // Living handoff.md archive exists and contains real structured summary.
    const handoffText = fs.readFileSync(taskHandoffPath(repoRoot, task.id), "utf8");
    expect(handoffText).toContain("# Task Handoff Archive:");
    expect(handoffText).toContain("Implement step 1");
  });

  test("5: RPC resume fallback (resumed: false) uses fallbackFreshPrompt and updates run.handoffMode to fresh_handoff", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repoRoot, { title: "Fallback test" });
    await createTaskWorktree(repoRoot, task.id);

    let callIndex = 0;
    let promptActuallySentOnSecondCall = "";
    const fakeDriver: HarnessRunDriver = {
      id: "codex_app_server",
      canHandle: () => true,
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: true }),
      attach: (_child, options) => {
        callIndex += 1;
        if (callIndex === 1) {
          options.onSessionId("sess-old");
          options.onReplyText("first reply");
          return {
            driverId: "codex_app_server",
            capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
            done: Promise.resolve({ exitCode: 0, sessionId: "sess-old" }),
            cancel: () => {},
            flush: () => {},
            readReplyTail: () => "",
          };
        }
        // Simulate protocol resume failing and falling back to session/new with fallbackFreshPrompt.
        promptActuallySentOnSecondCall =
          (typeof options.fallbackFreshPrompt === "function"
            ? options.fallbackFreshPrompt()
            : options.fallbackFreshPrompt) ?? options.prompt;
        options.onSessionId("sess-new");
        options.onReplyText("recovered reply");
        return {
          driverId: "codex_app_server",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
          done: Promise.resolve({ exitCode: 0, sessionId: "sess-new", resumed: false }),
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: makeHarnessCatalog(),
      driverRegistry: new RunDriverRegistry([fakeDriver]),
    });
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Original big requirement",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Tweak it",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);

    const latest = getTask(repoRoot, task.id).state;
    expect(promptActuallySentOnSecondCall).toContain("Original big requirement");
    expect(latest.runs.at(-1)?.handoffMode).toBe("fresh_handoff");
    expect(latest.providerSessions["lead::codex"]?.sessionId).toBe("sess-new");
  });

  test("7: /compact sets compactedUpToMessageId, carries modifiedFiles, and excludes pre-compaction messages from next Hot Brief", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repoRoot, { title: "Compaction cutoff" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    fs.writeFileSync(path.join(wt.path!, "foo.ts"), "export const v = 9;\n", "utf8");

    await appendTaskMessage(repoRoot, task.id, { role: "user", text: "Initial goal: build cache" });
    await appendTaskMessage(repoRoot, task.id, { role: "user", text: "UNIQUE_OLD_PRE_COMPACT_PHRASE_XYZ" });
    await appendTaskMessage(repoRoot, task.id, { role: "assistant", text: "Done old step" });

    let nextPrompt = "";
    const fakeDriver: HarnessRunDriver = {
      id: "codex_app_server",
      canHandle: () => true,
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: true }),
      attach: (_child, options) => {
        nextPrompt = options.prompt;
        options.onSessionId("sess-post-compact");
        options.onReplyText("continuing after compact");
        return {
          driverId: "codex_app_server",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
          done: Promise.resolve({ exitCode: 0, sessionId: "sess-post-compact" }),
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: makeHarnessCatalog(),
      driverRegistry: new RunDriverRegistry([fakeDriver]),
    });

    const compactRes = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/compact keep cache key format" });
    expect(compactRes.kind).toBe("compacted");
    const afterCompact = getTask(repoRoot, task.id).state;
    expect(afterCompact.compactedUpToMessageId).toBeTruthy();
    expect(afterCompact.compactedFiles?.modified).toContain("foo.ts");
    expect(afterCompact.compactedSummary).toContain("keep cache key format");

    // Second compaction still inherits foo.ts even if worktree changedFiles isn't passed.
    const secondCompact = buildDeterministicCompaction({ projectRoot: repoRoot, task: afterCompact });
    expect(secondCompact.compactedFiles.modified).toContain("foo.ts");

    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Now add TTL support",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);

    // Compacted Context is carried forward via fresh_handoff, while Recent Turns only contains post-compaction messages.
    const recentTurnsSection = nextPrompt.split("#### Recent Turns")[1] ?? "";
    expect(nextPrompt).toContain("#### Compacted Context");
    expect(nextPrompt).toContain("keep cache key format");
    expect(nextPrompt).toContain("Now add TTL support");
    expect(nextPrompt).toContain("foo.ts");
    expect(recentTurnsSection).not.toContain("**User**:\nUNIQUE_OLD_PRE_COMPACT_PHRASE_XYZ");
  });

  test("8: degraded empty-reply guard fails high-context empty coding turn, but allows Plan turn writing plan.md", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repoRoot, { title: "Empty reply guard" });
    await createTaskWorktree(repoRoot, task.id);

    let mode: "empty_turn" | "empty_plan" = "empty_turn";
    const fakeDriver: HarnessRunDriver = {
      id: "codex_app_server",
      canHandle: () => true,
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: true }),
      attach: (_child, options) => {
        options.onSessionId(`sess-${mode}`);
        options.onContextUsage?.({ contextTokens: 360_000 });
        options.onAuthoritativeTotals({
          usage: {
            inputTokens: 360_000,
            uncachedInputTokens: 360_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 1,
            reasoningTokens: 0,
            totalTokens: 360_001,
          },
          turnsCount: 1,
        });
        return {
          driverId: "codex_app_server",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
          done: Promise.resolve({ exitCode: 0, sessionId: `sess-${mode}` }),
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: makeHarnessCatalog(),
      driverRegistry: new RunDriverRegistry([fakeDriver]),
    });

    mode = "empty_turn";
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Refactor module",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);
    const afterEmptyTurn = getTask(repoRoot, task.id).state;
    expect(afterEmptyTurn.runs.at(-1)?.status).toBe("failed");
    expect(afterEmptyTurn.runs.at(-1)?.errorSummary).toContain("/compact");
    expect(afterEmptyTurn.attentionReason).toContain("/compact");

    // Plan run returning empty reply text (e.g. only wrote plan.md) must NOT be misclassified.
    mode = "empty_plan";
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "/plan outline",
      mode: "plan",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);
    const afterEmptyPlan = getTask(repoRoot, task.id).state;
    expect(afterEmptyPlan.runs.at(-1)?.status).toBe("succeeded");
  });

  test("9: surviving compacted summary uses fresh_handoff even when all prior runs are rewound", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repoRoot, { title: "Rewind keeps compaction" });
    await createTaskWorktree(repoRoot, task.id);

    const capturedPrompts: string[] = [];
    const fakeDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false }),
      resolveSpawn: () => ({
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        displayCommand: "mock",
        stdioPipe: true,
      }),
      attach: (_child, options) => {
        capturedPrompts.push(options.prompt);
        options.onReplyText("Done turn.");
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false },
          done: Promise.resolve({ exitCode: 0 }),
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "Done turn.",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: makeHarnessCatalog(),
      driverRegistry: new RunDriverRegistry([fakeDriver]),
    });

    // Seed pre-compaction messages with no runs yet, then compact them with a watermark
    await appendTaskMessage(repoRoot, task.id, { id: "msg-pre-1", role: "user", text: "Initial architecture discussion" });
    await appendTaskMessage(repoRoot, task.id, { id: "msg-pre-2", role: "assistant", text: "Agreed on JWT auth" });
    await clearTaskProviderSessions(repoRoot, task.id, "RETAINED_COMPACT_FOCUS_JWT_V2", {
      compactedUpToMessageId: "msg-pre-2",
    });

    // Run Turn 1 (after compaction), then rewind Turn 1 so activeRuns.length === 0 while compactedSummary survives!
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Try wrong implementation",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);

    const turn1UserMsg = getTask(repoRoot, task.id).state.messages.find((m) => m.text === "Try wrong implementation")!;
    await rewindTaskToMessage(repoRoot, task.id, { messageId: turn1UserMsg.id, mode: "conversation_only" });

    const afterRewind = getTask(repoRoot, task.id).state;
    expect(afterRewind.runs.every((r) => r.rewound)).toBe(true);
    expect(afterRewind.compactedSummary).toBe("RETAINED_COMPACT_FOCUS_JWT_V2");

    // Next turn MUST select fresh_handoff and carry the retained compacted summary!
    capturedPrompts.length = 0;
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Implement clean JWT middleware",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await waitForTaskIdle(executor, repoRoot, task.id);

    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).toContain("RETAINED_COMPACT_FOCUS_JWT_V2");
    expect(capturedPrompts[0]).toContain("Implement clean JWT middleware");
  });

  test("10: checkpoints accepted steering messages and cleans up checkpoint ref if steer is declined", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repoRoot, { title: "Steer checkpoint test" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    const wtPath = wt.path!;

    const releaseRun = Promise.withResolvers<void>();
    const runStarted = Promise.withResolvers<void>();
    let allowSteer = true;

    const fakeDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: false }),
      resolveSpawn: () => ({
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 5000)"],
        displayCommand: "mock",
        stdioPipe: true,
      }),
      attach: (_child, options) => {
        runStarted.resolve();
        const done = (async () => {
          await releaseRun.promise;
          fs.writeFileSync(path.join(wtPath, "foo.ts"), "export const v = 999;\n", "utf8");
          options.onReplyText("Finished with steer.");
          return { exitCode: 0 };
        })();
        return {
          driverId: "mock",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: false },
          done,
          cancel: () => releaseRun.resolve(),
          steer: async () =>
            allowSteer
              ? { accepted: true, mode: "native_mid_turn" as const }
              : { accepted: false, mode: "native_mid_turn" as const, reason: "initializing" as const },
          flush: () => {},
          readReplyTail: () => "Finished with steer.",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: makeHarnessCatalog(),
      driverRegistry: new RunDriverRegistry([fakeDriver]),
    });

    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Start long run",
      runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
    });
    await runStarted.promise;

    // Simulate mid-turn file modification BEFORE user steers
    fs.writeFileSync(path.join(wtPath, "foo.ts"), "export const v = 50; // mid-turn before steer\n", "utf8");

    // 1. Accepted steer while active turn holds code-root write lock -> gets exact checkpoint
    allowSteer = true;
    const acceptedRes = await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Steer immediately",
      dispatch: "steer",
    });
    expect(acceptedRes.kind).toBe("steered");

    // 2. Declined steer -> falls back to queued and does NOT leak a checkpoint ref
    allowSteer = false;
    const declinedRes = await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "Declined steer becomes queued",
      dispatch: "steer",
    });
    expect(declinedRes.kind).toBe("queued");

    // Release active run (and let queued turn finish quickly)
    allowSteer = true;
    releaseRun.resolve();
    await waitForTaskIdle(executor, repoRoot, task.id);

    const state = getTask(repoRoot, task.id).state;
    const steerMsg = state.messages.find((m) => m.text === "Steer immediately");
    expect(steerMsg).toBeTruthy();
    expect(steerMsg!.checkpoint?.gitCommit).toBeTruthy();
    expect(steerMsg!.checkpoint?.refName).toBeTruthy();

    // Verify all pinned checkpoint refs belong ONLY to persisted messages (no leaked ref from declined steer)
    const refsOut = execFileSync(
      "git",
      ["-C", repoRoot, "for-each-ref", "--format=%(refname)", `refs/mangosteen/checkpoints/${task.id}`],
      { encoding: "utf8" },
    ).trim();
    const refs = refsOut ? refsOut.split("\n") : [];
    const expectedMsgIds = new Set(state.messages.map((m) => m.id));
    for (const ref of refs) {
      const leaf = ref.split("/").pop()!.replace(/-idx$/, "");
      expect(expectedMsgIds.has(leaf)).toBe(true);
    }

    // Rewinding to the steering message restores the exact mid-turn state before the steer!
    await rewindTaskToMessage(repoRoot, task.id, {
      messageId: steerMsg!.id,
      mode: "conversation_and_code",
    });
    expect(fs.readFileSync(path.join(wtPath, "foo.ts"), "utf8")).toBe(
      "export const v = 50; // mid-turn before steer\n",
    );
  });
});

describe("M3 execution boundaries and requirements", () => {
  function recordingExecutor(visibility?: () => boolean) {
    const seen: DriverAttachOptions[] = [];
    const driver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      attach: (_child, options) => {
        seen.push(options);
        const sessionId = options.resumedSessionId ?? "session-" + seen.length;
        options.onSessionId(sessionId);
        options.onReplyText("Done.");
        return {
          driverId: "mock",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done: Promise.resolve({ exitCode: 0, sessionId, resumed: !!options.resumedSessionId }),
          cancel: () => {}, flush: () => {}, readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: makeHarnessCatalog(),
      driverRegistry: new RunDriverRegistry([driver]),
      getHubPreferences: () => ({ modelVisibility: { harnesses: { codex: { disabled: visibility?.() === false } } } }),
    });
    return { executor, seen };
  }

  const lead = { harness: "codex", model: "gpt-6.2-sol" } as const;
  const alternate = { harness: "agy", model: "gemini-4-hydrogen" } as const;

  test("rejects a disabled explicit target before mounting a worktree", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "Preflight" });
    const { executor, seen } = recordingExecutor(() => false);
    await expect(executor.dispatchTaskTurn(root, task.id, { text: "run", runnerOverride: lead })).rejects.toThrow();
    expect(getTask(root, task.id).state.worktree.path).toBeFalsy();
    expect(seen).toHaveLength(0);
  });

  test("rechecks a revoked model at launch and never attaches the driver", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "Revoke" });
    const { executor, seen } = recordingExecutor(() => !getTask(root, task.id).state.worktree.path);
    await expect(executor.dispatchTaskTurn(root, task.id, { text: "run", runnerOverride: lead })).rejects.toThrow("禁用");
    expect(seen).toHaveLength(0);
    expect(getTask(root, task.id).state.runs).toHaveLength(0);
  });

  test("removing a mounted tool invalidates a healthy native cursor", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "Tools" });
    const { executor, seen } = recordingExecutor();
    upsertProjectMcpServer(root, { id: "readme", name: "Readme", transport: "stdio", command: "true", enabled: true });
    await executor.dispatchTaskTurn(root, task.id, { text: "one", runnerOverride: lead });
    await waitForTaskIdle(executor, root, task.id);
    expect(seen[0]?.mcpServers).toHaveLength(1);
    deleteProjectMcpServer(root, "readme");
    await executor.dispatchTaskTurn(root, task.id, { text: "two", runnerOverride: lead });
    await waitForTaskIdle(executor, root, task.id);
    expect(seen[1]?.resumedSessionId).toBeUndefined();
    expect(getTask(root, task.id).state.runs.at(-1)?.handoffMode).toBe("fresh_handoff");
  });

  test("a missing initial catalog stops before preparing a worktree", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "No targets" });
    const executor = new HubExecutor({ initialHarnesses: [] });
    await expect(executor.dispatchTaskTurn(root, task.id, { text: "run" })).rejects.toThrow("没有可用");
    expect(getTask(root, task.id).state.worktree.path).toBeFalsy();
  });

  test("small windows reserve output, retain corrections and report clipped background", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "Small window" });
    await appendTaskMessage(root, task.id, { role: "user", text: "Use SQLite" });
    await appendTaskMessage(root, task.id, { role: "user", text: "Use PostgreSQL instead" });
    await appendTaskMessage(root, task.id, { role: "assistant", text: "trace".repeat(4000) });
    await saveTaskPlan(root, task.id, "SQLite ".repeat(500));
    const budgetBytes = promptBudgetBytes(4096);
    expect(budgetBytes).toBe(9216);
    const request = { task: getTask(root, task.id).state, projectRoot: root, codeRoot: root,
      mode: "auto" as const, userText: "检查索引", handoffMode: "fresh_handoff" as const, budgetBytes };
    const built = buildTurnPromptWithMetrics(request);
    expect(Buffer.byteLength(built.prompt)).toBeLessThanOrEqual(budgetBytes);
    expect(built.truncatedSections).toContain("plan");
    expect(built.prompt).toContain("已截断");
    expect(built.prompt).toContain("PostgreSQL");
    expect(built.prompt.endsWith(request.userText)).toBe(true);
    // Never hard-reject the user's current turn even when userText alone exceeds a tiny window budget.
    const longUserText = "过长".repeat(3000);
    const oversizedBuilt = buildTurnPromptWithMetrics({ ...request, userText: longUserText });
    expect(oversizedBuilt.prompt.endsWith(longUserText)).toBe(true);
    expect(oversizedBuilt.truncatedSections).toContain("plan");
    expect(oversizedBuilt.truncatedSections).toContain("prior_context");
  });

  test("a recreated attachment mount and unverified Auto → Plan switch invalidate resume", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "Mount" });
    const { executor, seen } = recordingExecutor();
    const send = async (text: string) => {
      await executor.dispatchTaskTurn(root, task.id, { text, runnerOverride: lead });
      await waitForTaskIdle(executor, root, task.id);
      return seen.at(-1)?.resumedSessionId;
    };
    await send("one");
    expect(await send("two")).toBe("session-1");
    const dir = path.join(root, ".mangosteen", "tasks", task.id, "attachments");
    fs.renameSync(dir, dir + "-old");
    fs.mkdirSync(dir);
    expect(await send("three")).toBeUndefined();
    expect(await send("/plan assess")).toBeUndefined();
    expect(await send("/plan refine")).toBe("session-4");
  }, 15_000);

  test("compaction, model switch, return and independent review retain the user's correction", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "DB" });
    const { executor, seen } = recordingExecutor();
    const send = async (text: string, runnerOverride: typeof lead | typeof alternate = lead) => {
      await executor.dispatchTaskTurn(root, task.id, { text, runnerOverride });
      await waitForTaskIdle(executor, root, task.id);
    };
    const other = await createTask(root, { title: "Unrelated" });
    await appendTaskMessage(root, other.id, { role: "user", text: "unrelated-requirement" });
    await send("Use SQLite");
    await saveTaskPlan(root, task.id, "# Use SQLite\n## api_key=secret-credential");
    await send("Correction: PostgreSQL only");
    for (let i = 0; i < 12; i++) {
      await appendTaskMessage(root, task.id, { role: "assistant", text: "TOOL LOG ".repeat(1200) });
    }
    await send("/compact database");
    expect(getTask(root, task.id).state.compactedSummary).toContain("PostgreSQL only");
    await send("continue", alternate);
    await send("verify");
    await send("Correction: require TLS", alternate);
    await send("check connectivity");
    expect(seen.at(-1)?.resumedSessionId).toBe("session-4");
    expect(seen.at(-1)?.prompt).toContain("require TLS");
    await send("/review database", alternate);
    expect(seen).toHaveLength(7);
    expect(fs.readFileSync(taskHandoffPath(root, task.id), "utf8")).not.toContain("secret-credential");
    for (const input of seen.slice(2)) {
      expect(input.prompt.includes("PostgreSQL only"), "prompt " + seen.indexOf(input)).toBe(true);
      expect(input.prompt.includes("secret-credential")).toBe(false);
      expect(input.prompt.includes("unrelated-requirement")).toBe(false);
      expect(input.prompt).toContain("supersede");
    }
    expect(seen.at(-1)?.resumedSessionId).toBeUndefined();
    expect(seen.at(-1)?.permissionPolicy).toBe("active_review");
  }, 20_000);

  test("fitContext allows near-exact REQUIRED + background overflow, never throws on recent_requests < 256B, and preserves priority order", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "Tight fitContext boundaries" });
    await appendTaskMessage(root, task.id, { role: "user", text: "Initial requirement" });
    await appendTaskMessage(root, task.id, { role: "user", text: "Important correction: keep strict schema" });
    await saveTaskPlan(root, task.id, "Plan draft line\n".repeat(400));

    // 1. Measure REQUIRED-only byte footprint (no history/plan) vs with background overflow:
    const cleanTask = await createTask(root, { title: "Measure required" });
    const reqBaseline = buildTurnPromptWithMetrics({
      task: getTask(root, cleanTask.id).state,
      projectRoot: root,
      codeRoot: root,
      mode: "auto",
      userText: "short ask",
      handoffMode: "first_run",
      budgetBytes: 64 * 1024,
    });
    const requiredOnlyBytes = reqBaseline.sections
      .filter((s) => ["role_prefix", "mode_directive", "task_workspace", "user_message"].includes(s.key))
      .reduce((sum, s) => sum + s.finalBytes, 0);

    // Budget leaves only +40B above REQUIRED (less than omission's ~96B AND < 256B for recent_requests),
    // while plan + prior_context + recent_requests cause overflow. Must NOT throw invalid_input!
    const state = getTask(root, task.id).state;
    const tightBudget = requiredOnlyBytes + 16 * 2 + 40;
    const tightBuilt = buildTurnPromptWithMetrics({
      task: state,
      projectRoot: root,
      codeRoot: root,
      mode: "auto",
      userText: "short ask",
      handoffMode: "fresh_handoff",
      budgetBytes: tightBudget,
    });
    expect(Buffer.byteLength(tightBuilt.prompt, "utf8")).toBeLessThanOrEqual(tightBudget);
    expect(tightBuilt.prompt.endsWith("short ask")).toBe(true);

    // 2. Current-turn mentions & attachments outrank recent_requests and plan under tight budget.
    const mediumBudget = requiredOnlyBytes + 900;
    const priorityBuilt = buildTurnPromptWithMetrics({
      task: state,
      projectRoot: root,
      codeRoot: root,
      mode: "auto",
      userText: "inspect files",
      handoffMode: "fresh_handoff",
      mentions: [{ path: "src/critical-mention.ts", startLine: 10, endLine: 20 }],
      attachments: [
        {
          id: "att-1",
          name: "spec-important.md",
          mimeType: "text/markdown",
          size: 120,
          sha256: "a".repeat(64),
          addedAt: Date.now(),
        },
      ],
      budgetBytes: mediumBudget,
    });
    expect(Buffer.byteLength(priorityBuilt.prompt, "utf8")).toBeLessThanOrEqual(mediumBudget);
    expect(priorityBuilt.prompt).toContain("src/critical-mention.ts:10-20");
    expect(priorityBuilt.prompt).toContain("spec-important.md");
    expect(priorityBuilt.truncatedSections).toContain("plan");

    // 3. Delivery summary: delivery_role is REQUIRED and worktree_diff outranks weak hints
    //    (background_conversation, commit_style_samples, task_title).
    const diffSnippet = "diff --git a/src/auth.ts b/src/auth.ts\n+export const SOLE_SOURCE_OF_TRUTH = true;\n";
    const deliveryBuilt = buildDeliverySummaryPromptWithMetrics({
      projectRoot: root,
      codeRoot: root,
      task: state,
      diffText: diffSnippet,
      changedFiles: ["src/auth.ts"],
      baselineHead: null,
      codeTreeHash: null,
      recentCommitSubjects: Array.from({ length: 20 }, (_, i) => `chore: commit style sample number ${i} ${"x".repeat(40)}`),
      budgetBytes: 2200,
    });
    expect(Buffer.byteLength(deliveryBuilt.prompt, "utf8")).toBeLessThanOrEqual(2200);
    expect(deliveryBuilt.truncatedSections).not.toContain("delivery_role");
    expect(deliveryBuilt.prompt).toContain("SOLE_SOURCE_OF_TRUTH");
    expect(deliveryBuilt.truncatedSections).toContain("commit_style_samples");
  });

  test("removed custom ACP agent does not crash previewNextTurnContext or /compact, explicit /review rejects empty catalog, and initial target rechecks cooldown", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "Edge admission & ACP removal" });

    // 1. Removed custom ACP agent: executionKey catches resolveSpawn error -> preview & /compact work cleanly.
    const defaultExecutor = new HubExecutor({
      initialHarnesses: [
        {
          id: "acp",
          label: "Custom ACP",
          subscription: "Custom ACP",
          installed: true,
          executable: process.execPath,
          defaultModel: "deleted-agent/pro",
          models: [{ id: "deleted-agent/pro", label: "Deleted", tier: "sota", source: "detected" }],
          detectedAt: Date.now(),
        },
      ],
    });
    const preview = await defaultExecutor.previewNextTurnContext(root, task.id, {
      target: { harness: "acp", model: "deleted-agent/pro" },
      userText: "hello world",
    });
    expect(preview.handoffMode).toBe("first_run");
    const compactRes = await defaultExecutor.dispatchTaskTurn(root, task.id, {
      text: "/compact",
      runnerOverride: { harness: "acp", model: "deleted-agent/pro" },
    });
    expect(compactRes.kind).toBe("compacted");
    await defaultExecutor.shutdownAll();

    // 2. Explicit runnerOverride on /review with empty catalog is blocked BEFORE mounting a worktree (P2 #7).
    const reviewTask = await createTask(root, { title: "Empty catalog review" });
    const emptyCatalogExecutor = new HubExecutor({ initialHarnesses: [] });
    await expect(
      emptyCatalogExecutor.dispatchTaskTurn(root, reviewTask.id, {
        text: "/review",
        runnerOverride: { harness: "codex", model: "gpt-6.2-sol" },
      }),
    ).rejects.toThrow("未安装");
    expect(getTask(root, reviewTask.id).state.worktree.path).toBeFalsy();
    await emptyCatalogExecutor.shutdownAll();

    // 3. Initial auto-selected target rechecks cooldown in checkTarget() at launch (P3 #9).
    const coolTask = await createTask(root, { title: "Cooldown recheck" });
    const { executor: coolExec, seen } = recordingExecutor();
    const supervisor = (coolExec as unknown as { supervisor: { launchRun: (inp: { checkTarget: () => void }) => Promise<unknown> } }).supervisor;
    const origLaunch = supervisor.launchRun.bind(supervisor);
    supervisor.launchRun = async (inp) => {
      recordModelRunOutcome({
        harness: "codex",
        model: "gpt-6.2-sol",
        action: "turn",
        status: "failed",
        durationMs: 100,
        rateLimited: true,
        cooldownMs: 60_000,
      });
      return origLaunch(inp);
    };
    try {
      await expect(coolExec.dispatchTaskTurn(root, coolTask.id, { text: "auto pick" })).rejects.toThrow("冷却");
      expect(seen).toHaveLength(0);
    } finally {
      supervisor.launchRun = origLaunch;
      await coolExec.shutdownAll();
    }
  });
});

describe("Stage 3.1 context simplification, diff pointerization & 4-section living handoff", () => {
  test("fitContext never rejects current turn + @mentions/attachments under huge history/diff overflow or tiny budget", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "Never reject turn" });
    for (let i = 0; i < 10; i++) {
      await appendTaskMessage(root, task.id, { role: "user", text: `History user ${i} ` + "h".repeat(1500) });
      await appendTaskMessage(root, task.id, { role: "assistant", text: `History assistant ${i} ` + "a".repeat(3000) });
    }
    await saveTaskPlan(root, task.id, "# Huge Draft Plan\n" + "draft-line\n".repeat(1000));
    const state = getTask(root, task.id).state;

    // 1. Massive history + plan + tight budget -> drops background, preserves user turn + @mentions + attachments + core directives.
    const userText = "请修复认证中间件边界条件并保留所有测试";
    const built = buildTurnPromptWithMetrics({
      projectRoot: root,
      codeRoot: root,
      task: state,
      userText,
      mode: "auto",
      handoffMode: "fresh_handoff",
      mentions: [{ path: "src/auth/middleware.ts", startLine: 12, endLine: 48 }],
      attachments: [
        {
          id: "att-keep",
          name: "requirements.md",
          mimeType: "text/markdown",
          size: 512,
          sha256: "b".repeat(64),
          addedAt: Date.now(),
        },
      ],
      budgetBytes: 2_400,
    });
    expect(built.prompt).toContain(userText);
    expect(built.prompt).toContain("src/auth/middleware.ts:12-48");
    expect(built.prompt).toContain("requirements.md");
    expect(built.sections.find((s) => s.key === "user_message")?.truncated).toBe(false);
    expect(built.sections.find((s) => s.key === "mentions")?.truncated).toBe(false);
    expect(built.sections.find((s) => s.key === "attachments")?.truncated).toBe(false);
    expect(built.sections.find((s) => s.key === "role_prefix")?.finalBytes).toBeGreaterThan(0);
    expect(built.truncatedSections).toContain("plan");

    // 2. Single-turn userText alone exceeds budgetBytes -> still never throws, keeps full userText + mentions + compact core directives.
    const massiveTurn = "关键需求内容：".repeat(600);
    const extreme = buildTurnPromptWithMetrics({
      projectRoot: root,
      codeRoot: root,
      task: state,
      userText: massiveTurn,
      mode: "plan",
      handoffMode: "fresh_handoff",
      mentions: [{ path: "src/core/engine.ts" }],
      budgetBytes: 1_500,
    });
    expect(extreme.prompt.endsWith(massiveTurn)).toBe(true);
    expect(extreme.prompt).toContain("src/core/engine.ts");
    expect(extreme.sections.find((s) => s.key === "user_message")?.truncated).toBe(false);
    expect(extreme.sections.find((s) => s.key === "mentions")?.truncated).toBe(false);
    expect(extreme.sections.find((s) => s.key === "mode_directive")?.finalBytes).toBeGreaterThan(0);
    expect(extreme.sections.find((s) => s.key === "task_workspace")?.finalBytes).toBeGreaterThan(0);
    expect(extreme.truncatedSections).toContain("plan");
  });

  test("worktree_diff > 8 KiB pointerizes with file stats, hunk headers, and git diff hint in review & delivery prompts", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "Large diff pointer test" });
    const state = getTask(root, task.id).state;

    const smallDiff = [
      "diff --git a/src/small.ts b/src/small.ts",
      "@@ -1,2 +1,3 @@ export function ok()",
      "+export const small = true;",
    ].join("\n");
    const smallReview = buildReviewPromptWithMetrics({
      projectRoot: root,
      codeRoot: root,
      task: state,
      diffText: smallDiff,
      changedFiles: ["src/small.ts"],
      baselineHead: "base1234",
      codeTreeHash: "hash-s",
    });
    expect(smallReview.sections.find((s) => s.key === "worktree_diff")?.truncated).toBe(false);
    expect(smallReview.prompt).toContain("export const small = true;");

    const smallDelivery = buildDeliverySummaryPromptWithMetrics({
      projectRoot: root,
      codeRoot: root,
      task: state,
      diffText: smallDiff,
      changedFiles: ["src/small.ts"],
      baselineHead: "base1234",
      codeTreeHash: "hash-s",
    });
    expect(smallDelivery.sections.find((s) => s.key === "worktree_diff")?.truncated).toBe(false);
    expect(smallDelivery.prompt).toContain("export const small = true;");

    const bigDiff = [
      "diff --git a/src/alpha.ts b/src/alpha.ts",
      "--- a/src/alpha.ts",
      "+++ b/src/alpha.ts",
      "@@ -10,4 +10,160 @@ export function processAlpha()",
      "-const oldAlpha = 1;",
      ...Array.from({ length: 160 }, (_, i) => `+export const alpha_${i} = "${"a".repeat(45)}";`),
      "diff --git a/src/beta.ts b/src/beta.ts",
      "--- a/src/beta.ts",
      "+++ b/src/beta.ts",
      "@@ -1,3 +1,80 @@ export function processBeta()",
      "-const oldBeta = 1;",
      ...Array.from({ length: 80 }, (_, i) => `+export const beta_${i} = "${"b".repeat(45)}";`),
    ].join("\n");
    expect(Buffer.byteLength(bigDiff, "utf8")).toBeGreaterThan(WORKTREE_DIFF_INLINE_MAX_BYTES);

    const reviewBuilt = buildReviewPromptWithMetrics({
      projectRoot: root,
      codeRoot: root,
      task: state,
      diffText: bigDiff,
      changedFiles: ["src/alpha.ts", "src/beta.ts"],
      diffStats: { filesChanged: 2, additions: 240, deletions: 2 },
      baselineHead: "deadbeef",
      codeTreeHash: "hash-b",
    });
    const reviewDiffSec = reviewBuilt.sections.find((s) => s.key === "worktree_diff")!;
    expect(reviewDiffSec.truncated).toBe(true);
    expect(reviewDiffSec.finalBytes).toBeLessThanOrEqual(WORKTREE_DIFF_INLINE_MAX_BYTES);
    expect(reviewBuilt.prompt).toContain(">8KB");
    expect(reviewBuilt.prompt).toContain("`src/alpha.ts` (+160/-1)");
    expect(reviewBuilt.prompt).toContain("@@ -10,4 +10,160 @@ export function processAlpha()");
    expect(reviewBuilt.prompt).toContain("git diff deadbeef -- <path>");

    const deliveryBuilt = buildDeliverySummaryPromptWithMetrics({
      projectRoot: root,
      codeRoot: root,
      task: state,
      diffText: bigDiff,
      changedFiles: ["src/alpha.ts", "src/beta.ts"],
      diffStats: { filesChanged: 2, additions: 240, deletions: 2 },
      baselineHead: null,
      codeTreeHash: "hash-b",
    });
    const deliveryDiffSec = deliveryBuilt.sections.find((s) => s.key === "worktree_diff")!;
    expect(deliveryDiffSec.truncated).toBe(true);
    expect(deliveryDiffSec.finalBytes).toBeLessThanOrEqual(WORKTREE_DIFF_INLINE_MAX_BYTES);
    expect(deliveryBuilt.prompt).toContain(">8KB");
    expect(deliveryBuilt.prompt).toContain("`src/alpha.ts` (+160/-1)");
    expect(deliveryBuilt.prompt).toContain("@@ -1,3 +1,80 @@ export function processBeta()");
    expect(deliveryBuilt.prompt).toContain("git diff -- <path>");
  });

  test("buildLivingHandoffMarkdown produces 4 crisp sections <= 16KB and legacy oversized handoff.md remains readable", async () => {
    const root = makeTempGitRepo();
    await initProject(root);
    const task = await createTask(root, { title: "4-section living handoff" });
    await saveTaskPlan(root, task.id, "# Auth Overhaul Plan\n\n## Phase 1\nMigrate tokens.\n## Phase 2\nRotate keys.\n");
    await appendTaskMessage(root, task.id, { role: "user", text: "Build OAuth2 PKCE login flow" });
    await appendTaskMessage(root, task.id, { role: "user", text: "Constraint: do not break legacy session cookies" });
    await appendTaskMessage(root, task.id, { role: "assistant", text: "Implemented PKCE verifier and callback route." });
    await clearTaskProviderSessions(root, task.id, "### Focus\nFinish token refresh retry logic\n\n### Goal Anchor\nPKCE");

    const baseState = getTask(root, task.id).state;
    const richState = {
      ...baseState,
      latestChecks: {
        id: "chk-fail",
        ranAt: Date.now(),
        codeTreeHash: "tree-1",
        allPassed: false,
        results: [
          {
            id: "chk-fail-unit",
            checkId: "unit",
            name: "Unit Tests",
            command: "bun test",
            passed: false,
            outcome: "failed" as const,
            exitCode: 1,
            timedOut: false,
            durationMs: 320,
            outputPreview: "1 fail",
            logPath: "checks/chk-fail-unit.log",
            ranAt: Date.now(),
          },
        ],
      },
      latestReview: {
        id: "rev-open",
        reviewerHarness: "agy",
        reviewerModel: "gemini-4-hydrogen",
        verdict: "concern" as const,
        summary: "Missing state param check",
        markdown: "Missing state param check",
        findings: [
          { id: "F-1", severity: "high" as const, title: "Validate OAuth state parameter", files: ["src/auth.ts"] },
          { id: "F-2", severity: "low" as const, title: "Waived naming nit", disposition: "waived" as const },
        ],
        reviewedCodeTreeHash: "tree-1",
        reviewedAt: Date.now(),
      },
    };

    const md = buildLivingHandoffMarkdown({
      projectRoot: root,
      task: richState,
      workspace: {
        branch: "task/oauth",
        baseBranch: "main",
        diffStats: { filesChanged: 3, additions: 120, deletions: 18 },
        changedFiles: ["src/auth.ts", "src/callback.ts", "tests/auth.test.ts"],
        codeTreeHash: "tree-1",
      },
      recentCommitSubjects: ["feat(auth): add PKCE verifier", "test(auth): add callback specs"],
      recentCommands: [{ command: "bun test tests/auth.test.ts", exitCode: 1, failed: true, errorTail: "Expected 200" }],
    });

    // Exact 4 top-level numbered sections in order.
    const h2s = md.split("\n").filter((l) => l.startsWith("## "));
    expect(h2s).toEqual([
      "## 1. 目标与关键决策",
      "## 2. 工作区状态",
      "## 3. 近期进展",
      "## 4. 待处理事项与下一步",
    ]);
    expect(Buffer.byteLength(md, "utf8")).toBeLessThanOrEqual(LIVING_HANDOFF_CAP_BYTES);
    expect(md).toContain("Build OAuth2 PKCE login flow");
    expect(md).toContain("do not break legacy session cookies");
    expect(md).toContain("Auth Overhaul Plan");
    expect(md).toContain("task/oauth");
    expect(md).toContain("feat(auth): add PKCE verifier");
    expect(md).toContain("[FAIL exit=1] `bun test tests/auth.test.ts` — Expected 200");
    expect(md).toContain("chk-fail-unit.log");
    expect(md).toContain("Validate OAuth state parameter");
    expect(md).not.toContain("Waived naming nit");
    expect(md).toContain("Finish token refresh retry logic");

    // Hard 16KB cap holds even when task contains huge multi-turn payloads.
    const massiveMessages = Array.from({ length: 30 }, (_, i) => ({
      id: `m-huge-${i}`,
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      at: Date.now() + i,
      text: `Turn ${i}: ` + "数据块内容".repeat(400),
    }));
    const cappedMd = buildLivingHandoffMarkdown({
      projectRoot: root,
      task: { ...richState, messages: massiveMessages, compactedUpToMessageId: null },
    });
    expect(Buffer.byteLength(cappedMd, "utf8")).toBeLessThanOrEqual(LIVING_HANDOFF_CAP_BYTES);

    // Backward compatibility: legacy 64KB handoff.md files on disk remain valid and readable.
    expect(LIVING_HANDOFF_MAX_BYTES).toBe(48 * 1024);
    expect(MAX_HANDOFF_BYTES).toBe(128 * 1024);
    const legacyContent = `# Task Handoff Archive: Legacy\n\n${"L".repeat(64 * 1024)}\n`;
    const handoffFile = taskHandoffPath(root, task.id);
    fs.writeFileSync(handoffFile, legacyContent, "utf8");
    expect(validateMarkdownContent(legacyContent, "handoff", true)).toBe(legacyContent);
    expect(readBoundedText(handoffFile, MAX_HANDOFF_BYTES)).toBe(legacyContent);
  });
});
