import { mockCodexHarness } from "../mock_harness.ts";
import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, initProject } from "../../src/core/engine.ts";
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
      initialHarnesses: [mockCodexHarness()],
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
          return phase.includes("等待响应");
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
  }, 30_000);

  runTest("renders append-only interleaved timeline without mid-turn commentary teleportation, merges alternating exploration, and shows accurate live activity", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "InterleavedTimelineDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const gates: {
      releaseFirstTrace?: () => void;
      releaseToolAfterMidProse?: () => void;
      releaseAfterEdit?: () => void;
      releaseLiveThinking?: () => void;
      releaseFinalAnswer?: () => void;
    } = {};
    let turnNumber = 0;

    const midProse = "我已经梳理完核心模块，接下来修改路由隔离配置。";
    const finalReply = "路由隔离配置已更新完成。";

    const mockDriver: HarnessRunDriver = {
      id: "acp",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-acp", stdioPipe: false }),
      capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const myTurn = ++turnNumber;
        const done = (async () => {
          if (myTurn === 1) {
            options.onPhase?.("awaiting_first_token");
            // Wait until the browser has rendered the empty live-run-stream (0 timelineNodes)
            // before emitting the first trace event, ensuring ExecutionSteps transitions cleanly
            // from empty -> populated without violating React hook ordering (React error #310).
            await new Promise<void>((resolve) => {
              gates.releaseFirstTrace = resolve;
            });
            // Alternating thinking + read cycles (should merge into 1 explore_group!)
            options.onTraceEvent({ type: "thinking", turnIndex: 1, text: "先分析核心模块 A", durationMs: 2100 });
            options.onTraceEvent({
              type: "tool.start",
              turnIndex: 1,
              callId: "r1",
              toolName: "read_file",
              category: "read",
              summary: "读取 a.ts",
            });
            options.onTraceEvent({
              type: "tool.end",
              turnIndex: 1,
              callId: "r1",
              toolName: "read_file",
              category: "read",
              summary: "读取 a.ts",
              durationMs: 120,
            });
            options.onTraceEvent({ type: "thinking", turnIndex: 1, text: "再检查路由模块 B", durationMs: 1900 });
            options.onTraceEvent({
              type: "tool.start",
              turnIndex: 1,
              callId: "r2",
              toolName: "read_file",
              category: "read",
              summary: "读取 b.ts",
            });
            options.onTraceEvent({
              type: "tool.end",
              turnIndex: 1,
              callId: "r2",
              toolName: "read_file",
              category: "read",
              summary: "读取 b.ts",
              durationMs: 140,
            });

            // Stream mid-turn prose as raw ACP delta ONLY (matching real acp_driver, which flushes
            // assistant.message right before tool.start!)
            options.onDelta("text", midProse);

            // Pause so the browser can verify delta-only midProse is visible and record its position
            await new Promise<void>((resolve) => {
              gates.releaseToolAfterMidProse = resolve;
            });

            // Flush assistant.message right before tool.start (exact ACP flushBuffers order)
            options.onTraceEvent({ type: "assistant.message", turnIndex: 1, text: midProse });
            options.onTraceEvent({
              type: "tool.start",
              turnIndex: 1,
              callId: "w1",
              toolName: "edit_file",
              category: "write",
              summary: "编辑 src/router.ts",
              filesTouched: ["src/router.ts"],
            });

            await new Promise<void>((resolve) => {
              gates.releaseAfterEdit = resolve;
            });

            options.onTraceEvent({
              type: "tool.end",
              turnIndex: 1,
              callId: "w1",
              toolName: "edit_file",
              category: "write",
              summary: "编辑 src/router.ts",
              filesTouched: ["src/router.ts"],
              durationMs: 90,
            });

            // Pause after tool.end with NO post-tool text yet (F-2 regression gate)
            await new Promise<void>((resolve) => {
              gates.releaseLiveThinking = resolve;
            });

            // Emit live streaming thinking to verify ThinkingBlock stays collapsed by default (matching tools)
            // while surfacing the latest thinking line in the unified header row.
            options.onDelta("thinking", "先分析核心模块 A\n再检查路由模块 B\n第一步校验\n正在核对最终改动");

            await new Promise<void>((resolve) => {
              gates.releaseFinalAnswer = resolve;
            });

            options.onDelta("text", finalReply);
            options.onTraceEvent({ type: "assistant.message", turnIndex: 1, text: finalReply });
            options.onReplyText(finalReply);
          } else {
            options.onDelta("text", "第二轮已完成。");
            options.onReplyText("第二轮已完成。");
          }
          return { exitCode: 0, sessionId: "sess-interleaved-1", reusable: true };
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
      initialHarnesses: [mockCodexHarness()],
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
      await page.evaluateOnNewDocument(() => {
        window.localStorage.setItem("mgs.shellPreference.v1", "desktop");
      });
      await page.setViewport({ width: 1280, height: 840 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "重构路由隔离边界");
      await page.click('[data-testid="composer-send-btn"]');

      // 0. Wait for live-run-stream to mount with 0 timeline nodes, then emit the first trace events
      await page.waitForSelector('[data-testid="live-run-stream"]', { timeout: 10_000 });
      await page.waitForFunction(
        () =>
          Boolean(document.querySelector('[data-testid="live-run-phase"]')) &&
          !document.querySelector('[data-testid="live-execution-steps"]'),
        { timeout: 10_000 },
      );
      gates.releaseFirstTrace?.();

      // 1. Live steps bar appears collapsed by default with a single deduplicated live-run-phase indicator,
      // without step-count prefixes or live model/duration metadata.
      await page.waitForSelector('[data-testid="live-execution-steps"]', { timeout: 10_000 });
      const collapsedLiveBar = await page.evaluate(() => {
        const triggerText = document.querySelector('[data-testid="live-execution-steps-trigger"]')?.textContent ?? "";
        const liveStreamText = document.querySelector('[data-testid="live-run-stream"]')?.textContent ?? "";
        return {
          expanded: document.querySelector('[data-testid="live-execution-steps-trigger"]')?.getAttribute("aria-expanded"),
          phaseCount: document.querySelectorAll('[data-testid="live-run-phase"]').length,
          triggerText,
          liveStreamText,
        };
      });
      expect(collapsedLiveBar.expanded).toBe("false");
      expect(collapsedLiveBar.phaseCount).toBe(1);
      expect(collapsedLiveBar.triggerText).not.toMatch(/\d+\s*步/);
      expect(collapsedLiveBar.liveStreamText).not.toContain("codex/");

      // Expand the live steps bar to inspect merged exploration group + mid-turn prose chronology
      await page.click('[data-testid="live-execution-steps-trigger"]');
      await page.waitForFunction(
        () => {
          const panel = document.querySelector('[data-testid="live-execution-steps"] [data-slot="collapsible-panel"]');
          const group = document.querySelector('[data-testid="execution-explore-group-explore-r1"]');
          if (!panel || !group) return false;
          const panelRect = panel.getBoundingClientRect();
          const groupRect = group.getBoundingClientRect();
          return panelRect.height > 0 && panelRect.bottom >= groupRect.bottom - 1 && panel.getAnimations().length === 0;
        },
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        (expected) => (document.querySelector('[data-testid="live-run-stream"]')?.textContent ?? "").includes(expected),
        { timeout: 10_000 },
        midProse,
      );

      // Verify exploration group merged both reads and both thinking blocks into 1 compact row
      const exploreText = await page.$eval(
        '[data-testid="execution-explore-group-explore-r1"]',
        (el) => el.textContent ?? "",
      );
      expect(exploreText).toContain("查阅 2 个文件");
      expect(exploreText).toContain("思考");

      // Record Y coordinate of midProse BEFORE tool.start arrives
      const topBeforeTool = await page.evaluate((text) => {
        const live = document.querySelector('[data-testid="live-run-stream"]');
        if (!live) return -1;
        const p = Array.from(live.querySelectorAll("p")).find((el) => (el.textContent ?? "").includes(text));
        return p ? Math.round(p.getBoundingClientRect().top) : -1;
      }, midProse);
      expect(topBeforeTool).toBeGreaterThan(0);

      // 2. Trigger edit_file tool call AFTER midProse -> midProse stays outside in the main stream,
      // and edit_file starts a new live step segment directly below it.
      gates.releaseToolAfterMidProse?.();

      // Verify unified header row shows the concrete active step ("编辑 src/router.ts") with zero duplicate phase bars
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid="live-run-phase"]').length === 1 &&
          (document.querySelector('[data-testid="live-run-phase"]')?.textContent ?? "").includes("编辑 src/router.ts"),
        { timeout: 5_000 },
      );

      // Expand the new live step segment to inspect execution-step-w1
      await page.click('[data-testid="live-execution-steps-trigger"]');
      await page.waitForSelector('[data-testid="execution-step-w1"]', { timeout: 10_000 });

      // Verify midProse stayed at the SAME position (outside any collapsible, no teleportation!) and edit_file sits strictly BELOW it
      const layoutAfterTool = await page.evaluate((text) => {
        const live = document.querySelector('[data-testid="live-run-stream"]');
        if (!live) return null;
        const proseEl = Array.from(live.querySelectorAll("p")).find((el) => (el.textContent ?? "").includes(text));
        const editEl = live.querySelector('[data-testid="execution-step-w1"]');
        if (!proseEl || !editEl) return null;
        return {
          proseTop: Math.round(proseEl.getBoundingClientRect().top),
          proseBottom: Math.round(proseEl.getBoundingClientRect().bottom),
          proseInsideCollapsible: Boolean(proseEl.closest('[data-slot="collapsible-panel"]')),
          editTop: Math.round(editEl.getBoundingClientRect().top),
        };
      }, midProse);
      expect(layoutAfterTool).not.toBeNull();
      expect(layoutAfterTool!.proseInsideCollapsible).toBe(false);
      expect(Math.abs(layoutAfterTool!.proseTop - topBeforeTool)).toBeLessThanOrEqual(8);
      expect(layoutAfterTool!.editTop).toBeGreaterThanOrEqual(layoutAfterTool!.proseBottom - 2);

      // F-3: Narrow conversation viewport (~360px) must keep the active step text visible instead of crushing it to 0px
      await page.setViewport({ width: 380, height: 840 });
      const narrowPhaseWidth = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-testid="live-run-phase"]');
        return el ? Math.round(el.getBoundingClientRect().width) : 0;
      });
      expect(narrowPhaseWidth).toBeGreaterThanOrEqual(80);
      await page.setViewport({ width: 1280, height: 840 });

      // F-2: Wait until w1 visibly finishes (90ms duration rendered in DOM), then verify post-tool idle header
      // retains "编辑 src/router.ts" both expanded and collapsed (never falls back to "思考下一步").
      gates.releaseAfterEdit?.();
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="execution-step-w1"]')?.textContent ?? "").includes("90ms"),
        { timeout: 5_000 },
      );
      const expandedIdlePhase = await page.$eval(
        '[data-testid="live-run-phase"]',
        (el) => el.textContent ?? "",
      );
      expect(expandedIdlePhase).toContain("编辑 src/router.ts");
      expect(expandedIdlePhase).not.toContain("思考下一步");

      await page.click('[data-testid="live-execution-steps-trigger"]');
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="live-execution-steps-trigger"]');
        return trigger?.getAttribute("aria-expanded") === "false";
      });
      const collapsedIdlePhase = await page.$eval(
        '[data-testid="live-run-phase"]',
        (el) => el.textContent ?? "",
      );
      expect(collapsedIdlePhase).toContain("编辑 src/router.ts");
      expect(collapsedIdlePhase).not.toContain("思考下一步");

      await page.click('[data-testid="live-execution-steps-trigger"]');
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="live-execution-steps-trigger"]');
        return trigger?.getAttribute("aria-expanded") === "true";
      });

      // 3. Emit live thinking and verify ThinkingBlock defaults to collapsed (same as tools)
      gates.releaseLiveThinking?.();
      await page.waitForSelector('[data-testid="execution-step-toggle-live-thinking"]', { timeout: 10_000 });
      const liveThinkingState = await page.evaluate(() => ({
        phaseCount: document.querySelectorAll('[data-testid="live-run-phase"]').length,
        phaseText: document.querySelector('[data-testid="live-run-phase"]')?.textContent ?? "",
        toggleExpanded: document
          .querySelector('[data-testid="execution-step-toggle-live-thinking"]')
          ?.getAttribute("aria-expanded"),
        toggleText: document.querySelector('[data-testid="execution-step-toggle-live-thinking"]')?.textContent ?? "",
        detailMounted: Boolean(document.querySelector('[data-testid="execution-step-detail-live-thinking"]')),
      }));
      expect(liveThinkingState.phaseCount).toBe(1);
      expect(liveThinkingState.phaseText).toContain("正在核对最终改动");
      expect(liveThinkingState.phaseText).not.toContain("思考中");
      expect(liveThinkingState.toggleExpanded).toBe("false");
      expect(liveThinkingState.toggleText).toContain("正在核对最终改动");
      expect(liveThinkingState.toggleText).not.toContain("思考中");
      expect(liveThinkingState.detailMounted).toBe(false);

      // Clicking the live thinking toggle expands it on demand
      await page.click('[data-testid="execution-step-toggle-live-thinking"]');
      await page.waitForSelector('[data-testid="execution-step-detail-live-thinking"]', { timeout: 5_000 });

      // 4. Finish turn -> user's manual expand stays open; verify chronological order (explore -> midProse -> edit -> finalReply)
      gates.releaseFinalAnswer?.();
      await page.waitForFunction(
        (expected) =>
          (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes(expected) &&
          !document.querySelector('[data-testid="live-run-stream"]'),
        { timeout: 10_000 },
        finalReply,
      );

      const completedOrder = await page.evaluate(
        ({ mid, fin }) => {
          const msg = document.querySelector('[data-testid^="msg-assistant-"]');
          if (!msg) return null;
          const explore = msg.querySelector('[data-testid="execution-explore-group-explore-r1"]');
          const edit = msg.querySelector('[data-testid="execution-step-w1"]');
          const paragraphs = Array.from(msg.querySelectorAll("p"));
          const midMatches = paragraphs.filter((p) => (p.textContent ?? "").includes(mid));
          const finMatches = paragraphs.filter((p) => (p.textContent ?? "").includes(fin));
          if (!explore || !edit || midMatches.length !== 1 || finMatches.length !== 1) {
            return { ok: false, midCount: midMatches.length, finCount: finMatches.length };
          }
          return {
            ok: true,
            exploreTop: explore.getBoundingClientRect().top,
            midTop: midMatches[0]!.getBoundingClientRect().top,
            editTop: edit.getBoundingClientRect().top,
            finTop: finMatches[0]!.getBoundingClientRect().top,
          };
        },
        { mid: midProse, fin: finalReply },
      );
      expect(completedOrder?.ok).toBe(true);
      if (completedOrder && "exploreTop" in completedOrder) {
        expect(completedOrder.exploreTop).toBeLessThan(completedOrder.midTop!);
        expect(completedOrder.midTop!).toBeLessThan(completedOrder.editTop!);
        expect(completedOrder.editTop!).toBeLessThan(completedOrder.finTop!);
      }

      // Verify post-reply model/duration metadata renders below final text and left-aligned next to action buttons
      await page.waitForSelector('[data-testid^="msg-meta-"]', { timeout: 10_000 });
      const completedFooterLayout = await page.evaluate(() => {
        const metaBtn = document.querySelector('[data-testid^="msg-meta-"]');
        const msg = metaBtn?.closest('[data-testid^="msg-assistant-"]');
        if (!msg || !metaBtn) return null;
        const copyBtn = msg.querySelector('[data-testid^="msg-copy-"]');
        const paragraphs = Array.from(msg.querySelectorAll("p"));
        const lastP = paragraphs[paragraphs.length - 1];
        if (!copyBtn || !lastP) return null;
        return {
          metaText: metaBtn.textContent ?? "",
          metaTop: Math.round(metaBtn.getBoundingClientRect().top),
          lastPBottom: Math.round(lastP.getBoundingClientRect().bottom),
          gapFromCopy: Math.round(metaBtn.getBoundingClientRect().left - copyBtn.getBoundingClientRect().right),
        };
      });
      expect(completedFooterLayout).not.toBeNull();
      expect(completedFooterLayout!.metaText).toContain("/");
      expect(completedFooterLayout!.metaTop).toBeGreaterThanOrEqual(completedFooterLayout!.lastPBottom - 2);
      expect(completedFooterLayout!.gapFromCopy).toBeGreaterThanOrEqual(0);
      expect(completedFooterLayout!.gapFromCopy).toBeLessThan(120);

      // 4. Collapse Turn 1 steps, then send Turn 2 and confirm Turn 1 stays collapsed
      await page.click('[data-testid="message-execution-steps-trigger"]');
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="message-execution-steps-trigger"]');
        return trigger?.getAttribute("aria-expanded") === "false";
      });
      await page.waitForSelector('[data-testid="composer-send-btn"]', { timeout: 10_000 });
      await page.type('[data-testid="composer-input"]', "继续下一轮");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("第二轮已完成。"),
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () => {
          const trigger = document.querySelector('[data-testid="message-execution-steps-trigger"]');
          return trigger?.getAttribute("aria-expanded") === "false";
        },
        { timeout: 10_000 },
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);

  runTest("does not yank the user back to a newly created task when they switched to another task while creation was in flight", async () => {
    const repoRoot = makeTempGitRepo();
    const gateFile = path.join(repoRoot, ".create-gate");
    await initProject(repoRoot, {
      name: "SwitchDuringCreateDemo",
      automation: { autoCheck: false, autoHeal: false },
      worktree: {
        enabled: true,
        setupScript: `while [ ! -f ${JSON.stringify(gateFile)} ]; do sleep 0.05; done`,
      },
    });

    const existingTask = await createTask(repoRoot, {
      title: "已有会话 A",
      worktree: { enabled: false, branchMode: "main_dir", branchOwned: false },
    });
    await appendTaskMessage(repoRoot, existingTask.id, {
      role: "user",
      text: "已有会话 A 的历史消息",
    });
    await appendTaskMessage(repoRoot, existingTask.id, {
      role: "assistant",
      text: "已有会话 A 的历史回复",
    });

    const newTaskReply = "新会话 B 已启动并完成输出。";
    const mockDriver: HarnessRunDriver = {
      id: "acp",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-acp", stdioPipe: false }),
      capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onPhase?.("awaiting_first_token");
          await Bun.sleep(40);
          options.onDelta("text", newTaskReply);
          options.onReplyText(newTaskReply);
          return { exitCode: 0, sessionId: "sess-bg-create", reusable: true };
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
      initialHarnesses: [mockCodexHarness()],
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
      await page.waitForSelector(`[data-testid="sidebar-task-${existingTask.id}"]`);

      // 1. Submit a new conversation on the blank canvas; POST /api/tasks pauses inside worktree setupScript.
      await page.type('[data-testid="composer-input"]', "后台创建的新会话 B");
      await page.click('[data-testid="composer-send-btn"]');

      // Confirm optimistic creating state appeared while createTask is in flight.
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("正在准备隔离工作区"),
        { timeout: 5_000 },
      );

      // 2. Immediately switch to existing task A while the new task is still being created.
      await page.click(`[data-testid="sidebar-task-${existingTask.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已有会话 A 的历史回复"),
        { timeout: 5_000 },
      );

      // Verify Composer on task A is NOT blocked by task B's in-flight creation submitting state.
      await page.type('[data-testid="composer-input"]', "检查输入框可用");
      const taskASendDisabled = await page.$eval(
        '[data-testid="composer-send-btn"]',
        (el) => (el as HTMLButtonElement).disabled,
      );
      expect(taskASendDisabled).toBe(false);

      // 3. Release worktree setupScript so POST /api/tasks finishes, launches the agent, and streams output.
      fs.writeFileSync(gateFile, "ok\n", "utf8");

      // Wait until the new task appears in the sidebar AND its background toast notifies the user.
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid^="sidebar-task-"]').length >= 2 &&
          (document.body.textContent ?? "").includes("已创建并启动新会话"),
        { timeout: 15_000 },
      );

      // Allow any streaming deltas / run.ended invalidations to settle.
      await Bun.sleep(400);

      // 4. User MUST still be on existing task A — never yanked to the newly created task B!
      const currentFeed = await page.$eval('[data-testid="message-feed"]', (el) => el.textContent ?? "");
      expect(currentFeed).toContain("已有会话 A 的历史回复");
      expect(currentFeed).not.toContain(newTaskReply);
      expect(page.url()).toContain(`task=${existingTask.id}`);

      // 5. Navigating to the newly created task via the sidebar shows its streamed output cleanly.
      const newTaskTestId = await page.evaluate((existingId) => {
        const nodes = Array.from(document.querySelectorAll('[data-testid^="sidebar-task-"]'));
        const other = nodes.find((n) => n.getAttribute("data-testid") !== `sidebar-task-${existingId}`);
        return other?.getAttribute("data-testid") ?? null;
      }, existingTask.id);
      expect(newTaskTestId).not.toBeNull();
      await page.click(`[data-testid="${newTaskTestId}"]`);
      await page.waitForFunction(
        (expected) => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes(expected),
        { timeout: 10_000 },
        newTaskReply,
      );

      expect(pageErrors).toEqual([]);
    } finally {
      fs.rmSync(gateFile, { force: true });
      await browser.close();
    }
  }, 45_000);

  runTest("keeps substantial mid-turn prose and completed question anchored in chronological blocks across expand/collapse and page reload", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "SegmentedBlocksDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const gates: {
      releaseFinalAnswer?: () => void;
    } = {};

    const midPara1 = "你说得对，多项目同时加载时骨架占位块会造成明显跳动。";
    const midPara2 = "后端 /api/hub/state 已经查过 openCount，我们可以直接预填充缓存。你更倾向哪种方案？";
    const midProse = `${midPara1}\n\n${midPara2}`;
    const finalReply = "已完成优化，刷新侧边栏不再出现高度跳动。";

    const mockDriver: HarnessRunDriver = {
      id: "acp",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-acp", stdioPipe: false }),
      capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          // Stage 1: exploration + brief commentary
          options.onTraceEvent({ type: "thinking", turnIndex: 1, text: "先检查 Sidebar 渲染", durationMs: 1800 });
          options.onTraceEvent({ type: "assistant.message", turnIndex: 1, text: "我先查一下缓存实现。" });
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "r1",
            toolName: "read_file",
            category: "read",
            summary: "读取 shared.ts",
          });
          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "r1",
            toolName: "read_file",
            category: "read",
            summary: "读取 shared.ts",
            durationMs: 90,
          });

          // Substantial mid-turn prose (multi-paragraph + precedes ask_question)
          options.onDelta("text", midProse);
          options.onTraceEvent({ type: "assistant.message", turnIndex: 1, text: midProse });

          // Answered question step (include structured inputText so expanding reveals full question options)
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "q1",
            toolName: "ask_question",
            category: "other",
            summary: "你希望如何优化加载展示？",
            inputText: JSON.stringify({
              questions: [
                {
                  header: "加载方式",
                  question: "你希望如何优化加载展示？",
                  options: [
                    "(Recommended) 方案 A：后端预填充缓存",
                    "方案 B：保留延迟骨架屏",
                  ],
                },
              ],
            }),
          });
          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "q1",
            toolName: "ask_question",
            category: "other",
            summary: "你希望如何优化加载展示？",
            output: "方案 A：后端预填充缓存",
            durationMs: 2400,
          });

          // Stage 2: post-question coding steps + live thinking
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "w1",
            toolName: "edit_file",
            category: "write",
            summary: "编辑 src/web/queries.ts",
            filesTouched: ["src/web/queries.ts"],
          });
          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "w1",
            toolName: "edit_file",
            category: "write",
            summary: "编辑 src/web/queries.ts",
            filesTouched: ["src/web/queries.ts"],
            durationMs: 70,
          });
          options.onDelta("thinking", "Pre-seeded cache values bypass initial network requests");

          await new Promise<void>((resolve) => {
            gates.releaseFinalAnswer = resolve;
          });

          options.onDelta("text", finalReply);
          options.onTraceEvent({ type: "assistant.message", turnIndex: 1, text: finalReply });
          options.onReplyText(`${midProse}\n\n${finalReply}`);
          return { exitCode: 0, sessionId: "sess-seg-1", reusable: true };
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
      initialHarnesses: [mockCodexHarness()],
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
      await page.setViewport({ width: 1280, height: 900 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "优化侧边栏多项目加载跳动");
      await page.click('[data-testid="composer-send-btn"]');

      // 1. Live collapsed state: thinking -> brief commentary (outside!) -> read steps -> midProse (outside!) -> Question card -> Stage 2 live steps
      await page.waitForSelector('[data-testid="live-execution-steps-segment-0"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="live-execution-steps-segment-1"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="execution-question-q1"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="live-execution-steps"]', { timeout: 10_000 });

      const liveCollapsedLayout = await page.evaluate((p1) => {
        const live = document.querySelector('[data-testid="live-run-stream"]');
        if (!live) return null;
        const seg0 = live.querySelector('[data-testid="live-execution-steps-segment-0"]');
        const seg1 = live.querySelector('[data-testid="live-execution-steps-segment-1"]');
        const proseBlocks = Array.from(live.querySelectorAll('[data-testid^="msg-prose-block-"]'));
        const briefBlock = proseBlocks.find((el) => (el.textContent ?? "").includes("我先查一下缓存实现。"));
        const proseBlock = proseBlocks.find((el) => (el.textContent ?? "").includes(p1));
        const qCard = live.querySelector('[data-testid="execution-question-q1"]');
        const liveSeg = live.querySelector('[data-testid="live-execution-steps"]');
        if (!seg0 || !briefBlock || !seg1 || !proseBlock || !qCard || !liveSeg) return null;
        return {
          seg0Bottom: Math.round(seg0.getBoundingClientRect().bottom),
          briefTop: Math.round(briefBlock.getBoundingClientRect().top),
          briefInsideCollapsible: Boolean(briefBlock.closest('[data-slot="collapsible-panel"]')),
          seg1Bottom: Math.round(seg1.getBoundingClientRect().bottom),
          proseTop: Math.round(proseBlock.getBoundingClientRect().top),
          proseBottom: Math.round(proseBlock.getBoundingClientRect().bottom),
          proseInsideCollapsible: Boolean(proseBlock.closest('[data-slot="collapsible-panel"]')),
          proseText: proseBlock.textContent ?? "",
          qTop: Math.round(qCard.getBoundingClientRect().top),
          qBottom: Math.round(qCard.getBoundingClientRect().bottom),
          qText: qCard.textContent ?? "",
          liveSegTop: Math.round(liveSeg.getBoundingClientRect().top),
          hasFalseCursorOnMidProse: Boolean(proseBlock.querySelector(".console-stream-cursor")),
          duplicateCount: Array.from(live.querySelectorAll("p")).filter((el) => (el.textContent ?? "").includes(p1)).length,
        };
      }, midPara1);

      expect(liveCollapsedLayout).not.toBeNull();
      expect(liveCollapsedLayout!.briefInsideCollapsible).toBe(false);
      expect(liveCollapsedLayout!.proseInsideCollapsible).toBe(false);
      expect(liveCollapsedLayout!.hasFalseCursorOnMidProse).toBe(false);
      expect(liveCollapsedLayout!.duplicateCount).toBe(1);
      expect(liveCollapsedLayout!.proseText).toContain(midPara1);
      expect(liveCollapsedLayout!.qText).toContain("方案 A：后端预填充缓存");
      expect(liveCollapsedLayout!.seg0Bottom).toBeLessThanOrEqual(liveCollapsedLayout!.briefTop + 2);
      expect(liveCollapsedLayout!.seg1Bottom).toBeLessThanOrEqual(liveCollapsedLayout!.proseTop + 2);
      expect(liveCollapsedLayout!.proseBottom).toBeLessThanOrEqual(liveCollapsedLayout!.qTop + 2);
      expect(liveCollapsedLayout!.qBottom).toBeLessThanOrEqual(liveCollapsedLayout!.liveSegTop + 2);

      // 2. Expanding & collapsing Stage 2 live steps MUST NOT move midProse or pull it inside the steps panel
      await page.click('[data-testid="live-execution-steps-trigger"]');
      await page.waitForSelector('[data-testid="execution-step-w1"]', { timeout: 10_000 });
      const proseTopExpanded = await page.evaluate((p1) => {
        const blocks = Array.from(document.querySelectorAll('[data-testid="live-run-stream"] [data-testid^="msg-prose-block-"]'));
        const el = blocks.find((b) => (b.textContent ?? "").includes(p1));
        return el ? Math.round(el.getBoundingClientRect().top) : -1;
      }, midPara1);
      expect(Math.abs(proseTopExpanded - liveCollapsedLayout!.proseTop)).toBeLessThanOrEqual(4);

      await page.click('[data-testid="live-execution-steps-trigger"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="live-execution-steps-trigger"]')?.getAttribute("aria-expanded") === "false",
      );
      const proseTopReCollapsed = await page.evaluate((p1) => {
        const blocks = Array.from(document.querySelectorAll('[data-testid="live-run-stream"] [data-testid^="msg-prose-block-"]'));
        const el = blocks.find((b) => (b.textContent ?? "").includes(p1));
        return el ? Math.round(el.getBoundingClientRect().top) : -1;
      }, midPara1);
      expect(Math.abs(proseTopReCollapsed - liveCollapsedLayout!.proseTop)).toBeLessThanOrEqual(4);

      // 3. Complete turn, reload page (cold load with persisted msg.blocks before fetching trace JSONL!)
      gates.releaseFinalAnswer?.();
      await page.waitForFunction(
        (expected) =>
          (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes(expected) &&
          !document.querySelector('[data-testid="live-run-stream"]'),
        { timeout: 10_000 },
        finalReply,
      );

      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="message-execution-steps"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="message-execution-steps-segment-1"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="message-execution-steps-segment-2"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="execution-question-q1"]', { timeout: 10_000 });

      const coldReloadOrder = await page.evaluate(
        ({ p1, fin }) => {
          const msg = document.querySelector('[data-testid^="msg-assistant-"]');
          if (!msg) return null;
          const seg0 = msg.querySelector('[data-testid="message-execution-steps"]');
          const seg1 = msg.querySelector('[data-testid="message-execution-steps-segment-1"]');
          const qCard = msg.querySelector('[data-testid="execution-question-q1"]');
          const seg2 = msg.querySelector('[data-testid="message-execution-steps-segment-2"]');
          const paragraphs = Array.from(msg.querySelectorAll("p"));
          const briefEl = paragraphs.find((p) => (p.textContent ?? "").includes("我先查一下缓存实现。"));
          const midEl = paragraphs.find((p) => (p.textContent ?? "").includes(p1));
          const finEl = paragraphs.find((p) => (p.textContent ?? "").includes(fin));
          if (!seg0 || !briefEl || !seg1 || !midEl || !qCard || !seg2 || !finEl) return null;
          return {
            seg0Top: seg0.getBoundingClientRect().top,
            briefTop: briefEl.getBoundingClientRect().top,
            seg1Top: seg1.getBoundingClientRect().top,
            midTop: midEl.getBoundingClientRect().top,
            qTop: qCard.getBoundingClientRect().top,
            seg2Top: seg2.getBoundingClientRect().top,
            finTop: finEl.getBoundingClientRect().top,
            seg0Expanded: seg0.querySelector('[data-testid="message-execution-steps-trigger"]')?.getAttribute("aria-expanded"),
            seg2Expanded: seg2.querySelector('[data-testid="message-execution-steps-segment-trigger-2"]')?.getAttribute("aria-expanded"),
          };
        },
        { p1: midPara1, fin: finalReply },
      );

      expect(coldReloadOrder).not.toBeNull();
      expect(coldReloadOrder!.seg0Expanded).toBe("false");
      expect(coldReloadOrder!.seg2Expanded).toBe("false");
      expect(coldReloadOrder!.seg0Top).toBeLessThan(coldReloadOrder!.briefTop);
      expect(coldReloadOrder!.briefTop).toBeLessThan(coldReloadOrder!.seg1Top);
      expect(coldReloadOrder!.seg1Top).toBeLessThan(coldReloadOrder!.midTop);
      expect(coldReloadOrder!.midTop).toBeLessThan(coldReloadOrder!.qTop);
      expect(coldReloadOrder!.qTop).toBeLessThan(coldReloadOrder!.seg2Top);
      expect(coldReloadOrder!.seg2Top).toBeLessThan(coldReloadOrder!.finTop);

      // F-3: Clicking a cold-loaded answered question card ONCE must lazy-load trace and STAY open
      // showing full question options without auto-collapsing after hydration!
      await page.click('[data-testid="execution-question-toggle-q1"]');
      await page.waitForFunction(
        () => {
          const toggle = document.querySelector('[data-testid="execution-question-toggle-q1"]');
          const detail = document.querySelector('[data-testid="execution-question-detail-q1"]');
          return (
            toggle?.getAttribute("aria-expanded") === "true" &&
            Boolean(detail?.textContent?.includes("方案 B：保留延迟骨架屏")) &&
            Boolean(detail?.textContent?.includes("方案 A：后端预填充缓存"))
          );
        },
        { timeout: 10_000 },
      );

      // Expanding ONLY Stage 2 leaves Stage 1 collapsed while midProse stays stationary and question stays open
      await page.click('[data-testid="message-execution-steps-segment-trigger-2"]');
      await page.waitForSelector('[data-testid="execution-step-w1"]', { timeout: 10_000 });
      const afterColdExpand = await page.evaluate((p1) => {
        const msg = document.querySelector('[data-testid^="msg-assistant-"]');
        const midEl = Array.from(msg?.querySelectorAll("p") ?? []).find((p) => (p.textContent ?? "").includes(p1));
        return {
          seg0Expanded: msg?.querySelector('[data-testid="message-execution-steps-trigger"]')?.getAttribute("aria-expanded"),
          seg2Expanded: msg?.querySelector('[data-testid="message-execution-steps-segment-trigger-2"]')?.getAttribute("aria-expanded"),
          qExpanded: msg?.querySelector('[data-testid="execution-question-toggle-q1"]')?.getAttribute("aria-expanded"),
          midTop: midEl ? Math.round(midEl.getBoundingClientRect().top) : -1,
        };
      }, midPara1);
      expect(afterColdExpand.seg0Expanded).toBe("false");
      expect(afterColdExpand.seg2Expanded).toBe("true");
      expect(afterColdExpand.qExpanded).toBe("true");
      expect(Math.abs(afterColdExpand.midTop - Math.round(coldReloadOrder!.midTop))).toBeLessThanOrEqual(4);

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);

  runTest("F-1: interrupted turn with opening commentary renders commentary once across settlement, cold reload, and trace expansion", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "InterruptedCommentaryDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const openingCommentary = "我先确认当前仓库关联的 Gitee 项目，以及能否读取它的需求列表。";
    const mockDriver: HarnessRunDriver = {
      id: "codex_app_server",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-codex", stdioPipe: false }),
      capabilities: () => ({ steerMode: "cancel_and_continue", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onDelta("text", openingCommentary);
          options.onTraceEvent({
            type: "assistant.message",
            turnIndex: 1,
            text: openingCommentary,
            phase: "commentary",
          });
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "cmd-1",
            toolName: "exec",
            category: "bash",
            summary: "git remote -v",
          });
          // Simulate interruption before final_answer: reply tracker falls back to openingCommentary
          options.onReplyText(openingCommentary);
          return { exitCode: 1, sessionId: "sess-int-1", reusable: false, errorMessage: "interrupted" };
        })();
        return {
          driverId: "codex_app_server",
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
      initialHarnesses: [mockCodexHarness()],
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
      await page.waitForSelector('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "查看 Gitee 需求列表");
      await page.click('[data-testid="composer-send-btn"]');

      // 1. After failed/interrupted settlement (hydrated trace still in store), opening commentary appears ONCE
      await page.waitForSelector('[data-testid="msg-status-failed"]', { timeout: 10_000 });
      const countCommentary = () =>
        page.evaluate((expected) => {
          const msg = document.querySelector('[data-testid^="msg-assistant-"]');
          if (!msg) return -1;
          return Array.from(msg.querySelectorAll("p")).filter((p) => (p.textContent ?? "").includes(expected)).length;
        }, openingCommentary);
      expect(await countCommentary()).toBe(1);

      // 2. Cold reload (renders from persisted msg.blocks): opening commentary STILL appears ONCE
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="msg-status-failed"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="message-execution-steps"]', { timeout: 10_000 });
      expect(await countCommentary()).toBe(1);

      // 3. Expanding steps hydrates trace JSONL: opening commentary STILL appears ONCE
      await page.click('[data-testid="message-execution-steps-trigger"]');
      await page.waitForSelector('[data-testid="execution-step-cmd-1"]', { timeout: 10_000 });
      expect(await countCommentary()).toBe(1);

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
