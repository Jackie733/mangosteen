import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  claimTaskAttachments,
  createTask,
  createTaskPr,
  createTaskWorktree,
  deleteTask,
  detectWorktreeFileOverlaps,
  enqueueTurn,
  ensureGeneralWorkspaceInitializedSync,
  ensureTaskWorktreeMounted,
  generalTaskScratchDirPath,
  generalWorkspaceRoot,
  getTask,
  getTaskDiff,
  initProject,
  inspectTaskWorktree,
  listGeneralTaskScratchFiles,
  mergeTaskToMain,
  readGeneralTaskScratchFile,
  readProjectMeta,
  readTaskPlanMarkdown,
  readTaskState,
  recordTaskPromotion,
  reopenTask,
  resolveTaskCodeRoot,
  rollbackTaskToWipCheckpoint,
  runTaskChecks,
  saveTaskPlan,
  syncTaskWorktreeWithMain,
  taskHandoffPath,
  taskJsonPath,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { MAX_TASK_BYTES } from "../../src/core/types.ts";
import { stageUpload } from "../../src/core/attachments.ts";
import { validateTaskState } from "../../src/core/validate.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { prepareGeneralTaskPromoteBundle, promoteGeneralTaskToProject } from "../../src/hub/promote.ts";
import { buildTurnPromptWithMetrics } from "../../src/hub/prompt.ts";
import { registerHubProject, updateHubProject } from "../../src/hub/registry.ts";
import { isOsSandboxAvailable } from "../../src/hub/sandbox_guard.ts";
import { RunTraceCollector } from "../../src/hub/trace_collector.ts";

const tempDirs: string[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function setupIsolatedHub(opts: { gitParent?: boolean } = {}): { parentDir: string; hubDir: string } {
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-general-"));
  tempDirs.push(parentDir);
  if (opts.gitParent) {
    execFileSync("git", ["init", "-b", "main"], { cwd: parentDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: parentDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: parentDir, stdio: "ignore" });
    fs.writeFileSync(path.join(parentDir, "dotfile.txt"), "home-tracked\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: parentDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init home repo"], { cwd: parentDir, stdio: "ignore" });
  }
  const hubDir = path.join(parentDir, ".mangosteen-hub");
  fs.mkdirSync(hubDir, { recursive: true });
  process.env.MANGOSTEEN_HUB_DIR = hubDir;
  return { parentDir, hubDir };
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

describe("General Workspace (Non-Project Conversations)", () => {
  test("initializes general workspace, stays immune to ancestor .git, and manages per-task scratch dir lifecycle", async () => {
    // Simulate a user whose $HOME itself is a Git repo (dotfiles repo).
    setupIsolatedHub({ gitParent: true });

    const { root, project } = ensureGeneralWorkspaceInitializedSync();
    expect(project.kind).toBe("general");
    expect(project.worktree?.enabled).toBe(false);

    const task = await createTask(root, { initialPrompt: "讨论架构选型", worktree: { enabled: true } });
    expect(task.worktree.enabled).toBe(false);
    expect(task.worktree.path).toBeNull();

    // Scratch dir is not created eagerly on task creation.
    const expectedScratch = generalTaskScratchDirPath(task.id);
    expect(fs.existsSync(expectedScratch)).toBe(false);
    expect(resolveTaskCodeRoot(root, task.worktree, task.id)).toBe(expectedScratch);

    // Git/Worktree operations must short-circuit cleanly without detecting the parent Git repo.
    const wt = await createTaskWorktree(root, task.id);
    expect(wt.enabled).toBe(false);
    const insp = await inspectTaskWorktree(root, task.id);
    expect(insp.isGitRepo).toBe(false);
    expect(insp.dirty).toBe(false);
    expect(insp.codeTreeHash).toBeNull();
    expect(insp.diffStats).toEqual({ additions: 0, deletions: 0, filesChanged: 0 });

    const diff = await getTaskDiff(root, task.id);
    expect(diff.observation.isGitRepo).toBe(false);
    expect(diff.observation.diffStatus).toBe("unavailable");
    expect(await detectWorktreeFileOverlaps(root)).toEqual({});

    // Mounting lazily provisions the per-task scratch directory.
    const mounted = await ensureTaskWorktreeMounted(root, task.id);
    expect(mounted.codeRoot).toBe(fs.realpathSync(expectedScratch));
    expect(fs.existsSync(mounted.codeRoot)).toBe(true);
    fs.writeFileSync(path.join(mounted.codeRoot, "notes.txt"), "scratch content", "utf8");

    // Mutating Git/delivery operations fail with explicit invalid_input errors.
    await expect(runTaskChecks(root, task.id)).rejects.toThrow(/通用会话/);
    await expect(mergeTaskToMain(root, task.id)).rejects.toThrow(/通用会话/);
    await expect(createTaskPr(root, task.id)).rejects.toThrow(/通用会话/);
    await expect(syncTaskWorktreeWithMain(root, task.id)).rejects.toThrow(/通用会话/);
    await expect(rollbackTaskToWipCheckpoint(root, task.id, "abcdef1")).rejects.toThrow(/通用会话/);

    // Deleting the general task cleans up its scratch directory as well.
    await deleteTask(root, task.id);
    expect(fs.existsSync(expectedScratch)).toBe(false);
  });

  test("runs two general conversations concurrently without code-root lock contention and uses non-coding prompts", async () => {
    setupIsolatedHub();
    const { root } = ensureGeneralWorkspaceInitializedSync();

    const taskA = await createTask(root, { title: "话题 A" });
    const taskB = await createTask(root, { title: "话题 B" });

    const cwds = new Map<string, string>();
    const prompts = new Map<string, string>();
    const gate = Promise.withResolvers<void>();
    let startedCount = 0;
    const bothStarted = Promise.withResolvers<void>();

    const concurrentDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const id = path.basename(options.cwd);
          cwds.set(id, options.cwd);
          prompts.set(id, options.prompt);
          startedCount += 1;
          if (startedCount === 2) bothStarted.resolve();
          await gate.promise;
          options.onReplyText(`来自 ${id} 的回复`);
          return { exitCode: 0, sessionId: `sess-${id}` };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: false, mode: "none" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([concurrentDriver]),
    });

    const [resA, resB] = await Promise.all([
      executor.dispatchTaskTurn(root, taskA.id, { text: "帮我比较方案一和方案二", mode: "auto" }),
      executor.dispatchTaskTurn(root, taskB.id, { text: "帮我润色一段文案", mode: "auto" }),
    ]);
    expect(resA.kind).toBe("dispatched");
    expect(resB.kind).toBe("dispatched");

    await bothStarted.promise;
    gate.resolve();

    const deadline = Date.now() + 5_000;
    while (executor.getActiveTaskIdsForRoot(root).size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(cwds.get(taskA.id)).not.toBe(cwds.get(taskB.id));
    expect(prompts.get(taskA.id)).toContain("not attached to any code repository");
    expect(prompts.get(taskA.id)).not.toContain("git push");
    expect(prompts.get(taskA.id)).not.toContain("outside this worktree");

    // /review and /check are cleanly rejected; /compact succeeds.
    await expect(executor.dispatchTaskTurn(root, taskA.id, { text: "/review" })).rejects.toThrow(/不支持 \/review/);
    await expect(executor.dispatchTaskTurn(root, taskA.id, { text: "/check" })).rejects.toThrow(/不支持 \/check/);
    const compactRes = await executor.dispatchTaskTurn(root, taskA.id, { text: "/compact 聚焦结论" });
    expect(compactRes.kind).toBe("compacted");

    const detailA = getTask(root, taskA.id);
    expect(detailA.state.compactedSummary).toContain("聚焦结论");
    expect(detailA.state.messages.some((m) => m.role === "assistant" && m.text.includes(taskA.id))).toBe(true);
  });

  test("confines general Auto runs to scratch dir under OS sandbox when available", async () => {
    if (!isOsSandboxAvailable()) return;

    setupIsolatedHub();
    const { root } = ensureGeneralWorkspaceInitializedSync();
    const task = await createTask(root, { title: "沙箱测试" });
    const siblingTask = await createTask(root, { title: "兄弟会话" });
    const siblingScratch = (await ensureTaskWorktreeMounted(root, siblingTask.id)).codeRoot;
    const siblingTarget = path.join(siblingScratch, "escaped-sibling.txt");
    const metaTarget = path.join(root, ".mangosteen", "escaped-meta.txt");

    const realShellDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({
        command: "/bin/sh",
        args: [
          "-c",
          [
            "echo ok > scratch-ok.txt",
            `(echo bad > ${JSON.stringify(siblingTarget)} 2>/dev/null && echo SIBLING_ESCAPED || echo SIBLING_BLOCKED)`,
            `(echo bad > ${JSON.stringify(metaTarget)} 2>/dev/null && echo META_ESCAPED || echo META_BLOCKED)`,
          ].join("; "),
        ],
        displayCommand: "sh sandbox-probe",
        stdioPipe: false,
      }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false }),
      attach: (child, options) => {
        let out = "";
        child.stdout?.on("data", (buf: Buffer) => {
          out += buf.toString("utf8");
        });
        const done = new Promise<{ exitCode: number }>((resolve) => {
          child.once("close", (code) => {
            options.onReplyText(out.trim() || "done");
            resolve({ exitCode: code ?? 0 });
          });
        });
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: false, mode: "none" as const }),
          flush: () => {},
          readReplyTail: () => out,
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([realShellDriver]),
    });

    await executor.dispatchTaskTurn(root, task.id, { text: "测试沙箱写入", mode: "auto" });
    const deadline = Date.now() + 5_000;
    while (executor.getActiveTaskIdsForRoot(root).size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const scratchFile = path.join(generalTaskScratchDirPath(task.id), "scratch-ok.txt");
    expect(fs.existsSync(scratchFile)).toBe(true);
    expect(fs.existsSync(siblingTarget)).toBe(false);
    expect(fs.existsSync(metaTarget)).toBe(false);
    const detail = getTask(root, task.id);
    const reply = detail.state.messages.find((m) => m.role === "assistant")?.text ?? "";
    expect(reply).toContain("SIBLING_BLOCKED");
    expect(reply).toContain("META_BLOCKED");
  });

  test("formats general mode-switch prompt cleanly and suppresses pure_read_drift warnings", async () => {
    const { parentDir } = setupIsolatedHub();
    const { root } = ensureGeneralWorkspaceInitializedSync();
    const task = await createTask(root, { title: "提示词校验" });

    const switched = buildTurnPromptWithMetrics({
      projectRoot: root,
      codeRoot: generalTaskScratchDirPath(task.id),
      task,
      userText: "继续整理方案",
      mode: "plan",
      workspaceKind: "general",
      handoffMode: "native_resume",
      cursor: {
        harness: "codex",
        model: "gpt",
        sessionId: "s1",
        lastDispatchId: "run-0",
        lastSyncedAt: Date.now(),
        lastSyncedMode: "auto",
        healthy: true,
      },
    });
    expect(switched.prompt).toContain("Focus on discussion and structured document output");
    expect(switched.prompt).not.toContain("Repository source and Git metadata");

    const tracePath = path.join(parentDir, "trace.jsonl");
    const collector = new RunTraceCollector({
      runId: "run-gen-1",
      action: "turn",
      workspaceKind: "general",
      traceFilePath: tracePath,
      startedAt: Date.now(),
      billingMode: "subscription",
      quotaPool: "test",
      modelSpec: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, source: "builtin" },
    });
    for (let i = 1; i <= 16; i++) {
      collector.append({ type: "turn.end", turnIndex: i });
    }
    const final = collector.finalizeRun({ status: "succeeded", exitCode: 0, durationMs: 100, codeChanged: false });
    expect(final.healthWarnings ?? []).toEqual([]);
  });

  test("lists and previews scratch files safely while blocking symlinks and path traversal", async () => {
    const { parentDir } = setupIsolatedHub();
    const { root } = ensureGeneralWorkspaceInitializedSync();
    const task = await createTask(root, { title: "产物浏览测试" });
    expect(listGeneralTaskScratchFiles(task.id)).toEqual([]);

    const scratchDir = (await ensureTaskWorktreeMounted(root, task.id)).codeRoot;
    fs.mkdirSync(path.join(scratchDir, "out"), { recursive: true });
    fs.mkdirSync(path.join(scratchDir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(scratchDir, "out", "report.md"), "# 报告\n\n结果正常。", "utf8");
    fs.writeFileSync(path.join(scratchDir, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    fs.writeFileSync(path.join(scratchDir, "node_modules", "pkg", "ignored.js"), "export {};\n", "utf8");
    const secretFile = path.join(parentDir, "secret.txt");
    fs.writeFileSync(secretFile, "top-secret", "utf8");
    fs.symlinkSync(secretFile, path.join(scratchDir, "link.txt"));

    const listed = listGeneralTaskScratchFiles(task.id);
    expect(listed.map((f) => f.path).sort()).toEqual(["chart.png", "out/report.md"]);
    expect(listed.find((f) => f.path === "out/report.md")?.isText).toBe(true);
    expect(listed.find((f) => f.path === "chart.png")?.isImage).toBe(true);

    const mdPreview = readGeneralTaskScratchFile(task.id, "out/report.md");
    expect(mdPreview.text).toContain("结果正常");
    expect(mdPreview.truncated).toBe(false);

    const pngDownload = readGeneralTaskScratchFile(task.id, "chart.png", { download: true });
    expect(pngDownload.headers["Content-Disposition"]).toContain("attachment;");
    expect(pngDownload.headers["X-Content-Type-Options"]).toBe("nosniff");

    expect(() => readGeneralTaskScratchFile(task.id, "../secret.txt")).toThrow();
    expect(() => readGeneralTaskScratchFile(task.id, "link.txt")).toThrow(/符号链接/);

    // Non-ASCII filename (e.g. 报告.pdf) produces ByteString-safe ASCII filename + UTF-8 filename*.
    fs.writeFileSync(path.join(scratchDir, "报告.pdf"), Buffer.from("%PDF-1.4\n"));
    const utf8Download = readGeneralTaskScratchFile(task.id, "报告.pdf", { download: true });
    expect(utf8Download.headers["Content-Disposition"]).toContain('filename="__.pdf"');
    expect(utf8Download.headers["Content-Disposition"]).toContain("filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf");
    expect(() => new Response(new Uint8Array(utf8Download.bytes), { headers: utf8Download.headers })).not.toThrow();

    // Newest artifacts must survive the listing cap (sort by mtime before slicing).
    const capTask = await createTask(root, { title: "排序截断测试" });
    const capDir = (await ensureTaskWorktreeMounted(root, capTask.id)).codeRoot;
    const oldTime = new Date(Date.now() - 60_000);
    for (let i = 0; i < 8; i++) {
      const f = path.join(capDir, `a-old-${i}.txt`);
      fs.writeFileSync(f, `old-${i}`, "utf8");
      fs.utimesSync(f, oldTime, oldTime);
    }
    const newestFile = path.join(capDir, "z-newest.txt");
    fs.writeFileSync(newestFile, "brand-new", "utf8");
    const capped = listGeneralTaskScratchFiles(capTask.id, 3);
    expect(capped).toHaveLength(3);
    expect(capped[0]?.path).toBe("z-newest.txt");

    // Symlinked task scratch directory itself must be rejected before following any link.
    const symlinkTask = await createTask(root, { title: "符号链接目录测试" });
    const outsideDir = path.join(parentDir, "outside-secret");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "leak.txt"), "leaked", "utf8");
    fs.mkdirSync(path.dirname(generalTaskScratchDirPath(symlinkTask.id)), { recursive: true });
    fs.symlinkSync(outsideDir, generalTaskScratchDirPath(symlinkTask.id));
    expect(() => listGeneralTaskScratchFiles(symlinkTask.id)).toThrow(/符号链接/);
    expect(() => readGeneralTaskScratchFile(symlinkTask.id, "leak.txt")).toThrow(/符号链接/);
  });

  test("refuses to overwrite an existing normal project at <hub>/general and blocks redirecting project roots to it", async () => {
    const { parentDir } = setupIsolatedHub();
    const generalDir = generalWorkspaceRoot();
    fs.mkdirSync(generalDir, { recursive: true });
    await initProject(generalDir, { name: "ExistingRealProject", privacyMode: "tracked" });
    const beforeMeta = readProjectMeta(generalDir);

    expect(() => ensureGeneralWorkspaceInitializedSync()).toThrow(/拒绝覆写/);
    const afterMeta = readProjectMeta(generalDir);
    expect(afterMeta.projectId).toBe(beforeMeta.projectId);
    expect(afterMeta.name).toBe("ExistingRealProject");
    expect(afterMeta.kind).not.toBe("general");

    // Also verify registerHubProject and updateHubProject both reject <hub>/general (even before it exists).
    fs.rmSync(generalDir, { recursive: true, force: true });
    const normalRepo = path.join(parentDir, "normal-repo");
    fs.mkdirSync(normalRepo, { recursive: true });
    const { project } = registerHubProject(normalRepo, { name: "NormalRepo", activate: true });
    fs.mkdirSync(generalDir, { recursive: true });
    expect(() => registerHubProject(generalDir)).toThrow(/通用会话目录/);
    expect(() => updateHubProject(project.id, { root: generalDir })).toThrow(/通用会话目录/);
  });

  test("fails closed in general Auto mode when OS sandbox is unavailable unless explicitly opted in", async () => {
    setupIsolatedHub();
    const { root } = ensureGeneralWorkspaceInitializedSync();
    const task = await createTask(root, { title: "无沙箱保护测试" });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false }),
      attach: (_child, options) => ({
        driverId: "headless_cli",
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

    const prevDisable = process.env.MANGOSTEEN_DISABLE_OS_SANDBOX;
    const prevAllow = process.env.MANGOSTEEN_ALLOW_UNSANDBOXED_GENERAL;
    process.env.MANGOSTEEN_DISABLE_OS_SANDBOX = "1";
    delete process.env.MANGOSTEEN_ALLOW_UNSANDBOXED_GENERAL;
    try {
      const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
      await expect(
        executor.dispatchTaskTurn(root, task.id, { text: "写个脚本", mode: "auto" }),
      ).rejects.toThrow("所需系统沙箱不可用");

      process.env.MANGOSTEEN_ALLOW_UNSANDBOXED_GENERAL = "1";
      const dispatched = await executor.dispatchTaskTurn(root, task.id, { text: "写个脚本", mode: "auto" });
      expect(dispatched.kind).toBe("dispatched");
      const deadline = Date.now() + 5_000;
      while (executor.getActiveTaskIdsForRoot(root).size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(getTask(root, task.id).state.messages.some((m) => m.role === "assistant")).toBe(true);
    } finally {
      if (prevDisable === undefined) delete process.env.MANGOSTEEN_DISABLE_OS_SANDBOX;
      else process.env.MANGOSTEEN_DISABLE_OS_SANDBOX = prevDisable;
      if (prevAllow === undefined) delete process.env.MANGOSTEEN_ALLOW_UNSANDBOXED_GENERAL;
      else process.env.MANGOSTEEN_ALLOW_UNSANDBOXED_GENERAL = prevAllow;
    }
  });

  test("promotes a general conversation into a Git project task with plan, attachments, and fresh_handoff context", async () => {
    const { parentDir } = setupIsolatedHub();
    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();

    const targetRepo = path.join(parentDir, "target-repo");
    fs.mkdirSync(targetRepo, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: targetRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: targetRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: targetRepo, stdio: "ignore" });
    fs.writeFileSync(path.join(targetRepo, "index.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: targetRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: targetRepo, stdio: "ignore" });
    await initProject(targetRepo, { name: "TargetRepo", automation: { autoCheck: false, autoHeal: false } });

    const source = await createTask(generalRoot, { title: "插件架构探讨" });
    await appendTaskMessage(generalRoot, source.id, { role: "user", text: "对比 Worker 和 JSON-RPC 方案" });
    await appendTaskMessage(generalRoot, source.id, { role: "assistant", text: "结论：采用 JSON-RPC stdio 协议更稳妥。" });
    await saveTaskPlan(generalRoot, source.id, "# 插件架构方案\n\n采用 JSON-RPC stdio 通信。");
    const staged = stageUpload([{ name: "spec.txt", bytes: Buffer.from("protocol v1") }]);
    await claimTaskAttachments(generalRoot, source.id, [staged[0]!.id]);

    const promoted = await promoteGeneralTaskToProject({
      sourceRoot: generalRoot,
      sourceTaskId: source.id,
      targetRoot: targetRepo,
      useWorktree: true,
    });

    expect(promoted.copiedPlan).toBe(true);
    expect(promoted.copiedAttachmentsCount).toBe(1);
    expect(promoted.hasSummary).toBe(true);
    expect(promoted.task.worktree.enabled).toBe(true);
    expect(promoted.task.worktree.path).toBeTruthy();
    expect(readTaskPlanMarkdown(targetRepo, promoted.task.id)).toContain("JSON-RPC stdio");
    expect(fs.existsSync(taskHandoffPath(targetRepo, promoted.task.id))).toBe(true);
    expect(promoted.task.attachments.length).toBe(1);
    expect(promoted.task.messages[0]?.role).toBe("system");

    // Next turn preview in the promoted project task must use fresh_handoff and inject inherited summary, plan, and attachments.
    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([]) });
    const preview = await executor.previewNextTurnContext(targetRepo, promoted.task.id);
    expect(preview.handoffMode).toBe("fresh_handoff");
    expect(preview.promptText).toContain("JSON-RPC stdio");
    expect(preview.promptText).toContain("插件架构探讨");
    expect(preview.promptText).toContain("### Attached Files");
    expect(preview.promptText).toContain("spec.txt");
    expect(preview.promptText).toContain(promoted.task.id);

    // Promoting from a non-general project is rejected.
    await expect(
      promoteGeneralTaskToProject({
        sourceRoot: targetRepo,
        sourceTaskId: promoted.task.id,
        targetRoot: targetRepo,
      }),
    ).rejects.toThrow(/通用会话/);
  });

  test("recordTaskPromotion records target lineage, optionally closes source, preserves scratch, and validates schema", async () => {
    setupIsolatedHub();
    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
    const source = await createTask(generalRoot, { title: "多项目拆解讨论" });
    const scratchDir = generalTaskScratchDirPath(source.id);
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(scratchDir, "notes.md"), "保留临时草稿\n", "utf8");

    // 1. Keep open when closeSource=false.
    const first = await recordTaskPromotion(generalRoot, source.id, {
      projectId: "proj-frontend",
      projectName: "Frontend",
      targetTaskId: "task-fe000001",
      targetTaskTitle: "前端交互实现",
      closeSource: false,
    });
    expect(first.closedNow).toBe(false);
    expect(first.state.status).toBe("open");
    expect(first.state.promotedTo).toHaveLength(1);
    expect(first.state.promotedTo?.[0]).toMatchObject({
      projectId: "proj-frontend",
      projectName: "Frontend",
      taskId: "task-fe000001",
      taskTitle: "前端交互实现",
    });
    expect(first.state.messages.at(-1)?.text).toContain("已转入项目「Frontend」的任务「前端交互实现」");

    // 2. Close when closeSource=true and append second project target without removing scratch files.
    const second = await recordTaskPromotion(generalRoot, source.id, {
      projectId: "proj-backend",
      projectName: "Backend",
      targetTaskId: "task-be000002",
      targetTaskTitle: "后端接口实现",
      closeSource: true,
    });
    expect(second.closedNow).toBe(true);
    expect(second.state.status).toBe("closed");
    expect(second.state.closedAt).toBeGreaterThan(0);
    expect(second.state.promotedTo).toHaveLength(2);
    expect(second.state.messages.at(-1)?.text).toContain("已关闭归档");
    expect(fs.existsSync(path.join(scratchDir, "notes.md"))).toBe(true);

    // Persisted task.json passes strict schema validation, and corrupt promotedTo is rejected.
    const persisted = readTaskState(generalRoot, source.id);
    expect(persisted.promotedTo).toHaveLength(2);
    expect(() =>
      validateTaskState({
        ...persisted,
        promotedTo: [{ projectId: "p", projectName: "P", taskId: "bad-id", taskTitle: "t", promotedAt: 1 }],
      }),
    ).toThrow(/promotedTo/);
  });

  test("F-1: recordTaskPromotion keeps source open and preserves queuedTurns and attentionReason when queue is non-empty", async () => {
    setupIsolatedHub();
    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
    const source = await createTask(generalRoot, { title: "含待重试排队指令的会话" });
    await enqueueTurn(generalRoot, source.id, { text: "继续分析边界条件", mode: "plan" });
    await updateTaskMeta(generalRoot, source.id, { attentionReason: "排队消息启动失败（已保留在队列中）：timeout" });

    const res = await recordTaskPromotion(generalRoot, source.id, {
      projectId: "proj-queue",
      projectName: "QueueRepo",
      targetTaskId: "task-q0000001",
      targetTaskTitle: "排队转入任务",
      closeSource: true,
    });
    expect(res.closedNow).toBe(false);
    expect(res.closeSkippedReason).toBe("queued_turns");
    expect(res.state.status).toBe("open");
    expect(res.state.queuedTurns).toHaveLength(1);
    expect(res.state.queuedTurns[0]?.text).toBe("继续分析边界条件");
    expect(res.state.attentionReason).toBe("排队消息启动失败（已保留在队列中）：timeout");
    expect(res.state.promotedTo).toHaveLength(1);

    const reread = readTaskState(generalRoot, source.id);
    expect(reread.status).toBe("open");
    expect(reread.queuedTurns).toHaveLength(1);
    expect(reread.attentionReason).toContain("排队消息启动失败");
    expect(reread.promotedTo?.[0]?.taskId).toBe("task-q0000001");
  });

  test("F-2: recordTaskPromotion keeps near-2MiB task.json readable via bounded serialization and size_limit fallback", async () => {
    setupIsolatedHub();
    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();

    // Case A: Pretty-printed task.json just below MAX_TASK_BYTES falls back to compact JSON and stays readable.
    const nearPretty = await createTask(generalRoot, { title: "接近 2MiB 的格式化会话" });
    const chunkText = "A".repeat(240_000);
    for (let i = 0; i < 8; i++) {
      await appendTaskMessage(generalRoot, nearPretty.id, { role: "assistant", text: chunkText });
    }
    const baseBytes = fs.statSync(taskJsonPath(generalRoot, nearPretty.id)).size;
    const padBytes = MAX_TASK_BYTES - baseBytes - 180;
    expect(padBytes).toBeGreaterThan(0);
    await appendTaskMessage(generalRoot, nearPretty.id, { role: "user", text: "P".repeat(padBytes) });
    const prettySizeBefore = fs.statSync(taskJsonPath(generalRoot, nearPretty.id)).size;
    expect(prettySizeBefore).toBeLessThanOrEqual(MAX_TASK_BYTES);
    expect(prettySizeBefore).toBeGreaterThan(MAX_TASK_BYTES - 1024);

    const resA = await recordTaskPromotion(generalRoot, nearPretty.id, {
      projectId: "proj-large",
      projectName: "LargeRepo",
      targetTaskId: "task-big00001",
      targetTaskTitle: "大容量转入任务",
      closeSource: true,
    });
    expect(resA.closedNow).toBe(true);
    expect(fs.statSync(taskJsonPath(generalRoot, nearPretty.id)).size).toBeLessThanOrEqual(MAX_TASK_BYTES);
    const rereadA = readTaskState(generalRoot, nearPretty.id);
    expect(rereadA.status).toBe("closed");
    expect(rereadA.promotedTo?.[0]?.taskId).toBe("task-big00001");
    const reopenedA = await reopenTask(generalRoot, nearPretty.id);
    expect(reopenedA.status).toBe("open");
    expect(reopenedA.messages.length).toBeGreaterThanOrEqual(9);

    // Case B: Already-compact task.json right below MAX_TASK_BYTES must never write an oversize task.json.
    const nearCompact = await createTask(generalRoot, { title: "接近 2MiB 的紧凑会话" });
    const rawCompactState = readTaskState(generalRoot, nearCompact.id);
    const compactMsgs = [];
    for (let i = 0; i < 8; i++) {
      compactMsgs.push({
        id: `msg-c00000000${i}`,
        at: rawCompactState.createdAt + i + 1,
        role: "assistant" as const,
        text: "B".repeat(250_000),
      });
    }
    const baseCompact = { ...rawCompactState, messages: compactMsgs };
    const baseCompactBytes = Buffer.byteLength(`${JSON.stringify(baseCompact)}\n`, "utf8");
    const fillerLen = MAX_TASK_BYTES - baseCompactBytes - 120;
    expect(fillerLen).toBeGreaterThan(0);
    compactMsgs.push({
      id: "msg-c000000099",
      at: rawCompactState.createdAt + 99,
      role: "user" as const,
      text: "C".repeat(fillerLen),
    });
    const compactJson = `${JSON.stringify({ ...rawCompactState, messages: compactMsgs })}\n`;
    expect(Buffer.byteLength(compactJson, "utf8")).toBeLessThanOrEqual(MAX_TASK_BYTES);
    expect(Buffer.byteLength(compactJson, "utf8")).toBeGreaterThan(MAX_TASK_BYTES - 160);
    fs.writeFileSync(taskJsonPath(generalRoot, nearCompact.id), compactJson, "utf8");

    const resB = await recordTaskPromotion(generalRoot, nearCompact.id, {
      projectId: "proj-compact",
      projectName: "CompactRepo",
      targetTaskId: "task-cmp00002",
      targetTaskTitle: "紧凑上限转入",
      closeSource: true,
    });
    expect(fs.statSync(taskJsonPath(generalRoot, nearCompact.id)).size).toBeLessThanOrEqual(MAX_TASK_BYTES);
    const rereadB = readTaskState(generalRoot, nearCompact.id);
    expect(rereadB.messages).toHaveLength(9);
    expect(resB.closedNow).toBe(false);
    expect(resB.closeSkippedReason).toBe("size_limit");
    expect(rereadB.status).toBe("open");
  });
});
