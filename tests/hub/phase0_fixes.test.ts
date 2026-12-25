import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTask, initProject, readTaskState } from "../../src/core/engine.ts";
import { MAX_RUN_TRACE_BYTES } from "../../src/core/types.ts";
import { driveCodexAppServerProcess } from "../../src/hub/codex_app_server.ts";
import { driveAcpProcess } from "../../src/hub/drivers/acp_driver.ts";
import { AGY_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";
import { ElicitationBroker, isElicitationHibernatable } from "../../src/hub/elicitation_broker.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { isSessionExpiredRpcError } from "../../src/hub/harness_cmd.ts";
import { RunTraceCollector } from "../../src/hub/trace_collector.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(): string {
  const dir = makeTempDir("mgs-p0-repo-");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

async function waitForIdle(executor: HubExecutor, root: string, taskId: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!executor.isTaskBusy(root, taskId)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Task ${taskId} did not settle within ${timeoutMs}ms`);
}

afterEach(() => {
  delete process.env.MANGOSTEEN_HUB_DIR;
  delete process.env.MANGOSTEEN_ELICITATION_TTL_MS;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 0: Emergency Fixes & Invariants", () => {
  test("isSessionExpiredRpcError distinguishes real session expiry from transient timeouts/network errors", () => {
    expect(isSessionExpiredRpcError(Object.assign(new Error("session/resume: session expired"), { rpcCode: -32004 }))).toBe(true);
    expect(isSessionExpiredRpcError(Object.assign(new Error("thread/resume: no rollout found"), { rpcCode: -32002 }))).toBe(true);
    expect(isSessionExpiredRpcError(Object.assign(new Error("session/resume: method not found"), { rpcCode: -32601 }))).toBe(true);
    expect(isSessionExpiredRpcError(new Error("thread/resume: thread not found"))).toBe(true);

    // Transient RPC/network/lock errors MUST NOT be swallowed as session expiry.
    expect(isSessionExpiredRpcError(new Error("agy session/resume 超时"))).toBe(false);
    expect(isSessionExpiredRpcError(new Error("thread/resume: request timed out"))).toBe(false);
    expect(isSessionExpiredRpcError(new Error("session/resume: ECONNRESET upstream proxy 503"))).toBe(false);
    expect(isSessionExpiredRpcError(new Error("session/resume: rate limit exceeded"))).toBe(false);
    expect(isSessionExpiredRpcError(new Error("thread/resume: database is locked"))).toBe(false);
  });

  test("ACP driver does NOT swallow transient session/resume timeout into fresh session/new", async () => {
    const dir = makeTempDir("mgs-p0-acp-resume-");
    const mockScript = path.join(dir, "mock-acp.ts");
    const eventsFile = path.join(dir, "events.jsonl");
    fs.writeFileSync(
      mockScript,
      `import * as fs from "node:fs";
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    fs.appendFileSync(${JSON.stringify(eventsFile)}, msg.method + "\\n");
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === "session/resume") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "upstream 503 timed out" } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "should-not-happen" } });
    }
  }
});`,
    );
    const child = spawn(process.execPath, [mockScript], { stdio: ["pipe", "pipe", "pipe"] });
    const handle = driveAcpProcess(
      child,
      {
        cwd: dir,
        prompt: "hi",
        resumedSessionId: "sess-live-1",
        permissionPolicy: "write",
        onApprovalRequest: () => true,
      },
      AGY_ACP_PROFILE,
    );
    const result = await handle.done;
    expect(result.exitCode).toBe(1);
    expect(result.handshakeFailed).toBe(true);
    const methods = fs.readFileSync(eventsFile, "utf8").trim().split("\n");
    expect(methods).toContain("session/resume");
    expect(methods).not.toContain("session/new");
  });

  test("ACP driver advertises elicitation.url and handles mode:'url' without requestedSchema or content:{}", async () => {
    const dir = makeTempDir("mgs-p0-acp-url-");
    const mockScript = path.join(dir, "mock-acp-url.ts");
    const outFile = path.join(dir, "out.json");
    fs.writeFileSync(
      mockScript,
      `import * as fs from "node:fs";
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
const log: Record<string, unknown> = {};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      log.initCaps = msg.params?.clientCapabilities;
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-url-1",
          configOptions: [{ id: "model", currentValue: "default", options: [{ value: "default", name: "Default" }] }],
        },
      });
    } else if (msg.method === "session/prompt") {
      log.promptId = msg.id;
      // Trigger URL elicitation WITHOUT toolCallId and WITHOUT requestedSchema
      send({
        jsonrpc: "2.0",
        id: 77,
        method: "elicitation/create",
        params: {
          mode: "url",
          url: "https://auth.example.com/oauth/authorize?state=xyz",
          serverName: "linear",
          message: "Authorize Linear access",
        },
      });
    } else if (msg.id === 77 && !msg.method) {
      log.elicitationResponse = msg.result;
      fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(log));
      send({ jsonrpc: "2.0", id: log.promptId, result: { stopReason: "end_turn" } });
    }
  }
});`,
    );

    const broker = new ElicitationBroker();
    broker.registerRun({ runId: "run-url-1", root: dir, taskId: "task-1", action: "turn", harness: "acp" });
    const child = spawn(process.execPath, [mockScript], { stdio: ["pipe", "pipe", "pipe"] });
    let seenUrl = "";
    const handle = driveAcpProcess(
      child,
      {
        cwd: dir,
        prompt: "connect linear",
        permissionPolicy: "write",
        onApprovalRequest: () => true,
        onElicitationRequest: async (req) => {
          seenUrl = req.url ?? "";
          const pendingPromise = broker.request("run-url-1", req);
          const pending = broker.listPendingForRun("run-url-1");
          expect(pending).toHaveLength(1);
          expect(pending[0]!.mode).toBe("url");
          broker.resolve({
            runId: "run-url-1",
            elicitationId: pending[0]!.elicitationId,
            response: { action: "accept" },
          });
          return pendingPromise;
        },
      },
      AGY_ACP_PROFILE,
    );

    const result = await handle.done;
    expect(result.errorMessage).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(seenUrl).toBe("https://auth.example.com/oauth/authorize?state=xyz");
    const log = JSON.parse(fs.readFileSync(outFile, "utf8")) as {
      initCaps: { elicitation?: { form?: unknown; url?: unknown } };
      elicitationResponse: Record<string, unknown>;
    };
    expect(log.initCaps.elicitation).toEqual({ form: {}, url: {} });
    expect(log.elicitationResponse).toEqual({ action: "accept" });
    expect("content" in log.elicitationResponse).toBe(false);
  });

  test("isElicitationHibernatable blocks url, mcp, secret fields, and empty forms", () => {
    expect(
      isElicitationHibernatable({
        mode: "form",
        source: "codex_user_input",
        fields: [{ key: "choice", kind: "text", title: "Pick", required: true }],
      }),
    ).toBe(true);

    expect(
      isElicitationHibernatable({
        mode: "url",
        source: "acp_elicitation",
        fields: [],
      }),
    ).toBe(false);

    expect(
      isElicitationHibernatable({
        mode: "form",
        source: "codex_mcp_elicitation",
        fields: [{ key: "workspace", kind: "text", title: "Workspace", required: true }],
      }),
    ).toBe(false);

    expect(
      isElicitationHibernatable({
        mode: "form",
        source: "acp_elicitation",
        fields: [{ key: "api_key", kind: "text", title: "API Key", required: true, secret: true }],
      }),
    ).toBe(false);

    expect(
      isElicitationHibernatable({
        mode: "form",
        source: "acp_elicitation",
        fields: [],
      }),
    ).toBe(false);
  });

  test("HubExecutor hibernates non-sensitive questions cleanly (persists questions + cursor) and expires secret forms without leaking", async () => {
    const hubDir = makeTempDir("mgs-p0-hub-");
    const repo = makeTempGitRepo();
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    process.env.MANGOSTEEN_ELICITATION_TTL_MS = "180";
    await initProject(repo, { name: "p0-ttl", privacyMode: "local" });

    const binDir = makeTempDir("mgs-p0-codex-bin-");
    const codexBin = path.join(binDir, "mock-codex");
    const rpcLog = path.join(binDir, "rpc.jsonl");
    fs.writeFileSync(
      codexBin,
      `#!${process.execPath}
import * as fs from "node:fs";
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
const logFile = ${JSON.stringify(rpcLog)};
let buf = "";
let activeTurnId = "";
let threadId = "thr-hib-1";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, id: msg.id, result: msg.result }) + "\\n");
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-codex" } } });
    } else if (msg.method === "thread/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
    } else if (msg.method === "turn/start") {
      activeTurnId = "turn-1";
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: activeTurnId } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: activeTurnId } } });
      const text = String(msg.params?.input?.[0]?.text ?? "");
      if (text.includes("SECRET_FORM")) {
        send({
          jsonrpc: "2.0",
          id: 901,
          method: "mcpServer/elicitation/request",
          params: {
            mode: "form",
            serverName: "vault",
            message: "Enter secret token",
            requestedSchema: {
              type: "object",
              properties: { token: { type: "string", title: "Token", writeOnly: true } },
              required: ["token"],
            },
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: 900,
          method: "item/tool/requestUserInput",
          params: {
            itemId: "item-q-1",
            questions: [{ id: "db", header: "Database", question: "Choose database?", options: [{ label: "SQLite" }, { label: "Postgres" }] }],
          },
        });
      }
    } else if (msg.method === "turn/interrupt") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: activeTurnId, status: "interrupted" } } });
    }
  }
});`,
      { mode: 0o755 },
    );

    const harnesses: HarnessInfo[] = [
      {
        id: "codex",
        label: "Codex",
        installed: true,
        executable: codexBin,
        subscription: "ChatGPT Plus",
        detectedAt: Date.now(),
        defaultModel: "gpt-5.4",
        models: [{ id: "gpt-5.4", label: "GPT-5.4", tier: "sota", source: "detected", supportedEfforts: ["medium"], defaultEffort: "medium" }],
      },
    ];

    const executor = new HubExecutor({ initialHarnesses: harnesses });
    try {
      // 1) Hibernatable user input question -> clean interrupt, persisted questions, preserved session cursor
      const task1 = await createTask(repo, { title: "Hibernate test" });
      await executor.dispatchTaskTurn(repo, task1.id, {
        text: "Ask me about database choice",
        mode: "auto",
        runnerOverride: { harness: "codex", model: "gpt-5.4", reasoningEffort: "medium" },
      });
      await waitForIdle(executor, repo, task1.id);

      const state1 = readTaskState(repo, task1.id);
      const lastMsg1 = state1.messages[state1.messages.length - 1]!;
      expect(lastMsg1.role).toBe("assistant");
      expect(lastMsg1.questions?.length).toBe(1);
      expect(lastMsg1.questions?.[0]?.title).toBe("Choose database?");
      const cursor1 = Object.values(state1.providerSessions)[0];
      expect(cursor1?.sessionId).toBe("thr-hib-1");
      expect(cursor1?.healthy).toBe(true);
      expect(state1.attentionReason ?? null).toBeNull();

      // Verify cancel RPC reply was actually flushed to Codex before turn/interrupt
      const logLines = fs.readFileSync(rpcLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const cancelReplyIdx = logLines.findIndex((e) => e.id === 900 && !e.method);
      const interruptIdx = logLines.findIndex((e) => e.method === "turn/interrupt");
      expect(cancelReplyIdx).toBeGreaterThanOrEqual(0);
      expect(interruptIdx).toBeGreaterThan(cancelReplyIdx);

      // 2) Secret MCP form -> forced TTL timeout, ZERO persisted questions
      const task2 = await createTask(repo, { title: "Secret expiry test" });
      await executor.dispatchTaskTurn(repo, task2.id, {
        text: "SECRET_FORM please",
        mode: "auto",
        runnerOverride: { harness: "codex", model: "gpt-5.4", reasoningEffort: "medium" },
      });
      await waitForIdle(executor, repo, task2.id);

      const state2 = readTaskState(repo, task2.id);
      const lastMsg2 = state2.messages[state2.messages.length - 1]!;
      expect(lastMsg2.questions).toBeUndefined();
      expect(state2.runs[0]?.status).toBe("failed");
      expect(state2.runs[0]?.failureCategory).toBe("timeout");
    } finally {
      await executor.shutdownAll();
    }
  });

  test("Codex fileChange emits tool.start and prevents false pure_read_drift, and >8MB trace keeps live onEvent flowing", async () => {
    const dir = makeTempDir("mgs-p0-trace-");
    const tracePath = path.join(dir, "run.events.jsonl");
    const liveEvents: Array<{ type: string; seq: number }> = [];
    const warnings: string[] = [];

    const collector = new RunTraceCollector({
      runId: "run-trace-1",
      action: "turn",
      traceFilePath: tracePath,
      startedAt: Date.now(),
      billingMode: "subscription",
      quotaPool: "codex",
      modelSpec: { contextWindow: 200_000, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, source: "builtin" },
      onEvent: (ev) => liveEvents.push({ type: ev.type, seq: ev.seq }),
      onWarning: (w) => warnings.push(w),
    });

    // Simulate Codex fileChange write on turn 1, followed by 16 read turns -> must NOT fire pure_read_drift
    collector.append({
      type: "tool.end",
      turnIndex: 1,
      callId: "fc-1",
      toolName: "file_change",
      category: "write",
      summary: "src/app.ts",
      filesTouched: ["src/app.ts"],
    });
    for (let i = 1; i <= 17; i++) {
      collector.append({ type: "turn.end", turnIndex: i });
    }
    expect(warnings.some((w) => w.includes("探索漂移"))).toBe(false);

    // Push past MAX_RUN_TRACE_BYTES (8MB) and verify live onEvent STILL receives new tool events
    const bigPayload = "x".repeat(256 * 1024);
    const chunksNeeded = Math.ceil(MAX_RUN_TRACE_BYTES / (256 * 1024)) + 2;
    for (let i = 0; i < chunksNeeded; i++) {
      collector.append({
        type: "tool.end",
        turnIndex: 18,
        callId: `big-${i}`,
        toolName: "exec",
        category: "bash",
        summary: `cmd ${i}`,
        output: bigPayload,
      });
    }
    const countBefore = liveEvents.length;
    collector.append({
      type: "tool.start",
      turnIndex: 19,
      callId: "after-truncate",
      toolName: "read_file",
      category: "read",
      summary: "still streaming live",
    });
    expect(liveEvents.length).toBe(countBefore + 1);
    expect(liveEvents[liveEvents.length - 1]!.type).toBe("tool.start");
    expect(collector.getRecentMemoryEvents(5).some((e) => e.type === "tool.start" && e.callId === "after-truncate")).toBe(true);
    collector.flushSync();
  });

  test("Codex driver emits tool.start before tool.end on fileChange items", async () => {
    const dir = makeTempDir("mgs-p0-codex-fc-");
    const mockScript = path.join(dir, "mock-codex-fc.ts");
    fs.writeFileSync(
      mockScript,
      `const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-codex" } } });
    } else if (msg.method === "thread/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-fc-1" } } });
    } else if (msg.method === "turn/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-fc-1" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-fc-1", turn: { id: "turn-fc-1" } } });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { item: { id: "fc-item-1", type: "fileChange", changes: [{ path: "src/foo.ts" }] } },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-fc-1", turn: { id: "turn-fc-1", status: "completed" } } });
    }
  }
});`,
    );
    const child = spawn(process.execPath, [mockScript], { stdio: ["pipe", "pipe", "pipe"] });
    const traceTypes: string[] = [];
    const handle = driveCodexAppServerProcess(child, {
      cwd: dir,
      prompt: "edit",
      permissionPolicy: "write",
      externalSandboxActive: false,
      onApprovalRequest: () => true,
      onTraceEvent: (ev) => {
        if (ev.type === "tool.start" || ev.type === "tool.end") {
          traceTypes.push(`${ev.type}:${ev.toolName}`);
        }
      },
    });
    const res = await handle.done;
    expect(res.exitCode).toBe(0);
    expect(traceTypes).toEqual(["tool.start:file_change", "tool.end:file_change"]);
  });
});
