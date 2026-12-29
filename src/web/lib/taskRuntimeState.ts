import type { LiveRunInfo, TaskDetailResponse } from "../api.ts";
import type { EndedPhaseInfo, EndedRunInfo, PipelinePhaseInfo } from "../stores/streamStore.ts";

export interface ResolveTaskRuntimeInput {
  projectId: string | null;
  taskId: string | null;
  taskData: TaskDetailResponse | undefined;
  dataUpdatedAt: number;
  activeRuns: Record<string, LiveRunInfo>;
  streamPipelinePhase: PipelinePhaseInfo | null;
  endedRuns: readonly EndedRunInfo[];
  endedPhases: readonly EndedPhaseInfo[];
}

export interface ResolvedTaskRuntimeState {
  liveRun: LiveRunInfo | null;
  liveOracleRun: LiveRunInfo | null;
  pipelinePhase: PipelinePhaseInfo | null;
  visiblePipelinePhase: PipelinePhaseInfo | null;
  detailRunning: boolean;
  detailRunningStale: boolean;
  isTaskBusy: boolean;
}

/**
 * Reconciles real-time WebSocket stream state (`activeRuns`, `phasesByTask`, `endedRuns`,
 * `endedPhases`) with cached HTTP `TaskDetailResponse` snapshots so that:
 * 1. An active background `pipelinePhase` (e.g. manual `/check`) survives page reloads via HTTP
 *    hydration and disappears immediately when WebSocket delivers `phase: null`.
 * 2. A stale cached `detail.isRunning === true` from a run or phase that WebSocket already
 *    reported ended never leaks back into busy UI state during the refetch window.
 */
export function resolveTaskRuntimeState(input: ResolveTaskRuntimeInput): ResolvedTaskRuntimeState {
  const {
    projectId,
    taskId,
    taskData,
    dataUpdatedAt,
    activeRuns,
    streamPipelinePhase,
    endedRuns,
    endedPhases,
  } = input;

  if (!taskId) {
    return {
      liveRun: null,
      liveOracleRun: null,
      pipelinePhase: null,
      visiblePipelinePhase: null,
      detailRunning: false,
      detailRunningStale: false,
      isTaskBusy: false,
    };
  }

  const streamRun =
    Object.values(activeRuns).find(
      (r) =>
        r.taskId === taskId &&
        r.status === "running" &&
        r.action !== "ask" &&
        (!r.projectId || !projectId || r.projectId === projectId),
    ) ?? null;

  const streamOracleRun =
    Object.values(activeRuns).find(
      (r) =>
        r.taskId === taskId &&
        r.status === "running" &&
        r.action === "ask" &&
        (!r.projectId || !projectId || r.projectId === projectId),
    ) ?? null;

  const detailActiveRun = taskData?.activeRun ?? null;
  const isDetailActiveRunEnded = Boolean(
    detailActiveRun && endedRuns.some((e) => e.runId === detailActiveRun.id),
  );
  const detailRun =
    detailActiveRun?.status === "running" &&
    detailActiveRun.action !== "ask" &&
    !isDetailActiveRunEnded
      ? detailActiveRun
      : null;

  const detailOracleActiveRun = taskData?.activeOracleRun ?? null;
  const detailOracleRun =
    detailOracleActiveRun?.status === "running" &&
    detailOracleActiveRun.action === "ask" &&
    !endedRuns.some((e) => e.runId === detailOracleActiveRun.id)
      ? detailOracleActiveRun
      : null;

  const liveRun = streamRun ?? detailRun;
  const liveOracleRun = streamOracleRun ?? detailOracleRun;

  const detailPhase = taskData?.pipelinePhase ?? null;
  const isDetailPhaseEnded = Boolean(
    detailPhase &&
      (endedPhases.some((e) => e.sourceRunId === detailPhase.sourceRunId) ||
        endedRuns.some((e) => e.runId === detailPhase.sourceRunId)),
  );
  const pipelinePhase = streamPipelinePhase ?? (!isDetailPhaseEnded ? detailPhase : null);
  const visiblePipelinePhase = liveRun ? null : pipelinePhase;

  const hasUnconfirmedLeadRunEnd = endedRuns.some(
    (e) =>
      e.action !== "ask" &&
      e.action !== "summarize" &&
      (detailActiveRun?.id === e.runId ||
        dataUpdatedAt < e.at ||
        (dataUpdatedAt === e.at && !detailActiveRun)),
  );
  const hasUnconfirmedPhaseEnd = endedPhases.some(
    (e) =>
      detailPhase?.sourceRunId === e.sourceRunId ||
      dataUpdatedAt < e.at ||
      (dataUpdatedAt === e.at && !detailPhase),
  );

  const detailRunningStale = Boolean(
    taskData?.detail.isRunning &&
      (isDetailActiveRunEnded ||
        hasUnconfirmedLeadRunEnd ||
        isDetailPhaseEnded ||
        hasUnconfirmedPhaseEnd),
  );
  const detailRunning = Boolean(taskData?.detail.isRunning && !detailRunningStale);
  const isTaskBusy = Boolean(liveRun || pipelinePhase || detailRunning);

  return {
    liveRun,
    liveOracleRun,
    pipelinePhase,
    visiblePipelinePhase,
    detailRunning,
    detailRunningStale,
    isTaskBusy,
  };
}
