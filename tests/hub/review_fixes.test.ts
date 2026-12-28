import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  captureTaskRunCheckpoint,
  createTask,
  createTaskWorktree,
  initProject,
  readTaskState,
  rewindTaskToMessage,
  runTaskChecks,
  updateProjectConfig,
  updateTaskProviderSession,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import { MAX_RUN_TRACE_BYTES } from "../../src/core/types.ts";
import { createRunApprovalPolicy } from "../../src/hub/approval_policy.ts";
import { createCodexClientConnection, driveCodexAppServerProcess } from "../../src/hub/codex_app_server.ts";
import { driveAcpProcess } from "../../src/hub/drivers/acp_driver.ts";
import { AGY_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";
import { isElicitationHibernatable, parseElicitationSchema } from "../../src/hub/elicitation_broker.ts";
import { SessionCoordinator } from "../../src/hub/executor/session_coordinator.ts";
import {
  PreviewManager,
  resolveOwnedLoopbackHostsForProcessGroup,
  verifyPortOwnedByProcessGroup,
} from "../../src/hub/preview.ts";
import { RunTraceCollector } from "../../src/hub/trace_collector.ts";
import { registerEmbeddedWebAssets } from "../../src/server/embedded_web_assets.ts";
import { createWebAssets } from "../../src/server/web_assets.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(): string {
  const dir = makeTempDir("mgs-revfix-repo-");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(() => {
  delete process.env.MANGOSTEEN_UNTRUSTED_SANDBOX;
  delete process.env.MANGOSTEEN_DISABLE_OS_SANDBOX;
  delete process.env.MANGOSTEEN_HUB_DIR;
  registerEmbeddedWebAssets(null as unknown as Parameters<typeof registerEmbeddedWebAssets>[0]);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Code review regression fixes", () => {
  test("P1-2: approval policy blocks mutating awk / find -delete|-exec / sort -o in plan mode", () => {
    const policy = createRunApprovalPolicy("plan", false);
    expect(policy({ protocol: "acp", kind: "command", command: "rg TODO src/" })).toBe(true);
    expect(policy({ protocol: "acp", kind: "command", command: "git status" })).toBe(true);
    expect(policy({ protocol: "acp", kind: "command", command: "awk 'BEGIN{system(\"rm -rf /\")}'" })).toBe(false);
    expect(policy({ protocol: "acp", kind: "command", command: "find . -name '*.tmp' -delete" })).toBe(false);
    expect(policy({ protocol: "acp", kind: "command", command: "find . -exec rm {} +" })).toBe(false);
    expect(policy({ protocol: "acp", kind: "command", command: "sort -o out.txt in.txt" })).toBe(false);
  });

  test("P1-3: preview process-group verification authorizes exact bound loopback address family", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;

    // Bind a child process strictly on 127.0.0.1 and verify ::1 is NOT authorized.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const net = require("node:net");
         const srv = net.createServer().listen(0, "127.0.0.1", () => {
           console.log(srv.address().port);
         });
         setTimeout(() => process.exit(0), 10000);`,
      ],
      { detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      const port = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout waiting for port")), 4000);
        child.stdout?.on("data", (buf: Buffer) => {
          const p = Number(buf.toString("utf8").trim());
          if (Number.isInteger(p) && p > 0) {
            clearTimeout(timer);
            resolve(p);
          }
        });
      });
      expect(resolveOwnedLoopbackHostsForProcessGroup(child.pid!, port)).toEqual(["127.0.0.1"]);
      expect(verifyPortOwnedByProcessGroup(child.pid!, port, "127.0.0.1")).toBe(true);
      expect(verifyPortOwnedByProcessGroup(child.pid!, port, "::1")).toBe(false);
    } finally {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  });

  test("P1-4: secret custom fields are never folded away and ACP MCP forms are excluded from hibernation", () => {
    const fields = parseElicitationSchema({
      type: "object",
      properties: {
        provider: { type: "string", title: "Provider", enum: ["a", "b"] },
        provider_custom: { type: "string", title: "Custom API Key", writeOnly: true },
        secret_choice: { type: "string", title: "Secret Choice", enum: ["x", "y"], "x-secret": true },
      },
    });
    // `provider_custom` must stay a separate secret text field, NOT folded into `provider`.
    const customField = fields.find((f) => f.key === "provider_custom");
    expect(customField).toBeDefined();
    expect(customField?.secret).toBe(true);
    expect(fields.find((f) => f.key === "provider")?.customFieldKey).toBeUndefined();
    expect(fields.find((f) => f.key === "secret_choice")?.secret).toBe(true);
    expect(
      isElicitationHibernatable({
        mode: "form",
        source: "acp_elicitation",
        fields,
      }),
    ).toBe(false);

    // ACP MCP forms (carrying `serverName`) must never hibernate.
    expect(
      isElicitationHibernatable({
        mode: "form",
        source: "acp_elicitation",
        serverName: "github-mcp",
        fields: [{ key: "repo", kind: "text", title: "Repo", required: true }],
      }),
    ).toBe(false);
  });

  test("P1-6 & P2-3: ACP native /compact fails closed on expired resume and session/load suppresses historical replay", async () => {
    const dir = makeTempDir("mgs-revfix-acp-");

    // 1) Expired session during requireExistingSession native /compact must NOT call session/new.
    const expireScript = path.join(dir, "mock-acp-compact-expire.ts");
    const expireLog = path.join(dir, "expire-events.jsonl");
    fs.writeFileSync(
      expireScript,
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
    fs.appendFileSync(${JSON.stringify(expireLog)}, msg.method + "\\n");
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === "session/resume") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32004, message: "session expired" } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "empty-should-not-create" } });
    }
  }
});`,
    );
    const child1 = spawn(process.execPath, [expireScript], { stdio: ["pipe", "pipe", "pipe"] });
    const res1 = await driveAcpProcess(
      child1,
      {
        cwd: dir,
        prompt: "/compact",
        resumedSessionId: "sess-old-1",
        nativeSlashPrompt: {
          command: "compact",
          rawUserText: "/compact",
          contextPrefix: "",
          isNoArgCommand: true,
          requireExistingSession: true,
        },
        permissionPolicy: "write",
        onApprovalRequest: () => true,
      },
      AGY_ACP_PROFILE,
    ).done;
    expect(res1.exitCode).toBe(1);
    const methods1 = fs.readFileSync(expireLog, "utf8").trim().split("\n");
    expect(methods1).toContain("session/resume");
    expect(methods1).not.toContain("session/new");

    // 2) session/load replays old messages & tool calls BEFORE responding; they must be suppressed
    //    while available_commands_update and current-turn chunks still arrive.
    const loadScript = path.join(dir, "mock-acp-load-replay.ts");
    fs.writeFileSync(
      loadScript,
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
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    } else if (msg.method === "session/load") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-loaded-1",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "compact", description: "Compact context" }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-loaded-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD_REPLAY_TEXT" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-loaded-1",
          update: { sessionUpdate: "tool_call", toolCallId: "old-tool-1", title: "old_tool" },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-loaded-1" } });
    } else if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-loaded-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "NEW_TURN_REPLY" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});`,
    );
    const deltas: string[] = [];
    const traceTools: string[] = [];
    let cmds: string[] = [];
    const child2 = spawn(process.execPath, [loadScript], { stdio: ["pipe", "pipe", "pipe"] });
    const res2 = await driveAcpProcess(
      child2,
      {
        cwd: dir,
        prompt: "follow up",
        resumedSessionId: "sess-loaded-1",
        permissionPolicy: "write",
        onApprovalRequest: () => true,
        onDelta: (ch, d) => {
          if (ch === "text") deltas.push(d);
        },
        onTraceEvent: (ev) => {
          if (ev.type === "tool.start") traceTools.push(ev.toolName);
        },
        onAvailableCommands: (c) => {
          cmds = c.map((x) => x.name);
        },
      },
      AGY_ACP_PROFILE,
    ).done;
    expect(res2.exitCode).toBe(0);
    expect(deltas.join("")).toBe("NEW_TURN_REPLY");
    expect(deltas.join("")).not.toContain("OLD_REPLAY_TEXT");
    expect(traceTools).toEqual([]);
    expect(cmds).toContain("compact");
  });

  test("P1-7 & P2-11: Codex compactThread enforces full timeout + completed status, and fileChange emits single tool.start with durationMs", async () => {
    const dir = makeTempDir("mgs-revfix-codex-");

    // 1) compactThread rejects failed turn status
    const failCompactScript = path.join(dir, "mock-codex-fail-compact.ts");
    fs.writeFileSync(
      failCompactScript,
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
      send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock" } } });
    } else if (msg.method === "thread/resume") {
      if (msg.params.sandbox !== "read-only") throw new Error("compact must resume read-only");
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-1" } } });
    } else if (msg.method === "thread/compact/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: "thr-1", turn: { id: "t-1", status: "failed", error: { message: "compaction failed" } } },
      });
    }
  }
});`,
    );
    const c1 = spawn(process.execPath, [failCompactScript], { stdio: ["pipe", "pipe", "pipe"] });
    const conn1 = createCodexClientConnection(c1);
    try {
      const compactRes = await conn1.compactThread("thr-1", { cwd: dir, timeoutMs: 2000 });
      expect(compactRes.ok).toBe(false);
      expect(compactRes.error).toContain("compaction failed");
    } finally {
      await conn1.disposeAsync(50);
    }

    // 1b) compactThread read-only thread/resume preserves activeThread.model & inPlanCollaborationMode
    const preserveCollabScript = path.join(dir, "mock-codex-preserve-collab.ts");
    const collabTraceFile = path.join(dir, "collab-trace.jsonl");
    fs.writeFileSync(
      preserveCollabScript,
      `import * as fs from "node:fs";
const trace = ${JSON.stringify(collabTraceFile)};
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
let turnNum = 0;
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
      send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock" } } });
    } else if (msg.method === "thread/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-collab" }, model: "gpt-6.2-sol" } });
    } else if (msg.method === "thread/resume") {
      fs.appendFileSync(trace, JSON.stringify({ method: "thread/resume", sandbox: msg.params?.sandbox }) + "\\n");
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params?.threadId || "thr-collab" } } });
    } else if (msg.method === "turn/start") {
      turnNum += 1;
      fs.appendFileSync(trace, JSON.stringify({ method: "turn/start", collaborationMode: msg.params?.collaborationMode }) + "\\n");
      const tid = "turn-" + turnNum;
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: tid, status: "completed" } } });
    } else if (msg.method === "thread/compact/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "compact-1", status: "completed" } } });
    }
  }
});`,
    );
    const cCollab = spawn(process.execPath, [preserveCollabScript], { stdio: ["pipe", "pipe", "pipe"] });
    const connCollab = createCodexClientConnection(cCollab);
    try {
      const planRes = await connCollab.executeTurn({
        cwd: dir,
        prompt: "draft plan",
        model: "gpt-6.2-sol",
        permissionPolicy: "plan",
        externalSandboxActive: false,
        onApprovalRequest: () => false,
      }).done;
      expect(planRes.exitCode).toBe(0);

      // Compact switches thread to read-only, then a follow-up write turn must still send collaborationMode: default!
      const compactOk = await connCollab.compactThread("thr-collab", { cwd: dir, timeoutMs: 2000 });
      expect(compactOk.ok).toBe(true);

      const writeRes = await connCollab.executeTurn({
        cwd: dir,
        prompt: "implement now",
        resumedSessionId: "thr-collab",
        permissionPolicy: "write",
        externalSandboxActive: false,
        onApprovalRequest: () => true,
      }).done;
      expect(writeRes.exitCode).toBe(0);

      const events = fs
        .readFileSync(collabTraceFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { method: string; collaborationMode?: { mode?: string } });
      const turns = events.filter((e) => e.method === "turn/start");
      expect(turns[0]?.collaborationMode?.mode).toBe("plan");
      expect(turns[1]?.collaborationMode?.mode).toBe("default");
    } finally {
      await connCollab.disposeAsync(50);
    }

    // 2) compactThread bounds hanging RPCs (thread/resume never answers)
    const hangCompactScript = path.join(dir, "mock-codex-hang-compact.ts");
    fs.writeFileSync(
      hangCompactScript,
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
      send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock" } } });
    }
    // Intentionally hang thread/resume
  }
});`,
    );
    const c2 = spawn(process.execPath, [hangCompactScript], { stdio: ["pipe", "pipe", "pipe"] });
    const conn2 = createCodexClientConnection(c2);
    try {
      const started = Date.now();
      const compactRes = await conn2.compactThread("thr-hang", { cwd: dir, timeoutMs: 120 });
      expect(compactRes.ok).toBe(false);
      expect(compactRes.error).toContain("timed out");
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await conn2.disposeAsync(50);
    }

    // 3) fileChange with item/started + item/completed emits ONE tool.start and preserves durationMs
    const fcScript = path.join(dir, "mock-codex-filechange.ts");
    fs.writeFileSync(
      fcScript,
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
      send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock" } } });
    } else if (msg.method === "thread/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-fc" } } });
    } else if (msg.method === "turn/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-fc" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-fc", turn: { id: "turn-fc" } } });
      send({
        jsonrpc: "2.0",
        method: "item/started",
        params: { item: { id: "fc-1", type: "fileChange", changes: [{ path: "a.ts" }] } },
      });
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: { item: { id: "fc-1", type: "fileChange", changes: [{ path: "a.ts", diff: "+x" }] } },
        });
        send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { threadId: "thr-fc", turn: { id: "turn-fc", status: "completed" } },
        });
      }, 25);
    }
  }
});`,
    );
    const events: Array<{ type: string; durationMs?: number }> = [];
    const c3 = spawn(process.execPath, [fcScript], { stdio: ["pipe", "pipe", "pipe"] });
    const r3 = await driveCodexAppServerProcess(c3, {
      cwd: dir,
      prompt: "edit a.ts",
      permissionPolicy: "write",
      externalSandboxActive: false,
      onApprovalRequest: () => true,
      onTraceEvent: (ev) => {
        if (ev.type === "tool.start" || ev.type === "tool.end") {
          events.push({ type: ev.type, durationMs: ev.type === "tool.end" ? ev.durationMs : undefined });
        }
      },
    }).done;
    expect(r3.exitCode).toBe(0);
    expect(events.filter((e) => e.type === "tool.start")).toHaveLength(1);
    const endEv = events.find((e) => e.type === "tool.end");
    expect(endEv?.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("P2-1 Part A & P1-6 Rewind: legacy wipCommitHash fallback keeps real parent HEAD and rewind across /compact clears sessions", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Legacy rewind" });
    const wt = (await createTaskWorktree(repo, task.id)).path!;
    const realHead = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    // Turn 1 modifies index.ts and stores a synthetic `captureTaskRunCheckpoint` OID in `run.wipCommitHash`.
    const { message: m1 } = await appendTaskMessage(repo, task.id, { role: "user", text: "turn 1" });
    fs.writeFileSync(path.join(wt, "index.ts"), "export const v = 2;\n", "utf8");
    const runSnap = await captureTaskRunCheckpoint(repo, task.id, "run-legacy-1");
    expect(runSnap.commitOid).toBeTruthy();
    expect(runSnap.commitOid).not.toBe(realHead);
    await upsertTaskRun(repo, task.id, {
      id: "run-legacy-1",
      taskId: task.id,
      action: "turn",
      harness: "codex",
      model: "gpt-5.4",
      status: "succeeded",
      startedAt: Date.now() - 2000,
      endedAt: Date.now() - 1000,
      exitCode: 0,
      durationMs: 1000,
      logPath: "",
      codeChanged: true,
      wipCommitHash: runSnap.commitOid!,
    });
    await appendTaskMessage(repo, task.id, { role: "assistant", text: "done 1", runId: "run-legacy-1" });
    await updateTaskProviderSession(repo, task.id, "lead::codex::gpt-5.4", {
      harness: "codex",
      model: "gpt-5.4",
      sessionId: "thr-keep-check",
      lastSyncedMessageId: m1.id,
      lastSyncedAt: Date.now(),
      lastDispatchId: "run-legacy-1",
      healthy: true,
    });

    // Legacy user message WITHOUT explicit `checkpoint` + a `/compact` message after it.
    const { message: m2 } = await appendTaskMessage(repo, task.id, { role: "user", text: "turn 2" });
    await appendTaskMessage(repo, task.id, { role: "user", text: "/compact", slashCommand: "compact" });
    fs.writeFileSync(path.join(wt, "index.ts"), "export const v = 3;\n", "utf8");

    await rewindTaskToMessage(repo, task.id, { messageId: m2.id, mode: "conversation_and_code" });
    const headAfter = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    expect(headAfter).toBe(realHead);
    expect(fs.readFileSync(path.join(wt, "index.ts"), "utf8")).toBe("export const v = 2;\n");
    // Rewinding across `/compact` must invalidate preserved provider sessions.
    expect(readTaskState(repo, task.id).providerSessions).toEqual({});
  });

  test("P2-4: SessionCoordinator invalidates both canonical and legacy matched bucket keys", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Legacy cursor invalidation" });
    const legacyKey = "lead::codex::gpt-5.4";
    await updateTaskProviderSession(repo, task.id, legacyKey, {
      harness: "codex",
      model: "gpt-5.4",
      sessionId: "thr-legacy",
      reuseKey: "b".repeat(64),
      lastSyncedAt: Date.now(),
      lastDispatchId: "run-legacy",
      healthy: true,
    });
    const harnesses: HarnessInfo[] = [
      {
        id: "codex",
        label: "Codex",
        installed: true,
        executable: "/usr/bin/codex",
        subscription: "ChatGPT Plus",
        detectedAt: Date.now(),
        defaultModel: "gpt-5.4",
        models: [{ id: "gpt-5.4", label: "GPT-5.4", tier: "sota", source: "detected" }],
      },
    ];
    const coordinator = new SessionCoordinator();
    const changed = coordinator.resolveSession({
      reuseKey: "a".repeat(64), task: readTaskState(repo, task.id), action: "turn",
      target: { harness: "codex", model: "gpt-5.4" }, harnesses,
    });
    expect(changed.canResume).toBe(false);
    expect(changed.existingCursor).toBeUndefined();
    const resolved = coordinator.resolveSession({
      reuseKey: "b".repeat(64),
      task: readTaskState(repo, task.id),
      action: "turn",
      target: { harness: "codex", model: "gpt-5.4" },
      harnesses,
    });
    expect(resolved.canResume).toBe(true);
    expect(resolved.matchedBucketKey).toBe(legacyKey);
    await coordinator.invalidateSession(repo, task.id, resolved.bucketKey, resolved.matchedBucketKey);
    const after = coordinator.resolveSession({
      reuseKey: "b".repeat(64),
      task: readTaskState(repo, task.id),
      action: "turn",
      target: { harness: "codex", model: "gpt-5.4" },
      harnesses,
    });
    expect(after.canResume).toBe(false);
  });

  test("P2-8: web_assets serves embedded chartJs in standalone installs", async () => {
    const webDir = makeTempDir("mgs-revfix-web-");
    registerEmbeddedWebAssets({
      version: "7.0.0",
      commit: "abc",
      buildTime: "2026-01-01T00:00:00Z",
      html: "<html></html>",
      css: "",
      js: "",
      chunks: {},
      brand: {},
      chartJs: Buffer.from("window.Chart = function(){};").toString("base64"),
    });
    const handler = await createWebAssets(webDir, false, () => {});
    const url = new URL("http://127.0.0.1:4318/vendor/chart.umd.min.js");
    const res = await handler.fetch(new Request(url.toString()), url);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("window.Chart = function(){};");
  });

  test("P2-11: RunTraceCollector.getEvents paginates past disk truncation into memoryRing", () => {
    const dir = makeTempDir("mgs-revfix-trace-");
    const tracePath = path.join(dir, "run.events.jsonl");
    const collector = new RunTraceCollector({
      runId: "run-page-1",
      action: "turn",
      traceFilePath: tracePath,
      startedAt: Date.now(),
      billingMode: "subscription",
      quotaPool: "codex",
      modelSpec: { contextWindow: 200_000, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, source: "builtin" },
    });
    // Push large outputs until disk hits MAX_RUN_TRACE_BYTES (8MB) and stops persisting to disk.
    const big = "x".repeat(256 * 1024);
    const chunksNeeded = Math.ceil(MAX_RUN_TRACE_BYTES / (256 * 1024)) + 4;
    for (let i = 0; i < chunksNeeded; i++) {
      collector.append({
        type: "tool.end",
        turnIndex: 1,
        callId: `c-${i}`,
        toolName: "bash",
        category: "bash",
        summary: `step ${i}`,
        output: big,
      });
    }
    // Emit >4000 small events so `memoryRing` evicts seq 1 (forcing `getEvents(0, ...)` to read
    // from disk first) while newer events live ONLY in `memoryRing` beyond the disk boundary.
    for (let i = 0; i < 4050; i++) {
      collector.append({
        type: "tool.start",
        turnIndex: 2,
        callId: `mem-only-${i}`,
        toolName: "read_file",
        category: "read",
        summary: `mem-only-${i}`,
      });
    }
    collector.flushSync();
    expect(fs.readFileSync(tracePath, "utf8")).not.toContain("mem-only-4049");

    // Paginate from seq=0 (disk branch) and confirm it bridges into `memoryRing` all the way to `totalEvents`.
    const firstPage = collector.getEvents(0, 2000);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.events.some((e) => e.seq === 1)).toBe(true);
    expect(firstPage.events.some((e) => e.type === "tool.start" && e.callId.startsWith("mem-only-"))).toBe(true);

    let cursor = firstPage.nextSeq;
    let lastEventCallId = "";
    for (let guard = 0; guard < 10; guard++) {
      const page = collector.getEvents(cursor, 2000);
      if (page.events.length > 0) {
        const last = page.events[page.events.length - 1]!;
        if (last.type === "tool.start") lastEventCallId = last.callId;
      }
      cursor = page.nextSeq;
      if (!page.hasMore) break;
    }
    expect(cursor).toBe(firstPage.totalEvents);
    expect(lastEventCallId).toBe("mem-only-4049");
  });
});
