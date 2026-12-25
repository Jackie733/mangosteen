import { describe, expect, test } from "bun:test";
import {
  applyTaskRead,
  applyTaskUnread,
  EMPTY_TASK_UNREAD_SNAPSHOT,
  makeTaskUnreadKey,
  persistTaskUnreadSnapshot,
  readTaskUnreadSnapshot,
  reconcileTaskListUnread,
  resolveTaskIndicator,
  shouldMarkRunEndedUnread,
  sortTasksForSidebar,
  taskIndicatorDotClass,
  type TaskIndicatorInput,
} from "../../src/web/lib/taskStatusIndicator.ts";
import { handleRunEndedUnreadEvent } from "../../src/web/queries.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

function makeInput(overrides: Partial<TaskIndicatorInput> = {}): TaskIndicatorInput {
  return {
    status: "open",
    derivedStatus: "idle",
    isRunning: false,
    waitingElicitationCount: 0,
    attentionReason: null,
    hasPendingQuestions: false,
    ...overrides,
  };
}

describe("resolveTaskIndicator", () => {
  test("prioritizes closed, blocking decision, running, error, decision, unread, ready, idle", () => {
    expect(resolveTaskIndicator(makeInput({ status: "closed", derivedStatus: "closed" }), { isUnread: true }).tone).toBe(
      "closed",
    );

    // Waiting approval/elicitation wins over isRunning because the run is blocked waiting for user decision.
    expect(
      resolveTaskIndicator(makeInput({ isRunning: true, waitingElicitationCount: 1, derivedStatus: "needs_attention" })).tone,
    ).toBe("decision");

    expect(resolveTaskIndicator(makeInput({ isRunning: true, derivedStatus: "running" }), { isUnread: true }).tone).toBe(
      "running",
    );

    expect(
      resolveTaskIndicator(
        makeInput({ attentionReason: "自动修复失败", derivedStatus: "needs_attention" }),
        { isUnread: true },
      ).tone,
    ).toBe("error");

    expect(resolveTaskIndicator(makeInput({ derivedStatus: "checks_failed" }), { isUnread: true }).tone).toBe("error");

    expect(
      resolveTaskIndicator(
        makeInput({ hasPendingQuestions: true, derivedStatus: "needs_attention" }),
        { isUnread: true },
      ).tone,
    ).toBe("decision");

    expect(resolveTaskIndicator(makeInput({ derivedStatus: "review_concern" }), { isUnread: true }).tone).toBe(
      "decision",
    );

    // Unread beats ready_to_deliver until the user opens the task.
    expect(resolveTaskIndicator(makeInput({ derivedStatus: "ready_to_deliver" }), { isUnread: true }).tone).toBe(
      "unread",
    );
    expect(resolveTaskIndicator(makeInput({ derivedStatus: "ready_to_deliver" }), { isUnread: false }).tone).toBe(
      "ready",
    );

    expect(resolveTaskIndicator(makeInput(), { isUnread: true }).tone).toBe("unread");
    expect(resolveTaskIndicator(makeInput(), { isUnread: false }).tone).toBe("idle");
    expect(
      resolveTaskIndicator(
        makeInput({
          pr: {
            provider: "github",
            number: 42,
            url: "https://github.com/acme/demo/pull/42",
            state: "open",
          },
        }),
        { isUnread: false },
      ),
    ).toEqual({ tone: "idle", label: "PR #42 开放中" });
  });

  test("sortTasksForSidebar prioritizes pinned, then running, then updatedAt descending", () => {
    const items = [
      { id: "idle-new", pinned: false, isRunning: false, derivedStatus: "idle" as const, updatedAt: 500 },
      { id: "run-old", pinned: false, isRunning: true, derivedStatus: "running" as const, updatedAt: 100 },
      { id: "pin-idle", pinned: true, isRunning: false, derivedStatus: "idle" as const, updatedAt: 200 },
      { id: "pin-run", pinned: true, isRunning: true, derivedStatus: "needs_attention" as const, updatedAt: 50 },
      { id: "run-new", pinned: false, isRunning: true, derivedStatus: "running" as const, updatedAt: 300 },
    ];
    expect(sortTasksForSidebar(items).map((t) => t.id)).toEqual([
      "pin-run",
      "pin-idle",
      "run-new",
      "run-old",
      "idle-new",
    ]);
  });

  test("maps non-running tones to distinct semantic dot classes", () => {
    expect(taskIndicatorDotClass("unread")).toBe("bg-brand");
    expect(taskIndicatorDotClass("error")).toBe("bg-destructive");
    expect(taskIndicatorDotClass("decision")).toBe("bg-warning");
    expect(taskIndicatorDotClass("ready")).toBe("bg-success");
    expect(taskIndicatorDotClass("idle")).toBe("bg-muted-foreground/35");
    expect(taskIndicatorDotClass("closed")).toBe("bg-muted-foreground/35");
  });
});

describe("task unread state transitions", () => {
  test("baselines existing open tasks without false positives and marks background increments unread", () => {
    const keyA = makeTaskUnreadKey("proj-1", "task-a");
    const keyB = makeTaskUnreadKey("proj-1", "task-b");

    // Initial load baselines message counts without marking unread.
    const baselined = reconcileTaskListUnread(EMPTY_TASK_UNREAD_SNAPSHOT, {
      projectId: "proj-1",
      tasks: [
        { id: "task-a", status: "open", messageCount: 2, updatedAt: 1000 },
        { id: "task-b", status: "open", messageCount: 4, updatedAt: 1000 },
      ],
      activeTaskKey: keyA,
      isDocumentVisible: true,
    });
    expect(baselined.unread).toEqual({});
    expect(baselined.seenMessageCounts[keyA]).toBe(2);
    expect(baselined.seenMessageCounts[keyB]).toBe(4);
    expect(baselined.seenUpdatedAt[keyA]).toBe(1000);
    expect(baselined.seenUpdatedAt[keyB]).toBe(1000);

    // Re-running with unchanged counts keeps the exact same snapshot reference.
    const unchanged = reconcileTaskListUnread(baselined, {
      projectId: "proj-1",
      tasks: [
        { id: "task-a", status: "open", messageCount: 2, updatedAt: 1000 },
        { id: "task-b", status: "open", messageCount: 4, updatedAt: 1000 },
      ],
      activeTaskKey: keyA,
      isDocumentVisible: true,
    });
    expect(unchanged).toBe(baselined);

    // Background task B gains a reply while task A is active -> task B becomes unread; task A stays read.
    const afterReplies = reconcileTaskListUnread(baselined, {
      projectId: "proj-1",
      tasks: [
        { id: "task-a", status: "open", messageCount: 3, updatedAt: 2000 },
        { id: "task-b", status: "open", messageCount: 5, updatedAt: 2000 },
      ],
      activeTaskKey: keyA,
      isDocumentVisible: true,
    });
    expect(afterReplies.unread).toEqual({ [keyB]: true });
    expect(afterReplies.seenMessageCounts[keyA]).toBe(3);
    expect(afterReplies.seenMessageCounts[keyB]).toBe(5);

    // Selecting task B clears its unread marker.
    const afterRead = applyTaskRead(afterReplies, keyB, 5, 2000);
    expect(afterRead.unread).toEqual({});
  });

  test("rejects stale list cache snapshots after reading newer detail, while accepting strictly newer rewinds", () => {
    const keyA = makeTaskUnreadKey("proj-1", "task-a");
    const keyB = makeTaskUnreadKey("proj-1", "task-b");

    // 1. Open list baselines task B at messageCount=1, updatedAt=1000.
    let snap = reconcileTaskListUnread(EMPTY_TASK_UNREAD_SNAPSHOT, {
      projectId: "proj-1",
      tasks: [
        { id: "task-a", status: "open", messageCount: 1, updatedAt: 1000 },
        { id: "task-b", status: "open", messageCount: 1, updatedAt: 1000 },
      ],
      activeTaskKey: keyA,
      isDocumentVisible: true,
    });

    // 2. While browsing archived view, user opens task B via search and reads its new reply (count=2, updatedAt=2000).
    snap = applyTaskRead(snap, keyB, 2, 2000);
    expect(snap.unread).toEqual({});
    expect(snap.seenMessageCounts[keyB]).toBe(2);
    expect(snap.seenUpdatedAt[keyB]).toBe(2000);

    // 3. User switches back to task A and returns to open list: stale TanStack Query cache arrives first (count=1, updatedAt=1000).
    const afterStaleCache = reconcileTaskListUnread(snap, {
      projectId: "proj-1",
      tasks: [
        { id: "task-a", status: "open", messageCount: 1, updatedAt: 1000 },
        { id: "task-b", status: "open", messageCount: 1, updatedAt: 1000 },
      ],
      activeTaskKey: keyA,
      isDocumentVisible: true,
    });
    expect(afterStaleCache).toBe(snap);
    expect(afterStaleCache.seenMessageCounts[keyB]).toBe(2);

    // 4. Fresh refetch arrives with count=2, updatedAt=2000 -> task B must remain read.
    const afterFreshList = reconcileTaskListUnread(afterStaleCache, {
      projectId: "proj-1",
      tasks: [
        { id: "task-a", status: "open", messageCount: 1, updatedAt: 1000 },
        { id: "task-b", status: "open", messageCount: 2, updatedAt: 2000 },
      ],
      activeTaskKey: keyA,
      isDocumentVisible: true,
    });
    expect(afterFreshList.unread).toEqual({});

    // 5. Clicking a stale row clears unread without rolling back a newer watermark.
    const staleRead = applyTaskRead(applyTaskUnread(afterFreshList, keyB), keyB, 1, 1000);
    expect(staleRead.unread).toEqual({});
    expect(staleRead.seenMessageCounts[keyB]).toBe(2);
    expect(staleRead.seenUpdatedAt[keyB]).toBe(2000);

    // 6. A real rewind produces a strictly newer updatedAt (3000) and lowers the watermark to 1 without marking unread.
    const afterRewind = reconcileTaskListUnread(afterFreshList, {
      projectId: "proj-1",
      tasks: [{ id: "task-b", status: "open", messageCount: 1, updatedAt: 3000 }],
      activeTaskKey: keyA,
      isDocumentVisible: true,
    });
    expect(afterRewind.unread).toEqual({});
    expect(afterRewind.seenMessageCounts[keyB]).toBe(1);
    expect(afterRewind.seenUpdatedAt[keyB]).toBe(3000);

    // 7. A subsequent reply after rewind (count=2, updatedAt=4000) correctly marks task B unread.
    const afterPostRewindReply = reconcileTaskListUnread(afterRewind, {
      projectId: "proj-1",
      tasks: [{ id: "task-b", status: "open", messageCount: 2, updatedAt: 4000 }],
      activeTaskKey: keyA,
      isDocumentVisible: true,
    });
    expect(afterPostRewindReply.unread).toEqual({ [keyB]: true });
  });

  test("marks active task unread when document is hidden and clears closed tasks", () => {
    const keyA = makeTaskUnreadKey(null, "task-a");
    let snap = reconcileTaskListUnread(EMPTY_TASK_UNREAD_SNAPSHOT, {
      projectId: null,
      tasks: [{ id: "task-a", status: "open", messageCount: 1, updatedAt: 1000 }],
      activeTaskKey: keyA,
      isDocumentVisible: true,
    });
    expect(snap.unread).toEqual({});

    snap = reconcileTaskListUnread(snap, {
      projectId: null,
      tasks: [{ id: "task-a", status: "open", messageCount: 2, updatedAt: 2000 }],
      activeTaskKey: keyA,
      isDocumentVisible: false,
    });
    expect(snap.unread).toEqual({ [keyA]: true });

    // Closing the task clears unread.
    snap = reconcileTaskListUnread(snap, {
      projectId: null,
      tasks: [{ id: "task-a", status: "closed", messageCount: 2, updatedAt: 3000 }],
      activeTaskKey: null,
      isDocumentVisible: true,
    });
    expect(snap.unread).toEqual({});
  });

  test("persists and restores unread snapshot through storage", () => {
    const bag = new Map<string, string>();
    const storage = {
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => {
        bag.set(k, v);
      },
    };
    const key = makeTaskUnreadKey("proj-1", "task-z");
    const snap = applyTaskUnread(
      applyTaskRead(EMPTY_TASK_UNREAD_SNAPSHOT, key, 3, 1234),
      key,
    );
    persistTaskUnreadSnapshot(snap, storage);
    expect(readTaskUnreadSnapshot(storage)).toEqual({
      unread: { [key]: true },
      seenMessageCounts: { [key]: 3 },
      seenUpdatedAt: { [key]: 1234 },
    });
  });

  test("excludes summarize, cancelled, ephemeral, and actively viewed runs from unread on run.ended", () => {
    expect(
      shouldMarkRunEndedUnread({ action: "summarize", status: "succeeded", ephemeral: false, isActivelyViewing: false }),
    ).toBe(false);
    expect(
      shouldMarkRunEndedUnread({ action: "turn", status: "cancelled", ephemeral: false, isActivelyViewing: false }),
    ).toBe(false);
    expect(
      shouldMarkRunEndedUnread({ action: "turn", status: "succeeded", ephemeral: true, isActivelyViewing: false }),
    ).toBe(false);
    expect(
      shouldMarkRunEndedUnread({ action: "turn", status: "succeeded", ephemeral: false, isActivelyViewing: true }),
    ).toBe(false);
    expect(
      shouldMarkRunEndedUnread({ action: "turn", status: "succeeded", ephemeral: false, isActivelyViewing: false }),
    ).toBe(true);
    expect(
      shouldMarkRunEndedUnread({ action: "review", status: "succeeded", ephemeral: false, isActivelyViewing: false }),
    ).toBe(true);

    // End-to-end store check: background summarize completion leaves unread untouched, while turn marks unread.
    const prevState = useUiStore.getState();
    try {
      useUiStore.setState({
        activeProjectId: "proj-1",
        selectedTaskId: "task-a",
        taskUnread: EMPTY_TASK_UNREAD_SNAPSHOT,
      });

      const summarizeMarked = handleRunEndedUnreadEvent({
        projectId: "proj-1",
        taskId: "task-a",
        action: "summarize",
        status: "succeeded",
        ephemeral: false,
        isDocumentVisible: false,
      });
      expect(summarizeMarked).toBe(false);
      expect(useUiStore.getState().taskUnread.unread).toEqual({});

      const turnMarked = handleRunEndedUnreadEvent({
        projectId: "proj-1",
        taskId: "task-a",
        action: "turn",
        status: "succeeded",
        ephemeral: false,
        isDocumentVisible: false,
      });
      expect(turnMarked).toBe(true);
      expect(useUiStore.getState().taskUnread.unread).toEqual({
        [makeTaskUnreadKey("proj-1", "task-a")]: true,
      });
    } finally {
      useUiStore.setState({
        activeProjectId: prevState.activeProjectId,
        selectedTaskId: prevState.selectedTaskId,
        taskUnread: prevState.taskUnread,
      });
    }
  });
});
