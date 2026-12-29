import {
  GENERAL_WORKSPACE_ID,
  GENERAL_WORKSPACE_NAME,
  type TaskDerivedStatus,
  type TaskSummary,
} from "./types.ts";

export interface InboxLiveRunInput {
  status: string;
  taskId: string;
  projectId?: string | null;
}

export interface InboxElicitationInput {
  taskId: string;
  projectId?: string | null;
}

export interface InboxProjectInput {
  id: string;
  name: string;
  openTasks?: readonly TaskSummary[];
  nodeId?: string;
  nodeName?: string;
}

export interface InboxGeneralWorkspaceInput {
  id?: string;
  name?: string;
  openTasks?: readonly TaskSummary[];
}

export interface InboxSourceStateInput {
  generalWorkspace?: InboxGeneralWorkspaceInput | null;
  projects: readonly InboxProjectInput[];
  activeRuns?: readonly InboxLiveRunInput[];
  pendingElicitations?: readonly InboxElicitationInput[];
}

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

export const ATTENTION_PRIORITY: Readonly<Record<TaskDerivedStatus, number>> = {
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

function compareCodepoint(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Deterministic comparator for inbox items:
 * 1. Attention priority ascending (`needs_attention` < `checks_failed` < `review_concern` < `ready_to_deliver` < `running`)
 * 2. `task.updatedAt` descending
 * 3. Stable identity tie-breaker: `(nodeId, projectId, task.id)` in ASCII/codepoint order
 */
export function compareInboxTaskItems(a: InboxTaskItem, b: InboxTaskItem): number {
  const pDiff = ATTENTION_PRIORITY[a.derivedStatus] - ATTENTION_PRIORITY[b.derivedStatus];
  if (pDiff !== 0) return pDiff;
  const updatedDiff = b.task.updatedAt - a.task.updatedAt;
  if (updatedDiff !== 0) return updatedDiff;
  const nodeDiff = compareCodepoint(a.nodeId ?? "", b.nodeId ?? "");
  if (nodeDiff !== 0) return nodeDiff;
  const projectDiff = compareCodepoint(a.projectId, b.projectId);
  if (projectDiff !== 0) return projectDiff;
  return compareCodepoint(a.task.id, b.task.id);
}

/**
 * Pure, UI-free inbox triage & sorting shared by both the server (`GET /api/hub/state?scope=local`)
 * and Web UI (`src/web/lib/inbox.ts`). Aggregates attention & running tasks across projects and the
 * general workspace, optionally overlaying live runs and pending elicitations.
 */
export function collectInboxTasks(
  hub: InboxSourceStateInput | undefined | null,
  liveRuns: Readonly<Record<string, InboxLiveRunInput>> = {},
  pendingElicitations: readonly InboxElicitationInput[] = [],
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

  attention.sort(compareInboxTaskItems);
  running.sort(compareInboxTaskItems);

  return {
    attention,
    running,
    allActive: [...attention, ...running],
    attentionCount: attention.length,
    runningCount: running.length,
  };
}
