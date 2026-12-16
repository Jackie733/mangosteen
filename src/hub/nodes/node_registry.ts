import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../../core/errors.ts";
import { atomicWriteJson, readJsonStrict } from "../../core/fs.ts";
import { resolveHubDir } from "../registry.ts";
import {
  isValidRemoteNodeId,
  NODE_TOKEN_PREFIX,
  type NodeClientConfig,
  type NodeProjectSnapshot,
  type NodeRegistryFile,
  type StoredCachedProject,
  type StoredNodeRecord,
} from "./types.ts";

const REGISTRY_MAX_BYTES = 512 * 1024;
const CLIENT_CONFIG_MAX_BYTES = 16 * 1024;

export function nodesRegistryPath(hubDir: string = resolveHubDir()): string {
  return path.join(hubDir, "nodes.json");
}

export function nodeClientConfigPath(hubDir: string = resolveHubDir()): string {
  return path.join(hubDir, "node_client.json");
}

function generateNodeToken(): string {
  return `${NODE_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
}

function encodeTokenHash(token: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(token, Buffer.from(salt, "hex"), 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function verifyTokenHash(token: string, encoded: string): boolean {
  const parts = encoded.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const expected = Buffer.from(parts[2]!, "hex");
    const actual = scryptSync(token, Buffer.from(parts[1]!, "hex"), expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function normalizeNodeId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (!isValidRemoteNodeId(cleaned)) {
    throw new MangosteenError(
      "invalid_input",
      `节点 ID 无效（需由小写字母、数字或连字符组成，长度 1-32，且不可为 local）: ${raw}`,
    );
  }
  return cleaned;
}

export function readNodesRegistry(hubDir: string = resolveHubDir()): NodeRegistryFile {
  const file = nodesRegistryPath(hubDir);
  if (!fs.existsSync(file)) {
    return { schemaVersion: 1, nodes: [] };
  }
  if (!fs.lstatSync(file).isFile()) {
    throw new MangosteenError("corrupt_record", `拒绝读取非普通文件的节点注册表: ${file}`);
  }
  const raw = readJsonStrict<Partial<NodeRegistryFile>>(file, REGISTRY_MAX_BYTES);
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.nodes)) {
    throw new MangosteenError("corrupt_record", `节点注册表损坏: ${file}`);
  }
  const nodes: StoredNodeRecord[] = [];
  for (const item of raw.nodes) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.id !== "string" || !isValidRemoteNodeId(item.id)) continue;
    if (typeof item.name !== "string" || typeof item.tokenHash !== "string") continue;
    nodes.push({
      id: item.id,
      name: item.name,
      tokenHash: item.tokenHash,
      createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
      lastSeenAt: typeof item.lastSeenAt === "number" ? item.lastSeenAt : null,
      ...(item.lastMeta && typeof item.lastMeta === "object" ? { lastMeta: { ...item.lastMeta } } : {}),
      ...(Array.isArray(item.cachedProjects) ? { cachedProjects: item.cachedProjects.map((p) => ({ ...p })) } : {}),
    });
  }
  return { schemaVersion: 1, nodes };
}

function writeNodesRegistry(fileData: NodeRegistryFile, hubDir: string = resolveHubDir()): void {
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  atomicWriteJson(nodesRegistryPath(hubDir), fileData, 0o600);
}

export function listRegisteredNodes(hubDir: string = resolveHubDir()): StoredNodeRecord[] {
  return readNodesRegistry(hubDir).nodes;
}

export function getRegisteredNode(nodeId: string, hubDir: string = resolveHubDir()): StoredNodeRecord | null {
  return readNodesRegistry(hubDir).nodes.find((n) => n.id === nodeId) ?? null;
}

export function createRegisteredNode(
  input: { id: string; name?: string },
  hubDir: string = resolveHubDir(),
): { node: StoredNodeRecord; token: string } {
  const id = normalizeNodeId(input.id);
  const name = (input.name?.trim() || id).slice(0, 64);
  const reg = readNodesRegistry(hubDir);
  if (reg.nodes.some((n) => n.id === id)) {
    throw new MangosteenError("conflict", `节点已存在: ${id}`);
  }
  const token = generateNodeToken();
  const node: StoredNodeRecord = {
    id,
    name,
    tokenHash: encodeTokenHash(token),
    createdAt: Date.now(),
    lastSeenAt: null,
  };
  reg.nodes.push(node);
  writeNodesRegistry(reg, hubDir);
  return { node, token };
}

export function rotateRegisteredNodeToken(
  nodeId: string,
  hubDir: string = resolveHubDir(),
): { node: StoredNodeRecord; token: string } {
  const reg = readNodesRegistry(hubDir);
  const target = reg.nodes.find((n) => n.id === nodeId);
  if (!target) {
    throw new MangosteenError("not_found", `未找到节点: ${nodeId}`);
  }
  const token = generateNodeToken();
  target.tokenHash = encodeTokenHash(token);
  writeNodesRegistry(reg, hubDir);
  return { node: target, token };
}

export function removeRegisteredNode(nodeId: string, hubDir: string = resolveHubDir()): { removed: boolean } {
  const reg = readNodesRegistry(hubDir);
  const next = reg.nodes.filter((n) => n.id !== nodeId);
  if (next.length === reg.nodes.length) {
    throw new MangosteenError("not_found", `未找到节点: ${nodeId}`);
  }
  writeNodesRegistry({ schemaVersion: 1, nodes: next }, hubDir);
  return { removed: true };
}

export function verifyRegisteredNodeToken(
  nodeId: string,
  token: string,
  hubDir: string = resolveHubDir(),
): StoredNodeRecord | null {
  if (!nodeId || !token || !isValidRemoteNodeId(nodeId)) return null;
  const target = getRegisteredNode(nodeId, hubDir);
  if (!target) return null;
  return verifyTokenHash(token, target.tokenHash) ? target : null;
}

export function updateRegisteredNodeCache(
  nodeId: string,
  update: {
    lastSeenAt?: number;
    meta?: { platform?: string; arch?: string; hostname?: string; version?: string };
    projects?: NodeProjectSnapshot[];
  },
  hubDir: string = resolveHubDir(),
): void {
  const reg = readNodesRegistry(hubDir);
  const target = reg.nodes.find((n) => n.id === nodeId);
  if (!target) return;
  if (update.lastSeenAt !== undefined) target.lastSeenAt = update.lastSeenAt;
  if (update.meta) target.lastMeta = { ...target.lastMeta, ...update.meta };
  if (update.projects) {
    const cached: StoredCachedProject[] = update.projects.map((p) => ({
      id: p.id,
      name: p.name,
      root: p.root,
      ...(p.pinned ? { pinned: true } : {}),
      initialized: p.initialized,
      isGitRepo: p.isGitRepo,
    }));
    target.cachedProjects = cached;
  }
  writeNodesRegistry(reg, hubDir);
}

export function normalizeHubUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new MangosteenError("invalid_input", `无效的 Hub 地址: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MangosteenError("invalid_input", `Hub 地址必须以 http:// 或 https:// 开头: ${raw}`);
  }
  return parsed.origin;
}

export function readNodeClientConfig(hubDir: string = resolveHubDir()): NodeClientConfig | null {
  const file = nodeClientConfigPath(hubDir);
  if (!fs.existsSync(file)) return null;
  if (!fs.lstatSync(file).isFile()) {
    throw new MangosteenError("corrupt_record", `拒绝读取非普通文件的节点客户端配置: ${file}`);
  }
  const raw = readJsonStrict<Partial<NodeClientConfig>>(file, CLIENT_CONFIG_MAX_BYTES);
  if (
    raw.schemaVersion !== 1 ||
    typeof raw.hubUrl !== "string" ||
    typeof raw.nodeId !== "string" ||
    typeof raw.token !== "string"
  ) {
    throw new MangosteenError("corrupt_record", `节点客户端配置损坏: ${file}`);
  }
  return {
    schemaVersion: 1,
    hubUrl: raw.hubUrl,
    nodeId: raw.nodeId,
    token: raw.token,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
  };
}

export function writeNodeClientConfig(
  input: { hubUrl: string; nodeId: string; token: string },
  hubDir: string = resolveHubDir(),
): NodeClientConfig {
  const config: NodeClientConfig = {
    schemaVersion: 1,
    hubUrl: normalizeHubUrl(input.hubUrl),
    nodeId: normalizeNodeId(input.nodeId),
    token: input.token.trim(),
    updatedAt: Date.now(),
  };
  if (!config.token) {
    throw new MangosteenError("invalid_input", "节点访问令牌不能为空");
  }
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  atomicWriteJson(nodeClientConfigPath(hubDir), config, 0o600);
  return config;
}
