import { QueryClient } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import {
  GENERAL_WORKSPACE_ID,
  type AgentRunRecord,
  type GitObservation,
  type PendingElicitationItem,
  type TaskSummary,
} from "../../src/core/types.ts";
import type { HubStateResponse } from "../../src/web/api.ts";
import {
  clampLightboxScale,
  MAX_LIGHTBOX_SCALE,
  MIN_LIGHTBOX_SCALE,
  nextLightboxRotation,
  stepLightboxScale,
} from "../../src/web/components/mangosteen/AttachmentPreview.tsx";
import { matchesMangosteenQueryScope } from "../../src/web/components/mangosteen/QueryRefreshNotice.tsx";
import { shouldShowTaskListError } from "../../src/web/components/mangosteen/Sidebar.tsx";
import { qk, seedHubOpenTasksCache } from "../../src/web/queries.ts";
import {
  buildElicitationNotification,
  buildRunEndedNotification,
  canDeliverDesktopNotification,
} from "../../src/web/lib/desktopNotifications.ts";
import {
  formatCompactTokens,
  formatCostUsd,
  formatDurationBrief,
  summarizeTaskRuns,
} from "../../src/web/lib/runUsage.ts";
import { countPatchLineStats, DIFF_LINE_WINDOW, indexFilePatches } from "../../src/web/lib/taskDiff.ts";

describe("taskDiff per-file stats and windowing", () => {
  test("counts additions and deletions from patch hunks", () => {
    const body = [
      "@@ -1,4 +1,5 @@",
      " line1",
      "-old2",
      "+new2a",
      "+new2b",
      " line3",
      "-old4",
    ].join("\n");
    expect(countPatchLineStats(body)).toEqual({ additions: 2, deletions: 2 });
    expect(DIFF_LINE_WINDOW).toBe(600);
  });

  test("populates per-file line stats in indexFilePatches", () => {
    const observation: GitObservation = {
      isGitRepo: true,
      head: "abc",
      fingerprint: "abc",
      dirty: true,
      filesScope: "worktree",
      diffBytes: 180,
      diffStatus: "captured",
      diffReason: null,
      diffTruncated: false,
      diff: [
        "diff --git a/src/a.ts b/src/a.ts",
        "index 111..222 100644",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1,2 +1,3 @@",
        " const a = 1;",
        "-export const b = 2;",
        "+export const b = 3;",
        "+export const c = 4;",
      ].join("\n"),
      files: [{ path: "src/a.ts", status: "M", staged: false, unstaged: true }],
      binaryFiles: [],
      omittedFiles: [],
      baselineRequested: null,
      baselineHead: null,
      baselineAvailable: true,
      commits: [],
      capturedAt: Date.now(),
    };
    const patches = indexFilePatches(observation);
    const patch = patches.get("src/a.ts");
    expect(patch?.kind).toBe("text");
    expect(patch?.additions).toBe(2);
    expect(patch?.deletions).toBe(1);
  });
});

describe("QueryRefreshNotice scope matching", () => {
  test("matches hub, current project, and current task queries only", () => {
    const scope = { projectId: "proj-1", taskId: "task-a" };
    expect(matchesMangosteenQueryScope(["hub"], scope)).toBe(true);
    expect(matchesMangosteenQueryScope(["project", "proj-1"], scope)).toBe(true);
    expect(matchesMangosteenQueryScope(["project", "proj-2"], scope)).toBe(false);
    expect(matchesMangosteenQueryScope(["tasks", "proj-1", "open", ""], scope)).toBe(true);
    expect(matchesMangosteenQueryScope(["task", "proj-1", "task-a"], scope)).toBe(true);
    expect(matchesMangosteenQueryScope(["taskDiff", "proj-1", "task-b"], scope)).toBe(false);
    expect(matchesMangosteenQueryScope(["task", "__local__", "task-a"], { projectId: null, taskId: "task-a" })).toBe(true);
  });
});

describe("desktopNotifications helpers", () => {
  test("builds run ended notifications and skips cancelled or summarize runs", () => {
    expect(
      buildRunEndedNotification({
        projectId: "p1",
        taskId: "t1",
        taskTitle: "重构面板",
        runId: "r1",
        action: "turn",
        status: "succeeded",
      }),
    ).toEqual({
      title: "Mangosteen · 任务执行已完成",
      body: "「重构面板」 已完成，等待你查看或继续下一步",
      tag: "mgs-run-r1",
      projectId: "p1",
      taskId: "t1",
    });

    expect(
      buildRunEndedNotification({
        projectId: "p1",
        taskId: "t1",
        runId: "r2",
        action: "review",
        status: "failed",
        error: "exit 1",
      })?.title,
    ).toBe("Mangosteen · 异构审查失败");

    expect(
      buildRunEndedNotification({
        projectId: "p1",
        taskId: "t1",
        runId: "r3",
        action: "summarize",
        status: "succeeded",
      }),
    ).toBeNull();

    expect(
      buildRunEndedNotification({
        projectId: "p1",
        taskId: "t1",
        runId: "r4",
        action: "turn",
        status: "cancelled",
      }),
    ).toBeNull();
  });

  test("builds elicitation notifications and gates delivery on hidden + enabled + granted", () => {
    const item: PendingElicitationItem = {
      elicitationId: "e1",
      runId: "r1",
      root: "/tmp/repo",
      projectId: "p1",
      taskId: "t1",
      action: "turn",
      harness: "codex",
      message: "请选择部署环境",
      fields: [],
      requestedAt: Date.now(),
    };
    const notice = buildElicitationNotification(item, "上线脚本");
    expect(notice.title).toBe("Mangosteen · 需要你确认信息");
    expect(notice.body).toContain("上线脚本");
    expect(notice.body).toContain("请选择部署环境");

    expect(canDeliverDesktopNotification({ enabled: true, hidden: true, permission: "granted" })).toBe(true);
    expect(canDeliverDesktopNotification({ enabled: false, hidden: true, permission: "granted" })).toBe(false);
    expect(canDeliverDesktopNotification({ enabled: true, hidden: false, permission: "granted" })).toBe(false);
    expect(canDeliverDesktopNotification({ enabled: true, hidden: true, permission: "denied" })).toBe(false);
  });
});

describe("AttachmentPreview lightbox transform helpers", () => {
  test("clamps scale within bounds and steps smoothly", () => {
    expect(clampLightboxScale(0.1)).toBe(MIN_LIGHTBOX_SCALE);
    expect(clampLightboxScale(99)).toBe(MAX_LIGHTBOX_SCALE);
    expect(clampLightboxScale(Number.NaN)).toBe(1);
    expect(stepLightboxScale(1, "in")).toBe(1.25);
    expect(stepLightboxScale(1, "out")).toBe(0.8);
    expect(nextLightboxRotation(0)).toBe(90);
    expect(nextLightboxRotation(270)).toBe(0);
  });
});

describe("runUsage summary and formatters", () => {
  test("aggregates duration, tokens, cache hit rate, and costs across runs", () => {
    const baseRun: Omit<AgentRunRecord, "id"> = {
      taskId: "t1",
      action: "turn",
      harness: "codex",
      model: "gpt-5",
      status: "succeeded",
      startedAt: 1000,
      endedAt: 6000,
      exitCode: 0,
      durationMs: 5000,
      logPath: "runs/r1.log",
    };
    const runs: AgentRunRecord[] = [
      {
        ...baseRun,
        id: "r1",
        durationMs: 4200,
        usage: {
          inputTokens: 10000,
          uncachedInputTokens: 4000,
          cacheReadTokens: 6000,
          cacheWriteTokens: 0,
          outputTokens: 2000,
          reasoningTokens: 500,
          totalTokens: 12000,
        },
        cost: {
          apiCostUsd: 0.045,
          equivalentCostUsd: 0.045,
          billingMode: "api",
          costSource: "reported",
          quotaPool: "default",
          currency: "USD",
        },
      },
      {
        ...baseRun,
        id: "r2",
        action: "review",
        durationMs: 8800,
        usage: {
          inputTokens: 10000,
          uncachedInputTokens: 8000,
          cacheReadTokens: 2000,
          cacheWriteTokens: 0,
          outputTokens: 1000,
          reasoningTokens: 0,
          totalTokens: 11000,
        },
        cost: {
          apiCostUsd: 0,
          equivalentCostUsd: 0.02,
          billingMode: "subscription",
          costSource: "estimated",
          quotaPool: "sub",
          currency: "USD",
        },
      },
    ];

    const summary = summarizeTaskRuns(runs);
    expect(summary.runCount).toBe(2);
    expect(summary.totalDurationMs).toBe(13000);
    expect(summary.totalTokens).toBe(23000);
    expect(summary.cacheHitRate).toBeCloseTo(0.4, 5);
    expect(summary.hasCostData).toBe(true);
    expect(summary.hasEstimatedCost).toBe(true);
    expect(summary.totalCostUsd).toBeCloseTo(0.065, 5);

    expect(formatCompactTokens(23000)).toBe("23.0k");
    expect(formatCompactTokens(1_500_000)).toBe("1.50M");
    expect(formatDurationBrief(13000)).toBe("13.0s");
    expect(formatDurationBrief(125000)).toBe("2m 5s");
    expect(formatCostUsd(0.065, true)).toBe("~$0.07");
    expect(formatCostUsd(0.0042, false)).toBe("$0.0042");
  });
});

describe("seedHubOpenTasksCache", () => {
  const makeTask = (id: string, title: string): TaskSummary => ({
    id,
    title,
    status: "open",
    mode: "auto",
    tier: "standard",
    branch: null,
    baseBranch: null,
    branchMode: "main_dir",
    worktreePath: null,
    hasPlan: false,
    messageCount: 1,
    queuedCount: 0,
    checksAllPassed: null,
    reviewVerdict: null,
    hasDelivery: false,
    attentionReason: null,
    diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
    createdAt: 1_000,
    updatedAt: 2_000,
    derivedStatus: "idle",
    isRunning: false,
    waitingElicitationCount: 0,
  });

  test("seeds cold open-task caches without overwriting fresher entries or unsupported/offline nodes", () => {
    const client = new QueryClient();
    const freshTask = makeTask("task-fresh", "最新任务");
    const staleTask = makeTask("task-stale", "旧快照任务");
    const seededGeneral = makeTask("task-gen-1", "通用会话");
    const seededProject = makeTask("task-p1-1", "项目任务");

    client.setQueryData(qk.tasks("proj-existing", "open", ""), { items: [freshTask] });

    const hubState: HubStateResponse = {
      hubMode: true,
      activeProjectId: "proj-1",
      generalWorkspace: {
        id: GENERAL_WORKSPACE_ID,
        kind: "general",
        name: "通用会话",
        openCount: 1,
        attentionCount: 0,
        runningCount: 0,
        openTasks: [seededGeneral],
      },
      projects: [
        {
          id: "proj-1",
          name: "Project 1",
          root: "/tmp/p1",
          initialized: true,
          isGitRepo: true,
          openCount: 1,
          attentionCount: 0,
          runningCount: 0,
          openTasks: [seededProject],
          nodeOnline: true,
        },
        {
          id: "proj-existing",
          name: "Existing",
          root: "/tmp/p2",
          initialized: true,
          isGitRepo: true,
          openCount: 1,
          attentionCount: 0,
          runningCount: 0,
          openTasks: [staleTask],
          nodeOnline: true,
        },
        {
          id: "remote::legacy",
          name: "Legacy Remote",
          root: "/tmp/p3",
          initialized: true,
          isGitRepo: true,
          openCount: 2,
          attentionCount: 0,
          runningCount: 0,
          nodeOnline: true,
        },
        {
          id: "remote::offline",
          name: "Offline Remote",
          root: "/tmp/p4",
          initialized: true,
          isGitRepo: true,
          openCount: 0,
          attentionCount: 0,
          runningCount: 0,
          openTasks: [staleTask],
          nodeOnline: false,
        },
      ],
      harnesses: [],
      outputLanguage: "zh-CN",
      activeRuns: [],
      pendingElicitations: [],
      cooldownCount: 0,
    };

    seedHubOpenTasksCache(hubState, client);

    expect(client.getQueryData(qk.tasks(GENERAL_WORKSPACE_ID, "open", ""))).toEqual({ items: [seededGeneral] });
    expect(client.getQueryState(qk.tasks(GENERAL_WORKSPACE_ID, "open", ""))?.dataUpdatedAt).toBe(0);
    expect(client.getQueryData(qk.tasks("proj-1", "open", ""))).toEqual({ items: [seededProject] });
    expect(client.getQueryState(qk.tasks("proj-1", "open", ""))?.dataUpdatedAt).toBe(0);
    expect(client.getQueryData(qk.tasks("proj-existing", "open", ""))).toEqual({ items: [freshTask] });
    expect(client.getQueryState(qk.tasks("proj-existing", "open", ""))?.dataUpdatedAt).toBeGreaterThan(0);
    expect(client.getQueryData(qk.tasks("remote::legacy", "open", ""))).toBeUndefined();
    expect(client.getQueryData(qk.tasks("remote::offline", "open", ""))).toBeUndefined();
  });

  test("shouldShowTaskListError surfaces refresh failures even when cold cache was pre-seeded (dataUpdatedAt === 0)", () => {
    expect(shouldShowTaskListError({ isError: true, hasData: false, dataUpdatedAt: 0 })).toBe(true);
    expect(shouldShowTaskListError({ isError: true, hasData: true, dataUpdatedAt: 0 })).toBe(true);
    expect(shouldShowTaskListError({ isError: true, hasData: true, dataUpdatedAt: 1_700_000_000_000 })).toBe(false);
    expect(shouldShowTaskListError({ isError: false, hasData: true, dataUpdatedAt: 0 })).toBe(false);
  });
});
