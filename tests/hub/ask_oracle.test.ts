import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatConsultationAdoptPrompt } from "../../src/core/consultation_adopt_prompt.ts";
import {
  appendTaskMessage,
  createTask,
  createTaskWorktree,
  initProject,
  readTaskState,
  updateTaskProviderSession,
} from "../../src/core/engine.ts";
import { validateTaskState } from "../../src/core/validate.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { DriverAttachOptions, HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { buildLivingHandoffMarkdown } from "../../src/hub/context_brief.ts";
import { parseConsultationFromReply } from "../../src/hub/prompt.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { resolveConversationTarget } from "../../src/hub/routing.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";
import { mockCodexHarness } from "../mock_harness.ts";

const tempDirs: string[] = [];
const servers: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempGitRepo(): { repoRoot: string; hubDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-ask-oracle-"));
  const repoRoot = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;

  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
  fs.writeFileSync(path.join(repoRoot, "app.ts"), "export const value = 42;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
  return { repoRoot, hubDir };
}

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

async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    s.stop();
    await s.waitForShutdown?.();
  }
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("Stage 2.2 — /ask Cross-Model Read-Only Oracle", () => {
  test("parses structured mangosteen-consultation fence and falls back cleanly to plain Markdown", () => {
    const structured = parseConsultationFromReply({
      replyText: [
        "经过分析，`run_supervisor.ts` 中采用读锁隔离即可避免与主程冲突。",
        "",
        "```mangosteen-consultation",
        JSON.stringify({
          summary: "使用独立 activeOracleByTask + read 锁即可零拷贝安全会诊。",
          recommendations: [
            {
              id: "C-1",
              title: "避免污染 activeRunByTask",
              detail: "单独维护 activeOracleByTask 并在 evictRun 中清理",
              files: ["src/hub/executor/run_supervisor.ts"],
            },
          ],
        }),
        "```",
      ].join("\n"),
      oracleHarness: "agy",
      oracleModel: "gemini-4-hydrogen",
      question: "读锁方案是否有死锁风险？",
      consultedCodeTreeHash: "a".repeat(64),
    });

    expect(structured.summary).toBe("使用独立 activeOracleByTask + read 锁即可零拷贝安全会诊。");
    expect(structured.markdown).not.toContain("```mangosteen-consultation");
    expect(structured.recommendations).toHaveLength(1);
    expect(structured.recommendations?.[0]?.id).toBe("C-1");

    const plain = parseConsultationFromReply({
      replyText: "## 核心结论\n\n当前设计无死锁风险，可以放心落地。",
      oracleHarness: "agy",
      oracleModel: "gemini-4-hydrogen",
      question: "是否会有死锁？",
    });
    expect(plain.summary).toBe("核心结论");
    expect(plain.recommendations).toBeUndefined();
    expect(plain.markdown).toContain("当前设计无死锁风险");

    const adoptPrompt = formatConsultationAdoptPrompt(structured, structured.recommendations);
    expect(adoptPrompt).toContain("agy/gemini-4-hydrogen");
    expect(adoptPrompt).toContain("避免污染 activeRunByTask");
    expect(adoptPrompt).toContain("src/hub/executor/run_supervisor.ts");
  });

  test("selects heterogeneous oracle target, runs read-only directly in live worktree without mutating lead state or leaking into lead prompt", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { name: "OracleDemo" });
    const task = await createTask(repoRoot, { title: "Oracle Test Task" });
    const wt = await createTaskWorktree(repoRoot, task.id);

    // Seed a lead Codex provider session and initial lead run.
    await updateTaskProviderSession(repoRoot, task.id, "lead::codex", {
      harness: "codex",
      model: "gpt",
      sessionId: "lead-thread-123",
      lastSyncedAt: Date.now(),
      lastDispatchId: "run-seed",
      healthy: true,
    });

    const recordedCalls: Array<{
      harness: string;
      model: string;
      cwd: string;
      permissionPolicy: string;
      resumedSessionId?: string;
      prompt: string;
      allowReadCmd: boolean;
      allowWriteFile: boolean;
      allowMutatingCmd: boolean;
    }> = [];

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
      attach: (_child, options: DriverAttachOptions) => {
        const allowReadCmd = options.onApprovalRequest({
          protocol: "acp",
          kind: "command",
          command: "rg value app.ts",
        });
        const allowWriteFile = options.onApprovalRequest({
          protocol: "acp",
          kind: "file_write",
          targetPaths: [path.join(options.cwd, "app.ts")],
        });
        const allowMutatingCmd = options.onApprovalRequest({
          protocol: "acp",
          kind: "command",
          command: "git commit -m hack",
        });
        recordedCalls.push({
          harness: options.harness,
          model: options.model,
          cwd: options.cwd,
          permissionPolicy: options.permissionPolicy,
          resumedSessionId: options.resumedSessionId,
          prompt: options.prompt,
          allowReadCmd,
          allowWriteFile,
          allowMutatingCmd,
        });
        const done = (async () => {
          if (options.permissionPolicy === "active_review") {
            options.onSessionId("oracle-ephemeral-session-999");
            options.onReplyText(
              [
                "经只读排查 `app.ts`，建议将常量拆分为配置项。",
                "",
                "```mangosteen-consultation",
                JSON.stringify({
                  summary: "建议将 value 常量改为可配置参数（ORACLE_SECRET_MARKER）。",
                  recommendations: [
                    {
                      id: "C-1",
                      title: "提取 value 为配置参数",
                      detail: "避免硬编码 42",
                      files: ["app.ts"],
                    },
                  ],
                }),
                "```",
              ].join("\n"),
            );
          } else {
            options.onSessionId("lead-thread-123");
            options.onReplyText("主程已执行。");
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

    // 1. Run a lead turn first on Codex.
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "初始化实现",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt" },
    });
    await waitFor(() => !executor.isTaskBusy(repoRoot, task.id));

    const beforeOracle = readTaskState(repoRoot, task.id);
    const sessionsBefore = JSON.stringify(beforeOracle.providerSessions);

    // 2. Consult via /ask WITHOUT explicit target -> must automatically pick heterogeneous AGY model!
    const consultRes = await executor.consultTask(repoRoot, task.id, {
      question: "app.ts 的硬编码常量有没有扩展性风险？",
    });
    expect(consultRes.target.harness).toBe("agy");
    expect(consultRes.target.model).toBe("gemini-4-hydrogen");

    await waitFor(() => !executor.isTaskBusy(repoRoot, task.id));

    const oracleCall = recordedCalls[1]!;
    expect(oracleCall.harness).toBe("agy");
    expect(oracleCall.cwd).toBe(fs.realpathSync(wt.path!)); // Direct live worktree (NO temp copy!)
    expect(oracleCall.permissionPolicy).toBe("active_review");
    expect(oracleCall.resumedSessionId).toBeUndefined();
    expect(oracleCall.allowReadCmd).toBe(true);
    expect(oracleCall.allowWriteFile).toBe(false);
    expect(oracleCall.allowMutatingCmd).toBe(false);

    // 3. Verify persisted state: schemaVersion 7 valid, lead providerSessions & default model untouched!
    const afterOracle = readTaskState(repoRoot, task.id);
    expect(() => validateTaskState(afterOracle)).not.toThrow();
    expect(JSON.stringify(afterOracle.providerSessions)).toBe(sessionsBefore);
    expect(afterOracle.attentionReason ?? null).toBeNull();
    expect(afterOracle.latestReview).toBeNull();
    const resolvedLead = resolveConversationTarget(harnesses, afterOracle.runs);
    expect(resolvedLead.harness).toBe("codex");
    expect(resolvedLead.model).toBe("gpt");

    const consultationMsg = afterOracle.messages.find((m) => m.consultation);
    expect(consultationMsg).toBeDefined();
    expect(consultationMsg?.role).toBe("system");
    expect(consultationMsg?.consultation?.oracleHarness).toBe("agy");
    expect(consultationMsg?.consultation?.recommendations?.[0]?.id).toBe("C-1");

    // 4. Verify unadopted consultation NEVER leaks into living handoff or next lead turn prompt!
    const handoffMd = buildLivingHandoffMarkdown({ projectRoot: repoRoot, task: afterOracle });
    expect(handoffMd).not.toContain("ORACLE_SECRET_MARKER");

    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "继续常规开发",
      mode: "auto",
    });
    await waitFor(() => !executor.isTaskBusy(repoRoot, task.id));
    const nextLeadCall = recordedCalls[2]!;
    expect(nextLeadCall.harness).toBe("codex");
    expect(nextLeadCall.prompt).not.toContain("ORACLE_SECRET_MARKER");

    // 5. Adoption flow dispatches to lead model with adopted prompt!
    const adoptText = formatConsultationAdoptPrompt(
      consultationMsg!.consultation!,
      consultationMsg!.consultation!.recommendations,
    );
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: adoptText,
      mode: "auto",
    });
    await waitFor(() => !executor.isTaskBusy(repoRoot, task.id));
    const adoptedLeadCall = recordedCalls[3]!;
    expect(adoptedLeadCall.harness).toBe("codex");
    expect(adoptedLeadCall.prompt).toContain("提取 value 为配置参数");

    await executor.shutdownAll();
  });

  test("fails fast with 409 when lead holds write lock, runs concurrently with read-only Plan, and keeps activeRun/activeOracleRun separate", async () => {
    const { repoRoot } = makeTempGitRepo();
    await initProject(repoRoot, { name: "OracleConcurrency" });
    const task = await createTask(repoRoot, { title: "Concurrency Task" });
    await createTaskWorktree(repoRoot, task.id);

    const gates = new Map<string, { resolve: () => void }>();
    const startedKinds: string[] = [];

    const gatedDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" }),
      attach: (_child, options) => {
        const key = `${options.permissionPolicy}:${startedKinds.length}`;
        startedKinds.push(key);
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        gates.set(key, { resolve: release });
        const done = (async () => {
          await gate;
          options.onReplyText("ok");
          return { exitCode: 0 };
        })();
        return {
          driverId: "mock",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true, osSandbox: "native" },
          done,
          cancel: () => release(),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const harnesses = [makeSubCodexHarness(), makeAgyHarness()];
    const executor = new HubExecutor({
      initialHarnesses: harnesses,
      harnessProbe: async () => harnesses,
      driverRegistry: new RunDriverRegistry([gatedDriver]),
    });

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    servers.push(server);

    // A. Start a lead write turn -> /ask must fail fast with 409 already_running.
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "修改代码",
      mode: "auto",
      runnerOverride: { harness: "codex", model: "gpt" },
    });
    await waitFor(() => gates.has("write:0"));

    const conflictRes = await fetch(`${server.url}/api/tasks/${task.id}/consult`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "写锁期间尝试会诊" }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { error?: { message?: string } };
    expect(conflictBody.error?.message).toContain("主程正在修改工作区");

    // Release lead write turn.
    gates.get("write:0")!.resolve();
    await waitFor(() => !executor.isTaskBusy(repoRoot, task.id));

    // B. Start a read-only Plan turn -> /ask succeeds concurrently & GET /api/tasks/:id separates activeRun & activeOracleRun!
    await executor.dispatchTaskTurn(repoRoot, task.id, {
      text: "/plan 规划重构步骤",
      mode: "plan",
      runnerOverride: { harness: "codex", model: "gpt" },
    });
    await waitFor(() => gates.has("plan:1"));

    const okRes = await fetch(`${server.url}/api/tasks/${task.id}/consult`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "与 Plan 并发的只读会诊" }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { runId: string; target: { harness: string } };
    expect(okBody.target.harness).toBe("agy");
    await waitFor(() => gates.has("active_review:2"));

    const detailRes = await fetch(`${server.url}/api/tasks/${task.id}`);
    const detailJson = (await detailRes.json()) as {
      activeRun: { id: string; action: string } | null;
      activeOracleRun: { id: string; action: string; consultationQuestion?: string } | null;
    };
    expect(detailJson.activeRun?.action).toBe("plan");
    expect(detailJson.activeOracleRun?.id).toBe(okBody.runId);
    expect(detailJson.activeOracleRun?.action).toBe("ask");
    expect(detailJson.activeOracleRun?.consultationQuestion).toBe("与 Plan 并发的只读会诊");

    // Stopping oracle by runId cancels ONLY the oracle, leaving Plan lead run alive!
    const stopRes = await fetch(`${server.url}/api/tasks/${task.id}/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: okBody.runId }),
    });
    expect(stopRes.status).toBe(200);
    await waitFor(() => !executor.listActiveRuns(repoRoot).some((r) => r.action === "ask"));
    expect(executor.listActiveRuns(repoRoot).some((r) => r.action === "plan")).toBe(true);

    gates.get("plan:1")!.resolve();
    await waitFor(() => !executor.isTaskBusy(repoRoot, task.id));
    await executor.shutdownAll();
  });

  test("public remote server strictly rejects POST /api/tasks/:id/consult and hides consultation messages", async () => {
    const { repoRoot, hubDir } = makeTempGitRepo();
    await initProject(repoRoot, { name: "RemoteOracleGuard" });
    const task = await createTask(repoRoot, { title: "Remote Task", worktree: { enabled: false } });
    await appendTaskMessage(repoRoot, task.id, {
      role: "assistant",
      text: "VISIBLE_LEAD_REPLY",
    });
    await appendTaskMessage(repoRoot, task.id, {
      role: "system",
      text: "PRIVATE_ORACLE_SUMMARY",
      consultation: {
        id: "ask-remote01",
        oracleHarness: "agy",
        oracleModel: "gemini-4-hydrogen",
        question: "PRIVATE_ORACLE_QUESTION",
        summary: "PRIVATE_ORACLE_SUMMARY",
        markdown: "PRIVATE_ORACLE_BODY",
        consultedAt: Date.now(),
      },
    });

    const proj = registerHubProject(repoRoot).project;
    const host = "127.0.0.1";
    const probe = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    const remoteBase = `http://${host}:${port}`;
    const origin = `https://${host}:${port}`;

    const cli = Bun.spawnSync(
      [
        process.execPath,
        "src/cli/index.ts",
        "remote",
        "enable",
        "--bind",
        host,
        "--peer",
        host,
        "--port",
        String(port),
        "--projects",
        proj.id,
        "--origin",
        origin,
        "--json",
      ],
      { env: { ...process.env, MANGOSTEEN_HUB_DIR: hubDir } },
    );
    expect(cli.exitCode, cli.stderr.toString()).toBe(0);
    const password = JSON.parse(cli.stdout.toString()).password as string;

    const executor = new HubExecutor({
      harnessProbe: async () => [],
      driverRegistry: new RunDriverRegistry([]),
    });
    const server = await startMangosteenServer({
      hubMode: true,
      root: repoRoot,
      port: 0,
      executor,
    });
    servers.push(server);

    const loginRes = await fetch(`${remoteBase}/api/auth/login`, {
      method: "POST",
      headers: {
        origin,
        "x-forwarded-proto": "https",
        "content-type": "application/json",
      },
      body: JSON.stringify({ password }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
    const authHeaders = { origin, "x-forwarded-proto": "https", cookie };

    // Remote reader omits consultation messages.
    const readRes = await fetch(`${remoteBase}/api/tasks/${task.id}?project=${proj.id}`, {
      headers: authHeaders,
    });
    expect(readRes.status).toBe(200);
    const readText = await readRes.text();
    expect(readText).toContain("VISIBLE_LEAD_REPLY");
    expect(readText).not.toContain("PRIVATE_ORACLE");

    // Remote consult endpoint is strictly rejected with 403.
    const consultRes = await fetch(`${remoteBase}/api/tasks/${task.id}/consult?project=${proj.id}`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ question: "try remote ask" }),
    });
    expect(consultRes.status).toBe(403);
  }, 20_000);
});
