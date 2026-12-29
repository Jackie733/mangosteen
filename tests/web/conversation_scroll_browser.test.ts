import { mockCodexHarness } from "../mock_harness.ts";
import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HTTPRequest } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, getTask, initProject, updateProjectConfig } from "../../src/core/engine.ts";
import { withProjectWriteLock } from "../../src/core/fs.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness, FEED_VIEWPORT, makeSiblingGitRepo, readFeedDistance, readFeedScrollTop, sampleComposerMotion, seedLongConversation, waitForCompletedTaskRuns, waitForComposerSettled, waitForCondition, waitForFeedBottom, waitForRunCount } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen v7 Browser E2E — Conversation, Composer & Scroll", () => {
  runTest("dispatches to the latest run's model while task detail is still loading", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "V7LazyDetail",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });
    const created = await createTask(repoRoot, { title: "Lazy detail task" });
    const taskId = created.id;
    await createTaskWorktree(repoRoot, taskId);

    const spawnedTargets: Array<{ harness: string; model: string }> = [];
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: (ctx) => {
        spawnedTargets.push({ harness: ctx.target.harness, model: ctx.target.model });
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
      }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onReplyText("已处理。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "mock",
          capabilities: {
            steerMode: "native_mid_turn",
            tokenStreaming: true,
            nativeResume: true,
          },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          subscription: "none",
          installed: true,
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" }],
        },
        {
          id: "agy",
          label: "AGY",
          subscription: "none",
          installed: true,
          executable: "agy",
          defaultModel: "gemini-4-neon",
          detectedAt: Date.now(),
          models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", tier: "sota", source: "detected" }],
        },
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });

    // Seed the latest conversation run on AGY, distinct from the CLI default (codex).
    await executor.dispatchTaskTurn(repoRoot, taskId, {
      text: "先跑一轮",
      runnerOverride: { harness: "agy", model: "gemini-4-neon" },
    });
    await waitForRunCount(repoRoot, taskId, 1);
    expect(getTask(repoRoot, taskId).state.runs.at(-1)).toMatchObject({
      action: "turn",
      harness: "agy",
      model: "gemini-4-neon",
    });
    spawnedTargets.length = 0;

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
    const dispatchBodies: Array<Record<string, unknown>> = [];
    let releaseDispatch: (() => void) | null = null;
    const dispatchSeen = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));
      await page.setRequestInterception(true);
      let delayedDetail = false;
      page.on("request", (request: HTTPRequest) => {
        const url = new URL(request.url());
        if (request.method() === "POST" && url.pathname === `/api/tasks/${taskId}/turns`) {
          dispatchBodies.push(JSON.parse(request.postData() ?? "{}"));
          releaseDispatch?.();
        }
        if (request.method() === "GET" && url.pathname === `/api/tasks/${taskId}` && !delayedDetail) {
          // Hold the detail response so the Composer sees an empty run history.
          delayedDetail = true;
          setTimeout(() => void request.continue(), 1500);
          return;
        }
        void request.continue();
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`);
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);
      // Selection is committed while the detail request is still pending.
      await page.waitForFunction(
        (sel: string) => document.querySelector(sel)?.classList.contains("bg-accent") === true,
        { timeout: 5_000 },
        `[data-testid="sidebar-task-${taskId}"]`,
      );
      await page.type('[data-testid="composer-input"]', "详情加载中发送");
      await page.click('[data-testid="composer-send-btn"]');
      await dispatchSeen;
      await waitForRunCount(repoRoot, taskId, 2);

      expect(dispatchBodies.at(-1)?.runnerOverride).toBeUndefined();
      expect(spawnedTargets.at(-1)).toEqual({ harness: "agy", model: "gemini-4-neon" });
      expect(getTask(repoRoot, taskId).state.runs.at(-1)).toMatchObject({
        action: "turn",
        harness: "agy",
        model: "gemini-4-neon",
      });
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("answers an agent question and renders expandable independent execution step rows", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "StepsAndElicitationDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const command = "grep -n sidebar src/web/stores/uiStore.ts";

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onDelta("thinking", "先读取 uiStore 并检索相关组件");
          options.onTraceEvent({
            type: "thinking",
            turnIndex: 1,
            text: "先读取 uiStore 并检索相关组件",
          });
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "step-read-1",
            toolName: "read_file",
            category: "read",
            summary: "读取 src/web/stores/uiStore.ts",
            inputText: '{"path":"src/web/stores/uiStore.ts"}',
            filesTouched: ["src/web/stores/uiStore.ts"],
          });
          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "step-read-1",
            toolName: "read_file",
            category: "read",
            summary: "读取 src/web/stores/uiStore.ts",
            output: "export const useUiStore = create(...);",
            durationMs: 120,
            filesTouched: ["src/web/stores/uiStore.ts"],
          });
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "step-cmd-2",
            toolName: "bash",
            category: "bash",
            summary: command,
            inputText: command,
          });
          options.onDelta("text", "正在检查侧边栏状态定义。");

          const response = await options.onElicitationRequest?.({
            message: "要检查哪个侧边栏状态？",
            requestedSchema: {
              type: "object",
              properties: { state: { type: "string", title: "状态", enum: ["sidebarOpen", "sidebarClosed"] } },
              required: ["state"],
            },
          });
          const state = response?.action === "accept" ? response.content?.state : undefined;

          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "step-cmd-2",
            toolName: "bash",
            category: "bash",
            summary: command,
            output: `已检查 ${state}`,
            durationMs: 340,
          });
          options.onReplyText("已完成检查，所有步骤均已独立展示并支持展开查看。");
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

    const executor = new HubExecutor({ initialHarnesses: [mockCodexHarness()], driverRegistry: new RunDriverRegistry([mockDriver]) });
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
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 860 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="composer-input"]');

      await page.type('[data-testid="composer-input"]', "检查侧边栏状态并执行 grep 命令");
      await page.click('[data-testid="composer-send-btn"]');

      // The question and collapsed live execution steps bar are visible while the run waits for an answer.
      const questionCard = '[data-testid^="elicitation-card-"]';
      const question = await page.waitForSelector(questionCard, { timeout: 10_000 });
      expect(await question!.evaluate((el: Element) => el.textContent)).toContain("要检查哪个侧边栏状态？");
      await page.waitForSelector('[data-testid="live-execution-steps"]', { timeout: 10_000 });

      // Execution steps start collapsed by default and deduplicate the live phase indicator into one row.
      const initialLiveState = await page.evaluate(() => ({
        expanded: document.querySelector('[data-testid="live-execution-steps-trigger"]')?.getAttribute("aria-expanded"),
        phaseCount: document.querySelectorAll('[data-testid="live-run-phase"]').length,
        phaseText: document.querySelector('[data-testid="live-run-phase"]')?.textContent ?? "",
      }));
      expect(initialLiveState.expanded).toBe("false");
      expect(initialLiveState.phaseCount).toBe(1);
      expect(initialLiveState.phaseText.length).toBeGreaterThan(0);

      // Expand live steps block to inspect individual rows, then collapse it again.
      await page.click('[data-testid="live-execution-steps-trigger"]');
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="live-execution-steps-trigger"]');
        const panel = document.querySelector('[data-testid="live-execution-steps"] [data-slot="collapsible-panel"]');
        const readBtn = document.querySelector('[data-testid="execution-step-toggle-step-read-1"]');
        const cmdStep = document.querySelector('[data-testid="execution-step-step-cmd-2"]');
        if (trigger?.getAttribute("aria-expanded") !== "true" || !panel || !readBtn || !cmdStep) return false;
        const panelRect = panel.getBoundingClientRect();
        const btnRect = readBtn.getBoundingClientRect();
        return panelRect.height > 0 && panelRect.bottom >= btnRect.bottom - 1 && panel.getAnimations().length === 0;
      });

      // Live rows can be expanded and collapsed before answering.
      await page.click('[data-testid="execution-step-toggle-step-read-1"]');
      await page.waitForSelector('[data-testid="execution-step-detail-step-read-1"]');
      const detailText = await page.$eval(
        '[data-testid="execution-step-detail-step-read-1"]',
        (el: Element) => el.textContent ?? "",
      );
      expect(detailText).toContain("useUiStore");

      await page.click('[data-testid="execution-step-toggle-step-read-1"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="execution-step-detail-step-read-1"]'));

      // Collapse entire live steps block before submitting the answer.
      await page.click('[data-testid="live-execution-steps-trigger"]');
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="live-execution-steps-trigger"]');
        return trigger?.getAttribute("aria-expanded") === "false";
      });

      const choose = await page.waitForSelector(`${questionCard} [data-option-value="sidebarClosed"]`);
      await choose!.click();
      const confirm = await page.waitForSelector(`${questionCard} [data-testid="elicitation-submit-btn"]`);
      await confirm!.click();
      await page.waitForSelector(questionCard, { hidden: true });

      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("所有步骤均已独立展示"),
        { timeout: 10_000 },
      );

      // Completed message keeps execution steps collapsed by default; expanding shows independent step rows.
      await page.waitForSelector('[data-testid="message-execution-steps"]');
      const completedExpandedBefore = await page.$eval(
        '[data-testid="message-execution-steps-trigger"]',
        (el: Element) => el.getAttribute("aria-expanded"),
      );
      expect(completedExpandedBefore).toBe("false");
      await page.click('[data-testid="message-execution-steps-trigger"]');
      await page.waitForFunction(() => {
        const panel = document.querySelector('[data-testid="message-execution-steps"] [data-slot="collapsible-panel"]');
        const cmdBtn = document.querySelector('[data-testid="execution-step-toggle-step-cmd-2"]');
        if (!panel || !cmdBtn) return false;
        const panelRect = panel.getBoundingClientRect();
        const btnRect = cmdBtn.getBoundingClientRect();
        return panelRect.height > 0 && panelRect.bottom >= btnRect.bottom - 1 && panel.getAnimations().length === 0;
      });
      await page.click('[data-testid="execution-step-toggle-step-cmd-2"]');
      await page.waitForSelector('[data-testid="execution-step-detail-step-cmd-2"]');
      const completedDetail = await page.$eval(
        '[data-testid="execution-step-detail-step-cmd-2"]',
        (el: Element) => el.textContent ?? "",
      );
      expect(completedDetail).toContain("已检查 sidebarClosed");

      await page.click('[data-testid="message-execution-steps-trigger"]');
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[data-testid="message-execution-steps-trigger"]');
        return trigger?.getAttribute("aria-expanded") === "false";
      });

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("scrolls composer slash and mention menus to keep the active item visible", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    for (let i = 0; i < 14; i++) {
      const name = `demo-skill-${String(i).padStart(2, "0")}`;
      const dir = path.join(repoRoot, ".mangosteen", "skills", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Demo skill ${i}\n---\n\nDemo body.\n`);
    }
    const task = await createTask(repoRoot, { title: "Scroll menu task" });
    const worktree = await createTaskWorktree(repoRoot, task.id);
    const manyDir = path.join(worktree.path!, "many");
    fs.mkdirSync(manyDir, { recursive: true });
    for (let i = 0; i < 24; i++) {
      fs.writeFileSync(path.join(manyDir, `file-${String(i).padStart(2, "0")}.ts`), "export {};\n");
    }

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="composer-input"]');

      const readMenu = (testId: string) =>
        page.$eval(`[data-testid="${testId}"]`, (menu: Element) => {
          const viewport = menu.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
          const buttons = Array.from(menu.querySelectorAll("button"));
          const activeIndex = buttons.findIndex((button) => button.classList.contains("bg-accent"));
          const active = buttons[activeIndex];
          if (!active) return { count: buttons.length, activeIndex, visible: false, scrollTop: viewport.scrollTop };
          const viewportRect = viewport.getBoundingClientRect();
          const activeRect = active.getBoundingClientRect();
          return {
            count: buttons.length,
            activeIndex,
            visible: activeRect.top >= viewportRect.top - 0.5 && activeRect.bottom <= viewportRect.bottom + 0.5,
            scrollTop: viewport.scrollTop,
          };
        });

      const pressArrowDown = async (times: number) => {
        for (let i = 0; i < times; i++) await page.keyboard.press("ArrowDown");
      };

      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "/");
      await page.waitForSelector('[data-testid="composer-slash-menu"]');
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="composer-slash-menu"] button').length > 9,
      );
      await pressArrowDown(12);
      const slash = await readMenu("composer-slash-menu");
      expect(slash.activeIndex).toBe(12);
      expect(slash.visible).toBe(true);
      expect(slash.scrollTop).toBeGreaterThan(0);
      await page.keyboard.press("Escape");

      await page.click('[data-testid="composer-input"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");
      await page.type('[data-testid="composer-input"]', "@");
      await page.waitForSelector('[data-testid="composer-mention-menu"]');
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="composer-mention-menu"] button').length > 9,
      );
      await pressArrowDown(12);
      const mention = await readMenu("composer-mention-menu");
      expect(mention.activeIndex).toBe(12);
      expect(mention.visible).toBe(true);
      expect(mention.scrollTop).toBeGreaterThan(0);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("snaps to the newest message when switching between cached conversations", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const taskA = await seedLongConversation(repoRoot, "Cached A", "SESSION-ALPHA");
    const taskB = await seedLongConversation(repoRoot, "Cached B", "SESSION-BETA");

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      const openTask = async (id: string, marker: string) => {
        await page.waitForSelector(`[data-testid="sidebar-task-${id}"]`);
        await page.click(`[data-testid="sidebar-task-${id}"]`);
        await page.waitForFunction(
          (text: string) => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes(text),
          { timeout: 10_000 },
          marker,
        );
      };

      // Warm both detail caches so the final switch reuses identical-length cached message lists.
      await openTask(taskA.id, "SESSION-ALPHA");
      await openTask(taskB.id, "SESSION-BETA");
      await openTask(taskA.id, "SESSION-ALPHA");

      // Browse history far from the bottom: the jump button must appear.
      await page.$eval(FEED_VIEWPORT, (el: Element) => {
        (el as HTMLElement).scrollTop = 0;
      });
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      expect(await readFeedDistance(page)).toBeGreaterThan(500);

      // Switching to the cached, equally sized conversation (left at bottom) must land on its newest content.
      await openTask(taskB.id, "SESSION-BETA");
      await waitForFeedBottom(page);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();

      // Returning to taskA must restore the reading position where the user left off.
      await openTask(taskA.id, "SESSION-ALPHA");
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      expect(await readFeedScrollTop(page)).toBeLessThanOrEqual(4);
      expect(await readFeedDistance(page)).toBeGreaterThan(500);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("lets a small wheel scroll pause following while the reply grows", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await seedLongConversation(repoRoot, "Streaming task", "STREAM-MARKER");
    const stream = Promise.withResolvers<(text: string) => void>();
    const finish = Promise.withResolvers<void>();
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        stream.resolve((text) => options.onDelta("text", text));
        return {
          driverId: "mock",
          capabilities,
          done: finish.promise.then(() => {
            options.onReplyText("Streaming complete");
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
      executor: new HubExecutor({ initialHarnesses: [mockCodexHarness()], driverRegistry: new RunDriverRegistry([mockDriver]) }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector(FEED_VIEWPORT);
      await page.type('[data-testid="composer-input"]', "Stream a reply");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');
      const emit = await stream.promise;
      // Under Strategy A, sending a turn anchors it to the top of the viewport.
      // Stream enough initial content to overflow one screen, then explicitly jump to the bottom
      // to enter live bottom-following before verifying wheel-up pause and bottom resume.
      emit("Initial streamed text.\n\n".repeat(28) + "Initial overflow marker");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("Initial overflow marker"));
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      await page.click('[data-testid="scroll-to-bottom-btn"]');
      await waitForFeedBottom(page);
      // Wait for the smooth scroll-to-bottom animation to settle at rest before sending the small upward wheel.
      await page.evaluate(
        (selector: string) =>
          new Promise<void>((resolve) => {
            const vp = document.querySelector<HTMLElement>(selector)!;
            let stableFrames = 0;
            let prevTop = vp.scrollTop;
            const tick = () => {
              const dist = vp.scrollHeight - vp.scrollTop - vp.clientHeight;
              if (dist <= 1 && Math.abs(vp.scrollTop - prevTop) < 0.5) {
                stableFrames += 1;
                if (stableFrames >= 3) {
                  resolve();
                  return;
                }
              } else {
                stableFrames = 0;
              }
              prevTop = vp.scrollTop;
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          }),
        FEED_VIEWPORT,
      );

      const { x, y } = await page.$eval(FEED_VIEWPORT, (el: Element) => {
        const rect = el.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      await page.mouse.move(x, y);
      await page.mouse.wheel({ deltaY: -40 });
      await page.waitForFunction((selector: string) => {
        const viewport = document.querySelector<HTMLElement>(selector)!;
        const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
        return distance >= 38 && distance <= 43;
      }, { timeout: 2000 }, FEED_VIEWPORT);
      const readingTop = await readFeedScrollTop(page);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();

      emit("\n\n" + "More streamed text.\n\n".repeat(8) + "Streamed tail marker");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("Streamed tail marker"));
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      expect(await readFeedDistance(page)).toBeGreaterThan(80);
      expect(await readFeedScrollTop(page)).toBeCloseTo(readingTop, 0);

      // Returning to the actual bottom re-enables following for the next streamed block.
      await page.mouse.wheel({ deltaY: 1000 });
      await waitForFeedBottom(page);
      emit("\n\nAnother streamed block.");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("Another streamed block."));
      await waitForFeedBottom(page);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();

      finish.resolve();
      await page.waitForSelector('[data-testid="live-run-stream"]', { hidden: true });
    } finally {
      finish.resolve();
      await browser.close();
    }
  }, 30_000);

  runTest("preserves reading position and DOM identity when a long streamed reply completes", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await seedLongConversation(repoRoot, "Stable completion task", "STABLE-SEED");

    const longReplyParts = [
      "## Detailed Architecture Walkthrough",
      ...Array.from(
        { length: 6 },
        (_, i) => `Introductory paragraph ${i + 1}: explaining the streaming pipeline and rendering stability in detail.`,
      ),
      "```ts\nexport function verifyStability(input: string): string {\n  const longIdentifier = 'abcdefghijklmnopqrstuvwxyz0123456789_abcdefghijklmnopqrstuvwxyz0123456789_abcdefghijklmnopqrstuvwxyz0123456789_abcdefghijklmnopqrstuvwxyz0123456789';\n  return `${input}:${longIdentifier}`;\n}\n```",
      "ANCHOR-PARAGRAPH-MARKER: The reader is actively studying this exact paragraph while the model keeps generating below.",
      ...Array.from(
        { length: 22 },
        (_, i) => `Trailing paragraph ${i + 1}: additional analysis and verification notes that extend the reply well below the viewport.`,
      ),
      "STREAM-COMPLETION-TAIL-MARKER",
    ];
    const fullReply = longReplyParts.join("\n\n");

    const stream = Promise.withResolvers<(text: string) => void>();
    const finish = Promise.withResolvers<void>();
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        stream.resolve((text) => options.onDelta("text", text));
        return {
          driverId: "mock",
          capabilities,
          done: finish.promise.then(() => {
            options.onReplyText(fullReply);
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
      executor: new HubExecutor({ initialHarnesses: [mockCodexHarness()], driverRegistry: new RunDriverRegistry([mockDriver]) }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    let delayTaskDetailMs = 0;
    try {
      const page = await browser.newPage();
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.setRequestInterception(true);
      page.on("request", (request: HTTPRequest) => {
        const url = new URL(request.url());
        if (delayTaskDetailMs > 0 && request.method() === "GET" && url.pathname === `/api/tasks/${task.id}`) {
          const waitMs = delayTaskDetailMs;
          setTimeout(() => {
            void request.continue().catch(() => {});
          }, waitMs);
          return;
        }
        void request.continue();
      });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector(FEED_VIEWPORT);

      await page.type('[data-testid="composer-input"]', "Write a long technical walkthrough");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');

      const emit = await stream.promise;
      emit(fullReply);
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("STREAM-COMPLETION-TAIL-MARKER"),
      );
      // Strategy A keeps the viewport pinned at the top of the new turn while the long reply overflows below,
      // leaving ANCHOR-PARAGRAPH-MARKER in view well above the bottom.
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      await page.waitForFunction(
        (selector: string) => {
          const vp = document.querySelector<HTMLElement>(selector)!;
          const users = Array.from(vp.querySelectorAll<HTMLElement>('[data-testid^="msg-user-"]'));
          const lastUser = users[users.length - 1];
          if (!lastUser) return false;
          const offsetFromTop = lastUser.getBoundingClientRect().top - vp.getBoundingClientRect().top;
          return Math.abs(offsetFromTop - 24) <= 0.5 && vp.scrollHeight - vp.scrollTop - vp.clientHeight > 250;
        },
        { timeout: 5000 },
        FEED_VIEWPORT,
      );

      // Capture DOM identity, bounding rect, text selection, code block scrollLeft, and watch for blank gaps.
      const before = await page.evaluate((selector: string) => {
        const vp = document.querySelector<HTMLElement>(selector)!;
        const paragraphs = Array.from(vp.querySelectorAll("p"));
        const anchor = paragraphs.find((p) => p.textContent?.includes("ANCHOR-PARAGRAPH-MARKER")) ?? null;
        const codeBlock = vp.querySelector<HTMLElement>('[data-testid="live-run-stream"] [data-testid="markdown-codeblock"]');
        const codeScrollViewport = codeBlock?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
        if (codeScrollViewport) {
          codeScrollViewport.scrollLeft = 48;
        }
        if (anchor && anchor.firstChild) {
          const range = document.createRange();
          range.setStart(anchor.firstChild, 0);
          range.setEnd(anchor.firstChild, Math.min(23, anchor.firstChild.textContent?.length ?? 0));
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
        const w = window as unknown as {
          __anchorEl?: Element | null;
          __codeBlockEl?: Element | null;
          __codeViewportEl?: HTMLElement | null;
          __sawAnchorMissing?: boolean;
          __sawBackgroundStatus?: boolean;
          __gapObserver?: MutationObserver;
        };
        w.__anchorEl = anchor;
        w.__codeBlockEl = codeBlock;
        w.__codeViewportEl = codeScrollViewport;
        w.__sawAnchorMissing = false;
        w.__sawBackgroundStatus = false;
        w.__gapObserver?.disconnect();
        const obs = new MutationObserver(() => {
          if (!vp.textContent?.includes("ANCHOR-PARAGRAPH-MARKER")) {
            w.__sawAnchorMissing = true;
          }
          if (
            vp.querySelector('[data-testid="pipeline-phase-stream"]') ||
            vp.textContent?.includes("后台处理中")
          ) {
            w.__sawBackgroundStatus = true;
          }
        });
        obs.observe(vp, { childList: true, subtree: true, characterData: true });
        w.__gapObserver = obs;
        return {
          hasAnchor: Boolean(anchor),
          hasCodeBlock: Boolean(codeBlock),
          top: anchor ? anchor.getBoundingClientRect().top : -1,
          scrollTop: vp.scrollTop,
          distance: vp.scrollHeight - vp.scrollTop - vp.clientHeight,
          codeScrollLeft: codeScrollViewport?.scrollLeft ?? 0,
          selectedText: window.getSelection()?.toString() ?? "",
        };
      }, FEED_VIEWPORT);

      expect(before.hasAnchor).toBe(true);
      expect(before.hasCodeBlock).toBe(true);
      expect(before.distance).toBeGreaterThan(250);
      expect(before.selectedText).toContain("ANCHOR-PARAGRAPH-MARKER");

      // Delay task detail refetch by 400ms to exercise the settled stream snapshot bridge.
      delayTaskDetailMs = 400;
      finish.resolve();
      await page.waitForSelector('[data-testid="live-run-stream"]', { hidden: true, timeout: 10_000 });
      await page.waitForFunction(
        () =>
          Array.from(document.querySelectorAll('[data-testid^="msg-assistant-"]')).some((el) =>
            !el.getAttribute("data-testid")?.startsWith("msg-assistant-settled-") &&
            el.textContent?.includes("STREAM-COMPLETION-TAIL-MARKER"),
          ),
        { timeout: 10_000 },
      );
      await new Promise((r) => setTimeout(r, 200));

      const after = await page.evaluate((selector: string) => {
        const vp = document.querySelector<HTMLElement>(selector)!;
        const w = window as unknown as {
          __anchorEl?: Element | null;
          __codeBlockEl?: Element | null;
          __codeViewportEl?: HTMLElement | null;
          __sawAnchorMissing?: boolean;
          __sawBackgroundStatus?: boolean;
          __gapObserver?: MutationObserver;
        };
        w.__gapObserver?.disconnect();
        const currentAnchor =
          Array.from(vp.querySelectorAll("p")).find((p) => p.textContent?.includes("ANCHOR-PARAGRAPH-MARKER")) ?? null;
        return {
          anchorConnected: Boolean(w.__anchorEl && document.contains(w.__anchorEl)),
          codeBlockConnected: Boolean(w.__codeBlockEl && document.contains(w.__codeBlockEl)),
          sawAnchorMissing: Boolean(w.__sawAnchorMissing),
          sawBackgroundStatus: Boolean(w.__sawBackgroundStatus),
          top: currentAnchor ? currentAnchor.getBoundingClientRect().top : -1,
          scrollTop: vp.scrollTop,
          distance: vp.scrollHeight - vp.scrollTop - vp.clientHeight,
          codeScrollLeft: w.__codeViewportEl?.scrollLeft ?? 0,
          selectedText: window.getSelection()?.toString() ?? "",
        };
      }, FEED_VIEWPORT);

      const drift = Math.abs(after.top - before.top);

      expect(pageErrors).toEqual([]);
      expect(after.sawAnchorMissing).toBe(false);
      expect(after.sawBackgroundStatus).toBe(false);
      expect(after.anchorConnected).toBe(true);
      expect(after.codeBlockConnected).toBe(true);
      expect(after.selectedText).toBe(before.selectedText);
      expect(after.codeScrollLeft).toBe(before.codeScrollLeft);
      expect(after.distance).toBeGreaterThan(200);
      expect(drift).toBeLessThanOrEqual(1);
    } finally {
      delayTaskDetailMs = 0;
      finish.resolve();
      await browser.close();
    }
  }, 30_000);

  runTest("keeps background status visible during manual /check and settles cleanly without auto-review", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "slow", name: "SlowCheck", command: "sleep 1.5 && echo ok" }] },
    });
    const task = await seedLongConversation(repoRoot, "Pipeline visibility", "PIPE-MARKER");
    await createTaskWorktree(repoRoot, task.id);
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [], driverRegistry: new RunDriverRegistry([]) }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector(FEED_VIEWPORT);
      await page.type('[data-testid="composer-input"]', "/check");
      await page.click('[data-testid="composer-send-btn"]');

      // Manual /check displays the checks phase banner with the check name.
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pipeline-phase-stream"]')?.textContent?.includes("SlowCheck"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="live-run-stream"]')).toBeNull();
      const stopTitle = await page.$eval(
        '[data-testid="composer-stop-btn"]',
        (el: Element) => el.getAttribute("title") ?? "",
      );
      expect(stopTitle).toBe("停止后台检查/自愈");
      const placeholder = await page.$eval(
        '[data-testid="composer-input"]',
        (el: Element) => el.getAttribute("placeholder") ?? "",
      );
      expect(placeholder).toContain("待发队列");

      // Once checks complete, the phase banner clears and the system Checks card appears.
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Checks："),
        { timeout: 15_000 },
      );
      await page.waitForFunction(() => !document.querySelector('[data-testid="pipeline-phase-stream"]'), {
        timeout: 10_000,
      });
      expect(await page.$('[data-testid="live-run-stream"]')).toBeNull();
      expect(getTask(repoRoot, task.id).state.latestReview).toBeNull();
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("supports one-click '让主程修复' on failed checks and Delivery Bar '运行 Checks' verification", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    await updateProjectConfig(repoRoot, {
      checks: { commands: [{ id: "healed", name: "HealedCheck", command: "grep -q healed hello.ts" }] },
    });
    const task = await seedLongConversation(repoRoot, "Check fix & delivery verify", "CHECKFIX-MARKER");
    const wt = await createTaskWorktree(repoRoot, task.id);
    fs.writeFileSync(path.join(wt.path!, "hello.ts"), "export const greeting = 'broken';\n", "utf8");

    const promptsSeen: string[] = [];
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        promptsSeen.push(options.prompt);
        return {
          driverId: "mock",
          capabilities,
          done: (async () => {
            fs.writeFileSync(path.join(options.cwd, "hello.ts"), "export const greeting = 'healed';\n", "utf8");
            options.onReplyText("已修复失败的检查项。");
            return { exitCode: 0 };
          })(),
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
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
      executor: new HubExecutor({ initialHarnesses: [mockCodexHarness()], driverRegistry: new RunDriverRegistry([mockDriver]) }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector(FEED_VIEWPORT);

      // TaskControlPopover shows "Checks 未运行" and one-click "运行 Checks" without blocking merge.
      await page.waitForSelector('[data-testid="header-delivery-trigger"]', { visible: true, timeout: 10_000 });
      await page.click('[data-testid="header-delivery-trigger"]');
      await page.waitForSelector('[data-testid="delivery-bar-checks-not-run"]', { visible: true, timeout: 5_000 });
      await page.waitForSelector('[data-testid="delivery-bar-run-checks-btn"]', { visible: true, timeout: 5_000 });
      expect(await page.$('[data-testid="delivery-bar-merge-btn"]')).not.toBeNull();
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="task-control-popover"]', { hidden: true, timeout: 5_000 });

      // Run /check -> fails (no automatic auto-heal!) and shows one-click "让主程修复" button on the system card.
      await page.type('[data-testid="composer-input"]', "/check");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="message-checks-ask-fix-btn"]', { timeout: 10_000 });
      expect(promptsSeen).toHaveLength(0);

      // Click "让主程修复" on the conversation card -> dispatches fix prompt to lead agent, which fixes hello.ts (and finishes without autoCheck).
      // Wait for the turn-top smooth scroll triggered by `/check` to settle so the button is stationary before clicking.
      await page.waitForFunction(
        () => {
          const vp = document.querySelector<HTMLElement>(
            '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]',
          );
          const users = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="msg-user-"]'));
          const lastUser = users[users.length - 1];
          const btn = document.querySelector<HTMLElement>('[data-testid="message-checks-ask-fix-btn"]');
          if (!vp || !lastUser || !btn) return false;
          const offsetFromTop = lastUser.getBoundingClientRect().top - vp.getBoundingClientRect().top;
          return Math.abs(offsetFromTop - 24) <= 2;
        },
        { timeout: 5_000 },
      );
      await page.click('[data-testid="message-checks-ask-fix-btn"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已修复失败的检查项"),
        { timeout: 10_000 },
      );
      expect(promptsSeen).toHaveLength(1);
      expect(promptsSeen[0]).toContain("HealedCheck");
      expect(promptsSeen[0]).toContain("grep -q healed hello.ts");

      // Open ChecksTab and confirm one-click "让主程修复" is also rendered for the failed snapshot.
      await page.click('[data-testid="header-checks-pill"]');
      await page.waitForSelector('[data-testid="checks-tab-ask-fix-btn"]', { timeout: 5_000 });
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("mgs-right-panel");
          return Boolean(panel && panel.getBoundingClientRect().width >= 300 && panel.getAnimations().length === 0);
        },
        { timeout: 5_000 },
      );

      // Open Delivery Dialog from TaskControlPopover -> run Checks right inside the dialog -> passes without blocking merge!
      await page.waitForSelector('[data-testid="header-delivery-trigger"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="header-delivery-trigger"]');
      await page.waitForSelector('[data-testid="delivery-bar-merge-btn"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="delivery-dialog-run-checks-btn"]', { timeout: 5_000 });
      await page.click('[data-testid="delivery-dialog-run-checks-btn"]');
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="delivery-dialog-signals"]')?.textContent ?? "").includes("Checks 已通过"),
        { timeout: 10_000 },
      );
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="delivery-dialog"]', { hidden: true, timeout: 5_000 });
      await page.click('[data-testid="header-delivery-trigger"]');
      await page.waitForSelector('[data-testid="delivery-bar-checks-passed"]', { visible: true, timeout: 5_000 });
      expect(getTask(repoRoot, task.id).state.latestChecks?.allPassed).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("keeps following the bottom when content grows during the jump animation", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await seedLongConversation(repoRoot, "Growing task", "GROWTH-MARKER");

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      // Move back to the top as soon as initial layout has pinned the new conversation,
      // before the browser can deliver a separate scroll event for that initial position.
      await page.evaluate((selector: string) => {
        const attached = new MutationObserver(() => {
          const viewport = document.querySelector<HTMLElement>(selector);
          if (!viewport) return;
          attached.disconnect();
          const positioned = new ResizeObserver(() => {
            const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
            if (viewport.scrollTop < 500 || distance > 2) return;
            positioned.disconnect();
            viewport.scrollTo({ top: 0, behavior: "instant" });
          });
          positioned.observe(viewport);
          positioned.observe(viewport.firstElementChild!);
        });
        attached.observe(document.body, { childList: true, subtree: true });
      }, FEED_VIEWPORT);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      expect(await readFeedScrollTop(page)).toBe(0);

      // Register the growth trigger before clicking: only grow once the viewport has started
      // moving down but is still far from the original bottom, proving the animation is live.
      // A separate evaluate after the click could land after the smooth scroll has finished.
      await page.evaluate(() => {
        const viewport = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]',
        );
        const content = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] [data-slot="scroll-area-content"] > div',
        );
        if (!viewport || !content) throw new Error("message feed missing");
        const startTop = viewport.scrollTop;
        const growth = { applied: false };
        (window as unknown as { __feedGrowth?: typeof growth }).__feedGrowth = growth;
        const onScroll = () => {
          const moved = viewport.scrollTop > startTop;
          const remaining = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
          if (!moved || remaining <= 80) return;
          viewport.removeEventListener("scroll", onScroll);
          content.style.minHeight = `${content.getBoundingClientRect().height + 600}px`;
          growth.applied = true;
        };
        viewport.addEventListener("scroll", onScroll, { passive: true });
      });

      await page.click('[data-testid="scroll-to-bottom-btn"]');

      await waitForFeedBottom(page);
      const growthApplied = await page.evaluate(
        () => Boolean((window as unknown as { __feedGrowth?: { applied: boolean } }).__feedGrowth?.applied),
      );
      expect(growthApplied).toBe(true);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("hides the jump button when content shrinks back inside the viewport", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await seedLongConversation(repoRoot, "Shrinking task", "SHRINK-MARKER");

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="message-feed"]');
      await waitForFeedBottom(page);

      await page.$eval(FEED_VIEWPORT, (el: Element) => {
        (el as HTMLElement).scrollTop = 0;
      });
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });

      // Collapse the conversation so it fits without scrolling. The distance drops to 0 without
      // any scroll event, so the button state must sync from the content resize alone.
      await page.evaluate(() => {
        const content = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] [data-slot="scroll-area-content"] > div',
        );
        if (!content) throw new Error("message content missing");
        content.style.height = "240px";
        content.style.overflow = "hidden";
      });
      await page.waitForFunction(
        (selector: string) => {
          const viewport = document.querySelector<HTMLElement>(selector);
          return Boolean(viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2);
        },
        { timeout: 2000 },
        FEED_VIEWPORT,
      );
      await page.waitForFunction(() => document.querySelector('[data-testid="scroll-to-bottom-btn"]') === null, {
        timeout: 2000,
      });
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("stays pinned to the bottom and refreshes the jump button when the viewport shrinks", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const task = await seedLongConversation(repoRoot, "Resize task", "RESIZE-MARKER");

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="message-feed"]');
      await waitForFeedBottom(page);

      const originalHeight = await page.$eval(FEED_VIEWPORT, (el: Element) => (el as HTMLElement).clientHeight);
      await page.$eval(FEED_VIEWPORT, (el: Element) => {
        const viewport = el as HTMLElement;
        viewport.style.maxHeight = `${viewport.clientHeight - 150}px`;
      });
      await page.waitForFunction(
        (previous: number) => {
          const viewport = document.querySelector<HTMLElement>(
            '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]',
          );
          return Boolean(viewport && viewport.clientHeight <= previous - 100);
        },
        { timeout: 2000 },
        originalHeight,
      );

      // Following state: shrinking the viewport keeps the newest content pinned and the button hidden.
      await waitForFeedBottom(page);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();

      // Browsing history: shrinking the viewport keeps the jump button visible.
      await page.$eval(FEED_VIEWPORT, (el: Element) => {
        (el as HTMLElement).scrollTop = 0;
      });
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      const browsingHeight = await page.$eval(FEED_VIEWPORT, (el: Element) => (el as HTMLElement).clientHeight);
      await page.$eval(FEED_VIEWPORT, (el: Element) => {
        const viewport = el as HTMLElement;
        viewport.style.maxHeight = `${viewport.clientHeight - 80}px`;
      });
      await page.waitForFunction(
        (previous: number) => {
          const viewport = document.querySelector<HTMLElement>(
            '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]',
          );
          return Boolean(viewport && viewport.clientHeight <= previous - 60);
        },
        { timeout: 2000 },
        browsingHeight,
      );
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).not.toBeNull();
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("remembers the last explicitly chosen model per project for new tasks", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "Alpha",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });
    const repoRootB = makeSiblingGitRepo(repoRoot, "repo-b");
    await initProject(repoRootB, {
      name: "Beta",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const spawnedTargets: Array<{ harness: string; model: string; reasoningEffort?: string }> = [];
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: (ctx) => {
        spawnedTargets.push({
          harness: ctx.target.harness,
          model: ctx.target.model,
          ...(ctx.target.reasoningEffort ? { reasoningEffort: ctx.target.reasoningEffort } : {}),
        });
        return { command: "true", args: [], displayCommand: "mock", stdioPipe: false };
      },
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
      }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onReplyText("已处理。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "mock",
          capabilities: {
            steerMode: "native_mid_turn",
            tokenStreaming: true,
            nativeResume: true,
          },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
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
          models: [
            {
              id: "gpt-6.2-sol",
              label: "GPT-6.2-Sol",
              tier: "sota",
              source: "detected",
              supportedEfforts: ["low", "medium", "high", "xhigh"],
              defaultEffort: "medium",
            },
          ],
        },
        {
          id: "agy",
          label: "Antigravity",
          executable: "agy",
          defaultModel: "gemini-4-neon",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          models: [
            {
              id: "gemini-4-neon",
              label: "Gemini 4 Neon",
              tier: "sota",
              source: "detected",
              supportedEfforts: ["low", "medium", "high", "xhigh"],
              defaultEffort: "high",
            },
          ],
        },
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);

    const addProject = async (root: string, name: string) => {
      const res = await fetch(`${server.url}/api/hub/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ root, name, activate: false }),
      });
      const body = (await res.json()) as { project: { id: string } };
      expect(res.status).toBe(201);
      return body.project.id;
    };
    const projectAId = await addProject(repoRoot, "Alpha");
    const projectBId = await addProject(repoRootB, "Beta");
    await fetch(`${server.url}/api/hub/projects/${encodeURIComponent(projectAId)}/activate`, { method: "POST" });

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');

      const modelButtonShows = (label: string) =>
        page.waitForFunction(
          (text: string) => document.querySelector('[data-testid="composer-model-btn"]')?.textContent?.includes(text) === true,
          { timeout: 10_000 },
          label,
        );
      const effortStateShows = (effort: string, label: string) =>
        page.waitForFunction(
          (expectedEffort: string, expectedLabel: string) => {
            const btn = document.querySelector<HTMLElement>('[data-testid="composer-model-btn"]');
            if (!btn) return false;
            return (
              btn.dataset.effort === expectedEffort &&
              (btn.textContent?.includes(expectedLabel) ?? false)
            );
          },
          { timeout: 10_000 },
          effort,
          label,
        );

      // Project Alpha starts from the installed CLI default before anything was remembered.
      await modelButtonShows("codex/gpt-6.2-sol");
      await effortStateShows("default", "默认");

      // Auto/Plan toggle and standalone effort button are removed; unified model+effort picker sits in the right action group next to Send.
      expect(await page.$('[data-testid="composer-mode-toggle"]')).toBeNull();
      expect(await page.$('[data-testid="composer-effort-btn"]')).toBeNull();
      const rightGroupLayout = await page.evaluate(() => {
        const endGroup = document.querySelector('[data-slot="composer-action-group"][data-align="end"]');
        const modelBtn = document.querySelector('[data-testid="composer-model-btn"]');
        const sendBtn = document.querySelector('[data-testid="composer-send-btn"]');
        if (!endGroup || !modelBtn || !sendBtn) return null;
        const m = modelBtn.getBoundingClientRect();
        const s = sendBtn.getBoundingClientRect();
        return {
          inEndGroup: endGroup.contains(modelBtn) && endGroup.contains(sendBtn),
          ordered: m.right <= s.left + 1,
        };
      });
      expect(rightGroupLayout).toEqual({ inEndGroup: true, ordered: true });

      // Shift+Tab toggles the /plan prefix directly in the composer input.
      await page.focus('[data-testid="composer-input"]');
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      expect(await page.$eval('[data-testid="composer-input"]', (el: Element) => (el as HTMLTextAreaElement).value)).toBe("/plan ");
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      expect(await page.$eval('[data-testid="composer-input"]', (el: Element) => (el as HTMLTextAreaElement).value)).toBe("");

      // Open unified model+effort configuration popover ONCE: pick model AND effort without premature dismissal,
      // then light-dismiss directly into the Composer input in a single click.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-search"]');
      await page.type('[data-testid="composer-model-search"]', "gemini-4");
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.click('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await modelButtonShows("agy/gemini-4-neon");
      // Popover stays open after model selection so user can immediately adjust thinking depth.
      await page.waitForSelector('[data-testid="composer-effort-option-xhigh"]', { visible: true });
      await page.click('[data-testid="composer-effort-option-xhigh"]');
      await effortStateShows("xhigh", "极高");
      // Popover stays open after effort selection too; clicking the visible left area of Composer input light-dismisses and focuses it in one click.
      expect(await page.$('[data-testid="composer-effort-option-xhigh"]')).not.toBeNull();
      await page.click('[data-testid="composer-input"]', { offset: { x: 24, y: 16 } });
      await page.waitForSelector('[data-testid="composer-model-popover"]', { hidden: true, timeout: 5_000 });
      expect(await page.$eval('[data-testid="composer-input"]', (el: Element) => document.activeElement === el)).toBe(true);

      // The first task must run the model the Composer showed.
      await page.type('[data-testid="composer-input"]', "记住模型的第一个任务");
      await page.click('[data-testid="composer-send-btn"]');
      const firstRuns = await waitForCompletedTaskRuns(repoRoot, 1);
      expect(firstRuns[0]!.at(-1)).toMatchObject({
        action: "turn",
        harness: "agy",
        model: "gemini-4-neon",
        reasoningEffort: "xhigh",
      });
      expect(spawnedTargets.at(-1)).toEqual({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "xhigh" });

      // Back on a fresh blank canvas the remembered pick is still shown.
      const newCanvasMotion = await sampleComposerMotion(page, () => page.click(`[data-testid="new-task-btn-${projectAId}"]`));
      expect(newCanvasMotion.end).toBeLessThan(newCanvasMotion.start);
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await modelButtonShows("agy/gemini-4-neon");
      await effortStateShows("xhigh", "极高");

      // A reload drops in-memory drafts; localStorage must keep the memory alive.
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await modelButtonShows("agy/gemini-4-neon");
      await effortStateShows("xhigh", "极高");

      // Without any draft override the submitted task still dispatches the displayed model.
      await page.type('[data-testid="composer-input"]', "沿用项目记忆的模型发送");
      await page.click('[data-testid="composer-send-btn"]');
      const bothRuns = await waitForCompletedTaskRuns(repoRoot, 2);
      for (const runs of bothRuns) {
        expect(runs.at(-1)).toMatchObject({
          action: "turn",
          harness: "agy",
          model: "gemini-4-neon",
          reasoningEffort: "xhigh",
        });
      }
      expect(spawnedTargets.at(-1)).toEqual({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "xhigh" });

      // Project Beta is not polluted by Alpha's memory and keeps the CLI default.
      await page.click(`[data-testid="new-task-btn-${projectBId}"]`);
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await modelButtonShows("codex/gpt-6.2-sol");
      await effortStateShows("default", "默认");

      // Switching back to Alpha restores its own memory.
      await page.click(`[data-testid="new-task-btn-${projectAId}"]`);
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await modelButtonShows("agy/gemini-4-neon");
      await effortStateShows("xhigh", "极高");

      await waitForComposerSettled(page);

      // Regression: a submitted blank-canvas pick must not shadow a later in-task switch.
      // Pick model A on the blank canvas and create a task with it.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-search"]');
      await page.type('[data-testid="composer-model-search"]', "gemini-4");
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.click('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await modelButtonShows("agy/gemini-4-neon");
      await page.type('[data-testid="composer-input"]', "旧模型任务");
      await page.click('[data-testid="composer-send-btn"]');
      await waitForCompletedTaskRuns(repoRoot, 3);
      expect(spawnedTargets.at(-1)).toEqual({ harness: "agy", model: "gemini-4-neon", reasoningEffort: "xhigh" });
      await page.waitForFunction(() => !document.querySelector('[data-testid="new-task-canvas"]'), { timeout: 10_000 });

      // Coordinate clicks must wait until the Composer has reached its destination.
      await waitForComposerSettled(page);
      // Switch to model B and adjust effort in a single popover session; only its own draft and project memory change.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-search"]');
      await page.type('[data-testid="composer-model-search"]', "gpt-6.2");
      await page.waitForSelector('[data-testid="composer-model-option-codex::gpt-6.2-sol"]');
      await page.click('[data-testid="composer-model-option-codex::gpt-6.2-sol"]');
      await modelButtonShows("codex/gpt-6.2-sol");
      await page.waitForSelector('[data-testid="composer-effort-option-medium"]', { visible: true });
      await page.click('[data-testid="composer-effort-option-medium"]');
      await effortStateShows("medium", "中");

      // Per-model effort memory (still inside the same open popover): switching back to AGY neon restores xhigh, and back to Codex sol restores medium.
      await page.click('[data-testid="composer-model-search"]');
      await page.type('[data-testid="composer-model-search"]', "gemini-4");
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.click('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await modelButtonShows("agy/gemini-4-neon");
      await effortStateShows("xhigh", "极高");

      await page.click('[data-testid="composer-model-search"]');
      await page.type('[data-testid="composer-model-search"]', "gpt-6.2");
      await page.waitForSelector('[data-testid="composer-model-option-codex::gpt-6.2-sol"]');
      await page.click('[data-testid="composer-model-option-codex::gpt-6.2-sol"]');
      await modelButtonShows("codex/gpt-6.2-sol");
      await effortStateShows("medium", "中");

      // Escape dismisses the configuration popover cleanly.
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="composer-model-popover"]', { hidden: true, timeout: 5_000 });

      // Keyboard shortcut Ctrl+. cycles thinking depth without opening the popover.
      await page.focus('[data-testid="composer-input"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("Period");
      await page.keyboard.up("Control");
      await effortStateShows("high", "高");
      // Switch back to medium inside the unified popover and dismiss with Escape for the remaining assertions.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-effort-option-medium"]');
      await page.click('[data-testid="composer-effort-option-medium"]');
      await effortStateShows("medium", "中");
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="composer-model-popover"]', { hidden: true, timeout: 5_000 });

      // A fresh blank canvas must follow the project's latest pick (B), not the submitted draft A.
      await sampleComposerMotion(page, () => page.click(`[data-testid="new-task-btn-${projectAId}"]`));
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await modelButtonShows("codex/gpt-6.2-sol");
      await effortStateShows("medium", "中");

      const knownTaskIds = new Set(
        fs.readdirSync(path.join(repoRoot, ".mangosteen", "tasks")).filter((name) => name.startsWith("task-")),
      );
      await page.type('[data-testid="composer-input"]', "新任务沿用项目内最新切换的模型");
      await page.click('[data-testid="composer-send-btn"]');
      await waitForCompletedTaskRuns(repoRoot, 4);
      const newestTaskId = fs
        .readdirSync(path.join(repoRoot, ".mangosteen", "tasks"))
        .filter((name) => name.startsWith("task-"))
        .find((name) => !knownTaskIds.has(name));
      expect(newestTaskId).toBeDefined();
      expect(getTask(repoRoot, newestTaskId!).state.runs.at(-1)).toMatchObject({
        action: "turn",
        harness: "codex",
        model: "gpt-6.2-sol",
        reasoningEffort: "medium",
      });
      expect(spawnedTargets.at(-1)).toEqual({ harness: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" });
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("navigates multi-turn conversations with the turn rail, previews turn info, and hides on single-turn or narrow panes", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "TurnRailDemo",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const singleTurnTask = await createTask(repoRoot, { title: "单轮会话" });
    await appendTaskMessage(repoRoot, singleTurnTask.id, {
      role: "user",
      text: "只有一轮提问",
    });
    await appendTaskMessage(repoRoot, singleTurnTask.id, {
      role: "assistant",
      text: "单轮回复内容。",
    });

    const multiTurnTask = await createTask(repoRoot, { title: "多轮指引测试" });
    const userMsgIds: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const { message: userMsg } = await appendTaskMessage(repoRoot, multiTurnTask.id, {
        role: "user",
        text: `第 ${i} 轮用户需求：调整会话轮次导航细节 ${i}`,
      });
      userMsgIds.push(userMsg.id);
      await appendTaskMessage(repoRoot, multiTurnTask.id, {
        role: "assistant",
        text: `第 ${i} 轮助手回复。\n\n${"这里是用于拉高每轮对话高度的详细设计说明段落。".repeat(8)}`,
      });
    }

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
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 860 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      await page.goto(server.url, { waitUntil: "networkidle0" });

      // Single-turn conversation hides the turn rail.
      await page.waitForSelector(`[data-testid="sidebar-task-${singleTurnTask.id}"]`);
      await page.click(`[data-testid="sidebar-task-${singleTurnTask.id}"]`);
      await page.waitForSelector(`[data-testid="message-feed"]`);
      expect(await page.$('[data-testid="turn-rail"]')).toBeNull();

      // Switch to 12-turn conversation: rail renders 12 dots with the latest active.
      await page.click(`[data-testid="sidebar-task-${multiTurnTask.id}"]`);
      await page.waitForSelector('[data-testid="turn-rail"]');
      await waitForFeedBottom(page);

      const dotCount = await page.$$eval(
        '[data-testid="turn-rail"] button[data-turn-index]',
        (els: Element[]) => els.length,
      );
      expect(dotCount).toBe(12);

      const lastTurnId = userMsgIds[11]!;
      await page.waitForFunction(
        (id: string) =>
          document.querySelector(`[data-testid="turn-rail-dot-${id}"]`)?.getAttribute("data-active") === "true",
        { timeout: 3000 },
        lastTurnId,
      );

      // Hovering dot #4 shows the preview card with snippet, "4 / 12", and HH:mm timestamp within bounds.
      const fourthTurnId = userMsgIds[3]!;
      await page.hover(`[data-testid="turn-rail-dot-${fourthTurnId}"]`);
      await page.waitForSelector('[data-testid="turn-rail-preview"]');

      const previewInfo = await page.evaluate(() => {
        const card = document.querySelector<HTMLElement>('[data-testid="turn-rail-preview"]')!;
        const shell = document.querySelector<HTMLElement>(".message-feed-shell")!;
        const cardRect = card.getBoundingClientRect();
        const shellRect = shell.getBoundingClientRect();
        return {
          turnId: card.getAttribute("data-turn-id"),
          text: card.textContent ?? "",
          withinVerticalBounds:
            cardRect.top >= shellRect.top && cardRect.bottom <= shellRect.bottom,
        };
      });
      expect(previewInfo.turnId).toBe(fourthTurnId);
      expect(previewInfo.text).toContain("第 4 轮用户需求：调整会话轮次导航细节 4");
      expect(previewInfo.text).toContain("4 / 12");
      expect(previewInfo.text).toMatch(/\d{2}:\d{2}/);
      expect(previewInfo.withinVerticalBounds).toBe(true);

      // Clicking dot #4 jumps smoothly to turn #4, activates dot #4, highlights the message, and shows jump-to-bottom.
      await page.click(`[data-testid="turn-rail-dot-${fourthTurnId}"]`);
      await page.waitForFunction(
        (id: string) => {
          const msg = document.querySelector<HTMLElement>(`[data-testid="msg-user-${id}"]`);
          const viewport = document.querySelector<HTMLElement>(
            '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]',
          );
          if (!msg || !viewport) return false;
          const delta = Math.abs(msg.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 20);
          return delta < 28;
        },
        { timeout: 5000 },
        fourthTurnId,
      );

      const activeAfterJump = await page.$eval(
        `[data-testid="turn-rail-dot-${fourthTurnId}"]`,
        (el: Element) => el.getAttribute("data-active"),
      );
      expect(activeAfterJump).toBe("true");
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]');

      // Moving pointer away from the rail dismisses the preview card.
      await page.mouse.move(700, 200);
      await page.waitForFunction(() => !document.querySelector('[data-testid="turn-rail-preview"]'), {
        timeout: 3000,
      });

      // Returning to bottom restores active state to the latest turn (#12).
      await page.click('[data-testid="scroll-to-bottom-btn"]');
      await waitForFeedBottom(page);
      await page.waitForFunction(
        (id: string) =>
          document.querySelector(`[data-testid="turn-rail-dot-${id}"]`)?.getAttribute("data-active") === "true",
        { timeout: 5000 },
        lastTurnId,
      );

      // Narrow feed container (< 560px) hides the turn rail cleanly.
      await page.setViewport({ width: 480, height: 860 });
      await page.waitForFunction(() => {
        const rail = document.querySelector<HTMLElement>('[data-testid="turn-rail"]');
        return Boolean(rail && getComputedStyle(rail).display === "none");
      });

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);

  runTest("keeps pinned turn active on non-scrollable or bottom-clamped jumps, stays paused on growth, and recenters active dot when widening a 40-turn rail", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "TurnRailEdgeCases",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    // 1) Short non-scrollable 3-turn task (F-1 non-scrollable case).
    const shortTask = await createTask(repoRoot, { title: "短会话无滚动" });
    const shortUserIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const { message } = await appendTaskMessage(repoRoot, shortTask.id, {
        role: "user",
        text: `短对话第 ${i} 轮`,
      });
      shortUserIds.push(message.id);
      await appendTaskMessage(repoRoot, shortTask.id, {
        role: "assistant",
        text: `简短回复 ${i}`,
      });
    }

    // 2) Long task with short trailing turns so jumping downward to the penultimate turn clamps at bottom (F-1 + F-2).
    const clampTask = await createTask(repoRoot, { title: "底端跳转不恢复跟随" });
    const clampUserIds: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const { message } = await appendTaskMessage(repoRoot, clampTask.id, {
        role: "user",
        text: `长对话第 ${i} 轮问题`,
      });
      clampUserIds.push(message.id);
      await appendTaskMessage(repoRoot, clampTask.id, {
        role: "assistant",
        text:
          i <= 6
            ? `第 ${i} 轮长回复。\n\n${"撑高历史对话区域的正文段落内容。".repeat(12)}`
            : `第 ${i} 轮简短回复。`,
      });
    }

    // 3) 40-turn long conversation for narrow-to-wide rail recentering (F-3).
    const fortyTurnTask = await createTask(repoRoot, { title: "40轮超长会话" });
    const fortyUserIds: string[] = [];
    for (let i = 1; i <= 40; i++) {
      const { message } = await appendTaskMessage(repoRoot, fortyTurnTask.id, {
        role: "user",
        text: `超长会话第 ${i} 轮`,
      });
      fortyUserIds.push(message.id);
      await appendTaskMessage(repoRoot, fortyTurnTask.id, {
        role: "assistant",
        text: `回复 ${i}`,
      });
    }

    const stream = Promise.withResolvers<(text: string) => void>();
    const finish = Promise.withResolvers<void>();
    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        stream.resolve((text) => options.onDelta("text", text));
        return {
          driverId: "mock",
          capabilities,
          done: finish.promise.then(() => {
            options.onReplyText("流式完成");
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
      executor: new HubExecutor({
        initialHarnesses: [
          {
            id: "codex",
            label: "Codex",
            subscription: "none",
            billingMode: "subscription",
            installed: true,
            executable: "codex",
            defaultModel: "gpt-6.2-sol",
            detectedAt: Date.now(),
            models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" }],
          },
        ],
        driverRegistry: new RunDriverRegistry([mockDriver]),
      }),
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
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 860 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      await page.goto(server.url, { waitUntil: "networkidle0" });

      // --- F-1 (non-scrollable): selecting an earlier turn keeps its dot active ---
      await page.waitForSelector(`[data-testid="sidebar-task-${shortTask.id}"]`);
      await page.click(`[data-testid="sidebar-task-${shortTask.id}"]`);
      await page.waitForSelector('[data-testid="turn-rail"]');

      const isNonScrollable = await page.$eval(FEED_VIEWPORT, (el: Element) => {
        const vp = el as HTMLElement;
        return vp.scrollHeight <= vp.clientHeight;
      });
      expect(isNonScrollable).toBe(true);

      await page.click(`[data-testid="turn-rail-dot-${shortUserIds[0]!}"]`);
      await new Promise((r) => setTimeout(r, 700));
      const shortActiveAfterWait = await page.$eval(
        `[data-testid="turn-rail-dot-${shortUserIds[0]!}"]`,
        (el: Element) => el.getAttribute("data-active"),
      );
      expect(shortActiveAfterWait).toBe("true");

      // --- F-1 + F-2: jumping downward to a near-bottom turn stays pinned and does NOT re-enable follow-bottom ---
      await page.click(`[data-testid="sidebar-task-${clampTask.id}"]`);
      await page.waitForSelector(`[data-testid="turn-rail-dot-${clampUserIds[7]!}"]`);
      await waitForFeedBottom(page);

      // Start a streaming 9th turn so we can grow content at the bottom right after landing on turn 8.
      await page.type('[data-testid="composer-input"]', "第 9 轮流式输出");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');
      const emit = await stream.promise;
      emit("第 9 轮初始短回复");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("第 9 轮初始短回复"),
      );
      await waitForFeedBottom(page);

      // Jump up to turn #1 so we are far in history (followBottom = false).
      await page.click(`[data-testid="turn-rail-dot-${clampUserIds[0]!}"]`);
      await page.waitForFunction(
        (selector: string) => {
          const vp = document.querySelector<HTMLElement>(selector);
          return Boolean(vp && vp.scrollTop < 60);
        },
        { timeout: 5000 },
        FEED_VIEWPORT,
      );

      // Now click the penultimate turn (#8) — jumping downward clamps scrollTop to the bottom.
      const penultimateId = clampUserIds[7]!;
      await page.click(`[data-testid="turn-rail-dot-${penultimateId}"]`);
      await waitForFeedBottom(page);
      // Wait long enough for any jump lock or scrollend handler to settle.
      await new Promise((r) => setTimeout(r, 700));

      // Penultimate dot (#8) must stay active instead of flipping to turn #9.
      expect(
        await page.$eval(`[data-testid="turn-rail-dot-${penultimateId}"]`, (el: Element) =>
          el.getAttribute("data-active"),
        ),
      ).toBe("true");

      const landedTop = await readFeedScrollTop(page);

      // Stream a tall block on turn #9: viewport must NOT be dragged away from turn #8!
      emit("\n\n" + "后续追加的流式内容段落用于撑高视口底部。\n\n".repeat(12) + "TAIL-GROWTH-END");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("TAIL-GROWTH-END"),
      );
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });

      expect(await readFeedDistance(page)).toBeGreaterThan(80);
      expect(await readFeedScrollTop(page)).toBeCloseTo(landedTop, 0);
      expect(
        await page.$eval(`[data-testid="turn-rail-dot-${penultimateId}"]`, (el: Element) =>
          el.getAttribute("data-active"),
        ),
      ).toBe("true");

      // Explicitly clicking scroll-to-bottom releases the pin and highlights the latest turn (#9).
      await page.click('[data-testid="scroll-to-bottom-btn"]');
      await waitForFeedBottom(page);
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="turn-rail"] button[data-turn-index="9"]')?.getAttribute("data-active") ===
          "true",
        { timeout: 5000 },
      );

      finish.resolve();
      await page.waitForSelector('[data-testid="live-run-stream"]', { hidden: true });

      // --- F-3: 40-turn conversation opened in narrow viewport then expanded keeps dot #40 visible in rail ---
      await page.evaluate(() => window.localStorage.setItem("mgs.shellPreference.v1", "desktop"));
      await page.reload({ waitUntil: "networkidle0" });
      await page.setViewport({ width: 480, height: 860 });
      await page.click('[data-testid="sidebar-expand-btn"]').catch(() => {});
      await page.waitForSelector(`[data-testid="sidebar-task-${fortyTurnTask.id}"]`);
      await page.click(`[data-testid="sidebar-task-${fortyTurnTask.id}"]`);
      await page.waitForSelector(`[data-testid="turn-rail-dot-${fortyUserIds[39]!}"]`);

      // Confirm rail is hidden while narrow.
      const hiddenWhileNarrow = await page.evaluate(() => {
        const rail = document.querySelector<HTMLElement>('[data-testid="turn-rail"]');
        return Boolean(rail && getComputedStyle(rail).display === "none");
      });
      expect(hiddenWhileNarrow).toBe(true);

      // Expand to desktop width: active dot #40 must automatically scroll into view inside the rail track.
      await page.setViewport({ width: 1400, height: 860 });
      await page.waitForFunction(
        (dotId: string) => {
          const track = document.querySelector<HTMLElement>(".turn-rail-track");
          const dot = document.querySelector<HTMLElement>(`[data-testid="turn-rail-dot-${dotId}"]`);
          if (!track || !dot) return false;
          const trackRect = track.getBoundingClientRect();
          const dotRect = dot.getBoundingClientRect();
          return (
            trackRect.height > 0 &&
            dot.getAttribute("data-active") === "true" &&
            dotRect.top >= trackRect.top - 1 &&
            dotRect.bottom <= trackRect.bottom + 1
          );
        },
        { timeout: 5000 },
        fortyUserIds[39]!,
      );

      expect(pageErrors).toEqual([]);
    } finally {
      finish.resolve();
      await browser.close();
    }
  }, 60_000);

  runTest("anchors newly sent turns to the top of the viewport with a shrinking bottom spacer and preserves turn-top on return", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const taskA = await seedLongConversation(repoRoot, "Top-anchor task", "ANCHOR-HIST");
    const taskB = await seedLongConversation(repoRoot, "Other task", "OTHER-HIST", 12);

    const turn1Stream = Promise.withResolvers<(text: string) => void>();
    const turn1Finish = Promise.withResolvers<void>();
    const turn2Stream = Promise.withResolvers<(text: string) => void>();
    const turn2Finish = Promise.withResolvers<void>();
    let turnCounter = 0;

    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        const myTurn = ++turnCounter;
        if (myTurn === 1) {
          turn1Stream.resolve((text) => options.onDelta("text", text));
          return {
            driverId: "mock",
            capabilities,
            done: turn1Finish.promise.then(() => {
              options.onReplyText("第一轮长输出完成。");
              return { exitCode: 0 };
            }),
            cancel: turn1Finish.resolve,
            steer: async () => ({ accepted: true, mode: "native_mid_turn" }),
            flush: () => {},
            readReplyTail: () => "",
          };
        }
        turn2Stream.resolve((text) => options.onDelta("text", text));
        return {
          driverId: "mock",
          capabilities,
          done: turn2Finish.promise.then(() => {
            options.onReplyText("简短回答，不足一屏。");
            return { exitCode: 0 };
          }),
          cancel: turn2Finish.resolve,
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
      executor: new HubExecutor({ initialHarnesses: [mockCodexHarness()], driverRegistry: new RunDriverRegistry([mockDriver]) }),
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
      const page = await browser.newPage();
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      // Opening a historical task starts at the bottom with zero spacer.
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForSelector(FEED_VIEWPORT);
      await waitForFeedBottom(page);
      const initialSpacer = await page.$eval('[data-testid="feed-turn-spacer"]', (el: Element) => el.getBoundingClientRect().height);
      expect(initialSpacer).toBe(0);

      // Turn 1: send a prompt on the long conversation -> user bubble moves to top of viewport with dynamic spacer.
      await page.type('[data-testid="composer-input"]', "请展示顶部锚定与留白收缩效果");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');

      await page.waitForFunction(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]');
        const users = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="msg-user-"]'));
        const lastUser = users[users.length - 1];
        if (!vp || !lastUser) return false;
        const offsetFromTop = lastUser.getBoundingClientRect().top - vp.getBoundingClientRect().top;
        return Math.abs(offsetFromTop - 24) <= 1.5;
      }, { timeout: 5_000 });

      const afterSendState = await page.evaluate(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const spacer = document.querySelector<HTMLElement>('[data-testid="feed-turn-spacer"]')!;
        return {
          scrollTop: vp.scrollTop,
          spacerHeight: spacer.getBoundingClientRect().height,
          hasJumpBtn: Boolean(document.querySelector('[data-testid="scroll-to-bottom-btn"]')),
        };
      });
      expect(afterSendState.spacerHeight).toBeGreaterThan(200);
      expect(afterSendState.hasJumpBtn).toBe(false);

      // Stream a short chunk -> spacer shrinks while scrollTop remains steady at the turn top.
      const emit1 = await turn1Stream.promise;
      emit1("第一段较短的流式输出。\n\n第二段较短的流式输出。");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("第二段较短的流式输出"),
      );
      await page.waitForFunction((prevSpacer: number) => {
        const spacer = document.querySelector<HTMLElement>('[data-testid="feed-turn-spacer"]');
        return Boolean(spacer && spacer.getBoundingClientRect().height < prevSpacer - 20);
      }, { timeout: 3_000 }, afterSendState.spacerHeight);

      const midStreamState = await page.evaluate(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const spacer = document.querySelector<HTMLElement>('[data-testid="feed-turn-spacer"]')!;
        return {
          scrollTop: vp.scrollTop,
          spacerHeight: spacer.getBoundingClientRect().height,
          hasJumpBtn: Boolean(document.querySelector('[data-testid="scroll-to-bottom-btn"]')),
        };
      });
      expect(Math.abs(midStreamState.scrollTop - afterSendState.scrollTop)).toBeLessThanOrEqual(2);
      expect(midStreamState.spacerHeight).toBeGreaterThan(0);
      expect(midStreamState.hasJumpBtn).toBe(false);

      // Stream beyond one viewport height -> spacer drops to 0, viewport stays pinned at turn top, jump button appears.
      emit1("\n\n" + "超出单屏高度的长篇分析段落内容，用于验证策略A保持在提问顶部不动。\n\n".repeat(26) + "LONG-OVERFLOW-END");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("LONG-OVERFLOW-END"),
      );
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });

      const overflowState = await page.evaluate(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const spacer = document.querySelector<HTMLElement>('[data-testid="feed-turn-spacer"]')!;
        return {
          scrollTop: vp.scrollTop,
          spacerHeight: spacer.getBoundingClientRect().height,
          distance: vp.scrollHeight - vp.scrollTop - vp.clientHeight,
        };
      });
      expect(overflowState.spacerHeight).toBe(0);
      expect(overflowState.distance).toBeGreaterThan(200);
      expect(Math.abs(overflowState.scrollTop - afterSendState.scrollTop)).toBeLessThanOrEqual(2);

      turn1Finish.resolve();
      await page.waitForSelector('[data-testid="live-run-stream"]', { hidden: true });
      await page.waitForSelector('[data-testid="composer-send-btn"]', { timeout: 10_000 });

      // Turn 2: send a short turn, let it finish -> spacer remains intact on completion (no jarring jump).
      await page.type('[data-testid="composer-input"]', "第二轮简短提问");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');
      const emit2 = await turn2Stream.promise;
      emit2("简短回答，不足一屏。");
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="live-run-stream"]')?.textContent?.includes("简短回答，不足一屏。"),
      );
      await page.waitForFunction(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]');
        const users = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="msg-user-"]'));
        const lastUser = users[users.length - 1];
        if (!vp || !lastUser) return false;
        const offsetFromTop = lastUser.getBoundingClientRect().top - vp.getBoundingClientRect().top;
        return Math.abs(offsetFromTop - 24) <= 1.5;
      }, { timeout: 5_000 });

      const beforeFinishTop = await readFeedScrollTop(page);
      turn2Finish.resolve();
      await page.waitForSelector('[data-testid="live-run-stream"]', { hidden: true });
      await new Promise((r) => setTimeout(r, 150));

      const afterFinishState = await page.evaluate(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const spacer = document.querySelector<HTMLElement>('[data-testid="feed-turn-spacer"]')!;
        return {
          scrollTop: vp.scrollTop,
          spacerHeight: spacer.getBoundingClientRect().height,
          hasJumpBtn: Boolean(document.querySelector('[data-testid="scroll-to-bottom-btn"]')),
        };
      });
      expect(Math.abs(afterFinishState.scrollTop - beforeFinishTop)).toBeLessThanOrEqual(4);
      expect(afterFinishState.spacerHeight).toBeGreaterThan(200);
      expect(afterFinishState.hasJumpBtn).toBe(false);

      // Switching away to a newly opened taskB clears the spacer on taskB and opens at its bottom.
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("OTHER-HIST"),
        { timeout: 10_000 },
      );
      await waitForFeedBottom(page);
      const taskBSpacer = await page.$eval('[data-testid="feed-turn-spacer"]', (el: Element) => el.getBoundingClientRect().height);
      expect(taskBSpacer).toBe(0);

      // Returning to taskA preserves Turn 2 anchored at the viewport top with its dynamic spacer intact.
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("第二轮简短提问"),
        { timeout: 10_000 },
      );
      await page.waitForFunction(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]');
        const users = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="msg-user-"]'));
        const lastUser = users[users.length - 1];
        if (!vp || !lastUser) return false;
        const offsetFromTop = lastUser.getBoundingClientRect().top - vp.getBoundingClientRect().top;
        return Math.abs(offsetFromTop - 24) <= 2;
      }, { timeout: 5_000 });
      const returnedState = await page.evaluate(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const spacer = document.querySelector<HTMLElement>('[data-testid="feed-turn-spacer"]')!;
        return {
          scrollTop: vp.scrollTop,
          spacerHeight: spacer.getBoundingClientRect().height,
          hasJumpBtn: Boolean(document.querySelector('[data-testid="scroll-to-bottom-btn"]')),
        };
      });
      expect(Math.abs(returnedState.scrollTop - afterFinishState.scrollTop)).toBeLessThanOrEqual(4);
      expect(returnedState.spacerHeight).toBeGreaterThan(200);
      expect(returnedState.hasJumpBtn).toBe(false);

      // F-1: Scrolling slightly upward while inside the spacer-dependent zone must NOT jump up to
      // realViewportBottom when switching away and returning.
      const nudgedBeforeLeave = await page.evaluate(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const spacer = document.querySelector<HTMLElement>('[data-testid="feed-turn-spacer"]')!;
        const spacerHeight = spacer.getBoundingClientRect().height;
        const realBottom = Math.max(0, vp.scrollHeight - spacerHeight - vp.clientHeight);
        const targetTop = Math.max(realBottom + 80, Math.round(vp.scrollTop - 100));
        vp.scrollTop = targetTop;
        return { scrollTop: vp.scrollTop, realBottom };
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(nudgedBeforeLeave.scrollTop).toBeGreaterThan(nudgedBeforeLeave.realBottom + 50);

      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("OTHER-HIST"),
        { timeout: 10_000 },
      );
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("第二轮简短提问"),
        { timeout: 10_000 },
      );
      await new Promise((r) => setTimeout(r, 80));
      const nudgedAfterReturn = await page.evaluate(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const spacer = document.querySelector<HTMLElement>('[data-testid="feed-turn-spacer"]')!;
        return {
          scrollTop: vp.scrollTop,
          spacerHeight: spacer.getBoundingClientRect().height,
        };
      });
      expect(Math.abs(nudgedAfterReturn.scrollTop - nudgedBeforeLeave.scrollTop)).toBeLessThanOrEqual(4);
      expect(nudgedAfterReturn.spacerHeight).toBeGreaterThan(200);
      expect(pageErrors).toEqual([]);
    } finally {
      turn1Finish.resolve();
      turn2Finish.resolve();
      await browser.close();
    }
  }, 45_000);

  runTest("preserves turn-top across background long completion and restores mid-history reading across MessageFeed remount", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const taskA = await seedLongConversation(repoRoot, "Background turn task", "BG-TASK-A", 14);
    const taskB = await seedLongConversation(repoRoot, "Reading history task", "READ-TASK-B", 18);

    const turnStream = Promise.withResolvers<(text: string) => void>();
    const turnFinish = Promise.withResolvers<void>();
    const longCompletedReply =
      "后台完成的长回复开头标记。\n\n" +
      "这是一段用于确保回复高度超过单屏的详细说明文本。\n\n".repeat(30) +
      "BG-LONG-REPLY-END";

    const capabilities = { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true } as const;
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => capabilities,
      attach: (_child, options) => {
        turnStream.resolve((text) => options.onDelta("text", text));
        return {
          driverId: "mock",
          capabilities,
          done: turnFinish.promise.then(() => {
            options.onReplyText(longCompletedReply);
            return { exitCode: 0 };
          }),
          cancel: turnFinish.resolve,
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
      executor: new HubExecutor({ initialHarnesses: [mockCodexHarness()], driverRegistry: new RunDriverRegistry([mockDriver]) }),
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
      const page = await browser.newPage();
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      await page.setViewport({ width: 1360, height: 860 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      // 1. Open taskA, send a new turn, and immediately switch away to taskB while it streams.
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForSelector(FEED_VIEWPORT);
      await waitForFeedBottom(page);

      await page.type('[data-testid="composer-input"]', "发完立刻切走看别的任务");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid="live-run-stream"]');

      // Switch to taskB before taskA finishes streaming.
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("READ-TASK-B"),
        { timeout: 10_000 },
      );
      await waitForFeedBottom(page);

      // Complete taskA's long reply in the background while viewing taskB, and wait until
      // both the completed run status and persisted reply are written on disk BEFORE switching back (F-3).
      const emit = await turnStream.promise;
      emit(longCompletedReply);
      turnFinish.resolve();
      await waitForCondition(() => {
        const current = getTask(repoRoot, taskA.id).state;
        const latestRun = current.runs[current.runs.length - 1];
        return Boolean(
          latestRun &&
            latestRun.status === "succeeded" &&
            current.messages.some(
              (m) => m.role === "assistant" && m.text.includes("BG-LONG-REPLY-END"),
            ),
        );
      }, 10_000);

      // Switch back to taskA now that completion has already persisted in the background.
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("BG-LONG-REPLY-END"),
        { timeout: 10_000 },
      );
      await page.waitForSelector('[data-testid="live-run-stream"]', { hidden: true });

      // Prompt must still be anchored at the top, spacer dropped to 0, and scroll-to-bottom visible.
      await page.waitForFunction(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]');
        const users = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="msg-user-"]'));
        const lastUser = users[users.length - 1];
        if (!vp || !lastUser) return false;
        const offsetFromTop = lastUser.getBoundingClientRect().top - vp.getBoundingClientRect().top;
        return Math.abs(offsetFromTop - 24) <= 2;
      }, { timeout: 5_000 });
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      const bgReturnedState = await page.evaluate(() => {
        const spacer = document.querySelector<HTMLElement>('[data-testid="feed-turn-spacer"]')!;
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        return {
          spacerHeight: spacer.getBoundingClientRect().height,
          distance: vp.scrollHeight - vp.scrollTop - vp.clientHeight,
        };
      });
      expect(bgReturnedState.spacerHeight).toBe(0);
      expect(bgReturnedState.distance).toBeGreaterThan(200);

      // Clicking "scroll to bottom" transitions taskA back to bottom-follow mode across future switches.
      await page.click('[data-testid="scroll-to-bottom-btn"]');
      await waitForFeedBottom(page);
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("READ-TASK-B"),
        { timeout: 10_000 },
      );
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("BG-LONG-REPLY-END"),
        { timeout: 10_000 },
      );
      await waitForFeedBottom(page);
      expect(await page.$('[data-testid="scroll-to-bottom-btn"]')).toBeNull();

      // 2. Scroll to a mid-history message in taskB, unmount MessageFeed via New Task Canvas, and return.
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("READ-TASK-B"),
        { timeout: 10_000 },
      );
      const savedReading = await page.evaluate(() => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const items = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="msg-assistant-"]'));
        const target = items[4]!;
        const targetTop = target.getBoundingClientRect().top - vp.getBoundingClientRect().top + vp.scrollTop - 48;
        vp.scrollTop = Math.max(0, Math.round(targetTop));
        return {
          testId: target.getAttribute("data-testid")!,
        };
      });
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      const offsetBeforeLeave = await page.evaluate((testId: string) => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const el = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
        return el.getBoundingClientRect().top - vp.getBoundingClientRect().top;
      }, savedReading.testId);

      // Navigate to blank new-task canvas so MessageFeed completely unmounts.
      await page.click('[data-testid="sidebar-new-task-btn"]');
      await page.waitForSelector('[data-testid="new-task-canvas"]');

      // Return to taskB (MessageFeed remounts) -> exact reading position must be restored.
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForSelector(FEED_VIEWPORT);
      await page.waitForFunction(
        (testId: string) => Boolean(document.querySelector(`[data-testid="${testId}"]`)),
        { timeout: 10_000 },
        savedReading.testId,
      );
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      const offsetAfterReturn = await page.evaluate((testId: string) => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const el = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
        return el.getBoundingClientRect().top - vp.getBoundingClientRect().top;
      }, savedReading.testId);
      expect(Math.abs(offsetAfterReturn - offsetBeforeLeave)).toBeLessThanOrEqual(4);
      expect(pageErrors).toEqual([]);
    } finally {
      turnFinish.resolve();
      await browser.close();
    }
  }, 45_000);

  runTest("keeps an anchored long reply visible when widening the viewport shrinks it while away", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const taskA = await createTask(repoRoot, { title: "Reflow shrink task" });
    await appendTaskMessage(repoRoot, taskA.id, { role: "user", text: "请给一份详尽的长篇说明" });
    const { message: longReplyMsg } = await appendTaskMessage(repoRoot, taskA.id, {
      role: "assistant",
      text:
        "REFLOW-ANCHOR-START " +
        "这段连续长文本在窄视口下会折成很多行，在宽视口下行数明显减少从而使单条消息高度大幅收缩。".repeat(75) +
        " REFLOW-ANCHOR-END",
    });
    for (let i = 0; i < 12; i++) {
      await appendTaskMessage(repoRoot, taskA.id, {
        role: "assistant",
        text: `TRAILING-MSG-${i + 1}\n\n${"后续历史段落，用于在锚定消息下方提供充足的可滚动高度。".repeat(4)}`,
      });
    }
    const taskB = await seedLongConversation(repoRoot, "Other reflow task", "REFLOW-OTHER-B", 10);

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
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
      const page = await browser.newPage();
      page.on("pageerror", (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      // Start narrow (with sidebar open) so the long reply wraps very tall.
      await page.evaluateOnNewDocument(() => {
        window.localStorage.setItem("mgs.shellPreference.v1", "desktop");
      });
      await page.setViewport({ width: 760, height: 700 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForSelector(`[data-testid="msg-assistant-${longReplyMsg.id}"]`);
      await waitForFeedBottom(page);

      // Scroll deep inside the long reply (120px before its bottom).
      const beforeLeave = await page.evaluate((msgId: string) => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const target = document.querySelector<HTMLElement>(`[data-testid="msg-assistant-${msgId}"]`)!;
        const rect = target.getBoundingClientRect();
        const itemTopInScroll = vp.scrollTop + (rect.top - vp.getBoundingClientRect().top);
        const depthIntoItem = Math.max(0, Math.round(rect.height - 120));
        vp.scrollTop = Math.round(itemTopInScroll + depthIntoItem);
        return {
          narrowHeight: rect.height,
          depthIntoItem,
        };
      }, longReplyMsg.id);
      await page.waitForSelector('[data-testid="scroll-to-bottom-btn"]', { visible: true });
      await new Promise((r) => setTimeout(r, 80));

      // Switch to taskB and widen the viewport so taskA's long reply shrinks significantly.
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("REFLOW-OTHER-B"),
        { timeout: 10_000 },
      );
      await page.setViewport({ width: 1440, height: 700 });
      await new Promise((r) => setTimeout(r, 100));

      // Return to taskA: the old negative offset exceeds the wide reply's height, yet
      // the restored viewport must still show the anchored reply instead of overshooting past it.
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForSelector(`[data-testid="msg-assistant-${longReplyMsg.id}"]`);
      await new Promise((r) => setTimeout(r, 80));

      const afterReturn = await page.evaluate((msgId: string) => {
        const vp = document.querySelector<HTMLElement>('[data-testid="message-feed"] [data-slot="scroll-area-viewport"]')!;
        const target = document.querySelector<HTMLElement>(`[data-testid="msg-assistant-${msgId}"]`)!;
        const vpRect = vp.getBoundingClientRect();
        const rect = target.getBoundingClientRect();
        return {
          wideHeight: rect.height,
          topOffset: rect.top - vpRect.top,
          bottomOffset: rect.bottom - vpRect.top,
          viewportHeight: vpRect.height,
        };
      }, longReplyMsg.id);

      // Confirm the test genuinely exercised the shrink overshoot condition.
      expect(afterReturn.wideHeight).toBeLessThan(beforeLeave.narrowHeight - 250);
      expect(beforeLeave.depthIntoItem).toBeGreaterThan(afterReturn.wideHeight + 100);
      // Anchored reply remains visible in the viewport instead of scrolled off the top.
      expect(afterReturn.bottomOffset).toBeGreaterThanOrEqual(40);
      expect(afterReturn.topOffset).toBeLessThan(afterReturn.viewportHeight);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
