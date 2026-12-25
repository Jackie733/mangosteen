import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteJson, readJsonStrict } from "../core/fs.ts";
import { REASONING_EFFORTS, type ReasoningEffort } from "../core/types.ts";
import { isRecord, isSafeText } from "../core/validate.ts";
import { buildSanitizedChildEnv } from "./env_sanitizer.ts";
import { resolveHubDir } from "./registry.ts";

export const CUSTOM_ACP_AGENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const CUSTOM_ACP_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const MAX_CUSTOM_ACP_AGENTS = 32;
export const MAX_CUSTOM_ACP_ARGS = 64;
export const MAX_CUSTOM_ACP_MODELS = 64;
export const MAX_CUSTOM_ACP_ENV_ENTRIES = 64;

export interface CustomAcpModelEffortSpec {
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  effortLocked?: boolean;
}

export interface CustomAcpAgentConfig {
  id: string;
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  models?: string[];
  defaultModel?: string;
  /** Optional agent-level supported reasoning efforts (`[]` disables thinking-depth control). */
  supportedEfforts?: ReasoningEffort[];
  /** Optional agent-level default reasoning effort. */
  defaultEffort?: ReasoningEffort;
  /** Optional per-model reasoning effort overrides keyed by model ID in `models`. */
  modelEfforts?: Record<string, CustomAcpModelEffortSpec>;
  /** Opt out of warm protocol worker pooling for this agent (defaults to true). */
  warmPool?: boolean;
  enabled?: boolean;
}

export interface AcpConfigFile {
  schemaVersion: 1;
  agents: CustomAcpAgentConfig[];
}

export interface SanitizedCustomAcpAgent {
  id: string;
  name: string;
  command: string;
  args: string[];
  envKeys: string[];
  models: string[];
  defaultModel?: string;
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  modelEfforts?: Record<string, CustomAcpModelEffortSpec>;
  warmPool?: boolean;
  enabled: boolean;
}

const VALID_EFFORT_SET = new Set<string>(REASONING_EFFORTS);

function validateEffortList(raw: unknown, fieldPath: string): ReasoningEffort[] {
  if (!Array.isArray(raw) || raw.length > REASONING_EFFORTS.length) {
    throw new MangosteenError("corrupt_record", `acp.json 中 ${fieldPath} 必须是合法的思考深度数组`, {
      messageKey: "acp.errConfigCorrupt",
      messageParams: { field: fieldPath },
    });
  }
  const out: ReasoningEffort[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_EFFORT_SET.has(item)) {
      throw new MangosteenError("corrupt_record", `acp.json 中 ${fieldPath} 包含不支持的思考深度值`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { field: fieldPath },
      });
    }
    const eff = item as ReasoningEffort;
    if (!out.includes(eff)) out.push(eff);
  }
  return out;
}

function validateOptionalEffort(raw: unknown, fieldPath: string): ReasoningEffort {
  if (typeof raw !== "string" || !VALID_EFFORT_SET.has(raw)) {
    throw new MangosteenError("corrupt_record", `acp.json 中 ${fieldPath} 不是合法的思考深度值`, {
      messageKey: "acp.errConfigCorrupt",
      messageParams: { field: fieldPath },
    });
  }
  return raw as ReasoningEffort;
}

export function acpConfigPath(hubDir?: string): string {
  return path.join(hubDir ?? resolveHubDir(), "acp.json");
}

export function validateCustomAcpAgent(raw: unknown, indexLabel = "agent"): CustomAcpAgentConfig {
  if (!isRecord(raw)) {
    throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel} 必须是对象`, {
      messageKey: "acp.errConfigCorrupt",
      messageParams: { field: indexLabel },
    });
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!CUSTOM_ACP_AGENT_ID_RE.test(id)) {
    throw new MangosteenError(
      "corrupt_record",
      `acp.json 中 ${indexLabel}.id 不合法（仅允许 1-32 位小写字母、数字与连字符）`,
      { messageKey: "acp.errConfigCorrupt", messageParams: { field: `${indexLabel}.id` } },
    );
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || !isSafeText(name, 80)) {
    throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.name 不能为空或包含非法字符`, {
      messageKey: "acp.errConfigCorrupt",
      messageParams: { field: `${indexLabel}.name` },
    });
  }
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (!command || !isSafeText(command, 512) || /[\r\n\0]/.test(command)) {
    throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.command 不能为空或包含控制字符`, {
      messageKey: "acp.errConfigCorrupt",
      messageParams: { field: `${indexLabel}.command` },
    });
  }

  let args: string[] | undefined;
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.length > MAX_CUSTOM_ACP_ARGS) {
      throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.args 必须是字符串数组`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { field: `${indexLabel}.args` },
      });
    }
    args = [];
    for (const arg of raw.args) {
      if (typeof arg !== "string" || !isSafeText(arg, 1024, true) || arg.includes("\0")) {
        throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.args 包含非法项`, {
          messageKey: "acp.errConfigCorrupt",
          messageParams: { field: `${indexLabel}.args` },
        });
      }
      args.push(arg);
    }
  }

  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    if (!isRecord(raw.env)) {
      throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.env 必须是键值对象`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { field: `${indexLabel}.env` },
      });
    }
    const entries = Object.entries(raw.env);
    if (entries.length > MAX_CUSTOM_ACP_ENV_ENTRIES) {
      throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.env 条目过多`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { field: `${indexLabel}.env` },
      });
    }
    env = {};
    for (const [k, v] of entries) {
      if (!CUSTOM_ACP_ENV_KEY_RE.test(k) || typeof v !== "string" || v.length > 4096 || v.includes("\0")) {
        throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.env.${k} 不合法`, {
          messageKey: "acp.errConfigCorrupt",
          messageParams: { field: `${indexLabel}.env` },
        });
      }
      env[k] = v;
    }
  }

  let models: string[] | undefined;
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models) || raw.models.length > MAX_CUSTOM_ACP_MODELS) {
      throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.models 必须是字符串数组`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { field: `${indexLabel}.models` },
      });
    }
    models = [];
    for (const m of raw.models) {
      if (typeof m !== "string" || !m.trim() || !isSafeText(m.trim(), 160)) {
        throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.models 包含非法项`, {
          messageKey: "acp.errConfigCorrupt",
          messageParams: { field: `${indexLabel}.models` },
        });
      }
      const clean = m.trim();
      if (!models.includes(clean)) models.push(clean);
    }
  }

  let defaultModel: string | undefined;
  if (raw.defaultModel !== undefined) {
    if (typeof raw.defaultModel !== "string" || !raw.defaultModel.trim() || !isSafeText(raw.defaultModel.trim(), 160)) {
      throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.defaultModel 不合法`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { field: `${indexLabel}.defaultModel` },
      });
    }
    defaultModel = raw.defaultModel.trim();
  }

  let supportedEfforts: ReasoningEffort[] | undefined;
  if (raw.supportedEfforts !== undefined) {
    supportedEfforts = validateEffortList(raw.supportedEfforts, `${indexLabel}.supportedEfforts`);
  }

  let defaultEffort: ReasoningEffort | undefined;
  if (raw.defaultEffort !== undefined) {
    defaultEffort = validateOptionalEffort(raw.defaultEffort, `${indexLabel}.defaultEffort`);
  }

  let modelEfforts: Record<string, CustomAcpModelEffortSpec> | undefined;
  if (raw.modelEfforts !== undefined) {
    if (!isRecord(raw.modelEfforts)) {
      throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.modelEfforts 必须是对象`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { field: `${indexLabel}.modelEfforts` },
      });
    }
    const entries = Object.entries(raw.modelEfforts);
    if (entries.length > MAX_CUSTOM_ACP_MODELS) {
      throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.modelEfforts 条目过多`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { field: `${indexLabel}.modelEfforts` },
      });
    }
    modelEfforts = {};
    for (const [modelKey, rawSpec] of entries) {
      const cleanKey = modelKey.trim();
      if (!cleanKey || !isSafeText(cleanKey, 160) || !isRecord(rawSpec)) {
        throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.modelEfforts.${modelKey} 不合法`, {
          messageKey: "acp.errConfigCorrupt",
          messageParams: { field: `${indexLabel}.modelEfforts` },
        });
      }
      const spec: CustomAcpModelEffortSpec = {};
      if (rawSpec.supportedEfforts !== undefined) {
        spec.supportedEfforts = validateEffortList(
          rawSpec.supportedEfforts,
          `${indexLabel}.modelEfforts.${cleanKey}.supportedEfforts`,
        );
      }
      if (rawSpec.defaultEffort !== undefined) {
        spec.defaultEffort = validateOptionalEffort(
          rawSpec.defaultEffort,
          `${indexLabel}.modelEfforts.${cleanKey}.defaultEffort`,
        );
      }
      if (rawSpec.effortLocked !== undefined) {
        if (typeof rawSpec.effortLocked !== "boolean") {
          throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.modelEfforts.${cleanKey}.effortLocked 必须是布尔值`, {
            messageKey: "acp.errConfigCorrupt",
            messageParams: { field: `${indexLabel}.modelEfforts` },
          });
        }
        spec.effortLocked = rawSpec.effortLocked;
      }
      modelEfforts[cleanKey] = spec;
    }
  }

  let warmPool: boolean | undefined;
  if (raw.warmPool !== undefined) {
    if (typeof raw.warmPool !== "boolean") {
      throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.warmPool 必须是布尔值`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { field: `${indexLabel}.warmPool` },
      });
    }
    warmPool = raw.warmPool;
  }

  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      throw new MangosteenError("corrupt_record", `acp.json 中 ${indexLabel}.enabled 必须是布尔值`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { field: `${indexLabel}.enabled` },
      });
    }
    enabled = raw.enabled;
  }

  return {
    id,
    name,
    command,
    ...(args && args.length > 0 ? { args } : {}),
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(models && models.length > 0 ? { models } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(modelEfforts && Object.keys(modelEfforts).length > 0 ? { modelEfforts } : {}),
    ...(warmPool !== undefined ? { warmPool } : {}),
    enabled,
  };
}

/**
 * Fail-closed validator for ~/.mangosteen-hub/acp.json.
 * Rejects the entire file if schemaVersion is invalid or ANY agent entry is malformed or duplicated.
 */
export function validateAcpConfigFile(raw: unknown): AcpConfigFile {
  if (!isRecord(raw)) {
    throw new MangosteenError("corrupt_record", "acp.json 根节点必须是 JSON 对象", {
      messageKey: "acp.errConfigCorrupt",
    });
  }
  if (raw.schemaVersion !== 1) {
    throw new MangosteenError("corrupt_record", "acp.json 的 schemaVersion 必须为 1", {
      messageKey: "acp.errConfigCorrupt",
    });
  }
  if (!Array.isArray(raw.agents) || raw.agents.length > MAX_CUSTOM_ACP_AGENTS) {
    throw new MangosteenError("corrupt_record", "acp.json 的 agents 必须是数组且不超过 32 项", {
      messageKey: "acp.errConfigCorrupt",
    });
  }
  const seenIds = new Set<string>();
  const agents: CustomAcpAgentConfig[] = [];
  for (let i = 0; i < raw.agents.length; i++) {
    const validated = validateCustomAcpAgent(raw.agents[i], `agents[${i}]`);
    if (seenIds.has(validated.id)) {
      throw new MangosteenError("corrupt_record", `acp.json 中存在重复的 agent id: ${validated.id}`, {
        messageKey: "acp.errConfigCorrupt",
        messageParams: { id: validated.id },
      });
    }
    seenIds.add(validated.id);
    agents.push(validated);
  }
  return { schemaVersion: 1, agents };
}

export function readAcpConfigFile(hubDir?: string): AcpConfigFile {
  const filePath = acpConfigPath(hubDir);
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, agents: [] };
  }
  let raw: unknown;
  try {
    raw = readJsonStrict<unknown>(filePath, 256 * 1024);
  } catch (err) {
    if (err instanceof MangosteenError) {
      throw new MangosteenError("corrupt_record", `读取 acp.json 失败：${err.message}`, {
        messageKey: "acp.errConfigCorrupt",
      });
    }
    throw new MangosteenError("corrupt_record", "读取 acp.json 失败：JSON 格式损坏", {
      messageKey: "acp.errConfigCorrupt",
    });
  }
  return validateAcpConfigFile(raw);
}

export function tryReadAcpConfigStatus(hubDir?: string):
  | { ok: true; config: AcpConfigFile; configPath: string }
  | { ok: false; error: string; messageKey?: string; configPath: string } {
  const filePath = acpConfigPath(hubDir);
  try {
    const config = readAcpConfigFile(hubDir);
    return { ok: true, config, configPath: filePath };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const messageKey =
      err instanceof MangosteenError && typeof err.details?.messageKey === "string"
        ? err.details.messageKey
        : "acp.errConfigCorrupt";
    return { ok: false, error: message, messageKey, configPath: filePath };
  }
}

export function writeAcpConfigFile(config: AcpConfigFile, hubDir?: string): AcpConfigFile {
  const validated = validateAcpConfigFile(config);
  const filePath = acpConfigPath(hubDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  atomicWriteJson(filePath, validated, 0o600);
  return validated;
}

export function upsertCustomAcpAgent(agentInput: unknown, hubDir?: string): AcpConfigFile {
  const agent = validateCustomAcpAgent(agentInput, "agent");
  const current = readAcpConfigFile(hubDir);
  const nextAgents = current.agents.filter((a) => a.id !== agent.id);
  nextAgents.push(agent);
  return writeAcpConfigFile({ schemaVersion: 1, agents: nextAgents }, hubDir);
}

export function deleteCustomAcpAgent(agentId: string, hubDir?: string): { removed: boolean; config: AcpConfigFile } {
  const cleanId = agentId.trim();
  if (!CUSTOM_ACP_AGENT_ID_RE.test(cleanId)) {
    throw new MangosteenError("invalid_input", `无效的自定义 ACP Agent ID: ${agentId}`);
  }
  const current = readAcpConfigFile(hubDir);
  const nextAgents = current.agents.filter((a) => a.id !== cleanId);
  if (nextAgents.length === current.agents.length) {
    return { removed: false, config: current };
  }
  return { removed: true, config: writeAcpConfigFile({ schemaVersion: 1, agents: nextAgents }, hubDir) };
}

export function sanitizeCustomAcpAgent(agent: CustomAcpAgentConfig): SanitizedCustomAcpAgent {
  return {
    id: agent.id,
    name: agent.name,
    command: agent.command,
    args: agent.args ? [...agent.args] : [],
    envKeys: agent.env ? Object.keys(agent.env).sort() : [],
    models: agent.models ? [...agent.models] : [],
    ...(agent.defaultModel ? { defaultModel: agent.defaultModel } : {}),
    ...(agent.supportedEfforts !== undefined ? { supportedEfforts: [...agent.supportedEfforts] } : {}),
    ...(agent.defaultEffort ? { defaultEffort: agent.defaultEffort } : {}),
    ...(agent.modelEfforts ? { modelEfforts: { ...agent.modelEfforts } } : {}),
    enabled: agent.enabled !== false,
  };
}

/**
 * Encodes a custom ACP agent + model into the single `"acp"` harness model identifier:
 * `<agentId>/<model>` (or `<agentId>/default`).
 */
export function formatCustomAcpModelId(agentId: string, model?: string): string {
  const suffix = model?.trim() || "default";
  return `${agentId}/${suffix}`;
}

export function parseCustomAcpModelId(modelId: string): { agentId: string; model?: string } | null {
  const trimmed = modelId.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) {
    if (CUSTOM_ACP_AGENT_ID_RE.test(trimmed)) return { agentId: trimmed };
    return null;
  }
  const agentId = trimmed.slice(0, slash);
  const rest = trimmed.slice(slash + 1).trim();
  if (!CUSTOM_ACP_AGENT_ID_RE.test(agentId)) return null;
  return {
    agentId,
    ...(rest && rest !== "default" ? { model: rest } : {}),
  };
}

export interface CustomAcpTestResult {
  ok: boolean;
  latencyMs: number;
  serverInfo?: Record<string, unknown>;
  error?: string;
}

/**
 * Verifies a custom ACP agent executable by performing a minimal stdio ACP `initialize` handshake.
 */
export async function testCustomAcpAgent(
  agent: CustomAcpAgentConfig,
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<CustomAcpTestResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 6_000;
  const bin = path.isAbsolute(agent.command) ? agent.command : (Bun.which(agent.command) ?? agent.command);

  return new Promise<CustomAcpTestResult>((resolve) => {
    let settled = false;
    let buf = "";
    let stderrBuf = "";

    const child = spawn(bin, agent.args ?? [], {
      cwd: options.cwd ?? process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      env: buildSanitizedChildEnv({
        purpose: "acp_test",
        overrides: agent.env,
      }),
    });

    const finish = (result: CustomAcpTestResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `ACP initialize 握手超时（>${Math.round(timeoutMs / 1000)}s）`,
      });
    }, timeoutMs);

    child.on("error", (err) => {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `无法启动命令 ${agent.command}: ${err.message}`,
      });
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 1024) stderrBuf += chunk.toString("utf8");
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.startsWith("{")) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.id === 1 && parsed.result && typeof parsed.result === "object") {
              const resObj = parsed.result as Record<string, unknown>;
              finish({
                ok: true,
                latencyMs: Date.now() - startedAt,
                ...(resObj.agentInfo && typeof resObj.agentInfo === "object"
                  ? { serverInfo: resObj.agentInfo as Record<string, unknown> }
                  : resObj.serverInfo && typeof resObj.serverInfo === "object"
                    ? { serverInfo: resObj.serverInfo as Record<string, unknown> }
                    : {}),
              });
              return;
            }
            if (parsed.id === 1 && parsed.error) {
              const errMsg =
                typeof (parsed.error as Record<string, unknown>).message === "string"
                  ? String((parsed.error as Record<string, unknown>).message)
                  : JSON.stringify(parsed.error);
              finish({
                ok: false,
                latencyMs: Date.now() - startedAt,
                error: `ACP initialize 返回错误: ${errMsg}`,
              });
              return;
            }
          } catch {
            // Ignore non-JSON log lines before handshake response
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    child.on("close", (code) => {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `进程提前退出 (code=${code ?? "null"})${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 240)}` : ""}`,
      });
    });

    try {
      child.stdin?.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            clientInfo: { name: "mangosteen", version: "0.7" },
          },
        })}\n`,
      );
    } catch (err) {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
