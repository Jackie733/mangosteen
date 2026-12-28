import { mockCodexHarness } from "../mock_harness.ts";
import { describe, expect } from "bun:test";
import { appendTaskMessage, initProject, listTasks } from "../../src/core/engine.ts";
import type { ElicitationField, ElicitationResponsePayload } from "../../src/core/types.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen v7 Browser E2E — Unified Stepped Elicitation & Codex Async Questions", () => {
  runTest(
    "supports multi-question stepped tabs, auto-advance, multi-select, custom input, accept-all-recommended, secret/url modes, focus from ExecutionSteps, and Codex async reload persistence",
    async () => {
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot, {
        name: "ElicitationE2ERepo",
        automation: { autoCheck: false, autoHeal: false },
        checks: { commands: [] },
      });

      const recordedResponses: Array<{ scenario: string; response?: ElicitationResponsePayload; prompt?: string }> = [];

      const mockDriver: HarnessRunDriver = {
        id: "mock",
        canHandle: () => true,
        resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
        capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
        attach: (_child, options) => {
          const done = (async () => {
            const scenarioTokens = [
              "SCENARIO_STEPPED",
              "SCENARIO_RECOMMENDED",
              "SCENARIO_SECRET_URL",
              "SCENARIO_MULTI_PAGER",
              "SCENARIO_CONSTRAINTS_EMPTY",
              "SCENARIO_CODEX_ASYNC",
              "以下是我对你提出的问题的选择",
            ] as const;
            let activeScenario: (typeof scenarioTokens)[number] | null = null;
            let bestIdx = -1;
            for (const token of scenarioTokens) {
              const idx = options.prompt.lastIndexOf(token);
              if (idx > bestIdx) {
                bestIdx = idx;
                activeScenario = token;
              }
            }

            if (activeScenario === "SCENARIO_STEPPED") {
              options.onTraceEvent({
                type: "tool.start",
                turnIndex: 1,
                callId: "step-ask-1",
                toolName: "Run ask_question",
                category: "other",
                summary: "Run ask_question",
                inputText: JSON.stringify({
                  questions: [
                    {
                      is_multi_select: false,
                      question: "归档按钮希望放在哪里？",
                      options: ["(Recommended) 顶部按钮旁", "底部工具栏"],
                    },
                    {
                      is_multi_select: true,
                      question: "顺便附带哪些优化？",
                      options: ["(Recommended) 隐藏空项目", "显示返回活跃按钮"],
                    },
                  ],
                }),
              });
              const fields: ElicitationField[] = [
                {
                  key: "q_1",
                  kind: "single_select",
                  header: "归档位置",
                  title: "归档按钮希望放在哪里？",
                  required: true,
                  options: [
                    { value: "(Recommended) 顶部按钮旁", label: "顶部按钮旁", description: "紧凑不占高度", recommended: true },
                    { value: "底部工具栏", label: "底部工具栏", description: "与设置并排" },
                  ],
                  customFieldKey: "q_1_custom",
                },
                {
                  key: "q_2",
                  kind: "multi_select",
                  header: "附加优化",
                  title: "顺便附带哪些优化？",
                  required: true,
                  options: [
                    { value: "(Recommended) 隐藏空项目", label: "隐藏空项目", recommended: true },
                    { value: "显示返回活跃按钮", label: "显示返回活跃按钮" },
                  ],
                  customFieldKey: "q_2_custom",
                },
              ];
              const res = await options.onElicitationRequest?.({
                toolCallId: "step-ask-1",
                mode: "form",
                source: "acp_tool_question",
                message: "模型有 2 个问题需要你确认",
                fields,
              });
              recordedResponses.push({ scenario: "stepped", response: res });
              options.onTraceEvent({
                type: "tool.end",
                turnIndex: 1,
                callId: "step-ask-1",
                toolName: "Run ask_question",
                category: "other",
                summary: "Run ask_question",
                output: "1. 归档位置：底部工具栏\n2. 附加优化：隐藏空项目、保留搜索",
                durationMs: 200,
              });
              options.onReplyText("STEPPED_DONE");
              return { exitCode: 0 };
            }

            if (activeScenario === "SCENARIO_RECOMMENDED") {
              const fields: ElicitationField[] = [
                {
                  key: "q_1",
                  kind: "single_select",
                  header: "入口",
                  title: "选择入口位置",
                  required: true,
                  options: [
                    { value: "(Recommended) 顶部", label: "顶部", recommended: true },
                    { value: "底部", label: "底部" },
                  ],
                },
                {
                  key: "q_2",
                  kind: "single_select",
                  header: "空项目",
                  title: "空项目如何显示？",
                  required: true,
                  options: [
                    { value: "(Recommended) 隐藏", label: "隐藏", recommended: true },
                    { value: "置灰", label: "置灰" },
                  ],
                },
              ];
              const res = await options.onElicitationRequest?.({
                mode: "form",
                source: "acp_tool_question",
                message: "确认两个推荐项",
                fields,
              });
              recordedResponses.push({ scenario: "recommended", response: res });
              options.onReplyText("RECOMMENDED_DONE");
              return { exitCode: 0 };
            }

            if (activeScenario === "SCENARIO_SECRET_URL") {
              const secretRes = await options.onElicitationRequest?.({
                mode: "form",
                source: "codex_user_input",
                message: "请输入部署凭证",
                fields: [{ key: "token", kind: "text", title: "部署 Token", required: true, secret: true }],
              });
              recordedResponses.push({ scenario: "secret", response: secretRes });

              const urlRes = await options.onElicitationRequest?.({
                mode: "url",
                source: "codex_mcp_elicitation",
                serverName: "cloudflare",
                url: "https://dash.cloudflare.com/oauth/authorize",
                message: "请在浏览器中完成 Cloudflare 授权",
              });
              recordedResponses.push({ scenario: "url", response: urlRes });
              options.onReplyText("SECRET_URL_DONE");
              return { exitCode: 0 };
            }

            if (activeScenario === "SCENARIO_MULTI_PAGER") {
              // Two simultaneous pending elicitations linked to two running execution steps (P2-9, P2-10, P2-11).
              options.onTraceEvent({
                type: "tool.start",
                turnIndex: 1,
                callId: "step-multi-1",
                toolName: "Run ask_question",
                category: "other",
                summary: "Run ask_question",
                inputText: JSON.stringify({
                  questions: [{ is_multi_select: false, question: "第一条卡片的问题？", options: ["选项一"] }],
                }),
              });
              options.onTraceEvent({
                type: "tool.start",
                turnIndex: 1,
                callId: "step-multi-2",
                toolName: "Run ask_question",
                category: "other",
                summary: "Run ask_question",
                inputText: JSON.stringify({
                  questions: [{ is_multi_select: false, question: "第二条卡片的问题？", options: ["选项二"] }],
                }),
              });
              const [res1, res2] = await Promise.all([
                options.onElicitationRequest?.({
                  toolCallId: "step-multi-1",
                  mode: "form",
                  source: "codex_mcp_elicitation",
                  serverName: "postgres-mcp",
                  message: "服务器说明：请先填写连接名与端口再继续迁移。",
                  fields: [
                    { key: "conn", kind: "text", header: "连接名", title: "连接名称", required: true },
                    { key: "port", kind: "number", header: "端口", title: "服务端口", required: true, integer: true, defaultValue: 5432 },
                  ],
                }),
                options.onElicitationRequest?.({
                  toolCallId: "step-multi-2",
                  mode: "form",
                  source: "acp_tool_question",
                  message: "第二条卡片：请输入部署备注",
                  fields: [{ key: "memo", kind: "text", title: "部署备注", required: true }],
                }),
              ]);
              recordedResponses.push({ scenario: "multi_1", response: res1 });
              recordedResponses.push({ scenario: "multi_2", response: res2 });
              options.onTraceEvent({
                type: "tool.end",
                turnIndex: 1,
                callId: "step-multi-1",
                toolName: "Run ask_question",
                category: "other",
                summary: "Run ask_question",
                output: "done",
                durationMs: 100,
              });
              options.onTraceEvent({
                type: "tool.end",
                turnIndex: 1,
                callId: "step-multi-2",
                toolName: "Run ask_question",
                category: "other",
                summary: "Run ask_question",
                output: "done",
                durationMs: 100,
              });
              options.onReplyText("MULTI_PAGER_DONE");
              return { exitCode: 0 };
            }

            if (activeScenario === "SCENARIO_CONSTRAINTS_EMPTY") {
              // Native schema with minLength/maxLength & minItems/maxItems (P2-4), followed by empty MCP confirmation form (P2-5).
              const constrainedRes = await options.onElicitationRequest?.({
                mode: "form",
                source: "codex_mcp_elicitation",
                serverName: "validator-mcp",
                message: "请满足字段长度与选择数量要求",
                requestedSchema: {
                  type: "object",
                  required: ["code", "scopes"],
                  properties: {
                    code: { type: "string", title: "短码", minLength: 3, maxLength: 6 },
                    scopes: {
                      type: "array",
                      title: "权限范围",
                      minItems: 2,
                      maxItems: 2,
                      items: { type: "string", enum: ["read", "write", "admin"] },
                    },
                  },
                },
              });
              recordedResponses.push({ scenario: "constrained", response: constrainedRes });

              const emptyRes = await options.onElicitationRequest?.({
                mode: "form",
                source: "codex_mcp_elicitation",
                serverName: "cleanup-mcp",
                message: "即将清理 3 个过期缓存目录，确认继续？",
                requestedSchema: { type: "object", properties: {} },
              });
              recordedResponses.push({ scenario: "empty_confirm", response: emptyRes });
              options.onReplyText("CONSTRAINTS_EMPTY_DONE");
              return { exitCode: 0 };
            }

            if (activeScenario === "SCENARIO_CODEX_ASYNC") {
              options.onStructuredQuestions?.([
                {
                  key: "q_1",
                  kind: "single_select",
                  title: "选择后端语言？",
                  required: true,
                  options: [
                    { value: "(Recommended) Go", label: "Go", recommended: true },
                    { value: "Rust", label: "Rust" },
                  ],
                  customFieldKey: "q_1_custom",
                },
                {
                  key: "q_2",
                  kind: "single_select",
                  title: "选择存储引擎？",
                  required: true,
                  options: [
                    { value: "(Recommended) SQLite", label: "SQLite", recommended: true },
                    { value: "Postgres", label: "Postgres" },
                  ],
                  customFieldKey: "q_2_custom",
                },
              ]);
              options.onReplyText("选择后端语言？\n- Go\n- Rust\n\n选择存储引擎？\n- SQLite\n- Postgres");
              return { exitCode: 0 };
            }

            recordedResponses.push({ scenario: "async_followup", prompt: options.prompt });
            options.onReplyText("ASYNC_ANSWERED_OK");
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

        // 1. Stepped tabs + ExecutionSteps focus + single-select auto-advance + multi-select + custom input.
        await page.type('[data-testid="composer-input"]', "SCENARIO_STEPPED");
        await page.click('[data-testid="composer-send-btn"]');

        await page.waitForSelector('[data-testid="elicitation-tabs-list"]', { timeout: 10_000 });
        // Submit button must be disabled before answering required questions.
        expect(
          await page.$eval('[data-testid="elicitation-submit-btn"]', (el: Element) => (el as HTMLButtonElement).disabled),
        ).toBe(true);
        // Header labels from `field.header` render on the stepped tabs.
        const tabsText = await page.$eval(
          '[data-testid="elicitation-tabs-list"]',
          (el: Element) => el.textContent ?? "",
        );
        expect(tabsText).toContain("归档位置");
        expect(tabsText).toContain("附加优化");

        // Roving tabindex & keyboard navigation on stepped tabs: ArrowRight moves focus to tab 1, Enter activates question 2.
        await page.focus('[data-testid="elicitation-tab-0"]');
        expect(
          await page.evaluate(() => ({
            tab0: document.querySelector('[data-testid="elicitation-tab-0"]')?.getAttribute("tabindex"),
            tab1: document.querySelector('[data-testid="elicitation-tab-1"]')?.getAttribute("tabindex"),
          })),
        ).toEqual({ tab0: "0", tab1: "-1" });
        await page.keyboard.press("ArrowRight");
        expect(
          await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        ).toBe("elicitation-tab-1");
        await page.keyboard.press("Enter");
        await page.waitForSelector('[data-testid="elicitation-option-q_2-0"]', { visible: true, timeout: 5_000 });
        expect(
          await page.$eval('[data-testid="elicitation-tab-1"]', (el: Element) => el.getAttribute("aria-selected")),
        ).toBe("true");
        // Navigate back to tab 0 via keyboard so the rest of the stepped scenario continues from question 1.
        await page.keyboard.press("ArrowLeft");
        expect(
          await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        ).toBe("elicitation-tab-0");
        await page.keyboard.press("Enter");
        await page.waitForSelector('[data-testid="elicitation-option-q_1-1"]', { visible: true, timeout: 5_000 });

        // Collapse card, expand live steps, then click "去回答" in ExecutionSteps to uncollapse & focus it!
        await page.click('[data-testid="elicitation-collapse-btn"]');
        await page.waitForSelector('[data-testid="elicitation-tabs-list"]', { hidden: true });
        await page.waitForSelector('[data-testid="live-execution-steps-trigger"]', { timeout: 10_000 });
        await page.click('[data-testid="live-execution-steps-trigger"]');
        await page.waitForFunction(
          () => {
            const panel = document.querySelector('[data-testid="live-execution-steps"] [data-slot="collapsible-panel"]');
            const btn = document.querySelector('[data-testid="execution-step-focus-question-step-ask-1"]');
            if (!panel || !btn) return false;
            const panelRect = panel.getBoundingClientRect();
            const btnRect = btn.getBoundingClientRect();
            return panelRect.height > 0 && panelRect.bottom >= btnRect.bottom - 1 && panel.getAnimations().length === 0;
          },
          { timeout: 10_000 },
        );
        await page.click('[data-testid="execution-step-focus-question-step-ask-1"]');
        await page.waitForSelector('[data-testid="elicitation-tabs-list"]', { visible: true });

        // Select option on question 1 -> auto-advances to question 2!
        await page.click('[data-testid="elicitation-option-q_1-1"]');
        await page.waitForSelector('[data-testid="elicitation-option-q_2-0"]', { visible: true, timeout: 5_000 });

        // Question 2: check checkbox + fill custom input, then submit!
        await page.click('[data-testid="elicitation-option-q_2-0"]');
        await page.type('[data-testid="elicitation-custom-q_2"]', "保留搜索");
        await page.waitForFunction(
          () => !(document.querySelector('[data-testid="elicitation-submit-btn"]') as HTMLButtonElement | null)?.disabled,
          { timeout: 5_000 },
        );
        await page.click('[data-testid="elicitation-submit-btn"]');
        await page.waitForFunction(
          () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("STEPPED_DONE"),
          { timeout: 10_000 },
        );
        expect(recordedResponses.find((r) => r.scenario === "stepped")?.response).toEqual({
          action: "accept",
          content: {
            q_1: "底部工具栏",
            q_2: ["(Recommended) 隐藏空项目"],
            q_2_custom: "保留搜索",
          },
        });

        // 2. "全部按推荐" one-click accept submits all recommended options across tabs!
        await page.type('[data-testid="composer-input"]', "SCENARIO_RECOMMENDED");
        await page.click('[data-testid="composer-send-btn"]');
        await page.waitForSelector('[data-testid="elicitation-accept-recommended-btn"]', { timeout: 10_000 });
        await page.click('[data-testid="elicitation-accept-recommended-btn"]');
        await page.waitForFunction(
          () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("RECOMMENDED_DONE"),
          { timeout: 10_000 },
        );
        expect(recordedResponses.find((r) => r.scenario === "recommended")?.response).toEqual({
          action: "accept",
          content: {
            q_1: "(Recommended) 顶部",
            q_2: "(Recommended) 隐藏",
          },
        });

        // 3. Secret masked input + MCP URL OAuth elicitation card!
        await page.type('[data-testid="composer-input"]', "SCENARIO_SECRET_URL");
        await page.click('[data-testid="composer-send-btn"]');
        await page.waitForSelector('[data-testid="elicitation-input-token"]', { timeout: 10_000 });
        const inputType = await page.$eval(
          '[data-testid="elicitation-input-token"]',
          (el: Element) => (el as HTMLInputElement).type,
        );
        expect(inputType).toBe("password");
        await page.type('[data-testid="elicitation-input-token"]', "tok-123");
        await page.click('[data-testid="elicitation-submit-btn"]');

        await page.waitForSelector('[data-testid="elicitation-url-link"]', { timeout: 10_000 });
        const href = await page.$eval(
          '[data-testid="elicitation-url-link"]',
          (el: Element) => (el as HTMLAnchorElement).href,
        );
        expect(href).toBe("https://dash.cloudflare.com/oauth/authorize");
        await page.click('[data-testid="elicitation-submit-btn"]');
        await page.waitForFunction(
          () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("SECRET_URL_DONE"),
          { timeout: 10_000 },
        );
        expect(recordedResponses.find((r) => r.scenario === "secret")?.response).toEqual({
          action: "accept",
          content: { token: "tok-123" },
        });
        expect(recordedResponses.find((r) => r.scenario === "url")?.response).toEqual({ action: "accept" });

        // 4. Multi-request pager preserves drafts (P2-9), targeted "去回答" focuses the matching card (P2-10),
        //    and multi-field form renders server instructions (P2-11).
        await page.type('[data-testid="composer-input"]', "SCENARIO_MULTI_PAGER");
        await page.click('[data-testid="composer-send-btn"]');
        await page.waitForSelector('[data-testid="elicitation-input-conn"]', { timeout: 10_000 });
        await page.waitForSelector('[data-testid="live-execution-steps-trigger"]', { timeout: 10_000 });
        await page.click('[data-testid="live-execution-steps-trigger"]');
        await page.waitForFunction(
          () => {
            const panel = document.querySelector('[data-testid="live-execution-steps"] [data-slot="collapsible-panel"]');
            const btn = document.querySelector('[data-testid="execution-step-focus-question-step-multi-2"]');
            if (!panel || !btn) return false;
            const panelRect = panel.getBoundingClientRect();
            const btnRect = btn.getBoundingClientRect();
            return panelRect.height > 0 && panelRect.bottom >= btnRect.bottom - 1 && panel.getAnimations().length === 0;
          },
          { timeout: 10_000 },
        );

        // P2-11: Server instructions are rendered above the stepped tabs.
        const instructionsText = await page.$eval(
          '[data-testid="elicitation-instructions"]',
          (el: Element) => el.textContent ?? "",
        );
        expect(instructionsText).toContain("服务器说明：请先填写连接名与端口再继续迁移。");

        // Enter draft on request 1, then click "去回答" for step-multi-2 -> must switch to request 2!
        await page.type('[data-testid="elicitation-input-conn"]', "staging-db");
        await page.click('[data-testid="execution-step-focus-question-step-multi-2"]');
        await page.waitForSelector('[data-testid="elicitation-input-memo"]', { timeout: 5_000 });
        await page.type('[data-testid="elicitation-input-memo"]', "canary-note");

        // Switch back to page 1 via pager button -> draft on page 1 ("staging-db") must still be intact!
        await page.click('[aria-label="上一条提问"]');
        await page.waitForSelector('[data-testid="elicitation-input-conn"]', { timeout: 5_000 });
        const connValue = await page.$eval(
          '[data-testid="elicitation-input-conn"]',
          (el: Element) => (el as HTMLInputElement).value,
        );
        expect(connValue).toBe("staging-db");

        // Switch back to page 2 -> draft on page 2 ("canary-note") must still be intact!
        await page.click('[aria-label="下一条提问"]');
        await page.waitForSelector('[data-testid="elicitation-input-memo"]', { timeout: 5_000 });
        const memoValue = await page.$eval(
          '[data-testid="elicitation-input-memo"]',
          (el: Element) => (el as HTMLInputElement).value,
        );
        expect(memoValue).toBe("canary-note");

        // Submit page 2, then page 1 becomes active with its preserved draft ("staging-db") and submits!
        await page.click('[data-testid="elicitation-submit-btn"]');
        await page.waitForSelector('[data-testid="elicitation-input-conn"]', { timeout: 5_000 });
        expect(
          await page.$eval('[data-testid="elicitation-input-conn"]', (el: Element) => (el as HTMLInputElement).value),
        ).toBe("staging-db");
        await page.click('[data-testid="elicitation-submit-btn"]');
        await page.waitForFunction(
          () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("MULTI_PAGER_DONE"),
          { timeout: 10_000 },
        );
        expect(recordedResponses.find((r) => r.scenario === "multi_1")?.response).toEqual({
          action: "accept",
          content: { conn: "staging-db", port: 5432 },
        });
        expect(recordedResponses.find((r) => r.scenario === "multi_2")?.response).toEqual({
          action: "accept",
          content: { memo: "canary-note" },
        });

        // 5. Native schema minLength/minItems enforcement (P2-4) + empty MCP confirmation form (P2-5).
        await page.type('[data-testid="composer-input"]', "SCENARIO_CONSTRAINTS_EMPTY");
        await page.click('[data-testid="composer-send-btn"]');
        await page.waitForSelector('[data-testid="elicitation-input-code"]', { timeout: 10_000 });
        // Enter too-short code ("ab" < minLength 3) and only 1 scope (< minItems 2) -> submit stays disabled.
        await page.type('[data-testid="elicitation-input-code"]', "ab");
        await page.click('[data-testid="elicitation-tab-1"]');
        await page.waitForSelector('[data-testid="elicitation-option-scopes-0"]', { timeout: 5_000 });
        await page.click('[data-testid="elicitation-option-scopes-0"]');
        expect(
          await page.$eval('[data-testid="elicitation-submit-btn"]', (el: Element) => (el as HTMLButtonElement).disabled),
        ).toBe(true);
        // Select a 2nd scope (now 2 === minItems/maxItems), still disabled because code is too short.
        await page.click('[data-testid="elicitation-option-scopes-1"]');
        expect(
          await page.$eval('[data-testid="elicitation-submit-btn"]', (el: Element) => (el as HTMLButtonElement).disabled),
        ).toBe(true);
        // Fix code to "abc" (length 3) -> submit becomes enabled!
        await page.click('[data-testid="elicitation-tab-0"]');
        await page.waitForSelector('[data-testid="elicitation-input-code"]', { timeout: 5_000 });
        await page.type('[data-testid="elicitation-input-code"]', "c");
        await page.waitForFunction(
          () => !(document.querySelector('[data-testid="elicitation-submit-btn"]') as HTMLButtonElement | null)?.disabled,
          { timeout: 5_000 },
        );
        await page.click('[data-testid="elicitation-submit-btn"]');

        // Empty MCP confirmation form renders message + accept/decline controls.
        await page.waitForSelector('[data-testid="elicitation-empty-confirmation"]', { timeout: 10_000 });
        expect(
          await page.$eval('[data-testid="elicitation-empty-confirmation"]', (el: Element) => el.textContent ?? ""),
        ).toContain("即将清理 3 个过期缓存目录，确认继续？");
        await page.click('[data-testid="elicitation-submit-btn"]');
        await page.waitForFunction(
          () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("CONSTRAINTS_EMPTY_DONE"),
          { timeout: 10_000 },
        );
        expect(recordedResponses.find((r) => r.scenario === "constrained")?.response).toEqual({
          action: "accept",
          content: { code: "abc", scopes: ["read", "write"] },
        });
        expect(recordedResponses.find((r) => r.scenario === "empty_confirm")?.response).toEqual({
          action: "accept",
          content: {},
        });

        // 6. Codex async questions survive trailing autoCheck system message (P1-1) + full page reload!
        await page.type('[data-testid="composer-input"]', "SCENARIO_CODEX_ASYNC");
        await page.click('[data-testid="composer-send-btn"]');
        await page.waitForSelector('[data-elicitation-async="true"]', { timeout: 10_000 });

        const currentTaskId = listTasks(repoRoot, { scope: "open" })[0]!.id;
        await appendTaskMessage(repoRoot, currentTaskId, {
          role: "system",
          text: "自动检查通过：typecheck & test:fast",
        });

        await page.reload({ waitUntil: "networkidle0" });
        await page.waitForSelector('[data-elicitation-async="true"]', { timeout: 10_000 });
        await page.click('[data-elicitation-async="true"] [data-testid="elicitation-accept-recommended-btn"]');
        await page.waitForFunction(
          () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("ASYNC_ANSWERED_OK"),
          { timeout: 10_000 },
        );
        expect(await page.$('[data-elicitation-async="true"]')).toBeNull();
        const followup = recordedResponses.find((r) => r.scenario === "async_followup")?.prompt ?? "";
        expect(followup).toContain("Go");
        expect(followup).toContain("SQLite");

        expect(pageErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    90_000,
  );
});
