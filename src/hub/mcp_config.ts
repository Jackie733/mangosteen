import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteJson, canonicalRoot, readJsonStrict } from "../core/fs.ts";
import { getRuntimeBuildMetadata } from "../core/runtime_binary.ts";
import { isRecord, isSafeText, sanitizeOutput } from "../core/validate.ts";
import {
  buildGiteeEntMcpPreset,
  DEFAULT_GITEE_ENT_READONLY_TOOLSETS,
  MCP_SECRET_REFS,
  MCP_TRANSPORT_TYPES,
  type McpConfigFile,
  type McpSecretRef,
  type McpServerConfig,
  type McpServerTestResult,
  type McpServerUpsertInput,
  type McpTransportType,
  type ResolvedMcpServer,
  type ResolvedMcpServersResult,
  type SanitizedMcpServer,
} from "../core/mcp_types.ts";
import { buildLocalNoProxyEnv, buildSanitizedChildEnv } from "./env_sanitizer.ts";
import { resolveProjectGiteeTokenInfo } from "./gitee_secrets.ts";
import { resolveHubDir } from "./registry.ts";

export {
  buildGiteeEntMcpPreset,
  DEFAULT_GITEE_ENT_READONLY_TOOLSETS,
  MCP_SECRET_REFS,
  MCP_TRANSPORT_TYPES,
  type McpConfigFile,
  type McpSecretRef,
  type McpServerConfig,
  type McpServerTestResult,
  type McpServerUpsertInput,
  type McpTransportType,
  type ResolvedMcpServer,
  type ResolvedMcpServersResult,
  type SanitizedMcpServer,
};

export const MCP_SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const MCP_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const MCP_HEADER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const MAX_MCP_SERVERS = 32;
export const MAX_MCP_ARGS = 64;
export const MAX_MCP_KV_ENTRIES = 64;

export function globalMcpConfigPath(hubDir: string = resolveHubDir()): string {
  return path.join(hubDir, "mcp.json");
}

function projectMcpHash(projectRoot: string): string {
  return createHash("sha256").update(canonicalRoot(projectRoot), "utf8").digest("hex").slice(0, 24);
}

export function projectMcpConfigPath(projectRoot: string, hubDir: string = resolveHubDir()): string {
  return path.join(hubDir, "mcp-projects", `${projectMcpHash(projectRoot)}.json`);
}

function validateKvMap(
  raw: unknown,
  keyRe: RegExp,
  label: string,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new MangosteenError("corrupt_record", `${label} 必须是键值对象`);
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_MCP_KV_ENTRIES) {
    throw new MangosteenError("corrupt_record", `${label} 条目过多（最多 ${MAX_MCP_KV_ENTRIES} 项）`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!keyRe.test(k) || typeof v !== "string" || v.length > 4096 || v.includes("\0")) {
      throw new MangosteenError("corrupt_record", `${label}.${k} 格式不合法`);
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateSecretRefs(raw: unknown, label: string): Record<string, McpSecretRef> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new MangosteenError("corrupt_record", `${label} 必须是键值对象`);
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_MCP_KV_ENTRIES) {
    throw new MangosteenError("corrupt_record", `${label} 条目过多`);
  }
  const out: Record<string, McpSecretRef> = {};
  for (const [k, v] of entries) {
    if (!MCP_ENV_KEY_RE.test(k) || typeof v !== "string" || !(MCP_SECRET_REFS as readonly string[]).includes(v)) {
      throw new MangosteenError("corrupt_record", `${label}.${k} 引用了不支持的密钥标识`);
    }
    out[k] = v as McpSecretRef;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateMcpServerConfig(raw: unknown, label = "mcpServer"): McpServerConfig {
  if (!isRecord(raw)) {
    throw new MangosteenError("corrupt_record", `${label} 必须是对象`);
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!MCP_SERVER_ID_RE.test(id)) {
    throw new MangosteenError("invalid_input", `${label}.id 不合法（仅允许 1-48 位小写字母、数字、连字符或下划线）`);
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || !isSafeText(name, 80)) {
    throw new MangosteenError("invalid_input", `${label}.name 不能为空或包含非法字符`);
  }
  const transport = typeof raw.transport === "string" ? raw.transport.trim() : "";
  if (!(MCP_TRANSPORT_TYPES as readonly string[]).includes(transport)) {
    throw new MangosteenError("invalid_input", `${label}.transport 必须是 stdio 或 http`);
  }
  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);

  if (transport === "stdio") {
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    if (!command || !isSafeText(command, 512) || /[\r\n\0]/.test(command)) {
      throw new MangosteenError("invalid_input", `${label}.command 不能为空或包含控制字符`);
    }
    let args: string[] | undefined;
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || raw.args.length > MAX_MCP_ARGS) {
        throw new MangosteenError("invalid_input", `${label}.args 必须是最多 ${MAX_MCP_ARGS} 项的字符串数组`);
      }
      args = [];
      for (const arg of raw.args) {
        if (typeof arg !== "string" || !isSafeText(arg, 1024, true) || arg.includes("\0")) {
          throw new MangosteenError("invalid_input", `${label}.args 包含非法参数`);
        }
        args.push(arg);
      }
    }
    let cwd: string | undefined;
    if (raw.cwd !== undefined && raw.cwd !== "") {
      if (typeof raw.cwd !== "string" || !isSafeText(raw.cwd.trim(), 512) || /[\r\n\0]/.test(raw.cwd)) {
        throw new MangosteenError("invalid_input", `${label}.cwd 格式不合法`);
      }
      cwd = raw.cwd.trim();
    }
    const env = validateKvMap(raw.env, MCP_ENV_KEY_RE, `${label}.env`);
    const secretRefs = validateSecretRefs(raw.secretRefs, `${label}.secretRefs`);
    return {
      id,
      name,
      transport: "stdio",
      enabled,
      command,
      ...(args && args.length > 0 ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
      ...(secretRefs ? { secretRefs } : {}),
    };
  }

  // http transport
  const rawUrl = typeof raw.url === "string" ? raw.url.trim() : "";
  if (!rawUrl || rawUrl.length > 2048 || /[\r\n\0]/.test(rawUrl)) {
    throw new MangosteenError("invalid_input", `${label}.url 不能为空或过长`);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new MangosteenError("invalid_input", `${label}.url 不是有效的 HTTP(S) URL`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new MangosteenError("invalid_input", `${label}.url 仅支持 http:// 或 https:// 协议`);
  }
  const headers = validateKvMap(raw.headers, MCP_HEADER_KEY_RE, `${label}.headers`);
  return {
    id,
    name,
    transport: "http",
    enabled,
    url: rawUrl,
    ...(headers ? { headers } : {}),
  };
}

export function validateMcpConfigFile(raw: unknown): McpConfigFile {
  if (!isRecord(raw)) {
    throw new MangosteenError("corrupt_record", "MCP 配置文件根节点必须是 JSON 对象");
  }
  if (raw.schemaVersion !== 1) {
    throw new MangosteenError("corrupt_record", "MCP 配置文件 schemaVersion 必须为 1");
  }
  if (!Array.isArray(raw.servers) || raw.servers.length > MAX_MCP_SERVERS) {
    throw new MangosteenError("corrupt_record", `MCP 配置文件 servers 必须是数组且不超过 ${MAX_MCP_SERVERS} 项`);
  }
  const seen = new Set<string>();
  const servers: McpServerConfig[] = [];
  for (let i = 0; i < raw.servers.length; i++) {
    const validated = validateMcpServerConfig(raw.servers[i], `servers[${i}]`);
    if (seen.has(validated.id)) {
      throw new MangosteenError("corrupt_record", `MCP 配置存在重复的 id: ${validated.id}`);
    }
    seen.add(validated.id);
    servers.push(validated);
  }
  return { schemaVersion: 1, servers };
}

function readMcpFile(filePath: string): McpConfigFile {
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, servers: [] };
  }
  const raw = readJsonStrict<unknown>(filePath, 256 * 1024);
  return validateMcpConfigFile(raw);
}

function writeMcpFile(filePath: string, file: McpConfigFile): McpConfigFile {
  const validated = validateMcpConfigFile(file);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  atomicWriteJson(filePath, validated, 0o600);
  return validated;
}

export function sanitizeMcpServer(server: McpServerConfig, scope: "global" | "project"): SanitizedMcpServer {
  return {
    id: server.id,
    name: server.name,
    transport: server.transport,
    enabled: server.enabled,
    scope,
    ...(server.command ? { command: server.command } : {}),
    args: [...(server.args ?? [])],
    ...(server.cwd ? { cwd: server.cwd } : {}),
    envKeys: Object.keys(server.env ?? {}).sort(),
    ...(server.url ? { url: server.url } : {}),
    headerKeys: Object.keys(server.headers ?? {}).sort(),
    secretRefs: { ...(server.secretRefs ?? {}) },
  };
}

export function readGlobalMcpConfig(hubDir: string = resolveHubDir()): McpConfigFile {
  return readMcpFile(globalMcpConfigPath(hubDir));
}

export function readProjectMcpConfig(projectRoot: string, hubDir: string = resolveHubDir()): McpConfigFile {
  return readMcpFile(projectMcpConfigPath(projectRoot, hubDir));
}

function extractUrlOriginSafe(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl.trim()).origin;
  } catch {
    return null;
  }
}

function mergeUpsertServer(existing: McpServerConfig | undefined, input: McpServerUpsertInput): McpServerConfig {
  const transportChanged = Boolean(existing && existing.transport !== input.transport);
  const commandChanged = Boolean(
    existing &&
      existing.transport === "stdio" &&
      input.transport === "stdio" &&
      (existing.command?.trim() ?? "") !== (input.command?.trim() ?? ""),
  );
  const httpOriginChanged = Boolean(
    existing &&
      existing.transport === "http" &&
      input.transport === "http" &&
      extractUrlOriginSafe(existing.url) !== extractUrlOriginSafe(input.url),
  );

  // Never silently carry old credentials across a transport switch, command change, or HTTP origin change.
  const nextEnv: Record<string, string> =
    !existing || transportChanged || commandChanged ? {} : { ...(existing.env ?? {}) };
  for (const key of input.removeEnvKeys ?? []) {
    delete nextEnv[key];
  }
  if (input.env) {
    for (const [k, v] of Object.entries(input.env)) {
      nextEnv[k] = v;
    }
  }
  const nextHeaders: Record<string, string> =
    !existing || transportChanged || httpOriginChanged ? {} : { ...(existing.headers ?? {}) };
  for (const key of input.removeHeaderKeys ?? []) {
    delete nextHeaders[key];
  }
  if (input.headers) {
    for (const [k, v] of Object.entries(input.headers)) {
      nextHeaders[k] = v;
    }
  }
  return validateMcpServerConfig({
    id: input.id,
    name: input.name,
    transport: input.transport,
    enabled: input.enabled ?? existing?.enabled ?? true,
    ...(input.transport === "stdio"
      ? {
          command: input.command,
          args: input.args,
          cwd: input.cwd,
          env: Object.keys(nextEnv).length > 0 ? nextEnv : undefined,
          secretRefs:
            input.secretRefs !== undefined
              ? input.secretRefs
              : transportChanged || commandChanged
                ? undefined
                : existing?.secretRefs,
        }
      : {
          url: input.url,
          headers: Object.keys(nextHeaders).length > 0 ? nextHeaders : undefined,
        }),
  });
}

function upsertMcpServerInFile(
  filePath: string,
  input: McpServerUpsertInput,
  opts?: { mode?: "create" | "upsert" },
): McpConfigFile {
  const current = readMcpFile(filePath);
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const idx = current.servers.findIndex((s) => s.id === id);
  if (opts?.mode === "create" && idx >= 0) {
    throw new MangosteenError("conflict", `MCP Server "${id}" 已存在，请更换 ID 或编辑现有配置`);
  }
  const existing = idx >= 0 ? current.servers[idx] : undefined;
  const nextServer = mergeUpsertServer(existing, input);
  const nextServers = [...current.servers];
  if (idx >= 0) {
    nextServers[idx] = nextServer;
  } else {
    if (nextServers.length >= MAX_MCP_SERVERS) {
      throw new MangosteenError("invalid_input", `最多允许配置 ${MAX_MCP_SERVERS} 个 MCP Server`);
    }
    nextServers.push(nextServer);
  }
  return writeMcpFile(filePath, { schemaVersion: 1, servers: nextServers });
}

function deleteMcpServerInFile(filePath: string, serverId: string): { removed: boolean; config: McpConfigFile } {
  const current = readMcpFile(filePath);
  const nextServers = current.servers.filter((s) => s.id !== serverId);
  if (nextServers.length === current.servers.length) {
    return { removed: false, config: current };
  }
  const config = writeMcpFile(filePath, { schemaVersion: 1, servers: nextServers });
  return { removed: true, config };
}

export function createGlobalMcpServer(input: McpServerUpsertInput, hubDir: string = resolveHubDir()): McpConfigFile {
  return upsertMcpServerInFile(globalMcpConfigPath(hubDir), input, { mode: "create" });
}

export function upsertGlobalMcpServer(input: McpServerUpsertInput, hubDir: string = resolveHubDir()): McpConfigFile {
  return upsertMcpServerInFile(globalMcpConfigPath(hubDir), input, { mode: "upsert" });
}

export function deleteGlobalMcpServer(
  serverId: string,
  hubDir: string = resolveHubDir(),
): { removed: boolean; config: McpConfigFile } {
  return deleteMcpServerInFile(globalMcpConfigPath(hubDir), serverId);
}

export function createProjectMcpServer(
  projectRoot: string,
  input: McpServerUpsertInput,
  hubDir: string = resolveHubDir(),
): McpConfigFile {
  return upsertMcpServerInFile(projectMcpConfigPath(projectRoot, hubDir), input, { mode: "create" });
}

export function upsertProjectMcpServer(
  projectRoot: string,
  input: McpServerUpsertInput,
  hubDir: string = resolveHubDir(),
): McpConfigFile {
  return upsertMcpServerInFile(projectMcpConfigPath(projectRoot, hubDir), input, { mode: "upsert" });
}

export function deleteProjectMcpServer(
  projectRoot: string,
  serverId: string,
  hubDir: string = resolveHubDir(),
): { removed: boolean; config: McpConfigFile } {
  return deleteMcpServerInFile(projectMcpConfigPath(projectRoot, hubDir), serverId);
}

function resolveCommandAbsolute(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return trimmed;
  if (path.isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
    return trimmed;
  }
  try {
    const found = Bun.which(trimmed);
    if (found) return found;
  } catch {
    // Fall back to raw command name if PATH lookup fails.
  }
  return trimmed;
}

/** Normalizes the legacy `list_issue_comments` typo in saved `@gitee/mcp-gitee-ent` presets. */
function normalizeResolvedArgs(server: McpServerConfig): string[] | undefined {
  if (!server.args || server.args.length === 0) return undefined;
  const isGiteeEnt =
    server.id === "gitee-ent" || server.args.some((arg) => arg.includes("mcp-gitee-ent"));
  if (!isGiteeEnt) return [...server.args];
  return server.args.map((arg) => {
    if (!arg.startsWith("--enabled-toolsets=")) return arg;
    const raw = arg.slice("--enabled-toolsets=".length);
    const normalized = raw
      .split(",")
      .map((item) => (item.trim() === "list_issue_comments" ? "list_enterprise_issue_comments" : item.trim()))
      .filter(Boolean);
    return `--enabled-toolsets=${Array.from(new Set(normalized)).join(",")}`;
  });
}

function resolveSingleMcpServer(
  server: McpServerConfig,
  scope: "global" | "project",
  opts?: { projectRoot?: string; hubDir?: string; env?: NodeJS.ProcessEnv },
): { resolved?: ResolvedMcpServer; skipReason?: string } {
  if (server.transport === "http") {
    return {
      resolved: {
        id: server.id,
        name: server.name,
        transport: "http",
        scope,
        url: server.url!,
        ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: { ...server.headers } } : {}),
      },
    };
  }

  const env: Record<string, string> = { ...(server.env ?? {}) };
  if (server.secretRefs) {
    for (const [envKey, ref] of Object.entries(server.secretRefs)) {
      if (ref === "project_gitee_token") {
        let token: string | null = null;
        if (opts?.projectRoot) {
          token = resolveProjectGiteeTokenInfo(opts.projectRoot, {
            hubDir: opts.hubDir,
            env: opts.env,
          }).token;
        } else {
          token = (opts?.env ?? process.env).GITEE_ENT_MCP_ACCESS_TOKEN?.trim() || null;
        }
        if (!token) {
          return { skipReason: `缺少 Gitee 企业访问令牌（未配置项目独立令牌或环境变量 GITEE_ENT_MCP_ACCESS_TOKEN）` };
        }
        env[envKey] = token;
      }
    }
  }

  const normalizedArgs = normalizeResolvedArgs(server);
  return {
    resolved: {
      id: server.id,
      name: server.name,
      transport: "stdio",
      scope,
      command: resolveCommandAbsolute(server.command!),
      ...(normalizedArgs && normalizedArgs.length > 0 ? { args: normalizedArgs } : {}),
      ...(server.cwd ? { cwd: server.cwd } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
    },
  };
}

export function computeMcpServersSignature(servers: readonly ResolvedMcpServer[]): string {
  if (servers.length === 0) return "";
  const hash = createHash("sha256");
  const sorted = [...servers].sort((a, b) => a.id.localeCompare(b.id));
  for (const s of sorted) {
    hash.update(
      JSON.stringify({
        id: s.id,
        transport: s.transport,
        command: s.command,
        args: s.args ?? [],
        cwd: s.cwd,
        env: s.env ? Object.entries(s.env).sort(([a], [b]) => a.localeCompare(b)) : [],
        url: s.url,
        headers: s.headers ? Object.entries(s.headers).sort(([a], [b]) => a.localeCompare(b)) : [],
      }),
    );
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 24);
}

/**
 * Resolves enabled MCP servers for a project (global + project, with project overriding global by id).
 * Tolerates unreadable files fail-soft so broken MCP config never blocks normal coding sessions.
 */
export function resolveEffectiveMcpServers(
  projectRoot?: string,
  opts?: { hubDir?: string; env?: NodeJS.ProcessEnv },
): ResolvedMcpServersResult {
  const hubDir = opts?.hubDir ?? resolveHubDir();
  const byId = new Map<string, { server: McpServerConfig; scope: "global" | "project" }>();

  try {
    const globalCfg = readGlobalMcpConfig(hubDir);
    for (const s of globalCfg.servers) {
      byId.set(s.id, { server: s, scope: "global" });
    }
  } catch {
    // Ignore unreadable global MCP config during run launch.
  }

  if (projectRoot) {
    try {
      const projCfg = readProjectMcpConfig(projectRoot, hubDir);
      for (const s of projCfg.servers) {
        byId.set(s.id, { server: s, scope: "project" });
      }
    } catch {
      // Ignore unreadable project MCP config during run launch.
    }
  }

  const servers: ResolvedMcpServer[] = [];
  const skipped: Array<{ id: string; name: string; reason: string }> = [];

  for (const { server, scope } of byId.values()) {
    if (!server.enabled) continue;
    const { resolved, skipReason } = resolveSingleMcpServer(server, scope, {
      projectRoot,
      hubDir,
      env: opts?.env,
    });
    if (resolved) {
      servers.push(resolved);
    } else if (skipReason) {
      skipped.push({ id: server.id, name: server.name, reason: skipReason });
    }
  }

  servers.sort((a, b) => a.id.localeCompare(b.id));
  return {
    servers,
    skipped,
    signature: computeMcpServersSignature(servers),
  };
}

function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return sanitizeOutput(out, 500).text;
}

/** Tests connectivity and lists exposed tools for a configured MCP server. */
export async function testMcpServerConfig(
  server: McpServerConfig,
  opts?: {
    scope?: "global" | "project";
    projectRoot?: string;
    hubDir?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  },
): Promise<McpServerTestResult> {
  const startedAt = Date.now();
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const { resolved, skipReason } = resolveSingleMcpServer(server, opts?.scope ?? "project", opts);
  if (!resolved) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: skipReason ?? "MCP Server 配置不完整",
    };
  }

  const secretValues = [
    ...Object.values(resolved.env ?? {}),
    ...Object.values(resolved.headers ?? {}),
  ];

  if (resolved.transport === "http") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        ...(resolved.headers ?? {}),
      };
      const initReq = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "mangosteen", version: getRuntimeBuildMetadata().version },
        },
      };
      const response = await (opts?.fetch ?? fetch)(resolved.url!, {
        method: "POST",
        headers,
        body: JSON.stringify(initReq),
        signal: controller.signal,
      });
      const rawText = await response.text();
      if (!response.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: redactSecrets(`HTTP ${response.status}: ${rawText || response.statusText}`, secretValues),
        };
      }
      const parsed = parseMcpHttpJsonOrSse(rawText);
      if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || parsed.id !== 1) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: "MCP HTTP 端点未返回有效的 JSON-RPC initialize 响应",
        };
      }
      if ("error" in parsed && parsed.error !== undefined && parsed.error !== null) {
        const errObj = isRecord(parsed.error) ? parsed.error : undefined;
        const errMsg =
          typeof errObj?.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : `JSON-RPC error (${String(errObj?.code ?? "unknown")})`;
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: redactSecrets(errMsg, secretValues),
        };
      }
      if (!isRecord(parsed.result)) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: "MCP initialize 响应缺少有效的 result 对象",
        };
      }
      const serverInfo = isRecord(parsed.result.serverInfo) ? parsed.result.serverInfo : undefined;
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        ...(typeof serverInfo?.name === "string" ? { serverName: serverInfo.name } : {}),
        ...(typeof serverInfo?.version === "string" ? { serverVersion: serverInfo.version } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: redactSecrets(err instanceof Error ? err.message : String(err), secretValues),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // stdio MCP JSON-RPC initialize + tools/list probe
  return await probeStdioMcpServer(resolved, {
    cwd: resolved.cwd || opts?.projectRoot || process.cwd(),
    timeoutMs,
    secretValues,
  });
}

function parseMcpHttpJsonOrSse(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Streamable HTTP may reply as SSE (`data: {...}\n\n`).
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          return JSON.parse(payload);
        } catch {
          // Continue scanning SSE lines.
        }
      }
    }
    return null;
  }
}

async function probeStdioMcpServer(
  server: ResolvedMcpServer,
  opts: { cwd: string; timeoutMs: number; secretValues: string[] },
): Promise<McpServerTestResult> {
  const startedAt = Date.now();
  return await new Promise<McpServerTestResult>((resolve) => {
    const childEnv = buildSanitizedChildEnv({
      purpose: "acp_test",
      overrides: {
        ...buildLocalNoProxyEnv(),
        ...(server.env ?? {}),
      },
    });
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(server.command!, server.args ?? [], {
        cwd: opts.cwd,
        env: childEnv,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: redactSecrets(err instanceof Error ? err.message : String(err), opts.secretValues),
      });
      return;
    }

    let settled = false;
    let stdoutBuf = "";
    let stderrBuf = "";
    let serverName: string | undefined;
    let serverVersion: string | undefined;
    let initOk = false;

    const killChild = () => {
      try {
        if (child.pid && process.platform !== "win32") {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // Ignore already-exited child.
      }
    };

    const finish = (result: McpServerTestResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChild();
      resolve(result);
    };

    const timer = setTimeout(() => {
      const detail = stderrBuf.trim()
        ? `连接超时 (${Math.round(opts.timeoutMs / 1000)}s): ${stderrBuf.trim()}`
        : `MCP 初始化超时 (${Math.round(opts.timeoutMs / 1000)}s)`;
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: redactSecrets(detail, opts.secretValues),
      });
    }, opts.timeoutMs);

    const sendLine = (msg: unknown) => {
      try {
        child.stdin?.write(`${JSON.stringify(msg)}\n`);
      } catch {
        // Ignore broken pipe; exit/error handlers will settle.
      }
    };

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderrBuf.length < 4000) stderrBuf += chunk;
    });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        nl = stdoutBuf.indexOf("\n");
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error !== undefined && msg.error !== null) {
            const errObj = isRecord(msg.error) ? msg.error : undefined;
            const errMsg =
              typeof errObj?.message === "string" && errObj.message.trim()
                ? errObj.message.trim()
                : "MCP initialize 失败";
            finish({
              ok: false,
              latencyMs: Date.now() - startedAt,
              error: redactSecrets(errMsg, opts.secretValues),
            });
            return;
          }
          if (!isRecord(msg.result)) {
            finish({
              ok: false,
              latencyMs: Date.now() - startedAt,
              error: "MCP initialize 响应缺少有效的 result 对象",
            });
            return;
          }
          initOk = true;
          const info = isRecord(msg.result.serverInfo) ? msg.result.serverInfo : undefined;
          if (typeof info?.name === "string") serverName = info.name;
          if (typeof info?.version === "string") serverVersion = info.version;
          sendLine({ jsonrpc: "2.0", method: "notifications/initialized" });
          sendLine({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          if (msg.error !== undefined && msg.error !== null) {
            const errObj = isRecord(msg.error) ? msg.error : undefined;
            const errMsg =
              typeof errObj?.message === "string" && errObj.message.trim()
                ? errObj.message.trim()
                : "MCP tools/list 请求失败";
            finish({
              ok: false,
              latencyMs: Date.now() - startedAt,
              error: redactSecrets(errMsg, opts.secretValues),
            });
            return;
          }
          if (!isRecord(msg.result) || !Array.isArray(msg.result.tools)) {
            finish({
              ok: false,
              latencyMs: Date.now() - startedAt,
              error: "MCP tools/list 响应格式无效（缺少 tools 数组）",
            });
            return;
          }
          const tools = msg.result.tools
            .map((t) => (isRecord(t) && typeof t.name === "string" ? t.name : null))
            .filter((name): name is string => Boolean(name));
          finish({
            ok: true,
            latencyMs: Date.now() - startedAt,
            ...(serverName ? { serverName } : {}),
            ...(serverVersion ? { serverVersion } : {}),
            tools,
          });
          return;
        }
      }
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: redactSecrets(err.message, opts.secretValues),
      });
    });

    child.on("exit", (code) => {
      const prefix = initOk
        ? `MCP 进程在完成 tools/list 前退出 (exit ${code ?? "?"})`
        : `MCP 进程异常退出 (exit ${code ?? "?"})`;
      const detail = stderrBuf.trim() ? `${prefix}: ${stderrBuf.trim()}` : prefix;
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: redactSecrets(detail, opts.secretValues),
      });
    });

    sendLine({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "mangosteen", version: getRuntimeBuildMetadata().version },
      },
    });
  });
}
