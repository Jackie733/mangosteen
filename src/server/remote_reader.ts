import * as fs from "node:fs";
import {
  compareTaskSummaries, computeTaskSummary, getTaskDiff, readProjectMeta, readTaskState, tasksIndexPath,
} from "../core/engine.ts";
import { canonicalRoot, readJsonStrict } from "../core/fs.ts";
import { projectWorktreeDir } from "../core/task_worktree.ts";
import type { TaskSummary } from "../core/types.ts";
import { TASK_ID_RE, TOKEN_ID_RE, validateTaskIndex } from "../core/validate.ts";
import { remoteControls } from "../hub/remote_actions.ts";
import type { HubExecutor } from "../hub/executor.ts";
import { findHubProjectByRoot, readHubConfig } from "../hub/registry.ts";
import type { RemoteConfig } from "./remote_config.ts";
import type { WebAssets } from "./web_assets.ts";

export interface RemoteDependencies {
  executor: HubExecutor;
  webAssets: WebAssets;
}

const attention = new Set(["needs_attention", "checks_failed", "review_concern", "ready_to_deliver"]);

// Never forward a remote URL into the desktop router. Bind each grant to BOTH the
// original canonical root and ID: the desktop can move a project without changing its ID.
export function remoteProjects(config: RemoteConfig) {
  const registered = readHubConfig().projects;
  return config.projects.map((id, i) => {
    const matches = registered.filter(p => p.id === id);
    const project = matches[0];
    if (matches.length !== 1 || !project || project.root !== config.roots[i] ||
        canonicalRoot(project.root) !== project.root || readProjectMeta(project.root).kind === "general") {
      throw new Error("Remote project unavailable");
    }
    return project;
  });
}

function summaries(root: string, deps: RemoteDependencies) {
  // The normal listTasks path repairs missing/corrupt indices by writing to disk.
  const file = tasksIndexPath(root);
  if (!fs.existsSync(file)) return [];
  const index = validateTaskIndex(readJsonStrict(file, 1024 * 1024));
  const runtime = deps.executor.getRuntimeSignalsForRoot(root);
  return index.tasks.map(entry => computeTaskSummary(entry, runtime.get(entry.id))).sort(compareTaskSummaries);
}

function summary(task: TaskSummary) {
  const { id, title, status, derivedStatus, isRunning, updatedAt } = task;
  return { id, title, status, derivedStatus, isRunning, updatedAt };
}

function recentMessages(state: ReturnType<typeof readTaskState>) {
  let remaining = 64 * 1024;
  const messages = [];
  for (const message of state.messages.slice(-40).reverse()) {
    // Exclude system notes and file-scoped partial delegated results so remote readers never
    // mistake a partial delegated review for a full reviewer verdict.
    if (message.role === "system" || message.delegation || message.consultation) continue;
    if (remaining <= 0) break;
    const text = message.text.slice(-remaining);
    remaining -= text.length;
    const runId = typeof message.runId === "string" && TOKEN_ID_RE.test(message.runId) ? message.runId : undefined;
    messages.push({ id: message.id, runId, role: message.role, text, at: message.at, truncated: text.length < message.text.length });
  }
  return messages.reverse();
}

function paramsAllowed(url: URL, allowed: string[]) {
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) return false;
  }
  return true;
}

export async function readRemoteSnapshot(config: RemoteConfig, deps: RemoteDependencies, url: URL) {
  const projects = remoteProjects(config);
  const route = url.pathname;
  if (route === "/api/hub/state" && !url.search) {
    return {
      hubMode: true, remote: true, mode: config.mode, activeProjectId: null,
      projects: projects.map(({ id, name }) => ({ id, name, controlled: config.grants?.some(g => g.project === id) })),
    };
  }
  if (route === "/api/hub/attention" && !url.search) {
    type Item = ReturnType<typeof summary> & { projectId: string };
    const tasks: Item[] = [];
    const running: Item[] = [];
    let truncated = false;
    for (const project of projects) {
      for (const task of summaries(project.root, deps)) {
        if (task.status !== "open") continue;
        const group = attention.has(task.derivedStatus) ? tasks : task.isRunning ? running : null;
        if (!group) continue;
        if (group.length === 100) truncated = true;
        else group.push({ projectId: project.id, ...summary(task) });
      }
    }
    return { tasks, running, truncated };
  }
  const project = projects.find(p => p.id === url.searchParams.get("project"));
  if (!project) return null;
  const { root } = project;
  if (route === "/api/tasks" && paramsAllowed(url, ["project", "scope"])) {
    const scope = url.searchParams.get("scope") ?? "open";
    if (!["open", "closed", "all"].includes(scope)) return null;
    const items = summaries(root, deps).filter(t => scope === "all" || t.status === scope);
    return { items: items.slice(0, 100).map(summary), truncated: items.length > 100 };
  }
  const match = /^\/api\/tasks\/([^/]+)(\/diff)?$/.exec(route);
  const taskId = match?.[1];
  if (!taskId || !TASK_ID_RE.test(taskId) || !paramsAllowed(url, match?.[2] ? ["project", "text"] : ["project"])) {
    return null;
  }
  const state = readTaskState(root, taskId);
  if (state.id !== taskId) return null;
  if (!match?.[2]) {
    const messages = recentMessages(state);
    const grant = config.grants?.find(g => g.project === project.id);
    return {
      detail: {
        ...(grant ? { controls: remoteControls(deps.executor, root, state, grant) } : {}),
        state: { id: state.id, title: state.title, status: state.status, updatedAt: state.updatedAt, messages },
        isRunning: !!deps.executor.getRuntimeSignalsForRoot(root).get(taskId)?.isRunning,
        truncated: messages.length < state.messages.length || messages.some(m => m.truncated),
      },
    };
  }

  if (url.searchParams.has("text") && url.searchParams.get("text") !== "1") return null;
  // Do not follow an arbitrary worktree path stored in project metadata.
  const worktree = state.worktree.path;
  if (worktree && fs.existsSync(worktree) && canonicalRoot(worktree) !== projectWorktreeDir(root, taskId)) return null;
  const { observation, diffStats, branch, baseBranch, baseHead, branchMode, isWorktree } =
    await getTaskDiff(root, taskId, { syncIndex: false });
  const includeText = url.searchParams.get("text") === "1";
  return {
    taskId,
    diffStats: { additions: diffStats.additions, deletions: diffStats.deletions, filesChanged: diffStats.filesChanged },
    comparison: {
      branch,
      baseBranch,
      baseHead: baseHead ? baseHead.slice(0, 12) : null,
      branchMode,
      isWorktree,
      taskStatus: state.status,
      deliveryCommitShortHash: state.delivery?.shortHash ?? state.delivery?.commitHash?.slice(0, 8) ?? null,
      filesScope: observation.filesScope,
    },
    observation: {
      files: observation.files.slice(0, 100).map(({ path, status, additions, deletions }) => ({ path, status, additions, deletions })),
      filesTruncated: observation.files.length > 100,
      diffStatus: observation.diffStatus,
      diffReason: observation.diffReason,
      ...(includeText ? {
        diff: observation.diff.slice(0, 64 * 1024),
        diffTruncated: observation.diffTruncated || observation.diff.length > 64 * 1024,
      } : {}),
    },
  };
}

// Only the local event source calls this. Never spread an event, run, trace or log
// into a network payload: even ordinary task notifications may include paths and secrets.
export function remoteEvent(config: RemoteConfig, event: Record<string, unknown>) {
  if (event.nodeId !== undefined && event.nodeId !== "local") return null;
  const { root, type, taskId } = event;
  if (typeof root !== "string" || !config.roots.includes(root)) return null;
  // Avoid parsing every project's metadata on each streamed token. The listener also
  // validates the full grant on HTTP, before upgrading, and at each one-second sweep.
  const projectId = config.projects[config.roots.indexOf(root)];
  if (!projectId || (event.projectId !== undefined && event.projectId !== projectId)) return null;
  const current = findHubProjectByRoot(root);
  if (current?.id !== projectId || current.root !== root) throw new Error("Remote grant changed");
  const at = Date.now();
  if (type === "project.updated") return { type, projectId, at };
  if (typeof taskId !== "string" || !TASK_ID_RE.test(taskId)) return null;
  if (type === "run.delta" && event.kind === "text" && typeof event.text === "string" && typeof event.runId === "string" && TOKEN_ID_RE.test(event.runId)) {
    if (event.text.length > 16 * 1024) return { type: "task.updated", projectId, taskId, at };
    return { type, projectId, taskId, runId: event.runId, kind: "text", text: event.text, at };
  }
  if (type === "task.updated" || type === "task.attention" || type === "elicitation.resolved" || type === "run.started" || type === "run.ended") {
    return { type: "task.updated", projectId, taskId, at };
  }
  return null;
}
