import { describe, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, initProject, writeTaskPlanMarkdown } from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { NodeTunnelClient } from "../../src/hub/nodes/node_tunnel_client.ts";
import type { NodeRuntimeSnapshot } from "../../src/hub/nodes/types.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { runTest, browserEnv, handles, makeTempGitRepo } = createBrowserTestHarness();

async function waitForSnapSheetSettled(page: Page, testId: string, expectedSnap?: string) {
  await page.waitForFunction(
    (id: string, snap: string | undefined) => {
      const sheet = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (!sheet) return false;
      const activeSnap = sheet.getAttribute("data-snap") ?? "";
      if (snap !== undefined && activeSnap !== snap) return false;
      const drawer = sheet.closest<HTMLElement>('[role="dialog"], [vaul-drawer], [data-vaul-drawer]');
      if (drawer && drawer.getAnimations().some((a) => a.playState === "running")) {
        return false;
      }
      const rect = sheet.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const targetSnap = snap ?? activeSnap;
      const parsedSnap = Number(targetSnap);
      if (Number.isFinite(parsedSnap) && parsedSnap > 0 && parsedSnap <= 1) {
        const expectedTop = window.innerHeight * (1 - parsedSnap);
        if (Math.abs(rect.top - expectedTop) > 24) return false;
      } else if (rect.top >= window.innerHeight - 40) {
        return false;
      }
      const state = sheet as unknown as { __mgsSnapSettle?: { key: string; top: number; frames: number } };
      const curTop = Math.round(rect.top);
      if (!state.__mgsSnapSettle || state.__mgsSnapSettle.key !== targetSnap || Math.abs(state.__mgsSnapSettle.top - curTop) > 1) {
        state.__mgsSnapSettle = { key: targetSnap, top: curTop, frames: 1 };
        return false;
      }
      state.__mgsSnapSettle.frames += 1;
      return state.__mgsSnapSettle.frames >= 2;
    },
    { timeout: 5_000, polling: "raf" },
    testId,
    expectedSnap,
  );
}

function createMockMobileHarnesses(): HarnessInfo[] {
  const now = Date.now();
  return [
    {
      id: "codex",
      label: "Codex",
      subscription: "ChatGPT",
      billingMode: "subscription",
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
      billingMode: "subscription",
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

      // 1. Open home on 390px viewport -> automatically mounts MobileShell Overview + 3-Tab Bottom Nav
      await page.goto(hub.url, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="mobile-overview"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="mobile-bottom-nav"]', { timeout: 10_000 });

      // No horizontal overflow on mobile home
      const homeOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(homeOverflow).toBeLessThanOrEqual(1);

      // 2. Switch to Projects tab -> verify AlphaRepo -> enter project task list -> enter task
      await page.click('[data-testid="mobile-tab-projects"]');
      await page.waitForSelector('[data-testid="mobile-projects"]', { timeout: 10_000 });
      await page.waitForFunction(() => document.body.innerText.includes("AlphaRepo"));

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
      // Bottom nav must hide cleanly inside task view
      expect(await page.$('[data-testid="mobile-bottom-nav"]')).toBeNull();

      // 3. Open Artifact vaul Snap Sheet -> verify Diff, Plan, Checks, Runs tabs & snap toggle
      await page.click('[data-testid="mobile-artifact-trigger"]');
      await page.waitForSelector('[data-testid="mobile-artifact-sheet"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="mobile-diff-comparison"]', { timeout: 10_000 });
      expect(await page.$eval('[data-testid="mobile-diff-files"]', (el) => el.textContent ?? "")).toContain("demo.ts");

      // Toggle peek <-> full snap point via header toggle button
      await waitForSnapSheetSettled(page, "mobile-artifact-sheet", "0.92");
      await page.click('[data-testid="mobile-artifact-sheet-snap-toggle"]');
      await waitForSnapSheetSettled(page, "mobile-artifact-sheet", "0.6");
      await page.click('[data-testid="mobile-artifact-sheet-snap-toggle"]');
      await waitForSnapSheetSettled(page, "mobile-artifact-sheet", "0.92");

      // Switch to Plan tab inside sheet
      await page.click('[data-testid="mobile-artifact-tab-plan"]');
      await page.waitForSelector('[data-testid="mobile-plan-view"]', { timeout: 10_000 });
      expect(await page.$eval('[data-testid="mobile-plan-view"]', (el) => el.textContent ?? "")).toContain("实施计划");

      // Switch to Checks tab inside sheet
      await page.click('[data-testid="mobile-artifact-tab-checks"]');
      await page.waitForSelector('[data-testid="mobile-checks-view"]', { timeout: 10_000 });

      // Switch to Runs tab inside sheet
      await page.click('[data-testid="mobile-artifact-tab-runs"]');
      await page.waitForSelector('[data-testid="mobile-runs-view"]', { timeout: 10_000 });

      await page.click('[aria-label="关闭面板"]');
      await page.waitForSelector('[data-testid="mobile-artifact-sheet"]', { hidden: true });

      // 4. Open New Task Compose view from home Portal FAB
      await page.click('[aria-label="返回"]');
      await page.waitForSelector('[data-testid="mobile-project-tasks"]', { timeout: 10_000 });
      await page.click('[aria-label="返回项目列表"]');
      await page.waitForSelector('[data-testid="mobile-projects-tab"]', { timeout: 10_000 });
      await page.click('[data-testid="mobile-fab-new-task"]');
      await page.waitForSelector('[data-testid="mobile-compose-view"]', { timeout: 10_000 });
      await page.waitForSelector("#mgs-composer-input", { timeout: 10_000 });
      expect(await page.$('[data-testid="mobile-bottom-nav"]')).toBeNull();

      // 5. Switch manually to DesktopShell via Settings tab even at 390px -> mounts #mgs-main-content
      await page.click('[aria-label="返回"]');
      await page.waitForSelector('[data-testid="mobile-bottom-nav"]', { timeout: 10_000 });
      await page.click('[data-testid="mobile-tab-settings"]');
      await page.waitForSelector('[data-testid="mobile-settings-tab"]', { timeout: 10_000 });
      await page.click('[data-testid="mobile-shell-pref-desktop"]');
      await page.waitForSelector("#mgs-main-content", { timeout: 10_000 });

      // 6. Direct deep link on mobile viewport after resetting preference to auto
      await page.evaluate(() => window.localStorage.setItem("mgs.shellPreference.v1", "auto"));
      await page.goto(
        `${hub.url}/?project=${encodeURIComponent(project.id)}&task=${encodeURIComponent(task.id)}`,
        { waitUntil: "domcontentloaded" },
      );
      await page.waitForSelector('[data-testid="mobile-task-view"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="mobile-task-view"]')?.textContent ?? "").includes("移动工作台联调验证"),
        { timeout: 10_000 },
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
      await waitForSnapSheetSettled(page, "mobile-artifact-sheet");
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
      await waitForSnapSheetSettled(page, "mobile-artifact-sheet");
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

  runTest("supports Phase 3 Mobile PWA parity: LAN HTTP banner, Quick Switcher, Conditional Signal Strip, Approval/Diff/Plan/Terminal Snap Sheets, and Enter=Newline", async () => {
    if (!browserEnv) throw new Error("Chromium browser required");
    const root = makeTempGitRepo();
    await initProject(root, {
      name: "PwaParityRepo",
      automation: { autoCheck: false, autoHeal: false },
    });
    const project = registerHubProject(root).project;

    const taskA = await createTask(root, { title: "空闲主任务" });
    const wtA = await createTaskWorktree(root, taskA.id);
    await appendTaskMessage(root, taskA.id, { role: "user", text: "请准备变更和方案" });
    await appendTaskMessage(root, taskA.id, { role: "assistant", text: "方案与代码改动已就绪。" });
    writeTaskPlanMarkdown(
      root,
      taskA.id,
      "# 移动端升级方案\n\n实现 3-Tab 底部导航与 vaul 抽屉。\n\n- 补齐点行代码批注\n- 开启计划引用模式\n",
    );
    fs.writeFileSync(
      path.join(wtA.path!, "parity.ts"),
      "export function greet(name: string): string {\n  return `hello ${name}`;\n}\n",
      "utf8",
    );

    const taskB = await createTask(root, { title: "需恢复信号任务" });
    const taskBFile = path.join(root, ".mangosteen", "tasks", taskB.id, "task.json");
    const taskBJson = JSON.parse(fs.readFileSync(taskBFile, "utf8")) as Record<string, unknown>;
    taskBJson.attentionReason = "等待人工确认 PR 状态";
    fs.writeFileSync(taskBFile, JSON.stringify(taskBJson, null, 2), "utf8");

    let capturedApprovalChoice = "";
    let dispatchedPrompt = "";
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          dispatchedPrompt = options.prompt;
          const answer = await options.onElicitationRequest?.({
            message: "请选择移动端部署策略",
            requestedSchema: {
              type: "object",
              properties: {
                strategy: {
                  type: "string",
                  title: "部署策略",
                  enum: ["Tailscale HTTPS (推荐)", "仅本机调试"],
                  default: "Tailscale HTTPS (推荐)",
                },
              },
              required: ["strategy"],
            },
          });
          capturedApprovalChoice = String(answer?.content?.strategy ?? "");
          options.onReplyText(`已采用部署策略：${capturedApprovalChoice}`);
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

    const hub = await startMangosteenServer({
      root,
      hubMode: true,
      port: 0,
      writeDiscovery: false,
      executor: new HubExecutor({
        initialHarnesses: createMockMobileHarnesses(),
        driverRegistry: new RunDriverRegistry([mockDriver]),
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
      // Simulate LAN HTTP (non-secure context) to verify explicit LAN HTTP guidance banner in Settings tab
      await page.evaluateOnNewDocument(() => {
        Object.defineProperty(window, "isSecureContext", {
          value: false,
          configurable: true,
        });
      });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      // 1. Open home -> check Settings tab LAN HTTP notice
      await page.goto(hub.url, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="mobile-bottom-nav"]', { timeout: 10_000 });
      await page.click('[data-testid="mobile-tab-settings"]');
      await page.waitForSelector('[data-testid="mobile-lan-http-banner"]', { timeout: 10_000 });
      expect(await page.$eval('[data-testid="mobile-lan-http-banner"]', (el) => el.textContent ?? "")).toContain("Tailscale");

      // 2. Navigate directly to idle Task A -> Conditional Signal Strip must be completely hidden
      await page.goto(
        `${hub.url}/?project=${encodeURIComponent(project.id)}&task=${encodeURIComponent(taskA.id)}`,
        { waitUntil: "domcontentloaded" },
      );
      await page.waitForSelector('[data-testid="mobile-task-view"]', { timeout: 10_000 });
      await page.waitForSelector("#mgs-composer-input", { timeout: 10_000 });
      expect(await page.$('[data-testid="mobile-bottom-nav"]')).toBeNull();
      expect(await page.$('[data-testid="mobile-signal-strip"]')).toBeNull();

      // 3. Tappable header title -> opens Task Quick Switcher Snap Sheet -> 1-tap switch to Task B
      await page.click('[data-testid="mobile-task-title-btn"]');
      await page.waitForSelector('[data-testid="mobile-quick-switcher"]', { timeout: 10_000 });
      await waitForSnapSheetSettled(page, "mobile-quick-switcher");
      await page.waitForSelector(`[data-testid="quick-switcher-item-${taskB.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="quick-switcher-item-${taskB.id}"]`);
      await page.waitForSelector('[data-testid="mobile-quick-switcher"]', { hidden: true });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="mobile-task-title-btn"]')?.textContent?.includes("需恢复信号任务"),
        { timeout: 10_000 },
      );
      // Conditional Signal Strip MUST appear on Task B (has attentionReason)
      await page.waitForSelector('[data-testid="mobile-signal-strip"]', { timeout: 10_000 });

      // Switch back to Task A via Quick Switcher
      await page.click('[data-testid="mobile-task-title-btn"]');
      await page.waitForSelector('[data-testid="mobile-quick-switcher"]', { timeout: 10_000 });
      await waitForSnapSheetSettled(page, "mobile-quick-switcher");
      await page.waitForFunction(
        (id) => {
          const el = document.querySelector<HTMLElement>(`[data-testid="quick-switcher-item-${id}"]`);
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight + 2;
        },
        { timeout: 10_000 },
        taskA.id,
      );
      await page.click(`[data-testid="quick-switcher-item-${taskA.id}"]`);
      await page.waitForSelector('[data-testid="mobile-quick-switcher"]', { hidden: true });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="mobile-task-title-btn"]')?.textContent?.includes("空闲主任务"),
        { timeout: 10_000 },
      );

      // 4. Diff Tap-Line Inline Comment + Syntax Highlighting + data-vaul-no-drag
      await page.click('[data-testid="mobile-artifact-trigger"]');
      await page.waitForSelector('[data-testid="mobile-artifact-sheet"]', { timeout: 10_000 });
      await waitForSnapSheetSettled(page, "mobile-artifact-sheet");
      await page.waitForSelector('[data-testid="mobile-diff-file-toggle-parity.ts"]', { timeout: 10_000 });
      await page.click('[data-testid="mobile-diff-file-toggle-parity.ts"]');
      await page.waitForSelector('[data-testid="mobile-diff-line"]', { timeout: 10_000 });

      const hasNoDrag = await page.$eval('[data-testid="mobile-diff-patch"]', (el) =>
        el.hasAttribute("data-vaul-no-drag"),
      );
      expect(hasNoDrag).toBe(true);

      await page.click('[data-testid="mobile-diff-line"]');
      await page.waitForSelector('[data-testid="mobile-diff-inline-comment"]', { timeout: 10_000 });
      await page.type('[data-testid="mobile-diff-comment-input"]', "请补充空字符串校验");
      await page.click('[data-testid="mobile-diff-comment-save"]');
      await page.waitForSelector('[data-testid="mobile-diff-saved-comment"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="mobile-diff-comments-bar"]', { timeout: 10_000 });
      expect(await page.$eval('[data-testid="mobile-diff-comments-bar"]', (el) => el.textContent ?? "")).toContain("1 条行内批注");

      // 5. Plan Quote Mode inside Snap Sheet -> tapping a quote block adds quote directly to Composer
      await page.click('[data-testid="mobile-artifact-tab-plan"]');
      await page.waitForSelector('[data-testid="mobile-plan-quote-mode-btn"]', { timeout: 10_000 });
      await page.click('[data-testid="mobile-plan-quote-mode-btn"]');
      await page.waitForSelector('[data-testid="mobile-plan-quote-block"]', { timeout: 10_000 });
      await page.click('[data-testid="mobile-plan-quote-block"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="mobile-plan-quote-block"]')?.getAttribute("data-quoted") === "true",
        { timeout: 5_000 },
      );

      // 6. Terminal 403 Guide inside Snap Sheet (simulate remote LAN client receiving 403)
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        if (req.method() === "POST" && /\/api\/tasks\/[^/]+\/terminals/.test(req.url())) {
          void req.respond({
            status: 403,
            contentType: "application/json",
            body: JSON.stringify({
              error: {
                code: "forbidden",
                message: "远程终端默认关闭；如需在局域网使用，请在本机全局设置中显式开启远程终端",
              },
            }),
          });
          return;
        }
        void req.continue();
      });

      await page.click('[data-testid="mobile-artifact-tab-terminal"]');
      await page.waitForSelector('[data-testid="mobile-terminal-403-guide"]', { timeout: 10_000 });
      expect(
        await page.$eval('[data-testid="mobile-terminal-403-guide"]', (el) => el.textContent ?? ""),
      ).toContain("需在本机设置开启远程终端");

      await page.click('[aria-label="关闭面板"]');
      await page.waitForSelector('[data-testid="mobile-artifact-sheet"]', { hidden: true });
      // Verify the quoted plan block landed in Composer dock
      await page.waitForSelector('[data-testid="plan-quote-card"]', { timeout: 10_000 });

      // 7. Mobile Composer Decision 6a: Enter inserts newline (does NOT send); explicit submit button sends!
      const enterHint = await page.$eval("#mgs-composer-input", (el) => el.getAttribute("enterkeyhint"));
      expect(enterHint).toBe("enter");

      await page.focus("#mgs-composer-input");
      await page.type("#mgs-composer-input", "第一行说明");
      await page.keyboard.press("Enter");
      await page.type("#mgs-composer-input", "第二行说明");

      const textareaVal = await page.$eval("#mgs-composer-input", (el) => (el as HTMLTextAreaElement).value);
      expect(textareaVal).toBe("第一行说明\n第二行说明");
      // Must NOT have dispatched yet!
      expect(dispatchedPrompt).toBe("");

      // Click explicit 40x40px submit button -> dispatches turn & triggers live pending elicitation
      await page.click('[data-testid="composer-send-btn"]');

      // 8. Dedicated Approval Banner + vaul Snap Sheet (with >= 48px touch option rows)
      await page.waitForSelector('[data-testid="mobile-approval-banner"]', { timeout: 10_000 });
      // Inline ElicitationCard must NOT be embedded inside Composer on mobile
      expect(await page.$('[data-testid="mgs-composer"] [data-testid^="elicitation-card-"]')).toBeNull();

      await page.click('[data-testid="mobile-approval-open-btn"]');
      await page.waitForSelector('[data-testid="mobile-approval-sheet"]', { timeout: 10_000 });
      await waitForSnapSheetSettled(page, "mobile-approval-sheet");
      const optionHeight = await page.$eval(
        '[data-testid="mobile-approval-option-strategy-Tailscale HTTPS (推荐)"]',
        (el) => Math.round(el.getBoundingClientRect().height),
      );
      expect(optionHeight).toBeGreaterThanOrEqual(48);

      await page.click('[data-testid="mobile-approval-option-strategy-Tailscale HTTPS (推荐)"]');
      await page.click('[data-testid="mobile-approval-confirm-btn"]');
      await page.waitForSelector('[data-testid="mobile-approval-sheet"]', { hidden: true, timeout: 10_000 });
      await page.waitForSelector('[data-testid="mobile-approval-banner"]', { hidden: true, timeout: 10_000 });
      await page.waitForFunction(
        () => document.body.innerText.includes("已采用部署策略：Tailscale HTTPS (推荐)"),
        { timeout: 10_000 },
      );
      expect(capturedApprovalChoice).toBe("Tailscale HTTPS (推荐)");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("M1 remote-scoped deep link, gateway 401 re-auth round-trip restoration, and unavailable remote project guard (never falls back to same-named local project)", async () => {
    if (!browserEnv) throw new Error("Chromium browser required");
    const localDemoRoot = makeTempGitRepo();
    await initProject(localDemoRoot, { name: "demo" });
    const localProject = registerHubProject(localDemoRoot, { name: "demo", activate: true }).project;
    const localTask = await createTask(localDemoRoot, { title: "本地 Ubuntu 同名项目任务" });
    await appendTaskMessage(localDemoRoot, localTask.id, { role: "assistant", text: "这是本机 Ubuntu 的同名任务内容" });

    const hub = await startMangosteenServer({
      root: localDemoRoot,
      hubMode: true,
      port: 0,
      writeDiscovery: false,
      executor: new HubExecutor({
        initialHarnesses: [],
        driverRegistry: new RunDriverRegistry([]),
      }),
    });
    handles.push(hub);

    // Register a remote "wsl" node via Hub API and attach a simulated NodeTunnelClient exposing remote project "demo".
    const createNodeRes = await fetch(`${hub.url}/api/hub/nodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "wsl", name: "Windows WSL" }),
    });
    expect(createNodeRes.status).toBe(201);
    const createdNode = (await createNodeRes.json()) as { token: string };

    const now = Date.now();
    const remoteTaskId = "task-wsl001";
    const remoteSnapshot: NodeRuntimeSnapshot = {
      projects: [
        {
          id: "demo",
          name: "demo",
          root: "/home/wsl/demo",
          initialized: true,
          isGitRepo: true,
          openCount: 1,
          attentionCount: 0,
          runningCount: 0,
        },
      ],
      harnesses: [],
      activeRuns: [],
      pendingElicitations: [],
      activeCooldowns: [],
      poolCooldowns: {},
    };

    let tunnelClient: NodeTunnelClient | null = new NodeTunnelClient({
      hubUrl: hub.url,
      nodeId: "wsl",
      token: createdNode.token,
      version: "7.0.0",
      baseReconnectMs: 100,
      maxReconnectMs: 300,
      getSnapshot: () => remoteSnapshot,
      handleHttp: async (_req, url) => {
        if (url.pathname === `/api/tasks/${remoteTaskId}`) {
          return new Response(
            JSON.stringify({
              detail: {
                state: {
                  schemaVersion: 1,
                  id: remoteTaskId,
                  title: "WSL 远端深链任务",
                  status: "open",
                  mode: "auto",
                  tier: "standard",
                  worktree: {
                    enabled: false,
                    branch: "main",
                    baseBranch: "main",
                    branchMode: "main_dir",
                    path: "/home/wsl/demo",
                  },
                  messages: [
                    { id: "msg-u1", role: "user", text: "请确认 WSL 深链任务", at: now - 2_000 },
                    { id: "msg-a1", role: "assistant", text: "来自 WSL 远端任务的独有回复", at: now - 1_000 },
                  ],
                  runs: [],
                  queuedTurns: [],
                  createdAt: now - 3_000,
                  updatedAt: now - 1_000,
                  revision: 1,
                },
                planMarkdown: null,
                derivedStatus: "idle",
                isRunning: false,
                waitingElicitationCount: 0,
                diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
                checksStale: false,
                reviewStale: false,
              },
              activeRun: null,
              preview: { taskId: remoteTaskId, state: "idle" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname === `/api/tasks/${remoteTaskId}/diff`) {
          return new Response(
            JSON.stringify({
              taskId: remoteTaskId,
              codeRoot: "/home/wsl/demo",
              isWorktree: false,
              branch: "main",
              baseBranch: "main",
              baseHead: null,
              observation: { files: [], patch: "", truncated: false, untrackedFiles: [] },
              diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
              wipCheckpoints: [],
              remoteProvider: null,
              remoteRepo: null,
              suggestedCommitMessage: "",
              suggestedPrTitle: "",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname === "/api/project") {
          return new Response(
            JSON.stringify({
              initialized: true,
              root: "/home/wsl/demo",
              project: {
                schemaVersion: 1,
                projectId: "demo",
                name: "demo",
                privacyMode: "local",
                outputLanguage: "zh-CN",
              },
              currentBranch: "main",
              defaultBranch: "main",
              skills: [],
              activeRuns: [],
              pendingElicitations: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.pathname === "/api/tasks") {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: remoteTaskId,
                  title: "WSL 远端深链任务",
                  status: "open",
                  tier: "standard",
                  branch: "main",
                  worktreePath: "/home/wsl/demo",
                  hasPlan: false,
                  messageCount: 2,
                  queuedCount: 0,
                  checksAllPassed: null,
                  reviewVerdict: null,
                  hasDelivery: false,
                  attentionReason: null,
                  derivedStatus: "idle",
                  isRunning: false,
                  waitingElicitationCount: 0,
                  createdAt: now - 3_000,
                  updatedAt: now - 1_000,
                  diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
      },
    });
    tunnelClient.start();
    await tunnelClient.waitUntilConnected(5_000);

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

      const scopedDeepLink = `${hub.url}/?project=${encodeURIComponent("wsl::demo")}&task=${encodeURIComponent(remoteTaskId)}`;

      // 1. Gateway 401 re-auth round-trip on scoped deep link: first /api/auth/status returns 401 + X-Mgs-Gateway-Auth: required.
      let expireGatewayOnce = true;
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        if (expireGatewayOnce && new URL(req.url()).pathname === "/api/auth/status") {
          expireGatewayOnce = false;
          void req.respond({
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "X-Mgs-Gateway-Auth": "required",
            },
            body: JSON.stringify({ error: { message: "gateway session expired" } }),
          });
          return;
        }
        void req.continue();
      });

      await page.goto(scopedDeepLink, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.body.innerText.includes("网关身份验证已过期"), { timeout: 10_000 });
      // URL must preserve the exact scoped deep link while gated!
      expect(page.url()).toContain("project=wsl%3A%3Ademo");
      expect(page.url()).toContain(`task=${remoteTaskId}`);

      // Click re-verify button -> reloads and restores the exact scoped remote task!
      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded" }),
        page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
            b.textContent?.includes("重新验证"),
          );
          btn?.click();
        }),
      ]);
      await page.waitForSelector('[data-testid="mobile-task-view"]', { timeout: 10_000 });
      await page.waitForFunction(() => document.body.innerText.includes("来自 WSL 远端任务的独有回复"), {
        timeout: 10_000,
      });
      expect(await page.$eval('[data-testid="mobile-task-view"]', (el) => el.textContent ?? "")).not.toContain(
        "本地 Ubuntu 同名项目任务",
      );

      // 2. Missing remote project that shares the local project's ID must show unavailable and NEVER open local project!
      const missingRemoteLink = `${hub.url}/?project=${encodeURIComponent(`wsl::${localProject.id}`)}&task=${encodeURIComponent(localTask.id)}`;
      await page.goto(missingRemoteLink, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="mobile-project-unavailable"]', { timeout: 10_000 });
      expect(await page.$('[data-testid="mobile-task-view"]')).toBeNull();
      const unavailableText = await page.$eval('[data-testid="mobile-project-unavailable"]', (el) => el.textContent ?? "");
      expect(unavailableText).toContain("不可用");
      expect(await page.evaluate(() => document.body.innerText)).not.toContain("这是本机 Ubuntu 的同名任务内容");

      // 3. Invalid remote routes (local:: prefix, task without project) show mobile-route-unavailable and NEVER fall back!
      for (const badSearch of [
        `?project=${encodeURIComponent(`local::${localProject.id}`)}&task=${encodeURIComponent(localTask.id)}`,
        `?task=${encodeURIComponent(localTask.id)}`,
        `?project=a::b::c&task=${encodeURIComponent(localTask.id)}`,
      ]) {
        await page.goto(`${hub.url}/${badSearch}`, { waitUntil: "domcontentloaded" });
        await page.waitForSelector('[data-testid="mobile-route-unavailable"]', { timeout: 10_000 });
        expect(await page.$('[data-testid="mobile-task-view"]')).toBeNull();
        expect(await page.$eval('[data-testid="mobile-route-unavailable"]', (el) => el.textContent ?? "")).toContain(
          "不可用",
        );
      }

      // 4. Remote node goes offline -> scoped link shows unavailable instead of falling back to local same-named "demo"!
      tunnelClient.stop();
      tunnelClient = null;
      await new Promise((r) => setTimeout(r, 250));
      await page.goto(scopedDeepLink, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="mobile-project-unavailable"]', { timeout: 10_000 });
      expect(await page.$('[data-testid="mobile-task-view"]')).toBeNull();
      const offlineText = await page.$eval('[data-testid="mobile-project-unavailable"]', (el) => el.textContent ?? "");
      expect(offlineText).toContain("离线");
      expect(offlineText).toContain("不可用");

      // Return home button cleanly exits unavailable screen to Inbox home.
      await page.click('[data-testid="mobile-unavailable-home-btn"]');
      await page.waitForSelector('[data-testid="mobile-overview"]', { timeout: 10_000 });

      expect(pageErrors).toEqual([]);
    } finally {
      tunnelClient?.stop();
      await browser.close();
    }
  }, 60_000);
});
