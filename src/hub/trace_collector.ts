import * as fs from "node:fs";
import * as path from "node:path";
import {
  MAX_RUN_TRACE_BYTES,
  type AgentAction,
  type AgentRunRecord,
  type RunBillingMode,
  type RunCostSummary,
  type RunTokenUsage,
  type RunTraceEvent,
  type WorkspaceKind,
} from "../core/types.ts";
import { computeRunCost, type ResolvedModelPriceSpec } from "./pricing.ts";
import type { PartialTraceEvent } from "./stream_adapters.ts";

export interface TraceCollectorOptions {
  runId: string;
  action?: AgentAction;
  workspaceKind?: WorkspaceKind;
  traceFilePath: string;
  startedAt: number;
  billingMode: RunBillingMode;
  quotaPool: string;
  modelSpec: ResolvedModelPriceSpec;
  onEvent?: (ev: RunTraceEvent) => void;
  /** Invoked for every `tool.start`/`tool.end` even after `MAX_RUN_TRACE_BYTES` truncation. */
  onToolLifecycle?: (ev: Pick<RunTraceEvent, "type"> & Record<string, unknown>) => void;
  onMetrics?: (metrics: Partial<AgentRunRecord>) => void;
  onWarning?: (line: string) => void;
}

export interface RecentCommandOutcome {
  command: string;
  exitCode: number | null;
  failed: boolean;
  errorTail?: string;
}

const MAX_IN_MEMORY_EVENTS = 4000;
const METRICS_THROTTLE_MS = 500;
const MAX_TRACKED_TOUCHED_FILES = 120;
const MAX_RECENT_COMMANDS = 8;

function extractCommandErrorTail(output: string | undefined): string | undefined {
  if (!output || !output.trim()) return undefined;
  const lines = output
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const tail = lines.slice(-3).join(" | ");
  return tail.length <= 280 ? tail : `…${tail.slice(-279)}`;
}

function emptyUsage(): RunTokenUsage {
  return {
    inputTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
}

function addUsage(acc: RunTokenUsage, delta: RunTokenUsage): RunTokenUsage {
  const inputTokens = acc.inputTokens + delta.inputTokens;
  const uncachedInputTokens = acc.uncachedInputTokens + delta.uncachedInputTokens;
  const cacheReadTokens = acc.cacheReadTokens + delta.cacheReadTokens;
  const cacheWriteTokens = acc.cacheWriteTokens + delta.cacheWriteTokens;
  const outputTokens = acc.outputTokens + delta.outputTokens;
  const reasoningTokens = acc.reasoningTokens + delta.reasoningTokens;
  const totalTokens = inputTokens + outputTokens + reasoningTokens;
  return {
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

type TraceInitOrHandoffOrEnd =
  | Omit<Extract<RunTraceEvent, { type: "run.init" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "handoff.snapshot" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "user.steer" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "run.end" }>, "seq" | "ts">;

export type CollectorAppendInput = PartialTraceEvent | TraceInitOrHandoffOrEnd;

export class RunTraceCollector {
  private seq = 0;
  private traceBytesWritten = 0;
  private traceTruncated = false;
  // Fixed-capacity ring buffer replaces O(N) Array.shift() on high-volume traces.
  private readonly memoryRing: Array<RunTraceEvent | undefined> = new Array(MAX_IN_MEMORY_EVENTS);
  private memoryHead = 0;
  private memorySize = 0;

  private readonly traceDir: string;
  private readonly traceDirExists: boolean;
  private pendingPersistLines: string[] = [];
  private pendingPersistBytes = 0;
  private persistFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private persistWriting = false;

  private turnsCount = 0;
  private maxTurnIndexSeen = 0;
  private toolCallsCount = 0;
  private toolErrorCount = 0;
  private compactionCount = 0;
  private sawStructuredTurn = false;
  private sawToolEvent = false;
  private sawToolEnd = false;
  private readonly observedToolCalls = new Set<string>();
  private peakContextTokens = 0;
  private latestContextTokens = 0;
  private prevTurnContextTokens = 0;
  private reportedContextWindow: number | undefined;
  private sawExplicitCompactionInTurn = false;

  private turnUsageAcc: RunTokenUsage = emptyUsage();
  private hasTurnUsage = false;
  private turnReportedCostSum = 0;
  private hasTurnReportedCost = false;
  private authoritativeUsage: RunTokenUsage | undefined;
  private authoritativeCostUsd: number | undefined;
  private authoritativeTurnsCount: number | undefined;

  private ttftMs: number | undefined;
  private thinkingStartedAt: number | null = null;
  private thinkingLastDeltaAt: number | null = null;
  private thinkingEndedAt: number | null = null;
  private lastBoundaryAt: number;
  private activeTools = new Set<string>();
  private toolBusyStartedAt: number | null = null;
  private accumulatedToolMs = 0;
  private lastMetricsEmitAt = 0;
  private hasWriteActivity = false;
  private warnedPureReadDrift = false;
  private warnedContextBloat = false;
  private readonly healthWarnings: string[] = [];
  private readonly touchedModified = new Set<string>();
  private readonly touchedRead = new Set<string>();
  private readonly recentCommands: RecentCommandOutcome[] = [];

  constructor(private readonly opts: TraceCollectorOptions) {
    this.traceDir = path.dirname(opts.traceFilePath);
    this.traceDirExists = fs.existsSync(this.traceDir);
    this.lastBoundaryAt = opts.startedAt;
  }

  private drainPersistAsync(): void {
    if (this.persistFlushTimer) {
      clearTimeout(this.persistFlushTimer);
      this.persistFlushTimer = null;
    }
    if (this.persistWriting || this.pendingPersistLines.length === 0 || !this.traceDirExists) return;
    const payload = this.pendingPersistLines.join("");
    this.pendingPersistLines = [];
    this.pendingPersistBytes = 0;
    this.persistWriting = true;
    fs.appendFile(this.opts.traceFilePath, payload, "utf8", () => {
      this.persistWriting = false;
      if (this.pendingPersistLines.length > 0) {
        this.drainPersistAsync();
      }
    });
  }

  flushSync(): void {
    if (this.persistFlushTimer) {
      clearTimeout(this.persistFlushTimer);
      this.persistFlushTimer = null;
    }
    if (!this.traceDirExists || this.pendingPersistLines.length === 0) return;
    const payload = this.pendingPersistLines.join("");
    this.pendingPersistLines = [];
    this.pendingPersistBytes = 0;
    try {
      if (fs.existsSync(this.traceDir)) {
        fs.appendFileSync(this.opts.traceFilePath, payload, "utf8");
      }
    } catch {
      // Trace persistence is best-effort.
    }
  }

  private persistLine(ev: RunTraceEvent): void {
    if (!this.traceDirExists) return;
    try {
      const line = `${JSON.stringify(ev)}\n`;
      const bytes = Buffer.byteLength(line, "utf8");
      this.traceBytesWritten += bytes;
      this.pendingPersistLines.push(line);
      this.pendingPersistBytes += bytes;
      if (this.pendingPersistBytes >= 16 * 1024) {
        this.drainPersistAsync();
      } else if (!this.persistFlushTimer) {
        this.persistFlushTimer = setTimeout(() => this.drainPersistAsync(), 50);
        this.persistFlushTimer.unref?.();
      }
    } catch {
      // Trace persistence is best-effort during streaming and must never crash the executor.
    }
  }

  private pushEvent(ev: RunTraceEvent, persistToDisk = true): void {
    if (this.memorySize < MAX_IN_MEMORY_EVENTS) {
      this.memoryRing[(this.memoryHead + this.memorySize) % MAX_IN_MEMORY_EVENTS] = ev;
      this.memorySize += 1;
    } else {
      this.memoryRing[this.memoryHead] = ev;
      this.memoryHead = (this.memoryHead + 1) % MAX_IN_MEMORY_EVENTS;
    }
    if (persistToDisk) {
      this.persistLine(ev);
    }
    this.opts.onEvent?.(ev);
  }

  private readMemoryEventsAfter(afterSeq: number, limit: number): { events: RunTraceEvent[]; hasMore: boolean } {
    if (this.memorySize === 0) return { events: [], hasMore: false };
    const earliest = this.memoryRing[this.memoryHead]!;
    // Sequences are monotonically contiguous 1..seq; jump directly to offset in O(1).
    let startOffset = afterSeq >= earliest.seq ? Math.min(this.memorySize, afterSeq - earliest.seq + 1) : 0;
    while (startOffset > 0 && this.memoryRing[(this.memoryHead + startOffset - 1) % MAX_IN_MEMORY_EVENTS]!.seq > afterSeq) {
      startOffset -= 1;
    }
    while (startOffset < this.memorySize && this.memoryRing[(this.memoryHead + startOffset) % MAX_IN_MEMORY_EVENTS]!.seq <= afterSeq) {
      startOffset += 1;
    }
    const remaining = this.memorySize - startOffset;
    const take = Math.min(limit, remaining);
    const events: RunTraceEvent[] = new Array(take);
    for (let i = 0; i < take; i++) {
      events[i] = this.memoryRing[(this.memoryHead + startOffset + i) % MAX_IN_MEMORY_EVENTS]!;
    }
    return { events, hasMore: remaining > limit };
  }

  private emitRawEvent(
    partial: CollectorAppendInput | { type: "trace.truncated"; maxBytes: number },
    ts = Date.now(),
    persistToDisk = true,
  ): RunTraceEvent {
    this.seq += 1;
    const full = { ...partial, seq: this.seq, ts } as RunTraceEvent;
    this.pushEvent(full, persistToDisk);
    return full;
  }

  private maybeEmitMetrics(force = false, now = Date.now()): void {
    if (!this.opts.onMetrics) return;
    if (!force && now - this.lastMetricsEmitAt < METRICS_THROTTLE_MS) return;
    this.lastMetricsEmitAt = now;
    this.opts.onMetrics(this.snapshotMetrics(now));
  }

  setAuthoritativeTotals(totals: {
    usage?: RunTokenUsage;
    costUsd?: number;
    turnsCount?: number;
  }): void {
    if (totals.usage) {
      this.sawStructuredTurn = true;
      this.authoritativeUsage = totals.usage;
    }
    if (typeof totals.costUsd === "number" && Number.isFinite(totals.costUsd) && totals.costUsd >= 0) {
      this.authoritativeCostUsd = totals.costUsd;
    }
    if (typeof totals.turnsCount === "number" && Number.isFinite(totals.turnsCount) && totals.turnsCount > 0) {
      this.sawStructuredTurn = true;
      this.authoritativeTurnsCount = Math.floor(totals.turnsCount);
    }
    this.maybeEmitMetrics(true);
  }

  private effectiveContextWindow(): number | undefined {
    return this.reportedContextWindow ?? this.opts.modelSpec.contextWindow;
  }

  /**
   * 运行中的上下文用量通知：更新实时上下文峰值与模型权威上下文窗口上限，
   * 不参与回合 token 累加；权威总量仍由 turn.end / setAuthoritativeTotals 结算。
   */
  observeContextUsage(update: { contextTokens?: number; contextWindow?: number; usage?: RunTokenUsage }): void {
    if (typeof update.contextWindow === "number" && Number.isFinite(update.contextWindow) && update.contextWindow > 0) {
      this.reportedContextWindow = Math.floor(update.contextWindow);
    }
    if (typeof update.contextTokens === "number" && update.contextTokens > 0) {
      this.latestContextTokens = update.contextTokens;
      this.peakContextTokens = Math.max(this.peakContextTokens, update.contextTokens);
    }
    this.maybeEmitMetrics(false);
  }

  /** Records streamed thinking delta timestamps so flushed thinking events capture accurate durationMs. */
  observeThinkingDelta(now = Date.now()): void {
    if (this.thinkingStartedAt === null) {
      this.thinkingStartedAt = now;
    }
    this.thinkingLastDeltaAt = now;
    this.thinkingEndedAt = null;
  }

  /** Freezes the thinking clock once normal text streaming begins (e.g. ACP buffers thinking until tool/turn end). */
  observeTextDelta(now = Date.now()): void {
    if (this.thinkingStartedAt !== null && this.thinkingEndedAt === null) {
      this.thinkingEndedAt = now;
    }
  }

  append(input: CollectorAppendInput): void {
    const now = Date.now();
    let eventToEmit: CollectorAppendInput = input;

    // Update running statistical counters BEFORE truncation check so summary metrics stay 100% accurate.
    switch (input.type) {
      case "turn.start":
        this.maxTurnIndexSeen = Math.max(this.maxTurnIndexSeen, input.turnIndex);
        this.sawExplicitCompactionInTurn = false;
        this.thinkingStartedAt = null;
        this.thinkingLastDeltaAt = null;
        this.thinkingEndedAt = null;
        this.lastBoundaryAt = now;
        break;
      case "turn.end":
        this.sawStructuredTurn = true;
        this.maxTurnIndexSeen = Math.max(this.maxTurnIndexSeen, input.turnIndex);
        this.turnsCount = Math.max(this.turnsCount + 1, this.maxTurnIndexSeen);
        if (input.usage) {
          this.hasTurnUsage = true;
          this.turnUsageAcc = addUsage(this.turnUsageAcc, input.usage);
        }
        if (typeof input.costUsd === "number" && Number.isFinite(input.costUsd) && input.costUsd >= 0) {
          this.turnReportedCostSum += input.costUsd;
          this.hasTurnReportedCost = true;
        }
        if (typeof input.contextTokens === "number" && input.contextTokens > 0) {
          this.peakContextTokens = Math.max(this.peakContextTokens, input.contextTokens);
          if (
            this.prevTurnContextTokens > 8000 &&
            input.contextTokens < this.prevTurnContextTokens * 0.7 &&
            !this.sawExplicitCompactionInTurn
          ) {
            const reclaimedTokens = Math.max(0, this.prevTurnContextTokens - input.contextTokens);
            this.compactionCount += 1;
            this.emitRawEvent(
              {
                type: "context.compaction",
                turnIndex: input.turnIndex,
                mode: "inferred",
                beforeTokens: this.prevTurnContextTokens,
                afterTokens: input.contextTokens,
                reclaimedTokens,
                summary: `上下文占用由 ${this.prevTurnContextTokens} 降至 ${input.contextTokens}（推断压缩回收 ${reclaimedTokens} tokens）`,
              },
              now,
            );
          }
          this.prevTurnContextTokens = input.contextTokens;
          this.latestContextTokens = input.contextTokens;
          const ctxWindow = this.effectiveContextWindow();
          const bloatThreshold = ctxWindow === undefined ? 0 : Math.floor(ctxWindow * 0.85);
          if (bloatThreshold > 0 && input.contextTokens >= bloatThreshold && !this.warnedContextBloat) {
            this.warnedContextBloat = true;
            this.healthWarnings.push(`context_bloat:单轮上下文达到 ${input.contextTokens} tokens（窗口 85% 阈值 ${bloatThreshold}）`);
            this.opts.onWarning?.(
              `[mangosteen] ⚠️ 上下文接近窗口上限：单轮上下文已达 ${input.contextTokens} tokens（窗口 ${ctxWindow}），建议收敛并完成当前任务。\n`,
            );
          }
        }
        const effectiveTurns = Math.max(this.turnsCount, this.maxTurnIndexSeen);
        if (
          this.opts.workspaceKind !== "general" &&
          (this.opts.action === "turn" || this.opts.action === "heal") &&
          !this.hasWriteActivity &&
          effectiveTurns >= 15 &&
          !this.warnedPureReadDrift
        ) {
          this.warnedPureReadDrift = true;
          this.healthWarnings.push("pure_read_drift:连续15+轮未产生任何代码写操作");
          this.opts.onWarning?.(
            `[mangosteen] ⚠️ 探索漂移告警：已连续 ${effectiveTurns} 轮未产生任何代码修改，请收敛范围直接定位并修改目标文件。\n`,
          );
        }
        this.sawExplicitCompactionInTurn = false;
        break;
      case "thinking": {
        if (this.ttftMs === undefined) {
          this.ttftMs = Math.max(0, now - this.opts.startedAt);
        }
        const effectiveEnd = this.thinkingEndedAt ?? now;
        const computedDuration =
          input.durationMs ??
          (this.thinkingStartedAt !== null
            ? Math.max(100, effectiveEnd - this.thinkingStartedAt)
            : Math.max(100, Math.min(120_000, now - this.lastBoundaryAt)));
        eventToEmit = { ...input, durationMs: computedDuration };
        this.thinkingStartedAt = null;
        this.thinkingLastDeltaAt = null;
        this.thinkingEndedAt = null;
        this.lastBoundaryAt = now;
        break;
      }
      case "assistant.message":
        if (this.ttftMs === undefined) {
          this.ttftMs = Math.max(0, now - this.opts.startedAt);
        }
        this.thinkingStartedAt = null;
        this.thinkingLastDeltaAt = null;
        this.thinkingEndedAt = null;
        this.lastBoundaryAt = now;
        break;
      case "tool.start":
        this.thinkingStartedAt = null;
        this.thinkingLastDeltaAt = null;
        this.thinkingEndedAt = null;
        this.sawToolEvent = true;
        if (this.ttftMs === undefined) {
          this.ttftMs = Math.max(0, now - this.opts.startedAt);
        }
        if (!this.observedToolCalls.has(input.callId)) {
          this.observedToolCalls.add(input.callId);
          this.toolCallsCount += 1;
        }
        if (
          input.category === "write" ||
          /^(edit|write|patch|apply_patch|multiedit|notebookedit|mgs_propose)/i.test(input.toolName)
        ) {
          this.hasWriteActivity = true;
        }
        if (this.activeTools.size === 0) {
          this.toolBusyStartedAt = now;
        }
        this.activeTools.add(input.callId);
        if (Array.isArray(input.filesTouched) && input.filesTouched.length > 0) {
          this.recordTouchedFiles(input.category, input.filesTouched);
        }
        break;
      case "tool.end":
        this.sawToolEvent = true;
        this.sawToolEnd = true;
        if (
          input.category === "write" ||
          /^(edit|write|patch|apply_patch|multiedit|notebookedit|mgs_propose|file_change)/i.test(input.toolName)
        ) {
          this.hasWriteActivity = true;
        }
        if (Array.isArray(input.filesTouched) && input.filesTouched.length > 0) {
          this.recordTouchedFiles(input.category, input.filesTouched);
        }
        if ((input.category === "bash" || input.category === "mgs_cli") && input.summary) {
          const exitCode = typeof input.exitCode === "number" ? input.exitCode : null;
          const failed = input.isError === true || (exitCode !== null && exitCode !== 0);
          const errorTail = failed ? extractCommandErrorTail(input.output) : undefined;
          this.recentCommands.push({
            command: input.summary.replace(/\s+/g, " ").trim().slice(0, 120),
            exitCode,
            failed,
            ...(errorTail ? { errorTail } : {}),
          });
          if (this.recentCommands.length > MAX_RECENT_COMMANDS) {
            this.recentCommands.shift();
          }
        }
        if (!this.observedToolCalls.has(input.callId)) {
          this.observedToolCalls.add(input.callId);
          this.toolCallsCount += 1;
        }
        if (!this.activeTools.has(input.callId)) {
          // Some stream adapters emit start+end back-to-back or only end when start was skipped.
          if (this.toolCallsCount === 0 || typeof input.durationMs === "number") {
            if (typeof input.durationMs === "number" && input.durationMs > 0 && this.activeTools.size === 0) {
              this.accumulatedToolMs += input.durationMs;
            }
          }
        } else {
          this.activeTools.delete(input.callId);
          if (this.activeTools.size === 0 && this.toolBusyStartedAt !== null) {
            const wallDelta = Math.max(0, now - this.toolBusyStartedAt);
            // Some stream adapters emit tool.start and tool.end back-to-back with an authoritative durationMs.
            const effectiveDelta =
              typeof input.durationMs === "number" && input.durationMs > 0 && wallDelta < 5
                ? input.durationMs
                : wallDelta;
            this.accumulatedToolMs += effectiveDelta;
            this.toolBusyStartedAt = null;
          }
        }
        if (input.isError) {
          this.toolErrorCount += 1;
        }
        this.lastBoundaryAt = now;
        break;
      case "context.compaction":
        this.compactionCount += 1;
        this.sawExplicitCompactionInTurn = true;
        // Reset context watermark after compaction so UI meter reflects post-compaction level instead of staying stuck >=85%.
        this.peakContextTokens = typeof input.afterTokens === "number" && input.afterTokens > 0 ? input.afterTokens : 0;
        this.latestContextTokens = this.peakContextTokens;
        this.prevTurnContextTokens = this.peakContextTokens;
        this.warnedContextBloat = false;
        break;
      default:
        break;
    }

    if (eventToEmit.type === "tool.start" || eventToEmit.type === "tool.end") {
      this.opts.onToolLifecycle?.(eventToEmit as Pick<RunTraceEvent, "type"> & Record<string, unknown>);
    }

    const isLightweight =
      input.type === "run.init" ||
      input.type === "turn.start" ||
      input.type === "turn.end" ||
      input.type === "user.steer" ||
      input.type === "context.compaction" ||
      input.type === "run.error" ||
      input.type === "run.end";

    if (!isLightweight && this.traceBytesWritten >= MAX_RUN_TRACE_BYTES) {
      if (!this.traceTruncated) {
        this.traceTruncated = true;
        this.emitRawEvent({ type: "trace.truncated", maxBytes: MAX_RUN_TRACE_BYTES }, now, true);
      }
      // Stop persisting heavy trace payloads to disk past MAX_RUN_TRACE_BYTES,
      // but keep forwarding live events to memoryRing + WebSocket listeners so UI never freezes.
      this.emitRawEvent(eventToEmit, now, false);
      this.maybeEmitMetrics(input.type === "tool.end", now);
      return;
    }

    this.emitRawEvent(eventToEmit, now, true);
    this.maybeEmitMetrics(input.type === "turn.end" || input.type === "run.end", now);
  }

  private effectiveUsage(): RunTokenUsage {
    if (this.authoritativeUsage) {
      return this.authoritativeUsage;
    }
    return this.turnUsageAcc;
  }

  private effectiveCost(usage: RunTokenUsage): RunCostSummary {
    const reported =
      this.authoritativeCostUsd !== undefined
        ? this.authoritativeCostUsd
        : this.hasTurnReportedCost
          ? this.turnReportedCostSum
          : undefined;
    return computeRunCost(this.authoritativeUsage || this.hasTurnUsage ? usage : undefined, this.opts.modelSpec, this.opts.billingMode, this.opts.quotaPool, reported);
  }

  private currentToolDurationMs(now = Date.now(), wallDurationMs = Math.max(0, now - this.opts.startedAt)): number {
    const inFlight = this.toolBusyStartedAt !== null ? Math.max(0, now - this.toolBusyStartedAt) : 0;
    return Math.min(wallDurationMs, Math.round(this.accumulatedToolMs + inFlight));
  }

  snapshotMetrics(now = Date.now()): Partial<AgentRunRecord> {
    const usage = this.effectiveUsage();
    const cost = this.effectiveCost(usage);
    const durationMs = Math.max(0, now - this.opts.startedAt);
    const toolDurationMs = this.currentToolDurationMs(now, durationMs);
    const llmDurationMs = Math.max(0, durationMs - toolDurationMs);
    const turnsCount = Math.max(this.turnsCount, this.maxTurnIndexSeen, this.authoritativeTurnsCount ?? 0);

    return {
      quotaPool: this.opts.quotaPool,
      billingMode: this.opts.billingMode,
      ...(this.authoritativeUsage || this.hasTurnUsage ? { usage, usageSource: "reported" as const } : {}),
      cost,
      ...(this.sawStructuredTurn || turnsCount > 0 ? { turnsCount } : {}),
      ...(this.sawStructuredTurn || this.sawToolEvent ? { toolCallsCount: this.toolCallsCount } : {}),
      ...(this.sawToolEnd || (this.sawStructuredTurn && !this.sawToolEvent) ? { toolErrorCount: this.toolErrorCount } : {}),
      ...(this.compactionCount > 0 ? { compactionCount: this.compactionCount } : {}),
      ...(this.peakContextTokens > 0 ? { peakContextTokens: this.peakContextTokens } : {}),
      contextWindow: this.effectiveContextWindow(),
      durationMs,
      llmDurationMs,
      toolDurationMs,
      ...(this.ttftMs !== undefined ? { ttftMs: this.ttftMs } : {}),
      ...(this.traceTruncated ? { traceTruncated: true } : {}),
      ...(this.healthWarnings.length > 0 ? { healthWarnings: [...this.healthWarnings] } : {}),
    };
  }

  private recordTouchedFiles(category: string, files: readonly string[]): void {
    const target = category === "write" ? this.touchedModified : category === "read" ? this.touchedRead : null;
    if (!target) return;
    for (const raw of files) {
      if (typeof raw !== "string") continue;
      const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
      if (!cleaned || cleaned.startsWith(".git/") || cleaned === ".git" || cleaned.length > 512) continue;
      if (category === "write") {
        this.touchedRead.delete(cleaned);
        this.touchedModified.delete(cleaned);
        this.touchedModified.add(cleaned);
        if (this.touchedModified.size > MAX_TRACKED_TOUCHED_FILES) {
          const oldest = this.touchedModified.values().next().value;
          if (oldest !== undefined) this.touchedModified.delete(oldest);
        }
      } else if (!this.touchedModified.has(cleaned)) {
        this.touchedRead.delete(cleaned);
        this.touchedRead.add(cleaned);
        if (this.touchedRead.size > MAX_TRACKED_TOUCHED_FILES) {
          const oldest = this.touchedRead.values().next().value;
          if (oldest !== undefined) this.touchedRead.delete(oldest);
        }
      }
    }
  }

  getTouchedFileOps(): { modified: string[]; read: string[] } {
    return {
      modified: Array.from(this.touchedModified),
      read: Array.from(this.touchedRead),
    };
  }

  getRecentCommandOutcomes(): RecentCommandOutcome[] {
    return this.recentCommands.map((c) => ({ ...c }));
  }

  finalizeRun(input: {
    status: "succeeded" | "failed" | "cancelled";
    exitCode: number | null;
    durationMs: number;
    specChanged?: boolean;
    codeChanged?: boolean;
    errorSummary?: string;
  }): {
    usage?: RunTokenUsage;
    cost: RunCostSummary;
    turnsCount?: number;
    toolCallsCount?: number;
    toolErrorCount?: number;
    compactionCount?: number;
    peakContextTokens?: number;
    contextWindow?: number;
    llmDurationMs: number;
    toolDurationMs: number;
    ttftMs?: number;
    traceTruncated: boolean;
    healthWarnings?: string[];
    touchedFiles: { modified: string[]; read: string[] };
    recentCommands: RecentCommandOutcome[];
  } {
    if (this.toolBusyStartedAt !== null) {
      this.accumulatedToolMs += Math.max(0, Date.now() - this.toolBusyStartedAt);
      this.toolBusyStartedAt = null;
      this.activeTools.clear();
    }

    const usage = this.effectiveUsage();
    const cost = this.effectiveCost(usage);
    const toolDurationMs = Math.min(input.durationMs, Math.round(this.accumulatedToolMs));
    const llmDurationMs = Math.max(0, input.durationMs - toolDurationMs);
    const turnsCount = Math.max(this.turnsCount, this.maxTurnIndexSeen, this.authoritativeTurnsCount ?? 0);

    this.append({
      type: "run.end",
      status: input.status,
      exitCode: input.exitCode,
      durationMs: input.durationMs,
      llmDurationMs,
      toolDurationMs,
      ...(this.ttftMs !== undefined ? { ttftMs: this.ttftMs } : {}),
      ...(this.sawStructuredTurn || turnsCount > 0 ? { turnsCount } : {}),
      ...(this.sawStructuredTurn || this.sawToolEvent ? { toolCallsCount: this.toolCallsCount } : {}),
      ...(this.sawToolEnd || (this.sawStructuredTurn && !this.sawToolEvent) ? { toolErrorCount: this.toolErrorCount } : {}),
      ...(this.compactionCount > 0 ? { compactionCount: this.compactionCount } : {}),
      ...(this.peakContextTokens > 0 ? { peakContextTokens: this.peakContextTokens } : {}),
      contextWindow: this.effectiveContextWindow(),
      ...(this.authoritativeUsage || this.hasTurnUsage ? { usage } : {}),
      cost,
      ...(input.specChanged !== undefined ? { specChanged: input.specChanged } : {}),
      ...(input.codeChanged !== undefined ? { codeChanged: input.codeChanged } : {}),
      ...(input.errorSummary ? { errorSummary: input.errorSummary } : {}),
    });
    this.flushSync();

    return {
      ...(this.authoritativeUsage || this.hasTurnUsage ? { usage } : {}),
      cost,
      ...(this.sawStructuredTurn || turnsCount > 0 ? { turnsCount } : {}),
      ...(this.sawStructuredTurn || this.sawToolEvent ? { toolCallsCount: this.toolCallsCount } : {}),
      ...(this.sawToolEnd || (this.sawStructuredTurn && !this.sawToolEvent) ? { toolErrorCount: this.toolErrorCount } : {}),
      ...(this.compactionCount > 0 ? { compactionCount: this.compactionCount } : {}),
      ...(this.peakContextTokens > 0 ? { peakContextTokens: this.peakContextTokens } : {}),
      contextWindow: this.effectiveContextWindow(),
      llmDurationMs,
      toolDurationMs,
      ...(this.ttftMs !== undefined ? { ttftMs: this.ttftMs } : {}),
      traceTruncated: this.traceTruncated,
      ...(this.healthWarnings.length > 0 ? { healthWarnings: [...this.healthWarnings] } : {}),
      touchedFiles: this.getTouchedFileOps(),
      recentCommands: this.getRecentCommandOutcomes(),
    };
  }

  /** Returns the bounded in-memory ring of recent events without hitting disk (O(N <= 4000)). */
  getRecentMemoryEvents(limit = MAX_IN_MEMORY_EVENTS): RunTraceEvent[] {
    if (this.memorySize === 0 || limit <= 0) return [];
    const take = Math.min(this.memorySize, limit);
    const startOffset = this.memorySize - take;
    const events: RunTraceEvent[] = new Array(take);
    for (let i = 0; i < take; i++) {
      events[i] = this.memoryRing[(this.memoryHead + startOffset + i) % MAX_IN_MEMORY_EVENTS]!;
    }
    return events;
  }

  getEvents(afterSeq = 0, limit = 2000): {
    events: RunTraceEvent[];
    nextSeq: number;
    totalEvents: number;
    hasMore: boolean;
  } {
    const earliestInMem = this.memorySize > 0 ? this.memoryRing[this.memoryHead]!.seq : 0;
    if (this.memorySize > 0 && afterSeq >= earliestInMem - 1) {
      const { events, hasMore } = this.readMemoryEventsAfter(afterSeq, limit);
      const nextSeq = events.length > 0 ? events[events.length - 1]!.seq : Math.max(afterSeq, this.seq);
      return { events, nextSeq, totalEvents: this.seq, hasMore };
    }

    // Flush any buffered lines before reading from disk fallback.
    this.flushSync();
    if (fs.existsSync(this.opts.traceFilePath)) {
      try {
        const raw = fs.readFileSync(this.opts.traceFilePath, "utf8");
        const parsed: RunTraceEvent[] = [];
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as RunTraceEvent;
            if (obj && typeof obj === "object" && typeof obj.seq === "number" && obj.seq > afterSeq) {
              parsed.push(obj);
              if (parsed.length > limit) break;
            }
          } catch {
            // Skip incomplete line.
          }
        }
        // When disk persistence stopped at MAX_RUN_TRACE_BYTES (`traceTruncated`), newer live
        // events still live in `memoryRing`. Bridge across the disk boundary seamlessly.
        if (parsed.length <= limit && this.memorySize > 0) {
          const lastDiskSeq = parsed.length > 0 ? parsed[parsed.length - 1]!.seq : afterSeq;
          const remaining = limit - parsed.length + 1;
          const memTail = this.readMemoryEventsAfter(lastDiskSeq, remaining);
          for (const ev of memTail.events) {
            parsed.push(ev);
            if (parsed.length > limit) break;
          }
        }
        const events = parsed.length > limit ? parsed.slice(0, limit) : parsed;
        const lastReturnedSeq = events.length > 0 ? events[events.length - 1]!.seq : afterSeq;
        const hasMore =
          parsed.length > limit || (this.memorySize > 0 && lastReturnedSeq < this.seq);
        const nextSeq = events.length > 0 ? events[events.length - 1]!.seq : Math.max(afterSeq, this.seq);
        return { events, nextSeq, totalEvents: this.seq, hasMore };
      } catch {
        // Fall through to in-memory buffer.
      }
    }

    const { events, hasMore } = this.readMemoryEventsAfter(afterSeq, limit);
    const nextSeq = events.length > 0 ? events[events.length - 1]!.seq : Math.max(afterSeq, this.seq);
    return { events, nextSeq, totalEvents: this.seq, hasMore };
  }
}
