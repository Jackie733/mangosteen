import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import {
  appendTaskMessage,
  captureTaskMessageCheckpoint,
  commitTaskWipCheckpoint,
  createTask,
  createTaskWorktree,
  initProject,
  readTaskState,
  taskRunsDir,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import type { RunTraceEvent } from "../../src/core/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen v7 Message Actions, Rewind, Code Blocks & Mind Maps", () => {
  runTest("renders syntax-highlighted code blocks, interactive mind map, Mermaid diagram, Route A steps, and full Rewind + Undo flow", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "MsgFeaturesDemo",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "Message UX & Rewind" });
    const wt = await createTaskWorktree(repoRoot, task.id);
    const wtPath = wt.path!;

    // Seed Turn 1 (checkpoint before code change)
    const cp1 = await captureTaskMessageCheckpoint(repoRoot, task.id, "msg-u1");
    await appendTaskMessage(repoRoot, task.id, {
      id: "msg-u1",
      role: "user",
      text: "请优化会话区并给出示例与思维导图",
      checkpoint: cp1,
    });

    fs.writeFileSync(path.join(wtPath, "feature.ts"), "export const ready = true;\n", "utf8");
    const wip1 = await commitTaskWipCheckpoint(repoRoot, task.id, "turn1");

    const runId = "run-rich1";
    const runsDir = taskRunsDir(repoRoot, task.id);
    fs.mkdirSync(runsDir, { recursive: true });
    const traceEvents: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "thinking", turnIndex: 1, text: "先检查核心结构：\n- 确认代码高亮\n- 确认导图渲染", durationMs: 2400 },
      { seq: 2, ts: 1100, type: "assistant.message", turnIndex: 1, text: "我先核对两个关键模块。" },
      { seq: 3, ts: 1200, type: "tool.start", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 MessageFeed.tsx" },
      { seq: 4, ts: 1300, type: "tool.end", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 MessageFeed.tsx", output: "export function MessageFeed() {}", durationMs: 100 },
      { seq: 5, ts: 1350, type: "tool.start", turnIndex: 1, callId: "r2", toolName: "grep", category: "search", summary: "搜索 ExecutionSteps" },
      { seq: 6, ts: 1450, type: "tool.end", turnIndex: 1, callId: "r2", toolName: "grep", category: "search", summary: "搜索 ExecutionSteps", output: "found 3 matches", durationMs: 100 },
      { seq: 7, ts: 1500, type: "tool.start", turnIndex: 1, callId: "w1", toolName: "edit_file", category: "write", summary: "编辑 feature.ts", filesTouched: ["feature.ts"] },
      { seq: 8, ts: 1600, type: "tool.end", turnIndex: 1, callId: "w1", toolName: "edit_file", category: "write", summary: "编辑 feature.ts", filesTouched: ["feature.ts"], durationMs: 100 },
    ];
    fs.writeFileSync(
      path.join(runsDir, `${runId}.events.jsonl`),
      traceEvents.map((ev) => JSON.stringify(ev)).join("\n") + "\n",
      "utf8",
    );
    await upsertTaskRun(repoRoot, task.id, {
      id: runId,
      taskId: task.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "succeeded",
      startedAt: Date.now() - 4000,
      endedAt: Date.now() - 1000,
      exitCode: 0,
      durationMs: 3000,
      logPath: `runs/${runId}.log`,
      tracePath: `runs/${runId}.events.jsonl`,
      codeChanged: true,
      wipCommitHash: wip1.commitHash,
    });

    const longCode = Array.from({ length: 24 }, (_, i) => `export const item${i + 1}: number = ${i + 1};`).join("\n");
    const richReply = [
      "已完成优化，包含以下内容：",
      "",
      "> [!NOTE] 请查看 **关键实现**、`feature.ts` 与 [feature.ts](feature.ts)",
      "",
      "```ts",
      longCode,
      "```",
      "",
      "```mindmap",
      "# 会话区优化",
      "## 消息交互",
      "- 复制功能",
      "- Rewind 回退",
      "## 正文增强",
      "- 代码语法高亮",
      "- 思维导图渲染",
      "```",
      "",
      "```mermaid",
      "flowchart LR",
      "  A[用户消息] --> B[检查点]",
      "  B --> C[安全回退]",
      "```",
    ].join("\n");

    await appendTaskMessage(repoRoot, task.id, {
      id: "msg-a1",
      role: "assistant",
      text: richReply,
      runId,
      harness: "codex",
      model: "gpt-5",
      stepsSummary: {
        thinkingMs: 2400,
        readFiles: 2,
        editedFiles: ["feature.ts"],
        commandsRun: 0,
        commandsFailed: 0,
        totalTools: 3,
      },
    });

    const executor = new HubExecutor({ initialHarnesses: [] });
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
    const consoleErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);

      const clickInView = async (selector: string) => {
        await page.waitForSelector(selector, { timeout: 10_000 });
        await page.$eval(selector, (el) => {
          el.scrollIntoView({ block: "center", inline: "center" });
        });
        await page.click(selector);
      };

      // 1. Verify Route A execution timeline starts collapsed by default, then expand to inspect nodes
      await page.waitForSelector('[data-testid="message-execution-steps"]', { timeout: 10_000 });
      const stepsExpandedInitially = await page.$eval(
        '[data-testid="message-execution-steps-trigger"]',
        (el) => el.getAttribute("aria-expanded"),
      );
      expect(stepsExpandedInitially).toBe("false");
      await clickInView('[data-testid="message-execution-steps-trigger"]');
      await page.waitForFunction(
        () => {
          const panel = document.querySelector('[data-testid="message-execution-steps"] [data-slot="collapsible-panel"]');
          const btn = document.querySelector('[data-testid="execution-step-toggle-thinking-1"]');
          if (!panel || !btn) return false;
          const panelRect = panel.getBoundingClientRect();
          const btnRect = btn.getBoundingClientRect();
          return panelRect.height > 0 && panelRect.bottom >= btnRect.bottom - 1 && panel.getAnimations().length === 0;
        },
        { timeout: 10_000 },
      );
      await page.waitForSelector('[data-testid="execution-step-thinking-1"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="execution-commentary-commentary-2"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="execution-explore-group-explore-r1"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="execution-step-w1"]', { timeout: 10_000 });

      // Expand completed thinking block and verify markdown list rendered inside
      await clickInView('[data-testid="execution-step-toggle-thinking-1"]');
      await page.waitForSelector('[data-testid="execution-step-detail-thinking-1"] ul');

      // 2. Verify GitHub Alert preserves rich inline Markdown (strong, code, file link)
      await page.waitForSelector('.console-msg-callout strong', { timeout: 10_000 });
      await page.waitForSelector('.console-msg-callout code', { timeout: 10_000 });
      await page.waitForSelector('.console-msg-callout [data-file-link="feature.ts"]', { timeout: 10_000 });

      // 3. Verify syntax-highlighted code block + long block expand toggle
      await page.waitForSelector('[data-testid="markdown-codeblock"] code.hljs .hljs-keyword', { timeout: 10_000 });
      await clickInView('[data-testid="codeblock-expand-toggle"]');
      await page.waitForFunction(
        () => Boolean(document.querySelector('[data-testid="markdown-codeblock"] .console-msg-code-scroll.is-expanded')),
        { timeout: 10_000 },
      );

      // 3. Verify interactive MindMap SVG renders nodes and collapses branch on click
      await page.waitForSelector('[data-testid="markdown-mindmap"] svg', { timeout: 10_000 });
      const initialNodes = await page.$$eval('[data-testid="markdown-mindmap"] [data-testid^="mindmap-node-"]', (els) => els.length);
      expect(initialNodes).toBeGreaterThanOrEqual(7);
      await clickInView('[data-testid="markdown-mindmap"] [data-testid^="mindmap-toggle-"]');
      await page.waitForFunction(
        (before: number) =>
          document.querySelectorAll('[data-testid="markdown-mindmap"] [data-testid^="mindmap-node-"]').length < before,
        { timeout: 10_000 },
        initialNodes,
      );

      // 4. Verify lazy-loaded Mermaid diagram renders SVG cleanly
      await page.waitForSelector('[data-testid="markdown-mermaid"] svg', { timeout: 15_000 });

      // 5. Verify Copy action button exists on both user and assistant messages
      await page.waitForSelector('[data-testid="msg-copy-msg-u1"]');
      await page.waitForSelector('[data-testid="msg-copy-msg-a1"]');

      // 6. Execute full Rewind (conversation + code) from user message -> verify Composer refill + worktree restored
      await page.$eval('[data-testid="msg-user-msg-u1"]', (el) => el.scrollIntoView({ block: "center" }));
      await page.hover('[data-testid="msg-user-msg-u1"]');
      await clickInView('[data-testid="msg-rewind-msg-u1"]');
      await page.waitForSelector('[data-testid="rewind-dialog"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="rewind-dialog"]')?.textContent ?? "").includes("feature.ts"),
        { timeout: 10_000 },
      );
      await page.click('[data-testid="rewind-confirm-btn"]');
      await page.waitForSelector('[data-testid="rewind-dialog"]', { hidden: true, timeout: 10_000 });

      // Composer is refilled with the original prompt, and feature.ts is removed from worktree!
      await page.waitForFunction(
        () =>
          (document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value ?? "").includes(
            "请优化会话区并给出示例与思维导图",
          ),
        { timeout: 10_000 },
      );
      expect(fs.existsSync(path.join(wtPath, "feature.ts"))).toBe(false);
      expect(readTaskState(repoRoot, task.id).messages).toHaveLength(0);

      // 7. Click "撤销回退" in Toast (wait for entrance slide to settle) -> restores both conversation and feature.ts!
      await page.waitForFunction(
        () => {
          const btn = document.querySelector<HTMLButtonElement>('[data-slot="toast-action"]');
          if (!btn) return false;
          const rect = btn.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.bottom <= window.innerHeight && rect.top >= 0;
        },
        { timeout: 10_000 },
      );
      await page.click('[data-slot="toast-action"]');
      await page.waitForSelector('[data-testid="msg-assistant-msg-a1"]', { timeout: 10_000 });
      expect(fs.existsSync(path.join(wtPath, "feature.ts"))).toBe(true);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("opens RewindDialog preview when retrying an older failed turn and preserves unsent draft by default on rewind", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "RetryDraftSafetyDemo",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task = await createTask(repoRoot, { title: "Retry & Draft Safety" });
    await createTaskWorktree(repoRoot, task.id);

    // Turn 1: failed assistant turn
    const cp1 = await captureTaskMessageCheckpoint(repoRoot, task.id, "msg-u1");
    const { message: u1 } = await appendTaskMessage(repoRoot, task.id, {
      id: "msg-u1",
      role: "user",
      text: "第一轮失败的指令",
      checkpoint: cp1,
    });
    await upsertTaskRun(repoRoot, task.id, {
      id: "run-failed-1",
      taskId: task.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "failed",
      startedAt: u1.at + 1,
      endedAt: u1.at + 50,
      exitCode: 1,
      durationMs: 49,
      logPath: "runs/run-failed-1.log",
      codeChanged: false,
      errorSummary: "simulated failure",
    });
    await appendTaskMessage(repoRoot, task.id, {
      id: "msg-a1",
      role: "assistant",
      text: "运行失败提示",
      runId: "run-failed-1",
    });

    // Turn 2: subsequent succeeded turn AFTER the failed turn
    const cp2 = await captureTaskMessageCheckpoint(repoRoot, task.id, "msg-u2");
    const { message: u2 } = await appendTaskMessage(repoRoot, task.id, {
      id: "msg-u2",
      role: "user",
      text: "第二轮后续指令内容",
      checkpoint: cp2,
    });
    await upsertTaskRun(repoRoot, task.id, {
      id: "run-ok-2",
      taskId: task.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "succeeded",
      startedAt: u2.at + 1,
      endedAt: u2.at + 50,
      exitCode: 0,
      durationMs: 49,
      logPath: "runs/run-ok-2.log",
      codeChanged: false,
    });
    await appendTaskMessage(repoRoot, task.id, {
      id: "msg-a2",
      role: "assistant",
      text: "第二轮成功回复",
      runId: "run-ok-2",
    });

    const executor = new HubExecutor({ initialHarnesses: [] });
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
    const consoleErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);
      await page.waitForSelector('[data-testid="msg-status-retry-msg-a1"]', { timeout: 10_000 });

      // 1. Clicking Retry on older failed turn MUST open RewindDialog showing truncation of all 4 messages
      await page.click('[data-testid="msg-status-retry-msg-a1"]');
      await page.waitForSelector('[data-testid="rewind-dialog"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="rewind-dialog"]')?.textContent ?? "").includes("撤回 4 条消息"),
        { timeout: 10_000 },
      );
      // Cancel -> all 4 messages stay completely untouched
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="rewind-dialog"]', { hidden: true, timeout: 10_000 });
      expect(readTaskState(repoRoot, task.id).messages).toHaveLength(4);

      // 2. Type an unsent draft into composer -> rewind msg-u2 -> draft MUST be preserved by default
      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "正在编写的重要草稿");

      await page.hover('[data-testid="msg-user-msg-u2"]');
      await page.click('[data-testid="msg-rewind-msg-u2"]');
      await page.waitForSelector('[data-testid="rewind-preserve-draft-notice"]', { timeout: 10_000 });
      await page.click('[data-testid="rewind-confirm-btn"]');
      await page.waitForSelector('[data-testid="rewind-dialog"]', { hidden: true, timeout: 10_000 });

      await page.waitForFunction(
        () => !document.querySelector('[data-testid="msg-user-msg-u2"]'),
        { timeout: 10_000 },
      );
      const preservedValue = await page.$eval(
        '[data-testid="composer-input"]',
        (el) => (el as HTMLTextAreaElement).value,
      );
      expect(preservedValue).toBe("正在编写的重要草稿");

      // 3. Undo rewind -> open RewindDialog on msg-u2 again -> explicitly opt-in to replace draft
      await page.waitForFunction(
        () => {
          const btn = document.querySelector<HTMLButtonElement>('[data-slot="toast-action"]');
          if (!btn) return false;
          const rect = btn.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.bottom <= window.innerHeight && rect.top >= 0;
        },
        { timeout: 10_000 },
      );
      await page.click('[data-slot="toast-action"]');
      await page.waitForSelector('[data-testid="msg-user-msg-u2"]', { timeout: 10_000 });

      await page.hover('[data-testid="msg-user-msg-u2"]');
      await page.click('[data-testid="msg-rewind-msg-u2"]');
      await page.waitForSelector('[data-testid="rewind-replace-draft-checkbox"]', { timeout: 10_000 });
      await page.click('[data-testid="rewind-replace-draft-checkbox"]');
      await page.click('[data-testid="rewind-confirm-btn"]');
      await page.waitForSelector('[data-testid="rewind-dialog"]', { hidden: true, timeout: 10_000 });

      await page.waitForFunction(
        () =>
          (document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.value ?? "").includes(
            "第二轮后续指令内容",
          ),
        { timeout: 10_000 },
      );

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("keeps a lazy-load execution steps trigger on cold load when a persisted message has runId + trace but no stepsSummary", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repoRoot, { title: "Cold-load missing summary trace" });
    const runId = "run-mcp-cold-1";
    const runsDir = path.join(repoRoot, ".mangosteen", "tasks", task.id, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    const traceEvents = [
      {
        seq: 1,
        ts: Date.now() - 2000,
        type: "tool.end",
        turnIndex: 1,
        callId: "mcp-1",
        toolName: "mcp.ticket.lookup",
        category: "mcp",
        summary: "查询工单状态",
        output: "status=open",
        durationMs: 140,
      },
    ];
    fs.writeFileSync(
      path.join(runsDir, `${runId}.events.jsonl`),
      traceEvents.map((ev) => JSON.stringify(ev)).join("\n") + "\n",
      "utf8",
    );
    await upsertTaskRun(repoRoot, task.id, {
      id: runId,
      taskId: task.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "succeeded",
      startedAt: Date.now() - 2500,
      endedAt: Date.now() - 1000,
      exitCode: 0,
      durationMs: 1500,
      logPath: `runs/${runId}.log`,
      tracePath: `runs/${runId}.events.jsonl`,
    });
    await appendTaskMessage(repoRoot, task.id, {
      id: "msg-cold-u1",
      role: "user",
      text: "帮我查一下工单状态",
    });
    await appendTaskMessage(repoRoot, task.id, {
      id: "msg-cold-a1",
      role: "assistant",
      text: "工单当前处于 open 状态。",
      runId,
      harness: "codex",
      model: "gpt-5",
      // Intentionally omit stepsSummary to verify cold-load lazy trace entry (F-1).
    });

    const executor = new HubExecutor({ initialHarnesses: [] });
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
    const consoleErrors: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 840 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task.id}"]`);

      await page.waitForSelector('[data-testid="message-execution-steps-trigger"]', { timeout: 10_000 });
      const initialTrigger = await page.$eval('[data-testid="message-execution-steps-trigger"]', (el) => ({
        expanded: el.getAttribute("aria-expanded"),
        text: el.textContent ?? "",
      }));
      expect(initialTrigger.expanded).toBe("false");
      expect(initialTrigger.text).toContain("执行过程");

      // Clicking the trigger lazily fetches the trace and renders the orphan MCP tool.end step.
      await page.click('[data-testid="message-execution-steps-trigger"]');
      await page.waitForSelector('[data-testid="execution-step-mcp-1"]', { timeout: 10_000 });
      const stepText = await page.$eval('[data-testid="execution-step-mcp-1"]', (el) => el.textContent ?? "");
      expect(stepText).toContain("查询工单状态");

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
