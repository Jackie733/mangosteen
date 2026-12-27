export interface TaskRouteSelection {
  projectId: string | null;
  taskId: string | null;
}

export type TaskRouteHistoryMode = "push" | "replace" | "none";

const PROJECT_PARAM = "project";
const TASK_PARAM = "task";

function normalizeParam(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseTaskRoute(search: string): TaskRouteSelection {
  const params = new URLSearchParams(search);
  return {
    projectId: normalizeParam(params.get(PROJECT_PARAM)),
    taskId: normalizeParam(params.get(TASK_PARAM)),
  };
}

export function buildTaskRouteUrl(currentHref: string, selection: TaskRouteSelection): string {
  const url = new URL(currentHref);
  if (selection.projectId) {
    url.searchParams.set(PROJECT_PARAM, selection.projectId);
  } else {
    url.searchParams.delete(PROJECT_PARAM);
  }
  if (selection.taskId) {
    url.searchParams.set(TASK_PARAM, selection.taskId);
  } else {
    url.searchParams.delete(TASK_PARAM);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

export function readCurrentTaskRoute(): TaskRouteSelection {
  if (typeof window === "undefined") {
    return { projectId: null, taskId: null };
  }
  return parseTaskRoute(window.location.search);
}

export function syncTaskRouteToHistory(
  selection: TaskRouteSelection,
  mode: Exclude<TaskRouteHistoryMode, "none"> = "push",
): void {
  if (typeof window === "undefined" || !window.history) return;
  const nextUrl = buildTaskRouteUrl(window.location.href, selection);
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl === currentUrl) return;
  try {
    if (mode === "replace") {
      window.history.replaceState(null, "", nextUrl);
    } else {
      window.history.pushState(null, "", nextUrl);
    }
  } catch {
    // Ignore History API errors in restricted environments.
  }
}

// A phone may be opening an untrusted chat link. Never infer a missing project from desktop state.
export function parseRemoteRoute(search: string): TaskRouteSelection | null {
  const params = new URLSearchParams(search);
  const { projectId, taskId } = parseTaskRoute(search);
  if (params.has(PROJECT_PARAM) && (params.getAll(PROJECT_PARAM).length !== 1 ||
      !projectId || !/^[a-zA-Z0-9_-]{1,64}$/.test(projectId))) return null;
  if (params.has(TASK_PARAM) && (params.getAll(TASK_PARAM).length !== 1 ||
      !projectId || !taskId || !/^task-[a-z0-9]{6,24}$/.test(taskId))) return null;
  return { projectId, taskId };
}

export function remoteTaskUrl(selection: TaskRouteSelection): string {
  return buildTaskRouteUrl(window.location.origin + "/", selection);
}
