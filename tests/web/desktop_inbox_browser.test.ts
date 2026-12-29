import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, getTaskDiff, initProject } from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { mockCodexHarness } from "../mock_harness.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { runTest, browserEnv, handles, makeTempGitRepo } = createBrowserTestHarness();
const capture = process.env.MANGOSTEEN_CAPTURE_UI === "1";

describe("Mangosteen Browser E2E — Desktop Joined Paper Card, Resizable Nav & Unified Inbox", () => {
  runTest("displays joined paper card, resizable sidebar with double-click reset, unified inbox filters, and jumps directly to selected task", async () => {
    if (!browserEnv) throw new Error("Chromium browser required");
    const rootA = makeTempGitRepo();
    const rootB = makeTempGitRepo();
    await initProject(rootA, { name: "FrontendApp" });
    await initProject(rootB, { name: "BackendSvc" });
    registerHubProject(rootA);
    registerHubProject(rootB);

    const taskA = await createTask(rootA, { title: "优化桌面收件箱筛选交互" });
    const wtA = await createTaskWorktree(rootA, taskA.id);
    fs.writeFileSync(path.join(wtA.path!, "inbox.ts"), "export const ready = true;\n", "utf8");
    await appendTaskMessage(rootA, taskA.id, { role: "user", text: "请实现全局收件箱" });
    await appendTaskMessage(rootA, taskA.id, { role: "assistant", text: "已实现全局收件箱，改动待交付。" });
    await getTaskDiff(rootA, taskA.id);

    const taskB = await createTask(rootB, { title: "排查数据库连接池超时" });
    await appendTaskMessage(rootB, taskB.id, { role: "user", text: "请检查连接池" });

    const hub = await startMangosteenServer({
      root: rootA,
      hubMode: true,
      port: 0,
      writeDiscovery: false,
      executor: new HubExecutor({
        initialHarnesses: [],
        driverRegistry: new RunDriverRegistry([]),
      }),
    });
    handles.push(hub);

    const puppeteer = (await import(browserEnv.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv.chromePath,
      headless: browserEnv.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await page.goto(hub.url, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="sidebar-inbox-btn"]', { timeout: 10_000 });

      // Joined paper card geometry and default 268px resizable sidebar
      const shellGeometry = await page.evaluate(() => {
        const ws = document.querySelector<HTMLElement>(".mangosteen-workspace-desktop");
        const sidebar = document.getElementById("mgs-sidebar");
        if (!ws || !sidebar) return null;
        const cs = getComputedStyle(ws);
        return {
          radius: parseFloat(cs.borderTopLeftRadius),
          marginRight: parseFloat(cs.marginRight),
          sidebarWidth: Math.round(sidebar.getBoundingClientRect().width),
        };
      });
      expect(shellGeometry).not.toBeNull();
      expect(shellGeometry!.radius).toBeGreaterThanOrEqual(10);
      expect(shellGeometry!.marginRight).toBeGreaterThanOrEqual(6);
      expect(shellGeometry!.sidebarWidth).toBe(268);

      // Drag left sidebar resizer and double-click to reset back to 268px
      const resizer = await page.waitForSelector('[data-testid="sidebar-resizer"]', { visible: true });
      const box = (await resizer!.boundingBox())!;
      const startX = box.x + box.width / 2;
      const startY = box.y + box.height / 2;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX + 60, startY);
      await page.mouse.up();
      await page.waitForFunction(
        () => Math.round(document.getElementById("mgs-sidebar")?.getBoundingClientRect().width ?? 0) === 328,
        { timeout: 5_000 },
      );

      // Double-click resizer resets to default 268px
      const boxAfter = (await (await page.$('[data-testid="sidebar-resizer"]'))!.boundingBox())!;
      await page.mouse.click(boxAfter.x + boxAfter.width / 2, boxAfter.y + boxAfter.height / 2, { count: 2 });
      await page.waitForFunction(
        () => Math.round(document.getElementById("mgs-sidebar")?.getBoundingClientRect().width ?? 0) === 268,
        { timeout: 5_000 },
      );

      // Open Unified Inbox from sidebar
      await page.click('[data-testid="sidebar-inbox-btn"]');
      await page.waitForSelector('[data-testid="desktop-inbox-view"]', { timeout: 10_000 });

      // All 5 filter pills are present
      for (const id of ["all", "needs_attention", "running", "checks_failed", "ready_to_deliver"]) {
        expect(await page.$(`[data-testid="desktop-inbox-filter-${id}"]`)).not.toBeNull();
      }

      // Quick triage button opens AttentionQueueDialog on demand and closes with Escape
      await page.click('[data-testid="desktop-inbox-quick-triage-btn"]');
      await page.waitForSelector('[data-testid="attention-queue-dialog"]', { visible: true, timeout: 5_000 });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="attention-queue-dialog"]', { hidden: true, timeout: 5_000 });

      if (capture) {
        fs.mkdirSync(".build/design", { recursive: true });
        await page.screenshot({ path: ".build/design/desktop-inbox.png" });
      }

      // Ready-to-deliver task from FrontendApp appears in Inbox
      await page.waitForSelector(`[data-testid="desktop-inbox-row-${taskA.id}"]`, { timeout: 10_000 });
      await page.click('[data-testid="desktop-inbox-filter-ready_to_deliver"]');
      await page.waitForSelector(`[data-testid="desktop-inbox-row-${taskA.id}"]`, { timeout: 10_000 });

      // Clicking the inbox row jumps straight into the task conversation
      await page.click(`[data-testid="desktop-inbox-row-${taskA.id}"]`);
      await page.waitForSelector('[data-testid="desktop-inbox-view"]', { hidden: true, timeout: 10_000 });
      await page.waitForFunction(() => document.body.innerText.includes("已实现全局收件箱"));

      if (capture) {
        await page.screenshot({ path: ".build/design/desktop-linear-task.png" });
      }

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("supports inline elicitation quick-reply directly inside Unified Inbox without leaving Inbox", async () => {
    if (!browserEnv) throw new Error("Chromium browser required");
    const rootA = makeTempGitRepo();
    await initProject(rootA, {
      name: "InboxApproveApp",
      automation: { autoCheck: false, autoHeal: false },
    });
    registerHubProject(rootA);

    const task = await createTask(rootA, { title: "修复 WS 重连探活阈值" });
    let capturedChoice = "";

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const answer = await options.onElicitationRequest?.({
            message: "请选择探活超时阈值",
            requestedSchema: {
              type: "object",
              properties: {
                timeout: {
                  type: "string",
                  title: "探活超时",
                  enum: ["2.5s (推荐)", "4.0s"],
                  default: "2.5s (推荐)",
                },
              },
              required: ["timeout"],
            },
          });
          capturedChoice = String(answer?.content?.timeout ?? "");
          options.onReplyText(`已应用超时阈值：${capturedChoice}`);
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
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const hub = await startMangosteenServer({
      root: rootA,
      hubMode: true,
      port: 0,
      writeDiscovery: false,
      executor,
    });
    handles.push(hub);

    const puppeteer = (await import(browserEnv.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv.chromePath,
      headless: browserEnv.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await page.goto(hub.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });

      // Start a turn on the task so it emits a live pending elicitation
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="composer-input"]', { timeout: 10_000 });
      await page.type('[data-testid="composer-input"]', "检查并设置探活超时");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="elicitation-submit-btn"]', { timeout: 10_000 });

      // Open Unified Inbox and reply directly inline without leaving Inbox
      await page.click('[data-testid="sidebar-inbox-btn"]');
      await page.waitForSelector('[data-testid="desktop-inbox-view"]', { timeout: 10_000 });
      const inlineSelector = `[data-testid="desktop-inbox-inline-elicitation-${task.id}"]`;
      await page.waitForSelector(inlineSelector, { visible: true, timeout: 10_000 });

      // Submit the preselected/recommended choice inline inside the Inbox card
      await page.click(`${inlineSelector} [data-testid="elicitation-submit-btn"]`);
      await page.waitForSelector(inlineSelector, { hidden: true, timeout: 10_000 });
      // Still on Unified Inbox after inline reply!
      expect(await page.$('[data-testid="desktop-inbox-view"]')).not.toBeNull();
      expect(capturedChoice).toBe("2.5s (推荐)");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("M4 Desktop Sidebar renders '返回工作空间' only in desktop mode, guards unsaved settings & drafts with focus restoration, and skips aggregated badge clobbering", async () => {
    if (!browserEnv) throw new Error("Chromium browser required");
    const rootA = makeTempGitRepo();
    await initProject(rootA, { name: "DesktopBridgeApp" });
    registerHubProject(rootA);
    const task = await createTask(rootA, { title: "桌面端返回工作空间验证" });
    await appendTaskMessage(rootA, task.id, { role: "user", text: "验证桌面侧栏按钮与未保存拦截" });

    const hub = await startMangosteenServer({
      root: rootA,
      hubMode: true,
      port: 0,
      writeDiscovery: false,
      executor: new HubExecutor({
        initialHarnesses: [],
        driverRegistry: new RunDriverRegistry([]),
      }),
    });
    handles.push(hub);

    const puppeteer = (await import(browserEnv.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv.chromePath,
      headless: browserEnv.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      // 1. Regular browser: desktop-only "返回工作空间" button MUST NOT appear.
      const browserPage: Page = await browser.newPage();
      await browserPage.setViewport({ width: 1440, height: 900 });
      browserPage.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await browserPage.goto(hub.url, { waitUntil: "networkidle0" });
      await browserPage.waitForSelector('[data-testid="sidebar-new-task-btn"]', { timeout: 10_000 });
      expect(await browserPage.$('[data-testid="sidebar-back-to-workspace-btn"]')).toBeNull();
      await browserPage.close();

      // 2. Desktop Tauri runtime: mock window.__TAURI__ in aggregated workspace mode.
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.evaluateOnNewDocument(() => {
        const calls: Array<{ cmd: string; args?: unknown }> = [];
        (window as unknown as { __TAURI_CALLS__?: typeof calls }).__TAURI_CALLS__ = calls;
        (window as unknown as { __TAURI__?: unknown }).__TAURI__ = {
          core: {
            async invoke(cmd: string, args?: unknown) {
              calls.push({ cmd, args });
              if (cmd === "desktop_get_info") {
                return {
                  version: "0.3.0",
                  platform: "windows",
                  arch: "x86_64",
                  bridgeUrl: "http://p-demo1234.localhost:43180",
                  bridgePort: 43180,
                  activeProfileId: "wsl-1",
                  activeProfileName: "WSL Dev",
                  activeHubUrl: "http://127.0.0.1:4318",
                  activeProfileKind: "local_wsl",
                  activeProfileIsLocal: true,
                  windowProfileId: "wsl-1",
                  windowRuntimeId: "rt-wsl-1",
                  windowMode: "local",
                  workspaceMode: true,
                  badgeManagedByDesktop: true,
                  nativeWatcherNotifications: true,
                  closeToTray: true,
                };
              }
              if (cmd === "desktop_list_profiles") {
                return [
                  {
                    id: "wsl-1",
                    name: "WSL Dev",
                    url: "http://127.0.0.1:4318",
                    kind: "local_wsl",
                    hasPassword: false,
                    isActive: true,
                    runtimeId: "rt-wsl-1",
                    includeInWorkspace: true,
                    createdAt: 1,
                    updatedAt: 1,
                  },
                ];
              }
              return null;
            },
          },
          event: {
            async listen() {
              return () => {};
            },
          },
          window: {
            getCurrentWindow() {
              return {
                async minimize() {},
                async toggleMaximize() {},
                async close() {},
                async isMaximized() {
                  return false;
                },
                async isFullscreen() {
                  return false;
                },
                async startDragging() {},
              };
            },
          },
        };
      });

      await page.emulateMediaFeatures([
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ]);
      await page.goto(hub.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="sidebar-back-to-workspace-btn"]', { visible: true, timeout: 10_000 });

      // Alignment check: One Content Edge + compact 32px row height matching sidebar-new-task-btn.
      const navGeometry = await page.evaluate(() => {
        const back = document.querySelector<HTMLElement>('[data-testid="sidebar-back-to-workspace-btn"]')!;
        const newTask = document.querySelector<HTMLElement>('[data-testid="sidebar-new-task-btn"]')!;
        const br = back.getBoundingClientRect();
        const nr = newTask.getBoundingClientRect();
        return {
          backText: back.textContent?.trim(),
          leftDiff: Math.abs(br.left - nr.left),
          heightDiff: Math.abs(br.height - nr.height),
          backHeight: Math.round(br.height),
        };
      });
      expect(navGeometry.backText).toBe("返回工作空间");
      expect(navGeometry.leftDiff).toBeLessThanOrEqual(1);
      expect(navGeometry.heightDiff).toBeLessThanOrEqual(1);
      expect(navGeometry.backHeight).toBe(32);

      // Verify badge clobber protection: desktop_set_badge_count MUST NOT have been invoked in workspaceMode!
      const callsAfterLoad = await page.evaluate(
        () => (window as unknown as { __TAURI_CALLS__: Array<{ cmd: string }> }).__TAURI_CALLS__.map((c) => c.cmd),
      );
      expect(callsAfterLoad).not.toContain("desktop_set_badge_count");

      const captureDir = process.env.MANGOSTEEN_CAPTURE_DESKTOP_SIDEBAR_DIR;
      if (captureDir) {
        fs.mkdirSync(captureDir, { recursive: true });
        await page.screenshot({ path: path.join(captureDir, "sidebar-desktop-light.png") });
        await page.emulateMediaFeatures([
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ]);
        await page.waitForSelector('html[data-theme="dark"]', { timeout: 5_000 });
        await page.screenshot({ path: path.join(captureDir, "sidebar-desktop-dark.png") });
        await page.emulateMediaFeatures([
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ]);
        await page.waitForSelector('html[data-theme="light"]', { timeout: 5_000 });
      }

      // Clean click -> invokes desktop_open_overview immediately.
      await page.click('[data-testid="sidebar-back-to-workspace-btn"]');
      const overviewCountAfterCleanClick = await page.evaluate(
        () =>
          (window as unknown as { __TAURI_CALLS__: Array<{ cmd: string }> }).__TAURI_CALLS__.filter(
            (c) => c.cmd === "desktop_open_overview",
          ).length,
      );
      expect(overviewCountAfterCleanClick).toBe(1);

      // Unsaved Global Settings edit -> clicking "返回工作空间" triggers dirty leave AlertDialog!
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]', { visible: true, timeout: 10_000 });
      await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="global-settings-modal"] button'));
        buttons.find((b) => b.textContent?.includes("消息渠道"))?.click();
      });
      await page.waitForSelector('[data-testid="feishu-app-id"]', { visible: true, timeout: 10_000 });
      await page.type('[data-testid="feishu-app-id"]', "cli_unsaved_guard");
      await page.waitForSelector('[data-testid="settings-dirty-indicator"]', { visible: true, timeout: 5_000 });

      await page.click('[data-testid="sidebar-back-to-workspace-btn"]');
      await page.waitForSelector('[data-testid="settings-dirty-leave-dialog"]', { visible: true, timeout: 5_000 });
      // Stay in Settings -> desktop_open_overview NOT called!
      await page.click('[data-testid="settings-dirty-stay-btn"]');
      await page.waitForSelector('[data-testid="settings-dirty-leave-dialog"]', { hidden: true, timeout: 5_000 });
      const countAfterSettingsStay = await page.evaluate(
        () =>
          (window as unknown as { __TAURI_CALLS__: Array<{ cmd: string }> }).__TAURI_CALLS__.filter(
            (c) => c.cmd === "desktop_open_overview",
          ).length,
      );
      expect(countAfterSettingsStay).toBe(1);

      // Retry leaving -> Discard & Close -> invokes desktop_open_overview!
      await page.click('[data-testid="sidebar-back-to-workspace-btn"]');
      await page.waitForSelector('[data-testid="settings-dirty-leave-dialog"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="settings-dirty-discard-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true, timeout: 5_000 });
      const countAfterSettingsDiscard = await page.evaluate(
        () =>
          (window as unknown as { __TAURI_CALLS__: Array<{ cmd: string }> }).__TAURI_CALLS__.filter(
            (c) => c.cmd === "desktop_open_overview",
          ).length,
      );
      expect(countAfterSettingsDiscard).toBe(2);

      // Unsaved Composer draft -> clicking "返回工作空间" triggers draft leave dialog & restores focus on cancel!
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="composer-input"]', { visible: true, timeout: 10_000 });
      await page.type('[data-testid="composer-input"]', "未发送的桌面草稿内容");
      await page.focus('[data-testid="sidebar-back-to-workspace-btn"]');
      await page.click('[data-testid="sidebar-back-to-workspace-btn"]');
      await page.waitForSelector('[data-testid="sidebar-leave-workspace-dialog"]', { visible: true, timeout: 5_000 });

      // Cancel -> draft preserved, desktop_open_overview NOT called, keyboard focus restored to button!
      await page.click('[data-testid="sidebar-leave-workspace-stay-btn"]');
      await page.waitForSelector('[data-testid="sidebar-leave-workspace-dialog"]', { hidden: true, timeout: 5_000 });
      const afterDraftStay = await page.evaluate(() => ({
        overviewCalls: (window as unknown as { __TAURI_CALLS__: Array<{ cmd: string }> }).__TAURI_CALLS__.filter(
          (c) => c.cmd === "desktop_open_overview",
        ).length,
        activeTestId: document.activeElement?.getAttribute("data-testid") ?? null,
        draftVal: (document.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement | null)?.value ?? "",
      }));
      expect(afterDraftStay.overviewCalls).toBe(2);
      expect(afterDraftStay.activeTestId).toBe("sidebar-back-to-workspace-btn");
      expect(afterDraftStay.draftVal).toBe("未发送的桌面草稿内容");

      // Confirm leaving -> invokes desktop_open_overview (never desktop_open_launcher)!
      await page.click('[data-testid="sidebar-back-to-workspace-btn"]');
      await page.waitForSelector('[data-testid="sidebar-leave-workspace-dialog"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="sidebar-leave-workspace-confirm-btn"]');
      const finalCalls = await page.evaluate(
        () => (window as unknown as { __TAURI_CALLS__: Array<{ cmd: string }> }).__TAURI_CALLS__.map((c) => c.cmd),
      );
      expect(finalCalls.filter((c) => c === "desktop_open_overview").length).toBe(3);
      expect(finalCalls).not.toContain("desktop_open_launcher");
      expect(finalCalls).not.toContain("desktop_set_badge_count");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
