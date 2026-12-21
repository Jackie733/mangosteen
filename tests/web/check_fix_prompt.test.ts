import { describe, expect, test } from "bun:test";
import type { TaskCheckResult } from "../../src/core/types.ts";
import {
  CHECK_FIX_GUIDANCE,
  formatCheckFixPrompt,
  isFailedCheckResult,
  isGeneratedCheckFixPrompt,
} from "../../src/core/check_fix_prompt.ts";

function makeCheckResult(overrides: Partial<TaskCheckResult> = {}): TaskCheckResult {
  return {
    id: "chk-1-tc",
    checkId: "tc",
    name: "Typecheck",
    command: "bun run typecheck",
    passed: false,
    outcome: "failed",
    exitCode: 2,
    timedOut: false,
    durationMs: 1200,
    outputPreview: "src/app.ts(10,5): error TS2322: Type 'number' is not assignable to type 'string'.",
    logPath: "checks/chk-1-tc.log",
    ranAt: 1000,
    ...overrides,
  };
}

describe("check_fix_prompt", () => {
  test("classifies failed results while excluding passed, skipped, and cancelled items", () => {
    expect(isFailedCheckResult(makeCheckResult({ passed: false }))).toBe(true);
    expect(isFailedCheckResult(makeCheckResult({ passed: false, timedOut: true, outcome: "timed_out" }))).toBe(true);
    expect(isFailedCheckResult(makeCheckResult({ passed: true, outcome: "passed" }))).toBe(false);
    expect(isFailedCheckResult(makeCheckResult({ passed: true, skipped: true, outcome: "skipped" }))).toBe(false);
    expect(isFailedCheckResult(makeCheckResult({ passed: false, cancelled: true, outcome: "cancelled" }))).toBe(false);
  });

  test("formats single and multiple failed check results and flags generated prompts", () => {
    const single = formatCheckFixPrompt([
      makeCheckResult({ passed: true, outcome: "passed" }),
      makeCheckResult(),
    ]);
    expect(single).toContain("请修复检查失败项：**Typecheck**");
    expect(single).toContain("`bun run typecheck`");
    expect(single).toContain("退出码 2");
    expect(single).toContain("TS2322");
    expect(single).toContain(CHECK_FIX_GUIDANCE);
    expect(isGeneratedCheckFixPrompt(single)).toBe(true);

    const multi = formatCheckFixPrompt([
      makeCheckResult(),
      makeCheckResult({
        id: "chk-1-test",
        checkId: "test",
        name: "Unit Tests",
        command: "bun test",
        timedOut: true,
        outcome: "timed_out",
        exitCode: null,
        outputPreview: "x".repeat(2000),
      }),
    ]);
    expect(multi).toContain("请修复以下 2 个检查失败项：");
    expect(multi).toContain("1. **Typecheck**");
    expect(multi).toContain("2. **Unit Tests**（`bun test`，超时）");
    expect(multi).toContain("…\n");
    expect(isGeneratedCheckFixPrompt(multi)).toBe(true);
    expect(isGeneratedCheckFixPrompt("正常用户提问")).toBe(false);
    expect(isGeneratedCheckFixPrompt("请修复以下按钮样式问题")).toBe(false);
  });

  test("returns empty string when no failed results exist", () => {
    expect(formatCheckFixPrompt([makeCheckResult({ passed: true, outcome: "passed" })])).toBe("");
  });
});
