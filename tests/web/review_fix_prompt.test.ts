import { describe, expect, test } from "bun:test";
import { isGeneratedReviewFixPrompt, REVIEW_FIX_GUIDANCE } from "../../src/core/review_fix_prompt.ts";
import type { ReviewFinding } from "../../src/core/types.ts";
import { formatReviewFixPrompt } from "../../src/web/lib/reviewFixPrompt.ts";

describe("formatReviewFixPrompt", () => {
  test("returns empty string for empty findings", () => {
    expect(formatReviewFixPrompt([])).toBe("");
  });

  test("formats a single finding with detail, suggestion, and anti-over-engineering guidance", () => {
    const finding: ReviewFinding = {
      id: "F-1",
      severity: "high",
      title: "空指针风险",
      detail: "当 user 为空时直接访问 user.id 会抛异常",
      suggestion: "补充空值守卫并返回默认提示",
      files: ["src/a.ts", "src/b.ts"],
    };

    const prompt = formatReviewFixPrompt([finding]);
    expect(prompt).toBe(
      [
        "请修复审查中指出的问题 [F-1] 空指针风险（涉及文件：src/a.ts, src/b.ts）：",
        "问题说明：当 user 为空时直接访问 user.id 会抛异常",
        "修复建议：补充空值守卫并返回默认提示",
        "",
        REVIEW_FIX_GUIDANCE,
      ].join("\n"),
    );
    expect(isGeneratedReviewFixPrompt(prompt)).toBe(true);
  });

  test("formats a single finding concisely when only suggestion is present", () => {
    const finding: ReviewFinding = {
      id: "F-2",
      severity: "medium",
      title: "缺少超时配置",
      suggestion: "给 fetch 请求增加 10s AbortSignal 超时",
    };

    expect(formatReviewFixPrompt([finding])).toBe(
      `请修复审查中指出的问题 [F-2] 缺少超时配置：给 fetch 请求增加 10s AbortSignal 超时\n\n${REVIEW_FIX_GUIDANCE}`,
    );
  });

  test("formats multiple findings into one numbered batch fix prompt with guidance", () => {
    const findings: ReviewFinding[] = [
      {
        id: "F-1",
        severity: "high",
        title: "并发竞态导致重复写入",
        detail: "两个并发请求同时读改写文件会互相覆盖",
        suggestion: "使用项目锁串行化写入",
        files: ["src/core/task_store.ts"],
      },
      {
        id: "F-2",
        severity: "medium",
        title: "错误提示未脱敏",
        suggestion: "移除堆栈路径信息",
        files: ["src/server/shared.ts"],
      },
      {
        id: "F-3",
        severity: "low",
        title: "未使用的导出",
        detail: "helperFn 未在任何位置引用",
      },
    ];

    const prompt = formatReviewFixPrompt(findings);
    expect(prompt).toBe(
      [
        "请一并修复异构审查中指出的以下 3 个问题：",
        "",
        "1. [high] [F-1] 并发竞态导致重复写入（涉及文件：src/core/task_store.ts）",
        "   问题说明：两个并发请求同时读改写文件会互相覆盖",
        "   修复建议：使用项目锁串行化写入",
        "2. [medium] [F-2] 错误提示未脱敏（涉及文件：src/server/shared.ts）",
        "   修复建议：移除堆栈路径信息",
        "3. [low] [F-3] 未使用的导出",
        "   问题说明：helperFn 未在任何位置引用",
        "",
        REVIEW_FIX_GUIDANCE,
      ].join("\n"),
    );
    expect(isGeneratedReviewFixPrompt(prompt)).toBe(true);
    expect(isGeneratedReviewFixPrompt("请把默认超时改成 30 秒")).toBe(false);
  });
});
