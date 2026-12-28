import * as fs from "node:fs";
import { withCodeRootLock } from "../core/code_lock.ts";
import {
  appendTaskMessage,
  applySnapshotTreeToWorktree,
  cleanupTaskWorktree,
  createTask,
  createTaskWorktree,
  deleteTask,
  getTask,
  inspectTaskWorktree,
  isGeneralWorkspace,
  mutateTask,
  readProjectMetaOrNull,
  readTaskPlanMarkdown,
  readTaskState,
  recordTaskHandoffLink,
  resolveTaskCodeRoot,
  saveTaskPlan,
  taskHandoffPath,
  type TaskPromotionCloseSkippedReason,
} from "../core/engine.ts";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteFile, canonicalRoot } from "../core/fs.ts";
import { captureWorkingTreeTreeOid, observeGitSnapshot, readCurrentGitBranch } from "../core/git.ts";
import { revParseCommit } from "../core/git/commands.ts";
import {
  TASK_HANDOFF_ORIGIN_MODES,
  type ModelTarget,
  type TaskDetail,
  type TaskDiffStats,
  type TaskHandoffOrigin,
  type TaskHandoffOriginMode,
} from "../core/types.ts";
import { clipHeadTailUtf8, deriveTitleFromPrompt, normalizeTitle, sanitizeOutput } from "../core/validate.ts";
import { buildTaskHandoffBrief } from "./context_brief.ts";
import type { HubExecutor } from "./executor.ts";

const MAX_USER_HANDOFF_BRIEF_BYTES = 16_000;

export interface TaskHandoffPreview {
  sourceTaskId: string;
  sourceTaskTitle: string;
  suggestedTitle: string;
  briefMarkdown: string;
  sourceBranch: string | null;
  baseBranch: string | null;
  isGitRepo: boolean;
  isGeneral: boolean;
  isDirty: boolean;
  canCarryCurrentBranch: boolean;
  canCarryCurrentState: boolean;
  hasPlan: boolean;
  diffStats: TaskDiffStats;
}

export interface CreateHandedOffTaskInput {
  projectRoot: string;
  sourceTaskId: string;
  title?: string;
  goal?: string;
  briefMarkdown?: string;
  originMode?: TaskHandoffOriginMode;
  copyPlan?: boolean;
  closeSource?: boolean;
  initialPrompt?: string;
  runnerOverride?: ModelTarget;
}

export interface CreateHandedOffTaskDeps {
  executor: Pick<HubExecutor, "dispatchTaskTurn" | "getRuntimeSignalsForRoot"> &
    Partial<Pick<HubExecutor, "withExclusiveTaskLock" | "isTaskBusy">>;
  onSourceUpdated?(info: { projectRoot: string; sourceTaskId: string }): void;
  onTargetCreated?(info: { projectRoot: string; taskId: string }): void;
}

export interface CreateHandedOffTaskResult {
  detail: TaskDetail;
  copiedPlan: boolean;
  originMode: TaskHandoffOriginMode;
  sourceClosed: boolean;
  sourceCloseSkippedReason?: TaskPromotionCloseSkippedReason | "dirty";
  sourceUpdateError?: string;
  dispatch: unknown;
  dispatchError?: string;
}

function buildSuggestedHandoffTitle(sourceTitle: string, goal?: string): string {
  const cleanGoal = goal?.trim();
  const baseFallback = sourceTitle.endsWith("（续）") ? sourceTitle : `${sourceTitle}（续）`;
  if (cleanGoal) {
    return normalizeTitle(deriveTitleFromPrompt(cleanGoal, { fallback: baseFallback }));
  }
  return normalizeTitle(baseFallback);
}

function formatOriginModeLabel(originMode: TaskHandoffOriginMode, isGitRepo: boolean): string {
  if (!isGitRepo) return "非 Git 工作区";
  switch (originMode) {
    case "current_state":
      return "携带未提交改动";
    case "current_branch":
      return "基于当前任务分支";
    case "base":
    default:
      return "基于基线分支";
  }
}

/**
 * Generates a read-only, deterministic preview for handing off / forking an existing task
 * into a fresh 0%-context task without mutating disk or Git state.
 */
export async function previewTaskHandoff(
  root: string,
  taskId: string,
  goal?: string,
): Promise<TaskHandoffPreview> {
  const base = canonicalRoot(root);
  const sourceTask = readTaskState(base, taskId);
  const general = isGeneralWorkspace(base);
  const insp = await inspectTaskWorktree(base, taskId).catch(() => null);
  const isGitRepo = !general && Boolean(insp?.isGitRepo);
  const sourceBranch = insp?.branch ?? sourceTask.worktree.branch ?? null;
  const baseBranch = sourceTask.worktree.baseBranch ?? null;
  const isDirty = Boolean(isGitRepo && insp?.dirty);
  const hasLocalSourceBranch = Boolean(
    isGitRepo && sourceBranch && (await revParseCommit(base, `refs/heads/${sourceBranch}`)),
  );
  const srcCodeRoot = insp?.codeRoot ?? resolveTaskCodeRoot(base, sourceTask.worktree, sourceTask.id);
  const canCarryCurrentState = Boolean(isGitRepo && isDirty && fs.existsSync(srcCodeRoot));
  const hasPlan = Boolean(readTaskPlanMarkdown(base, taskId)?.trim());

  const briefMarkdown = buildTaskHandoffBrief({
    projectRoot: base,
    task: sourceTask,
    goal,
    workspace: insp
      ? {
          branch: sourceBranch,
          baseBranch,
          diffStats: insp.diffStats,
          changedFiles: insp.changedFiles,
          codeTreeHash: insp.codeTreeHash,
          behindCommits: insp.behindCommits,
          currentBaseBranchHead: insp.currentBaseBranchHead,
          dirty: insp.dirty,
        }
      : undefined,
  });

  return {
    sourceTaskId: sourceTask.id,
    sourceTaskTitle: sourceTask.title,
    suggestedTitle: buildSuggestedHandoffTitle(sourceTask.title, goal),
    briefMarkdown,
    sourceBranch,
    baseBranch,
    isGitRepo,
    isGeneral: general,
    isDirty,
    canCarryCurrentBranch: hasLocalSourceBranch,
    canCarryCurrentState,
    hasPlan,
    diffStats: insp?.diffStats ?? { additions: 0, deletions: 0, filesChanged: 0 },
  };
}

/**
 * Forks / hands off a task into a brand-new 0%-context task (`providerSessions: {}`),
 * supporting `base` / `current_branch` / `current_state` Git origins, non-Git & general workspace
 * fallbacks, editable 1-page brief, optional `plan.md` copy, best-effort reverse provenance link,
 * and optional immediate Turn 1 dispatch.
 */
export async function createHandedOffTask(
  input: CreateHandedOffTaskInput,
  deps: CreateHandedOffTaskDeps,
): Promise<CreateHandedOffTaskResult> {
  const base = canonicalRoot(input.projectRoot);
  const sourceTask = readTaskState(base, input.sourceTaskId);
  const general = isGeneralWorkspace(base);
  const requestedOriginMode: TaskHandoffOriginMode = input.originMode ?? "base";
  if (!(TASK_HANDOFF_ORIGIN_MODES as readonly string[]).includes(requestedOriginMode)) {
    throw new MangosteenError("invalid_input", `不支持的交接代码起点模式: ${String(input.originMode)}`);
  }

  const projectMeta = readProjectMetaOrNull(base);
  const sourceInsp = await inspectTaskWorktree(base, sourceTask.id).catch(() => null);
  const isGitRepo = !general && Boolean(sourceInsp?.isGitRepo);
  const worktreeEnabled = isGitRepo && projectMeta?.worktree?.enabled !== false;
  const sourceBranch = sourceInsp?.branch ?? sourceTask.worktree.branch ?? null;
  const srcCodeRoot = sourceInsp?.codeRoot ?? resolveTaskCodeRoot(base, sourceTask.worktree, sourceTask.id);
  const hasLocalSourceBranch = Boolean(
    isGitRepo && sourceBranch && (await revParseCommit(base, `refs/heads/${sourceBranch}`)),
  );

  // Resolve effective originMode and capture any read-locked snapshot before creating the new task.
  let effectiveOriginMode: TaskHandoffOriginMode = worktreeEnabled ? requestedOriginMode : "base";
  let capturedSrcHead: string | null = null;
  let capturedSnapshotOid: string | null = null;

  if (worktreeEnabled && effectiveOriginMode === "current_branch" && !hasLocalSourceBranch) {
    effectiveOriginMode = "base";
  } else if (worktreeEnabled && effectiveOriginMode === "current_state") {
    if (!fs.existsSync(srcCodeRoot)) {
      effectiveOriginMode = hasLocalSourceBranch ? "current_branch" : "base";
    } else {
      await withCodeRootLock(
        srcCodeRoot,
        "read",
        { kind: "worktree:handoff_snapshot", taskId: sourceTask.id },
        async () => {
          const head = await revParseCommit(srcCodeRoot, "HEAD");
          if (!head) {
            throw new MangosteenError("execution_failed", "无法读取源工作区 HEAD，无法携带当前改动");
          }
          capturedSrcHead = head;
          const snap = await observeGitSnapshot(srcCodeRoot, { bypassCoalesce: true });
          if (snap?.dirty) {
            const snapshotOid = await captureWorkingTreeTreeOid(srcCodeRoot, head, { strict: true });
            if (snapshotOid && snapshotOid !== head) {
              capturedSnapshotOid = snapshotOid;
            }
          }
        },
      );
    }
  }

  const rawBrief =
    typeof input.briefMarkdown === "string" && input.briefMarkdown.trim().length > 0
      ? clipHeadTailUtf8(
          sanitizeOutput(input.briefMarkdown.trim(), Number.MAX_SAFE_INTEGER).text,
          MAX_USER_HANDOFF_BRIEF_BYTES - 1_200,
          1_000,
        ).text
      : buildTaskHandoffBrief({
          projectRoot: base,
          task: sourceTask,
          goal: input.goal,
          workspace: sourceInsp
            ? {
                branch: sourceBranch,
                baseBranch: sourceTask.worktree.baseBranch,
                diffStats: sourceInsp.diffStats,
                changedFiles: sourceInsp.changedFiles,
                codeTreeHash: sourceInsp.codeTreeHash,
                behindCommits: sourceInsp.behindCommits,
                currentBaseBranchHead: sourceInsp.currentBaseBranchHead,
                dirty: sourceInsp.dirty,
              }
            : undefined,
        });

  const resolvedTitle = input.title?.trim()
    ? normalizeTitle(input.title.trim())
    : buildSuggestedHandoffTitle(sourceTask.title, input.goal);

  let mainDirBranch: string | null = null;
  let mainDirHead: string | null = null;
  if (!general && !worktreeEnabled && isGitRepo) {
    mainDirBranch = await readCurrentGitBranch(base);
    mainDirHead = await revParseCommit(base, "HEAD");
  }

  const handedOffAt = Date.now();
  const created = await createTask(base, {
    title: resolvedTitle,
    mode: "auto",
    worktree: general
      ? { enabled: false, branchMode: "main_dir", branchOwned: false }
      : worktreeEnabled
        ? { enabled: true, branchMode: "spawn", branchOwned: true }
        : {
            enabled: false,
            branchMode: "main_dir",
            branchOwned: false,
            branch: mainDirBranch,
            baseBranch: null,
            baseHead: mainDirHead,
          },
  });

  let copiedPlan = false;
  try {
    if (worktreeEnabled) {
      if (effectiveOriginMode === "current_state" && capturedSrcHead) {
        const wtState = await createTaskWorktree(base, created.id, {
          branchMode: "spawn",
          baseBranch: sourceBranch ?? sourceTask.worktree.baseBranch ?? undefined,
          baseRef: capturedSrcHead,
        });
        if (capturedSnapshotOid && wtState.path) {
          await applySnapshotTreeToWorktree(wtState.path, capturedSnapshotOid, { taskId: created.id });
        }
      } else if (effectiveOriginMode === "current_branch" && sourceBranch) {
        await createTaskWorktree(base, created.id, {
          branchMode: "spawn",
          branch: sourceBranch,
          branchSource: "local",
          baseBranch: sourceBranch,
        });
      } else {
        await createTaskWorktree(base, created.id, {
          branchMode: "spawn",
          baseBranch: sourceTask.worktree.baseBranch ?? undefined,
          baseRef: sourceTask.worktree.baseRef ?? undefined,
        });
      }
    }

    if (input.copyPlan !== false) {
      const sourcePlan = readTaskPlanMarkdown(base, sourceTask.id);
      if (sourcePlan && sourcePlan.trim().length > 0) {
        await saveTaskPlan(base, created.id, sourcePlan);
        copiedPlan = true;
      }
    }

    try {
      atomicWriteFile(taskHandoffPath(base, created.id), rawBrief);
    } catch {
      // Best-effort handoff.md archive write.
    }

    const handedOffFrom: TaskHandoffOrigin = {
      taskId: sourceTask.id,
      taskTitle: normalizeTitle(sourceTask.title),
      branch: sourceBranch,
      handedOffAt,
      originMode: effectiveOriginMode,
    };

    await mutateTask(base, created.id, undefined, (current) => ({
      state: {
        ...current,
        compactedSummary: rawBrief,
        handedOffFrom,
        providerSessions: {},
      },
    }));

    const modeLabel = formatOriginModeLabel(effectiveOriginMode, worktreeEnabled);
    const extraParts = [modeLabel];
    if (copiedPlan) extraParts.push("含 plan.md");
    extraParts.push("全新 0% 上下文");
    await appendTaskMessage(base, created.id, {
      role: "system",
      text: `已从任务「${sourceTask.title}」交接创建（${extraParts.join(" · ")}）。`,
    });
  } catch (err) {
    await cleanupTaskWorktree(base, created.id, { force: true, deleteBranch: true }).catch(() => {});
    await deleteTask(base, created.id).catch(() => {});
    throw err;
  }

  // Best-effort reverse link on source task; never fail the newly created task.
  let sourceClosed = false;
  let sourceCloseSkippedReason: TaskPromotionCloseSkippedReason | "dirty" | undefined;
  let sourceUpdateError: string | undefined;
  const wantCloseSource = input.closeSource === true;

  try {
    const sourceHasUnsavedWork = Boolean(isGitRepo && (sourceInsp?.dirty || sourceInsp?.hasUnsavedWork));
    if (wantCloseSource && sourceHasUnsavedWork) {
      sourceCloseSkippedReason = "dirty";
      await recordTaskHandoffLink(base, sourceTask.id, {
        taskId: created.id,
        taskTitle: resolvedTitle,
        handedOffAt,
        closeSource: false,
      });
    } else if (wantCloseSource) {
      try {
        let recorded: Awaited<ReturnType<typeof recordTaskHandoffLink>>;
        if (deps.executor.withExclusiveTaskLock) {
          recorded = await deps.executor.withExclusiveTaskLock(
            base,
            sourceTask.id,
            "源任务正在运行，交接后将保持打开",
            async () =>
              recordTaskHandoffLink(base, sourceTask.id, {
                taskId: created.id,
                taskTitle: resolvedTitle,
                handedOffAt,
                closeSource: true,
              }),
          );
        } else if (deps.executor.isTaskBusy?.(base, sourceTask.id)) {
          throw new MangosteenError("already_running", "源任务正在运行，交接后将保持打开");
        } else {
          recorded = await recordTaskHandoffLink(base, sourceTask.id, {
            taskId: created.id,
            taskTitle: resolvedTitle,
            handedOffAt,
            closeSource: true,
          });
        }
        sourceClosed = recorded.state.status === "closed";
        sourceCloseSkippedReason = recorded.closeSkippedReason;
      } catch (err) {
        if (err instanceof MangosteenError && err.code === "already_running") {
          sourceCloseSkippedReason = "running";
          await recordTaskHandoffLink(base, sourceTask.id, {
            taskId: created.id,
            taskTitle: resolvedTitle,
            handedOffAt,
            closeSource: false,
          });
        } else {
          throw err;
        }
      }
    } else {
      await recordTaskHandoffLink(base, sourceTask.id, {
        taskId: created.id,
        taskTitle: resolvedTitle,
        handedOffAt,
        closeSource: false,
      });
    }
    deps.onSourceUpdated?.({ projectRoot: base, sourceTaskId: sourceTask.id });
  } catch (err) {
    sourceUpdateError = err instanceof Error ? err.message : String(err);
  }

  deps.onTargetCreated?.({ projectRoot: base, taskId: created.id });

  let dispatchResult: unknown = null;
  let dispatchError: string | undefined;
  const trimmedPrompt = typeof input.initialPrompt === "string" ? input.initialPrompt.trim() : "";
  if (trimmedPrompt) {
    try {
      dispatchResult = await deps.executor.dispatchTaskTurn(base, created.id, {
        text: trimmedPrompt,
        mode: "auto",
        runnerOverride: input.runnerOverride,
        dispatch: "send",
      });
    } catch (err) {
      dispatchError = err instanceof Error ? err.message : String(err);
    }
  }

  const newInsp = await inspectTaskWorktree(base, created.id, { syncIndex: true }).catch(() => null);
  const runtime = deps.executor.getRuntimeSignalsForRoot(base).get(created.id);
  const detail = getTask(base, created.id, {
    diffStats: newInsp?.diffStats,
    currentCodeTreeHash: newInsp?.codeTreeHash ?? null,
    behindCommits: newInsp?.behindCommits ?? 0,
    currentBaseBranchHead: newInsp?.currentBaseBranchHead ?? null,
    currentBaselineHead: newInsp?.baseHead ?? null,
    runtime,
  });

  return {
    detail,
    copiedPlan,
    originMode: effectiveOriginMode,
    sourceClosed,
    ...(sourceCloseSkippedReason ? { sourceCloseSkippedReason } : {}),
    ...(sourceUpdateError ? { sourceUpdateError } : {}),
    dispatch: dispatchResult,
    ...(dispatchError ? { dispatchError } : {}),
  };
}
