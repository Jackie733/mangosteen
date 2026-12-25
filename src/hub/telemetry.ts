import type { AgentAction, AgentRunRecord } from "../core/types.ts";
import { resolveQuotaPool } from "./pricing.ts";

const DEFAULT_COOLDOWN_MS = 15 * 60_000;

export interface ModelTelemetrySnapshot {
  schemaVersion: 1;
  updatedAt: number;
  cooldowns: Record<string, number>;
  poolCooldowns: Record<string, number>;
}

const modelCooldowns = new Map<string, number>();
const poolCooldowns = new Map<string, number>();
let lastUpdatedAt = Date.now();

function snapshotState(): ModelTelemetrySnapshot {
  return {
    schemaVersion: 1,
    updatedAt: lastUpdatedAt,
    cooldowns: Object.fromEntries(modelCooldowns),
    poolCooldowns: Object.fromEntries(poolCooldowns),
  };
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
  const now = input.now ?? Date.now();
  const modelKey = `${input.harness}::${input.model}`;
  const pool = input.quotaPool ?? resolveQuotaPool(input.harness, input.model).quotaPool;

  if (input.rateLimited) {
    const until = now + (input.cooldownMs ?? DEFAULT_COOLDOWN_MS);
    modelCooldowns.set(modelKey, until);
    poolCooldowns.set(pool, until);
  } else if (input.modelFallback || input.modelUnavailable) {
    modelCooldowns.set(modelKey, now + (input.cooldownMs ?? DEFAULT_COOLDOWN_MS));
  } else if (input.status === "succeeded") {
    modelCooldowns.delete(modelKey);
    poolCooldowns.delete(pool);
  }

  lastUpdatedAt = now;
  return snapshotState();
}

export function clearModelCooldown(harness?: string, model?: string): ModelTelemetrySnapshot {
  if (harness && model) {
    modelCooldowns.delete(`${harness}::${model}`);
    const pool = resolveQuotaPool(harness, model).quotaPool;
    poolCooldowns.delete(pool);
  } else {
    modelCooldowns.clear();
    poolCooldowns.clear();
  }
  lastUpdatedAt = Date.now();
  return snapshotState();
}

export function summarizeTelemetry(now = Date.now()): {
  entries: never[];
  activeCooldowns: Array<{ harness: string; model: string; until: number }>;
  poolCooldowns: Record<string, number>;
} {
  const activeCooldowns: Array<{ harness: string; model: string; until: number }> = [];
  for (const [key, until] of modelCooldowns) {
    if (until > now) {
      const [harness = "", ...modelParts] = key.split("::");
      activeCooldowns.push({ harness, model: modelParts.join("::"), until });
    } else {
      modelCooldowns.delete(key);
    }
  }
  const activePoolCooldowns: Record<string, number> = {};
  for (const [pool, until] of poolCooldowns) {
    if (until > now) {
      activePoolCooldowns[pool] = until;
    } else {
      poolCooldowns.delete(pool);
    }
  }
  return { entries: [], activeCooldowns, poolCooldowns: activePoolCooldowns };
}
