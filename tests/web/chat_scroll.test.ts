import { describe, expect, test } from "bun:test";
import {
  computeTurnTopAnchorLayout,
  MAX_ANCHORED_USER_HEIGHT_RATIO,
  TURN_TOP_OFFSET,
} from "../../src/web/hooks/useChatScroll.ts";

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
