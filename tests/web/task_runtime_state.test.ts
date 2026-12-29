import { describe, expect, test } from "bun:test";
import type { LiveRunInfo, TaskDetailResponse } from "../../src/web/api.ts";
import { resolveTaskRuntimeState } from "../../src/web/lib/taskRuntimeState.ts";
import { pipelinePhaseKey, useStreamStore } from "../../src/web/stores/streamStore.ts";

function makeLiveRun(overrides: Partial<LiveRunInfo> = {}): LiveRunInfo {
  return {
    id: "run-1",
    taskId: "task-1",
    projectId: "proj-1",
    root: "/tmp/repo",
    action: "turn",
    harness: "codex",
    model: "gpt-6.2-sol",
    status: "running",
    startedAt: 1_000,
    endedAt: null,
    exitCode: null,
    durationMs: 0,
    waitingElicitationCount: 0,
    ...overrides,
  };
}

function makeTaskData(overrides: {
  isRunning?: boolean;
  activeRun?: LiveRunInfo | null;
  activeOracleRun?: LiveRunInfo | null;
  pipelinePhase?: TaskDetailResponse["pipelinePhase"];
} = {}): TaskDetailResponse {
  return {
    detail: {
      isRunning: overrides.isRunning ?? false,
      derivedStatus: overrides.isRunning ? "running" : "idle",
      waitingElicitationCount: 0,
      diffStats: { additions: 0, deletions: 0, filesChanged: 0 },
      currentCodeTreeHash: null,
      behindCommits: 0,
      currentBaseBranchHead: null,
      checksStale: false,
      reviewStale: false,
      checksBaseDrifted: false,
      reviewBaseDrifted: false,
      planMarkdown: null,
      state: {
        id: "task-1",
        title: "Test task",
        status: "open",
        mode: "auto",
        tier: "standard",
        revision: 1,
        createdAt: 1_000,
        updatedAt: 1_000,
        messages: [],
        runs: [],
        queuedTurns: [],
        providerSessions: {},
        latestChecks: null,
        latestReview: null,
        delivery: null,
        attentionReason: null,
        worktree: {
          enabled: true,
          branch: "task/1",
          baseBranch: "main",
          baseHead: null,
          path: "/tmp/wt",
          branchMode: "spawn",
        },
      },
    } as unknown as TaskDetailResponse["detail"],
    activeRun: overrides.activeRun ?? null,
    ...(overrides.activeOracleRun !== undefined ? { activeOracleRun: overrides.activeOracleRun } : {}),
    ...(overrides.pipelinePhase !== undefined ? { pipelinePhase: overrides.pipelinePhase } : {}),
    preview: { taskId: "task-1", state: "idle" },
  };
}

describe("resolveTaskRuntimeState & streamStore phase reconciliation", () => {
  test("suppresses stale cached detail.isRunning immediately after run.ended (with activeRun)", () => {
    const run = makeLiveRun({ id: "run-stale-1" });
    const taskData = makeTaskData({ isRunning: true, activeRun: run });

    const resolved = resolveTaskRuntimeState({
      projectId: "proj-1",
      taskId: "task-1",
      taskData,
      dataUpdatedAt: 2_000,
      activeRuns: {},
      streamPipelinePhase: null,
      endedRuns: [{ runId: "run-stale-1", at: 2_500, action: "turn" }],
      endedPhases: [],
    });

    expect(resolved.liveRun).toBeNull();
    expect(resolved.pipelinePhase).toBeNull();
    expect(resolved.visiblePipelinePhase).toBeNull();
    expect(resolved.detailRunningStale).toBe(true);
    expect(resolved.detailRunning).toBe(false);
    expect(resolved.isTaskBusy).toBe(false);
  });

  test("suppresses stale cached detail.isRunning when applyAuthoritativeTaskDetail left activeRun=null", () => {
    const taskData = makeTaskData({ isRunning: true, activeRun: null });

    const resolved = resolveTaskRuntimeState({
      projectId: "proj-1",
      taskId: "task-1",
      taskData,
      dataUpdatedAt: 1_500,
      activeRuns: {},
      streamPipelinePhase: null,
      endedRuns: [{ runId: "run-auth-1", at: 3_000, action: "turn" }],
      endedPhases: [],
    });

    expect(resolved.liveRun).toBeNull();
    expect(resolved.visiblePipelinePhase).toBeNull();
    expect(resolved.detailRunningStale).toBe(true);
    expect(resolved.detailRunning).toBe(false);
    expect(resolved.isTaskBusy).toBe(false);
  });

  test("does not suppress lead detailRunning when an independent /ask oracle run ends", () => {
    const taskData = makeTaskData({ isRunning: true, activeRun: null });

    const resolved = resolveTaskRuntimeState({
      projectId: "proj-1",
      taskId: "task-1",
      taskData,
      dataUpdatedAt: 1_500,
      activeRuns: {},
      streamPipelinePhase: null,
      endedRuns: [{ runId: "run-ask-1", at: 3_000, action: "ask" }],
      endedPhases: [],
    });

    expect(resolved.detailRunningStale).toBe(false);
    expect(resolved.detailRunning).toBe(true);
    expect(resolved.isTaskBusy).toBe(true);
    // Still no phantom visiblePipelinePhase in MessageFeed when there is no explicit pipelinePhase.
    expect(resolved.visiblePipelinePhase).toBeNull();
  });

  test("hydrates pipelinePhase from HTTP after page reload and clears immediately on WS phase: null", () => {
    const store = useStreamStore.getState();
    store.clearPipelinePhases();
    const taskId = "task-hydrate-1";
    const key = pipelinePhaseKey("proj-1", taskId);
    const httpPhase = {
      sourceRunId: "chk-reload-1",
      phase: "checks" as const,
      startedAt: 4_000,
      checkName: "SlowCheck",
    };
    const taskData = makeTaskData({ isRunning: true, activeRun: null, pipelinePhase: httpPhase });

    // Before any WS phase event arrives (fresh page reload), HTTP pipelinePhase hydrates cleanly.
    const duringReload = resolveTaskRuntimeState({
      projectId: "proj-1",
      taskId,
      taskData,
      dataUpdatedAt: 4_100,
      activeRuns: {},
      streamPipelinePhase: useStreamStore.getState().phasesByTask[key] ?? null,
      endedRuns: [],
      endedPhases: useStreamStore.getState().endedPhasesByTask[key] ?? [],
    });
    expect(duringReload.pipelinePhase).toEqual(httpPhase);
    expect(duringReload.visiblePipelinePhase).toEqual(httpPhase);
    expect(duringReload.isTaskBusy).toBe(true);

    // WS delivers phase: null even though phasesByTask had no WS entry for chk-reload-1.
    store.handlePipelinePhase({
      projectId: "proj-1",
      taskId,
      sourceRunId: "chk-reload-1",
      phase: null,
      at: 5_000,
    });

    const afterClear = resolveTaskRuntimeState({
      projectId: "proj-1",
      taskId,
      taskData,
      dataUpdatedAt: 4_100,
      activeRuns: {},
      streamPipelinePhase: useStreamStore.getState().phasesByTask[key] ?? null,
      endedRuns: [],
      endedPhases: useStreamStore.getState().endedPhasesByTask[key] ?? [],
    });
    expect(afterClear.pipelinePhase).toBeNull();
    expect(afterClear.visiblePipelinePhase).toBeNull();
    expect(afterClear.detailRunningStale).toBe(true);
    expect(afterClear.detailRunning).toBe(false);
    expect(afterClear.isTaskBusy).toBe(false);

    store.clearEndedPhases(key, ["chk-reload-1"]);
    expect(useStreamStore.getState().endedPhasesByTask[key]).toBeUndefined();
  });

  test("keeps mutation guard busy on exclusive non-phase ops while emitting no visiblePipelinePhase", () => {
    const taskData = makeTaskData({ isRunning: true, activeRun: null, pipelinePhase: null });

    const resolved = resolveTaskRuntimeState({
      projectId: "proj-1",
      taskId: "task-1",
      taskData,
      dataUpdatedAt: 6_000,
      activeRuns: {},
      streamPipelinePhase: null,
      endedRuns: [],
      endedPhases: [],
    });

    expect(resolved.liveRun).toBeNull();
    expect(resolved.pipelinePhase).toBeNull();
    expect(resolved.visiblePipelinePhase).toBeNull();
    expect(resolved.detailRunning).toBe(true);
    expect(resolved.isTaskBusy).toBe(true);
  });
});
