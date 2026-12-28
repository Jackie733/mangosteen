import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, getTaskDiff, initProject } from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { runTest, browserEnv, handles, makeTempGitRepo } = createBrowserTestHarness();
const capture = process.env.MANGOSTEEN_CAPTURE_UI === "1";

describe("Mangosteen Browser E2E — Desktop Linear Floating Canvas & Global Inbox", () => {
  runTest("displays floating canvas, sidebar Inbox badge, filters tasks across projects, and jumps directly to selected task", async () => {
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

      // Floating canvas class and rounded border active on desktop
      const canvasStyle = await page.evaluate(() => {
        const ws = document.querySelector<HTMLElement>(".mangosteen-workspace-desktop");
        if (!ws) return null;
        const cs = getComputedStyle(ws);
        return {
          radius: parseFloat(cs.borderTopLeftRadius),
          marginRight: parseFloat(cs.marginRight),
        };
      });
      expect(canvasStyle).not.toBeNull();
      expect(canvasStyle!.radius).toBeGreaterThanOrEqual(10);
      expect(canvasStyle!.marginRight).toBeGreaterThanOrEqual(6);

      // Open Global Inbox from sidebar
      await page.click('[data-testid="sidebar-inbox-btn"]');
      await page.waitForSelector('[data-testid="desktop-inbox-view"]', { timeout: 10_000 });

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
});
