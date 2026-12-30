import { mockCodexHarness } from "../mock_harness.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  enqueueTurn,
  ensureGeneralWorkspaceInitializedSync,
  ensureTaskWorktreeMounted,
  generalWorkspaceRoot,
  readTaskState,
  reopenTask,
  saveTaskPlan,
  taskJsonPath,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { withProjectWriteLock } from "../../src/core/fs.ts";
import { GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME } from "../../src/core/types.ts";
import { runCli } from "../../src/cli/index.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { promoteGeneralTaskAcrossDevices } from "../../src/desktop-ui/deviceApi.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const handles: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeNonGitWorkspace(): { plainDir: string; hubDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-general-srv-"));
  const plainDir = path.join(root, "plain");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(plainDir, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;
  return { plainDir, hubDir };
}

function makeGitRepo(parent: string, name: string): string {
  const repoRoot = path.join(parent, name);
  fs.mkdirSync(repoRoot, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "README.md"), "# repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return repoRoot;
}

afterEach(() => {
  while (handles.length > 0) handles.pop()!.stop();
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

describe("Mangosteen Server General Workspace API", () => {
  test("boots cleanly with zero registered projects, serves general workspace APIs, and enriches WS projectId", async () => {
    const { plainDir } = makeNonGitWorkspace();

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onDelta("text", "你好，这是通用会话回复。");
          options.onReplyText("你好，这是通用会话回复。");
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
    const server = await startMangosteenServer({
      root: plainDir,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    // 1. Hub state defaults activeProjectId to __general__ even with 0 registered projects.
    const hubState = await fetch(`${server.url}/api/hub/state`).then((r) => r.json()) as {
      hubMode: boolean;
      activeProjectId: string | null;
      projects: unknown[];
      generalWorkspace: { id: string; kind: string; name: string } | null;
    };
    expect(hubState.hubMode).toBe(true);
    expect(hubState.projects).toEqual([]);
    expect(hubState.activeProjectId).toBe(GENERAL_WORKSPACE_ID);
    expect(hubState.generalWorkspace).toMatchObject({
      id: GENERAL_WORKSPACE_ID,
      kind: "general",
      name: GENERAL_WORKSPACE_NAME,
    });

    // 2. GET /api/project works with or without ?project=__general__ and reports workspaceKind="general".
    const projRes = await fetch(`${server.url}/api/project`).then((r) => r.json()) as {
      initialized: boolean;
      workspaceKind: string;
      currentBranch: string | null;
      defaultBranch: string | null;
    };
    expect(projRes.initialized).toBe(true);
    expect(projRes.workspaceKind).toBe("general");
    expect(projRes.currentBranch).toBeNull();
    expect(projRes.defaultBranch).toBeNull();

    // 3. Connect WS to verify projectId="__general__" enrichment on live events.
    const wsEvents: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(`${server.url.replace("http://", "ws://")}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WS failed")), { once: true });
    });
    ws.addEventListener("message", (evt) => {
      try {
        wsEvents.push(JSON.parse(String(evt.data)) as Record<string, unknown>);
      } catch {
        // Ignore.
      }
    });

    // 4. Create general conversation (useWorktree is forced false).
    const createRes = await fetch(`${server.url}/api/tasks?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initialPrompt: "聊聊数据库架构", useWorktree: true }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as {
      detail: { state: { id: string; worktree: { enabled: boolean; path: string | null } } };
    };
    const taskId = created.detail.state.id;
    expect(created.detail.state.worktree.enabled).toBe(false);
    expect(created.detail.state.worktree.path).toBeNull();

    // Wait for completion.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const task = await fetch(
        `${server.url}/api/tasks/${taskId}?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      ).then((r) => r.json()) as { detail: { state: { messages: Array<{ role: string; text: string }> } } };
      if (task.detail.state.messages.some((m) => m.role === "assistant")) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    expect(wsEvents.some((ev) => ev.type === "run.ended" && ev.projectId === GENERAL_WORKSPACE_ID)).toBe(true);
    ws.close();

    // 5. Files & diff endpoints degrade cleanly; git delivery & built-in mutations reject with 400.
    const filesRes = await fetch(
      `${server.url}/api/tasks/${taskId}/files?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
    );
    expect(filesRes.status).toBe(200);
    expect(await filesRes.json()).toEqual({ files: [] });

    const diffRes = await fetch(
      `${server.url}/api/tasks/${taskId}/diff?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
    );
    expect(diffRes.status).toBe(200);
    const diffJson = await diffRes.json() as { observation: { diffStatus: string; isGitRepo: boolean } };
    expect(diffJson.observation.isGitRepo).toBe(false);
    expect(diffJson.observation.diffStatus).toBe("unavailable");

    const mergeRes = await fetch(
      `${server.url}/api/tasks/${taskId}/deliver/merge?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) },
    );
    expect(mergeRes.status).toBe(400);

    const deleteBuiltinRes = await fetch(
      `${server.url}/api/hub/projects/${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      { method: "DELETE" },
    );
    expect(deleteBuiltinRes.status).toBe(400);

    const patchBuiltinRes = await fetch(
      `${server.url}/api/hub/projects/${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "x" }) },
    );
    expect(patchBuiltinRes.status).toBe(400);

    // 6. Registering a project, switching to __general__, and removing the project falls back to __general__.
    const repoRoot = makeGitRepo(path.dirname(plainDir), "sample-repo");
    const { project } = registerHubProject(repoRoot, { activate: true });

    const actGen = await fetch(
      `${server.url}/api/hub/projects/${encodeURIComponent(GENERAL_WORKSPACE_ID)}/activate`,
      { method: "POST" },
    );
    expect(actGen.status).toBe(200);
    expect((await actGen.json() as { activeProjectId: string }).activeProjectId).toBe(GENERAL_WORKSPACE_ID);

    const actProj = await fetch(
      `${server.url}/api/hub/projects/${encodeURIComponent(project.id)}/activate`,
      { method: "POST" },
    );
    expect(actProj.status).toBe(200);

    const rmProj = await fetch(
      `${server.url}/api/hub/projects/${encodeURIComponent(project.id)}`,
      { method: "DELETE" },
    );
    expect(rmProj.status).toBe(200);
    expect((await rmProj.json() as { activeProjectId: string }).activeProjectId).toBe(GENERAL_WORKSPACE_ID);
  });

  test("serves scratch-files, promotes general chat to a project, aggregates cross-workspace attention, and supports CLI --general", async () => {
    const { plainDir } = makeNonGitWorkspace();
    const repoRoot = makeGitRepo(path.dirname(plainDir), "promo-repo");
    const { project } = registerHubProject(repoRoot, { name: "PromoRepo", activate: false });

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onReplyText("已按继承的方案开始在项目中实施。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: false, mode: "none" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const server = await startMangosteenServer({
      root: plainDir,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    // 1. Create general chat, add scratch artifact + plan.md, verify scratch-files API.
    const created = await fetch(`${server.url}/api/tasks?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Phase2 验证讨论" }),
    }).then((r) => r.json()) as { detail: { state: { id: string } } };
    const genTaskId = created.detail.state.id;
    const { root: genRoot } = ensureGeneralWorkspaceInitializedSync();
    await saveTaskPlan(genRoot, genTaskId, "# 实施计划\n\n1. 创建模块\n2. 补齐测试");
    const scratchDir = (await ensureTaskWorktreeMounted(genRoot, genTaskId)).codeRoot;
    fs.writeFileSync(path.join(scratchDir, "summary.csv"), "k,v\na,1\n", "utf8");

    const scratchList = await fetch(
      `${server.url}/api/tasks/${genTaskId}/scratch-files?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
    ).then((r) => r.json()) as { files: Array<{ path: string; isText: boolean }> };
    expect(scratchList.files).toHaveLength(1);
    expect(scratchList.files[0]?.path).toBe("summary.csv");

    const preview = await fetch(
      `${server.url}/api/tasks/${genTaskId}/scratch-files/content?path=summary.csv&project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
    ).then((r) => r.json()) as { content: string };
    expect(preview.content).toContain("a,1");

    const dlRes = await fetch(
      `${server.url}/api/tasks/${genTaskId}/scratch-files/content?path=summary.csv&download=1&project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toContain("attachment;");

    // Non-ASCII filename download succeeds without ByteString header errors.
    fs.writeFileSync(path.join(scratchDir, "报告.pdf"), Buffer.from("%PDF-1.4\n"));
    const utf8DlRes = await fetch(
      `${server.url}/api/tasks/${genTaskId}/scratch-files/content?path=${encodeURIComponent("报告.pdf")}&download=1&project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
    );
    expect(utf8DlRes.status).toBe(200);
    expect(utf8DlRes.headers.get("content-disposition")).toContain('filename="__.pdf"');
    expect(utf8DlRes.headers.get("content-disposition")).toContain("filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf");

    // Editing an existing project's root to point at <hub>/general is rejected with 400.
    const hijackRes = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(project.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root: generalWorkspaceRoot() }),
    });
    expect(hijackRes.status).toBe(400);

    const escapeRes = await fetch(
      `${server.url}/api/tasks/${genTaskId}/scratch-files/content?path=../evil.txt&project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
    );
    expect(escapeRes.status).toBe(400);

    // 2. Promote general chat to PromoRepo with initialPrompt (defaults to closing source general chat).
    const promoteRes = await fetch(
      `${server.url}/api/tasks/${genTaskId}/promote?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetProjectId: project.id,
          useWorktree: true,
          initialPrompt: "请按方案开始实现",
        }),
      },
    );
    expect(promoteRes.status).toBe(201);
    const promoted = await promoteRes.json() as {
      projectId: string;
      copiedPlan: boolean;
      sourceClosed?: boolean;
      detail: { state: { id: string; title: string; worktree: { enabled: boolean } }; planMarkdown: string | null };
    };
    expect(promoted.projectId).toBe(project.id);
    expect(promoted.copiedPlan).toBe(true);
    expect(promoted.sourceClosed).toBe(true);
    expect(promoted.detail.state.worktree.enabled).toBe(true);
    expect(promoted.detail.planMarkdown).toContain("实施计划");

    // Source general conversation is closed, records promotion target & system notice, and preserves scratch files.
    const sourceAfterFirstPromote = readTaskState(genRoot, genTaskId);
    expect(sourceAfterFirstPromote.status).toBe("closed");
    expect(sourceAfterFirstPromote.promotedTo).toHaveLength(1);
    expect(sourceAfterFirstPromote.promotedTo?.[0]).toMatchObject({
      projectId: project.id,
      projectName: project.name,
      taskId: promoted.detail.state.id,
      taskTitle: promoted.detail.state.title,
    });
    expect(sourceAfterFirstPromote.messages.at(-1)?.role).toBe("system");
    expect(sourceAfterFirstPromote.messages.at(-1)?.text).toContain("已关闭归档");
    const scratchAfterClose = await fetch(
      `${server.url}/api/tasks/${genTaskId}/scratch-files?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
    ).then((r) => r.json()) as { files: Array<{ path: string }> };
    expect(scratchAfterClose.files.some((f) => f.path === "summary.csv")).toBe(true);

    // Wait for promoted run to finish.
    const deadline = Date.now() + 5_000;
    while (executor.getActiveTaskIdsForRoot(repoRoot).size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // 3. Reopen general conversation, then verify cross-workspace attention queue returns items from BOTH spaces.
    await reopenTask(genRoot, genTaskId);
    await updateTaskMeta(genRoot, genTaskId, { attentionReason: "通用会话待处理" });
    await updateTaskMeta(repoRoot, promoted.detail.state.id, { attentionReason: "项目任务待处理" });
    const attention = await fetch(`${server.url}/api/hub/attention`).then((r) => r.json()) as {
      tasks: Array<{ id: string; projectId: string | null; projectName: string; workspaceKind: string }>;
    };
    expect(attention.tasks.some((t) => t.id === genTaskId && t.projectId === GENERAL_WORKSPACE_ID && t.workspaceKind === "general")).toBe(true);
    expect(attention.tasks.some((t) => t.id === promoted.detail.state.id && t.projectId === project.id && t.workspaceKind === "project")).toBe(true);

    // 4. Promote with closeSource=false keeps source open and still appends the second promotedTo record even if dispatch fails.
    const partialPromoteRes = await fetch(
      `${server.url}/api/tasks/${genTaskId}/promote?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetProjectId: project.id,
          title: "首条派发失败的转入任务",
          closeSource: false,
          initialPrompt: "请使用不存在的 runner 执行",
          runnerOverride: { harness: "invalid-harness", model: "none" },
        }),
      },
    );
    expect(partialPromoteRes.status).toBe(201);
    const partialPromoted = await partialPromoteRes.json() as {
      projectId: string;
      sourceClosed?: boolean;
      detail: { state: { id: string; title: string } };
      dispatch: unknown;
      dispatchError?: string;
    };
    expect(partialPromoted.projectId).toBe(project.id);
    expect(partialPromoted.sourceClosed).toBe(false);
    expect(partialPromoted.detail.state.id).toMatch(/^task-/);
    expect(partialPromoted.detail.state.title).toBe("首条派发失败的转入任务");
    expect(partialPromoted.dispatch).toBeNull();
    expect(typeof partialPromoted.dispatchError).toBe("string");
    expect(partialPromoted.dispatchError!.length).toBeGreaterThan(0);

    const sourceAfterSecondPromote = readTaskState(genRoot, genTaskId);
    expect(sourceAfterSecondPromote.status).toBe("open");
    expect(sourceAfterSecondPromote.promotedTo).toHaveLength(2);
    expect(sourceAfterSecondPromote.promotedTo?.[1]?.taskId).toBe(partialPromoted.detail.state.id);

    // 5. CLI `mgs tasks --general --json` lists general conversations.
    let cliOut = "";
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      cliOut += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runCli(["tasks", "--general", "--json"]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }
    const parsedCli = JSON.parse(cliOut) as { projectId: string; items: Array<{ id: string }> };
    expect(parsedCli.projectId).toBe(GENERAL_WORKSPACE_ID);
    expect(parsedCli.items.some((t) => t.id === genTaskId)).toBe(true);
  });

  test("skips closing the source general conversation when a run is still active", async () => {
    const { plainDir } = makeNonGitWorkspace();
    const repoRoot = makeGitRepo(path.dirname(plainDir), "running-promo-repo");
    const { project } = registerHubProject(repoRoot, { name: "RunningPromoRepo", activate: false });
    const { root: genRoot } = ensureGeneralWorkspaceInitializedSync();

    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const blockingDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-blocking", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false }),
      attach: (_child, options) => {
        const done = (async () => {
          await runGate;
          options.onReplyText("运行结束");
          return { exitCode: 0 };
        })();
        return {
          driverId: "mock",
          capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false },
          done,
          cancel: () => {
            releaseRun();
          },
          steer: async () => ({ accepted: false, mode: "none" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
      driverRegistry: new RunDriverRegistry([blockingDriver]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const createRes = await fetch(
      `${server.url}/api/tasks?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "运行中的通用会话" }),
      },
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { detail: { state: { id: string } } };
    const genTaskId = created.detail.state.id;

    const turnRes = await fetch(
      `${server.url}/api/tasks/${genTaskId}/turns?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "保持运行中", mode: "plan" }),
      },
    );
    expect(turnRes.status).toBe(200);

    // Wait until the run is visibly active on the executor.
    const startDeadline = Date.now() + 3_000;
    while (!executor.getRuntimeSignalsForRoot(genRoot).get(genTaskId)?.isRunning && Date.now() < startDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(executor.getRuntimeSignalsForRoot(genRoot).get(genTaskId)?.isRunning).toBe(true);

    try {
      const promoteRes = await fetch(
        `${server.url}/api/tasks/${genTaskId}/promote?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            targetProjectId: project.id,
            closeSource: true,
          }),
        },
      );
      expect(promoteRes.status).toBe(201);
      const promoted = (await promoteRes.json()) as {
        sourceClosed?: boolean;
        sourceCloseSkippedReason?: string;
        detail: { state: { id: string } };
      };
      expect(promoted.sourceClosed).toBe(false);
      expect(promoted.sourceCloseSkippedReason).toBe("running");

      const sourceState = readTaskState(genRoot, genTaskId);
      expect(sourceState.status).toBe("open");
      expect(sourceState.promotedTo).toHaveLength(1);
      expect(sourceState.promotedTo?.[0]?.taskId).toBe(promoted.detail.state.id);
    } finally {
      releaseRun();
      const finishDeadline = Date.now() + 3_000;
      while (executor.getActiveTaskIdsForRoot(genRoot).size > 0 && Date.now() < finishDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
    }
  });

  test("F-1/F-3/F-4: preserves queued turns, blocks concurrent turns while closing under write lock, and degrades cleanly on post-creation source write errors", async () => {
    const { plainDir } = makeNonGitWorkspace();
    const repoRoot = makeGitRepo(path.dirname(plainDir), "race-promo-repo");
    const { project } = registerHubProject(repoRoot, { name: "RacePromoRepo", activate: false });
    const { root: genRoot } = ensureGeneralWorkspaceInitializedSync();

    const fastDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-fast", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false }),
      attach: (_child, options) => ({
        driverId: "mock",
        capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false },
        done: (async () => {
          options.onReplyText("ok");
          return { exitCode: 0 };
        })(),
        cancel: () => {},
        steer: async () => ({ accepted: false, mode: "none" as const }),
        flush: () => {},
        readReplyTail: () => "",
      }),
    };

    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([fastDriver]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    // 1. F-1 over HTTP: queued turn on idle source blocks close and preserves queuedTurns + attentionReason.
    const queuedTask = (await fetch(`${server.url}/api/tasks?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "带排队指令的通用会话" }),
    }).then((r) => r.json())) as { detail: { state: { id: string } } };
    const queuedTaskId = queuedTask.detail.state.id;
    await enqueueTurn(genRoot, queuedTaskId, { text: "待重试指令", mode: "plan" });
    await updateTaskMeta(genRoot, queuedTaskId, { attentionReason: "上次排队启动失败" });

    const queuedPromoteRes = await fetch(
      `${server.url}/api/tasks/${queuedTaskId}/promote?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetProjectId: project.id, closeSource: true }),
      },
    );
    expect(queuedPromoteRes.status).toBe(201);
    const queuedPromote = (await queuedPromoteRes.json()) as {
      sourceClosed?: boolean;
      sourceCloseSkippedReason?: string;
      detail: { state: { id: string } };
    };
    expect(queuedPromote.sourceClosed).toBe(false);
    expect(queuedPromote.sourceCloseSkippedReason).toBe("queued_turns");
    const queuedSourceAfter = readTaskState(genRoot, queuedTaskId);
    expect(queuedSourceAfter.status).toBe("open");
    expect(queuedSourceAfter.queuedTurns).toHaveLength(1);
    expect(queuedSourceAfter.attentionReason).toBe("上次排队启动失败");
    expect(queuedSourceAfter.promotedTo?.[0]?.taskId).toBe(queuedPromote.detail.state.id);

    // 2. F-3 controlled concurrency: while promote holds the exclusive task lock waiting on genRoot's project write lock,
    // a concurrent turn dispatch must be rejected instead of starting a run on a task about to be closed.
    const raceTask = (await fetch(`${server.url}/api/tasks?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "并发竞争验证会话" }),
    }).then((r) => r.json())) as { detail: { state: { id: string } } };
    const raceTaskId = raceTask.detail.state.id;

    let releaseWriteLock!: () => void;
    const writeLockHeld = new Promise<void>((resolve) => {
      releaseWriteLock = resolve;
    });
    let writeLockAcquired!: () => void;
    const waitWriteLockAcquired = new Promise<void>((resolve) => {
      writeLockAcquired = resolve;
    });
    const lockHolder = withProjectWriteLock(genRoot, async () => {
      writeLockAcquired();
      await writeLockHeld;
    });
    await waitWriteLockAcquired;

    const racePromotePromise = fetch(
      `${server.url}/api/tasks/${raceTaskId}/promote?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetProjectId: project.id, closeSource: true }),
      },
    );

    // Wait until promote has created the target task and acquired the exclusive task lock on raceTaskId.
    const lockWaitDeadline = Date.now() + 5_000;
    while (!executor.isTaskBusy(genRoot, raceTaskId) && Date.now() < lockWaitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(executor.isTaskBusy(genRoot, raceTaskId)).toBe(true);

    // Attempt to dispatch a new turn while promote is blocked waiting for genRoot's write lock.
    const concurrentTurnRes = await fetch(
      `${server.url}/api/tasks/${raceTaskId}/turns?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "并发抢跑指令", mode: "plan" }),
      },
    );
    expect(concurrentTurnRes.status).toBe(409);

    releaseWriteLock();
    await lockHolder;
    const racePromoteRes = await racePromotePromise;
    expect(racePromoteRes.status).toBe(201);
    const racePromote = (await racePromoteRes.json()) as { sourceClosed?: boolean; detail: { state: { id: string } } };
    expect(racePromote.sourceClosed).toBe(true);
    expect(readTaskState(genRoot, raceTaskId).status).toBe("closed");
    expect(executor.getActiveTaskIdsForRoot(genRoot).size).toBe(0);

    // 3. F-4: post-creation source write failure still returns 201 + created task ID + sourceUpdateError.
    const errTask = (await fetch(`${server.url}/api/tasks?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "源端容错补记会话" }),
    }).then((r) => r.json())) as { detail: { state: { id: string } } };
    const errTaskId = errTask.detail.state.id;

    let releaseCorruptLock!: () => void;
    const corruptLockHeld = new Promise<void>((resolve) => {
      releaseCorruptLock = resolve;
    });
    let corruptLockReady!: () => void;
    const waitCorruptLockReady = new Promise<void>((resolve) => {
      corruptLockReady = resolve;
    });
    const corruptHolder = withProjectWriteLock(genRoot, async () => {
      corruptLockReady();
      await corruptLockHeld;
    });
    await waitCorruptLockReady;

    const degradedPromotePromise = fetch(
      `${server.url}/api/tasks/${errTaskId}/promote?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetProjectId: project.id, title: "已落盘目标任务", closeSource: true }),
      },
    );
    const errWaitDeadline = Date.now() + 5_000;
    while (!executor.isTaskBusy(genRoot, errTaskId) && Date.now() < errWaitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // Inject a transient source read/write fault ONLY after target task was already created.
    const errTaskPath = taskJsonPath(genRoot, errTaskId);
    const errTaskBackup = fs.readFileSync(errTaskPath, "utf8");
    fs.writeFileSync(errTaskPath, "{corrupt", "utf8");
    releaseCorruptLock();
    await corruptHolder;

    const degradedRes = await degradedPromotePromise;
    expect(degradedRes.status).toBe(201);
    const degradedJson = (await degradedRes.json()) as {
      projectId: string;
      projectName: string;
      sourceClosed?: boolean;
      sourceUpdateError?: string;
      detail: { state: { id: string; title: string } };
    };
    expect(degradedJson.detail.state.id).toMatch(/^task-/);
    expect(degradedJson.detail.state.title).toBe("已落盘目标任务");
    expect(degradedJson.sourceClosed).toBe(false);
    expect(typeof degradedJson.sourceUpdateError).toBe("string");
    expect(degradedJson.sourceUpdateError!.length).toBeGreaterThan(0);
    // Restore the transient fault and verify source stayed intact.
    fs.writeFileSync(errTaskPath, errTaskBackup, "utf8");
    expect(readTaskState(genRoot, errTaskId).status).toBe("open");
  });

  test("cross-device promote exports bundle, transfers attachments, imports on target Hub, and records profileId on source", async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-xdev-src-"));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-xdev-dst-"));
    tempDirs.push(rootA, rootB);
    const plainA = path.join(rootA, "plain");
    const hubDirA = path.join(rootA, "hub");
    const hubDirB = path.join(rootB, "hub");
    fs.mkdirSync(plainA, { recursive: true });
    fs.mkdirSync(hubDirA, { recursive: true });
    fs.mkdirSync(hubDirB, { recursive: true });
    const repoB = makeGitRepo(rootB, "remote-app");

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onDelta("text", "跨设备方案讨论完成。");
          options.onReplyText("跨设备方案讨论完成。");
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

    // Start Source Hub A
    process.env.MANGOSTEEN_HUB_DIR = hubDirA;
    const { root: genRootA } = ensureGeneralWorkspaceInitializedSync();
    const executorA = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const serverA = await startMangosteenServer({
      root: plainA,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor: executorA,
    });
    handles.push(serverA);

    // Upload a real PNG attachment to Hub A and create a general conversation with plan.md
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const uploadForm = new FormData();
    uploadForm.append("files", new Blob([pngBytes], { type: "image/png" }), "architecture.png");
    const uploadRes = (await fetch(`${serverA.url}/api/uploads`, {
      method: "POST",
      body: uploadForm,
    }).then((r) => r.json())) as { attachments: Array<{ id: string }> };
    const stagedId = uploadRes.attachments[0]!.id;

    const createdGen = (await fetch(
      `${serverA.url}/api/tasks?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "设计跨设备转入协议",
          initialPrompt: "帮我梳理从本机通用对话转入远端 WSL 项目的步骤",
          stagedAttachmentIds: [stagedId],
        }),
      },
    ).then((r) => r.json())) as { detail: { state: { id: string } } };
    const genTaskId = createdGen.detail.state.id;
    // Wait for mock turn to finish
    for (let i = 0; i < 40 && executorA.isTaskBusy(genRootA, genTaskId); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await saveTaskPlan(genRootA, genTaskId, "# Cross-Device Plan\n- Export bundle\n- Import promoted\n");

    // Start Target Hub B with a real Git repo project
    process.env.MANGOSTEEN_HUB_DIR = hubDirB;
    const { project: targetProject } = registerHubProject(repoB, { name: "remote-app" });
    const executorB = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const serverB = await startMangosteenServer({
      root: repoB,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor: executorB,
    });
    handles.push(serverB);

    // Non-general workspaces must reject /promote-bundle and /record-promotion
    const badBundleRes = await fetch(
      `${serverB.url}/api/tasks/${genTaskId}/promote-bundle?project=${encodeURIComponent(targetProject.id)}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    );
    expect(badBundleRes.status).toBe(400);

    // Run full cross-device promotion: Hub A (local-mac) -> Hub B (wsl-ubuntu / remote-app)
    // Note: restore hubDirA before calling source hub routes that resolve general workspace.
    // Source Hub A already resolved its general root at request time via resolveHubBaseDir(),
    // so run the two-server flow with Hub A serving its own general root via MANGOSTEEN_HUB_DIR:
    // Wait: both servers share this test process's process.env.MANGOSTEEN_HUB_DIR!
    // Target Hub B doesn't need MANGOSTEEN_HUB_DIR for a registered project (`targetProject.root`),
    // only for `/api/uploads` staging dir, which lives under MANGOSTEEN_HUB_DIR/uploads.
    // Setting MANGOSTEEN_HUB_DIR = hubDirA keeps Hub A's general workspace path valid while Hub B
    // reads/writes its registered project root cleanly.
    process.env.MANGOSTEEN_HUB_DIR = hubDirA;
    // Register targetProject in hubDirA? No — Hub B uses readHubConfig() from MANGOSTEEN_HUB_DIR!
    // Register targetProject in hubDirA only for this in-process 2-server test isn't needed if Hub B
    // runs in single-project root mode (`hubMode: false`, which also serves `/api/tasks/import-promoted`
    // and `/api/uploads` on `repoB`!). Let's start a clean standalone Hub B or pass root directly.
    serverB.stop();
    const serverBStandalone = await startMangosteenServer({
      root: repoB,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: executorB,
    });
    handles.push(serverBStandalone);

    const promoted = await promoteGeneralTaskAcrossDevices({
      sourceProfileId: "local-mac",
      sourceBaseUrl: serverA.url,
      sourceTaskId: genTaskId,
      targetProfileId: "wsl-ubuntu",
      targetProfileName: "本机 WSL",
      targetBaseUrl: serverBStandalone.url,
      targetProjectId: "default",
      targetProjectName: "remote-app",
      title: "跨设备转入的远端任务",
      useWorktree: true,
      closeSource: true,
    });

    expect(promoted.targetProfileId).toBe("wsl-ubuntu");
    expect(promoted.projectId).toBe("default");
    expect(promoted.projectName).toBe("[本机 WSL] remote-app");
    expect(promoted.copiedPlan).toBe(true);
    expect(promoted.copiedAttachmentsCount).toBe(1);
    expect(promoted.hasSummary).toBe(true);
    expect(promoted.sourceClosed).toBe(true);
    expect(promoted.sourceUpdateError).toBeUndefined();

    // Verify target task on Hub B received plan, attachment, summary, and system notice
    const targetTaskId = promoted.detail.state.id;
    const targetState = readTaskState(repoB, targetTaskId);
    expect(targetState.title).toBe("跨设备转入的远端任务");
    expect(targetState.attachments).toHaveLength(1);
    expect(targetState.attachments[0]!.name).toBe("architecture.png");
    expect(targetState.compactedSummary).toContain("设计跨设备转入协议");
    expect(targetState.messages.some((m) => m.role === "system" && m.text.includes("设计跨设备转入协议"))).toBe(true);

    // Verify source general task on Hub A is closed and carries target profileId in promotedTo
    const sourceState = readTaskState(genRootA, genTaskId);
    expect(sourceState.status).toBe("closed");
    expect(sourceState.promotedTo).toHaveLength(1);
    expect(sourceState.promotedTo![0]).toMatchObject({
      profileId: "wsl-ubuntu",
      projectId: "default",
      projectName: "[本机 WSL] remote-app",
      taskId: targetTaskId,
      taskTitle: "跨设备转入的远端任务",
    });

    // Verify stale_revision guard: if source changes after export, record-promotion records link but keeps source open.
    const staleGen = (await fetch(
      `${serverA.url}/api/tasks?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "导出后有新变动的会话" }),
      },
    ).then((r) => r.json())) as { detail: { state: { id: string } } };
    const staleId = staleGen.detail.state.id;
    const exportedBundle = (await fetch(
      `${serverA.url}/api/tasks/${staleId}/promote-bundle?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    ).then((r) => r.json())) as { sourceRevision: number };
    await updateTaskMeta(genRootA, staleId, { title: "导出后用户改了标题或发了新消息" });

    const staleRecordRes = (await fetch(
      `${serverA.url}/api/tasks/${staleId}/record-promotion?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profileId: "wsl-ubuntu",
          projectId: "default",
          projectName: "[本机 WSL] remote-app",
          targetTaskId,
          targetTaskTitle: "跨设备转入的远端任务",
          closeSource: true,
          expectedSourceRevision: exportedBundle.sourceRevision,
        }),
      },
    ).then((r) => r.json())) as { sourceClosed: boolean; sourceCloseSkippedReason?: string };
    expect(staleRecordRes.sourceClosed).toBe(false);
    expect(staleRecordRes.sourceCloseSkippedReason).toBe("stale_revision");
    const staleAfter = readTaskState(genRootA, staleId);
    expect(staleAfter.status).toBe("open");
    expect(staleAfter.promotedTo).toHaveLength(1);
  }, 30_000);
});
