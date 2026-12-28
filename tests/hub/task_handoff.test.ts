import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  createTask,
  createTaskWorktree,
  ensureGeneralWorkspaceInitializedSync,
  initProject,
  inspectTaskWorktree,
  readTaskPlanMarkdown,
  readTaskState,
  saveTaskPlan,
  taskHandoffPath,
  updateTaskProviderSession,
} from "../../src/core/engine.ts";
import { SCHEMA_VERSION } from "../../src/core/types.ts";
import { validateTaskState } from "../../src/core/validate.ts";
import { buildTaskHandoffBrief, TASK_HANDOFF_BRIEF_MAX_BYTES } from "../../src/hub/context_brief.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { createHandedOffTask, previewTaskHandoff } from "../../src/hub/handoff.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";
import { mockCodexHarness } from "../mock_harness.ts";

const tempDirs: string[] = [];
const servers: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeIsolatedEnv(): { rootDir: string; repoRoot: string; hubDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-handoff-"));
  const repoRoot = path.join(rootDir, "repo");
  const hubDir = path.join(rootDir, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(rootDir);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "README.md"), "# Demo Repo\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "keep.txt"), "original keep\n", "utf8");
  fs.writeFileSync(path.join(repoRoot, "remove-me.txt"), "will be deleted\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoRoot, stdio: "ignore" });
  return { rootDir, repoRoot, hubDir };
}

function makeMockExecutor(capturedPrompts?: string[]): HubExecutor {
  const driver: HarnessRunDriver = {
    id: "mock",
    canHandle: () => true,
    resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
    capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: true }),
    attach: (_child, options) => {
      capturedPrompts?.push(options.prompt);
      const done = (async () => {
        options.onReplyText("已接收交接简报并完成首轮推进。");
        return { exitCode: 0, sessionId: `sess-fresh-${Date.now().toString(36)}` };
      })();
      return {
        driverId: "mock",
        capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: true },
        done,
        cancel: () => {},
        steer: async () => ({ accepted: false, mode: "none" as const }),
        flush: () => {},
        readReplyTail: () => "",
      };
    },
  };
  return new HubExecutor({
    initialHarnesses: [mockCodexHarness()],
    driverRegistry: new RunDriverRegistry([driver]),
  });
}

afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop();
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

describe("Stage 2.1 One-Click Task Handoff / Fork", () => {
  test("validates schemaVersion 7 optional handedOffFrom and handedOffTo (cap 50)", async () => {
    const { repoRoot } = makeIsolatedEnv();
    await initProject(repoRoot, { privacyMode: "local" });
    const task = await createTask(repoRoot, { title: "Schema validation task" });

    // Valid handedOffFrom + handedOffTo passes schema v7 validation.
    const validRaw = {
      ...task,
      schemaVersion: SCHEMA_VERSION,
      handedOffFrom: {
        taskId: "task-abcdef12",
        taskTitle: "Source Task",
        branch: "task/abcdef12",
        handedOffAt: Date.now(),
        originMode: "current_state",
      },
      handedOffTo: [
        {
          taskId: "task-12345678",
          taskTitle: "Child Task",
          handedOffAt: Date.now(),
        },
      ],
    };
    const validated = validateTaskState(validRaw);
    expect(validated.schemaVersion).toBe(7);
    expect(validated.handedOffFrom?.originMode).toBe("current_state");
    expect(validated.handedOffTo?.length).toBe(1);

    // Invalid originMode rejected.
    expect(() =>
      validateTaskState({
        ...validRaw,
        handedOffFrom: { ...validRaw.handedOffFrom, originMode: "invalid_mode" },
      }),
    ).toThrow(/handedOffFrom/);

    // Invalid taskId rejected.
    expect(() =>
      validateTaskState({
        ...validRaw,
        handedOffTo: [{ taskId: "not-a-task", taskTitle: "Bad", handedOffAt: Date.now() }],
      }),
    ).toThrow(/handedOffTo/);

    // More than 50 handedOffTo entries rejected.
    const fiftyOne = Array.from({ length: 51 }, (_, i) => ({
      taskId: `task-${String(i).padStart(8, "a")}`,
      taskTitle: `Target ${i}`,
      handedOffAt: Date.now() + i,
    }));
    expect(() =>
      validateTaskState({
        ...validRaw,
        handedOffTo: fiftyOne,
      }),
    ).toThrow(/handedOffTo/);
  });

  test("buildTaskHandoffBrief produces 4 crisp sections within ~4-6KB cap", async () => {
    const { repoRoot } = makeIsolatedEnv();
    await initProject(repoRoot, { privacyMode: "local" });
    const task = await createTask(repoRoot, { title: "Long running refactor" });
    await saveTaskPlan(repoRoot, task.id, "# Refactor Plan\n\n## Phase 1\nMigrate auth layer.\n\n## Phase 2\nAdd tests.\n");
    await appendTaskMessage(repoRoot, task.id, { role: "user", text: "重构登录与会话模块，拆清边界。" });
    await appendTaskMessage(repoRoot, task.id, {
      role: "assistant",
      text: `已完成第一阶段拆分。${"细节记录 ".repeat(1500)}`,
    });
    const state = readTaskState(repoRoot, task.id);
    const brief = buildTaskHandoffBrief({
      projectRoot: repoRoot,
      task: state,
      goal: "补齐 OAuth 回调与 E2E 测试",
      workspace: {
        branch: "task/abc123",
        baseBranch: "main",
        diffStats: { filesChanged: 3, additions: 120, deletions: 40 },
        changedFiles: ["src/auth.ts", "src/session.ts", "tests/auth.test.ts"],
        dirty: true,
      },
    });

    expect(brief).toContain("## 1. Goal & Next Step");
    expect(brief).toContain("补齐 OAuth 回调与 E2E 测试");
    expect(brief).toContain("## 2. Current State & Modified Files");
    expect(brief).toContain("`src/auth.ts`");
    expect(brief).toContain("## 3. Key Decisions & Recent Turns");
    expect(brief).toContain("## 4. Source Provenance & Pointers");
    expect(brief).toContain(task.id);
    expect(brief).toContain("plan.md");
    expect(Buffer.byteLength(brief, "utf8")).toBeLessThanOrEqual(TASK_HANDOFF_BRIEF_MAX_BYTES + 64);
  });

  test("preview & handoff supports base, current_branch, and current_state (dirty + untracked + binary) without mutating source", async () => {
    const { repoRoot } = makeIsolatedEnv();
    await initProject(repoRoot, { privacyMode: "local" });
    const executor = makeMockExecutor();

    const source = await createTask(repoRoot, { title: "Core Feature Task" });
    const sourceWt = await createTaskWorktree(repoRoot, source.id, { branchMode: "spawn", baseBranch: "main" });
    expect(sourceWt.path).toBeTruthy();
    const srcWtPath = sourceWt.path!;

    await saveTaskPlan(repoRoot, source.id, "# Feature Plan\n\n- Implement core API\n- Add UI dialog\n");
    await appendTaskMessage(repoRoot, source.id, { role: "user", text: "实现核心模块" });
    await appendTaskMessage(repoRoot, source.id, { role: "assistant", text: "已提交基础框架，并做了本地验证改动。" });
    await updateTaskProviderSession(repoRoot, source.id, "codex", {
      harness: "codex",
      model: "gpt-5.4",
      sessionId: "sess-old-heavy-context",
      lastDispatchId: "run-old-1",
      healthy: true,
      lastSyncedAt: Date.now(),
    });

    // 1. Add a commit on source branch.
    fs.writeFileSync(path.join(srcWtPath, "committed.ts"), "export const committed = 1;\n", "utf8");
    execFileSync("git", ["add", "committed.ts"], { cwd: srcWtPath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: add committed file"], { cwd: srcWtPath, stdio: "ignore" });

    // Clean preview check: current_branch enabled, current_state disabled.
    const cleanPreview = await previewTaskHandoff(repoRoot, source.id, "继续完善 UI");
    expect(cleanPreview.isGitRepo).toBe(true);
    expect(cleanPreview.isDirty).toBe(false);
    expect(cleanPreview.canCarryCurrentBranch).toBe(true);
    expect(cleanPreview.canCarryCurrentState).toBe(false);
    expect(cleanPreview.hasPlan).toBe(true);
    expect(cleanPreview.suggestedTitle).toContain("继续完善 UI");

    // 2. Add dirty edits: modified tracked file, deleted tracked file, untracked text file, untracked binary file.
    fs.writeFileSync(path.join(srcWtPath, "keep.txt"), "modified in source\n", "utf8");
    fs.unlinkSync(path.join(srcWtPath, "remove-me.txt"));
    fs.writeFileSync(path.join(srcWtPath, "untracked-note.md"), "# Draft note\n", "utf8");
    const binaryPayload = Buffer.from([0x00, 0x01, 0x02, 0x7f, 0x80, 0xfe, 0xff]);
    fs.writeFileSync(path.join(srcWtPath, "asset.bin"), binaryPayload);

    const dirtyPreview = await previewTaskHandoff(repoRoot, source.id);
    expect(dirtyPreview.isDirty).toBe(true);
    expect(dirtyPreview.canCarryCurrentState).toBe(true);
    expect(dirtyPreview.briefMarkdown).toContain("keep.txt");

    const sourceStatusBefore = execFileSync("git", ["status", "--porcelain=v1"], { cwd: srcWtPath }).toString("utf8");
    const sourceHeadBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: srcWtPath }).toString("utf8").trim();

    // A) originMode: "base" — clean worktree from main, NO committed.ts and NO dirty files, copyPlan: false.
    const baseRes = await createHandedOffTask(
      {
        projectRoot: repoRoot,
        sourceTaskId: source.id,
        title: "Clean Base Fork",
        originMode: "base",
        copyPlan: false,
      },
      { executor },
    );
    expect(baseRes.originMode).toBe("base");
    expect(baseRes.copiedPlan).toBe(false);
    expect(baseRes.detail.state.providerSessions).toEqual({});
    expect(baseRes.detail.state.handedOffFrom?.taskId).toBe(source.id);
    expect(baseRes.detail.state.handedOffFrom?.originMode).toBe("base");
    expect(baseRes.detail.state.messages.length).toBe(1);
    expect(baseRes.detail.state.messages[0]?.role).toBe("system");
    expect(readTaskPlanMarkdown(repoRoot, baseRes.detail.state.id)).toBeNull();
    expect(fs.existsSync(taskHandoffPath(repoRoot, baseRes.detail.state.id))).toBe(true);
    const baseWtPath = baseRes.detail.state.worktree.path!;
    expect(fs.existsSync(path.join(baseWtPath, "committed.ts"))).toBe(false);
    expect(fs.readFileSync(path.join(baseWtPath, "keep.txt"), "utf8")).toBe("original keep\n");

    // B) originMode: "current_branch" — stacked on source branch, has committed.ts, clean working tree.
    const branchRes = await createHandedOffTask(
      {
        projectRoot: repoRoot,
        sourceTaskId: source.id,
        title: "Stacked Branch Fork",
        originMode: "current_branch",
        copyPlan: true,
      },
      { executor },
    );
    expect(branchRes.originMode).toBe("current_branch");
    expect(branchRes.copiedPlan).toBe(true);
    expect(readTaskPlanMarkdown(repoRoot, branchRes.detail.state.id)).toContain("Implement core API");
    expect(branchRes.detail.state.worktree.baseBranch).toBe(sourceWt.branch);
    const branchWtPath = branchRes.detail.state.worktree.path!;
    expect(fs.existsSync(path.join(branchWtPath, "committed.ts"))).toBe(true);
    expect(fs.readFileSync(path.join(branchWtPath, "keep.txt"), "utf8")).toBe("original keep\n");
    expect(fs.existsSync(path.join(branchWtPath, "untracked-note.md"))).toBe(false);
    const branchInsp = await inspectTaskWorktree(repoRoot, branchRes.detail.state.id);
    expect(branchInsp.dirty).toBe(false);
    expect(branchInsp.diffStats.filesChanged).toBe(0);

    // C) originMode: "current_state" — carries dirty + deleted + untracked text + binary unstaged into NEW worktree!
    const stateRes = await createHandedOffTask(
      {
        projectRoot: repoRoot,
        sourceTaskId: source.id,
        title: "Current State Fork",
        originMode: "current_state",
        copyPlan: true,
      },
      { executor },
    );
    expect(stateRes.originMode).toBe("current_state");
    expect(stateRes.detail.state.providerSessions).toEqual({});
    expect(stateRes.detail.state.handedOffFrom?.originMode).toBe("current_state");
    const newWtPath = stateRes.detail.state.worktree.path!;
    const newHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: newWtPath }).toString("utf8").trim();
    expect(newHead).toBe(sourceHeadBefore);

    // Verify all carried edits exist in new worktree and are UNSTAGED (index matches HEAD).
    expect(fs.readFileSync(path.join(newWtPath, "committed.ts"), "utf8")).toBe("export const committed = 1;\n");
    expect(fs.readFileSync(path.join(newWtPath, "keep.txt"), "utf8")).toBe("modified in source\n");
    expect(fs.existsSync(path.join(newWtPath, "remove-me.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(newWtPath, "untracked-note.md"), "utf8")).toBe("# Draft note\n");
    expect(Buffer.compare(fs.readFileSync(path.join(newWtPath, "asset.bin")), binaryPayload)).toBe(0);
    const stagedDiff = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: newWtPath }).toString("utf8").trim();
    expect(stagedDiff).toBe("");
    const newStatus = execFileSync("git", ["status", "--porcelain=v1"], { cwd: newWtPath }).toString("utf8");
    expect(newStatus).toContain(" M keep.txt");
    expect(newStatus).toContain(" D remove-me.txt");
    expect(newStatus).toContain("?? untracked-note.md");
    expect(newStatus).toContain("?? asset.bin");

    // Verify source worktree is 100% untouched!
    const sourceStatusAfter = execFileSync("git", ["status", "--porcelain=v1"], { cwd: srcWtPath }).toString("utf8");
    const sourceHeadAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: srcWtPath }).toString("utf8").trim();
    expect(sourceStatusAfter).toBe(sourceStatusBefore);
    expect(sourceHeadAfter).toBe(sourceHeadBefore);

    // Verify reverse links recorded on source task (all 3 forks).
    const updatedSource = readTaskState(repoRoot, source.id);
    expect(updatedSource.handedOffTo?.map((t) => t.taskId)).toEqual([
      baseRes.detail.state.id,
      branchRes.detail.state.id,
      stateRes.detail.state.id,
    ]);
  });

  test("handles general workspace & non-Git fallback and optional initialPrompt Turn 1 dispatch", async () => {
    const { rootDir } = makeIsolatedEnv();
    const capturedPrompts: string[] = [];
    const executor = makeMockExecutor(capturedPrompts);

    // 1. General workspace fallback.
    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
    const genTask = await createTask(generalRoot, { title: "架构头脑风暴" });
    await appendTaskMessage(generalRoot, genTask.id, { role: "user", text: "讨论消息队列选型" });
    const genPreview = await previewTaskHandoff(generalRoot, genTask.id, "敲定最终落地清单");
    expect(genPreview.isGeneral).toBe(true);
    expect(genPreview.isGitRepo).toBe(false);
    expect(genPreview.canCarryCurrentState).toBe(false);

    const genFork = await createHandedOffTask(
      {
        projectRoot: generalRoot,
        sourceTaskId: genTask.id,
        originMode: "current_state", // should cleanly fall back to "base"
        initialPrompt: "请基于交接简报输出最终清单",
      },
      { executor },
    );
    expect(genFork.originMode).toBe("base");
    expect(genFork.detail.state.worktree.enabled).toBe(false);
    expect(genFork.dispatch).toBeTruthy();

    // Wait for mock Turn 1 to finish.
    const deadline = Date.now() + 5_000;
    while (executor.getActiveTaskIdsForRoot(generalRoot).size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(capturedPrompts.length).toBe(1);
    expect(capturedPrompts[0]).toContain("请基于交接简报输出最终清单");
    const afterTurn = readTaskState(generalRoot, genFork.detail.state.id);
    expect(afterTurn.messages.some((m) => m.role === "assistant" && m.text.includes("已接收交接简报"))).toBe(true);

    // 2. Plain non-Git directory project fallback.
    const plainDir = path.join(rootDir, "plain-project");
    fs.mkdirSync(plainDir, { recursive: true });
    await initProject(plainDir, { privacyMode: "local" });
    const plainTask = await createTask(plainDir, { title: "文档整理", worktree: { enabled: false } });
    const plainFork = await createHandedOffTask(
      {
        projectRoot: plainDir,
        sourceTaskId: plainTask.id,
        originMode: "current_branch",
      },
      { executor },
    );
    expect(plainFork.originMode).toBe("base");
    expect(plainFork.detail.state.worktree.enabled).toBe(false);
    expect(plainFork.detail.state.handedOffFrom?.taskId).toBe(plainTask.id);
  });

  test("exposes GET /api/tasks/:id/handoff/preview and POST /api/tasks/:id/handoff (201)", async () => {
    const { repoRoot } = makeIsolatedEnv();
    await initProject(repoRoot, { privacyMode: "local" });
    const executor = makeMockExecutor();
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    servers.push(server);

    const source = await createTask(repoRoot, { title: "API Source Task" });
    await createTaskWorktree(repoRoot, source.id, { branchMode: "spawn", baseBranch: "main" });
    await appendTaskMessage(repoRoot, source.id, { role: "user", text: "先实现后端 API" });

    const previewRes = await fetch(
      `${server.url}/api/tasks/${source.id}/handoff/preview?goal=${encodeURIComponent("继续做前端弹窗")}`,
    );
    expect(previewRes.status).toBe(200);
    const previewBody = (await previewRes.json()) as { preview: { suggestedTitle: string; briefMarkdown: string } };
    expect(previewBody.preview.suggestedTitle).toContain("继续做前端弹窗");
    expect(previewBody.preview.briefMarkdown).toContain("继续做前端弹窗");

    const postRes = await fetch(`${server.url}/api/tasks/${source.id}/handoff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Frontend Handoff Task",
        goal: "继续做前端弹窗",
        briefMarkdown: "## 1. Goal & Next Step\nCustom edited brief\n",
        originMode: "base",
        copyPlan: true,
      }),
    });
    expect(postRes.status).toBe(201);
    const postBody = (await postRes.json()) as {
      detail: { state: { id: string; title: string; compactedSummary: string; providerSessions: Record<string, unknown>; handedOffFrom?: { taskId: string } } };
    };
    expect(postBody.detail.state.title).toBe("Frontend Handoff Task");
    expect(postBody.detail.state.compactedSummary).toBe("## 1. Goal & Next Step\nCustom edited brief");
    expect(postBody.detail.state.providerSessions).toEqual({});
    expect(postBody.detail.state.handedOffFrom?.taskId).toBe(source.id);
  });
});
