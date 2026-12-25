import {
  getProjectStatus,
  listTasks,
} from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import { canonicalRoot } from "../../core/fs.ts";
import type { TaskSummary } from "../../core/types.ts";
import type { GiteeApiDeps } from "../../core/gitee.ts";
import type { GitHubCommandDeps } from "../../core/github.ts";
import type { HubExecutor } from "../../hub/executor.ts";
import type { PreviewManager } from "../../hub/preview.ts";
import type { TerminalManager } from "../../hub/terminal.ts";

export interface ProjectApiDeps {
  executor: HubExecutor;
  previewManager: PreviewManager;
  terminalManager?: TerminalManager;
  broadcastUi: (event: Record<string, unknown>) => void;
  ensureWatcherFor?: (root: string) => void;
  githubDeps?: GitHubCommandDeps;
  giteeDeps?: GiteeApiDeps;
}

export interface ProjectApiContext extends ProjectApiDeps {}

export interface LocalProjectSnapshot {
  initialized: boolean;
  openCount: number;
  attentionCount: number;
  runningCount: number;
  openTasks?: TaskSummary[];
}

export function createProjectApiContext(deps: ProjectApiDeps): ProjectApiContext {
  return deps;
}

export function buildLocalProjectSnapshot(root: string, executor: HubExecutor): LocalProjectSnapshot {
  const base = canonicalRoot(root);
  const status = getProjectStatus(base);
  if (!status.initialized) {
    return {
      initialized: false,
      openCount: 0,
      attentionCount: 0,
      runningCount: executor.getActiveTaskIdsForRoot(base).size,
      openTasks: [],
    };
  }
  const runtime = executor.getRuntimeSignalsForRoot(base);
  const openTasks = listTasks(base, { scope: "open", runtimeByTaskId: runtime });
  const attentionCount = openTasks.filter(
    (t) => t.derivedStatus === "needs_attention" || t.derivedStatus === "checks_failed" || t.derivedStatus === "review_concern",
  ).length;
  return {
    initialized: true,
    openCount: openTasks.length,
    attentionCount,
    runningCount: executor.getActiveTaskIdsForRoot(base).size,
    openTasks,
  };
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function httpStatusForError(error: unknown): number {
  if (error instanceof MangosteenError) {
    switch (error.code) {
      case "invalid_input":
      case "invalid_path":
      case "symlink_not_allowed":
        return 400;
      case "forbidden":
        return 403;
      case "not_found":
      case "not_initialized":
        return 404;
      case "revision_conflict":
      case "conflict":
      case "invalid_transition":
      case "already_running":
      case "lock_timeout":
      case "schema_mismatch":
        return 409;
      case "payload_too_large":
        return 413;
      case "corrupt_record":
        return 422;
      case "protocol_mismatch":
        return 426;
      case "capability_unsupported":
        return 501;
      case "node_unreachable":
        return 502;
      case "node_offline":
        return 503;
      default:
        return 500;
    }
  }
  return 500;
}

export async function readBody<T = Record<string, unknown>>(req: Request): Promise<T> {
  const text = await req.text();
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new MangosteenError("invalid_input", "请求体不是合法的 JSON");
  }
}

export function readStringArray(raw: unknown, max = 64): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, max);
}
