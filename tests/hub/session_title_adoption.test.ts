import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTask, getTask, initProject, updateTaskMeta } from "../../src/core/engine.ts";
import { driveCodexAppServerProcess } from "../../src/hub/codex_app_server.ts";
import { AGY_ACP_PROFILE, type AcpHarnessProfile } from "../../src/hub/drivers/acp_profiles.ts";
import { createAcpClientConnection, driveAcpProcess } from "../../src/hub/drivers/acp_driver.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(): string {
  const dir = makeTempDir("mgs-title-hub-repo-");
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  Bun.spawnSync(["git", "add", "."], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: dir });
  return dir;
}

function writeMockAcpTitleBinary(binPath: string, traceFilePath: string): void {
  const script = `#!${process.execPath}
import * as fs from "node:fs";

const traceFile = ${JSON.stringify(traceFilePath)};
const mode = process.env.MOCK_TITLE_MODE || "list_immediate";
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let listCalls = 0;

function record(entry: Record<string, unknown>) {
  fs.appendFileSync(traceFile, JSON.stringify(entry) + "\\n", "utf8");
}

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
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { list: {}, resume: {} },
          },
        },
      });
      continue;
    }
    if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-title-1",
          configOptions: [
            {
              id: "model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
            },
          ],
        },
      });
      continue;
    }
    if (msg.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
      continue;
    }
    if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-title-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Done." },
          },
        },
      });
      if (mode === "push_update") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-title-1",
            update: {
              sessionUpdate: "session_info_update",
              title: "会话标题实时推送方案",
            },
          },
        });
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      continue;
    }
    if (msg.method === "session/list") {
      listCalls += 1;
      record({ event: "session_list", listCalls, cwd: msg.params?.cwd ?? null });
      const title =
        mode === "list_immediate" || mode === "list_delayed"
          ? "主流 AI 会话标题生成策略"
          : mode === "dirty_prompt_title"
            ? "You are working inside Mangosteen task task-123"
            : "New session - 2026-12-21T00:00:00Z";
      const reply = () =>
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessions: [{ sessionId: "sess-title-1", cwd: msg.params?.cwd ?? "", title }],
          },
        });
      if (mode === "list_delayed") {
        setTimeout(reply, 120);
      } else {
        reply();
      }
    }
  }
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
}

function makeAgyHarness(executable: string): HarnessInfo {
  return {
    id: "agy",
    label: "Antigravity (agy)",
    subscription: "Google AI Pro / AGY",
    installed: true,
    executable,
    defaultModel: "gemini-4-neon",
    detectedAt: Date.now(),
    models: [
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        tier: "sota",
        source: "detected",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "high",
      },
    ],
  };
}

async function waitFor<T>(fn: () => Promise<T | null> | T | null, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await Bun.sleep(40);
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(() => {
  delete process.env.MOCK_TITLE_MODE;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Harness-native session title adoption", () => {
  test("adopts AGY session title via ACP session/list after first turn and broadcasts task.updated", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const binDir = makeTempDir("mgs-title-bin-");
    const binPath = path.join(binDir, "mock-agy");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockAcpTitleBinary(binPath, traceFile);
    process.env.MOCK_TITLE_MODE = "list_delayed";

    const executor = new HubExecutor({
      initialHarnesses: [makeAgyHarness(binPath)],
    });
    const postRunUpdatedEvents: string[] = [];
    let runEndedSeen = false;
    let firstPostRunUpdateSawHarnessTitle = false;
    executor.subscribe((ev) => {
      if (ev.type === "run.ended") {
        runEndedSeen = true;
      }
      if (runEndedSeen && ev.type === "task.updated" && typeof ev.taskId === "string") {
        postRunUpdatedEvents.push(ev.taskId);
        const cur = getTask(repo, ev.taskId).state;
        if (cur.titleSource === "harness" && cur.title === "主流 AI 会话标题生成策略") {
          firstPostRunUpdateSawHarnessTitle = true;
        }
      }
    });

    try {
      const task = await createTask(repo, { worktree: { enabled: false } });
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "你好，帮我调研一下主流产品的会话标题选取机制",
        mode: "auto",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
        dispatch: "send",
      });

      const upgraded = await waitFor(async () => {
        const cur = (await getTask(repo, task.id)).state;
        return cur.titleSource === "harness" && firstPostRunUpdateSawHarnessTitle ? cur : null;
      });
      expect(upgraded.title).toBe("主流 AI 会话标题生成策略");
      expect(postRunUpdatedEvents).toContain(task.id);
      expect(firstPostRunUpdateSawHarnessTitle).toBe(true);
    } finally {
      await executor.shutdownAll();
    }
  });

  test("adopts AGY session_info_update push without needing session/list", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const binDir = makeTempDir("mgs-title-bin-");
    const binPath = path.join(binDir, "mock-agy");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockAcpTitleBinary(binPath, traceFile);
    process.env.MOCK_TITLE_MODE = "push_update";

    const executor = new HubExecutor({
      initialHarnesses: [makeAgyHarness(binPath)],
    });

    try {
      const task = await createTask(repo, { worktree: { enabled: false } });
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "如何实时同步会话标题？",
        mode: "auto",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
        dispatch: "send",
      });

      const upgraded = await waitFor(async () => {
        const cur = (await getTask(repo, task.id)).state;
        return cur.titleSource === "harness" ? cur : null;
      });
      expect(upgraded.title).toBe("会话标题实时推送方案");
      await Bun.sleep(150);
      expect(fs.existsSync(traceFile)).toBe(false);
    } finally {
      await executor.shutdownAll();
    }
  });

  test("does not query session/list or overwrite title when user explicitly named the task", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const binDir = makeTempDir("mgs-title-bin-");
    const binPath = path.join(binDir, "mock-agy");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockAcpTitleBinary(binPath, traceFile);
    process.env.MOCK_TITLE_MODE = "list_immediate";

    const executor = new HubExecutor({
      initialHarnesses: [makeAgyHarness(binPath)],
    });

    try {
      const task = await createTask(repo, { title: "用户自定义标题", worktree: { enabled: false } });
      await updateTaskMeta(repo, task.id, { title: "用户自定义标题" });
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "帮我看看这段代码",
        mode: "auto",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
        dispatch: "send",
      });

      await waitFor(async () => {
        const cur = (await getTask(repo, task.id)).state;
        return cur.messages.some((m) => m.role === "assistant") ? cur : null;
      });
      await Bun.sleep(200);
      const finalState = (await getTask(repo, task.id)).state;
      expect(finalState.title).toBe("用户自定义标题");
      expect(finalState.titleSource).toBe("user");
      expect(fs.existsSync(traceFile)).toBe(false);
    } finally {
      await executor.shutdownAll();
    }
  });

  test("ignores session/list and session_info_update for harnesses without autoGeneratesSessionTitle", async () => {
    const binDir = makeTempDir("mgs-title-noauto-");
    const binPath = path.join(binDir, "mock-acp");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockAcpTitleBinary(binPath, traceFile);
    process.env.MOCK_TITLE_MODE = "push_update";

    const noAutoTitleProfile: AcpHarnessProfile = {
      ...AGY_ACP_PROFILE,
      autoGeneratesSessionTitle: undefined,
    };
    const child = spawn(binPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    const conn = createAcpClientConnection(child, noAutoTitleProfile);
    const seenTitles: string[] = [];
    try {
      const handle = conn.executeTurn({
        cwd: binDir,
        prompt: "hello",
        permissionPolicy: "write",
        collectSessionTitle: true,
        onSessionTitle: (t) => seenTitles.push(t),
        onApprovalRequest: () => true,
      });
      const res = await handle.done;
      expect(res.exitCode).toBe(0);
      await Bun.sleep(150);
      expect(seenTitles).toEqual([]);
      expect(fs.existsSync(traceFile)).toBe(false);
      expect(AGY_ACP_PROFILE.autoGeneratesSessionTitle).toBe(true);
      expect(noAutoTitleProfile.autoGeneratesSessionTitle).toBeUndefined();
    } finally {
      conn.disposeAsync(0);
    }
  });

  test("one-shot driveAcpProcess keeps transport open until async session/list returns title before closing", async () => {
    const binDir = makeTempDir("mgs-title-oneshot-");
    const binPath = path.join(binDir, "mock-acp-oneshot");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockAcpTitleBinary(binPath, traceFile);
    process.env.MOCK_TITLE_MODE = "list_delayed";

    const child = spawn(binPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    const exitPromise = new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
    });
    const seenTitles: string[] = [];
    const handle = driveAcpProcess(
      child,
      {
        cwd: binDir,
        prompt: "hello",
        permissionPolicy: "write",
        collectSessionTitle: true,
        onSessionTitle: (t) => seenTitles.push(t),
        onApprovalRequest: () => true,
      },
      AGY_ACP_PROFILE,
    );
    const res = await handle.done;
    expect(res.exitCode).toBe(0);

    const captured = await waitFor(() => (seenTitles.length > 0 ? seenTitles[0]! : null));
    expect(captured).toBe("主流 AI 会话标题生成策略");

    // Child process must still be disposed promptly after initial session/list settles.
    const exited = await Promise.race([
      exitPromise.then(() => true),
      Bun.sleep(2000).then(() => false),
    ]);
    expect(exited).toBe(true);
  });

  test("forwards Codex app-server thread/name/updated notifications to onSessionTitle passively", async () => {
    const binDir = makeTempDir("mgs-title-codex-");
    const scriptPath = path.join(binDir, "mock-codex.ts");
    fs.writeFileSync(
      scriptPath,
      `
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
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
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex" } });
    } else if (msg.method === "thread/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-1" } } });
    } else if (msg.method === "turn/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-1" } } });
      send({ jsonrpc: "2.0", method: "thread/name/updated", params: { threadId: "thr-1", threadName: "Codex 原生推送标题" } });
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "OK" } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
    }
  }
});
`,
      "utf8",
    );

    const child = spawn(process.execPath, [scriptPath], { stdio: ["pipe", "pipe", "pipe"] });
    const seenTitles: string[] = [];
    const handle = driveCodexAppServerProcess(child, {
      cwd: binDir,
      prompt: "hello",
      permissionPolicy: "write",
      externalSandboxActive: false,
      onSessionTitle: (t) => seenTitles.push(t),
      onApprovalRequest: () => true,
    });
    const res = await handle.done;
    expect(res.exitCode).toBe(0);
    expect(seenTitles).toEqual(["Codex 原生推送标题"]);
  });
});
