import { describe, expect } from "bun:test";
import type { Page } from "puppeteer-core";
import { createTask, enqueueTurn, initProject } from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

function makeHarness(
  id: "codex" | "agy",
  label: string,
  modelId: string,
  tier: "sota" | "balanced" = "sota",
): HarnessInfo {
  return {
    id,
    label,
    subscription: "test",
    installed: true,
    executable: process.execPath,
    defaultModel: modelId,
    models: [{ id: modelId, label: modelId, tier, source: "detected" }],
    detectedAt: Date.now(),
  };
}

describe("Mangosteen v7.1 Browser E2E — Recovery Banner, Cooldown Badges & Context Inspector", () => {
  runTest("renders recovery banner, cooldown badge, Context tab preview/history, and one-click failover", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "V71BrowserDemo",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "v7.1 恢复与上下文审查" });

    const launchedTargets: Array<{ harness: string; model: string }> = [];
    let turnNum = 0;

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        displayCommand: "mock-v71",
        stdioPipe: true,
      }),
      capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        turnNum += 1;
        launchedTargets.push({ harness: options.harness, model: options.model });
        const currentTurn = turnNum;
        const done = (async () => {
          if (currentTurn === 1) {
            options.onSessionId("sess-codex-v71");
            options.onReplyText("第一轮已完成初步分析。");
            return { exitCode: 0 };
          }
          if (currentTurn === 2 && options.harness === "codex") {
            return { exitCode: 1, errorMessage: "insufficient_quota: monthly usage limit reached" };
          }
          options.onSessionId("sess-agy-v71");
          options.onReplyText("已通过备用模型 AGY 顺利接力完成任务！");
          return { exitCode: 0 };
        })();
        return {
          driverId: "mock",
          capabilities: { steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [
        makeHarness("codex", "Codex", "gpt-5.4", "sota"),
        makeHarness("agy", "Antigravity", "gemini-3.1-pro-high", "sota"),
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });

    // Run turn 1 (succeeds & establishes native Codex session), then turn 2 (fails with quota_exhausted -> cooldown).
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "请分析当前仓库架构",
      runnerOverride: { harness: "codex", model: "gpt-5.4" },
    });
    const waitIdle = async () => {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        if (!executor.isTaskBusy(repoRoot, task.id)) {
          await Bun.sleep(30);
          if (!executor.isTaskBusy(repoRoot, task.id)) return;
        }
        await Bun.sleep(20);
      }
      throw new Error("Timed out waiting for executor idle");
    };
    await waitIdle();

    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "继续实现剩余部分",
      runnerOverride: { harness: "codex", model: "gpt-5.4" },
    });
    await waitIdle();
    await enqueueTurn(repoRoot, task.id, { text: "顺便补充文档", mode: "auto" });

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
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(`${server.url}/?task=${encodeURIComponent(task.id)}`, { waitUntil: "networkidle0" });

      // 1. Recovery Banner appears with quota_exhausted category, one-click failover button & queue controls.
      await page.waitForSelector('[data-testid="task-recovery-banner"]');
      const bannerCategory = await page.$eval(
        '[data-testid="task-recovery-banner"]',
        (el) => el.getAttribute("data-failure-category"),
      );
      expect(bannerCategory).toBe("quota_exhausted");
      const bannerText = await page.$eval('[data-testid="task-recovery-banner"]', (el) => el.textContent ?? "");
      expect(bannerText).toContain("额度已耗尽");
      expect(bannerText).toContain("换模型继续");
      expect(bannerText).toContain("gemini-3.1-pro-high");
      expect(bannerText).toContain("继续执行队列 (1)");

      // 2. Composer model trigger shows cooldown indicator for cooling codex model.
      await page.waitForSelector('[data-testid="composer-model-btn"]');
      const modelBtnText = await page.$eval('[data-testid="composer-model-btn"]', (el) => el.textContent ?? "");
      expect(modelBtnText).toContain("冷却");

      // 3. Open RightPanel: 上下文 tab is always visible, defaults to 变更 (zero preview requests until opened), and caches across tab switches.
      let contextPreviewRequests = 0;
      const onRequest = (req: { url: () => string }) => {
        if (req.url().includes("/context/preview")) contextPreviewRequests += 1;
      };
      page.on("request", onRequest);

      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForSelector('[data-testid="right-tab-context"]');
      expect(await page.$eval('[data-testid="right-tab-diff"]', (el) => el.textContent?.trim())).toContain("变更");
      expect(await page.$eval('[data-testid="right-tab-checks"]', (el) => el.textContent?.trim())).toBe("检查");
      expect(await page.$eval('[data-testid="right-tab-context"]', (el) => el.textContent?.trim())).toBe("上下文");
      expect(await page.$eval('[data-testid="right-tab-terminal"]', (el) => el.textContent?.trim())).toBe("终端");
      expect(await page.$eval('[data-testid="right-tab-runs"]', (el) => el.textContent?.trim())).toBe("运行");
      // Opening right panel defaults to Diff tab -> zero /context/preview requests.
      expect(contextPreviewRequests).toBe(0);

      await page.click('[data-testid="right-tab-context"]');
      await page.waitForSelector('[data-testid="context-inspector-tab"]');
      await page.waitForSelector('[data-testid="context-handoff-mode-badge"]');
      const requestsAfterFirstOpen = contextPreviewRequests;
      expect(requestsAfterFirstOpen).toBe(1);

      // Switching away and back on the same revision serves from TanStack Query cache without refetching.
      await page.click('[data-testid="right-tab-diff"]');
      await page.click('[data-testid="right-tab-context"]');
      await page.waitForSelector('[data-testid="context-handoff-mode-badge"]');
      expect(contextPreviewRequests).toBe(requestsAfterFirstOpen);
      page.off("request", onRequest);

      // Default preview targets codex/gpt-5.4 which has a healthy native session -> 原生续聊.
      const sameModelBadge = await page.$eval(
        '[data-testid="context-handoff-mode-badge"]',
        (el) => el.textContent?.trim() ?? "",
      );
      expect(sameModelBadge).toBe("原生续聊");

      // Switch preview model selector to agy::gemini-3.1-pro-high -> Fresh Handoff preview!
      await page.select('[data-testid="context-preview-model-select"]', "agy::gemini-3.1-pro-high");
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="context-handoff-mode-badge"]')?.textContent?.trim() ===
          "Fresh Handoff",
      );
      const sectionsCount = await page.$$eval(
        '[data-testid="context-sections-list"] > div',
        (els) => els.length,
      );
      expect(sectionsCount).toBeGreaterThan(0);

      // Switch to History Run mode and confirm persisted .context.json loads.
      await page.click('[data-testid="context-mode-history"]');
      await page.waitForSelector('[data-testid="context-history-run-select"]');
      await page.waitForSelector('[data-testid="context-handoff-reason"]');
      const historyReason = await page.$eval(
        '[data-testid="context-handoff-reason"]',
        (el) => el.textContent?.trim() ?? "",
      );
      expect(historyReason.length).toBeGreaterThan(0);

      // 4. Click one-click failover button in TaskRecoveryBanner -> dispatches AGY run and succeeds!
      await page.click('[data-testid="recovery-switch-model-btn"]');
      await page.waitForFunction(
        () => (document.body.textContent ?? "").includes("已通过备用模型 AGY 顺利接力完成任务"),
        { timeout: 10_000 },
      );

      expect(launchedTargets.some((t) => t.harness === "agy" && t.model === "gemini-3.1-pro-high")).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
