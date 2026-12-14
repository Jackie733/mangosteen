import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ensureGeneralWorkspaceInitializedSync,
  ensureTaskWorktreeMounted,
  generalWorkspaceRoot,
  saveTaskPlan,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME } from "../../src/core/types.ts";
import { runCli } from "../../src/cli/index.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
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
      id: "headless_cli",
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
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onReplyText("已按继承的方案开始在项目中实施。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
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

    // 2. Promote general chat to PromoRepo with initialPrompt.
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
      detail: { state: { id: string; worktree: { enabled: boolean } }; planMarkdown: string | null };
    };
    expect(promoted.projectId).toBe(project.id);
    expect(promoted.copiedPlan).toBe(true);
    expect(promoted.detail.state.worktree.enabled).toBe(true);
    expect(promoted.detail.planMarkdown).toContain("实施计划");

    // Wait for promoted run to finish.
    const deadline = Date.now() + 5_000;
    while (executor.getActiveTaskIdsForRoot(repoRoot).size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // 3. Cross-workspace attention queue returns items from BOTH general workspace and PromoRepo.
    await updateTaskMeta(genRoot, genTaskId, { attentionReason: "通用会话待处理" });
    await updateTaskMeta(repoRoot, promoted.detail.state.id, { attentionReason: "项目任务待处理" });
    const attention = await fetch(`${server.url}/api/hub/attention`).then((r) => r.json()) as {
      tasks: Array<{ id: string; projectId: string | null; projectName: string; workspaceKind: string }>;
    };
    expect(attention.tasks.some((t) => t.id === genTaskId && t.projectId === GENERAL_WORKSPACE_ID && t.workspaceKind === "general")).toBe(true);
    expect(attention.tasks.some((t) => t.id === promoted.detail.state.id && t.projectId === project.id && t.workspaceKind === "project")).toBe(true);

    // 4. Promote still returns 201 + created task ID and reports dispatchError when initialPrompt dispatch fails.
    const partialPromoteRes = await fetch(
      `${server.url}/api/tasks/${genTaskId}/promote?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetProjectId: project.id,
          title: "首条派发失败的转入任务",
          initialPrompt: "请使用不存在的 runner 执行",
          runnerOverride: { harness: "invalid-harness", model: "none" },
        }),
      },
    );
    expect(partialPromoteRes.status).toBe(201);
    const partialPromoted = await partialPromoteRes.json() as {
      projectId: string;
      detail: { state: { id: string; title: string } };
      dispatch: unknown;
      dispatchError?: string;
    };
    expect(partialPromoted.projectId).toBe(project.id);
    expect(partialPromoted.detail.state.id).toMatch(/^task-/);
    expect(partialPromoted.detail.state.title).toBe("首条派发失败的转入任务");
    expect(partialPromoted.dispatch).toBeNull();
    expect(typeof partialPromoted.dispatchError).toBe("string");
    expect(partialPromoted.dispatchError!.length).toBeGreaterThan(0);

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
});
