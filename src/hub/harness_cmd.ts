import type { AgentAction } from "../core/types.ts";

export type TimeoutReason = "idle" | "max_duration";

const ACTION_TIMEOUT_DEFAULTS: Record<AgentAction, { idleTimeoutMs: number; maxDurationMs: number }> = {
  plan: { idleTimeoutMs: 10 * 60_000, maxDurationMs: 60 * 60_000 },
  review: { idleTimeoutMs: 4 * 60_000, maxDurationMs: 15 * 60_000 },
  ask: { idleTimeoutMs: 4 * 60_000, maxDurationMs: 15 * 60_000 },
  turn: { idleTimeoutMs: 15 * 60_000, maxDurationMs: 2 * 60 * 60_000 },
  heal: { idleTimeoutMs: 15 * 60_000, maxDurationMs: 2 * 60 * 60_000 },
  summarize: { idleTimeoutMs: 60_000, maxDurationMs: 60_000 },
};

/** Resolves sliding inactivity watchdog and protective wall-clock ceiling for a run. */
export function resolveRunTimeouts(
  action: AgentAction,
  overrides: { timeoutMs?: number; idleTimeoutMs?: number } = {},
): { idleTimeoutMs: number; maxDurationMs: number } {
  const defaults = ACTION_TIMEOUT_DEFAULTS[action] ?? ACTION_TIMEOUT_DEFAULTS.turn;
  const maxDurationMs =
    typeof overrides.timeoutMs === "number" && Number.isFinite(overrides.timeoutMs) && overrides.timeoutMs >= 1
      ? Math.floor(overrides.timeoutMs)
      : defaults.maxDurationMs;
  const rawIdle =
    typeof overrides.idleTimeoutMs === "number" && Number.isFinite(overrides.idleTimeoutMs) && overrides.idleTimeoutMs >= 1
      ? Math.floor(overrides.idleTimeoutMs)
      : Math.min(defaults.idleTimeoutMs, maxDurationMs);
  return {
    idleTimeoutMs: Math.min(rawIdle, maxDurationMs),
    maxDurationMs,
  };
}

export const DEFAULT_ELICITATION_TTL_MS = 30 * 60_000;

export function resolveElicitationTtlMs(raw = process.env.MANGOSTEEN_ELICITATION_TTL_MS): number {
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 50) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_ELICITATION_TTL_MS;
}

const SESSION_EXPIRED_RE =
  /(session[_\s-]?(not[_\s-]?found|expired|invalid|missing|does not exist)|conversation[_\s-]?(not[_\s-]?found|expired|invalid|missing)|thread[_\s-]?(not[_\s-]?found|expired|invalid)|unknown[_\s-]?(session|thread|conversation)|no such (session|thread|conversation)|no rollout found|rollout not found|cannot resume (session|conversation|thread)|会话不存在|会话已过期)/i;

const TRANSIENT_RESUME_ERROR_RE =
  /(timed?\s*out|超时|etimedout|econnreset|econnrefused|enotfound|epipe|fetch failed|socket|network|proxy|tls|50[234]|rate[_\s-]?limit|quota|temporar|busy|lock|传输已关闭)/i;

/**
 * Distinguishes explicit session-not-found/expired/unsupported RPC errors (safe to rebuild via
 * fresh handoff) from transient RPC timeouts, transport drops, rate limits, or lock errors
 * (must surface as an error instead of silently wiping native session state).
 */
export function isSessionExpiredRpcError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (TRANSIENT_RESUME_ERROR_RE.test(msg)) return false;
  const rpcCode =
    err && typeof err === "object" && "rpcCode" in err
      ? (err as { rpcCode?: unknown }).rpcCode
      : undefined;
  if (rpcCode === -32601 || rpcCode === -32002 || rpcCode === -32004) {
    return true;
  }
  return SESSION_EXPIRED_RE.test(msg) || /\bnot found\b|\bdoes not exist\b|\bmethod not found\b/i.test(msg);
}
