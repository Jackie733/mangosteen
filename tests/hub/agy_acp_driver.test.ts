import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { storeDirectAttachment, taskAttachmentsDir } from "../../src/core/attachments.ts";
import {
  createTask,
  createTaskWorktree,
  getTask,
  initProject,
} from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { MAX_ARGV_PROMPT_BYTES } from "../../src/hub/harness_cmd.ts";
import { isOsSandboxAvailable } from "../../src/hub/sandbox_guard.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";

const tempDirs: string[] = [];

// Valid minimal 1x1 PNG bytes (two distinct raster images for multi-update capture & dedup assertions).
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const TINY_PNG_2_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, "base64");

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(): string {
  const dir = makeTempDir("mgs-agy-acp-repo-");
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  Bun.spawnSync(["git", "add", "."], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: dir });
  return dir;
}

function writeMockAgyBinary(binPath: string, traceFilePath: string): void {
  const script = `#!${process.execPath}
import * as fs from "node:fs";

const traceFile = ${JSON.stringify(traceFilePath)};
const mode = process.env.MOCK_AGY_MODE || "ok";
const argv = process.argv.slice(2);

function record(entry: Record<string, unknown>) {
  fs.appendFileSync(traceFile, JSON.stringify(entry) + "\\n", "utf8");
}

record({ event: "spawn", argv });

if (argv[0] !== "acp") {
  process.stderr.write("ERROR: unexpected non-ACP invocation: " + argv.join(" ") + "\\n");
  process.exit(99);
}

if (mode === "crash_handshake") {
  process.stderr.write("simulated ACP handshake crash\\n");
  process.exit(1);
}

const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let nextReqId = 1000;
let pendingPerm: ((res: unknown) => void) | null = null;
let currentModel = "gemini-4-neon";
let currentEffort = "high";
let currentMode = "default";

function buildConfigOptions() {
  if (mode === "missing_models") {
    return [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: currentMode,
        options: [
          { value: "default", name: "Default" },
          { value: "accept-edits", name: "Accept edits" },
          { value: "plan", name: "Plan" },
        ],
      },
    ];
  }
  const effortOptions =
    currentModel === "gemini-4-carbon"
      ? [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ]
      : [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ];
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: effortOptions,
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: currentMode,
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept edits" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];
}

function askPermission(sessionId: string, toolCallId: string, command: string): Promise<unknown> {
  const id = nextReqId++;
  return new Promise((resolve) => {
    pendingPerm = resolve;
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId, kind: "execute", title: "run_command", rawInput: { CommandLine: command } },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      },
    });
  });
}

async function handleMessage(msg: Record<string, unknown>) {
  if (msg.id !== undefined && !msg.method && pendingPerm) {
    const fn = pendingPerm;
    pendingPerm = null;
    fn(msg.result);
    return;
  }

  const method = String(msg.method || "");
  const params = (msg.params || {}) as Record<string, unknown>;
  if (method === "initialize") {
    record({ event: "initialize" });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Mock Antigravity ACP Server", version: "1.6.0" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, load: {}, additionalDirectories: {} },
          _meta: { antigravity: { turnUsage: true } },
        },
      },
    });
    return;
  }

  if (method === "session/new") {
    record({ event: "session/new", additionalDirectories: params.additionalDirectories });
    if (mode === "models_only") {
      currentModel = "gemini-4-neon-high";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "agy-acp-models-only-1",
          models: {
            currentModelId: "gemini-4-neon-high",
            availableModels: [
              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
              { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
              { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
            ],
          },
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: currentMode,
              options: [
                { value: "default", name: "Default" },
                { value: "accept-edits", name: "Accept edits" },
                { value: "plan", name: "Plan" },
              ],
            },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "agy-acp-sess-1",
        ...(mode === "missing_models"
          ? {}
          : {
              models: {
                currentModelId: "gemini-4-neon-high",
                availableModels: [
                  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
                  { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
                ],
              },
            }),
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }

  if (method === "session/resume") {
    record({
      event: "session/resume",
      sessionId: params.sessionId,
      additionalDirectories: params.additionalDirectories,
    });
    if (mode === "resume_empty_obj") {
      // ACP spec allows an empty {} response on successful resume without echoing sessionId.
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    // Deliberately omit sessionId (ACP spec ResumeSessionResponse only needs config/models).
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        models: {
          currentModelId: "gemini-4-carbon-high",
          availableModels: [{ modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" }],
        },
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }

  if (method === "session/set_model") {
    const modelId = String(params.modelId || "");
    record({ event: "set_model", modelId });
    currentModel = modelId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (method === "session/set_config_option") {
    const configId = String(params.configId || "");
    const value = String(params.value || "");
    record({ event: "set_config_option", configId, value });
    if (mode === "models_only" && configId === "model") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Use session/set_model instead" } });
      return;
    }
    if (configId === "model") currentModel = value;
    if (configId === "thought_level") currentEffort = value;
    if (configId === "mode") currentMode = value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: buildConfigOptions() } });
    return;
  }

  if (method === "session/prompt") {
    const sid = String(params.sessionId || "");
    const blocks = Array.isArray(params.prompt) ? (params.prompt as Array<Record<string, unknown>>) : [];
    const textBlock = blocks.find((b) => b.type === "text");
    const promptText = typeof textBlock?.text === "string" ? textBlock.text : "";
    const imageBlocks = blocks.filter((b) => b.type === "image");
    record({
      event: "session/prompt",
      sessionId: sid,
      promptBytes: Buffer.byteLength(promptText, "utf8"),
      imageBlockCount: imageBlocks.length,
      hasTailSentinel: promptText.includes("END_OF_HUGE_PROMPT_SENTINEL"),
      mode: currentMode,
      model: currentModel,
      effort: currentEffort,
    });

    if (mode === "test_permissions") {
      const okPerm = await askPermission(sid, "perm-1", "bun test");
      const pushPerm = await askPermission(sid, "perm-2", "git push origin main");
      record({ event: "permissions", okPerm, pushPerm });
    }

    // Emit realistic tool calls: bash exitCode + media subagent + generated ACP image content.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-bash-1",
          kind: "execute",
          title: "run_command",
          rawInput: { CommandLine: "bun run typecheck" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-bash-1",
          status: "completed",
          rawOutput: "Duration: 1s\\nCommand exited with code 0.\\n$ tsc --noEmit\\n",
        },
      },
    });
    if (mode === "early_tool_images") {
      // Image 1 delivered in initial tool_call; terminal completed update omits content.
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-img-initial",
            kind: "other",
            title: "invoke_subagent",
            rawInput: { TypeName: "image-generator", Prompt: "first image" },
            content: [{ type: "image", mimeType: "image/png", data: ${JSON.stringify(TINY_PNG_BASE64)} }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-img-initial",
            status: "completed",
          },
        },
      });
      // Image 2 delivered in an in_progress tool_call_update (and repeated once); terminal completed omits content.
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-img-progress",
            kind: "other",
            title: "image_gen",
            rawInput: { Prompt: "second image" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-img-progress",
            status: "in_progress",
            content: [{ type: "image", mimeType: "image/png", data: ${JSON.stringify(TINY_PNG_2_BASE64)} }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-img-progress",
            status: "completed",
          },
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-media-1",
            kind: "other",
            title: "invoke_subagent",
            rawInput: { TypeName: "image-generator", Prompt: "draw logo" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-media-1",
            status: "completed",
            content: [{ type: "image", mimeType: "image/png", data: ${JSON.stringify(TINY_PNG_BASE64)} }],
          },
        },
      });
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "checking workspace" },
        },
      },
    });

    const reply =
      currentMode === "plan" && promptText.includes("subject")
        ? JSON.stringify({ subject: "feat: ACP delivery summary", body: "- verified via agy acp" })
        : "AGY_ACP_OK model=" + currentModel + " effort=" + currentEffort + " mode=" + currentMode;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: reply },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "usage_update",
          used: 13087,
          size: 1048576,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 13053,
                outputTokens: 34,
                cachedReadTokens: 1000,
                cachedWriteTokens: 0,
                thoughtTokens: 30,
                totalTokens: 13087,
              },
            },
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 13053,
          outputTokens: 34,
          cachedReadTokens: 1000,
          cachedWriteTokens: 0,
          thoughtTokens: 30,
          totalTokens: 13087,
        },
      },
    });
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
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
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "high",
        effortVariants: {
          low: "gemini-4-neon-low",
          medium: "gemini-4-neon-medium",
          high: "gemini-4-neon-high",
          xhigh: "gemini-4-neon-xhigh",
        },
      },
      {
        id: "gemini-4-carbon",
        label: "Gemini 4 Carbon",
        tier: "sota",
        source: "detected",
        supportedEfforts: ["low", "medium", "high"],
        defaultEffort: "high",
        effortVariants: {
          low: "gemini-4-carbon-low",
          medium: "gemini-4-carbon-medium",
          high: "gemini-4-carbon-high",
        },
      },
    ],
  };
}

async function waitForIdle(executor: HubExecutor, repoRoot: string, taskId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (executor.isTaskBusy(repoRoot, taskId) && Date.now() < deadline) {
    await Bun.sleep(30);
  }
  expect(executor.isTaskBusy(repoRoot, taskId)).toBe(false);
}

function readTraceRecords(traceFile: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(traceFile)) return [];
  return fs
    .readFileSync(traceFile, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(() => {
  delete process.env.MOCK_AGY_MODE;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("AGY ACP end-to-end driver (zero legacy fallback)", () => {
  test("delivers >200KiB prompts without truncation, refreshes configOptions, passes images & extraDirs, deduplicates thoughtTokens, and resumes cleanly", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-agy-bin-");
    const mockBin = path.join(binDir, "mock-agy");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockAgyBinary(mockBin, traceFile);

    await initProject(repo, {
      name: "AgyAcpRepo",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });
    const task = await createTask(repo, { title: "AGY ACP lifecycle" });
    await createTaskWorktree(repo, task.id);

    const savedImage = storeDirectAttachment(taskAttachmentsDir(repo, task.id), {
      name: "input.png",
      bytes: TINY_PNG_BYTES,
      source: "user",
    }).meta;

    const executor = new HubExecutor({ initialHarnesses: [makeAgyHarness(mockBin)] });
    try {
      // Prompt intentionally exceeds MAX_ARGV_PROMPT_BYTES * 2 to prove zero argv truncation.
      const hugePayload = `${"X".repeat(MAX_ARGV_PROMPT_BYTES * 2 + 4096)}\nEND_OF_HUGE_PROMPT_SENTINEL`;
      await executor.dispatchTaskTurn(repo, task.id, {
        text: hugePayload,
        attachments: [savedImage],
        // Request xhigh on gemini-4-carbon (only supports low/medium/high) -> clamps to high after model refresh!
        runnerOverride: { harness: "agy", model: "gemini-4-carbon", reasoningEffort: "xhigh" },
      });
      await waitForIdle(executor, repo, task.id);

      const afterTurn1 = getTask(repo, task.id).state;
      const run1 = afterTurn1.runs[0]!;
      expect(run1.status).toBe("succeeded");
      expect(run1.nativeSessionId).toBe("agy-acp-sess-1");
      expect(run1.usage).toEqual({
        inputTokens: 13053,
        uncachedInputTokens: 12053,
        cacheReadTokens: 1000,
        cacheWriteTokens: 0,
        outputTokens: 4,
        reasoningTokens: 30,
        totalTokens: 13087,
      });

      const assistant1 = afterTurn1.messages.find((m) => m.role === "assistant");
      expect(assistant1?.text).toContain("AGY_ACP_OK model=gemini-4-carbon effort=high mode=accept-edits");
      // ACP image content returned by media subagent was ingested as an assistant attachment.
      expect(assistant1?.attachments?.length).toBeGreaterThanOrEqual(1);

      // Verify structured trace captured bash exitCode=0 and media tool category.
      const trace1 = executor.readRunTrace(repo, task.id, run1.id).events;
      const bashEnd = trace1.find((ev) => ev.type === "tool.end" && ev.callId === "tc-bash-1");
      expect(bashEnd?.type).toBe("tool.end");
      if (bashEnd?.type === "tool.end") {
        expect(bashEnd.exitCode).toBe(0);
        expect(bashEnd.isError).toBeUndefined();
      }
      const mediaEnd = trace1.find((ev) => ev.type === "tool.end" && ev.callId === "tc-media-1");
      expect(mediaEnd?.type).toBe("tool.end");
      if (mediaEnd?.type === "tool.end") {
        expect(mediaEnd.category).toBe("media");
      }

      const records1 = readTraceRecords(traceFile);
      const spawn1 = records1.find((r) => r.event === "spawn");
      expect((spawn1?.argv as string[])[0]).toBe("acp");
      expect(spawn1?.argv).toContain("--add-dir");
      expect(spawn1?.argv).not.toContain("--dangerously-skip-permissions");
      expect(spawn1?.argv).not.toContain("--disable-slash-commands");

      const new1 = records1.find((r) => r.event === "session/new");
      expect(Array.isArray(new1?.additionalDirectories)).toBe(true);
      expect((new1?.additionalDirectories as string[]).length).toBe(1);

      const prompt1 = records1.find((r) => r.event === "session/prompt");
      expect(Number(prompt1?.promptBytes)).toBeGreaterThan(MAX_ARGV_PROMPT_BYTES * 2);
      expect(prompt1?.hasTailSentinel).toBe(true);
      expect(prompt1?.imageBlockCount).toBe(1);

      // Turn 2: native session/resume WITHOUT echoed sessionId + permission policy (allow bun test, reject git push).
      process.env.MOCK_AGY_MODE = "test_permissions";
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "继续执行检查",
        runnerOverride: { harness: "agy", model: "gemini-4-carbon", reasoningEffort: "high" },
      });
      await waitForIdle(executor, repo, task.id);

      const afterTurn2 = getTask(repo, task.id).state;
      const run2 = afterTurn2.runs[1]!;
      expect(run2.status).toBe("succeeded");
      expect(run2.handoffMode).toBe("native_resume");
      expect(run2.nativeSessionId).toBe("agy-acp-sess-1");

      const records2 = readTraceRecords(traceFile);
      const resumeRec = records2.find((r) => r.event === "session/resume");
      expect(resumeRec?.sessionId).toBe("agy-acp-sess-1");
      // Critical P1 regression check: session/new must NOT have been called a second time when resume omits sessionId.
      expect(records2.filter((r) => r.event === "session/new")).toHaveLength(1);
      const prompts = records2.filter((r) => r.event === "session/prompt");
      expect(prompts[1]?.sessionId).toBe("agy-acp-sess-1");
      const permRec = records2.find((r) => r.event === "permissions") as
        | { okPerm?: { outcome?: { optionId?: string } }; pushPerm?: { outcome?: { optionId?: string } } }
        | undefined;
      expect(permRec?.okPerm?.outcome?.optionId).toBe("allow_once");
      expect(permRec?.pushPerm?.outcome?.optionId).toBe("reject_once");

      // Turn 3: ACP spec allows empty `{}` response on successful resume — must still preserve native_resume & sessionId!
      process.env.MOCK_AGY_MODE = "resume_empty_obj";
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "确认空回执续聊",
        runnerOverride: { harness: "agy", model: "gemini-4-carbon", reasoningEffort: "high" },
      });
      await waitForIdle(executor, repo, task.id);
      const afterTurn3 = getTask(repo, task.id).state;
      const run3 = afterTurn3.runs[2]!;
      expect(run3.status).toBe("succeeded");
      expect(run3.handoffMode).toBe("native_resume");
      expect(run3.nativeSessionId).toBe("agy-acp-sess-1");
      const records3 = readTraceRecords(traceFile);
      expect(records3.filter((r) => r.event === "session/new")).toHaveLength(1);
      expect(records3.filter((r) => r.event === "session/prompt").at(-1)?.sessionId).toBe("agy-acp-sess-1");

      // Summarize action runs via ACP in plan mode (when OS sandbox is available on host).
      if (isOsSandboxAvailable()) {
        process.env.MOCK_AGY_MODE = "ok";
        const worktreePath = getTask(repo, task.id).state.worktree.path!;
        fs.writeFileSync(path.join(worktreePath, "index.ts"), "export const v = 2;\n", "utf8");
        const suggestion = await executor.summarizeDelivery(repo, task.id, {
          target: { harness: "agy", model: "gemini-4-carbon" },
        });
        expect(suggestion.source).toBe("model");
        expect(suggestion.subject).toBe("feat: ACP delivery summary");
      }
    } finally {
      await executor.shutdownAll();
    }
  }, 20_000);

  test("fails fast on missing AGY model catalog and on handshake crash with ZERO headless fallback", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-agy-fail-");
    const mockBin = path.join(binDir, "mock-agy");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockAgyBinary(mockBin, traceFile);

    await initProject(repo, {
      name: "AgyFailRepo",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const executor = new HubExecutor({ initialHarnesses: [makeAgyHarness(mockBin)] });
    try {
      // Case 1: session/new returns no model catalog (e.g. proxy/auth glitch) -> must fail fast, NOT return fake exit 0!
      const task1 = await createTask(repo, { title: "Missing models" });
      await createTaskWorktree(repo, task1.id);
      process.env.MOCK_AGY_MODE = "missing_models";
      await executor.dispatchTaskTurn(repo, task1.id, {
        text: "hello",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      await waitForIdle(executor, repo, task1.id);

      const state1 = getTask(repo, task1.id).state;
      expect(state1.runs).toHaveLength(1);
      expect(state1.runs[0]?.status).toBe("failed");
      expect(state1.runs[0]?.errorSummary).toContain("无法加载可用模型目录");
      // Confirmed: never fell back to headless or dispatched session/prompt.
      const recs1 = readTraceRecords(traceFile);
      expect(recs1.filter((r) => r.event === "spawn")).toHaveLength(1);
      expect(recs1.filter((r) => r.event === "session/prompt")).toHaveLength(0);

      // Case 2: ACP crashes during initialize handshake -> must fail with ZERO headless fallback retry!
      const task2 = await createTask(repo, { title: "Handshake crash" });
      await createTaskWorktree(repo, task2.id);
      process.env.MOCK_AGY_MODE = "crash_handshake";
      await executor.dispatchTaskTurn(repo, task2.id, {
        text: "hello",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      await waitForIdle(executor, repo, task2.id);

      const state2 = getTask(repo, task2.id).state;
      expect(state2.runs).toHaveLength(1);
      expect(state2.runs[0]?.status).toBe("failed");
      const recs2 = readTraceRecords(traceFile);
      // Only 2 total spawns across both tasks (1 per task, zero headless retries).
      expect(recs2.filter((r) => r.event === "spawn")).toHaveLength(2);
      expect(recs2.every((r) => r.event !== "spawn" || (r.argv as string[])[0] === "acp")).toBe(true);
    } finally {
      await executor.shutdownAll();
    }
  }, 20_000);

  test("handles models-only ACP sessions via session/set_model + currentModelId and captures pre-terminal tool images", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-agy-models-only-");
    const mockBin = path.join(binDir, "mock-agy");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockAgyBinary(mockBin, traceFile);

    await initProject(repo, {
      name: "AgyModelsOnlyRepo",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const executor = new HubExecutor({ initialHarnesses: [makeAgyHarness(mockBin)] });
    try {
      // Case 1: Models-only ACP session (no `model` configOption) switches via `session/set_model`.
      const task1 = await createTask(repo, { title: "Models-only switch" });
      await createTaskWorktree(repo, task1.id);
      process.env.MOCK_AGY_MODE = "models_only";
      await executor.dispatchTaskTurn(repo, task1.id, {
        text: "use carbon high",
        runnerOverride: { harness: "agy", model: "gemini-4-carbon", reasoningEffort: "high" },
      });
      await waitForIdle(executor, repo, task1.id);

      const state1 = getTask(repo, task1.id).state;
      expect(state1.runs[0]?.status).toBe("succeeded");
      expect(state1.runs[0]?.effectiveModel).toBe("gemini-4-carbon-high");
      expect(state1.runs[0]?.modelFallback).toBeUndefined();
      expect(state1.messages.find((m) => m.role === "assistant")?.text).toContain("model=gemini-4-carbon-high");

      const recs1 = readTraceRecords(traceFile);
      expect(recs1.some((r) => r.event === "set_model" && r.modelId === "gemini-4-carbon-high")).toBe(true);
      expect(recs1.some((r) => r.event === "set_config_option" && r.configId === "model")).toBe(false);

      // Case 2: Models-only session with unsupported target model reports currentModelId from `models.currentModelId` + modelFallback.
      const task2 = await createTask(repo, { title: "Models-only fallback" });
      await createTaskWorktree(repo, task2.id);
      process.env.MOCK_AGY_MODE = "models_only";
      await executor.dispatchTaskTurn(repo, task2.id, {
        text: "use unknown model",
        runnerOverride: { harness: "agy", model: "nonexistent-model" },
      });
      await waitForIdle(executor, repo, task2.id);

      const state2 = getTask(repo, task2.id).state;
      expect(state2.runs[0]?.status).toBe("succeeded");
      expect(state2.runs[0]?.effectiveModel).toBe("gemini-4-neon-high");
      expect(state2.runs[0]?.modelFallback).toBe(true);

      // Case 3: Images emitted in initial `tool_call` and `in_progress` `tool_call_update` (omitted on `completed`) are both captured!
      const task3 = await createTask(repo, { title: "Early tool images" });
      await createTaskWorktree(repo, task3.id);
      process.env.MOCK_AGY_MODE = "early_tool_images";
      await executor.dispatchTaskTurn(repo, task3.id, {
        text: "generate two images",
        runnerOverride: { harness: "agy", model: "gemini-4-carbon", reasoningEffort: "high" },
      });
      await waitForIdle(executor, repo, task3.id);

      const state3 = getTask(repo, task3.id).state;
      expect(state3.runs[0]?.status).toBe("succeeded");
      const assistant3 = state3.messages.find((m) => m.role === "assistant");
      expect(assistant3?.attachments).toHaveLength(2);
    } finally {
      await executor.shutdownAll();
    }
  }, 20_000);
});
