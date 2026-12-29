import { isValidRemoteNodeId } from "../../hub/nodes/types.ts";
import { isDesktopApp, isLoopbackHubUrl } from "./desktopBridge.ts";

export interface TaskRouteSelection {
  projectId: string | null;
  taskId: string | null;
}

export type TaskRouteHistoryMode = "push" | "replace" | "none";

const PROJECT_PARAM = "project";
const TASK_PARAM = "task";
const LOCAL_PROJECT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const REMOTE_TASK_ID_RE = /^task-[a-z0-9]{6,24}$/;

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

export function isValidRemoteProjectId(value: string): boolean {
  if (!value || value.includes("/") || value.includes("\\") || value.includes("..")) {
    return false;
  }
  if (!value.includes("::")) {
    return LOCAL_PROJECT_ID_RE.test(value);
  }
  const segments = value.split("::");
  if (segments.length !== 2) return false;
  const [nodeId, localProjectId] = segments;
  if (!nodeId || !localProjectId) return false;
  return isValidRemoteNodeId(nodeId) && LOCAL_PROJECT_ID_RE.test(localProjectId);
}

export function isValidRemoteTaskId(value: string): boolean {
  return REMOTE_TASK_ID_RE.test(value);
}

// A phone may be opening an untrusted chat link. Never infer a missing project from desktop state.
export function parseRemoteRoute(search: string): TaskRouteSelection | null {
  const params = new URLSearchParams(search);
  const rawProjects = params.getAll(PROJECT_PARAM);
  const rawTasks = params.getAll(TASK_PARAM);
  if (rawProjects.length > 1 || rawTasks.length > 1) return null;

  let projectId: string | null = null;
  if (rawProjects.length === 1) {
    const raw = rawProjects[0] ?? "";
    if (!isValidRemoteProjectId(raw)) return null;
    projectId = raw;
  }

  let taskId: string | null = null;
  if (rawTasks.length === 1) {
    const raw = rawTasks[0] ?? "";
    if (!projectId || !isValidRemoteTaskId(raw)) return null;
    taskId = raw;
  }

  return { projectId, taskId };
}

export function isDesktopLoopbackShareOrigin(
  origin: string | null | undefined,
  desktopApp: boolean = isDesktopApp(),
): boolean {
  if (!desktopApp) return false;
  return isLoopbackHubUrl(origin);
}

export function remoteTaskUrl(selection: TaskRouteSelection): string {
  return buildTaskRouteUrl(window.location.origin + "/", selection);
}

/**
 * Builds an absolute task link for external/mobile sharing.
 * Returns `null` when invoked from a Desktop loopback/localhost bridge URL (e.g. `127.0.0.1` or
 * `p-<hash>.localhost`) or when the route is incomplete/invalid.
 */
export function buildPublicTaskShareUrl(
  selection: TaskRouteSelection,
  options?: { origin?: string | null; desktopApp?: boolean },
): string | null {
  if (!selection.projectId || !selection.taskId) return null;
  if (!isValidRemoteProjectId(selection.projectId) || !isValidRemoteTaskId(selection.taskId)) {
    return null;
  }
  const origin =
    options?.origin !== undefined
      ? options.origin
      : typeof window !== "undefined"
        ? window.location.origin
        : null;
  if (!origin) return null;
  if (isDesktopLoopbackShareOrigin(origin, options?.desktopApp)) {
    return null;
  }
  try {
    return new URL(buildTaskRouteUrl(`${origin}/`, selection), origin).href;
  } catch {
    return null;
  }
}
