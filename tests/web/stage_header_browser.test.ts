import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import {
  createTask,
  createTaskWorktree,
  initProject,
  recordTaskDelivery,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { mockCodexHarness } from "../mock_harness.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Phase 2 Track 2 — 48px Quiet Header, TaskControlPopover, Conditional Bar & BlankTaskCanvas", () => {
  runTest("renders BlankTaskCanvas branch pill & up to 3 repo SKILL.md capsules that insert and focus Composer", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "StageCanvasDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    // Create 4 repo SKILL.md definitions; BlankTaskCanvas must cap display to 3 capsules.
    for (const [name, desc] of [
      ["alpha-check", "验证核心逻辑"],
      ["beta-ui", "按规范构建界面"],
      ["gamma-doc", "同步更新文档"],
      ["delta-extra", "第四个技能应被折叠"],
    ] as const) {
      const dir = path.join(repoRoot, ".agents", "skills", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n`,
        "utf8",
      );
    }

    const executor = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
    });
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
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]', { visible: true, timeout: 10_000 });
      await page.waitForSelector('[data-testid="blank-canvas-branch-pill"]', { visible: true, timeout: 10_000 });
      await page.waitForSelector('[data-testid="blank-canvas-skills"]', { visible: true, timeout: 10_000 });

      const branchPillText = await page.$eval(
        '[data-testid="blank-canvas-branch-pill"]',
        (el) => el.textContent ?? "",
      );
      expect(branchPillText).toContain("main");
      expect(branchPillText).toContain("Worktree");

      const capsuleCount = await page.$$eval('[data-testid^="blank-skill-capsule-"]', (els) => els.length);
      expect(capsuleCount).toBe(3);

      // Click first repo skill capsule -> inserts `/alpha-check ` into Composer and focuses textarea.
      await page.click('[data-testid="blank-skill-capsule-alpha-check"]');
      await page.waitForFunction(
        () => {
          const input = document.getElementById("mgs-composer-input") as HTMLTextAreaElement | null;
          return Boolean(input && input.value === "/alpha-check " && document.activeElement === input);
        },
        { timeout: 5_000 },
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("de-stacks TaskDeliveryBar into 48px Quiet Header + TaskControlPopover and exposes push-failed bar mutually exclusively", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "StageHeaderDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    // Task 1: dirty worktree ready to deliver (no stacked bar above MessageFeed)
    const readyTask = await createTask(repoRoot, { title: "Ready Task" });
    const wt = await createTaskWorktree(repoRoot, readyTask.id);
    fs.writeFileSync(path.join(wt.path!, "hello.ts"), "export const greeting = 'popover-merge';\n", "utf8");

    // Task 2: local merge succeeded but remote push failed + also has attentionReason -> ONLY push-failed bar renders!
    const pushFailedTask = await createTask(repoRoot, { title: "Push Failed Task" });
    await recordTaskDelivery(repoRoot, pushFailedTask.id, {
      mode: "local_merge",
      deliveredAt: Date.now(),
      targetBranch: "main",
      commitHash: "abcdef1234567890",
      shortHash: "abcdef12",
      pushedToRemote: false,
      pushRemote: "origin",
      pushError: "remote rejected non-fast-forward",
    }, { closeTask: false, clearWorktree: false });
    await updateTaskMeta(repoRoot, pushFailedTask.id, { attentionReason: "次级告警不应同时堆叠" });

    const executor = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
    });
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
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      // 1. Open Ready Task: 48px header, zero stacked TaskDeliveryBar, controls live in TaskControlPopover.
      await page.goto(`${server.url}/?task=${encodeURIComponent(readyTask.id)}`, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="stage-header"]', { visible: true, timeout: 10_000 });
      await page.waitForSelector('[data-testid="header-delivery-trigger"]', { visible: true, timeout: 10_000 });

      const headerHeight = await page.$eval('[data-testid="stage-header"]', (el) => el.getBoundingClientRect().height);
      expect(headerHeight).toBeCloseTo(48, 1);
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();

      // Overflow menu exposes Handoff without cluttering the quiet header.
      await page.click('[data-testid="header-overflow-menu-btn"]');
      await page.waitForSelector('[data-testid="header-handoff-btn"]', { visible: true, timeout: 5_000 });
      await page.keyboard.press("Escape");

      // Open TaskControlPopover and complete local merge; focus restores to receiptRef in Header.
      await page.click('[data-testid="header-delivery-trigger"]');
      await page.waitForSelector('[data-testid="task-control-popover"]', { visible: true, timeout: 5_000 });
      await page.waitForSelector('[data-testid="delivery-bar-merge-btn"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="deliver-confirm-btn"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="deliver-confirm-btn"]');

      await page.waitForSelector('[data-testid="delivery-bar-receipt"][data-delivery-kind="delivered_local"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "delivery-bar-receipt",
        { timeout: 5_000 },
      );

      // 2. Open Push Failed Task: exposed push-failed bar renders OUTSIDE popover with retry CTA,
      // and mutually excludes TaskRecoveryBanner (strictly max 1 conditional bar).
      await page.goto(`${server.url}/?task=${encodeURIComponent(pushFailedTask.id)}`, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="task-delivery-bar"][data-push-failed="true"]', {
        visible: true,
        timeout: 10_000,
      });
      await page.waitForSelector('[data-testid="delivery-receipt-push-failed"]', { visible: true, timeout: 5_000 });
      const pushBtnText = await page.$eval('[data-testid="delivery-bar-push-btn"]', (el) => el.textContent ?? "");
      expect(pushBtnText).toContain("重试推送");
      expect(await page.$('[data-testid="task-recovery-banner"]')).toBeNull();

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 40_000);

  runTest("renders unified 40px AppTopBar with fixed logo & sidebar toggle across collapse, Settings, and Tauri frameless mode", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "FramelessChromeDemo",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "Frameless Chrome Check" });

    const executor = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
    });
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
    try {
      // 1. Web mode: full-width 40px AppTopBar above intact 4-corner bordered paper card
      const webPage: Page = await browser.newPage();
      await webPage.setViewport({ width: 1440, height: 900 });
      webPage.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await webPage.goto(`${server.url}/?task=${encodeURIComponent(task.id)}`, { waitUntil: "networkidle0" });
      await webPage.waitForSelector('[data-testid="app-topbar"]', { visible: true, timeout: 10_000 });
      await webPage.waitForSelector(".mangosteen-workspace-desktop", { visible: true, timeout: 10_000 });

      const webCard = await webPage.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="app-topbar"]')!;
        const ws = document.querySelector<HTMLElement>(".mangosteen-workspace-desktop")!;
        const toggle = document.querySelector<HTMLElement>('[data-testid="sidebar-collapse-btn"]')!;
        const barRect = bar.getBoundingClientRect();
        const wsRect = ws.getBoundingClientRect();
        const toggleRect = toggle.getBoundingClientRect();
        const cs = getComputedStyle(ws);
        return {
          barHeight: Math.round(barRect.height),
          barWidth: Math.round(barRect.width),
          barAboveCard: barRect.bottom <= wsRect.top + 0.5,
          borderTopLeftRadius: cs.borderTopLeftRadius,
          borderTopRightRadius: cs.borderTopRightRadius,
          borderBottomLeftRadius: cs.borderBottomLeftRadius,
          borderBottomRightRadius: cs.borderBottomRightRadius,
          borderTopWidth: cs.borderTopWidth,
          borderRightWidth: cs.borderRightWidth,
          borderBottomWidth: cs.borderBottomWidth,
          borderLeftWidth: cs.borderLeftWidth,
          marginTop: parseFloat(cs.marginTop),
          marginLeft: parseFloat(cs.marginLeft),
          marginRight: parseFloat(cs.marginRight),
          marginBottom: parseFloat(cs.marginBottom),
          windowControlsCount: document.querySelectorAll('[data-testid="desktop-window-controls"]').length,
          toggleRect: { x: toggleRect.x, y: toggleRect.y },
        };
      });
      expect(webCard.barHeight).toBe(40);
      expect(webCard.barWidth).toBe(1440);
      expect(webCard.barAboveCard).toBe(true);
      expect(webCard.borderTopLeftRadius).toBe("12px");
      expect(webCard.borderTopRightRadius).toBe("12px");
      expect(webCard.borderBottomLeftRadius).toBe("12px");
      expect(webCard.borderBottomRightRadius).toBe("12px");
      expect(webCard.borderTopWidth).toBe("1px");
      expect(webCard.borderRightWidth).toBe("1px");
      expect(webCard.borderBottomWidth).toBe("1px");
      expect(webCard.borderLeftWidth).toBe("1px");
      expect(webCard.marginTop).toBe(0);
      expect(webCard.marginLeft).toBe(0);
      expect(webCard.marginRight).toBe(8);
      expect(webCard.marginBottom).toBe(8);
      expect(webCard.windowControlsCount).toBe(0);

      // Collapse sidebar: toggle button keeps identical (x, y) coordinates and paper card gets symmetrical 8px margins
      await webPage.click('[data-testid="sidebar-collapse-btn"]');
      await webPage.waitForSelector('[data-testid="sidebar-expand-btn"]', { visible: true, timeout: 5_000 });
      await webPage.waitForFunction(
        () => {
          const sidebar = document.getElementById("mgs-sidebar");
          const ws = document.querySelector<HTMLElement>(".mangosteen-workspace-desktop");
          return Boolean(
            sidebar &&
              ws &&
              sidebar.getBoundingClientRect().width === 0 &&
              parseFloat(getComputedStyle(ws).marginLeft) === 8,
          );
        },
        { timeout: 5_000 },
      );

      const collapsedMetrics = await webPage.evaluate(() => {
        const toggle = document.querySelector<HTMLElement>('[data-testid="sidebar-expand-btn"]')!;
        const ws = document.querySelector<HTMLElement>(".mangosteen-workspace-desktop")!;
        const r = toggle.getBoundingClientRect();
        const cs = getComputedStyle(ws);
        return {
          toggleRect: { x: r.x, y: r.y },
          marginLeft: parseFloat(cs.marginLeft),
          marginRight: parseFloat(cs.marginRight),
          marginBottom: parseFloat(cs.marginBottom),
        };
      });
      expect(Math.abs(collapsedMetrics.toggleRect.x - webCard.toggleRect.x)).toBeLessThan(1);
      expect(Math.abs(collapsedMetrics.toggleRect.y - webCard.toggleRect.y)).toBeLessThan(1);
      expect(collapsedMetrics.marginLeft).toBe(8);
      expect(collapsedMetrics.marginRight).toBe(8);
      expect(collapsedMetrics.marginBottom).toBe(8);

      // Re-expand sidebar and open In-Canvas Global Settings: sidebar toggle stays visible, clickable, and pinned
      await webPage.click('[data-testid="sidebar-expand-btn"]');
      await webPage.waitForSelector('[data-testid="sidebar-collapse-btn"]', { visible: true, timeout: 5_000 });
      await webPage.waitForFunction(
        () => (document.getElementById("mgs-sidebar")?.getBoundingClientRect().width ?? 0) >= 220,
        { timeout: 5_000 },
      );

      await webPage.click('[data-testid="sidebar-settings-btn"]');
      await webPage.waitForSelector('[data-testid="global-settings-modal"]', { visible: true, timeout: 5_000 });

      // Collapse sidebar directly while In-Canvas Global Settings is open
      const settingsToggleBefore = await webPage.$eval('[data-testid="sidebar-collapse-btn"]', (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y };
      });
      expect(Math.abs(settingsToggleBefore.x - webCard.toggleRect.x)).toBeLessThan(1);
      expect(Math.abs(settingsToggleBefore.y - webCard.toggleRect.y)).toBeLessThan(1);

      await webPage.click('[data-testid="sidebar-collapse-btn"]');
      await webPage.waitForSelector('[data-testid="sidebar-expand-btn"]', { visible: true, timeout: 5_000 });
      await webPage.waitForFunction(
        () => Math.round(document.getElementById("mgs-sidebar")?.getBoundingClientRect().width ?? -1) === 0,
        { timeout: 5_000 },
      );
      expect(await webPage.$('[data-testid="global-settings-modal"]')).not.toBeNull();

      const settingsToggleAfter = await webPage.$eval('[data-testid="sidebar-expand-btn"]', (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y };
      });
      expect(Math.abs(settingsToggleAfter.x - webCard.toggleRect.x)).toBeLessThan(1);
      expect(Math.abs(settingsToggleAfter.y - webCard.toggleRect.y)).toBeLessThan(1);

      // Expand sidebar back directly from In-Canvas Global Settings
      await webPage.click('[data-testid="sidebar-expand-btn"]');
      await webPage.waitForSelector('[data-testid="sidebar-collapse-btn"]', { visible: true, timeout: 5_000 });
      await webPage.waitForFunction(
        () => (document.getElementById("mgs-sidebar")?.getBoundingClientRect().width ?? 0) >= 220,
        { timeout: 5_000 },
      );
      await webPage.close();

      // 2. Simulated Tauri Windows mode: full-width 40px AppTopBar with window controls above intact 4-corner bordered paper card
      const tauriPage: Page = await browser.newPage();
      await tauriPage.setViewport({ width: 1440, height: 900 });
      tauriPage.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await tauriPage.evaluateOnNewDocument(() => {
        (window as unknown as Record<string, unknown>).__TAURI__ = {
          core: {
            invoke: async (cmd: string) => {
              if (cmd === "desktop_get_info") {
                return {
                  version: "0.9.0",
                  platform: "windows",
                  arch: "x86_64",
                  bridgeUrl: "",
                  activeProfileId: "local",
                  activeProfileName: "Local Hub",
                  activeHubUrl: "http://127.0.0.1:4318",
                  closeToTray: false,
                };
              }
              if (cmd === "desktop_list_profiles") return [];
              return null;
            },
          },
          event: {
            listen: async () => () => {},
          },
          window: {
            getCurrentWindow: () => ({
              minimize: async () => {},
              toggleMaximize: async () => {},
              close: async () => {},
              isMaximized: async () => false,
              isFullscreen: async () => false,
              startDragging: async () => {},
            }),
          },
        };
      });

      await tauriPage.goto(`${server.url}/?task=${encodeURIComponent(task.id)}`, { waitUntil: "networkidle0" });
      await tauriPage.waitForSelector('[data-testid="app-topbar"]', { visible: true, timeout: 10_000 });
      await tauriPage.waitForSelector('[data-testid="desktop-window-controls"]', { visible: true, timeout: 10_000 });
      await tauriPage.waitForSelector('[data-testid="stage-header"]', { visible: true, timeout: 10_000 });

      const tauriCard = await tauriPage.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="app-topbar"]')!;
        const ws = document.querySelector<HTMLElement>(".mangosteen-workspace-desktop")!;
        const header = document.querySelector<HTMLElement>('[data-testid="stage-header"]')!;
        const cs = getComputedStyle(ws);
        const barRect = bar.getBoundingClientRect();
        const wsRect = ws.getBoundingClientRect();
        return {
          barHeight: Math.round(barRect.height),
          barWidth: Math.round(barRect.width),
          barAboveCard: barRect.bottom <= wsRect.top + 0.5,
          borderTopLeftRadius: cs.borderTopLeftRadius,
          borderTopRightRadius: cs.borderTopRightRadius,
          borderBottomLeftRadius: cs.borderBottomLeftRadius,
          borderBottomRightRadius: cs.borderBottomRightRadius,
          borderTopWidth: cs.borderTopWidth,
          borderRightWidth: cs.borderRightWidth,
          borderBottomWidth: cs.borderBottomWidth,
          borderLeftWidth: cs.borderLeftWidth,
          marginTop: parseFloat(cs.marginTop),
          windowControlsCount: document.querySelectorAll('[data-testid="desktop-window-controls"]').length,
          controlsInBar: Boolean(bar.querySelector('[data-testid="desktop-window-controls"]')),
          controlsInHeader: Boolean(header.querySelector('[data-testid="desktop-window-controls"]')),
        };
      });

      expect(tauriCard.barHeight).toBe(40);
      expect(tauriCard.barWidth).toBe(1440);
      expect(tauriCard.barAboveCard).toBe(true);
      expect(tauriCard.borderTopLeftRadius).toBe("12px");
      expect(tauriCard.borderTopRightRadius).toBe("12px");
      expect(tauriCard.borderBottomLeftRadius).toBe("12px");
      expect(tauriCard.borderBottomRightRadius).toBe("12px");
      expect(tauriCard.borderTopWidth).toBe("1px");
      expect(tauriCard.borderRightWidth).toBe("1px");
      expect(tauriCard.borderBottomWidth).toBe("1px");
      expect(tauriCard.borderLeftWidth).toBe("1px");
      expect(tauriCard.marginTop).toBe(0);
      expect(tauriCard.windowControlsCount).toBe(1);
      expect(tauriCard.controlsInBar).toBe(true);
      expect(tauriCard.controlsInHeader).toBe(false);

      // Toggling RightPanel open must NOT add duplicate window controls inside RightPanel
      await tauriPage.click('[data-testid="toggle-right-panel-btn"]');
      await tauriPage.waitForSelector('[data-testid="right-tab-diff"]', { visible: true, timeout: 5_000 });
      const controlsWithRightPanel = await tauriPage.evaluate(
        () => document.querySelectorAll('[data-testid="desktop-window-controls"]').length,
      );
      expect(controlsWithRightPanel).toBe(1);

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 40_000);
});
