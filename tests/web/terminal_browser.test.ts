import { describe, expect } from "bun:test";
import { createTask, createTaskWorktree, initProject } from "../../src/core/engine.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen v7 Browser E2E — Persistent Worktree Terminal (M5)", () => {
  runTest("opens lazy Terminal tab, runs a command, and preserves output across tab switches", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "TerminalBrowserDemo",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });
    const task = await createTask(repoRoot, { title: "Terminal persistence task" });
    await createTaskWorktree(repoRoot, task.id);

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      hubMode: false,
      writeDiscovery: false,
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
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);

      // Open right panel via Diff toggle, wait for the slide-open panel to expose the tab, then switch to Terminal tab
      await page.waitForSelector("#mgs-right-panel-toggle");
      await page.click("#mgs-right-panel-toggle");
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("mgs-right-panel");
          const tab = document.querySelector<HTMLElement>('[data-testid="right-tab-terminal"]');
          if (!panel || !tab) return false;
          const panelRect = panel.getBoundingClientRect();
          const tabRect = tab.getBoundingClientRect();
          return panelRect.width > 200 && tabRect.width > 0 && tabRect.right <= window.innerWidth;
        },
        { timeout: 10_000 },
      );
      await page.click('[data-testid="right-tab-terminal"]');

      // Wait for lazy TerminalTab + xterm + WebSocket connection ("运行中")
      await page.waitForSelector('[data-testid="terminal-tab-pane"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="terminal-status-badge"]')?.textContent?.includes("运行中"),
        { timeout: 10_000 },
      );

      // Focus xterm and type a command
      await page.click('[data-testid="terminal-xterm-host"]');
      await page.keyboard.type("echo MGS_E2E_PERSIST_99", { delay: 10 });
      await page.keyboard.press("Enter");

      // Wait for output to appear in xterm rows
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="terminal-xterm-host"]');
          return Boolean(el?.textContent?.includes("MGS_E2E_PERSIST_99"));
        },
        { timeout: 10_000 },
      );

      // Switch away to Diff tab and back to Terminal tab
      await page.click('[data-testid="right-tab-diff"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="terminal-tab-pane"]'));
      await page.click('[data-testid="right-tab-terminal"]');

      // Verify replayed output persists in the re-attached xterm instance
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="terminal-xterm-host"]');
          return Boolean(el?.textContent?.includes("MGS_E2E_PERSIST_99"));
        },
        { timeout: 10_000 },
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
