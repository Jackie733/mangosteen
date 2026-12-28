import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AgentRunRecord } from "../../src/core/types.ts";
import { RunsTab } from "../../src/web/components/mangosteen/RunsTab.tsx";
import {
  buildRunIndexMap,
  formatRunDuration,
  formatRunErrorSummary,
  formatRunFullTimestamp,
  formatRunStartedAt,
  formatRunTimeTooltip,
  formatShortRunId,
  getRunCodeChangedMeta,
  getRunFailureCategoryMeta,
  getRunHandoffModeMeta,
  getRunStatusMeta,
  resolveParentRunLink,
} from "../../src/web/lib/runDisplay.ts";

function makeRun(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  const startedAt = new Date(2026, 11, 28, 14, 5, 23).getTime();
  return {
    id: "run-m9x3k12a-4f8b2c",
    taskId: "task-1",
    action: "turn",
    harness: "codex",
    model: "gpt-5",
    status: "succeeded",
    startedAt,
    endedAt: startedAt + 4500,
    exitCode: 0,
    durationMs: 4500,
    logPath: "runs/run-m9x3k12a-4f8b2c.log",
    ...overrides,
  };
}

describe("runDisplay formatting helpers", () => {
  const nowMs = new Date(2026, 11, 28, 15, 0, 0).getTime();

  test("formats same-day, same-year, cross-year, and invalid startedAt timestamps cleanly", () => {
    const sameDay = new Date(2026, 11, 28, 9, 4, 7).getTime();
    const sameYear = new Date(2026, 10, 5, 21, 30, 12).getTime();
    const prevYear = new Date(2025, 11, 31, 23, 59, 59).getTime();

    expect(formatRunStartedAt(sameDay, nowMs)).toBe("09:04:07");
    expect(formatRunStartedAt(sameYear, nowMs)).toBe("11-05 21:30");
    expect(formatRunStartedAt(prevYear, nowMs)).toBe("2025-12-31 23:59");
    expect(formatRunStartedAt(0, nowMs)).toBe("时间未知");
    expect(formatRunStartedAt(Number.NaN, nowMs)).toBe("时间未知");
    expect(formatRunStartedAt(undefined, nowMs)).toBe("时间未知");
    expect(formatRunFullTimestamp(sameDay)).toBe("2026-12-28 09:04:07");
    expect(formatRunFullTimestamp(null)).toBeNull();
  });

  test("builds accurate full timestamp tooltips with endedAt and running fallback", () => {
    const start = new Date(2026, 11, 28, 14, 5, 23).getTime();
    const end = new Date(2026, 11, 28, 14, 5, 48).getTime();

    expect(formatRunTimeTooltip({ startedAt: start, endedAt: end, status: "succeeded" })).toBe(
      "开始 2026-12-28 14:05:23 · 结束 2026-12-28 14:05:48",
    );
    expect(formatRunTimeTooltip({ startedAt: start, endedAt: null, status: "running" })).toBe(
      "开始 2026-12-28 14:05:23 · 进行中",
    );
    expect(formatRunTimeTooltip({ startedAt: start, endedAt: null, status: "cancelled" })).toBe(
      "开始 2026-12-28 14:05:23",
    );
    expect(formatRunTimeTooltip({ startedAt: 0, endedAt: null, status: "failed" })).toBe(
      "无时间记录",
    );
  });

  test("formats durations across succeeded, running, derived, and missing values", () => {
    const start = new Date(2026, 11, 28, 14, 59, 45).getTime();
    expect(
      formatRunDuration({ status: "succeeded", durationMs: 4500, startedAt: start, endedAt: start + 4500 }, nowMs),
    ).toBe("4.5s");
    expect(
      formatRunDuration({ status: "succeeded", durationMs: 125_000, startedAt: start, endedAt: start + 125_000 }, nowMs),
    ).toBe("2m 5s");
    expect(
      formatRunDuration({ status: "running", durationMs: 0, startedAt: start, endedAt: null }, nowMs),
    ).toBe("15.0s");
    expect(
      formatRunDuration({ status: "running", durationMs: 0, startedAt: 0, endedAt: null }, nowMs),
    ).toBe("进行中");
    expect(
      formatRunDuration({ status: "cancelled", durationMs: 0, startedAt: start, endedAt: start + 3200 }, nowMs),
    ).toBe("3.2s");
    expect(
      formatRunDuration({ status: "failed", durationMs: Number.NaN, startedAt: 0, endedAt: null }, nowMs),
    ).toBe("—");
  });

  test("maps status, handoffMode, failureCategory, and codeChanged without fabricating missing fields", () => {
    expect(getRunStatusMeta("succeeded").label).toBe("成功");
    expect(getRunStatusMeta("failed").label).toBe("失败");
    expect(getRunStatusMeta("running").label).toBe("进行中");
    expect(getRunStatusMeta("cancelled").label).toBe("已取消");

    expect(getRunHandoffModeMeta("first_run")?.label).toBe("首次运行");
    expect(getRunHandoffModeMeta("native_resume")?.label).toBe("原生续聊");
    expect(getRunHandoffModeMeta("fresh_handoff")?.label).toBe("Fresh Handoff");
    expect(getRunHandoffModeMeta(undefined)).toBeNull();

    expect(getRunFailureCategoryMeta("rate_limit")).toEqual({
      category: "rate_limit",
      label: "限流 429",
      variant: "warning",
    });
    expect(getRunFailureCategoryMeta("timeout")).toEqual({
      category: "timeout",
      label: "运行超时",
      variant: "error",
    });
    expect(getRunFailureCategoryMeta(undefined)).toBeNull();

    expect(getRunCodeChangedMeta(true)?.label).toBe("代码已变更");
    expect(getRunCodeChangedMeta(false)?.label).toBe("无代码改动");
    expect(getRunCodeChangedMeta(undefined)).toBeNull();
  });

  test("normalizes and truncates long multi-line error summaries cleanly while keeping raw text", () => {
    expect(formatRunErrorSummary(undefined)).toBeNull();
    expect(formatRunErrorSummary("   \n\t  ")).toBeNull();

    const short = formatRunErrorSummary("  已手动停止  ");
    expect(short).toEqual({
      raw: "已手动停止",
      singleLine: "已手动停止",
      preview: "已手动停止",
      truncated: false,
    });

    const longRaw = `Line 1: Context overflow\nLine 2: ${"detail-".repeat(40)}tail`;
    const formatted = formatRunErrorSummary(longRaw, 60);
    expect(formatted).not.toBeNull();
    expect(formatted!.raw).toBe(longRaw);
    expect(formatted!.truncated).toBe(true);
    expect(formatted!.preview.endsWith("…")).toBe(true);
    expect(formatted!.preview.length).toBeLessThanOrEqual(60);
    expect(formatted!.preview).not.toContain("\n");
  });

  test("resolves parent run linkage for both in-list and missing parent runs", () => {
    const parent = makeRun({ id: "run-m9x3k12a-111111", action: "plan", model: "gpt-5" });
    const child = makeRun({ id: "run-m9x3k12a-222222", parentRunId: parent.id });
    const index = buildRunIndexMap([parent, child]);

    const resolved = resolveParentRunLink(parent.id, index);
    expect(resolved).not.toBeNull();
    expect(resolved!.resolved).toBe(true);
    expect(resolved!.parentSeq).toBe(1);
    expect(resolved!.label).toBe("接续 #1");
    expect(resolved!.title).toContain(parent.id);

    const orphan = resolveParentRunLink("run-m9x3k12a-999999", index);
    expect(orphan).not.toBeNull();
    expect(orphan!.resolved).toBe(false);
    expect(orphan!.parentSeq).toBeNull();
    expect(orphan!.label).toBe("接续 run-…999999");
    expect(orphan!.title).toContain("run-m9x3k12a-999999");

    expect(formatShortRunId("run-1")).toBe("run-1");
    expect(formatShortRunId("run-m9x3k12a-4f8b2c")).toBe("run-…4f8b2c");
    expect(resolveParentRunLink(undefined, index)).toBeNull();
  });
});

describe("RunsTab component rendering", () => {
  const nowMs = new Date(2026, 11, 28, 15, 0, 0).getTime();

  test("renders empty state cleanly when no runs exist", () => {
    const html = renderToStaticMarkup(
      <RunsTab projectId="proj-1" taskId="task-1" runs={[]} nowMs={nowMs} />,
    );
    expect(html).toContain("暂无运行记录");
    expect(html).not.toContain('data-testid="runs-usage-summary"');
    expect(html).not.toContain('data-testid="run-tree"');
  });

  test("renders minimal/legacy run with missing optional fields without fabricating handoff, codeChanged, or error summary", () => {
    const legacyRun = makeRun({
      id: "run-legacy",
      startedAt: 0,
      endedAt: null,
      durationMs: 2100,
      handoffMode: undefined,
      parentRunId: undefined,
      failureCategory: undefined,
      errorSummary: undefined,
      codeChanged: undefined,
    });

    const html = renderToStaticMarkup(
      <RunsTab projectId="proj-1" taskId="task-1" runs={[legacyRun]} nowMs={nowMs} />,
    );

    expect(html).toContain('data-testid="run-status-run-legacy"');
    expect(html).toContain("成功");
    expect(html).toContain('data-testid="run-time-run-legacy"');
    expect(html).toContain("时间未知");
    expect(html).toContain("2.1s");
    expect(html).not.toContain('data-testid="run-handoff-run-legacy"');
    expect(html).not.toContain('data-testid="run-parent-run-legacy"');
    expect(html).not.toContain('data-testid="run-code-changed-run-legacy"');
    expect(html).not.toContain('data-testid="run-summary-line-run-legacy"');
    expect(html).not.toContain("首次运行");
    expect(html).not.toContain("原生续聊");
    expect(html).not.toContain("Fresh Handoff");
    expect(html).not.toContain("代码已变更");
    expect(html).not.toContain("无代码改动");
  });

  test("renders succeeded, failed, cancelled, running, and handoff-linked runs with complete hierarchy", () => {
    const t0 = new Date(2026, 11, 28, 14, 10, 0).getTime();
    const run1 = makeRun({
      id: "run-1",
      action: "plan",
      harness: "codex",
      model: "gpt-5",
      status: "succeeded",
      startedAt: t0,
      endedAt: t0 + 8200,
      durationMs: 8200,
      handoffMode: "first_run",
      codeChanged: false,
      usage: {
        inputTokens: 4000,
        uncachedInputTokens: 2000,
        cacheReadTokens: 2000,
        cacheWriteTokens: 0,
        outputTokens: 800,
        reasoningTokens: 0,
        totalTokens: 4800,
      },
    });
    const run2 = makeRun({
      id: "run-2",
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "succeeded",
      startedAt: t0 + 60_000,
      endedAt: t0 + 78_500,
      durationMs: 18_500,
      handoffMode: "native_resume",
      parentRunId: "run-1",
      codeChanged: true,
    });
    const run3 = makeRun({
      id: "run-3",
      action: "heal",
      harness: "agy",
      model: "claude-sonnet-4-6",
      status: "failed",
      startedAt: t0 + 120_000,
      endedAt: t0 + 145_000,
      durationMs: 25_000,
      exitCode: 1,
      handoffMode: "fresh_handoff",
      parentRunId: "run-2",
      failureCategory: "rate_limit",
      errorSummary: "触发模型限流（429 Too Many Requests），请稍后重试",
      codeChanged: false,
    });
    const run4 = makeRun({
      id: "run-4",
      action: "review",
      harness: "codex",
      model: "gpt-5",
      status: "cancelled",
      startedAt: t0 + 180_000,
      endedAt: t0 + 183_000,
      durationMs: 3000,
      exitCode: null,
      errorSummary: "用户手动取消",
    });
    const run5 = makeRun({
      id: "run-5",
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "running",
      startedAt: nowMs - 12_000,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      handoffMode: "native_resume",
      parentRunId: "run-3",
    });

    const html = renderToStaticMarkup(
      <RunsTab
        projectId="proj-1"
        taskId="task-1"
        runs={[run1, run2, run3, run4, run5]}
        nowMs={nowMs}
      />,
    );

    // Status labels for all 4 states
    expect(html).toContain('data-testid="run-status-run-1"');
    expect(html).toContain("成功");
    expect(html).toContain('data-testid="run-status-run-3"');
    expect(html).toContain("失败");
    expect(html).toContain('data-testid="run-status-run-4"');
    expect(html).toContain("已取消");
    expect(html).toContain('data-testid="run-status-run-5"');
    expect(html).toContain("进行中");

    // Readable start times + full tooltip titles
    expect(html).toContain("14:10:00");
    expect(html).toContain("开始 2026-12-28 14:10:00 · 结束 2026-12-28 14:10:08");
    expect(html).toContain("开始 2026-12-28 14:59:48 · 进行中");
    expect(html).toContain("12.0s");

    // Handoff badges & parent linkage
    expect(html).toContain('data-handoff-mode="first_run"');
    expect(html).toContain("首次运行");
    expect(html).toContain('data-handoff-mode="native_resume"');
    expect(html).toContain("原生续聊");
    expect(html).toContain('data-handoff-mode="fresh_handoff"');
    expect(html).toContain("Fresh Handoff");
    expect(html).toContain('data-testid="run-parent-run-2"');
    expect(html).toContain("接续 #1");
    expect(html).toContain('data-testid="run-parent-run-3"');
    expect(html).toContain("接续 #2");
    expect(html).toContain('data-testid="run-parent-run-5"');
    expect(html).toContain("接续 #3");
    // run-4 has no handoff metadata
    expect(html).not.toContain('data-testid="run-handoff-run-4"');
    expect(html).not.toContain('data-testid="run-parent-run-4"');

    // Result signals & failure/cancel summary line
    expect(html).toContain('data-testid="run-code-changed-run-2"');
    expect(html).toContain("代码已变更");
    expect(html).toContain('data-testid="run-code-changed-run-1"');
    expect(html).toContain("无代码改动");
    expect(html).toContain('data-testid="run-failure-category-run-3"');
    expect(html).toContain("限流 429");
    expect(html).toContain('data-testid="run-error-summary-run-3"');
    expect(html).toContain("触发模型限流（429 Too Many Requests），请稍后重试");
    expect(html).toContain('data-testid="run-error-summary-run-4"');
    expect(html).toContain("用户手动取消");
  });
});
