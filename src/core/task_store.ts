import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { findPendingAsyncQuestionMessage } from "./elicitation.ts";
import { MangosteenError } from "./errors.ts";
import {
  atomicWriteFile,
  atomicWriteJson,
  canonicalRoot,
  listDirSafe,
  readBoundedText,
  readJsonStrict,
  resolveSafePath,
  withProjectWriteLock,
} from "./fs.ts";
import {
  MAX_PLAN_BYTES,
  MAX_TASK_BYTES,
  SCHEMA_VERSION,
  MANGOSTEEN_DIR,
  type ProjectMetadata,
  type TaskDiffStats,
  type TaskIndexEntry,
  type TaskIndexFile,
  type TaskState,
} from "./types.ts";
import {
  assertTaskId,
  TASK_ID_RE,
  validateMarkdownContent,
  validateProjectMetadata,
  validateTaskIndex,
  validateTaskState,
} from "./validate.ts";

export function mangosteenDir(root: string): string {
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR);
}

export function projectMetaPath(root: string): string {
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "project.json");
}

export function tasksRootDir(root: string): string {
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks");
}

export function tasksIndexPath(root: string): string {
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", "index.json");
}

export function taskDir(root: string, taskId: string): string {
  assertTaskId(taskId);
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", taskId);
}

export function taskJsonPath(root: string, taskId: string): string {
  assertTaskId(taskId);
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", taskId, "task.json");
}

export function taskPlanPath(root: string, taskId: string): string {
  assertTaskId(taskId);
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", taskId, "plan.md");
}

export function taskHandoffPath(root: string, taskId: string): string {
  assertTaskId(taskId);
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", taskId, "handoff.md");
}

export function taskRunsDir(root: string, taskId: string): string {
  assertTaskId(taskId);
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", taskId, "runs");
}

export function taskChecksDir(root: string, taskId: string): string {
  assertTaskId(taskId);
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", taskId, "checks");
}

export function taskAttachmentsDirPath(root: string, taskId: string): string {
  assertTaskId(taskId);
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", taskId, "attachments");
}

export function taskSnapshotsDir(root: string, taskId: string): string {
  assertTaskId(taskId);
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", taskId, "snapshots");
}

export function taskRewindBackupsDir(root: string, taskId: string): string {
  assertTaskId(taskId);
  return resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", taskId, "rewind-backups");
}

export function computeTaskPlanSha256(markdown: string): string {
  return createHash("sha256").update(markdown, "utf8").digest("hex");
}

export function saveTaskPlanSnapshot(root: string, taskId: string, markdown: string): string {
  assertTaskId(taskId);
  const hash = computeTaskPlanSha256(markdown);
  const filePath = resolveSafePath(canonicalRoot(root), MANGOSTEEN_DIR, "tasks", taskId, "snapshots", `plan-${hash}.md`);
  if (!fs.existsSync(filePath)) {
    atomicWriteFile(filePath, markdown);
  }
  return hash;
}

export function readTaskPlanSnapshot(root: string, taskId: string, hash: string): string | null {
  assertTaskId(taskId);
  if (!/^[a-f0-9]{64}$/i.test(hash)) return null;
  const filePath = resolveSafePath(
    canonicalRoot(root),
    MANGOSTEEN_DIR,
    "tasks",
    taskId,
    "snapshots",
    `plan-${hash.toLowerCase()}.md`,
  );
  if (!fs.existsSync(filePath)) return null;
  try {
    return readBoundedText(filePath, MAX_PLAN_BYTES);
  } catch {
    return null;
  }
}

export function generateTaskId(): string {
  const rand = randomBytes(5).toString("hex");
  return `task-${rand}`;
}

export function isProjectInitialized(root: string): boolean {
  try {
    const meta = readProjectMeta(root);
    return meta.schemaVersion === SCHEMA_VERSION;
  } catch {
    return false;
  }
}

function readProjectMetaFile(root: string): unknown {
  return readJsonStrict<unknown>(projectMetaPath(root), 256 * 1024);
}

export function readProjectMeta(root: string): ProjectMetadata {
  return validateProjectMetadata(readProjectMetaFile(root));
}

export function readProjectMetaOrNull(root: string): ProjectMetadata | null {
  try {
    return readProjectMeta(root);
  } catch (err) {
    if (err instanceof MangosteenError && (err.code === "not_found" || err.code === "schema_mismatch")) {
      return null;
    }
    throw err;
  }
}

export function writeProjectMeta(root: string, meta: ProjectMetadata): ProjectMetadata {
  const project = validateProjectMetadata(meta);
  atomicWriteJson(projectMetaPath(root), project);
  return project;
}

export function ensureGitLocalExclude(root: string): void {
  const base = canonicalRoot(root);
  const gitDirPath = path.join(base, ".git");
  if (!fs.existsSync(gitDirPath)) return;
  let resolvedGitDir = gitDirPath;
  try {
    const st = fs.lstatSync(gitDirPath);
    if (st.isFile()) {
      const content = fs.readFileSync(gitDirPath, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/i.exec(content);
      if (match?.[1]) {
        resolvedGitDir = path.resolve(base, match[1].trim());
      }
    }
  } catch {
    return;
  }
  const excludePath = path.join(resolvedGitDir, "info", "exclude");
  try {
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
    const lines = existing.split(/\r?\n/);
    if (!lines.some((l) => l.trim() === "/.mangosteen/" || l.trim() === ".mangosteen/")) {
      const next = existing.endsWith("\n") || existing.length === 0
        ? `${existing}/.mangosteen/\n`
        : `${existing}\n/.mangosteen/\n`;
      atomicWriteFile(excludePath, next);
    }
  } catch {
    // Non-fatal if .git/info/exclude cannot be updated.
  }
}

export function readTaskPlanMarkdown(root: string, taskId: string): string | null {
  const filePath = taskPlanPath(root, taskId);
  if (!fs.existsSync(filePath)) return null;
  try {
    return readBoundedText(filePath, MAX_PLAN_BYTES);
  } catch (err) {
    if (err instanceof MangosteenError && err.code === "not_found") return null;
    throw err;
  }
}

export function writeTaskPlanMarkdown(root: string, taskId: string, markdown: string): void {
  validateMarkdownContent(markdown, "plan", true);
  const filePath = taskPlanPath(root, taskId);
  atomicWriteFile(filePath, markdown);
}

export function deleteTaskPlanMarkdown(root: string, taskId: string): void {
  const filePath = taskPlanPath(root, taskId);
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
}

export function toTaskIndexEntry(
  root: string,
  state: TaskState,
  diffStats: TaskDiffStats = { additions: 0, deletions: 0, filesChanged: 0 },
): TaskIndexEntry {
  const hasPlan = fs.existsSync(taskPlanPath(root, state.id));
  const hasPendingQuestions =
    state.status === "open" && findPendingAsyncQuestionMessage(state.messages) !== null;
  return {
    id: state.id,
    title: state.title,
    status: state.status,
    ...(state.pinned ? { pinned: true } : {}),
    mode: state.mode,
    tier: state.tier,
    branch: state.worktree.branch,
    baseBranch: state.worktree.baseBranch,
    branchMode: state.worktree.branchMode ?? (state.worktree.enabled ? "spawn" : "main_dir"),
    worktreePath: state.worktree.path,
    hasPlan,
    messageCount: state.messages.length,
    queuedCount: state.queuedTurns.length,
    checksAllPassed: state.latestChecks
      ? state.latestChecks.allPassed
        ? state.latestChecks.partial
          ? null
          : true
        : false
      : null,
    reviewVerdict: state.latestReview ? state.latestReview.verdict : null,
    hasDelivery: Boolean(state.delivery),
    attentionReason: state.attentionReason ?? null,
    ...(hasPendingQuestions ? { hasPendingQuestions: true } : {}),
    diffStats,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    ...(state.closedAt !== undefined ? { closedAt: state.closedAt } : {}),
  };
}

export function readTaskState(root: string, taskId: string): TaskState {
  const filePath = taskJsonPath(root, taskId);
  const raw = readJsonStrict<unknown>(filePath, MAX_TASK_BYTES);
  return validateTaskState(raw);
}

export function readTaskStateOrNull(root: string, taskId: string): TaskState | null {
  try {
    return readTaskState(root, taskId);
  } catch (err) {
    if (err instanceof MangosteenError && err.code === "not_found") return null;
    throw err;
  }
}

export function compareTaskIndexEntries(a: Pick<TaskIndexEntry, "pinned" | "updatedAt">, b: Pick<TaskIndexEntry, "pinned" | "updatedAt">): number {
  const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
  if (pinDiff !== 0) return pinDiff;
  return b.updatedAt - a.updatedAt;
}

export function rebuildTaskIndex(root: string, existingDiffStats?: Map<string, TaskDiffStats>): TaskIndexFile {
  const dir = tasksRootDir(root);
  const entries: TaskIndexEntry[] = [];
  if (fs.existsSync(dir)) {
    for (const dirent of listDirSafe(dir)) {
      if (!dirent.isDirectory() || !TASK_ID_RE.test(dirent.name)) continue;
      try {
        const state = readTaskState(root, dirent.name);
        const stats = existingDiffStats?.get(state.id) ?? { additions: 0, deletions: 0, filesChanged: 0 };
        entries.push(toTaskIndexEntry(root, state, stats));
      } catch {
        // Skip unreadable or non-v7 task directories during rebuild.
      }
    }
  }
  entries.sort(compareTaskIndexEntries);
  const indexFile: TaskIndexFile = { schemaVersion: SCHEMA_VERSION, tasks: entries };
  if (fs.existsSync(mangosteenDir(root))) {
    atomicWriteJson(tasksIndexPath(root), indexFile);
  }
  return indexFile;
}

export function readTaskIndex(root: string): TaskIndexFile {
  const idxPath = tasksIndexPath(root);
  if (!fs.existsSync(idxPath)) {
    return rebuildTaskIndex(root);
  }
  try {
    const raw = readJsonStrict<unknown>(idxPath, 1024 * 1024);
    return validateTaskIndex(raw);
  } catch {
    return rebuildTaskIndex(root);
  }
}

function taskIndexEntryEquals(a: TaskIndexEntry, b: TaskIndexEntry): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.status === b.status &&
    Boolean(a.pinned) === Boolean(b.pinned) &&
    a.mode === b.mode &&
    a.tier === b.tier &&
    a.branch === b.branch &&
    (a.baseBranch ?? null) === (b.baseBranch ?? null) &&
    a.branchMode === b.branchMode &&
    a.worktreePath === b.worktreePath &&
    a.hasPlan === b.hasPlan &&
    a.messageCount === b.messageCount &&
    a.queuedCount === b.queuedCount &&
    a.checksAllPassed === b.checksAllPassed &&
    a.reviewVerdict === b.reviewVerdict &&
    a.hasDelivery === b.hasDelivery &&
    a.attentionReason === b.attentionReason &&
    Boolean(a.hasPendingQuestions) === Boolean(b.hasPendingQuestions) &&
    a.diffStats.additions === b.diffStats.additions &&
    a.diffStats.deletions === b.diffStats.deletions &&
    a.diffStats.filesChanged === b.diffStats.filesChanged &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.closedAt === b.closedAt
  );
}

function upsertIndexEntryUnlocked(root: string, state: TaskState, diffStats?: TaskDiffStats): void {
  const current = readTaskIndex(root);
  const prev = current.tasks.find((item) => item.id === state.id);
  const nextEntry = toTaskIndexEntry(root, state, diffStats ?? prev?.diffStats ?? { additions: 0, deletions: 0, filesChanged: 0 });
  if (prev && taskIndexEntryEquals(prev, nextEntry)) {
    return;
  }
  const nextTasks = [nextEntry, ...current.tasks.filter((item) => item.id !== state.id)].sort(
    compareTaskIndexEntries,
  );
  atomicWriteJson(tasksIndexPath(root), { schemaVersion: SCHEMA_VERSION, tasks: nextTasks } satisfies TaskIndexFile);
}

function removeIndexEntryUnlocked(root: string, taskId: string): void {
  const current = readTaskIndex(root);
  const nextTasks = current.tasks.filter((item) => item.id !== taskId);
  atomicWriteJson(tasksIndexPath(root), { schemaVersion: SCHEMA_VERSION, tasks: nextTasks } satisfies TaskIndexFile);
}

function serializeTaskStateWithinLimit(state: TaskState): string | null {
  const pretty = `${JSON.stringify(state, null, 2)}\n`;
  if (Buffer.byteLength(pretty, "utf8") <= MAX_TASK_BYTES) {
    return pretty;
  }
  const compact = `${JSON.stringify(state)}\n`;
  if (Buffer.byteLength(compact, "utf8") <= MAX_TASK_BYTES) {
    return compact;
  }
  return null;
}

function serializeTaskStateOrThrow(state: TaskState): string {
  const serialized = serializeTaskStateWithinLimit(state);
  if (serialized === null) {
    throw new MangosteenError(
      "payload_too_large",
      `task.json 序列化后超过上限（${MAX_TASK_BYTES} 字节），已拒绝写入以保留原记录可读`,
    );
  }
  return serialized;
}

export async function createTaskRecord(
  root: string,
  state: TaskState,
  initialPlanMarkdown?: string | null,
): Promise<TaskState> {
  const base = canonicalRoot(root);
  return withProjectWriteLock(base, () => {
    const validated = validateTaskState(state);
    const serialized = serializeTaskStateOrThrow(validated);
    if (initialPlanMarkdown !== undefined && initialPlanMarkdown !== null) {
      validateMarkdownContent(initialPlanMarkdown, "plan", true);
    }
    fs.mkdirSync(taskDir(base, validated.id), { recursive: true });
    atomicWriteFile(taskJsonPath(base, validated.id), serialized);
    if (initialPlanMarkdown !== undefined && initialPlanMarkdown !== null) {
      writeTaskPlanMarkdown(base, validated.id, initialPlanMarkdown);
    }
    upsertIndexEntryUnlocked(base, validated);
    return validated;
  });
}

export async function mutateTask(
  root: string,
  taskId: string,
  expectedRevision: number | undefined,
  mutator: (
    current: TaskState,
    now: number,
  ) =>
    | { state: TaskState; planMarkdown?: string | null; diffStats?: TaskDiffStats; preserveUpdatedAt?: boolean }
    | Promise<{ state: TaskState; planMarkdown?: string | null; diffStats?: TaskDiffStats; preserveUpdatedAt?: boolean }>,
): Promise<TaskState> {
  const base = canonicalRoot(root);
  assertTaskId(taskId);
  return withProjectWriteLock(base, async () => {
    const current = readTaskState(base, taskId);
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new MangosteenError("revision_conflict", `任务 ${taskId} 已被其他操作更新，请刷新后重试`, {
        expectedRevision,
        actualRevision: current.revision,
      });
    }
    const now = Date.now();
    const res = await mutator(current, now);
    if (res.state === current && res.planMarkdown === undefined && res.diffStats === undefined) {
      return current;
    }
    if (typeof res.planMarkdown === "string") {
      validateMarkdownContent(res.planMarkdown, "plan", true);
    }
    const next: TaskState = validateTaskState({
      ...res.state,
      revision: current.revision + 1,
      updatedAt: res.preserveUpdatedAt ? current.updatedAt : Math.max(now, res.state.updatedAt ?? now),
    });
    const serialized = serializeTaskStateOrThrow(next);
    atomicWriteFile(taskJsonPath(base, taskId), serialized);
    try {
      if (res.planMarkdown === null) {
        deleteTaskPlanMarkdown(base, taskId);
      } else if (typeof res.planMarkdown === "string") {
        writeTaskPlanMarkdown(base, taskId, res.planMarkdown);
      }
      upsertIndexEntryUnlocked(base, next, res.diffStats);
    } catch (err) {
      if (err instanceof MangosteenError) {
        throw new MangosteenError(err.code, err.message, { ...(err.details ?? {}), committed: true });
      }
      throw new MangosteenError(
        "execution_failed",
        `任务状态已提交，但同步 plan/index 失败: ${err instanceof Error ? err.message : String(err)}`,
        { committed: true },
      );
    }
    return next;
  });
}

export async function updateTaskIndexDiffStats(
  root: string,
  taskId: string,
  diffStats: TaskDiffStats,
): Promise<void> {
  const base = canonicalRoot(root);
  assertTaskId(taskId);
  const fastEntry = readTaskIndex(base).tasks.find((item) => item.id === taskId);
  if (
    !fastEntry ||
    (fastEntry.diffStats.additions === diffStats.additions &&
      fastEntry.diffStats.deletions === diffStats.deletions &&
      fastEntry.diffStats.filesChanged === diffStats.filesChanged)
  ) {
    return;
  }
  await withProjectWriteLock(base, () => {
    const current = readTaskIndex(base);
    const idx = current.tasks.findIndex((item) => item.id === taskId);
    if (idx === -1) return;
    const prev = current.tasks[idx]!;
    if (
      prev.diffStats.additions === diffStats.additions &&
      prev.diffStats.deletions === diffStats.deletions &&
      prev.diffStats.filesChanged === diffStats.filesChanged
    ) {
      return;
    }
    const updated = [...current.tasks];
    updated[idx] = { ...prev, diffStats };
    atomicWriteJson(tasksIndexPath(base), { schemaVersion: SCHEMA_VERSION, tasks: updated } satisfies TaskIndexFile);
  });
}

export async function deleteTaskRecord(root: string, taskId: string): Promise<void> {
  const base = canonicalRoot(root);
  assertTaskId(taskId);
  await withProjectWriteLock(base, () => {
    const dir = taskDir(base, taskId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    removeIndexEntryUnlocked(base, taskId);
  });
}
