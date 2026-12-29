import type { AgentAction, TaskSummary } from "../../core/types.ts";
import { readRuntimeScopedItem, writeRuntimeScopedItem } from "../stores/storageHelpers.ts";

export type TaskIndicatorTone = "running" | "decision" | "error" | "unread" | "ready" | "idle" | "closed";

export interface TaskIndicatorState {
  tone: TaskIndicatorTone;
  label: string;
}

export type TaskIndicatorInput = Pick<
  TaskSummary,
  "status" | "derivedStatus" | "isRunning" | "waitingElicitationCount" | "attentionReason" | "hasPendingQuestions"
> & {
  pr?: TaskSummary["pr"];
};

export function sortTasksForSidebar<
  T extends Pick<TaskSummary, "pinned" | "isRunning" | "derivedStatus" | "updatedAt">,
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const runDiff =
      Number(Boolean(b.isRunning || b.derivedStatus === "running")) -
      Number(Boolean(a.isRunning || a.derivedStatus === "running"));
    if (runDiff !== 0) return runDiff;
    return b.updatedAt - a.updatedAt;
  });
}

export function makeTaskUnreadKey(projectId: string | null | undefined, taskId: string): string {
  return `${projectId || "__local__"}/${taskId}`;
}

export function resolveTaskIndicator(
  task: TaskIndicatorInput,
  opts: { isUnread?: boolean } = {},
): TaskIndicatorState {
  if (task.status === "closed" || task.derivedStatus === "closed") {
    return { tone: "closed", label: "已关闭/已合并" };
  }
  if ((task.waitingElicitationCount ?? 0) > 0) {
    return { tone: "decision", label: "等待审批或决策" };
  }
  if (task.isRunning || task.derivedStatus === "running") {
    return { tone: "running", label: "运行中" };
  }
  if (Boolean(task.attentionReason)) {
    return { tone: "error", label: "运行异常，需要处理" };
  }
  if (task.derivedStatus === "checks_failed") {
    return { tone: "error", label: "项目检查未通过" };
  }
  if (task.hasPendingQuestions) {
    return { tone: "decision", label: "有待回答的问题" };
  }
  if (task.derivedStatus === "review_concern") {
    return { tone: "decision", label: "有异构审查建议" };
  }
  if (task.derivedStatus === "needs_attention") {
    return { tone: "decision", label: "需要你处理或确认" };
  }
  if (opts.isUnread) {
    return { tone: "unread", label: "有未读消息" };
  }
  if (task.derivedStatus === "ready_to_deliver") {
    return { tone: "ready", label: "有改动待交付" };
  }
  if (task.pr?.state === "open") {
    return { tone: "idle", label: `PR #${task.pr.number} 开放中` };
  }
  return { tone: "idle", label: "空闲" };
}

export function taskIndicatorDotClass(tone: Exclude<TaskIndicatorTone, "running">): string {
  switch (tone) {
    case "decision":
      return "bg-warning";
    case "error":
      return "bg-destructive";
    case "unread":
      return "bg-brand";
    case "ready":
      return "bg-success";
    case "closed":
    case "idle":
    default:
      return "bg-muted-foreground/35";
  }
}

export interface TaskUnreadSnapshot {
  unread: Record<string, true>;
  seenMessageCounts: Record<string, number>;
  seenUpdatedAt: Record<string, number>;
}

export const TASK_UNREAD_STORAGE_KEY = "mgs.taskUnread.v1";
const MAX_TRACKED_SEEN_COUNTS = 500;

export const EMPTY_TASK_UNREAD_SNAPSHOT: TaskUnreadSnapshot = {
  unread: {},
  seenMessageCounts: {},
  seenUpdatedAt: {},
};

export function shouldMarkRunEndedUnread(input: {
  action?: AgentAction;
  status?: string;
  ephemeral?: boolean;
  isActivelyViewing: boolean;
}): boolean {
  if (input.isActivelyViewing) return false;
  if (input.ephemeral === true) return false;
  if (input.status === "cancelled") return false;
  if (input.action === "summarize") return false;
  return true;
}

function pruneSeenMaps(
  seenMessageCounts: Record<string, number>,
  seenUpdatedAt: Record<string, number>,
  unread: Record<string, true>,
): { seenMessageCounts: Record<string, number>; seenUpdatedAt: Record<string, number> } {
  const keys = Object.keys(seenMessageCounts);
  if (keys.length <= MAX_TRACKED_SEEN_COUNTS) {
    return { seenMessageCounts, seenUpdatedAt };
  }
  const trimmedCounts: Record<string, number> = {};
  const trimmedUpdatedAt: Record<string, number> = {};
  const keepCount = MAX_TRACKED_SEEN_COUNTS;
  // Preserve all currently unread keys first, then keep the most recently appended keys.
  for (const key of keys) {
    if (unread[key]) {
      trimmedCounts[key] = seenMessageCounts[key]!;
      if (key in seenUpdatedAt) trimmedUpdatedAt[key] = seenUpdatedAt[key]!;
    }
  }
  for (let i = keys.length - 1; i >= 0 && Object.keys(trimmedCounts).length < keepCount; i -= 1) {
    const key = keys[i]!;
    if (!(key in trimmedCounts)) {
      trimmedCounts[key] = seenMessageCounts[key]!;
      if (key in seenUpdatedAt) trimmedUpdatedAt[key] = seenUpdatedAt[key]!;
    }
  }
  return { seenMessageCounts: trimmedCounts, seenUpdatedAt: trimmedUpdatedAt };
}

export function readTaskUnreadSnapshot(
  storage: Pick<Storage, "getItem"> | null = typeof window !== "undefined" ? window.localStorage : null,
  runtimeId: string | null = null,
): TaskUnreadSnapshot {
  if (!storage) return EMPTY_TASK_UNREAD_SNAPSHOT;
  try {
    const raw = readRuntimeScopedItem(storage, TASK_UNREAD_STORAGE_KEY, runtimeId);
    if (!raw) return EMPTY_TASK_UNREAD_SNAPSHOT;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return EMPTY_TASK_UNREAD_SNAPSHOT;
    const obj = parsed as Record<string, unknown>;
    const unread: Record<string, true> = {};
    if (obj.unread && typeof obj.unread === "object" && !Array.isArray(obj.unread)) {
      for (const [k, v] of Object.entries(obj.unread as Record<string, unknown>)) {
        if (v === true) unread[k] = true;
      }
    }
    const seenMessageCounts: Record<string, number> = {};
    if (obj.seenMessageCounts && typeof obj.seenMessageCounts === "object" && !Array.isArray(obj.seenMessageCounts)) {
      for (const [k, v] of Object.entries(obj.seenMessageCounts as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
          seenMessageCounts[k] = v;
        }
      }
    }
    const seenUpdatedAt: Record<string, number> = {};
    if (obj.seenUpdatedAt && typeof obj.seenUpdatedAt === "object" && !Array.isArray(obj.seenUpdatedAt)) {
      for (const [k, v] of Object.entries(obj.seenUpdatedAt as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
          seenUpdatedAt[k] = v;
        }
      }
    }
    return { unread, seenMessageCounts, seenUpdatedAt };
  } catch {
    return EMPTY_TASK_UNREAD_SNAPSHOT;
  }
}

export function persistTaskUnreadSnapshot(
  snapshot: TaskUnreadSnapshot,
  storage: Pick<Storage, "setItem"> | null = typeof window !== "undefined" ? window.localStorage : null,
  runtimeId: string | null = null,
): void {
  if (!storage) return;
  writeRuntimeScopedItem(storage, TASK_UNREAD_STORAGE_KEY, JSON.stringify(snapshot), runtimeId);
}

export function applyTaskUnread(snapshot: TaskUnreadSnapshot, key: string): TaskUnreadSnapshot {
  if (snapshot.unread[key]) return snapshot;
  return {
    unread: { ...snapshot.unread, [key]: true },
    seenMessageCounts: snapshot.seenMessageCounts,
    seenUpdatedAt: snapshot.seenUpdatedAt,
  };
}

export function applyTaskRead(
  snapshot: TaskUnreadSnapshot,
  key: string,
  seenMessageCount?: number,
  seenUpdatedAt?: number,
): TaskUnreadSnapshot {
  const hasUnread = Boolean(snapshot.unread[key]);
  const validCount =
    typeof seenMessageCount === "number" && Number.isFinite(seenMessageCount) && seenMessageCount >= 0
      ? seenMessageCount
      : undefined;
  const validUpdatedAt =
    typeof seenUpdatedAt === "number" && Number.isFinite(seenUpdatedAt) && seenUpdatedAt >= 0
      ? seenUpdatedAt
      : undefined;

  const prevUpdatedAt = snapshot.seenUpdatedAt[key];
  const isStaleWatermark =
    validUpdatedAt !== undefined && prevUpdatedAt !== undefined && validUpdatedAt < prevUpdatedAt;

  const countChanged = !isStaleWatermark && validCount !== undefined && snapshot.seenMessageCounts[key] !== validCount;
  const updatedAtChanged =
    !isStaleWatermark && validUpdatedAt !== undefined && snapshot.seenUpdatedAt[key] !== validUpdatedAt;
  if (!hasUnread && !countChanged && !updatedAtChanged) return snapshot;

  let nextUnread = snapshot.unread;
  if (hasUnread) {
    nextUnread = { ...snapshot.unread };
    delete nextUnread[key];
  }

  let nextSeenCounts = snapshot.seenMessageCounts;
  let nextSeenUpdatedAt = snapshot.seenUpdatedAt;
  if (countChanged && validCount !== undefined) {
    nextSeenCounts = { ...snapshot.seenMessageCounts, [key]: validCount };
  }
  if (updatedAtChanged && validUpdatedAt !== undefined) {
    nextSeenUpdatedAt = { ...snapshot.seenUpdatedAt, [key]: validUpdatedAt };
  }
  if (countChanged || updatedAtChanged) {
    const pruned = pruneSeenMaps(nextSeenCounts, nextSeenUpdatedAt, nextUnread);
    nextSeenCounts = pruned.seenMessageCounts;
    nextSeenUpdatedAt = pruned.seenUpdatedAt;
  }

  return {
    unread: nextUnread,
    seenMessageCounts: nextSeenCounts,
    seenUpdatedAt: nextSeenUpdatedAt,
  };
}

export function reconcileTaskListUnread(
  snapshot: TaskUnreadSnapshot,
  opts: {
    projectId: string | null;
    tasks: Array<Pick<TaskSummary, "id" | "status" | "messageCount" | "updatedAt">>;
    activeTaskKey: string | null;
    isDocumentVisible: boolean;
  },
): TaskUnreadSnapshot {
  let nextUnread: Record<string, true> | null = null;
  let nextSeen: Record<string, number> | null = null;
  let nextSeenAt: Record<string, number> | null = null;

  const ensureUnread = (): Record<string, true> => {
    if (!nextUnread) nextUnread = { ...snapshot.unread };
    return nextUnread;
  };
  const ensureSeen = (): Record<string, number> => {
    if (!nextSeen) nextSeen = { ...snapshot.seenMessageCounts };
    return nextSeen;
  };
  const ensureSeenAt = (): Record<string, number> => {
    if (!nextSeenAt) nextSeenAt = { ...snapshot.seenUpdatedAt };
    return nextSeenAt;
  };

  for (const task of opts.tasks) {
    const key = makeTaskUnreadKey(opts.projectId, task.id);
    const currentUnread: Record<string, true> = nextUnread ?? snapshot.unread;
    const currentSeen: Record<string, number> = nextSeen ?? snapshot.seenMessageCounts;
    const currentSeenAt: Record<string, number> = nextSeenAt ?? snapshot.seenUpdatedAt;

    const prevCount = currentSeen[key];
    const prevUpdatedAt = currentSeenAt[key];
    const taskUpdatedAt =
      typeof task.updatedAt === "number" && Number.isFinite(task.updatedAt) && task.updatedAt >= 0
        ? task.updatedAt
        : undefined;

    // Reject stale cached list snapshots so older data never rolls back a newer read watermark.
    if (taskUpdatedAt !== undefined && prevUpdatedAt !== undefined && taskUpdatedAt < prevUpdatedAt) {
      continue;
    }

    if (task.status === "closed") {
      if (currentUnread[key]) {
        delete ensureUnread()[key];
      }
      if (currentSeen[key] !== task.messageCount) {
        ensureSeen()[key] = task.messageCount;
      }
      if (taskUpdatedAt !== undefined && prevUpdatedAt !== taskUpdatedAt) {
        ensureSeenAt()[key] = taskUpdatedAt;
      }
      continue;
    }

    const isActivelyViewing = opts.isDocumentVisible && opts.activeTaskKey === key;

    if (isActivelyViewing) {
      if (currentUnread[key]) {
        delete ensureUnread()[key];
      }
      if (prevCount !== task.messageCount) {
        ensureSeen()[key] = task.messageCount;
      }
      if (taskUpdatedAt !== undefined && prevUpdatedAt !== taskUpdatedAt) {
        ensureSeenAt()[key] = taskUpdatedAt;
      }
      continue;
    }

    if (prevCount === undefined) {
      // Baseline newly observed tasks without falsely lighting them up.
      ensureSeen()[key] = task.messageCount;
      if (taskUpdatedAt !== undefined) {
        ensureSeenAt()[key] = taskUpdatedAt;
      }
      continue;
    }

    if (task.messageCount > prevCount) {
      if (!currentUnread[key]) {
        ensureUnread()[key] = true;
      }
      ensureSeen()[key] = task.messageCount;
      if (taskUpdatedAt !== undefined && prevUpdatedAt !== taskUpdatedAt) {
        ensureSeenAt()[key] = taskUpdatedAt;
      }
    } else if (task.messageCount < prevCount) {
      // Only accept a lower message count when the snapshot is strictly newer (e.g. a real rewind).
      if (taskUpdatedAt !== undefined && (prevUpdatedAt === undefined || taskUpdatedAt > prevUpdatedAt)) {
        ensureSeen()[key] = task.messageCount;
        ensureSeenAt()[key] = taskUpdatedAt;
      }
    } else if (taskUpdatedAt !== undefined && (prevUpdatedAt === undefined || taskUpdatedAt > prevUpdatedAt)) {
      ensureSeenAt()[key] = taskUpdatedAt;
    }
  }

  if (!nextUnread && !nextSeen && !nextSeenAt) return snapshot;
  const resolvedUnread = nextUnread ?? snapshot.unread;
  const pruned = pruneSeenMaps(nextSeen ?? snapshot.seenMessageCounts, nextSeenAt ?? snapshot.seenUpdatedAt, resolvedUnread);
  return {
    unread: resolvedUnread,
    seenMessageCounts: pruned.seenMessageCounts,
    seenUpdatedAt: pruned.seenUpdatedAt,
  };
}
