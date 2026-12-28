import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SCHEMA_VERSION, type AgentRunRecord, type TaskDetail, type TaskState } from "../../src/core/types.ts";
import type { HubStateResponse } from "../../src/web/api.ts";
import { TaskRecoveryBanner } from "../../src/web/components/mangosteen/TaskRecoveryBanner.tsx";

function makeReviewRun(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: "run-rev-1",
    taskId: "task-12345678",
    action: "review",
    harness: "codex",
    model: "gpt-5.4",
    status: "failed",
    failureCategory: "rate_limit",
    errorSummary: "触发模型限流（429）",
    dispatchReason: "slash_review",
    startedAt: 1000,
    endedAt: 2000,
    exitCode: 1,
    durationMs: 1000,
    logPath: "runs/run-rev-1.log",
    reviewInput: {
      sourceMessageId: "msg-rev-1",
      codeTreeHash: "a".repeat(64),
      baselineHead: "b".repeat(40),
      baseBranchHead: "c".repeat(40),
      nativeReadOnly: true,
      snapshot: {
        runId: "run-rev-1",
        commit: "d".repeat(40),
        manifestHash: "e".repeat(64),
        requirements: "f".repeat(64),
        scope: "1".repeat(64),
        coverage: "full",
      },
    },
    ...overrides,
  };
}

function makeTaskDetail(
  runs: AgentRunRecord[],
  opts: {
    attentionReason?: string | null;
    nativeReviewTargets?: TaskDetail["nativeReviewTargets"];
    recoveryTarget?: TaskDetail["recoveryTarget"];
  } = {},
): TaskDetail {
  const state: TaskState = {
    schemaVersion: SCHEMA_VERSION,
    id: "task-12345678",
    title: "Review recovery UI",
    status: "open",
    revision: 3,
    mode: "auto",
    tier: "standard",
    worktree: {
      enabled: true,
      branchMode: "spawn",
      branchOwned: true,
      path: "/tmp/wt",
      branch: "task/test",
      baseBranch: "main",
      baseHead: "c".repeat(40),
    },
    messages: [],
    queuedTurns: [],
    runs,
    providerSessions: {},
    latestChecks: null,
    latestReview: null,
    delivery: null,
    attachments: [],
    attentionReason: opts.attentionReason === undefined ? "触发模型限流（429）" : opts.attentionReason,
    compactedSummary: null,
    createdAt: 1000,
    updatedAt: 2000,
  };
  return {
    state,
    derivedStatus: state.attentionReason ? "needs_attention" : "idle",
    planMarkdown: null,
    diffStats: { additions: 1, deletions: 0, filesChanged: 1 },
    checksStale: false,
    reviewStale: false,
    checksBaseDrifted: false,
    reviewBaseDrifted: false,
    behindCommits: 0,
    currentBaseBranchHead: "c".repeat(40),
    currentCodeTreeHash: "a".repeat(64),
    isRunning: false,
    waitingElicitationCount: 0,
    ...(opts.nativeReviewTargets !== undefined ? { nativeReviewTargets: opts.nativeReviewTargets } : {}),
    ...(opts.recoveryTarget !== undefined ? { recoveryTarget: opts.recoveryTarget } : {}),
  };
}

function makeHubState(): HubStateResponse {
  return {
    harnesses: [
      {
        id: "codex",
        label: "Codex",
        subscription: "test",
        installed: true,
        executable: "/usr/bin/codex",
        defaultModel: "gpt-5.4",
        models: [
          { id: "gpt-5.4", label: "gpt-5.4", tier: "sota", source: "detected" },
          { id: "gpt-5.4-mini", label: "gpt-5.4-mini", tier: "fast", source: "detected" },
        ],
        detectedAt: 1000,
      },
      {
        id: "agy",
        label: "Antigravity",
        subscription: "test",
        installed: true,
        executable: "/usr/bin/agy",
        defaultModel: "gemini-3.1-pro-high",
        models: [{ id: "gemini-3.1-pro-high", label: "gemini-3.1-pro-high", tier: "sota", source: "detected" }],
        detectedAt: 1000,
      },
    ],
    projects: [],
    activeCooldowns: [],
    poolCooldowns: [],
  } as unknown as HubStateResponse;
}

describe("TaskRecoveryBanner review recovery UI states", () => {
  test("shows unavailable notice and hides retry/switch buttons for legacy failed review without reviewInput", () => {
    const detail = makeTaskDetail([makeReviewRun({ reviewInput: undefined })], {
      nativeReviewTargets: [
        { harness: "codex", model: "gpt-5.4" },
        { harness: "codex", model: "gpt-5.4-mini" },
      ],
    });
    const html = renderToStaticMarkup(
      createElement(TaskRecoveryBanner, {
        projectId: "proj-1",
        detail,
        hub: makeHubState(),
        isBusy: false,
        onViewDiff: () => {},
      }),
    );
    expect(html).toContain("原审查版本不可用，请使用 /review 审查当前版本。");
    expect(html).not.toContain('data-testid="recovery-continue-btn"');
    expect(html).not.toContain('data-testid="recovery-switch-model-btn"');
  });

  test("shows unavailable notice and hides retry/switch buttons for rewound failed review", () => {
    const detail = makeTaskDetail([makeReviewRun({ rewound: true })], {
      nativeReviewTargets: [
        { harness: "codex", model: "gpt-5.4" },
        { harness: "codex", model: "gpt-5.4-mini" },
      ],
    });
    const html = renderToStaticMarkup(
      createElement(TaskRecoveryBanner, {
        projectId: "proj-1",
        detail,
        hub: makeHubState(),
        isBusy: false,
        onViewDiff: () => {},
      }),
    );
    expect(html).toContain("原审查版本不可用，请使用 /review 审查当前版本。");
    expect(html).not.toContain('data-testid="recovery-continue-btn"');
    expect(html).not.toContain('data-testid="recovery-switch-model-btn"');
  });

  test("hides 换模型审查 when nativeReviewTargets is empty while preserving 重试审查", () => {
    const detail = makeTaskDetail([makeReviewRun()], {
      nativeReviewTargets: [],
    });
    const html = renderToStaticMarkup(
      createElement(TaskRecoveryBanner, {
        projectId: "proj-1",
        detail,
        hub: makeHubState(),
        isBusy: false,
        onViewDiff: () => {},
      }),
    );
    expect(html).toContain('data-testid="recovery-continue-btn"');
    expect(html).toContain("重试审查");
    expect(html).not.toContain('data-testid="recovery-switch-model-btn"');
    expect(html).not.toContain("换模型审查");
  });

  test("shows 换模型审查 when another nativeReviewTarget is available", () => {
    const detail = makeTaskDetail([makeReviewRun()], {
      nativeReviewTargets: [
        { harness: "codex", model: "gpt-5.4" },
        { harness: "codex", model: "gpt-5.4-mini" },
      ],
      recoveryTarget: { harness: "codex", model: "gpt-5.4-mini" },
    });
    const html = renderToStaticMarkup(
      createElement(TaskRecoveryBanner, {
        projectId: "proj-1",
        detail,
        hub: makeHubState(),
        isBusy: false,
        onViewDiff: () => {},
      }),
    );
    expect(html).toContain('data-testid="recovery-continue-btn"');
    expect(html).toContain('data-testid="recovery-switch-model-btn"');
    expect(html).toContain("换模型审查");
    expect(html).toContain("gpt-5.4-mini");
  });

  test("shows 重试审查 and 换模型审查 for direct-mode failed review without snapshot", () => {
    const directRun = makeReviewRun({
      reviewInput: {
        sourceMessageId: "msg-rev-1",
        codeTreeHash: "a".repeat(64),
        baselineHead: "b".repeat(40),
        baseBranchHead: "c".repeat(40),
        nativeReadOnly: true,
      },
    });
    const detail = makeTaskDetail([directRun], {
      nativeReviewTargets: [
        { harness: "codex", model: "gpt-5.4" },
        { harness: "codex", model: "gpt-5.4-mini" },
      ],
      recoveryTarget: { harness: "codex", model: "gpt-5.4-mini" },
    });
    const html = renderToStaticMarkup(
      createElement(TaskRecoveryBanner, {
        projectId: "proj-1",
        detail,
        hub: makeHubState(),
        isBusy: false,
        onViewDiff: () => {},
      }),
    );
    expect(html).toContain('data-testid="recovery-continue-btn"');
    expect(html).toContain('data-testid="recovery-switch-model-btn"');
    expect(html).not.toContain("原审查版本不可用");
  });

  test("renders nothing after a cancelled retry when attentionReason is cleared", () => {
    const detail = makeTaskDetail(
      [
        makeReviewRun(),
        makeReviewRun({
          id: "run-rev-2",
          status: "cancelled",
          failureCategory: undefined,
          errorSummary: "已手动停止",
          reviewRetry: {
            retryOfRunId: "run-rev-1",
            idempotencyKey: "retry-1",
            requestHash: "e".repeat(64),
          },
        }),
      ],
      { attentionReason: null },
    );
    const html = renderToStaticMarkup(
      createElement(TaskRecoveryBanner, {
        projectId: "proj-1",
        detail,
        hub: makeHubState(),
        isBusy: false,
        onViewDiff: () => {},
      }),
    );
    expect(html).toBe("");
  });
});
