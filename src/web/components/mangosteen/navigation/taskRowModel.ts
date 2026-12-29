import {
  GENERAL_WORKSPACE_ID,
  type TaskDerivedStatus,
  type TaskSummary,
} from "../../../../core/types.ts";
import type { HubStateResponse } from "../../../api.ts";
import { DIFF_MINUS_SIGN } from "../../../lib/diffLabels.ts";
import { isAttentionStatus as isInboxAttentionStatus } from "../../../lib/inbox.ts";
import { streamTaskKey } from "../../../stores/streamStore.ts";

export function formatRelativeTime(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export function formatPrStateLabel(pr: NonNullable<TaskSummary["pr"]>): string {
  if (pr.state === "merged") return "已合并";
  if (pr.state === "closed") return "已关闭";
  if (pr.ciStatus === "failure") return "CI 失败";
  return "开放中";
}

export function resolveNonDefaultBranchBadge(task: TaskSummary, isGeneral: boolean): string | null {
  if (isGeneral) return null;
  if (task.branchMode === "attach" && task.branch) return task.branch;
  if (task.baseBranch && task.baseBranch !== "main" && task.baseBranch !== "master") {
    return task.baseBranch;
  }
  return null;
}

export type TaskRowSubtitlePriority = "needs" | "running" | "failed" | "ready" | "preview";

export interface TaskRowSubtitle {
  priority: TaskRowSubtitlePriority;
  label: string | null;
  isMono?: boolean;
  diffAdditions?: number;
  diffDeletions?: number;
  branchBadge: string | null;
}

/**
 * Strict priority summary for Sidebar TaskRow tooltip & metadata:
 * 等待确认 > 运行中 > 失败/阻断 > 待交付 (+add -del) > 分支/预览
 */
export function resolveTaskRowSubtitle(input: {
  task: TaskSummary;
  isGeneral: boolean;
  liveRunning: boolean;
  liveElicitationCount: number;
}): TaskRowSubtitle {
  const { task, isGeneral, liveRunning, liveElicitationCount } = input;
  const branchBadge = resolveNonDefaultBranchBadge(task, isGeneral);
  const pr = !isGeneral ? (task.pr ?? null) : null;

  if (task.status === "closed" || task.derivedStatus === "closed") {
    return {
      priority: "preview",
      label: pr ? `PR #${pr.number} · ${formatPrStateLabel(pr)}` : "已归档",
      branchBadge,
    };
  }

  const elicitationCount = Math.max(liveElicitationCount, task.waitingElicitationCount ?? 0);
  if (elicitationCount > 0) {
    return {
      priority: "needs",
      label: `待确认 · ${elicitationCount}项`,
      branchBadge,
    };
  }

  if (liveRunning || task.isRunning || task.derivedStatus === "running") {
    return {
      priority: "running",
      label: "运行中",
      branchBadge,
    };
  }

  if (task.derivedStatus === "checks_failed") {
    return {
      priority: "failed",
      label: "检查失败",
      branchBadge,
    };
  }

  if (Boolean(task.attentionReason)) {
    return {
      priority: "failed",
      label: "需要处理",
      branchBadge,
    };
  }

  if (task.hasPendingQuestions) {
    return {
      priority: "needs",
      label: "等待回答",
      branchBadge,
    };
  }

  if (task.derivedStatus === "review_concern") {
    return {
      priority: "needs",
      label: "审查建议",
      branchBadge,
    };
  }

  if (task.derivedStatus === "needs_attention") {
    return {
      priority: "needs",
      label: "待确认",
      branchBadge,
    };
  }

  if (task.derivedStatus === "ready_to_deliver") {
    const additions = task.diffStats?.additions ?? 0;
    const deletions = task.diffStats?.deletions ?? 0;
    const hasDiff = additions > 0 || deletions > 0;
    return {
      priority: "ready",
      label: "待交付",
      ...(hasDiff ? { diffAdditions: additions, diffDeletions: deletions } : {}),
      branchBadge,
    };
  }

  if (!isGeneral) {
    if (pr) {
      return {
        priority: "preview",
        label: `PR #${pr.number} · ${formatPrStateLabel(pr)}`,
        branchBadge,
      };
    }
    if (branchBadge) {
      return {
        priority: "preview",
        label: null,
        branchBadge,
      };
    }
    if (task.branch) {
      return {
        priority: "preview",
        label: task.branch,
        isMono: true,
        branchBadge: null,
      };
    }
  }

  if (task.hasPlan) {
    return {
      priority: "preview",
      label: "方案已就绪",
      branchBadge,
    };
  }

  if (task.messageCount > 0) {
    return {
      priority: "preview",
      label: `${task.messageCount} 条消息`,
      branchBadge,
    };
  }

  return {
    priority: "preview",
    label: null,
    branchBadge,
  };
}

/**
 * Composes the rich native tooltip (`title`) for a strictly single-line Sidebar TaskRow,
 * surfacing full title, status summary (incl. diff stats), PR, branch, and relative time on demand.
 */
export function resolveTaskRowTooltip(input: {
  task: TaskSummary;
  isGeneral: boolean;
  liveRunning: boolean;
  liveElicitationCount: number;
}): string {
  const { task, isGeneral, liveRunning, liveElicitationCount } = input;
  const parts: string[] = [task.title];

  if (task.pinned) {
    parts.push("已置顶");
  }

  const summary = resolveTaskRowSubtitle({
    task,
    isGeneral,
    liveRunning,
    liveElicitationCount,
  });

  const pr = !isGeneral ? (task.pr ?? null) : null;

  if (summary.priority === "ready") {
    const adds = summary.diffAdditions ?? 0;
    const dels = summary.diffDeletions ?? 0;
    const diffText = adds > 0 || dels > 0 ? ` +${adds} ${DIFF_MINUS_SIGN}${dels}` : "";
    parts.push(`${summary.label ?? "待交付"}${diffText}`);
  } else if (summary.label && summary.priority !== "preview") {
    parts.push(summary.label);
  } else if (summary.priority === "preview" && summary.label && summary.label !== task.branch) {
    if (!pr || !summary.label.startsWith("PR #")) {
      parts.push(summary.label);
    }
  }

  if (pr) {
    parts.push(`PR #${pr.number}（${formatPrStateLabel(pr)}）`);
  }

  if (!isGeneral) {
    if (task.branchMode === "attach" && task.branch) {
      parts.push(`续写 ${task.branch}`);
    } else if (task.branch) {
      parts.push(`${task.branch}${task.baseBranch ? ` → ${task.baseBranch}` : ""}`);
    }
  }

  parts.push(formatRelativeTime(task.updatedAt));
  return parts.join(" · ");
}

/**
 * Counts active Inbox attention & running items using ONLY the isolated per-task
 * streamStore derived maps (never subscribing Sidebar to full activeRuns/deltas/traces).
 */
export function countSidebarInboxFromTaskKeys(
  hub: HubStateResponse | undefined,
  activeRunStatusByTaskKey: Record<string, "running">,
  pendingElicitationCountByTaskKey: Record<string, number>,
): { attentionCount: number; runningCount: number; totalCount: number } {
  if (!hub) return { attentionCount: 0, runningCount: 0, totalCount: 0 };

  const hubRunningKeys = new Set<string>();
  const hubWaitingKeys = new Set<string>();
  for (const run of hub.activeRuns ?? []) {
    if (run.status === "running" && run.taskId) {
      hubRunningKeys.add(streamTaskKey(run.projectId, run.taskId));
    }
  }
  for (const item of hub.pendingElicitations ?? []) {
    if (item.taskId) {
      hubWaitingKeys.add(streamTaskKey(item.projectId, item.taskId));
    }
  }

  let attentionCount = 0;
  let runningCount = 0;
  const seen = new Set<string>();

  const ingest = (projectId: string, tasks: readonly TaskSummary[] | undefined) => {
    if (!tasks?.length) return;
    for (const task of tasks) {
      if (task.status !== "open") continue;
      const key = streamTaskKey(projectId, task.id);
      if (seen.has(key)) continue;
      seen.add(key);

      const localFallbackKey = streamTaskKey(null, task.id);
      const hasLiveWaiting =
        (pendingElicitationCountByTaskKey[key] ?? 0) > 0 ||
        (pendingElicitationCountByTaskKey[localFallbackKey] ?? 0) > 0 ||
        hubWaitingKeys.has(key) ||
        hubWaitingKeys.has(localFallbackKey) ||
        (task.waitingElicitationCount ?? 0) > 0 ||
        task.derivedStatus === "needs_attention";

      const hasLiveRun =
        activeRunStatusByTaskKey[key] === "running" ||
        activeRunStatusByTaskKey[localFallbackKey] === "running" ||
        hubRunningKeys.has(key) ||
        hubRunningKeys.has(localFallbackKey) ||
        Boolean(task.isRunning) ||
        task.derivedStatus === "running";

      const effectiveStatus: TaskDerivedStatus = hasLiveWaiting
        ? "needs_attention"
        : isInboxAttentionStatus(task.derivedStatus)
          ? task.derivedStatus
          : hasLiveRun
            ? "running"
            : task.derivedStatus;

      if (isInboxAttentionStatus(effectiveStatus)) {
        attentionCount += 1;
      } else if (hasLiveRun) {
        runningCount += 1;
      }
    }
  };

  if (hub.generalWorkspace) {
    ingest(hub.generalWorkspace.id ?? GENERAL_WORKSPACE_ID, hub.generalWorkspace.openTasks);
  }
  for (const project of hub.projects) {
    ingest(project.id, project.openTasks);
  }

  return {
    attentionCount,
    runningCount,
    totalCount: attentionCount + runningCount,
  };
}
