import { useQuery } from "@tanstack/react-query";
import type { TaskSummary, TaskMessage, TaskDiffStats, ChangedFile } from "../../core/types.ts";
import type { DiffComparisonInput } from "../lib/diffLabels.ts";
import { reqJson } from "../api.ts";
import { ApiError } from "../api_error.ts";

export type Project = { id: string; name: string; controlled?: boolean };
export type Task = Pick<TaskSummary, "id" | "title" | "status" | "derivedStatus" | "isRunning" | "updatedAt">;
export type InboxTask = Task & { projectId: string };
export interface Inbox { tasks: InboxTask[]; running: InboxTask[]; truncated: boolean }
export interface TaskList { items: Task[]; truncated: boolean }
export type Message = Pick<TaskMessage, "id" | "role" | "at" | "text" | "runId"> & { truncated: boolean };
export interface Conversation {
  detail: {
    controls?: import("./TaskActions.tsx").Controls;
    state: { id: string; title: string; status: string; messages: Message[] };
    isRunning: boolean;
    truncated: boolean;
  };
}
export interface Changes {
  diffStats: TaskDiffStats;
  comparison?: DiffComparisonInput;
  observation: {
    files: Pick<ChangedFile, "path" | "status" | "additions" | "deletions">[];
    filesTruncated: boolean;
    diff?: string;
    diffTruncated?: boolean;
    diffStatus: string;
    diffReason?: string | null;
  };
}

export function denied(error: unknown) {
  return error instanceof ApiError && error.status === 403;
}

export function gatewayAuthRequired(error: unknown) {
  return error instanceof ApiError && error.code === "gateway_auth_required";
}

export function reloadForGatewayAuth() {
  window.location.reload();
}

// The key includes the complete, scoped request and is never shared with the desktop client.
export function useSnapshot<T>(path: string) {
  const { data, error, dataUpdatedAt } = useQuery({
    queryKey: [path],
    queryFn: async ({ signal }) => {
      const data = await reqJson<T>(path, { signal, cache: "no-store", redirect: "error" });
      if (!data) throw new Error("无法读取远程数据");
      return data;
    },
  });
  // Preserve the mounted reader and its scroll position on a transport failure only.
  const stale = !!data && (error instanceof TypeError || (error instanceof ApiError && error.status >= 500));
  return { data, dataUpdatedAt, error: stale ? null : error, stale };
}

export function taskPath(project: string, task: string, diff = false) {
  return `/api/tasks/${encodeURIComponent(task)}${diff ? "/diff?text=1&" : "?"}project=${encodeURIComponent(project)}`;
}
