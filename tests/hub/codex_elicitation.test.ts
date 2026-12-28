import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  createTask,
  createTaskWorktree,
  getTask,
  initProject,
  listTasks,
} from "../../src/core/engine.ts";
import { ElicitationBroker, parseElicitationSchema } from "../../src/hub/elicitation_broker.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(): string {
  const dir = makeTempDir("mgs-codex-elicit-repo-");
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  Bun.spawnSync(["git", "add", "."], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: dir });
  return dir;
}

function makeCodexHarness(binPath: string): HarnessInfo {
  return {
    id: "codex",
    label: "Codex",
    subscription: "ChatGPT Plus",
    billingMode: "subscription",
    installed: true,
    executable: binPath,
    defaultModel: "gpt-5.4",
    detectedAt: Date.now(),
    models: [
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        tier: "balanced",
        source: "detected",
        supportedEfforts: ["medium", "high"],
        defaultEffort: "medium",
      },
    ],
  };
}

function writeMockCodexBinary(binPath: string, traceFilePath: string): void {
  const script = `#!${process.execPath}
import * as fs from "node:fs";

const traceFile = ${JSON.stringify(traceFilePath)};
const mode = process.env.MOCK_CODEX_MODE || "user_input";

function record(entry: Record<string, unknown>) {
  fs.appendFileSync(traceFile, JSON.stringify(entry) + "\\n", "utf8");
}

const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let nextReqId = 500;
const pendingClient = new Map<number, (res: unknown) => void>();

function askClient(method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = nextReqId++;
  return new Promise((resolve) => {
    pendingClient.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function handleMessage(msg: Record<string, unknown>) {
  if (msg.id !== undefined && !msg.method) {
    const fn = pendingClient.get(Number(msg.id));
    if (fn) {
      pendingClient.delete(Number(msg.id));
      fn(msg.result);
    }
    return;
  }

  const method = String(msg.method || "");
  const params = (msg.params || {}) as Record<string, unknown>;

  if (method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex/0.178.0" } });
    return;
  }
  if (method === "initialized") return;

  if (method === "thread/start" || method === "thread/resume") {
    record({ event: method, approvalPolicy: params.approvalPolicy, dynamicTools: params.dynamicTools });
    if (mode === "legacy_approval" && typeof params.approvalPolicy !== "string") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32602, message: "invalid params: unknown variant granular for approvalPolicy" },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { thread: { id: typeof params.threadId === "string" ? params.threadId : "codex-thread-1" } },
    });
    return;
  }

  if (method === "turn/start") {
    const tid = String(params.threadId || "codex-thread-1");
    const turnId = "turn-1";
    const inputArr = Array.isArray(params.input) ? (params.input as Array<Record<string, unknown>>) : [];
    const promptText = typeof inputArr[0]?.text === "string" ? inputArr[0].text : "";
    record({ event: "turn/start", approvalPolicy: params.approvalPolicy, promptText });
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });

    if (mode === "delegate") {
      const request = { threadId: tid, turnId, tool: "mangosteen_delegate", callId: "delegate-1", arguments: { kind: "research" } };
      const unknownTool = await askClient("item/tool/call", { ...request, tool: "unknown_tool" });
      const forged = await askClient("item/tool/call", { ...request, turnId: "wrong-turn" });
      const ok = await askClient("item/tool/call", request);
      const duplicate = await askClient("item/tool/call", request);
      record({ event: "delegation", unknownTool, forged, ok, duplicate });
    }
    if (mode === "user_input") {
      const answer = await askClient("item/tool/requestUserInput", {
        threadId: tid,
        turnId,
        itemId: "req-ui-1",
        isBlocking: true,
        autoResolutionMs: null,
        questions: [
          {
            id: "placement",
            header: "归档入口",
            question: "归档按钮放哪里？",
            isOther: true,
            isSecret: false,
            options: [
              { label: "(Recommended) 顶部按钮旁", description: "不占额外纵向高度" },
              { label: "底部工具栏", description: "和设置并排" },
            ],
          },
          {
            id: "api_token",
            header: "API Token",
            question: "请输入部署 Token",
            isOther: false,
            isSecret: true,
            options: null,
          },
        ],
      });
      record({ event: "user_input_answer", answer });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          item: { type: "agentMessage", id: "msg-final", text: "USER_INPUT_DONE" },
        },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      return;
    }

    if (mode === "server_resolved") {
      const reqId = nextReqId++;
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: "item/tool/requestUserInput",
        params: {
          threadId: tid,
          turnId,
          itemId: "req-auto-resolve",
          isBlocking: true,
          autoResolutionMs: 100,
          questions: [
            { id: "q1", header: "确认", question: "是否自动继续？", isOther: false, isSecret: false, options: [{ label: "是", description: "" }] },
          ],
        },
      });
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "serverRequest/resolved",
          params: { threadId: tid, requestId: reqId },
        });
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: { item: { type: "agentMessage", id: "msg-auto", text: "AUTO_RESOLVED_OK" } },
        });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      }, 250);
      return;
    }

    if (mode === "mcp_elicitation") {
      const formRes = await askClient("mcpServer/elicitation/request", {
        threadId: tid,
        turnId,
        serverName: "cloudflare",
        environmentId: null,
        mode: "form",
        _meta: null,
        message: "选择 Cloudflare 环境",
        requestedSchema: {
          type: "object",
          properties: {
            env: {
              type: "string",
              title: "目标环境",
              enum: ["staging", "prod"],
              enumNames: ["(Recommended) 预发环境", "生产环境"],
            },
          },
          required: ["env"],
        },
      });
      const urlRes = await askClient("mcpServer/elicitation/request", {
        threadId: tid,
        turnId,
        serverName: "cloudflare",
        environmentId: null,
        mode: "url",
        _meta: null,
        message: "请在浏览器中完成 Cloudflare OAuth 授权",
        url: "https://dash.cloudflare.com/oauth/authorize?client=mgs",
        elicitationId: "mcp-url-1",
      });
      record({ event: "mcp_results", formRes, urlRes });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { item: { type: "agentMessage", id: "msg-mcp", text: "MCP_ELICIT_OK" } },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      return;
    }

    if (mode === "async_questions") {
      if (promptText.includes("我的选择是") || promptText.includes("选择：")) {
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: { item: { type: "agentMessage", id: "msg-done", text: "ASYNC_FOLLOWUP_OK" } },
        });
      } else {
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "call-async-q",
              text: "Which language?\\n- (Recommended) Go\\n- Rust",
              phase: "final_answer",
              delivery: "async",
              questions: [
                { title: "Which language?", options: ["(Recommended) Go", "Rust"] },
                { title: "Which database?", options: ["SQLite", "Postgres"] },
              ],
            },
          },
        });
        // Reproduce real Codex 0.178 trailing empty agentMessage right before turn/completed.
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            item: { type: "agentMessage", id: "call-async-trailing-empty", text: "", questions: null },
          },
        });
      }
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      return;
    }

    if (mode === "async_questions_superseded") {
      // Earlier assistant message asks a question, then a later substantive assistant message resolves without questions.
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            id: "call-early-q",
            text: "Should I edit file A?",
            questions: [{ title: "Edit file A?", options: ["Yes", "No"] }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            id: "call-final-no-q",
            text: "Never mind, I verified file A and completed the update directly.",
            questions: null,
          },
        },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      return;
    }

    if (mode === "async_questions_oversized") {
      const manyQuestions = Array.from({ length: 30 }, (_, qi) => ({
        title: "Q" + (qi + 1) + (qi === 0 ? " " + "x".repeat(5000) + "\\u0000" : " 确认项"),
        options: Array.from({ length: 80 }, (_, oi) =>
          qi === 0 && oi === 0 ? "Opt-1-" + "y".repeat(3000) : "Opt-" + (oi + 1),
        ),
      }));
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            id: "call-oversized-q",
            text: "OVERSIZED_REPLY_OK",
            delivery: "async",
            questions: manyQuestions,
          },
        },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      return;
    }

    if (mode === "mcp_empty_confirmation") {
      const confirmRes = await askClient("mcpServer/elicitation/request", {
        threadId: tid,
        turnId,
        serverName: "cleanup-mcp",
        environmentId: null,
        mode: "form",
        _meta: null,
        message: "Delete 3 cached files before continuing?",
        requestedSchema: {
          type: "object",
          properties: {},
        },
      });
      record({ event: "mcp_empty_confirm_res", confirmRes });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { item: { type: "agentMessage", id: "msg-empty-ok", text: "EMPTY_CONFIRM_OK" } },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
      return;
    }

    // legacy_approval fallback test
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "msg-legacy", text: "LEGACY_APPROVAL_OK" } },
    });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: turnId, status: "completed" } } });
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line) continue;
    void handleMessage(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
`;
  fs.writeFileSync(binPath, script, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
}

function readTraceRecords(traceFilePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(traceFilePath)) return [];
  return fs
    .readFileSync(traceFilePath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForIdle(executor: HubExecutor, root: string, taskId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!executor.isTaskBusy(root, taskId)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for task ${taskId} to become idle`);
}

afterEach(() => {
  delete process.env.MOCK_CODEX_MODE;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Codex App-Server interactive questions and elicitations", () => {
  test("handles item/tool/requestUserInput with header, description, secret redaction, and serverRequest/resolved", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-codex-ui-");
    const mockBin = path.join(binDir, "mock-codex");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockCodexBinary(mockBin, traceFile);

    await initProject(repo, {
      name: "CodexUserInputRepo",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const executor = new HubExecutor({ initialHarnesses: [makeCodexHarness(mockBin)] });
    try {
      // 1. Blocking item/tool/requestUserInput with header, description, and secret field.
      const task1 = await createTask(repo, { title: "Codex requestUserInput" });
      await createTaskWorktree(repo, task1.id);
      process.env.MOCK_CODEX_MODE = "user_input";
      await executor.dispatchTaskTurn(repo, task1.id, {
        text: "ask me",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });

      const deadline = Date.now() + 8_000;
      let item = executor.listPendingElicitations(repo)[0];
      while (!item && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
        item = executor.listPendingElicitations(repo)[0];
      }
      expect(item).toBeDefined();
      expect(item!.source).toBe("codex_user_input");
      expect(item!.fields).toHaveLength(2);
      expect(item!.fields[0]!.header).toBe("归档入口");
      expect(item!.fields[0]!.options?.[0]).toEqual({
        value: "(Recommended) 顶部按钮旁",
        label: "顶部按钮旁",
        description: "不占额外纵向高度",
        recommended: true,
      });
      expect(item!.fields[1]!.secret).toBe(true);
      expect(item!.fields[1]!.kind).toBe("text");

      executor.resolveElicitation(item!.runId, item!.elicitationId, {
        action: "accept",
        content: {
          placement: "(Recommended) 顶部按钮旁",
          api_token: "super-secret-value-999",
        },
      });
      await waitForIdle(executor, repo, task1.id);

      const state1 = getTask(repo, task1.id).state;
      expect(state1.runs[0]?.status).toBe("succeeded");
      const recs = readTraceRecords(traceFile);
      const ansRec = recs.find((r) => r.event === "user_input_answer");
      expect(ansRec?.answer).toEqual({
        answers: {
          placement: { answers: ["(Recommended) 顶部按钮旁"] },
          api_token: { answers: ["super-secret-value-999"] },
        },
      });

      // Secret answer MUST be redacted in persisted trace output!
      const trace = executor.readRunTrace(repo, task1.id, state1.runs[0]!.id);
      const qEnd = trace.events.find((e) => e.type === "tool.end" && e.callId === "req-ui-1");
      expect(qEnd?.type).toBe("tool.end");
      if (qEnd?.type === "tool.end") {
        expect(qEnd.output).toContain("••••••");
        expect(qEnd.output).not.toContain("super-secret-value-999");
      }

      // 2. serverRequest/resolved cancels pending elicitation cleanly without stalling.
      const task2 = await createTask(repo, { title: "Codex serverRequest/resolved" });
      await createTaskWorktree(repo, task2.id);
      process.env.MOCK_CODEX_MODE = "server_resolved";
      const resolvedEvents: Array<Record<string, unknown>> = [];
      const unsub = executor.subscribe((ev) => {
        if (ev.type === "elicitation.resolved") resolvedEvents.push(ev);
      });
      await executor.dispatchTaskTurn(repo, task2.id, {
        text: "auto resolve",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });
      await waitForIdle(executor, repo, task2.id);
      unsub();

      expect(executor.listPendingElicitations(repo)).toHaveLength(0);
      expect(resolvedEvents.some((e) => e.source === "server_resolved")).toBe(true);
      expect(getTask(repo, task2.id).state.messages.find((m) => m.role === "assistant")?.text).toContain("AUTO_RESOLVED_OK");
    } finally {
      await executor.shutdownAll();
    }
  }, 20_000);

  test("handles mcpServer/elicitation/request (form enumNames + url), legacy approval fallback, and async agentMessage.questions", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-codex-mcp-");
    const mockBin = path.join(binDir, "mock-codex");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockCodexBinary(mockBin, traceFile);

    await initProject(repo, {
      name: "CodexMcpAsyncRepo",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const executor = new HubExecutor({ initialHarnesses: [makeCodexHarness(mockBin)] });
    try {
      // 1. MCP form (with enumNames + Recommended) followed by MCP URL OAuth elicitation.
      const task1 = await createTask(repo, { title: "Codex MCP elicit" });
      await createTaskWorktree(repo, task1.id);
      process.env.MOCK_CODEX_MODE = "mcp_elicitation";
      await executor.dispatchTaskTurn(repo, task1.id, {
        text: "call mcp",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });

      const waitNextPending = async () => {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const item = executor.listPendingElicitations(repo)[0];
          if (item) return item;
          await new Promise((r) => setTimeout(r, 30));
        }
        throw new Error("Timed out waiting for pending elicitation");
      };

      const formItem = await waitNextPending();
      expect(formItem.mode).toBe("form");
      expect(formItem.source).toBe("codex_mcp_elicitation");
      expect(formItem.serverName).toBe("cloudflare");
      expect(formItem.fields[0]!.options?.[0]).toEqual({
        value: "staging",
        label: "预发环境",
        recommended: true,
      });
      executor.resolveElicitation(formItem.runId, formItem.elicitationId, {
        action: "accept",
        content: { env: "staging" },
      });

      const urlItem = await waitNextPending();
      expect(urlItem.mode).toBe("url");
      expect(urlItem.url).toBe("https://dash.cloudflare.com/oauth/authorize?client=mgs");
      expect(urlItem.fields).toEqual([]);
      executor.resolveElicitation(urlItem.runId, urlItem.elicitationId, { action: "accept" });
      await waitForIdle(executor, repo, task1.id);

      const recs1 = readTraceRecords(traceFile);
      const mcpRec = recs1.find((r) => r.event === "mcp_results");
      expect(mcpRec?.formRes).toEqual({ action: "accept", content: { env: "staging" }, _meta: null });
      expect(mcpRec?.urlRes).toEqual({ action: "accept", content: null, _meta: null });

      // 2. Older Codex rejecting granular approvalPolicy transparently retries with "never".
      const task2 = await createTask(repo, { title: "Codex legacy approval" });
      await createTaskWorktree(repo, task2.id);
      process.env.MOCK_CODEX_MODE = "legacy_approval";
      await executor.dispatchTaskTurn(repo, task2.id, {
        text: "legacy test",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });
      await waitForIdle(executor, repo, task2.id);
      expect(getTask(repo, task2.id).state.messages.find((m) => m.role === "assistant")?.text).toContain(
        "LEGACY_APPROVAL_OK",
      );

      // 3. Codex 0.178+ async agentMessage.questions persists on TaskMessage, sets needs_attention, and clears on reply.
      const task3 = await createTask(repo, { title: "Codex async questions" });
      await createTaskWorktree(repo, task3.id);
      process.env.MOCK_CODEX_MODE = "async_questions";
      await executor.dispatchTaskTurn(repo, task3.id, {
        text: "build cli",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });
      await waitForIdle(executor, repo, task3.id);

      const detailAfterAsk = getTask(repo, task3.id);
      const assistantMsg = detailAfterAsk.state.messages.at(-1);
      expect(assistantMsg?.role).toBe("assistant");
      expect(assistantMsg?.questions).toHaveLength(2);
      expect(assistantMsg?.questions?.[0]?.options?.[0]).toEqual({
        value: "(Recommended) Go",
        label: "Go",
        recommended: true,
      });
      expect(detailAfterAsk.derivedStatus).toBe("needs_attention");
      const summaryAfterAsk = listTasks(repo, { scope: "open" }).find((t) => t.id === task3.id);
      expect(summaryAfterAsk?.hasPendingQuestions).toBe(true);
      expect(summaryAfterAsk?.derivedStatus).toBe("needs_attention");

      // P1-1: Trailing system message (e.g. auto-check report) must NOT hide unanswered Codex questions.
      await appendTaskMessage(repo, task3.id, {
        role: "system",
        text: "自动检查全部通过（typecheck, test:fast）",
      });
      const detailAfterSystem = getTask(repo, task3.id);
      expect(detailAfterSystem.state.messages.at(-1)?.role).toBe("system");
      expect(detailAfterSystem.derivedStatus).toBe("needs_attention");
      const summaryAfterSystem = listTasks(repo, { scope: "open" }).find((t) => t.id === task3.id);
      expect(summaryAfterSystem?.hasPendingQuestions).toBe(true);
      expect(summaryAfterSystem?.derivedStatus).toBe("needs_attention");

      // Answering clears hasPendingQuestions and returns derivedStatus to idle.
      await executor.dispatchTaskTurn(repo, task3.id, {
        text: "以下是我对你提出的问题的选择：\n1. Which language?\n   选择：Go\n2. Which database?\n   选择：SQLite",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });
      await waitForIdle(executor, repo, task3.id);

      const detailAfterReply = getTask(repo, task3.id);
      expect(detailAfterReply.state.messages.at(-1)?.text).toContain("ASYNC_FOLLOWUP_OK");
      expect(detailAfterReply.state.messages.at(-1)?.questions).toBeUndefined();
      expect(detailAfterReply.derivedStatus).toBe("idle");
      const summaryAfterReply = listTasks(repo, { scope: "open" }).find((t) => t.id === task3.id);
      expect(summaryAfterReply?.hasPendingQuestions).toBeUndefined();

      // 4 (P2-7): Earlier Codex async question is cleared by a subsequent non-empty assistant message without questions.
      const task4 = await createTask(repo, { title: "Codex async question superseded" });
      await createTaskWorktree(repo, task4.id);
      process.env.MOCK_CODEX_MODE = "async_questions_superseded";
      await executor.dispatchTaskTurn(repo, task4.id, {
        text: "check and resolve",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });
      await waitForIdle(executor, repo, task4.id);
      const detail4 = getTask(repo, task4.id);
      expect(detail4.state.messages.at(-1)?.questions).toBeUndefined();
      expect(detail4.derivedStatus).toBe("idle");

      // 5 (P2-6): Oversized Codex async questions (>24 questions, >64 options, >4KB strings, NUL chars) normalize and persist cleanly.
      const task5 = await createTask(repo, { title: "Codex oversized async questions" });
      await createTaskWorktree(repo, task5.id);
      process.env.MOCK_CODEX_MODE = "async_questions_oversized";
      await executor.dispatchTaskTurn(repo, task5.id, {
        text: "ask many questions",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });
      await waitForIdle(executor, repo, task5.id);
      const detail5 = getTask(repo, task5.id);
      expect(detail5.state.runs[0]?.status).toBe("succeeded");
      const msg5 = detail5.state.messages.at(-1);
      expect(msg5?.text).toContain("OVERSIZED_REPLY_OK");
      expect(msg5?.questions).toHaveLength(24);
      expect(msg5?.questions?.[0]?.options).toHaveLength(64);
      expect(detail5.derivedStatus).toBe("needs_attention");

      // 6 (P2-5): Empty MCP confirmation form (`properties: {}`) stays pending and resolves cleanly.
      const task6 = await createTask(repo, { title: "Codex empty MCP confirmation" });
      await createTaskWorktree(repo, task6.id);
      process.env.MOCK_CODEX_MODE = "mcp_empty_confirmation";
      await executor.dispatchTaskTurn(repo, task6.id, {
        text: "confirm cleanup",
        runnerOverride: { harness: "codex", model: "gpt-5.4" },
      });
      const emptyConfirmItem = await waitNextPending();
      expect(emptyConfirmItem.mode).toBe("form");
      expect(emptyConfirmItem.fields).toEqual([]);
      expect(emptyConfirmItem.message).toBe("Delete 3 cached files before continuing?");
      executor.resolveElicitation(emptyConfirmItem.runId, emptyConfirmItem.elicitationId, {
        action: "accept",
        content: {},
      });
      await waitForIdle(executor, repo, task6.id);
      const recs6 = readTraceRecords(traceFile);
      expect(recs6.find((r) => r.event === "mcp_empty_confirm_res")?.confirmRes).toEqual({
        action: "accept",
        content: {},
        _meta: null,
      });
      expect(getTask(repo, task6.id).state.messages.at(-1)?.text).toContain("EMPTY_CONFIRM_OK");
    } finally {
      await executor.shutdownAll();
    }
  }, 25_000);

  test("enforces native schema constraints and required select separation in ElicitationBroker (P2-4 & P2-5)", async () => {
    const schema = {
      type: "object",
      required: ["env", "note", "tags"],
      properties: {
        env: { type: "string", title: "环境", enum: ["dev", "prod"] },
        env_custom: { type: "string", title: "环境备注" },
        note: { type: "string", title: "说明", minLength: 3, maxLength: 10 },
        tags: {
          type: "array",
          title: "标签",
          minItems: 2,
          maxItems: 3,
          items: { type: "string", enum: ["a", "b", "c", "d"] },
        },
      },
    };
    const parsed = parseElicitationSchema(schema);
    // Required select `env` must NOT absorb optional `env_custom` as replacement!
    expect(parsed.map((f) => f.key)).toEqual(["env", "env_custom", "note", "tags"]);
    expect(parsed[0]!.customFieldKey).toBeUndefined();
    expect(parsed[2]!.minLength).toBe(3);
    expect(parsed[2]!.maxLength).toBe(10);
    expect(parsed[3]!.minItems).toBe(2);
    expect(parsed[3]!.maxItems).toBe(3);

    const brokerRoot = makeTempDir("mgs-broker-test-");
    const broker = new ElicitationBroker();
    broker.registerRun({ runId: "run-v1", root: brokerRoot, taskId: "task-000001", action: "turn", harness: "codex" });
    const reqPromise = broker.request("run-v1", {
      mode: "form",
      message: "填写部署参数",
      requestedSchema: schema,
    });
    const pending = broker.listPending({ runId: "run-v1" })[0]!;
    expect(pending).toBeDefined();

    // Missing required `env` despite `env_custom` -> rejected & stays pending.
    expect(() =>
      broker.resolve({
        runId: "run-v1",
        elicitationId: pending.elicitationId,
        response: { action: "accept", content: { env_custom: "staging", note: "hello", tags: ["a", "b"] } },
      }),
    ).toThrow();
    expect(broker.listPending({ runId: "run-v1" })).toHaveLength(1);

    // Violating minLength / maxLength / minItems / maxItems -> rejected & stays pending.
    expect(() =>
      broker.resolve({
        runId: "run-v1",
        elicitationId: pending.elicitationId,
        response: { action: "accept", content: { env: "dev", note: "ab", tags: ["a", "b"] } },
      }),
    ).toThrow();
    expect(() =>
      broker.resolve({
        runId: "run-v1",
        elicitationId: pending.elicitationId,
        response: { action: "accept", content: { env: "dev", note: "12345678901", tags: ["a", "b"] } },
      }),
    ).toThrow();
    expect(() =>
      broker.resolve({
        runId: "run-v1",
        elicitationId: pending.elicitationId,
        response: { action: "accept", content: { env: "dev", note: "valid", tags: ["a"] } },
      }),
    ).toThrow();
    expect(() =>
      broker.resolve({
        runId: "run-v1",
        elicitationId: pending.elicitationId,
        response: { action: "accept", content: { env: "dev", note: "valid", tags: ["a", "b", "c", "d"] } },
      }),
    ).toThrow();
    expect(broker.listPending({ runId: "run-v1" })).toHaveLength(1);

    // Valid response resolves cleanly.
    broker.resolve({
      runId: "run-v1",
      elicitationId: pending.elicitationId,
      response: { action: "accept", content: { env: "dev", env_custom: "staging", note: "valid", tags: ["a", "b"] } },
    });
    expect(await reqPromise).toEqual({
      action: "accept",
      content: { env: "dev", env_custom: "staging", note: "valid", tags: ["a", "b"] },
    });

    // Malformed non-empty schema with no supported fields still cancels.
    const badRes = await broker.request("run-v1", {
      mode: "form",
      message: "Bad nested object",
      requestedSchema: { type: "object", properties: { nested: { type: "object" } } },
    });
    expect(badRes).toEqual({ action: "cancel" });

    // Valid empty confirmation schema with message stays pending.
    const emptyPromise = broker.request("run-v1", {
      mode: "form",
      message: "Confirm action?",
      requestedSchema: { type: "object", properties: {} },
    });
    const emptyPending = broker.listPending({ runId: "run-v1" })[0]!;
    expect(emptyPending.fields).toEqual([]);
    broker.resolve({
      runId: "run-v1",
      elicitationId: emptyPending.elicitationId,
      response: { action: "accept", content: {} },
    });
    expect(await emptyPromise).toEqual({ action: "accept", content: {} });
  });
});

test("Codex advertises a single scoped tool only on an authorized thread and checks the turn ID", async () => {
  const repo = makeTempGitRepo();
  const dir = makeTempDir("mgs-delegate-");
  const bin = path.join(dir, "mock-codex");
  const trace = path.join(dir, "trace");
  writeMockCodexBinary(bin, trace);
  await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
  const { id } = await createTask(repo, { title: "test delegation" });
  const harness = makeCodexHarness(bin);
  harness.models.push({ ...harness.models[0]!, id: "reader" });
  let calls = 0;
  const executor = new HubExecutor({ initialHarnesses: [harness], delegationBackend: {
    verifiedTargets: [{ harness: "codex", model: "reader" }],
    runTextOnly: async () => { calls++; return { summary: "scoped answer" }; },
  } });
  try {
    process.env.MOCK_CODEX_MODE = "delegate";
    const runnerOverride = { harness: "codex", model: "gpt-5.4" } as const;
    await executor.dispatchTaskTurn(repo, id, { text: "start", runnerOverride,
      delegation: { kind: "research", objective: "explain", files: ["index.ts"] } });
    await waitForIdle(executor, repo, id);
    await executor.dispatchTaskTurn(repo, id, { text: "ordinary", runnerOverride });
    await waitForIdle(executor, repo, id);
    const rows = readTraceRecords(trace);
    const starts = rows.filter(r => r.event === "thread/start");
    expect(starts[0]?.dynamicTools).toMatchObject([{ name: "mangosteen_delegate" }]);
    expect(starts[1]?.dynamicTools).toBeUndefined();
    const replies = rows.filter(r => r.event === "delegation");
    expect(replies[0]).toMatchObject({ unknownTool: { success: false }, forged: { success: false }, ok: { success: true }, duplicate: { success: false } });
    expect(replies[1]).toMatchObject({ unknownTool: { success: false }, ok: { success: false } });
    expect(calls).toBe(1);
  } finally {
    delete process.env.MOCK_CODEX_MODE;
    await executor.shutdownAll();
  }
}, 25000);
