import { beforeEach, describe, expect, test } from "bun:test";
import type { PendingElicitationItem, TaskSummary } from "../../src/core/types.ts";
import type { LiveRunInfo } from "../../src/web/api.ts";
import {
  resolveTaskRowSubtitle,
  resolveTaskRowTooltip,
} from "../../src/web/components/mangosteen/navigation/taskRowModel.ts";
import { streamTaskKey, useStreamStore } from "../../src/web/stores/streamStore.ts";
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  useUiStore,
} from "../../src/web/stores/uiStore.ts";

function resetStreamStore() {
  useStreamStore.setState({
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
    settledRunsByTask: {},
  });
}

function makeRun(overrides: Partial<LiveRunInfo> = {}): LiveRunInfo {
  return {
    id: "run-1",
    root: "/tmp/repo",
    projectId: "proj-a",
    taskId: "task-1",
    action: "turn",
    harness: "codex",
    model: "gpt-5.4",
    status: "running",
    startedAt: 1_000,
    endedAt: null,
    exitCode: null,
    durationMs: 0,
    waitingElicitationCount: 0,
    ...overrides,
  };
}

function makeElicitation(overrides: Partial<PendingElicitationItem> = {}): PendingElicitationItem {
  return {
    elicitationId: "el-1",
    runId: "run-1",
    root: "/tmp/repo",
    projectId: "proj-a",
    taskId: "task-1",
    action: "turn",
    harness: "codex",
    mode: "form",
    message: "请选择方案",
    fields: [],
    requestedAt: 1_500,
    ...overrides,
  };
}

function makeTaskSummary(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "task-1",
    title: "测试任务",
    status: "open",
    mode: "auto",
    tier: "standard",
    branch: "task/demo",
    baseBranch: "main",
    branchMode: "spawn",
    worktreePath: "/tmp/wt",
    hasPlan: false,
    messageCount: 2,
    queuedCount: 0,
    checksAllPassed: null,
    reviewVerdict: null,
    hasDelivery: false,
    pr: null,
    attentionReason: null,
    diffStats: { additions: 0, deletions: 0, filesChanged: 0 },
    createdAt: 1_000,
    updatedAt: 2_000,
    derivedStatus: "idle",
    isRunning: false,
    waitingElicitationCount: 0,
    ...overrides,
  };
}

describe("streamStore task-key derived map isolation", () => {
  beforeEach(() => {
    resetStreamStore();
  });

  test("50 rapid handleRunDelta and handleRunTrace dispatches preserve strict Object.is identity for task-key maps", () => {
    const store = useStreamStore.getState();
    const run = makeRun({ id: "run-stream-1", projectId: "proj-a", taskId: "task-1" });
    const key = streamTaskKey("proj-a", "task-1");

    store.handleRunStarted(run, 1_000);
    store.handleElicitationPending(makeElicitation({ elicitationId: "el-1", runId: run.id }), 1_010);

    const statusRefBefore = useStreamStore.getState().activeRunStatusByTaskKey;
    const elicitRefBefore = useStreamStore.getState().pendingElicitationCountByTaskKey;

    expect(statusRefBefore[key]).toBe("running");
    expect(elicitRefBefore[key]).toBe(1);

    let statusRefChanges = 0;
    let elicitRefChanges = 0;
    const unsub = useStreamStore.subscribe((next, prev) => {
      if (!Object.is(next.activeRunStatusByTaskKey, prev.activeRunStatusByTaskKey)) {
        statusRefChanges += 1;
      }
      if (!Object.is(next.pendingElicitationCountByTaskKey, prev.pendingElicitationCountByTaskKey)) {
        elicitRefChanges += 1;
      }
    });

    try {
      for (let i = 1; i <= 50; i += 1) {
        useStreamStore.getState().handleRunDelta(run.id, i % 5 === 0 ? "thinking" : "text", `chunk-${i} `, 1_000 + i * 10);
        useStreamStore.getState().handleRunTrace(
          run.id,
          {
            seq: i,
            ts: 1_000 + i * 10 + 1,
            type: i % 2 === 0 ? "tool.end" : "tool.start",
            turnIndex: 1,
            callId: `call-${Math.ceil(i / 2)}`,
            toolName: "read_file",
            category: "read",
            summary: `读取文件 #${i}`,
          },
          1_000 + i * 10 + 1,
        );
      }
    } finally {
      unsub();
    }

    const after = useStreamStore.getState();
    expect(Object.is(after.activeRunStatusByTaskKey, statusRefBefore)).toBe(true);
    expect(Object.is(after.pendingElicitationCountByTaskKey, elicitRefBefore)).toBe(true);
    expect(statusRefChanges).toBe(0);
    expect(elicitRefChanges).toBe(0);
    // Underlying delta/trace state still updated accurately.
    expect(after.deltasByRun[run.id]?.text).toContain("chunk-49");
    expect(after.tracesByRun[run.id]?.length).toBe(50);
  });

  test("runStarted, runEnded, elicitation pending/resolved, and syncSnapshot accurately maintain derived task-key maps", () => {
    const keyA = streamTaskKey("proj-a", "task-1");
    const keyB = streamTaskKey("proj-b", "task-2");
    const keyLocal = streamTaskKey(null, "task-local");

    useStreamStore.getState().handleRunStarted(makeRun({ id: "r1", projectId: "proj-a", taskId: "task-1" }), 2_000);
    useStreamStore.getState().handleRunStarted(makeRun({ id: "r2", projectId: undefined, taskId: "task-local" }), 2_010);

    expect(useStreamStore.getState().activeRunStatusByTaskKey).toEqual({
      [keyA]: "running",
      [keyLocal]: "running",
    });

    // Two pending elicitations on task-1 and one on task-2
    useStreamStore.getState().handleElicitationPending(
      makeElicitation({ elicitationId: "e1", runId: "r1", projectId: "proj-a", taskId: "task-1" }),
      2_020,
    );
    useStreamStore.getState().handleElicitationPending(
      makeElicitation({ elicitationId: "e2", runId: "r1", projectId: "proj-a", taskId: "task-1" }),
      2_030,
    );
    useStreamStore.getState().handleElicitationPending(
      makeElicitation({ elicitationId: "e3", runId: "r3", projectId: "proj-b", taskId: "task-2" }),
      2_040,
    );

    expect(useStreamStore.getState().pendingElicitationCountByTaskKey).toEqual({
      [keyA]: 2,
      [keyB]: 1,
    });

    // Resolving one elicitation decrements count accurately
    useStreamStore.getState().handleElicitationResolved("e1", 2_050);
    expect(useStreamStore.getState().pendingElicitationCountByTaskKey).toEqual({
      [keyA]: 1,
      [keyB]: 1,
    });

    // Ending r1 removes both its running status and its remaining pending elicitation (e2)
    useStreamStore.getState().handleRunEnded("r1", 2_060, { projectId: "proj-a", taskId: "task-1", status: "succeeded" });
    expect(useStreamStore.getState().activeRunStatusByTaskKey).toEqual({
      [keyLocal]: "running",
    });
    expect(useStreamStore.getState().pendingElicitationCountByTaskKey).toEqual({
      [keyB]: 1,
    });

    // syncSnapshot with identical running/elicitation keys preserves object references
    const snapRunRef = useStreamStore.getState().activeRunStatusByTaskKey;
    const snapElRef = useStreamStore.getState().pendingElicitationCountByTaskKey;
    useStreamStore.getState().syncSnapshot({
      runs: [makeRun({ id: "r2", projectId: undefined, taskId: "task-local" })],
      elicitations: [makeElicitation({ elicitationId: "e3", runId: "r3", projectId: "proj-b", taskId: "task-2" })],
      snapshotAt: 3_000,
    });
    expect(Object.is(useStreamStore.getState().activeRunStatusByTaskKey, snapRunRef)).toBe(true);
    expect(Object.is(useStreamStore.getState().pendingElicitationCountByTaskKey, snapElRef)).toBe(true);

    // syncSnapshot replacing with a different task updates both derived maps
    useStreamStore.getState().syncSnapshot({
      runs: [makeRun({ id: "r4", projectId: "proj-b", taskId: "task-2" })],
      elicitations: [],
      snapshotAt: 4_000,
    });
    expect(useStreamStore.getState().activeRunStatusByTaskKey).toEqual({
      [keyB]: "running",
    });
    expect(useStreamStore.getState().pendingElicitationCountByTaskKey).toEqual({});
  });
});

describe("TaskRow summary/tooltip model & uiStore sidebarWidth", () => {
  test("enforces strict status summary priority: 等待确认 > 运行中 > 失败/阻断 > 待交付 (+add -del) > 分支/预览", () => {
    const waitingAndRunning = resolveTaskRowSubtitle({
      task: makeTaskSummary({
        derivedStatus: "checks_failed",
        isRunning: true,
        diffStats: { additions: 12, deletions: 3, filesChanged: 2 },
      }),
      isGeneral: false,
      liveRunning: true,
      liveElicitationCount: 2,
    });
    expect(waitingAndRunning.priority).toBe("needs");
    expect(waitingAndRunning.label).toBe("等待确认 · 2项");

    const runningOverFailed = resolveTaskRowSubtitle({
      task: makeTaskSummary({ derivedStatus: "checks_failed", attentionReason: "err" }),
      isGeneral: false,
      liveRunning: true,
      liveElicitationCount: 0,
    });
    expect(runningOverFailed.priority).toBe("running");
    expect(runningOverFailed.label).toBe("运行中");

    const failedOverReady = resolveTaskRowSubtitle({
      task: makeTaskSummary({
        derivedStatus: "checks_failed",
        diffStats: { additions: 20, deletions: 4, filesChanged: 1 },
      }),
      isGeneral: false,
      liveRunning: false,
      liveElicitationCount: 0,
    });
    expect(failedOverReady.priority).toBe("failed");
    expect(failedOverReady.label).toBe("检查失败");

    const readyWithDiff = resolveTaskRowSubtitle({
      task: makeTaskSummary({
        derivedStatus: "ready_to_deliver",
        diffStats: { additions: 42, deletions: 8, filesChanged: 3 },
      }),
      isGeneral: false,
      liveRunning: false,
      liveElicitationCount: 0,
    });
    expect(readyWithDiff.priority).toBe("ready");
    expect(readyWithDiff.label).toBe("待交付");
    expect(readyWithDiff.diffAdditions).toBe(42);
    expect(readyWithDiff.diffDeletions).toBe(8);

    const idleBranchPreview = resolveTaskRowSubtitle({
      task: makeTaskSummary({ derivedStatus: "idle", branch: "task/ws-resume" }),
      isGeneral: false,
      liveRunning: false,
      liveElicitationCount: 0,
    });
    expect(idleBranchPreview.priority).toBe("preview");
    expect(idleBranchPreview.label).toBe("task/ws-resume");
  });

  test("composes rich native tooltip for single-line TaskRow on hover", () => {
    const readyTooltip = resolveTaskRowTooltip({
      task: makeTaskSummary({
        title: "优化桌面侧边栏",
        pinned: true,
        derivedStatus: "ready_to_deliver",
        diffStats: { additions: 42, deletions: 8, filesChanged: 3 },
        branch: "task/sidebar-v2",
        baseBranch: "main",
        updatedAt: Date.now() - 180_000,
      }),
      isGeneral: false,
      liveRunning: false,
      liveElicitationCount: 0,
    });
    expect(readyTooltip).toContain("优化桌面侧边栏");
    expect(readyTooltip).toContain("已置顶");
    expect(readyTooltip).toContain("待交付 +42 -8");
    expect(readyTooltip).toContain("task/sidebar-v2 → main");
    expect(readyTooltip).toContain("3m");

    const waitingTooltip = resolveTaskRowTooltip({
      task: makeTaskSummary({
        title: "审批测试",
        derivedStatus: "running",
        branchMode: "attach",
        branch: "feat/pay",
        updatedAt: Date.now(),
      }),
      isGeneral: false,
      liveRunning: true,
      liveElicitationCount: 1,
    });
    expect(waitingTooltip).toContain("等待确认 · 1项");
    expect(waitingTooltip).toContain("续写 feat/pay");
    expect(waitingTooltip).toContain("刚刚");

    const prTooltip = resolveTaskRowTooltip({
      task: makeTaskSummary({
        title: "PR 链接任务",
        derivedStatus: "idle",
        branch: "task/pr-88",
        baseBranch: "main",
        pr: {
          provider: "github",
          number: 88,
          url: "https://github.com/acme/demo/pull/88",
          state: "open",
        },
        updatedAt: Date.now(),
      }),
      isGeneral: false,
      liveRunning: false,
      liveElicitationCount: 0,
    });
    expect(prTooltip).toContain("PR #88（开放中）");
    expect(prTooltip).not.toContain("PR #88 · 开放中 · PR #88");
  });

  test("uiStore sidebarWidth defaults to 268, clamps 220..420, and resetSidebarWidth restores 268", () => {
    useUiStore.getState().resetSidebarWidth();
    expect(useUiStore.getState().sidebarWidth).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(SIDEBAR_DEFAULT_WIDTH).toBe(268);

    useUiStore.getState().setSidebarWidth(100);
    expect(useUiStore.getState().sidebarWidth).toBe(SIDEBAR_MIN_WIDTH);

    useUiStore.getState().setSidebarWidth(999);
    expect(useUiStore.getState().sidebarWidth).toBe(SIDEBAR_MAX_WIDTH);

    useUiStore.getState().setSidebarWidth(320);
    expect(useUiStore.getState().sidebarWidth).toBe(320);

    useUiStore.getState().resetSidebarWidth();
    expect(useUiStore.getState().sidebarWidth).toBe(268);
  });
});
