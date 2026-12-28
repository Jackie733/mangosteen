import { mockCodexHarness } from "../mock_harness.ts";
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HTTPResponse, Page } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, getTask, getTaskDiff, initProject, recordTaskReview, saveTaskPlan } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness, waitForComposerSettled, waitForRunCount } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen v7 Browser E2E — Diff & Review", () => {
  runTest("strips legacy routing on settings save and executes manual review from RightPanel and /review with selected models", async () => {
    const repoRoot = makeTempGitRepo();
    const project = await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });
    const projectFile = path.join(repoRoot, ".mangosteen", "project.json");
    fs.writeFileSync(
      projectFile,
      JSON.stringify({
        ...project,
        routing: {
          reviewer: {
            primary: { harness: "agy", model: "gemini-4-argon" },
            fallbacks: [{ harness: "codex", model: "codex-auto-review" }],
          },
          summarizer: { harness: "codex", model: "gpt-6.1-terra" },
        },
        automation: { autoCheck: false, autoHeal: false, autoReview: true },
      }),
    );

    const created = await createTask(repoRoot, { title: "Manual review task" });
    await createTaskWorktree(repoRoot, created.id);

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
      }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onReplyText("审查完成。");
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
          id: "agy",
          label: "Antigravity",
          subscription: "CLI",
          installed: true,
          executable: "agy",
          defaultModel: "gemini-4-neon",
          detectedAt: Date.now(),
          models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", tier: "sota", source: "detected" }],
        },
        {
          id: "codex",
          label: "Codex",
          subscription: "CLI",
          installed: true,
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          models: [
            { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", tier: "sota", source: "detected" },
            { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", tier: "balanced", source: "detected" },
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
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));
      await page.goto(server.url, { waitUntil: "networkidle0" });

      // Register the already-initialized repo through the Add Project dialog.
      await page.click('[data-testid="sidebar-add-project-btn"]');
      await page.waitForSelector('[data-testid="add-project-modal"]');
      await page.waitForSelector('[data-testid="fs-browse-list"]');
      await page.waitForFunction(
        () => {
          const input = document.querySelector<HTMLInputElement>('[data-testid="add-project-path"]');
          return Boolean(input && input.value.trim().length > 0);
        },
        { timeout: 10_000 },
      );
      await page.click('[data-testid="add-project-path"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");
      await page.type('[data-testid="add-project-path"]', repoRoot);
      await page.click('[data-testid="add-project-submit-btn"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="add-project-modal"]'),
        { timeout: 10_000 },
      );

      // Open project settings via project menu, add a Checks command, and save: legacy routing & autoReview are stripped cleanly.
      await page.click('[data-testid^="project-menu-btn-"]');
      await page.waitForSelector('[data-testid^="project-menu-settings-"]', { visible: true });
      await page.click('[data-testid^="project-menu-settings-"]');
      await page.waitForSelector('[data-testid="project-settings-modal"]');
      await page.click('[data-testid="project-settings-modal"] [data-testid="settings-nav-checks"]');
      await page.waitForSelector('[data-testid="project-add-check-btn"]', { visible: true });
      await page.click('[data-testid="project-add-check-btn"]');
      await page.waitForSelector('[data-testid="project-check-name-0"]', { visible: true });
      await page.type('[data-testid="project-check-name-0"]', "Smoke");
      await page.type('[data-testid="project-check-command-0"]', "echo ok");

      const [saved] = await Promise.all([
        page.waitForResponse(
          (res: HTTPResponse) => res.request().method() === "PATCH" && res.url().includes("/api/project"),
          { timeout: 5_000 },
        ),
        page.click('[data-testid="project-settings-save"]'),
      ]);
      expect(saved.status(), await saved.text()).toBe(200);
      await page.waitForSelector('[data-testid="project-settings-modal"]', { hidden: true });

      const afterSave = JSON.parse(fs.readFileSync(projectFile, "utf8"));
      expect(afterSave.checks.commands.some((c: { command: string }) => c.command === "echo ok")).toBe(true);
      expect(afterSave.routing).toBeUndefined();
      expect(afterSave.automation).toBeUndefined();

      // Select task, open RightPanel Checks tab, pick codex/gpt-6.1-terra, and trigger manual review.
      await page.waitForSelector(`[data-testid="sidebar-task-${created.id}"]`);
      await page.click(`[data-testid="sidebar-task-${created.id}"]`);
      await page.waitForSelector('[data-testid="composer-input"]');
      await page.waitForSelector("#mgs-right-panel-toggle");
      await page.click("#mgs-right-panel-toggle");
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("mgs-right-panel");
          return Boolean(
            panel?.dataset.open === "true" &&
              panel.getBoundingClientRect().width > 300 &&
              panel.getAnimations().length === 0,
          );
        },
        { timeout: 10_000 },
      );
      await page.waitForSelector('[data-testid="right-tab-checks"]', { visible: true });
      await page.click('[data-testid="right-tab-checks"]');
      await page.waitForSelector('[data-testid="manual-review-select-trigger"]');

      await page.click('[data-testid="manual-review-select-trigger"]');
      await page.waitForSelector('[data-testid="manual-review-select-search"]');
      await page.type('[data-testid="manual-review-select-search"]', "gpt-6.1-terra");
      await page.waitForSelector('[data-testid="manual-review-select-option-codex::gpt-6.1-terra"]');
      await page.click('[data-testid="manual-review-select-option-codex::gpt-6.1-terra"]');

      // Popover stays open so thinking depth can be adjusted in the same session, then light-dismissed via clicking Review.
      await page.waitForSelector('[data-testid="manual-review-effort-option-high"]', { visible: true });
      await page.click('[data-testid="manual-review-effort-option-high"]');
      await page.waitForFunction(
        () => {
          const trigger = document.querySelector<HTMLElement>('[data-testid="manual-review-select-trigger"]');
          return trigger?.dataset.effort === "high" && (trigger.textContent?.includes("高") ?? false);
        },
        { timeout: 5_000 },
      );

      await page.click('[data-testid="manual-review-btn"]');
      await waitForRunCount(repoRoot, created.id, 1);
      expect(getTask(repoRoot, created.id).state.runs.at(-1)).toMatchObject({
        action: "review",
        harness: "codex",
        model: "gpt-6.1-terra",
        reasoningEffort: "high",
      });
      // Choosing a review model saves only to browser localStorage, never to project.json.
      expect(JSON.parse(fs.readFileSync(projectFile, "utf8")).routing).toBeUndefined();

      // Now select agy/gemini-4-neon in Composer and run /review: it uses Composer's selected model.
      await waitForComposerSettled(page);
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-search"]');
      await page.type('[data-testid="composer-model-search"]', "gemini-4-neon");
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.click('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-model-btn"]')?.textContent?.includes("agy/gemini-4-neon"),
        { timeout: 5_000 },
      );
      await page.type('[data-testid="composer-input"]', "/review");
      await page.click('[data-testid="composer-send-btn"]');
      await waitForRunCount(repoRoot, created.id, 2);
      expect(getTask(repoRoot, created.id).state.runs.at(-1)).toMatchObject({
        action: "review",
        harness: "agy",
        model: "gemini-4-neon",
      });

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("refreshes the open Diff panel live while an agent run keeps editing files", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "LiveDiff",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "Live diff task" });
    const worktree = await createTaskWorktree(repoRoot, task.id);

    let releaseSecondWrite: () => void = () => {};
    let releaseFinish: () => void = () => {};
    const secondWriteGate = new Promise<void>((resolve) => {
      releaseSecondWrite = resolve;
    });
    const finishGate = new Promise<void>((resolve) => {
      releaseFinish = resolve;
    });

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const editOnce = (callId: string, marker: string): boolean => {
            options.onTraceEvent({
              type: "tool.start",
              turnIndex: 1,
              callId,
              toolName: "edit_file",
              category: "write",
              summary: `编辑 hello.ts ${marker}`,
              filesTouched: ["hello.ts"],
            });
            if (!options.onApprovalRequest({ protocol: "acp", kind: "file_write" })) return false;
            fs.writeFileSync(path.join(options.cwd, "hello.ts"), `export const greeting = '${marker}';\n`, "utf8");
            options.onTraceEvent({
              type: "tool.end",
              turnIndex: 1,
              callId,
              toolName: "edit_file",
              category: "write",
              summary: `编辑 hello.ts ${marker}`,
              filesTouched: ["hello.ts"],
            });
            return true;
          };
          if (!editOnce("c1", "live-1")) return { exitCode: 1 };
          await secondWriteGate;
          if (!editOnce("c2", "live-2")) return { exitCode: 1 };
          await finishGate;
          options.onReplyText("已动态更新到 live-2。");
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
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="mgs-sidebar"]');
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="toggle-right-panel-btn"]');
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();

      // Dispatch a turn through the same API path the composer uses; the mock
      // driver writes live-1, then parks on the second-write gate mid-run.
      const dispatch = await fetch(`${server.url}/api/tasks/${task.id}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "把 greeting 动态更新到 live-2", mode: "auto", dispatch: "send" }),
      });
      expect(dispatch.ok).toBe(true);

      const helloPath = path.join(worktree.path!, "hello.ts");
      const writeDeadline = Date.now() + 8_000;
      while (Date.now() < writeDeadline && !fs.readFileSync(helloPath, "utf8").includes("live-1")) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(fs.readFileSync(helloPath, "utf8")).toContain("live-1");

      // Open the Diff panel mid-run and see the first edit.
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="task-diff-patch"]')?.textContent?.includes("live-1"),
        { timeout: 10_000 },
      );

      // Second edit lands while the run is still gated (no reply, no run.ended):
      // the open panel must refresh on its own, without clicking 刷新 Diff.
      releaseSecondWrite();
      await page.waitForFunction(
        () => document.querySelector('[data-testid="task-diff-patch"]')?.textContent?.includes("live-2"),
        { timeout: 10_000 },
      );
      expect(
        await page.$eval('[data-testid="message-feed"]', (el: Element) => el.textContent ?? ""),
      ).not.toContain("已动态更新到 live-2");

      releaseFinish();
      await waitForRunCount(repoRoot, task.id, 1);
      expect(pageErrors).toEqual([]);
    } finally {
      releaseSecondWrite();
      releaseFinish();
      await browser.close();
    }
  }, 30_000);

  runTest("refreshes the open Diff panel and header pill by polling when the agent edits without tool events", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "SilentDiff",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "Silent diff task" });
    const worktree = await createTaskWorktree(repoRoot, task.id);

    let releaseSecondWrite: () => void = () => {};
    let releaseFinish: () => void = () => {};
    const secondWriteGate = new Promise<void>((resolve) => {
      releaseSecondWrite = resolve;
    });
    const finishGate = new Promise<void>((resolve) => {
      releaseFinish = resolve;
    });

    // 完全静默的 driver：只写文件，不发送任何 tool.start/tool.end 等结构化
    // 事件，事件驱动刷新无法触发，只能靠运行期轮询兜底。
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          const helloPath = path.join(options.cwd, "hello.ts");
          fs.writeFileSync(helloPath, "export const greeting = 'silent-1';\n", "utf8");
          await secondWriteGate;
          fs.writeFileSync(
            helloPath,
            [
              "export const greeting = 'silent-2';",
              "export const silentExtra1 = 1;",
              "export const silentExtra2 = 2;",
              "export const silentExtra3 = 3;",
              "export const silentExtra4 = 4;",
              "",
            ].join("\n"),
            "utf8",
          );
          await finishGate;
          options.onReplyText("已静默更新到 silent-2。");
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
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="mgs-sidebar"]');
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="toggle-right-panel-btn"]');
      // 尚未 dispatch 时没有改动，顶栏不显示空的 Diff 胶囊。
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();

      const dispatch = await fetch(`${server.url}/api/tasks/${task.id}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "把 greeting 静默更新到 silent-2", mode: "auto", dispatch: "send" }),
      });
      expect(dispatch.ok).toBe(true);

      const helloPath = path.join(worktree.path!, "hello.ts");
      const writeDeadline = Date.now() + 8_000;
      while (Date.now() < writeDeadline && !fs.readFileSync(helloPath, "utf8").includes("silent-1")) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(fs.readFileSync(helloPath, "utf8")).toContain("silent-1");

      // 打开 Diff 面板：面板内容与工具栏统计都应跟上第一次静默写入（+1 -1），且展开时隐藏顶栏胶囊。
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="task-diff-patch"]')?.textContent?.includes("silent-1"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="header-diff-pill"]')).toBeNull();
      await page.waitForFunction(
        () => (document.querySelector(".task-diff-stats")?.textContent ?? "").includes("+1"),
        { timeout: 10_000 },
      );

      // 第二次静默写入落在门控内、运行未结束、也无任何工具事件：
      // 面板只能靠运行期轮询同步更新到新统计（+5 -1）；收起面板后顶栏胶囊同步展示最新统计。
      releaseSecondWrite();
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="task-diff-patch"]')?.textContent ?? "").includes("silent-2") &&
          (document.querySelector(".task-diff-stats")?.textContent ?? "").includes("+5") &&
          !(document.querySelector(".task-diff-stats")?.textContent ?? "").includes("+1"),
        { timeout: 10_000 },
      );
      await page.click('[data-testid="toggle-right-panel-btn"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="header-diff-pill"]')?.textContent ?? "").includes("+5"),
        { timeout: 10_000 },
      );
      expect(getTask(repoRoot, task.id).state.runs.at(-1)?.status).toBe("running");
      expect(
        await page.$eval('[data-testid="message-feed"]', (el: Element) => el.textContent ?? ""),
      ).not.toContain("已静默更新到 silent-2");

      releaseFinish();
      await waitForRunCount(repoRoot, task.id, 1);
      expect(pageErrors).toEqual([]);
    } finally {
      releaseSecondWrite();
      releaseFinish();
      await browser.close();
    }
  }, 30_000);

  runTest("supports selecting multiple heterogeneous review findings and batch sending them to the lead agent", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "V7ReviewBatchDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const created = await createTask(repoRoot, { title: "Review Batch Task" });
    const taskId = created.id;
    const reviewReport = {
      id: "rev-batch-1",
      reviewerHarness: "codex",
      reviewerModel: "gpt-5.4",
      verdict: "block" as const,
      summary: "结论 block。发现 3 处需要处理的问题",
      markdown: "审查发现以下问题，请按优先级修复。",
      verificationNote: "bun test 与 typecheck 均通过，工作树无修改。",
      findings: [
        {
          id: "F-1",
          severity: "high" as const,
          title: "边界条件未校验",
          detail: "空数组输入会导致越界",
          suggestion: "在入口处提前返回空列表",
          files: ["src/foo.ts"],
        },
        {
          id: "F-2",
          severity: "medium" as const,
          title: "异步错误未捕获",
          detail: "Promise rejection 未处理",
          suggestion: "补充 try/catch 并向上透传错误",
          files: ["src/bar.ts"],
        },
        {
          id: "F-3",
          severity: "low" as const,
          title: "日志文案不清晰",
          detail: "缺少任务 ID 上下文",
          suggestion: "在日志中附带 taskId",
        },
      ],
      reviewedCodeTreeHash: null,
      reviewedAt: Date.now(),
    };
    await recordTaskReview(repoRoot, taskId, reviewReport);
    const { message: reviewMsg } = await appendTaskMessage(repoRoot, taskId, {
      role: "reviewer",
      text: reviewReport.markdown,
      reviewReport,
    });

    const receivedPrompts: string[] = [];
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
      }),
      attach: (_child, options) => {
        receivedPrompts.push(options.prompt);
        const reply = `已收到并完成修复（第 ${receivedPrompts.length} 轮）。`;
        const done = (async () => {
          options.onReplyText(reply);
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
          readReplyTail: () => reply,
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    const server = await startMangosteenServer({
      root: repoRoot,
      hubMode: false,
      writeDiscovery: false,
      port: 0,
      executor,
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

      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`);
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);

      const batchBtnSel = `[data-testid="review-fix-selected-${reviewMsg.id}"]`;
      const selectAllSel = `[data-testid="review-select-all-${reviewMsg.id}"]`;
      const item0CheckboxSel = `[data-testid="review-finding-checkbox-${reviewMsg.id}-0"]`;
      const item1CheckboxSel = `[data-testid="review-finding-checkbox-${reviewMsg.id}-1"]`;
      const item2CheckboxSel = `[data-testid="review-finding-checkbox-${reviewMsg.id}-2"]`;
      const item1WaiveSel = `[data-testid="review-waive-item-${reviewMsg.id}-1"]`;

      await page.waitForSelector(batchBtnSel);

      // Summary strips redundant "结论 block。" prefix, raw markdown is collapsed by default, and verificationNote renders cleanly.
      const cardTextBeforeExpand = await page.$eval(
        `[data-testid="msg-reviewer-${reviewMsg.id}"]`,
        (el: Element) => el.textContent ?? "",
      );
      expect(cardTextBeforeExpand).toContain("发现 3 处需要处理的问题");
      expect(cardTextBeforeExpand).not.toContain("结论 block。");
      expect(cardTextBeforeExpand).not.toContain("审查发现以下问题，请按优先级修复。");
      const verificationNoteText = await page.$eval(
        `[data-testid="review-verification-note-${reviewMsg.id}"]`,
        (el: Element) => el.textContent ?? "",
      );
      expect(verificationNoteText).toContain("bun test 与 typecheck 均通过，工作树无修改。");
      expect(await page.$(`[data-testid="review-raw-markdown-trigger-${reviewMsg.id}"]`)).not.toBeNull();

      // Default: only high-severity finding (F-1) is pre-selected; medium/low default unchecked.
      const initialBtnText = await page.$eval(batchBtnSel, (el: Element) => el.textContent?.trim() ?? "");
      expect(initialBtnText).toContain("让主程修复所选 (1)");
      expect(await page.$eval(item0CheckboxSel, (el: Element) => el.getAttribute("aria-checked"))).toBe("true");
      expect(await page.$eval(item1CheckboxSel, (el: Element) => el.getAttribute("aria-checked"))).toBe("false");
      expect(await page.$eval(item2CheckboxSel, (el: Element) => el.getAttribute("aria-checked"))).toBe("false");
      const initialIndeterminate = await page.$eval(selectAllSel, (el: Element) => el.hasAttribute("data-indeterminate"));
      expect(initialIndeterminate).toBe(true);

      // Manually check F-3 as well -> 2 selected (F-1 and F-3, without F-2).
      // Wait for ComposerAnchor's FLIP transition from the centered new-task canvas to settle below F-3.
      await page.waitForFunction(
        (sel: string) => {
          const cb = document.querySelector(sel);
          const composer = document.querySelector('[data-testid="composer-input"]');
          if (!cb || !composer) return false;
          return composer.getBoundingClientRect().top > cb.getBoundingClientRect().bottom;
        },
        { timeout: 5_000 },
        item2CheckboxSel,
      );
      await page.$eval(item2CheckboxSel, (el: Element) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.click(item2CheckboxSel);
      await page.waitForFunction(
        (sel: string) => (document.querySelector(sel)?.textContent ?? "").includes("让主程修复所选 (2)"),
        { timeout: 5_000 },
        batchBtnSel,
      );

      // Click batch fix -> dispatches a single combined prompt with F-1 and F-3 (without F-2) + simplicity guidance.
      await page.$eval(batchBtnSel, (el: Element) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.click(batchBtnSel);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已收到并完成修复（第 1 轮）"),
        { timeout: 10_000 },
      );

      expect(receivedPrompts.length).toBe(1);
      expect(receivedPrompts[0]).toContain("请一并修复异构审查中指出的以下 2 个问题");
      expect(receivedPrompts[0]).toContain("[F-1] 边界条件未校验");
      expect(receivedPrompts[0]).toContain("[F-3] 日志文案不清晰");
      expect(receivedPrompts[0]).not.toContain("[F-2] 异步错误未捕获");
      expect(receivedPrompts[0]).toContain("执行原则：");

      // Waive F-2 -> persists across reload, dims row, and updates open finding denominator to 2.
      await page.$eval(item1WaiveSel, (el: Element) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.click(item1WaiveSel);
      await page.waitForFunction(
        (sel: string) => (document.querySelector(sel)?.textContent ?? "").includes("恢复"),
        { timeout: 5_000 },
        item1WaiveSel,
      );
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`);
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);
      await page.waitForSelector(item1WaiveSel);
      expect(await page.$eval(item1WaiveSel, (el: Element) => el.textContent?.trim() ?? "")).toContain("恢复");
      const summaryAfterWaive = await page.$eval(
        `[data-testid="review-findings-${reviewMsg.id}"]`,
        (el: Element) => el.textContent ?? "",
      );
      expect(summaryAfterWaive).toContain("已忽略 1 项");
      // Waiving collapses detail & suggestion for that row to reduce visual noise,
      // while still allowing read-only expansion via the detail toggle.
      expect(summaryAfterWaive).not.toContain("Promise rejection 未处理");
      const item1WaiveToggleSel = `[data-testid="review-waive-toggle-${reviewMsg.id}-1"]`;
      await page.waitForSelector(item1WaiveToggleSel);
      await page.click(item1WaiveToggleSel);
      await page.waitForFunction(
        (sel: string) => (document.querySelector(sel)?.textContent ?? "").includes("Promise rejection 未处理"),
        { timeout: 5_000 },
        `[data-testid="review-findings-${reviewMsg.id}"]`,
      );
      // Toggle back to collapsed before restoring.
      await page.click(item1WaiveToggleSel);
      await page.waitForFunction(
        (sel: string) => !(document.querySelector(sel)?.textContent ?? "").includes("Promise rejection 未处理"),
        { timeout: 5_000 },
        `[data-testid="review-findings-${reviewMsg.id}"]`,
      );

      // Restore F-2 -> open count returns to 3 and detail reappears.
      await page.click(item1WaiveSel);
      await page.waitForFunction(
        (sel: string) => (document.querySelector(sel)?.textContent ?? "").includes("忽略"),
        { timeout: 5_000 },
        item1WaiveSel,
      );
      const summaryAfterRestore = await page.$eval(
        `[data-testid="review-findings-${reviewMsg.id}"]`,
        (el: Element) => el.textContent ?? "",
      );
      expect(summaryAfterRestore).toContain("Promise rejection 未处理");

      // Clicking select-all from indeterminate selects all 3 open findings, then unchecking all disables batch button.
      await page.$eval(selectAllSel, (el: Element) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.click(selectAllSel);
      await page.waitForFunction(
        (sel: string) => (document.querySelector(sel)?.textContent ?? "").includes("全部让主程修复 (3)"),
        { timeout: 5_000 },
        batchBtnSel,
      );
      await page.click(selectAllSel);
      await page.waitForFunction(
        (sel: string) => {
          const btn = document.querySelector<HTMLButtonElement>(sel);
          return Boolean(btn?.disabled && btn.textContent?.includes("让主程修复所选 (0)"));
        },
        { timeout: 5_000 },
        batchBtnSel,
      );

      // Single-item fix button still works independently even when 0 checkboxes are selected.
      const item1FixSel = `[data-testid="review-fix-item-${reviewMsg.id}-1"]`;
      await page.$eval(item1FixSel, (el: Element) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.click(item1FixSel);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已收到并完成修复（第 2 轮）"),
        { timeout: 10_000 },
      );
      expect(receivedPrompts.length).toBe(2);
      expect(receivedPrompts[1]).toContain("请修复审查中指出的问题 [F-2] 异步错误未捕获");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("covers diff line windowing, runs usage summary, lightbox zoom/rotate, and notification toggle", async () => {
    if (!browserEnv) {
      throw new Error("Chromium browser required for UI QA");
    }
    const repoRoot = makeTempGitRepo();
    initProject(repoRoot, { privacyMode: "local" });
    const created = await createTask(repoRoot, { title: "UI 增强验证任务" });
    const wt = await createTaskWorktree(repoRoot, created.id);

    // Create a large (>650 lines) file change to exercise DIFF_LINE_WINDOW truncation & per-file stats.
    const bigLines = Array.from({ length: 650 }, (_, idx) => `export const line_${idx} = ${idx};`).join("\n") + "\n";
    fs.writeFileSync(path.join(wt.path!, "big.ts"), bigLines, "utf8");

    // Seed a completed run with usage/cost and a raw log file so RunsTab KPI strip & log toggle can be verified.
    const runId = "run-ui-qa-1";
    const runsDir = path.join(repoRoot, ".mangosteen", "tasks", created.id, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, `${runId}.log`), "hello from raw run log\n", "utf8");
    const taskPath = path.join(repoRoot, ".mangosteen", "tasks", created.id, "task.json");
    const taskJson = JSON.parse(fs.readFileSync(taskPath, "utf8")) as { runs: unknown[] };
    taskJson.runs.push({
      id: runId,
      taskId: created.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "succeeded",
      startedAt: Date.now() - 4500,
      endedAt: Date.now(),
      exitCode: 0,
      durationMs: 4500,
      logPath: `runs/${runId}.log`,
      usage: {
        inputTokens: 10000,
        uncachedInputTokens: 4000,
        cacheReadTokens: 6000,
        cacheWriteTokens: 0,
        outputTokens: 2000,
        reasoningTokens: 0,
        totalTokens: 12000,
      },
      cost: {
        apiCostUsd: 0.05,
        equivalentCostUsd: 0.05,
        billingMode: "api",
        costSource: "reported",
        quotaPool: "default",
        currency: "USD",
      },
    });
    fs.writeFileSync(taskPath, JSON.stringify(taskJson, null, 2), "utf8");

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

    const puppeteer = (await import(browserEnv.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv.chromePath,
      headless: browserEnv.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="sidebar-notifications-btn"]', { timeout: 10_000 });
      await page.waitForSelector(`[data-testid="sidebar-task-${created.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${created.id}"]`);
      await page.waitForSelector('[data-testid="header-diff-pill"]', { timeout: 10_000 });

      // 1. Open Diff panel and verify per-file +650 stat, Shiki syntax highlighting, collapse toggle,
      //    600-line truncation button, Fullscreen Overlay (+ Split view + Esc scroll restore), and Dual Terminal toggle
      await page.click('[data-testid="header-diff-pill"]');
      await page.waitForSelector('[data-testid="task-diff-expand-lines"]', { timeout: 10_000 });
      const navText = await page.$eval('[data-testid="task-diff-nav"]', (el) => el.textContent ?? "");
      expect(navText).toContain("+650");

      // Zero-WASM Shiki syntax tokens render with colored spans inside big.ts
      await page.waitForFunction(
        () => {
          const tokens = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="task-diff-patch"] .shiki-token'));
          const colors = new Set(tokens.map((t) => t.style.color).filter(Boolean));
          return tokens.length > 10 && colors.size >= 2;
        },
        { timeout: 10_000 },
      );

      // Collapsible file header collapses and restores the file patch cleanly
      await page.click('[data-testid="task-diff-file-collapse"]');
      await page.waitForSelector('[data-testid="task-diff-file-collapsed-notice"]', { timeout: 5_000 });
      await page.click('[data-testid="task-diff-file-collapse"]');
      await page.waitForSelector('[data-testid="task-diff-expand-lines"]', { timeout: 5_000 });

      await page.click('[data-testid="task-diff-expand-lines"]');
      await page.waitForSelector('[data-testid="task-diff-expand-lines"]', { hidden: true });

      // Save scrollTop, open Fullscreen Overlay (↗), switch to Split view on wide overlay, then Esc returns & restores scrollTop
      await page.$eval('[data-testid="task-diff-patch"]', (el) => {
        (el as HTMLElement).scrollTop = 180;
      });
      await page.click('[data-testid="right-panel-fullscreen-btn"]');
      await page.waitForSelector('[data-testid="fullscreen-artifact-overlay"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="task-diff-mode-split"]');
      await page.waitForSelector('[data-testid="task-diff-split-lines"]', { visible: true, timeout: 5_000 });
      expect(
        await page.$eval('.task-diff-patch', (el) => el.getAttribute("data-diff-layout")),
      ).toBe("split");
      await page.click('[data-testid="task-diff-mode-unified"]');
      await page.waitForSelector('[data-testid="task-diff-split-lines"]', { hidden: true });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="fullscreen-artifact-overlay"]', { hidden: true });
      expect(await page.$eval("#mgs-right-panel", (el) => el.getAttribute("data-open"))).toBe("true");
      await page.waitForFunction(
        () => (document.querySelector<HTMLElement>('[data-testid="task-diff-patch"]')?.scrollTop ?? 0) >= 150,
        { timeout: 5_000 },
      );

      // Large-screen (1440px) Diff + Terminal dual view toggle docks TerminalTab below Diff
      await page.waitForSelector('[data-testid="right-panel-dual-terminal-btn"]', { visible: true });
      await page.click('[data-testid="right-panel-dual-terminal-btn"]');
      await page.waitForSelector('[data-testid="dual-terminal-pane"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="right-panel-dual-terminal-btn"]');
      await page.waitForSelector('[data-testid="dual-terminal-pane"]', { hidden: true });

      // 2. Switch to Audit -> Runs sub-tab and verify KPI summary + expandable raw log view
      await page.click('[data-testid="right-tab-audit"]');
      await page.waitForSelector('[data-testid="audit-subtabs"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="right-tab-runs"]');
      await page.waitForSelector('[data-testid="runs-usage-summary"]', { timeout: 10_000 });
      const summaryText = await page.$eval('[data-testid="runs-usage-summary"]', (el) => el.textContent ?? "");
      expect(summaryText).toContain("4.5s");
      expect(summaryText).toContain("12.0k");
      expect(summaryText).toContain("60%");
      expect(summaryText).toContain("$0.05");

      await page.click(`[data-testid="run-tree-row-${runId}"] button`);
      await page.waitForSelector(`[data-testid="run-mode-log-${runId}"]`, { timeout: 10_000 });
      await page.waitForFunction(
        (id: string) =>
          (document.querySelector(`[data-testid="run-tree-row-${id}"] pre`)?.textContent ?? "").includes(
            "hello from raw run log",
          ),
        { timeout: 10_000 },
        runId,
      );

      // 3. Upload an image attachment and verify lightbox zoom + rotate + reset controls
      const localImage = path.join(repoRoot, "zoom-test.png");
      fs.writeFileSync(
        localImage,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      const uploadButton = '[data-slot="composer-action-group"][data-align="start"] > button:first-of-type[aria-label="添加附件"]';
      const [chooser] = await Promise.all([
        page.waitForFileChooser(),
        page.click(uploadButton),
      ]);
      await chooser.accept([localImage]);
      await page.waitForSelector('[data-testid="composer-dock"] [data-testid="attachment-image"]', { timeout: 10_000 });
      await page.click('[data-testid="composer-dock"] [data-testid="attachment-image"]');
      await page.waitForSelector('[data-testid="lightbox-controls"]', { visible: true });

      const lightboxFullViewport = await page.evaluate(() => {
        const lightbox = document.querySelector('[data-testid="attachment-lightbox"]');
        if (!lightbox) return false;
        const rect = lightbox.getBoundingClientRect();
        return Math.round(rect.width) === window.innerWidth && Math.round(rect.height) === window.innerHeight;
      });
      expect(lightboxFullViewport).toBe(true);

      expect(await page.$eval('[data-testid="lightbox-zoom-reset"]', (el) => el.textContent?.trim())).toBe("100%");
      await page.click('[data-testid="lightbox-zoom-in"]');
      expect(await page.$eval('[data-testid="lightbox-zoom-reset"]', (el) => el.textContent?.trim())).toBe("125%");
      await page.click('[data-testid="lightbox-rotate"]');
      const rotatedTransform = await page.$eval(
        '[data-testid="lightbox-image"]',
        (el) => (el as HTMLElement).style.transform,
      );
      expect(rotatedTransform).toContain("rotate(90deg)");
      await page.click('[data-testid="lightbox-zoom-reset"]');
      expect(await page.$eval('[data-testid="lightbox-zoom-reset"]', (el) => el.textContent?.trim())).toBe("100%");
      // Clicking the empty backdrop stage outside the image closes the full-screen preview.
      await page.mouse.click(24, 240);
      await page.waitForSelector('[data-testid="attachment-lightbox"]', { hidden: true });

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("clicking AI/review/plan file links opens the matching Diff file or Plan tab in the right panel", async () => {
    const repoRoot = makeTempGitRepo();
    fs.mkdirSync(path.join(repoRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "alpha.ts"), "export const alpha = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "src", "beta.ts"), "export const betaA = 1;\nexport const betaB = 2;\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "unchanged.ts"), "export const stable = true;\n", "utf8");
    const denseLines = Array.from({ length: 2_500 }, (_, i) => `export const row_${i + 1} = ${i + 1};`).join("\n") + "\n";
    fs.writeFileSync(path.join(repoRoot, "dense.ts"), denseLines, "utf8");
    execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add fixture files"], { cwd: repoRoot, stdio: "ignore" });

    initProject(repoRoot, { name: "file-links-demo" });
    const created = await createTask(repoRoot, { title: "文件链接联动右侧边栏测试" });
    const taskId = created.id;
    const wt = await createTaskWorktree(repoRoot, taskId);
    const wtRoot = wt.path!;

    fs.writeFileSync(path.join(wtRoot, "alpha.ts"), "export const alpha = 100;\n", "utf8");
    fs.writeFileSync(
      path.join(wtRoot, "src", "beta.ts"),
      "export const betaA = 1;\nexport const betaB = 200;\nexport const betaC = 300;\n",
      "utf8",
    );

    await saveTaskPlan(
      repoRoot,
      taskId,
      `# 实施计划\n\n重点修改 [beta.ts](src/beta.ts#L3) 并检查相关逻辑。\n`,
    );

    const betaFileUrl = `file://${path.join(wtRoot, "src", "beta.ts")}#L2`;
    const alphaFileUrl = `file://${path.join(wtRoot, "alpha.ts")}`;
    const unchangedFileUrl = `file://${path.join(wtRoot, "unchanged.ts")}#L1`;
    const denseFileUrl = `file://${path.join(wtRoot, "dense.ts")}#L1800`;
    const missingFileUrl = `file://${path.join(wtRoot, "nonexistent.ts")}`;
    const planFileUrl = `file://${path.join(repoRoot, ".mangosteen", "tasks", taskId, "plan.md")}`;

    await appendTaskMessage(repoRoot, taskId, {
      role: "assistant",
      text: [
        `已完成修改：`,
        `- [beta.ts](${betaFileUrl})`,
        `- [alpha.ts](${alphaFileUrl})`,
        `- [unchanged.ts](${unchangedFileUrl})`,
        `- [dense.ts](${denseFileUrl})`,
        `- [nonexistent.ts](${missingFileUrl})`,
        `- [blocked](javascript:alert(1))`,
      ].join("\n"),
    });

    const diff = await getTaskDiff(repoRoot, taskId);
    const reviewReport = {
      id: "rev-links-1",
      reviewerHarness: "codex" as const,
      reviewerModel: "gpt-6.2-sol",
      verdict: "concern" as const,
      summary: "请核对方案与改动",
      markdown: `请对照 [plan.md](plan.md) 和 [完整方案](${planFileUrl}) 核对改动。`,
      reviewedCodeTreeHash: diff.observation.fingerprint,
      reviewedAt: Date.now(),
      findings: [
        {
          id: "f-1",
          severity: "medium" as const,
          title: "alpha 数值变更需确认",
          detail: "检查 alpha.ts 常量更新",
          files: ["alpha.ts:1"],
        },
        {
          id: "f-2",
          severity: "low" as const,
          title: "beta 边界补充说明",
          detail: "检查 src/beta.ts",
          files: ["src/beta.ts:2"],
        },
      ],
    };
    await recordTaskReview(repoRoot, taskId, reviewReport);
    const { message: reviewMsg } = await appendTaskMessage(repoRoot, taskId, {
      role: "reviewer",
      text: reviewReport.markdown,
      reviewReport,
    });

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      hubMode: false,
      writeDiscovery: false,
      executor: new HubExecutor({
        initialHarnesses: [],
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
    const openedTargetUrls: string[] = [];
    browser.on("targetcreated", (target: { type: () => string; url: () => string }) => {
      if (target.type() === "page") {
        openedTargetUrls.push(target.url());
      }
    });

    const page: Page = await browser.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskId}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskId}"]`);
      await page.waitForSelector(`[data-testid="msg-reviewer-${reviewMsg.id}"]`, { timeout: 10_000 });

      const initialPageUrl = page.url();
      openedTargetUrls.length = 0;

      // Dangerous javascript: link must render as plain text span, never an anchor with href.
      const blockedCheck = await page.evaluate(() => {
        const feed = document.querySelector('[data-testid="message-feed"]');
        const anchor = Array.from(feed?.querySelectorAll("a") ?? []).find((a) => a.textContent === "blocked");
        return { hasAnchor: Boolean(anchor), feedHasBlockedText: (feed?.textContent ?? "").includes("blocked") };
      });
      expect(blockedCheck).toEqual({ hasAnchor: false, feedHasBlockedText: true });

      // 1. Click file:// link for src/beta.ts#L2 while right panel is collapsed -> opens Diff on src/beta.ts & highlights line 2.
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link$="/src/beta.ts"]',
        );
        if (!link) throw new Error("beta file link not found");
        link.click();
      });
      await page.waitForFunction(
        () => {
          const panel = document.getElementById("mgs-right-panel");
          const selected = document.querySelector('[data-testid="task-diff-selected"]')?.textContent ?? "";
          const targeted = document.querySelector('.task-diff-line[data-targeted="true"]')?.textContent ?? "";
          return (
            panel?.getAttribute("data-open") === "true" &&
            selected.includes("beta.ts") &&
            targeted.includes("betaB = 200")
          );
        },
        { timeout: 10_000 },
      );

      // 2. Expand collapsed raw report in reviewer card, then click bare [plan.md](plan.md) -> opens Plan tab without opening any new browser tab.
      const rawTriggerSel = `[data-testid="review-raw-markdown-trigger-${reviewMsg.id}"]`;
      await page.waitForSelector(rawTriggerSel, { timeout: 10_000 });
      await page.click(rawTriggerSel);
      await page.waitForSelector('[data-testid="message-feed"] a[data-file-link="plan.md"]', { timeout: 10_000 });
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link="plan.md"]',
        );
        if (!link) throw new Error("plan.md link not found");
        link.click();
      });
      await page.waitForSelector('[data-testid="plan-document-preview"]', { visible: true, timeout: 10_000 });
      expect(page.url()).toBe(initialPageUrl);
      expect(openedTargetUrls).toEqual([]);

      // 3. Click [beta.ts](src/beta.ts#L3) INSIDE plan.md preview -> switches right panel to Diff on src/beta.ts line 3.
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="plan-document-preview"] a[data-file-link="src/beta.ts"]',
        );
        if (!link) throw new Error("plan beta link not found");
        link.click();
      });
      await page.waitForFunction(
        () => {
          const selected = document.querySelector('[data-testid="task-diff-selected"]')?.textContent ?? "";
          const targeted = document.querySelector('.task-diff-line[data-targeted="true"]')?.textContent ?? "";
          return selected.includes("beta.ts") && targeted.includes("betaC = 300");
        },
        { timeout: 10_000 },
      );

      // 4. Click alpha.ts:1 inside ReviewFindingsList -> switches Diff to alpha.ts WITHOUT toggling the finding checkbox.
      const checkboxSelector = `[data-testid="review-finding-checkbox-${reviewMsg.id}-0"]`;
      const checkedBefore = await page.$eval(checkboxSelector, (el) => el.getAttribute("aria-checked"));
      expect(checkedBefore).toBe("false");
      await page.evaluate((msgId) => {
        const btn = document.querySelector<HTMLElement>(
          `[data-testid="review-findings-${msgId}"] button[data-file-link="alpha.ts"]`,
        );
        if (!btn) throw new Error("finding file button not found");
        btn.click();
      }, reviewMsg.id);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="task-diff-selected"]')?.textContent ?? "").includes("alpha.ts"),
        { timeout: 10_000 },
      );
      const checkedAfter = await page.$eval(checkboxSelector, (el) => el.getAttribute("aria-checked"));
      expect(checkedAfter).toBe(checkedBefore);

      // 5. Click unchanged.ts (not in diff, exists in repo) -> opens read-only RepoFilePreview on line 1,
      //    and switching back to Diff still preserves alpha.ts selection!
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link$="/unchanged.ts"]',
        );
        if (!link) throw new Error("unchanged file link not found");
        link.click();
      });
      await page.waitForFunction(
        () => {
          const previewPath = document.querySelector('[data-testid="repo-file-preview-path"]')?.textContent ?? "";
          const targeted = document.querySelector('.repo-file-line[data-targeted="true"]')?.textContent ?? "";
          return previewPath.includes("unchanged.ts") && targeted.includes("stable = true");
        },
        { timeout: 10_000 },
      );

      // 5a. Click dense.ts#L1800 (2,500 lines) -> renders bounded windowed rows (<= 400) centered on line 1800
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link$="/dense.ts"]',
        );
        if (!link) throw new Error("dense file link not found");
        link.click();
      });
      await page.waitForFunction(
        () => {
          const previewPath = document.querySelector('[data-testid="repo-file-preview-path"]')?.textContent ?? "";
          const targeted = document.querySelector('.repo-file-line[data-line="1800"][data-targeted="true"]')?.textContent ?? "";
          return previewPath.includes("dense.ts") && targeted.includes("row_1800");
        },
        { timeout: 10_000 },
      );
      const renderedDenseRows = await page.$$eval(".repo-file-line", (els) => els.length);
      expect(renderedDenseRows).toBeLessThanOrEqual(400);
      expect(await page.$('[data-testid="repo-file-window-above"]')).not.toBeNull();
      expect(await page.$('[data-testid="repo-file-window-below"]')).not.toBeNull();

      await page.click('[data-testid="right-tab-diff"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="task-diff-selected"]')?.textContent ?? "").includes("alpha.ts"),
        { timeout: 10_000 },
      );

      // 5b. Click nonexistent.ts -> shows not-found toast without navigating.
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link$="/nonexistent.ts"]',
        );
        if (!link) throw new Error("nonexistent file link not found");
        link.click();
      });
      await page.waitForFunction(
        () => (document.body.textContent ?? "").includes("均未找到此文件"),
        { timeout: 10_000 },
      );

      // 6. Click explicit .mangosteen/tasks/<id>/plan.md file:// link -> switches back to Plan tab.
      await page.evaluate(() => {
        const link = document.querySelector<HTMLElement>(
          '[data-testid="message-feed"] a[data-file-link$="/plan.md"]',
        );
        if (!link) throw new Error("explicit plan file link not found");
        link.click();
      });
      await page.waitForSelector('[data-testid="plan-document-preview"]', { visible: true, timeout: 10_000 });

      expect(page.url()).toBe(initialPageUrl);
      expect(openedTargetUrls).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
