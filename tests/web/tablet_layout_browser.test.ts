import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import {
  appendTaskMessage,
  createTask,
  createTaskWorktree,
  initProject,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { mockCodexHarness } from "../mock_harness.ts";
import { createBrowserTestHarness, waitForPanelWidth } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen Phase 3 Browser E2E — Tablet Medium Tier & Full-Canvas Settings", () => {
  runTest("portrait tablet (768x1024): 56px icon rail, slide-over drawer, overlay inspector, CenterStage >= 540px, and touch-visible markdown controls", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "TabletRepo",
      automation: { autoCheck: false, autoHeal: false },
    });
    registerHubProject(repoRoot);

    const task = await createTask(repoRoot, { title: "平板中档布局验证任务" });
    await createTaskWorktree(repoRoot, task.id);
    const worktreePath = path.join(process.env.MANGOSTEEN_HUB_DIR!, "worktrees");
    // Create a real worktree diff + markdown message with codeblock & table to verify overlay inspector & .touch-visible.
    const wtDirs = fs.existsSync(worktreePath) ? fs.readdirSync(worktreePath, { recursive: true }) : [];
    void wtDirs;
    await appendTaskMessage(repoRoot, task.id, {
      role: "assistant",
      text: [
        "已完成平板端适配，示例代码与汇总如下：",
        "",
        "```ts",
        "export const tabletTier = 'medium';",
        "```",
        "",
        "| Viewport | Tier |",
        "| --- | --- |",
        "| 768x1024 | medium-portrait |",
        "| 1024x768 | medium-landscape |",
      ].join("\n"),
    });
    // Mark a second task as needing attention so the Inbox rail badge renders with count >= 1.
    const attentionTask = await createTask(repoRoot, { title: "待处理提醒任务" });
    await updateTaskMeta(repoRoot, attentionTask.id, { attentionReason: "等待确认" });

    const executor = new HubExecutor({ initialHarnesses: [mockCodexHarness()] });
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
      await page.setViewport({ width: 768, height: 1024 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(`${server.url}/?task=${encodeURIComponent(task.id)}`, { waitUntil: "networkidle0" });

      // 1. Medium portrait shell tier + 56px vertical Icon Rail.
      await page.waitForSelector('[data-testid="tablet-icon-rail"]', { visible: true, timeout: 10_000 });
      const shellMeta = await page.evaluate(() => {
        const root = document.querySelector("[data-shell-tier][data-tablet-layout]");
        const rail = document.querySelector('[data-testid="tablet-icon-rail"]');
        const stage = document.querySelector('[data-testid="mgs-center-stage"]');
        const sidebar = document.getElementById("mgs-sidebar");
        return {
          tier: root?.getAttribute("data-shell-tier"),
          layout: root?.getAttribute("data-tablet-layout"),
          railWidth: rail ? Math.round(rail.getBoundingClientRect().width) : 0,
          stageWidth: stage ? Math.round(stage.getBoundingClientRect().width) : 0,
          sidebarOpen: sidebar?.dataset.open,
        };
      });
      expect(shellMeta.tier).toBe("medium");
      expect(shellMeta.layout).toBe("portrait");
      expect(shellMeta.railWidth).toBe(56);
      expect(shellMeta.sidebarOpen).toBe("false");
      expect(shellMeta.stageWidth).toBeGreaterThanOrEqual(540);

      // Rail exposes Inbox w/ pending badge, New Task, Search, Projects Drawer, Theme, Settings.
      await page.waitForSelector('[data-testid="tablet-rail-inbox-badge"]', { visible: true, timeout: 5_000 });
      const railButtons = await page.evaluate(() => ({
        inbox: Boolean(document.querySelector('[data-testid="tablet-rail-inbox-btn"]')),
        badge: document.querySelector('[data-testid="tablet-rail-inbox-badge"]')?.textContent?.trim(),
        newTask: Boolean(document.querySelector('[data-testid="tablet-rail-new-task-btn"]')),
        search: Boolean(document.querySelector('[data-testid="tablet-rail-search-btn"]')),
        projects: Boolean(document.querySelector('[data-testid="tablet-rail-projects-btn"]')),
        theme: Boolean(document.querySelector('[data-testid="tablet-rail-theme-btn"]')),
        settings: Boolean(document.querySelector('[data-testid="tablet-rail-settings-btn"]')),
      }));
      expect(railButtons.inbox).toBe(true);
      expect(Number(railButtons.badge)).toBeGreaterThanOrEqual(1);
      expect(railButtons.newTask).toBe(true);
      expect(railButtons.search).toBe(true);
      expect(railButtons.projects).toBe(true);
      expect(railButtons.theme).toBe(true);
      expect(railButtons.settings).toBe(true);

      // Verify .touch-visible is attached to markdown codeblock copy and table copy buttons.
      await page.waitForSelector('[data-testid="markdown-codeblock"]', { visible: true, timeout: 5_000 });
      const touchVisibleAudit = await page.evaluate(() => {
        const codeCopy = document.querySelector('[data-testid="markdown-codeblock"] button[aria-label="复制代码"]');
        const tableCopy = document.querySelector('button[aria-label="复制表格"]');
        return {
          codeCopyHasTouchVisible: Boolean(codeCopy?.classList.contains("touch-visible")),
          tableCopyHasTouchVisible: Boolean(tableCopy?.classList.contains("touch-visible")),
        };
      });
      expect(touchVisibleAudit.codeCopyHasTouchVisible).toBe(true);
      expect(touchVisibleAudit.tableCopyHasTouchVisible).toBe(true);

      // 2. Open slide-over Projects Navigation Drawer (300px) -> shows projects & tasks without crushing CenterStage.
      await page.click('[data-testid="tablet-rail-projects-btn"]');
      await page.waitForSelector('[data-testid="tablet-sidebar-backdrop"]', { visible: true, timeout: 5_000 });
      await waitForPanelWidth(page, "mgs-sidebar", 300);
      const drawerState = await page.evaluate((tid) => {
        const sidebar = document.getElementById("mgs-sidebar")!;
        const stage = document.querySelector('[data-testid="mgs-center-stage"]')!;
        const style = getComputedStyle(sidebar);
        return {
          position: style.position,
          zIndex: Number(style.zIndex),
          drawerWidth: Math.round(sidebar.getBoundingClientRect().width),
          stageWidth: Math.round(stage.getBoundingClientRect().width),
          hasProjectText: (sidebar.textContent ?? "").includes("TabletRepo"),
          hasTaskRow: Boolean(sidebar.querySelector(`[data-testid="sidebar-task-${tid}"]`)),
        };
      }, task.id);
      expect(drawerState.position).toBe("absolute");
      expect(drawerState.zIndex).toBe(40);
      expect(drawerState.drawerWidth).toBe(300);
      expect(drawerState.stageWidth).toBeGreaterThanOrEqual(540);
      expect(drawerState.hasProjectText).toBe(true);
      expect(drawerState.hasTaskRow).toBe(true);

      // Escape dismisses the slide-over drawer cleanly.
      await page.keyboard.press("Escape");
      await waitForPanelWidth(page, "mgs-sidebar", 0);
      expect(await page.$('[data-testid="tablet-sidebar-backdrop"]')).toBeNull();

      // 3. Open Right Overlay Inspector -> overlay sheet (min(560px, 82dvw)), backdrop scrim, CenterStage >= 540px.
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForSelector('[data-testid="tablet-inspector-backdrop"]', { visible: true, timeout: 5_000 });
      await waitForPanelWidth(page, "mgs-right-panel", 560);
      const overlayState = await page.evaluate(() => {
        const panel = document.getElementById("mgs-right-panel")!;
        const stage = document.querySelector('[data-testid="mgs-center-stage"]')!;
        const style = getComputedStyle(panel);
        return {
          position: style.position,
          zIndex: Number(style.zIndex),
          panelWidth: Math.round(panel.getBoundingClientRect().width),
          stageWidth: Math.round(stage.getBoundingClientRect().width),
          backdropVisible: Boolean(document.querySelector('[data-testid="tablet-inspector-backdrop"]')),
        };
      });
      expect(overlayState.position).toBe("absolute");
      expect(overlayState.zIndex).toBe(40);
      expect(overlayState.panelWidth).toBe(560);
      expect(overlayState.stageWidth).toBeGreaterThanOrEqual(540);
      expect(overlayState.backdropVisible).toBe(true);

      // Clicking the backdrop scrim closes the Overlay Inspector cleanly.
      const backdropBox = await page.$eval('[data-testid="tablet-inspector-backdrop"]', (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left + 20, y: r.top + 120 };
      });
      await page.mouse.click(backdropBox.x, backdropBox.y);
      await waitForPanelWidth(page, "mgs-right-panel", 0);
      expect(await page.$('[data-testid="tablet-inspector-backdrop"]')).toBeNull();

      // 4. Portrait tablet Settings via Icon Rail restores focus to the rail Settings button on close.
      await page.focus('[data-testid="tablet-rail-settings-btn"]');
      await page.click('[data-testid="tablet-rail-settings-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]', { visible: true, timeout: 5_000 });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true, timeout: 5_000 });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "tablet-rail-settings-btn",
        { timeout: 3_000 },
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);

  runTest("landscape tablet (1024x768): 260px sidebar auto-collapses when Overlay Inspector opens and keeps CenterStage >= 540px", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "LandscapeRepo",
      automation: { autoCheck: false, autoHeal: false },
    });
    registerHubProject(repoRoot);
    const task = await createTask(repoRoot, { title: "横屏平板自动折叠测试" });
    await createTaskWorktree(repoRoot, task.id);

    const executor = new HubExecutor({ initialHarnesses: [mockCodexHarness()] });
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
      await page.setViewport({ width: 1024, height: 768 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(`${server.url}/?task=${encodeURIComponent(task.id)}`, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="mgs-sidebar"]', { visible: true, timeout: 10_000 });
      await waitForPanelWidth(page, "mgs-sidebar", 260);

      // 1. Landscape tablet renders collapsible 260px sidebar (no portrait icon rail) & CenterStage >= 540px.
      const initial = await page.evaluate(() => {
        const root = document.querySelector("[data-shell-tier][data-tablet-layout]");
        const sidebar = document.getElementById("mgs-sidebar")!;
        const stage = document.querySelector('[data-testid="mgs-center-stage"]')!;
        return {
          tier: root?.getAttribute("data-shell-tier"),
          layout: root?.getAttribute("data-tablet-layout"),
          hasRail: Boolean(document.querySelector('[data-testid="tablet-icon-rail"]')),
          sidebarWidth: Math.round(sidebar.getBoundingClientRect().width),
          stageWidth: Math.round(stage.getBoundingClientRect().width),
        };
      });
      expect(initial.tier).toBe("medium");
      expect(initial.layout).toBe("landscape");
      expect(initial.hasRail).toBe(false);
      expect(initial.sidebarWidth).toBe(260);
      expect(initial.stageWidth).toBeGreaterThanOrEqual(540);

      // 2. Opening Right Inspector auto-collapses the sidebar, renders overlay scrim, and keeps CenterStage >= 540px.
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForSelector('[data-testid="tablet-inspector-backdrop"]', { visible: true, timeout: 5_000 });
      await waitForPanelWidth(page, "mgs-sidebar", 0);
      await waitForPanelWidth(page, "mgs-right-panel", 560);

      const withInspector = await page.evaluate(() => {
        const sidebar = document.getElementById("mgs-sidebar")!;
        const panel = document.getElementById("mgs-right-panel")!;
        const stage = document.querySelector('[data-testid="mgs-center-stage"]')!;
        return {
          sidebarOpen: sidebar.dataset.open,
          sidebarWidth: Math.round(sidebar.getBoundingClientRect().width),
          panelPosition: getComputedStyle(panel).position,
          panelWidth: Math.round(panel.getBoundingClientRect().width),
          stageWidth: Math.round(stage.getBoundingClientRect().width),
          hasBackdrop: Boolean(document.querySelector('[data-testid="tablet-inspector-backdrop"]')),
        };
      });
      expect(withInspector.sidebarOpen).toBe("false");
      expect(withInspector.sidebarWidth).toBe(0);
      expect(withInspector.panelPosition).toBe("absolute");
      expect(withInspector.panelWidth).toBe(560);
      expect(withInspector.stageWidth).toBeGreaterThanOrEqual(540);
      expect(withInspector.hasBackdrop).toBe(true);

      // Clicking scrim closes overlay inspector.
      const scrimPoint = await page.$eval('[data-testid="tablet-inspector-backdrop"]', (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left + 24, y: r.top + 120 };
      });
      await page.mouse.click(scrimPoint.x, scrimPoint.y);
      await waitForPanelWidth(page, "mgs-right-panel", 0);
      expect(await page.$('[data-testid="tablet-inspector-backdrop"]')).toBeNull();

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);

  runTest("full-canvas settings view: wide layout, dirty-state leave confirmation (anyDirty & feishuDirty), and focus restoration", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "SettingsRepo",
      automation: { autoCheck: false, autoHeal: false },
    });
    registerHubProject(repoRoot);

    const executor = new HubExecutor({ initialHarnesses: [mockCodexHarness()] });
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
      await page.waitForSelector('[data-testid="sidebar-settings-btn"]', { visible: true, timeout: 10_000 });

      // 1. Open Global Settings from sidebar button -> verify wide full-canvas dimensions (> 900px, not cramped 672px).
      await page.focus('[data-testid="sidebar-settings-btn"]');
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]', { visible: true, timeout: 5_000 });

      const modalMetrics = await page.evaluate(() => {
        const modal = document.querySelector('[data-testid="global-settings-modal"]')!;
        const nav = modal.querySelector('[data-testid="settings-sidebar-nav"]')!;
        const rect = modal.getBoundingClientRect();
        return {
          layout: modal.getAttribute("data-layout"),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          navTabs: Array.from(nav.querySelectorAll('[data-testid^="settings-nav-"]')).map((el) =>
            el.getAttribute("data-testid"),
          ),
        };
      });
      expect(modalMetrics.layout).toBe("full-canvas");
      expect(modalMetrics.width).toBeGreaterThanOrEqual(1000);
      expect(modalMetrics.height).toBeGreaterThanOrEqual(700);
      expect(modalMetrics.navTabs).toEqual([
        "settings-nav-general",
        "settings-nav-nodes",
        "settings-nav-channels",
        "settings-nav-cli",
        "settings-nav-mcp",
        "settings-nav-workspace",
      ]);

      // 2. Make an unsaved edit (anyDirty) -> Escape triggers dirty-state leave confirmation.
      await page.click('[data-testid="global-terminal-allow-remote"]');
      await page.waitForSelector('[data-testid="settings-dirty-indicator"]', { visible: true, timeout: 3_000 });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="settings-dirty-leave-dialog"]', { visible: true, timeout: 5_000 });

      // Stay in Settings -> modal stays open and unsaved edit remains intact.
      await page.click('[data-testid="settings-dirty-stay-btn"]');
      await page.waitForSelector('[data-testid="settings-dirty-leave-dialog"]', { hidden: true, timeout: 5_000 });
      expect(await page.$('[data-testid="global-settings-modal"]')).not.toBeNull();
      expect(await page.$('[data-testid="settings-dirty-indicator"]')).not.toBeNull();

      // Discard & close -> modal closes, edits reset, and focus returns to invoking button.
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="settings-dirty-leave-dialog"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="settings-dirty-discard-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true, timeout: 5_000 });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "sidebar-settings-btn",
        { timeout: 3_000 },
      );

      // 3. Reopen and verify feishuDirty also triggers leave confirmation!
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="settings-nav-channels"]');
      await page.waitForSelector('[data-testid="feishu-app-id"]', { visible: true, timeout: 5_000 });
      await page.type('[data-testid="feishu-app-id"]', "cli_unsaved_feishu");
      await page.waitForSelector('[data-testid="settings-dirty-indicator"]', { visible: true, timeout: 3_000 });

      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="settings-dirty-leave-dialog"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="settings-dirty-discard-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true, timeout: 5_000 });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "sidebar-settings-btn",
        { timeout: 3_000 },
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
