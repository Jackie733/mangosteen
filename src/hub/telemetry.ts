import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import type { AgentAction, AgentRunRecord } from "../core/types.ts";
import { atomicWriteJson, readJsonStrict, withFileLockSync } from "../core/fs.ts";
import { resolveQuotaPool } from "./pricing.ts";
import { resolveHubDir } from "./registry.ts";

const DEFAULT_COOLDOWN_MS = 15 * 60_000;

export interface ModelStageStats {
  harness: string;
  model: string;
  action: AgentAction;
  totalRuns: number;
  succeededRuns: number;
  failedRuns: number;
  timedOutRuns: number;
  rateLimitedRuns: number;
  degradedRuns: number;
  totalDurationMs: number;
  avgDurationMs: number;
  lastRunAt: number;
  lastRateLimitedAt?: number;
  totalTokens?: number;
  totalInputTokens?: number;
  totalCacheReadTokens?: number;
  /** Paired denominator & numerator accumulated strictly from matching samples for `cacheHitRatio`. */
  cacheHitSampleInputTokens?: number;
  cacheHitSampleReadTokens?: number;
  cacheHitRatio?: number;
  totalApiCostUsd?: number;
  totalEquivalentCostUsd?: number;
  totalToolCalls?: number;
}

export interface ModelTelemetrySnapshot {
  schemaVersion: 1;
  updatedAt: number;
  entries: Record<string, ModelStageStats>;
  cooldowns: Record<string, number>;
  poolCooldowns?: Record<string, number>;
}

export function telemetryFilePath(): string {
  return path.join(resolveHubDir(), "telemetry", "model-stats.json");
}

function telemetryLockPath(): string {
  return path.join(path.dirname(telemetryFilePath()), ".telemetry.lock");
}

function emptySnapshot(): ModelTelemetrySnapshot {
  return {
    schemaVersion: 1,
    updatedAt: Date.now(),
    entries: {},
    cooldowns: {},
    poolCooldowns: {},
  };
}

interface TelemetryCacheEntry {
  filePath: string;
  sig: string;
  snapshot: ModelTelemetrySnapshot;
}

let telemetryCache: TelemetryCacheEntry | null = null;

function cloneTelemetrySnapshot(snap: ModelTelemetrySnapshot): ModelTelemetrySnapshot {
  const entries: Record<string, ModelStageStats> = {};
  for (const [k, v] of Object.entries(snap.entries)) {
    entries[k] = { ...v };
  }
  return {
    schemaVersion: 1,
    updatedAt: snap.updatedAt,
    entries,
    cooldowns: { ...snap.cooldowns },
    poolCooldowns: { ...(snap.poolCooldowns ?? {}) },
  };
}

function readModelTelemetryCached(): ModelTelemetrySnapshot {
  const filePath = telemetryFilePath();
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    telemetryCache = null;
    return emptySnapshot();
  }
  if (st.isSymbolicLink()) {
    telemetryCache = null;
    throw new MangosteenError("symlink_not_allowed", `不允许读取符号链接文件: ${filePath}`);
  }
  const sig = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  if (telemetryCache && telemetryCache.filePath === filePath && telemetryCache.sig === sig) {
    return telemetryCache.snapshot;
  }
  try {
    const raw = readJsonStrict<Partial<ModelTelemetrySnapshot>>(filePath, 512 * 1024);
    if (!raw || typeof raw !== "object") {
      telemetryCache = null;
      return emptySnapshot();
    }
    const entries: Record<string, ModelStageStats> = {};
    if (raw.entries && typeof raw.entries === "object") {
      for (const [k, v] of Object.entries(raw.entries)) {
        if (v && typeof v === "object" && typeof v.harness === "string" && typeof v.model === "string") {
          entries[k] = v;
        }
      }
    }
    const cooldowns: Record<string, number> = {};
    if (raw.cooldowns && typeof raw.cooldowns === "object") {
      for (const [k, v] of Object.entries(raw.cooldowns)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          cooldowns[k] = v;
        }
      }
    }
    const poolCooldowns: Record<string, number> = {};
    if (raw.poolCooldowns && typeof raw.poolCooldowns === "object") {
      for (const [k, v] of Object.entries(raw.poolCooldowns)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          poolCooldowns[k] = v;
        }
      }
    }
    const snapshot: ModelTelemetrySnapshot = {
      schemaVersion: 1,
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
      entries,
      cooldowns,
      poolCooldowns,
    };
    telemetryCache = { filePath, sig, snapshot };
    return snapshot;
  } catch (error) {
    telemetryCache = null;
    if (error instanceof MangosteenError && error.code === "not_found") {
      return emptySnapshot();
    }
    if (error instanceof MangosteenError && error.code === "symlink_not_allowed") {
      throw error;
    }
    return emptySnapshot();
  }
}

export function readModelTelemetry(): ModelTelemetrySnapshot {
  return cloneTelemetrySnapshot(readModelTelemetryCached());
}

function writeModelTelemetry(snapshot: ModelTelemetrySnapshot): ModelTelemetrySnapshot {
  const filePath = telemetryFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  atomicWriteJson(filePath, snapshot);
  try {
    const st = fs.lstatSync(filePath);
    telemetryCache = {
      filePath,
      sig: `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`,
      snapshot: cloneTelemetrySnapshot(snapshot),
    };
  } catch {
    telemetryCache = null;
  }
  return snapshot;
}

export function recordModelRunOutcome(input: {
  harness: string;
  model: string;
  action: AgentAction;
  status: AgentRunRecord["status"];
  durationMs: number;
  quotaPool?: string;
  rateLimited?: boolean;
  timedOut?: boolean;
  modelFallback?: boolean;
  modelUnavailable?: boolean;
  cooldownMs?: number;
  now?: number;
  tokens?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  apiCostUsd?: number;
  equivalentCostUsd?: number;
  toolCalls?: number;
}): ModelTelemetrySnapshot {
  return withFileLockSync(telemetryLockPath(), () => {
    const now = input.now ?? Date.now();
    const snap = readModelTelemetry();
    const entryKey = `${input.harness}::${input.model}::${input.action}`;
    const modelKey = `${input.harness}::${input.model}`;

    const prev = snap.entries[entryKey] ?? {
      harness: input.harness,
      model: input.model,
      action: input.action,
      totalRuns: 0,
      succeededRuns: 0,
      failedRuns: 0,
      timedOutRuns: 0,
      rateLimitedRuns: 0,
      degradedRuns: 0,
      totalDurationMs: 0,
      avgDurationMs: 0,
      lastRunAt: now,
    };

    const totalRuns = prev.totalRuns + 1;
    const succeededRuns = prev.succeededRuns + (input.status === "succeeded" && !input.modelFallback ? 1 : 0);
    const failedRuns = prev.failedRuns + (input.status === "failed" ? 1 : 0);
    const timedOutRuns = prev.timedOutRuns + (input.timedOut ? 1 : 0);
    const rateLimitedRuns = prev.rateLimitedRuns + (input.rateLimited ? 1 : 0);
    const degradedRuns = (prev.degradedRuns ?? 0) + (input.modelFallback ? 1 : 0);
    const totalDurationMs = prev.totalDurationMs + Math.max(0, Math.round(input.durationMs));
    const avgDurationMs = Math.round(totalDurationMs / totalRuns);
    const totalTokens = (prev.totalTokens ?? 0) + (typeof input.tokens === "number" && Number.isFinite(input.tokens) ? Math.max(0, Math.round(input.tokens)) : 0);
    const addedCacheRead = typeof input.cacheReadTokens === "number" && Number.isFinite(input.cacheReadTokens) ? Math.max(0, Math.round(input.cacheReadTokens)) : 0;
    const rawAddedInput = typeof input.inputTokens === "number" && Number.isFinite(input.inputTokens) ? Math.max(0, Math.round(input.inputTokens)) : 0;
    const addedInput = rawAddedInput > 0 ? Math.max(rawAddedInput, addedCacheRead) : 0;
    const addedSampleCacheRead = addedInput > 0 ? Math.min(addedInput, addedCacheRead) : 0;
    const totalInputTokens = (prev.totalInputTokens ?? 0) + addedInput;
    const totalCacheReadTokens = (prev.totalCacheReadTokens ?? 0) + addedCacheRead;
    const hasPairedCacheSample =
      typeof prev.cacheHitSampleInputTokens === "number" &&
      Number.isFinite(prev.cacheHitSampleInputTokens) &&
      prev.cacheHitSampleInputTokens >= 0 &&
      typeof prev.cacheHitSampleReadTokens === "number" &&
      Number.isFinite(prev.cacheHitSampleReadTokens) &&
      prev.cacheHitSampleReadTokens >= 0;
    const cacheHitSampleInputTokens =
      (hasPairedCacheSample ? Math.round(prev.cacheHitSampleInputTokens!) : 0) + addedInput;
    const cacheHitSampleReadTokens =
      (hasPairedCacheSample ? Math.round(prev.cacheHitSampleReadTokens!) : 0) + addedSampleCacheRead;
    const cacheHitRatio =
      cacheHitSampleInputTokens > 0
        ? Math.round(Math.min(1, cacheHitSampleReadTokens / cacheHitSampleInputTokens) * 10_000) / 10_000
        : prev.cacheHitRatio;
    const totalApiCostUsd = Number(((prev.totalApiCostUsd ?? 0) + (typeof input.apiCostUsd === "number" && Number.isFinite(input.apiCostUsd) ? Math.max(0, input.apiCostUsd) : 0)).toFixed(6));
    const totalEquivalentCostUsd = Number(((prev.totalEquivalentCostUsd ?? 0) + (typeof input.equivalentCostUsd === "number" && Number.isFinite(input.equivalentCostUsd) ? Math.max(0, input.equivalentCostUsd) : 0)).toFixed(6));
    const totalToolCalls = (prev.totalToolCalls ?? 0) + (typeof input.toolCalls === "number" && Number.isFinite(input.toolCalls) ? Math.max(0, Math.round(input.toolCalls)) : 0);

    snap.entries[entryKey] = {
      ...prev,
      totalRuns,
      succeededRuns,
      failedRuns,
      timedOutRuns,
      rateLimitedRuns,
      degradedRuns,
      totalDurationMs,
      avgDurationMs,
      lastRunAt: now,
      ...(totalTokens > 0 || prev.totalTokens !== undefined ? { totalTokens } : {}),
      ...(totalInputTokens > 0 || prev.totalInputTokens !== undefined ? { totalInputTokens } : {}),
      ...(totalCacheReadTokens > 0 || prev.totalCacheReadTokens !== undefined ? { totalCacheReadTokens } : {}),
      ...(cacheHitSampleInputTokens > 0 || hasPairedCacheSample
        ? { cacheHitSampleInputTokens, cacheHitSampleReadTokens }
        : {}),
      ...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
      ...(totalApiCostUsd > 0 || prev.totalApiCostUsd !== undefined ? { totalApiCostUsd } : {}),
      ...(totalEquivalentCostUsd > 0 || prev.totalEquivalentCostUsd !== undefined ? { totalEquivalentCostUsd } : {}),
      ...(totalToolCalls > 0 || prev.totalToolCalls !== undefined ? { totalToolCalls } : {}),
      ...(input.rateLimited ? { lastRateLimitedAt: now } : prev.lastRateLimitedAt ? { lastRateLimitedAt: prev.lastRateLimitedAt } : {}),
    };

    const pool = input.quotaPool ?? resolveQuotaPool(input.harness, input.model).quotaPool;
    const poolCooldowns = (snap.poolCooldowns ??= {});
    if (input.rateLimited) {
      const until = now + (input.cooldownMs ?? DEFAULT_COOLDOWN_MS);
      snap.cooldowns[modelKey] = until;
      poolCooldowns[pool] = until;
    } else if (input.modelFallback || input.modelUnavailable) {
      snap.cooldowns[modelKey] = now + (input.cooldownMs ?? DEFAULT_COOLDOWN_MS);
    } else if (input.status === "succeeded") {
      delete snap.cooldowns[modelKey];
      delete poolCooldowns[pool];
    }

    snap.updatedAt = now;
    return writeModelTelemetry(snap);
  });
}

export function getModelCooldownUntil(harness: string, model: string, now = Date.now()): number | null {
  const snap = readModelTelemetryCached();
  const modelUntil = snap.cooldowns[`${harness}::${model}`];
  const pool = resolveQuotaPool(harness, model).quotaPool;
  const poolUntil = snap.poolCooldowns?.[pool];
  const maxUntil = Math.max(
    typeof modelUntil === "number" ? modelUntil : 0,
    typeof poolUntil === "number" ? poolUntil : 0,
  );
  if (maxUntil > now) {
    return maxUntil;
  }
  return null;
}

export function isQuotaPoolCoolingDown(quotaPool: string, now = Date.now()): boolean {
  const snap = readModelTelemetryCached();
  const until = snap.poolCooldowns?.[quotaPool];
  return typeof until === "number" && until > now;
}

export function isModelCoolingDown(harness: string, model: string, now = Date.now()): boolean {
  return getModelCooldownUntil(harness, model, now) !== null;
}

export function clearModelCooldown(harness?: string, model?: string): ModelTelemetrySnapshot {
  return withFileLockSync(telemetryLockPath(), () => {
    const snap = readModelTelemetry();
    if (harness && model) {
      delete snap.cooldowns[`${harness}::${model}`];
      const pool = resolveQuotaPool(harness, model).quotaPool;
      if (snap.poolCooldowns) {
        delete snap.poolCooldowns[pool];
      }
    } else {
      snap.cooldowns = {};
      snap.poolCooldowns = {};
    }
    snap.updatedAt = Date.now();
    return writeModelTelemetry(snap);
  });
}

export function summarizeTelemetry(now = Date.now()): {
  entries: ModelStageStats[];
  activeCooldowns: Array<{ harness: string; model: string; until: number }>;
  poolCooldowns: Record<string, number>;
} {
  const snap = readModelTelemetryCached();
  const entries = Object.values(snap.entries)
    .map((e) => ({ ...e }))
    .sort((a, b) => b.totalRuns - a.totalRuns || b.lastRunAt - a.lastRunAt);
  const activeCooldowns: Array<{ harness: string; model: string; until: number }> = [];
  for (const [key, until] of Object.entries(snap.cooldowns)) {
    if (until > now) {
      const [harness = "", ...modelParts] = key.split("::");
      activeCooldowns.push({ harness, model: modelParts.join("::"), until });
    }
  }
  const poolCooldowns: Record<string, number> = {};
  for (const [pool, until] of Object.entries(snap.poolCooldowns ?? {})) {
    if (until > now) {
      poolCooldowns[pool] = until;
    }
  }
  return { entries, activeCooldowns, poolCooldowns };
}
