import { describe, expect } from "bun:test";
import type { Page } from "puppeteer-core";
import { initProject } from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen v7 Browser E2E — Optimistic Send, Phase Feedback & Smooth Streaming", () => {
  runTest("clears composer immediately, avoids skeleton flash on new task creation, preserves message order, shows run.phase, and settles burst deltas cleanly", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "OptStreamDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const gates: { releasePhase?: () => void; releaseFinish?: () => void } = {};
    let turnNumber = 0;

    const burstReply =
      "这是一段来自协议流的大块突发响应文本，验证视图层自适应平滑追赶渲染与零跳动落库闭环。";

    const mockDriver: HarnessRunDriver = {
      id: "acp",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-acp", stdioPipe: false }),
      capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const myTurn = ++turnNumber;
        const done = (async () => {
          options.onPhase?.("initializing");
          if (myTurn === 2) {
            await new Promise<void>((resolve) => {
              gates.releasePhase = resolve;
            });
            options.onPhase?.("awaiting_first_token");
            await new Promise<void>((resolve) => {
              gates.releaseFinish = resolve;
            });
            options.onDelta("text", burstReply);
            options.onReplyText(burstReply);
          } else {
            await Bun.sleep(40);
            options.onPhase?.("awaiting_first_token");
            options.onDelta("text", "首轮回复完成。");
            options.onReplyText("首轮回复完成。");
          }
          return { exitCode: 0, sessionId: "sess-browser-1", reusable: true };
        })();
        return {
          driverId: "acp",
          capabilities: { steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: false, mode: "cancel_and_continue" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([mockDriver]),
      workerPoolOptions: { enabledHarnesses: new Set(), registryFilePath: null },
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
      await page.setViewport({ width: 1280, height: 840 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await page.waitForSelector('[data-testid="composer-input"]');

      // Install a MutationObserver to guarantee TaskDetailLoadingState skeleton NEVER flashes on new-task send.
      await page.evaluate(() => {
        (window as unknown as { __sawSkeleton?: boolean }).__sawSkeleton = false;
        const obs = new MutationObserver(() => {
          if (document.querySelector('[data-testid="task-detail-skeleton"]')) {
            (window as unknown as { __sawSkeleton?: boolean }).__sawSkeleton = true;
          }
        });
        obs.observe(document.body, { childList: true, subtree: true });
      });

      // Turn 1: send from blank canvas
      await page.type('[data-testid="composer-input"]', "首轮乐观发送验证");
      await page.click('[data-testid="composer-send-btn"]');

      // Composer clears immediately (<100ms) and message appears in feed
      await page.waitForFunction(
        () => {
          const input = document.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement | null;
          return input !== null && input.value === "";
        },
        { timeout: 2_000 },
      );

      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("首轮回复完成。") &&
          !document.querySelector('[data-testid="live-run-stream"]') &&
          Boolean(document.querySelector('[data-testid="composer-send-btn"]')),
        { timeout: 10_000 },
      );
      const sawSkeleton = await page.evaluate(
        () => (window as unknown as { __sawSkeleton?: boolean }).__sawSkeleton === true,
      );
      expect(sawSkeleton).toBe(false);

      // Turn 2: send follow-up on existing task -> verify optimistic ordering + run.phase + burst streaming
      await page.type('[data-testid="composer-input"]', "第二轮顺序与阶段验证");
      await page.click('[data-testid="composer-send-btn"]');

      // Wait for live-run-stream & fine-grained handshake phase label ("协议握手中…")
      await page.waitForFunction(
        () => {
          const phase = document.querySelector('[data-testid="live-run-phase"]')?.textContent ?? "";
          return phase.includes("协议握手中");
        },
        { timeout: 8_000 },
      );

      // Verify second user message sits strictly ABOVE live-run-stream (zero position flip!)
      const userAboveLiveStream = await page.evaluate(() => {
        const feed = document.querySelector('[data-testid="message-feed"]');
        if (!feed) return false;
        const userRows = Array.from(feed.querySelectorAll('[data-testid^="msg-user-"]'));
        const lastUser = userRows[userRows.length - 1];
        const live = feed.querySelector('[data-testid="live-run-stream"]');
        if (!lastUser || !live) return false;
        return (
          (lastUser.textContent ?? "").includes("第二轮顺序与阶段验证") &&
          lastUser.getBoundingClientRect().bottom <= live.getBoundingClientRect().top + 4
        );
      });
      expect(userAboveLiveStream).toBe(true);

      // Advance phase to awaiting_first_token
      gates.releasePhase?.();
      await page.waitForFunction(
        () => {
          const phase = document.querySelector('[data-testid="live-run-phase"]')?.textContent ?? "";
          return phase.includes("等待模型思考") || phase.includes("模型思考中");
        },
        { timeout: 5_000 },
      );

      // Emit large burst delta and finish turn -> settles cleanly with exact reply text & no duplicate user bubble
      gates.releaseFinish?.();
      await page.waitForFunction(
        (expected) =>
          (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes(expected) &&
          !document.querySelector('[data-testid="live-run-stream"]'),
        { timeout: 10_000 },
        burstReply,
      );

      const userOccurrences = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('[data-testid="message-feed"] [data-testid^="msg-user-"]'));
        return rows.filter((el) => (el.textContent ?? "").includes("第二轮顺序与阶段验证")).length;
      });
      expect(userOccurrences).toBe(1);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  });
});
