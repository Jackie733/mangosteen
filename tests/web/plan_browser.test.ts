import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HTTPRequest, Page } from "puppeteer-core";
import { createTask, createTaskWorktree, getTask, initProject, saveTaskPlan } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { isOsSandboxAvailable } from "../../src/hub/sandbox_guard.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness, FEED_VIEWPORT, readFeedScrollTop, seedLongConversation, waitForCondition, waitForFeedBottom, waitForRunCount } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen v7 Browser E2E — Plan Quoting & Auto-Open", () => {
  const runPlanAutoOpenTest = browserEnv && isOsSandboxAvailable() ? test : test.skip;
  runTest("keeps plan quoting available during streamed chat scrolling and dismisses it for plan scrolling", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await seedLongConversation(repoRoot, "Streaming plan quotes", "PLAN-STREAM-HISTORY");
    const marker = "流式回复期间仍然可以引用 PLAN-STREAM-QUOTE";
    const codeMarker = "PLAN_STREAM_CODE";
    await saveTaskPlan(
      repoRoot,
      task.id,
      `# 流式引用计划\n\n${marker}\n\n\`\`\`ts\nconst ${codeMarker} = "${"long-code-".repeat(50)}";\n\`\`\`\n\n` +
        Array.from({ length: 40 }, (_, i) => `计划段落 ${i}，用于验证面板滚动。`).join("\n\n"),
    );

    const stream = Promise.withResolvers<(text: string) => void>();
    const finish = Promise.withResolvers<void>();
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        stream.resolve((text) => options.onDelta("text", text));
        return {
          driverId: "headless_cli",
          capabilities,
          done: finish.promise.then(() => {
            options.onReplyText("流式回复结束。");
            return { exitCode: 0 };
          }),
          cancel: finish.resolve,
          steer: async () => ({ accepted: true, mode: "native_mid_turn" }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) }),
    });
    handles.push(server);
    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page: Page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1600, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.type('[data-testid="composer-input"]', "持续输出，期间我要引用计划");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');
      const emit = await stream.promise;
      // Under Strategy A (turn-top anchoring), overflow one viewport and click scroll-to-bottom
      // to enter live bottom-following mode before verifying streamed auto-scroll events.
      emit("开始输出。\n\n" + "初始化流式占位段落。\n\n".repeat(28) + "INITIAL-OVERFLOW-MARKER\n\n");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("INITIAL-OVERFLOW-MARKER"),
      );
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      await page.click('[data-testid="scroll-to-bottom-btn"]');
      await page.waitForSelector('[data-testid="header-plan-pill"]');
      await page.click('[data-testid="header-plan-pill"]');
      const preview = '[data-testid="plan-document-preview"]';
      const quoteButton = '[data-testid="plan-quote-add-btn"]';
      const planViewport = '#mgs-right-panel [data-slot="scroll-area-viewport"]';
      const codeViewport = `${preview} .console-msg-code-scroll [data-slot="scroll-area-viewport"]`;
      await page.waitForSelector(preview);
      // Settle the panel transition before capturing fixed-position button coordinates.
      await page.waitForFunction(() => document.getElementById("mgs-right-panel")!.getAnimations().length === 0);
      await waitForFeedBottom(page);

      const selectText = async (text: string) => {
        await page.evaluate(({ selector, text }) => {
          const root = document.querySelector(selector)!;
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          let node: Node | null;
          while ((node = walker.nextNode())) {
            const offset = node.textContent!.indexOf(text);
            if (offset < 0) continue;
            const selection = window.getSelection()!;
            selection.removeAllRanges();
            selection.setBaseAndExtent(node, offset, node, offset + text.length);
            return;
          }
          throw new Error(`Missing plan text: ${text}`);
        }, { selector: preview, text });
        await page.waitForSelector(quoteButton, { visible: true });
      };
      await selectText(marker);
      const buttonBefore = await page.$eval(quoteButton, (el) => {
        const rect = el.getBoundingClientRect();
        return { x: rect.x, y: rect.y };
      });
      await page.$eval(FEED_VIEWPORT, (el) => {
        const viewport = el as HTMLElement;
        viewport.dataset.quoteTestScrolls = "0";
        viewport.addEventListener("scroll", () => {
          viewport.dataset.quoteTestScrolls = String(Number(viewport.dataset.quoteTestScrolls) + 1);
        });
      });

      // Emit separate real deltas, waiting for layout and a real auto-scroll each time.
      // The F-4 regression used to remove the quote button on the first feed scroll.
      for (let i = 0; i < 3; i += 1) {
        const previousTop = await readFeedScrollTop(page);
        const tail = `PLAN-STREAM-CHUNK-${i}`;
        emit("新增流式段落。\n\n".repeat(12) + tail + "\n\n");
        await page.waitForFunction((text) =>
          document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes(text), {}, tail);
        await waitForFeedBottom(page);
        await page.waitForFunction(({ selector, top, count }) => {
          const el = document.querySelector<HTMLElement>(selector)!;
          return el.scrollTop > top && Number(el.dataset.quoteTestScrolls) > count;
        }, {}, { selector: FEED_VIEWPORT, top: previousTop, count: i });
        expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(marker);
        const buttonAfter = await page.$eval(quoteButton, (el) => {
          const rect = el.getBoundingClientRect();
          return { x: rect.x, y: rect.y };
        });
        expect(buttonAfter).toEqual(buttonBefore);
      }
      await page.click(quoteButton);
      await page.waitForFunction((text) =>
        document.querySelector('[data-testid="plan-quote-card"]')?.textContent?.includes(text), {}, marker);
      // The driver is still running: quoting succeeded without waiting for streaming to finish.
      expect(await page.$('[data-testid="live-run-stream"]')).not.toBeNull();

      // A nested code viewport really moves selected code, so it must dismiss the button.
      await selectText(codeMarker);
      await page.$eval(codeViewport, (el) => new Promise<void>((resolve) => {
        el.addEventListener("scroll", () => resolve(), { once: true });
        el.scrollLeft = 80;
      }));
      await page.waitForSelector(quoteButton, { hidden: true });

      // The plan's ancestor viewport moves the whole selection and must also dismiss.
      await selectText(marker);
      await page.$eval(planViewport, (el) => new Promise<void>((resolve) => {
        el.addEventListener("scroll", () => resolve(), { once: true });
        el.scrollTop = 80;
      }));
      await page.waitForSelector(quoteButton, { hidden: true });
      await page.$eval(planViewport, (el) => new Promise<void>((resolve) => {
        el.addEventListener("scroll", () => resolve(), { once: true });
        el.scrollTop = 0;
      }));

      // This app does not normally scroll the page; cover both browser root event targets.
      for (const target of ["document", "window"]) {
        await selectText(marker);
        await page.evaluate((target) => {
          (target === "document" ? document : window).dispatchEvent(new Event("scroll"));
        }, target);
        await page.waitForSelector(quoteButton, { hidden: true });
      }
      await selectText(marker);
      await page.setViewport({ width: 1500, height: 900 });
      await page.waitForSelector(quoteButton, { hidden: true });
      expect(await page.$eval('[data-testid="plan-quote-card"]', (el) => el.textContent)).toContain(marker);
      expect(pageErrors).toEqual([]);
    } finally {
      finish.resolve();
      await browser.close();
    }
  }, 60_000);

  runTest("quotes selected plan text into the composer and sends it with the user opinion", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanQuotes",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "Plan quote task" });
    const marker1 = "后台每 5 秒轮询一次任务状态 PLANQUOTEONE";
    const marker2 = "失败时需要自动重试并记录日志 PLANQUOTETWO";
    const markerOld = "旧计划中的约定 PLANQUOTEOLD";
    const markerNew = "改用事件通知并补充失败恢复 PLANQUOTETHREE";
    const markerKeyboard = "键盘扩展选区 PLANQUOTEKEY";
    await saveTaskPlan(
      repoRoot,
      task.id,
      `# 计划标题\n\n${marker1}，并发处理同一任务。\n\n${marker2}，避免重复执行。\n\n${markerOld}，仅作为引用快照。\n`,
    );
    await createTaskWorktree(repoRoot, task.id);

    // The driver holds the turn open until the test adds one more quote from the old
    // plan, then persists an updated plan so the preview refresh can be asserted.
    let releaseRun: () => void = () => {};
    const runReleased = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const receivedPrompts: string[] = [];

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        receivedPrompts.push(options.prompt);
        const done = (async () => {
          await runReleased;
          await saveTaskPlan(
            repoRoot,
            task.id,
            `# 计划标题（已更新）\n\n${marker1}，并发处理同一任务。\n\n${markerNew}。\n\n${markerKeyboard}。\n`,
          );
          options.onReplyText("已按引用更新计划。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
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
    const dispatchBodies: Array<{ text?: string }> = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1600, height: 900 });
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setRequestInterception(true);
      page.on("request", (request: HTTPRequest) => {
        const url = new URL(request.url());
        if (request.method() === "POST" && url.pathname === `/api/tasks/${task.id}/turns`) {
          dispatchBodies.push(JSON.parse(request.postData() ?? "{}"));
        }
        void request.continue();
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="header-plan-pill"]');
      await page.click('[data-testid="header-plan-pill"]');
      await page.waitForFunction(
        (m: string) => (document.querySelector('[data-testid="plan-document-preview"]')?.textContent ?? "").includes(m),
        { timeout: 10_000 },
        marker1,
      );
      // Wait for the right panel opening animation to settle so drag coordinates stay valid.
      await new Promise((resolve) => setTimeout(resolve, 900));

      const quoteBtn = '[data-testid="plan-quote-add-btn"]';

      // Reversed cross-line drag: press at the end of the second paragraph and release
      // at the start of the first. The quote button must follow the release point (the
      // top line), not the document end of the normalized range.
      const reverseDrag = await page.evaluate(
        ({ topMarker, bottomMarker }: { topMarker: string; bottomMarker: string }) => {
          const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
          const rectFor = (marker: string) => {
            const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
            let node: Node | null;
            while ((node = walker.nextNode())) {
              const idx = node.textContent!.indexOf(marker);
              if (idx >= 0) {
                const range = document.createRange();
                range.setStart(node, idx);
                range.setEnd(node, idx + marker.length);
                const rect = range.getBoundingClientRect();
                return {
                  left: rect.left,
                  right: rect.right,
                  top: rect.top,
                  bottom: rect.bottom,
                  height: rect.height,
                };
              }
            }
            throw new Error(`marker not found: ${marker}`);
          };
          const top = rectFor(topMarker);
          const bottom = rectFor(bottomMarker);
          return {
            x1: bottom.right - 2,
            y1: bottom.top + bottom.height / 2,
            x2: top.left + 2,
            y2: top.top + top.height / 2,
            top,
            bottom,
          };
        },
        { topMarker: marker1, bottomMarker: marker2 },
      );
      await page.mouse.move(reverseDrag.x1, reverseDrag.y1);
      await page.mouse.down();
      await page.mouse.move(reverseDrag.x2, reverseDrag.y2, { steps: 12 });
      await page.mouse.up();
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });
      // The drag started on the lower line, so the selection anchor is the range end.
      expect(
        await page.evaluate(() => {
          const sel = window.getSelection()!;
          const range = sel.getRangeAt(0);
          return sel.anchorNode === range.endContainer && sel.anchorOffset === range.endOffset;
        }),
      ).toBe(true);
      const reverseButton = await page.$eval(quoteBtn, (el: Element) => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      });
      // F-3 regression: a bottom-up selection releases at the top line, so the button
      // must be anchored to the first client rect, above that line. The pre-fix code
      // used the last rect and floated the button between the two selected lines.
      expect(reverseButton.bottom).toBeLessThanOrEqual(reverseDrag.top.top);
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="plan-quote-add-btn"]'),
        { timeout: 5_000 },
      );

      // Real mouse drag over the first plan sentence.
      const dragBox = await page.evaluate((marker: string) => {
        const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
        const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const idx = node.textContent!.indexOf(marker);
          if (idx >= 0) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + marker.length);
            const rect = range.getBoundingClientRect();
            return { x1: rect.left + 2, x2: rect.right - 2, y: rect.top + rect.height / 2 };
          }
        }
        throw new Error("marker not found");
      }, marker1);
      await page.mouse.move(dragBox.x1, dragBox.y);
      await page.mouse.down();
      await page.mouse.move(dragBox.x2, dragBox.y, { steps: 12 });
      await page.mouse.up();
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });

      // Pure icon button: no visible text label, accessible name only.
      expect(await page.$eval(quoteBtn, (el: Element) => (el.textContent ?? "").trim())).toBe("");
      expect(await page.$eval(quoteBtn, (el: Element) => el.getAttribute("aria-label"))).toBe("引用到 Composer");
      await page.click(quoteBtn);
      await page.waitForFunction(
        (m: string) => (document.querySelector('[data-testid="plan-quotes"]')?.textContent ?? "").includes(m),
        { timeout: 5_000 },
        marker1,
      );
      await page.waitForFunction(() => document.activeElement?.id === "mgs-composer-input");

      // Second quote via a DOM Range selection.
      await page.evaluate((marker: string) => {
        const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
        const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const idx = node.textContent!.indexOf(marker);
          if (idx >= 0) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + marker.length);
            const sel = window.getSelection()!;
            sel.removeAllRanges();
            sel.addRange(range);
            return;
          }
        }
        throw new Error("marker2 not found");
      }, marker2);
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });
      await page.click(quoteBtn);
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="plan-quote-card"]').length === 2,
        { timeout: 5_000 },
      );

      // Re-selecting the first sentence is a duplicate: toast, still two cards.
      await page.evaluate((marker: string) => {
        const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
        const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const idx = node.textContent!.indexOf(marker);
          if (idx >= 0) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + marker.length);
            const sel = window.getSelection()!;
            sel.removeAllRanges();
            sel.addRange(range);
            return;
          }
        }
        throw new Error("marker dup not found");
      }, marker1);
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });
      await page.click(quoteBtn);
      await page.waitForFunction(
        () => (document.body.innerText ?? "").includes("该内容已添加"),
        { timeout: 5_000 },
      );
      expect(await page.$$eval('[data-testid="plan-quote-card"]', (els) => els.length)).toBe(2);
      await page.keyboard.press("Escape");

      // Quotes alone cannot be sent, and /check with quotes is blocked with a hint.
      await page.type('[data-testid="composer-input"]', "/check");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForFunction(
        () => (document.body.innerText ?? "").includes("先移除引用"),
        { timeout: 5_000 },
      );
      expect(dispatchBodies).toHaveLength(0);
      await page.click('[data-testid="composer-input"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");

      await page.type('[data-testid="composer-input"]', "这里改用事件通知，并补充失败恢复");
      await page.click('[data-testid="composer-send-btn"]');
      await waitForCondition(() => receivedPrompts.length === 1);

      // The controlled driver must receive the user's opinion plus both quote snapshots.
      // The prompt also embeds the current plan, so scope quote assertions to the appended section.
      const received = receivedPrompts[0] ?? "";
      expect(received).toContain("这里改用事件通知，并补充失败恢复");
      expect(received).toContain("### 引用的计划片段");
      const quotesSection = received.slice(received.indexOf("### 引用的计划片段"));
      expect(quotesSection).toContain(`> ${marker1}`);
      expect(quotesSection).toContain(`> ${marker2}`);
      expect(quotesSection).not.toContain(markerOld);
      // Successful send clears the submitted quote cards while the turn is in flight.
      await page.waitForFunction(() => !document.querySelector('[data-testid="plan-quotes"]'), { timeout: 5_000 });

      // Keep one quote from the old plan alive while the agent finishes and rewrites plan.md.
      await page.evaluate((marker: string) => {
        const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
        const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const idx = node.textContent!.indexOf(marker);
          if (idx >= 0) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + marker.length);
            const sel = window.getSelection()!;
            sel.removeAllRanges();
            sel.addRange(range);
            return;
          }
        }
        throw new Error("old plan marker not found");
      }, markerOld);
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });
      await page.click(quoteBtn);
      await page.waitForFunction(
        (m: string) => (document.querySelector('[data-testid="plan-quote-card"]')?.textContent ?? "").includes(m),
        { timeout: 5_000 },
        markerOld,
      );

      releaseRun();
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已按引用更新计划"),
        { timeout: 10_000 },
      );
      // The updated plan is re-fetched and replaces the preview...
      await page.waitForFunction(
        (m: string) =>
          (document.querySelector('[data-testid="plan-document-preview"]')?.textContent ?? "").includes(m),
        { timeout: 10_000 },
        markerNew,
      );
      expect(
        await page.$eval('[data-testid="plan-document-preview"]', (el) => el.textContent ?? ""),
      ).not.toContain(markerOld);
      // ...but the quote is a snapshot taken from the old plan, so its card text is unchanged.
      expect(await page.$eval('[data-testid="plan-quote-card"]', (el) => el.textContent ?? "")).toContain(markerOld);

      // Keyboard selection: start from a caret at the marker and feed real Shift+Arrow
      // keydowns while growing the range one character per step. Headless Chromium does
      // not run the native selection command on non-editable content, so the range is
      // applied explicitly; the key events still exercise the component's keyboard path.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.evaluate((marker: string) => {
        const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
        const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const idx = node.textContent!.indexOf(marker);
          if (idx >= 0) {
            node.parentElement?.scrollIntoView({ block: "center" });
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx);
            const sel = window.getSelection()!;
            sel.removeAllRanges();
            sel.addRange(range);
            return;
          }
        }
        throw new Error("keyboard marker not found");
      }, markerKeyboard);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await page.keyboard.down("Shift");
      for (let i = 0; i < [...markerKeyboard].length; i += 1) {
        await page.keyboard.press("ArrowRight");
        await page.evaluate(
          ({ marker, length }: { marker: string; length: number }) => {
            const preview = document.querySelector('[data-testid="plan-document-preview"]')!;
            const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
            let node: Node | null;
            while ((node = walker.nextNode())) {
              const idx = node.textContent!.indexOf(marker);
              if (idx >= 0) {
                window.getSelection()!.setBaseAndExtent(node, idx, node, idx + length);
                return;
              }
            }
            throw new Error("keyboard marker not found while extending");
          },
          { marker: markerKeyboard, length: i + 1 },
        );
      }
      await page.keyboard.up("Shift");
      await page.waitForSelector(quoteBtn, { visible: true, timeout: 5_000 });
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(markerKeyboard);
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).not.toBe(
        "plan-quote-add-btn",
      );
      await page.keyboard.press("Tab");
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "plan-quote-add-btn",
        { timeout: 5_000 },
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        (m: string) =>
          [...document.querySelectorAll('[data-testid="plan-quote-card"]')].some((el) =>
            (el.textContent ?? "").includes(m),
          ),
        { timeout: 5_000 },
        markerKeyboard,
      );
      // Keyboard-added quote contains the fully extended marker, not the first Shift+Arrow step.
      expect(await page.$$eval('[data-testid="plan-quote-card"]', (els) => els.length)).toBe(2);

      expect(dispatchBodies).toHaveLength(1);
      const sent = dispatchBodies[0]!.text ?? "";
      expect(sent.startsWith("这里改用事件通知，并补充失败恢复")).toBe(true);
      expect(sent).toContain("### 引用的计划片段");
      expect(sent).toContain(`> ${marker1}`);
      expect(sent).toContain(`> ${marker2}`);
      expect(pageErrors).toEqual([]);
    } finally {
      releaseRun();
      await browser.close();
    }
  }, 60_000);

  runPlanAutoOpenTest("auto-opens the right Plan panel after a Plan run generates plan.md", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanAutoOpen",
      automation: { autoCheck: false, autoHeal: false },
    });

    let releasePlanRun: () => void = () => {};
    const planGate = new Promise<void>((resolve) => {
      releasePlanRun = resolve;
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const planMatch = /(?:Plan file:|plan document at) `([^`]+)`/.exec(options.prompt);
          if (!planMatch) {
            options.onReplyText("未找到 plan.md 路径。");
            return { exitCode: 1 };
          }
          const planPath = planMatch[1]!;
          fs.mkdirSync(path.dirname(planPath), { recursive: true });
          fs.writeFileSync(planPath, "# 自动打开的方案\n\nPLAN_AUTO_OPEN_MARKER\n", "utf8");
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "plan-write",
            toolName: "write_file",
            category: "write",
            summary: "写入 plan.md",
            filesTouched: ["plan.md"],
          });
          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "plan-write",
            toolName: "write_file",
            category: "write",
            summary: "写入 plan.md",
            filesTouched: ["plan.md"],
          });
          // Hold the run open after the write: the panel must not pop open mid-run.
          await planGate;
          options.onReplyText("技术方案已生成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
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
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      // Right panel starts closed.
      expect(await page.$eval("#mgs-right-panel", (panel) => [panel.hasAttribute("inert"), panel.getBoundingClientRect().width]))
        .toEqual([true, 0]);

      // Compose a new task with /plan (via Shift+Tab shortcut) and send it.
      expect(await page.$('[data-testid="composer-mode-toggle"]')).toBeNull();
      await page.focus('[data-testid="composer-input"]');
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      await page.waitForFunction(
        () => (document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value ?? "") === "/plan ",
      );
      await page.type('[data-testid="composer-input"]', "分析需求并写技术方案");
      await page.click('[data-testid="composer-send-btn"]');

      // The mock writes plan.md mid-run; the header pill appears once the
      // detail refresh lands, but the run has not finished generating yet.
      await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Let the Plan run finish: the right panel auto-opens on the Plan tab
      // showing the generated document.
      releasePlanRun();
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("mgs-right-panel");
          return Boolean(
            panel &&
            !panel.hasAttribute("inert") &&
            panel.getAttribute("data-open") === "true" &&
            (panel.textContent ?? "").includes("PLAN_AUTO_OPEN_MARKER"),
          );
        },
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="right-tab-plan"]')).not.toBeNull();

      // Closing it manually afterwards stays closed (no reopen loop).
      await page.$eval('[data-testid="toggle-right-panel-btn"]', (button) => {
        (button as HTMLButtonElement).click();
      });
      await page.waitForFunction(
        () => document.getElementById("mgs-right-panel")?.hasAttribute("inert"),
        { timeout: 5_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      releasePlanRun();
      await browser.close();
    }
  }, 60_000);

  runPlanAutoOpenTest("auto-opens when a Plan run finishes before the first detail response", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanAutoOpenEarlyFinish",
      automation: { autoCheck: false, autoHeal: false },
    });

    let resolvePlanEnded: () => void = () => {};
    const planEnded = new Promise<void>((resolve) => {
      resolvePlanEnded = resolve;
    });
    let releasePlanWrite: () => void = () => {};
    const planWriteGate = new Promise<void>((resolve) => {
      releasePlanWrite = resolve;
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          // Wait until the first GET /api/tasks/:id request is held by the browser so the
          // Plan run finishes AFTER POST /api/tasks returns and BEFORE the first detail lands.
          await planWriteGate;
          const planMatch = /(?:Plan file:|plan document at) `([^`]+)`/.exec(options.prompt);
          if (!planMatch) {
            options.onReplyText("未找到 plan.md 路径。");
            return { exitCode: 1 };
          }
          const planPath = planMatch[1]!;
          fs.mkdirSync(path.dirname(planPath), { recursive: true });
          fs.writeFileSync(planPath, "# 首屏前完成的方案\n\nPLAN_EARLY_DETAIL_MARKER\n", "utf8");
          options.onReplyText("技术方案已生成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
    const unsubscribe = executor.subscribe((event) => {
      const run = event.run as { action?: string } | undefined;
      if (event.type === "run.ended" && run?.action === "plan") resolvePlanEnded();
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
    let holdTaskDetails = true;
    let heldDetailRequests = 0;
    let releaseDetails: () => void = () => {};
    const detailGate = new Promise<void>((resolve) => {
      releaseDetails = () => {
        holdTaskDetails = false;
        resolve();
      };
    });
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (holdTaskDetails && request.method() === "GET" && /^\/api\/tasks\/task-[a-z0-9]{6,24}$/.test(url.pathname)) {
          heldDetailRequests += 1;
          releasePlanWrite();
          void detailGate.then(() => request.continue()).catch(() => {});
          return;
        }
        void request.continue().catch(() => {});
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Compose a new Plan task via /plan; the mock writes plan.md and exits immediately.
      await page.type('[data-testid="composer-input"]', "/plan 分析需求并写技术方案");
      await page.click('[data-testid="composer-send-btn"]');

      // Wait for the Plan run itself to end before any task detail response is
      // allowed through. This is the timing that previously lost the run.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Plan run did not finish")), 10_000);
        void planEnded.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const detailDeadline = Date.now() + 10_000;
      while (heldDetailRequests === 0) {
        if (Date.now() > detailDeadline) throw new Error("The first task detail request never arrived");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Release the delayed detail response: the already-finished Plan run must
      // still auto-open the panel on its generated document.
      releaseDetails();
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("mgs-right-panel");
          return Boolean(
            panel &&
            !panel.hasAttribute("inert") &&
            (panel.textContent ?? "").includes("PLAN_EARLY_DETAIL_MARKER"),
          );
        },
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="right-tab-plan"]')).not.toBeNull();

      // Browsing the completed task in a fresh session must stay closed: only
      // dispatch-time registrations may auto-open, never a historical plan.md.
      await page.$eval('[data-testid="toggle-right-panel-btn"]', (button) => {
        (button as HTMLButtonElement).click();
      });
      await page.waitForFunction(
        () => document.getElementById("mgs-right-panel")?.hasAttribute("inert"),
        { timeout: 5_000 },
      );
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Opening the root URL starts a fresh blank session; clicking the completed task also keeps the right panel closed.
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      const taskId = fs
        .readdirSync(path.join(repoRoot, ".mangosteen", "tasks"))
        .find((name) => name.startsWith("task-"));
      expect(taskId).toBeDefined();
      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);
      await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      releaseDetails();
      unsubscribe();
      await browser.close();
    }
  }, 60_000);

  runPlanAutoOpenTest("auto-opens when a handshake fallback Plan run finishes before the create response", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanAutoOpenFallback",
      automation: { autoCheck: false, autoHeal: false },
    });

    const endedPlanRuns: Array<{
      id: string;
      status: string;
      parentRunId?: string;
    }> = [];
    let releasePlanRunsEnded: () => void = () => {};
    const planRunsEnded = new Promise<void>((resolve) => {
      releasePlanRunsEnded = resolve;
    });

    // The first attempt speaks the RPC transport but fails its handshake before
    // dispatching a turn. The executor then starts a headless fallback run with
    // a new runId that is only linked through `parentRunId`.
    const handshakeFailureDriver: HarnessRunDriver = {
      id: "acp",
      canHandle: (ctx) => !ctx.disableRpcStdio,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-rpc", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: () => {
        const done = (async () => ({ exitCode: 1, handshakeFailed: true }))();
        return {
          driverId: "acp",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const fallbackDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock-cli", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const planMatch = /(?:Plan file:|plan document at) `([^`]+)`/.exec(options.prompt);
          if (!planMatch) {
            options.onReplyText("未找到 plan.md 路径。");
            return { exitCode: 1 };
          }
          const planPath = planMatch[1]!;
          fs.mkdirSync(path.dirname(planPath), { recursive: true });
          fs.writeFileSync(planPath, "# 回退生成的方案\n\nPLAN_FALLBACK_MARKER\n", "utf8");
          options.onReplyText("技术方案已生成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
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
      initialHarnesses: [],
      driverRegistry: new RunDriverRegistry([handshakeFailureDriver, fallbackDriver]),
    });
    const unsubscribe = executor.subscribe((event) => {
      if (event.type !== "run.ended") return;
      const run = event.run as { id?: string; action?: string; status?: string; parentRunId?: string } | undefined;
      if (!run || run.action !== "plan" || !run.id || !run.status) return;
      endedPlanRuns.push({
        id: run.id,
        status: run.status,
        ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
      });
      if (endedPlanRuns.length >= 2) releasePlanRunsEnded();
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
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      // Hold the create response after the server has dispatched the task. Both
      // runs finish while the UI still awaits the response and has not selected
      // the task yet, so it can only learn about the fallback from task detail.
      await page.evaluateOnNewDocument(() => {
        const originalFetch = window.fetch.bind(window);
        let holdingCreate = true;
        let releaseCreate: (() => void) | null = null;
        (window as unknown as { __mgsReleaseCreate: () => void }).__mgsReleaseCreate = () => {
          holdingCreate = false;
          releaseCreate?.();
        };
        window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await originalFetch(input, init);
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
          if (holdingCreate && method === "POST" && new URL(rawUrl, window.location.href).pathname === "/api/tasks") {
            await new Promise<void>((resolve) => {
              releaseCreate = resolve;
            });
          }
          return response;
        }) as typeof fetch;
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      await page.type('[data-testid="composer-input"]', "/plan 分析需求并写技术方案");
      await page.click('[data-testid="composer-send-btn"]');

      // The original handshake failure and the successful fallback both end
      // before the create response is released to the UI.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Plan fallback runs did not finish")), 10_000);
        void planRunsEnded.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      expect(endedPlanRuns.map((run) => run.status)).toEqual(["failed", "succeeded"]);
      expect(endedPlanRuns[1]?.parentRunId).toBe(endedPlanRuns[0]?.id);
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Release the create response. The UI only registered the original runId,
      // so it must follow `parentRunId` in the detail to see the successful run.
      await page.evaluate(() => {
        (window as unknown as { __mgsReleaseCreate?: () => void }).__mgsReleaseCreate?.();
      });
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("mgs-right-panel");
          return Boolean(
            panel &&
            !panel.hasAttribute("inert") &&
            (panel.textContent ?? "").includes("PLAN_FALLBACK_MARKER"),
          );
        },
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="right-tab-plan"]')).not.toBeNull();

      const taskId = fs
        .readdirSync(path.join(repoRoot, ".mangosteen", "tasks"))
        .find((name) => name.startsWith("task-"));
      expect(taskId).toBeDefined();
      const runs = getTask(repoRoot, taskId!).state.runs;
      expect(runs).toHaveLength(2);
      expect(runs[0]).toMatchObject({ action: "plan", status: "failed" });
      expect(runs[1]).toMatchObject({
        action: "plan",
        status: "succeeded",
        parentRunId: runs[0]!.id,
      });
      expect(pageErrors).toEqual([]);
    } finally {
      unsubscribe();
      await browser.close();
    }
  }, 60_000);

  runPlanAutoOpenTest("keeps the Plan panel closed when a delayed dispatch response returns after the run was consumed", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanAutoOpenLateDispatch",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "已有任务", mode: "plan" });

    let releasePlanRun: () => void = () => {};
    const planGate = new Promise<void>((resolve) => {
      releasePlanRun = resolve;
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const planMatch = /(?:Plan file:|plan document at) `([^`]+)`/.exec(options.prompt);
          if (!planMatch) {
            options.onReplyText("未找到 plan.md 路径。");
            return { exitCode: 1 };
          }
          const planPath = planMatch[1]!;
          fs.mkdirSync(path.dirname(planPath), { recursive: true });
          fs.writeFileSync(planPath, "# 延迟派发的方案\n\nPLAN_LATE_DISPATCH_MARKER\n", "utf8");
          // Keep the run open until the UI has observed it, so the panel opens
          // from the live run/detail path rather than the dispatch response.
          await planGate;
          options.onReplyText("技术方案已生成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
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
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      // Hold the dispatch response after the server has already started the
      // run: live events and detail refreshes reach the UI first.
      await page.evaluateOnNewDocument(() => {
        const originalFetch = window.fetch.bind(window);
        let holdingTurn = true;
        let releaseTurn: (() => void) | null = null;
        (window as unknown as { __mgsReleaseTurn: () => void }).__mgsReleaseTurn = () => {
          holdingTurn = false;
          releaseTurn?.();
        };
        window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await originalFetch(input, init);
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
          const pathname = new URL(rawUrl, window.location.href).pathname;
          if (holdingTurn && method === "POST" && /^\/api\/tasks\/[^/]+\/turns$/.test(pathname)) {
            await new Promise<void>((resolve) => {
              releaseTurn = () => resolve();
            });
          }
          return response;
        }) as typeof fetch;
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="toggle-right-panel-btn"]', { timeout: 10_000 });
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      await page.type('[data-testid="composer-input"]', "/plan 更新已有任务的技术方案");
      await page.click('[data-testid="composer-send-btn"]');

      // The run writes plan.md mid-run; the header pill appears, but the held
      // run keeps the panel closed until it actually finishes.
      await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      releasePlanRun();
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("mgs-right-panel");
          return Boolean(
            panel &&
            !panel.hasAttribute("inert") &&
            (panel.textContent ?? "").includes("PLAN_LATE_DISPATCH_MARKER"),
          );
        },
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="right-tab-plan"]')).not.toBeNull();

      // The user closes the auto-opened panel before the dispatch response
      // arrives. The late response must not revive this consumed run.
      await page.$eval('[data-testid="toggle-right-panel-btn"]', (button) => {
        (button as HTMLButtonElement).click();
      });
      await page.waitForFunction(
        () => document.getElementById("mgs-right-panel")?.hasAttribute("inert"),
        { timeout: 5_000 },
      );

      await page.evaluate(() => {
        (window as unknown as { __mgsReleaseTurn?: () => void }).__mgsReleaseTurn?.();
      });
      // The composer clears its draft only after the dispatch response resumes,
      // which proves the late registration path has run.
      await page.waitForFunction(
        () => document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value === "",
        { timeout: 5_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await page
        .evaluate(() => {
          (window as unknown as { __mgsReleaseTurn?: () => void }).__mgsReleaseTurn?.();
        })
        .catch(() => {});
      releasePlanRun();
      await browser.close();
    }
  }, 60_000);

  runPlanAutoOpenTest.each(["after", "before"] as const)("keeps the Plan panel closed after a late dispatch response when navigating %s observing the run", async (navigate) => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "PlanAutoOpenAbandonedDispatch",
      automation: { autoCheck: false, autoHeal: false },
    });
    const planTask = await createTask(repoRoot, { title: "计划任务 A", mode: "plan" });
    const otherTask = await createTask(repoRoot, { title: "其他任务 B" });

    let releasePlanRun: () => void = () => {};
    const planGate = new Promise<void>((resolve) => {
      releasePlanRun = resolve;
    });

    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const planMatch = /(?:Plan file:|plan document at) `([^`]+)`/.exec(options.prompt);
          if (!planMatch) {
            options.onReplyText("未找到 plan.md 路径。");
            return { exitCode: 1 };
          }
          const planPath = planMatch[1]!;
          fs.mkdirSync(path.dirname(planPath), { recursive: true });
          fs.writeFileSync(planPath, "# 后台完成的方案\n\nPLAN_ABANDONED_DISPATCH_MARKER\n", "utf8");
          // Keep the run alive until the UI has switched away from its task,
          // so the run finishes in the background with the observation gone.
          await planGate;
          options.onReplyText("技术方案已生成。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([mockDriver]) });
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
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      // Hold the dispatch response until after navigating away and back.
      // To cover leaving before any run can be observed, also hold the request
      // until task B is selected.
      await page.evaluateOnNewDocument((holdRequest) => {
        const controls = window as unknown as { __mgsStartTurn?: () => void; __mgsReleaseTurn: () => void };
        const originalFetch = window.fetch.bind(window);
        let holdingTurn = true;
        let releaseTurn: (() => void) | null = null;
        controls.__mgsReleaseTurn = () => {
          holdingTurn = false;
          releaseTurn?.();
        };
        window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
          const pathname = new URL(rawUrl, window.location.href).pathname;
          const isTurn = method === "POST" && /^\/api\/tasks\/[^/]+\/turns$/.test(pathname);
          if (isTurn && holdRequest) {
            await new Promise<void>((resolve) => {
              controls.__mgsStartTurn = () => resolve();
            });
          }
          const response = await originalFetch(input, init);
          if (isTurn && holdingTurn) {
            await new Promise<void>((resolve) => {
              releaseTurn = () => resolve();
            });
          }
          return response;
        }) as typeof fetch;
      }, navigate === "before");

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${planTask.id}"]`, { timeout: 10_000 });
      await page.waitForSelector(`[data-testid="sidebar-task-${otherTask.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${planTask.id}"]`);
      await page.waitForSelector('[data-testid="toggle-right-panel-btn"]', { timeout: 10_000 });
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      await page.type('[data-testid="composer-input"]', "/plan 更新已有任务的技术方案");
      await page.click('[data-testid="composer-send-btn"]');
      if (navigate === "before") {
        await page.waitForFunction(
          () => typeof (window as unknown as { __mgsStartTurn?: () => void }).__mgsStartTurn === "function",
          { timeout: 10_000 },
        );
        expect(await page.$('[data-testid="header-plan-pill"]')).toBeNull();
      } else {
        await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      }
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      // Switch away while the Plan run is still gated. Task A finishes in the
      // background; its abandoned observation must not open the panel later.
      await page.click(`[data-testid="sidebar-task-${otherTask.id}"]`);
      await page.waitForFunction(
        (title) =>
          [...document.querySelectorAll('[data-testid="mgs-center-stage"] header button')].some(
            (button) => button.textContent?.trim() === title,
          ),
        { timeout: 10_000 },
        "其他任务 B",
      );
      if (navigate === "before") {
        await page.evaluate(() => {
          (window as unknown as { __mgsStartTurn: () => void }).__mgsStartTurn();
        });
      }
      releasePlanRun();
      await waitForRunCount(repoRoot, planTask.id, 1);
      expect(getTask(repoRoot, planTask.id).state.runs.at(-1)?.status).toBe("succeeded");

      // Return to task A before the held dispatch response is released.
      await page.click(`[data-testid="sidebar-task-${planTask.id}"]`);
      await page.waitForFunction(
        (title) =>
          [...document.querySelectorAll('[data-testid="mgs-center-stage"] header button')].some(
            (button) => button.textContent?.trim() === title,
          ),
        { timeout: 10_000 },
        "计划任务 A",
      );
      await page.waitForSelector('[data-testid="header-plan-pill"]', { timeout: 10_000 });
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);

      await page.evaluate(() => {
        (window as unknown as { __mgsReleaseTurn?: () => void }).__mgsReleaseTurn?.();
      });
      // Wait for the composer to process the delayed response.
      await page.waitForFunction(
        () => document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value === "",
        { timeout: 5_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(await page.$eval("#mgs-right-panel", (panel) => panel.hasAttribute("inert"))).toBe(true);
      expect(await page.$eval('[data-testid="toggle-right-panel-btn"]', (button) => button.getAttribute("aria-expanded"))).toBe("false");
      expect(pageErrors).toEqual([]);
    } finally {
      await page
        .evaluate(() => {
          (window as unknown as { __mgsReleaseTurn?: () => void }).__mgsReleaseTurn?.();
        })
        .catch(() => {});
      releasePlanRun();
      await browser.close();
    }
  }, 60_000);
});
