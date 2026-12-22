import { beforeEach, describe, expect, test } from "bun:test";
import type { TaskDetail, TaskMessage } from "../../src/core/types.ts";
import { shouldFocusCreatedTask } from "../../src/web/components/mangosteen/Composer.tsx";
import { mergeFeedItems } from "../../src/web/components/mangosteen/MessageFeed.tsx";
import { advanceSmoothCursor } from "../../src/web/hooks/useSmoothedStreamText.ts";
import { applyAuthoritativeTaskDetail, qk, queryClient } from "../../src/web/queries.ts";
import { useDraftStore } from "../../src/web/stores/draftStore.ts";
import {
  filterUnconfirmedOptimisticMessages,
  useOptimisticStore,
  type OptimisticUserMessage,
} from "../../src/web/stores/optimisticStore.ts";
import type { SettledRunSnapshot } from "../../src/web/stores/streamStore.ts";

function makeMsg(id: string, role: TaskMessage["role"], text: string, at: number, runId?: string): TaskMessage {
  return {
    id,
    role,
    text,
    at,
    ...(runId ? { runId } : {}),
  };
}

function makeTaskDetail(taskId: string, revision: number, messages: TaskMessage[] = []): TaskDetail {
  return {
    state: {
      schemaVersion: 7,
      id: taskId,
      title: "Test Task",
      status: "open",
      mode: "auto",
      tier: "standard",
      revision,
      createdAt: 1000,
      updatedAt: 1000 + revision,
      worktree: {
        enabled: true,
        branch: "task/test",
        baseBranch: "main",
        baseHead: "abc",
        path: "/tmp/wt",
      },
      messages,
      queuedTurns: [],
      attachments: [],
      runs: [],
      latestChecks: null,
      latestReview: null,
      delivery: null,
      providerSessions: {},
    },
    derivedStatus: "idle",
    isRunning: false,
    waitingElicitationCount: 0,
    planMarkdown: null,
    diffStats: { additions: 1, deletions: 0, filesChanged: 1 },
    currentCodeTreeHash: "hash-1",
    behindCommits: 0,
    currentBaseBranchHead: "abc",
    checksStale: false,
    reviewStale: false,
    checksBaseDrifted: false,
    reviewBaseDrifted: false,
  };
}

describe("Phase 1 & Phase 4 frontend state invariants", () => {
  beforeEach(() => {
    useDraftStore.setState({ draftsByKey: {} });
    useOptimisticStore.getState().resetAll();
    queryClient.clear();
  });

  test("mergeFeedItems keeps activeRun strictly after unconfirmed optimistic message and settledRuns anchored before newer optimistic messages", () => {
    const persisted = [
      makeMsg("m1", "user", "Turn 1 user", 1000),
      makeMsg("m2", "assistant", "Turn 1 reply", 1100, "run-1"),
    ];
    const settled: SettledRunSnapshot[] = [
      {
        run: {
          id: "run-2",
          taskId: "task-1",
          root: "/tmp/repo",
          action: "turn",
          harness: "agy",
          model: "gemini-4-neon",
          status: "succeeded",
          startedAt: 1200,
          endedAt: 1500,
          exitCode: 0,
          durationMs: 300,
          waitingElicitationCount: 0,
        },
        endedAt: 1500,
        settledLocalAt: 1500,
      },
    ];
    const optimistic: OptimisticUserMessage[] = [
      {
        tempId: "opt-1",
        projectId: "proj-1",
        taskId: "task-1",
        text: "Turn 3 immediate send",
        mode: "auto",
        dispatch: "send",
        sentAt: 2000,
        baselineLastMessageId: "m2",
      },
    ];
    const activeRun = {
      id: "run-3",
      taskId: "task-1",
      root: "/tmp/repo",
      action: "turn" as const,
      harness: "agy",
      model: "gemini-4-neon",
      status: "running" as const,
      startedAt: 2005,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      waitingElicitationCount: 0,
    };

    const items = mergeFeedItems({
      messages: persisted,
      optimisticMessages: optimistic,
      visibleSettledRuns: settled,
      visibleActiveRun: activeRun,
    });

    expect(items.map((it) => it.kind)).toEqual([
      "persisted",
      "persisted",
      "settled",
      "optimistic",
      "active",
    ]);

    // Once the server persists Turn 3 user message after m2, filterUnconfirmedOptimisticMessages deduplicates it
    const withServerConfirmed = [...persisted, makeMsg("m3", "user", "Turn 3 immediate send", 2002)];
    const remaining = filterUnconfirmedOptimisticMessages(optimistic, withServerConfirmed);
    expect(remaining).toHaveLength(0);
  });

  test("draftStore.restoreAfterSendFailure restores original draft losslessly without overwriting text typed during failure", () => {
    const store = useDraftStore.getState();
    store.patchDraft("p1::t1", {
      text: "Original prompt",
      mentions: [{ path: "src/a.ts" }],
      skillName: "debug",
    });
    const rollback = {
      text: "Original prompt",
      attachments: [],
      mentions: [{ path: "src/a.ts" }],
      planQuotes: [],
      pasteBlocks: [],
      skillName: "debug",
    };

    // Optimistic clear on send
    store.clearAfterSend("p1::t1");
    expect(useDraftStore.getState().getDraft("p1::t1").text).toBe("");

    // User starts typing a follow-up note while POST fails
    store.patchDraft("p1::t1", { text: "extra note" });
    store.restoreAfterSendFailure("p1::t1", rollback);

    const restored = useDraftStore.getState().getDraft("p1::t1");
    expect(restored.text).toBe("Original prompt\nextra note");
    expect(restored.mentions).toEqual([{ path: "src/a.ts" }]);
    expect(restored.skillName).toBe("debug");
  });

  test("applyAuthoritativeTaskDetail enforces monotonic revision guard and preserves workspace stats when requested", () => {
    const d5 = makeTaskDetail("task-rev", 5, [makeMsg("m1", "user", "hi", 1000)]);
    expect(applyAuthoritativeTaskDetail("proj-1", d5)).toBe(true);

    // Older revision 4 must be rejected
    const d4 = makeTaskDetail("task-rev", 4, []);
    expect(applyAuthoritativeTaskDetail("proj-1", d4)).toBe(false);
    const cachedAfterStale = queryClient.getQueryData<{ detail: TaskDetail }>(qk.task("proj-1", "task-rev"));
    expect(cachedAfterStale?.detail.state.revision).toBe(5);
    expect(cachedAfterStale?.detail.state.messages).toHaveLength(1);

    // Newer revision 6 with preserveWorkspaceDerivedStats keeps diffStats from revision 5
    const d6 = makeTaskDetail("task-rev", 6, [
      makeMsg("m1", "user", "hi", 1000),
      makeMsg("m2", "user", "second", 1100),
    ]);
    d6.diffStats = { additions: 0, deletions: 0, filesChanged: 0 };
    expect(
      applyAuthoritativeTaskDetail("proj-1", d6, { preserveWorkspaceDerivedStats: true }),
    ).toBe(true);
    const cachedAfterFresh = queryClient.getQueryData<{ detail: TaskDetail }>(qk.task("proj-1", "task-rev"));
    expect(cachedAfterFresh?.detail.state.revision).toBe(6);
    expect(cachedAfterFresh?.detail.diffStats.additions).toBe(1);
  });

  test("advanceSmoothCursor passes small deltas immediately, drains bursts smoothly, and never splits surrogate pairs or backtick fences", () => {
    // Small delta (<= 6 chars) -> immediate pass-through
    expect(advanceSmoothCursor("hello", "hello world".slice(0, 11))).toBe("hello world");
    expect(advanceSmoothCursor("", "你好！")).toBe("你好！");

    // Large burst (60 chars) -> converges in a small bounded number of frames
    const burst = "这是一段来自 AGY ACP 的大块突发文本，用来验证自适应平滑流式渲染在 120-200ms 内完成追赶。";
    let cur = "";
    let frames = 0;
    while (cur !== burst && frames < 40) {
      const next = advanceSmoothCursor(cur, burst);
      expect(next.length).toBeGreaterThan(cur.length);
      expect(burst.startsWith(next)).toBe(true);
      cur = next;
      frames += 1;
    }
    expect(cur).toBe(burst);
    expect(frames).toBeGreaterThan(2);
    expect(frames).toBeLessThanOrEqual(16);

    // Surrogate pair (emoji 🚀 = 2 UTF-16 code units) right at step boundary
    const emojiTarget = "abcdef🚀ghijklmnopqrstuvwxyz0123456789";
    // backlog = 38 -> ceil(38*0.22)=9, let's position emoji at index 6..7 and start from "" with step=7
    const engineered = "012345🚀78901234567890123456789"; // len=31, ceil(31*0.22)=7 -> nextEnd=7 lands right after high surrogate!
    const step1 = advanceSmoothCursor("", engineered);
    const lastCode = step1.charCodeAt(step1.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
    expect(step1).toContain("🚀");

    // Backtick fence (```) right across boundary stays intact
    const fenceTarget = "012345```ts\nconsole.log('hello world');\n```";
    const fStep = advanceSmoothCursor("", fenceTarget);
    if (fStep.includes("`")) {
      expect(fStep.endsWith("```") || fStep.includes("```")).toBe(true);
    }

    // Non-prefix reset jumps straight to target
    expect(advanceSmoothCursor("old text", "completely different")).toBe("completely different");
  });

  test("shouldFocusCreatedTask only auto-selects when the user stayed on the same new-task canvas", () => {
    // Still on the same new-task canvas with unchanged selection version -> focus created task
    expect(
      shouldFocusCreatedTask({
        stayNewAfterCreate: false,
        initialProjectId: "proj-1",
        initialSelectionVersion: 3,
        currentProjectId: "proj-1",
        currentSelectedTaskId: null,
        currentSelectionVersion: 3,
      }),
    ).toBe(true);

    // Explicit background create (Cmd/Ctrl+Alt+Enter) -> stay put
    expect(
      shouldFocusCreatedTask({
        stayNewAfterCreate: true,
        initialProjectId: "proj-1",
        initialSelectionVersion: 3,
        currentProjectId: "proj-1",
        currentSelectedTaskId: null,
        currentSelectionVersion: 3,
      }),
    ).toBe(false);

    // Switched to an existing conversation while createTask was in flight -> must NOT yank back
    expect(
      shouldFocusCreatedTask({
        stayNewAfterCreate: false,
        initialProjectId: "proj-1",
        initialSelectionVersion: 3,
        currentProjectId: "proj-1",
        currentSelectedTaskId: "task-existing",
        currentSelectionVersion: 4,
      }),
    ).toBe(false);

    // Switched to another project's new-task canvas -> must NOT yank back
    expect(
      shouldFocusCreatedTask({
        stayNewAfterCreate: false,
        initialProjectId: "proj-1",
        initialSelectionVersion: 3,
        currentProjectId: "proj-2",
        currentSelectedTaskId: null,
        currentSelectionVersion: 4,
      }),
    ).toBe(false);

    // Switched away and later returned to the new-task canvas -> selection version bumped, must NOT yank
    expect(
      shouldFocusCreatedTask({
        stayNewAfterCreate: false,
        initialProjectId: "proj-1",
        initialSelectionVersion: 3,
        currentProjectId: "proj-1",
        currentSelectedTaskId: null,
        currentSelectionVersion: 5,
      }),
    ).toBe(false);
  });
});
