import { describe, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { createTask, createTaskWorktree, getTaskDiff, initProject } from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject, resolveHubDir } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen Browser E2E — Unified Diff Naming & Presentation (Issue #22)", () => {
  runTest(
    "desktop Diff view & header pill unify comparison naming, stats, empty state, and narrow-width long-path readability",
    async () => {
      if (!browserEnv) throw new Error("Chromium browser required");
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot, {
        name: "DiffConsistencyDemo",
        automation: { autoCheck: false, autoHeal: false },
      });

      const emptyTask = await createTask(repoRoot, { title: "无变更对照任务" });
      const emptyWt = await createTaskWorktree(repoRoot, emptyTask.id);

      const changedTask = await createTask(repoRoot, { title: "多文件与长路径 Diff 任务" });
      const changedWt = await createTaskWorktree(repoRoot, changedTask.id);
      const wtRoot = changedWt.path!;

      // 1. Modify existing file (adds + deletes)
      fs.writeFileSync(
        path.join(wtRoot, "hello.ts"),
        [
          "export const greeting = 'consistent-diff-v2';",
          "export const longUnwrappedLine = '" + "segment_".repeat(40) + "';",
          "",
        ].join("\n"),
        "utf8",
      );

      // 2. Deeply nested long path file
      const deepRelPath =
        "src/web/components/deeply/nested/workspace/diff/very-long-module-directory-name/UnifiedDiffComparisonInspectorPanel.ts";
      const deepFullPath = path.join(wtRoot, deepRelPath);
      fs.mkdirSync(path.dirname(deepFullPath), { recursive: true });
      fs.writeFileSync(
        deepFullPath,
        [
          "export function describeDiffScope() {",
          `  return "${"long_payload_chunk_".repeat(22)}";`,
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      // 3. Long (>650 line) file to test windowing & multi-file navigation
      const longRelPath = "src/generated/large_fixture.ts";
      const longFullPath = path.join(wtRoot, longRelPath);
      fs.mkdirSync(path.dirname(longFullPath), { recursive: true });
      fs.writeFileSync(
        longFullPath,
        Array.from({ length: 640 }, (_, i) => `export const entry_${i} = ${i};`).join("\n") + "\n",
        "utf8",
      );

      // Capture ground-truth comparison data from core engine
      const expectedEmptyDiff = await getTaskDiff(repoRoot, emptyTask.id);
      const expectedChangedDiff = await getTaskDiff(repoRoot, changedTask.id);
      expect(expectedEmptyDiff.observation.files).toHaveLength(0);
      expect(expectedChangedDiff.observation.files.map((f) => f.path).sort()).toEqual(
        [deepRelPath, "hello.ts", longRelPath].sort(),
      );

      const executor = new HubExecutor({
        initialHarnesses: [],
        driverRegistry: new RunDriverRegistry([]),
      });
      const server = await startMangosteenServer({
        root: repoRoot,
        port: 0,
        hubMode: false,
        writeDiscovery: false,
        executor,
      });
      handles.push(server);

      const puppeteer = (await import(browserEnv.puppeteerPath)).default;
      const browser = await puppeteer.launch({
        executablePath: browserEnv.chromePath,
        headless: browserEnv.headless,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });

      const pageErrors: string[] = [];
      try {
        const page: Page = await browser.newPage();
        await page.setViewport({ width: 1600, height: 900 });
        page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

        await page.goto(server.url, { waitUntil: "networkidle0" });
        await page.waitForSelector(`[data-testid="sidebar-task-${emptyTask.id}"]`, { timeout: 10_000 });

        // --- A. Empty-diff state ---
        await page.click(`[data-testid="sidebar-task-${emptyTask.id}"]`);
        await page.waitForSelector('[data-testid="toggle-right-panel-btn"]', { timeout: 10_000 });
        expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();

        await page.click('[data-testid="toggle-right-panel-btn"]');
        await page.waitForSelector('[data-testid="task-diff-empty"]', { timeout: 10_000 });

        const emptyComparison = await page.$eval(
          '[data-testid="task-diff-comparison"]',
          (el) => el.getAttribute("title") ?? "",
        );
        expect(emptyComparison).toBe(`基准 main → 当前 ${emptyWt.branch} · 工作区`);
        expect(
          await page.$eval('[data-testid="task-diff-file-count"]', (el) => el.textContent?.trim()),
        ).toBe("0 个文件");
        expect(await page.$('[data-testid="task-diff-stats"]')).toBeNull();
        const emptyText = await page.$eval('[data-testid="task-diff-empty"]', (el) => el.textContent ?? "");
        expect(emptyText).toContain("暂无代码变更");
        expect(emptyText).toContain(`基准 main → 当前 ${emptyWt.branch} · 工作区`);

        // Close panel so header pill can be inspected on the changed task
        await page.click('[data-testid="toggle-right-panel-btn"]');

        // --- B. With-diff state (desktop wide) ---
        await page.click(`[data-testid="sidebar-task-${changedTask.id}"]`);
        await page.waitForSelector('[data-testid="header-diff-pill"]', { timeout: 10_000 });

        const pillMeta = await page.$eval('[data-testid="header-diff-pill"]', (el) => ({
          text: el.textContent?.trim() ?? "",
          title: el.getAttribute("title") ?? "",
        }));
        expect(pillMeta.text).toContain(`+${expectedChangedDiff.diffStats.additions}`);
        expect(pillMeta.text).toContain(`−${expectedChangedDiff.diffStats.deletions}`);
        expect(pillMeta.title).toContain(`基准 main → 当前 ${changedWt.branch} · 工作区`);
        expect(pillMeta.title).toContain("3 个文件");

        await page.click('[data-testid="header-diff-pill"]');
        await page.waitForSelector('[data-testid="task-diff-nav"]', { visible: true, timeout: 10_000 });

        // Verify comparison header & aligned file count / +/- stats
        const changedComparison = await page.$eval(
          '[data-testid="task-diff-comparison"]',
          (el) => el.getAttribute("title") ?? "",
        );
        expect(changedComparison).toBe(`基准 main → 当前 ${changedWt.branch} · 工作区`);
        expect(
          await page.$eval('[data-testid="task-diff-file-count"]', (el) => el.textContent?.trim()),
        ).toBe("3 个文件");
        const toolbarStats = await page.$eval(
          '[data-testid="task-diff-stats"]',
          (el) => el.textContent?.trim() ?? "",
        );
        expect(toolbarStats).toContain(`+${expectedChangedDiff.diffStats.additions}`);
        expect(toolbarStats).toContain(`−${expectedChangedDiff.diffStats.deletions}`);

        // Verify single-file navigation + inline comment flow remain intact
        await page.click(`[data-testid="task-diff-nav"] button[aria-label="hello.ts"]`);
        await page.waitForFunction(
          () => document.querySelector('[data-testid="task-diff-patch"]')?.textContent?.includes("consistent-diff-v2"),
          { timeout: 10_000 },
        );
        await page.click('[data-testid="task-diff-line-comment-btn"]');
        await page.waitForSelector('[data-testid="task-diff-line-comment-editor"]', { visible: true });
        await page.type('[data-testid="task-diff-line-comment-editor"] textarea', "确认长行可读性");
        await page.click('[data-testid="task-diff-line-comment-save"]');
        await page.waitForSelector('[data-testid="task-diff-comments-bar"]', { visible: true });

        // Verify long file window truncation & expand still works
        await page.click(`[data-testid="task-diff-nav"] button[aria-label="${longRelPath}"]`);
        await page.waitForSelector('[data-testid="task-diff-expand-lines"]', { visible: true, timeout: 10_000 });
        await page.click('[data-testid="task-diff-expand-lines"]');
        await page.waitForSelector('[data-testid="task-diff-expand-lines"]', { hidden: true });

        // --- C. Narrow-width (390px) & deeply nested long-path check (pinned to DesktopShell) ---
        // Pin shell preference to desktop so resizing to 390px exercises Desktop RightPanel's narrow picker fallback.
        await page.evaluate(() => window.localStorage.setItem("mgs.shellPreference.v1", "desktop"));
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#mgs-right-panel-toggle", { timeout: 10_000 });
        await page.click("#mgs-right-panel-toggle");
        await page.waitForSelector('[data-testid="task-diff-nav"]', { timeout: 10_000 });
        await page.click('[data-testid="sidebar-collapse-btn"]');
        await page.setViewport({ width: 390, height: 844 });
        await page.waitForSelector('[data-testid="task-diff-picker"]', { visible: true, timeout: 10_000 });
        expect(
          await page.$eval('[data-testid="task-diff-picker"]', (el) => el.textContent?.trim()),
        ).toContain("3 个文件");

        // Open picker and select the deeply nested long path file
        await page.click('[data-testid="task-diff-picker"]');
        const searchSel = '[data-slot="popover-popup"] input[aria-label="搜索变更文件"]';
        await page.waitForSelector(searchSel, { visible: true, timeout: 5_000 });
        await page.type(searchSel, "UnifiedDiffComparisonInspectorPanel");
        await page.keyboard.press("Enter");
        await page.waitForSelector(searchSel, { hidden: true });
        await page.waitForFunction(
          () =>
            document
              .querySelector('[data-testid="task-diff-selected"] [title]')
              ?.getAttribute("title")
              ?.includes("UnifiedDiffComparisonInspectorPanel.ts"),
          { timeout: 10_000 },
        );

        // Assert zero horizontal overflow in comparison header, toolbar, and key controls unclipped
        const narrowLayout = await page.evaluate(() => {
          const panel = document.getElementById("mgs-right-panel")!;
          const panelRect = panel.getBoundingClientRect();
          const cmp = document.querySelector<HTMLElement>('[data-testid="task-diff-comparison"]')!;
          const toolbar = document.querySelector<HTMLElement>(".task-diff-toolbar")!;
          const patch = document.querySelector<HTMLElement>('[data-testid="task-diff-patch"]')!;
          const controls = [
            panel.querySelector<HTMLElement>('button[aria-label="上一个文件"]'),
            panel.querySelector<HTMLElement>('button[aria-label="下一个文件"]'),
            panel.querySelector<HTMLElement>('button[aria-label="自动换行"]'),
            panel.querySelector<HTMLElement>('button[aria-label="引用该文件到输入框"]'),
            panel.querySelector<HTMLElement>('button[aria-label="刷新 Diff"]'),
          ];
          const allControlsInside = controls.every((btn) => {
            if (!btn) return false;
            const r = btn.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.left >= panelRect.left - 1 && r.right <= panelRect.right + 1;
          });
          return {
            docOverflow: document.documentElement.scrollWidth - window.innerWidth,
            cmpOverflow: cmp.scrollWidth - cmp.clientWidth,
            toolbarOverflow: toolbar.scrollWidth - toolbar.clientWidth,
            patchScrollableUnwrapped: patch.scrollWidth > patch.clientWidth,
            allControlsInside,
          };
        });
        expect(narrowLayout.docOverflow).toBeLessThanOrEqual(1);
        expect(narrowLayout.cmpOverflow).toBeLessThanOrEqual(1);
        expect(narrowLayout.toolbarOverflow).toBeLessThanOrEqual(1);
        expect(narrowLayout.patchScrollableUnwrapped).toBe(true);
        expect(narrowLayout.allControlsInside).toBe(true);

        // Toggle wrap on narrow screen -> long line wraps inside patch without horizontal scroll
        await page.click('#mgs-right-panel button[aria-label="自动换行"]');
        await page.waitForFunction(() => {
          const patch = document.querySelector<HTMLElement>('[data-testid="task-diff-patch"]');
          return Boolean(patch && patch.scrollWidth <= patch.clientWidth + 1);
        });

        expect(pageErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    60_000,
  );

  runTest(
    "remote mobile Diff drawer unifies comparison naming, stats, empty state, and narrow-width long-path readability",
    async () => {
      if (!browserEnv) throw new Error("Chromium browser required");
      const root = makeTempGitRepo();
      const dir = resolveHubDir();
      await initProject(root, { name: "RemoteDiffDemo" });
      const project = registerHubProject(root).project;

      // Task 1: clean worktree (empty diff)
      const emptyTask = await createTask(root, { title: "远程无变更任务" });
      const emptyWt = await createTaskWorktree(root, emptyTask.id);

      // Task 2: worktree with multiple files + long nested path + long diff line
      const changedTask = await createTask(root, { title: "远程多文件 Diff 任务" });
      const changedWt = await createTaskWorktree(root, changedTask.id);
      const deepRelPath =
        "packages/remote/components/extremely/nested/directory/RemoteDiffMobileDrawerInspector.ts";
      const deepFullPath = path.join(changedWt.path!, deepRelPath);
      fs.mkdirSync(path.dirname(deepFullPath), { recursive: true });
      fs.writeFileSync(
        deepFullPath,
        `export const remoteLongLine = "${"remote_diff_token_".repeat(20)}";\n`,
        "utf8",
      );
      fs.writeFileSync(path.join(changedWt.path!, "hello.ts"), "export const greeting = 'remote-updated';\n", "utf8");

      const expectedChangedDiff = await getTaskDiff(root, changedTask.id);
      expect(expectedChangedDiff.diffStats.filesChanged).toBe(2);

      const hub = await startMangosteenServer({
        hubMode: true,
        root,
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

        // Open changed task directly via deep link on mobile viewport -> MobileShell
        await page.goto(`${hub.url}/?project=${encodeURIComponent(project.id)}&task=${encodeURIComponent(changedTask.id)}`, {
          waitUntil: "domcontentloaded",
        });
        await page.waitForSelector('[data-testid="mobile-artifact-trigger"]', { timeout: 10_000 });

        // --- A. Mobile With-Diff state ---
        await page.click('[data-testid="mobile-artifact-trigger"]');
        await page.waitForSelector('[data-testid="mobile-diff-comparison"]', { timeout: 10_000 });

        const mobileChangedCmp = await page.$eval(
          '[data-testid="mobile-diff-comparison"]',
          (el) => el.getAttribute("title") ?? "",
        );
        expect(mobileChangedCmp).toBe(`基准 main → 当前 ${changedWt.branch} · 工作区`);
        expect(
          await page.$eval('[data-testid="mobile-diff-file-count"]', (el) => el.textContent?.trim()),
        ).toBe("2 个文件");
        const mobileStatsText = await page.$eval(
          '[data-testid="mobile-diff-stats"]',
          (el) => el.textContent?.trim() ?? "",
        );
        expect(mobileStatsText).toContain(`+${expectedChangedDiff.diffStats.additions}`);
        expect(mobileStatsText).toContain(`−${expectedChangedDiff.diffStats.deletions}`);

        // Expand the deeply nested long path file & check layout / wrap toggle
        const deepBtnHandle = await page.evaluateHandle((targetPath) => {
          const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-diff-files"] button'));
          return buttons.find((b) => b.textContent?.includes(targetPath)) ?? null;
        }, deepRelPath);
        const deepBtn = deepBtnHandle.asElement();
        expect(deepBtn).not.toBeNull();
        await (deepBtn as unknown as { click: () => Promise<void> }).click();
        await page.waitForSelector('[data-testid="mobile-diff-patch"]', { timeout: 10_000 });

        const mobileLayoutBeforeWrap = await page.evaluate(() => {
          const container = document.querySelector<HTMLElement>('[data-testid="mobile-diff-files"]')!;
          const cmp = document.querySelector<HTMLElement>('[data-testid="mobile-diff-comparison"]')!;
          const pre = document.querySelector<HTMLElement>('[data-testid="mobile-diff-patch"]')!;
          return {
            docOverflow: document.documentElement.scrollWidth - window.innerWidth,
            containerOverflow: container.scrollWidth - container.clientWidth,
            cmpOverflow: cmp.scrollWidth - cmp.clientWidth,
            preHasHorizontalScroll: pre.scrollWidth > pre.clientWidth,
          };
        });
        expect(mobileLayoutBeforeWrap.docOverflow).toBeLessThanOrEqual(1);
        expect(mobileLayoutBeforeWrap.containerOverflow).toBeLessThanOrEqual(1);
        expect(mobileLayoutBeforeWrap.cmpOverflow).toBeLessThanOrEqual(1);
        expect(mobileLayoutBeforeWrap.preHasHorizontalScroll).toBe(true);

        // Toggle wrap on mobile drawer -> long line wraps inside <pre>
        await page.click('[data-testid="mobile-diff-wrap-toggle"]');
        await page.waitForFunction(() => {
          const pre = document.querySelector<HTMLElement>('[data-testid="mobile-diff-patch"]');
          return Boolean(pre && pre.getAttribute("data-wrap") === "true" && pre.scrollWidth <= pre.clientWidth + 1);
        });
        await page.click('[aria-label="关闭面板"]');
        await page.waitForSelector('[data-testid="mobile-diff-files"]', { hidden: true });

        // --- B. Mobile Empty-Diff state ---
        await page.goto(`${hub.url}/?project=${encodeURIComponent(project.id)}&task=${encodeURIComponent(emptyTask.id)}`, {
          waitUntil: "domcontentloaded",
        });
        await page.waitForSelector('[data-testid="mobile-artifact-trigger"]', { timeout: 10_000 });
        await page.click('[data-testid="mobile-artifact-trigger"]');
        await page.waitForSelector('[data-testid="mobile-diff-empty"]', { timeout: 10_000 });

        const mobileEmptyCmp = await page.$eval(
          '[data-testid="mobile-diff-comparison"]',
          (el) => el.getAttribute("title") ?? "",
        );
        expect(mobileEmptyCmp).toBe(`基准 main → 当前 ${emptyWt.branch} · 工作区`);
        expect(
          await page.$eval('[data-testid="mobile-diff-file-count"]', (el) => el.textContent?.trim()),
        ).toBe("0 个文件");
        expect(await page.$('[data-testid="mobile-diff-stats"]')).toBeNull();
        const mobileEmptyText = await page.$eval(
          '[data-testid="mobile-diff-empty"]',
          (el) => el.textContent ?? "",
        );
        expect(mobileEmptyText).toContain("暂无代码变更");
        expect(mobileEmptyText).toContain(`基准 main → 当前 ${emptyWt.branch} · 工作区`);

        expect(pageErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    60_000,
  );
});
