import { mockCodexHarness } from "../mock_harness.ts";
import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME } from "../../src/core/types.ts";
import {
  appendTaskMessage,
  createTask,
  ensureGeneralWorkspaceInitializedSync,
  generalTaskScratchDirPath,
  initProject,
  readTaskState,
  reopenTask,
  taskPlanPath,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

function makeGeneralMockDriver(generalRootRef: { root: string }): HarnessRunDriver {
  return {
    id: "mock",
    canHandle: () => true,
    resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
    capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
    attach: (_child, options) => {
      const done = (async () => {
        if (options.prompt.includes("触发提问确认")) {
          const answer = await options.onElicitationRequest?.({
            message: "确认是否继续执行？",
            requestedSchema: {
              type: "object",
              properties: { choice: { type: "string", title: "选项", enum: ["yes", "no"] } },
              required: ["choice"],
            },
          });
          options.onReplyText(`已收到确认：${String(answer?.content?.choice ?? "unknown")}`);
          return { exitCode: 0 };
        }
        if (options.prompt.includes("Plan / Document Mode")) {
          const taskId = path.basename(options.cwd);
          const planFile = taskPlanPath(generalRootRef.root, taskId);
          fs.writeFileSync(planFile, "# 架构讨论方案\n\n- 结论：采用轻量分层设计。\n", "utf8");
          options.onReplyText("已将方案文档写入 `plan.md`。");
          return { exitCode: 0 };
        }
        fs.writeFileSync(path.join(options.cwd, "notes.md"), "# 调研笔记\n\n临时文件预览正常。\n", "utf8");
        options.onDelta("text", "这是一段通用会话回复，无需绑定代码仓库。");
        options.onReplyText("这是一段通用会话回复，无需绑定代码仓库。");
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

describe("Mangosteen v7 Browser E2E — General Workspace (Non-Project Conversations)", () => {
  runTest("supports zero-project onboarding, general conversation flow, manual plan access, and clean right panel", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-browser-gen-"));
    const plainDir = path.join(tempRoot, "plain");
    const hubDir = path.join(tempRoot, "hub");
    fs.mkdirSync(plainDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    const generalRootRef = { root: path.join(hubDir, "general") };
    const executor = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
      driverRegistry: new RunDriverRegistry([makeGeneralMockDriver(generalRootRef)]),
    });
    const server = await startMangosteenServer({
      root: plainDir,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    const failedApiStatuses: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });
      page.on("response", (res) => {
        if (res.url().includes("/api/") && res.status() >= 400) {
          failedApiStatuses.push(`${res.status()} ${res.url()}`);
        }
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });

      // 1. Zero-project boot lands directly on usable 通用会话 canvas with zero API errors.
      await page.waitForSelector('[data-testid="sidebar-general-section"]');
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      expect(failedApiStatuses).toEqual([]);

      const newTaskBtnDisabled = await page.$eval(
        '[data-testid="sidebar-new-task-btn"]',
        (el) => (el as HTMLButtonElement).disabled,
      );
      expect(newTaskBtnDisabled).toBe(false);

      const canvasText = await page.$eval('[data-testid="new-task-canvas"]', (el) => el.textContent ?? "");
      expect(canvasText).toContain(GENERAL_WORKSPACE_NAME);
      expect(canvasText).not.toContain("开始自由对话");

      // Worktree toggle is hidden; workspace switcher shows 通用会话.
      expect(await page.$('[data-testid="composer-worktree-toggle"]')).toBeNull();
      const switcherText = await page.$eval('[data-testid="composer-project-btn"]', (el) => el.textContent?.trim() ?? "");
      expect(switcherText).toContain(GENERAL_WORKSPACE_NAME);

      // 2. Slash menu only shows /plan and /compact (no /review or /check).
      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "/");
      await page.waitForSelector('[data-testid="composer-slash-menu"]');
      const slashText = await page.$eval('[data-testid="composer-slash-menu"]', (el) => el.textContent ?? "");
      expect(slashText).toContain("/plan");
      expect(slashText).toContain("/compact");
      expect(slashText).not.toContain("/review");
      expect(slashText).not.toContain("/check");

      // 3. Send a normal general message and verify reply + clean UI (no DeliveryBar / Diff / Checks).
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");
      await page.type('[data-testid="composer-input"]', "对比一下事件溯源和传统 CRUD");
      await page.click('[data-testid="composer-send-btn"]');

      await page.waitForFunction(
        () => (document.body.textContent ?? "").includes("这是一段通用会话回复，无需绑定代码仓库。"),
        { timeout: 10_000 },
      );

      await page.waitForSelector('[data-testid="header-general-badge"]');
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();
      expect(await page.$('[data-testid="header-checks-pill"]')).toBeNull();

      // 4. Header shows 文件 pill for generated scratch artifact; RightPanel shows 文件 / 审计（上下文 / 运行记录） (no 变更/检查/终端).
      await page.waitForSelector('[data-testid="header-files-pill"]', { timeout: 10_000 });
      await page.click('[data-testid="header-files-pill"]');
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("mgs-right-panel");
          return panel?.dataset.open === "true" && panel.getBoundingClientRect().width > 200;
        },
        { timeout: 5_000 },
      );
      await page.waitForSelector('[data-testid="right-tab-files"]');
      await page.waitForSelector('[data-testid="right-tab-audit"]');
      expect(await page.$('[data-testid="right-tab-diff"]')).toBeNull();
      expect(await page.$('[data-testid="right-tab-checks"]')).toBeNull();
      expect(await page.$('[data-testid="right-tab-terminal"]')).toBeNull();
      await page.click('[data-testid="right-tab-audit"]');
      await page.waitForSelector('[data-testid="right-tab-context"]');
      await page.waitForSelector('[data-testid="right-tab-runs"]');
      await page.click('[data-testid="right-tab-files"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="scratch-file-preview"]')?.textContent ?? "").includes("临时文件预览正常"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="scratch-file-download-btn"]')).not.toBeNull();

      // Overwrite the selected scratch file at the same path and click Refresh -> preview updates immediately.
      const currentTaskId = new URL(page.url()).searchParams.get("task")!;
      fs.writeFileSync(
        path.join(generalTaskScratchDirPath(currentTaskId), "notes.md"),
        "# 调研笔记\n\n刷新后的最新预览内容。\n",
        "utf8",
      );
      await page.waitForFunction(() => {
        const btn = document.querySelector<HTMLButtonElement>('[data-testid="scratch-files-refresh-btn"]');
        if (!btn || btn.disabled) return false;
        const rect = btn.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= window.innerWidth;
      }, { timeout: 10_000 });
      await page.click('[data-testid="scratch-files-refresh-btn"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="scratch-file-preview"]')?.textContent ?? "").includes("刷新后的最新预览内容"),
        { timeout: 10_000 },
      );

      // Close right panel, then run /plan and open the saved document from the reply.
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "/plan 整理架构方案");
      await page.click('[data-testid="composer-send-btn"]');

      await page.waitForSelector('[data-testid="view-current-plan"]', { visible: true, timeout: 10_000 });
      expect(await page.$eval("#mgs-right-panel", panel => panel.hasAttribute("inert"))).toBe(true);
      await page.click('[data-testid="view-current-plan"]');
      await page.waitForFunction(
        () => (document.querySelector("#mgs-right-panel")?.textContent ?? "").includes("架构讨论方案"),
        { timeout: 10_000 },
      );

      expect(pageErrors).toEqual([]);
      expect(failedApiStatuses).toEqual([]);
    } finally {
      await browser.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  runTest("switches smoothly between 通用会话 and a registered Git project on the new-conversation canvas", async () => {
    const repoRoot = makeTempGitRepo();
    const { project } = registerHubProject(repoRoot, { name: "DemoRepo", activate: true });

    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="sidebar-general-section"]');
      await page.waitForSelector('[data-testid="composer-worktree-toggle"]');

      // Switch from DemoRepo to 通用会话 via Composer switcher.
      await page.click('[data-testid="composer-project-btn"]');
      await page.waitForSelector(`[data-testid="composer-project-option-${GENERAL_WORKSPACE_ID}"]`);
      await page.click(`[data-testid="composer-project-option-${GENERAL_WORKSPACE_ID}"]`);

      await page.waitForFunction(
        (expected: string) => (document.querySelector('[data-testid="new-task-canvas"]')?.textContent ?? "").includes(expected),
        { timeout: 5_000 },
        GENERAL_WORKSPACE_NAME,
      );
      expect(await page.$('[data-testid="composer-worktree-toggle"]')).toBeNull();

      // Switch back to DemoRepo via Composer switcher.
      await page.click('[data-testid="composer-project-btn"]');
      await page.waitForSelector(`[data-testid="composer-project-option-${project.id}"]`);
      await page.click(`[data-testid="composer-project-option-${project.id}"]`);

      await page.waitForSelector('[data-testid="composer-worktree-toggle"]', { timeout: 5_000 });
      const canvasText = await page.$eval('[data-testid="new-task-canvas"]', (el) => el.textContent ?? "");
      expect(canvasText).toContain("DemoRepo");
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("promotes a general conversation with plan.md to a Git project and surfaces cross-workspace items in Mod+Shift+J", async () => {
    const repoRoot = makeTempGitRepo();
    const { project } = registerHubProject(repoRoot, { name: "PromoUI", activate: false });
    const generalRootRef = { root: ensureGeneralWorkspaceInitializedSync().root };

    const executor = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
      driverRegistry: new RunDriverRegistry([makeGeneralMockDriver(generalRootRef)]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      // Open directly in 通用会话 via URL route.
      await page.goto(`${server.url}/?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`, {
        waitUntil: "networkidle0",
      });
      await page.waitForSelector('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "/plan 设计缓存策略");
      await page.click('[data-testid="composer-send-btn"]');

      await page.waitForSelector('[data-testid="view-current-plan"]', { visible: true, timeout: 10_000 });
      expect(await page.$eval("#mgs-right-panel", panel => panel.hasAttribute("inert"))).toBe(true);
      // Without an explicit tab choice the general workspace still defaults to Files.
      expect(await page.$('[data-testid="right-tab-files"][aria-selected="true"]')).not.toBeNull();
      await page.waitForSelector('[data-testid="header-promote-btn"]');

      // Capture the general chat's taskId from URL before promoting.
      const generalTaskId = new URL(page.url()).searchParams.get("task")!;
      expect(generalTaskId).toMatch(/^task-/);

      // Promote to PromoUI; verify closeSource switch defaults to ON and a background Hub refresh does not wipe edits.
      await page.click('[data-testid="header-promote-btn"]');
      await page.waitForSelector('[data-testid="promote-task-dialog"]');
      await page.waitForSelector('[data-testid="promote-close-source-toggle"]');
      expect(
        await page.$eval('[data-testid="promote-close-source-toggle"]', (el) => el.getAttribute("aria-checked")),
      ).toBe("true");
      await page.waitForSelector('[data-testid="promote-task-title-input"]');
      await page.click('[data-testid="promote-task-title-input"]', { count: 3 });
      await page.type('[data-testid="promote-task-title-input"]', "自定义缓存任务标题");
      await page.type('[data-testid="promote-initial-prompt-input"]', "请保留这段用户输入");

      // Trigger a real Hub refresh while the dialog is open (pins project -> broadcasts hub.updated).
      const metaRes = await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(project.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: true }),
      });
      expect(metaRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 250));
      expect(await page.$eval('[data-testid="promote-task-title-input"]', (el) => (el as HTMLInputElement).value)).toBe(
        "自定义缓存任务标题",
      );
      expect(await page.$eval('[data-testid="promote-initial-prompt-input"]', (el) => (el as HTMLTextAreaElement).value)).toBe(
        "请保留这段用户输入",
      );

      // Clear initialPrompt so promote finishes cleanly without kicking off an extra run, then submit.
      await page.click('[data-testid="promote-initial-prompt-input"]', { count: 3 });
      await page.keyboard.press("Backspace");
      await page.click(`[data-testid="promote-project-option-${project.id}"]`);
      await page.click('[data-testid="promote-submit-btn"]');

      // Browser switches to PromoUI with the promoted task and shows inherited provenance message & Plan pill.
      await page.waitForFunction(
        (targetProjId: string) => {
          const params = new URLSearchParams(window.location.search);
          return params.get("project") === targetProjId && Boolean(params.get("task"));
        },
        { timeout: 10_000 },
        project.id,
      );
      await page.waitForFunction(
        () => (document.body.textContent ?? "").includes("已从通用会话"),
        { timeout: 10_000 },
      );
      const promotedTaskId = new URL(page.url()).searchParams.get("task")!;
      expect(promotedTaskId).toMatch(/^task-/);

      // Navigate back to the original general conversation: verify it was auto-closed, keeps the Promote button
      // directly in the header for multi-project splitting, surfaces promoted links in TaskControlPopover,
      // and clicking the target jumps back to PromoUI.
      await page.goto(
        `${server.url}/?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}&task=${encodeURIComponent(generalTaskId)}`,
        { waitUntil: "networkidle0" },
      );
      await page.waitForSelector('[data-testid="header-promote-btn"]', { visible: true, timeout: 10_000 });
      await page.waitForSelector('[data-testid="header-delivery-trigger"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="header-delivery-trigger"]');
      await page.waitForSelector('[data-testid="popover-provenance-section"]', { visible: true, timeout: 10_000 });
      const provenanceText = await page.$eval('[data-testid="popover-provenance-section"]', (el) => el.textContent ?? "");
      expect(provenanceText).toContain("PromoUI");
      expect(provenanceText).toContain("自定义缓存任务标题");
      await page.click(`[data-testid="promoted-target-${promotedTaskId}"]`);
      await page.waitForFunction(
        (targetProjId: string, expectedTaskId: string) => {
          const params = new URLSearchParams(window.location.search);
          return params.get("project") === targetProjId && params.get("task") === expectedTaskId;
        },
        { timeout: 10_000 },
        project.id,
        promotedTaskId,
      );

      // Reopen the general conversation and mark it as needing attention, then open Mod+Shift+J while in PromoUI.
      await reopenTask(generalRootRef.root, generalTaskId);
      await updateTaskMeta(generalRootRef.root, generalTaskId, { attentionReason: "通用会话待确认" });
      await page.keyboard.down("Control");
      await page.keyboard.down("Shift");
      await page.keyboard.press("KeyJ");
      await page.keyboard.up("Shift");
      await page.keyboard.up("Control");

      await page.waitForSelector(`[data-testid="attention-item-${generalTaskId}"]`, { timeout: 10_000 });
      const itemText = await page.$eval(
        `[data-testid="attention-item-${generalTaskId}"]`,
        (el) => el.textContent ?? "",
      );
      expect(itemText).toContain(GENERAL_WORKSPACE_NAME);

      // Clicking 前往 jumps straight back to the general conversation.
      await page.click(`[data-testid="attention-jump-${generalTaskId}"]`);
      await page.waitForFunction(
        (expectedTaskId: string, genId: string) => {
          const params = new URLSearchParams(window.location.search);
          return params.get("project") === genId && params.get("task") === expectedTaskId;
        },
        { timeout: 10_000 },
        generalTaskId,
        GENERAL_WORKSPACE_ID,
      );

      // Trigger an elicitation in the general conversation, open Mod+Shift+J, answer it, and verify it disappears.
      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "触发提问确认");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid^="elicitation-card-"]', { timeout: 10_000 });

      await page.keyboard.down("Control");
      await page.keyboard.down("Shift");
      await page.keyboard.press("KeyJ");
      await page.keyboard.up("Shift");
      await page.keyboard.up("Control");

      await page.waitForSelector('[data-testid="attention-queue-dialog"] [data-testid^="elicitation-card-"]', {
        timeout: 10_000,
      });
      await page.waitForFunction(
        () => {
          const dialog = document.querySelector('[data-testid="attention-queue-dialog"]');
          const rows = dialog?.querySelectorAll('[data-testid="attention-queue-list"] > div');
          const option = dialog?.querySelector('[data-option-value="yes"]');
          return Boolean(dialog && option && rows?.length === 1 && dialog.getAnimations().length === 0);
        },
        { timeout: 5_000 },
      );
      // Select an option first (no silent pre-selection), then click the primary confirm button inside the attention queue's elicitation card.
      await page.click('[data-testid="attention-queue-dialog"] [data-option-value="yes"]');
      await page.waitForFunction(
        () => {
          const dialog = document.querySelector('[data-testid="attention-queue-dialog"]');
          const btn = dialog?.querySelector('[data-testid="elicitation-submit-btn"]') as HTMLButtonElement | null;
          return Boolean(btn && !btn.disabled && (btn.textContent ?? "").includes("确认并继续"));
        },
        { timeout: 5_000 },
      );
      await page.click('[data-testid="attention-queue-dialog"] [data-testid="elicitation-submit-btn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="attention-queue-dialog"] [data-testid^="elicitation-card-"]') === null,
        { timeout: 10_000 },
      );
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("renders Codex gallery & AGY inline generated images, routes general file links to Files tab, previews SVG, and previews project binary image Diff", async () => {
    const VALID_PNG_BASE64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const VALID_PNG_BYTES = Buffer.from(VALID_PNG_BASE64, "base64");

    const repoRoot = makeTempGitRepo();
    const { project } = registerHubProject(repoRoot, { name: "MediaRepo", activate: false });

    const mediaDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          if (options.prompt.includes("新增项目素材")) {
            // Write a > 64 KiB valid PNG so git/diff.ts classifies this untracked file as `omitted`!
            const heroPath = path.join(options.cwd, "hero.png");
            const largePng = Buffer.concat([VALID_PNG_BYTES, Buffer.alloc(72 * 1024, 0x00)]);
            fs.writeFileSync(heroPath, largePng);
            options.onReplyText("已将 `hero.png` 写入项目仓库。");
            return { exitCode: 0 };
          }
          if (options.prompt.includes("生成太阳")) {
            const sunPath = path.join(options.cwd, "sun.png");
            fs.writeFileSync(sunPath, VALID_PNG_BYTES);
            options.onReplyText(
              `太阳图片已生成！\n\n![太阳](${sunPath})\n\n外链图：[![太阳徽章](${sunPath})](https://example.com/sun)\n\n文件：[sun.png](file://${sunPath})`,
            );
            return { exitCode: 0 };
          }
          if (options.prompt.includes("生成月亮")) {
            options.onGeneratedMedia?.({
              base64Data: VALID_PNG_BASE64,
              fileName: "moon.png",
              caption: "写实风格的满月",
              origin: "codex_image_gen",
            });
            fs.writeFileSync(path.join(options.cwd, "aaa.txt"), "first file alphabetically\n", "utf8");
            fs.mkdirSync(path.join(options.cwd, "reports"), { recursive: true });
            fs.writeFileSync(path.join(options.cwd, "reports", "chart.png"), VALID_PNG_BYTES);
            fs.writeFileSync(
              path.join(options.cwd, "reports", "readme.md"),
              "# 月亮报告\n\n![月相图](chart.png)\n",
              "utf8",
            );
            fs.writeFileSync(
              path.join(options.cwd, "diagram.svg"),
              '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="14" fill="#f59e0b"/></svg>',
              "utf8",
            );
            options.onReplyText("生成好了，一轮满月 🌕。详见 [reports/readme.md](reports/readme.md)。");
            return { exitCode: 0 };
          }
          options.onReplyText("收到。");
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
      initialHarnesses: [mockCodexHarness()],
      driverRegistry: new RunDriverRegistry([mediaDriver]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    const failedApiStatuses: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });
      page.on("response", (res) => {
        if (res.url().includes("/api/") && res.status() >= 400) {
          failedApiStatuses.push(`${res.status()} ${res.url()}`);
        }
      });

      await page.goto(`${server.url}?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`, {
        waitUntil: "networkidle0",
      });
      await page.waitForSelector('[data-testid="composer-input"]');

      // 1. Codex-style generated image (no markdown img) renders in assistant gallery + opens lightbox + reuse into Composer.
      await page.type('[data-testid="composer-input"]', "给我生成月亮图片");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="assistant-attachment-gallery"] img', { timeout: 10_000 });
      await page.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>('[data-testid="assistant-attachment-gallery"] img');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      }, { timeout: 10_000 });

      // Click image opens Lightbox cleanly (prompt caption collapsed by default; toggleable via Info button).
      await page.click('[data-testid="assistant-attachment-gallery"] [data-testid="attachment-image"]');
      await page.waitForSelector('[data-testid="attachment-lightbox"]', { timeout: 10_000 });
      expect(await page.$('[data-testid="lightbox-caption-panel"]')).toBeNull();
      await page.click('[data-testid="lightbox-caption-toggle"]');
      await page.waitForSelector('[data-testid="lightbox-caption-panel"]', { timeout: 10_000 });
      const captionPanelText = await page.$eval('[data-testid="lightbox-caption-panel"]', (el) => el.textContent ?? "");
      expect(captionPanelText).toContain("写实风格的满月");
      await page.click('[data-testid="lightbox-close"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="attachment-lightbox"]'), { timeout: 10_000 });

      // Click "继续编辑" stages the generated image back into Composer attachments.
      await page.click('[data-testid="assistant-attachment-gallery"] [data-testid^="reuse-attachment-"]');
      await page.waitForSelector('[data-testid="composer-dock"] [data-testid="attachment-image"]', { timeout: 10_000 });

      // 2. Clicking [reports/readme.md](reports/readme.md) opens Files tab directly on reports/readme.md
      //    (not overwritten by aaa.txt!) and resolves ![月相图](chart.png) relative to reports/!
      await page.click('[data-file-link="reports/readme.md"]');
      await page.waitForSelector('[data-testid="scratch-files-tab"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="scratch-file-preview"]')?.textContent ?? "").includes("月亮报告"),
        { timeout: 10_000 },
      );
      await page.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>('[data-testid="scratch-file-preview"] img');
        return Boolean(img && img.complete && img.naturalWidth > 0 && img.src.includes("reports%2Fchart.png"));
      }, { timeout: 10_000 });

      // 3. Select diagram.svg in ScratchFilesTab -> defaults to image preview, toggles to source.
      await page.click('[data-testid="scratch-file-row-diagram.svg"] button');
      await page.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>('[data-testid="scratch-file-preview"] img');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      }, { timeout: 10_000 });
      const clickedSource = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="scratch-file-preview"] button'));
        const srcBtn = btns.find((b) => (b.textContent ?? "").trim() === "源码");
        if (!srcBtn) return false;
        srcBtn.click();
        return true;
      });
      expect(clickedSource).toBe(true);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="scratch-file-preview"] pre')?.textContent ?? "").includes("<svg"),
        { timeout: 10_000 },
      );

      // 4. AGY-style Markdown inline local image + file:// link renders inline (not duplicated in gallery).
      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "给我生成太阳图片");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="markdown-inline-image"] img', { timeout: 10_000 });
      await page.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>('[data-testid="markdown-inline-image"] img');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      }, { timeout: 10_000 });
      // Verify linked image [![太阳徽章](...)](https://example.com/sun) renders non-interactive img inside <a> (no nested <button>).
      const linkedImageCheck = await page.evaluate(() => {
        const linked = document.querySelector<HTMLImageElement>('a[href="https://example.com/sun"] [data-testid="markdown-linked-image"]');
        const nestedButton = document.querySelector('a[href="https://example.com/sun"] button');
        return {
          loaded: Boolean(linked && linked.complete && linked.naturalWidth > 0),
          hasNestedButton: Boolean(nestedButton),
        };
      });
      expect(linkedImageCheck).toEqual({ loaded: true, hasNestedButton: false });
      // Verify the second assistant message has no duplicate gallery below it.
      const galleriesCount = await page.$$eval('[data-testid="assistant-attachment-gallery"]', (els) => els.length);
      expect(galleriesCount).toBe(1);

      // 5. Project task binary PNG image Diff renders TaskDiffView image preview cleanly.
      await page.goto(`${server.url}?project=${encodeURIComponent(project.id)}`, {
        waitUntil: "networkidle0",
      });
      await page.waitForSelector('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "新增项目素材");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForFunction(
        () => (document.body.textContent ?? "").includes("已将 hero.png 写入项目仓库"),
        { timeout: 10_000 },
      );
      await page.waitForSelector('[data-testid="header-diff-pill"]', { timeout: 10_000 });
      await page.click('[data-testid="header-diff-pill"]');
      await page.waitForSelector('[data-testid="task-diff-image-preview"] img', { timeout: 10_000 });
      await page.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>('[data-testid="task-diff-image-preview"] img');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      }, { timeout: 10_000 });

      expect(pageErrors).toEqual([]);
      expect(failedApiStatuses).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("folds overflowing general conversations into a scrollable expanded view and supports pinning projects and tasks", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-browser-sidebar-opt-"));
    const repoA = makeTempGitRepo();
    const repoB = makeTempGitRepo();
    const hubDir = path.join(tempRoot, "hub");
    fs.mkdirSync(hubDir, { recursive: true });
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    await initProject(repoA, { name: "AlphaRepo", automation: { autoCheck: false, autoHeal: false } });
    await initProject(repoB, { name: "BetaRepo", automation: { autoCheck: false, autoHeal: false } });
    const regA = registerHubProject(repoA, { name: "AlphaRepo", activate: true });
    const regB = registerHubProject(repoB, { name: "BetaRepo", activate: false });

    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
    const generalTasks: Array<{ id: string; title: string }> = [];
    for (let i = 1; i <= 10; i++) {
      const created = await createTask(generalRoot, { title: `通用会话-${i}` });
      generalTasks.push({ id: created.id, title: created.title });
      await new Promise((resolve) => setTimeout(resolve, 4));
    }

    const alphaOlder = await createTask(repoA, { title: "旧需求-A" });
    await new Promise((resolve) => setTimeout(resolve, 8));
    const alphaNewer = await createTask(repoA, { title: "新需求-B" });

    const executor = new HubExecutor({ initialHarnesses: [] });
    const server = await startMangosteenServer({
      root: repoA,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    const failedApiStatuses: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      page.on("response", (res) => {
        if (res.url().includes("/api/") && res.status() >= 400) {
          failedApiStatuses.push(`${res.status()} ${res.url()}`);
        }
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="sidebar-general-section"]');
      await page.waitForSelector('[data-testid="general-expand-more-btn"]');

      // 1. General workspace folds to first 5 items by default.
      const collapsedGeneralCount = await page.$$eval(
        '[data-testid="sidebar-general-section"] [data-testid^="sidebar-task-"]',
        (els) => els.length,
      );
      expect(collapsedGeneralCount).toBe(5);
      const expandLabel = await page.$eval('[data-testid="general-expand-more-btn"]', (el) => el.textContent ?? "");
      expect(expandLabel).toContain("展开其余 5 条");

      // 2. Expanding general conversations renders all 10 inside a bounded scrollable viewport.
      await page.click('[data-testid="general-expand-more-btn"]');
      await page.waitForSelector('[data-testid="general-scroll-viewport"]');
      await page.waitForSelector('[data-testid="general-collapse-more-btn"]');
      const expandedScrollMetrics = await page.evaluate(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="general-scroll-viewport"]');
        const rows = document.querySelectorAll('[data-testid="sidebar-general-section"] [data-testid^="sidebar-task-"]');
        return {
          rowCount: rows.length,
          clientHeight: vp?.clientHeight ?? 0,
          scrollHeight: vp?.scrollHeight ?? 0,
        };
      });
      expect(expandedScrollMetrics.rowCount).toBe(10);
      expect(expandedScrollMetrics.clientHeight).toBeLessThanOrEqual(245);
      expect(expandedScrollMetrics.scrollHeight).toBeGreaterThan(expandedScrollMetrics.clientHeight);

      // Collapsing returns to 5 items.
      await page.click('[data-testid="general-collapse-more-btn"]');
      await page.waitForSelector('[data-testid="general-expand-more-btn"]');

      // 2b. Selecting a conversation beyond the preview tail expands it, and clicking "收起" afterwards must stick.
      await page.click('[data-testid="general-expand-more-btn"]');
      await page.waitForSelector('[data-testid="general-collapse-more-btn"]');
      const tailGeneralTask = generalTasks[0]!; // oldest -> 10th item in desc order
      await page.click(`[data-testid="sidebar-task-${tailGeneralTask.id}"]`);
      await page.click('[data-testid="general-collapse-more-btn"]');
      await page.waitForSelector('[data-testid="general-expand-more-btn"]');
      const rowsAfterExplicitCollapse = await page.$$eval(
        '[data-testid="sidebar-general-section"] [data-testid^="sidebar-task-"]',
        (els) => els.length,
      );
      expect(rowsAfterExplicitCollapse).toBe(5);

      // 3. Pin older task in AlphaRepo -> moves to top, shows pin icon, persists across reload.
      await page.waitForSelector(`[data-testid="sidebar-task-${alphaOlder.id}"]`);
      const initialAlphaOrder = await page.evaluate((ids) => {
        return ids
          .map((id) => ({ id, top: document.querySelector(`[data-testid="sidebar-task-${id}"]`)?.getBoundingClientRect().top ?? 0 }))
          .sort((a, b) => a.top - b.top)
          .map((x) => x.id);
      }, [alphaOlder.id, alphaNewer.id]);
      expect(initialAlphaOrder).toEqual([alphaNewer.id, alphaOlder.id]);

      await page.hover(`[data-testid="sidebar-task-${alphaOlder.id}"]`);
      await page.click(`[data-testid="task-menu-btn-${alphaOlder.id}"]`);
      await page.waitForSelector(`[data-testid="task-pin-item-${alphaOlder.id}"]`, { visible: true });
      await page.click(`[data-testid="task-pin-item-${alphaOlder.id}"]`);
      await page.waitForSelector(`[data-testid="task-pinned-icon-${alphaOlder.id}"]`);

      const pinnedAlphaOrder = await page.evaluate((ids) => {
        return ids
          .map((id) => ({ id, top: document.querySelector(`[data-testid="sidebar-task-${id}"]`)?.getBoundingClientRect().top ?? 0 }))
          .sort((a, b) => a.top - b.top)
          .map((x) => x.id);
      }, [alphaOlder.id, alphaNewer.id]);
      expect(pinnedAlphaOrder).toEqual([alphaOlder.id, alphaNewer.id]);

      // 3b. Switching to bottom "已关闭" archive hides empty projects, shows empty archive hint,
      // preserves the selected task, and returns to active view via the banner button.
      await page.click(`[data-testid="sidebar-task-${alphaOlder.id}"]`);
      await page.waitForFunction(
        (taskId) => new URL(window.location.href).searchParams.get("task") === taskId,
        { timeout: 5_000 },
        alphaOlder.id,
      );
      await page.click('[data-testid="sidebar-filter-closed"]');
      await page.waitForSelector('[data-testid="sidebar-closed-banner"]', { visible: true });
      await page.waitForSelector('[data-testid="sidebar-closed-empty"]', { visible: true });
      expect(await page.$(`[data-testid="project-toggle-${regA.project.id}"]`)).toBeNull();
      expect(new URL(page.url()).searchParams.get("task")).toBe(alphaOlder.id);
      await page.click('[data-testid="sidebar-filter-open"]');
      await page.waitForSelector(`[data-testid="sidebar-task-${alphaOlder.id}"]`);
      expect(await page.$('[data-testid="sidebar-closed-banner"]')).toBeNull();

      // 3b2. Sidebar status indicator tones: error (red), decision (amber), and unread (solid brand) clearing on click.
      await updateTaskMeta(repoA, alphaNewer.id, { attentionReason: "测试报错" });
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="task-status-indicator-${alphaNewer.id}"][data-status-tone="error"]`);
      await updateTaskMeta(repoA, alphaNewer.id, { attentionReason: null });
      // Add an assistant message to an unselected task to verify unread brand dot appears and clears when opened.
      await appendTaskMessage(repoA, alphaNewer.id, { role: "assistant", text: "后台新回复" });
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="task-status-indicator-${alphaNewer.id}"][data-status-tone="unread"]`);
      await page.click(`[data-testid="sidebar-task-${alphaNewer.id}"]`);
      await page.waitForSelector(`[data-testid="task-status-indicator-${alphaNewer.id}"][data-status-tone="idle"]`);
      await page.click(`[data-testid="sidebar-task-${alphaOlder.id}"]`);

      // 3c. Collapsing the active project must stay collapsed after subsequent Hub snapshots (e.g. pinning another project).
      await page.click(`[data-testid="project-toggle-${regA.project.id}"]`);
      await page.waitForSelector(`[data-testid="sidebar-task-${alphaOlder.id}"]`, { hidden: true });
      await page.hover(`[data-testid="project-toggle-${regB.project.id}"]`);
      await page.click(`[data-testid="project-menu-btn-${regB.project.id}"]`);
      await page.waitForSelector(`[data-testid="project-menu-pin-${regB.project.id}"]`, { visible: true });
      await page.click(`[data-testid="project-menu-pin-${regB.project.id}"]`);
      await page.waitForSelector(`[data-testid="project-pinned-icon-${regB.project.id}"]`);
      // AlphaRepo must still be collapsed after the Hub snapshot update.
      expect(await page.$(`[data-testid="sidebar-task-${alphaOlder.id}"]`)).toBeNull();
      // Unpin BetaRepo and re-expand AlphaRepo to continue testing AlphaRepo pinning below.
      await page.hover(`[data-testid="project-toggle-${regB.project.id}"]`);
      await page.click(`[data-testid="project-menu-btn-${regB.project.id}"]`);
      await page.waitForSelector(`[data-testid="project-menu-pin-${regB.project.id}"]`, { visible: true });
      await page.click(`[data-testid="project-menu-pin-${regB.project.id}"]`);
      await page.waitForSelector(`[data-testid="project-pinned-icon-${regB.project.id}"]`, { hidden: true });
      await page.click(`[data-testid="project-toggle-${regA.project.id}"]`);
      await page.waitForSelector(`[data-testid="sidebar-task-${alphaOlder.id}"]`);

      // 4. Pin AlphaRepo (originally below BetaRepo since BetaRepo was registered later) -> moves above BetaRepo.
      const initialProjectOrder = await page.evaluate(([idA, idB]) => {
        const topA = document.querySelector(`[data-testid="project-toggle-${idA}"]`)?.getBoundingClientRect().top ?? 0;
        const topB = document.querySelector(`[data-testid="project-toggle-${idB}"]`)?.getBoundingClientRect().top ?? 0;
        return topA < topB ? [idA, idB] : [idB, idA];
      }, [regA.project.id, regB.project.id]);
      expect(initialProjectOrder).toEqual([regB.project.id, regA.project.id]);

      await page.hover(`[data-testid="project-toggle-${regA.project.id}"]`);
      await page.click(`[data-testid="project-menu-btn-${regA.project.id}"]`);
      await page.waitForSelector(`[data-testid="project-menu-pin-${regA.project.id}"]`, { visible: true });
      await page.click(`[data-testid="project-menu-pin-${regA.project.id}"]`);
      await page.waitForSelector(`[data-testid="project-pinned-icon-${regA.project.id}"]`);

      const pinnedProjectOrder = await page.evaluate(([idA, idB]) => {
        const topA = document.querySelector(`[data-testid="project-toggle-${idA}"]`)?.getBoundingClientRect().top ?? 0;
        const topB = document.querySelector(`[data-testid="project-toggle-${idB}"]`)?.getBoundingClientRect().top ?? 0;
        return topA < topB ? [idA, idB] : [idB, idA];
      }, [regA.project.id, regB.project.id]);
      expect(pinnedProjectOrder).toEqual([regA.project.id, regB.project.id]);

      // Reload and confirm both task pin and project pin persisted.
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="task-pinned-icon-${alphaOlder.id}"]`);
      await page.waitForSelector(`[data-testid="project-pinned-icon-${regA.project.id}"]`);

      expect(pageErrors).toEqual([]);
      expect(failedApiStatuses).toEqual([]);
    } finally {
      await browser.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 45_000);
});
