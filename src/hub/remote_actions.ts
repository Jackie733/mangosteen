import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import { projectWorktreeDir } from "../core/task_worktree.ts";
import type { PendingElicitationItem, TaskState } from "../core/types.ts";
import { TOKEN_ID_RE } from "../core/validate.ts";
import type { HubExecutor } from "./executor.ts";

export interface RemoteGrant {
  project: string;
  stop: boolean;
  answer: boolean;
  turn?: { model: string; uid: number };
}

export type RemoteAction =
  | { kind: "stop"; runId: string }
  | { kind: "answer"; runId: string; elicitationId: string; content: Record<string, string> }
  | { kind: "turn"; revision: number; text: string };

export function conflict(): never {
  throw new MangosteenError("revision_conflict", "任务或问题已变化，请刷新后核对");
}

export function forbidden(): never {
  throw new MangosteenError("forbidden", "当前远程操作未获授权");
}

export function ordinaryQuestion(item: PendingElicitationItem) {
  if (item.mode !== "form" || item.url || item.serverName ||
      (item.source !== "codex_user_input" && item.source !== "acp_tool_question") ||
      !TOKEN_ID_RE.test(item.elicitationId) || item.message.length > 2000 ||
      !item.fields.length || item.fields.length > 6 ||
      new Set(item.fields.map(f => f.key)).size !== item.fields.length ||
      item.fields.some(f => f.secret || !TOKEN_ID_RE.test(f.key) || f.key in Object.prototype ||
        f.title.length > 512 || (f.description?.length ?? 0) > 512 ||
        (f.kind !== "text" && !(f.kind === "single_select" && f.options?.length && f.options.length <= 12 &&
          f.options.every(o => o.value.length <= 128 && o.label.length <= 256))))) return null;
  return {
    id: item.elicitationId, message: item.message,
    fields: item.fields.map(f => ({
      key: f.key, title: f.title, description: f.description, required: f.required,
      options: f.kind === "single_select" ? f.options!.map(o => ({ value: o.value, label: o.label })) : undefined,
    })),
  };
}

export function isolatedTree(root: string, state: TaskState): string | null {
  const tree = state.worktree;
  if (!tree.enabled || !tree.path || tree.setupStatus === "failed" || tree.setupStatus === "pending" ||
      tree.path !== projectWorktreeDir(root, state.id) || !fs.existsSync(tree.path) ||
      canonicalRoot(tree.path) !== tree.path || !fs.lstatSync(path.join(tree.path, ".git"), { throwIfNoEntry: false })?.isFile()) return null;
  // A stale path or a worktree re-linked to another repository is not an execution grant.
  const marker = path.join(tree.path, ".git");
  const boundedLine = (file: string) => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size < 4096 ? fs.readFileSync(file, "utf8").trim() : "";
  };
  const pointer = boundedLine(marker);
  if (!pointer.startsWith("gitdir: ")) return null;
  const gitdir = path.resolve(tree.path, pointer.slice(8));
  if (path.dirname(gitdir) !== path.join(root, ".git", "worktrees") || !fs.existsSync(gitdir) ||
      canonicalRoot(gitdir) !== gitdir || path.resolve(gitdir, boundedLine(path.join(gitdir, "gitdir"))) !== marker) return null;
  return tree.path;
}

export function remoteControls(executor: HubExecutor, root: string, state: TaskState, grant: RemoteGrant) {
  const live = executor.listActiveRuns(root).filter(r => r.taskId === state.id && r.root === root && r.status === "running");
  const runId = live.length === 1 && TOKEN_ID_RE.test(live[0]!.id) ? live[0]!.id : null;
  const questions = runId && grant.answer ? executor.listPendingElicitations(root)
    .filter(q => q.runId === runId && q.root === root && q.taskId === state.id && (!q.projectId || q.projectId === grant.project))
    .map(ordinaryQuestion).filter(q => q !== null).slice(0, 4) : [];
  const turn = grant.turn;
  const canSend = !!turn && turn.model !== "default" && turn.uid > 0 && process.getuid?.() === turn.uid &&
    state.status === "open" && !state.queuedTurns.length && !executor.isTaskBusy(root, state.id) &&
    !executor.getActiveTaskIdsForRoot(root).size && !!isolatedTree(root, state) &&
    executor.getHarnessesSnapshot().some(h => h.id === "codex" && h.installed && h.executable &&
      path.isAbsolute(h.executable) && h.models.some(m => m.id === turn.model));
  return { revision: state.revision, runId, stop: !!runId && grant.stop, questions, canSend };
}
