import { describe, expect, test } from "bun:test";
import type { AgentRunRecord, TaskMessage } from "../../src/core/types.ts";
import {
  buildTurnPreviewText,
  buildTurnRailItems,
  clampPopoverTop,
  formatTurnTimestamp,
  resolveActiveTurnIndex,
} from "../../src/web/lib/turnRail.ts";

function makeMsg(partial: Partial<TaskMessage> & Pick<TaskMessage, "id" | "role">): TaskMessage {
  return {
    at: Date.UTC(2026, 5, 10, 2, 10),
    text: "",
    ...partial,
  };
}

function makeRun(partial: Partial<AgentRunRecord> & Pick<AgentRunRecord, "id" | "status">): AgentRunRecord {
  return {
    taskId: "task-1",
    action: "turn",
    harness: "codex",
    model: "gpt-6.2-sol",
    startedAt: Date.UTC(2026, 5, 10, 2, 10),
    endedAt: Date.UTC(2026, 5, 10, 2, 11),
    durationMs: 60_000,
    exitCode: partial.status === "succeeded" ? 0 : 1,
    logPath: "runs/mock.log",
    ...partial,
  };
}

describe("turnRail helpers", () => {
  test("extracts user turns, collapses paste blocks, and derives badges/statuses", () => {
    const pastedCode = "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;";
    const prefix = "帮我看下这段报错 ";
    const textWithPaste = `${prefix}${pastedCode}\n顺便修复`;
    const messages: TaskMessage[] = [
      makeMsg({
        id: "u1",
        role: "user",
        at: 1000,
        mode: "plan",
        text: "先制定一下改造方案\n并拆成几个阶段",
      }),
      makeMsg({ id: "a1", role: "assistant", at: 1100, text: "方案如下", runId: "r1" }),
      makeMsg({ id: "s1", role: "system", at: 1200, text: "Checks passed" }),
      makeMsg({
        id: "u2",
        role: "user",
        at: 2000,
        text: textWithPaste,
        pasteBlocks: [
          {
            start: prefix.length,
            end: prefix.length + pastedCode.length,
            lineCount: 4,
            kind: "code",
          },
        ],
      }),
      makeMsg({ id: "a2", role: "assistant", at: 2100, text: "失败日志", runId: "r2" }),
      makeMsg({
        id: "u3",
        role: "user",
        at: 3000,
        slashCommand: "review",
        text: "",
      }),
      makeMsg({ id: "a3", role: "assistant", at: 3100, text: "已停止", runId: "r3" }),
      makeMsg({
        id: "u4",
        role: "user",
        at: 4000,
        text: "继续执行",
        attachments: [
          {
            id: "ATT-1",
            name: "screen.png",
            mimeType: "image/png",
            size: 100,
            sha256: "abc",
            addedAt: 4000,
          },
        ],
      }),
    ];

    const runs: AgentRunRecord[] = [
      makeRun({ id: "r1", status: "succeeded" }),
      makeRun({ id: "r2", status: "failed" }),
      makeRun({ id: "r3", status: "cancelled" }),
    ];

    const items = buildTurnRailItems(messages, runs, {
      id: "r4",
      taskId: "task-1",
      root: "/tmp/mock",
      action: "turn",
      harness: "codex",
      model: "gpt-6.2-sol",
      status: "running",
      startedAt: 4050,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      waitingElicitationCount: 0,
    });

    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({
      id: "u1",
      index: 0,
      turnNumber: 1,
      previewText: "先制定一下改造方案 并拆成几个阶段",
      badge: "Plan",
      status: undefined,
    });
    expect(items[1]).toMatchObject({
      id: "u2",
      index: 1,
      turnNumber: 2,
      previewText: "帮我看下这段报错 [粘贴代码 · 4 行] 顺便修复",
      status: "failed",
    });
    expect(items[2]).toMatchObject({
      id: "u3",
      index: 2,
      turnNumber: 3,
      previewText: "/review",
      badge: undefined, // avoids repeating "/review" when previewText itself is "/review"
      status: "cancelled",
    });
    expect(items[3]).toMatchObject({
      id: "u4",
      index: 3,
      turnNumber: 4,
      previewText: "继续执行",
      attachmentCount: 1,
      status: "running",
    });
  });

  test("falls back cleanly when user message text is empty", () => {
    expect(
      buildTurnPreviewText(
        makeMsg({
          id: "u-img",
          role: "user",
          text: "   ",
          attachments: [
            { id: "ATT-1", name: "a.png", mimeType: "image/png", size: 10, sha256: "1", addedAt: 1 },
            { id: "ATT-2", name: "b.jpg", mimeType: "image/jpeg", size: 10, sha256: "2", addedAt: 2 },
          ],
        }),
      ),
    ).toBe("[图片] ×2");

    expect(
      buildTurnPreviewText(
        makeMsg({
          id: "u-file",
          role: "user",
          text: "",
          attachments: [
            { id: "ATT-3", name: "report.pdf", mimeType: "application/pdf", size: 10, sha256: "3", addedAt: 3 },
          ],
        }),
      ),
    ).toBe("[附件] report.pdf");

    expect(
      buildTurnPreviewText(
        makeMsg({
          id: "u-mention",
          role: "user",
          text: "",
          mentions: [{ path: "src/web/app.tsx" }],
        }),
      ),
    ).toBe("@src/web/app.tsx");

    expect(buildTurnPreviewText(makeMsg({ id: "u-empty", role: "user", text: "" }))).toBe("（空消息）");
  });

  test("formats same-day, same-year, and cross-year timestamps", () => {
    const now = new Date(2026, 6, 15, 18, 30).getTime();
    const today = new Date(2026, 6, 15, 9, 5).getTime();
    const earlierThisYear = new Date(2026, 2, 4, 14, 20).getTime();
    const lastYear = new Date(2025, 11, 31, 23, 59).getTime();

    expect(formatTurnTimestamp(today, now)).toBe("09:05");
    expect(formatTurnTimestamp(earlierThisYear, now)).toBe("03-04 14:20");
    expect(formatTurnTimestamp(lastYear, now)).toBe("2025-12-31 23:59");
    expect(formatTurnTimestamp(Number.NaN, now)).toBe("");
  });

  test("resolves active turn index across top, middle, and pinned-bottom states", () => {
    // Pinned at bottom always selects last turn even if its user message scrolled above viewport.
    expect(
      resolveActiveTurnIndex({
        scrollTop: 1598,
        scrollHeight: 2200,
        clientHeight: 600,
        viewportTop: 50,
        itemTops: [-1200, -800, -400, -100],
      }),
    ).toBe(3);

    // At top always selects first turn.
    expect(
      resolveActiveTurnIndex({
        scrollTop: 0,
        scrollHeight: 2200,
        clientHeight: 600,
        viewportTop: 50,
        itemTops: [70, 500, 950, 1400],
      }),
    ).toBe(0);

    // Mid-scroll uses anchor line (viewportTop + min(120, clientHeight * 0.25) = 50 + 120 = 170).
    expect(
      resolveActiveTurnIndex({
        scrollTop: 520,
        scrollHeight: 2200,
        clientHeight: 600,
        viewportTop: 50,
        itemTops: [-450, 10, 165, 620],
      }),
    ).toBe(2);

    // Pinned turn index takes precedence even when clamped at bottom or when the feed is non-scrollable.
    expect(
      resolveActiveTurnIndex({
        scrollTop: 1598,
        scrollHeight: 2200,
        clientHeight: 600,
        viewportTop: 50,
        itemTops: [-1200, -800, 120, 320],
        pinnedIndex: 2,
      }),
    ).toBe(2);
    expect(
      resolveActiveTurnIndex({
        scrollTop: 0,
        scrollHeight: 400,
        clientHeight: 600,
        viewportTop: 50,
        itemTops: [70, 170, 270],
        pinnedIndex: 0,
      }),
    ).toBe(0);

    // Out-of-range pinnedIndex falls back to normal viewport calculation.
    expect(
      resolveActiveTurnIndex({
        scrollTop: 1598,
        scrollHeight: 2200,
        clientHeight: 600,
        viewportTop: 50,
        itemTops: [-1200, -800, 120, 320],
        pinnedIndex: 99,
      }),
    ).toBe(3);

    // Empty list returns -1.
    expect(
      resolveActiveTurnIndex({
        scrollTop: 0,
        scrollHeight: 600,
        clientHeight: 600,
        viewportTop: 0,
        itemTops: [],
      }),
    ).toBe(-1);
  });

  test("clamps preview popover top inside container bounds", () => {
    expect(clampPopoverTop(20, 90, 500, 12)).toBe(12);
    expect(clampPopoverTop(250, 90, 500, 12)).toBe(205);
    expect(clampPopoverTop(490, 90, 500, 12)).toBe(398);
  });
});
