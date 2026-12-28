import { describe, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, initProject, writeTaskPlanMarkdown } from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { runTest, browserEnv, handles, makeTempGitRepo } = createBrowserTestHarness();

function createMockMobileHarnesses(): HarnessInfo[] {
  const now = Date.now();
  return [
    {
      id: "codex",
      label: "Codex",
      subscription: "ChatGPT",
      installed: true,
      executable: "/usr/bin/codex",
      defaultModel: "gpt-5.4",
      detectedAt: now,
      models: [
        {
          id: "gpt-5.4",
          tier: "sota",
          source: "detected",
          supportedEfforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: "medium",
        },
        {
          id: "gpt-5.4-mini",
          tier: "fast",
          source: "detected",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
        {
          id: "o3-pro",
          tier: "sota",
          source: "detected",
          supportedEfforts: ["medium", "high"],
          defaultEffort: "high",
        },
      ],
    },
    {
      id: "agy",
      label: "Antigravity",
      subscription: "Google",
      installed: true,
      executable: "/usr/bin/agy",
      defaultModel: "gemini-2.5-pro",
      detectedAt: now,
      models: [
        {
          id: "gemini-2.5-pro",
          tier: "sota",
          source: "detected",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
        {
          id: "gemini-2.5-flash",
          tier: "fast",
          source: "detected",
          supportedEfforts: ["low", "medium"],
          defaultEffort: "low",
        },
        {
          id: "claude-sonnet-4-6",
          tier: "balanced",
          source: "detected",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
      ],
    },
  ];
}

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

  runTest("provides native mobile bottom sheets for Project/Workspace, Branch/Worktree, and Model/Effort pickers without iOS zoom or overflow", async () => {
    if (!browserEnv) throw new Error("Chromium browser required");
    const rootA = makeTempGitRepo();
    const rootB = makeTempGitRepo();
    execFileSync("git", ["branch", "feat/mobile-composer"], { cwd: rootA });
    await initProject(rootA, { name: "AlphaRepo" });
    await initProject(rootB, { name: "BetaRepo" });
    const projA = registerHubProject(rootA).project;
    registerHubProject(rootB);

    const hub = await startMangosteenServer({
      root: rootA,
      hubMode: true,
      port: 0,
      writeDiscovery: false,
      executor: new HubExecutor({
        initialHarnesses: createMockMobileHarnesses(),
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

      const captureDir = process.env.MANGOSTEEN_CAPTURE_UI === "1"
        ? path.join(process.cwd(), ".mangosteen-ui-capture", "mobile-composer")
        : null;
      if (captureDir) fs.mkdirSync(captureDir, { recursive: true });
      const snap = async (name: string) => {
        if (!captureDir) return;
        await new Promise((r) => setTimeout(r, 250));
        await page.screenshot({ path: path.join(captureDir, `${name}.png`) });
      };

      await page.goto(hub.url, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="mobile-overview"]', { timeout: 10_000 });

      // Global Search input must be >= 16px on mobile to prevent iOS Safari focus zoom
      await page.click('[aria-label="搜索任务"]');
      await page.waitForSelector('[data-testid="global-search-input"]', { timeout: 10_000 });
      const globalSearchFontPx = await page.$eval('[data-testid="global-search-input"]', (el) =>
        parseFloat(window.getComputedStyle(el).fontSize),
      );
      expect(globalSearchFontPx).toBeGreaterThanOrEqual(16);
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="global-search-input"]', { hidden: true });

      await page.click('[data-testid="mobile-fab-new-task"]');
      await page.waitForSelector('[data-testid="mobile-compose-view"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="mobile-workspace-bar"]', { timeout: 10_000 });
      await snap("1-compose");

      // Check thumb-friendly pill sizes, 16px input font-size, locked outer viewport, and zero horizontal overflow
      const layoutMetrics = await page.evaluate(() => {
        const measure = (sel: string) => {
          const el = document.querySelector<HTMLElement>(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { width: Math.round(r.width), height: Math.round(r.height) };
        };
        const composerEl = document.querySelector<HTMLElement>("#mgs-composer-input");
        const shellEl = document.querySelector<HTMLElement>('[data-testid="mobile-shell"]');
        const metaViewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')?.content ?? "";
        const rootMobileHeight = document.documentElement.style.getPropertyValue("--mobile-height").trim();
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          mobileLocked: document.documentElement.classList.contains("mgs-mobile-lock"),
          shellTop: shellEl ? window.getComputedStyle(shellEl).top : null,
          shellTier: document.documentElement.getAttribute("data-shell-tier"),
          rootMobileHeight,
          metaViewport,
          composerFontPx: composerEl ? parseFloat(window.getComputedStyle(composerEl).fontSize) : 0,
          projectBtn: measure('[data-testid="composer-project-btn"]'),
          branchBtn: measure('[data-testid="composer-worktree-toggle"]'),
          modelBtn: measure('[data-testid="composer-model-btn"]'),
          sendBtn: measure('[data-testid="composer-send-btn"]'),
        };
      });
      expect(layoutMetrics.overflow).toBeLessThanOrEqual(1);
      expect(layoutMetrics.mobileLocked).toBe(true);
      expect(layoutMetrics.shellTop).toBe("0px");
      expect(layoutMetrics.shellTier).toBe("compact");
      expect(layoutMetrics.rootMobileHeight).toMatch(/^\d+px$/);
      expect(layoutMetrics.metaViewport).toContain("viewport-fit=cover");
      expect(layoutMetrics.metaViewport).not.toContain("maximum-scale=1");
      expect(layoutMetrics.metaViewport).toContain("interactive-widget=resizes-content");
      expect(layoutMetrics.composerFontPx).toBeGreaterThanOrEqual(16);
      expect(layoutMetrics.projectBtn?.height).toBeGreaterThanOrEqual(40);
      expect(layoutMetrics.branchBtn?.height).toBeGreaterThanOrEqual(40);
      expect(layoutMetrics.modelBtn?.height).toBeGreaterThanOrEqual(40);
      expect(layoutMetrics.sendBtn?.height).toBeGreaterThanOrEqual(40);

      // 1. Mobile Project / Workspace Bottom Sheet -> switch to 通用会话 and back to AlphaRepo
      await page.click('[data-testid="composer-project-btn"]');
      await page.waitForSelector('[data-testid="mobile-project-sheet"]', { timeout: 10_000 });
      await snap("2-project-sheet");
      await page.click('[data-testid="composer-project-option-__general__"]');
      await page.waitForSelector('[data-testid="mobile-project-sheet"]', { hidden: true });
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="composer-worktree-toggle"]'),
      );

      await page.click('[data-testid="composer-project-btn"]');
      await page.waitForSelector('[data-testid="mobile-project-sheet"]', { timeout: 10_000 });
      await page.click(`[data-testid="composer-project-option-${projA.id}"]`);
      await page.waitForSelector('[data-testid="mobile-project-sheet"]', { hidden: true });
      await page.waitForSelector('[data-testid="composer-worktree-toggle"]', { timeout: 10_000 });

      // 2. Mobile Branch & Workspace Bottom Sheet -> mode switch + search (16px font) + branch pick
      await page.click('[data-testid="composer-worktree-toggle"]');
      await page.waitForSelector('[data-testid="mobile-branch-sheet"]', { timeout: 10_000 });
      await snap("3-branch-sheet");
      const branchSearchFontPx = await page.$eval('[data-testid="branch-picker-search"]', (el) =>
        parseFloat(window.getComputedStyle(el).fontSize),
      );
      expect(branchSearchFontPx).toBeGreaterThanOrEqual(16);

      await page.click('[data-testid="branch-mode-attach"]');
      await page.type('[data-testid="branch-picker-search"]', "feat/mobile");
      await page.waitForSelector('[data-testid="branch-option-local-feat/mobile-composer"]', { timeout: 10_000 });
      await page.click('[data-testid="branch-option-local-feat/mobile-composer"]');
      await page.waitForSelector('[data-testid="mobile-branch-sheet"]', { hidden: true });

      const branchAttrs = await page.$eval('[data-testid="composer-worktree-toggle"]', (el) => ({
        mode: el.getAttribute("data-branch-mode"),
        name: el.getAttribute("data-branch-name"),
      }));
      expect(branchAttrs).toEqual({ mode: "attach", name: "feat/mobile-composer" });

      // Re-open and switch to main_dir then confirm with sticky Done button
      await page.click('[data-testid="composer-worktree-toggle"]');
      await page.waitForSelector('[data-testid="mobile-branch-sheet"]', { timeout: 10_000 });
      await page.click('[data-testid="branch-mode-main_dir"]');
      await page.click('[data-testid="mobile-branch-done-btn"]');
      await page.waitForSelector('[data-testid="mobile-branch-sheet"]', { hidden: true });
      expect(
        await page.$eval('[data-testid="composer-worktree-toggle"]', (el) => el.getAttribute("data-branch-mode")),
      ).toBe("main_dir");

      // 3. Mobile Model & 思考深度 Bottom Sheet -> effort selection, star favorite, search (16px font), model switch
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="mobile-model-sheet"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="mobile-effort-section"]', { timeout: 10_000 });
      const modelSearchFontPx = await page.$eval('[data-testid="composer-model-search"]', (el) =>
        parseFloat(window.getComputedStyle(el).fontSize),
      );
      expect(modelSearchFontPx).toBeGreaterThanOrEqual(16);

      // Select "high" reasoning effort
      await page.click('[data-testid="composer-effort-option-high"]');
      expect(
        await page.$eval('[data-testid="composer-effort-option-high"]', (el) => el.getAttribute("aria-checked")),
      ).toBe("true");

      // Star a model and verify Favorites group appears
      await page.click('[data-testid="composer-model-fav-codex::gpt-5.4-mini"]');
      await page.waitForSelector('[data-testid="composer-model-favorites"]', { timeout: 10_000 });
      await snap("4-model-sheet");

      // Search and select gpt-5.4-mini, then tap Done
      await page.type('[data-testid="composer-model-search"]', "5.4-mini");
      await page.waitForSelector('[data-testid="composer-model-option-codex::gpt-5.4-mini"]', { timeout: 10_000 });
      await page.click('[data-testid="composer-model-option-codex::gpt-5.4-mini"]');
      await page.click('[data-testid="mobile-model-done-btn"]');
      await page.waitForSelector('[data-testid="mobile-model-sheet"]', { hidden: true });

      const modelSummary = await page.$eval('[data-testid="composer-model-btn"]', (el) => ({
        text: el.textContent ?? "",
        effort: el.getAttribute("data-effort"),
      }));
      expect(modelSummary.text).toContain("gpt-5.4-mini");
      expect(modelSummary.effort).toBe("high");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("fixes mobile P0 behaviors: unclipped slash menu, landscape bottom-sheet alignment, shared dialog host, non-diff RepoFilePreview, top-center toast, and shell tiers", async () => {
    if (!browserEnv) throw new Error("Chromium browser required");
    const root = makeTempGitRepo();
    fs.writeFileSync(
      path.join(root, "unchanged.ts"),
      "export const first = 1;\nexport const stableTarget = true;\nexport const third = 3;\n",
      "utf8",
    );
    execFileSync("git", ["add", "unchanged.ts"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add unchanged fixture"], { cwd: root, stdio: "ignore" });

    await initProject(root, { name: "MobileFixRepo" });
    const project = registerHubProject(root).project;
    const task = await createTask(root, { title: "移动端 P0 修复验证" });
    const wt = await createTaskWorktree(root, task.id);
    const unchangedFileUrl = `file://${path.join(wt.path!, "unchanged.ts")}#L2`;
    await appendTaskMessage(root, task.id, { role: "user", text: "请指出未改动文件的第二行" });
    await appendTaskMessage(root, task.id, {
      role: "assistant",
      text: `未变更源码位置：[unchanged.ts](${unchangedFileUrl})`,
    });

    const hub = await startMangosteenServer({
      root,
      hubMode: true,
      port: 0,
      writeDiscovery: false,
      executor: new HubExecutor({
        initialHarnesses: createMockMobileHarnesses(),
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

      // 1. Open home on mobile -> GlobalSearchDialog opens GlobalSettingsModal & AddProjectModal
      await page.goto(hub.url, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="mobile-overview"]', { timeout: 10_000 });
      expect(await page.evaluate(() => document.documentElement.getAttribute("data-shell-tier"))).toBe("compact");
      expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--mobile-height").trim())).toBe("844px");

      await page.click('[aria-label="搜索任务"]');
      await page.waitForSelector('[data-testid="global-search-action-global-settings"]', { timeout: 10_000 });
      await page.click('[data-testid="global-search-action-global-settings"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]', { timeout: 10_000 });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true });

      await page.click('[aria-label="搜索任务"]');
      await page.waitForSelector('[data-testid="global-search-action-add-project"]', { timeout: 10_000 });
      await page.click('[data-testid="global-search-action-add-project"]');
      await page.waitForSelector('[data-testid="add-project-modal"]', { timeout: 10_000 });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="add-project-modal"]', { hidden: true });

      // 2. Navigate directly to task on 390x844 -> verify unclipped "/" slash menu above mobile Composer
      await page.goto(
        `${hub.url}/?project=${encodeURIComponent(project.id)}&task=${encodeURIComponent(task.id)}`,
        { waitUntil: "domcontentloaded" },
      );
      await page.waitForSelector('[data-testid="mobile-task-view"]', { timeout: 10_000 });
      await page.waitForSelector("#mgs-composer-input", { timeout: 10_000 });

      await page.focus("#mgs-composer-input");
      await page.type("#mgs-composer-input", "/");
      await page.waitForSelector('[data-testid="composer-slash-menu"]', { timeout: 10_000 });

      const slashMenuMetrics = await page.evaluate(() => {
        const menu = document.querySelector<HTMLElement>('[data-testid="composer-slash-menu"]');
        const composer = document.querySelector<HTMLElement>('[data-testid="mgs-composer"]');
        const dock = document.querySelector<HTMLElement>(".mobile-composer-dock");
        if (!menu || !composer || !dock) return null;
        const menuRect = menu.getBoundingClientRect();
        const composerRect = composer.getBoundingClientRect();
        const dockStyle = window.getComputedStyle(dock);
        return {
          menuTop: menuRect.top,
          menuBottom: menuRect.bottom,
          menuWidth: menuRect.width,
          menuHeight: menuRect.height,
          composerTop: composerRect.top,
          dockOverflowY: dockStyle.overflowY,
          dockOverflowX: dockStyle.overflowX,
        };
      });
      expect(slashMenuMetrics).not.toBeNull();
      expect(slashMenuMetrics!.dockOverflowY).toBe("visible");
      expect(slashMenuMetrics!.menuHeight).toBeGreaterThan(40);
      expect(slashMenuMetrics!.menuWidth).toBeGreaterThan(150);
      expect(slashMenuMetrics!.menuTop).toBeGreaterThanOrEqual(0);
      expect(slashMenuMetrics!.menuBottom).toBeLessThanOrEqual(slashMenuMetrics!.composerTop + 4);
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="composer-slash-menu"]', { hidden: true });

      // 3. Click non-diff repo file link -> opens mobile sheet rendering RepoFilePreview with line 2 highlighted
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link$="/unchanged.ts"]',
        );
        if (!link) throw new Error("unchanged file link not found");
        link.click();
      });
      await page.waitForSelector('[data-testid="mobile-artifact-sheet"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => {
          const previewPath = document.querySelector('[data-testid="repo-file-preview-path"]')?.textContent ?? "";
          const targeted = document.querySelector('.repo-file-line[data-line="2"][data-targeted="true"]')?.textContent ?? "";
          return previewPath.includes("unchanged.ts") && targeted.includes("stableTarget = true");
        },
        { timeout: 10_000 },
      );

      // 4. Trigger mobile toast via RepoFilePreview mention button -> verify top-center position on <768px
      await page.click('[data-testid="repo-file-preview"] button[aria-label*="引用"]');
      await page.waitForSelector('[data-slot="toast-root"]', { timeout: 10_000 });
      const mobileToastMetrics = await page.evaluate(() => {
        const viewport = document.querySelector<HTMLElement>('[data-slot="toast-viewport"]');
        const rootEl = document.querySelector<HTMLElement>('[data-slot="toast-root"]');
        if (!viewport || !rootEl) return null;
        const rect = rootEl.getBoundingClientRect();
        return {
          viewportPos: viewport.getAttribute("data-position"),
          rootPos: rootEl.getAttribute("data-position"),
          top: rect.top,
          bottom: rect.bottom,
          innerHeight: window.innerHeight,
        };
      });
      expect(mobileToastMetrics).not.toBeNull();
      expect(mobileToastMetrics!.viewportPos).toBe("top-center");
      expect(mobileToastMetrics!.rootPos).toBe("top-center");
      expect(mobileToastMetrics!.top).toBeLessThan(mobileToastMetrics!.innerHeight / 3);

      // 5. Landscape phone (667x375) -> DialogPopup still attaches cleanly to the bottom (max-md:)
      await page.setViewport({ width: 667, height: 375, isMobile: true, hasTouch: true });
      await page.waitForFunction(
        () => document.documentElement.style.getPropertyValue("--mobile-height").trim() === "375px",
        { timeout: 5_000 },
      );
      await page.click('[data-testid="mobile-artifact-trigger"]');
      await page.waitForSelector('[data-testid="mobile-artifact-sheet"]', { timeout: 10_000 });
      // Wait for open transition to settle
      await new Promise((r) => setTimeout(r, 260));
      const landscapeSheetMetrics = await page.evaluate(() => {
        const sheet = document.querySelector<HTMLElement>('[data-testid="mobile-artifact-sheet"]');
        if (!sheet) return null;
        const r = sheet.getBoundingClientRect();
        return {
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        };
      });
      expect(landscapeSheetMetrics).not.toBeNull();
      expect(Math.abs(landscapeSheetMetrics!.bottom - landscapeSheetMetrics!.innerHeight)).toBeLessThanOrEqual(2);
      expect(Math.abs(landscapeSheetMetrics!.width - landscapeSheetMetrics!.innerWidth)).toBeLessThanOrEqual(2);
      expect(landscapeSheetMetrics!.top).toBeGreaterThanOrEqual(0);
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="mobile-artifact-sheet"]', { hidden: true });

      // 6. Verify responsive data-shell-tier transitions (medium 768-1199px, expanded >=1200px) & desktop toast position
      await page.setViewport({ width: 900, height: 800, isMobile: false, hasTouch: false });
      await page.waitForFunction(
        () => document.documentElement.getAttribute("data-shell-tier") === "medium",
        { timeout: 5_000 },
      );

      await page.setViewport({ width: 1280, height: 800, isMobile: false, hasTouch: false });
      await page.waitForFunction(
        () => document.documentElement.getAttribute("data-shell-tier") === "expanded",
        { timeout: 5_000 },
      );
      expect(
        await page.$eval('[data-slot="toast-viewport"]', (el) => el.getAttribute("data-position")),
      ).toBe("bottom-right");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
