import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, initProject, writeTaskPlanMarkdown } from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { runTest, browserEnv, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen Browser E2E — Unified MobileShell (4318)", () => {
  runTest("loads MobileShell below 768px, shows Inbox & projects, opens Plan/Diff/Checks bottom sheets, composes tasks, and switches to DesktopShell", async () => {
    if (!browserEnv) throw new Error("Chromium browser required");
    const root = makeTempGitRepo();
    await initProject(root, { name: "AlphaRepo" });
    const project = registerHubProject(root).project;
    const task = await createTask(root, { title: "移动工作台联调验证" });
    const wt = await createTaskWorktree(root, task.id);
    await appendTaskMessage(root, task.id, { role: "user", text: "请检查当前代码并输出方案" });
    await appendTaskMessage(root, task.id, { role: "assistant", text: "已完成分析，详情见计划文档与代码变更。" });
    writeTaskPlanMarkdown(root, task.id, "# 实施计划\n\n- 步骤一：统一主控入口\n- 步骤二：补齐移动端体验\n");
    fs.writeFileSync(path.join(wt.path!, "demo.ts"), "export const mobileUnified = true;\n", "utf8");

    const hub = await startMangosteenServer({
      root,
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
      await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      // 1. Open home on 390px viewport -> automatically mounts MobileShell Overview
      await page.goto(hub.url, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="mobile-overview"]', { timeout: 10_000 });
      await page.waitForFunction(() => document.body.innerText.includes("AlphaRepo"));

      // No horizontal overflow on mobile home
      const homeOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(homeOverflow).toBeLessThanOrEqual(1);

      // 2. Navigate to project task list -> filter -> enter task
      await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-projects"] button'));
        btns.find((b) => b.textContent?.includes("AlphaRepo"))?.click();
      });
      await page.waitForSelector('[data-testid="mobile-project-tasks"]', { timeout: 10_000 });
      await page.waitForFunction(() => document.body.innerText.includes("移动工作台联调验证"));

      await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-project-tasks"] button.mobile-row'));
        btns.find((b) => b.textContent?.includes("移动工作台联调验证"))?.click();
      });
      await page.waitForSelector('[data-testid="mobile-task-view"]', { timeout: 10_000 });
      await page.waitForSelector("#mgs-composer-input", { timeout: 10_000 });
      await page.waitForFunction(() => document.body.innerText.includes("已完成分析"));

      // 3. Open Artifact Bottom Sheet -> verify Diff, Plan, Checks tabs
      await page.click('[data-testid="mobile-artifact-trigger"]');
      await page.waitForSelector('[data-testid="mobile-artifact-sheet"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="mobile-diff-comparison"]', { timeout: 10_000 });
      expect(await page.$eval('[data-testid="mobile-diff-files"]', (el) => el.textContent ?? "")).toContain("demo.ts");

      // Switch to Plan tab inside sheet
      await page.evaluate(() => {
        const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-artifact-sheet"] [role="tab"]'));
        tabs.find((t) => t.textContent?.includes("计划"))?.click();
      });
      await page.waitForSelector('[data-testid="mobile-plan-view"]', { timeout: 10_000 });
      expect(await page.$eval('[data-testid="mobile-plan-view"]', (el) => el.textContent ?? "")).toContain("实施计划");

      // Switch to Checks tab inside sheet
      await page.evaluate(() => {
        const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-artifact-sheet"] [role="tab"]'));
        tabs.find((t) => t.textContent?.includes("检查"))?.click();
      });
      await page.waitForSelector('[data-testid="mobile-checks-view"]', { timeout: 10_000 });
      await page.click('[aria-label="关闭面板"]');
      await page.waitForSelector('[data-testid="mobile-artifact-sheet"]', { hidden: true });

      // 4. Open New Task Compose view from home FAB
      await page.click('[aria-label="返回"]');
      await page.waitForSelector('[data-testid="mobile-project-tasks"]', { timeout: 10_000 });
      await page.click('[aria-label="返回收件箱"]');
      await page.waitForSelector('[data-testid="mobile-overview"]', { timeout: 10_000 });
      await page.click('[data-testid="mobile-fab-new-task"]');
      await page.waitForSelector('[data-testid="mobile-compose-view"]', { timeout: 10_000 });
      await page.waitForSelector("#mgs-composer-input", { timeout: 10_000 });

      // 5. Switch manually to DesktopShell even at 390px -> mounts #mgs-main-content
      await page.click('[aria-label="返回"]');
      await page.waitForSelector('[data-testid="mobile-overview"]', { timeout: 10_000 });
      await page.click('[aria-label="更多选项"]');
      await page.waitForFunction(() => document.body.innerText.includes("桌面版"));
      await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="界面视图"] button'));
        btns.find((b) => b.textContent?.includes("桌面版"))?.click();
      });
      await page.waitForSelector("#mgs-main-content", { timeout: 10_000 });

      // 6. Direct deep link on mobile viewport after resetting preference to auto
      await page.evaluate(() => window.localStorage.setItem("mgs.shellPreference.v1", "auto"));
      await page.goto(
        `${hub.url}/?project=${encodeURIComponent(project.id)}&task=${encodeURIComponent(task.id)}`,
        { waitUntil: "domcontentloaded" },
      );
      await page.waitForSelector('[data-testid="mobile-task-view"]', { timeout: 10_000 });
      expect(await page.$eval('[data-testid="mobile-task-view"]', (el) => el.textContent ?? "")).toContain(
        "移动工作台联调验证",
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
