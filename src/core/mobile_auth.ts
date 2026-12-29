import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "./errors.ts";
import { atomicWriteJson, readJsonStrict, withNamedAdvisoryLock } from "./fs.ts";
import { resolveHubBaseDir } from "./general_workspace.ts";
import {
  formatPublicKeyFingerprint,
  fromBase64Url,
  generateX25519KeyPair,
  NOISE_DHLEN,
  sha256,
  toBase64Url,
  x25519PublicKeyFromPrivate,
  type X25519KeyPair,
} from "./noise_e2ee.ts";

export const MOBILE_IDENTITY_FILENAME = "mobile_identity.json";
export const MOBILE_CLIENTS_FILENAME = "mobile_clients.json";
export const MOBILE_CONFIG_FILENAME = "mobile_config.json";
export const MOBILE_LOCK_FILENAME = "mobile.lock";

const MAX_MOBILE_FILE_BYTES = 256 * 1024;
const DEFAULT_INVITE_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_INVITES = 32;
const CLIENT_ID_RE = /^mob-[a-f0-9]{8,24}$/;

export interface MobileIdentityFile {
  schemaVersion: 1;
  publicKeyB64: string;
  privateKeyB64: string;
  createdAt: number;
}

export interface MobileIdentity {
  keyPair: X25519KeyPair;
  publicKeyB64: string;
  fingerprint: string;
  createdAt: number;
}

export type MobileProjectScope = "all" | "allowlist";

export interface MobileClientPolicy {
  projectScope: MobileProjectScope;
  allowedProjectIds: string[];
  /** Allows creating tasks, sending turns, stop/queue/steer, plan/check/review/consult/handoff. */
  canChat: boolean;
  /** Allows responding to live elicitations & high-risk confirmations. */
  canElicit: boolean;
  /** Allows Git delivery actions (PR create/sync, Squash merge, branch commit/push). */
  canDeliver: boolean;
  /** Interactive remote shell is strictly disabled in Mobile V1. */
  canTerminal: false;
}

export interface MobileClientRecord {
  id: string;
  name: string;
  publicKeyB64: string;
  fingerprint: string;
  policy: MobileClientPolicy;
  createdAt: number;
  lastSeenAt: number | null;
}

interface MobileClientsFile {
  schemaVersion: 1;
  clients: MobileClientRecord[];
}

export interface MobileBarkCategories {
  approval: boolean;
  failure: boolean;
  finished: boolean;
}

export interface MobileBarkConfig {
  enabled: boolean;
  serverUrl: string;
  deviceKey: string;
  /** Optional 32-byte Base64URL AES-256-GCM key shared with Bark client for E2EE ciphertext pushes. */
  encryptionKeyB64?: string | null;
  categories?: MobileBarkCategories;
}

export interface MobileConfigFile {
  schemaVersion: 1;
  relayUrl?: string | null;
  relayToken?: string | null;
  lanEnabled?: boolean;
  bark?: MobileBarkConfig | null;
}

export const DEFAULT_MOBILE_CLIENT_POLICY: MobileClientPolicy = {
  projectScope: "all",
  allowedProjectIds: [],
  canChat: true,
  canElicit: true,
  canDeliver: false,
  canTerminal: false,
};

export function mobileIdentityPath(hubDir: string = resolveHubBaseDir()): string {
  return path.join(hubDir, MOBILE_IDENTITY_FILENAME);
}

export function mobileClientsPath(hubDir: string = resolveHubBaseDir()): string {
  return path.join(hubDir, MOBILE_CLIENTS_FILENAME);
}

export function mobileConfigPath(hubDir: string = resolveHubBaseDir()): string {
  return path.join(hubDir, MOBILE_CONFIG_FILENAME);
}

function mobileLockPath(hubDir: string): string {
  return path.join(hubDir, MOBILE_LOCK_FILENAME);
}

export function normalizeMobilePolicy(input?: Partial<MobileClientPolicy> | null): MobileClientPolicy {
  if (input && (input as { canTerminal?: unknown }).canTerminal === true) {
    throw new MangosteenError("capability_unsupported", "移动端 V1 不支持授予远程终端权限");
  }
  const projectScope: MobileProjectScope = input?.projectScope === "allowlist" ? "allowlist" : "all";
  const allowedProjectIds = Array.isArray(input?.allowedProjectIds)
    ? Array.from(
        new Set(
          input.allowedProjectIds
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .map((item) => item.trim()),
        ),
      )
    : [];
  return {
    projectScope,
    allowedProjectIds: projectScope === "allowlist" ? allowedProjectIds : [],
    canChat: input?.canChat ?? DEFAULT_MOBILE_CLIENT_POLICY.canChat,
    canElicit: input?.canElicit ?? DEFAULT_MOBILE_CLIENT_POLICY.canElicit,
    canDeliver: input?.canDeliver ?? DEFAULT_MOBILE_CLIENT_POLICY.canDeliver,
    canTerminal: false,
  };
}

/**
 * Reads or atomically creates `<hubDir>/mobile_identity.json` (mode 0600).
 * Never silently regenerates a corrupt identity file so paired clients cannot suffer silent MITM rotation.
 */
export function ensureMobileIdentity(hubDir: string = resolveHubBaseDir()): MobileIdentity {
  const file = mobileIdentityPath(hubDir);
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new MangosteenError("corrupt_record", `无法读取移动端身份密钥文件: ${file}`);
    }
  }

  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new MangosteenError("corrupt_record", `拒绝读取非普通文件的移动端身份密钥: ${file}`);
    }
    const raw = readJsonStrict<Partial<MobileIdentityFile>>(file, 16 * 1024);
    if (
      raw.schemaVersion !== 1 ||
      typeof raw.publicKeyB64 !== "string" ||
      typeof raw.privateKeyB64 !== "string" ||
      typeof raw.createdAt !== "number"
    ) {
      throw new MangosteenError("corrupt_record", `移动端身份密钥文件损坏: ${file}`);
    }
    const privateKey = fromBase64Url(raw.privateKeyB64);
    const publicKey = fromBase64Url(raw.publicKeyB64);
    if (privateKey.byteLength !== NOISE_DHLEN || publicKey.byteLength !== NOISE_DHLEN) {
      throw new MangosteenError("corrupt_record", `移动端身份密钥长度无效: ${file}`);
    }
    const derivedPub = x25519PublicKeyFromPrivate(privateKey);
    if (!derivedPub.equals(publicKey)) {
      throw new MangosteenError("corrupt_record", `移动端身份公私钥不匹配: ${file}`);
    }
    return {
      keyPair: { privateKey, publicKey },
      publicKeyB64: raw.publicKeyB64,
      fingerprint: formatPublicKeyFingerprint(publicKey),
      createdAt: raw.createdAt,
    };
  }

  const resolvedDir = path.resolve(hubDir);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const keyPair = generateX25519KeyPair();
  const publicKeyB64 = toBase64Url(keyPair.publicKey);
  const privateKeyB64 = toBase64Url(keyPair.privateKey);
  const createdAt = Date.now();
  const payload: MobileIdentityFile = {
    schemaVersion: 1,
    publicKeyB64,
    privateKeyB64,
    createdAt,
  };
  atomicWriteJson(file, payload, 0o600);
  return {
    keyPair,
    publicKeyB64,
    fingerprint: formatPublicKeyFingerprint(keyPair.publicKey),
    createdAt,
  };
}

/** Computes an opaque 32-hex mailbox ID so the blind relay never learns raw runtimeId or static public keys. */
export function computeRelayMailboxId(runtimeId: string, runtimePublicKey: Uint8Array | string): string {
  const pubB64 = typeof runtimePublicKey === "string" ? runtimePublicKey : toBase64Url(runtimePublicKey);
  return sha256(Buffer.from(`mangosteen-mailbox-v1:${runtimeId}:${pubB64}`, "utf8"))
    .subarray(0, 16)
    .toString("hex");
}

function readMobileClientsFile(hubDir: string): MobileClientsFile {
  const file = mobileClientsPath(hubDir);
  if (!fs.existsSync(file)) {
    return { schemaVersion: 1, clients: [] };
  }
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new MangosteenError("corrupt_record", `拒绝读取非普通文件的移动设备列表: ${file}`);
  }
  const raw = readJsonStrict<Partial<MobileClientsFile>>(file, MAX_MOBILE_FILE_BYTES);
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.clients)) {
    throw new MangosteenError("corrupt_record", `移动设备授权文件损坏: ${file}`);
  }
  const clients: MobileClientRecord[] = [];
  for (const item of raw.clients) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.id !== "string" ||
      !CLIENT_ID_RE.test(item.id) ||
      typeof item.name !== "string" ||
      typeof item.publicKeyB64 !== "string" ||
      typeof item.createdAt !== "number"
    ) {
      throw new MangosteenError("corrupt_record", `移动设备授权条目损坏: ${file}`);
    }
    const pub = fromBase64Url(item.publicKeyB64);
    if (pub.byteLength !== NOISE_DHLEN) {
      throw new MangosteenError("corrupt_record", `移动设备公钥长度无效: ${item.id}`);
    }
    clients.push({
      id: item.id,
      name: item.name,
      publicKeyB64: item.publicKeyB64,
      fingerprint: typeof item.fingerprint === "string" ? item.fingerprint : formatPublicKeyFingerprint(pub),
      policy: normalizeMobilePolicy(item.policy),
      createdAt: item.createdAt,
      lastSeenAt: typeof item.lastSeenAt === "number" ? item.lastSeenAt : null,
    });
  }
  return { schemaVersion: 1, clients };
}

export function listPairedMobileClients(hubDir: string = resolveHubBaseDir()): MobileClientRecord[] {
  return readMobileClientsFile(hubDir).clients;
}

export function findPairedMobileClientByPublicKey(
  publicKey: Uint8Array | string,
  hubDir: string = resolveHubBaseDir(),
): MobileClientRecord | null {
  const pubB64 = typeof publicKey === "string" ? publicKey : toBase64Url(publicKey);
  return readMobileClientsFile(hubDir).clients.find((c) => c.publicKeyB64 === pubB64) ?? null;
}

export function findPairedMobileClientById(
  clientId: string,
  hubDir: string = resolveHubBaseDir(),
): MobileClientRecord | null {
  return readMobileClientsFile(hubDir).clients.find((c) => c.id === clientId) ?? null;
}

export async function registerPairedMobileClient(
  input: {
    name: string;
    publicKey: Uint8Array;
    policy?: Partial<MobileClientPolicy>;
  },
  hubDir: string = resolveHubBaseDir(),
): Promise<MobileClientRecord> {
  if (input.publicKey.byteLength !== NOISE_DHLEN) {
    throw new MangosteenError("invalid_input", "移动客户端公钥长度必须为 32 字节");
  }
  const cleanName = input.name.trim().slice(0, 64) || "iPhone";
  const publicKeyB64 = toBase64Url(input.publicKey);
  const fingerprint = formatPublicKeyFingerprint(input.publicKey);
  const policy = normalizeMobilePolicy(input.policy);

  const dir = path.resolve(hubDir);
  return withNamedAdvisoryLock(mobileLockPath(dir), () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = readMobileClientsFile(dir);
    const now = Date.now();
    const existingIdx = file.clients.findIndex((c) => c.publicKeyB64 === publicKeyB64);
    const record: MobileClientRecord =
      existingIdx >= 0
        ? {
            ...file.clients[existingIdx]!,
            name: cleanName,
            policy,
            lastSeenAt: now,
          }
        : {
            id: `mob-${randomBytes(6).toString("hex")}`,
            name: cleanName,
            publicKeyB64,
            fingerprint,
            policy,
            createdAt: now,
            lastSeenAt: now,
          };
    if (existingIdx >= 0) {
      file.clients[existingIdx] = record;
    } else {
      file.clients.push(record);
    }
    atomicWriteJson(mobileClientsPath(dir), file, 0o600);
    return record;
  });
}

export async function updatePairedMobileClientPolicy(
  clientId: string,
  patch: { name?: string; policy?: Partial<MobileClientPolicy> },
  hubDir: string = resolveHubBaseDir(),
): Promise<MobileClientRecord> {
  const dir = path.resolve(hubDir);
  return withNamedAdvisoryLock(mobileLockPath(dir), () => {
    const file = readMobileClientsFile(dir);
    const idx = file.clients.findIndex((c) => c.id === clientId);
    if (idx < 0) {
      throw new MangosteenError("not_found", `未找到已配对的移动设备: ${clientId}`);
    }
    const prev = file.clients[idx]!;
    const updated: MobileClientRecord = {
      ...prev,
      ...(typeof patch.name === "string" && patch.name.trim() ? { name: patch.name.trim().slice(0, 64) } : {}),
      ...(patch.policy ? { policy: normalizeMobilePolicy({ ...prev.policy, ...patch.policy }) } : {}),
    };
    file.clients[idx] = updated;
    atomicWriteJson(mobileClientsPath(dir), file, 0o600);
    return updated;
  });
}

export async function touchMobileClientLastSeen(
  clientId: string,
  hubDir: string = resolveHubBaseDir(),
): Promise<void> {
  const dir = path.resolve(hubDir);
  if (!fs.existsSync(mobileClientsPath(dir))) return;
  await withNamedAdvisoryLock(mobileLockPath(dir), () => {
    const file = readMobileClientsFile(dir);
    const target = file.clients.find((c) => c.id === clientId);
    if (!target) return;
    target.lastSeenAt = Date.now();
    atomicWriteJson(mobileClientsPath(dir), file, 0o600);
  });
}

export async function revokePairedMobileClient(
  clientId: string,
  hubDir: string = resolveHubBaseDir(),
): Promise<{ revoked: boolean; client?: MobileClientRecord }> {
  const dir = path.resolve(hubDir);
  if (!fs.existsSync(mobileClientsPath(dir))) {
    return { revoked: false };
  }
  return withNamedAdvisoryLock(mobileLockPath(dir), () => {
    const file = readMobileClientsFile(dir);
    const idx = file.clients.findIndex((c) => c.id === clientId);
    if (idx < 0) return { revoked: false };
    const [removed] = file.clients.splice(idx, 1);
    atomicWriteJson(mobileClientsPath(dir), file, 0o600);
    return { revoked: true, client: removed };
  });
}

export function readMobileConfig(hubDir: string = resolveHubBaseDir()): MobileConfigFile {
  const file = mobileConfigPath(hubDir);
  if (!fs.existsSync(file)) {
    return { schemaVersion: 1, relayUrl: null, relayToken: null, lanEnabled: true, bark: null };
  }
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new MangosteenError("corrupt_record", `拒绝读取非普通文件的移动端配置文件: ${file}`);
  }
  const raw = readJsonStrict<Partial<MobileConfigFile>>(file, 32 * 1024);
  if (raw.schemaVersion !== 1) {
    throw new MangosteenError("corrupt_record", `移动端配置文件损坏: ${file}`);
  }
  return {
    schemaVersion: 1,
    relayUrl: typeof raw.relayUrl === "string" && raw.relayUrl.trim() ? raw.relayUrl.trim() : null,
    relayToken: typeof raw.relayToken === "string" && raw.relayToken.trim() ? raw.relayToken.trim() : null,
    lanEnabled: raw.lanEnabled !== false,
    bark: raw.bark ?? null,
  };
}

export async function writeMobileConfig(
  patch: Partial<Omit<MobileConfigFile, "schemaVersion">>,
  hubDir: string = resolveHubBaseDir(),
): Promise<MobileConfigFile> {
  const dir = path.resolve(hubDir);
  return withNamedAdvisoryLock(mobileLockPath(dir), () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const prev = readMobileConfig(dir);
    let relayUrl = prev.relayUrl ?? null;
    if (patch.relayUrl !== undefined) {
      if (patch.relayUrl === null || patch.relayUrl.trim() === "") {
        relayUrl = null;
      } else {
        let parsed: URL;
        try {
          parsed = new URL(patch.relayUrl.trim());
        } catch {
          throw new MangosteenError("invalid_input", `无效的盲中继地址: ${patch.relayUrl}`);
        }
        if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:" && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new MangosteenError("invalid_input", "盲中继地址必须以 wss:// / ws:// / https:// / http:// 开头");
        }
        relayUrl = parsed.toString().replace(/\/+$/, "");
      }
    }

    let bark = prev.bark ?? null;
    if (patch.bark !== undefined) {
      if (patch.bark === null) {
        bark = null;
      } else {
        let parsed: URL;
        try {
          parsed = new URL(patch.bark.serverUrl.trim());
        } catch {
          throw new MangosteenError("invalid_input", `无效的 Bark 服务地址: ${patch.bark.serverUrl}`);
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new MangosteenError("invalid_input", "Bark 服务地址必须以 http:// 或 https:// 开头");
        }
        if (!patch.bark.deviceKey?.trim()) {
          throw new MangosteenError("invalid_input", "Bark 配置缺少 deviceKey");
        }
        if (patch.bark.encryptionKeyB64) {
          const keyBuf = fromBase64Url(patch.bark.encryptionKeyB64);
          if (keyBuf.byteLength !== 32) {
            throw new MangosteenError("invalid_input", "Bark AES-256-GCM 加密密钥必须为 32 字节 Base64URL");
          }
        }
        bark = {
          enabled: patch.bark.enabled !== false,
          serverUrl: parsed.toString().replace(/\/+$/, ""),
          deviceKey: patch.bark.deviceKey.trim(),
          encryptionKeyB64: patch.bark.encryptionKeyB64?.trim() || null,
          categories: {
            approval: patch.bark.categories?.approval ?? true,
            failure: patch.bark.categories?.failure ?? true,
            finished: patch.bark.categories?.finished ?? false,
          },
        };
      }
    }

    const next: MobileConfigFile = {
      schemaVersion: 1,
      relayUrl,
      relayToken:
        patch.relayToken !== undefined
          ? patch.relayToken && patch.relayToken.trim()
            ? patch.relayToken.trim()
            : null
          : prev.relayToken ?? null,
      lanEnabled: patch.lanEnabled !== undefined ? patch.lanEnabled : prev.lanEnabled !== false,
      bark,
    };
    atomicWriteJson(mobileConfigPath(dir), next, 0o600);
    return next;
  });
}

export interface ParsedPairingUri {
  version: 1;
  runtimeId: string;
  runtimePublicKey: Buffer;
  runtimePublicKeyB64: string;
  inviteId: string;
  relayUrl?: string;
  lanAddress?: string;
}

/**
 * Builds a short-lived pairing URI using the URL fragment (`#...`) so neither web servers
 * nor relays ever see pairing parameters in HTTP request logs. Never includes private keys.
 */
export function buildPairingUri(params: {
  runtimeId: string;
  runtimePublicKeyB64: string;
  inviteId: string;
  relayUrl?: string | null;
  lanAddress?: string | null;
}): string {
  const frag = new URLSearchParams();
  frag.set("v", "1");
  frag.set("rid", params.runtimeId);
  frag.set("rpk", params.runtimePublicKeyB64);
  frag.set("inv", params.inviteId);
  if (params.relayUrl) frag.set("relay", params.relayUrl);
  if (params.lanAddress) frag.set("lan", params.lanAddress);
  return `mangosteen://pair#${frag.toString()}`;
}

export function parsePairingUri(raw: string): ParsedPairingUri {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new MangosteenError("invalid_input", "配对链接格式无效");
  }
  if (url.protocol !== "mangosteen:" || url.hostname !== "pair") {
    throw new MangosteenError("invalid_input", "不是有效的 Mangosteen 配对链接（需以 mangosteen://pair# 开头）");
  }
  const hash = url.hash.startsWith("#") ? url.hash.slice(1) : "";
  if (!hash) {
    throw new MangosteenError("invalid_input", "配对链接缺少参数片段");
  }
  const params = new URLSearchParams(hash);
  if (params.get("v") !== "1") {
    throw new MangosteenError("protocol_mismatch", `不支持的配对协议版本: ${params.get("v") ?? "missing"}`);
  }
  const runtimeId = params.get("rid")?.trim() ?? "";
  const rpk = params.get("rpk")?.trim() ?? "";
  const inviteId = params.get("inv")?.trim() ?? "";
  if (!runtimeId || !rpk || !inviteId) {
    throw new MangosteenError("invalid_input", "配对链接缺少必要字段（rid / rpk / inv）");
  }
  const runtimePublicKey = fromBase64Url(rpk);
  if (runtimePublicKey.byteLength !== NOISE_DHLEN) {
    throw new MangosteenError("invalid_input", "配对链接中的设备公钥长度无效");
  }
  const relayUrl = params.get("relay")?.trim() || undefined;
  const lanAddress = params.get("lan")?.trim() || undefined;
  return {
    version: 1,
    runtimeId,
    runtimePublicKey,
    runtimePublicKeyB64: rpk,
    inviteId,
    ...(relayUrl ? { relayUrl } : {}),
    ...(lanAddress ? { lanAddress } : {}),
  };
}

export type PairingInviteStatus = "waiting_scan" | "pending_approval" | "approved" | "rejected" | "expired";

export interface PairingInvitePublicView {
  inviteId: string;
  uri: string;
  status: PairingInviteStatus;
  createdAt: number;
  expiresAt: number;
  defaultPolicy: MobileClientPolicy;
  sasCode: string | null;
  clientName: string | null;
  clientFingerprint: string | null;
  approvedClientId: string | null;
}

interface InternalInvite {
  inviteId: string;
  uri: string;
  status: PairingInviteStatus;
  createdAt: number;
  expiresAt: number;
  defaultPolicy: MobileClientPolicy;
  sasCode: string | null;
  clientName: string | null;
  clientPublicKey: Buffer | null;
  clientFingerprint: string | null;
  approvedClientId: string | null;
  decisionResolvers: Array<(decision: { approved: true; client: MobileClientRecord } | { approved: false; reason: string }) => void>;
}

/**
 * In-memory ephemeral single-use pairing invite registry.
 * Invites expire after 5 minutes (default), can never be reused once scanned/completed,
 * and require explicit desktop/CLI confirmation after SAS verification.
 */
export class PairingInviteStore {
  private readonly invites = new Map<string, InternalInvite>();
  private readonly now: () => number;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? Date.now;
  }

  private sweepExpired(): void {
    const t = this.now();
    for (const invite of this.invites.values()) {
      if ((invite.status === "waiting_scan" || invite.status === "pending_approval") && t >= invite.expiresAt) {
        invite.status = "expired";
        const resolvers = invite.decisionResolvers.splice(0);
        for (const resolve of resolvers) {
          resolve({ approved: false, reason: "invite_expired" });
        }
      }
    }
    if (this.invites.size > MAX_PENDING_INVITES) {
      const sorted = Array.from(this.invites.values()).sort((a, b) => a.createdAt - b.createdAt);
      for (const item of sorted) {
        if (this.invites.size <= MAX_PENDING_INVITES) break;
        if (item.status !== "waiting_scan" && item.status !== "pending_approval") {
          this.invites.delete(item.inviteId);
        }
      }
    }
  }

  createInvite(input: {
    runtimeId: string;
    runtimePublicKeyB64: string;
    relayUrl?: string | null;
    lanAddress?: string | null;
    defaultPolicy?: Partial<MobileClientPolicy>;
    ttlMs?: number;
  }): PairingInvitePublicView {
    this.sweepExpired();
    const createdAt = this.now();
    const ttlMs = Math.max(5_000, Math.min(input.ttlMs ?? DEFAULT_INVITE_TTL_MS, 15 * 60 * 1000));
    const inviteId = `inv-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const defaultPolicy = normalizeMobilePolicy(input.defaultPolicy);
    const uri = buildPairingUri({
      runtimeId: input.runtimeId,
      runtimePublicKeyB64: input.runtimePublicKeyB64,
      inviteId,
      relayUrl: input.relayUrl,
      lanAddress: input.lanAddress,
    });
    const entry: InternalInvite = {
      inviteId,
      uri,
      status: "waiting_scan",
      createdAt,
      expiresAt: createdAt + ttlMs,
      defaultPolicy,
      sasCode: null,
      clientName: null,
      clientPublicKey: null,
      clientFingerprint: null,
      approvedClientId: null,
      decisionResolvers: [],
    };
    this.invites.set(inviteId, entry);
    return this.toPublicView(entry);
  }

  getInvite(inviteId: string): PairingInvitePublicView | null {
    this.sweepExpired();
    const entry = this.invites.get(inviteId);
    return entry ? this.toPublicView(entry) : null;
  }

  listInvites(): PairingInvitePublicView[] {
    this.sweepExpired();
    return Array.from(this.invites.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((entry) => this.toPublicView(entry));
  }

  /**
   * Claims a `waiting_scan` invite once Noise_XX has completed and derived the 6-digit SAS code.
   * Rejects expired, unknown, or already-claimed/used invites.
   */
  claimForApproval(
    inviteId: string,
    handshake: { clientPublicKey: Buffer; clientName: string; sasCode: string },
  ): Promise<{ approved: true; client: MobileClientRecord } | { approved: false; reason: string }> {
    this.sweepExpired();
    const entry = this.invites.get(inviteId);
    if (!entry) {
      throw new MangosteenError("not_found", "配对邀请不存在或已清理", { reason: "invite_not_found" });
    }
    if (entry.status === "expired" || this.now() >= entry.expiresAt) {
      entry.status = "expired";
      throw new MangosteenError("conflict", "配对邀请已过期，请在电脑端重新生成二维码", { reason: "invite_expired" });
    }
    if (entry.status !== "waiting_scan") {
      throw new MangosteenError("conflict", "该配对邀请已被使用或取消，无法重复使用", { reason: "invite_used" });
    }

    entry.status = "pending_approval";
    entry.clientPublicKey = Buffer.from(handshake.clientPublicKey);
    entry.clientName = handshake.clientName.trim().slice(0, 64) || "iPhone";
    entry.clientFingerprint = formatPublicKeyFingerprint(handshake.clientPublicKey);
    entry.sasCode = handshake.sasCode;

    return new Promise((resolve) => {
      entry.decisionResolvers.push(resolve);
    });
  }

  async approve(
    inviteId: string,
    options?: {
      name?: string;
      policy?: Partial<MobileClientPolicy>;
      hubDir?: string;
    },
  ): Promise<MobileClientRecord> {
    this.sweepExpired();
    const entry = this.invites.get(inviteId);
    if (!entry) {
      throw new MangosteenError("not_found", "配对邀请不存在");
    }
    if (entry.status === "expired" || this.now() >= entry.expiresAt) {
      entry.status = "expired";
      throw new MangosteenError("conflict", "配对邀请已过期，请重新生成二维码");
    }
    if (entry.status !== "pending_approval" || !entry.clientPublicKey) {
      throw new MangosteenError("invalid_transition", `当前邀请状态 (${entry.status}) 尚未等待核对确认`);
    }

    const mergedPolicy = normalizeMobilePolicy({
      ...entry.defaultPolicy,
      ...options?.policy,
    });
    const client = await registerPairedMobileClient(
      {
        name: options?.name?.trim() || entry.clientName || "iPhone",
        publicKey: entry.clientPublicKey,
        policy: mergedPolicy,
      },
      options?.hubDir,
    );

    entry.status = "approved";
    entry.approvedClientId = client.id;
    const resolvers = entry.decisionResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve({ approved: true, client });
    }
    return client;
  }

  reject(inviteId: string, reason = "rejected_by_host"): boolean {
    this.sweepExpired();
    const entry = this.invites.get(inviteId);
    if (!entry) return false;
    if (entry.status !== "waiting_scan" && entry.status !== "pending_approval") return false;
    entry.status = "rejected";
    const resolvers = entry.decisionResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve({ approved: false, reason });
    }
    return true;
  }

  private toPublicView(entry: InternalInvite): PairingInvitePublicView {
    return {
      inviteId: entry.inviteId,
      uri: entry.uri,
      status: entry.status,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      defaultPolicy: entry.defaultPolicy,
      sasCode: entry.sasCode,
      clientName: entry.clientName,
      clientFingerprint: entry.clientFingerprint,
      approvedClientId: entry.approvedClientId,
    };
  }
}

export type MobilePermissionKind = "read" | "chat" | "elicit" | "deliver" | "terminal" | "admin";

export function isProjectAllowedForMobileClient(client: MobileClientRecord, projectId: string): boolean {
  if (client.policy.projectScope === "all") return true;
  return client.policy.allowedProjectIds.includes(projectId);
}

/** Enforces per-device capability and project-allowlist checks on every `/api/mobile/v1` request. */
export function assertMobileClientAuthorized(
  client: MobileClientRecord,
  permission: MobilePermissionKind,
  projectId?: string | null,
): void {
  if (permission === "terminal") {
    throw new MangosteenError("capability_unsupported", "远程终端未对移动端开放");
  }
  if (permission === "admin") {
    throw new MangosteenError("capability_unsupported", "本地高权限管理面不向移动端开放");
  }
  if (projectId && !isProjectAllowedForMobileClient(client, projectId)) {
    throw new MangosteenError("forbidden", `当前移动设备未被授权访问项目: ${projectId}`);
  }
  if (permission === "chat" && !client.policy.canChat) {
    throw new MangosteenError("forbidden", "当前移动设备为只读权限，禁止发送任务或修改操作");
  }
  if (permission === "elicit" && !client.policy.canElicit) {
    throw new MangosteenError("forbidden", "当前移动设备未被授予操作确认与提问回复权限");
  }
  if (permission === "deliver" && !client.policy.canDeliver) {
    throw new MangosteenError("forbidden", "当前移动设备未被授予 Git 交付权限，请在电脑上操作或提升授权");
  }
}
