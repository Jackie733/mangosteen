import { afterEach, describe, expect, test } from "bun:test";
import type { TaskMessage } from "../../src/core/types.ts";
import {
  computeTurnTopAnchorLayout,
  MAX_ANCHORED_USER_HEIGHT_RATIO,
  TURN_TOP_OFFSET,
} from "../../src/web/hooks/useChatScroll.ts";
import {
  clearChatScrollSnapshot,
  computeReadingRestoreScrollTop,
  getChatScrollSnapshot,
  makeChatScrollKey,
  MAX_CHAT_SCROLL_ENTRIES,
  resetChatScrollStore,
  resolveRestoredTurnTopAnchor,
  setChatScrollSnapshot,
} from "../../src/web/stores/chatScrollStore.ts";
import type { OptimisticUserMessage } from "../../src/web/stores/optimisticStore.ts";

describe("computeTurnTopAnchorLayout", () => {
  test("adds no spacer for the first turn already at the top of a new conversation", () => {
    const layout = computeTurnTopAnchorLayout({
      userTop: TURN_TOP_OFFSET,
      userHeight: 56,
      viewportHeight: 720,
      realContentHeight: 104,
    });
    expect(layout).toEqual({ targetTop: 0, spacerHeight: 0 });
  });

  test("adds a dynamic spacer on turn 2 of a short non-scrollable conversation so the turn moves to top", () => {
    const layout = computeTurnTopAnchorLayout({
      userTop: 248,
      userHeight: 60,
      viewportHeight: 700,
      realContentHeight: 332,
    });
    expect(layout.targetTop).toBe(248 - TURN_TOP_OFFSET);
    // targetTop (224) + viewportHeight (700) - realContentHeight (332) = 592
    expect(layout.spacerHeight).toBe(592);
  });

  test("shrinks spacer proportionally as the reply grows and drops to 0 once content fills the viewport", () => {
    const base = {
      userTop: 2024,
      userHeight: 60,
      viewportHeight: 700,
    };

    const initial = computeTurnTopAnchorLayout({ ...base, realContentHeight: 2108 });
    expect(initial.targetTop).toBe(2000);
    expect(initial.spacerHeight).toBe(592);

    const midStream = computeTurnTopAnchorLayout({ ...base, realContentHeight: 2408 });
    expect(midStream.targetTop).toBe(2000);
    expect(midStream.spacerHeight).toBe(292);
    // Total scroll height (realContentHeight + spacerHeight) stays constant while filling the viewport.
    expect(midStream.spacerHeight + 2408).toBe(initial.spacerHeight + 2108);

    const overflowed = computeTurnTopAnchorLayout({ ...base, realContentHeight: 3100 });
    expect(overflowed.targetTop).toBe(2000);
    expect(overflowed.spacerHeight).toBe(0);
  });

  test("guards the bottom preview zone when the user prompt exceeds 65% of the viewport height", () => {
    const viewportHeight = 700;
    const maxUserBottom = Math.floor(viewportHeight * MAX_ANCHORED_USER_HEIGHT_RATIO); // 455
    const layout = computeTurnTopAnchorLayout({
      userTop: 1000,
      userHeight: 600,
      viewportHeight,
      realContentHeight: 1624,
    });
    expect(layout.targetTop).toBe(1000 + 600 - maxUserBottom); // 1145
    // Bottom of the user message sits at 455px, leaving 245px (35%) visible below for assistant output.
    expect(1000 + 600 - layout.targetTop).toBe(maxUserBottom);
    expect(layout.spacerHeight).toBe(1145 + 700 - 1624);
  });

  test("handles zero or negative viewport height safely", () => {
    expect(
      computeTurnTopAnchorLayout({
        userTop: 500,
        userHeight: 60,
        viewportHeight: 0,
        realContentHeight: 600,
      }),
    ).toEqual({ targetTop: 0, spacerHeight: 0 });
  });
});

function makeMsg(id: string, role: TaskMessage["role"], text: string, at: number): TaskMessage {
  return { id, role, text, at };
}

describe("chatScrollStore and restoration helpers", () => {
  afterEach(() => {
    resetChatScrollStore();
  });

  test("makeChatScrollKey scopes by projectId and returns null for blank canvas", () => {
    expect(makeChatScrollKey("proj-1", "task-1")).toBe("proj-1::task-1");
    expect(makeChatScrollKey(null, "task-1")).toBe("__local__::task-1");
    expect(makeChatScrollKey("proj-1", null)).toBeNull();
    expect(makeChatScrollKey(null, undefined)).toBeNull();
  });

  test("chatScrollStore stores, refreshes LRU recency, clears, and evicts oldest entries beyond cap", () => {
    for (let i = 0; i < MAX_CHAT_SCROLL_ENTRIES + 5; i++) {
      setChatScrollSnapshot(`proj::task-${i}`, { mode: "bottom", updatedAt: i });
    }
    // Oldest 5 entries (0..4) should have been evicted.
    expect(getChatScrollSnapshot("proj::task-0")).toBeNull();
    expect(getChatScrollSnapshot("proj::task-4")).toBeNull();
    expect(getChatScrollSnapshot("proj::task-5")).toEqual({ mode: "bottom", updatedAt: 5 });

    // Reading task-5 refreshes its recency, so inserting one more evicts task-6 instead of task-5.
    setChatScrollSnapshot("proj::task-extra", { mode: "bottom", updatedAt: 999 });
    expect(getChatScrollSnapshot("proj::task-5")).toEqual({ mode: "bottom", updatedAt: 5 });
    expect(getChatScrollSnapshot("proj::task-6")).toBeNull();

    clearChatScrollSnapshot("proj::task-5");
    expect(getChatScrollSnapshot("proj::task-5")).toBeNull();
  });

  test("resolveRestoredTurnTopAnchor validates persisted anchors and promotes confirmed optimistic anchors", () => {
    const messages: TaskMessage[] = [
      makeMsg("u1", "user", "你好", 1000),
      makeMsg("a1", "assistant", "你好！", 1500),
      makeMsg("u2", "user", "帮我排查滚动问题", 2000),
      makeMsg("a2", "assistant", "好的，我来看一下。", 2500),
    ];

    expect(
      resolveRestoredTurnTopAnchor({ kind: "persisted", messageId: "u2" }, messages, []),
    ).toEqual({ kind: "persisted", messageId: "u2" });

    // Removed (e.g. rewound) persisted message returns null so caller falls back to bottom.
    expect(
      resolveRestoredTurnTopAnchor({ kind: "persisted", messageId: "u999" }, messages, []),
    ).toBeNull();

    // Still-unconfirmed optimistic anchor stays optimistic.
    const pendingOpt: OptimisticUserMessage = {
      tempId: "opt-1",
      projectId: "p1",
      taskId: "t1",
      dispatch: "send",
      text: "刚发的消息",
      sentAt: 3000,
      baselineLastMessageId: "a2",
    };
    const optAnchor = {
      kind: "optimistic" as const,
      tempId: "opt-1",
      text: "刚发的消息",
      sentAt: 3000,
      baselineLastMessageId: "a2",
      creatingTask: false,
    };
    expect(resolveRestoredTurnTopAnchor(optAnchor, messages, [pendingOpt])).toEqual(optAnchor);

    // Once persisted after baselineLastMessageId (an assistant message), promotes to persisted ID.
    const promotedAnchor = {
      kind: "optimistic" as const,
      tempId: "opt-2",
      text: "帮我排查滚动问题",
      sentAt: 2100,
      baselineLastMessageId: "a1",
      creatingTask: false,
    };
    expect(resolveRestoredTurnTopAnchor(promotedAnchor, messages, [])).toEqual({
      kind: "persisted",
      messageId: "u2",
    });

    // Does not falsely match an identical message that existed BEFORE baselineLastMessageId.
    const dupMessages: TaskMessage[] = [
      makeMsg("u1", "user", "继续", 1000),
      makeMsg("a1", "assistant", "完成", 1500),
    ];
    expect(
      resolveRestoredTurnTopAnchor(
        {
          kind: "optimistic",
          tempId: "opt-3",
          text: "继续",
          sentAt: 2000,
          baselineLastMessageId: "a1",
          creatingTask: false,
        },
        dupMessages,
        [],
      ),
    ).toBeNull();
  });

  test("computeReadingRestoreScrollTop preserves item-relative offset across layout shifts and handles missing anchors", () => {
    // Item shifted 140px lower due to narrower viewport / panel toggle; reading midway through tall item (-320px).
    expect(
      computeReadingRestoreScrollTop({
        currentScrollTop: 500,
        viewportTop: 100,
        viewportBottom: 4000,
        anchorItemTop: 1640, // itemTopInScroll = 500 + (1640 - 100) = 2040
        savedOffsetFromViewportTop: -320,
        fallbackScrollTop: 2220,
      }),
    ).toBe(2360);

    // Missing anchor falls back to clamped fallbackScrollTop.
    expect(
      computeReadingRestoreScrollTop({
        currentScrollTop: 0,
        viewportTop: 100,
        viewportBottom: 900,
        anchorItemTop: null,
        savedOffsetFromViewportTop: 24,
        fallbackScrollTop: 1800,
      }),
    ).toBe(900);

    // Never returns negative scrollTop.
    expect(
      computeReadingRestoreScrollTop({
        currentScrollTop: 0,
        viewportTop: 100,
        viewportBottom: 900,
        anchorItemTop: 110,
        savedOffsetFromViewportTop: 50,
        fallbackScrollTop: 0,
      }),
    ).toBe(0);

    // Clamps deep negative offset when widening/reflow shrinks the anchored message (F-2):
    // Previously scrolled 1200px into a 1600px message; after reflow it is only 900px tall.
    // Instead of overshooting 300px past its bottom (itemTop + 1200), keep at least 48px visible.
    expect(
      computeReadingRestoreScrollTop({
        currentScrollTop: 0,
        viewportTop: 100,
        viewportBottom: 5000,
        anchorItemTop: 1100, // itemTopInScroll = 1000, bottom = 1900
        anchorItemHeight: 900,
        savedItemHeight: 1600,
        savedOffsetFromViewportTop: -1200,
        fallbackScrollTop: 2200,
      }),
    ).toBe(1852); // 1000 + (900 - 48) -> 48px of the anchored item remains visible at viewport top.

    // Unchanged item height with only 10px peeking at top preserves exact position (0px drift).
    expect(
      computeReadingRestoreScrollTop({
        currentScrollTop: 0,
        viewportTop: 100,
        viewportBottom: 5000,
        anchorItemTop: 1100,
        anchorItemHeight: 900,
        savedItemHeight: 900,
        savedOffsetFromViewportTop: -890,
        fallbackScrollTop: 1890,
      }),
    ).toBe(1890);

    // Streaming reply that grew taller keeps exact top-relative offset without shifting downward.
    expect(
      computeReadingRestoreScrollTop({
        currentScrollTop: 0,
        viewportTop: 100,
        viewportBottom: 5000,
        anchorItemTop: 1100,
        anchorItemHeight: 2000,
        savedItemHeight: 900,
        savedOffsetFromViewportTop: -300,
        fallbackScrollTop: 1300,
      }),
    ).toBe(1300);
  });
});
