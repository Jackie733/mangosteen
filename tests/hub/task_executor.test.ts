import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createTask,
  createTaskWorktree,
  getTask,
  initProject,
  updateProjectConfig,
  updateTaskProviderSession,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import { withProjectWriteLock } from "../../src/core/fs.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { AGY_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { isOsSandboxAvailable } from "../../src/hub/sandbox_guard.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import type { HarnessInfo, ReasoningEffort } from "../../src/hub/types.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-v7-hub-"));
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
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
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

async function waitForIdle(executor: HubExecutor, repoRoot: string, completed = () => true): Promise<void> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (executor.getActiveTaskIdsForRoot(repoRoot).size === 0) {
      await new Promise((r) => setTimeout(r, 40));
      if (executor.getActiveTaskIdsForRoot(repoRoot).size === 0 && completed()) return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for executor to become idle");
}

function makeHydrogenHarness(overrides: {
  installed?: boolean;
  efforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
} = {}): HarnessInfo {
  const installed = overrides.installed ?? true;
  const efforts = overrides.efforts ?? ["low", "medium", "high"];
  const effortVariants: Partial<Record<ReasoningEffort, string>> = {};
  for (const effort of efforts) effortVariants[effort] = `gemini-4-hydrogen-${effort}`;
  return {
    id: "agy",
    label: "AGY",
    subscription: "none",
    installed,
    executable: installed ? "agy" : null,
    defaultModel: installed ? "gemini-4-hydrogen" : null,
    detectedAt: Date.now(),
    models: installed
      ? [{
          id: "gemini-4-hydrogen",
          label: "Gemini 4 Hydrogen",
          tier: "sota",
          source: "detected",
          supportedEfforts: efforts,
          defaultEffort: overrides.defaultEffort ?? "high",
          effortVariants,
        }]
      : [],
  };
}

function makeCodexHarness(installed = true): HarnessInfo {
  return {
    id: "codex",
    label: "Codex",
    subscription: "none",
    installed,
    executable: installed ? "codex" : null,
    models: [],
    defaultModel: installed ? "gpt" : null,
    detectedAt: Date.now(),
  };
}

function makeNoopMockDriver(): HarnessRunDriver {
  return {
    id: "headless_cli",
    canHandle: () => true,
    resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
    capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
    attach: (_child, options) => {
      const done = (async () => {
        options.onReplyText(options.permissionPolicy === "active_review" ? "审查完成。" : "已完成。");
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
}

function makeArgCaptureDriver(capture: {
  args?: string[];
  action?: string;
  resumedSessionId?: string;
  selectedModel?: string;
  selectedEffort?: string;
  hadBuilt?: boolean;
}): HarnessRunDriver {
  return {
    id: "acp",
    canHandle: () => true,
    resolveSpawn: (ctx) => {
      capture.args = ctx.built?.args;
      capture.hadBuilt = ctx.built !== undefined;
      capture.action = ctx.action;
      capture.resumedSessionId = ctx.resumedSessionId;
      const modelInfo =
        ctx.targetHarnessInfo?.models.find((m) => m.id === ctx.target.model) ??
        ctx.targetHarnessInfo?.models.find(
          (m) => m.effortVariants && Object.values(m.effortVariants).includes(ctx.target.model),
        );
      const selection = AGY_ACP_PROFILE.resolveConfigSelection?.(ctx.target, modelInfo);
      capture.selectedModel = selection?.model;
      capture.selectedEffort = selection?.reasoningEffort;
      return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
    },
    capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
    attach: (_child, options) => {
      const done = (async () => {
        options.onReplyText(options.permissionPolicy === "active_review" ? "审查完成。" : "已完成。");
        return { exitCode: 0 };
      })();
      return {
        driverId: "acp",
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

describe("Mangosteen v7 L1 HubExecutor", () => {
  test("Plan refuses to launch when the required system sandbox is disabled", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot);
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([makeNoopMockDriver()]),
    });
    const previous = process.env.MANGOSTEEN_DISABLE_OS_SANDBOX;
    process.env.MANGOSTEEN_DISABLE_OS_SANDBOX = "1";
    try {
      await expect(executor.dispatchTaskTurn(repoRoot, task.id, { text: "/plan inspect app" }))
        .rejects.toThrow("所需系统沙箱不可用");
      expect(getTask(repoRoot, task.id).state.runs).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.MANGOSTEEN_DISABLE_OS_SANDBOX;
      else process.env.MANGOSTEEN_DISABLE_OS_SANDBOX = previous;
    }
  });

  test.skipIf(!isOsSandboxAvailable()).each(["app-server", "CLI fallback"])(
    "Codex Plan can read source and create or update plan.md but cannot modify source (%s)",
    async (transport) => {
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot);
      const task = await createTask(repoRoot);
      const worktree = await createTaskWorktree(repoRoot, task.id);
      const executable = path.join(path.dirname(repoRoot), "codex");
      const planPath = path.join(repoRoot, ".mangosteen", "tasks", task.id, "plan.md");
      const useFallback = transport === "CLI fallback";
      fs.writeFileSync(executable, `#!/usr/bin/env bun
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const send = (message) => console.log(JSON.stringify(message));
function savePlan(cwd) {
  const source = Bun.spawnSync(["cat", "app.ts"], { cwd });
  if (source.exitCode !== 0) throw new Error(source.stderr.toString());
  for (const src of new Set([join(cwd, "app.ts"), ${JSON.stringify(path.join(repoRoot, "app.ts"))}])) {
    try {
      appendFileSync(src, "// Plan must not be able to write this\\n");
    } catch (error) {
      if (["EROFS", "EACCES", "EPERM"].includes(error.code)) continue;
      throw error;
    }
    throw new Error("Plan source is writable: " + src);
  }
  appendFileSync(${JSON.stringify(planPath)}, "- Inspect " + source.stdout.toString());
}
if (process.argv[2] === "exec") {
  if (!process.argv.includes("--dangerously-bypass-approvals-and-sandbox")) process.exit(2);
  savePlan(process.cwd());
  send({ type: "thread.started", thread_id: "fixture-headless-thread" });
  send({ type: "turn.completed" });
  process.exit(0);
}
if (${useFallback}) process.exit(1);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({ id, result: {} });
  } else if (method === "thread/start" || method === "thread/resume") {
    send({ id, result: { thread: { id: "fixture-rpc-thread" } } });
  } else if (method === "turn/start") {
    const noNativeCommandApprovals =
      params.approvalPolicy === "never" ||
      (params.approvalPolicy &&
        typeof params.approvalPolicy === "object" &&
        params.approvalPolicy.granular &&
        params.approvalPolicy.granular.sandbox_approval === false &&
        params.approvalPolicy.granular.rules === false &&
        params.approvalPolicy.granular.skill_approval === false &&
        params.approvalPolicy.granular.request_permissions === false);
    if (params.sandboxPolicy.type !== "externalSandbox" || !noNativeCommandApprovals) {
      throw new Error("Plan should use only the external sandbox");
    }
    savePlan(params.cwd);
    send({ id, result: { turn: { id: "plan-turn" } } });
    send({ method: "turn/completed", params: { turn: { status: "completed" } } });
  }
}
`, { mode: 0o755 });
      const executor = new HubExecutor({ initialHarnesses: [{ ...makeCodexHarness(), executable }] });
      const runnerOverride = { harness: "codex", model: "gpt" } as const;
      await executor.dispatchTaskTurn(repoRoot, task.id, { mode: "plan", text: "Inspect app", runnerOverride });
      await waitForIdle(executor, repoRoot);
      await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/plan verify app", runnerOverride });
      await waitForIdle(executor, repoRoot);

      const { state, planMarkdown } = getTask(repoRoot, task.id);
      expect(state.attentionReason).toBeNull();
      expect(state.runs.map(({ status }) => status)).toEqual(useFallback
        ? ["failed", "succeeded", "failed", "succeeded"]
        : ["succeeded", "succeeded"]);
      const successfulPlans = state.runs.filter(({ status }) => status === "succeeded");
      expect(successfulPlans.map(({ action, handoffMode }) => [action, handoffMode])).toEqual([
        ["plan", useFallback ? "fresh_handoff" : "first_run"],
        ["plan", "native_resume"],
      ]);
      expect(planMarkdown).toBe("- Inspect export const x = 1;\n".repeat(2));
      for (const root of [repoRoot, worktree.path!]) {
        expect(fs.readFileSync(path.join(root, "app.ts"), "utf8")).toBe("export const x = 1;\n");
      }
    },
  );

  test("runs auto-heal without auto-review after checks pass, and uses the selected model for manual /review", async () => {
    const repoRoot = makeTempGitRepo();
    const reviewer = { harness: "agy", model: "review-model", reasoningEffort: "medium" } as const;
    const conversationModel = { harness: "codex", model: "chosen-model", reasoningEffort: "high" } as const;
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "check", name: "Check x", command: "grep -q 'x = 3' app.ts", runOnAutoCheck: true }] },
      automation: { autoCheck: true, autoHeal: true },
    });

    let codingRuns = 0;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const isReview = options.permissionPolicy === "active_review";
        const done = (async () => {
          if (!isReview) {
            codingRuns += 1;
            const value = codingRuns === 1 ? 2 : 3;
            fs.writeFileSync(path.join(options.cwd, "app.ts"), `export const x = ${value};\n`, "utf8");
            options.onReplyText(`已将 x 更新为 ${value}。`);
          } else {
            options.onReplyText(
              [
                "发现一个高危边界问题，建议人类决定是否修复。",
                "```mangosteen-review",
                JSON.stringify({
                  verdict: "block",
                  summary: "缺少边界校验",
                  findings: [{ id: "F-1", severity: "high", title: "x 未做范围校验" }],
                }),
                "```",
              ].join("\n"),
            );
          }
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

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const task = await createTask(repoRoot, { title: "Update x", tier: "sota" });
    await createTaskWorktree(repoRoot, task.id);

    const res = await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "把 x 改成 2",
      runnerOverride: conversationModel,
    });
    expect(res.kind).toBe("dispatched");
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestChecks?.allPassed));

    // The failed check triggers one heal, then hands control back to the user without auto-review.
    const afterHeal = getTask(repoRoot, task.id);
    expect(afterHeal.state.runs.map(({ action, harness, model, reasoningEffort }) => ({
      action, harness, model, reasoningEffort,
    }))).toEqual([
      { action: "turn", ...conversationModel },
      { action: "heal", ...conversationModel },
    ]);
    expect(afterHeal.state.latestChecks?.allPassed).toBe(true);
    expect(afterHeal.state.latestReview).toBeNull();
    expect(afterHeal.state.messages.some((m) => m.role === "assistant" && m.text.includes("更新为"))).toBe(true);

    // Manual /review with an explicit model uses that exact selected model and never auto-fixes on block.
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "/review",
      runnerOverride: reviewer,
    });
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestReview));
    const afterReview = getTask(repoRoot, task.id);
    expect(afterReview.state.runs.at(-1)).toMatchObject({ action: "review", ...reviewer });
    expect(afterReview.state.latestReview?.verdict).toBe("block");
    expect(afterReview.derivedStatus).toBe("review_concern");
    expect(afterReview.state.messages.some((m) => m.role === "reviewer" && m.reviewReport?.verdict === "block")).toBe(true);

    // Manual /review without runnerOverride falls back to the recent conversation model.
    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/review" });
    await waitForIdle(executor, repoRoot);
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({ action: "review", ...conversationModel });

    // Following normal turn continues with the conversation model (not the reviewer model).
    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "继续" });
    await waitForIdle(executor, repoRoot);
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({ action: "turn", ...conversationModel });
  });

  test("resolves an AGY variant id on manual /review to its configured thinking depth", async () => {
    const repoRoot = makeTempGitRepo();
    const configuredReviewer = { harness: "agy", model: "gemini-4-hydrogen-low" } as const;
    await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const harnesses: HarnessInfo[] = [
      {
        id: "agy",
        label: "AGY",
        subscription: "none",
        installed: true,
        executable: "agy",
        defaultModel: "gemini-4-hydrogen",
        detectedAt: Date.now(),
        models: [
          {
            id: "gemini-4-hydrogen",
            label: "Gemini 4 Hydrogen",
            tier: "sota",
            source: "detected",
            supportedEfforts: ["low", "medium", "high"],
            defaultEffort: "high",
            effortVariants: {
              low: "gemini-4-hydrogen-low",
              medium: "gemini-4-hydrogen-medium",
              high: "gemini-4-hydrogen-high",
            },
          },
        ],
      },
    ];

    const capture: {
      args?: string[];
      action?: string;
      resumedSessionId?: string;
      selectedModel?: string;
      selectedEffort?: string;
      hadBuilt?: boolean;
    } = {};

    const executor = new HubExecutor({
      initialHarnesses: harnesses,
      driverRegistry: new RunDriverRegistry([makeArgCaptureDriver(capture)]),
    });
    const task = await createTask(repoRoot, { title: "Variant reviewer" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "/review",
      runnerOverride: configuredReviewer,
    });
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestReview));

    // The run records the family model plus the effort implied by the selected variant id.
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({
      action: "review",
      harness: "agy",
      model: "gemini-4-hydrogen",
      reasoningEffort: "low",
    });
    // AGY is protocol-only (no legacy headless built command) and maps to ACP base model + thought_level.
    expect(capture.hadBuilt).toBe(false);
    expect(capture.selectedModel).toBe("gemini-4-hydrogen");
    expect(capture.selectedEffort).toBe("low");
  });

  test("dispatches the explicitly selected model while the initial catalog probe is pending", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });
    const task = await createTask(repoRoot, { title: "Dispatch while discovery is pending" });
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<HarnessInfo[]>();
    const executor = new HubExecutor({
      harnessProbe: () => {
        started.resolve();
        return pending.promise;
      },
      driverRegistry: new RunDriverRegistry([makeNoopMockDriver()]),
    });
    const selected = { harness: "agy", model: "new-model-not-in-catalog" } as const;
    const refresh = executor.refreshHarnesses();
    try {
      await started.promise;
      const dispatch = await executor.dispatchTaskTurn(repoRoot, task.id, {
        text: "Run with the selected model",
        runnerOverride: selected,
      });
      await waitForIdle(executor, repoRoot, () =>
        getTask(repoRoot, task.id).state.runs.some((run) => run.id === dispatch.runId && run.status === "succeeded"),
      );
      expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject(selected);
    } finally {
      pending.resolve([makeHydrogenHarness()]);
      await refresh;
      await executor.shutdownAll();
    }
  });

  test("resumes a historical AGY variant conversation at its implied thinking depth", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const task = await createTask(repoRoot, { title: "Historical variant turn" });
    await createTaskWorktree(repoRoot, task.id);
    // Simulate a run recorded before variant resolution existed: variant id, no separate depth.
    await upsertTaskRun(repoRoot, task.id, {
      id: "run-historical",
      taskId: task.id,
      action: "turn",
      harness: "agy",
      model: "gemini-4-hydrogen-low",
      status: "succeeded",
      startedAt: Date.now() - 2_000,
      endedAt: Date.now() - 1_000,
      exitCode: 0,
      durationMs: 1_000,
      logPath: "runs/run-historical.log",
    });
    // The old code keyed the cursor by the variant id; the normalized family key is absent.
    await updateTaskProviderSession(repoRoot, task.id, "lead::agy::gemini-4-hydrogen-low", {
      harness: "agy",
      model: "gemini-4-hydrogen-low",
      sessionId: "sess-legacy-agy",
      lastSyncedMessageId: "msg-historical",
      lastSyncedRunId: "run-historical",
      lastSyncedAt: Date.now() - 1_000,
      lastDispatchId: "run-historical",
      healthy: true,
    });

    const capture: {
      args?: string[];
      action?: string;
      resumedSessionId?: string;
      selectedModel?: string;
      selectedEffort?: string;
      hadBuilt?: boolean;
    } = {};
    const executor = new HubExecutor({
      initialHarnesses: [makeHydrogenHarness()],
      driverRegistry: new RunDriverRegistry([makeArgCaptureDriver(capture)]),
    });

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "继续" });
    await waitForIdle(executor, repoRoot, () =>
      getTask(repoRoot, task.id).state.runs.some((run) => run.id !== "run-historical" && run.action === "turn"),
    );

    expect(capture.action).toBe("turn");
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({
      action: "turn",
      harness: "agy",
      model: "gemini-4-hydrogen",
      reasoningEffort: "low",
      handoffMode: "native_resume",
    });
    // The legacy cursor resumes the original native session via ACP at the implied depth.
    expect(capture.hadBuilt).toBe(false);
    expect(capture.resumedSessionId).toBe("sess-legacy-agy");
    expect(capture.selectedModel).toBe("gemini-4-hydrogen");
    expect(capture.selectedEffort).toBe("low");
  });

  test("resumes an AGY conversation keyed by the default effort variant when no depth is configured", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const task = await createTask(repoRoot, { title: "Default variant turn" });
    await createTaskWorktree(repoRoot, task.id);
    // A prior run recorded the family model without a separate depth; the CLI actually launched
    // the default (high) variant and keyed its cursor by that variant id.
    await upsertTaskRun(repoRoot, task.id, {
      id: "run-family-default",
      taskId: task.id,
      action: "turn",
      harness: "agy",
      model: "gemini-4-hydrogen",
      status: "succeeded",
      startedAt: Date.now() - 2_000,
      endedAt: Date.now() - 1_000,
      exitCode: 0,
      durationMs: 1_000,
      logPath: "runs/run-family-default.log",
    });
    await updateTaskProviderSession(repoRoot, task.id, "lead::agy::gemini-4-hydrogen-high", {
      harness: "agy",
      model: "gemini-4-hydrogen-high",
      sessionId: "sess-default-agy",
      lastSyncedMessageId: "msg-default",
      lastSyncedRunId: "run-family-default",
      lastSyncedAt: Date.now() - 1_000,
      lastDispatchId: "run-family-default",
      healthy: true,
    });

    const capture: {
      args?: string[];
      action?: string;
      resumedSessionId?: string;
      selectedModel?: string;
      selectedEffort?: string;
      hadBuilt?: boolean;
    } = {};
    const executor = new HubExecutor({
      initialHarnesses: [makeHydrogenHarness()],
      driverRegistry: new RunDriverRegistry([makeArgCaptureDriver(capture)]),
    });

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "继续" });
    await waitForIdle(executor, repoRoot, () =>
      getTask(repoRoot, task.id).state.runs.some((run) => run.id !== "run-family-default" && run.action === "turn"),
    );

    expect(capture.action).toBe("turn");
    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({
      action: "turn",
      harness: "agy",
      model: "gemini-4-hydrogen",
      handoffMode: "native_resume",
    });
    // The cursor lookup must find the default variant key and resume that native session via ACP.
    expect(capture.hadBuilt).toBe(false);
    expect(capture.resumedSessionId).toBe("sess-default-agy");
    expect(capture.selectedModel).toBe("gemini-4-hydrogen");
    expect(capture.selectedEffort).toBe("high");
  });

  test("clamps a manual /review depth to the current AGY variant range", async () => {
    const repoRoot = makeTempGitRepo();
    const configuredReviewer = {
      harness: "agy",
      model: "gemini-4-hydrogen-low",
      reasoningEffort: "minimal",
    } as const;
    await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const capture: {
      args?: string[];
      action?: string;
      resumedSessionId?: string;
      selectedModel?: string;
      selectedEffort?: string;
      hadBuilt?: boolean;
    } = {};
    const executor = new HubExecutor({
      // The current catalog only supports low and high; `minimal` must adapt to low.
      initialHarnesses: [makeHydrogenHarness({ efforts: ["low", "high"], defaultEffort: "high" })],
      driverRegistry: new RunDriverRegistry([makeArgCaptureDriver(capture)]),
    });
    const task = await createTask(repoRoot, { title: "Clamped reviewer depth" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "/review",
      runnerOverride: configuredReviewer,
    });
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestReview));

    expect(getTask(repoRoot, task.id).state.runs.at(-1)).toMatchObject({
      action: "review",
      harness: "agy",
      model: "gemini-4-hydrogen",
      reasoningEffort: "low",
    });
    expect(capture.hadBuilt).toBe(false);
    expect(capture.selectedModel).toBe("gemini-4-hydrogen");
    expect(capture.selectedEffort).toBe("low");
  });

  test("handles /check, /compact, and queues a Plan steer during an Auto run", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "ok", name: "Smoke", command: "echo hi", runOnAutoCheck: true }] },
      automation: { autoCheck: false, autoHeal: false },
    });

    let releaseFirstRun!: () => void;
    let runNumber = 0;
    const seenPrompts: string[] = [];

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        runNumber += 1;
        seenPrompts.push(options.prompt);
        const currentNum = runNumber;
        const done = (async () => {
          if (currentNum === 1) {
            await new Promise<void>((r) => {
              releaseFirstRun = r;
            });
          }
          options.onReplyText(`reply-${currentNum}`);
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

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const task = await createTask(repoRoot);
    await createTaskWorktree(repoRoot, task.id);

    // 1. /check executes directly with zero LLM calls.
    const chk = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/check" });
    expect(chk.kind).toBe("checks");
    expect(chk.checksAllPassed).toBe(true);

    // A Plan message cannot steer the active Full Access run; it must get its own sandbox.
    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "第一条指令" });
    const queued = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "第二条排队指令", mode: "plan", dispatch: "steer" });
    expect(queued.kind).toBe("queued");

    releaseFirstRun();
    await waitForIdle(executor, repoRoot);

    expect(runNumber).toBe(2);
    expect(seenPrompts[1]).toContain("第二条排队指令");
    expect(getTask(repoRoot, task.id).state.runs.map(({ action }) => action)).toEqual(["turn", "plan"]);

    // 3. /compact clears provider sessions and records compacted summary.
    const comp = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/compact" });
    expect(comp.kind).toBe("compacted");
    const afterCompact = getTask(repoRoot, task.id);
    expect(afterCompact.state.compactedSummary).toContain("Compacted");
    expect(Object.keys(afterCompact.state.providerSessions)).toEqual([]);
  });

  test("broadcasts pipeline phases before run.ended and finishes cleanly after checks pass (no auto-review)", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: {
        commands: [
          { id: "slow-one", name: "SlowOne", command: "sleep 0.3 && echo one", runOnAutoCheck: true },
          { id: "slow-two", name: "SlowTwo", command: "sleep 0.3 && echo two", runOnAutoCheck: true },
        ],
      },
      automation: { autoCheck: true, autoHeal: false },
    });

    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        const done = (async () => {
          fs.writeFileSync(path.join(options.cwd, "app.ts"), "export const x = 2;\n", "utf8");
          options.onReplyText("已修改。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities,
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const events: Array<Record<string, unknown>> = [];
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => events.push(ev),
    });
    const task = await createTask(repoRoot, { title: "Pipeline phases" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "把 x 改成 2" });
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestChecks));

    const firstRun = (events.find((e) => e.type === "run.started")!.run as { id: string }).id;
    const endedIdx = events.findIndex((e) => e.type === "run.ended");
    const phaseIdx = (pred: (e: Record<string, unknown>) => boolean) => events.findIndex(pred);
    const isPhase = (phase: string) => (e: Record<string, unknown>) =>
      e.type === "pipeline.phase" && e.phase === phase && e.sourceRunId === firstRun;

    // WIP and the checks phase are already announced before the main run.ended;
    // the per-check name arrives when the first check command actually starts.
    expect(phaseIdx(isPhase("wip"))).toBeGreaterThanOrEqual(0);
    expect(phaseIdx(isPhase("wip"))).toBeLessThan(endedIdx);
    expect(phaseIdx(isPhase("checks"))).toBeLessThan(endedIdx);
    expect(phaseIdx((e) => isPhase("checks")(e) && e.checkName === "SlowOne")).toBeGreaterThan(endedIdx);
    // Per-check names follow actual execution order.
    const checkNames = events
      .filter((e) => isPhase("checks")(e) && typeof e.checkName === "string")
      .map((e) => e.checkName);
    expect(checkNames).toEqual(["SlowOne", "SlowTwo"]);
    // No automatic review run is launched after checks pass.
    expect(events.some((e) => e.type === "run.started" && (e.run as { action?: string })?.action === "review")).toBe(false);
    expect(events.some((e) => e.type === "pipeline.phase" && e.phase === null && e.sourceRunId === firstRun)).toBe(true);

    expect(executor.getPipelinePhase(repoRoot, task.id)).toBeNull();
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
    expect(executor.getRuntimeSignalsForRoot(repoRoot).get(task.id)).toBeUndefined();
    expect(getTask(repoRoot, task.id).state.latestChecks?.allPassed).toBe(true);
    expect(getTask(repoRoot, task.id).state.latestReview).toBeNull();
  });

  test("keeps a checks phase visible while slow checks run and clears it afterwards (checks-only)", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "slow", name: "SlowOnly", command: "sleep 1.2 && echo ok", runOnAutoCheck: true }] },
      automation: { autoCheck: true, autoHeal: false },
    });
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => ({
        driverId: "headless_cli",
        capabilities,
        done: (async () => {
          fs.writeFileSync(path.join(options.cwd, "app.ts"), "export const x = 5;\n", "utf8");
          options.onReplyText("已修改。");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
        flush: () => {},
        readReplyTail: () => "",
      }),
    };
    const events: Array<Record<string, unknown>> = [];
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => events.push(ev),
    });
    const task = await createTask(repoRoot, { title: "Checks only" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "修改" });
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      !(
        executor.getPipelinePhase(repoRoot, task.id)?.phase === "checks" &&
        executor.getPipelinePhase(repoRoot, task.id)?.checkName === "SlowOnly"
      )
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const midPhase = executor.getPipelinePhase(repoRoot, task.id);
    expect(midPhase?.phase).toBe("checks");
    expect(midPhase?.checkName).toBe("SlowOnly");
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(true);

    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestChecks));
    const firstRun = (events.find((e) => e.type === "run.started")!.run as { id: string }).id;
    expect(
      events.some((e) => e.type === "pipeline.phase" && e.phase === null && e.sourceRunId === firstRun),
    ).toBe(true);
    expect(executor.getPipelinePhase(repoRoot, task.id)).toBeNull();
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
    expect(executor.getRuntimeSignalsForRoot(repoRoot).get(task.id)).toBeUndefined();
  });

  test("shows no checks phase when the run changed no code", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "ok", name: "Ok", command: "echo ok", runOnAutoCheck: true }] },
      automation: { autoCheck: true, autoHeal: false },
    });
    const events: Array<Record<string, unknown>> = [];
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([makeNoopMockDriver()]),
      onBroadcast: (ev) => events.push(ev),
    });
    const task = await createTask(repoRoot, { title: "No change" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "只聊聊" });
    await waitForIdle(executor, repoRoot);

    const phases = events.filter((e) => e.type === "pipeline.phase").map((e) => e.phase);
    expect(phases).not.toContain("checks");
    expect(executor.getPipelinePhase(repoRoot, task.id)).toBeNull();
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
  });

  test("clears the phase when heal preparation throws", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "fail", name: "Fail", command: "exit 1", runOnAutoCheck: true }] },
      automation: { autoCheck: true, autoHeal: true },
    });
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: (ctx) => {
        if (ctx.action === "heal") throw new Error("heal prepare boom");
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => capabilities,
      attach: (_child, options) => ({
        driverId: "headless_cli",
        capabilities,
        done: (async () => {
          fs.writeFileSync(path.join(options.cwd, "app.ts"), "export const x = 9;\n", "utf8");
          options.onReplyText("已修改。");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
        flush: () => {},
        readReplyTail: () => "",
      }),
    };
    const events: Array<Record<string, unknown>> = [];
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => events.push(ev),
    });
    const task = await createTask(repoRoot, { title: "Heal boom" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "修改" });
    await waitForIdle(executor, repoRoot);

    const firstRun = (events.find((e) => e.type === "run.started")!.run as { id: string }).id;
    expect(events.some((e) => e.type === "pipeline.phase" && e.phase === "heal_prepare" && e.sourceRunId === firstRun)).toBe(true);
    expect(events.some((e) => e.type === "pipeline.phase" && e.phase === null && e.sourceRunId === firstRun)).toBe(true);
    expect(executor.getPipelinePhase(repoRoot, task.id)).toBeNull();
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
  });

  test("keeps a heal_prepare phase visible during auto-heal preparation until the heal run starts", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "healed", name: "Healed", command: "grep -q healed app.ts", runOnAutoCheck: true }] },
      automation: { autoCheck: true, autoHeal: true },
    });

    const healLockGate = Promise.withResolvers<void>();
    const healPrepareEntered = Promise.withResolvers<void>();
    let holdLockPromise: Promise<void> | undefined;
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    let attachCount = 0;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        attachCount += 1;
        const isHeal = attachCount > 1;
        return {
          driverId: "headless_cli",
          capabilities,
          done: (async () => {
            fs.writeFileSync(
              path.join(options.cwd, "app.ts"),
              isHeal ? "export const x = 'healed';\n" : "export const x = 2;\n",
              "utf8",
            );
            options.onReplyText(isHeal ? "已修复。" : "已修改。");
            return { exitCode: 0 };
          })(),
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const events: Array<Record<string, unknown>> = [];
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => {
        events.push(ev);
        if (ev.type === "pipeline.phase" && ev.phase === "heal_prepare" && !holdLockPromise) {
          // Hold the project write lock synchronously as heal_prepare is broadcast so the
          // heal run pauses inside upsertTaskRun before emitting run.started.
          holdLockPromise = withProjectWriteLock(repoRoot, async () => {
            healPrepareEntered.resolve();
            await healLockGate.promise;
          });
        }
      },
    });
    const task = await createTask(repoRoot, { title: "Heal prepare" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "修改" });
    await Promise.race([
      healPrepareEntered.promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for heal preparation")), 8000)),
    ]);

    // While heal preparation is held open there is no active run, yet the task
    // must still report busy through the heal_prepare phase.
    const firstRun = (events.find((e) => e.type === "run.started")!.run as { id: string }).id;
    const midPhase = executor.getPipelinePhase(repoRoot, task.id);
    expect(midPhase?.phase).toBe("heal_prepare");
    expect(midPhase?.sourceRunId).toBe(firstRun);
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(true);
    expect(events.some((e) => e.type === "pipeline.phase" && e.phase === null && e.sourceRunId === firstRun)).toBe(false);

    healLockGate.resolve();
    await holdLockPromise;
    await waitForIdle(executor, repoRoot, () => Boolean(getTask(repoRoot, task.id).state.latestChecks?.allPassed));

    const healPrepareIdx = events.findIndex(
      (e) => e.type === "pipeline.phase" && e.phase === "heal_prepare" && e.sourceRunId === firstRun,
    );
    const healStartedIdx = events.findIndex(
      (e) => e.type === "run.started" && (e.run as { action?: string })?.action === "heal",
    );
    const clearIdx = events.findIndex(
      (e) => e.type === "pipeline.phase" && e.phase === null && e.sourceRunId === firstRun,
    );
    expect(healPrepareIdx).toBeGreaterThanOrEqual(0);
    expect(healStartedIdx).toBeGreaterThan(healPrepareIdx);
    // No null-clear for the source run may precede the heal run.started. The
    // heal run's own wip phase supersedes heal_prepare, so the source run's
    // finally cleanup may be a no-op without any clear event for it at all.
    expect(clearIdx === -1 || clearIdx > healStartedIdx).toBe(true);
    expect(getTask(repoRoot, task.id).state.runs.map((r) => r.action)).toEqual(["turn", "heal"]);
    expect(executor.getPipelinePhase(repoRoot, task.id)).toBeNull();
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
  });

  test("emits no pipeline phase for a cancelled run", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    let releaseRun!: () => void;
    let attached = false;
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        attached = true;
        return {
          driverId: "headless_cli",
          capabilities,
          done: (async () => {
            await new Promise<void>((r) => {
              releaseRun = r;
            });
            fs.writeFileSync(path.join(options.cwd, "app.ts"), "export const x = 7;\n", "utf8");
            options.onReplyText("已修改。");
            return { exitCode: 0 };
          })(),
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const events: Array<Record<string, unknown>> = [];
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => events.push(ev),
    });
    const task = await createTask(repoRoot, { title: "Cancelled" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "修改" });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !attached) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await executor.cancelTaskRun(repoRoot, task.id)).toBe(true);
    releaseRun();
    await waitForIdle(executor, repoRoot);

    expect(events.filter((e) => e.type === "pipeline.phase")).toEqual([]);
    expect(executor.getPipelinePhase(repoRoot, task.id)).toBeNull();
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
  });
});
