import { mockCodexHarness } from "../mock_harness.ts";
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

function makeNoopMockDriver(): HarnessRunDriver {
  return {
    id: "mock",
    canHandle: () => true,
    resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
    capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
    attach: (_child, options) => {
      const done = (async () => {
        options.onReplyText(options.permissionPolicy === "active_review" ? "审查完成。" : "已完成。");
        return { exitCode: 0 };
      })();
      return {
        driverId: "mock",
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
      capture.args = undefined;
      capture.hadBuilt = false;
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
  test("Codex Plan enforces native readOnly per-turn policy and Hub persists structured plan.md (app-server)", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await createTask(repoRoot);
    const worktree = await createTaskWorktree(repoRoot, task.id);
    const executable = path.join(path.dirname(repoRoot), "codex");
    fs.writeFileSync(executable, `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const send = (message) => console.log(JSON.stringify(message));
function buildPlan(cwd, round) {
  const source = Bun.spawnSync(["cat", "app.ts"], { cwd });
  if (source.exitCode !== 0) throw new Error(source.stderr.toString());
  return "# Plan Round " + round + "\\n\\n## Analysis\\n- Inspect " + source.stdout.toString().trim() + "\\n\\n## Steps\\n1. Verify architecture\\n2. Implement changes safely\\n";
}
let round = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({ id, result: {} });
  } else if (method === "thread/start" || method === "thread/resume") {
    send({ id, result: { thread: { id: "fixture-rpc-thread" } } });
  } else if (method === "turn/start") {
    round += 1;
    const noNativeCommandApprovals =
      params.approvalPolicy === "never" ||
      (params.approvalPolicy &&
        typeof params.approvalPolicy === "object" &&
        params.approvalPolicy.granular &&
        params.approvalPolicy.granular.sandbox_approval === false &&
        params.approvalPolicy.granular.rules === false &&
        params.approvalPolicy.granular.skill_approval === false &&
        params.approvalPolicy.granular.request_permissions === false);
    if (params.sandboxPolicy.type !== "readOnly" || !noNativeCommandApprovals) {
      throw new Error("Plan should enforce Codex native readOnly sandboxPolicy, got: " + JSON.stringify(params.sandboxPolicy));
    }
    const reply = buildPlan(params.cwd, round);
    send({ id, result: { turn: { id: "plan-turn-" + round } } });
    send({ method: "item/completed", params: { item: { id: "msg-" + round, type: "agentMessage", text: reply } } });
    send({ method: "turn/completed", params: { turn: { status: "completed" } } });
  }
}
`, { mode: 0o755 });
    const executor = new HubExecutor({ initialHarnesses: [{ ...mockCodexHarness(), executable }] });
    const runnerOverride = { harness: "codex", model: "gpt" } as const;
    await executor.dispatchTaskTurn(repoRoot, task.id, { mode: "plan", text: "Inspect app", runnerOverride });
    await waitForIdle(executor, repoRoot);
    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/plan verify app", runnerOverride });
    await waitForIdle(executor, repoRoot);

    const { state, planMarkdown } = getTask(repoRoot, task.id);
    expect(state.attentionReason).toBeNull();
    expect(state.runs.map(({ status }) => status)).toEqual(["succeeded", "succeeded"]);
    const successfulPlans = state.runs.filter(({ status }) => status === "succeeded");
    expect(successfulPlans.map(({ action, handoffMode }) => [action, handoffMode])).toEqual([
      ["plan", "first_run"],
      ["plan", "native_resume"],
    ]);
    expect(planMarkdown).toContain("- Inspect export const x = 1;");
    for (const root of [repoRoot, worktree.path!]) {
      expect(fs.readFileSync(path.join(root, "app.ts"), "utf8")).toBe("export const x = 1;\n");
    }
  });

  test("completes coding turns without automatic checks/heal/review, and supports manual /check and /review with selected models", async () => {
    const repoRoot = makeTempGitRepo();
    const reviewer = { harness: "agy", model: "review-model", reasoningEffort: "medium" } as const;
    const conversationModel = { harness: "codex", model: "chosen-model", reasoningEffort: "high" } as const;
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "check", name: "Check x", command: "grep -q 'x = 2' app.ts" }] },
    });

    let codingRuns = 0;
    const mockDriver: HarnessRunDriver = {
      id: "mock",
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
          driverId: "mock",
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
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          subscription: "test",
          billingMode: "subscription",
          installed: true,
          executable: "codex",
          defaultModel: conversationModel.model,
          detectedAt: Date.now(),
          models: [{ id: conversationModel.model, label: conversationModel.model, tier: "sota", source: "detected" }],
        },
        {
          id: "agy",
          label: "AGY",
          subscription: "test",
          billingMode: "subscription",
          installed: true,
          executable: "agy",
          defaultModel: reviewer.model,
          detectedAt: Date.now(),
          models: [{ id: reviewer.model, label: reviewer.model, tier: "sota", source: "detected" }],
        },
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const task = await createTask(repoRoot, { title: "Update x", tier: "sota" });
    await createTaskWorktree(repoRoot, task.id);

    const res = await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "把 x 改成 2",
      runnerOverride: conversationModel,
    });
    expect(res.kind).toBe("dispatched");
    await waitForIdle(executor, repoRoot);

    // Coding turn hands control back immediately without launching post-turn checks, heal, or auto-review.
    const afterCoding = getTask(repoRoot, task.id);
    expect(afterCoding.state.runs.map(({ action, harness, model, reasoningEffort }) => ({
      action, harness, model, reasoningEffort,
    }))).toEqual([
      { action: "turn", ...conversationModel },
    ]);
    expect(afterCoding.state.latestChecks).toBeNull();
    expect(afterCoding.state.latestReview).toBeNull();
    expect(afterCoding.state.messages.some((m) => m.role === "assistant" && m.text.includes("更新为"))).toBe(true);

    // Manual /check runs project checks on demand.
    const checkRes = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/check" });
    expect(checkRes.kind).toBe("checks");
    expect(getTask(repoRoot, task.id).state.latestChecks?.allPassed).toBe(true);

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

  test("hands off an unverified legacy AGY cursor while keeping its implied thinking depth", async () => {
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
      handoffMode: "fresh_handoff",
    });
    expect(capture.hadBuilt).toBe(false);
    expect(capture.resumedSessionId).toBeUndefined();
    expect(capture.selectedModel).toBe("gemini-4-hydrogen");
    expect(capture.selectedEffort).toBe("low");
  });

  test("retains default effort without resuming an unverified legacy AGY session", async () => {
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
      handoffMode: "fresh_handoff",
    });
    expect(capture.hadBuilt).toBe(false);
    expect(capture.resumedSessionId).toBeUndefined();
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
      checks: { commands: [{ id: "ok", name: "Smoke", command: "echo hi" }] },
      automation: { autoCheck: false, autoHeal: false },
    });

    let releaseFirstRun!: () => void;
    let runNumber = 0;
    const seenPrompts: string[] = [];

    const mockDriver: HarnessRunDriver = {
      id: "mock",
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
          driverId: "mock",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [mockCodexHarness()], driverRegistry: new RunDriverRegistry([mockDriver]) });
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

  test("broadcasts per-check pipeline phases during manual /check and clears cleanly afterwards", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: {
        commands: [
          { id: "slow-one", name: "SlowOne", command: "sleep 0.2 && echo one" },
          { id: "slow-two", name: "SlowTwo", command: "sleep 0.2 && echo two" },
        ],
      },
    });

    const events: Array<Record<string, unknown>> = [];
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([makeNoopMockDriver()]),
      onBroadcast: (ev) => events.push(ev),
    });
    const task = await createTask(repoRoot, { title: "Manual check phases" });
    await createTaskWorktree(repoRoot, task.id);

    const res = await executor.dispatchTaskTurn(repoRoot, task.id, { text: "/check" });
    expect(res.kind).toBe("checks");

    const checkNames = events
      .filter((e) => e.type === "pipeline.phase" && e.phase === "checks" && typeof e.checkName === "string")
      .map((e) => e.checkName);
    expect(checkNames).toEqual(["SlowOne", "SlowTwo"]);
    expect(events.some((e) => e.type === "pipeline.phase" && e.phase === null)).toBe(true);
    expect(executor.getPipelinePhase(repoRoot, task.id)).toBeNull();
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
    expect(executor.getRuntimeSignalsForRoot(repoRoot).get(task.id)).toBeUndefined();
    expect(getTask(repoRoot, task.id).state.latestChecks?.allPassed).toBe(true);
    expect(getTask(repoRoot, task.id).state.latestReview).toBeNull();
  });

  test("keeps a checks phase visible while runManualTaskChecks executes slow checks and clears it afterwards", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "slow", name: "SlowOnly", command: "sleep 0.8 && echo ok" }] },
    });
    const events: Array<Record<string, unknown>> = [];
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([makeNoopMockDriver()]),
      onBroadcast: (ev) => events.push(ev),
    });
    const task = await createTask(repoRoot, { title: "Manual Checks API phase" });
    await createTaskWorktree(repoRoot, task.id);

    const checkPromise = executor.runManualTaskChecks(repoRoot, task.id, { postSystemMessage: false });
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

    const snap = await checkPromise;
    expect(snap.allPassed).toBe(true);
    expect(events.some((e) => e.type === "pipeline.phase" && e.phase === null)).toBe(true);
    expect(executor.getPipelinePhase(repoRoot, task.id)).toBeNull();
    expect(executor.isTaskBusy(repoRoot, task.id)).toBe(false);
    expect(executor.getRuntimeSignalsForRoot(repoRoot).get(task.id)).toBeUndefined();
  });

  test("shows no checks or heal_prepare phase after a coding turn edits files (zero per-turn autoCheck)", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "fail", name: "Fail", command: "exit 1" }] },
    });
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => ({
        driverId: "mock",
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
      initialHarnesses: [mockCodexHarness()],
      driverRegistry: new RunDriverRegistry([mockDriver]),
      onBroadcast: (ev) => events.push(ev),
    });
    const task = await createTask(repoRoot, { title: "No per-turn checks" });
    await createTaskWorktree(repoRoot, task.id);

    await executor.dispatchTaskTurn(repoRoot, task.id, { text: "修改" });
    await waitForIdle(executor, repoRoot);

    const phases = events.filter((e) => e.type === "pipeline.phase").map((e) => e.phase);
    expect(phases).not.toContain("checks");
    expect(phases).not.toContain("heal_prepare");
    expect(getTask(repoRoot, task.id).state.runs.map((r) => r.action)).toEqual(["turn"]);
    expect(getTask(repoRoot, task.id).state.latestChecks).toBeNull();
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
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        attached = true;
        return {
          driverId: "mock",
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
      initialHarnesses: [mockCodexHarness()],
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

  test("Issue #68 rollback drill: revoke new delegation grants, drain in-flight child, preserve history/dirty edits/snapshots, and run serial /review", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });
    const task = await createTask(repoRoot, { title: "Rollback Drill" });
    const wt = await createTaskWorktree(repoRoot, task.id);

    let delegationAvailable = true;
    let endLead!: () => void;
    let finishChild!: (val: unknown) => void;
    let requestDelegation: ((req: unknown) => Promise<{ runId: string }>) | undefined;
    const seenActions: string[] = [];

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: ({ action }) => {
        seenActions.push(action);
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => ({
        steerMode: "none",
        tokenStreaming: true,
        nativeResume: false,
        controlledDelegation: true,
        osSandbox: "native",
      }),
      attach: (_child, options) => {
        if (options.requestDelegation) requestDelegation = options.requestDelegation;
        const isReview = options.permissionPolicy === "active_review";
        const done = isReview
          ? Promise.resolve({ exitCode: 0 }).then((r) => {
              options.onReplyText(
                '```mangosteen-review\n{"verdict":"pass","summary":"Serial review ok","findings":[],"verifiedChecks":[]}\n```',
              );
              return r;
            })
          : new Promise<{ exitCode: number }>((resolve) => {
              endLead = () => {
                options.onReplyText("lead edited app.ts");
                resolve({ exitCode: 0 });
              };
            });
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" },
          done,
          cancel: () => endLead?.(),
          flush() {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [
        {
          ...mockCodexHarness(),
          id: "agy",
          label: "AGY",
          billingMode: "subscription",
          defaultModel: "lead",
          models: [{ id: "lead", label: "lead", tier: "balanced", source: "detected" }],
        },
        {
          ...mockCodexHarness(),
          billingMode: "subscription",
          defaultModel: "reader",
          models: [{ id: "reader", label: "reader", tier: "balanced", source: "detected" }],
        },
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
      delegationBackend: {
        verifiedTargets: [{ harness: "codex", model: "reader" }],
        verifyAvailability: () => delegationAvailable,
        runTextOnly: (_req, signal) =>
          new Promise((resolve) => {
            finishChild = resolve;
            signal.addEventListener("abort", () => resolve({ summary: "aborted during rollback" }));
          }),
      },
    });

    // 1. Start a delegated turn and launch an in-flight child delegation while making dirty edits in the worktree.
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "initial delegated work",
      delegation: { kind: "review", objective: "check app.ts", files: ["app.ts"] },
      runnerOverride: { harness: "agy", model: "lead" },
    });
    const child = await requestDelegation!({ kind: "review" });
    fs.writeFileSync(path.join(wt.path!, "app.ts"), "export const x = 42; // dirty edit\n", "utf8");
    endLead();
    await new Promise((r) => setTimeout(r, 80));

    // 2. Rollback switch: stop accepting new delegations immediately via verifyAvailability -> false.
    delegationAvailable = false;
    await expect(
      executor.dispatchTaskTurn(repoRoot, task.id, {
        text: "blocked after rollback",
        delegation: { kind: "review", objective: "blocked", files: ["app.ts"] },
        runnerOverride: { harness: "agy", model: "lead" },
      }),
    ).rejects.toThrow();

    // 3. Drain in-flight child delegation cleanly and measure wait time.
    const drainStart = Date.now();
    expect(await executor.cancelTaskRun(repoRoot, task.id, child.runId)).toBeTrue();
    expect(await executor.waitForTaskSettled(repoRoot, task.id, 3_000)).toBeTrue();
    const drainMs = Date.now() - drainStart;
    expect(drainMs).toBeLessThan(3_000);
    void finishChild;

    // 4. Verify history, dirty edits, pinned checkpoint refs preserved and zero false pass reports!
    const afterDrain = getTask(repoRoot, task.id).state;
    expect(afterDrain.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(afterDrain.messages.find((m) => m.runId === child.runId)?.delegation?.status).toBe("cancelled");
    expect(afterDrain.latestReview).toBeNull();
    expect(fs.readFileSync(path.join(wt.path!, "app.ts"), "utf8")).toContain("export const x = 42;");
    const cpRefs = execFileSync(
      "git",
      ["-C", repoRoot, "for-each-ref", "--format=%(refname)", `refs/mangosteen/checkpoints/${task.id}/`],
      { encoding: "utf8" },
    ).trim();
    expect(cpRefs.length).toBeGreaterThan(0);

    // 5. Serial /review works immediately after rollback without re-explaining context!
    const revRes = await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "/review",
      runnerOverride: { harness: "codex", model: "reader" },
    });
    expect(revRes.kind).toBe("dispatched");
    await waitForIdle(executor, repoRoot);
    expect(seenActions).toContain("review");
    const afterSerialReview = getTask(repoRoot, task.id).state;
    expect(afterSerialReview.latestReview?.verdict).toBe("pass");
    expect(afterSerialReview.latestReview?.evidence?.coverage).toBe("full");
  }, 20000);
});
