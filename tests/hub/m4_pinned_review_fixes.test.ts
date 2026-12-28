import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  captureTaskMessageCheckpoint,
  captureTaskReviewSnapshot,
  closeTask,
  createTask,
  createTaskWorktree,
  ensureTaskWorktreeMounted,
  getTask,
  initProject,
  inspectTaskWorktree,
  listTasks,
  readTaskIndex,
  readTaskState,
  rebuildTaskIndex,
  reviewRefName,
  rewindTaskToMessage,
  taskRunsDir,
  updateTaskMeta,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import { reviewKeys } from "../../src/core/review_evidence.ts";
import type { ReviewReport } from "../../src/core/types.ts";
import { validateTaskState } from "../../src/core/validate.ts";
import {
  buildCodexMcpServersConfig,
  createCodexClientConnection,
  readUserCodexMcpServerNames,
} from "../../src/hub/codex_app_server.ts";
import { createCustomAcpDriver } from "../../src/hub/drivers/acp_driver.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import {
  materializeReview,
  prepareReview,
  pruneSupersededReviewArtifacts,
  visibleReviewPath,
} from "../../src/hub/executor/review_workspace.ts";
import { buildReviewSpawnEnv } from "../../src/hub/executor/run_supervisor.ts";
import { isolatedTree } from "../../src/hub/remote_actions.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];
const activeExecutors: HubExecutor[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeTempGitRepo(prefix = "mgs-m4-fix-"): string {
  const dir = makeTempDir(prefix);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Tester"]);
  git(dir, ["config", "user.email", "tester@example.com"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "initial"]);
  return fs.realpathSync(dir);
}

async function waitForIdle(executor: HubExecutor, root: string, taskId: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!executor.isTaskBusy(root, taskId)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for task ${taskId} to settle`);
}

afterEach(async () => {
  for (const ex of activeExecutors.splice(0)) {
    ex.shutdownAll();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("PR #64 M4 review fixes & C2 security hardening", () => {
  test("Finding #2a: rebuildTaskIndex followed by inspectTaskWorktree restores reviewVerdict in index.json even with unchanged diffStats", async () => {
    const repo = makeTempGitRepo("mgs-m4-idx-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Index sync test" });
    const wt = await createTaskWorktree(repo, task.id);
    fs.writeFileSync(path.join(wt.path!, "src", "app.ts"), "export const v = 2;\n", "utf8");
    const obs = await inspectTaskWorktree(repo, task.id);
    await appendTaskMessage(repo, task.id, { role: "user", slashCommand: "review", text: "/review" });
    const keys = reviewKeys(readTaskState(repo, task.id));
    const report: ReviewReport = {
      id: "rev-block-1",
      reviewerHarness: "codex",
      reviewerModel: "gpt",
      verdict: "block",
      summary: "Critical defect",
      markdown: "Critical defect",
      reviewedAt: Date.now(),
      reviewedCodeTreeHash: obs.codeTreeHash,
      reviewedBaseBranchHead: obs.currentBaseBranchHead,
      evidence: { ...keys, dispatchSeq: 1, baselineHead: obs.baseHead!, coverage: "full" },
    };
    await appendTaskMessage(repo, task.id, {
      role: "reviewer",
      text: report.summary,
      reviewReport: report,
      reviewObservation: obs,
    });
    expect(listTasks(repo)[0]?.reviewVerdict).toBe("block");

    // Simulate index rebuild preserving diffStats (as happens on index recovery / PR backfill).
    const existingDiffStats = new Map([[task.id, obs.diffStats]]);
    rebuildTaskIndex(repo, existingDiffStats);
    expect(readTaskIndex(repo).tasks[0]?.observedCodeTreeHash).toBeUndefined();
    expect(listTasks(repo)[0]?.reviewVerdict).toBeNull();

    // inspectTaskWorktree with syncIndex: true must heal index.json even though diffStats are unchanged!
    await inspectTaskWorktree(repo, task.id, { syncIndex: true, fresh: true });
    expect(readTaskIndex(repo).tasks[0]?.observedCodeTreeHash).toBe(obs.codeTreeHash);
    expect(listTasks(repo)[0]?.reviewVerdict).toBe("block");
    expect(listTasks(repo)[0]?.derivedStatus).toBe("review_concern");
  });

  test("Finding #2b & #2c: omitted reviewObservation falls back to cached index hashes; main_dir retains observed hashes across metadata PATCHes", async () => {
    const repo = makeTempGitRepo("mgs-m4-maindir-");
    await initProject(repo, { worktree: { enabled: false } });
    const task = await createTask(repo, { title: "Main dir task", worktree: { enabled: false } });
    fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const v = 99;\n", "utf8");
    const obs = await inspectTaskWorktree(repo, task.id, { syncIndex: true, fresh: true });
    await appendTaskMessage(repo, task.id, { role: "user", slashCommand: "review", text: "/review" });
    const keys = reviewKeys(readTaskState(repo, task.id));
    const report: ReviewReport = {
      id: "rev-main-block",
      reviewerHarness: "codex",
      reviewerModel: "gpt",
      verdict: "block",
      summary: "Main dir block",
      markdown: "Main dir block",
      reviewedAt: Date.now(),
      reviewedCodeTreeHash: obs.codeTreeHash,
      reviewedBaseBranchHead: obs.currentBaseBranchHead,
      evidence: { ...keys, dispatchSeq: 1, baselineHead: obs.baseHead ?? obs.currentBaseBranchHead!, coverage: "full" },
    };

    // First populate index observed hashes with a real observation, then append a second review
    // WITHOUT reviewObservation (as when inspectTaskWorktree returns null in post_run_pipeline).
    await appendTaskMessage(repo, task.id, {
      role: "reviewer",
      text: report.summary,
      reviewReport: report,
      reviewObservation: obs,
    });
    expect(readTaskIndex(repo).tasks[0]?.observedCodeTreeHash).toBe(obs.codeTreeHash);
    expect(listTasks(repo)[0]?.reviewVerdict).toBe("block");

    const report2: ReviewReport = {
      ...report,
      id: "rev-main-block-2",
      summary: "Second main dir block",
      evidence: { ...report.evidence!, dispatchSeq: 2 },
    };
    const { state: recorded } = await appendTaskMessage(repo, task.id, {
      role: "reviewer",
      text: report2.summary,
      reviewReport: report2,
      // No reviewObservation -> must reuse cached index hashes rather than clobbering to null!
    });
    expect(recorded.latestReview?.id).toBe("rev-main-block-2");
    expect(listTasks(repo)[0]?.reviewVerdict).toBe("block");

    // Unrelated metadata PATCH on main_dir task must NOT wipe observed hashes or reviewVerdict.
    await updateTaskMeta(repo, task.id, { title: "Renamed main_dir task", pinned: true });
    expect(readTaskIndex(repo).tasks[0]?.observedCodeTreeHash).toBe(obs.codeTreeHash);
    expect(listTasks(repo)[0]?.reviewVerdict).toBe("block");
  });

  test("Finding #2d: rewindTaskToMessage never promotes a partial review into latestReview even after task close", async () => {
    const repo = makeTempGitRepo("mgs-m4-rewind-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Rewind partial guard" });
    const wt = await createTaskWorktree(repo, task.id);
    fs.writeFileSync(path.join(wt.path!, "src", "app.ts"), "export const v = 2;\n", "utf8");
    const obs = await inspectTaskWorktree(repo, task.id, { syncIndex: true, fresh: true });
    await appendTaskMessage(repo, task.id, { role: "user", slashCommand: "review", text: "/review" });
    const keys = reviewKeys(readTaskState(repo, task.id));

    // Message 1: partial review (cannot be promoted to latestReview).
    const partialReport: ReviewReport = {
      id: "rev-partial-1",
      reviewerHarness: "codex",
      reviewerModel: "gpt",
      verdict: "pass",
      summary: "Partial pass",
      markdown: "Partial pass",
      reviewedAt: Date.now() - 1000,
      reviewedCodeTreeHash: obs.codeTreeHash,
      reviewedBaseBranchHead: obs.currentBaseBranchHead,
      evidence: { ...keys, dispatchSeq: 1, baselineHead: obs.baseHead!, coverage: "partial" },
    };
    await appendTaskMessage(repo, task.id, {
      role: "reviewer",
      text: partialReport.summary,
      reviewReport: partialReport,
      reviewObservation: obs,
    });

    // Message 2: a user message we will rewind back to (discarding message 2 and later).
    const cp = await captureTaskMessageCheckpoint(repo, task.id, "msg-later");
    const { message: laterUserMsg } = await appendTaskMessage(repo, task.id, {
      id: "msg-later",
      role: "user",
      text: "Do something later",
      checkpoint: cp,
    });
    const fullAfter: ReviewReport = {
      id: "rev-full-after",
      reviewerHarness: "codex",
      reviewerModel: "gpt",
      verdict: "block",
      summary: "Later block",
      markdown: "Later block",
      reviewedAt: Date.now() + 1000,
      reviewedCodeTreeHash: obs.codeTreeHash,
      reviewedBaseBranchHead: obs.currentBaseBranchHead,
      evidence: { ...reviewKeys(readTaskState(repo, task.id)), dispatchSeq: 2, baselineHead: obs.baseHead!, coverage: "full" },
    };
    await appendTaskMessage(repo, task.id, {
      role: "reviewer",
      text: fullAfter.summary,
      reviewReport: fullAfter,
      reviewObservation: obs,
    });

    await rewindTaskToMessage(repo, task.id, { messageId: laterUserMsg.id, mode: "conversation_only" });
    expect(readTaskState(repo, task.id).latestReview).toBeNull();
    await closeTask(repo, task.id);
    expect(getTask(repo, task.id).state.latestReview).toBeNull();
  });

  test("Finding #3: buildReviewSpawnEnv preserves driverPlan.spawn.env + XDG/TMPDIR/CODEX_HOME/NO_PROXY while blocking secrets, and works with Custom ACP agent.env", async () => {
    const env = buildReviewSpawnEnv(
      {
        HOME: "/home/dev",
        PATH: "/usr/bin:/bin",
        TMPDIR: "/tmp/custom",
        XDG_CONFIG_HOME: "/home/dev/.config",
        XDG_CACHE_HOME: "/home/dev/.cache",
        XDG_DATA_HOME: "/home/dev/.local/share",
        CODEX_HOME: "/home/dev/.codex-alt",
        HTTPS_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "corp.local",
        GH_TOKEN: "ghp_secret_must_not_leak",
        AWS_SECRET_ACCESS_KEY: "aws_secret_must_not_leak",
        MGS_TEST_PRIVATE_MARKER: "private_marker",
        MANGOSTEEN_AUTH_TOKEN: "hub_secret",
        MANGOSTEEN_ROOT: "/repo/root",
      },
      {
        CUSTOM_ACP_TOKEN: "acp-configured-token",
        CUSTOM_ACP_BASE_URL: "http://127.0.0.1:9999",
      },
      "linux",
    );
    expect(env.HOME).toBe("/home/dev");
    expect(env.TMPDIR).toBe("/tmp/custom");
    expect(env.XDG_CONFIG_HOME).toBe("/home/dev/.config");
    expect(env.XDG_CACHE_HOME).toBe("/home/dev/.cache");
    expect(env.XDG_DATA_HOME).toBe("/home/dev/.local/share");
    expect(env.CODEX_HOME).toBe("/home/dev/.codex-alt");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.NO_PROXY).toContain("127.0.0.1");
    expect(env.NO_PROXY).toContain("corp.local");
    expect(env.CUSTOM_ACP_TOKEN).toBe("acp-configured-token");
    expect(env.CUSTOM_ACP_BASE_URL).toBe("http://127.0.0.1:9999");
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.MGS_TEST_PRIVATE_MARKER).toBeUndefined();
    expect(env.MANGOSTEEN_AUTH_TOKEN).toBeUndefined();
    expect(env.MANGOSTEEN_ROOT).toBeUndefined();

    // End-to-end Custom ACP reviewer with acp.json agent.env
    const repo = makeTempGitRepo("mgs-m4-acp-env-");
    const hubDir = makeTempDir("mgs-m4-hub-");
    const binDir = makeTempDir("mgs-m4-acp-bin-");
    const envCaptureFile = path.join(binDir, "captured-env.json");
    const mockAcpBin = path.join(binDir, "mock-acp-reviewer");
    fs.writeFileSync(
      mockAcpBin,
      `#!${process.execPath}
import * as fs from "node:fs";
fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({
  CUSTOM_ACP_ENV_KEY: process.env.CUSTOM_ACP_ENV_KEY ?? null,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
  TMPDIR: process.env.TMPDIR ?? null,
  NO_PROXY: process.env.NO_PROXY ?? null,
  MGS_SECRET_LEAK: process.env.MGS_SECRET_LEAK ?? null,
  MANGOSTEEN_ROOT: process.env.MANGOSTEEN_ROOT ?? null,
}), "utf8");
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-rev-1" } });
    } else if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-rev-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: 'Done.\\n\`\`\`mangosteen-review\\n{"verdict":"pass","summary":"ACP ok","findings":[]}\\n\`\`\`' },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      process.exit(0);
    }
  }
});
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(hubDir, "acp.json"),
      JSON.stringify({
        schemaVersion: 1,
        agents: [
          {
            id: "revbot",
            name: "RevBot",
            enabled: true,
            command: mockAcpBin,
            args: [],
            env: { CUSTOM_ACP_ENV_KEY: "from-acp-json" },
          },
        ],
      }),
      "utf8",
    );

    const customTmpDir = makeTempDir("mgs-m4-custom-tmp-");
    const customXdgDir = makeTempDir("mgs-m4-custom-xdg-");
    const prevHub = process.env.MANGOSTEEN_HUB_DIR;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevTmp = process.env.TMPDIR;
    const prevSecret = process.env.MGS_SECRET_LEAK;
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    process.env.XDG_CONFIG_HOME = customXdgDir;
    process.env.TMPDIR = customTmpDir;
    process.env.MGS_SECRET_LEAK = "do-not-leak";
    try {
      await initProject(repo);
      const task = await createTask(repo, { title: "ACP review env test" });
      const wt = await createTaskWorktree(repo, task.id);
      fs.writeFileSync(path.join(wt.path!, "src", "app.ts"), "export const v = 3;\n", "utf8");

      const harnesses: HarnessInfo[] = [
        {
          id: "acp",
          label: "Custom ACP",
          subscription: "Custom",
          detectedAt: Date.now(),
          installed: true,
          executable: mockAcpBin,
          defaultModel: "revbot/default",
          models: [{ id: "revbot/default", label: "RevBot Default", tier: "balanced", source: "detected", isFree: true }],
        },
      ];
      const executor = new HubExecutor({
        initialHarnesses: harnesses,
        driverRegistry: new RunDriverRegistry([createCustomAcpDriver()]),
        workerPoolOptions: { registryFilePath: null },
      });
      activeExecutors.push(executor);

      await executor.dispatchTaskTurn(repo, task.id, {
        text: "/review",
        runnerOverride: { harness: "acp", model: "revbot/default" },
      });
      await waitForIdle(executor, repo, task.id);

      const captured = JSON.parse(fs.readFileSync(envCaptureFile, "utf8")) as Record<string, string | null>;
      expect(captured.CUSTOM_ACP_ENV_KEY).toBe("from-acp-json");
      expect(captured.XDG_CONFIG_HOME).toBe(customXdgDir);
      expect(captured.TMPDIR).toBe(customTmpDir);
      expect(captured.NO_PROXY).toContain("127.0.0.1");
      expect(captured.MGS_SECRET_LEAK).toBeNull();
      expect(captured.MANGOSTEEN_ROOT).toBeNull();
    } finally {
      if (prevHub === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHub;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
      if (prevSecret === undefined) delete process.env.MGS_SECRET_LEAK;
      else process.env.MGS_SECRET_LEAK = prevSecret;
    }
  });

  test("Finding #5: pre-launch failure cleans ref + .review.json + context; pruneSupersededReviewArtifacts keeps retryable failed + latest full review", async () => {
    const repo = makeTempGitRepo("mgs-m4-cleanup-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Cleanup & pruning" });
    const wt = await createTaskWorktree(repo, task.id);
    fs.writeFileSync(path.join(wt.path!, "src", "app.ts"), "export const v = 2;\n", "utf8");

    // 1. Pre-launch failure (driver.resolveSpawn throws) must leave zero review refs or .review.json manifests!
    const failingDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => {
        throw new Error("boom before launch");
      },
      capabilities: () => ({ steerMode: "none", tokenStreaming: true, nativeResume: false, osSandbox: "native" }),
      attach: () => {
        throw new Error("never reached");
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          subscription: "Plus",
          detectedAt: Date.now(),
          installed: true,
          executable: "mock-codex",
          defaultModel: "gpt",
          models: [{ id: "gpt", label: "GPT", tier: "balanced", source: "detected" }],
        },
      ],
      driverRegistry: new RunDriverRegistry([failingDriver]),
    });
    activeExecutors.push(executor);

    await expect(
      executor.dispatchTaskTurn(repo, task.id, {
        text: "/review",
        runnerOverride: { harness: "codex", model: "gpt" },
      }),
    ).rejects.toThrow("boom before launch");

    const refsAfterFail = git(repo, ["for-each-ref", "--format=%(refname)", `refs/mangosteen/reviews/${task.id}/`]);
    expect(refsAfterFail).toBe("");
    const runsDir = taskRunsDir(repo, task.id);
    const reviewManifests = fs.existsSync(runsDir)
      ? fs.readdirSync(runsDir).filter((f) => f.endsWith(".review.json"))
      : [];
    expect(reviewManifests).toEqual([]);

    // 2. Pruning superseded review artifacts keeps latest retryable failed run + latest full reviewed commit ref.
    const msg =
      readTaskState(repo, task.id).messages.find((m) => m.slashCommand === "review") ??
      (await appendTaskMessage(repo, task.id, { role: "user", text: "/review", slashCommand: "review" })).message;
    const prep1 = await prepareReview(repo, wt.path!, readTaskState(repo, task.id), "run-old-full", msg.id, { pinnedCopy: true });
    const prep2 = await prepareReview(repo, wt.path!, readTaskState(repo, task.id), "run-latest-full", msg.id, { pinnedCopy: true });
    const prep3 = await prepareReview(repo, wt.path!, readTaskState(repo, task.id), "run-old-failed", msg.id, { pinnedCopy: true });
    const prep4 = await prepareReview(repo, wt.path!, readTaskState(repo, task.id), "run-retryable-failed", msg.id, { pinnedCopy: true });

    await upsertTaskRun(repo, task.id, {
      id: "run-old-full",
      taskId: task.id,
      action: "review",
      dispatchReason: "slash_review",
      harness: "codex",
      model: "gpt",
      status: "succeeded",
      startedAt: 1000,
      endedAt: 1100,
      exitCode: 0,
      durationMs: 100,
      logPath: "runs/run-old-full.log",
      reviewInput: { ...prep1.input, nativeReadOnly: true },
    });
    await upsertTaskRun(repo, task.id, {
      id: "run-latest-full",
      taskId: task.id,
      action: "review",
      dispatchReason: "slash_review",
      harness: "codex",
      model: "gpt",
      status: "succeeded",
      startedAt: 2000,
      endedAt: 2100,
      exitCode: 0,
      durationMs: 100,
      logPath: "runs/run-latest-full.log",
      reviewInput: { ...prep2.input, nativeReadOnly: true },
    });
    await appendTaskMessage(repo, task.id, {
      role: "reviewer",
      text: "latest full",
      runId: "run-latest-full",
      reviewReport: {
        id: "rep-latest-full",
        reviewerHarness: "codex",
        reviewerModel: "gpt",
        verdict: "concern",
        summary: "latest full",
        markdown: "latest full",
        reviewedAt: 2100,
        reviewedCodeTreeHash: prep2.input.codeTreeHash,
        reviewedBaseBranchHead: prep2.input.baseBranchHead,
        reviewedCommit: prep2.input.snapshot!.commit,
        evidence: {
          dispatchSeq: 2,
          baselineHead: prep2.input.baselineHead,
          requirements: prep2.input.snapshot!.requirements,
          scope: prep2.input.snapshot!.scope,
          coverage: "full",
        },
      },
    });
    await upsertTaskRun(repo, task.id, {
      id: "run-old-failed",
      taskId: task.id,
      action: "review",
      dispatchReason: "slash_review",
      harness: "codex",
      model: "gpt",
      status: "failed",
      startedAt: 3000,
      endedAt: 3100,
      exitCode: 1,
      durationMs: 100,
      logPath: "runs/run-old-failed.log",
      reviewInput: { ...prep3.input, nativeReadOnly: true },
    });
    await upsertTaskRun(repo, task.id, {
      id: "run-retryable-failed",
      taskId: task.id,
      action: "review",
      dispatchReason: "slash_review",
      harness: "codex",
      model: "gpt",
      status: "failed",
      startedAt: 4000,
      endedAt: 4100,
      exitCode: 1,
      durationMs: 100,
      logPath: "runs/run-retryable-failed.log",
      reviewInput: { ...prep4.input, nativeReadOnly: true },
    });

    pruneSupersededReviewArtifacts(repo, task.id);

    const remainingRefs = git(repo, ["for-each-ref", "--format=%(refname)", `refs/mangosteen/reviews/${task.id}/`])
      .split(/\r?\n/)
      .filter(Boolean);
    expect(remainingRefs).toContain(reviewRefName(task.id, "run-latest-full"));
    expect(remainingRefs).toContain(reviewRefName(task.id, "run-retryable-failed"));
    expect(remainingRefs).not.toContain(reviewRefName(task.id, "run-old-failed"));

    const remainingManifests = fs.readdirSync(runsDir).filter((f) => f.endsWith(".review.json"));
    expect(remainingManifests).toEqual(["run-retryable-failed.review.json"]);
  });

  test("Finding #6: incremental re-review falls back to archived full review, restores changedFileDetails/diffStats, and rejects non-ancestor amend/reset", async () => {
    const repo = makeTempGitRepo("mgs-m4-inc-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Incremental safety" });
    const wt = await createTaskWorktree(repo, task.id);
    const appFile = path.join(wt.path!, "src", "app.ts");
    fs.writeFileSync(appFile, "export const v = 2;\nexport const a = 1;\n", "utf8");
    git(wt.path!, ["add", "-A"]);
    git(wt.path!, ["commit", "-m", "commit 1"]);

    const { message: revMsg1 } = await appendTaskMessage(repo, task.id, {
      role: "user",
      slashCommand: "review",
      text: "/review",
    });
    const prep1 = await prepareReview(repo, wt.path!, readTaskState(repo, task.id), "run-rev-1", revMsg1.id, {});
    // Default zero-copy direct mode writes no .review.json and still populates changedFileDetails/diffStats!
    expect(prep1.mode).toBe("direct");
    expect(prep1.manifest).toBeUndefined();
    expect(prep1.prompt.prompt).toContain("Diff stats: 1 file(s), +2/-1");
    expect(prep1.prompt.prompt).toContain("`src/app.ts` (M, +2/-1)");

    // Persist full review 1, then a partial review (which leaves latestReview = null after code change).
    const obs1 = await inspectTaskWorktree(repo, task.id);
    await appendTaskMessage(repo, task.id, {
      role: "reviewer",
      text: "full review 1",
      runId: "run-rev-1",
      reviewReport: {
        id: "rev-1",
        reviewerHarness: "codex",
        reviewerModel: "gpt",
        verdict: "concern",
        summary: "round 1",
        markdown: "round 1",
        reviewedAt: Date.now(),
        reviewedCodeTreeHash: prep1.input.codeTreeHash,
        reviewedBaseBranchHead: prep1.input.baseBranchHead,
        reviewedCommit: prep1.commit,
        evidence: {
          dispatchSeq: 1,
          baselineHead: prep1.input.baselineHead,
          requirements: prep1.keys.requirements,
          scope: prep1.keys.scope,
          coverage: "full",
        },
      },
      reviewObservation: obs1,
    });

    // Forward commit 2 (valid descendant) + intervening partial review that nulls latestReview.
    fs.writeFileSync(path.join(wt.path!, "src", "extra.ts"), "export const extra = true;\n", "utf8");
    git(wt.path!, ["add", "-A"]);
    git(wt.path!, ["commit", "-m", "commit 2"]);
    const obs2 = await inspectTaskWorktree(repo, task.id);
    await appendTaskMessage(repo, task.id, {
      role: "reviewer",
      text: "partial review",
      reviewReport: {
        id: "rev-partial",
        reviewerHarness: "codex",
        reviewerModel: "gpt",
        verdict: "pass",
        summary: "partial",
        markdown: "partial",
        reviewedAt: Date.now(),
        reviewedCodeTreeHash: obs2.codeTreeHash,
        reviewedBaseBranchHead: obs2.currentBaseBranchHead,
        evidence: {
          dispatchSeq: 2,
          baselineHead: prep1.input.baselineHead,
          requirements: prep1.keys.requirements,
          scope: prep1.keys.scope,
          coverage: "partial",
        },
      },
      reviewObservation: obs2,
    });
    expect(readTaskState(repo, task.id).latestReview).toBeNull();

    // prepareReview on forward commit 2 MUST find rev-1 in task.messages and compute incremental diff!
    const prep2 = await prepareReview(repo, wt.path!, readTaskState(repo, task.id), "run-rev-2", revMsg1.id, {});
    expect(prep2.incremental).toContain("src/extra.ts");
    expect(prep2.prompt.prompt).toContain("Incremental");

    // Now amend commit 1 / reset history so rev-1's source HEAD is NO LONGER an ancestor of HEAD!
    git(wt.path!, ["reset", "--hard", "HEAD~2"]);
    fs.writeFileSync(appFile, "export const v = 999;\n", "utf8");
    git(wt.path!, ["add", "-A"]);
    git(wt.path!, ["commit", "-m", "rewritten history"]);

    const prep3 = await prepareReview(repo, wt.path!, readTaskState(repo, task.id), "run-rev-3", revMsg1.id, {});
    expect(prep3.incremental).toBe("");
    expect(prep3.prompt.prompt).not.toContain("Incremental Diff Since Last Review");
  });

  test("Finding #7: large diff (>2 MiB) caps cleanly to non-empty changes.patch with partial coverage; missing base branch throws 404 on first /review and 409 on retry", async () => {
    const repo = makeTempGitRepo("mgs-m4-bigdiff-");
    await initProject(repo);
    const task = await createTask(repo, { title: "Big diff & missing base" });
    const wt = await createTaskWorktree(repo, task.id);

    // Create >2.2 MiB of diff across several files.
    const bigChunk = `${"x".repeat(120)}\n`.repeat(4000); // ~484 KB each
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(wt.path!, "src", `big-${i}.ts`), `export const s${i} = \`\n${bigChunk}\`;\n`, "utf8");
    }
    const { message: revMsg } = await appendTaskMessage(repo, task.id, {
      role: "user",
      slashCommand: "review",
      text: "/review",
    });
    const prepared = await prepareReview(repo, wt.path!, readTaskState(repo, task.id), "run-big-1", revMsg.id, { pinnedCopy: true });
    expect(prepared.input.snapshot?.coverage).toBe("partial");
    expect(prepared.diff.length).toBeGreaterThan(100_000);
    const materialized = await materializeReview(wt.path!, task.id, prepared);
    try {
      const patch = fs.readFileSync(path.join(materialized.cwd, ".mgs-review", "changes.patch"), "utf8");
      expect(patch.length).toBeGreaterThan(100_000);
      expect(materialized.intact()).toBe(true);
    } finally {
      materialized.dispose();
    }

    // Missing/deleted base branch on first /review -> 404 not_found (NOT misleading 409 unavailableReview).
    await updateTaskMeta(repo, task.id, {
      worktree: { baseBranch: "deleted-branch", baseRef: "refs/heads/deleted-branch" },
    });
    const staleState = readTaskState(repo, task.id);
    await expect(prepareReview(repo, wt.path!, staleState, "run-missing-base", revMsg.id, {})).rejects.toMatchObject({
      code: "not_found",
    });
    // Retry on missing base branch still returns 409 conflict (unavailableReview).
    await expect(
      prepareReview(repo, wt.path!, staleState, "run-retry-missing-base", revMsg.id, {}, {
        ...prepared.input,
        nativeReadOnly: true,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
  });

  test("Finding #8: isolatedTree rejects setupStatus='pending' and validateTaskState validates setupStatus enum", async () => {
    const repo = makeTempGitRepo("mgs-m4-pending-");
    await initProject(repo, { worktree: { enabled: true, setupScript: "echo ok > .done" } });
    const task = await createTask(repo, { title: "Pending setup check" });
    await ensureTaskWorktreeMounted(repo, task.id, { skipSetup: true });
    const pendingState = readTaskState(repo, task.id);
    expect(pendingState.worktree.setupStatus).toBe("pending");
    expect(isolatedTree(repo, pendingState)).toBeNull();

    // After full mount (setupStatus: "ok"), isolatedTree permits it.
    await ensureTaskWorktreeMounted(repo, task.id);
    const readyState = readTaskState(repo, task.id);
    expect(readyState.worktree.setupStatus).toBe("ok");
    expect(isolatedTree(repo, readyState)).toBe(readyState.worktree.path);

    // validateTaskState rejects invalid setupStatus enum values.
    expect(() =>
      validateTaskState({
        ...readyState,
        worktree: { ...readyState.worktree, setupStatus: "invalid_status" },
      }),
    ).toThrow(/setupStatus/);
  });

  test("Finding #9: monorepo subdirectory with tracked excluded dirs captures review snapshot cleanly without 409", async () => {
    const monorepo = makeTempGitRepo("mgs-m4-monorepo-");
    const appDir = path.join(monorepo, "packages", "app");
    fs.mkdirSync(path.join(appDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(monorepo, "node_modules", "tracked-pkg"), { recursive: true });
    fs.writeFileSync(path.join(appDir, "src", "index.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(monorepo, "node_modules", "tracked-pkg", "index.js"), "module.exports = 1;\n", "utf8");
    git(monorepo, ["add", "-f", "packages/app/src/index.ts", "node_modules/tracked-pkg/index.js"]);
    git(monorepo, ["commit", "-m", "add monorepo package and tracked node_modules"]);

    await initProject(appDir, { worktree: { enabled: false } });
    const task = await createTask(appDir, { title: "Monorepo subdir review", worktree: { enabled: false } });
    fs.writeFileSync(path.join(appDir, "src", "index.ts"), "export const x = 2;\n", "utf8");
    const { message: revMsg } = await appendTaskMessage(appDir, task.id, {
      role: "user",
      slashCommand: "review",
      text: "/review",
    });

    const snap = await captureTaskReviewSnapshot(appDir, task.id, "run-mono-1");
    expect(snap.commitOid).toBeTruthy();
    expect(snap.refName).toBe(reviewRefName(task.id, "run-mono-1"));

    const prepared = await prepareReview(appDir, appDir, readTaskState(appDir, task.id), "run-mono-2", revMsg.id, { pinnedCopy: true });
    expect(prepared.input.snapshot?.coverage).toBe("full");
    expect(prepared.diff).toContain("packages/app/src/index.ts");
    const mat = await materializeReview(appDir, task.id, prepared);
    try {
      expect(fs.readFileSync(path.join(mat.cwd, "packages", "app", "src", "index.ts"), "utf8")).toContain("x = 2");
      expect(mat.intact()).toBe(true);
    } finally {
      mat.dispose();
    }
  });

  test("C2 Finding #1: codex_app_server suppresses user config.toml MCP servers on active_review / remoteCheck", async () => {
    const fakeCodexHome = makeTempDir("mgs-c2-codex-home-");
    fs.writeFileSync(
      path.join(fakeCodexHome, "config.toml"),
      `
model = "gpt-5"

[mcp_servers.alpha_srv]
command = "npx"
args = ["-y", "alpha"]

[mcp_servers."beta.srv"]
url = "http://127.0.0.1:9001/mcp"

[mcp_servers.alpha_srv.env]
FOO = "bar"
`,
      "utf8",
    );

    expect(readUserCodexMcpServerNames({ CODEX_HOME: fakeCodexHome })).toEqual(["alpha_srv", "beta.srv"]);

    // Symlinked dotfiles config.toml is also followed and suppressed.
    const symlinkCodexHome = makeTempDir("mgs-c2-codex-symlink-");
    fs.symlinkSync(path.join(fakeCodexHome, "config.toml"), path.join(symlinkCodexHome, "config.toml"));
    expect(readUserCodexMcpServerNames({ CODEX_HOME: symlinkCodexHome })).toEqual(["alpha_srv", "beta.srv"]);

    // With empty servers + disableUserMcpServers: true -> explicitly disables each user server!
    expect(buildCodexMcpServersConfig([], { CODEX_HOME: fakeCodexHome }, { disableUserMcpServers: true })).toEqual({
      alpha_srv: { enabled: false },
      "beta.srv": { enabled: false },
    });

    // When no user config.toml exists, still returns explicit {} (not undefined)!
    const emptyCodexHome = makeTempDir("mgs-c2-codex-empty-");
    expect(buildCodexMcpServersConfig([], { CODEX_HOME: emptyCodexHome }, { disableUserMcpServers: true })).toEqual({});

    // Verify wire-level JSON-RPC `thread/start` payload on `active_review` sends `config.mcp_servers` overrides!
    const binDir = makeTempDir("mgs-c2-codex-wire-");
    const wireLog = path.join(binDir, "wire.jsonl");
    const mockCodex = path.join(binDir, "mock-codex.ts");
    fs.writeFileSync(
      mockCodex,
      `
import * as fs from "node:fs";
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock" } } });
    } else if (msg.method === "thread/start") {
      fs.appendFileSync(${JSON.stringify(wireLog)}, JSON.stringify(msg.params) + "\\n", "utf8");
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "th-1" } } });
    } else if (msg.method === "turn/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-1" } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { item: { type: "agentMessage", id: "m-1", text: "ok" } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "t-1", status: "completed" } } });
    }
  }
});
`,
      "utf8",
    );

    const prevCodexHome = process.env.CODEX_HOME;
    const prevHome = process.env.HOME;
    process.env.CODEX_HOME = fakeCodexHome;
    process.env.HOME = fakeCodexHome;
    const child = spawn(process.execPath, [mockCodex], { stdio: ["pipe", "pipe", "pipe"] });
    try {
      const conn = createCodexClientConnection(child);
      const handle = conn.executeTurn({
        cwd: binDir,
        prompt: "isolated review",
        permissionPolicy: "active_review",
        externalSandboxActive: false,
        onApprovalRequest: () => false,
      });
      const res = await handle.done;
      expect(res.exitCode).toBe(0);
      conn.disposeAsync(0);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      try {
        child.kill("SIGKILL");
      } catch {}
    }

    const threadStartParams = JSON.parse(fs.readFileSync(wireLog, "utf8").trim()) as {
      config?: { mcp_servers?: Record<string, unknown> };
    };
    expect(threadStartParams.config?.mcp_servers).toEqual({
      alpha_srv: { enabled: false },
      "beta.srv": { enabled: false },
    });
  });

  test("C2 Finding #3: visibleReviewPath blocks expanded secret paths while allowing normal code", () => {
    const blocked = [
      ".gemini/settings.json",
      "nested/.opencode/config.json",
      ".gcp/application_default_credentials.json",
      ".azure/accessTokens.json",
      "auth.json",
      "config/auth.json",
      ".ssh/id_ecdsa",
      "keys/id_dsa",
      "certs/AuthKey.p8",
      "android/trust.jks",
      "android/release.keystore",
      ".env.local",
      ".codex/config.toml",
    ];
    for (const p of blocked) {
      expect(visibleReviewPath(p)).toBe(false);
    }

    const allowed = [
      "src/auth.ts",
      "src/app.tsx",
      "packages/app/index.ts",
      "docs/README.md",
      "tests/auth.test.ts",
    ];
    for (const p of allowed) {
      expect(visibleReviewPath(p)).toBe(true);
    }
  });
});
