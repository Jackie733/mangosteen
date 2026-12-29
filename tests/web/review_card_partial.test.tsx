import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReviewReport, TaskDetail, TaskMessage } from "../../src/core/types.ts";
import { ChecksTab } from "../../src/web/components/mangosteen/ChecksTab.tsx";
import { ReviewCard } from "../../src/web/components/mangosteen/ReviewCard.tsx";

function makeReviewReport(overrides: Partial<ReviewReport> = {}): ReviewReport {
  return {
    id: "rev-1",
    reviewerHarness: "codex",
    reviewerModel: "gpt-5",
    verdict: "block",
    summary: "Found critical security issue",
    markdown: "Found critical security issue",
    reviewedAt: Date.now(),
    reviewedCodeTreeHash: "tree-abc",
    reviewedBaseBranchHead: "base-123",
    evidence: {
      dispatchSeq: 1,
      baselineHead: "a".repeat(40),
      requirements: "b".repeat(64),
      scope: "c".repeat(64),
      coverage: "partial",
    },
    ...overrides,
  };
}

function makeMessage(report: ReviewReport): TaskMessage {
  return {
    id: "msg-rev-1",
    role: "reviewer",
    at: Date.now(),
    text: report.summary,
    reviewReport: report,
  };
}

describe("ReviewCard & ChecksTab partial + block rendering", () => {
  test("ReviewCard renders BOTH 部分覆盖 and 建议修复 badges with destructive tone for partial + block", () => {
    const report = makeReviewReport({ verdict: "block" });
    const html = renderToStaticMarkup(
      <ReviewCard
        projectId="proj-1"
        taskId="task-12345"
        msg={makeMessage(report)}
        report={report}
        onAskFixFindings={() => {}}
      />,
    );
    expect(html).toContain('data-testid="review-partial-badge-msg-rev-1"');
    expect(html).toContain("部分覆盖");
    expect(html).toContain('data-testid="review-verdict-badge-msg-rev-1"');
    expect(html).toContain("建议修复");
    expect(html).toContain("before:bg-[var(--status-danger-raw)]");
    expect(html).toContain("text-[var(--status-danger-text)]");
  });

  test("ReviewCard renders BOTH 部分覆盖 and 存在关注点 for partial + concern", () => {
    const report = makeReviewReport({ verdict: "concern" });
    const html = renderToStaticMarkup(
      <ReviewCard
        projectId="proj-1"
        taskId="task-12345"
        msg={makeMessage(report)}
        report={report}
        onAskFixFindings={() => {}}
      />,
    );
    expect(html).toContain("部分覆盖");
    expect(html).toContain("关注点");
    expect(html).toContain("before:bg-[var(--status-warning-raw)]");
  });

  test("ReviewCard suppresses green 通过 badge for partial + pass while showing 部分覆盖", () => {
    const report = makeReviewReport({ verdict: "pass", summary: "No issues in inspected subset" });
    const html = renderToStaticMarkup(
      <ReviewCard
        projectId="proj-1"
        taskId="task-12345"
        msg={makeMessage(report)}
        report={report}
        onAskFixFindings={() => {}}
      />,
    );
    expect(html).toContain('data-testid="review-partial-badge-msg-rev-1"');
    expect(html).toContain("部分覆盖");
    expect(html).not.toContain('data-testid="review-verdict-badge-msg-rev-1"');
    expect(html).not.toContain(">通过<");
    expect(html).toContain("before:bg-[var(--status-warning-raw)]");
  });

  test("ReviewCard renders standard full pass and full block without 部分覆盖", () => {
    const fullPass = makeReviewReport({
      verdict: "pass",
      evidence: {
        dispatchSeq: 1,
        baselineHead: "a".repeat(40),
        requirements: "b".repeat(64),
        scope: "c".repeat(64),
        coverage: "full",
      },
    });
    const passHtml = renderToStaticMarkup(
      <ReviewCard
        projectId="proj-1"
        taskId="task-12345"
        msg={makeMessage(fullPass)}
        report={fullPass}
        onAskFixFindings={() => {}}
      />,
    );
    expect(passHtml).not.toContain("部分覆盖");
    expect(passHtml).toContain("通过");
    expect(passHtml).toContain("before:bg-[var(--status-success-raw)]");
  });

  test("ChecksTab surfaces 部分覆盖 + 建议修复 instead of 无适用结论 when current version has a partial blocking review", () => {
    const partialBlock = makeReviewReport({ verdict: "block", summary: "SQL injection in API handler" });
    const detail: TaskDetail = {
      state: {
        schemaVersion: 7,
        id: "task-12345",
        title: "Test task",
        status: "open",
        revision: 1,
        mode: "auto",
        tier: "standard",
        worktree: {
          enabled: true,
          path: "/tmp/wt",
          branch: "task/12345",
          baseBranch: "main",
          baseHead: "a".repeat(40),
        },
        messages: [makeMessage(partialBlock)],
        queuedTurns: [],
        runs: [],
        providerSessions: {},
        latestChecks: null,
        latestReview: null,
        delivery: null,
        attachments: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      derivedStatus: "ready_to_deliver",
      planMarkdown: null,
      diffStats: { additions: 10, deletions: 2, filesChanged: 1 },
      checksStale: false,
      reviewStale: true,
      currentCodeTreeHash: "tree-abc",
      currentBaseBranchHead: "base-123",
      isRunning: false,
      waitingElicitationCount: 0,
    };

    const html = renderToStaticMarkup(
      <ChecksTab
        projectId="proj-1"
        taskId="task-12345"
        detail={detail}
        preview={{ taskId: "task-12345", state: "stopped" }}
        previewCommand={undefined}
        harnesses={[]}
        reviewerTarget={null}
        isClosed={false}
        busyAction={null}
        onRunChecks={() => {}}
        onRunReview={() => {}}
        onChangeReviewer={() => {}}
        onStartPreview={() => {}}
        onStopPreview={() => {}}
      />,
    );
    expect(html).toContain('data-testid="checks-tab-partial-review-badge"');
    expect(html).toContain("部分覆盖");
    expect(html).toContain('data-testid="checks-tab-partial-block-badge"');
    expect(html).toContain("建议修复");
    expect(html).toContain("SQL injection in API handler");
    expect(html).not.toContain("无适用结论");
  });
});
