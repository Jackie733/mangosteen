import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "./errors.ts";
import { atomicWriteJson, readJsonStrict, withNamedAdvisoryLock } from "./fs.ts";
import { resolveHubBaseDir } from "./general_workspace.ts";

export const NODE_EXPORT_FILENAME = "node_export.json";
export const NODE_EXPORT_LOCK_FILENAME = "node_export.lock";

const NODE_EXPORT_MAX_BYTES = 16 * 1024;
const LOCAL_NODE_ID = "local";
const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface NodeExportConfig {
  schemaVersion: 1;
  hubUrl: string;
  nodeId: string;
}

export interface NodeExportConfigInput {
  hubUrl: string;
  nodeId: string;
}

/** Structural subset of `NodeClientConfig` so `src/core` stays decoupled from `src/hub`. */
export interface NodeClientConfigLike {
  hubUrl: string;
  nodeId: string;
  token?: string;
}

export type NodeExportValidationReason =
  | "client_missing"
  | "token_missing"
  | "hub_url_mismatch"
  | "node_id_mismatch";

export type NodeExportValidationResult =
  | { ok: true; hubUrl: string; nodeId: string }
  | { ok: false; reason: NodeExportValidationReason; message: string };

export function nodeExportConfigPath(hubDir: string = resolveHubBaseDir()): string {
  return path.join(hubDir, NODE_EXPORT_FILENAME);
}

export function nodeExportLockPath(hubDir: string = resolveHubBaseDir()): string {
  return path.join(hubDir, NODE_EXPORT_LOCK_FILENAME);
}

function normalizeExportHubUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new MangosteenError("invalid_input", `无效的共享目标 Hub 地址: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MangosteenError("invalid_input", `共享目标 Hub 地址必须以 http:// 或 https:// 开头: ${raw}`);
  }
  return parsed.origin;
}

function normalizeExportNodeId(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === LOCAL_NODE_ID || !NODE_ID_RE.test(cleaned)) {
    throw new MangosteenError(
      "invalid_input",
      `共享节点 ID 无效（需由小写字母、数字或连字符组成，长度 1-32，且不可为 local）: ${raw}`,
    );
  }
  return cleaned;
}

function isLoopbackIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (bare === "localhost" || bare === "localhost.") return true;
  if (isLoopbackIpv4(bare)) return true;
  if (bare === "::1" || bare === "0:0:0:0:0:0:0:1") return true;
  // IPv4-mapped IPv6 loopback (`[::ffff:127.0.0.1]` canonicalizes to `::ffff:7f00:1` in WHATWG URL).
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(bare)) return true;
  if (bare.startsWith("::ffff:") && isLoopbackIpv4(bare.slice("::ffff:".length))) return true;
  return false;
}

/**
 * Returns `true` when `url` uses cleartext `http://` or `ws://` targeting a non-loopback host.
 * Encrypted transports (`https://`, `wss://`) and loopback hosts (`127.0.0.0/8`, `localhost`, `[::1]`) return `false`.
 */
export function isInsecureNonLoopbackUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== "http:" && proto !== "ws:") {
    return false;
  }
  return !isLoopbackHost(parsed.hostname);
}

/**
 * Reads `<hubDir>/node_export.json` if present.
 * Returns `null` when absent; throws `MangosteenError("corrupt_record")` when malformed.
 */
export function readNodeExportConfig(hubDir: string = resolveHubBaseDir()): NodeExportConfig | null {
  const file = nodeExportConfigPath(hubDir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new MangosteenError("corrupt_record", `无法读取节点共享授权配置: ${file}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new MangosteenError("corrupt_record", `拒绝读取非普通文件的节点共享授权配置: ${file}`);
  }
  const raw = readJsonStrict<Record<string, unknown>>(file, NODE_EXPORT_MAX_BYTES);
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    raw.schemaVersion !== 1 ||
    typeof raw.hubUrl !== "string" ||
    typeof raw.nodeId !== "string"
  ) {
    throw new MangosteenError("corrupt_record", `节点共享授权配置损坏: ${file}`);
  }
  let hubUrl: string;
  let nodeId: string;
  try {
    hubUrl = normalizeExportHubUrl(raw.hubUrl);
    nodeId = normalizeExportNodeId(raw.nodeId);
  } catch {
    throw new MangosteenError("corrupt_record", `节点共享授权配置字段无效: ${file}`);
  }
  return {
    schemaVersion: 1,
    hubUrl,
    nodeId,
  };
}

/**
 * Atomically persists `<hubDir>/node_export.json` (mode 0600) under `withNamedAdvisoryLock`.
 * Strictly writes only `{ schemaVersion: 1, hubUrl, nodeId }` and NEVER copies tokens.
 */
export async function writeNodeExportConfig(
  config: NodeExportConfigInput,
  hubDir: string = resolveHubBaseDir(),
): Promise<NodeExportConfig> {
  const normalized: NodeExportConfig = {
    schemaVersion: 1,
    hubUrl: normalizeExportHubUrl(config.hubUrl),
    nodeId: normalizeExportNodeId(config.nodeId),
  };
  const dir = path.resolve(hubDir);
  return withNamedAdvisoryLock(nodeExportLockPath(dir), () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteJson(nodeExportConfigPath(dir), normalized, 0o600);
    return normalized;
  });
}

/**
 * Idempotently removes `<hubDir>/node_export.json` under `withNamedAdvisoryLock`.
 * Succeeds with `{ removed: false }` when the file (or hubDir) does not exist.
 */
export async function removeNodeExportConfig(
  hubDir: string = resolveHubBaseDir(),
): Promise<{ removed: boolean }> {
  const dir = path.resolve(hubDir);
  const file = nodeExportConfigPath(dir);
  if (!fs.existsSync(dir)) {
    return { removed: false };
  }
  return withNamedAdvisoryLock(nodeExportLockPath(dir), () => {
    try {
      fs.unlinkSync(file);
      return { removed: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { removed: false };
      }
      throw error;
    }
  });
}

/**
 * Validates that an enabled `node_export.json` authorization still targets the same
 * `(hubUrl, nodeId)` as `node_client.json` and that the client holds a non-empty token.
 * Token rotation for the same `(hubUrl, nodeId)` remains valid without re-authorizing.
 */
export function validateNodeExportAgainstClient(
  exportCfg: NodeExportConfig,
  clientCfg: NodeClientConfigLike | null | undefined,
): NodeExportValidationResult {
  if (!clientCfg) {
    return {
      ok: false,
      reason: "client_missing",
      message: "未找到节点客户端配置 (node_client.json)，请先运行 mgs node connect",
    };
  }

  let normalizedExportUrl: string;
  try {
    normalizedExportUrl = normalizeExportHubUrl(exportCfg.hubUrl);
  } catch {
    normalizedExportUrl = exportCfg.hubUrl.trim();
  }

  let normalizedClientUrl: string;
  try {
    normalizedClientUrl = normalizeExportHubUrl(clientCfg.hubUrl);
  } catch {
    normalizedClientUrl = clientCfg.hubUrl.trim();
  }

  if (normalizedClientUrl !== normalizedExportUrl) {
    return {
      ok: false,
      reason: "hub_url_mismatch",
      message: `共享授权目标 Hub (${normalizedExportUrl}) 与当前节点客户端配置 (${normalizedClientUrl}) 不一致，请重新授权`,
    };
  }

  const exportNodeId = exportCfg.nodeId.trim().toLowerCase();
  const clientNodeId = clientCfg.nodeId.trim().toLowerCase();
  if (clientNodeId !== exportNodeId) {
    return {
      ok: false,
      reason: "node_id_mismatch",
      message: `共享授权节点 ID (${exportNodeId}) 与当前节点客户端配置 (${clientNodeId}) 不一致，请重新授权`,
    };
  }

  if (typeof clientCfg.token !== "string" || clientCfg.token.trim().length === 0) {
    return {
      ok: false,
      reason: "token_missing",
      message: "节点客户端配置缺少访问令牌，请重新连接或轮换令牌",
    };
  }

  return {
    ok: true,
    hubUrl: normalizedExportUrl,
    nodeId: exportNodeId,
  };
}
