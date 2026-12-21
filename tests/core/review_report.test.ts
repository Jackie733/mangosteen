import { describe, expect, test } from "bun:test";
import {
  formatReviewReportMarkdown,
  isReviewMarkdownSubstantive,
  stripReviewVerdictPrefix,
} from "../../src/core/review_report.ts";
import type { ReviewReport } from "../../src/core/types.ts";
import { validateReviewReport } from "../../src/core/validate/task.ts";

function makeBaseReport(overrides: Partial<ReviewReport> = {}): ReviewReport {
  return {
    id: "rev-test01",
    reviewerHarness: "codex",
    reviewerModel: "gpt-6.2-sol",
    verdict: "block",
    summary: "存在高危权限绕过风险。",
    markdown: "",
    reviewedCodeTreeHash: "hash-1",
    reviewedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("review_report helpers", () => {
  test("stripReviewVerdictPrefix removes redundant verdict markers while preserving content", () => {
    expect(stripReviewVerdictPrefix("结论 block。公开文章可能暴露私密图片。")).toBe("公开文章可能暴露私密图片。");
    expect(stripReviewVerdictPrefix("**结论** `block`。公开文章可能暴露私密图片。")).toBe("公开文章可能暴露私密图片。");
    expect(stripReviewVerdictPrefix("Verdict: concern — Missing validation")).toBe("Missing validation");
    expect(stripReviewVerdictPrefix("公开文章可能暴露私密图片。")).toBe("公开文章可能暴露私密图片。");
    expect(stripReviewVerdictPrefix("结论 block")).toBe("结论 block");
  });

  test("isReviewMarkdownSubstantive distinguishes redundant vs extra markdown prose", () => {
    expect(isReviewMarkdownSubstantive({ summary: "存在风险", markdown: "" })).toBe(false);
    expect(isReviewMarkdownSubstantive({ summary: "存在风险", markdown: "结论 block。存在风险" })).toBe(false);
    expect(
      isReviewMarkdownSubstantive({
        summary: "存在风险",
        verificationNote: "类型检查通过",
        markdown: "存在风险\n\n类型检查通过",
      }),
    ).toBe(false);
    expect(
      isReviewMarkdownSubstantive({
        summary: "存在风险",
        markdown: "详细背景分析，附带 [plan.md](plan.md) 链接。",
      }),
    ).toBe(true);
  });

  test("formatReviewReportMarkdown produces clean single-source markdown for structured and pass reports", () => {
    const structured = makeBaseReport({
      summary: "结论 block。公开页存在私密数据泄露。",
      verificationNote: "npm run test 通过，工作树无修改。",
      markdown: "旧版重复的 F-1 列表...",
      findings: [
        {
          id: "F-1",
          severity: "high",
          title: "公开页暴露私密图片",
          detail: "发布时继承了已移除附件。",
          suggestion: "按当前正文引用过滤附件。",
          files: ["worker/publish.ts", "worker/reading.ts"],
        },
        {
          id: "F-2",
          severity: "medium",
          title: "缓存窗口偏长",
          disposition: "waived",
        },
      ],
    });
    const rendered = formatReviewReportMarkdown(structured);
    expect(rendered).toContain("**代码审查 · 建议修复**：公开页存在私密数据泄露。");
    expect(rendered).toContain("- **[高] [F-1] 公开页暴露私密图片**");
    expect(rendered).toContain("建议：按当前正文引用过滤附件。");
    expect(rendered).toContain("`worker/publish.ts` · `worker/reading.ts`");
    expect(rendered).toContain("- **[中] [F-2] 缓存窗口偏长**（已忽略）");
    expect(rendered).toContain("npm run test 通过，工作树无修改。");
    expect(rendered).not.toContain("旧版重复的 F-1 列表");

    const passReport = makeBaseReport({
      verdict: "pass",
      summary: "改动干净，未发现阻塞或显著缺陷。",
      verificationNote: "bun run typecheck 通过。",
      markdown: "",
    });
    const passRendered = formatReviewReportMarkdown(passReport);
    expect(passRendered).toContain("**代码审查 · 通过**：改动干净，未发现阻塞或显著缺陷。");
    expect(passRendered).toContain("bun run typecheck 通过。");

    // Non-redundant cross-cutting markdown is preserved alongside structured findings.
    const withCrossCuttingNote = makeBaseReport({
      summary: "存在 1 项权限缺陷。",
      markdown: "跨模块说明：本次同时调整了 [plan.md](plan.md) 中的缓存策略。",
      findings: [
        {
          id: "F-1",
          severity: "high",
          title: "缺少鉴权检查",
          files: ["src/auth.ts"],
        },
      ],
    });
    const crossRendered = formatReviewReportMarkdown(withCrossCuttingNote);
    expect(crossRendered).toContain("**代码审查 · 建议修复**：存在 1 项权限缺陷。");
    expect(crossRendered).toContain("跨模块说明：本次同时调整了 [plan.md](plan.md) 中的缓存策略。");
    expect(crossRendered).toContain("- **[高] [F-1] 缺少鉴权检查**");

    // Passing review with cross-cutting markdown preserves BOTH summary conclusion and markdown note.
    const passWithNote = makeBaseReport({
      verdict: "pass",
      summary: "所有改动均已通过检查。",
      markdown: "部署提示：上线后请观察缓存命中率。",
      verificationNote: "bun test 通过。",
    });
    const passWithNoteRendered = formatReviewReportMarkdown(passWithNote);
    expect(passWithNoteRendered).toContain("**代码审查 · 通过**：所有改动均已通过检查。");
    expect(passWithNoteRendered).toContain("部署提示：上线后请观察缓存命中率。");
    expect(passWithNoteRendered).toContain("bun test 通过。");
  });

  test("validateReviewReport accepts optional verificationNote and rejects invalid values", () => {
    const valid = makeBaseReport({ verificationNote: "bun test 通过，工作树无修改。" });
    expect(validateReviewReport(valid).verificationNote).toBe("bun test 通过，工作树无修改。");

    expect(() =>
      validateReviewReport({
        ...valid,
        verificationNote: 123,
      }),
    ).toThrow("reviewReport 字段损坏");
  });
});
