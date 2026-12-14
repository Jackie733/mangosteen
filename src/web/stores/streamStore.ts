import { create } from "zustand";
import { isBriefPreToolCommentary } from "../../core/reply_segments.ts";
import type { PendingElicitationItem, RunTraceEvent } from "../../core/types.ts";
import type { LiveRunInfo } from "../api.ts";

export interface LiveDeltaState {
  thinking: string;
  text: string;
  /** Unflushed streaming text since the latest tool.start or assistant.message trace event. */
  segmentText?: string;
  /** Substantial pre-tool delta segments retained when a driver omits assistant.message events. */
  retainedSegments?: string[];
  needsTextBreak?: boolean;
  updatedAt: number;
}

export type PipelinePhaseName = "wip" | "checks" | "heal_prepare";

export interface PipelinePhaseInfo {
  sourceRunId: string;
  phase: PipelinePhaseName;
  startedAt: number;
  checkName?: string;
}

export interface EndedRunInfo {
  runId: string;
  at: number;
}

export function pipelinePhaseKey(projectId: string | null | undefined, taskId: string): string {
  return `${projectId ?? "__local__"}::${taskId}`;
}

interface StreamStoreState {
  wsConnected: boolean;
  lastEventAt: number;
  activeRuns: Record<string, LiveRunInfo>;
  deltasByRun: Record<string, LiveDeltaState>;
  tracesByRun: Record<string, RunTraceEvent[]>;
  pendingElicitations: PendingElicitationItem[];
  resolvedElicitationIds: Record<string, number>;
  phasesByTask: Record<string, PipelinePhaseInfo>;
  endedRunsByTask: Record<string, EndedRunInfo[]>;

  setWsConnected: (connected: boolean) => void;
  syncSnapshot: (input: {
    runs?: LiveRunInfo[];
    elicitations?: PendingElicitationItem[];
    snapshotAt?: number;
  }) => void;
  handleRunStarted: (run: LiveRunInfo, at: number) => void;
  handleRunEnded: (runId: string, at: number, meta?: { projectId?: string | null; taskId?: string }) => void;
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
  handleRunDelta: (runId: string, kind: "thinking" | "text", text: string, at: number) => void;
  handleRunTrace: (runId: string, event: RunTraceEvent, at: number) => void;
  mergeRunTraces: (runId: string, events: RunTraceEvent[]) => void;
  handleElicitationPending: (item: PendingElicitationItem, at: number) => void;
  handleElicitationResolved: (elicitationId: string, at?: number) => void;
}

export const useStreamStore = create<StreamStoreState>((set) => ({
  wsConnected: false,
  lastEventAt: 0,
  activeRuns: {},
  deltasByRun: {},
  tracesByRun: {},
  pendingElicitations: [],
  resolvedElicitationIds: {},
  phasesByTask: {},
  endedRunsByTask: {},

  setWsConnected: (wsConnected) => set({ wsConnected }),

  syncSnapshot: ({ runs, elicitations, snapshotAt = Date.now() }) =>
    set((state) => {
      // Timestamp guard: never let an older HTTP snapshot overwrite newer WS events.
      if (snapshotAt < state.lastEventAt) return state;
      const nextRuns = runs
        ? Object.fromEntries(runs.filter((r) => r.status === "running").map((r) => [r.id, r]))
        : state.activeRuns;
      return {
        activeRuns: nextRuns,
        ...(elicitations
          ? {
              pendingElicitations: elicitations.filter((e) => !(e.elicitationId in state.resolvedElicitationIds)),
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
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        activeRuns: { ...state.activeRuns, [run.id]: run },
        deltasByRun: {
          ...state.deltasByRun,
          [run.id]: { thinking: "", text: "", segmentText: "", retainedSegments: [], updatedAt: at },
        },
        tracesByRun: { ...state.tracesByRun, [run.id]: [] },
        endedRunsByTask: nextEnded,
      };
    }),

  handleRunEnded: (runId, at, meta) =>
    set((state) => {
      const nextRuns = { ...state.activeRuns };
      delete nextRuns[runId];
      const nextDeltas = { ...state.deltasByRun };
      delete nextDeltas[runId];
      let nextEnded = state.endedRunsByTask;
      if (meta?.taskId) {
        const key = pipelinePhaseKey(meta.projectId ?? null, meta.taskId);
        const prev = state.endedRunsByTask[key] ?? [];
        if (!prev.some((e) => e.runId === runId)) {
          nextEnded = { ...state.endedRunsByTask, [key]: [...prev.slice(-7), { runId, at }] };
        }
      }
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        activeRuns: nextRuns,
        deltasByRun: nextDeltas,
        pendingElicitations: state.pendingElicitations.filter((e) => e.runId !== runId),
        endedRunsByTask: nextEnded,
      };
    }),

  handlePipelinePhase: ({ projectId, taskId, sourceRunId, phase, startedAt, checkName, at }) =>
    set((state) => {
      const key = pipelinePhaseKey(projectId, taskId);
      if (phase === null) {
        const prev = state.phasesByTask[key];
        if (!prev || prev.sourceRunId !== sourceRunId) return state;
        const next = { ...state.phasesByTask };
        delete next[key];
        return { lastEventAt: Math.max(state.lastEventAt, at), phasesByTask: next };
      }
      const prev = state.phasesByTask[key];
      const resolvedStartedAt =
        prev && prev.sourceRunId === sourceRunId && prev.phase === phase
          ? prev.startedAt
          : typeof startedAt === "number"
            ? startedAt
            : at;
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
      };
    }),

  clearPipelinePhases: () => set({ phasesByTask: {} }),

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

  handleRunDelta: (runId, kind, text, at) =>
    set((state) => {
      const prev = state.deltasByRun[runId] ?? {
        thinking: "",
        text: "",
        segmentText: "",
        retainedSegments: [],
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
        ...(needsTextBreak ? { needsTextBreak: true } : {}),
        updatedAt: at,
      };
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        deltasByRun: { ...state.deltasByRun, [runId]: next },
      };
    }),

  handleRunTrace: (runId, event, at) =>
    set((state) => {
      const prev = state.tracesByRun[runId] ?? [];
      if (prev.length > 0 && prev[prev.length - 1]!.seq >= event.seq) {
        return state;
      }
      const prevDelta = state.deltasByRun[runId];
      const isBoundary = event.type === "tool.start" || event.type === "assistant.message";
      let nextDelta: LiveDeltaState | undefined;
      if (isBoundary && prevDelta) {
        const shouldMarkBreak = prevDelta.text.trim().length > 0 && !prevDelta.needsTextBreak;
        const segTrimmed = (prevDelta.segmentText ?? "").trim();
        let nextRetained = prevDelta.retainedSegments ?? [];
        if (
          event.type === "tool.start" &&
          segTrimmed &&
          !isBriefPreToolCommentary(segTrimmed, event.toolName)
        ) {
          nextRetained = [...nextRetained, segTrimmed];
        }
        nextDelta = {
          ...prevDelta,
          segmentText: "",
          ...(nextRetained.length > 0 ? { retainedSegments: nextRetained } : {}),
          ...(shouldMarkBreak ? { needsTextBreak: true } : {}),
        };
      }
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        tracesByRun: { ...state.tracesByRun, [runId]: [...prev.slice(-400), event] },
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
      const merged = Array.from(bySeq.values())
        .sort((a, b) => a.seq - b.seq)
        .slice(-400);
      return {
        tracesByRun: { ...state.tracesByRun, [runId]: merged },
      };
    }),

  handleElicitationPending: (item, at) =>
    set((state) => {
      const nextResolved = { ...state.resolvedElicitationIds };
      delete nextResolved[item.elicitationId];
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        resolvedElicitationIds: nextResolved,
        pendingElicitations: [
          ...state.pendingElicitations.filter((e) => e.elicitationId !== item.elicitationId),
          item,
        ],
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
      return {
        lastEventAt: Math.max(state.lastEventAt, at),
        resolvedElicitationIds: nextResolved,
        pendingElicitations: state.pendingElicitations.filter((e) => e.elicitationId !== elicitationId),
      };
    }),
}));
