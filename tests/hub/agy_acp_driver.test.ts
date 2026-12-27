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
import type { HarnessInfo } from "../../src/hub/types.ts";

const HUGE_PROMPT_THRESHOLD = 96 * 1024;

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
const mode = fs.existsSync(traceFile + ".mode") ? fs.readFileSync(traceFile + ".mode", "utf8") : process.env.MOCK_AGY_MODE || "ok";
const argv = process.argv.slice(2);

function record(entry: Record<string, unknown>) {
  fs.appendFileSync(traceFile, JSON.stringify(entry) + "\\n", "utf8");
}

record({ event: "spawn", argv });
const spawnCount = fs.readFileSync(traceFile, "utf8").split("\\n").filter((l) => l.includes('"event":"spawn"')).length;
const isMissingModelsThisSpawn = mode === "missing_models" || (mode === "missing_models_once" && spawnCount === 1);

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
let pendingElicit: ((res: unknown) => void) | null = null;
let activeCancelPrompt: { id: unknown; sid: string; callId: string } | null = null;
let promptCallCount = 0;
let currentModel = "gemini-4-neon";
let currentEffort = "high";
let currentMode = "default";

function buildConfigOptions() {
  if (isMissingModelsThisSpawn) {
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
  if (msg.id !== undefined && !msg.method && pendingElicit) {
    const fn = pendingElicit;
    pendingElicit = null;
    fn(msg.result);
    return;
  }

  const method = String(msg.method || "");
  const params = (msg.params || {}) as Record<string, unknown>;
  if (method === "session/cancel") {
    record({ event: "session/cancel", sessionId: params.sessionId });
    if (activeCancelPrompt) {
      const { id, sid, callId } = activeCancelPrompt;
      activeCancelPrompt = null;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            name: "ask_question",
            status: "failed",
            kind: "other",
            title: "Run ask_question",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id,
        result: { stopReason: "cancelled" },
      });
    }
    return;
  }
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
          _meta: {
            antigravity: {
              turnUsage: true,
              ...(mode === "slash_commands" ? { systemPrompt: { append: true } } : {}),
            },
          },
        },
      },
    });
    return;
  }

  if (method === "session/new") {
    record({
      event: "session/new",
      additionalDirectories: params.additionalDirectories,
      meta: params._meta,
    });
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
        ...(isMissingModelsThisSpawn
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
    if (mode === "slash_commands") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "agy-acp-sess-1",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "goal", description: "Run until the goal is finished." },
              { name: "usage", description: "Show session token usage and quota." },
              { name: "custom-probe", description: "Dynamic command advertised at runtime." },
              { name: "compact", description: "Compact conversation" },
              { name: "swarm", description: "Run a swarm" },
              { name: "schedule", description: "Schedule a timer" },
            ],
          },
        },
      });
    }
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
    if (mode === "slash_commands") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "agy-acp-sess-1",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "goal", description: "Run until the goal is finished." },
              { name: "usage", description: "Show session token usage and quota." },
              { name: "custom-probe", description: "Dynamic command advertised at runtime." },
              { name: "compact", description: "Compact conversation" },
              { name: "swarm", description: "Run a swarm" },
              { name: "schedule", description: "Schedule a timer" },
            ],
          },
        },
      });
    }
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
      promptText: mode === "slash_commands" ? promptText : undefined,
      imageBlockCount: imageBlocks.length,
      hasTailSentinel: promptText.includes("END_OF_HUGE_PROMPT_SENTINEL"),
      mode: currentMode,
      model: currentModel,
      effort: currentEffort,
    });

    if (mode === "ask_question_bridge" || mode === "ask_question_steer") {
      promptCallCount += 1;
      if (promptCallCount === 1) {
        const questions = [
          {
            is_multi_select: false,
            question: "归档入口放哪里？",
            options: ["(Recommended) 顶部按钮旁", "底部工具栏"],
          },
          {
            is_multi_select: true,
            question: "还要附带哪些优化？",
            options: ["(Recommended) 隐藏空项目", "显示返回活跃按钮"],
          },
        ];
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-ask-1",
              name: "ask_question",
              status: "in_progress",
              kind: "other",
              title: "Run ask_question",
              rawInput: { questions },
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
              toolCallId: "tc-ask-1",
              name: "ask_question",
              status: "pending",
              kind: "other",
              title: "Run ask_question",
              rawInput: { questions },
            },
          },
        });
        activeCancelPrompt = { id: msg.id, sid, callId: "tc-ask-1" };
        return;
      }
      record({ event: "ask_question_followup", promptText });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "FOLLOWUP_OK: " + promptText },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (mode === "ask_question_native") {
      const questions = [
        { is_multi_select: false, question: "选择协议？", options: ["(Recommended) ACP", "REST"] },
      ];
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-ask-native",
            name: "ask_question",
            status: "pending",
            kind: "other",
            title: "Run ask_question",
            rawInput: { questions },
          },
        },
      });
      const elicitRes = await new Promise((resolve) => {
        pendingElicit = resolve;
        send({
          jsonrpc: "2.0",
          id: nextReqId++,
          method: "elicitation/create",
          params: {
            toolCallId: "tc-ask-native",
            mode: "form",
            message: "选择协议？",
            requestedSchema: {
              type: "object",
              properties: {
                proto: { type: "string", title: "选择协议？", enum: ["(Recommended) ACP", "REST"] },
              },
              required: ["proto"],
            },
          },
        });
      });
      record({ event: "native_elicitation_result", elicitRes });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-ask-native",
            status: "completed",
            rawOutput: JSON.stringify(elicitRes),
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "NATIVE_OK" },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (mode === "ask_question_late_native") {
      // Tool 1 goes pending -> wait past 200ms debounce so synthetic fires -> Tool 2 starts pending ->
      // late native elicitation/create arrives for Tool 1 -> must supersede Tool 1 synthetic WITHOUT clearing Tool 2 timer!
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-ask-late-1",
            name: "ask_question",
            status: "pending",
            kind: "other",
            title: "Run ask_question",
            rawInput: {
              questions: [
                { is_multi_select: false, question: "第一题协议？", options: ["ACP", "REST"] },
              ],
            },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 270));
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-ask-other-2",
            name: "ask_question",
            status: "pending",
            kind: "other",
            title: "Run ask_question",
            rawInput: {
              questions: [
                { is_multi_select: false, question: "第二题端口？", options: ["4318", "8080"] },
              ],
            },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      const elicitRes = await new Promise((resolve) => {
        pendingElicit = resolve;
        send({
          jsonrpc: "2.0",
          id: nextReqId++,
          method: "elicitation/create",
          params: {
            toolCallId: "tc-ask-late-1",
            mode: "form",
            message: "第一题原生确认？",
            requestedSchema: {
              type: "object",
              properties: {
                proto: { type: "string", title: "第一题原生确认？", enum: ["ACP", "REST"] },
              },
              required: ["proto"],
            },
          },
        });
      });
      record({ event: "late_native_result", elicitRes });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc-ask-late-1", status: "completed", rawOutput: "done" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc-ask-other-2", status: "completed", rawOutput: "done" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LATE_NATIVE_OK" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (mode === "ask_question_tool_ended") {
      // Tool goes pending -> synthetic card registers after 200ms -> tool completes on its own while prompt continues.
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-ask-end-1",
            name: "ask_question",
            status: "pending",
            kind: "other",
            title: "Run ask_question",
            rawInput: {
              questions: [
                { is_multi_select: false, question: "会自动结束的提问？", options: ["是", "否"] },
              ],
            },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 280));
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-ask-end-1",
            status: "completed",
            rawOutput: "auto_completed_by_server",
          },
        },
      });
      await new Promise((r) => setTimeout(r, 200));
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ENDED_TOOL_OK" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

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

    // Exercise protocol resume on a cold process with unchanged launch configuration.
    const executor = new HubExecutor({
      initialHarnesses: [makeAgyHarness(mockBin)], workerPoolOptions: { enabledHarnesses: new Set() },
    });
    try {
      // Prompt intentionally exceeds HUGE_PROMPT_THRESHOLD * 2 to prove zero argv truncation.
      const hugePayload = `${"X".repeat(HUGE_PROMPT_THRESHOLD * 2 + 4096)}\nEND_OF_HUGE_PROMPT_SENTINEL`;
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
      expect(Number(prompt1?.promptBytes)).toBeGreaterThan(HUGE_PROMPT_THRESHOLD * 2);
      expect(prompt1?.hasTailSentinel).toBe(true);
      expect(prompt1?.imageBlockCount).toBe(1);

      // Turn 2: native session/resume WITHOUT echoed sessionId + permission policy (allow bun test, reject git push).
      fs.writeFileSync(traceFile + ".mode", "test_permissions");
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
      // Local high-trust default allows git push in write mode (only blocked under MANGOSTEEN_UNTRUSTED_SANDBOX=1).
      expect(permRec?.pushPerm?.outcome?.optionId).toBe("allow_once");

      // Turn 3: ACP spec allows empty `{}` response on successful resume — must still preserve native_resume & sessionId!
      fs.writeFileSync(traceFile + ".mode", "resume_empty_obj");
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

      // Summarize action runs via ACP cleanly in local high-trust mode.
      fs.writeFileSync(traceFile + ".mode", "ok");
      const worktreePath = getTask(repo, task.id).state.worktree.path!;
      fs.writeFileSync(path.join(worktreePath, "index.ts"), "export const v = 2;\n", "utf8");
      const suggestion = await executor.summarizeDelivery(repo, task.id, {
        target: { harness: "agy", model: "gemini-4-carbon" },
      });
      expect(suggestion.source).toBe("model");
      expect(suggestion.subject).toBe("feat: ACP delivery summary");
    } finally {
      await executor.shutdownAll();
    }
  }, 20_000);

  test("retries transient AGY ACP handshake failure once with backoff and NEVER falls back to headless", async () => {
    const prevRetryMs = process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS;
    process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS = "10";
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
      // Case 1: persistent missing model catalog -> retries once via ACP, then fails cleanly with ZERO headless fallback.
      const task1 = await createTask(repo, { title: "Missing models" });
      await createTaskWorktree(repo, task1.id);
      process.env.MOCK_AGY_MODE = "missing_models";
      await executor.dispatchTaskTurn(repo, task1.id, {
        text: "hello",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      await waitForIdle(executor, repo, task1.id);

      const state1 = getTask(repo, task1.id).state;
      expect(state1.runs).toHaveLength(2);
      expect(state1.runs[0]?.status).toBe("failed");
      expect(state1.runs[0]?.handshakeFailed).toBe(true);
      expect(state1.runs[1]?.status).toBe("failed");
      expect(state1.runs[1]?.handshakeFailed).toBe(true);
      expect(state1.runs[1]?.parentRunId).toBe(state1.runs[0]?.id);
      expect(state1.runs[1]?.errorSummary).toContain("无法加载可用模型目录");
      const recs1 = readTraceRecords(traceFile);
      expect(recs1.filter((r) => r.event === "spawn")).toHaveLength(2);
      expect(recs1.filter((r) => r.event === "session/prompt")).toHaveLength(0);

      // Case 2: persistent ACP crash during initialize handshake -> retries once via ACP, ZERO headless fallback.
      const task2 = await createTask(repo, { title: "Handshake crash" });
      await createTaskWorktree(repo, task2.id);
      process.env.MOCK_AGY_MODE = "crash_handshake";
      await executor.dispatchTaskTurn(repo, task2.id, {
        text: "hello",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      await waitForIdle(executor, repo, task2.id);

      const state2 = getTask(repo, task2.id).state;
      expect(state2.runs).toHaveLength(2);
      expect(state2.runs[1]?.status).toBe("failed");
      expect(state2.runs[1]?.handshakeFailed).toBe(true);
      const recs2 = readTraceRecords(traceFile);
      expect(recs2.filter((r) => r.event === "spawn")).toHaveLength(4);
      expect(recs2.every((r) => r.event !== "spawn" || (r.argv as string[])[0] === "acp")).toBe(true);

      // Case 3: transient missing_models on attempt #1 recovers transparently on retry #2 without failing the turn.
      const traceFile3 = path.join(binDir, "trace-recover.jsonl");
      const mockBin3 = path.join(binDir, "mock-agy-recover");
      writeMockAgyBinary(mockBin3, traceFile3);
      const execRecover = new HubExecutor({ initialHarnesses: [makeAgyHarness(mockBin3)] });
      try {
        const task3 = await createTask(repo, { title: "Transient handshake recovery" });
        await createTaskWorktree(repo, task3.id);
        process.env.MOCK_AGY_MODE = "missing_models_once";
        await execRecover.dispatchTaskTurn(repo, task3.id, {
          text: "recover smoothly",
          runnerOverride: { harness: "agy", model: "gemini-4-neon" },
        });
        await waitForIdle(execRecover, repo, task3.id);

        const state3 = getTask(repo, task3.id).state;
        expect(state3.runs).toHaveLength(2);
        expect(state3.runs[0]?.status).toBe("failed");
        expect(state3.runs[0]?.handshakeFailed).toBe(true);
        expect(state3.runs[1]?.status).toBe("succeeded");
        expect(state3.attentionReason).toBeNull();
        expect(state3.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
        const recs3 = readTraceRecords(traceFile3);
        expect(recs3.filter((r) => r.event === "spawn")).toHaveLength(2);
        expect(recs3.filter((r) => r.event === "session/prompt")).toHaveLength(1);
      } finally {
        await execRecover.shutdownAll();
      }
    } finally {
      if (prevRetryMs === undefined) delete process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS;
      else process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS = prevRetryMs;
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

      // A stale catalog entry must also fail closed when the protocol refuses the target.
      const task2 = await createTask(repo, { title: "Models-only fallback" });
      await createTaskWorktree(repo, task2.id);
      const before = readTraceRecords(traceFile).filter(r => r.event === "session/prompt").length;
      const stale = makeAgyHarness(mockBin);
      stale.models.push({ id: "nonexistent-model", tier: "balanced", source: "detected" });
      const staleExecutor = new HubExecutor({ initialHarnesses: [stale] });
      try {
        await staleExecutor.dispatchTaskTurn(repo, task2.id, {
          text: "use unknown model",
          runnerOverride: { harness: "agy", model: "nonexistent-model" },
        });
        await waitForIdle(staleExecutor, repo, task2.id);
        const run = getTask(repo, task2.id).state.runs[0]!;
        expect(run.status).toBe("failed");
        expect(run.errorSummary).toContain("无法使用指定模型");
        expect(readTraceRecords(traceFile).filter(r => r.event === "session/prompt")).toHaveLength(before);
      } finally {
        await staleExecutor.shutdownAll();
      }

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

  test("bridges AGY ask_question pending tool into ElicitationBroker with native-first debounce and steer supersede", async () => {
    const repo = makeTempGitRepo();
    const binDir = makeTempDir("mgs-agy-askq-");
    const mockBin = path.join(binDir, "mock-agy");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockAgyBinary(mockBin, traceFile);

    await initProject(repo, {
      name: "AgyAskQuestionRepo",
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const executor = new HubExecutor({ initialHarnesses: [makeAgyHarness(mockBin)] });
    try {
      // Case 1: AGY v1.6.0 ask_question pending without elicitation/create -> bridged to ElicitationBroker -> cancel+continue on same session.
      const task1 = await createTask(repo, { title: "AGY ask_question bridge" });
      await createTaskWorktree(repo, task1.id);
      process.env.MOCK_AGY_MODE = "ask_question_bridge";
      await executor.dispatchTaskTurn(repo, task1.id, {
        text: "refactor sidebar",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });

      const deadline1 = Date.now() + 8_000;
      let pendingItem = executor.listPendingElicitations(repo)[0];
      while (!pendingItem && Date.now() < deadline1) {
        await new Promise((r) => setTimeout(r, 40));
        pendingItem = executor.listPendingElicitations(repo)[0];
      }
      expect(pendingItem).toBeDefined();
      expect(pendingItem!.source).toBe("acp_tool_question");
      expect(pendingItem!.fields).toHaveLength(2);
      expect(pendingItem!.fields[0]!.kind).toBe("single_select");
      expect(pendingItem!.fields[0]!.options?.[0]).toEqual({
        value: "(Recommended) 顶部按钮旁",
        label: "顶部按钮旁",
        recommended: true,
      });
      expect(pendingItem!.fields[1]!.kind).toBe("multi_select");

      executor.resolveElicitation(pendingItem!.runId, pendingItem!.elicitationId, {
        action: "accept",
        content: {
          q_1: "(Recommended) 顶部按钮旁",
          q_2: ["(Recommended) 隐藏空项目", "显示返回活跃按钮"],
          q_2_custom: "顺便加快捷键提示",
        },
      });
      await waitForIdle(executor, repo, task1.id);

      const state1 = getTask(repo, task1.id).state;
      expect(state1.runs[0]?.status).toBe("succeeded");
      const reply1 = state1.messages.find((m) => m.role === "assistant")?.text ?? "";
      expect(reply1).toContain("FOLLOWUP_OK:");
      expect(reply1).toContain("顶部按钮旁");
      expect(reply1).toContain("顺便加快捷键提示");

      // The cancelled ask_question tool step must be recorded as done (not error) with Q&A summary.
      const trace1 = executor.readRunTrace(repo, task1.id, state1.runs[0]!.id);
      const askEnd = trace1.events.find((e) => e.type === "tool.end" && e.callId === "tc-ask-1");
      expect(askEnd?.type).toBe("tool.end");
      if (askEnd?.type === "tool.end") {
        expect(askEnd.isError).toBeUndefined();
        expect(askEnd.output).toContain("顶部按钮旁");
      }

      // Case 2: Native elicitation/create arriving within debounce supersedes synthetic bridge (exactly 1 elicitation).
      const task2 = await createTask(repo, { title: "AGY native elicitation first" });
      await createTaskWorktree(repo, task2.id);
      process.env.MOCK_AGY_MODE = "ask_question_native";
      await executor.dispatchTaskTurn(repo, task2.id, {
        text: "pick protocol",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });

      const deadline2 = Date.now() + 8_000;
      let nativeItem = executor.listPendingElicitations(repo)[0];
      while (!nativeItem && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 30));
        nativeItem = executor.listPendingElicitations(repo)[0];
      }
      // Wait beyond 200ms debounce to confirm synthetic bridge did NOT fire a duplicate.
      await new Promise((r) => setTimeout(r, 280));
      expect(executor.listPendingElicitations(repo)).toHaveLength(1);
      expect(nativeItem!.source).toBe("acp_elicitation");
      expect(nativeItem!.fields[0]!.options?.[0]?.recommended).toBe(true);
      executor.resolveElicitation(nativeItem!.runId, nativeItem!.elicitationId, {
        action: "accept",
        content: { proto: "(Recommended) ACP" },
      });
      await waitForIdle(executor, repo, task2.id);
      expect(getTask(repo, task2.id).state.messages.find((m) => m.role === "assistant")?.text).toContain("NATIVE_OK");

      // Case 3: Direct user steer while synthetic ask_question is pending cancels the card cleanly.
      const task3 = await createTask(repo, { title: "AGY ask_question steer override" });
      await createTaskWorktree(repo, task3.id);
      process.env.MOCK_AGY_MODE = "ask_question_steer";
      await executor.dispatchTaskTurn(repo, task3.id, {
        text: "ask then steer",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      const deadline3 = Date.now() + 8_000;
      while (executor.listPendingElicitations(repo).length === 0 && Date.now() < deadline3) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(executor.listPendingElicitations(repo)).toHaveLength(1);
      const steerRes = await executor.dispatchTaskTurn(repo, task3.id, {
        text: "直接按底部工具栏实现",
        dispatch: "steer",
      });
      expect(steerRes.kind).toBe("steered");
      expect(executor.listPendingElicitations(repo)).toHaveLength(0);
      await waitForIdle(executor, repo, task3.id);
      const reply3 = getTask(repo, task3.id).state.messages.find((m) => m.role === "assistant")?.text ?? "";
      expect(reply3).toContain("直接按底部工具栏实现");

      // Case 4 (P1-2): Late native elicitation/create arriving AFTER 200ms debounce supersedes the matching
      // synthetic question without leaving a duplicate or clearing timers for unrelated tool calls.
      const task4 = await createTask(repo, { title: "AGY late native supersedes synthetic" });
      await createTaskWorktree(repo, task4.id);
      process.env.MOCK_AGY_MODE = "ask_question_late_native";
      await executor.dispatchTaskTurn(repo, task4.id, {
        text: "late native test",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      const deadline4 = Date.now() + 8_000;
      let sawNativeAndUnrelated = false;
      let nativeForLate: ReturnType<typeof executor.listPendingElicitations>[number] | undefined;
      while (Date.now() < deadline4) {
        const pendingList = executor.listPendingElicitations(repo);
        const tool1Items = pendingList.filter((e) => e.toolCallId === "tc-ask-late-1");
        const tool2Items = pendingList.filter((e) => e.toolCallId === "tc-ask-other-2");
        if (tool1Items.length === 1 && tool1Items[0]!.source === "acp_elicitation" && tool2Items.length === 1) {
          sawNativeAndUnrelated = true;
          nativeForLate = tool1Items[0]!;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(sawNativeAndUnrelated).toBe(true);
      expect(nativeForLate).toBeDefined();
      // Confirm no duplicate synthetic request remains for tc-ask-late-1.
      expect(executor.listPendingElicitations(repo).filter((e) => e.toolCallId === "tc-ask-late-1")).toHaveLength(1);
      executor.resolveElicitation(nativeForLate!.runId, nativeForLate!.elicitationId, {
        action: "accept",
        content: { proto: "ACP" },
      });
      await waitForIdle(executor, repo, task4.id);
      expect(getTask(repo, task4.id).state.messages.find((m) => m.role === "assistant")?.text).toContain("LATE_NATIVE_OK");
      expect(executor.listPendingElicitations(repo)).toHaveLength(0);

      // Case 5 (P1-3): An ended ACP ask_question tool invalidates its already-registered synthetic broker item
      // so the stale card disappears and cannot cancel/steer the active prompt.
      const task5 = await createTask(repo, { title: "AGY ended tool invalidates synthetic" });
      await createTaskWorktree(repo, task5.id);
      process.env.MOCK_AGY_MODE = "ask_question_tool_ended";
      await executor.dispatchTaskTurn(repo, task5.id, {
        text: "ended tool test",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      const deadline5 = Date.now() + 8_000;
      let staleItem: ReturnType<typeof executor.listPendingElicitations>[number] | undefined;
      while (!staleItem && Date.now() < deadline5) {
        staleItem = executor.listPendingElicitations(repo).find((e) => e.toolCallId === "tc-ask-end-1");
        if (!staleItem) await new Promise((r) => setTimeout(r, 25));
      }
      expect(staleItem).toBeDefined();
      // Wait for server to end tc-ask-end-1; pending broker item must be invalidated immediately while run is still active.
      const endDeadline5 = Date.now() + 8_000;
      while (executor.listPendingElicitations(repo).length > 0 && Date.now() < endDeadline5) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(executor.listPendingElicitations(repo)).toHaveLength(0);
      expect(() =>
        executor.resolveElicitation(staleItem!.runId, staleItem!.elicitationId, {
          action: "accept",
          content: { q_1: "是" },
        }),
      ).toThrow();
      await waitForIdle(executor, repo, task5.id);
      expect(getTask(repo, task5.id).state.messages.find((m) => m.role === "assistant")?.text).toContain("ENDED_TOOL_OK");
    } finally {
      await executor.shutdownAll();
    }
  }, 25_000);

  test("collects ACP available_commands_update into HarnessCatalog and preserves leading native slash commands", async () => {
    const repo = makeTempGitRepo();
    initProject(repo, { name: "agy-slash-commands-test" });

    const binDir = makeTempDir("mgs-agy-slash-bin-");
    const mockBin = path.join(binDir, "agy");
    const traceFile = path.join(binDir, "trace.jsonl");
    writeMockAgyBinary(mockBin, traceFile);
    process.env.MOCK_AGY_MODE = "slash_commands";

    const hubUpdates: string[] = [];
    const executor = new HubExecutor({
      initialHarnesses: [makeAgyHarness(mockBin)],
      onBroadcast: (ev) => {
        if (ev.type === "hub.updated") hubUpdates.push(String(ev.reason ?? ""));
      },
    });

    try {
      const task = await createTask(repo, { title: "AGY native slash passthrough" });
      await createTaskWorktree(repo, task.id);
      const wtPath = getTask(repo, task.id).state.worktree.path!;

      // Turn 1 (session/new): native /goal sends MGS context via _meta.antigravity.systemPrompt.append
      // and sends clean "/goal 完成重构" in session/prompt.
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "/goal 完成重构",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      await waitForIdle(executor, repo, task.id);

      // HarnessCatalog should have adopted live ACP commands (filtering only MGS core commands like compact).
      const agyAfterTurn1 = executor.getHarnessesSnapshot().find((h) => h.id === "agy");
      expect(agyAfterTurn1?.slashCommands?.map((c) => c.name)).toEqual(["goal", "usage", "custom-probe", "swarm", "schedule"]);
      expect(hubUpdates).toContain("harnesses");

      // Introduce an external worktree modification so the resumed turn carries a delta contextPrefix.
      fs.writeFileSync(path.join(wtPath, "index.ts"), "export const v = 2;\n", "utf8");

      // Turn 2 (resumed): zero-arg /usage must remain pure "/usage" even with external code delta.
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "/usage",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      await waitForIdle(executor, repo, task.id);

      // Modify file again for Turn 3.
      fs.writeFileSync(path.join(wtPath, "index.ts"), "export const v = 3;\n", "utf8");

      // Turn 3 (resumed): parameterized runtime command /custom-probe keeps leading slash and appends delta after it.
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "/custom-probe check status",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      await waitForIdle(executor, repo, task.id);

      // Turn 4: native /swarm passes through cleanly with leading slash preserved.
      fs.writeFileSync(path.join(wtPath, "index.ts"), "export const v = 4;\n", "utf8");
      await executor.dispatchTaskTurn(repo, task.id, {
        text: "/swarm split task",
        runnerOverride: { harness: "agy", model: "gemini-4-neon" },
      });
      await waitForIdle(executor, repo, task.id);

      const trace = readTraceRecords(traceFile);
      const sessionNew = trace.find((e) => e.event === "session/new");
      const appendPrompt = (
        (sessionNew?.meta as Record<string, unknown> | undefined)?.antigravity as Record<string, unknown> | undefined
      )?.systemPrompt as Record<string, unknown> | undefined;
      expect(typeof appendPrompt?.append).toBe("string");
      expect(String(appendPrompt?.append)).toContain("You are working inside Mangosteen");

      const prompts = trace.filter((e) => e.event === "session/prompt").map((e) => String(e.promptText ?? ""));
      expect(prompts).toHaveLength(4);
      expect(prompts[0]).toBe("/goal 完成重构");
      expect(prompts[1]).toBe("/usage");
      expect(prompts[2]?.startsWith("/custom-probe check status\n\n")).toBe(true);
      expect(prompts[2]).toContain("[Workspace Modified Externally]");
      expect(prompts[3]?.startsWith("/swarm split task\n\n")).toBe(true);
      expect(prompts[3]).toContain("[Workspace Modified Externally]");
    } finally {
      await executor.shutdownAll();
    }
  }, 20_000);
});
