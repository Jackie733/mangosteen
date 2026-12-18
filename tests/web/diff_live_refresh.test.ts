import { describe, expect, test } from "bun:test";
import type { RunToolCategory, RunTraceEvent, TaskDiffStats, TaskSummary } from "../../src/core/types.ts";
import type { TaskDetailResponse } from "../../src/web/api.ts";
import {
  createThrottledScheduler,
  invalidateProjectTasks,
  qk,
  queryClient,
  syncTaskDiffStatsCache,
  traceEventMayHaveChangedCode,
} from "../../src/web/queries.ts";

function toolEvent(type: "tool.start" | "tool.end", category: RunToolCategory): RunTraceEvent {
  return {
    seq: 1,
    ts: 1000,
    type,
    turnIndex: 1,
    callId: "c1",
    toolName: "tool",
    category,
    summary: "工具调用",
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("traceEventMayHaveChangedCode", () => {
  test("mutating-capable tool.end categories trigger a Diff refresh", () => {
    const categories: RunToolCategory[] = ["write", "bash", "mcp", "mgs_cli", "subagent", "other"];
    for (const category of categories) {
      expect(traceEventMayHaveChangedCode(toolEvent("tool.end", category))).toBe(true);
    }
  });

  test("read-only tool.end categories do not trigger a Diff refresh", () => {
    const categories: RunToolCategory[] = ["read", "search", "web"];
    for (const category of categories) {
      expect(traceEventMayHaveChangedCode(toolEvent("tool.end", category))).toBe(false);
    }
  });

  test("tool.start and non-tool events never trigger a Diff refresh", () => {
    expect(traceEventMayHaveChangedCode(toolEvent("tool.start", "write"))).toBe(false);
    expect(
      traceEventMayHaveChangedCode({ seq: 1, ts: 1000, type: "thinking", turnIndex: 1, text: "思考中" }),
    ).toBe(false);
    expect(
      traceEventMayHaveChangedCode({ seq: 1, ts: 1000, type: "assistant.message", turnIndex: 1, text: "你好" }),
    ).toBe(false);
  });
});

describe("syncTaskDiffStatsCache", () => {
  const taskId = "task-sync01";
  const staleStats: TaskDiffStats = { additions: 1, deletions: 1, filesChanged: 1 };
  const freshStats: TaskDiffStats = { additions: 5, deletions: 1, filesChanged: 1 };

  function seedCaches() {
    queryClient.setQueryData<TaskDetailResponse>(qk.task("proj-a", taskId), {
      detail: { diffStats: { ...staleStats } },
    } as unknown as TaskDetailResponse);
    queryClient.setQueryData<TaskDetailResponse>(qk.task("proj-b", taskId), {
      detail: { diffStats: { ...staleStats } },
    } as unknown as TaskDetailResponse);
    queryClient.setQueryData<{ items: TaskSummary[] }>(qk.tasks("proj-a", "open", ""), {
      items: [
        { id: taskId, diffStats: { ...staleStats } },
        { id: "task-other1", diffStats: { ...staleStats } },
      ] as unknown as TaskSummary[],
    });
    queryClient.setQueryData<{ items: TaskSummary[] }>(qk.tasks("proj-b", "open", ""), {
      items: [{ id: taskId, diffStats: { ...staleStats } }] as unknown as TaskSummary[],
    });
  }

  function clearCaches() {
    queryClient.removeQueries({ queryKey: qk.task("proj-a", taskId) });
    queryClient.removeQueries({ queryKey: qk.task("proj-b", taskId) });
    queryClient.removeQueries({ queryKey: ["tasks"] });
  }

  test("pushes the latest stats into the task detail and only the matching list items", () => {
    seedCaches();
    try {
      syncTaskDiffStatsCache("proj-a", taskId, freshStats);

      // 顶栏依赖的 detail.diffStats 与侧边栏列表同步更新到轮询拿到的新值。
      expect(queryClient.getQueryData<TaskDetailResponse>(qk.task("proj-a", taskId))?.detail.diffStats)
        .toEqual(freshStats);
      const list = queryClient.getQueryData<{ items: TaskSummary[] }>(qk.tasks("proj-a", "open", ""));
      expect(list?.items.find((item) => item.id === taskId)?.diffStats).toEqual(freshStats);
      expect(list?.items.find((item) => item.id === "task-other1")?.diffStats).toEqual(staleStats);

      // 其他项目下同名任务详情/列表不受影响。
      expect(queryClient.getQueryData<TaskDetailResponse>(qk.task("proj-b", taskId))?.detail.diffStats)
        .toEqual(staleStats);
      expect(
        queryClient.getQueryData<{ items: TaskSummary[] }>(qk.tasks("proj-b", "open", ""))?.items[0]?.diffStats,
      ).toEqual(staleStats);
    } finally {
      clearCaches();
    }
  });

  test("leaves caches untouched when the polled stats are unchanged", () => {
    seedCaches();
    try {
      const detailBefore = queryClient.getQueryData<TaskDetailResponse>(qk.task("proj-a", taskId));
      const listBefore = queryClient.getQueryData<{ items: TaskSummary[] }>(qk.tasks("proj-a", "open", ""));

      syncTaskDiffStatsCache("proj-a", taskId, { ...staleStats });

      // 引用不变：3 秒轮询拿到相同统计时不触发额外重渲染。
      expect(queryClient.getQueryData<TaskDetailResponse>(qk.task("proj-a", taskId))).toBe(detailBefore);
      expect(queryClient.getQueryData<{ items: TaskSummary[] }>(qk.tasks("proj-a", "open", ""))).toBe(listBefore);
    } finally {
      clearCaches();
    }
  });
});

describe("createThrottledScheduler", () => {
  test("first schedule fires promptly and bursts coalesce into one trailing fire", async () => {
    const scheduler = createThrottledScheduler(60);
    let fires = 0;
    const fire = () => {
      fires += 1;
    };

    scheduler.schedule("task-a", fire);
    await sleep(15);
    expect(fires).toBe(1);

    // Burst inside the window: coalesced, then exactly one trailing fire.
    scheduler.schedule("task-a", fire);
    scheduler.schedule("task-a", fire);
    scheduler.schedule("task-a", fire);
    await sleep(15);
    expect(fires).toBe(1);
    await sleep(90);
    expect(fires).toBe(2);

    scheduler.dispose();
  });

  test("keys are throttled independently and dispose cancels pending fires", async () => {
    const scheduler = createThrottledScheduler(60);
    const fired: string[] = [];

    scheduler.schedule("task-a", () => fired.push("a"));
    scheduler.schedule("task-b", () => fired.push("b"));
    await sleep(15);
    expect(fired.sort()).toEqual(["a", "b"]);

    scheduler.schedule("task-a", () => fired.push("a2"));
    scheduler.dispose();
    await sleep(90);
    expect(fired).not.toContain("a2");
  });

  test("invalidateProjectTasks invalidates open repoFile preview caches for matching project and task", () => {
    const targetKey = qk.repoFile("proj-a", "task-alpha1", "src/app.ts");
    const otherTaskKey = qk.repoFile("proj-a", "task-other2", "src/app.ts");
    queryClient.setQueryData(targetKey, { path: "src/app.ts", content: "v1", lineCount: 1, sizeBytes: 2, binary: false, truncated: false, source: "worktree" });
    queryClient.setQueryData(otherTaskKey, { path: "src/app.ts", content: "v1", lineCount: 1, sizeBytes: 2, binary: false, truncated: false, source: "worktree" });
    try {
      invalidateProjectTasks("proj-a", "task-alpha1");
      expect(queryClient.getQueryState(targetKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(otherTaskKey)?.isInvalidated).toBe(false);
    } finally {
      queryClient.removeQueries({ queryKey: ["repoFile"] });
    }
  });
});
