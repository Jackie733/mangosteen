import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect } from "bun:test";
import type { HTTPRequest, Page } from "puppeteer-core";
import {
  createTask,
  initProject,
  readTaskState,
  runTaskChecks,
  taskRunsDir,
} from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

function makeHarness(): HarnessInfo {
  return {
    id: "codex",
    label: "Codex",
    subscription: "test",
    billingMode: "subscription",
    installed: true,
    executable: process.execPath,
    defaultModel: "gpt-5.4",
    models: [{ id: "gpt-5.4", label: "gpt-5.4", tier: "sota", source: "detected" }],
    detectedAt: Date.now(),
  };
}

describe("Issue #16 Browser E2E — Hub, ContextTab History, and ChecksTab Log Status States", () => {
  runTest(
    "Gap 1: initial useHubStateQuery shows loading skeleton, first-load error without single-project fallback, and recovers on Retry (desktop + mobile)",
    async () => {
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot, {
        name: "AlphaHubRepo",
        automation: { autoCheck: false, autoHeal: false },
      });
      const executor = new HubExecutor({ initialHarnesses: [makeHarness()] });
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
        // --- Desktop flow: delayed loading -> first-load failure -> retry recovery ---
        const page: Page = await browser.newPage();
        await page.setViewport({ width: 1400, height: 900 });
        page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

        await page.setRequestInterception(true);
        let hubModeControl: "hold-then-fail" | "fail" | "pass" = "hold-then-fail";
        const holdRef: { release: (() => void) | null } = { release: null };
        let taskRequestsWhileHubDown = 0;

        page.on("request", (req: HTTPRequest) => {
          const url = req.url();
          if (url.includes("/api/tasks") && hubModeControl !== "pass") {
            taskRequestsWhileHubDown += 1;
          }
          if (url.includes("/api/hub/state")) {
            if (hubModeControl === "hold-then-fail") {
              hubModeControl = "fail";
              void new Promise<void>((resolve) => {
                holdRef.release = resolve;
              }).then(() =>
                req.respond({
                  status: 503,
                  contentType: "application/json",
                  body: JSON.stringify({ error: { code: "hub_unavailable", message: "Hub 初始化超时" } }),
                }),
              );
              return;
            }
            if (hubModeControl === "fail") {
              void req.respond({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({ error: { code: "hub_unavailable", message: "Hub 初始化超时" } }),
              });
              return;
            }
          }
          void req.continue();
        });

        await page.goto(server.url, { waitUntil: "domcontentloaded" });

        // 1. Initial loading skeleton renders while /api/hub/state is in flight; no single-project fallback.
        await page.waitForSelector('[data-testid="hub-state-loading"]', { timeout: 10_000 });
        const loadingSidebarText = await page.$eval("#mgs-sidebar", (el) => el.textContent ?? "");
        expect(loadingSidebarText).not.toContain("当前项目");
        expect(taskRequestsWhileHubDown).toBe(0);
        expect(
          await page.$eval('[data-testid="sidebar-new-task-btn"]', (el) => (el as HTMLButtonElement).disabled),
        ).toBe(true);

        // 2. Release held request to fail -> first-load error view with role="alert" and Retry button; still no "当前项目".
        holdRef.release?.();
        await page.waitForSelector('[data-testid="hub-state-error"]', { timeout: 10_000 });
        const errorInfo = await page.$eval('[data-testid="hub-state-error"]', (el) => ({
          hasAlertRole: Boolean(el.querySelector('[role="alert"]')),
          text: el.textContent ?? "",
        }));
        expect(errorInfo.hasAlertRole).toBe(true);
        expect(errorInfo.text).toContain("工作台状态加载失败");
        expect(errorInfo.text).toContain("Hub 初始化超时");
        expect(await page.$eval("#mgs-sidebar", (el) => el.textContent ?? "")).not.toContain("当前项目");
        expect(taskRequestsWhileHubDown).toBe(0);
        expect(
          await page.$eval('[data-testid="sidebar-new-task-btn"]', (el) => (el as HTMLButtonElement).disabled),
        ).toBe(true);

        // 3. Switch /api/hub/state to succeed and click Retry -> recovers to real Hub project list.
        hubModeControl = "pass";
        await page.click('[data-testid="hub-state-retry-btn"]');
        await page.waitForFunction(
          () =>
            !document.querySelector('[data-testid="hub-state-error"]') &&
            (document.getElementById("mgs-sidebar")?.textContent ?? "").includes("AlphaHubRepo"),
          { timeout: 10_000 },
        );
        expect(
          await page.$eval('[data-testid="sidebar-new-task-btn"]', (el) => (el as HTMLButtonElement).disabled),
        ).toBe(false);
        await page.close();

        // --- Mobile collapsed-sidebar flow: error recovery banner still visible & recoverable ---
        const mobilePage: Page = await browser.newPage();
        await mobilePage.evaluateOnNewDocument(() => {
          window.localStorage.setItem("mgs.shellPreference.v1", "desktop");
        });
        await mobilePage.setViewport({ width: 390, height: 844 });
        mobilePage.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
        await mobilePage.setRequestInterception(true);
        let mobileFailHub = true;
        mobilePage.on("request", (req: HTTPRequest) => {
          if (req.url().includes("/api/hub/state") && mobileFailHub) {
            void req.respond({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ error: { code: "hub_unavailable", message: "移动端 Hub 连接失败" } }),
            });
            return;
          }
          void req.continue();
        });

        await mobilePage.goto(server.url, { waitUntil: "domcontentloaded" });
        await mobilePage.waitForSelector('[data-testid="mgs-center-stage"] [data-testid="hub-state-error"]', {
          timeout: 10_000,
        });
        mobileFailHub = false;
        await mobilePage.click('[data-testid="mgs-center-stage"] [data-testid="hub-state-retry-btn"]');
        await mobilePage.waitForFunction(
          () => !document.querySelector('[data-testid="hub-state-error"]'),
          { timeout: 10_000 },
        );
        await mobilePage.close();

        expect(pageErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    45_000,
  );

  runTest(
    "Gap 2 & Gap 3: ContextTab history snapshot & ChecksTab check log cover loading, empty, failure, retry recovery, and re-expand retry",
    async () => {
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot, {
        name: "StatesDemo",
        automation: { autoCheck: false, autoHeal: false },
        checks: {
          commands: [
            { id: "chk-log", name: "日志检查", command: "printf 'ALL 14 CHECKS PASSED\\n'" },
            { id: "chk-empty", name: "空输出检查", command: "true" },
          ],
        },
      });
      const task = await createTask(repoRoot, { title: "状态缺口回归验证" });

      let turnCounter = 0;
      const mockDriver: HarnessRunDriver = {
        id: "mock",
        canHandle: () => true,
        resolveSpawn: () => ({
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          displayCommand: "mock-states",
          stdioPipe: true,
        }),
        capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true }),
        attach: (_child, options) => {
          turnCounter += 1;
          const n = turnCounter;
          return {
            driverId: "mock",
            capabilities: { steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true },
            done: (async () => {
              options.onSessionId(`sess-states-${n}`);
              options.onReplyText(`完成第 ${n} 轮`);
              return { exitCode: 0 };
            })(),
            cancel: () => {},
            flush: () => {},
            readReplyTail: () => "",
          };
        },
      };

      const executor = new HubExecutor({
        initialHarnesses: [makeHarness()],
        driverRegistry: new RunDriverRegistry([mockDriver]),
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

      // Turn 1 (we will delete its .context.json to test true null/empty state) & Turn 2 (keeps .context.json).
      await executor.dispatchTaskTurn(repoRoot, task.id, {
        text: "第一轮无快照测试",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });
      await waitIdle();
      await executor.dispatchTaskTurn(repoRoot, task.id, {
        text: "第二轮有快照测试",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });
      await waitIdle();

      // Run real checks to populate latestChecks + log files on disk.
      const checksRun = await runTaskChecks(repoRoot, task.id, { postSystemMessage: false });
      const nonEmptyCheck = checksRun.results.find((r) => r.checkId === "chk-log")!;
      const emptyCheck = checksRun.results.find((r) => r.checkId === "chk-empty")!;
      expect(nonEmptyCheck).toBeDefined();
      expect(emptyCheck).toBeDefined();

      const taskState = readTaskState(repoRoot, task.id);
      const runs = taskState.runs.filter((r) => r.action !== "summarize");
      expect(runs.length).toBe(2);
      const emptyRunId = runs[0]!.id;
      const snapshotRunId = runs[1]!.id;

      // Remove run 1's .context.json so GET /runs/:runId/context legitimately returns { context: null, hasContext: false }.
      const emptyContextFile = path.join(taskRunsDir(repoRoot, task.id), `${emptyRunId}.context.json`);
      if (fs.existsSync(emptyContextFile)) {
        fs.unlinkSync(emptyContextFile);
      }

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

        await page.setRequestInterception(true);
        let contextFailMode: "hold-then-fail" | "fail" | "pass" = "hold-then-fail";
        const contextHoldRef: { release: (() => void) | null } = { release: null };
        let checkLog1Mode: "hold-then-fail" | "fail" | "pass" = "hold-then-fail";
        const check1HoldRef: { release: (() => void) | null } = { release: null };
        let checkLog2Fail = true;
        let checkLog1RequestCount = 0;
        let checkLog2RequestCount = 0;

        page.on("request", (req: HTTPRequest) => {
          const url = req.url();
          if (url.includes(`/runs/${snapshotRunId}/context`)) {
            if (contextFailMode === "hold-then-fail") {
              contextFailMode = "fail";
              void new Promise<void>((resolve) => {
                contextHoldRef.release = resolve;
              }).then(() =>
                req.respond({
                  status: 500,
                  contentType: "application/json",
                  body: JSON.stringify({ error: { code: "io_error", message: "快照文件读取失败" } }),
                }),
              );
              return;
            }
            if (contextFailMode === "fail") {
              void req.respond({
                status: 500,
                contentType: "application/json",
                body: JSON.stringify({ error: { code: "io_error", message: "快照文件读取失败" } }),
              });
              return;
            }
          }

          if (url.includes(`/checks/${nonEmptyCheck.id}/log`)) {
            checkLog1RequestCount += 1;
            if (checkLog1Mode === "hold-then-fail") {
              checkLog1Mode = "fail";
              void new Promise<void>((resolve) => {
                check1HoldRef.release = resolve;
              }).then(() =>
                req.respond({
                  status: 500,
                  contentType: "application/json",
                  body: JSON.stringify({ error: { code: "log_io_error", message: "日志存储暂时不可用" } }),
                }),
              );
              return;
            }
            if (checkLog1Mode === "fail") {
              void req.respond({
                status: 500,
                contentType: "application/json",
                body: JSON.stringify({ error: { code: "log_io_error", message: "日志存储暂时不可用" } }),
              });
              return;
            }
          }

          if (url.includes(`/checks/${emptyCheck.id}/log`)) {
            checkLog2RequestCount += 1;
            if (checkLog2Fail) {
              void req.respond({
                status: 500,
                contentType: "application/json",
                body: JSON.stringify({ error: { code: "log_io_error", message: "空检查日志读取异常" } }),
              });
              return;
            }
          }

          void req.continue();
        });

        await page.goto(`${server.url}/?task=${encodeURIComponent(task.id)}`, { waitUntil: "networkidle0" });
        await page.waitForSelector('[data-testid="toggle-right-panel-btn"]');
        await page.click('[data-testid="toggle-right-panel-btn"]');
        await page.waitForFunction(
          () => {
            const panel = document.getElementById("mgs-right-panel");
            return panel?.dataset.open === "true" && panel.getAnimations().length === 0;
          },
          { timeout: 5_000 },
        );
        await page.waitForSelector('[data-testid="right-tab-audit"]');

        // ==================== GAP 2: ContextTab History ====================
        await page.click('[data-testid="right-tab-audit"]');
        await page.waitForSelector('[data-testid="right-tab-context"]');
        await page.click('[data-testid="right-tab-context"]');
        await page.waitForSelector('[data-testid="context-mode-history"]');
        await page.click('[data-testid="context-mode-history"]');

        // 1. Loading state visible while run context request is held.
        await page.waitForSelector('[data-testid="context-history-loading"]', { timeout: 10_000 });
        expect(await page.$('[data-testid="context-history-empty"]')).toBeNull();

        // 2. Failure renders accessible role="alert" error state (NOT empty state!) with Retry button.
        contextHoldRef.release?.();
        await page.waitForSelector('[data-testid="context-history-error"]', { timeout: 10_000 });
        const ctxErr = await page.$eval('[data-testid="context-history-error"]', (el) => ({
          role: el.getAttribute("role"),
          text: el.textContent ?? "",
        }));
        expect(ctxErr.role).toBe("alert");
        expect(ctxErr.text).toContain("历史上下文快照加载失败");
        expect(ctxErr.text).toContain("快照文件读取失败");
        expect(await page.$('[data-testid="context-history-empty"]')).toBeNull();

        // 3. Click Retry -> recovers cleanly and displays real handoff snapshot.
        contextFailMode = "pass";
        await page.click('[data-testid="context-history-retry-btn"]');
        await page.waitForSelector('[data-testid="context-handoff-decision"]', { timeout: 10_000 });
        expect(await page.$('[data-testid="context-history-error"]')).toBeNull();

        // 4. Switch to run without .context.json -> renders true null empty state ("该 Run 无上下文快照"), NOT error!
        await page.click('[data-testid="context-history-run-select"]');
        await page.waitForSelector(`[data-slot="select-item"][data-value="${emptyRunId}"]`, { timeout: 5_000 });
        await page.click(`[data-slot="select-item"][data-value="${emptyRunId}"]`);
        await page.waitForSelector('[data-testid="context-history-empty"]', { timeout: 10_000 });
        const emptyText = await page.$eval('[data-testid="context-history-empty"]', (el) => el.textContent ?? "");
        expect(emptyText).toContain("该 Run 无上下文快照");
        expect(await page.$('[data-testid="context-history-error"]')).toBeNull();

        // ==================== GAP 3: ChecksTab Logs ====================
        await page.click('[data-testid="right-tab-checks"]');
        await page.waitForSelector(`[data-testid="check-item-toggle-${nonEmptyCheck.id}"]`, { timeout: 10_000 });

        // 1. Expand nonEmptyCheck -> loading spinner visible while held.
        await page.click(`[data-testid="check-item-toggle-${nonEmptyCheck.id}"]`);
        await page.waitForSelector(`[data-testid="check-log-loading-${nonEmptyCheck.id}"]`, { timeout: 10_000 });

        // 2. Fail request -> renders error alert (role="alert") + Retry button, NEVER caches "(无法读取日志)".
        check1HoldRef.release?.();
        await page.waitForSelector(`[data-testid="check-log-error-${nonEmptyCheck.id}"]`, { timeout: 10_000 });
        const checkErr = await page.$eval(`[data-testid="check-log-error-${nonEmptyCheck.id}"]`, (el) => ({
          hasAlertRole: Boolean(el.querySelector('[role="alert"]')),
          text: el.textContent ?? "",
        }));
        expect(checkErr.hasAlertRole).toBe(true);
        expect(checkErr.text).toContain("日志读取失败");
        expect(checkErr.text).toContain("日志存储暂时不可用");
        expect(await page.$(`[data-testid="check-log-content-${nonEmptyCheck.id}"]`)).toBeNull();

        // 3. Click explicit Retry button -> recovers and renders full log content.
        checkLog1Mode = "pass";
        await page.locator(`[data-testid="check-log-retry-${nonEmptyCheck.id}"]`).click();
        await page.waitForSelector(`[data-testid="check-log-content-${nonEmptyCheck.id}"]`, { timeout: 10_000 });
        const recoveredLog = await page.$eval(
          `[data-testid="check-log-content-${nonEmptyCheck.id}"]`,
          (el) => el.textContent ?? "",
        );
        expect(recoveredLog).toContain("ALL 14 CHECKS PASSED");
        expect(await page.$(`[data-testid="check-log-error-${nonEmptyCheck.id}"]`)).toBeNull();

        // 4. Successful log IS cached on collapse + re-expand (no extra request).
        const countAfterSuccess = checkLog1RequestCount;
        await page.click(`[data-testid="check-item-toggle-${nonEmptyCheck.id}"]`);
        await page.click(`[data-testid="check-item-toggle-${nonEmptyCheck.id}"]`);
        await page.waitForSelector(`[data-testid="check-log-content-${nonEmptyCheck.id}"]`, { timeout: 5_000 });
        expect(checkLog1RequestCount).toBe(countAfterSuccess);

        // 5. Collapse + re-expand after failure on emptyCheck retries cleanly and loads empty output ("(无输出)").
        await page.click(`[data-testid="check-item-toggle-${emptyCheck.id}"]`);
        await page.waitForSelector(`[data-testid="check-log-error-${emptyCheck.id}"]`, { timeout: 10_000 });
        expect(checkLog2RequestCount).toBe(1);

        checkLog2Fail = false;
        // Collapse then re-expand to verify failure was NOT cached.
        await page.click(`[data-testid="check-item-toggle-${emptyCheck.id}"]`);
        await page.click(`[data-testid="check-item-toggle-${emptyCheck.id}"]`);
        await page.waitForSelector(`[data-testid="check-log-content-${emptyCheck.id}"]`, { timeout: 10_000 });
        expect(checkLog2RequestCount).toBe(2);
        const emptyLogText = await page.$eval(
          `[data-testid="check-log-content-${emptyCheck.id}"]`,
          (el) => el.textContent ?? "",
        );
        expect(emptyLogText).toBe("(无输出)");
        expect(await page.$(`[data-testid="check-log-error-${emptyCheck.id}"]`)).toBeNull();

        expect(pageErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    45_000,
  );
});
