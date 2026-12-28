import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { withCodeRootLock } from "./code_lock.ts";
import { MangosteenError } from "./errors.ts";
import { atomicWriteJson, canonicalRoot, listDirSafe, readJsonStrict, resolveSafePath } from "./fs.ts";
import { isGeneralWorkspace } from "./general_workspace.ts";
import { isAncestorCommit, resolveSnapshotParentHead } from "./git.ts";
import { execGit, revParseCommit } from "./git/commands.ts";
import { selectReview } from "./review_evidence.ts";
import {
  computeTaskPlanSha256,
  mutateTask,
  readTaskIndex,
  readTaskPlanMarkdown,
  readTaskPlanSnapshot,
  readTaskState,
  saveTaskPlanSnapshot,
  taskRewindBackupsDir,
} from "./task_store.ts";
import {
  captureTaskWorktreeCheckpoint,
  captureWorktreeDurableBackup,
  deleteWorktreeSnapshotRef,
  inspectWorktreeStateFingerprint,
  previewTaskWorktreeDiffAgainstCommit,
  pruneTaskCheckpointRefs,
  resolveBaseBranchTipAsync,
  resolveTaskBranchMode,
  restoreTaskWorktreeToCheckpoint,
  taskComparisonBaseAsync,
} from "./task_worktree.ts";
import {
  TASK_REWIND_MODES,
  type AgentRunRecord,
  type ProviderSessionCursor,
  type TaskDiffStats,
  type TaskMessage,
  type TaskMessageCheckpoint,
  type TaskRewindMode,
  type TaskRewindPreview,
  type TaskRewindResult,
  type TaskState,
} from "./types.ts";
import { assertTaskId, TOKEN_ID_RE } from "./validate.ts";

const MAX_REWIND_BACKUPS = 5;

/**
 * Only treats a failed run as pre-dispatch when the driver explicitly confirmed
 * `handshakeFailed: true` (before dispatching prompt/turn to the remote session),
 * never guessing from error message strings that can also occur after dispatch.
 */
function isPreDispatchFailureRun(run: AgentRunRecord): boolean {
  return (
    run.handshakeFailed === true &&
    run.status === "failed" &&
    !run.codeChanged &&
    run.usage === undefined &&
    run.turnsCount === undefined &&
    run.toolCallsCount === undefined &&
    run.ttftMs === undefined
  );
}

function runtimeBucketKeyForRunOrCursor(harness: string, model: string): string {
  if (harness === "acp") {
    const slash = model.indexOf("/");
    if (slash > 0) {
      const agentId = model.slice(0, slash);
      const bare = model.slice(slash + 1);
      const provSlash = bare.indexOf("/");
      if (provSlash > 0) {
        const provider = bare.slice(0, provSlash).toLowerCase();
        if (/^[a-z0-9][a-z0-9._-]{0,31}$/.test(provider)) {
          return `acp::${agentId}::${provider}`;
        }
      }
      return `acp::${agentId}`;
    }
  }
  return harness;
}

function runTouchesProviderCursor(run: AgentRunRecord, cursor: ProviderSessionCursor): boolean {
  if (run.id === cursor.lastSyncedRunId || run.id === cursor.lastDispatchId) return true;
  if (run.nativeSessionId && run.nativeSessionId === cursor.sessionId) return true;
  if (
    runtimeBucketKeyForRunOrCursor(run.harness, run.model) ===
    runtimeBucketKeyForRunOrCursor(cursor.harness, cursor.model)
  ) {
    return true;
  }
  return false;
}

/**
 * Selectively preserves healthy native session cursors whose state strictly predates
 * the rewound message and whose remote session was never mutated during the truncated
 * suffix (e.g. rewinding a user message whose only attempt failed before prompt dispatch),
 * provided the post-rewind worktree codeTreeHash has not diverged from the cursor's hash.
 */
function resolvePreservedProviderSessions(input: {
  providerSessions: Record<string, ProviderSessionCursor>;
  keptMessageIds: ReadonlySet<string>;
  removedMessages: readonly TaskMessage[];
  rewoundRuns: readonly AgentRunRecord[];
  postCodeTreeHash: string | null;
}): Record<string, ProviderSessionCursor> {
  // Rewinding across a native `/compact` message invalidates in-place compacted remote sessions
  // whose `lastSyncedMessageId` was preserved prior to compaction.
  if (input.removedMessages.some((m) => m.role === "user" && m.slashCommand === "compact")) {
    return {};
  }
  const preserved: Record<string, ProviderSessionCursor> = {};
  for (const [bucketKey, cursor] of Object.entries(input.providerSessions)) {
    if (!cursor?.healthy || !cursor.sessionId) continue;
    if (!cursor.lastSyncedMessageId || !input.keptMessageIds.has(cursor.lastSyncedMessageId)) continue;
    if (cursor.lastSyncedCodeTreeHash) {
      if (!input.postCodeTreeHash || input.postCodeTreeHash !== cursor.lastSyncedCodeTreeHash) {
        continue;
      }
    }
    const touchedByMutatingRun = input.rewoundRuns.some(
      (run) => runTouchesProviderCursor(run, cursor) && !isPreDispatchFailureRun(run),
    );
    if (touchedByMutatingRun) continue;
    preserved[bucketKey] = cursor;
  }
  return preserved;
}

interface PersistedRewindBackup {
  backupId: string;
  createdAt: number;
  targetMessageId: string;
  mode: TaskRewindMode;
  restoredCode: boolean;
  restoredPlan: boolean;
  previousState: TaskState;
  previousPlanHash: string | null;
  previousGitHead: string | null;
  previousGitSnapshot: string | null;
  previousIndexTree: string | null;
  backupRefName: string | null;
  indexBackupRefName: string | null;
  postRewindRevision?: number;
  postRewindCodeTreeHash?: string | null;
  postRewindIndexTreeOid?: string | null;
  postRewindPlanHash?: string | null;
}

interface ResolvedCodeCheckpoint {
  gitCommit: string | null;
  baseHead: string | null;
  worktreeBaseHead?: string | null;
  indexTree: string | null;
  kind: "exact" | "inferred" | "none";
}

function resolveTargetCodeCheckpoint(
  base: string,
  state: TaskState,
  targetIdx: number,
): ResolvedCodeCheckpoint {
  const targetMsg = state.messages[targetIdx]!;
  if (isGeneralWorkspace(base) || !state.worktree.enabled || !state.worktree.path) {
    return { gitCommit: null, baseHead: null, indexTree: null, kind: "none" };
  }

  // If the message explicitly recorded a checkpoint object, trust it directly (even if gitCommit is null)
  // rather than mis-inferring an older unrelated commit.
  if (targetMsg.checkpoint) {
    if (targetMsg.checkpoint.gitCommit) {
      return {
        gitCommit: targetMsg.checkpoint.gitCommit,
        baseHead: targetMsg.checkpoint.baseHead ?? targetMsg.checkpoint.gitCommit,
        ...(targetMsg.checkpoint.worktreeBaseHead !== undefined
          ? { worktreeBaseHead: targetMsg.checkpoint.worktreeBaseHead }
          : {}),
        indexTree: targetMsg.checkpoint.indexTree ?? null,
        kind: "exact",
      };
    }
    return { gitCommit: null, baseHead: null, indexTree: null, kind: "none" };
  }

  // Fallback for legacy messages created before pre-turn checkpoints existed:
  // 1) Look for the latest non-rewound run with a WIP commit that ended before this message.
  const runsById = new Map(state.runs.map((r) => [r.id, r]));
  for (let i = targetIdx - 1; i >= 0; i--) {
    const prev = state.messages[i]!;
    if (prev.runId) {
      const run = runsById.get(prev.runId);
      if (run && !run.rewound && run.wipCommitHash) {
        return {
          gitCommit: run.wipCommitHash,
          baseHead: run.wipCommitHash,
          indexTree: null,
          kind: "inferred",
        };
      }
    }
  }
  const priorWipRuns = state.runs
    .filter((r) => !r.rewound && r.wipCommitHash && r.endedAt !== null && r.endedAt <= targetMsg.at)
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  if (priorWipRuns[0]?.wipCommitHash) {
    return {
      gitCommit: priorWipRuns[0].wipCommitHash,
      baseHead: priorWipRuns[0].wipCommitHash,
      indexTree: null,
      kind: "inferred",
    };
  }

  // 2) If no prior code-changing run exists before this message, `state.worktree.baseHead` is ONLY
  //    a valid pre-turn fallback when no delivery has occurred at/after `targetMsg.at` (otherwise
  //    a staged delivery may have advanced `worktree.baseHead` to include code created after this message).
  const hadPriorCodeChange = state.runs.some(
    (r) => !r.rewound && r.codeChanged && r.startedAt < targetMsg.at,
  );
  const deliveryAtOrAfterTarget = Boolean(
    state.delivery &&
      (state.delivery.deliveredAt >= targetMsg.at ||
        (state.delivery.commitHash && state.delivery.commitHash === state.worktree.baseHead)),
  );
  if (!hadPriorCodeChange && !deliveryAtOrAfterTarget && state.worktree.baseHead) {
    return {
      gitCommit: state.worktree.baseHead,
      baseHead: state.worktree.baseHead,
      indexTree: null,
      kind: "inferred",
    };
  }

  return { gitCommit: null, baseHead: null, indexTree: null, kind: "none" };
}

async function normalizeInferredCheckpointBaseHead(
  state: TaskState,
  resolved: ResolvedCodeCheckpoint,
): Promise<ResolvedCodeCheckpoint> {
  if (
    resolved.kind !== "inferred" ||
    !resolved.gitCommit ||
    resolved.baseHead !== resolved.gitCommit ||
    !state.worktree.path ||
    !fs.existsSync(state.worktree.path)
  ) {
    return resolved;
  }
  // Legacy fallback may reference a synthetic `mgs-wip-snapshot` commit stored in `run.wipCommitHash`;
  // resolve its real parent commit so `restoreTaskWorktreeToCheckpoint` never resets HEAD onto a synthetic snapshot.
  const realHead = await resolveSnapshotParentHead(canonicalRoot(state.worktree.path), resolved.gitCommit);
  if (realHead && realHead !== resolved.baseHead) {
    return { ...resolved, baseHead: realHead };
  }
  return resolved;
}

async function resolveEffectiveWorktreeBaseHeadForRewind(
  state: TaskState,
  targetIdx: number,
  resolvedGit: ResolvedCodeCheckpoint,
): Promise<{ ok: true; worktreeBaseHead?: string | null } | { ok: false; reason: string }> {
  if (!resolvedGit.gitCommit || !state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path)) {
    return { ok: true };
  }
  const wt = canonicalRoot(state.worktree.path);
  const targetHead = resolvedGit.baseHead ?? resolvedGit.gitCommit;
  const targetMsg = state.messages[targetIdx];

  if (resolvedGit.worktreeBaseHead !== undefined) {
    if (resolvedGit.worktreeBaseHead === null) {
      return { ok: true, worktreeBaseHead: null };
    }
    if (await isAncestorCommit(wt, resolvedGit.worktreeBaseHead, targetHead)) {
      return { ok: true, worktreeBaseHead: resolvedGit.worktreeBaseHead };
    }
    return {
      ok: false,
      reason: "该检查点记录的历史基线在当前仓库中不可达或与目标提交不兼容，无法安全回退代码；可选择「仅回退对话」",
    };
  }

  // Legacy checkpoint saved before `worktreeBaseHead` was persisted.
  const currentBase = state.worktree.baseHead;
  if (!currentBase) {
    return { ok: true };
  }
  // If `resolveTargetCodeCheckpoint` fell back to `state.worktree.baseHead` itself (no independent
  // checkpoint commit), ensure `worktree.baseHead` has not been advanced after `targetMsg` by a
  // later delivery or upstream sync (otherwise targetHead === currentBase would trivially pass).
  if (resolvedGit.kind === "inferred" && targetHead === currentBase && targetMsg) {
    if (
      state.delivery &&
      (state.delivery.deliveredAt >= targetMsg.at ||
        (state.delivery.commitHash && state.delivery.commitHash === currentBase))
    ) {
      return {
        ok: false,
        reason: "该旧消息缺少独立代码检查点且当前交付基线晚于该消息，无法安全回退代码；可选择「仅回退对话」",
      };
    }
    const laterWipRuns = state.runs.filter(
      (r) => !r.rewound && r.wipCommitHash && r.startedAt >= targetMsg.at,
    );
    for (const run of laterWipRuns) {
      const wipOid = await revParseCommit(wt, run.wipCommitHash!);
      if (wipOid && !(await isAncestorCommit(wt, currentBase, wipOid))) {
        return {
          ok: false,
          reason: "该旧消息缺少独立代码检查点且任务基线已在后续操作中推进，无法安全回退代码；可选择「仅回退对话」",
        };
      }
    }
  }
  if (await isAncestorCommit(wt, currentBase, targetHead)) {
    return { ok: true };
  }

  // Current worktree baseline moved ahead of this legacy checkpoint (e.g. via staged delivery or upstream sync).
  // For ephemeral `spawn` branches, `merge-base(targetHead, baseRef|baseBranch)` safely recovers the fork/sync floor.
  if (resolveTaskBranchMode(state.worktree) === "spawn") {
    const baseCandidates = [state.worktree.baseRef, state.worktree.baseBranch]
      .map((v) => v?.trim() || "")
      .filter(Boolean);
    for (const ref of baseCandidates) {
      const mbRes = await execGit(wt, ["merge-base", targetHead, ref]);
      const mb = mbRes.code === 0 ? mbRes.stdout.toString("utf8").trim() : "";
      if (/^[0-9a-f]{40,64}$/i.test(mb) && (await isAncestorCommit(wt, mb, targetHead))) {
        return { ok: true, worktreeBaseHead: mb };
      }
    }
  }

  return {
    ok: false,
    reason:
      "该旧检查点未记录历史交付基线，且当前任务基线已推进（例如已完成阶段提交或基线同步），无法安全回退代码；可选择「仅回退对话」",
  };
}

function summarizeMessageSnippet(text: string, maxLen = 48): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (firstLine.length <= maxLen) return firstLine;
  return `${firstLine.slice(0, maxLen - 1)}…`;
}

function collectRetainedCheckpointRefs(base: string, taskId: string, activeState: TaskState): Set<string> {
  const keep = new Set<string>();
  const addFromMessages = (messages: readonly TaskMessage[]) => {
    for (const m of messages) {
      const ref = m.checkpoint?.refName;
      if (ref) {
        keep.add(ref);
        if (m.checkpoint?.indexTree) {
          keep.add(`${ref}-idx`);
        }
      } else if (m.checkpoint?.gitCommit) {
        const safeTag = m.id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
        const inferredRef = `refs/mangosteen/checkpoints/${taskId}/${safeTag}`;
        keep.add(inferredRef);
        keep.add(`${inferredRef}-idx`);
      }
      if (m.delegation?.sourceMessageId) {
        const safeTag = m.delegation.sourceMessageId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
        keep.add(`refs/mangosteen/checkpoints/${taskId}/${safeTag}`);
      }
    }
  };

  addFromMessages(activeState.messages);

  const dir = taskRewindBackupsDir(base, taskId);
  if (fs.existsSync(dir)) {
    for (const entry of listDirSafe(dir)) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const parsed = readJsonStrict<PersistedRewindBackup>(path.join(dir, entry.name), 4 * 1024 * 1024);
        addFromMessages(parsed.previousState.messages);
      } catch {
        // Ignore corrupt backup files during ref GC.
      }
    }
  }
  return keep;
}

function pruneOldRewindBackupsAndRefs(base: string, taskId: string, activeState: TaskState): void {
  const dir = taskRewindBackupsDir(base, taskId);
  const wtPath = activeState.worktree.path;
  if (fs.existsSync(dir)) {
    const files = listDirSafe(dir)
      .filter((d) => d.isFile() && d.name.endsWith(".json"))
      .map((d) => {
        const full = path.join(dir, d.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { name: d.name, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const stale of files.slice(MAX_REWIND_BACKUPS)) {
      try {
        const parsed = readJsonStrict<PersistedRewindBackup>(stale.full, 4 * 1024 * 1024);
        const refRoot = wtPath && fs.existsSync(wtPath) ? wtPath : base;
        if (parsed.backupRefName) deleteWorktreeSnapshotRef(refRoot, parsed.backupRefName);
        if (parsed.indexBackupRefName) deleteWorktreeSnapshotRef(refRoot, parsed.indexBackupRefName);
      } catch {
        // Ignore unreadable backup during cleanup.
      }
      try {
        fs.rmSync(stale.full, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  // Garbage-collect checkpoint refs no longer referenced by active messages or surviving backups.
  const keepRefs = collectRetainedCheckpointRefs(base, taskId, activeState);
  pruneTaskCheckpointRefs(base, taskId, keepRefs);
}

/**
 * Captures both the current Git worktree state (including dirty edits & staged index) and plan.md
 * snapshot right before appending a user message / dispatching a turn.
 */
export async function captureTaskMessageCheckpoint(
  projectRoot: string,
  taskId: string,
  refTag: string,
  opts: { skipLock?: boolean } = {},
): Promise<TaskMessageCheckpoint> {
  const base = canonicalRoot(projectRoot);
  assertTaskId(taskId);
  const planMd = readTaskPlanMarkdown(base, taskId);
  const planHash = planMd !== null ? saveTaskPlanSnapshot(base, taskId, planMd) : null;
  const wtSnap = await captureTaskWorktreeCheckpoint(base, taskId, refTag, opts).catch(() => ({
    gitCommit: null,
    baseHead: null,
    worktreeBaseHead: null,
    indexTree: null,
    refName: null,
    codeTreeHash: null,
  }));
  return {
    gitCommit: wtSnap.gitCommit,
    baseHead: wtSnap.baseHead,
    ...(wtSnap.worktreeBaseHead !== undefined ? { worktreeBaseHead: wtSnap.worktreeBaseHead } : {}),
    ...(wtSnap.indexTree ? { indexTree: wtSnap.indexTree } : {}),
    ...(wtSnap.refName ? { refName: wtSnap.refName } : {}),
    codeTreeHash: wtSnap.codeTreeHash,
    planHash,
    capturedAt: Date.now(),
  };
}

/**
 * Computes a read-only preview of what rewinding to a specific user message will affect.
 */
export async function previewTaskRewind(
  projectRoot: string,
  taskId: string,
  messageId: string,
): Promise<TaskRewindPreview> {
  const base = canonicalRoot(projectRoot);
  assertTaskId(taskId);
  const state = readTaskState(base, taskId);
  const targetIdx = state.messages.findIndex((m) => m.id === messageId);
  if (targetIdx === -1) {
    throw new MangosteenError("not_found", "未找到目标消息");
  }
  const targetMsg = state.messages[targetIdx]!;
  if (targetMsg.role !== "user") {
    throw new MangosteenError("invalid_input", "只能回退到用户发送的消息节点");
  }

  const isGeneral = isGeneralWorkspace(base);
  const resolved = await normalizeInferredCheckpointBaseHead(
    state,
    resolveTargetCodeCheckpoint(base, state, targetIdx),
  );
  let canRestoreCode = false;
  let affectedFiles: TaskRewindPreview["affectedFiles"] = [];
  let diffStats: TaskDiffStats = { additions: 0, deletions: 0, filesChanged: 0 };

  if (resolved.gitCommit) {
    const baselineCheck = await resolveEffectiveWorktreeBaseHeadForRewind(state, targetIdx, resolved);
    if (baselineCheck.ok) {
      const preview = await previewTaskWorktreeDiffAgainstCommit(base, taskId, resolved.gitCommit);
      canRestoreCode = preview.valid;
      affectedFiles = preview.affectedFiles;
      diffStats = preview.diffStats;
    }
  }

  const currentPlan = readTaskPlanMarkdown(base, taskId);
  const currentPlanHash = currentPlan !== null ? computeTaskPlanSha256(currentPlan) : null;
  const hasRecordedPlanHash = targetMsg.checkpoint !== undefined && targetMsg.checkpoint.planHash !== undefined;
  const planChangesDetected = hasRecordedPlanHash && targetMsg.checkpoint!.planHash !== currentPlanHash;

  return {
    messageId: targetMsg.id,
    messageText: targetMsg.text,
    messagesToRemove: state.messages.length - targetIdx,
    canRestoreCode,
    codeChangesDetected: diffStats.filesChanged > 0 || diffStats.additions > 0 || diffStats.deletions > 0,
    planChangesDetected,
    affectedFiles,
    diffStats,
    hasDelivery: Boolean(state.delivery),
    hasOpenPr: Boolean(state.delivery?.pr && state.delivery.pr.state === "open"),
    isGeneral,
    checkpointKind: canRestoreCode ? resolved.kind : "none",
  };
}

/**
 * Rewinds a task to right before a specific user message:
 * 1. Captures and strictly verifies a durable Git backup (working tree + staged index) BEFORE touching Git.
 * 2. Persists `${backupId}.json` to disk BEFORE resetting the worktree.
 * 3. Restores Worktree code & plan.md when requested (preserving excluded paths & staged index).
 * 4. Atomically mutates task.json (truncating messages, marking superseded runs `rewound: true`,
 *    clearing multi-CLI `providerSessions`, reconciling compaction/checks/review).
 * 5. Records post-rewind revision & worktree fingerprint in the backup for stale-undo rejection.
 */
export async function rewindTaskToMessage(
  projectRoot: string,
  taskId: string,
  input: { messageId: string; mode: TaskRewindMode },
): Promise<TaskRewindResult> {
  const base = canonicalRoot(projectRoot);
  assertTaskId(taskId);
  if (!(TASK_REWIND_MODES as readonly string[]).includes(input.mode)) {
    throw new MangosteenError("invalid_input", `无效的回退模式: ${String(input.mode)}`);
  }

  const current = readTaskState(base, taskId);
  if (current.status === "closed") {
    throw new MangosteenError("invalid_transition", "任务已关闭，请先重新打开后再执行回退");
  }
  if (current.messages.some((m) => m.delegation?.status === "running")) {
    throw new MangosteenError("conflict", "任务仍有运行中的只读委派，请先停止或等待结束后再回退");
  }
  const targetIdx = current.messages.findIndex((m) => m.id === input.messageId);
  if (targetIdx === -1) {
    throw new MangosteenError("not_found", "未找到目标消息");
  }
  const targetMsg = current.messages[targetIdx]!;
  if (targetMsg.role !== "user") {
    throw new MangosteenError("invalid_input", "只能回退到用户发送的消息节点");
  }

  const wantsCodeRestore = input.mode === "conversation_and_code" || input.mode === "code_only";
  const wantsConversationTruncate = input.mode === "conversation_and_code" || input.mode === "conversation_only";

  const backupId = `rwb-${randomBytes(5).toString("hex")}`;
  const prevPlan = readTaskPlanMarkdown(base, taskId);
  const prevPlanHash = prevPlan !== null ? saveTaskPlanSnapshot(base, taskId, prevPlan) : null;

  let resolvedGit: ResolvedCodeCheckpoint = { gitCommit: null, baseHead: null, indexTree: null, kind: "none" };
  let nextPlanMarkdown: string | null | undefined = undefined;
  let willRestoreCode = false;
  let willRestorePlan = false;

  if (wantsCodeRestore) {
    resolvedGit = await normalizeInferredCheckpointBaseHead(
      current,
      resolveTargetCodeCheckpoint(base, current, targetIdx),
    );
    const hasPlanRestore =
      targetMsg.checkpoint !== undefined &&
      targetMsg.checkpoint.planHash !== undefined &&
      targetMsg.checkpoint.planHash !== prevPlanHash;

    if (!resolvedGit.gitCommit && !hasPlanRestore) {
      throw new MangosteenError("invalid_input", "该消息缺少可用的代码或方案检查点，请选择「仅回退对话」");
    }

    if (resolvedGit.gitCommit) {
      const baselineCheck = await resolveEffectiveWorktreeBaseHeadForRewind(current, targetIdx, resolvedGit);
      if (!baselineCheck.ok) {
        throw new MangosteenError("invalid_transition", baselineCheck.reason);
      }
      if (baselineCheck.worktreeBaseHead !== undefined) {
        resolvedGit = { ...resolvedGit, worktreeBaseHead: baselineCheck.worktreeBaseHead };
      }
      willRestoreCode = true;
    }

    if (hasPlanRestore) {
      const targetPlanHash = targetMsg.checkpoint!.planHash!;
      if (targetPlanHash === null) {
        nextPlanMarkdown = null;
        willRestorePlan = true;
      } else {
        const snapshot = readTaskPlanSnapshot(base, taskId, targetPlanHash);
        if (snapshot !== null) {
          nextPlanMarkdown = snapshot;
          willRestorePlan = true;
        }
      }
    }
  }

  // Hold an outer write lease on the worktree across backup -> reset/clean -> task.json mutation
  // (mirroring undoTaskRewind) so no concurrent edit can land in the TOCTOU window and be wiped.
  const executeRewind = async (parentLeaseId?: string) => {
    // Step 1: Capture and strictly verify the durable Git backup BEFORE modifying the worktree.
    let durableGitBackup: Awaited<ReturnType<typeof captureWorktreeDurableBackup>> | null = null;
    if (willRestoreCode) {
      durableGitBackup = await captureWorktreeDurableBackup(base, taskId, backupId, {
        ...(parentLeaseId ? { parentLeaseId } : {}),
      });
    }

    // Step 2: Persist the undo backup JSON record to disk BEFORE executing git reset/clean.
    const backupDir = taskRewindBackupsDir(base, taskId);
    fs.mkdirSync(backupDir, { recursive: true });
    const backupPath = resolveSafePath(backupDir, `${backupId}.json`);
    const backup: PersistedRewindBackup = {
      backupId,
      createdAt: Date.now(),
      targetMessageId: targetMsg.id,
      mode: input.mode,
      restoredCode: willRestoreCode,
      restoredPlan: willRestorePlan,
      previousState: current,
      previousPlanHash: prevPlanHash,
      previousGitHead: durableGitBackup?.head ?? null,
      previousGitSnapshot: durableGitBackup?.snapshotCommit ?? null,
      previousIndexTree: durableGitBackup?.indexTree ?? null,
      backupRefName: durableGitBackup?.backupRefName ?? null,
      indexBackupRefName: durableGitBackup?.indexBackupRefName ?? null,
    };
    atomicWriteJson(backupPath, backup);

    // Step 3: Execute the destructive worktree restore now that the durable backup is verified on disk.
    const cachedIndexEntry = readTaskIndex(base).tasks.find((t) => t.id === taskId);
    let nextDiffStats: TaskDiffStats =
      cachedIndexEntry?.diffStats ?? {
        additions: 0,
        deletions: 0,
        filesChanged: 0,
      };
    let postCodeTreeHash: string | null = null;
    let postIndexTreeOid: string | null = null;

    if (willRestoreCode && resolvedGit.gitCommit) {
      const gitRes = await restoreTaskWorktreeToCheckpoint(base, taskId, {
        gitCommit: resolvedGit.gitCommit,
        baseHead: resolvedGit.baseHead,
        worktreeBaseHead: resolvedGit.worktreeBaseHead,
        indexTree: resolvedGit.indexTree,
        ...(parentLeaseId ? { parentLeaseId } : {}),
      });
      nextDiffStats = gitRes.diffStats;
      postCodeTreeHash = gitRes.codeTreeHash;
      postIndexTreeOid = gitRes.indexTreeOid;
    } else if (wantsConversationTruncate && !isGeneralWorkspace(base) && current.worktree.enabled) {
      const fp = await inspectWorktreeStateFingerprint(base, taskId, {
        ...(parentLeaseId ? { parentLeaseId } : {}),
      }).catch(() => null);
      postCodeTreeHash = fp?.codeTreeHash ?? null;
    }

    const effectiveWorktreeForBase =
      willRestoreCode && resolvedGit.worktreeBaseHead !== undefined
        ? { ...current.worktree, baseHead: resolvedGit.worktreeBaseHead }
        : current.worktree;
    const postBaseBranchHead = !isGeneralWorkspace(base)
      ? await resolveBaseBranchTipAsync(
          base,
          effectiveWorktreeForBase.baseBranch,
          effectiveWorktreeForBase.baseRef,
        ).catch(() => cachedIndexEntry?.observedBaseBranchHead ?? null)
      : null;
    const postBaselineHead =
      !isGeneralWorkspace(base) &&
      effectiveWorktreeForBase.enabled &&
      effectiveWorktreeForBase.path &&
      fs.existsSync(effectiveWorktreeForBase.path)
        ? await taskComparisonBaseAsync(canonicalRoot(effectiveWorktreeForBase.path), effectiveWorktreeForBase).catch(
            () => effectiveWorktreeForBase.baseHead ?? postBaseBranchHead,
          )
        : (effectiveWorktreeForBase.baseHead ?? postBaseBranchHead ?? cachedIndexEntry?.observedBaselineHead ?? null);
    const effectivePostCodeTreeHash = postCodeTreeHash ?? cachedIndexEntry?.observedCodeTreeHash ?? null;
    const effectivePostBaseBranchHead = postBaseBranchHead ?? cachedIndexEntry?.observedBaseBranchHead ?? null;
    const effectivePostBaselineHead = postBaselineHead ?? effectivePostBaseBranchHead ?? undefined;

    // Step 4: Atomically mutate task.json (and plan.md when restored).
    let removedMessages = 0;
    let updatedState: TaskState;
    try {
      updatedState = await mutateTask(base, taskId, current.revision, (latest, now) => {
        if (latest.messages.some((m) => m.delegation?.status === "running")) {
          throw new MangosteenError("conflict", "任务仍有运行中的只读委派，请先停止或等待结束后再回退");
        }
        const idx = latest.messages.findIndex((m) => m.id === targetMsg.id);
        if (idx === -1) {
          throw new MangosteenError("not_found", "目标消息已变更，请刷新后重试");
        }
        const nextWorktree =
          willRestoreCode && resolvedGit.worktreeBaseHead !== undefined
            ? { ...latest.worktree, baseHead: resolvedGit.worktreeBaseHead }
            : latest.worktree;

        if (!wantsConversationTruncate) {
          const snippet = summarizeMessageSnippet(targetMsg.text);
          const sysMsg: TaskMessage = {
            id: `msg-${randomBytes(5).toString("hex")}`,
            role: "system",
            at: now,
            text:
              willRestorePlan && !willRestoreCode
                ? `已将方案文档（plan.md）恢复到「${snippet}」之前的状态。`
                : `已将 Worktree 代码恢复到发送「${snippet}」前的检查点。`,
          };
          const nextMessages = [...latest.messages, sysMsg];
          const hasEvidence =
            Boolean(latest.latestReview?.evidence) || nextMessages.some((m) => Boolean(m.reviewReport?.evidence));
          const codeOnlyReview = hasEvidence
            ? selectReview(
                { ...latest, worktree: nextWorktree, messages: nextMessages, latestReview: null },
                effectivePostCodeTreeHash,
                effectivePostBaseBranchHead,
                effectivePostBaselineHead,
              )
            : latest.latestReview;
          return {
            state: {
              ...latest,
              worktree: nextWorktree,
              messages: nextMessages,
              latestReview: codeOnlyReview,
              attentionReason: null,
            },
            ...(nextPlanMarkdown !== undefined ? { planMarkdown: nextPlanMarkdown } : {}),
            diffStats: nextDiffStats,
            ...(willRestoreCode
              ? {
                  observedCodeTreeHash: effectivePostCodeTreeHash,
                  observedBaseBranchHead: effectivePostBaseBranchHead,
                  observedBaselineHead: effectivePostBaselineHead ?? null,
                }
              : {}),
          };
        }

        const keptMessages = latest.messages.slice(0, idx);
        const removedSlice = latest.messages.slice(idx);
        removedMessages = removedSlice.length;

        const removedRunIds = new Set(removedSlice.map((m) => m.runId).filter((id): id is string => Boolean(id)));
        const rewoundRuns: AgentRunRecord[] = [];
        const nextRuns = latest.runs.map((run) => {
          if (removedRunIds.has(run.id) || run.startedAt >= targetMsg.at) {
            rewoundRuns.push(run);
            return { ...run, rewound: true };
          }
          return run;
        });

        const keptIds = new Set(keptMessages.map((m) => m.id));
        const preservedProviderSessions = resolvePreservedProviderSessions({
          providerSessions: latest.providerSessions,
          keptMessageIds: keptIds,
          removedMessages: removedSlice,
          rewoundRuns,
          postCodeTreeHash,
        });
        const compactionSurvives = Boolean(
          latest.compactedUpToMessageId && keptIds.has(latest.compactedUpToMessageId),
        );

        let nextChecks = latest.latestChecks;
        if (nextChecks && nextChecks.ranAt >= targetMsg.at) {
          const prevCheckMsg = [...keptMessages].reverse().find((m) => m.checksSnapshot);
          nextChecks = prevCheckMsg?.checksSnapshot ?? null;
        }

        const hasEvidenceReports =
          Boolean(latest.latestReview?.evidence) ||
          keptMessages.some((m) => !m.delegation && Boolean(m.reviewReport?.evidence));
        let nextReview = latest.latestReview;
        if (hasEvidenceReports) {
          nextReview = selectReview(
            {
              ...latest,
              worktree: nextWorktree,
              messages: keptMessages,
              latestReview: null,
            },
            effectivePostCodeTreeHash,
            effectivePostBaseBranchHead,
            effectivePostBaselineHead,
          );
        } else if (nextReview && nextReview.reviewedAt >= targetMsg.at) {
          const prevReviewMsg = [...keptMessages]
            .reverse()
            .find((m) => !m.delegation && m.reviewReport && m.reviewReport.evidence?.coverage !== "partial");
          nextReview = prevReviewMsg?.reviewReport ?? null;
        }

        return {
          state: {
            ...latest,
            worktree: nextWorktree,
            messages: keptMessages,
            queuedTurns: [],
            runs: nextRuns,
            // Preserve untouched native sessions strictly before the rewind boundary when code tree hash matches;
            // invalidate any session touched by a dispatched/succeeded rewound run.
            providerSessions: preservedProviderSessions,
            latestChecks: nextChecks,
            latestReview: nextReview,
            attentionReason: null,
            ...(compactionSurvives
              ? {}
              : {
                  compactedSummary: null,
                  compactedUpToMessageId: null,
                  compactedFiles: null,
                }),
          },
          ...(nextPlanMarkdown !== undefined ? { planMarkdown: nextPlanMarkdown } : {}),
          diffStats: nextDiffStats,
          ...(effectivePostCodeTreeHash !== null || effectivePostBaseBranchHead !== null
            ? {
                observedCodeTreeHash: effectivePostCodeTreeHash,
                observedBaseBranchHead: effectivePostBaseBranchHead,
                observedBaselineHead: effectivePostBaselineHead ?? null,
              }
            : {}),
        };
      });
    } catch (err) {
      // If task.json mutation failed after restoring git, attempt best-effort rollback from the durable backup.
      if (willRestoreCode && durableGitBackup) {
        await restoreTaskWorktreeToCheckpoint(base, taskId, {
          gitCommit: durableGitBackup.snapshotCommit,
          baseHead: durableGitBackup.head,
          indexTree: durableGitBackup.indexTree,
          ...(parentLeaseId ? { parentLeaseId } : {}),
        }).catch(() => {});
      }
      throw err;
    }

    // Step 5: Stamp post-rewind revision & workspace fingerprints onto the backup for stale-undo validation.
    const postPlan = readTaskPlanMarkdown(base, taskId);
    const postPlanHash = postPlan !== null ? computeTaskPlanSha256(postPlan) : null;
    atomicWriteJson(backupPath, {
      ...backup,
      postRewindRevision: updatedState.revision,
      postRewindCodeTreeHash: postCodeTreeHash,
      postRewindIndexTreeOid: postIndexTreeOid,
      postRewindPlanHash: postPlanHash,
    } satisfies PersistedRewindBackup);

    return { updatedState, removedMessages, nextDiffStats };
  };

  const rewindWtPath =
    willRestoreCode && current.worktree.enabled && current.worktree.path && fs.existsSync(current.worktree.path)
      ? canonicalRoot(current.worktree.path)
      : null;

  const { updatedState, removedMessages, nextDiffStats } = rewindWtPath
    ? await withCodeRootLock(rewindWtPath, "write", { kind: "worktree:rewind", taskId }, (lease) =>
        executeRewind(lease.id),
      )
    : await executeRewind();

  pruneOldRewindBackupsAndRefs(base, taskId, updatedState);

  return {
    backupId,
    mode: input.mode,
    removedMessages,
    restoredCode: willRestoreCode,
    restoredPlan: willRestorePlan,
    restoredMessage: targetMsg,
    diffStats: nextDiffStats,
  };
}

/**
 * Restores a task from a persisted rewind backup (one-click Undo Rewind).
 * Validates task revision, worktree state, and plan.md BEFORE modifying Git or task state
 * so stale undo requests can never overwrite newer turns, rewinds, or manual edits.
 */
export async function undoTaskRewind(
  projectRoot: string,
  taskId: string,
  backupId: string,
): Promise<{
  state: TaskState;
  diffStats: TaskDiffStats;
  restoredCode: boolean;
  restoredPlan: boolean;
}> {
  const base = canonicalRoot(projectRoot);
  assertTaskId(taskId);
  if (!TOKEN_ID_RE.test(backupId)) {
    throw new MangosteenError("invalid_input", "无效的回退备份 ID");
  }
  const backupDir = taskRewindBackupsDir(base, taskId);
  if (!fs.existsSync(backupDir)) {
    throw new MangosteenError("not_found", "该回退备份已过期或已被撤销");
  }
  const backupPath = resolveSafePath(backupDir, `${backupId}.json`);
  if (!fs.existsSync(backupPath)) {
    throw new MangosteenError("not_found", "该回退备份已过期或已被撤销");
  }
  const backup = readJsonStrict<PersistedRewindBackup>(backupPath, 4 * 1024 * 1024);

  // Guard 1: Verify task revision BEFORE touching Git or task.json.
  // Fail closed if `postRewindRevision` is missing (e.g. incomplete backup after a mid-rewind crash).
  const current = readTaskState(base, taskId);
  if (current.status === "closed") {
    throw new MangosteenError("invalid_transition", "任务已关闭，请先重新打开后再撤销回退");
  }
  if (backup.postRewindRevision === undefined || current.revision !== backup.postRewindRevision) {
    throw new MangosteenError(
      "revision_conflict",
      "回退之后任务已产生新的对话或变更，为避免覆盖最新记录已拒绝撤销该次历史回退",
    );
  }

  const executeUndo = async (parentLeaseId?: string) => {
    // Re-verify revision inside the worktree write lease before touching Git.
    const lockedCurrent = readTaskState(base, taskId);
    if (lockedCurrent.status === "closed") {
      throw new MangosteenError("invalid_transition", "任务已关闭，请先重新打开后再撤销回退");
    }
    if (backup.postRewindRevision === undefined || lockedCurrent.revision !== backup.postRewindRevision) {
      throw new MangosteenError(
        "revision_conflict",
        "回退之后任务已产生新的对话或变更，为避免覆盖最新记录已拒绝撤销该次历史回退",
      );
    }

    // Guard 2: Verify worktree state has not been manually modified since the rewind.
    if (backup.restoredCode) {
      const liveFp = await inspectWorktreeStateFingerprint(base, taskId, { parentLeaseId });
      if (backup.postRewindCodeTreeHash === undefined || liveFp.codeTreeHash !== backup.postRewindCodeTreeHash) {
        throw new MangosteenError(
          "conflict",
          "回退之后工作区代码已被手动修改，为避免覆盖您的改动已阻止撤销回退",
        );
      }
      if (backup.postRewindIndexTreeOid === undefined || liveFp.indexTreeOid !== backup.postRewindIndexTreeOid) {
        throw new MangosteenError(
          "conflict",
          "回退之后 Git 暂存区已被修改，为避免覆盖您的改动已阻止撤销回退",
        );
      }
    }

    // Guard 3: Verify plan.md has not been modified since the rewind.
    if (backup.restoredPlan) {
      const livePlan = readTaskPlanMarkdown(base, taskId);
      const livePlanHash = livePlan !== null ? computeTaskPlanSha256(livePlan) : null;
      if (backup.postRewindPlanHash === undefined || livePlanHash !== backup.postRewindPlanHash) {
        throw new MangosteenError(
          "conflict",
          "回退之后 plan.md 已被修改，为避免覆盖最新方案已阻止撤销回退",
        );
      }
    }

    let preUndoBackup: Awaited<ReturnType<typeof captureWorktreeDurableBackup>> | null = null;
    if (backup.restoredCode && backup.previousGitSnapshot) {
      preUndoBackup = await captureWorktreeDurableBackup(base, taskId, `${backupId}-pre-undo`, { parentLeaseId });
    }

    let restoredCode = false;
    let restoredPlan = false;
    let nextDiffStats: TaskDiffStats =
      readTaskIndex(base).tasks.find((t) => t.id === taskId)?.diffStats ?? {
        additions: 0,
        deletions: 0,
        filesChanged: 0,
      };

    if (backup.restoredCode && backup.previousGitSnapshot) {
      const gitRes = await restoreTaskWorktreeToCheckpoint(base, taskId, {
        gitCommit: backup.previousGitSnapshot,
        baseHead: backup.previousGitHead,
        worktreeBaseHead: backup.previousState.worktree.baseHead,
        indexTree: backup.previousIndexTree,
        parentLeaseId,
      });
      restoredCode = true;
      nextDiffStats = gitRes.diffStats;
    }

    let planMarkdown: string | null | undefined = undefined;
    if (backup.restoredPlan) {
      if (backup.previousPlanHash === null) {
        planMarkdown = null;
        restoredPlan = true;
      } else {
        const snap = readTaskPlanSnapshot(base, taskId, backup.previousPlanHash);
        if (snap !== null) {
          planMarkdown = snap;
          restoredPlan = true;
        }
      }
    }

    let nextState: TaskState;
    let keepPreUndoRefs = false;
    try {
      nextState = await mutateTask(base, taskId, backup.postRewindRevision, (latest) => ({
        state: {
          ...backup.previousState,
          // Keep providerSessions cleared so subsequent turns rebuild via fresh_handoff without stale CLI state.
          providerSessions: {},
          nextDispatchSeq: Math.max(latest.nextDispatchSeq ?? 0, backup.previousState.nextDispatchSeq ?? 0),
        },
        ...(planMarkdown !== undefined ? { planMarkdown } : {}),
        diffStats: nextDiffStats,
      }));
    } catch (err) {
      const committedOnDisk = err instanceof MangosteenError && err.details?.committed === true;
      if (committedOnDisk) {
        // task.json has already committed the undone state; do NOT roll back the restored Git tree
        // (which would split task state from code), and retain pre-undo backup refs for manual recovery.
        keepPreUndoRefs = true;
      } else if (restoredCode && preUndoBackup) {
        // Still holding the outer worktree write lease, so no intervening edits could have landed.
        try {
          await restoreTaskWorktreeToCheckpoint(base, taskId, {
            gitCommit: preUndoBackup.snapshotCommit,
            baseHead: preUndoBackup.head,
            worktreeBaseHead: lockedCurrent.worktree.baseHead,
            indexTree: preUndoBackup.indexTree,
            parentLeaseId,
          });
        } catch {
          // Compensation failed: retain pre-undo backup refs so the pre-undo state stays recoverable.
          keepPreUndoRefs = true;
        }
      }
      throw err;
    } finally {
      if (preUndoBackup && !keepPreUndoRefs) {
        const preRefRoot =
          lockedCurrent.worktree.path && fs.existsSync(lockedCurrent.worktree.path)
            ? lockedCurrent.worktree.path
            : base;
        if (preUndoBackup.backupRefName) deleteWorktreeSnapshotRef(preRefRoot, preUndoBackup.backupRefName);
        if (preUndoBackup.indexBackupRefName) deleteWorktreeSnapshotRef(preRefRoot, preUndoBackup.indexBackupRefName);
      }
    }

    return { nextState, nextDiffStats, restoredCode, restoredPlan };
  };

  const wtPath =
    backup.restoredCode && current.worktree.enabled && current.worktree.path && fs.existsSync(current.worktree.path)
      ? canonicalRoot(current.worktree.path)
      : null;

  const { nextState, nextDiffStats, restoredCode, restoredPlan } = wtPath
    ? await withCodeRootLock(wtPath, "write", { kind: "worktree:undo-rewind", taskId }, (lease) =>
        executeUndo(lease.id),
      )
    : await executeUndo();

  const refRoot =
    backup.previousState.worktree.path && fs.existsSync(backup.previousState.worktree.path)
      ? backup.previousState.worktree.path
      : base;
  if (backup.backupRefName) deleteWorktreeSnapshotRef(refRoot, backup.backupRefName);
  if (backup.indexBackupRefName) deleteWorktreeSnapshotRef(refRoot, backup.indexBackupRefName);
  try {
    fs.rmSync(backupPath, { force: true });
  } catch {
    // Best-effort cleanup.
  }

  pruneOldRewindBackupsAndRefs(base, taskId, nextState);

  return {
    state: nextState,
    diffStats: nextDiffStats,
    restoredCode,
    restoredPlan,
  };
}
