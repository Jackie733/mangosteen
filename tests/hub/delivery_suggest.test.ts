import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createTask,
  createTaskWorktree,
  getTask,
  initProject,
  readProjectMeta,
  recordTaskChecks,
  updateProjectConfig,
  updateTaskProviderSession,
} from "../../src/core/engine.ts";
import { buildFallbackDeliveryText, composePrBody } from "../../src/core/task_delivery.ts";
import { withProjectWriteLock } from "../../src/core/fs.ts";
import type { TaskState } from "../../src/core/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { buildDeliverySummaryPrompt, parseDeliverySuggestionFromReply } from "../../src/hub/prompt.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-delivery-suggest-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;
  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "app.ts"), "export const x = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "feat(core): init app"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "--allow-empty", "-m", "fix(hub): sample style"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

afterEach(() => {
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  }
});

function fakeTask(overrides: Partial<TaskState> = {}): TaskState {
  return {
    id: "task-abc123",
    title: "请帮我修改 x",
    messages: [],
    runs: [],
    providerSessions: {},
    ...overrides,
  } as unknown as TaskState;
}

function makeHarness(id: HarnessInfo["id"], model: string): HarnessInfo {
  return {
    id,
    label: id,
    subscription: "none",
    installed: true,
    executable: id,
    defaultModel: model,
    detectedAt: Date.now(),
    models: [{ id: model, label: model, tier: "sota", source: "detected" }],
  };
}

describe("delivery suggestion parsing", () => {
  test("parses a fenced mangosteen-delivery JSON block", () => {
    const parsed = parseDeliverySuggestionFromReply({
      replyText: "```mangosteen-delivery\n{\"subject\":\"feat(core): 更新 x\",\"body\":\"- 修改 app.ts\\n- 补充说明\"}\n```",
      fallbackSubject: "请帮我修改 x",
    });
    expect(parsed).toEqual({ subject: "feat(core): 更新 x", body: "- 修改 app.ts\n- 补充说明" });
  });

  test("parses bare JSON surrounded by prose", () => {
    const parsed = parseDeliverySuggestionFromReply({
      replyText: "这是结果：\n{\"subject\":\"fix: 修复边界\",\"body\":\"- 修复 app.ts\"}\n谢谢",
    });
    expect(parsed?.subject).toBe("fix: 修复边界");
    expect(parsed?.body).toBe("- 修复 app.ts");
  });

  test("falls back to first line when JSON is invalid", () => {
    const parsed = parseDeliverySuggestionFromReply({
      replyText: "feat: 直接标题\n- 第一行正文\n- 第二行正文",
      fallbackSubject: "兜底",
    });
    expect(parsed?.subject).toBe("feat: 直接标题");
    expect(parsed?.body).toContain("第一行正文");
  });

  test("returns null for empty output", () => {
    expect(parseDeliverySuggestionFromReply({ replyText: "  \n ", fallbackSubject: "x" })).toBeNull();
  });

  test("normalizes an over-long multi-word subject to a single line within 120 chars without trailing period", () => {
    const long = `${"word ".repeat(40)}end.`;
    const parsed = parseDeliverySuggestionFromReply({
      replyText: `\`\`\`mangosteen-delivery\n${JSON.stringify({ subject: long, body: "" })}\n\`\`\``,
    });
    expect(parsed?.subject).not.toContain("\n");
    expect(Array.from(parsed!.subject).length).toBeLessThanOrEqual(120);
    expect(parsed!.subject.endsWith(".")).toBe(false);
    expect(parsed!.subject.endsWith("。")).toBe(false);
  });

  test("dedupes body lines, caps at 8, and redacts credential-style text", () => {
    const body = [
      "- api_key=supersecretvalue123",
      "- 修改 app.ts",
      "- 修改 app.ts",
      ...Array.from({ length: 12 }, (_, i) => `- 第 ${i} 项`),
    ].join("\n");
    const parsed = parseDeliverySuggestionFromReply({
      replyText: `\`\`\`mangosteen-delivery\n${JSON.stringify({ subject: "feat: x", body })}\n\`\`\``,
    });
    const lines = parsed!.body.split("\n");
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(lines.filter((l) => l === "- 修改 app.ts").length).toBe(1);
    expect(parsed!.body).not.toContain("supersecretvalue123");
    expect(parsed!.body).toContain("[REDACTED]");
  });
});

describe("delivery summary prompt", () => {
  test("includes diff, changed files, style samples, and no-copy constraints", () => {
    const prompt = buildDeliverySummaryPrompt({
      projectRoot: "/tmp",
      codeRoot: "/tmp/code",
      task: fakeTask(),
      diffText: "diff --git a/app.ts b/app.ts\n+export const x = 2;",
      changedFiles: ["app.ts"],
      diffStats: { additions: 1, deletions: 1, filesChanged: 1 },
      baselineHead: "abc",
      codeTreeHash: "fp-1",
      recentCommitSubjects: ["feat(core): init app", "fix(hub): sample style"],
    });
    expect(prompt).toContain("app.ts");
    expect(prompt).toContain("export const x = 2;");
    expect(prompt).toContain("feat(core): init app");
    expect(prompt).toContain("NEVER copy the first user message");
    expect(prompt).toContain("sole source of truth");
    expect(prompt).toContain("mangosteen-delivery");
  });

  test("only cites checks/review when the fingerprint matches", () => {
    const task = fakeTask({
      latestChecks: {
        codeTreeHash: "other",
        results: [{ name: "Typecheck", passed: true }],
      } as unknown as TaskState["latestChecks"],
    });
    const prompt = buildDeliverySummaryPrompt({
      projectRoot: "/tmp",
      codeRoot: "/tmp/code",
      task,
      diffText: "diff",
      changedFiles: ["app.ts"],
      baselineHead: null,
      codeTreeHash: "fp-1",
    });
    expect(prompt).not.toContain("Typecheck");

    const matching = buildDeliverySummaryPrompt({
      projectRoot: "/tmp",
      codeRoot: "/tmp/code",
      task: fakeTask({
        latestChecks: {
          codeTreeHash: "fp-1",
          results: [{ name: "Typecheck", passed: true }],
        } as unknown as TaskState["latestChecks"],
      }),
      diffText: "diff",
      changedFiles: ["app.ts"],
      baselineHead: null,
      codeTreeHash: "fp-1",
    });
    expect(matching).toContain("Typecheck");
  });

  test("clips an oversized diff with a truncation marker", () => {
    const huge = "x".repeat(80_000);
    const prompt = buildDeliverySummaryPrompt({
      projectRoot: "/tmp",
      codeRoot: "/tmp/code",
      task: fakeTask(),
      diffText: huge,
      changedFiles: ["app.ts"],
      baselineHead: null,
      codeTreeHash: null,
    });
    expect(prompt).toContain("已截断中间");
    expect(prompt.length).toBeLessThan(huge.length);
  });
});

describe("deterministic fallback delivery text", () => {
  test("builds file bullets and a composed PR body with verification", () => {
    const fallback = buildFallbackDeliveryText({
      subject: "任务标题",
      files: [{ path: "app.ts", status: "M", staged: false, unstaged: true, additions: 3, deletions: 1 }],
      diffStats: { additions: 3, deletions: 1, filesChanged: 1 },
      verification: { checks: [{ name: "Typecheck", passed: true }] },
    });
    expect(fallback.subject).toBe("任务标题");
    expect(fallback.body).toBe("- `app.ts`（+3/-1）");
    expect(fallback.prBody).toContain("## 变更");
    expect(fallback.prBody).toContain("## 验证");
    expect(fallback.prBody).toContain("Typecheck：通过");
  });

  test("omits the verification section when no signal is supplied", () => {
    expect(composePrBody({ body: "- x" })).toBe("## 变更\n- x");
  });
});

describe("HubExecutor.summarizeDelivery", () => {
  function makeDeliveryDriver(capture: {
    calls: number;
    policies: string[];
    resumed?: string;
    targets: Array<{ harness: string; model: string; reasoningEffort?: string }>;
    reply: string;
    exitCode?: number;
  }): HarnessRunDriver {
    return {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: (ctx) => {
        capture.targets.push({ harness: ctx.target.harness, model: ctx.target.model, reasoningEffort: ctx.target.reasoningEffort });
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        capture.calls += 1;
        capture.policies.push(options.permissionPolicy);
        capture.resumed = options.resumedSessionId;
        const done = (async () => {
          options.onReplyText(capture.reply);
          return { exitCode: capture.exitCode ?? 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
  }

  async function setupTaskWithChange(repoRoot: string) {
    await initProject(repoRoot);
    const task = await createTask(repoRoot, { title: "请帮我修改 x" });
    const worktree = await createTaskWorktree(repoRoot, task.id);
    const wtPath = path.join(repoRoot, ".mangosteen", "worktrees", task.id);
    const codeRoot = worktree.path ?? wtPath;
    fs.writeFileSync(path.join(codeRoot, "app.ts"), "export const x = 2;\n", "utf8");
    return { task, codeRoot };
  }

  test("returns model suggestion without polluting messages, cursors, or handoff", async () => {
    const repoRoot = makeTempGitRepo();
    const { task } = await setupTaskWithChange(repoRoot);
    // Seed a provider cursor and a handoff snapshot that must survive untouched.
    await updateTaskProviderSession(repoRoot, task.id, "lead::codex::gpt", {
      harness: "codex",
      model: "gpt",
      sessionId: "sess-keep",
      lastSyncedAt: 1,
      lastDispatchId: "run-keep",
      healthy: true,
    });
    const taskDir = path.join(repoRoot, ".mangosteen", "tasks", task.id);
    const handoffPath = path.join(taskDir, "handoff.md");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(handoffPath, "ORIGINAL HANDOFF", "utf8");
    const messagesBefore = getTask(repoRoot, task.id).state.messages.length;

    const capture = {
      calls: 0,
      policies: [] as string[],
      resumed: undefined as string | undefined,
      targets: [] as Array<{ harness: string; model: string; reasoningEffort?: string }>,
      reply: "```mangosteen-delivery\n{\"subject\":\"feat(core): 更新 x 为 2\",\"body\":\"- 修改 app.ts\"}\n```",
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([makeDeliveryDriver(capture)]),
    });

    const res = await executor.summarizeDelivery(repoRoot, task.id, {
      target: { harness: "codex", model: "gpt", reasoningEffort: "low" },
    });
    expect(res.source).toBe("model");
    expect(res.subject).toBe("feat(core): 更新 x 为 2");
    expect(res.body).toBe("- 修改 app.ts");
    expect(res.prBody).toContain("## 变更");
    expect(capture.policies).toEqual(["active_review"]);
    expect(capture.resumed).toBeUndefined();
    expect(capture.targets.at(-1)).toMatchObject({ harness: "codex", model: "gpt" });

    const after = getTask(repoRoot, task.id).state;
    expect(after.messages.length).toBe(messagesBefore);
    expect(after.providerSessions["lead::codex::gpt"]?.sessionId).toBe("sess-keep");
    expect(fs.readFileSync(handoffPath, "utf8")).toBe("ORIGINAL HANDOFF");
    expect(after.runs.at(-1)).toMatchObject({ action: "summarize", dispatchReason: "delivery_suggest" });

    // Cache: same fingerprint + same target does not call the driver again; force does.
    const again = await executor.summarizeDelivery(repoRoot, task.id, {
      target: { harness: "codex", model: "gpt", reasoningEffort: "low" },
    });
    expect(again.source).toBe("model");
    expect(capture.calls).toBe(1);
    await executor.summarizeDelivery(repoRoot, task.id, {
      target: { harness: "codex", model: "gpt", reasoningEffort: "low" },
      force: true,
    });
    expect(capture.calls).toBe(2);
  });

  test("recomposes prBody from current verification on a cache hit (fingerprint unchanged)", async () => {
    const repoRoot = makeTempGitRepo();
    const { task } = await setupTaskWithChange(repoRoot);
    const capture = {
      calls: 0,
      policies: [] as string[],
      targets: [] as Array<{ harness: string; model: string; reasoningEffort?: string }>,
      reply: "```mangosteen-delivery\n{\"subject\":\"feat(core): 更新 x 为 2\",\"body\":\"- 修改 app.ts\"}\n```",
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([makeDeliveryDriver(capture)]),
    });
    const target = { harness: "codex", model: "gpt", reasoningEffort: "low" } as const;

    const first = await executor.summarizeDelivery(repoRoot, task.id, { target });
    expect(first.source).toBe("model");
    expect(first.prBody).not.toContain("## 验证");
    expect(capture.calls).toBe(1);
    const fingerprint = first.fingerprint!;
    expect(fingerprint).toBeTruthy();

    const recordChecks = (passed: boolean) =>
      recordTaskChecks(repoRoot, task.id, {
        id: `checks-${passed ? "pass" : "fail"}`,
        ranAt: Date.now(),
        codeTreeHash: fingerprint,
        allPassed: passed,
        results: [
          {
            id: "result-typecheck",
            checkId: "typecheck",
            name: "Typecheck",
            command: "bun run typecheck",
            passed,
            exitCode: passed ? 0 : 1,
            timedOut: false,
            durationMs: 1,
            outputPreview: "",
            logPath: "checks/typecheck.log",
            ranAt: Date.now(),
          },
        ],
      });

    // Same fingerprint + target: the model subject/body come from cache (no new
    // driver call), but the verification section must reflect the latest checks.
    await recordChecks(true);
    const passedAgain = await executor.summarizeDelivery(repoRoot, task.id, { target });
    expect(capture.calls).toBe(1);
    expect(passedAgain.subject).toBe(first.subject);
    expect(passedAgain.prBody).toContain("Typecheck：通过");

    await recordChecks(false);
    const failedAgain = await executor.summarizeDelivery(repoRoot, task.id, { target });
    expect(capture.calls).toBe(1);
    expect(failedAgain.prBody).toContain("Typecheck：失败");
    expect(failedAgain.prBody).not.toContain("Typecheck：通过");
  });

  test("queues (never steers) a user turn sent while a summarize run is active, then drains it", async () => {
    const repoRoot = makeTempGitRepo();
    const { task } = await setupTaskWithChange(repoRoot);
    let releaseSummarize!: () => void;
    const gate = new Promise<void>((r) => {
      releaseSummarize = r;
    });
    let calls = 0;
    let steerCalls = 0;
    const gatedDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        calls += 1;
        const isSummarizeCall = calls === 1;
        const done = (async () => {
          if (isSummarizeCall) {
            await gate;
            options.onReplyText("```mangosteen-delivery\n{\"subject\":\"feat: x\",\"body\":\"- y\"}\n```");
          } else {
            options.onReplyText("已按排队请求修改代码。");
          }
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => {
            steerCalls += 1;
            return { accepted: true, mode: "native_mid_turn" as const };
          },
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([gatedDriver]),
    });

    const pending = executor.summarizeDelivery(repoRoot, task.id, { target: { harness: "codex", model: "gpt" } });
    const deadline = Date.now() + 5_000;
    while (calls === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(calls).toBe(1);

    // A modification request sent (as a steer) during the read-only summarize
    // run must be queued for the next turn, never delivered to its session.
    const dispatched = await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "总结期间发送的修改请求",
      dispatch: "steer",
    });
    expect(dispatched.kind).toBe("queued");
    expect(steerCalls).toBe(0);

    releaseSummarize();
    const res = await pending;
    expect(res.source).toBe("model");

    // The queued turn drains after the summarize run settles and actually runs.
    const drainDeadline = Date.now() + 5_000;
    let drained = false;
    while (Date.now() < drainDeadline) {
      const messages = getTask(repoRoot, task.id).state.messages;
      if (messages.some((m) => m.text.includes("已按排队请求修改代码。"))) {
        drained = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(drained).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(steerCalls).toBe(0);
  });

  test("concurrent summarize requests start only one run; queued turn still drains afterwards", async () => {
    const repoRoot = makeTempGitRepo();
    const { task } = await setupTaskWithChange(repoRoot);
    const summarizeGates: Array<() => void> = [];
    let summarizeCalls = 0;
    let turnCalls = 0;
    let steerCalls = 0;
    const driver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const isSummarize = options.permissionPolicy === "active_review";
        if (isSummarize) summarizeCalls += 1;
        else turnCalls += 1;
        const done = (async () => {
          if (isSummarize) {
            await new Promise<void>((resolve) => {
              summarizeGates.push(resolve);
            });
            options.onReplyText("```mangosteen-delivery\n{\"subject\":\"feat: x\",\"body\":\"- y\"}\n```");
          } else {
            options.onReplyText("已按排队请求修改代码。");
          }
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => {
            steerCalls += 1;
            return { accepted: true, mode: "native_mid_turn" as const };
          },
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([driver]),
    });
    const target = { harness: "codex", model: "gpt" } as const;

    // Two tabs clicking "generate" at the same time: both pass through the
    // async pre-start steps of summarizeDelivery before either run registers
    // as active. Only one may actually start a run.
    const first = executor.summarizeDelivery(repoRoot, task.id, { target });
    const second = executor.summarizeDelivery(repoRoot, task.id, { target });
    let secondSettled = false;
    void second.then(() => {
      secondSettled = true;
    });
    const startDeadline = Date.now() + 5_000;
    // Wait until the first run has actually started and the second request
    // has settled — either rejected as busy (fixed) or started (bug).
    while (
      !(summarizeCalls >= 1 && (secondSettled || summarizeCalls >= 2)) &&
      Date.now() < startDeadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(summarizeCalls).toBeGreaterThanOrEqual(1);
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(true);

    // A modification request sent while the summarize run is active queues.
    const dispatched = await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "并发总结期间发送的修改请求",
      dispatch: "steer",
    });
    expect(dispatched.kind).toBe("queued");
    expect(steerCalls).toBe(0);

    // Release gates last-started first, so a second (incorrectly started) run
    // would finish while the first still holds the read lock — the exact
    // interleaving that used to lose the queued turn on the write lock.
    for (let i = summarizeGates.length - 1; i >= 0; i--) {
      summarizeGates[i]!();
      await new Promise((r) => setTimeout(r, 200));
    }

    const results = await Promise.all([first, second]);
    expect(summarizeCalls).toBe(1);
    expect(results.filter((r) => r.source === "model")).toHaveLength(1);
    expect(results.filter((r) => r.source === "fallback" && r.reason === "task_busy")).toHaveLength(1);

    // The queued modification must eventually execute, not be lost.
    const drainDeadline = Date.now() + 5_000;
    let drained = false;
    while (Date.now() < drainDeadline) {
      const messages = getTask(repoRoot, task.id).state.messages;
      if (messages.some((m) => m.text.includes("已按排队请求修改代码。"))) {
        drained = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(drained).toBe(true);
    expect(turnCalls).toBeGreaterThanOrEqual(1);
    expect(steerCalls).toBe(0);

    const idleDeadline = Date.now() + 5_000;
    while (executor.isTaskBusy(repoRoot, task.id) && Date.now() < idleDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
  });

  test("a turn starting before a summary keeps its task slot and executes", async () => {
    const repoRoot = makeTempGitRepo();
    const { task } = await setupTaskWithChange(repoRoot);
    const target = { harness: "codex", model: "gpt" } as const;

    const capture = {
      calls: 0,
      policies: [] as string[],
      targets: [] as Array<{ harness: string; model: string; reasoningEffort?: string }>,
      reply: "已执行修改请求。",
    };
    const driver = makeDeliveryDriver(capture);
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([{
        ...driver,
        capabilities: (ctx) => ({ ...driver.capabilities(ctx), osSandbox: "native" }),
      }]),
    });
    const startRunEntered = Promise.withResolvers<void>();
    const releaseStartRun = Promise.withResolvers<void>();
    type StartRunFn = (...args: unknown[]) => Promise<string>;
    const internalExecutor = executor as unknown as { startRunInternal: StartRunFn };
    const origStartRun = internalExecutor.startRunInternal.bind(executor);
    // Pause the first run right after dispatchTaskTurn reserves pendingRunStarts and
    // persists the user message, before activeRunByTask is registered.
    const startRunSpy = spyOn(internalExecutor, "startRunInternal").mockImplementationOnce(async (...args) => {
      startRunEntered.resolve();
      await releaseStartRun.promise;
      return origStartRun(...args);
    });
    const request = "普通会话先启动的修改请求";
    const dispatch = executor.dispatchTaskTurn(repoRoot, task.id, { text: request, dispatch: "send" });
    let summary: Awaited<ReturnType<HubExecutor["summarizeDelivery"]>>;
    try {
      await Promise.race([startRunEntered.promise, dispatch]);
      expect(executor.listActiveRuns(repoRoot)).toHaveLength(0);
      summary = await executor.summarizeDelivery(repoRoot, task.id, { target });
    } finally {
      releaseStartRun.resolve();
      startRunSpy.mockRestore();
      await dispatch;
    }

    expect(await dispatch).toMatchObject({ kind: "dispatched" });
    const deadline = Date.now() + 5_000;
    while (executor.isTaskBusy(repoRoot, task.id) && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(summary).toMatchObject({ source: "fallback", reason: "task_busy" });
    expect(capture.policies).toEqual(["write"]);
    const state = getTask(repoRoot, task.id).state;
    expect(state.messages).toContainEqual(expect.objectContaining({ role: "user", text: request }));
    expect(state.messages).toContainEqual(expect.objectContaining({ role: "assistant", text: capture.reply }));
    expect(state.queuedTurns).toHaveLength(0);
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
  });

  test("drains a turn queued during the reservation when summarize startup fails", async () => {
    const repoRoot = makeTempGitRepo();
    const { task } = await setupTaskWithChange(repoRoot);
    // Force the real startup-failure path: with the OS sandbox disabled and a
    // driver without native sandboxing, startRunInternal throws after the
    // reservation is taken but before any run is registered or spawned.
    const prevSandboxEnv = process.env.MANGOSTEEN_DISABLE_OS_SANDBOX;
    process.env.MANGOSTEEN_DISABLE_OS_SANDBOX = "1";
    let executor!: HubExecutor;
    let summarizeResolveCalls = 0;
    let turnAttachCalls = 0;
    let steerCalls = 0;
    let queuedDispatch: ReturnType<HubExecutor["dispatchTaskTurn"]> | null = null;
    const driver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: (ctx) => {
        if (ctx.action === "summarize") {
          summarizeResolveCalls += 1;
          // resolveSpawn runs synchronously while summarizeDelivery still
          // holds the startup reservation, so this dispatch
          // deterministically queues instead of steering or racing the
          // startup. The sandbox check right after this throws.
          queuedDispatch = executor.dispatchTaskTurn(repoRoot, task.id, {
            text: "总结启动失败期间发送的修改请求",
            dispatch: "steer",
          });
        }
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        turnAttachCalls += 1;
        const done = (async () => {
          options.onReplyText("已在总结启动失败后执行排队请求。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => {
            steerCalls += 1;
            return { accepted: true, mode: "native_mid_turn" as const };
          },
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([driver]),
    });

    try {
      const res = await executor.summarizeDelivery(repoRoot, task.id, {
        target: { harness: "codex", model: "gpt" },
      });
      expect(res.source).toBe("fallback");
      expect(res.reason).toBe("run_start_failed");
      expect(summarizeResolveCalls).toBe(1);

      // The modification request sent during the reservation queued (never
      // steered into the read-only summarize session).
      expect(queuedDispatch).not.toBeNull();
      const dispatched = await queuedDispatch!;
      expect(dispatched.kind).toBe("queued");
      expect(steerCalls).toBe(0);

      // With the reservation released and no completion callback to drain
      // for it, the queued turn must still be resumed and actually run.
      const drainDeadline = Date.now() + 5_000;
      let drained = false;
      while (Date.now() < drainDeadline) {
        const messages = getTask(repoRoot, task.id).state.messages;
        if (messages.some((m) => m.text.includes("已在总结启动失败后执行排队请求。"))) {
          drained = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(drained).toBe(true);
      expect(turnAttachCalls).toBeGreaterThanOrEqual(1);
      expect(steerCalls).toBe(0);

      const idleDeadline = Date.now() + 5_000;
      while (executor.isTaskBusy(repoRoot, task.id) && Date.now() < idleDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
      expect(getTask(repoRoot, task.id).state.queuedTurns).toHaveLength(0);
    } finally {
      if (prevSandboxEnv === undefined) delete process.env.MANGOSTEEN_DISABLE_OS_SANDBOX;
      else process.env.MANGOSTEEN_DISABLE_OS_SANDBOX = prevSandboxEnv;
    }
  });

  test("falls back without throwing when the driver fails", async () => {
    const repoRoot = makeTempGitRepo();
    const { task } = await setupTaskWithChange(repoRoot);
    const capture = {
      calls: 0,
      policies: [] as string[],
      targets: [] as Array<{ harness: string; model: string; reasoningEffort?: string }>,
      reply: "",
      exitCode: 3,
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([makeDeliveryDriver(capture)]),
    });
    const res = await executor.summarizeDelivery(repoRoot, task.id);
    expect(res.source).toBe("fallback");
    expect(res.subject).toBe("请帮我修改 x");
    expect(res.body).toContain("app.ts");
    expect(getTask(repoRoot, task.id).state.attentionReason).toBeNull();
  });

  test("times out to fallback and reports task_busy while another run is active", async () => {
    const repoRoot = makeTempGitRepo();
    const { task } = await setupTaskWithChange(repoRoot);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const hangingDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        calls += 1;
        const done = (async () => {
          await gate;
          options.onReplyText("```mangosteen-delivery\n{\"subject\":\"feat: late\",\"body\":\"- x\"}\n```");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([hangingDriver]),
    });

    // Hard timeout (scaled down from the 60s production default) resolves to fallback.
    const timedOut = await executor.summarizeDelivery(repoRoot, task.id, { timeoutMs: 300 });
    expect(timedOut.source).toBe("fallback");
    expect(timedOut.reason).toBe("timeout");
    release();

    // While a normal turn occupies the task, summarize short-circuits without starting a run.
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const busyDriver: HarnessRunDriver = {
      ...hangingDriver,
      attach: (_child, options) => {
        calls += 1;
        const done = (async () => {
          await turnGate;
          options.onReplyText("已完成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const busyExecutor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([busyDriver]),
    });
    await busyExecutor.dispatchTaskTurn(repoRoot, task.id, { text: "继续修改" });
    const callsWhileBusy = calls;
    const busy = await busyExecutor.summarizeDelivery(repoRoot, task.id);
    expect(busy.source).toBe("fallback");
    expect(busy.reason).toBe("task_busy");
    expect(calls).toBe(callsWhileBusy);
    releaseTurn();
    await new Promise((r) => setTimeout(r, 300));
  });

  test.each(["handshake", "downgrade startup"] as const)("drains the queued turn after timeout during %s", async (phase) => {
    const repoRoot = makeTempGitRepo();
    const { task } = await setupTaskWithChange(repoRoot);
    const handshakeStarted = Promise.withResolvers<void>();
    const handshakeResult = Promise.withResolvers<{ exitCode: number; handshakeFailed: boolean }>();
    const downgradeStarting = Promise.withResolvers<void>();
    const releaseProjectLock = Promise.withResolvers<void>();
    let projectLock: Promise<void> | undefined;
    const capture = {
      calls: 0,
      policies: [] as string[],
      targets: [] as Array<{ harness: string; model: string; reasoningEffort?: string }>,
      reply: "已执行总结超时期间排队的修改。",
    };
    const headless = makeDeliveryDriver(capture);
    const fallbackDriver: HarnessRunDriver = {
      ...headless,
      capabilities: (ctx) => ({ ...headless.capabilities(ctx), osSandbox: "native" }),
      resolveSpawn: (ctx) => {
        if (phase === "downgrade startup" && ctx.action === "summarize") {
          // Pause the downgrade after it acquires the code lock, before it can start the process.
          projectLock = withProjectWriteLock(repoRoot, async () => {
            downgradeStarting.resolve();
            await releaseProjectLock.promise;
          });
        }
        return headless.resolveSpawn(ctx);
      },
    };
    const protocol: HarnessRunDriver = {
      ...headless,
      id: "codex_app_server",
      canHandle: (ctx) => ctx.action === "summarize" && !ctx.disableRpcStdio,
      capabilities: (ctx) => ({ ...headless.capabilities(ctx), osSandbox: "native" }),
      attach: () => {
        handshakeStarted.resolve();
        return {
          driverId: "codex_app_server",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: true },
          done: handshakeResult.promise,
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([protocol, fallbackDriver]),
    });
    const summary = executor.summarizeDelivery(repoRoot, task.id, { timeoutMs: phase === "handshake" ? 50 : 1_500 });
    const failedHandshake = { exitCode: 1, handshakeFailed: true };
    try {
      await Promise.race([handshakeStarted.promise, summary]);
      expect(await executor.dispatchTaskTurn(repoRoot, task.id, {
        text: "总结握手期间发送的修改请求",
      })).toMatchObject({ kind: "queued" });
      if (phase === "downgrade startup") {
        handshakeResult.resolve(failedHandshake);
        expect(await Promise.race([downgradeStarting.promise.then(() => true), summary])).toBe(true);
      }
      expect(await summary).toMatchObject({ source: "fallback", reason: "timeout" });
    } finally {
      // The protocol driver reports a failed handshake when the terminated process exits.
      handshakeResult.resolve(failedHandshake);
      releaseProjectLock.resolve();
      await projectLock;
    }

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const { messages } = getTask(repoRoot, task.id).state;
      if (messages.some((message) => message.role === "assistant" && message.text === capture.reply) &&
          !executor.isTaskBusy(repoRoot, task.id)) break;
      await Bun.sleep(10);
    }
    expect(capture.policies).toEqual(["write"]);
    const state = getTask(repoRoot, task.id).state;
    const summarizeRuns = state.runs.filter((run) => run.action === "summarize");
    expect(summarizeRuns).toHaveLength(phase === "handshake" ? 1 : 2);
    expect(summarizeRuns.at(-1)).toMatchObject({ status: "failed", errorSummary: "运行超时" });
    expect(state.messages).toContainEqual(expect.objectContaining({ role: "assistant", text: capture.reply }));
    expect(state.queuedTurns).toHaveLength(0);
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
  });

  test("resolves model chain: explicit target beats conversation model", async () => {
    const repoRoot = makeTempGitRepo();
    const { task } = await setupTaskWithChange(repoRoot);
    // Seed a prior conversation run on a specific model.
    const { upsertTaskRun } = await import("../../src/core/engine.ts");
    await upsertTaskRun(repoRoot, task.id, {
      id: "run-conv01",
      taskId: task.id,
      action: "turn",
      harness: "codex",
      model: "conv-model",
      status: "succeeded",
      startedAt: 1,
      endedAt: 2,
      exitCode: 0,
      durationMs: 1,
      logPath: "runs/run-conv01.log",
    });

    const capture = {
      calls: 0,
      policies: [] as string[],
      targets: [] as Array<{ harness: string; model: string; reasoningEffort?: string }>,
      reply: "```mangosteen-delivery\n{\"subject\":\"feat: x\",\"body\":\"- y\"}\n```",
    };
    const executor = new HubExecutor({
      initialHarnesses: [makeHarness("codex", "gpt")],
      driverRegistry: new RunDriverRegistry([makeDeliveryDriver(capture)]),
    });

    await executor.summarizeDelivery(repoRoot, task.id);
    expect(capture.targets.at(-1)?.model).toBe("conv-model");

    await executor.summarizeDelivery(repoRoot, task.id, { target: { harness: "codex", model: "explicit-model" }, force: true });
    expect(capture.targets.at(-1)?.model).toBe("explicit-model");
  });
});
