import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import {
  appendTaskMessage,
  createTask,
  createTaskWorktree,
  initProject,
  taskRunsDir,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import type { RunTraceEvent } from "../../src/core/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { mockCodexHarness } from "../mock_harness.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

function makeAgyHarness(): HarnessInfo {
  return {
    id: "agy",
    label: "AGY",
    subscription: "none",
    billingMode: "subscription",
    installed: true,
    executable: "agy",
    defaultModel: "gemini-4-hydrogen",
    detectedAt: Date.now(),
    models: [
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        tier: "sota",
        source: "detected",
        isFree: true,
      },
      {
        id: "gemini-4-flash",
        label: "Gemini 4 Flash",
        tier: "fast",
        source: "detected",
        isFree: true,
      },
    ],
  };
}

function makeSubCodexHarness(): HarnessInfo {
  const base = mockCodexHarness();
  return {
    ...base,
    billingMode: "subscription",
    models: base.models.map((m) => ({ ...m, isFree: true })),
  };
}

describe("Stage 2.2 & 2.3 Browser E2E — /ask Oracle Consultation & Subagent Compact Folding", () => {
  runTest("supports /ask oracle chip, consultation card adoption to lead model, and compact foldable subagent traces", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { name: "OracleAndSubagentDemo" });
    const task = await createTask(repoRoot, { title: "Oracle & Subagent E2E" });
    await createTaskWorktree(repoRoot, task.id);

    // Seed an initial lead turn with a rich subagent trace on disk (both single subagent with nested children + multi-subagent group).
    const seededRunId = "run-subagent-demo";
    await appendTaskMessage(repoRoot, task.id, {
      role: "user",
      text: "帮我调研认证与路由模块",
    });
    await upsertTaskRun(repoRoot, task.id, {
      id: seededRunId,
      taskId: task.id,
      action: "turn",
      harness: "codex",
      model: "gpt",
      status: "succeeded",
      startedAt: Date.now() - 5000,
      endedAt: Date.now() - 1000,
      exitCode: 0,
      durationMs: 4000,
      logPath: `runs/${seededRunId}.log`,
      tracePath: `runs/${seededRunId}.events.jsonl`,
      toolCallsCount: 6,
    });
    const traceEvents: RunTraceEvent[] = [
      {
        seq: 1,
        ts: 1000,
        type: "tool.start",
        turnIndex: 1,
        callId: "sub-alpha",
        toolName: "spawn_agent",
        category: "subagent",
        summary: "auth-scout: 检查认证中间件",
        inputText: JSON.stringify({
          tool: "spawn_agent",
          nickname: "auth-scout",
          prompt: "检查认证中间件并确认是否存在竞态条件",
        }),
      },
      {
        seq: 2,
        ts: 1100,
        type: "tool.start",
        turnIndex: 1,
        callId: "sub-alpha-r1",
        parentCallId: "sub-alpha",
        toolName: "read_file",
        category: "read",
        summary: "src/server/auth.ts",
      },
      {
        seq: 3,
        ts: 1200,
        type: "tool.end",
        turnIndex: 1,
        callId: "sub-alpha-r1",
        parentCallId: "sub-alpha",
        toolName: "read_file",
        category: "read",
        summary: "src/server/auth.ts",
        durationMs: 100,
      },
      {
        seq: 4,
        ts: 1250,
        type: "tool.start",
        turnIndex: 1,
        callId: "sub-alpha-r2",
        parentCallId: "sub-alpha",
        toolName: "grep",
        category: "search",
        summary: "verifySession",
      },
      {
        seq: 5,
        ts: 1350,
        type: "tool.end",
        turnIndex: 1,
        callId: "sub-alpha-r2",
        parentCallId: "sub-alpha",
        toolName: "grep",
        category: "search",
        summary: "verifySession",
        durationMs: 100,
      },
      {
        seq: 6,
        ts: 1800,
        type: "tool.end",
        turnIndex: 1,
        callId: "sub-alpha",
        toolName: "spawn_agent",
        category: "subagent",
        summary: "auth-scout: 检查认证中间件",
        output: JSON.stringify({ "thread-a1": { status: "completed", message: "认证校验链路无竞态" } }),
        durationMs: 800,
      },
      {
        seq: 7,
        ts: 1850,
        type: "tool.start",
        turnIndex: 1,
        callId: "sub-beta",
        toolName: "spawn_agent",
        category: "subagent",
        summary: "route-scout: 检查路由白名单",
        inputText: JSON.stringify({
          tool: "spawn_agent",
          nickname: "route-scout",
          prompt: "检查远程路由白名单边界",
        }),
      },
      {
        seq: 8,
        ts: 2250,
        type: "tool.end",
        turnIndex: 1,
        callId: "sub-beta",
        toolName: "spawn_agent",
        category: "subagent",
        summary: "route-scout: 检查路由白名单",
        output: "远程路由闭集校验完整",
        durationMs: 400,
      },
      {
        seq: 9,
        ts: 2260,
        type: "tool.start",
        turnIndex: 1,
        callId: "sub-wait",
        toolName: "wait",
        category: "subagent",
        summary: "等待 2 个子代理",
        inputText: JSON.stringify({ tool: "wait", receiverThreadIds: ["sub-alpha", "sub-beta"] }),
      },
      {
        seq: 10,
        ts: 2360,
        type: "tool.end",
        turnIndex: 1,
        callId: "sub-wait",
        toolName: "wait",
        category: "subagent",
        summary: "等待 2 个子代理",
        durationMs: 100,
      },
    ];
    const runsDir = taskRunsDir(repoRoot, task.id);
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, `${seededRunId}.events.jsonl`),
      traceEvents.map((e) => JSON.stringify(e)).join("\n") + "\n",
      "utf8",
    );
    await appendTaskMessage(repoRoot, task.id, {
      role: "assistant",
      runId: seededRunId,
      harness: "codex",
      model: "gpt",
      text: "已完成认证与路由模块的并行调研。",
      stepsSummary: {
        readFiles: 2,
        editedFiles: [],
        commandsRun: 0,
        commandsFailed: 0,
        totalTools: 6,
      },
    });

    const dispatchedCalls: Array<{ harness: string; model: string; policy: string; prompt: string }> = [];
    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({
        steerMode: "native_mid_turn",
        tokenStreaming: true,
        nativeResume: true,
        osSandbox: "native",
      }),
      attach: (_child, options) => {
        dispatchedCalls.push({
          harness: options.harness,
          model: options.model,
          policy: options.permissionPolicy,
          prompt: options.prompt,
        });
        const done = (async () => {
          if (options.permissionPolicy === "active_review") {
            options.onReplyText(
              [
                "通过只读检查代码，建议保留现有单锁并补充边界测试。",
                "",
                "```mangosteen-consultation",
                JSON.stringify({
                  summary: "建议新增边界单元测试并保持现有锁结构。",
                  recommendations: [
                    {
                      id: "C-1",
                      title: "补充并发锁边界测试",
                      detail: "覆盖读锁与写锁互斥场景",
                      files: ["hello.ts"],
                    },
                    {
                      id: "C-2",
                      title: "保持轻量状态结构",
                      detail: "无需引入额外持久化字段",
                    },
                  ],
                }),
                "```",
              ].join("\n"),
            );
          } else {
            options.onReplyText("主程已按采纳的会诊建议完成修改并验证通过。");
          }
          return { exitCode: 0 };
        })();
        return {
          driverId: "mock",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
          done,
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const harnesses = [makeSubCodexHarness(), makeAgyHarness()];
    const executor = new HubExecutor({
      initialHarnesses: harnesses,
      harnessProbe: async () => harnesses,
      driverRegistry: new RunDriverRegistry([mockDriver]),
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
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("已完成认证与路由模块的并行调研"),
        { timeout: 10_000 },
      );

      // --- Part A: Verify Native Subagent Compact Folding (collapsed & expanded) ---
      await page.click('[data-testid="message-execution-steps-trigger"]');
      await page.waitForSelector('[data-testid="execution-subagent-group-subagent-group-sub-alpha"]');

      // Group starts collapsed: nested subagent rows are NOT visible yet!
      const groupSummaryText = await page.$eval(
        '[data-testid="execution-subagent-group-toggle-subagent-group-sub-alpha"]',
        (el) => el.textContent ?? "",
      );
      expect(groupSummaryText).toContain("子代理探索 · 2 个子代理");
      expect(groupSummaryText).toContain("2 完成");
      const panelVisibleBefore = await page.$eval(
        '[data-testid="execution-subagent-group-subagent-group-sub-alpha"]',
        (el) => Boolean(el.querySelector('[data-testid="execution-step-sub-alpha"]')),
      );
      expect(panelVisibleBefore).toBe(false);

      // Expand the subagent group -> individual subagent rows appear, STILL collapsed (nested children hidden!)
      await page.locator('[data-testid="execution-subagent-group-toggle-subagent-group-sub-alpha"]').click();
      await page.waitForSelector('[data-testid="execution-step-toggle-sub-alpha"]', { visible: true, timeout: 5_000 });
      const subRowText = await page.$eval(
        '[data-testid="execution-step-toggle-sub-alpha"]',
        (el) => el.textContent ?? "",
      );
      expect(subRowText).toContain("auth-scout");
      expect(subRowText).toContain("2 步");
      const childrenVisibleBefore = await page.evaluate(() =>
        Boolean(document.querySelector('[data-testid="subagent-children-sub-alpha"]')),
      );
      expect(childrenVisibleBefore).toBe(false);

      // Expand individual subagent -> prompt, nested explore group, and result preview render!
      await page.locator('[data-testid="execution-step-toggle-sub-alpha"]').click();
      await page.waitForSelector('[data-testid="subagent-panel-sub-alpha"]', { visible: true, timeout: 5_000 });
      const subPanelText = await page.$eval(
        '[data-testid="subagent-panel-sub-alpha"]',
        (el) => el.textContent ?? "",
      );
      expect(subPanelText).toContain("检查认证中间件并确认是否存在竞态条件");
      expect(subPanelText).toContain("认证校验链路无竞态");
      expect(
        await page.evaluate(() => Boolean(document.querySelector('[data-testid="subagent-children-sub-alpha"]'))),
      ).toBe(true);

      // --- Part B: Verify /ask Cross-Model Oracle flow + Adoption ---
      const leadModelBefore = await page.$eval('[data-testid="composer-model-btn"]', (el) => el.textContent ?? "");
      expect(leadModelBefore).toContain("codex/gpt");

      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "/ask 锁设计是否需要额外持久化？");

      // Inline Oracle Model chip appears and defaults to heterogeneous AGY model!
      await page.waitForSelector('[data-testid="composer-oracle-model-btn"]');
      const oracleChipText = await page.$eval('[data-testid="composer-oracle-model-btn"]', (el) => el.textContent ?? "");
      expect(oracleChipText).toContain("agy/gemini-4-hydrogen");

      // Switch oracle model independently -> lead Composer model must stay unchanged!
      await page.click('[data-testid="composer-oracle-model-btn"]');
      await page.waitForSelector('[data-testid="composer-oracle-model-popover"]');
      await page.click('[data-testid="composer-oracle-model-option-agy::gemini-4-flash"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="composer-oracle-model-btn"]')?.textContent ?? "").includes("gemini-4-flash"),
        { timeout: 5000 },
      );
      const leadModelAfterOracleSwitch = await page.$eval(
        '[data-testid="composer-model-btn"]',
        (el) => el.textContent ?? "",
      );
      expect(leadModelAfterOracleSwitch).toContain("codex/gpt");

      // Submit /ask consultation
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForSelector('[data-testid^="msg-consultation-"]', { timeout: 10_000 });

      const cardText = await page.$eval('[data-testid^="msg-consultation-"]', (el) => el.textContent ?? "");
      expect(cardText).toContain("跨模型会诊");
      expect(cardText).toContain("agy/gemini-4-flash");
      expect(cardText).toContain("锁设计是否需要额外持久化？");
      expect(cardText).toContain("补充并发锁边界测试");
      expect(cardText).toContain("采纳选中项并交给主程执行 (2)");

      // Click one-click Adopt button -> dispatches to LEAD model (codex/gpt-5.3-codex), NOT oracle model!
      await page.click('[data-testid^="consultation-adopt-btn-"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("主程已按采纳的会诊建议完成修改并验证通过"),
        { timeout: 10_000 },
      );

      expect(dispatchedCalls).toHaveLength(2);
      expect(dispatchedCalls[0]!.harness).toBe("agy");
      expect(dispatchedCalls[0]!.model).toBe("gemini-4-flash");
      expect(dispatchedCalls[0]!.policy).toBe("active_review");
      expect(dispatchedCalls[1]!.harness).toBe("codex");
      expect(dispatchedCalls[1]!.model).toBe("gpt");
      expect(dispatchedCalls[1]!.policy).toBe("write");
      expect(dispatchedCalls[1]!.prompt).toContain("补充并发锁边界测试");

      // --- Part C: Verify narrow mobile viewport (390x844) layout safety (zero horizontal overflow) ---
      await page.setViewport({ width: 390, height: 844 });
      await page.waitForSelector('[data-testid="message-feed"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid^="msg-consultation-"]', { timeout: 10_000 });
      // Switching to MobileShell at 390px mounts a fresh MessageFeed; expand execution steps if collapsed
      const hasSubGroup = await page.$(
        '[data-testid="execution-subagent-group-subagent-group-sub-alpha"]',
      );
      if (!hasSubGroup) {
        await page.waitForSelector('[data-testid="message-execution-steps-trigger"]', { timeout: 10_000 });
        await page.click('[data-testid="message-execution-steps-trigger"]');
        await page.waitForSelector('[data-testid="execution-subagent-group-subagent-group-sub-alpha"]', {
          timeout: 10_000,
        });
      }
      const narrowMetrics = await page.evaluate(() => {
        const card = document.querySelector('[data-testid^="msg-consultation-"]');
        const subGroup = document.querySelector('[data-testid="execution-subagent-group-subagent-group-sub-alpha"]');
        const feed = document.querySelector('[data-testid="message-feed"]');
        return {
          cardOverflow: card ? card.scrollWidth > card.clientWidth + 1 : true,
          subGroupOverflow: subGroup ? subGroup.scrollWidth > subGroup.clientWidth + 1 : true,
          feedOverflow: feed ? feed.scrollWidth > feed.clientWidth + 1 : true,
        };
      });
      expect(narrowMetrics.cardOverflow).toBe(false);
      expect(narrowMetrics.subGroupOverflow).toBe(false);
      expect(narrowMetrics.feedOverflow).toBe(false);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
