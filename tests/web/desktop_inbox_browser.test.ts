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
});
