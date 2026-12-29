import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "./errors.ts";
import { atomicWriteJson, readJsonStrict } from "./fs.ts";

export const MOBILE_IDEMPOTENCY_FILENAME = "mobile_idempotency.json";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 2_000;
const MAX_PERSISTED_BYTES = 4 * 1024 * 1024;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

export interface IdempotencyReceipt {
  clientId: string;
  key: string;
  requestHash: string;
  state: "in_progress" | "completed";
  status?: number;
  body?: unknown;
  createdAt: number;
  completedAt?: number;
  expiresAt: number;
}

interface PersistedIdempotencyFile {
  schemaVersion: 1;
  receipts: IdempotencyReceipt[];
}

export type IdempotencyBeginResult =
  | { kind: "acquired" }
  | { kind: "replay"; status: number; body: unknown; completedAt: number }
  | { kind: "in_progress" }
  | { kind: "payload_mismatch" };

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) sorted[key] = canonicalizeValue(v);
  }
  return sorted;
}

/** Deterministic SHA-256 hash over method + path + canonicalized JSON body. */
export function hashIdempotencyRequest(method: string, routePath: string, body: unknown): string {
  const payload = JSON.stringify({
    method: method.toUpperCase(),
    path: routePath,
    body: canonicalizeValue(body ?? null),
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function validateIdempotencyKey(raw: string | null | undefined): string {
  const cleaned = typeof raw === "string" ? raw.trim() : "";
  if (!IDEMPOTENCY_KEY_RE.test(cleaned)) {
    throw new MangosteenError(
      "invalid_input",
      "变更操作必须提供合法的 Idempotency-Key（8-128 位字母/数字/._:-）",
    );
  }
  return cleaned;
}

export interface IdempotencyStoreOptions {
  persistPath?: string | null;
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/**
 * Per-client write idempotency receipt store preventing duplicate task creation, duplicate
 * message turns, duplicate elicitation responses, and duplicate Git deliveries across flaky
 * Wi-Fi/5G network transitions.
 */
export class IdempotencyStore {
  private readonly receipts = new Map<string, IdempotencyReceipt>();
  private readonly persistPath: string | null;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: IdempotencyStoreOptions = {}) {
    this.persistPath = options.persistPath ?? null;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
    this.loadFromDisk();
  }

  private mapKey(clientId: string, key: string): string {
    return `${clientId}::${key}`;
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const stat = fs.lstatSync(this.persistPath);
      if (stat.isSymbolicLink() || !stat.isFile()) return;
      const raw = readJsonStrict<Partial<PersistedIdempotencyFile>>(this.persistPath, MAX_PERSISTED_BYTES);
      if (raw.schemaVersion !== 1 || !Array.isArray(raw.receipts)) return;
      const t = this.now();
      for (const item of raw.receipts) {
        if (
          !item ||
          typeof item.clientId !== "string" ||
          typeof item.key !== "string" ||
          typeof item.requestHash !== "string" ||
          item.state !== "completed" ||
          typeof item.expiresAt !== "number" ||
          item.expiresAt <= t
        ) {
          continue;
        }
        this.receipts.set(this.mapKey(item.clientId, item.key), item);
      }
    } catch {
      // Corrupt idempotency cache should never block server startup; start fresh.
    }
  }

  private flushToDisk(): void {
    if (!this.persistPath) return;
    try {
      const dir = path.dirname(this.persistPath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const completed = Array.from(this.receipts.values()).filter((r) => r.state === "completed");
      atomicWriteJson(this.persistPath, { schemaVersion: 1, receipts: completed }, 0o600);
    } catch {
      // Best-effort persistence; in-memory table stays authoritative for current process.
    }
  }

  private prune(): void {
    const t = this.now();
    for (const [k, v] of this.receipts) {
      if (v.expiresAt <= t) {
        this.receipts.delete(k);
      }
    }
    if (this.receipts.size > this.maxEntries) {
      const ordered = Array.from(this.receipts.entries()).sort((a, b) => a[1].createdAt - b[1].createdAt);
      const excess = this.receipts.size - this.maxEntries;
      for (let i = 0; i < excess; i++) {
        const entry = ordered[i];
        if (entry && entry[1].state === "completed") {
          this.receipts.delete(entry[0]);
        }
      }
    }
  }

  begin(clientId: string, rawKey: string, requestHash: string): IdempotencyBeginResult {
    const key = validateIdempotencyKey(rawKey);
    this.prune();
    const composite = this.mapKey(clientId, key);
    const existing = this.receipts.get(composite);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return { kind: "payload_mismatch" };
      }
      if (existing.state === "in_progress") {
        return { kind: "in_progress" };
      }
      return {
        kind: "replay",
        status: existing.status ?? 200,
        body: existing.body,
        completedAt: existing.completedAt ?? existing.createdAt,
      };
    }

    const now = this.now();
    this.receipts.set(composite, {
      clientId,
      key,
      requestHash,
      state: "in_progress",
      createdAt: now,
      expiresAt: now + this.ttlMs,
    });
    return { kind: "acquired" };
  }

  complete(clientId: string, rawKey: string, status: number, body: unknown): void {
    const key = validateIdempotencyKey(rawKey);
    const composite = this.mapKey(clientId, key);
    const existing = this.receipts.get(composite);
    if (!existing) return;
    existing.state = "completed";
    existing.status = status;
    existing.body = body;
    existing.completedAt = this.now();
    this.prune();
    this.flushToDisk();
  }

  abort(clientId: string, rawKey: string): void {
    const key = validateIdempotencyKey(rawKey);
    const composite = this.mapKey(clientId, key);
    const existing = this.receipts.get(composite);
    if (existing && existing.state === "in_progress") {
      this.receipts.delete(composite);
    }
  }

  lookup(clientId: string, rawKey: string): IdempotencyReceipt | null {
    const key = validateIdempotencyKey(rawKey);
    this.prune();
    const entry = this.receipts.get(this.mapKey(clientId, key));
    return entry ? { ...entry } : null;
  }

  clearClient(clientId: string): void {
    let changed = false;
    for (const [k, v] of this.receipts) {
      if (v.clientId === clientId) {
        this.receipts.delete(k);
        changed = true;
      }
    }
    if (changed) this.flushToDisk();
  }
}
