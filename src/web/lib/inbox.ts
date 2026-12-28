import {
  GENERAL_WORKSPACE_ID,
  GENERAL_WORKSPACE_NAME,
  type PendingElicitationItem,
  type TaskDerivedStatus,
  type TaskSummary,
} from "../../core/types.ts";
import type { HubStateResponse, LiveRunInfo } from "../api.ts";

export interface InboxTaskItem {
  projectId: string;
  projectName: string;
  nodeId?: string;
  nodeName?: string;
  isGeneral: boolean;
  task: TaskSummary;
  derivedStatus: TaskDerivedStatus;
  isRunning: boolean;
}

export interface InboxSnapshot {
  attention: InboxTaskItem[];
  running: InboxTaskItem[];
  allActive: InboxTaskItem[];
  attentionCount: number;
  runningCount: number;
}

const ATTENTION_PRIORITY: Record<TaskDerivedStatus, number> = {
  needs_attention: 0,
  checks_failed: 1,
  review_concern: 2,
  ready_to_deliver: 3,
  running: 4,
  idle: 5,
  closed: 6,
};

export function isAttentionStatus(status: TaskDerivedStatus): boolean {
  return (
    status === "needs_attention" ||
    status === "checks_failed" ||
    status === "review_concern" ||
    status === "ready_to_deliver"
  );
}

/**
 * Aggregates attention & running tasks across local projects, remote device nodes,
 * and the general workspace, overlaying live WebSocket runs and pending elicitations.
 * Shared by both MobileShell Overview and DesktopShell Inbox.
 */
export function collectInboxTasks(
  hub: HubStateResponse | undefined,
  liveRuns: Record<string, LiveRunInfo>,
  pendingElicitations: readonly PendingElicitationItem[],
): InboxSnapshot {
  if (!hub) {
    return { attention: [], running: [], allActive: [], attentionCount: 0, runningCount: 0 };
  }

  const runningTaskKeys = new Set<string>();
  const waitingTaskKeys = new Set<string>();

  for (const run of [...(hub.activeRuns ?? []), ...Object.values(liveRuns)]) {
    if (run.status === "running") {
      runningTaskKeys.add(`${run.projectId ?? ""}::${run.taskId}`);
      runningTaskKeys.add(`::${run.taskId}`);
    }
  }
  for (const item of [...(hub.pendingElicitations ?? []), ...pendingElicitations]) {
    waitingTaskKeys.add(`${item.projectId ?? ""}::${item.taskId}`);
    waitingTaskKeys.add(`::${item.taskId}`);
  }

  const attention: InboxTaskItem[] = [];
  const running: InboxTaskItem[] = [];
  const seen = new Set<string>();

  const ingest = (
    projectId: string,
    projectName: string,
    tasks: readonly TaskSummary[] | undefined,
    meta: { isGeneral: boolean; nodeId?: string; nodeName?: string },
  ) => {
    if (!tasks?.length) return;
    for (const task of tasks) {
      if (task.status !== "open") continue;
      const dedupKey = `${projectId}::${task.id}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const hasLiveWaiting =
        waitingTaskKeys.has(dedupKey) ||
        (task.waitingElicitationCount ?? 0) > 0 ||
        task.derivedStatus === "needs_attention";
      const hasLiveRun =
        runningTaskKeys.has(dedupKey) ||
        Boolean(task.isRunning) ||
        task.derivedStatus === "running";

      const effectiveStatus: TaskDerivedStatus = hasLiveWaiting
        ? "needs_attention"
        : isAttentionStatus(task.derivedStatus)
          ? task.derivedStatus
          : hasLiveRun
            ? "running"
            : task.derivedStatus;

      const entry: InboxTaskItem = {
        projectId,
        projectName,
        nodeId: meta.nodeId,
        nodeName: meta.nodeName,
        isGeneral: meta.isGeneral,
        task,
        derivedStatus: effectiveStatus,
        isRunning: hasLiveRun,
      };

      if (isAttentionStatus(effectiveStatus)) {
        attention.push(entry);
      } else if (hasLiveRun) {
        running.push(entry);
      }
    }
  };

  if (hub.generalWorkspace) {
    ingest(
      hub.generalWorkspace.id ?? GENERAL_WORKSPACE_ID,
      hub.generalWorkspace.name || GENERAL_WORKSPACE_NAME,
      hub.generalWorkspace.openTasks,
      { isGeneral: true },
    );
  }

  for (const project of hub.projects) {
    ingest(project.id, project.name, project.openTasks, {
      isGeneral: false,
      nodeId: project.nodeId,
      nodeName: project.nodeName,
    });
  }

  const sortEntries = (a: InboxTaskItem, b: InboxTaskItem) => {
    const pDiff = ATTENTION_PRIORITY[a.derivedStatus] - ATTENTION_PRIORITY[b.derivedStatus];
    if (pDiff !== 0) return pDiff;
    return b.task.updatedAt - a.task.updatedAt;
  };

  attention.sort(sortEntries);
  running.sort((a, b) => b.task.updatedAt - a.task.updatedAt);

  return {
    attention,
    running,
    allActive: [...attention, ...running],
    attentionCount: attention.length,
    runningCount: running.length,
  };
}
