import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { createTask, createTaskWorktree, initProject } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("RunsTab execution history hierarchy browser regression", () => {
  runTest(
    "renders timestamps, failure/result summaries, handoff linkage, expanded full details, and zero horizontal overflow at narrow widths",
    async () => {
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot, {
        name: "RunsTabDemo",
        automation: { autoCheck: false, autoHeal: false },
      });
      const task = await createTask(repoRoot, { title: "RunsTab Hierarchy Verification" });
      await createTaskWorktree(repoRoot, task.id);

      const runsDir = path.join(repoRoot, ".mangosteen", "tasks", task.id, "runs");
      fs.mkdirSync(runsDir, { recursive: true });

      const run1Id = "run-m9x3k12a-aaa111";
      const run2Id = "run-m9x3k12a-bbb222";
      const run3Id = "run-m9x3k12a-ccc333";
      const run4Id = "run-m9x3k12a-ddd444";

      fs.writeFileSync(path.join(runsDir, `${run1Id}.log`), "run-1 succeeded log output\n", "utf8");
      fs.writeFileSync(path.join(runsDir, `${run2Id}.log`), "run-2 failed raw stderr output\n", "utf8");
      fs.writeFileSync(path.join(runsDir, `${run3Id}.log`), "run-3 cancelled log output\n", "utf8");
      fs.writeFileSync(path.join(runsDir, `${run4Id}.log`), "run-4 running log output\n", "utf8");
      fs.writeFileSync(
        path.join(runsDir, `${run2Id}.trace.jsonl`),
        `${JSON.stringify({ seq: 1, ts: Date.now() - 40_000, type: "run.error", message: "trace error detail" })}\n`,
        "utf8",
      );

      const longTailMarker = "FULL_UNTRUNCATED_ERROR_TAIL_MARKER_98765";
      const longErrorSummary = `Context window exceeded while processing src/very/long/nested/module/${"segment/".repeat(18)}file.ts\nSecond line details: ${longTailMarker}`;

      const now = Date.now();
      const executor = new HubExecutor({
        initialHarnesses: [],
        driverRegistry: new RunDriverRegistry([]),
      });
      const server = await startMangosteenServer({
        root: repoRoot,
        hubMode: false,
        port: 0,
        writeDiscovery: false,
        executor,
      });
      handles.push(server);

      // Seed runs after startup so startup orphan-run recovery does not mutate the synthetic `running` fixture.
      const taskPath = path.join(repoRoot, ".mangosteen", "tasks", task.id, "task.json");
      const taskJson = JSON.parse(fs.readFileSync(taskPath, "utf8")) as { runs: unknown[] };
      taskJson.runs.push(
        {
          id: run1Id,
          taskId: task.id,
          action: "plan",
          harness: "codex",
          model: "gpt-5",
          status: "succeeded",
          startedAt: now - 180_000,
          endedAt: now - 172_500,
          exitCode: 0,
          durationMs: 7500,
          logPath: `runs/${run1Id}.log`,
          handoffMode: "first_run",
          codeChanged: true,
          usage: {
            inputTokens: 6000,
            uncachedInputTokens: 3000,
            cacheReadTokens: 3000,
            cacheWriteTokens: 0,
            outputTokens: 1200,
            reasoningTokens: 0,
            totalTokens: 7200,
          },
        },
        {
          id: run2Id,
          taskId: task.id,
          action: "heal",
          harness: "agy",
          model: "claude-sonnet-4-6-with-very-long-variant-name-20261228",
          status: "failed",
          startedAt: now - 90_000,
          endedAt: now - 65_000,
          exitCode: 1,
          durationMs: 25_000,
          logPath: `runs/${run2Id}.log`,
          tracePath: `runs/${run2Id}.trace.jsonl`,
          handoffMode: "fresh_handoff",
          parentRunId: run1Id,
          failureCategory: "context_overflow",
          errorSummary: longErrorSummary,
          codeChanged: false,
        },
        {
          id: run3Id,
          taskId: task.id,
          action: "review",
          harness: "codex",
          model: "gpt-5",
          status: "cancelled",
          startedAt: now - 40_000,
          endedAt: now - 37_200,
          exitCode: null,
          durationMs: 2800,
          logPath: `runs/${run3Id}.log`,
          errorSummary: "已手动停止",
        },
        {
          id: run4Id,
          taskId: task.id,
          action: "turn",
          harness: "codex",
          model: "gpt-5",
          status: "running",
          startedAt: now - 5_000,
          endedAt: null,
          exitCode: null,
          durationMs: 0,
          logPath: `runs/${run4Id}.log`,
          handoffMode: "native_resume",
          parentRunId: run2Id,
        },
      );
      fs.writeFileSync(taskPath, JSON.stringify(taskJson, null, 2), "utf8");

      const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
      const browser = await puppeteer.launch({
        executablePath: browserEnv!.chromePath,
        headless: browserEnv!.headless,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });

      const pageErrors: string[] = [];
      try {
        const page: Page = await browser.newPage();
        await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
        await page.setViewport({ width: 1280, height: 900 });
        page.on("pageerror", (err) => {
          pageErrors.push(err instanceof Error ? err.message : String(err));
        });

        await page.goto(server.url, { waitUntil: "networkidle0" });
        await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
        await page.click(`[data-testid="sidebar-task-${task.id}"]`);
        await page.waitForSelector('[data-testid="toggle-right-panel-btn"]', { timeout: 10_000 });
        await page.click('[data-testid="toggle-right-panel-btn"]');
        await page.waitForSelector('[data-testid="right-tab-audit"]', { timeout: 10_000 });
        await page.click('[data-testid="right-tab-audit"]');
        await page.waitForSelector('[data-testid="right-tab-runs"]', { timeout: 10_000 });
        await page.click('[data-testid="right-tab-runs"]');
        await page.waitForSelector('[data-testid="run-tree"]', { timeout: 10_000 });

        // 1. Verify visible collapsed hierarchy before expanding anything
        const collapsedState = await page.evaluate(
          ({ r1, r2, r3, r4 }) => {
            const text = (sel: string) => document.querySelector(sel)?.textContent?.trim() ?? null;
            const title = (sel: string) => document.querySelector(sel)?.getAttribute("title") ?? null;
            return {
              r1Status: text(`[data-testid="run-status-${r1}"]`),
              r1Time: text(`[data-testid="run-time-${r1}"]`),
              r1TimeTitle: title(`[data-testid="run-time-${r1}"]`),
              r1Handoff: text(`[data-testid="run-handoff-${r1}"]`),
              r1CodeChanged: text(`[data-testid="run-code-changed-${r1}"]`),
              r2Status: text(`[data-testid="run-status-${r2}"]`),
              r2Handoff: text(`[data-testid="run-handoff-${r2}"]`),
              r2Parent: text(`[data-testid="run-parent-${r2}"]`),
              r2FailureCat: text(`[data-testid="run-failure-category-${r2}"]`),
              r2Summary: text(`[data-testid="run-error-summary-${r2}"]`),
              r2CodeChanged: text(`[data-testid="run-code-changed-${r2}"]`),
              r3Status: text(`[data-testid="run-status-${r3}"]`),
              r3Summary: text(`[data-testid="run-error-summary-${r3}"]`),
              r3Handoff: text(`[data-testid="run-handoff-${r3}"]`),
              r3Parent: text(`[data-testid="run-parent-${r3}"]`),
              r4Status: text(`[data-testid="run-status-${r4}"]`),
              r4Handoff: text(`[data-testid="run-handoff-${r4}"]`),
              r4Parent: text(`[data-testid="run-parent-${r4}"]`),
              r4TimeTitle: title(`[data-testid="run-time-${r4}"]`),
            };
          },
          { r1: run1Id, r2: run2Id, r3: run3Id, r4: run4Id },
        );

        expect(collapsedState.r1Status).toBe("成功");
        expect(collapsedState.r1Time).toMatch(/^\d{2}:\d{2}:\d{2}$/);
        expect(collapsedState.r1TimeTitle).toContain("开始 ");
        expect(collapsedState.r1TimeTitle).toContain("结束 ");
        expect(collapsedState.r1Handoff).toBe("首次运行");
        expect(collapsedState.r1CodeChanged).toBe("代码已变更");

        expect(collapsedState.r2Status).toBe("失败");
        expect(collapsedState.r2Handoff).toBe("Fresh Handoff");
        expect(collapsedState.r2Parent).toBe("接续 #1");
        expect(collapsedState.r2FailureCat).toBe("上下文超限");
        expect(collapsedState.r2Summary).toContain("Context window exceeded");
        expect(collapsedState.r2Summary).toContain("…");
        expect(collapsedState.r2Summary).not.toContain(longTailMarker);
        expect(collapsedState.r2CodeChanged).toBe("无代码改动");

        expect(collapsedState.r3Status).toBe("已取消");
        expect(collapsedState.r3Summary).toBe("已手动停止");
        expect(collapsedState.r3Handoff).toBeNull();
        expect(collapsedState.r3Parent).toBeNull();

        expect(collapsedState.r4Status).toBe("进行中");
        expect(collapsedState.r4Handoff).toBe("原生续聊");
        expect(collapsedState.r4Parent).toBe("接续 #2");
        expect(collapsedState.r4TimeTitle).toContain("进行中");

        // 2. Expand run-2 and verify full untruncated error detail + 步骤 / 日志 switch
        await page.click(`[data-testid="run-tree-row-${run2Id}"] button`);
        await page.waitForSelector(`[data-testid="run-expanded-error-${run2Id}"]`, { timeout: 10_000 });
        const expandedError = await page.$eval(
          `[data-testid="run-expanded-error-${run2Id}"]`,
          (el) => el.textContent ?? "",
        );
        expect(expandedError).toContain(longTailMarker);

        // tracePath exists -> defaults to steps mode, then switch to log mode
        await page.waitForSelector(`[data-testid="run-mode-steps-${run2Id}"][data-checked]`, { timeout: 5_000 });
        await page.click(`[data-testid="run-mode-log-${run2Id}"]`);
        await page.waitForFunction(
          (id: string) =>
            (document.querySelector(`[data-testid="run-tree-row-${id}"] pre`)?.textContent ?? "").includes(
              "run-2 failed raw stderr output",
            ),
          { timeout: 10_000 },
          run2Id,
        );

        // 3. Narrow desktop right panel (360px min width) overflow check
        await page.focus(".right-panel-resizer");
        await page.keyboard.press("Home");
        await page.waitForFunction(() => {
          const panel = document.getElementById("mgs-right-panel");
          return Boolean(panel && panel.getBoundingClientRect().width <= 370);
        }, { timeout: 5_000 });
        const narrowPanelOverflow = await page.evaluate(() => {
          const tree = document.querySelector('[data-testid="run-tree"]') as HTMLElement | null;
          const viewport = tree?.closest('[data-slot="scroll-area-viewport"]') as HTMLElement | null;
          return {
            treeOverflow: tree ? tree.scrollWidth - tree.clientWidth : -1,
            viewportOverflow: viewport ? viewport.scrollWidth - viewport.clientWidth : -1,
          };
        });
        expect(narrowPanelOverflow.treeOverflow).toBeLessThanOrEqual(1);
        expect(narrowPanelOverflow.viewportOverflow).toBeLessThanOrEqual(1);

        // 4. Narrow mobile viewport (390px) overflow check in both light and dark themes
        await page.setViewport({ width: 390, height: 844 });
        await page.waitForFunction(() => window.innerWidth === 390, { timeout: 5_000 });

        for (const theme of ["light", "dark"] as const) {
          await page.evaluate((nextTheme) => {
            document.documentElement.setAttribute("data-theme", nextTheme);
          }, theme);
          const overflow = await page.evaluate(() => {
            const tree = document.querySelector('[data-testid="run-tree"]') as HTMLElement | null;
            const viewport = tree?.closest('[data-slot="scroll-area-viewport"]') as HTMLElement | null;
            return {
              treeOverflow: tree ? tree.scrollWidth - tree.clientWidth : -1,
              viewportOverflow: viewport ? viewport.scrollWidth - viewport.clientWidth : -1,
            };
          });
          expect(overflow.treeOverflow).toBeLessThanOrEqual(1);
          expect(overflow.viewportOverflow).toBeLessThanOrEqual(1);
        }

        expect(pageErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    45_000,
  );
});
