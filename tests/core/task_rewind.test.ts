import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  captureTaskMessageCheckpoint,
  clearTaskProviderSessions,
  commitTaskAttachedBranch,
  commitTaskWipCheckpoint,
  createTask,
  createTaskWorktree,
  deleteTask,
  enqueueTurn,
  initProject,
  previewTaskRewind,
  readTaskPlanMarkdown,
  readTaskState,
  rewindTaskToMessage,
  saveTaskPlan,
  syncTaskWorktreeWithMain,
  taskPlanPath,
  undoTaskRewind,
  updateTaskProviderSession,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import { driveCodexAppServerProcess } from "../../src/hub/codex_app_server.ts";
import { summarizeTraceSteps } from "../../src/hub/prompt.ts";
import { RunTraceCollector } from "../../src/hub/trace_collector.ts";
import type { ResolvedModelPriceSpec } from "../../src/hub/pricing.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(): { repoRoot: string; hubDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-rewind-core-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "app.ts"), "export const version = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });

  return { repoRoot, hubDir };
}

afterEach(() => {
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

describe("Task Checkpoints & Rewind Engine", () => {
  test("rewinds conversation + dirty worktree edits + plan.md and supports one-click undo", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const created = await createTask(repoRoot, { title: "Rewind test" });
    await createTaskWorktree(repoRoot, created.id);
    const wtPath = readTaskState(repoRoot, created.id).worktree.path!;

    // Turn 1: initial clean checkpoint
    const cp1 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-turn1");
    const { message: u1 } = await appendTaskMessage(repoRoot, created.id, {
      id: "msg-turn1",
      role: "user",
      text: "First request",
      checkpoint: cp1,
    });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 2;\n", "utf8");
    await saveTaskPlan(repoRoot, created.id, "# Plan v1\n- Step 1\n");
    const wip1 = await commitTaskWipCheckpoint(repoRoot, created.id, "turn1");
    expect(wip1.committed).toBe(true);
    await upsertTaskRun(repoRoot, created.id, {
      id: "run-1",
      taskId: created.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "succeeded",
      startedAt: u1.at + 1,
      endedAt: u1.at + 50,
      exitCode: 0,
      durationMs: 49,
      logPath: "runs/run-1.log",
      codeChanged: true,
      wipCommitHash: wip1.commitHash,
    });
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-asst1",
      role: "assistant",
      text: "Updated to v2",
      runId: "run-1",
    });

    // User manually modifies app.ts (uncommitted dirty edit) BEFORE Turn 2!
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 2.5; // manual edit\n", "utf8");

    // Turn 2: captures dirty edit + plan v1
    const cp2 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-turn2");
    expect(cp2.gitCommit).toBeTruthy();
    expect(cp2.baseHead).toBeTruthy();
    expect(cp2.gitCommit).not.toBe(cp2.baseHead);
    expect(cp2.planHash).toBeTruthy();

    const { message: u2 } = await appendTaskMessage(repoRoot, created.id, {
      id: "msg-turn2",
      role: "user",
      text: "Second request that goes wrong",
      checkpoint: cp2,
    });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 999;\n", "utf8");
    fs.writeFileSync(path.join(wtPath, "extra.ts"), "export const extra = true;\n", "utf8");
    await saveTaskPlan(repoRoot, created.id, "# Plan v2 (broken)\n");
    const wip2 = await commitTaskWipCheckpoint(repoRoot, created.id, "turn2");
    await upsertTaskRun(repoRoot, created.id, {
      id: "run-2",
      taskId: created.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "succeeded",
      startedAt: u2.at + 1,
      endedAt: u2.at + 50,
      exitCode: 0,
      durationMs: 49,
      logPath: "runs/run-2.log",
      codeChanged: true,
      wipCommitHash: wip2.commitHash,
    });
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-asst2",
      role: "assistant",
      text: "Broke everything to v999",
      runId: "run-2",
    });
    await updateTaskProviderSession(repoRoot, created.id, "lead::codex::gpt-5", {
      harness: "codex",
      model: "gpt-5",
      sessionId: "sess-xyz",
      lastSyncedAt: Date.now(),
      lastDispatchId: "run-2",
      healthy: true,
    });
    await enqueueTurn(repoRoot, created.id, { text: "Pending queued turn", mode: "auto" });

    // Preview rewind to Turn 2
    const preview = await previewTaskRewind(repoRoot, created.id, u2.id);
    expect(preview.messagesToRemove).toBe(2);
    expect(preview.canRestoreCode).toBe(true);
    expect(preview.codeChangesDetected).toBe(true);
    expect(preview.planChangesDetected).toBe(true);
    expect(preview.checkpointKind).toBe("exact");
    expect(preview.affectedFiles.map((f) => f.path).sort()).toEqual(["app.ts", "extra.ts"]);

    // Execute rewind: conversation_and_code
    const result = await rewindTaskToMessage(repoRoot, created.id, {
      messageId: u2.id,
      mode: "conversation_and_code",
    });
    expect(result.removedMessages).toBe(2);
    expect(result.restoredCode).toBe(true);
    expect(result.restoredPlan).toBe(true);
    expect(result.restoredMessage.text).toBe("Second request that goes wrong");

    // Verify worktree restored byte-for-byte including the manual unstaged edit, extra.ts removed, HEAD back at wip1
    expect(fs.readFileSync(path.join(wtPath, "app.ts"), "utf8")).toBe("export const version = 2.5; // manual edit\n");
    expect(fs.existsSync(path.join(wtPath, "extra.ts"))).toBe(false);
    expect(execFileSync("git", ["-C", wtPath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(wip1.commitHash!);
    expect(readTaskPlanMarkdown(repoRoot, created.id)).toBe("# Plan v1\n- Step 1\n");

    // Verify multi-CLI provider sessions invalidated, queuedTurns cleared, run-2 marked rewound (telemetry preserved)
    const afterRewind = readTaskState(repoRoot, created.id);
    expect(afterRewind.messages.map((m) => m.id)).toEqual(["msg-turn1", "msg-asst1"]);
    expect(afterRewind.providerSessions).toEqual({});
    expect(afterRewind.queuedTurns).toEqual([]);
    expect(afterRewind.runs.find((r) => r.id === "run-1")?.rewound).toBeUndefined();
    expect(afterRewind.runs.find((r) => r.id === "run-2")?.rewound).toBe(true);

    // Undo rewind -> restores conversation, code, extra.ts, and Plan v2
    const undone = await undoTaskRewind(repoRoot, created.id, result.backupId);
    expect(undone.restoredCode).toBe(true);
    expect(undone.restoredPlan).toBe(true);
    expect(fs.readFileSync(path.join(wtPath, "app.ts"), "utf8")).toBe("export const version = 999;\n");
    expect(fs.existsSync(path.join(wtPath, "extra.ts"))).toBe(true);
    expect(readTaskPlanMarkdown(repoRoot, created.id)).toBe("# Plan v2 (broken)\n");
    expect(readTaskState(repoRoot, created.id).messages.map((m) => m.id)).toEqual([
      "msg-turn1",
      "msg-asst1",
      "msg-turn2",
      "msg-asst2",
    ]);
  });

  test("supports conversation_only and code_only modes and clears stale compaction anchors", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const created = await createTask(repoRoot, { title: "Rewind modes" });
    await createTaskWorktree(repoRoot, created.id);
    const wtPath = readTaskState(repoRoot, created.id).worktree.path!;

    const cp1 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-m1");
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-m1",
      role: "user",
      text: "Change version",
      checkpoint: cp1,
    });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 10;\n", "utf8");
    await commitTaskWipCheckpoint(repoRoot, created.id, "turn1");
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-a1",
      role: "assistant",
      text: "Changed to 10",
    });
    await clearTaskProviderSessions(repoRoot, created.id, "Compact summary", {
      compactedUpToMessageId: "msg-a1",
    });

    // code_only keeps conversation, restores code, appends system note
    const codeOnly = await rewindTaskToMessage(repoRoot, created.id, {
      messageId: "msg-m1",
      mode: "code_only",
    });
    expect(codeOnly.restoredCode).toBe(true);
    expect(codeOnly.removedMessages).toBe(0);
    expect(fs.readFileSync(path.join(wtPath, "app.ts"), "utf8")).toBe("export const version = 1;\n");
    const afterCodeOnly = readTaskState(repoRoot, created.id);
    expect(afterCodeOnly.messages).toHaveLength(3);
    expect(afterCodeOnly.messages[2]!.role).toBe("system");

    // Modify file again, then test conversation_only keeps code while clearing compaction anchor
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 42;\n", "utf8");
    const convOnly = await rewindTaskToMessage(repoRoot, created.id, {
      messageId: "msg-m1",
      mode: "conversation_only",
    });
    expect(convOnly.restoredCode).toBe(false);
    expect(convOnly.removedMessages).toBe(3);
    expect(fs.readFileSync(path.join(wtPath, "app.ts"), "utf8")).toBe("export const version = 42;\n");
    const afterConvOnly = readTaskState(repoRoot, created.id);
    expect(afterConvOnly.messages).toEqual([]);
    expect(afterConvOnly.compactedSummary).toBeNull();
    expect(afterConvOnly.compactedUpToMessageId).toBeNull();
  });

  test("records accurate thinking durationMs in RunTraceCollector and summarizes real thinkingMs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-trace-dur-"));
    tempDirs.push(root);
    const traceFile = path.join(root, "run.events.jsonl");
    const modelSpec: ResolvedModelPriceSpec = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      contextWindow: 128_000,
      source: "builtin",
    };
    const collector = new RunTraceCollector({
      runId: "run-dur",
      traceFilePath: traceFile,
      startedAt: Date.now() - 5000,
      billingMode: "api",
      quotaPool: "test",
      modelSpec,
    });

    collector.observeThinkingDelta(Date.now() - 3200);
    collector.append({ type: "thinking", turnIndex: 1, text: "Deep reasoning" });

    const { events } = collector.getEvents(0, 50);
    const thinkEvent = events.find((ev) => ev.type === "thinking");
    expect(thinkEvent && thinkEvent.type === "thinking").toBe(true);
    if (thinkEvent && thinkEvent.type === "thinking") {
      expect(thinkEvent.durationMs).toBeGreaterThanOrEqual(3000);
      expect(thinkEvent.durationMs).toBeLessThan(6000);
    }

    const summary = summarizeTraceSteps(events);
    expect(summary?.thinkingMs).toBeGreaterThanOrEqual(3000);
  });

  test("freezes thinking durationMs when assistant text starts streaming (ACP timing)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-trace-text-"));
    tempDirs.push(root);
    const traceFile = path.join(root, "run.events.jsonl");
    const modelSpec: ResolvedModelPriceSpec = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      contextWindow: 128_000,
      source: "builtin",
    };
    const now = Date.now();
    const collector = new RunTraceCollector({
      runId: "run-text-freeze",
      traceFilePath: traceFile,
      startedAt: now - 10_000,
      billingMode: "api",
      quotaPool: "test",
      modelSpec,
    });

    collector.observeThinkingDelta(now - 6000);
    collector.observeThinkingDelta(now - 4800);
    // Text starts streaming 1.2s after thinking began; flush happens much later.
    collector.observeTextDelta(now - 4800);
    collector.append({ type: "thinking", turnIndex: 1, text: "Brief thought" });

    const { events } = collector.getEvents(0, 50);
    const thinkEvent = events.find((ev) => ev.type === "thinking");
    expect(thinkEvent && thinkEvent.type === "thinking").toBe(true);
    if (thinkEvent && thinkEvent.type === "thinking") {
      expect(thinkEvent.durationMs).toBeGreaterThanOrEqual(1100);
      expect(thinkEvent.durationMs).toBeLessThan(2000);
    }
  });

  test("preserves untracked node_modules and distinct staged index vs unstaged working tree across rewind and undo", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const created = await createTask(repoRoot, { title: "Index & node_modules test" });
    await createTaskWorktree(repoRoot, created.id);
    const wtPath = readTaskState(repoRoot, created.id).worktree.path!;

    // Untracked, non-ignored node_modules content inside worktree
    const nmFile = path.join(wtPath, "node_modules", "demo-pkg", "index.js");
    fs.mkdirSync(path.dirname(nmFile), { recursive: true });
    fs.writeFileSync(nmFile, "module.exports = 42;\n", "utf8");

    // Stage version A, keep unstaged version B in working tree before checkpoint
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 'staged-A';\n", "utf8");
    execFileSync("git", ["-C", wtPath, "add", "app.ts"], { stdio: "ignore" });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 'working-B';\n", "utf8");

    const cp = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-staged");
    expect(cp.gitCommit).toBeTruthy();
    expect(cp.indexTree).toBeTruthy();
    expect(cp.indexTree).not.toBe(cp.gitCommit);

    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-staged",
      role: "user",
      text: "Modify app.ts further",
      checkpoint: cp,
    });

    // After message: stage version C, write unstaged version D, add untracked junk.ts
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 'staged-C';\n", "utf8");
    execFileSync("git", ["-C", wtPath, "add", "app.ts"], { stdio: "ignore" });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 'working-D';\n", "utf8");
    fs.writeFileSync(path.join(wtPath, "junk.ts"), "export const junk = true;\n", "utf8");

    const rewound = await rewindTaskToMessage(repoRoot, created.id, {
      messageId: "msg-staged",
      mode: "conversation_and_code",
    });
    expect(rewound.restoredCode).toBe(true);

    // Untracked node_modules preserved, untracked junk.ts removed, staged A & working B both restored!
    expect(fs.existsSync(nmFile)).toBe(true);
    expect(fs.readFileSync(nmFile, "utf8")).toBe("module.exports = 42;\n");
    expect(fs.existsSync(path.join(wtPath, "junk.ts"))).toBe(false);
    expect(execFileSync("git", ["-C", wtPath, "show", ":app.ts"], { encoding: "utf8" })).toBe(
      "export const version = 'staged-A';\n",
    );
    expect(fs.readFileSync(path.join(wtPath, "app.ts"), "utf8")).toBe(
      "export const version = 'working-B';\n",
    );

    // Undo restores staged C, working D, junk.ts, and still keeps node_modules!
    await undoTaskRewind(repoRoot, created.id, rewound.backupId);
    expect(fs.existsSync(nmFile)).toBe(true);
    expect(fs.existsSync(path.join(wtPath, "junk.ts"))).toBe(true);
    expect(execFileSync("git", ["-C", wtPath, "show", ":app.ts"], { encoding: "utf8" })).toBe(
      "export const version = 'staged-C';\n",
    );
    expect(fs.readFileSync(path.join(wtPath, "app.ts"), "utf8")).toBe(
      "export const version = 'working-D';\n",
    );
  });

  test("aborts rewind before resetting worktree when durable backup ref cannot be pinned", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const created = await createTask(repoRoot, { title: "Backup failure safety" });
    await createTaskWorktree(repoRoot, created.id);
    const wtPath = readTaskState(repoRoot, created.id).worktree.path!;

    const cp = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-b1");
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-b1",
      role: "user",
      text: "Change app.ts",
      checkpoint: cp,
    });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 777;\n", "utf8");

    // Block refs/mangosteen/rewind-backups/<taskId> with a plain file so git update-ref fails deterministically.
    const commonGitDir = execFileSync("git", ["-C", wtPath, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
    }).trim();
    const resolvedGitDir = path.isAbsolute(commonGitDir) ? commonGitDir : path.resolve(wtPath, commonGitDir);
    const blockerPath = path.join(resolvedGitDir, "refs", "mangosteen", "rewind-backups", created.id);
    fs.mkdirSync(path.dirname(blockerPath), { recursive: true });
    fs.writeFileSync(blockerPath, "not-a-directory", "utf8");

    await expect(
      rewindTaskToMessage(repoRoot, created.id, {
        messageId: "msg-b1",
        mode: "conversation_and_code",
      }),
    ).rejects.toThrow();

    // Neither worktree nor task conversation state was mutated.
    expect(fs.readFileSync(path.join(wtPath, "app.ts"), "utf8")).toBe("export const version = 777;\n");
    expect(readTaskState(repoRoot, created.id).messages).toHaveLength(1);
  });

  test("rejects stale undo before touching git worktree, plan.md, or task state", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const created = await createTask(repoRoot, { title: "Stale undo safety" });
    await createTaskWorktree(repoRoot, created.id);
    const wtPath = readTaskState(repoRoot, created.id).worktree.path!;

    await saveTaskPlan(repoRoot, created.id, "# Plan v1\n");
    const cp = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-s1");
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-s1",
      role: "user",
      text: "Turn 1",
      checkpoint: cp,
    });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 20;\n", "utf8");
    await saveTaskPlan(repoRoot, created.id, "# Plan v2\n");
    await commitTaskWipCheckpoint(repoRoot, created.id, "turn1");

    // Case 1: manual worktree edit after rewind blocks undo without overwriting manual edit
    const rewound1 = await rewindTaskToMessage(repoRoot, created.id, {
      messageId: "msg-s1",
      mode: "conversation_and_code",
    });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 99; // manual edit\n", "utf8");
    await expect(undoTaskRewind(repoRoot, created.id, rewound1.backupId)).rejects.toThrow("工作区代码已被手动修改");
    expect(fs.readFileSync(path.join(wtPath, "app.ts"), "utf8")).toBe(
      "export const version = 99; // manual edit\n",
    );
    expect(readTaskState(repoRoot, created.id).messages).toHaveLength(0);

    // Case 2: direct manual plan.md edit on disk (without bumping revision) blocks undo without clobbering plan.md
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 1;\n", "utf8");
    fs.writeFileSync(taskPlanPath(repoRoot, created.id), "# Plan edited manually\n", "utf8");
    await expect(undoTaskRewind(repoRoot, created.id, rewound1.backupId)).rejects.toThrow("plan.md 已被修改");
    expect(readTaskPlanMarkdown(repoRoot, created.id)).toBe("# Plan edited manually\n");

    // Case 3: new message appended after rewind blocks undo with revision conflict without erasing new message
    fs.writeFileSync(taskPlanPath(repoRoot, created.id), "# Plan v1\n", "utf8");
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-new",
      role: "user",
      text: "Brand new turn after rewind",
    });
    await expect(undoTaskRewind(repoRoot, created.id, rewound1.backupId)).rejects.toThrow("任务已产生新的对话或变更");
    expect(readTaskState(repoRoot, created.id).messages.map((m) => m.id)).toEqual(["msg-new"]);
  });

  test("releases checkpoint and backup refs on undo, pruning, and task deletion", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const created = await createTask(repoRoot, { title: "Ref GC test" });
    await createTaskWorktree(repoRoot, created.id);
    const wtPath = readTaskState(repoRoot, created.id).worktree.path!;

    const listTaskRefs = () => {
      const out = execFileSync(
        "git",
        [
          "-C",
          repoRoot,
          "for-each-ref",
          "--format=%(refname)",
          `refs/mangosteen/checkpoints/${created.id}`,
          `refs/mangosteen/rewind-backups/${created.id}`,
        ],
        { encoding: "utf8" },
      ).trim();
      return out ? out.split("\n") : [];
    };

    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 2;\n", "utf8");
    const cp1 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-gc1");
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-gc1",
      role: "user",
      text: "First",
      checkpoint: cp1,
    });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 3;\n", "utf8");
    const cp2 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-gc2");
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-gc2",
      role: "user",
      text: "Second",
      checkpoint: cp2,
    });
    expect(listTaskRefs().some((r) => r.includes("msg-gc1"))).toBe(true);
    expect(listTaskRefs().some((r) => r.includes("msg-gc2"))).toBe(true);

    // Rewind + undo cleans up backup ref immediately
    const rewound = await rewindTaskToMessage(repoRoot, created.id, {
      messageId: "msg-gc2",
      mode: "conversation_and_code",
    });
    expect(listTaskRefs().some((r) => r.includes(rewound.backupId))).toBe(true);
    await undoTaskRewind(repoRoot, created.id, rewound.backupId);
    expect(listTaskRefs().some((r) => r.includes(rewound.backupId))).toBe(false);

    // Deleting task cleans up all checkpoint & backup refs
    await deleteTask(repoRoot, created.id);
    expect(listTaskRefs()).toEqual([]);
  });

  test("restores worktree.baseHead when rewinding across syncTaskWorktreeWithMain and restores post-sync baseHead on undo", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const created = await createTask(repoRoot, { title: "Rewind across sync" });
    await createTaskWorktree(repoRoot, created.id);
    const wtPath = readTaskState(repoRoot, created.id).worktree.path!;
    const initialBaseHead = readTaskState(repoRoot, created.id).worktree.baseHead!;

    const cp1 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-pre-sync");
    expect(cp1.worktreeBaseHead).toBe(initialBaseHead);
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-pre-sync",
      role: "user",
      text: "Before main sync",
      checkpoint: cp1,
    });

    // Advance main and sync into task worktree (advancing worktree.baseHead).
    fs.writeFileSync(path.join(repoRoot, "upstream.ts"), "export const u = 1;\n", "utf8");
    execFileSync("git", ["-C", repoRoot, "add", "upstream.ts"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoRoot, "commit", "-m", "upstream advance"], { stdio: "ignore" });

    const synced = await syncTaskWorktreeWithMain(repoRoot, created.id);
    expect(synced.synced).toBe(true);
    const syncedBaseHead = readTaskState(repoRoot, created.id).worktree.baseHead!;
    expect(syncedBaseHead).not.toBe(initialBaseHead);
    expect(fs.existsSync(path.join(wtPath, "upstream.ts"))).toBe(true);

    // Rewind back to pre-sync message -> worktree.baseHead MUST revert to initialBaseHead!
    const rewound = await rewindTaskToMessage(repoRoot, created.id, {
      messageId: "msg-pre-sync",
      mode: "conversation_and_code",
    });
    expect(rewound.restoredCode).toBe(true);
    expect(readTaskState(repoRoot, created.id).worktree.baseHead).toBe(initialBaseHead);
    expect(fs.existsSync(path.join(wtPath, "upstream.ts"))).toBe(false);

    // Undo rewind -> worktree.baseHead MUST return to syncedBaseHead!
    await undoTaskRewind(repoRoot, created.id, rewound.backupId);
    expect(readTaskState(repoRoot, created.id).worktree.baseHead).toBe(syncedBaseHead);
    expect(fs.existsSync(path.join(wtPath, "upstream.ts"))).toBe(true);
  });

  test("blocks code rewind to legacy attach checkpoint after staged delivery advanced baseHead, while resolving spawn merge-base", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });

    // Case 1: attach branch with legacy checkpoint (no worktreeBaseHead) + staged milestone delivery
    execFileSync("git", ["-C", repoRoot, "checkout", "-b", "feat/legacy-attach"], { stdio: "ignore" });
    fs.writeFileSync(path.join(repoRoot, "attach.ts"), "export const a = 0;\n", "utf8");
    execFileSync("git", ["-C", repoRoot, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoRoot, "commit", "-m", "attach seed"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoRoot, "checkout", "main"], { stdio: "ignore" });

    const attachTask = await createTask(repoRoot, { title: "Legacy attach rewind" });
    await createTaskWorktree(repoRoot, attachTask.id, {
      branchMode: "attach",
      branch: "feat/legacy-attach",
      branchSource: "local",
      baseBranch: "main",
    });
    const attachWt = readTaskState(repoRoot, attachTask.id).worktree.path!;
    const rawCp = await captureTaskMessageCheckpoint(repoRoot, attachTask.id, "msg-legacy-attach");
    const legacyCp = { ...rawCp };
    delete legacyCp.worktreeBaseHead;
    await appendTaskMessage(repoRoot, attachTask.id, {
      id: "msg-legacy-attach",
      role: "user",
      text: "Legacy attach turn",
      checkpoint: legacyCp,
    });

    fs.writeFileSync(path.join(attachWt, "attach.ts"), "export const a = 1;\n", "utf8");
    await commitTaskAttachedBranch(repoRoot, attachTask.id, {
      commitMessage: "feat: milestone 1",
      releaseLocalWorktree: false,
    });

    // Delivery advanced worktree.baseHead past the legacy checkpoint -> preview must disallow code rewind
    const attachPreview = await previewTaskRewind(repoRoot, attachTask.id, "msg-legacy-attach");
    expect(attachPreview.canRestoreCode).toBe(false);
    await expect(
      rewindTaskToMessage(repoRoot, attachTask.id, {
        messageId: "msg-legacy-attach",
        mode: "conversation_and_code",
      }),
    ).rejects.toThrow("未记录历史交付基线");
    // Conversation-only rewind still works cleanly
    const convOnly = await rewindTaskToMessage(repoRoot, attachTask.id, {
      messageId: "msg-legacy-attach",
      mode: "conversation_only",
    });
    expect(convOnly.restoredCode).toBe(false);
    expect(fs.readFileSync(path.join(attachWt, "attach.ts"), "utf8")).toBe("export const a = 1;\n");

    // Case 2: spawn branch with legacy checkpoint (no worktreeBaseHead) + upstream sync resolves merge-base safely
    const spawnTask = await createTask(repoRoot, { title: "Legacy spawn rewind" });
    await createTaskWorktree(repoRoot, spawnTask.id);
    const spawnInitialBase = readTaskState(repoRoot, spawnTask.id).worktree.baseHead!;
    const spawnRawCp = await captureTaskMessageCheckpoint(repoRoot, spawnTask.id, "msg-legacy-spawn");
    const spawnLegacyCp = { ...spawnRawCp };
    delete spawnLegacyCp.worktreeBaseHead;
    await appendTaskMessage(repoRoot, spawnTask.id, {
      id: "msg-legacy-spawn",
      role: "user",
      text: "Legacy spawn turn",
      checkpoint: spawnLegacyCp,
    });

    fs.writeFileSync(path.join(repoRoot, "main-only.ts"), "export const m = 2;\n", "utf8");
    execFileSync("git", ["-C", repoRoot, "add", "main-only.ts"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoRoot, "commit", "-m", "advance main for spawn"], { stdio: "ignore" });
    await syncTaskWorktreeWithMain(repoRoot, spawnTask.id);
    expect(readTaskState(repoRoot, spawnTask.id).worktree.baseHead).not.toBe(spawnInitialBase);

    const spawnPreview = await previewTaskRewind(repoRoot, spawnTask.id, "msg-legacy-spawn");
    expect(spawnPreview.canRestoreCode).toBe(true);
    const spawnRewound = await rewindTaskToMessage(repoRoot, spawnTask.id, {
      messageId: "msg-legacy-spawn",
      mode: "conversation_and_code",
    });
    expect(spawnRewound.restoredCode).toBe(true);
    expect(readTaskState(repoRoot, spawnTask.id).worktree.baseHead).toBe(spawnInitialBase);

    // Case 3: legacy message WITHOUT checkpoint or prior WIP run after staged attach delivery must NOT treat
    // the new post-delivery worktree.baseHead as its pre-turn code checkpoint (conversation_only only!)
    execFileSync("git", ["-C", repoRoot, "checkout", "-b", "feat/legacy-nocp"], { stdio: "ignore" });
    fs.writeFileSync(path.join(repoRoot, "nocp.ts"), "export const v = 0;\n", "utf8");
    execFileSync("git", ["-C", repoRoot, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoRoot, "commit", "-m", "nocp seed"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoRoot, "checkout", "main"], { stdio: "ignore" });

    const nocpTask = await createTask(repoRoot, { title: "Legacy no-checkpoint attach" });
    await createTaskWorktree(repoRoot, nocpTask.id, {
      branchMode: "attach",
      branch: "feat/legacy-nocp",
      branchSource: "local",
      baseBranch: "main",
    });
    const nocpWt = readTaskState(repoRoot, nocpTask.id).worktree.path!;
    await appendTaskMessage(repoRoot, nocpTask.id, {
      id: "msg-legacy-nocp",
      role: "user",
      text: "Old message without checkpoint",
    });
    fs.writeFileSync(path.join(nocpWt, "nocp.ts"), "export const v = 99;\n", "utf8");
    await commitTaskAttachedBranch(repoRoot, nocpTask.id, {
      commitMessage: "feat: staged delivery after old message",
      releaseLocalWorktree: false,
    });

    const nocpPreview = await previewTaskRewind(repoRoot, nocpTask.id, "msg-legacy-nocp");
    expect(nocpPreview.canRestoreCode).toBe(false);
    expect(nocpPreview.checkpointKind).toBe("none");
    await expect(
      rewindTaskToMessage(repoRoot, nocpTask.id, {
        messageId: "msg-legacy-nocp",
        mode: "conversation_and_code",
      }),
    ).rejects.toThrow("缺少可用的代码或方案检查点");
    const nocpConv = await rewindTaskToMessage(repoRoot, nocpTask.id, {
      messageId: "msg-legacy-nocp",
      mode: "conversation_only",
    });
    expect(nocpConv.restoredCode).toBe(false);
    expect(fs.readFileSync(path.join(nocpWt, "nocp.ts"), "utf8")).toBe("export const v = 99;\n");
  });

  test("preserves untouched native providerSessions when rewinding a pre-dispatch handshake failure with matching codeTreeHash", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const created = await createTask(repoRoot, { title: "Rewind preserve hot session" });
    await createTaskWorktree(repoRoot, created.id);
    const wtPath = readTaskState(repoRoot, created.id).worktree.path!;

    // Turn 1 succeeds and establishes a healthy hot AGY session anchored to msg-asst1 + post-turn1 codeTreeHash.
    const cp1 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-u1");
    await appendTaskMessage(repoRoot, created.id, { id: "msg-u1", role: "user", text: "Turn 1", checkpoint: cp1 });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 2;\n", "utf8");
    const wip1 = await commitTaskWipCheckpoint(repoRoot, created.id, "turn");
    await upsertTaskRun(repoRoot, created.id, {
      id: "run-1",
      taskId: created.id,
      action: "turn",
      harness: "agy",
      model: "gemini-4-neon",
      nativeSessionId: "agy-hot-sess",
      status: "succeeded",
      startedAt: Date.now() - 5000,
      endedAt: Date.now() - 4000,
      exitCode: 0,
      durationMs: 1000,
      logPath: "runs/run-1.log",
      codeChanged: true,
      wipCommitHash: wip1.commitHash,
    });
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-a1",
      role: "assistant",
      text: "Updated version to 2",
      runId: "run-1",
    });
    const cp2 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-u2");
    await updateTaskProviderSession(repoRoot, created.id, "lead::agy::gemini-4-neon", {
      harness: "agy",
      model: "gemini-4-neon",
      sessionId: "agy-hot-sess",
      lastSyncedMessageId: "msg-a1",
      lastSyncedRunId: "run-1",
      lastSyncedAt: Date.now() - 4000,
      lastDispatchId: "run-1",
      lastSyncedCodeTreeHash: cp2.codeTreeHash ?? null,
      healthy: true,
    });

    // Turn 2 fails BEFORE prompt dispatch (transient handshake catalog error), leaving code untouched.
    const u2 = (
      await appendTaskMessage(repoRoot, created.id, {
        id: "msg-u2",
        role: "user",
        text: "Turn 2 failed handshake",
        checkpoint: cp2,
      })
    ).message;
    await upsertTaskRun(repoRoot, created.id, {
      id: "run-2-handshake-fail",
      taskId: created.id,
      action: "turn",
      harness: "agy",
      model: "gemini-4-neon",
      nativeSessionId: "agy-hot-sess",
      status: "failed",
      handshakeFailed: true,
      failureCategory: "execution_error",
      errorSummary: "agy acp 无法加载可用模型目录，请检查登录状态或网络代理连接",
      startedAt: u2.at + 10,
      endedAt: u2.at + 1200,
      exitCode: 1,
      durationMs: 1190,
      logPath: "runs/run-2-handshake-fail.log",
      codeChanged: false,
    });
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-a2",
      role: "assistant",
      text: "agy acp 无法加载可用模型目录",
      runId: "run-2-handshake-fail",
    });

    await rewindTaskToMessage(repoRoot, created.id, {
      messageId: u2.id,
      mode: "conversation_only",
    });
    const afterPreserve = readTaskState(repoRoot, created.id);
    expect(afterPreserve.providerSessions["lead::agy::gemini-4-neon"]?.sessionId).toBe("agy-hot-sess");
    expect(afterPreserve.providerSessions["lead::agy::gemini-4-neon"]?.healthy).toBe(true);

    // If a subsequent run ACTUALLY dispatches (not handshakeFailed), rewinding it MUST invalidate the cursor.
    const u3 = (
      await appendTaskMessage(repoRoot, created.id, {
        id: "msg-u3",
        role: "user",
        text: "Turn 3 dispatched and failed mid-turn",
        checkpoint: cp2,
      })
    ).message;
    await upsertTaskRun(repoRoot, created.id, {
      id: "run-3-dispatched-fail",
      taskId: created.id,
      action: "turn",
      harness: "agy",
      model: "gemini-4-neon",
      nativeSessionId: "agy-hot-sess",
      status: "failed",
      failureCategory: "execution_error",
      errorSummary: "mid-turn error",
      startedAt: u3.at + 10,
      endedAt: u3.at + 5000,
      exitCode: 1,
      durationMs: 4990,
      logPath: "runs/run-3-dispatched-fail.log",
      turnsCount: 1,
      codeChanged: false,
    });
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-a3",
      role: "assistant",
      text: "mid-turn error",
      runId: "run-3-dispatched-fail",
    });

    await rewindTaskToMessage(repoRoot, created.id, {
      messageId: u3.id,
      mode: "conversation_only",
    });
    const afterInvalidate = readTaskState(repoRoot, created.id);
    expect(afterInvalidate.providerSessions).toEqual({});
  });

  test("F-3: invalidates Codex providerSession when turn/start was dispatched and server exited before turn/started or usage", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const created = await createTask(repoRoot, { title: "Rewind after Codex post-dispatch crash" });
    const wt = await createTaskWorktree(repoRoot, created.id);
    const wtPath = wt.path!;

    const cp1 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-u1");
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-u1",
      role: "user",
      text: "Turn 1",
      checkpoint: cp1,
    });
    fs.writeFileSync(path.join(wtPath, "app.ts"), "export const version = 2;\n", "utf8");
    const wip1 = await commitTaskWipCheckpoint(repoRoot, created.id, "turn");
    await upsertTaskRun(repoRoot, created.id, {
      id: "run-codex-1",
      taskId: created.id,
      action: "turn",
      harness: "codex",
      model: "gpt-6.2-sol",
      nativeSessionId: "codex-thread-hot",
      status: "succeeded",
      startedAt: Date.now() - 5000,
      endedAt: Date.now() - 4000,
      exitCode: 0,
      durationMs: 1000,
      logPath: "runs/run-codex-1.log",
      codeChanged: true,
      wipCommitHash: wip1.commitHash,
    });
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-a1",
      role: "assistant",
      text: "Done turn 1",
      runId: "run-codex-1",
    });
    const cp2 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-u2");
    await updateTaskProviderSession(repoRoot, created.id, "lead::codex::gpt-6.2-sol", {
      harness: "codex",
      model: "gpt-6.2-sol",
      sessionId: "codex-thread-hot",
      lastSyncedMessageId: "msg-a1",
      lastSyncedRunId: "run-codex-1",
      lastSyncedAt: Date.now() - 4000,
      lastDispatchId: "run-codex-1",
      lastSyncedCodeTreeHash: cp2.codeTreeHash ?? null,
      healthy: true,
    });

    // Spawn a mock codex app-server that accepts initialize + thread/resume, receives turn/start,
    // and exits immediately BEFORE emitting turn/started or token usage.
    const crashAfterTurnStartScript = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock" } }) + "\\n");
        } else if (msg.method === "thread/resume") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "codex-thread-hot" } } }) + "\\n");
        } else if (msg.method === "turn/start") {
          // Server already received turn/start, then crashes before any turn/started or usage notification.
          process.exit(1);
        }
      });
    `;
    const child = spawn(process.execPath, ["-e", crashAfterTurnStartScript], {
      cwd: wtPath,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const codexHandle = driveCodexAppServerProcess(child, {
      cwd: wtPath,
      prompt: "Turn 2 message that server received before crashing",
      model: "gpt-6.2-sol",
      resumedSessionId: "codex-thread-hot",
      permissionPolicy: "write",
      externalSandboxActive: false,
      onApprovalRequest: () => true,
    });
    const driverResult = await codexHandle.done;
    expect(driverResult.exitCode).toBe(1);
    expect(driverResult.handshakeFailed).toBe(false);
    expect(driverResult.errorMessage).toContain("exited unexpectedly");

    const u2 = (
      await appendTaskMessage(repoRoot, created.id, {
        id: "msg-u2",
        role: "user",
        text: "Turn 2 message that server received before crashing",
        checkpoint: cp2,
      })
    ).message;
    await upsertTaskRun(repoRoot, created.id, {
      id: "run-codex-2-post-dispatch-crash",
      taskId: created.id,
      action: "turn",
      harness: "codex",
      model: "gpt-6.2-sol",
      nativeSessionId: driverResult.sessionId,
      status: "failed",
      handshakeFailed: driverResult.handshakeFailed,
      failureCategory: "execution_error",
      errorSummary: driverResult.errorMessage,
      startedAt: u2.at + 10,
      endedAt: u2.at + 500,
      exitCode: 1,
      durationMs: 490,
      logPath: "runs/run-codex-2-post-dispatch-crash.log",
      codeChanged: false,
    });
    await appendTaskMessage(repoRoot, created.id, {
      id: "msg-a2",
      role: "assistant",
      text: driverResult.errorMessage ?? "failed",
      runId: "run-codex-2-post-dispatch-crash",
    });

    await rewindTaskToMessage(repoRoot, created.id, {
      messageId: u2.id,
      mode: "conversation_only",
    });
    // Native Codex thread may already contain Turn 2's prompt, so rewind MUST invalidate the cursor.
    expect(readTaskState(repoRoot, created.id).providerSessions).toEqual({});

    // Even if an older/unmarked run record omits `handshakeFailed` while containing "exited unexpectedly",
    // rewind MUST fail closed and invalidate the cursor unless `handshakeFailed === true` was explicitly recorded.
    await updateTaskProviderSession(repoRoot, created.id, "lead::codex::gpt-6.2-sol", {
      harness: "codex",
      model: "gpt-6.2-sol",
      sessionId: "codex-thread-hot",
      lastSyncedMessageId: "msg-a1",
      lastSyncedRunId: "run-codex-1",
      lastSyncedAt: Date.now() - 4000,
      lastDispatchId: "run-codex-1",
      lastSyncedCodeTreeHash: cp2.codeTreeHash ?? null,
      healthy: true,
    });
    const u3 = (
      await appendTaskMessage(repoRoot, created.id, {
        id: "msg-u3",
        role: "user",
        text: "Turn 3 unmarked crash",
        checkpoint: cp2,
      })
    ).message;
    await upsertTaskRun(repoRoot, created.id, {
      id: "run-codex-3-unmarked",
      taskId: created.id,
      action: "turn",
      harness: "codex",
      model: "gpt-6.2-sol",
      nativeSessionId: "codex-thread-hot",
      status: "failed",
      failureCategory: "execution_error",
      errorSummary: "codex app-server exited unexpectedly (code=1)",
      startedAt: u3.at + 10,
      endedAt: u3.at + 500,
      exitCode: 1,
      durationMs: 490,
      logPath: "runs/run-codex-3-unmarked.log",
      codeChanged: false,
    });
    await rewindTaskToMessage(repoRoot, created.id, {
      messageId: u3.id,
      mode: "conversation_only",
    });
    expect(readTaskState(repoRoot, created.id).providerSessions).toEqual({});
  });

  test("P1 #2: rewinding past a full review does NOT promote an earlier partial delegated review into task.latestReview", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const created = await createTask(repoRoot, { title: "Rewind Partial Delegation" });
    await createTaskWorktree(repoRoot, created.id);

    const cp1 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-u1");
    const u1 = (
      await appendTaskMessage(repoRoot, created.id, {
        id: "msg-u1",
        role: "user",
        text: "Turn 1",
        checkpoint: cp1,
      })
    ).message;

    // Persist a partial delegated review message directly after Turn 1.
    const { mutateTask } = await import("../../src/core/task_store.ts");
    const treeHash = cp1.codeTreeHash ?? "a".repeat(64);
    const commitHash = cp1.gitCommit ?? "0".repeat(40);
    await mutateTask(repoRoot, created.id, undefined, (cur, now) => ({
      state: {
        ...cur,
        messages: [
          ...cur.messages,
          {
            id: "msg-del-rev",
            runId: "run-del-1",
            role: "reviewer",
            at: now,
            text: "partial delegated review",
            harness: "codex",
            model: "reader",
            delegation: {
              kind: "review",
              status: "succeeded",
              delegatedByRunId: "run-lead-1",
              sourceMessageId: u1.id,
              dispatchSeq: 1,
              commit: commitHash,
              tree: treeHash,
              baseline: commitHash,
              tip: commitHash,
              files: ["README.md"],
              objective: "check readme",
            },
            reviewReport: {
              id: "run-del-1",
              reviewerHarness: "codex",
              reviewerModel: "reader",
              verdict: "pass",
              summary: "partial delegated pass",
              markdown: "partial delegated pass",
              reviewedAt: now,
              reviewedCommit: commitHash,
              reviewedCodeTreeHash: treeHash,
              reviewedBaseBranchHead: commitHash,
              evidence: {
                dispatchSeq: 1,
                baselineHead: commitHash,
                requirements: "b".repeat(64),
                scope: "c".repeat(64),
                coverage: "partial",
              },
            },
          },
        ],
      },
    }));

    // Ensure task.latestReview is still null (partial delegated review never promotes).
    expect(readTaskState(repoRoot, created.id).latestReview).toBeNull();

    // Now add Turn 2 + a full review (which sets task.latestReview).
    const cp2 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-u2");
    const u2 = (
      await appendTaskMessage(repoRoot, created.id, {
        id: "msg-u2",
        role: "user",
        text: "Turn 2",
        checkpoint: cp2,
      })
    ).message;
    const fullRevAt = u2.at + 50;
    await mutateTask(repoRoot, created.id, undefined, (cur) => {
      const fullReport = {
        id: "run-full-rev",
        reviewerHarness: "codex",
        reviewerModel: "gpt-5.4",
        verdict: "block" as const,
        summary: "full review block",
        markdown: "full review block",
        reviewedAt: fullRevAt,
        reviewedCommit: commitHash,
        reviewedCodeTreeHash: treeHash,
        reviewedBaseBranchHead: commitHash,
      };
      return {
        state: {
          ...cur,
          latestReview: fullReport,
          messages: [
            ...cur.messages,
            {
              id: "msg-full-rev",
              runId: "run-full-rev",
              role: "reviewer",
              at: fullRevAt,
              text: "full review block",
              reviewReport: fullReport,
            },
          ],
        },
      };
    });
    expect(readTaskState(repoRoot, created.id).latestReview?.id).toBe("run-full-rev");

    // Rewind to Turn 2: removes full review while keeping Turn 1 & partial delegated review.
    // latestReview MUST become null, NOT the partial delegated review!
    await rewindTaskToMessage(repoRoot, created.id, {
      messageId: u2.id,
      mode: "conversation_only",
    });
    const afterRewind = readTaskState(repoRoot, created.id);
    expect(afterRewind.messages.some((m) => m.id === "msg-del-rev")).toBeTrue();
    expect(afterRewind.latestReview).toBeNull();
  });

  test("M6: rewindTaskToMessage rejects while an on-disk running delegation exists and succeeds once settled", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot);
    const created = await createTask(repoRoot, { title: "Rewind Running Delegation Guard" });
    await createTaskWorktree(repoRoot, created.id);
    const cp1 = await captureTaskMessageCheckpoint(repoRoot, created.id, "msg-r1");
    const u1 = (
      await appendTaskMessage(repoRoot, created.id, {
        id: "msg-r1",
        role: "user",
        text: "Turn 1",
        checkpoint: cp1,
      })
    ).message;
    const { mutateTask } = await import("../../src/core/task_store.ts");
    const treeHash = cp1.codeTreeHash ?? "a".repeat(64);
    const commitHash = cp1.gitCommit ?? "0".repeat(40);
    await mutateTask(repoRoot, created.id, undefined, (cur, now) => ({
      state: {
        ...cur,
        messages: [
          ...cur.messages,
          {
            id: "msg-del-active",
            runId: "run-del-active",
            role: "system",
            at: now,
            text: "running",
            harness: "codex",
            model: "reader",
            delegation: {
              kind: "research",
              status: "running",
              delegatedByRunId: "run-p1",
              sourceMessageId: u1.id,
              dispatchSeq: 1,
              commit: commitHash,
              tree: treeHash,
              baseline: commitHash,
              tip: commitHash,
              files: ["README.md"],
              objective: "inspect",
            },
          },
        ],
      },
    }));

    // Blocked while delegation is running.
    await expect(
      rewindTaskToMessage(repoRoot, created.id, { messageId: u1.id, mode: "conversation_only" }),
    ).rejects.toThrow("只读委派");

    // Mark legacy delegation settled -> rewind succeeds cleanly!
    await mutateTask(repoRoot, created.id, undefined, (cur) => ({
      state: {
        ...cur,
        messages: cur.messages.map((m) =>
          m.runId === "run-del-active" && m.delegation
            ? { ...m, delegation: { ...m.delegation, status: "cancelled" } }
            : m,
        ),
      },
    }));
    const res = await rewindTaskToMessage(repoRoot, created.id, { messageId: u1.id, mode: "conversation_only" });
    expect(res.removedMessages).toBe(2);
  });
});
