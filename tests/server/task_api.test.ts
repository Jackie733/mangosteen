import { mockCodexHarness } from "../mock_harness.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  captureTaskMessageCheckpoint,
  cleanupTaskWorktree,
  commitTaskWipCheckpoint,
  createTask,
  createTaskWorktree,
  initProject,
  recordTaskDelivery,
  taskHandoffPath,
} from "../../src/core/engine.ts";
import type { HarnessId } from "../../src/core/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const handles: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-v7-srv-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "index.ts"), "export const v = 1;\n", "utf8");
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

describe("Mangosteen v7 Server Task API", () => {
  test("serves registered projects on the first request while startup harness discovery is pending", async () => {
    const repoRoot = makeTempGitRepo();
    const secondRoot = path.join(path.dirname(repoRoot), "second");
    fs.mkdirSync(secondRoot);
    const first = registerHubProject(repoRoot).project;
    const second = registerHubProject(secondRoot).project;
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<HarnessInfo[]>();
    const executor = new HubExecutor({
      harnessProbe: () => {
        started.resolve();
        return pending.promise;
      },
      driverRegistry: new RunDriverRegistry([]),
    });

    try {
      const server = await startMangosteenServer({
        root: repoRoot,
        port: 0,
        writeDiscovery: false,
        hubMode: true,
        executor,
      });
      handles.push(server);
      const signal = AbortSignal.timeout(2_000);
      const startupTimeout = Promise.withResolvers<never>();
      const onTimeout = () => startupTimeout.reject(new Error("Startup harness discovery did not start"));
      signal.addEventListener("abort", onTimeout, { once: true });
      await Promise.race([started.promise, startupTimeout.promise]).finally(() => {
        signal.removeEventListener("abort", onTimeout);
      });

      const stateResponse = await fetch(`${server.url}/api/hub/state`, { signal });
      expect(stateResponse.status).toBe(200);
      const state = await stateResponse.json();
      expect(state.projects.map((project: { id: string }) => project.id).sort()).toEqual([first.id, second.id].sort());
      expect(Array.isArray(state.harnesses)).toBe(true);
    } finally {
      pending.resolve([]);
    }
  });

  test("creates task with worktree, dispatches turn, serves diff, plan, files, and merges cleanly", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "SrvTest",
      automation: { autoCheck: false, autoHeal: false },
    });

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          fs.writeFileSync(path.join(options.cwd, "index.ts"), "export const v = 7;\n", "utf8");
          options.onReplyText("已更新 `v = 7`。");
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
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    // 1. Health check
    const health = await fetch(`${server.url}/api/health`).then((r) => r.json() as Promise<{ ok: boolean; schemaVersion: number }>);
    expect(health.ok).toBe(true);
    expect(health.schemaVersion).toBe(7);

    // 2. Create task with initial prompt
    const createRes = await fetch(`${server.url}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initialPrompt: "把 v 改成 7" }),
    }).then((r) => r.json() as Promise<{ detail: { state: { id: string; worktree: { path: string | null } } } }>);
    const taskId = createRes.detail.state.id;
    expect(taskId).toMatch(/^task-/);
    expect(createRes.detail.state.worktree.path).toBeTruthy();

    // Wait for mock turn to finish.
    for (let i = 0; i < 60 && executor.getActiveTaskIdsForRoot(repoRoot).size > 0; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }

    // 3. Fuzzy file search for @file mentions
    const filesRes = await fetch(`${server.url}/api/tasks/${taskId}/files?q=index`).then(
      (r) => r.json() as Promise<{ files: string[] }>,
    );
    expect(filesRes.files).toContain("index.ts");

    // 4. Optional plan.md CRUD
    await fetch(`${server.url}/api/tasks/${taskId}/plan`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: "# Plan\nUpdate v to 7" }),
    });
    const planRes = await fetch(`${server.url}/api/tasks/${taskId}/plan`).then(
      (r) => r.json() as Promise<{ planMarkdown: string }>,
    );
    expect(planRes.planMarkdown).toContain("Update v to 7");

    // 5. Diff endpoint
    const diffRes = await fetch(`${server.url}/api/tasks/${taskId}/diff`).then(
      (r) => r.json() as Promise<{ diffStats: { filesChanged: number }; observation: { diff: string } }>,
    );
    expect(diffRes.diffStats.filesChanged).toBe(1);
    expect(diffRes.observation.diff).toContain("+export const v = 7;");

    // 6. Merge directly to main (no hard gate!)
    const mergeRes = await fetch(`${server.url}/api/tasks/${taskId}/deliver/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commitMessage: "feat: set v = 7" }),
    }).then((r) => r.json() as Promise<{ detail: { state: { status: string } } }>);
    expect(mergeRes.detail.state.status).toBe("closed");
    expect(fs.readFileSync(path.join(repoRoot, "index.ts"), "utf8")).toContain("v = 7");
  });

  test("serves staged attachment bytes for composer previews", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { name: "Uploads" });
    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([]) });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const form = new FormData();
    form.append("files", new File([pngBytes], "预览.png", { type: "image/png" }));
    const upload = await fetch(`${server.url}/api/uploads`, { method: "POST", body: form }).then(
      (r) => r.json() as Promise<{ attachments: Array<{ id: string }> }>,
    );
    const attId = upload.attachments[0]!.id;

    const served = await fetch(`${server.url}/api/uploads/${attId}`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("content-disposition")).toContain("inline");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await served.arrayBuffer()).equals(pngBytes)).toBe(true);

    const missing = await fetch(`${server.url}/api/uploads/ATT-not-exist`);
    expect(missing.status).toBe(404);
  });

  test("tolerates legacy project.json routing/autoReview on PATCH /api/project and strips them on save", async () => {
    const repoRoot = makeTempGitRepo();
    const project = await initProject(repoRoot, { name: "LegacyPatch" });
    const projectFile = path.join(repoRoot, ".mangosteen", "project.json");
    fs.writeFileSync(
      projectFile,
      JSON.stringify({
        ...project,
        routing: {
          reviewer: { primary: { harness: "agy", model: "gemini-4-argon" }, fallbacks: [] },
          summarizer: { harness: "codex", model: "summary-model" },
        },
        automation: { autoCheck: true, autoHeal: false, autoReview: true },
      }),
    );

    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const patchProject = (patch: object) => fetch(`${server.url}/api/project`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });

    const res = await patchProject({ name: "Renamed", routing: { reviewer: { harness: "codex", model: "x" } } });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { project: Record<string, unknown> };
    expect(payload.project.name).toBe("Renamed");
    expect(payload.project.routing).toBeUndefined();
    expect(payload.project.automation).toBeUndefined();
    const disk = JSON.parse(fs.readFileSync(projectFile, "utf8"));
    expect(disk.routing).toBeUndefined();
    expect(disk.automation).toBeUndefined();
  });

  test("GET /api/project returns currentBranch and defaultBranch for git repos and null for non-git dirs", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { name: "BranchDemo" });

    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const resMain = await fetch(`${server.url}/api/project`);
    expect(resMain.status).toBe(200);
    const mainPayload = (await resMain.json()) as { currentBranch: string | null; defaultBranch: string | null };
    expect(mainPayload.currentBranch).toBe("main");
    expect(mainPayload.defaultBranch).toBe("main");

    execFileSync("git", ["-C", repoRoot, "checkout", "-b", "develop"], { stdio: "ignore" });
    const resDev = await fetch(`${server.url}/api/project`);
    expect(resDev.status).toBe(200);
    const devPayload = (await resDev.json()) as { currentBranch: string | null; defaultBranch: string | null };
    expect(devPayload.currentBranch).toBe("develop");
    expect(devPayload.defaultBranch).toBe("main");

    const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-v7-plain-"));
    tempDirs.push(plainDir);
    const plainServer = await startMangosteenServer({
      root: plainDir,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([]) }),
    });
    handles.push(plainServer);

    const resPlain = await fetch(`${plainServer.url}/api/project`);
    expect(resPlain.status).toBe(200);
    const plainPayload = (await resPlain.json()) as { currentBranch: string | null; defaultBranch: string | null };
    expect(plainPayload.currentBranch).toBeNull();
    expect(plainPayload.defaultBranch).toBeNull();
  });

  test("deliver/suggest returns deterministic fallback without a usable harness and rejects invalid targets", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { name: "Suggest", automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repoRoot, { title: "请帮我修改 v" });
    const worktree = await createTaskWorktree(repoRoot, task.id);
    const wtPath = worktree.path ?? path.join(repoRoot, ".mangosteen", "worktrees", task.id);
    fs.writeFileSync(path.join(wtPath, "index.ts"), "export const v = 9;\n", "utf8");

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([]) });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const suggest = (body: object) =>
      fetch(`${server.url}/api/tasks/${task.id}/deliver/suggest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    const res = await suggest({});
    expect(res.status).toBe(200);
    const data = (await res.json()) as { subject: string; body: string; prBody: string; source: string };
    expect(data.source).toBe("fallback");
    expect(data.subject).toBe("请帮我修改 v");
    expect(data.body).toContain("index.ts");
    expect(data.prBody).toContain("## 变更");

    const invalid = await suggest({ target: { harness: "nope", model: "x" } });
    expect(invalid.status).toBe(422);
  });

  test("local merge carries a multi-line commit message (subject + body)", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { name: "MultiLine", automation: { autoCheck: false, autoHeal: false } });
    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([]) });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const task = await createTask(repoRoot, { title: "Multi line task" });
    const worktree = await createTaskWorktree(repoRoot, task.id);
    const wtPath = worktree.path ?? path.join(repoRoot, ".mangosteen", "worktrees", task.id);
    fs.writeFileSync(path.join(wtPath, "index.ts"), "export const v = 11;\n", "utf8");

    const res = await fetch(`${server.url}/api/tasks/${task.id}/deliver/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commitMessage: "feat(index): bump v\n\n- 修改 index.ts（+1/-1）" }),
    });
    expect(res.status).toBe(200);
    const log = execFileSync("git", ["log", "-1", "--format=%B"], { cwd: repoRoot }).toString("utf8");
    expect(log).toContain("feat(index): bump v");
    expect(log).toContain("修改 index.ts");
  });

  test("rewind API previews, rewinds code+conversation, rebuilds handoff.md, and supports undo", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { name: "RewindApi", automation: { autoCheck: false, autoHeal: false } });
    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([]) });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const task = await createTask(repoRoot, { title: "Rewind API task" });
    const worktree = await createTaskWorktree(repoRoot, task.id);
    const wtPath = worktree.path!;

    const cp1 = await captureTaskMessageCheckpoint(repoRoot, task.id, "msg-api1");
    await appendTaskMessage(repoRoot, task.id, {
      id: "msg-api1",
      role: "user",
      text: "Modify index.ts",
      checkpoint: cp1,
    });
    fs.writeFileSync(path.join(wtPath, "index.ts"), "export const v = 99;\n", "utf8");
    await commitTaskWipCheckpoint(repoRoot, task.id, "turn1");
    await appendTaskMessage(repoRoot, task.id, {
      id: "msg-api2",
      role: "assistant",
      text: "Done modifying index.ts",
    });

    const previewRes = await fetch(
      `${server.url}/api/tasks/${task.id}/rewind/preview?messageId=msg-api1`,
    );
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      preview: { messagesToRemove: number; canRestoreCode: boolean; codeChangesDetected: boolean };
    };
    expect(previewJson.preview.messagesToRemove).toBe(2);
    expect(previewJson.preview.canRestoreCode).toBe(true);
    expect(previewJson.preview.codeChangesDetected).toBe(true);

    const rewindRes = await fetch(`${server.url}/api/tasks/${task.id}/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: "msg-api1", mode: "conversation_and_code" }),
    });
    expect(rewindRes.status).toBe(200);
    const rewindJson = (await rewindRes.json()) as {
      result: { backupId: string; removedMessages: number; restoredCode: boolean };
      detail: { state: { messages: unknown[] } };
    };
    expect(rewindJson.result.removedMessages).toBe(2);
    expect(rewindJson.result.restoredCode).toBe(true);
    expect(rewindJson.detail.state.messages).toHaveLength(0);
    expect(fs.readFileSync(path.join(wtPath, "index.ts"), "utf8")).toBe("export const v = 1;\n");
    expect(fs.existsSync(taskHandoffPath(repoRoot, task.id))).toBe(true);

    const undoRes = await fetch(`${server.url}/api/tasks/${task.id}/rewind/undo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backupId: rewindJson.result.backupId }),
    });
    expect(undoRes.status).toBe(200);
    const undoJson = (await undoRes.json()) as {
      restoredCode: boolean;
      detail: { state: { messages: unknown[] } };
    };
    expect(undoJson.restoredCode).toBe(true);
    expect(undoJson.detail.state.messages).toHaveLength(2);
    expect(fs.readFileSync(path.join(wtPath, "index.ts"), "utf8")).toBe("export const v = 99;\n");
  });

  test("exclusive task reservation blocks concurrent rewind, undo, and turn dispatch", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { name: "RewindLockApi", automation: { autoCheck: false, autoHeal: false } });
    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([]) });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const task = await createTask(repoRoot, { title: "Rewind lock task" });
    await createTaskWorktree(repoRoot, task.id);
    const cp = await captureTaskMessageCheckpoint(repoRoot, task.id, "msg-lock1");
    await appendTaskMessage(repoRoot, task.id, {
      id: "msg-lock1",
      role: "user",
      text: "Hello",
      checkpoint: cp,
    });

    const lockHeld = Promise.withResolvers<void>();
    const releaseLock = Promise.withResolvers<void>();
    const lockTask = executor.withExclusiveTaskLock(repoRoot, task.id, "任务正在执行回退", async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });

    await lockHeld.promise;

    const [rewindWhileLocked, undoWhileLocked, turnWhileLocked, syncWhileLocked, cleanupWhileLocked] = await Promise.all([
      fetch(`${server.url}/api/tasks/${task.id}/rewind`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId: "msg-lock1", mode: "conversation_only" }),
      }),
      fetch(`${server.url}/api/tasks/${task.id}/rewind/undo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ backupId: "bkp-none" }),
      }),
      fetch(`${server.url}/api/tasks/${task.id}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Should be rejected during rewind" }),
      }),
      fetch(`${server.url}/api/tasks/${task.id}/worktree/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      fetch(`${server.url}/api/tasks/${task.id}/worktree/cleanup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: false }),
      }),
    ]);

    expect(rewindWhileLocked.status).toBe(409);
    expect(undoWhileLocked.status).toBe(409);
    expect(turnWhileLocked.status).toBe(409);
    expect(syncWhileLocked.status).toBe(409);
    expect(cleanupWhileLocked.status).toBe(409);

    releaseLock.resolve();
    await lockTask;

    const rewindAfterUnlock = await fetch(`${server.url}/api/tasks/${task.id}/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: "msg-lock1", mode: "conversation_only" }),
    });
    expect(rewindAfterUnlock.status).toBe(200);
  });

  test("GET /api/tasks/:id/repo-file previews worktree/commit files safely and blocks path traversal", async () => {
    const repoRoot = makeTempGitRepo();
    fs.mkdirSync(path.join(repoRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "src", "helper.ts"), "export const answer = 42;\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "blob.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add preview fixtures"], { cwd: repoRoot, stdio: "ignore" });

    await initProject(repoRoot, { name: "RepoFilePreviewApi", automation: { autoCheck: false, autoHeal: false } });
    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([]) });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const task = await createTask(repoRoot, { title: "Repo file preview" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    fs.writeFileSync(path.join(wt.path!, "src", "helper.ts"), "export const answer = 99;\n", "utf8");

    // 1. Reads from active worktree first
    const okRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=${encodeURIComponent("src/helper.ts")}`);
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { path: string; content: string; source: string; binary: boolean };
    expect(okJson.path).toBe("src/helper.ts");
    expect(okJson.content).toContain("answer = 99");
    expect(okJson.source).toBe("worktree");
    expect(okJson.binary).toBe(false);

    // 2. Resolves unique basename fallback
    const baseRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=helper.ts`);
    expect(baseRes.status).toBe(200);
    const baseJson = (await baseRes.json()) as { path: string };
    expect(baseJson.path).toBe("src/helper.ts");

    // 3. Detects binary files safely
    const binRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=blob.bin`);
    expect(binRes.status).toBe(200);
    const binJson = (await binRes.json()) as { binary: boolean; content: string };
    expect(binJson.binary).toBe(true);
    expect(binJson.content).toBe("");

    // 4. Blocks path traversal, .git internals, and symlinks pointing into .git
    const travRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=${encodeURIComponent("../outside.txt")}`);
    expect(travRes.status).toBe(400);
    const gitRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=${encodeURIComponent(".git/config")}`);
    expect(gitRes.status).toBe(400);

    // Symlink inside repo targeting repo's .git metadata must be rejected
    fs.symlinkSync(path.join(repoRoot, ".git", "config"), path.join(wt.path!, "git-link.txt"));
    const symGitRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=git-link.txt`);
    expect(symGitRes.status).toBe(404);
    fs.rmSync(path.join(wt.path!, "git-link.txt"), { force: true });

    // Symlink inside main repo targeting .git/config must also be rejected when worktree is disabled
    fs.symlinkSync(path.join(repoRoot, ".git", "config"), path.join(repoRoot, "main-git-link.txt"));
    const mainTask = await createTask(repoRoot, { title: "Main symlink check", worktree: { enabled: false } });
    const mainSymRes = await fetch(`${server.url}/api/tasks/${mainTask.id}/repo-file?path=main-git-link.txt`);
    expect(mainSymRes.status).toBe(404);
    fs.rmSync(path.join(repoRoot, "main-git-link.txt"), { force: true });

    // Writerless FIFO (named pipe) inside worktree must be rejected immediately without blocking Hub
    if (process.platform !== "win32") {
      const fifoPath = path.join(wt.path!, "hang-pipe.txt");
      execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
      const fifoStart = Date.now();
      const fifoRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=hang-pipe.txt`);
      expect(fifoRes.status).toBe(404);
      expect(Date.now() - fifoStart).toBeLessThan(3_000);
      fs.rmSync(fifoPath, { force: true });
    }

    // 5. Open PR with released worktree reads PR snapshot commit (NOT main repo!),
    //    and streams bounded 512 KiB prefix even for > 4 MiB committed text files!
    fs.writeFileSync(path.join(wt.path!, "src", "pr-only.ts"), "export const prFlag = 'from-pr';\n", "utf8");
    const largeChunk = `${"LINE-PREFIX-0123456789abcdef-".repeat(3)}\n`;
    const largeContent = largeChunk.repeat(Math.ceil((5 * 1024 * 1024) / largeChunk.length));
    fs.writeFileSync(path.join(wt.path!, "src", "large-5mb.txt"), largeContent, "utf8");
    await commitTaskWipCheckpoint(repoRoot, task.id, "pr commit");
    const prCommitHash = execFileSync("git", ["-C", wt.path!, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    await recordTaskDelivery(repoRoot, task.id, {
      deliveredAt: Date.now(),
      mode: "pr",
      commitHash: prCommitHash,
      shortHash: prCommitHash.slice(0, 8),
      targetBranch: "main",
      pr: {
        provider: "github",
        repo: "acme/demo",
        number: 7,
        url: "https://github.com/acme/demo/pull/7",
        title: "Demo PR",
        state: "open",
        headBranch: wt.branch!,
        baseBranch: "main",
        lastSyncedAt: Date.now(),
      },
    });
    // Release worktree while keeping task OPEN
    await cleanupTaskWorktree(repoRoot, task.id, { force: true, deleteBranch: false });

    const prOnlyRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=${encodeURIComponent("src/pr-only.ts")}`);
    expect(prOnlyRes.status).toBe(200);
    const prOnlyJson = (await prOnlyRes.json()) as { path: string; content: string; source: string };
    expect(prOnlyJson.source).toBe("commit");
    expect(prOnlyJson.content).toContain("from-pr");

    const prModifiedRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=${encodeURIComponent("src/helper.ts")}`);
    expect(prModifiedRes.status).toBe(200);
    const prModifiedJson = (await prModifiedRes.json()) as { content: string; source: string };
    expect(prModifiedJson.source).toBe("commit");
    expect(prModifiedJson.content).toContain("answer = 99");

    const prBasenameRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=pr-only.ts`);
    expect(prBasenameRes.status).toBe(200);
    const prBasenameJson = (await prBasenameRes.json()) as { path: string; source: string };
    expect(prBasenameJson.path).toBe("src/pr-only.ts");
    expect(prBasenameJson.source).toBe("commit");

    // Large > 4 MiB file in delivered commit streams actual 512 KiB prefix (NOT empty content!)
    const largeRes = await fetch(`${server.url}/api/tasks/${task.id}/repo-file?path=${encodeURIComponent("src/large-5mb.txt")}`);
    expect(largeRes.status).toBe(200);
    const largeJson = (await largeRes.json()) as { content: string; sizeBytes: number; truncated: boolean; source: string; binary: boolean };
    expect(largeJson.source).toBe("commit");
    expect(largeJson.binary).toBe(false);
    expect(largeJson.truncated).toBe(true);
    expect(largeJson.sizeBytes).toBeGreaterThan(4 * 1024 * 1024);
    expect(Buffer.byteLength(largeJson.content, "utf8")).toBe(512 * 1024);
    expect(largeJson.content.startsWith("LINE-PREFIX-0123456789abcdef-")).toBe(true);

    // 6. Delivered task whose snapshot commit is unavailable locally must NOT silently fall back to main repo!
    const missingSnapTask = await createTask(repoRoot, { title: "Missing delivered snapshot" });
    await recordTaskDelivery(repoRoot, missingSnapTask.id, {
      deliveredAt: Date.now(),
      mode: "local_merge",
      commitHash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      shortHash: "deadbeef",
      targetBranch: "main",
    });
    const missingSnapRes = await fetch(
      `${server.url}/api/tasks/${missingSnapTask.id}/repo-file?path=${encodeURIComponent("src/helper.ts")}`,
    );
    expect(missingSnapRes.status).toBe(404);
    const missingSnapJson = (await missingSnapRes.json()) as { error?: { code?: string; message?: string } };
    expect(missingSnapJson.error?.code).toBe("not_found");
    expect(missingSnapJson.error?.message).toContain("交付提交快照在本地不可用");

    // 7. Undelivered attach task after clean worktree release reads its own feature branch snapshot (NOT main!),
    //    and returns 404 once that branch is also deleted instead of silently leaking main's version!
    execFileSync("git", ["checkout", "-b", "feat/preview-isolated"], { cwd: repoRoot, stdio: "ignore" });
    fs.writeFileSync(path.join(repoRoot, "src", "helper.ts"), "export const answer = 'from-feature-branch';\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feature branch helper"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["checkout", "main"], { cwd: repoRoot, stdio: "ignore" });

    const recycledTask = await createTask(repoRoot, { title: "Recycled attach preview" });
    await createTaskWorktree(repoRoot, recycledTask.id, {
      branchMode: "attach",
      branch: "feat/preview-isolated",
      branchSource: "local",
      baseBranch: "main",
    });
    await cleanupTaskWorktree(repoRoot, recycledTask.id, { force: false, deleteBranch: false });

    const featSnapRes = await fetch(
      `${server.url}/api/tasks/${recycledTask.id}/repo-file?path=${encodeURIComponent("src/helper.ts")}`,
    );
    expect(featSnapRes.status).toBe(200);
    const featSnapJson = (await featSnapRes.json()) as { content: string; source: string };
    expect(featSnapJson.source).toBe("commit");
    expect(featSnapJson.content).toContain("from-feature-branch");

    // Delete the branch too -> must report unavailable (404), NOT fall back to main's `answer = 42`!
    execFileSync("git", ["branch", "-D", "feat/preview-isolated"], { cwd: repoRoot, stdio: "ignore" });
    const goneBranchRes = await fetch(
      `${server.url}/api/tasks/${recycledTask.id}/repo-file?path=${encodeURIComponent("src/helper.ts")}`,
    );
    expect(goneBranchRes.status).toBe(404);
    const goneBranchJson = (await goneBranchRes.json()) as { error?: { message?: string } };
    expect(goneBranchJson.error?.message).toContain("分支快照均不可用");
  });

  test("POST /api/tasks uses pasteBlockHints when deriving the initial task title", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      executor,
    });
    handles.push(server);

    // Prevent dispatchTaskTurn from needing a real runner while still running appendTaskMessage.
    const originalDispatch = executor.dispatchTaskTurn.bind(executor);
    executor.dispatchTaskTurn = async (root, taskId, opts) => {
      await appendTaskMessage(root, taskId, {
        role: "user",
        text: opts.text,
        attachments: opts.attachments,
        mentions: opts.mentions,
        pasteBlockHints: opts.pasteBlockHints,
      });
      return { kind: "dispatched", runId: "mock-run" };
    };
    void originalDispatch;

    const pastedLog = "npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE unable to resolve dependency tree";
    const promptWithPastedLogFirst = `${pastedLog}\n\nImport these dependencies into the project`;
    const hint = {
      length: pastedLog.length,
      prefix: pastedLog.slice(0, 24),
      sha256: createHash("sha256").update(pastedLog, "utf8").digest("hex"),
      lineCount: 2,
      kind: "text" as const,
    };

    const res = await fetch(`${server.url}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        initialPrompt: promptWithPastedLogFirst,
        pasteBlockHints: [hint],
        useWorktree: false,
      }),
    });
    expect(res.status).toBe(201);
    const payload = (await res.json()) as {
      detail: { state: { title: string; titleSource?: string } };
    };
    expect(payload.detail.state.title).toBe("Import these dependencies into the...");
    expect(payload.detail.state.titleSource).toBe("derived");
  });

  test("P1 #6: POST /close, DELETE /, POST /stop, and Feishu closeTask drain delegations and block concurrent turns", async () => {
    const repoRoot = makeTempGitRepo();
    fs.writeFileSync(path.join(repoRoot, "app.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add app.ts"], { cwd: repoRoot, stdio: "ignore" });
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false }, checks: { commands: [] } });

    const { createHubChannelBackend } = await import("../../src/hub/channels/workspace_backend.ts");
    const { readTaskState } = await import("../../src/core/engine.ts");
    let endLead!: () => void;
    let releaseChild!: () => void;
    let holdChildOnAbort = false;
    let onChildAbort: (() => void) | undefined;
    let lastRequestDelegation: ((req: unknown) => Promise<{ runId: string }>) | undefined;

    const driver: import("../../src/hub/drivers/types.ts").HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none" as const, tokenStreaming: true, nativeResume: false, controlledDelegation: true }),
      attach: (_child: unknown, options: import("../../src/hub/drivers/types.ts").DriverAttachOptions) => {
        lastRequestDelegation = options.requestDelegation;
        const done = new Promise<{ exitCode: number }>((resolve) => {
          endLead = () => {
            options.onReplyText("lead ok");
            resolve({ exitCode: 0 });
          };
        });
        return {
          driverId: "mock",
          capabilities: { steerMode: "none" as const, tokenStreaming: true, nativeResume: false },
          done,
          cancel: endLead,
          flush() {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "agy",
          label: "AGY",
          subscription: "test",
          billingMode: "subscription",
          installed: true,
          executable: process.execPath,
          defaultModel: "lead",
          models: [{ id: "lead", label: "lead", tier: "balanced", source: "detected" }],
          detectedAt: Date.now(),
        },
        {
          id: "codex",
          label: "Codex",
          subscription: "test",
          billingMode: "subscription",
          installed: true,
          executable: process.execPath,
          defaultModel: "reader",
          models: [{ id: "reader", label: "reader", tier: "balanced", source: "detected" }],
          detectedAt: Date.now(),
        },
      ],
      driverRegistry: new RunDriverRegistry([driver]),
      delegationTimeouts: { timeoutMs: 30_000, cancelGraceMs: 120 },
      delegationBackend: {
        verifiedTargets: [{ harness: "codex", model: "reader" }],
        runTextOnly: (_req, signal) =>
          new Promise((resolve) => {
            releaseChild = () => resolve({ summary: "settled" });
            signal.addEventListener("abort", () => {
              onChildAbort?.();
              if (!holdChildOnAbort) {
                setTimeout(() => resolve({ summary: "aborted" }), 80);
              }
            });
          }),
      },
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const t1 = await createTask(repoRoot, { title: "Close drain task" });
    await createTaskWorktree(repoRoot, t1.id);
    await executor.dispatchTaskTurn(repoRoot, t1.id, {
      text: "run with delegation",
      delegation: { kind: "research", objective: "check", files: ["app.ts"] },
      runnerOverride: { harness: "agy", model: "lead" },
    });
    const child1 = await lastRequestDelegation!({ kind: "research" });
    endLead();
    await new Promise((r) => setTimeout(r, 80));

    // Concurrent POST /turns while POST /close is draining the child delegation MUST return 409!
    const drainEntered = Promise.withResolvers<void>();
    onChildAbort = () => drainEntered.resolve();
    const closePromise = fetch(`${server.url}/api/tasks/${t1.id}/close`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    await drainEntered.promise;
    onChildAbort = undefined;
    const racingTurn = await fetch(`${server.url}/api/tasks/${t1.id}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "sneak during close" }),
    });
    expect(racingTurn.status).toBe(409);
    const closeRes = await closePromise;
    expect(closeRes.status).toBe(200);
    expect(readTaskState(repoRoot, t1.id).status).toBe("closed");
    expect(readTaskState(repoRoot, t1.id).messages.find((m) => m.runId === child1.runId)?.delegation?.status).toBe("cancelled");

    // Feishu workspace_backend.closeTask drains & cancels active delegation cleanly!
    const t2 = await createTask(repoRoot, { title: "Feishu close task" });
    await createTaskWorktree(repoRoot, t2.id);
    await executor.dispatchTaskTurn(repoRoot, t2.id, {
      text: "feishu delegation",
      delegation: { kind: "research", objective: "check", files: ["app.ts"] },
      runnerOverride: { harness: "agy", model: "lead" },
    });
    const child2 = await lastRequestDelegation!({ kind: "research" });
    endLead();
    await new Promise((r) => setTimeout(r, 80));
    const backend = createHubChannelBackend({ executor });
    const feishuClose = await backend.closeTask!(
      { id: "proj-1", name: "Repo", root: repoRoot, nodeId: "local", nodeName: "Local" },
      t2.id,
    );
    expect(feishuClose.closed).toBeTrue();
    expect(readTaskState(repoRoot, t2.id).messages.find((m) => m.runId === child2.runId)?.delegation?.status).toBe("cancelled");

    // Hanging delegation on DELETE / returns 409 conflict instead of falsely deleting!
    holdChildOnAbort = true;
    const t3 = await createTask(repoRoot, { title: "Hanging delete task" });
    await createTaskWorktree(repoRoot, t3.id);
    await executor.dispatchTaskTurn(repoRoot, t3.id, {
      text: "hanging delegation",
      delegation: { kind: "research", objective: "check", files: ["app.ts"] },
      runnerOverride: { harness: "agy", model: "lead" },
    });
    const child3 = await lastRequestDelegation!({ kind: "research" });
    endLead();
    await new Promise((r) => setTimeout(r, 80));

    // POST /stop with childRunId cancels child cleanly (and hits cancelGraceMs -> needsVerification).
    const stopRes = await fetch(`${server.url}/api/tasks/${t3.id}/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: child3.runId }),
    });
    expect(stopRes.status).toBe(200);
    expect(((await stopRes.json()) as { cancelled: boolean }).cancelled).toBeTrue();
    expect(readTaskState(repoRoot, t3.id).messages.find((m) => m.runId === child3.runId)?.delegation?.needsVerification).toBeTrue();

    // While hanging child backend promise is still unresponsive, DELETE / and POST /close MUST return 409
    // instead of falsely deleting/closing the task!
    const hangingDelRes = await fetch(`${server.url}/api/tasks/${t3.id}`, { method: "DELETE" });
    expect(hangingDelRes.status).toBe(409);
    const hangingCloseRes = await fetch(`${server.url}/api/tasks/${t3.id}/close`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(hangingCloseRes.status).toBe(409);
    expect(readTaskState(repoRoot, t3.id).status).toBe("open");

    // Release hanging child and verify DELETE succeeds once settled.
    releaseChild();
    await executor.waitForTaskSettled(repoRoot, t3.id, 3_000);
    const delRes = await fetch(`${server.url}/api/tasks/${t3.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);

    // POST /api/worktrees/recycle skips task with live delegation while recycling clean idle sibling.
    holdChildOnAbort = false;
    const tLiveDel = await createTask(repoRoot, { title: "Live Del Recycle Skip" });
    await createTaskWorktree(repoRoot, tLiveDel.id);
    const tIdleClean = await createTask(repoRoot, { title: "Clean Idle Recycle Me" });
    await createTaskWorktree(repoRoot, tIdleClean.id);
    await executor.dispatchTaskTurn(repoRoot, tLiveDel.id, {
      text: "keep delegation live",
      delegation: { kind: "research", objective: "check", files: ["app.ts"] },
      runnerOverride: { harness: "agy", model: "lead" },
    });
    await lastRequestDelegation!({ kind: "research" });
    endLead();
    await new Promise((r) => setTimeout(r, 80));
    const recycleRes = await fetch(`${server.url}/api/worktrees/recycle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idleHours: 0.0000001 }),
    });
    expect(recycleRes.status).toBe(200);
    const recycled = ((await recycleRes.json()) as { recycled: string[] }).recycled;
    expect(recycled).toContain(tIdleClean.id);
    expect(recycled).not.toContain(tLiveDel.id);
    releaseChild();
    await executor.waitForTaskSettled(repoRoot, tLiveDel.id, 3_000);

    // remote_reader.ts excludes partial delegated review messages so remote snapshots never misrepresent them as full reviews.
    const { readRemoteSnapshot } = await import("../../src/server/remote_reader.ts");
    const { settleDelegation } = await import("../../src/core/task_delegation.ts");
    const { mutateTask } = await import("../../src/core/task_store.ts");
    const tRemote = await createTask(repoRoot, { title: "Remote Reader Partial Filter" });
    await createTaskWorktree(repoRoot, tRemote.id);
    const headSha = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const fakeHash = "b".repeat(64);
    await mutateTask(repoRoot, tRemote.id, undefined, (cur, now) => ({
      state: {
        ...cur,
        messages: [
          ...cur.messages,
          { id: "msg-u-rem", role: "user", at: now, text: "hello remote" },
          {
            id: "msg-del-rem",
            runId: "run-del-rem",
            role: "system",
            at: now + 1,
            text: "running",
            harness: "codex",
            model: "reader",
            delegation: {
              kind: "review",
              status: "running",
              delegatedByRunId: "run-p-rem",
              sourceMessageId: "msg-u-rem",
              dispatchSeq: 1,
              commit: headSha,
              tree: fakeHash,
              baseline: headSha,
              tip: headSha,
              files: ["app.ts"],
              objective: "check",
            },
          },
        ],
      },
    }));
    await settleDelegation(
      repoRoot,
      tRemote.id,
      "run-del-rem",
      { status: "succeeded", verdict: "pass", summary: "PARTIAL_DELEGATED_REVIEW_SHOULD_STAY_HIDDEN" },
      { scope: fakeHash, requirements: fakeHash },
    );
    const { project: projEntry } = registerHubProject(repoRoot, { name: "RemoteTestRepo" });
    const snap = await readRemoteSnapshot(
      {
        schemaVersion: 2,
        mode: "read-only",
        bind: "127.0.0.1",
        peer: "127.0.0.1",
        port: 4399,
        origin: "http://127.0.0.1:4399",
        projects: [projEntry.id],
        roots: [projEntry.root],
        passwordHash: "scrypt$16384$8$1$00$00",
        generation: "gen-1",
      },
      { executor, webAssets: {} as never },
      new URL(`http://127.0.0.1/api/tasks/${tRemote.id}?project=${projEntry.id}`),
    );
    const remMessages = (snap as { detail: { state: { messages: Array<{ text: string; role: string }> } } }).detail.state.messages;
    expect(remMessages.some((m) => m.text === "hello remote")).toBeTrue();
    expect(remMessages.some((m) => m.text.includes("PARTIAL_DELEGATED_REVIEW_SHOULD_STAY_HIDDEN"))).toBeFalse();
  }, 30000);
});
