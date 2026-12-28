import { describe, expect, test } from "bun:test";
import type { PendingElicitationItem } from "../../src/core/types.ts";
import { QUEUED_MIN_VISIBLE_MS } from "../../src/web/components/mangosteen/ComposerDock.tsx";
import { detectApprovalRisk } from "../../src/web/components/mangosteen/ElicitationCard.tsx";
import {
  computeWorkLogDiffStats,
  type ExecutionStepItem,
} from "../../src/web/components/mangosteen/ExecutionSteps.tsx";
import {
  isStructuredLeadingText,
  LEADING_STREAM_BUFFER_MS,
  shouldHoldLeadingStreamText,
} from "../../src/web/components/mangosteen/MessageFeed.tsx";

describe("Phase 2 Track 3 — WorkLog, Leading Stream Buffer, Approval Morph & Queued Floor", () => {
  test("computeWorkLogDiffStats sums additions and deletions across patch steps", () => {
    const steps: ExecutionStepItem[] = [
      {
        id: "r1",
        kind: "tool",
        category: "read",
        toolName: "read_file",
        title: "src/web/app.tsx",
        status: "done",
      },
      {
        id: "w1",
        kind: "tool",
        category: "write",
        toolName: "apply_patch",
        title: "src/web/app.tsx",
        status: "done",
        detail: [
          "*** Begin Patch",
          "*** Update File: src/web/app.tsx",
          "@@",
          "-const a = 1;",
          "+const a = 2;",
          "+const b = 3;",
          "*** End Patch",
        ].join("\n"),
      },
      {
        id: "w2",
        kind: "tool",
        category: "write",
        toolName: "edit_file",
        title: "src/web/queries.ts",
        status: "done",
        detail: JSON.stringify({
          file_path: "src/web/queries.ts",
          old_string: "line1\nline2",
          new_string: "line1",
        }),
      },
    ];

    expect(computeWorkLogDiffStats(steps)).toEqual({ additions: 3, deletions: 3 });
  });

  test("leading stream anti-flicker buffer stays <= 300ms and releases immediately on structured blocks or >= 40 chars", () => {
    expect(LEADING_STREAM_BUFFER_MS).toBeGreaterThan(0);
    expect(LEADING_STREAM_BUFFER_MS).toBeLessThanOrEqual(300);

    // Short unstructured fragments should buffer briefly
    expect(shouldHoldLeadingStreamText("")).toBe(false);
    expect(shouldHoldLeadingStreamText("好的")).toBe(true);
    expect(shouldHoldLeadingStreamText("Let me check this.")).toBe(true);

    // Structured blocks release immediately
    expect(isStructuredLeadingText("## Summary")).toBe(true);
    expect(shouldHoldLeadingStreamText("## Summary")).toBe(false);
    expect(shouldHoldLeadingStreamText("```ts\nconst x = 1;")).toBe(false);
    expect(shouldHoldLeadingStreamText("- first item")).toBe(false);
    expect(shouldHoldLeadingStreamText("Para 1\n\nPara 2")).toBe(false);

    // >= 40 chars releases immediately
    expect(shouldHoldLeadingStreamText("a".repeat(40))).toBe(false);
    expect(shouldHoldLeadingStreamText("这是一段超过四十个字符的中文流式回复内容，用于验证达到阈值后会立刻放行而不是继续等待缓冲计时器。")).toBe(
      false,
    );
  });

  test("detectApprovalRisk distinguishes normal vs destructive or secret approval requests", () => {
    const base: PendingElicitationItem = {
      elicitationId: "e-1",
      runId: "r-1",
      root: "/tmp/repo",
      projectId: "p-1",
      taskId: "t-1",
      action: "turn",
      harness: "codex",
      requestedAt: Date.now(),
      mode: "form",
      source: "codex_mcp_elicitation",
      message: "请选择缓存策略",
      fields: [
        {
          key: "strategy",
          kind: "single_select",
          title: "策略",
          required: true,
          options: [{ value: "a", label: "A" }],
        },
      ],
    };

    expect(detectApprovalRisk(base)).toBe("info");
    expect(
      detectApprovalRisk({
        ...base,
        message: "即将强制清理脏 Worktree 并删除未提交改动，确认继续？",
      }),
    ).toBe("danger");
    expect(
      detectApprovalRisk({
        ...base,
        message: "Run git push --force to origin?",
      }),
    ).toBe("danger");
    expect(
      detectApprovalRisk({
        ...base,
        fields: [{ key: "token", kind: "text", title: "API Token", required: true, secret: true }],
      }),
    ).toBe("danger");
  });

  test("QUEUED_MIN_VISIBLE_MS enforces 2500ms anti-flicker floor", () => {
    expect(QUEUED_MIN_VISIBLE_MS).toBe(2500);
  });
});
