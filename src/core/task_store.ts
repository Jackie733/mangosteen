import { selectReview } from "./review_evidence.ts";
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
  type ReviewReport,
  type ReviewVerdict,
  type TaskDiffStats,
  type TaskIndexEntry,
  type TaskIndexFile,
  type TaskPrLink,
  type TaskPrSummary,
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

export function resolveEffectiveReviewVerdict(
  review: ReviewReport | null | undefined,
): ReviewVerdict | null {
  if (!review) return null;
  if (Array.isArray(review.findings) && review.findings.length > 0) {
    const allWaived = review.findings.every((f) => f.disposition === "waived");
    if (allWaived) return "pass";
  }
  return review.verdict;
}

export function toTaskPrSummary(pr: TaskPrLink | null | undefined): TaskPrSummary | null {
  if (!pr) return null;
  return {
    provider: pr.provider,
    number: pr.number,
    url: pr.url,
    state: pr.state,
    ...(pr.ciStatus !== undefined ? { ciStatus: pr.ciStatus } : {}),
  };
}

function taskPrSummaryEquals(
  a: TaskPrSummary | null | undefined,
  b: TaskPrSummary | null | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (!a && !b) return a === b;
  if (!a || !b) return false;
  return (
    a.provider === b.provider &&
    a.number === b.number &&
    a.url === b.url &&
    a.state === b.state &&
    (a.ciStatus ?? null) === (b.ciStatus ?? null)
  );
}

export interface EffectiveTaskSignals {
  checksAllPassed: boolean | null;
  reviewVerdict: ReviewVerdict | null;
  hasPendingQuestions: boolean;
  hasUndeliveredChanges: boolean;
  checksStale: boolean;
  reviewStale: boolean;
  checksBaseDrifted: boolean;
  reviewBaseDrifted: boolean;
}

export function computeEffectiveTaskSignals(
  state: TaskState,
  opts: {
    currentCodeTreeHash?: string | null;
    currentBaseBranchHead?: string | null;
    currentBaselineHead?: string | null;
  } = {},
): EffectiveTaskSignals {
  const isClosed = state.status === "closed";
  const currentCodeTreeHash = isClosed ? null : (opts.currentCodeTreeHash ?? null);
  const currentBaseBranchHead = isClosed ? null : (opts.currentBaseBranchHead ?? null);

  const checksTreeStale = Boolean(
    !isClosed &&
      state.latestChecks &&
      currentCodeTreeHash &&
      state.latestChecks.codeTreeHash !== currentCodeTreeHash,
  );
  const checksBaseDrifted = Boolean(
    !isClosed &&
      state.latestChecks &&
      currentBaseBranchHead &&
      state.latestChecks.baseBranchHead &&
      state.latestChecks.baseBranchHead !== currentBaseBranchHead,
  );
  const checksStale = checksTreeStale || checksBaseDrifted;

  const review = selectReview(state, currentCodeTreeHash, currentBaseBranchHead, opts.currentBaselineHead);
  const archived = [...state.messages].reverse().find(m => m.reviewReport?.evidence)?.reviewReport;
  const reviewTreeStale = Boolean(
    !isClosed &&
      review &&
      currentCodeTreeHash &&
      review.reviewedCodeTreeHash &&
      review.reviewedCodeTreeHash !== currentCodeTreeHash,
  );
  const last = review ?? state.latestReview ?? archived;
  const reviewBaseDrifted = Boolean(
    !isClosed &&
      last &&
      currentBaseBranchHead &&
      ((last.reviewedBaseBranchHead && last.reviewedBaseBranchHead !== currentBaseBranchHead) ||
       (last.evidence && opts.currentBaselineHead !== undefined &&
        last.evidence.baselineHead !== (opts.currentBaselineHead ?? currentBaseBranchHead))),
  );
  const reviewStale = reviewTreeStale || reviewBaseDrifted || (!isClosed && !review && !!archived);

  // Delivery boundary: once an open PR is created/updated, pre-delivery failures,
  // review concerns, and unanswered async questions are acknowledged by the PR delivery
  // and no longer trigger sidebar red/yellow indicators.
  const openPrDeliveredAt =
    !isClosed && state.delivery?.mode === "pr" && state.delivery.pr?.state === "open"
      ? state.delivery.deliveredAt
      : null;

  const checksFailedCoveredByPr = Boolean(
    openPrDeliveredAt !== null &&
      state.latestChecks &&
      !state.latestChecks.allPassed &&
      state.latestChecks.ranAt <= openPrDeliveredAt,
  );
  const checksAllPassed =
    state.latestChecks && !checksStale && !checksFailedCoveredByPr
      ? state.latestChecks.allPassed
        ? state.latestChecks.partial
          ? null
          : true
        : false
      : null;

  const effectiveRawVerdict =
    review && !reviewStale ? resolveEffectiveReviewVerdict(review) : null;
  const reviewVerdict =
    effectiveRawVerdict &&
    (effectiveRawVerdict === "concern" || effectiveRawVerdict === "block") &&
    openPrDeliveredAt !== null &&
    review &&
    review.reviewedAt <= openPrDeliveredAt
      ? null
      : effectiveRawVerdict;

  const pendingQuestionMsg = !isClosed ? findPendingAsyncQuestionMessage(state.messages) : null;
  const hasPendingQuestions = Boolean(
    pendingQuestionMsg && (openPrDeliveredAt === null || pendingQuestionMsg.at > openPrDeliveredAt),
  );

  let hasUndeliveredChanges = false;
  if (openPrDeliveredAt !== null && state.delivery) {
    if (currentCodeTreeHash && state.delivery.codeTreeHash) {
      hasUndeliveredChanges = currentCodeTreeHash !== state.delivery.codeTreeHash;
    } else {
      hasUndeliveredChanges = state.runs.some(
        (r) => !r.rewound && r.codeChanged === true && (r.endedAt ?? r.startedAt) > openPrDeliveredAt,
      );
    }
  }

  return {
    checksAllPassed,
    reviewVerdict,
    hasPendingQuestions,
    hasUndeliveredChanges,
    checksStale,
    reviewStale,
    checksBaseDrifted,
    reviewBaseDrifted,
  };
}

export function toTaskIndexEntry(
  root: string,
  state: TaskState,
  diffStats: TaskDiffStats = { additions: 0, deletions: 0, filesChanged: 0 },
  opts: {
    currentCodeTreeHash?: string | null;
    currentBaseBranchHead?: string | null;
    currentBaselineHead?: string | null;
  } = {},
): TaskIndexEntry {
  const hasPlan = fs.existsSync(taskPlanPath(root, state.id));
  const signals = computeEffectiveTaskSignals(state, opts);
  const pr = toTaskPrSummary(state.delivery?.pr);
  const isClosed = state.status === "closed";
  const observedCodeTreeHash = !isClosed ? (opts.currentCodeTreeHash ?? undefined) : undefined;
  const observedBaseBranchHead = !isClosed ? (opts.currentBaseBranchHead ?? undefined) : undefined;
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
    checksAllPassed: signals.checksAllPassed,
    reviewVerdict: signals.reviewVerdict,
    hasDelivery: Boolean(state.delivery),
    pr,
    ...(signals.hasUndeliveredChanges ? { hasUndeliveredChanges: true } : {}),
    ...(observedCodeTreeHash ? { observedCodeTreeHash } : {}),
    ...(observedBaseBranchHead ? { observedBaseBranchHead } : {}),
    ...(!isClosed && opts.currentBaselineHead ? { observedBaselineHead: opts.currentBaselineHead } : {}),
    attentionReason: state.attentionReason ?? null,
    ...(signals.hasPendingQuestions ? { hasPendingQuestions: true } : {}),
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
    atomicWriteJson(tasksIndexPath(root), indexFile, { durable: false });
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
    const validated = validateTaskIndex(raw);
    const needsPrBackfill = validated.tasks.some((item) => item.hasDelivery && item.pr === undefined);
    if (!needsPrBackfill) return validated;
    const base = canonicalRoot(root);
    const tasks = validated.tasks.map((item) => {
      if (!item.hasDelivery || item.pr !== undefined) return item;
      const state = readTaskStateOrNull(base, item.id);
      return state ? toTaskIndexEntry(base, state, item.diffStats) : { ...item, pr: null };
    });
    return { schemaVersion: validated.schemaVersion, tasks };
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
    taskPrSummaryEquals(a.pr, b.pr) &&
    Boolean(a.hasUndeliveredChanges) === Boolean(b.hasUndeliveredChanges) &&
    (a.observedCodeTreeHash ?? null) === (b.observedCodeTreeHash ?? null) &&
    (a.observedBaselineHead ?? null) === (b.observedBaselineHead ?? null) &&
    (a.observedBaseBranchHead ?? null) === (b.observedBaseBranchHead ?? null) &&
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

function upsertIndexEntryUnlocked(
  root: string,
  state: TaskState,
  diffStats?: TaskDiffStats,
  durable = false,
  observed?: {
    codeTreeHash?: string | null;
    baseBranchHead?: string | null;
    baselineHead?: string | null;
  },
): void {
  const current = readTaskIndex(root);
  const prev = current.tasks.find((item) => item.id === state.id);
  const canReuseObserved = state.status !== "closed" && (!state.worktree.enabled || Boolean(state.worktree.path));
  const currentCodeTreeHash =
    observed && observed.codeTreeHash !== undefined
      ? observed.codeTreeHash
      : canReuseObserved
        ? (prev?.observedCodeTreeHash ?? null)
        : null;
  const currentBaseBranchHead =
    observed && observed.baseBranchHead !== undefined
      ? observed.baseBranchHead
      : canReuseObserved
        ? (prev?.observedBaseBranchHead ?? null)
        : null;
  const currentBaselineHead =
    observed && observed.baselineHead !== undefined
      ? observed.baselineHead
      : canReuseObserved
        ? (prev?.observedBaselineHead ?? undefined)
        : undefined;
  const nextEntry = toTaskIndexEntry(
    root,
    state,
    diffStats ?? prev?.diffStats ?? { additions: 0, deletions: 0, filesChanged: 0 },
    { currentCodeTreeHash, currentBaseBranchHead, currentBaselineHead },
  );
  if (prev && taskIndexEntryEquals(prev, nextEntry)) {
    return;
  }
  const nextTasks = [nextEntry, ...current.tasks.filter((item) => item.id !== state.id)].sort(
    compareTaskIndexEntries,
  );
  atomicWriteJson(tasksIndexPath(root), { schemaVersion: SCHEMA_VERSION, tasks: nextTasks } satisfies TaskIndexFile, { durable });
}

function removeIndexEntryUnlocked(root: string, taskId: string): void {
  const current = readTaskIndex(root);
  const nextTasks = current.tasks.filter((item) => item.id !== taskId);
  atomicWriteJson(tasksIndexPath(root), { schemaVersion: SCHEMA_VERSION, tasks: nextTasks } satisfies TaskIndexFile, { durable: true });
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
    upsertIndexEntryUnlocked(base, validated, undefined, true);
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
    | {
        state: TaskState;
        planMarkdown?: string | null;
        diffStats?: TaskDiffStats;
        preserveUpdatedAt?: boolean;
        observedCodeTreeHash?: string | null;
        observedBaseBranchHead?: string | null;
        observedBaselineHead?: string | null;
      }
    | Promise<{
        state: TaskState;
        planMarkdown?: string | null;
        diffStats?: TaskDiffStats;
        preserveUpdatedAt?: boolean;
        observedCodeTreeHash?: string | null;
        observedBaseBranchHead?: string | null;
        observedBaselineHead?: string | null;
      }>,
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
      upsertIndexEntryUnlocked(base, next, res.diffStats, false, {
        ...(res.observedCodeTreeHash !== undefined ? { codeTreeHash: res.observedCodeTreeHash } : {}),
        ...(res.observedBaselineHead !== undefined ? { baselineHead: res.observedBaselineHead } : {}),
        ...(res.observedBaseBranchHead !== undefined ? { baseBranchHead: res.observedBaseBranchHead } : {}),
      });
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

function applyIndexDiffAndSignals(
  base: string,
  taskId: string,
  prev: TaskIndexEntry,
  diffStats: TaskDiffStats,
  opts: {
    currentCodeTreeHash?: string | null;
    currentBaseBranchHead?: string | null;
    currentBaselineHead?: string | null;
  },
  hasWorkspaceContext: boolean,
): TaskIndexEntry {
  let nextEntry: TaskIndexEntry = { ...prev, diffStats };
  if (hasWorkspaceContext) {
    const state = readTaskStateOrNull(base, taskId);
    if (state) {
      const signals = computeEffectiveTaskSignals(state, opts);
      const shouldCacheObserved =
        state.status !== "closed" &&
        Boolean(state.latestChecks || state.latestReview || state.messages.some(m => m.reviewReport?.evidence) || state.delivery?.pr?.state === "open");
      nextEntry = {
        ...prev,
        diffStats,
        checksAllPassed: signals.checksAllPassed,
        reviewVerdict: signals.reviewVerdict,
        pr: toTaskPrSummary(state.delivery?.pr),
      };
      if (signals.hasUndeliveredChanges) {
        nextEntry.hasUndeliveredChanges = true;
      } else {
        delete nextEntry.hasUndeliveredChanges;
      }
      if (signals.hasPendingQuestions) {
        nextEntry.hasPendingQuestions = true;
      } else {
        delete nextEntry.hasPendingQuestions;
      }
      if (shouldCacheObserved && opts.currentCodeTreeHash) {
        nextEntry.observedCodeTreeHash = opts.currentCodeTreeHash;
      } else {
        delete nextEntry.observedCodeTreeHash;
      }
      if (shouldCacheObserved && opts.currentBaselineHead) {
        nextEntry.observedBaselineHead = opts.currentBaselineHead;
      } else {
        delete nextEntry.observedBaselineHead;
      }
      if (shouldCacheObserved && opts.currentBaseBranchHead) {
        nextEntry.observedBaseBranchHead = opts.currentBaseBranchHead;
      } else {
        delete nextEntry.observedBaseBranchHead;
      }
    }
  }
  return nextEntry;
}

export async function updateTaskIndexDiffStats(
  root: string,
  taskId: string,
  diffStats: TaskDiffStats,
  opts: {
    currentCodeTreeHash?: string | null;
    currentBaseBranchHead?: string | null;
    currentBaselineHead?: string | null;
  } = {},
): Promise<void> {
  const base = canonicalRoot(root);
  assertTaskId(taskId);
  const fastEntry = readTaskIndex(base).tasks.find((item) => item.id === taskId);
  if (!fastEntry) return;
  const diffUnchanged =
    fastEntry.diffStats.additions === diffStats.additions &&
    fastEntry.diffStats.deletions === diffStats.deletions &&
    fastEntry.diffStats.filesChanged === diffStats.filesChanged;
  const hasWorkspaceContext =
    opts.currentCodeTreeHash !== undefined ||
    opts.currentBaseBranchHead !== undefined ||
    opts.currentBaselineHead !== undefined;
  const observedHashChanged = Boolean(
    hasWorkspaceContext &&
      fastEntry.status !== "closed" &&
      ((opts.currentCodeTreeHash !== undefined &&
        (fastEntry.observedCodeTreeHash ?? null) !== (opts.currentCodeTreeHash ?? null)) ||
        (opts.currentBaselineHead !== undefined &&
          (fastEntry.observedBaselineHead ?? null) !== (opts.currentBaselineHead ?? null)) ||
        (opts.currentBaseBranchHead !== undefined &&
          (fastEntry.observedBaseBranchHead ?? null) !== (opts.currentBaseBranchHead ?? null))),
  );
  const mayChangeSignals =
    hasWorkspaceContext &&
    (observedHashChanged ||
      fastEntry.checksAllPassed !== null ||
      fastEntry.reviewVerdict !== null ||
      fastEntry.pr?.state === "open" ||
      Boolean(fastEntry.hasUndeliveredChanges));
  if (diffUnchanged && !mayChangeSignals) {
    return;
  }
  // Pre-check outside the project write lock so no-op reads never create a lockfile
  // that would trigger fs.watch -> project.updated -> refetch loops.
  const fastNext = applyIndexDiffAndSignals(base, taskId, fastEntry, diffStats, opts, hasWorkspaceContext);
  if (taskIndexEntryEquals(fastEntry, fastNext)) {
    return;
  }
  await withProjectWriteLock(base, () => {
    const current = readTaskIndex(base);
    const idx = current.tasks.findIndex((item) => item.id === taskId);
    if (idx === -1) return;
    const prev = current.tasks[idx]!;
    const nextEntry = applyIndexDiffAndSignals(base, taskId, prev, diffStats, opts, hasWorkspaceContext);
    if (taskIndexEntryEquals(prev, nextEntry)) {
      return;
    }
    const updated = [...current.tasks];
    updated[idx] = nextEntry;
    atomicWriteJson(tasksIndexPath(base), { schemaVersion: SCHEMA_VERSION, tasks: updated } satisfies TaskIndexFile, { durable: false });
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
