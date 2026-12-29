import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HTTPRequest, Page } from "puppeteer-core";
import { appendTaskMessage, closeTask, createTask, createTaskWorktree, getTask, getTaskDiff, initProject, recordTaskChecks, recordTaskReview, updateProjectConfig } from "../../src/core/engine.ts";
import type { GitHubCommandDeps } from "../../src/core/github.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness, waitForRunCount } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

async function openDeliveryPopover(page: Page) {
  const existing = await page.$(
    '[data-testid="task-control-popover"]:not([data-ending-style]):not([data-closed])',
  );
  if (existing) return;
  await page.waitForSelector('[data-testid="task-control-popover"]', { hidden: true, timeout: 5_000 });
  await page.waitForSelector('[data-testid="header-delivery-trigger"]', { visible: true, timeout: 10_000 });
  await page.click('[data-testid="header-delivery-trigger"]');
  await page.waitForSelector(
    '[data-testid="task-control-popover"]:not([data-ending-style]):not([data-closed])',
    { visible: true, timeout: 10_000 },
  );
}

async function closeDeliveryPopover(page: Page) {
  const existing = await page.$('[data-testid="task-control-popover"]');
  if (!existing) return;
  await page.keyboard.press("Escape");
  await page.waitForSelector('[data-testid="task-control-popover"]', { hidden: true, timeout: 5_000 });
}

describe("Mangosteen v7 Browser E2E — Delivery & PR Lifecycle", () => {
  runTest("delivers an approved task from the CenterStage bar with collapsed right panel, long feed, narrow layout, and keyboard focus restoration", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "DeliveryApprovedDemo",
      automation: { autoCheck: false, autoHeal: false },
    });
    await updateProjectConfig(repoRoot, {
      github: { repo: "acme/mangosteen", defaultBaseBranch: "main" },
    });

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          fs.writeFileSync(path.join(options.cwd, "hello.ts"), "export const greeting = 'approved-v7';\n", "utf8");
          options.onReplyText("已完成代码修改。");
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

    const executor = new HubExecutor({
      driverRegistry: new RunDriverRegistry([mockDriver]),
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          billingMode: "subscription",
          models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" }],
        },
      ],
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
    const deliveryPosts: string[] = [];
    const page: Page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(() => {
        window.localStorage.setItem("mgs.shellPreference.v1", "desktop");
      });
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });
      page.on("request", (req: HTTPRequest) => {
        if (req.method() === "POST" && /\/api\/tasks\/[^/]+\/deliver\/(merge|pr)$/.test(new URL(req.url()).pathname)) {
          deliveryPosts.push(new URL(req.url()).pathname);
        }
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.type('[data-testid="composer-input"]', "把 greeting 更新为 approved-v7");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已完成代码修改"),
        { timeout: 10_000 },
      );

      const tasksRes = await fetch(`${server.url}/api/tasks?scope=open`).then((r) => r.json() as Promise<{ items: Array<{ id: string }> }>);
      const taskId = tasksRes.items[0]!.id;
      await waitForRunCount(repoRoot, taskId, 1);

      // Seed long conversation + passing review for current fingerprint.
      const diff = await getTaskDiff(repoRoot, taskId);
      expect(diff.observation.fingerprint).toBeTruthy();
      await recordTaskReview(repoRoot, taskId, {
        id: "rev-pass-1",
        reviewerHarness: "codex",
        reviewerModel: "gpt-6.2-sol",
        verdict: "pass",
        summary: "代码清晰无问题",
        markdown: "LGTM",
        reviewedCodeTreeHash: diff.observation.fingerprint,
        reviewedAt: Date.now(),
      });
      for (let i = 0; i < 20; i++) {
        await appendTaskMessage(repoRoot, taskId, {
          role: "assistant",
          text: `长对话段落 ${i + 1}\n\n${"用于验证交付条固定在消息列表外部的占位文本。".repeat(4)}`,
        });
      }

      // Reload with right panel collapsed (default).
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);
      await page.waitForSelector('[data-testid="header-delivery-trigger"][data-delivery-kind="ready"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      await openDeliveryPopover(page);
      await page.waitForSelector('[data-testid="delivery-bar-pr-btn"]', { visible: true, timeout: 10_000 });
      expect(await page.$eval('[data-testid="delivery-bar-review-signal"]', (el) => el.textContent ?? "")).toContain("审核通过");

      // Wide layout inside TaskControlPopover: Merge and PR actions on one row, PR primary and Merge secondary.
      const wideGeometry = await page.evaluate(() => {
        const mergeBtn = document.querySelector('[data-testid="delivery-bar-merge-btn"]')!.getBoundingClientRect();
        const prBtn = document.querySelector('[data-testid="delivery-bar-pr-btn"]')!.getBoundingClientRect();
        return {
          sameRow: Math.abs(mergeBtn.top - prBtn.top) < 8,
          mergeLeftOfPr: mergeBtn.right <= prBtn.left + 2,
          prIsPrimary: document.querySelector('[data-testid="delivery-bar-pr-btn"]')?.className.includes("bg-primary") ?? false,
        };
      });
      expect(wideGeometry).toEqual({ sameRow: true, mergeLeftOfPr: true, prIsPrimary: true });
      await closeDeliveryPopover(page);

      // Long conversation scrolling leaves the 48px stage header fixed outside the scroll viewport.
      const headerTopBeforeScroll = await page.$eval('[data-testid="stage-header"]', (el) => el.getBoundingClientRect().top);
      const scrollMetrics = await page.evaluate(() => {
        const viewport = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        viewport.scrollTop = 0;
        const atTop = viewport.scrollTop;
        viewport.scrollTop = viewport.scrollHeight;
        return { scrollable: viewport.scrollHeight > viewport.clientHeight, atTop, atBottom: viewport.scrollTop };
      });
      expect(scrollMetrics.scrollable).toBe(true);
      expect(scrollMetrics.atBottom).toBeGreaterThan(scrollMetrics.atTop);
      const headerTopAfterScroll = await page.$eval('[data-testid="stage-header"]', (el) => el.getBoundingClientRect().top);
      expect(headerTopAfterScroll).toBeCloseTo(headerTopBeforeScroll, 1);

      // Narrow CenterStage: header delivery trigger and TaskControlPopover fit cleanly without clipping.
      await page.setViewport({ width: 720, height: 860 });
      await openDeliveryPopover(page);
      const narrowCheck = await page.evaluate(() => {
        const center = document.querySelector('[data-testid="mgs-center-stage"]')!.getBoundingClientRect();
        const trigger = document.querySelector('[data-testid="header-delivery-trigger"]')!.getBoundingClientRect();
        const popover = document.querySelector('[data-testid="task-control-popover"]')!.getBoundingClientRect();
        const prBtn = document.querySelector('[data-testid="delivery-bar-pr-btn"]')!.getBoundingClientRect();
        const mergeBtn = document.querySelector('[data-testid="delivery-bar-merge-btn"]')!.getBoundingClientRect();
        return (
          trigger.right <= center.right + 1 &&
          popover.left >= 0 &&
          popover.right <= window.innerWidth + 1 &&
          prBtn.right <= popover.right + 1 &&
          mergeBtn.right <= popover.right + 1
        );
      });
      expect(narrowCheck).toBe(true);
      await closeDeliveryPopover(page);
      await page.setViewport({ width: 1360, height: 860 });

      // Keyboard open + cancel restores focus to the header delivery trigger for PR button without firing delivery API.
      await openDeliveryPopover(page);
      await page.focus('[data-testid="delivery-bar-pr-btn"]');
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { visible: true, timeout: 10_000 });
      expect(deliveryPosts).toEqual([]);
      const prDialogText = await page.$eval('[data-testid="delivery-dialog"]', (el) => el.textContent ?? "");
      expect(prDialogText).toContain("acme/mangosteen");
      expect(prDialogText).toContain("main");
      expect(prDialogText).toContain("确认推送并创建 PR");
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "header-delivery-trigger",
        { timeout: 5_000 },
      );

      // Keyboard open + cancel restores focus to the header delivery trigger for Merge button without firing delivery API.
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="task-control-popover"]', { visible: true, timeout: 5_000 });
      await page.focus('[data-testid="delivery-bar-merge-btn"]');
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { visible: true, timeout: 10_000 });
      expect(deliveryPosts).toEqual([]);
      const mergeDialogText = await page.$eval('[data-testid="delivery-dialog"]', (el) => el.textContent ?? "");
      expect(mergeDialogText).toContain("Squash");
      expect(mergeDialogText).toContain("清理 Worktree");
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "header-delivery-trigger",
        { timeout: 5_000 },
      );

      // Confirm real local merge from CenterStage while right panel remains collapsed.
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="task-control-popover"]', { visible: true, timeout: 5_000 });
      await page.focus('[data-testid="delivery-bar-merge-btn"]');
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="deliver-confirm-btn"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="deliver-confirm-btn"]');

      await page.waitForSelector('[data-testid="delivery-bar-receipt"][data-delivery-kind="delivered_local"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();
      expect(fs.readFileSync(path.join(repoRoot, "hello.ts"), "utf8")).toContain("approved-v7");
      const landedShortHash = execFileSync("git", ["-C", repoRoot, "rev-parse", "--short=8", "HEAD"], {
        encoding: "utf8",
      }).trim();
      const receiptText = await page.$eval('[data-testid="delivery-bar-receipt"]', (el) => el.textContent ?? "");
      expect(receiptText).toContain("已合入本地主干");
      expect(receiptText).toContain("main");
      expect(receiptText).toContain(landedShortHash);
      // Focus moves to receipt when the merge completes.
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "delivery-bar-receipt",
        { timeout: 5_000 },
      );
      await openDeliveryPopover(page);
      expect(await page.$('[data-testid="delivery-bar-merge-btn"]')).toBeNull();
      await closeDeliveryPopover(page);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);

  runTest("surfaces unreviewed, stale, review/check signals, busy pause, no-change, local-only, and manual-close states accurately", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "DeliverySignalsDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const runningTurn = Promise.withResolvers<void>();
    const gatedDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          await runningTurn.promise;
          options.onReplyText("运行完成");
          return { exitCode: 0 };
        })();
        return {
          driverId: "mock",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {
            runningTurn.resolve();
          },
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const task = await createTask(repoRoot, { title: "状态信号验证" });
    await createTaskWorktree(repoRoot, task.id);
    await appendTaskMessage(repoRoot, task.id, { role: "assistant", text: "准备验证交付状态。" });
    const wtPath = getTask(repoRoot, task.id).state.worktree.path!;

    const closedTask = await createTask(repoRoot, { title: "手动关闭的无交付任务" });
    await appendTaskMessage(repoRoot, closedTask.id, { role: "assistant", text: "无需交付。" });
    await closeTask(repoRoot, closedTask.id);

    const executor = new HubExecutor({
      driverRegistry: new RunDriverRegistry([gatedDriver]),
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          billingMode: "subscription",
          models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" }],
        },
      ],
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
    const page: Page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(() => {
        window.localStorage.setItem("mgs.shellPreference.v1", "desktop");
      });
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      // 1. No code changes -> empty diff header pill hidden and header delivery trigger is in idle/hidden kind.
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="toggle-right-panel-btn"]', { timeout: 10_000 });
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();
      await page.waitForSelector('[data-testid="header-delivery-trigger"][data-delivery-kind="hidden"]', {
        visible: true,
        timeout: 5_000,
      });

      // 2. Changes without review (local-only repo, derivedStatus === ready_to_deliver) -> "未审核", local merge primary, no PR button.
      fs.writeFileSync(path.join(wtPath, "hello.ts"), "export const greeting = 'signal-1';\n", "utf8");
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="header-delivery-trigger"][data-delivery-kind="ready"]', { visible: true, timeout: 10_000 });
      await openDeliveryPopover(page);
      const unreviewedText = await page.$eval('[data-testid="delivery-bar-review-signal"]', (el) => el.textContent ?? "");
      expect(unreviewedText).toContain("未审核");
      expect(unreviewedText).not.toContain("审核通过");
      expect(await page.$('[data-testid="delivery-bar-pr-btn"]')).toBeNull();
      expect(await page.$eval('[data-testid="delivery-bar-merge-btn"]', (el) => el.className)).toContain("bg-primary");
      await closeDeliveryPopover(page);

      // 3. Passing review on current fingerprint + failing/stale Checks -> shows "审核通过" + Checks failed & stale; dialog still allows confirm.
      const diffV1 = await getTaskDiff(repoRoot, task.id);
      await recordTaskReview(repoRoot, task.id, {
        id: "rev-pass-v1",
        reviewerHarness: "codex",
        reviewerModel: "gpt-6.2-sol",
        verdict: "pass",
        summary: "通过",
        markdown: "通过",
        reviewedCodeTreeHash: diffV1.observation.fingerprint,
        reviewedAt: Date.now(),
      });
      await recordTaskChecks(
        repoRoot,
        task.id,
        {
          id: "chk-fail-1",
          ranAt: Date.now(),
          codeTreeHash: "stale-hash-0",
          allPassed: false,
          results: [
            {
              id: "r-fail",
              checkId: "test",
              name: "unit-test",
              command: "bun test",
              passed: false,
              exitCode: 1,
              timedOut: false,
              durationMs: 120,
              outputPreview: "failed",
              logPath: "checks/r-fail.log",
              ranAt: Date.now(),
            },
          ],
        },
        diffV1.diffStats,
      );
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await openDeliveryPopover(page);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="delivery-bar-review-signal"]')?.textContent ?? "").includes("审核通过"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="delivery-bar-checks-failed"]')).not.toBeNull();
      expect(await page.$('[data-testid="delivery-bar-checks-stale"]')).not.toBeNull();

      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="delivery-dialog-signals"]', { visible: true, timeout: 10_000 });
      const dialogSignals = await page.$eval('[data-testid="delivery-dialog-signals"]', (el) => el.textContent ?? "");
      expect(dialogSignals).toContain("Checks 存在失败项");
      expect(dialogSignals).toContain("Checks 已过期");
      expect(await page.$eval('[data-testid="deliver-confirm-btn"]', (el) => (el as HTMLButtonElement).disabled)).toBe(false);
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });

      // 4. Fingerprint change immediately withdraws "审核通过" when diff refreshes.
      // Opening the right panel hides the collapsed header pills and surfaces signals in the panel tabs.
      fs.writeFileSync(path.join(wtPath, "hello.ts"), "export const greeting = 'signal-2-changed';\n", "utf8");
      expect(await page.$('[data-testid="header-checks-pill"]')).not.toBeNull();
      await page.click('[data-testid="header-diff-pill"]');
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();
      expect(await page.$('[data-testid="header-checks-pill"]')).toBeNull();
      expect(await page.$eval('[data-testid="right-tab-diff-count"]', (el) => el.textContent?.trim())).toBe("1");
      expect(await page.$eval('[data-testid="right-tab-checks"]', (el) => el.getAttribute("data-checks-status"))).toBe("failed");
      await openDeliveryPopover(page);
      await page.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="delivery-bar-review-signal"]')?.textContent ?? "";
          return text.includes("审核已过期") && !text.includes("审核通过");
        },
        { timeout: 10_000 },
      );
      await closeDeliveryPopover(page);
      await page.waitForFunction(() => document.getElementById("mgs-right-panel")!.getAnimations().length === 0);
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForSelector('[data-testid="header-diff-pill"]', { timeout: 5_000 });
      expect(await page.$('[data-testid="header-checks-pill"]')).not.toBeNull();

      // 5. Block review finding on current fingerprint -> shows "审核有阻塞发现", dialog still allows confirm.
      const diffV2 = await getTaskDiff(repoRoot, task.id);
      await recordTaskReview(repoRoot, task.id, {
        id: "rev-block-v2",
        reviewerHarness: "codex",
        reviewerModel: "gpt-6.2-sol",
        verdict: "block",
        summary: "存在边界缺陷",
        markdown: "存在边界缺陷",
        reviewedCodeTreeHash: diffV2.observation.fingerprint,
        reviewedAt: Date.now(),
      });
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await openDeliveryPopover(page);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="delivery-bar-review-signal"]')?.textContent ?? "").includes("审核有阻塞发现"),
        { timeout: 10_000 },
      );
      await closeDeliveryPopover(page);

      // 6. While task is executing -> delivery trigger pauses/hides new delivery initiation.
      await page.type('[data-testid="composer-input"]', "修复审查发现");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="header-delivery-trigger"][data-delivery-kind="hidden"]', {
        visible: true,
        timeout: 10_000,
      });
      runningTurn.resolve();
      await waitForRunCount(repoRoot, task.id, 1);
      await page.waitForSelector('[data-testid="header-delivery-trigger"][data-delivery-kind="ready"]', {
        visible: true,
        timeout: 10_000,
      });

      // 7. Manually closed task without delivery record -> delivery bar hidden and no delivery actions in popover.
      await page.click('[data-testid="sidebar-filter-closed"]');
      await page.waitForSelector(`[data-testid="sidebar-task-${closedTask.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${closedTask.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("无需交付"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();
      await page.waitForSelector('[data-testid="header-delivery-trigger"][data-delivery-kind="hidden"]', {
        visible: true,
        timeout: 5_000,
      });
      await openDeliveryPopover(page);
      expect(await page.$('[data-testid="delivery-bar-merge-btn"]')).toBeNull();
      await closeDeliveryPopover(page);
      expect(pageErrors).toEqual([]);
    } finally {
      runningTurn.resolve();
      await browser.close();
    }
  }, 45_000);

  runTest("supports PR create failure retry, PR update with worktree release, sync to merged, and task-switch isolation", async () => {
    const repoRoot = makeTempGitRepo();
    const bareRemote = path.join(path.dirname(repoRoot), "origin.git");
    execFileSync("git", ["init", "--bare", bareRemote], { stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repoRoot, stdio: "ignore" });

    await initProject(repoRoot, {
      name: "DeliveryPrLifecycleDemo",
      automation: { autoCheck: false, autoHeal: false },
    });
    await updateProjectConfig(repoRoot, {
      github: { repo: "acme/mangosteen", defaultBaseBranch: "main" },
    });

    const taskA = await createTask(repoRoot, { title: "远程 PR 任务 A" });
    await createTaskWorktree(repoRoot, taskA.id);
    await appendTaskMessage(repoRoot, taskA.id, { role: "assistant", text: "任务 A 改动完成。" });
    const wtA = getTask(repoRoot, taskA.id).state.worktree.path!;
    fs.writeFileSync(path.join(wtA, "hello.ts"), "export const greeting = 'pr-v1';\n", "utf8");

    const taskB = await createTask(repoRoot, { title: "本地交付任务 B" });
    await createTaskWorktree(repoRoot, taskB.id);
    await appendTaskMessage(repoRoot, taskB.id, { role: "assistant", text: "任务 B 改动完成。" });
    const wtB = getTask(repoRoot, taskB.id).state.worktree.path!;
    fs.writeFileSync(path.join(wtB, "task-b.ts"), "export const taskB = true;\n", "utf8");

    let failFirstCreate = true;
    let prCreated = false;
    let prState: "OPEN" | "MERGED" | "CLOSED" = "OPEN";
    let prTitle = "远程 PR 任务 A";
    let prEditCalls = 0;

    const githubDeps: GitHubCommandDeps = {
      whichGh: () => "/usr/bin/gh",
      runGh: async (_bin, args) => {
        if (args[0] === "pr" && args[1] === "list") {
          const headIdx = args.indexOf("--head");
          const headBranch = headIdx >= 0 ? args[headIdx + 1] : "";
          const list =
            prCreated && prState === "OPEN"
              ? [
                  {
                    number: 12,
                    url: "https://github.com/acme/mangosteen/pull/12",
                    title: prTitle,
                    state: prState,
                    baseRefName: "main",
                    headRefName: headBranch,
                  },
                ]
              : [];
          return { code: 0, stdout: JSON.stringify(list), stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "create") {
          if (failFirstCreate) {
            failFirstCreate = false;
            return { code: 1, stdout: "", stderr: "simulated remote rate limit" };
          }
          const titleIdx = args.indexOf("--title");
          if (titleIdx >= 0 && args[titleIdx + 1]) prTitle = args[titleIdx + 1]!;
          prCreated = true;
          prState = "OPEN";
          return { code: 0, stdout: "https://github.com/acme/mangosteen/pull/12\n", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "edit") {
          prEditCalls += 1;
          const titleIdx = args.indexOf("--title");
          if (titleIdx >= 0 && args[titleIdx + 1]) prTitle = args[titleIdx + 1]!;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 12,
              url: "https://github.com/acme/mangosteen/pull/12",
              title: prTitle,
              state: prState,
              mergedAt: prState === "MERGED" ? new Date().toISOString() : null,
              mergeCommit: prState === "MERGED" ? { oid: "deadbeef12345678" } : null,
              baseRefName: "main",
              headRefName: `mgs/${taskA.id}`,
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          billingMode: "subscription",
          models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" }],
        },
      ],
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
      githubDeps,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(() => {
        window.localStorage.setItem("mgs.shellPreference.v1", "desktop");
      });
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      // Instrument fetch so we can verify suggest abort and late merge response isolation on task switch.
      await page.evaluateOnNewDocument(() => {
        const controls = window as unknown as {
          __mgsHoldSuggest: boolean;
          __mgsSuggestAborted: boolean;
          __mgsHoldMerge: boolean;
          __mgsMergeHeld: boolean;
          __mgsReleaseMerge?: () => void;
        };
        controls.__mgsHoldSuggest = false;
        controls.__mgsSuggestAborted = false;
        controls.__mgsHoldMerge = false;
        controls.__mgsMergeHeld = false;
        const originalFetch = window.fetch.bind(window);
        window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
          const pathname = new URL(rawUrl, window.location.href).pathname;
          if (controls.__mgsHoldSuggest && pathname.endsWith("/deliver/suggest")) {
            return await new Promise<Response>((_resolve, reject) => {
              const onAbort = () => {
                controls.__mgsSuggestAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              };
              if (init?.signal?.aborted) {
                onAbort();
              } else {
                init?.signal?.addEventListener("abort", onAbort, { once: true });
              }
            });
          }
          if (controls.__mgsHoldMerge && pathname.endsWith("/deliver/merge")) {
            const response = await originalFetch(input, init);
            controls.__mgsMergeHeld = true;
            await new Promise<void>((resolve) => {
              controls.__mgsReleaseMerge = () => resolve();
            });
            return response;
          }
          return originalFetch(input, init);
        }) as typeof fetch;
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskA.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await openDeliveryPopover(page);
      await page.waitForSelector('[data-testid="delivery-bar-pr-btn"]', { visible: true, timeout: 10_000 });

      // 1. Create PR fails first -> inline error inside dialog, form preserved -> retry succeeds!
      await page.click('[data-testid="delivery-bar-pr-btn"]');
      await page.waitForSelector('[data-testid="delivery-subject-input"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="delivery-subject-input"]', { count: 3 });
      await page.type('[data-testid="delivery-subject-input"]', "feat: retryable PR title");
      await page.click('[data-testid="deliver-confirm-btn"]');

      await page.waitForSelector('[data-testid="delivery-submit-error"]', { visible: true, timeout: 10_000 });
      expect(await page.$eval('[data-testid="delivery-submit-error"]', (el) => el.textContent ?? "")).toContain(
        "simulated remote rate limit",
      );
      expect(
        await page.$eval('[data-testid="delivery-subject-input"]', (el) => (el as HTMLInputElement).value),
      ).toBe("feat: retryable PR title");

      // Retry submit -> succeeds and focuses PR link in the header!
      await page.click('[data-testid="deliver-confirm-btn"]');
      await page.waitForSelector('[data-testid="header-delivery-trigger"][data-delivery-kind="pr_open"]', {
        visible: true,
        timeout: 10_000,
      });
      await page.waitForSelector('[data-testid="header-pr-link"]', { visible: true, timeout: 10_000 });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "header-pr-link",
        { timeout: 5_000 },
      );

      await openDeliveryPopover(page);
      expect(await page.$('[data-testid="delivery-bar-pr-link"]')).not.toBeNull();
      expect(await page.$('[data-testid="delivery-bar-pr-btn"]')).not.toBeNull();
      expect(await page.$eval('[data-testid="delivery-bar-pr-btn"]', (el) => el.textContent ?? "")).toContain("更新 PR");
      expect(await page.$('[data-testid="delivery-bar-sync-pr-btn"]')).not.toBeNull();

      // 2. Update PR + release local worktree -> keeps view + sync, removes update button.
      fs.writeFileSync(path.join(wtA, "hello.ts"), "export const greeting = 'pr-v2';\n", "utf8");
      await page.click('[data-testid="delivery-bar-pr-btn"]');
      await page.waitForSelector('[data-testid="delivery-dialog"]', { visible: true, timeout: 10_000 });
      expect(await page.$eval('[data-testid="deliver-confirm-btn"]', (el) => el.textContent ?? "")).toContain("确认推送并更新 PR");
      await page.click('[data-testid="delivery-release-worktree-checkbox"]');
      await page.click('[data-testid="deliver-confirm-btn"]');
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });
      expect(prEditCalls).toBe(1);
      await page.waitForFunction(
        () => {
          const active = document.activeElement?.getAttribute("data-testid");
          return active === "header-delivery-trigger" || active === "header-pr-link";
        },
        { timeout: 5_000 },
      );
      await openDeliveryPopover(page);
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="delivery-bar-pr-btn"]') === null &&
          document.querySelector('[data-testid="delivery-bar-pr-link"]') !== null &&
          document.querySelector('[data-testid="delivery-bar-sync-pr-btn"]') !== null,
        { timeout: 10_000 },
      );

      // 3. Sync PR state when remote is merged -> transitions to delivered_pr receipt and focuses PR link in header.
      prState = "MERGED";
      await page.focus('[data-testid="delivery-bar-sync-pr-btn"]');
      await page.click('[data-testid="delivery-bar-sync-pr-btn"]');
      await page.waitForSelector('[data-testid="header-delivery-trigger"][data-delivery-kind="delivered_pr"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(await page.$eval('[data-testid="header-delivery-trigger"]', (el) => el.textContent ?? "")).toContain("PR #12 已合并");
      expect(await page.$('[data-testid="delivery-bar-sync-pr-btn"]')).toBeNull();
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "header-pr-link",
        { timeout: 5_000 },
      );
      await closeDeliveryPopover(page);

      // 4. Task-switch isolation: uncommitted form & in-flight suggest are cleared/aborted on switch.
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await openDeliveryPopover(page);
      await page.waitForSelector('[data-testid="delivery-bar-merge-btn"]', { visible: true, timeout: 10_000 });
      await page.evaluate(() => {
        (window as unknown as { __mgsHoldSuggest: boolean }).__mgsHoldSuggest = true;
      });
      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="delivery-subject-input"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="delivery-subject-input"]', { count: 3 });
      await page.type('[data-testid="delivery-subject-input"]', "未提交的任务 B 草稿");
      await page.click('[data-testid="delivery-generate-btn"]');

      // Switch to closed Task A while dialog & suggest are active.
      // Invoke sidebar buttons directly because the open modal dialog backdrop intercepts pointer hits.
      await page.evaluate(() => {
        document.querySelector<HTMLElement>('[data-testid="sidebar-filter-closed"]')?.click();
      });
      await page.waitForSelector(`[data-testid="task-select-btn-${taskA.id}"]`, { timeout: 10_000 });
      await page.evaluate((id) => {
        document.querySelector<HTMLElement>(`[data-testid="task-select-btn-${id}"]`)?.click();
      }, taskA.id);
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });
      expect(
        await page.evaluate(() => (window as unknown as { __mgsSuggestAborted: boolean }).__mgsSuggestAborted),
      ).toBe(true);

      // Switch back to Task B: uncommitted draft was cleaned up.
      await page.click('[data-testid="sidebar-filter-open"]');
      await page.waitForSelector(`[data-testid="sidebar-task-${taskB.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await openDeliveryPopover(page);
      await page.waitForSelector('[data-testid="delivery-bar-merge-btn"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="delivery-subject-input"]', { visible: true, timeout: 10_000 });
      expect(
        await page.$eval('[data-testid="delivery-subject-input"]', (el) => (el as HTMLInputElement).value),
      ).not.toContain("未提交的任务 B 草稿");

      // 5. Late merge response updates Task B's cache without disturbing Task A.
      await page.evaluate(() => {
        (window as unknown as { __mgsHoldMerge: boolean }).__mgsHoldMerge = true;
      });
      await page.click('[data-testid="deliver-confirm-btn"]');
      await page.waitForFunction(
        () => (window as unknown as { __mgsMergeHeld: boolean }).__mgsMergeHeld === true,
        { timeout: 10_000 },
      );

      // Switch to Task A while Task B's merge response is still held.
      await page.evaluate(() => {
        document.querySelector<HTMLElement>('[data-testid="sidebar-filter-closed"]')?.click();
      });
      await page.waitForSelector(`[data-testid="task-select-btn-${taskA.id}"]`, { timeout: 10_000 });
      await page.evaluate((id) => {
        document.querySelector<HTMLElement>(`[data-testid="task-select-btn-${id}"]`)?.click();
      }, taskA.id);
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });
      await page.waitForSelector('[data-testid="header-delivery-trigger"][data-delivery-kind="delivered_pr"]', {
        visible: true,
        timeout: 10_000,
      });

      // Release Task B's merge response; Task A stays on delivered_pr, while Task B's cache receives its receipt.
      await page.evaluate(() => {
        (window as unknown as { __mgsReleaseMerge?: () => void }).__mgsReleaseMerge?.();
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await page.$eval('[data-testid="header-delivery-trigger"]', (el) => el.getAttribute("data-delivery-kind"))).toBe(
        "delivered_pr",
      );

      await page.waitForSelector(`[data-testid="sidebar-task-${taskB.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForSelector('[data-testid="delivery-bar-receipt"][data-delivery-kind="delivered_local"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(fs.existsSync(path.join(repoRoot, "task-b.ts"))).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await page
        .evaluate(() => {
          (window as unknown as { __mgsReleaseMerge?: () => void }).__mgsReleaseMerge?.();
        })
        .catch(() => {});
      await browser.close();
    }
  }, 60_000);

  runTest("merges with optional non-force push to origin and retries failed push from the delivery receipt bar", async () => {
    const repoRoot = makeTempGitRepo();
    const originBare = path.join(path.dirname(repoRoot), "origin.git");
    execFileSync("git", ["init", "--bare", originBare], { stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", originBare], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "main"], { cwd: repoRoot, stdio: "ignore" });

    await initProject(repoRoot, {
      name: "DeliveryPushDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const taskPushOk = await createTask(repoRoot, { title: "合并并推送成功" });
    const wtOk = await createTaskWorktree(repoRoot, taskPushOk.id);
    fs.writeFileSync(path.join(wtOk.path!, "push-ok.ts"), "export const ok = true;\n", "utf8");

    const taskPushRetry = await createTask(repoRoot, { title: "推送失败后重试" });
    const wtRetry = await createTaskWorktree(repoRoot, taskPushRetry.id);
    fs.writeFileSync(path.join(wtRetry.path!, "push-retry.ts"), "export const retried = true;\n", "utf8");

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(() => {
        window.localStorage.setItem("mgs.shellPreference.v1", "desktop");
      });
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskPushOk.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskPushOk.id}"]`);
      await openDeliveryPopover(page);
      await page.waitForSelector('[data-testid="delivery-bar-merge-btn"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="delivery-push-after-merge-checkbox"]', { visible: true, timeout: 10_000 });

      // Ensure only one push checkbox renders and toggling updates confirm button label.
      const checkboxCount = await page.$$eval('[data-testid="delivery-push-after-merge-checkbox"]', (els) => els.length);
      expect(checkboxCount).toBe(1);
      await page.click('[data-testid="delivery-push-after-merge-checkbox"]');
      expect(await page.$eval('[data-testid="deliver-confirm-btn"]', (el) => el.textContent ?? "")).toContain("确认合入并推送");

      await page.click('[data-testid="deliver-confirm-btn"]');
      await page.waitForSelector('[data-testid="delivery-bar-receipt"][data-delivery-kind="delivered_local"]', {
        visible: true,
        timeout: 10_000,
      });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="delivery-bar-receipt"]')?.textContent ?? "").includes("已合入并推送至 origin"),
        { timeout: 10_000 },
      );
      const localHead1 = execFileSync("git", ["rev-parse", "main"], { cwd: repoRoot, encoding: "utf8" }).trim();
      const remoteHead1 = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: originBare, encoding: "utf8" }).trim();
      expect(remoteHead1).toBe(localHead1);

      // 2. Break origin URL so merge succeeds locally while push fails -> shows exposed warning strip & retry button.
      execFileSync("git", ["remote", "set-url", "origin", path.join(path.dirname(repoRoot), "missing.git")], {
        cwd: repoRoot,
        stdio: "ignore",
      });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskPushRetry.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskPushRetry.id}"]`);
      await page.waitForFunction(
        (tid: string) => new URLSearchParams(window.location.search).get("task") === tid,
        { timeout: 5_000 },
        taskPushRetry.id,
      );
      await openDeliveryPopover(page);
      await page.waitForSelector('[data-testid="delivery-bar-merge-btn"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="delivery-push-after-merge-checkbox"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="delivery-push-after-merge-checkbox"]');
      await page.click('[data-testid="deliver-confirm-btn"]');

      await page.waitForSelector('[data-testid="task-delivery-bar"][data-push-failed="true"]', {
        visible: true,
        timeout: 10_000,
      });
      await page.waitForSelector('[data-testid="delivery-receipt-push-failed"]', { visible: true, timeout: 10_000 });
      expect(await page.$eval('[data-testid="delivery-bar-push-btn"]', (el) => el.textContent ?? "")).toContain("重试推送");
      expect(fs.existsSync(path.join(repoRoot, "push-retry.ts"))).toBe(true);

      // Restore valid origin remote and click "重试推送" -> receipt updates to pushed and exposed warning bar clears!
      execFileSync("git", ["remote", "set-url", "origin", originBare], { cwd: repoRoot, stdio: "ignore" });
      await page.click('[data-testid="delivery-bar-push-btn"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="delivery-bar-receipt"]')?.textContent ?? "").includes("已合入并推送至 origin"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="delivery-receipt-push-failed"]')).toBeNull();
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();
      const localHead2 = execFileSync("git", ["rev-parse", "main"], { cwd: repoRoot, encoding: "utf8" }).trim();
      const remoteHead2 = execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: originBare, encoding: "utf8" }).trim();
      expect(remoteHead2).toBe(localHead2);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("supports multi-branch Composer picker, non-intrusive merge on dirty main, and attach-branch commit delivery", async () => {
    const repoRoot = makeTempGitRepo();
    execFileSync("git", ["checkout", "-b", "release/2.x"], { cwd: repoRoot, stdio: "ignore" });
    fs.writeFileSync(path.join(repoRoot, "rel2.ts"), "export const rel = 2;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "release 2 base"], { cwd: repoRoot, stdio: "ignore" });

    execFileSync("git", ["checkout", "-b", "feat/pay", "main"], { cwd: repoRoot, stdio: "ignore" });
    fs.writeFileSync(path.join(repoRoot, "pay.ts"), "export const pay = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "pay existing history"], { cwd: repoRoot, stdio: "ignore" });
    const payPriorHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();

    execFileSync("git", ["checkout", "main"], { cwd: repoRoot, stdio: "ignore" });
    await initProject(repoRoot, { name: "V7MultiBranch", privacyMode: "local" });

    // Create 1 spawn task on release/2.x and 1 attach task on feat/pay.
    const relTask = await createTask(repoRoot, { title: "Fix release 2.x" });
    const relWt = await createTaskWorktree(repoRoot, relTask.id, {
      branchMode: "spawn",
      branch: "release/2.x",
      branchSource: "local",
    });
    fs.writeFileSync(path.join(relWt.path!, "rel2-fix.ts"), "export const fixed = true;\n", "utf8");

    const attachTask = await createTask(repoRoot, { title: "Continue feat/pay" });
    const attachWt = await createTaskWorktree(repoRoot, attachTask.id, {
      branchMode: "attach",
      branch: "feat/pay",
      branchSource: "local",
    });
    fs.writeFileSync(path.join(attachWt.path!, "pay.ts"), "export const pay = 2;\n", "utf8");

    // Make main checkout DIRTY to prove non-intrusive merge into release/2.x shows NO dirty warning and succeeds!
    fs.writeFileSync(path.join(repoRoot, "index.ts"), "export const dirtyMain = true;\n", "utf8");

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(() => {
        window.localStorage.setItem("mgs.shellPreference.v1", "desktop");
      });
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      await page.goto(server.url, { waitUntil: "networkidle0" });

      // 1. Verify Composer branch picker lists release/2.x, shows feat/pay as occupied in attach mode, and allows creating a branch.
      await page.waitForSelector('[data-testid="composer-worktree-toggle"]', { timeout: 10_000 });
      await page.click('[data-testid="composer-worktree-toggle"]');
      await page.waitForSelector('[data-testid="branch-workspace-popover"]', { visible: true, timeout: 5_000 });
      await page.waitForSelector('[data-testid="branch-option-local-release/2.x"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="branch-option-local-release/2.x"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-worktree-toggle"]')?.getAttribute("data-branch-name") === "release/2.x",
        { timeout: 5_000 },
      );

      // 2. Sidebar shows non-default branch badge for release/2.x task and feat/pay attach task.
      await page.waitForSelector(`[data-testid="sidebar-task-branch-${relTask.id}"]`, { timeout: 10_000 });
      expect(await page.$eval(`[data-testid="sidebar-task-branch-${relTask.id}"]`, (el) => el.textContent?.trim())).toBe("release/2.x");
      expect(await page.$eval(`[data-testid="sidebar-task-branch-${attachTask.id}"]`, (el) => el.textContent?.trim())).toBe("feat/pay");

      // 3. Merge release/2.x task while main is dirty: dynamic label "合入 release/2.x", NO main dirty warning, succeeds cleanly.
      await page.click(`[data-testid="sidebar-task-${relTask.id}"]`);
      await openDeliveryPopover(page);
      await page.waitForSelector('[data-testid="delivery-bar-merge-btn"]', { visible: true, timeout: 10_000 });
      expect(await page.$eval('[data-testid="delivery-bar-merge-btn"]', (el) => el.textContent?.trim())).toContain("合入 release/2.x");
      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="delivery-dialog"]', { visible: true, timeout: 10_000 });
      expect(await page.$('[data-testid="delivery-dialog-main-dirty-warning"]')).toBeNull();
      await page.click('[data-testid="deliver-confirm-btn"]');
      await page.waitForSelector('[data-testid="delivery-bar-receipt"][data-delivery-kind="delivered_local"]', { visible: true, timeout: 10_000 });
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 10_000 });
      expect(await page.$eval('[data-testid="delivery-receipt-branch"]', (el) => el.textContent?.trim())).toBe("release/2.x");
      // Main stayed on main with dirty edit preserved.
      expect(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim()).toBe("main");
      expect(fs.readFileSync(path.join(repoRoot, "index.ts"), "utf8")).toBe("export const dirtyMain = true;\n");

      // 4. Attach task shows "整理提交 / 推送" primary button, commits cleanly preserving prior history, and keeps feat/pay branch ref.
      await page.click(`[data-testid="sidebar-task-${attachTask.id}"]`);
      await openDeliveryPopover(page);
      await page.waitForSelector('[data-testid="delivery-bar-commit-btn"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="delivery-bar-commit-btn"]');
      await page.waitForSelector('[data-testid="delivery-dialog"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="deliver-confirm-btn"]');
      await page.waitForSelector('[data-testid="delivery-bar-receipt"][data-delivery-kind="delivered_local"]', { visible: true, timeout: 10_000 });
      expect(await page.$eval('[data-testid="delivery-bar-receipt"]', (el) => el.textContent ?? "")).toContain("已提交到分支");
      expect(await page.$eval('[data-testid="delivery-receipt-branch"]', (el) => el.textContent?.trim())).toBe("feat/pay");

      const newPayParent = execFileSync("git", ["rev-parse", "refs/heads/feat/pay^"], { cwd: repoRoot, encoding: "utf8" }).trim();
      expect(newPayParent).toBe(payPriorHead);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
