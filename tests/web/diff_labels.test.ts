import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SCHEMA_VERSION, type AgentRunRecord, type TaskDetail, type TaskState } from "../../src/core/types.ts";
import {
  DIFF_COPY,
  DIFF_MINUS_SIGN,
  DIFF_SURFACE_TITLE,
  formatDiffPillTitle,
  formatDiffStatsDelta,
  formatDiffTabTitle,
  formatFileStatusLabel,
  resolveDiffComparison,
  resolveDiffEmptyState,
  resolveDiffScopeStats,
  resolveFileLineStats,
  TOOL_PATCH_COMPARISON,
} from "../../src/web/lib/diffLabels.ts";
import { TaskRecoveryBanner } from "../../src/web/components/mangosteen/TaskRecoveryBanner.tsx";

describe("diffLabels comparison naming", () => {
  test("formats spawn worktree comparison unambiguously as 基准 base → 当前 branch · 工作区", () => {
    const cmp = resolveDiffComparison({
      baseBranch: "main",
      branch: "task/a1b2c3",
      branchMode: "spawn",
      isWorktree: true,
      taskStatus: "open",
    });
    expect(cmp.baseRole).toBe("基准");
    expect(cmp.baseLabel).toBe("main");
    expect(cmp.candidateRole).toBe("当前");
    expect(cmp.candidateLabel).toBe("task/a1b2c3 · 工作区");
    expect(cmp.directionLabel).toBe("基准 main → 当前 task/a1b2c3 · 工作区");
    expect(cmp.ariaLabel).toContain("从基准 main 到当前 task/a1b2c3 · 工作区");
  });

  test("formats main_dir / same-branch comparison without repeating branch name", () => {
    const cmp = resolveDiffComparison({
      baseBranch: "main",
      branch: "main",
      branchMode: "main_dir",
      isWorktree: false,
      taskStatus: "open",
    });
    expect(cmp.directionLabel).toBe("基准 main → 当前 工作区");
    expect(cmp.compactLabel).toBe("main → 工作区");
  });

  test("formats closed delivered task as 基准 base → 快照 已交付 <shortHash>", () => {
    const cmp = resolveDiffComparison({
      baseBranch: "release/v2",
      branch: "task/999",
      taskStatus: "closed",
      deliveryCommitShortHash: "abcdef123456",
    });
    expect(cmp.candidateRole).toBe("快照");
    expect(cmp.candidateLabel).toBe("已交付 abcdef1");
    expect(cmp.directionLabel).toBe("基准 release/v2 → 快照 已交付 abcdef1");
  });

  test("falls back to short baseHead or 基线版本 when baseBranch is missing", () => {
    const withHead = resolveDiffComparison({
      baseBranch: null,
      baseHead: "1234567890abcdef",
      branch: null,
    });
    expect(withHead.baseLabel).toBe("HEAD 1234567");
    expect(withHead.directionLabel).toBe("基准 HEAD 1234567 → 当前 工作区");

    const bare = resolveDiffComparison(null);
    expect(bare.baseLabel).toBe("基线版本");
    expect(bare.directionLabel).toBe("基准 基线版本 → 当前 工作区");
  });

  test("defines distinct single-tool comparison label (编辑前 → 编辑后)", () => {
    expect(TOOL_PATCH_COMPARISON.compactLabel).toBe("编辑前 → 编辑后");
    expect(TOOL_PATCH_COMPARISON.directionLabel).toBe("单次变更 · 编辑前 → 编辑后");
  });
});

describe("diffLabels scope stats and empty states", () => {
  test("aligns displayed file count with total scope and handles partial truncated lists", () => {
    const full = resolveDiffScopeStats({
      stats: { filesChanged: 4, additions: 25, deletions: 7 },
      displayedFilesCount: 4,
      filesTruncated: false,
    });
    expect(full.fileCountLabel).toBe("4 个文件");
    expect(full.additionsLabel).toBe("+25");
    expect(full.deletionsLabel).toBe(`${DIFF_MINUS_SIGN}7`);
    expect(full.hasChanges).toBe(true);
    expect(full.isFileListPartial).toBe(false);

    const partial = resolveDiffScopeStats({
      stats: { filesChanged: 120, additions: 400, deletions: 80 },
      displayedFilesCount: 100,
      filesTruncated: true,
    });
    expect(partial.isFileListPartial).toBe(true);
    expect(partial.totalFiles).toBe(120);
    expect(partial.displayedFiles).toBe(100);
    expect(partial.fileCountLabel).toBe("已显示 100 / 120 个文件");

    const empty = resolveDiffScopeStats({
      stats: { filesChanged: 0, additions: 0, deletions: 0 },
      displayedFilesCount: 0,
    });
    expect(empty.hasChanges).toBe(false);
    expect(empty.fileCountLabel).toBe("0 个文件");
  });

  test("resolves per-file line stats from server numstat or parsed text patch fallback", () => {
    // Truncated tracked file: server numstat wins even when patch is omitted
    expect(resolveFileLineStats({ additions: 14, deletions: 3 }, null)).toEqual({
      additions: 14,
      deletions: 3,
      hasStats: true,
    });
    // Untracked file: numstat may be 0/undefined while synthetic patch has text stats
    expect(
      resolveFileLineStats({ additions: 0, deletions: 0 }, { kind: "text", additions: 650, deletions: 0 }),
    ).toEqual({
      additions: 650,
      deletions: 0,
      hasStats: true,
    });
    // Binary file with no numeric stats
    expect(resolveFileLineStats({}, { kind: "binary", additions: 0, deletions: 0 })).toBeNull();
  });

  test("builds consistent empty and unavailable state copy with comparison context", () => {
    const comparison = resolveDiffComparison({ baseBranch: "main", branch: "task/demo" });
    const empty = resolveDiffEmptyState({ diffStatus: "empty", comparison });
    expect(empty).toEqual({
      kind: "empty",
      title: DIFF_COPY.emptyTitle,
      description: "当前范围（基准 main → 当前 task/demo · 工作区）内没有文件变更",
    });

    const unavailable = resolveDiffEmptyState({
      diffStatus: "unavailable",
      diffReason: "工作区目录不存在",
      comparison,
    });
    expect(unavailable).toEqual({
      kind: "unavailable",
      title: DIFF_COPY.unavailableTitle,
      description: "工作区目录不存在",
    });
  });

  test("formats tab title, header pill title, delta, and file status labels consistently", () => {
    const cmp = resolveDiffComparison({ baseBranch: "main", branch: "feat/x" });
    const stats = resolveDiffScopeStats({ stats: { filesChanged: 2, additions: 10, deletions: 3 } });
    expect(formatDiffTabTitle(stats, cmp)).toBe(
      `${DIFF_SURFACE_TITLE}（2 个文件，+10 ${DIFF_MINUS_SIGN}3） · 基准 main → 当前 feat/x · 工作区`,
    );
    expect(formatDiffPillTitle(stats, cmp)).toBe(
      `查看${DIFF_SURFACE_TITLE} · 基准 main → 当前 feat/x · 工作区 · 2 个文件，新增 10 行，删除 3 行`,
    );
    expect(formatDiffStatsDelta(8, 2).inlineLabel).toBe(`+8 ${DIFF_MINUS_SIGN}2`);
    expect(formatFileStatusLabel("A")).toBe("新增");
    expect(formatFileStatusLabel("??")).toBe("新增");
    expect(formatFileStatusLabel("M")).toBe("修改");
    expect(formatFileStatusLabel("D")).toBe("删除");
    expect(formatFileStatusLabel("R100")).toBe("重命名");
  });

  test("TaskRecoveryBanner interrupted diff badge uses unified file count and Unicode minus", () => {
    const interruptedRun: AgentRunRecord = {
      id: "run-int-1",
      taskId: "task-int-1",
      action: "turn",
      harness: "codex",
      model: "gpt-5.4",
      status: "failed",
      failureCategory: "hub_interrupted",
      startedAt: 1000,
      endedAt: 2000,
      exitCode: 1,
      durationMs: 1000,
      logPath: "runs/run-int-1.log",
    };
    const state: TaskState = {
      schemaVersion: SCHEMA_VERSION,
      id: "task-int-1",
      title: "Interrupted task",
      status: "open",
      revision: 1,
      mode: "auto",
      tier: "standard",
      worktree: {
        enabled: true,
        branchMode: "spawn",
        branchOwned: true,
        path: "/tmp/wt",
        branch: "task/int",
        baseBranch: "main",
        baseHead: "a".repeat(40),
      },
      messages: [],
      queuedTurns: [],
      runs: [interruptedRun],
      providerSessions: {},
      latestChecks: null,
      latestReview: null,
      delivery: null,
      attachments: [],
      attentionReason: "Hub 重启导致中断",
      compactedSummary: null,
      createdAt: 1000,
      updatedAt: 2000,
    };
    const detail: TaskDetail = {
      state,
      derivedStatus: "needs_attention",
      planMarkdown: null,
      diffStats: { additions: 12, deletions: 4, filesChanged: 3 },
      checksStale: false,
      reviewStale: false,
      checksBaseDrifted: false,
      reviewBaseDrifted: false,
      behindCommits: 0,
      currentBaseBranchHead: "a".repeat(40),
      currentCodeTreeHash: "b".repeat(64),
      isRunning: false,
      waitingElicitationCount: 0,
    };
    const html = renderToStaticMarkup(
      createElement(TaskRecoveryBanner, {
        projectId: "proj-1",
        detail,
        isBusy: false,
        onViewDiff: () => {},
      }),
    );
    expect(html).toContain(`3 个文件 · +12 ${DIFF_MINUS_SIGN}4`);
  });
});
