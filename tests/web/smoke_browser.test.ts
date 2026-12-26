import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, initProject } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen v7 Browser Smoke", () => {
  runTest("bundles web assets and renders workspace shell, conversation, and right Diff panel without errors", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "SmokeDemo",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "UI Smoke Verification" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    fs.writeFileSync(path.join(wt.path!, "hello.ts"), "export const greeting = 'smoke-v7';\n", "utf8");
    await appendTaskMessage(repoRoot, task.id, { role: "user", text: "验证前端打包与三栏渲染" });
    const longPath = `src/${"module".repeat(32)}.ts`;
    await appendTaskMessage(repoRoot, task.id, {
      role: "assistant",
      text: [
        "Smoke 响应内容已就绪。",
        "#### 验证结果",
        `检查Agent输出的路径 \`${longPath}\``,
        "```ts\nconst ready = true;\n```",
      ].join("\n\n"),
    });

    const executor = new HubExecutor({ initialHarnesses: [] });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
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
    const consoleErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="mgs-sidebar"]');
      await page.waitForSelector('[data-testid="mgs-center-stage"]');
      await page.waitForSelector('[data-testid="composer-input"]');

      // Select seeded task and confirm message feed renders.
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Smoke 响应内容已就绪"),
        { timeout: 10_000 },
      );

      // Prose has its own measure. Code can use the rest of the conversation pane.
      const layout = await page.$eval('[data-testid="message-feed"] .console-msg-rich', (root) => {
        const [intro, heading, paragraph, code] = Array.from(root.children, (el) => el.getBoundingClientRect());
        return {
          before: heading.top - intro.bottom,
          after: paragraph.top - heading.bottom,
          proseWidth: paragraph.width,
          codeWidth: code.width,
        };
      });
      expect(layout.before).toBeGreaterThan(layout.after);
      expect(layout.proseWidth).toBeLessThan(layout.codeWidth);

      // Expand right panel and confirm Diff view renders worktree change.
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("mgs-right-panel");
          return Boolean(panel && !panel.hasAttribute("inert") && panel.getBoundingClientRect().width > 200);
        },
        { timeout: 5_000 },
      );
      await page.waitForFunction(
        () => (document.getElementById("mgs-right-panel")?.textContent ?? "").includes("hello.ts"),
        { timeout: 10_000 },
      );

      const pathElement = '[data-testid="message-feed"] p > code';
      expect(await page.$eval(pathElement, (el) => el.textContent)).toBe(longPath);
      expect(await page.$eval(pathElement, (el) => el.parentElement!.scrollWidth <= el.parentElement!.clientWidth)).toBe(true);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
