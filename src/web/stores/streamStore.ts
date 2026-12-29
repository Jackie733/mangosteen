import { create } from "zustand";
import { isBriefPreToolCommentary } from "../../core/reply_segments.ts";
import type {
  AssistantMessagePhase,
  PendingElicitationItem,
  RunTraceEvent,
  RunWorkerMode,
} from "../../core/types.ts";
import type { LiveRunInfo } from "../api.ts";

export type RunExecutionPhase = "spawning" | "initializing" | "resuming_session" | "awaiting_first_token";

export interface RunPhaseInfo {
  phase: RunExecutionPhase;
  workerMode?: RunWorkerMode;
  at: number;
}

export type TrackedReplyBoundary =
  | { seq: number; kind: "assistant.message"; text: string; phase?: AssistantMessagePhase }
  | { seq: number; kind: "tool.start"; toolName?: string; preToolText?: string };

export interface LiveDeltaState {
  thinking: string;
  text: string;
  /** Unflushed streaming text since the latest tool.start or assistant.message trace event. */
  segmentText?: string;
  /** Substantial pre-tool delta segments retained across tool boundaries without trace truncation/eviction. */
  retainedSegments?: string[];
  /** Untruncated assistant.message segments awaiting the next tool.start or run completion. */
  pendingSegments?: string[];
  /** Boundary events merged across live WS trace and reload hydration, deduplicated by trace seq. */
  trackedBoundaries?: TrackedReplyBoundary[];
  /** True once handleRunTrace or mergeRunTraces has tracked message/tool boundaries on this delta. */
  hasTrackedSegments?: boolean;
  needsTextBreak?: boolean;
  updatedAt: number;
}

export type PipelinePhaseName = "wip" | "checks";

export interface PipelinePhaseInfo {
  sourceRunId: string;
  phase: PipelinePhaseName;
  startedAt: number;
  checkName?: string;
}

export interface EndedRunInfo {
  runId: string;
  at: number;
  action?: string;
}

export interface EndedPhaseInfo {
  sourceRunId: string;
  at: number;
}

export interface SettledRunSnapshot {
  run: LiveRunInfo;
  delta?: LiveDeltaState;
  endedAt: number;
  /** Local browser clock timestamp when run.ended arrived (same clock as TanStack Query dataUpdatedAt). */
  settledLocalAt: number;
}

export const SETTLED_RUN_TTL_MS = 30_000;
const MAX_RETAINED_COMPLETED_TRACES = 8;
export const MAX_STREAM_TRACE_EVENTS = 2000;

let settledExpiryTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleSettledExpirySweep(settledRunsByTask: Record<string, SettledRunSnapshot[]>): void {
  if (settledExpiryTimer) {
    clearTimeout(settledExpiryTimer);
    settledExpiryTimer = null;
  }
  let earliestDeadline = Number.POSITIVE_INFINITY;
  for (const list of Object.values(settledRunsByTask)) {
    for (const snap of list) {
      const deadline = snap.settledLocalAt + SETTLED_RUN_TTL_MS;
      if (deadline < earliestDeadline) earliestDeadline = deadline;
    }
  }
  if (!Number.isFinite(earliestDeadline)) return;
  const delay = Math.max(50, earliestDeadline - Date.now());
  settledExpiryTimer = setTimeout(() => {
    settledExpiryTimer = null;
    useStreamStore.getState().pruneExpiredSettledRuns();
  }, delay);
  if (typeof (settledExpiryTimer as { unref?: () => void }).unref === "function") {
    (settledExpiryTimer as { unref: () => void }).unref();
  }
}

function foldTrackedBoundaries(boundaries: readonly TrackedReplyBoundary[]): {
  retainedSegments: string[];
  pendingSegments: string[];
} {
  const retained: Array<{ text: string; phase?: AssistantMessagePhase }> = [];
  let pending: Array<{ text: string; phase?: AssistantMessagePhase }> = [];
  for (const b of boundaries) {
    if (b.kind === "assistant.message") {
      const clean = b.text.trim();
      if (clean) pending.push(b.phase ? { text: clean, phase: b.phase } : { text: clean });
    } else {
      const preTool = b.preToolText?.trim();
      const candidates = preTool ? [...pending, { text: preTool }] : pending;
      for (const seg of candidates) {
        if (!isBriefPreToolCommentary(seg.text, b.toolName, seg.phase)) {
          retained.push(seg);
        }
      }
      pending = [];
    }
  }
  const hasExplicitFinal =
    retained.some((s) => s.phase === "final_answer") ||
    pending.some((s) => s.phase === "final_answer");
  const effectivePending = hasExplicitFinal
    ? pending.filter((s) => s.phase !== "commentary")
    : pending;
  return {
    retainedSegments: retained.map((s) => s.text),
    pendingSegments: effectivePending.map((s) => s.text),
  };
}

function boundariesFromTraceEvents(events: readonly RunTraceEvent[]): TrackedReplyBoundary[] {
  const out: TrackedReplyBoundary[] = [];
  for (const ev of events) {
    if (ev.type === "assistant.message") {
      const clean = ev.text.trim();
      if (clean) {
        out.push({
          seq: ev.seq,
          kind: "assistant.message",
          text: clean,
          ...(ev.phase ? { phase: ev.phase } : {}),
        });
      }
    } else if (ev.type === "tool.start") {
      out.push({ seq: ev.seq, kind: "tool.start", toolName: ev.toolName });
    }
  }
  return out;
}

function mergeTrackedBoundaries(
  existing: readonly TrackedReplyBoundary[],
  incoming: readonly TrackedReplyBoundary[],
): TrackedReplyBoundary[] {
  const bySeq = new Map<number, TrackedReplyBoundary>();
  for (const item of existing) bySeq.set(item.seq, item);
  for (const item of incoming) {
    const prev = bySeq.get(item.seq);
    if (!prev) {
      bySeq.set(item.seq, item);
    } else if (prev.kind === "assistant.message" && item.kind === "assistant.message") {
      // Keep the longer (untruncated live delta) version when the same trace seq arrives from both WS and HTTP hydration.
      const phase = item.phase ?? prev.phase;
      bySeq.set(item.seq, {
        seq: item.seq,
        kind: "assistant.message",
        text: item.text.length > prev.text.length ? item.text : prev.text,
        ...(phase ? { phase } : {}),
      });
    } else if (prev.kind === "tool.start" && item.kind === "tool.start") {
      const preToolText =
        (item.preToolText?.length ?? 0) > (prev.preToolText?.length ?? 0) ? item.preToolText : prev.preToolText;
      bySeq.set(item.seq, {
        seq: item.seq,
        kind: "tool.start",
        toolName: item.toolName ?? prev.toolName,
        ...(preToolText ? { preToolText } : {}),
      });
    } else {
      bySeq.set(item.seq, item);
    }
  }
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

function removeExpiredSettled(
  settledRunsByTask: Record<string, SettledRunSnapshot[]>,
  now: number,
): { next: Record<string, SettledRunSnapshot[]>; changed: boolean } {
  let changed = false;
  const next: Record<string, SettledRunSnapshot[]> = {};
  for (const [key, list] of Object.entries(settledRunsByTask)) {
    const kept = list.filter((snap) => now - snap.settledLocalAt < SETTLED_RUN_TTL_MS);
    if (kept.length !== list.length) changed = true;
    if (kept.length > 0) next[key] = kept;
  }
  return { next: changed ? next : settledRunsByTask, changed };
}

export function pipelinePhaseKey(projectId: string | null | undefined, taskId: string): string {
  return `${projectId ?? "__local__"}::${taskId}`;
}

export function streamTaskKey(projectId: string | null | undefined, taskId: string): string {
  return pipelinePhaseKey(projectId, taskId);
}

function shallowEqualRecord<T extends string | number>(
  a: Record<string, T>,
  b: Record<string, T>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function deriveActiveRunStatusByTaskKey(
  activeRuns: Record<string, LiveRunInfo>,
  prev: Record<string, "running">,
): Record<string, "running"> {
  const next: Record<string, "running"> = {};
  for (const run of Object.values(activeRuns)) {
    if (run.status !== "running" || !run.taskId) continue;
    next[streamTaskKey(run.projectId, run.taskId)] = "running";
  }
  return shallowEqualRecord(prev, next) ? prev : next;
}

function derivePendingElicitationCountByTaskKey(
  elicitations: readonly PendingElicitationItem[],
  prev: Record<string, number>,
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const item of elicitations) {
    if (!item.taskId) continue;
    const key = streamTaskKey(item.projectId, item.taskId);
    next[key] = (next[key] ?? 0) + 1;
  }
  return shallowEqualRecord(prev, next) ? prev : next;
}

interface StreamStoreState {
  wsConnected: boolean;
  lastEventAt: number;
  /** Latest applied HTTP snapshot timestamps to prevent out-of-order snapshots from resurrecting runs. */
  lastGlobalSnapshotAt: number;
  lastProjectSnapshotAt: Record<string, number>;
  activeRuns: Record<string, LiveRunInfo>;
  /** Lightweight per-task derived index maps isolated from high-frequency delta/trace dispatches. */
  activeRunStatusByTaskKey: Record<string, "running">;
  pendingElicitationCountByTaskKey: Record<string, number>;
  /** Per-run lifecycle timestamps (same clock domain as `syncSnapshot.snapshotAt`) for linearizable resync. */
  runStartedAtById: Record<string, number>;
  runEndedAtById: Record<string, number>;
  elicitationSeenAtById: Record<string, number>;
  runPhaseByRun: Record<string, RunPhaseInfo>;
  deltasByRun: Record<string, LiveDeltaState>;
  tracesByRun: Record<string, RunTraceEvent[]>;
  /** Cumulative step count (thinking + unique tool callIds) per run, immune to 400-event ring truncation. */
  stepCountByRun: Record<string, number>;
  /** Internal deduplication map of seen step keys per run, pruned alongside tracesByRun. */
  seenStepKeysByRun: Record<string, Record<string, 1>>;
  recentCompletedTraceRunIds: string[];
  pendingElicitations: PendingElicitationItem[];
  resolvedElicitationIds: Record<string, number>;
  phasesByTask: Record<string, PipelinePhaseInfo>;
  endedRunsByTask: Record<string, EndedRunInfo[]>;
  endedPhasesByTask: Record<string, EndedPhaseInfo[]>;
  settledRunsByTask: Record<string, SettledRunSnapshot[]>;

  setWsConnected: (connected: boolean) => void;
  syncSnapshot: (input: {
    runs?: LiveRunInfo[];
    elicitations?: PendingElicitationItem[];
    snapshotAt?: number;
    /** When provided, only replaces activeRuns/elicitations belonging to this projectId, preserving other projects. */
    scopeProjectId?: string;
  }) => void;
  handleRunStarted: (run: LiveRunInfo, at: number) => void;
  handleRunPhase: (runId: string, phase: RunExecutionPhase, workerMode: RunWorkerMode | undefined, at: number) => void;
  handleRunEnded: (
    runId: string,
    at: number,
    meta?: {
      projectId?: string | null;
      taskId?: string;
      action?: string;
      status?: "succeeded" | "failed" | "cancelled";
      ephemeral?: boolean;
    },
  ) => void;
  handlePipelinePhase: (input: {
    projectId: string | null;
    taskId: string;
    sourceRunId: string;
    phase: PipelinePhaseName | null;
    startedAt?: number;
    checkName?: string;
    at: number;
  }) => void;
  clearPipelinePhases: () => void;
  clearEndedRuns: (key: string, runIds: string[]) => void;
  clearEndedPhases: (key: string, sourceRunIds: string[]) => void;
  clearSettledRuns: (key: string, runIds?: string[]) => void;
  pruneExpiredSettledRuns: (now?: number) => void;
  handleRunDelta: (runId: string, kind: "thinking" | "text", text: string, at: number) => void;
  handleRunTrace: (runId: string, event: RunTraceEvent, at: number) => void;
  mergeRunTraces: (runId: string, events: RunTraceEvent[]) => void;
  handleElicitationPending: (item: PendingElicitationItem, at: number) => void;
  handleElicitationResolved: (elicitationId: string, at?: number) => void;
  resetAll: () => void;
}

function traceStepKey(event: RunTraceEvent): string | null {
  if (event.type === "thinking") {
    return event.text.trim() ? `thinking:${event.seq}` : null;
  }
  if (event.type === "tool.start" || event.type === "tool.end") {
    return `tool:${event.callId}`;
  }
  return null;
}

function collectRunStepKeys(
  existing: Record<string, 1> | undefined,
  events: readonly RunTraceEvent[],
): { keys: Record<string, 1>; count: number; changed: boolean } {
  const prevKeys = existing ?? {};
  let nextKeys: Record<string, 1> | null = null;
  let added = 0;
  for (const ev of events) {
    const key = traceStepKey(ev);
    if (!key) continue;
    if (key in prevKeys || (nextKeys && key in nextKeys)) continue;
    if (!nextKeys) nextKeys = { ...prevKeys };
    nextKeys[key] = 1;
    added += 1;
  }
  if (!nextKeys) {
    return { keys: prevKeys, count: Object.keys(prevKeys).length, changed: false };
  }
  return { keys: nextKeys, count: Object.keys(prevKeys).length + added, changed: true };
}

function pruneRecordByKeys<T>(record: Record<string, T>, keep: ReadonlySet<string>): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [id, val] of Object.entries(record)) {
    if (keep.has(id)) {
      next[id] = val;
    } else {
      changed = true;
    }
  }
  return changed ? next : record;
}

function pruneTracesByRun(
  tracesByRun: Record<string, RunTraceEvent[]>,
  activeRuns: Record<string, LiveRunInfo>,
  settledRunsByTask: Record<string, SettledRunSnapshot[]>,
  recentCompletedTraceRunIds: string[],
): { tracesByRun: Record<string, RunTraceEvent[]>; keep: Set<string> } {
  const keep = new Set<string>(Object.keys(activeRuns));
  for (const list of Object.values(settledRunsByTask)) {
    for (const snap of list) keep.add(snap.run.id);
  }
  for (const id of recentCompletedTraceRunIds) keep.add(id);
  return { tracesByRun: pruneRecordByKeys(tracesByRun, keep), keep };
}

function trimTimestampMap(map: Record<string, number>, maxEntries: number): Record<string, number> {
  const keys = Object.keys(map);
  if (keys.length <= maxEntries) return map;
  const sorted = keys.sort((a, b) => (map[a] ?? 0) - (map[b] ?? 0));
  const dropCount = keys.length - maxEntries;
  const next = { ...map };
  for (let i = 0; i < dropCount; i++) {
    delete next[sorted[i]!];
  }
  return next;
}

export const useStreamStore = create<StreamStoreState>((set) => ({
  wsConnected: false,
  lastEventAt: 0,
  lastGlobalSnapshotAt: 0,
  lastProjectSnapshotAt: {},
  activeRuns: {},
  activeRunStatusByTaskKey: {},
  pendingElicitationCountByTaskKey: {},
  runStartedAtById: {},
  runEndedAtById: {},
  elicitationSeenAtById: {},
  runPhaseByRun: {},
  deltasByRun: {},
  tracesByRun: {},
  stepCountByRun: {},
  seenStepKeysByRun: {},
  recentCompletedTraceRunIds: [],
  pendingElicitations: [],
  resolvedElicitationIds: {},
  phasesByTask: {},
  endedRunsByTask: {},
  endedPhasesByTask: {},
  settledRunsByTask: {},

  setWsConnected: (wsConnected) => set({ wsConnected }),

  syncSnapshot: ({ runs, elicitations, snapshotAt = Date.now(), scopeProjectId }) =>
    set((state) => {
      // Snapshot monotonicity guard across global and per-project HTTP snapshots:
      // an older snapshot must never overwrite or resurrect state reconciled by a newer snapshot.
      if (scopeProjectId) {
        const latestForScope = Math.max(
          state.lastGlobalSnapshotAt,
          state.lastProjectSnapshotAt[scopeProjectId] ?? 0,
        );
        if (snapshotAt < latestForScope) return state;
      } else if (snapshotAt < state.lastGlobalSnapshotAt) {
        return state;
      }

      const isProjectCoveredByNewerSnapshot = (projectId?: string | null): boolean =>
        !scopeProjectId && Boolean(projectId) && (state.lastProjectSnapshotAt[projectId!] ?? 0) > snapshotAt;

      const now = Date.now();
      let nextRuns = state.activeRuns;
      let nextDeltas = state.deltasByRun;
      let nextRunPhases = state.runPhaseByRun;
      let nextTraces = state.tracesByRun;
      let nextStepCounts = state.stepCountByRun;
      let nextSeenSteps = state.seenStepKeysByRun;
      let nextRunStartedAt = state.runStartedAtById;
      let nextRunEndedAt = state.runEndedAtById;
      let nextSettled = state.settledRunsByTask;
      let nextRecentTraceIds = state.recentCompletedTraceRunIds;
      let settledChanged = false;

      if (runs) {
        const merged: Record<string, LiveRunInfo> = {};
        for (const [id, existing] of Object.entries(state.activeRuns)) {
          if (scopeProjectId) {
            if (existing.projectId && existing.projectId !== scopeProjectId) {
              merged[id] = existing;
            }
          } else if (isProjectCoveredByNewerSnapshot(existing.projectId)) {
            merged[id] = existing;
          }
        }
        for (const r of runs) {
          if (r.status !== "running") continue;
          const normalized = scopeProjectId && !r.projectId ? { ...r, projectId: scopeProjectId } : r;
          if (isProjectCoveredByNewerSnapshot(normalized.projectId)) continue;
          const endedAt = state.runEndedAtById[r.id];
          if (endedAt !== undefined && endedAt >= snapshotAt) continue;
          merged[r.id] = normalized;
        }
        const removedRuns: LiveRunInfo[] = [];
        for (const [id, existing] of Object.entries(state.activeRuns)) {
          if (id in merged) continue;
          if (scopeProjectId && existing.projectId && existing.projectId !== scopeProjectId) continue;
          if (isProjectCoveredByNewerSnapshot(existing.projectId)) continue;
          const startedAt = state.runStartedAtById[id];
          if (startedAt !== undefined && startedAt >= snapshotAt) {
            merged[id] = existing;
          } else {
            removedRuns.push(existing);
          }
        }

        if (removedRuns.length > 0) {
          nextRunEndedAt = { ...state.runEndedAtById };
          nextSettled = removeExpiredSettled(state.settledRunsByTask, now).next;
          const recentSet = [...state.recentCompletedTraceRunIds];
          for (const removed of removedRuns) {
            nextRunEndedAt[removed.id] = Math.max(nextRunEndedAt[removed.id] ?? 0, snapshotAt);
            // Bridge runs absent from activeRuns into settledRunsByTask rather than erasing
            // their visible delta/trace before run.ended and persisted detail arrive.
            if (removed.taskId && removed.action !== "summarize" && removed.action !== "ask") {
              const key = pipelinePhaseKey(removed.projectId ?? null, removed.taskId);
              const prevDelta = state.deltasByRun[removed.id];
              const prevSnaps = nextSettled[key] ?? [];
              const existingSnap = prevSnaps.find((s) => s.run.id === removed.id);
              const snapshot: SettledRunSnapshot = existingSnap ?? {
                run: { ...removed, status: "succeeded", endedAt: snapshotAt },
                ...(prevDelta ? { delta: prevDelta } : {}),
                endedAt: snapshotAt,
                settledLocalAt: now,
              };
              if (!existingSnap) {
                nextSettled = {
                  ...nextSettled,
                  [key]: [...prevSnaps.filter((s) => s.run.id !== removed.id).slice(-3), snapshot],
                };
                settledChanged = true;
              }
            }
            const idx = recentSet.indexOf(removed.id);
            if (idx >= 0) recentSet.splice(idx, 1);
            recentSet.push(removed.id);
          }
          nextRunEndedAt = trimTimestampMap(nextRunEndedAt, 200);
          nextRecentTraceIds = recentSet.slice(-MAX_RETAINED_COMPLETED_TRACES);
          if (settledChanged) {
            scheduleSettledExpirySweep(nextSettled);
          }
        }

        nextRuns = merged;
        const activeKeys = new Set(Object.keys(nextRuns));
        nextDeltas = pruneRecordByKeys(state.deltasByRun, activeKeys);
        nextRunPhases = pruneRecordByKeys(state.runPhaseByRun, activeKeys);
        nextRunStartedAt = pruneRecordByKeys(state.runStartedAtById, activeKeys);
        const pruned = pruneTracesByRun(
          state.tracesByRun,
          nextRuns,
          nextSettled,
          nextRecentTraceIds,
        );
        nextTraces = pruned.tracesByRun;
        nextStepCounts = pruneRecordByKeys(state.stepCountByRun, pruned.keep);
        nextSeenSteps = pruneRecordByKeys(state.seenStepKeysByRun, pruned.keep);
      }

      let nextElicitations = state.pendingElicitations;
      let nextElicitationSeenAt = state.elicitationSeenAtById;
      if (elicitations) {
        const incoming = elicitations
          .filter((e) => !(e.elicitationId in state.resolvedElicitationIds))
          .map((e) => (scopeProjectId && !e.projectId ? { ...e, projectId: scopeProjectId } : e));
        const seen = new Set<string>();
        const mergedList: PendingElicitationItem[] = [];
        const pushUnique = (item: PendingElicitationItem) => {
          if (seen.has(item.elicitationId)) return;
          seen.add(item.elicitationId);
          mergedList.push(item);
        };
        for (const e of state.pendingElicitations) {
          if (e.elicitationId in state.resolvedElicitationIds) continue;
          if (scopeProjectId) {
            if (e.projectId && e.projectId !== scopeProjectId) {
              pushUnique(e);
            }
          } else if (isProjectCoveredByNewerSnapshot(e.projectId)) {
            pushUnique(e);
          }
        }
        for (const e of incoming) {
          if (isProjectCoveredByNewerSnapshot(e.projectId)) continue;
          pushUnique(e);
        }
        for (const e of state.pendingElicitations) {
          if (seen.has(e.elicitationId)) continue;
          if (e.elicitationId in state.resolvedElicitationIds) continue;
          if (scopeProjectId && e.projectId && e.projectId !== scopeProjectId) continue;
          if (isProjectCoveredByNewerSnapshot(e.projectId)) continue;
          const seenAt = state.elicitationSeenAtById[e.elicitationId];
          if (seenAt !== undefined && seenAt >= snapshotAt) {
            pushUnique(e);
          }
        }
        nextElicitations = mergedList;
        nextElicitationSeenAt = pruneRecordByKeys(state.elicitationSeenAtById, seen);
      }

      const nextLastGlobalSnapshotAt = scopeProjectId
        ? state.lastGlobalSnapshotAt
        : Math.max(state.lastGlobalSnapshotAt, snapshotAt);
      const nextLastProjectSnapshotAt = scopeProjectId
        ? {
            ...state.lastProjectSnapshotAt,
            [scopeProjectId]: Math.max(state.lastProjectSnapshotAt[scopeProjectId] ?? 0, snapshotAt),
          }
        : state.lastProjectSnapshotAt;

      const nextActiveRunStatusByTaskKey = runs
        ? deriveActiveRunStatusByTaskKey(nextRuns, state.activeRunStatusByTaskKey)
        : state.activeRunStatusByTaskKey;
      const nextPendingElicitationCountByTaskKey = elicitations
        ? derivePendingElicitationCountByTaskKey(
            nextElicitations,
            state.pendingElicitationCountByTaskKey,
          )
        : state.pendingElicitationCountByTaskKey;

      return {
        lastGlobalSnapshotAt: nextLastGlobalSnapshotAt,
        lastProjectSnapshotAt: nextLastProjectSnapshotAt,
        activeRuns: nextRuns,
        ...(nextActiveRunStatusByTaskKey !== state.activeRunStatusByTaskKey
          ? { activeRunStatusByTaskKey: nextActiveRunStatusByTaskKey }
          : {}),
        runStartedAtById: nextRunStartedAt,
        runEndedAtById: nextRunEndedAt,
        runPhaseByRun: nextRunPhases,
        deltasByRun: nextDeltas,
        tracesByRun: nextTraces,
        stepCountByRun: nextStepCounts,
        seenStepKeysByRun: nextSeenSteps,
        recentCompletedTraceRunIds: nextRecentTraceIds,
        settledRunsByTask: nextSettled,
        ...(elicitations
          ? {
              pendingElicitations: nextElicitations,
              elicitationSeenAtById: nextElicitationSeenAt,
              ...(nextPendingElicitationCountByTaskKey !== state.pendingElicitationCountByTaskKey
                ? { pendingElicitationCountByTaskKey: nextPendingElicitationCountByTaskKey }
                : {}),
            }
          : {}),
      };
    }),

  handleRunStarted: (run, at) =>
    set((state) => {
      const key = run.taskId ? pipelinePhaseKey(run.projectId ?? null, run.taskId) : null;
      const nextEnded = { ...state.endedRunsByTask };
      if (key && nextEnded[key]) {
        const remaining = nextEnded[key].filter((e) => e.runId !== run.id);
        if (remaining.length > 0) nextEnded[key] = remaining;
        else delete nextEnded[key];
      }
      // Only evict a settled snapshot with the exact same run.id; keep parent run snapshots
      // (such as a succeeded main turn followed by an auto_heal child run) until the persisted
      // parent message arrives via task detail. Ephemeral handshake/session retries skip creating
      // a settled snapshot in handleRunEnded directly.
      let nextSettled = state.settledRunsByTask;
      if (key && state.settledRunsByTask[key]) {
        const remaining = state.settledRunsByTask[key].filter((snap) => snap.run.id !== run.id);
        if (remaining.length !== state.settledRunsByTask[key].length) {
          nextSettled = { ...state.settledRunsByTask };
          if (remaining.length > 0) nextSettled[key] = remaining;
          else delete nextSettled[key];
          scheduleSettledExpirySweep(nextSettled);
        }
      }
      const nextRunPhases = { ...state.runPhaseByRun };
      delete nextRunPhases[run.id];
      const nextRunEndedAt = { ...state.runEndedAtById };
      delete nextRunEndedAt[run.id];
      const nextActiveRuns = { ...state.activeRuns, [run.id]: run };
      const nextActiveRunStatusByTaskKey = deriveActiveRunStatusByTaskKey(
        nextActiveRuns,
        state.activeRunStatusByTaskKey,
      );
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        activeRuns: nextActiveRuns,
        ...(nextActiveRunStatusByTaskKey !== state.activeRunStatusByTaskKey
          ? { activeRunStatusByTaskKey: nextActiveRunStatusByTaskKey }
          : {}),
        runStartedAtById: { ...state.runStartedAtById, [run.id]: at },
        runEndedAtById: nextRunEndedAt,
        runPhaseByRun: nextRunPhases,
        deltasByRun: {
          ...state.deltasByRun,
          [run.id]: {
            thinking: "",
            text: "",
            segmentText: "",
            retainedSegments: [],
            pendingSegments: [],
            trackedBoundaries: [],
            updatedAt: at,
          },
        },
        tracesByRun: { ...state.tracesByRun, [run.id]: [] },
        stepCountByRun: { ...state.stepCountByRun, [run.id]: 0 },
        seenStepKeysByRun: { ...state.seenStepKeysByRun, [run.id]: {} },
        endedRunsByTask: nextEnded,
        settledRunsByTask: nextSettled,
      };
    }),

  handleRunPhase: (runId, phase, workerMode, at) =>
    set((state) => {
      if (!(runId in state.activeRuns) && runId in state.runEndedAtById) return state;
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        runPhaseByRun: {
          ...state.runPhaseByRun,
          [runId]: {
            phase,
            ...(workerMode ? { workerMode } : {}),
            at,
          },
        },
      };
    }),

  handleRunEnded: (runId, at, meta) =>
    set((state) => {
      const now = Date.now();
      const prevRun = state.activeRuns[runId];
      const prevDelta = state.deltasByRun[runId];
      const nextRuns = { ...state.activeRuns };
      delete nextRuns[runId];
      const nextRunStartedAt = { ...state.runStartedAtById };
      delete nextRunStartedAt[runId];
      const nextRunEndedAt = trimTimestampMap({ ...state.runEndedAtById, [runId]: at }, 200);
      const nextRunPhases = { ...state.runPhaseByRun };
      delete nextRunPhases[runId];
      const nextDeltas = { ...state.deltasByRun };
      delete nextDeltas[runId];
      const taskId = meta?.taskId ?? prevRun?.taskId;
      const projectId = meta?.projectId ?? prevRun?.projectId ?? null;
      let nextEnded = state.endedRunsByTask;
      let nextSettled = removeExpiredSettled(state.settledRunsByTask, now).next;
      if (taskId) {
        const key = pipelinePhaseKey(projectId, taskId);
        const prev = state.endedRunsByTask[key] ?? [];
        const resolvedAction = meta?.action ?? prevRun?.action;
        if (!prev.some((e) => e.runId === runId)) {
          nextEnded = {
            ...state.endedRunsByTask,
            [key]: [...prev.slice(-7), { runId, at, ...(resolvedAction ? { action: resolvedAction } : {}) }],
          };
        }
        // Skip settled snapshots for one-shot summarize runs and ephemeral handshake/session retries
        // that never persist a conversation message. If syncSnapshot bridged this run early while
        // the server was still finalizing, preserve or evict that bridged snapshot cleanly.
        const prevSnaps = nextSettled[key] ?? [];
        const bridgedSnap = prevSnaps.find((s) => s.run.id === runId);
        if (meta?.ephemeral) {
          if (bridgedSnap) {
            const remaining = prevSnaps.filter((s) => s.run.id !== runId);
            nextSettled = { ...nextSettled };
            if (remaining.length > 0) nextSettled[key] = remaining;
            else delete nextSettled[key];
          }
        } else {
          const sourceRun = prevRun ?? bridgedSnap?.run;
          const sourceDelta = prevDelta ?? bridgedSnap?.delta;
          if (sourceRun && sourceRun.action !== "summarize" && sourceRun.action !== "ask") {
            const snapshot: SettledRunSnapshot = {
              run: { ...sourceRun, status: meta?.status ?? "succeeded", endedAt: at },
              ...(sourceDelta ? { delta: sourceDelta } : {}),
              endedAt: at,
              settledLocalAt: now,
            };
            nextSettled = {
              ...nextSettled,
              [key]: [...prevSnaps.filter((s) => s.run.id !== runId).slice(-3), snapshot],
            };
          }
        }
      }
      scheduleSettledExpirySweep(nextSettled);
      const nextRecentTraceIds = [
        ...state.recentCompletedTraceRunIds.filter((id) => id !== runId),
        runId,
      ].slice(-MAX_RETAINED_COMPLETED_TRACES);
      const pruned = pruneTracesByRun(state.tracesByRun, nextRuns, nextSettled, nextRecentTraceIds);
      const nextPendingElicitations = state.pendingElicitations.filter((e) => e.runId !== runId);
      const nextActiveRunStatusByTaskKey = deriveActiveRunStatusByTaskKey(
        nextRuns,
        state.activeRunStatusByTaskKey,
      );
      const nextPendingElicitationCountByTaskKey = derivePendingElicitationCountByTaskKey(
        nextPendingElicitations,
        state.pendingElicitationCountByTaskKey,
      );
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        activeRuns: nextRuns,
        ...(nextActiveRunStatusByTaskKey !== state.activeRunStatusByTaskKey
          ? { activeRunStatusByTaskKey: nextActiveRunStatusByTaskKey }
          : {}),
        runStartedAtById: nextRunStartedAt,
        runEndedAtById: nextRunEndedAt,
        runPhaseByRun: nextRunPhases,
        deltasByRun: nextDeltas,
        tracesByRun: pruned.tracesByRun,
        stepCountByRun: pruneRecordByKeys(state.stepCountByRun, pruned.keep),
        seenStepKeysByRun: pruneRecordByKeys(state.seenStepKeysByRun, pruned.keep),
        recentCompletedTraceRunIds: nextRecentTraceIds,
        pendingElicitations: nextPendingElicitations,
        ...(nextPendingElicitationCountByTaskKey !== state.pendingElicitationCountByTaskKey
          ? { pendingElicitationCountByTaskKey: nextPendingElicitationCountByTaskKey }
          : {}),
        endedRunsByTask: nextEnded,
        settledRunsByTask: nextSettled,
      };
    }),

  handlePipelinePhase: ({ projectId, taskId, sourceRunId, phase, startedAt, checkName, at }) =>
    set((state) => {
      const key = pipelinePhaseKey(projectId, taskId);
      if (phase === null) {
        const prev = state.phasesByTask[key];
        if (prev && prev.sourceRunId !== sourceRunId) return state;
        let nextPhases = state.phasesByTask;
        if (prev) {
          nextPhases = { ...state.phasesByTask };
          delete nextPhases[key];
        }
        const prevEnded = state.endedPhasesByTask[key] ?? [];
        const nextEndedPhases = {
          ...state.endedPhasesByTask,
          [key]: [...prevEnded.filter((e) => e.sourceRunId !== sourceRunId).slice(-7), { sourceRunId, at }],
        };
        return {
          lastEventAt: Math.max(state.lastEventAt, at),
          phasesByTask: nextPhases,
          endedPhasesByTask: nextEndedPhases,
        };
      }
      const prev = state.phasesByTask[key];
      const resolvedStartedAt =
        prev && prev.sourceRunId === sourceRunId && prev.phase === phase
          ? prev.startedAt
          : typeof startedAt === "number"
            ? startedAt
            : at;
      let nextEndedPhases = state.endedPhasesByTask;
      if (state.endedPhasesByTask[key]?.some((e) => e.sourceRunId === sourceRunId)) {
        const remaining = state.endedPhasesByTask[key].filter((e) => e.sourceRunId !== sourceRunId);
        nextEndedPhases = { ...state.endedPhasesByTask };
        if (remaining.length > 0) nextEndedPhases[key] = remaining;
        else delete nextEndedPhases[key];
      }
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        phasesByTask: {
          ...state.phasesByTask,
          [key]: {
            sourceRunId,
            phase,
            startedAt: resolvedStartedAt,
            ...(checkName ? { checkName } : {}),
          },
        },
        endedPhasesByTask: nextEndedPhases,
      };
    }),

  clearPipelinePhases: () => set({ phasesByTask: {}, endedPhasesByTask: {} }),

  clearEndedRuns: (key, runIds) =>
    set((state) => {
      const prev = state.endedRunsByTask[key];
      if (!prev) return state;
      const remaining = prev.filter((e) => !runIds.includes(e.runId));
      const next = { ...state.endedRunsByTask };
      if (remaining.length > 0) next[key] = remaining;
      else delete next[key];
      return { endedRunsByTask: next };
    }),

  clearEndedPhases: (key, sourceRunIds) =>
    set((state) => {
      const prev = state.endedPhasesByTask[key];
      if (!prev) return state;
      const remaining = prev.filter((e) => !sourceRunIds.includes(e.sourceRunId));
      const next = { ...state.endedPhasesByTask };
      if (remaining.length > 0) next[key] = remaining;
      else delete next[key];
      return { endedPhasesByTask: next };
    }),

  clearSettledRuns: (key, runIds) =>
    set((state) => {
      const prev = state.settledRunsByTask[key];
      if (!prev || prev.length === 0) return state;
      const remaining = runIds ? prev.filter((s) => !runIds.includes(s.run.id)) : [];
      if (remaining.length === prev.length) return state;
      const nextSettled = { ...state.settledRunsByTask };
      if (remaining.length > 0) nextSettled[key] = remaining;
      else delete nextSettled[key];
      scheduleSettledExpirySweep(nextSettled);
      const pruned = pruneTracesByRun(
        state.tracesByRun,
        state.activeRuns,
        nextSettled,
        state.recentCompletedTraceRunIds,
      );
      return {
        settledRunsByTask: nextSettled,
        tracesByRun: pruned.tracesByRun,
        stepCountByRun: pruneRecordByKeys(state.stepCountByRun, pruned.keep),
        seenStepKeysByRun: pruneRecordByKeys(state.seenStepKeysByRun, pruned.keep),
      };
    }),

  pruneExpiredSettledRuns: (now = Date.now()) =>
    set((state) => {
      const { next: nextSettled, changed } = removeExpiredSettled(state.settledRunsByTask, now);
      scheduleSettledExpirySweep(nextSettled);
      if (!changed) return state;
      const pruned = pruneTracesByRun(
        state.tracesByRun,
        state.activeRuns,
        nextSettled,
        state.recentCompletedTraceRunIds,
      );
      return {
        settledRunsByTask: nextSettled,
        tracesByRun: pruned.tracesByRun,
        stepCountByRun: pruneRecordByKeys(state.stepCountByRun, pruned.keep),
        seenStepKeysByRun: pruneRecordByKeys(state.seenStepKeysByRun, pruned.keep),
      };
    }),

  handleRunDelta: (runId, kind, text, at) =>
    set((state) => {
      if (!(runId in state.activeRuns) && runId in state.runEndedAtById) return state;
      const prev = state.deltasByRun[runId] ?? {
        thinking: "",
        text: "",
        segmentText: "",
        retainedSegments: [],
        pendingSegments: [],
        trackedBoundaries: [],
        updatedAt: 0,
      };
      let nextText = prev.text;
      let nextSegmentText = prev.segmentText ?? "";
      let needsTextBreak = prev.needsTextBreak;
      if (kind === "text") {
        if (needsTextBreak && prev.text.trim().length > 0 && text.trim().length > 0) {
          const sep = prev.text.endsWith("\n\n") ? "" : prev.text.endsWith("\n") ? "\n" : "\n\n";
          nextText = prev.text + sep + text;
          needsTextBreak = false;
        } else {
          nextText = prev.text + text;
        }
        nextSegmentText += text;
      }
      const next: LiveDeltaState = {
        thinking: kind === "thinking" ? prev.thinking + text : prev.thinking,
        text: nextText,
        segmentText: nextSegmentText,
        ...(prev.retainedSegments && prev.retainedSegments.length > 0
          ? { retainedSegments: prev.retainedSegments }
          : {}),
        ...(prev.pendingSegments && prev.pendingSegments.length > 0
          ? { pendingSegments: prev.pendingSegments }
          : {}),
        ...(prev.trackedBoundaries && prev.trackedBoundaries.length > 0
          ? { trackedBoundaries: prev.trackedBoundaries }
          : {}),
        ...(prev.hasTrackedSegments ? { hasTrackedSegments: true } : {}),
        ...(needsTextBreak ? { needsTextBreak: true } : {}),
        updatedAt: at,
      };
      let nextRunPhases = state.runPhaseByRun;
      if (text && runId in state.runPhaseByRun) {
        nextRunPhases = { ...state.runPhaseByRun };
        delete nextRunPhases[runId];
      }
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        deltasByRun: { ...state.deltasByRun, [runId]: next },
        ...(nextRunPhases !== state.runPhaseByRun ? { runPhaseByRun: nextRunPhases } : {}),
      };
    }),

  handleRunTrace: (runId, event, at) =>
    set((state) => {
      if (!(runId in state.activeRuns) && runId in state.runEndedAtById) return state;
      const prev = state.tracesByRun[runId] ?? [];
      if (prev.length > 0 && prev[prev.length - 1]!.seq >= event.seq) {
        return state;
      }
      const prevDelta = state.deltasByRun[runId];
      const isBoundary = event.type === "tool.start" || event.type === "assistant.message";
      let nextDelta: LiveDeltaState | undefined;
      if (isBoundary) {
        const baseDelta: LiveDeltaState = prevDelta ?? {
          thinking: "",
          text: "",
          segmentText: "",
          retainedSegments: [],
          pendingSegments: [],
          trackedBoundaries: [],
          updatedAt: at,
        };
        const shouldMarkBreak = baseDelta.text.trim().length > 0 && !baseDelta.needsTextBreak;
        const segTrimmed = (baseDelta.segmentText ?? "").trim();
        // Seed from any already-hydrated trace boundaries if this is the first boundary seen on this delta.
        const seedBoundaries = baseDelta.hasTrackedSegments
          ? (baseDelta.trackedBoundaries ?? [])
          : mergeTrackedBoundaries(boundariesFromTraceEvents(prev), baseDelta.trackedBoundaries ?? []);
        const incoming: TrackedReplyBoundary[] = [];
        if (event.type === "assistant.message") {
          const evTrimmed = event.text.trim();
          // Prefer untruncated delta text over bounded trace text so long replies never clip mid-stream.
          const chosen = segTrimmed.length >= evTrimmed.length ? segTrimmed : evTrimmed;
          if (chosen) {
            incoming.push({
              seq: event.seq,
              kind: "assistant.message",
              text: chosen,
              ...(event.phase ? { phase: event.phase } : {}),
            });
          }
        } else if (event.type === "tool.start") {
          incoming.push({
            seq: event.seq,
            kind: "tool.start",
            toolName: event.toolName,
            ...(segTrimmed ? { preToolText: segTrimmed } : {}),
          });
        }
        const mergedBoundaries = mergeTrackedBoundaries(seedBoundaries, incoming);
        const { retainedSegments, pendingSegments } = foldTrackedBoundaries(mergedBoundaries);
        nextDelta = {
          ...baseDelta,
          segmentText: "",
          hasTrackedSegments: true,
          trackedBoundaries: mergedBoundaries,
          retainedSegments,
          pendingSegments,
          ...(shouldMarkBreak ? { needsTextBreak: true } : {}),
          updatedAt: at,
        };
      }
      const stepUpdate = collectRunStepKeys(state.seenStepKeysByRun[runId], [event]);
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        tracesByRun: { ...state.tracesByRun, [runId]: [...prev.slice(-(MAX_STREAM_TRACE_EVENTS - 1)), event] },
        ...(stepUpdate.changed
          ? {
              seenStepKeysByRun: { ...state.seenStepKeysByRun, [runId]: stepUpdate.keys },
              stepCountByRun: { ...state.stepCountByRun, [runId]: stepUpdate.count },
            }
          : {}),
        ...(nextDelta
          ? {
              deltasByRun: {
                ...state.deltasByRun,
                [runId]: nextDelta,
              },
            }
          : {}),
      };
    }),

  mergeRunTraces: (runId, events) =>
    set((state) => {
      if (events.length === 0) return state;
      const existing = state.tracesByRun[runId] ?? [];
      const bySeq = new Map<number, RunTraceEvent>();
      for (const ev of events) bySeq.set(ev.seq, ev);
      for (const ev of existing) bySeq.set(ev.seq, ev);
      const sortedAll = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
      const merged = sortedAll.slice(-MAX_STREAM_TRACE_EVENTS);

      // Merge hydrated boundary events into deltasByRun deduplicated by trace seq so mid-run page
      // reloads keep earlier paragraphs intact even after subsequent live assistant.message events.
      const hydratedBoundaries = boundariesFromTraceEvents(sortedAll);
      let nextDeltas = state.deltasByRun;
      if (hydratedBoundaries.length > 0) {
        const prevDelta = state.deltasByRun[runId] ?? {
          thinking: "",
          text: "",
          segmentText: "",
          retainedSegments: [],
          pendingSegments: [],
          trackedBoundaries: [],
          updatedAt: Date.now(),
        };
        const mergedBoundaries = mergeTrackedBoundaries(
          prevDelta.trackedBoundaries ?? [],
          hydratedBoundaries,
        );
        const { retainedSegments, pendingSegments } = foldTrackedBoundaries(mergedBoundaries);
        nextDeltas = {
          ...state.deltasByRun,
          [runId]: {
            ...prevDelta,
            hasTrackedSegments: true,
            trackedBoundaries: mergedBoundaries,
            retainedSegments,
            pendingSegments,
          },
        };
      }
      const stepUpdate = collectRunStepKeys(state.seenStepKeysByRun[runId], sortedAll);
      return {
        tracesByRun: { ...state.tracesByRun, [runId]: merged },
        ...(stepUpdate.changed
          ? {
              seenStepKeysByRun: { ...state.seenStepKeysByRun, [runId]: stepUpdate.keys },
              stepCountByRun: { ...state.stepCountByRun, [runId]: stepUpdate.count },
            }
          : {}),
        ...(nextDeltas !== state.deltasByRun ? { deltasByRun: nextDeltas } : {}),
      };
    }),

  handleElicitationPending: (item, at) =>
    set((state) => {
      const nextResolved = { ...state.resolvedElicitationIds };
      delete nextResolved[item.elicitationId];
      const nextPendingElicitations = [
        ...state.pendingElicitations.filter((e) => e.elicitationId !== item.elicitationId),
        item,
      ];
      const nextPendingElicitationCountByTaskKey = derivePendingElicitationCountByTaskKey(
        nextPendingElicitations,
        state.pendingElicitationCountByTaskKey,
      );
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        resolvedElicitationIds: nextResolved,
        elicitationSeenAtById: { ...state.elicitationSeenAtById, [item.elicitationId]: at },
        pendingElicitations: nextPendingElicitations,
        ...(nextPendingElicitationCountByTaskKey !== state.pendingElicitationCountByTaskKey
          ? { pendingElicitationCountByTaskKey: nextPendingElicitationCountByTaskKey }
          : {}),
      };
    }),

  handleElicitationResolved: (elicitationId, at = Date.now()) =>
    set((state) => {
      const nextResolved: Record<string, number> = { ...state.resolvedElicitationIds, [elicitationId]: at };
      const keys = Object.keys(nextResolved);
      if (keys.length > 100) {
        const cutoff = at - 10 * 60_000;
        for (const key of keys) {
          if (key !== elicitationId && nextResolved[key]! < cutoff) {
            delete nextResolved[key];
          }
        }
      }
      const nextSeen = { ...state.elicitationSeenAtById };
      delete nextSeen[elicitationId];
      const nextPendingElicitations = state.pendingElicitations.filter(
        (e) => e.elicitationId !== elicitationId,
      );
      const nextPendingElicitationCountByTaskKey = derivePendingElicitationCountByTaskKey(
        nextPendingElicitations,
        state.pendingElicitationCountByTaskKey,
      );
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        resolvedElicitationIds: nextResolved,
        elicitationSeenAtById: nextSeen,
        pendingElicitations: nextPendingElicitations,
        ...(nextPendingElicitationCountByTaskKey !== state.pendingElicitationCountByTaskKey
          ? { pendingElicitationCountByTaskKey: nextPendingElicitationCountByTaskKey }
          : {}),
      };
    }),

  resetAll: () => {
    if (settledExpiryTimer) {
      clearTimeout(settledExpiryTimer);
      settledExpiryTimer = null;
    }
    set({
      wsConnected: false,
      lastEventAt: 0,
      lastGlobalSnapshotAt: 0,
      lastProjectSnapshotAt: {},
      activeRuns: {},
      activeRunStatusByTaskKey: {},
      pendingElicitationCountByTaskKey: {},
      runStartedAtById: {},
      runEndedAtById: {},
      elicitationSeenAtById: {},
      runPhaseByRun: {},
      deltasByRun: {},
      tracesByRun: {},
      stepCountByRun: {},
      seenStepKeysByRun: {},
      recentCompletedTraceRunIds: [],
      pendingElicitations: [],
      resolvedElicitationIds: {},
      phasesByTask: {},
      endedRunsByTask: {},
      endedPhasesByTask: {},
      settledRunsByTask: {},
    });
  },
}));
