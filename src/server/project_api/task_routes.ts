import * as fs from "node:fs";
import * as path from "node:path";
import {
  claimTaskAttachments,
  cleanupTaskWorktree,
  clearQueuedTurns,
  closeTask,
  createTask,
  createTaskWorktree,
  deleteTask,
  deleteTaskAttachment,
  deleteTaskPlan,
  ensureTaskWorktreeMounted,
  getTask,
  initProject,
  inspectTaskWorktree,
  isGeneralWorkspace,
  isProjectInitialized,
  listCodeRootFiles,
  listGeneralTaskScratchFiles,
  listTasks,
  previewTaskRewind,
  readGeneralTaskScratchFile,
  readTaskIndex,
  readTaskPlanMarkdown,
  readTaskRepoFilePreview,
  readTaskState,
  removeQueuedTurn,
  reopenTask,
  resolveTaskCodeRoot,
  rewindTaskToMessage,
  saveTaskPlan,
  serveTaskAttachment,
  taskHandoffPath,
  undoTaskRewind,
  updateQueuedTurn,
  updateReviewFindingDisposition,
  updateTaskMeta,
} from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import { atomicWriteFile } from "../../core/fs.ts";
import { checkoutMainWorkspaceBranch, readCurrentGitBranch } from "../../core/git.ts";
import { revParseCommit } from "../../core/git/commands.ts";
import { buildLivingHandoffMarkdown } from "../../hub/context_brief.ts";
import { createHandedOffTask, previewTaskHandoff } from "../../hub/handoff.ts";
import {
  exportGeneralTaskPromoteBundle,
  finalizeSourceTaskPromotion,
  importPromotedTaskIntoProject,
} from "../../hub/promote.ts";
import type {
  BranchRefSource,
  ModelTarget,
  ReviewFindingDisposition,
  TaskBranchMode,
  TaskFileMention,
  TaskHandoffOriginMode,
  TaskInteractionMode,
  TaskPasteBlockHint,
  TaskRewindMode,
  TaskTier,
} from "../../core/types.ts";
import { jsonResponse, readBody, readStringArray, type ProjectApiContext } from "./shared.ts";

const mainDirCreateLocks = new Map<string, Promise<unknown>>();

async function withMainDirCreateSerialization<T>(base: string, fn: () => Promise<T>): Promise<T> {
  const prev = mainDirCreateLocks.get(base) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate, () => gate);
  mainDirCreateLocks.set(base, next);
  try {
    await prev.catch(() => {});
    return await fn();
  } finally {
    release();
    if (mainDirCreateLocks.get(base) === next) {
      mainDirCreateLocks.delete(base);
    }
  }
}

export async function handleTaskRoutes(
  req: Request,
  url: URL,
  method: string,
  pathname: string,
  base: string,
  ctx: ProjectApiContext,
): Promise<Response | null> {
  // Collection: GET /api/tasks, POST /api/tasks
  if (method === "GET" && pathname === "/api/tasks") {
    const scopeParam = url.searchParams.get("scope");
    const scope = scopeParam === "closed" || scopeParam === "all" ? scopeParam : "open";
    const query = url.searchParams.get("q") ?? "";
    const runtime = ctx.executor.getRuntimeSignalsForRoot(base);
    const items = listTasks(base, { scope, query, runtimeByTaskId: runtime });
    return jsonResponse({ items });
  }

  if (method === "POST" && pathname === "/api/tasks") {
    const body = await readBody<{
      title?: string;
      initialPrompt?: string;
      mode?: TaskInteractionMode;
      tier?: TaskTier;
      useWorktree?: boolean;
      branchMode?: TaskBranchMode;
      branch?: string;
      branchSource?: BranchRefSource;
      baseBranch?: string;
      stagedAttachmentIds?: string[];
      mentions?: TaskFileMention[];
      pasteBlockHints?: TaskPasteBlockHint[];
      runnerOverride?: ModelTarget;
      skillName?: string;
    }>(req);

    if (!isProjectInitialized(base)) {
      await initProject(base, {
        privacyMode: "local",
      });
      ctx.ensureWatcherFor?.(base);
      ctx.broadcastUi({ type: "project.updated", root: base });
    }

    const isGeneral = isGeneralWorkspace(base);
    const resolvedBranchMode: TaskBranchMode = isGeneral
      ? "main_dir"
      : body.branchMode === "spawn" || body.branchMode === "attach" || body.branchMode === "main_dir"
        ? body.branchMode
        : body.useWorktree === false
          ? "main_dir"
          : "spawn";
    const useWorktree = !isGeneral && resolvedBranchMode !== "main_dir";
    const explicitBranch = typeof body.branch === "string" && body.branch.trim() ? body.branch.trim() : undefined;
    const explicitBaseBranch =
      typeof body.baseBranch === "string" && body.baseBranch.trim() ? body.baseBranch.trim() : undefined;
    const branchSource: BranchRefSource | undefined =
      body.branchSource === "remote" ? "remote" : body.branchSource === "local" ? "local" : undefined;

    const provisionTaskAndDispatch = async () => {
      let mainDirBranch: string | null = null;
      let mainDirHead: string | null = null;
      if (!isGeneral && resolvedBranchMode === "main_dir") {
        if (explicitBranch) {
          const activeIds = ctx.executor.getActiveTaskIdsForRoot(base);
          const hasActiveMainDirTask =
            activeIds.size > 0 &&
            readTaskIndex(base).tasks.some((t) => activeIds.has(t.id) && !t.worktreePath);
          const switched = await checkoutMainWorkspaceBranch(base, {
            branch: explicitBranch,
            source: branchSource ?? "local",
            hasActiveMainDirTask,
          });
          mainDirBranch = switched.branch;
          mainDirHead = switched.head;
          if (switched.switched) {
            ctx.broadcastUi({ type: "project.updated", root: base });
          }
        } else {
          mainDirBranch = await readCurrentGitBranch(base);
          mainDirHead = await revParseCommit(base, "HEAD");
        }
      }

      const created = await createTask(base, {
        title: body.title,
        initialPrompt: body.initialPrompt,
        mentions: body.mentions,
        pasteBlockHints: body.pasteBlockHints,
        mode: body.mode,
        tier: body.tier,
        worktree: useWorktree
          ? {
              enabled: true,
              branchMode: resolvedBranchMode,
              branchOwned: resolvedBranchMode === "spawn",
            }
          : {
              enabled: false,
              branchMode: "main_dir",
              branchOwned: false,
              branch: mainDirBranch,
              baseBranch: null,
              baseHead: mainDirHead,
            },
      });

      // Direct worktree provisioning on creation (explicit branch selections fail loudly & roll back the empty task).
      if (useWorktree) {
        const strictError = Boolean(explicitBranch || explicitBaseBranch || body.branchMode === "attach");
        try {
          await createTaskWorktree(base, created.id, {
            branchMode: resolvedBranchMode === "attach" ? "attach" : "spawn",
            branch: explicitBranch,
            branchSource,
            baseBranch: explicitBaseBranch,
          });
        } catch (err) {
          if (strictError) {
            await deleteTask(base, created.id).catch(() => {});
            throw err;
          }
        }
      }

      const attachmentIds = readStringArray(body.stagedAttachmentIds, 12);
      const claimed = attachmentIds.length > 0 ? await claimTaskAttachments(base, created.id, attachmentIds) : [];

      let dispatchResult = null;
      if (body.initialPrompt?.trim()) {
        dispatchResult = await ctx.executor.dispatchTaskTurn(base, created.id, {
          text: body.initialPrompt.trim(),
          mode: body.mode,
          attachments: claimed,
          mentions: body.mentions,
          pasteBlockHints: body.pasteBlockHints,
          runnerOverride: body.runnerOverride,
          skillName: body.skillName,
          dispatch: "send",
        });
      }
      return { created, dispatchResult };
    };

    const { created, dispatchResult } =
      !isGeneral && resolvedBranchMode === "main_dir"
        ? await withMainDirCreateSerialization(base, provisionTaskAndDispatch)
        : await provisionTaskAndDispatch();

    const runtime = ctx.executor.getRuntimeSignalsForRoot(base).get(created.id);
    const detail = getTask(base, created.id, { runtime });
    ctx.broadcastUi({ type: "task.updated", root: base, taskId: created.id });
    return jsonResponse({ detail, dispatch: dispatchResult }, 201);
  }

  if (method === "POST" && pathname === "/api/tasks/import-promoted") {
    const body = await readBody<{
      title?: string;
      useWorktree?: boolean;
      branchMode?: TaskBranchMode;
      branch?: string;
      branchSource?: BranchRefSource;
      baseBranch?: string;
      planMarkdown?: string | null;
      compactedSummary?: string | null;
      handoffMarkdown?: string | null;
      stagedAttachmentIds?: string[];
      attachmentMetadata?: Array<{ stagedId: string; source?: "user" | "assistant"; caption?: string }>;
      systemNotice?: string;
      initialPrompt?: string;
      runnerOverride?: ModelTarget;
    }>(req);

    const attachmentMetadata = Array.isArray(body.attachmentMetadata)
      ? body.attachmentMetadata.filter(
          (item): item is { stagedId: string; source?: "user" | "assistant"; caption?: string } =>
            Boolean(item && typeof item === "object" && typeof item.stagedId === "string"),
        )
      : undefined;

    const promoted = await importPromotedTaskIntoProject({
      targetRoot: base,
      title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : "转入任务",
      useWorktree: body.useWorktree,
      branchMode: body.branchMode,
      branch: typeof body.branch === "string" ? body.branch.trim() || undefined : undefined,
      branchSource: body.branchSource === "remote" ? "remote" : body.branchSource === "local" ? "local" : undefined,
      baseBranch: typeof body.baseBranch === "string" ? body.baseBranch.trim() || undefined : undefined,
      planMarkdown: typeof body.planMarkdown === "string" ? body.planMarkdown : null,
      compactedSummary: typeof body.compactedSummary === "string" ? body.compactedSummary : null,
      handoffMarkdown: typeof body.handoffMarkdown === "string" ? body.handoffMarkdown : null,
      stagedAttachmentIds: readStringArray(body.stagedAttachmentIds, 12),
      attachmentMetadata,
      systemNotice: typeof body.systemNotice === "string" ? body.systemNotice : undefined,
    });
    ctx.ensureWatcherFor?.(base);

    let dispatchResult = null;
    let dispatchError: string | null = null;
    if (typeof body.initialPrompt === "string" && body.initialPrompt.trim()) {
      try {
        dispatchResult = await ctx.executor.dispatchTaskTurn(base, promoted.task.id, {
          text: body.initialPrompt.trim(),
          mode: "auto",
          runnerOverride: body.runnerOverride,
          dispatch: "send",
        });
      } catch (err) {
        dispatchError = err instanceof Error ? err.message : String(err);
      }
    }

    const runtime = ctx.executor.getRuntimeSignalsForRoot(base).get(promoted.task.id);
    const detail = getTask(base, promoted.task.id, { runtime });
    ctx.broadcastUi({ type: "task.updated", root: base, taskId: promoted.task.id });
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse(
      {
        detail,
        copiedPlan: promoted.copiedPlan,
        copiedAttachmentsCount: promoted.copiedAttachmentsCount,
        hasSummary: promoted.hasSummary,
        dispatch: dispatchResult,
        ...(dispatchError ? { dispatchError } : {}),
      },
      201,
    );
  }

  // Item routes: /api/tasks/:id[/...]
  const match = /^\/api\/tasks\/(task-[a-z0-9]{6,24})(?:\/(.*))?$/.exec(pathname);
  if (!match) return null;
  const taskId = match[1]!;
  const sub = match[2] ?? "";

  if (method === "GET" && sub === "") {
    const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: true }).catch(() => null);
    const runtime = ctx.executor.getRuntimeSignalsForRoot(base).get(taskId);
    const detail = getTask(base, taskId, {
      diffStats: inspection?.diffStats,
      currentCodeTreeHash: inspection?.codeTreeHash ?? null,
      behindCommits: inspection?.behindCommits ?? 0,
      currentBaseBranchHead: inspection?.currentBaseBranchHead ?? null,
      currentBaselineHead: inspection?.baseHead ?? null,
      runtime,
    });
    const latest = detail.state.runs.filter(run => !run.rewound && run.action !== "summarize" && run.action !== "ask").at(-1);
    if (latest?.status === "failed") detail.recoveryTarget = ctx.executor.recoveryTarget(latest, detail.state.runs);
    if (latest?.status === "failed" && latest.reviewInput?.nativeReadOnly) {
      detail.nativeReviewTargets = ctx.executor.nativeReviewTargets();
    }
    const taskActiveRuns = ctx.executor.listActiveRuns(base).filter((r) => r.taskId === taskId);
    const activeRun = taskActiveRuns.find((r) => r.action !== "ask") ?? null;
    const activeOracleRun = taskActiveRuns.find((r) => r.action === "ask") ?? null;
    const pipelinePhase = ctx.executor.getPipelinePhase?.(base, taskId) ?? null;
    const preview = ctx.previewManager.getPreview(base, taskId);
    return jsonResponse({ detail, activeRun, activeOracleRun, pipelinePhase, preview });
  }

  if (method === "PATCH" && sub === "") {
    const body = await readBody<{
      title?: string;
      pinned?: boolean;
      mode?: TaskInteractionMode;
      tier?: TaskTier;
      expectedRevision?: number;
    }>(req);
    if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
      throw new MangosteenError("invalid_input", "pinned 必须是布尔值");
    }
    await updateTaskMeta(
      base,
      taskId,
      {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
        ...(body.mode !== undefined ? { mode: body.mode } : {}),
        ...(body.tier !== undefined ? { tier: body.tier } : {}),
      },
      body.expectedRevision,
    );
    const runtime = ctx.executor.getRuntimeSignalsForRoot(base).get(taskId);
    const detail = getTask(base, taskId, { runtime });
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse({ detail });
  }

  if (method === "PATCH" && sub === "review-findings") {
    const body = await readBody<{
      messageId?: string;
      reviewId?: string;
      findingId?: string;
      findingIndex?: number;
      disposition?: ReviewFindingDisposition;
      reason?: string;
    }>(req);
    const findingId = typeof body.findingId === "string" ? body.findingId.trim() : "";
    if (!findingId) {
      throw new MangosteenError("invalid_input", "缺少审查问题 ID");
    }
    if (body.disposition !== "open" && body.disposition !== "waived") {
      throw new MangosteenError("invalid_input", "disposition 必须是 open 或 waived");
    }
    await updateReviewFindingDisposition(base, taskId, {
      ...(typeof body.messageId === "string" && body.messageId.trim() ? { messageId: body.messageId.trim() } : {}),
      ...(typeof body.reviewId === "string" && body.reviewId.trim() ? { reviewId: body.reviewId.trim() } : {}),
      findingId,
      ...(typeof body.findingIndex === "number" ? { findingIndex: body.findingIndex } : {}),
      disposition: body.disposition,
      ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
    });
    const runtime = ctx.executor.getRuntimeSignalsForRoot(base).get(taskId);
    const detail = getTask(base, taskId, { runtime });
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse({ detail });
  }

  if (method === "POST" && sub === "promote-bundle") {
    if (!isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "仅支持从通用会话导出转入数据");
    }
    const body = await readBody<{ title?: string }>(req);
    const bundle = exportGeneralTaskPromoteBundle({
      sourceRoot: base,
      sourceTaskId: taskId,
      title: typeof body.title === "string" ? body.title : undefined,
    });
    return jsonResponse(bundle);
  }

  if (method === "POST" && sub === "record-promotion") {
    if (!isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "仅支持在通用会话上记录转入结果");
    }
    const body = await readBody<{
      projectId?: string;
      projectName?: string;
      targetTaskId?: string;
      targetTaskTitle?: string;
      closeSource?: boolean;
      profileId?: string;
      expectedSourceRevision?: number;
    }>(req);
    const targetProjectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
    const targetTaskId = typeof body.targetTaskId === "string" ? body.targetTaskId.trim() : "";
    if (!targetProjectId || !targetTaskId) {
      throw new MangosteenError("invalid_input", "缺少目标项目或任务标识");
    }
    const result = await finalizeSourceTaskPromotion(
      {
        sourceRoot: base,
        sourceTaskId: taskId,
        projectId: targetProjectId,
        projectName:
          typeof body.projectName === "string" && body.projectName.trim()
            ? body.projectName.trim()
            : targetProjectId,
        targetTaskId,
        targetTaskTitle:
          typeof body.targetTaskTitle === "string" && body.targetTaskTitle.trim()
            ? body.targetTaskTitle.trim()
            : targetTaskId,
        closeSource: body.closeSource,
        ...(typeof body.profileId === "string" && body.profileId.trim()
          ? { profileId: body.profileId.trim() }
          : {}),
        ...(typeof body.expectedSourceRevision === "number" && Number.isInteger(body.expectedSourceRevision)
          ? { expectedSourceRevision: body.expectedSourceRevision }
          : {}),
      },
      {
        executor: ctx.executor,
        onSourceUpdated: () => {
          ctx.broadcastUi({ type: "task.updated", root: base, taskId });
          ctx.broadcastUi({ type: "project.updated", root: base });
        },
      },
    );
    return jsonResponse(result);
  }

  if (method === "POST" && sub === "consult") {
    const body = await readBody<{
      question?: string;
      target?: ModelTarget;
      mentions?: TaskFileMention[];
      stagedAttachmentIds?: string[];
    }>(req);
    const question = (body.question ?? "").trim();
    if (!question) {
      throw new MangosteenError("invalid_input", "会诊问题不能为空");
    }
    const attachmentIds = readStringArray(body.stagedAttachmentIds, 12);
    const claimed = attachmentIds.length > 0 ? await claimTaskAttachments(base, taskId, attachmentIds) : [];
    const result = await ctx.executor.consultTask(base, taskId, {
      question,
      target: body.target,
      mentions: body.mentions,
      attachments: claimed,
    });
    const runtime = ctx.executor.getRuntimeSignalsForRoot(base).get(taskId);
    const detail = getTask(base, taskId, { runtime });
    return jsonResponse({ runId: result.runId, target: result.target, detail });
  }

  if (method === "POST" && sub === "retry") {
    const runId = await ctx.executor.retryReview(base, taskId, await readBody(req));
    return jsonResponse({ runId });
  }

  if (method === "POST" && sub === "turns") {
    const body = await readBody<{
      text?: string;
      mode?: TaskInteractionMode;
      stagedAttachmentIds?: string[];
      mentions?: TaskFileMention[];
      pasteBlockHints?: TaskPasteBlockHint[];
      runnerOverride?: ModelTarget;
      skillName?: string;
      dispatch?: "send" | "steer" | "queue";
    }>(req);
    const text = (body.text ?? "").trim();
    if (!text) {
      throw new MangosteenError("invalid_input", "消息内容不能为空");
    }
    const attachmentIds = readStringArray(body.stagedAttachmentIds, 12);
    const claimed = attachmentIds.length > 0 ? await claimTaskAttachments(base, taskId, attachmentIds) : [];
    const result = await ctx.executor.dispatchTaskTurn(base, taskId, {
      text,
      mode: body.mode,
      attachments: claimed,
      mentions: body.mentions,
      pasteBlockHints: body.pasteBlockHints,
      runnerOverride: body.runnerOverride,
      skillName: body.skillName,
      dispatch: body.dispatch ?? "send",
    });
    const runtime = ctx.executor.getRuntimeSignalsForRoot(base).get(taskId);
    const detail = getTask(base, taskId, { runtime });
    return jsonResponse({ result, detail });
  }

  if (method === "POST" && sub === "stop") {
    const body = await readBody<{ runId?: string }>(req);
    const cancelled = await ctx.executor.cancelTaskRun(base, taskId, body.runId);
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse({ cancelled });
  }

  // Rewind preview / execute / undo
  if (method === "GET" && sub === "rewind/preview") {
    const messageId = url.searchParams.get("messageId")?.trim() ?? "";
    if (!messageId) throw new MangosteenError("invalid_input", "缺少目标消息 ID");
    const preview = await previewTaskRewind(base, taskId, messageId);
    return jsonResponse({ preview });
  }

  if (method === "POST" && sub === "rewind") {
    const body = await readBody<{ messageId?: string; mode?: TaskRewindMode }>(req);
    const messageId = body.messageId?.trim() ?? "";
    const mode: TaskRewindMode = body.mode ?? "conversation_and_code";
    if (!messageId) throw new MangosteenError("invalid_input", "缺少目标消息 ID");
    return ctx.executor.withExclusiveTaskLock(
      base,
      taskId,
      "任务正在运行或执行回退中，请先停止或等待完成后再操作",
      async () => {
        ctx.executor.evictTaskWorkers(base, taskId, "rewind");
        const result = await rewindTaskToMessage(base, taskId, { messageId, mode });
        // Refresh living handoff archive immediately so next fresh_handoff matches the rewound state.
        const latestState = readTaskState(base, taskId);
        const insp = await inspectTaskWorktree(base, taskId, { syncIndex: true }).catch(() => null);
        try {
          atomicWriteFile(
            taskHandoffPath(base, taskId),
            buildLivingHandoffMarkdown({
              projectRoot: base,
              task: latestState,
              workspace: insp
                ? {
                    branch: insp.branch,
                    baseBranch: latestState.worktree.baseBranch,
                    diffStats: insp.diffStats,
                    changedFiles: insp.changedFiles,
                    codeTreeHash: insp.codeTreeHash,
                  }
                : undefined,
            }),
          );
        } catch {
          // Best-effort handoff rebuild.
        }
        ctx.broadcastUi({ type: "task.updated", root: base, taskId });
        const detail = getTask(base, taskId, {
          diffStats: insp?.diffStats ?? result.diffStats,
          currentCodeTreeHash: insp?.codeTreeHash ?? null,
          runtime: ctx.executor.getRuntimeSignalsForRoot(base).get(taskId),
        });
        return jsonResponse({ result, detail });
      },
    );
  }

  if (method === "POST" && sub === "rewind/undo") {
    const body = await readBody<{ backupId?: string }>(req);
    const backupId = body.backupId?.trim() ?? "";
    if (!backupId) throw new MangosteenError("invalid_input", "缺少回退备份 ID");
    return ctx.executor.withExclusiveTaskLock(
      base,
      taskId,
      "任务正在运行或执行回退中，请先停止或等待完成后再撤销回退",
      async () => {
        ctx.executor.evictTaskWorkers(base, taskId, "rewind_undo");
        const undone = await undoTaskRewind(base, taskId, backupId);
        const insp = await inspectTaskWorktree(base, taskId, { syncIndex: true }).catch(() => null);
        try {
          atomicWriteFile(
            taskHandoffPath(base, taskId),
            buildLivingHandoffMarkdown({
              projectRoot: base,
              task: undone.state,
              workspace: insp
                ? {
                    branch: insp.branch,
                    baseBranch: undone.state.worktree.baseBranch,
                    diffStats: insp.diffStats,
                    changedFiles: insp.changedFiles,
                    codeTreeHash: insp.codeTreeHash,
                  }
                : undefined,
            }),
          );
        } catch {
          // Best-effort handoff rebuild.
        }
        ctx.broadcastUi({ type: "task.updated", root: base, taskId });
        const detail = getTask(base, taskId, {
          diffStats: insp?.diffStats ?? undone.diffStats,
          currentCodeTreeHash: insp?.codeTreeHash ?? null,
          runtime: ctx.executor.getRuntimeSignalsForRoot(base).get(taskId),
        });
        return jsonResponse({
          restoredCode: undone.restoredCode,
          restoredPlan: undone.restoredPlan,
          diffStats: undone.diffStats,
          detail,
        });
      },
    );
  }

  if (method === "POST" && sub === "attention/dismiss") {
    await updateTaskMeta(base, taskId, { attentionReason: null });
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse({
      detail: getTask(base, taskId, { runtime: ctx.executor.getRuntimeSignalsForRoot(base).get(taskId) }),
    });
  }

  if (method === "POST" && sub === "queue/drain") {
    await updateTaskMeta(base, taskId, { attentionReason: null });
    await ctx.executor.resumeQueuedTurns(base, taskId);
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse({
      detail: getTask(base, taskId, { runtime: ctx.executor.getRuntimeSignalsForRoot(base).get(taskId) }),
    });
  }

  if (method === "DELETE" && sub === "queue") {
    await clearQueuedTurns(base, taskId);
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse({
      detail: getTask(base, taskId, { runtime: ctx.executor.getRuntimeSignalsForRoot(base).get(taskId) }),
    });
  }

  // Queued turn management: DELETE/PATCH /api/tasks/:id/queue/:queuedId
  const queueMatch = /^queue\/([A-Za-z0-9._-]+)(?:\/(steer))?$/.exec(sub);
  if (queueMatch) {
    const queuedId = queueMatch[1]!;
    const queueAction = queueMatch[2];
    if (method === "DELETE" && !queueAction) {
      await removeQueuedTurn(base, taskId, queuedId);
      ctx.broadcastUi({ type: "task.updated", root: base, taskId });
      return jsonResponse({ detail: getTask(base, taskId, { runtime: ctx.executor.getRuntimeSignalsForRoot(base).get(taskId) }) });
    }
    if (method === "PATCH" && !queueAction) {
      const body = await readBody<{ text?: string }>(req);
      if (!body.text?.trim()) throw new MangosteenError("invalid_input", "消息内容不能为空");
      await updateQueuedTurn(base, taskId, queuedId, body.text.trim());
      ctx.broadcastUi({ type: "task.updated", root: base, taskId });
      return jsonResponse({ detail: getTask(base, taskId, { runtime: ctx.executor.getRuntimeSignalsForRoot(base).get(taskId) }) });
    }
    if (method === "POST" && queueAction === "steer") {
      const state = readTaskState(base, taskId);
      const item = state.queuedTurns.find((q) => q.id === queuedId);
      if (!item) throw new MangosteenError("not_found", "排队消息不存在");
      await removeQueuedTurn(base, taskId, queuedId);
      const result = await ctx.executor.dispatchTaskTurn(base, taskId, {
        text: item.text,
        mode: item.mode,
        attachments: item.attachments,
        mentions: item.mentions,
        runnerOverride: item.runnerOverride,
        skillName: item.skillName,
        dispatch: "steer",
      });
      ctx.broadcastUi({ type: "task.updated", root: base, taskId });
      return jsonResponse({ result, detail: getTask(base, taskId, { runtime: ctx.executor.getRuntimeSignalsForRoot(base).get(taskId) }) });
    }
  }

  // Close / Reopen / Delete with Level 2 clean/dirty Worktree protection
  if (method === "POST" && sub === "close") {
    const body = await readBody<{ discardWorktree?: boolean }>(req);
    if (body.discardWorktree === undefined) {
      const check = await cleanupTaskWorktree(base, taskId, { dryRun: true });
      if (check.hadUnsavedWork) {
        return jsonResponse(
          {
            needsWorktreeDecision: true,
            message: "此任务沙箱中存在未合并代码改动，请选择保留 Worktree 仅关闭，或丢弃改动并清理磁盘",
          },
          409,
        );
      }
    }
    return ctx.executor.withTaskDrainLock(
      base,
      taskId,
      {
        skipPostRunWorktree: body.discardWorktree === true,
        waitForSettleMs: 5_000,
      },
      async () => {
        ctx.executor.evictTaskWorkers(base, taskId, "task_close");
        ctx.previewManager.stopPreview(base, taskId, "cleanup");
        const cleanup = await cleanupTaskWorktree(base, taskId, {
          force: body.discardWorktree === true,
          deleteBranch: true,
        });
        if (cleanup.cleaned) {
          ctx.terminalManager?.closeByTask(base, taskId);
        }
        if (cleanup.hadUnsavedWork && body.discardWorktree === undefined) {
          return jsonResponse(
            {
              needsWorktreeDecision: true,
              message: "此任务沙箱中存在未合并代码改动，请选择保留 Worktree 仅关闭，或丢弃改动并清理磁盘",
            },
            409,
          );
        }
        await closeTask(base, taskId);
        ctx.broadcastUi({ type: "task.updated", root: base, taskId });
        return jsonResponse({ detail: getTask(base, taskId), worktreeCleaned: cleanup.cleaned });
      },
    );
  }

  if (method === "POST" && sub === "reopen") {
    await reopenTask(base, taskId);
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse({ detail: getTask(base, taskId) });
  }

  if (method === "DELETE" && sub === "") {
    const force = url.searchParams.get("force") === "1";
    return ctx.executor.withTaskDrainLock(
      base,
      taskId,
      {
        skipPostRunWorktree: force,
        waitForSettleMs: 5_000,
      },
      async () => {
        ctx.executor.evictTaskWorkers(base, taskId, "task_delete");
        ctx.previewManager.stopPreview(base, taskId, "cleanup");
        ctx.terminalManager?.closeByTask(base, taskId);
        const cleanup = await cleanupTaskWorktree(base, taskId, { force, deleteBranch: true });
        if (cleanup.hadUnsavedWork && !force) {
          throw new MangosteenError("conflict", "沙箱内存在未合并代码改动，请确认后再强制删除任务");
        }
        await deleteTask(base, taskId);
        ctx.broadcastUi({ type: "task.deleted", root: base, taskId });
        return jsonResponse({ deleted: true });
      },
    );
  }

  // Optional plan.md CRUD
  if (sub === "plan") {
    if (method === "GET") {
      return jsonResponse({ planMarkdown: readTaskPlanMarkdown(base, taskId) });
    }
    if (method === "PUT") {
      const body = await readBody<{ markdown?: string }>(req);
      await saveTaskPlan(base, taskId, body.markdown ?? "");
      ctx.broadcastUi({ type: "task.updated", root: base, taskId });
      return jsonResponse({ planMarkdown: readTaskPlanMarkdown(base, taskId) });
    }
    if (method === "DELETE") {
      await deleteTaskPlan(base, taskId);
      ctx.broadcastUi({ type: "task.updated", root: base, taskId });
      return jsonResponse({ planMarkdown: null });
    }
  }

  // Fuzzy file search inside task's codeRoot for Composer @mentions
  if (method === "GET" && sub === "files") {
    const q = url.searchParams.get("q") ?? "";
    const state = readTaskState(base, taskId);
    const codeRoot = resolveTaskCodeRoot(base, state.worktree, taskId);
    if (!fs.existsSync(codeRoot)) {
      return jsonResponse({ files: [] });
    }
    const files = listCodeRootFiles(codeRoot, q, 40);
    return jsonResponse({ files });
  }

  // Safe read-only repository source file preview (delegated to core revision source rules)
  if (method === "GET" && sub === "repo-file") {
    const rawRel = url.searchParams.get("path") ?? "";
    const preview = await readTaskRepoFilePreview(base, taskId, rawRel);
    return jsonResponse(preview);
  }

  // General conversation scratch artifacts listing & safe preview/download
  if (method === "GET" && sub === "scratch-files") {
    if (!isGeneralWorkspace(base)) {
      return jsonResponse({ files: [] });
    }
    readTaskState(base, taskId);
    return jsonResponse({ files: listGeneralTaskScratchFiles(taskId) });
  }

  if (method === "GET" && sub === "scratch-files/content") {
    if (!isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "仅通用会话支持临时文件浏览");
    }
    readTaskState(base, taskId);
    const relPath = url.searchParams.get("path") ?? "";
    const download = url.searchParams.get("download") === "1";
    const raw = url.searchParams.get("raw") === "1";
    const file = readGeneralTaskScratchFile(taskId, relPath, { download, raw });
    if (download || raw) {
      return new Response(new Uint8Array(file.bytes), { status: 200, headers: file.headers });
    }
    return jsonResponse({
      file: file.entry,
      content: file.text,
      truncated: file.truncated,
    });
  }

  // Next-turn / cross-model handoff context preview (read-only, zero LLM calls)
  if (method === "GET" && sub === "context/preview") {
    const harnessParam = url.searchParams.get("harness")?.trim();
    const modelParam = url.searchParams.get("model")?.trim();
    const modeParam = url.searchParams.get("mode")?.trim();
    const target =
      harnessParam && modelParam
        ? ({ harness: harnessParam, model: modelParam } as ModelTarget)
        : undefined;
    const mode = modeParam === "plan" || modeParam === "auto" ? modeParam : undefined;
    const preview = await ctx.executor.previewNextTurnContext(base, taskId, { target, mode });
    return jsonResponse({ preview });
  }

  // One-click task handoff / fork preview & execution
  if (method === "GET" && sub === "handoff/preview") {
    const goal = url.searchParams.get("goal") ?? undefined;
    const preview = await previewTaskHandoff(base, taskId, goal);
    return jsonResponse({ preview });
  }

  if (method === "POST" && sub === "handoff") {
    const body = await readBody<{
      title?: string;
      goal?: string;
      briefMarkdown?: string;
      originMode?: TaskHandoffOriginMode;
      copyPlan?: boolean;
      closeSource?: boolean;
      initialPrompt?: string;
      runnerOverride?: ModelTarget;
    }>(req);
    const result = await createHandedOffTask(
      {
        projectRoot: base,
        sourceTaskId: taskId,
        title: typeof body.title === "string" ? body.title : undefined,
        goal: typeof body.goal === "string" ? body.goal : undefined,
        briefMarkdown: typeof body.briefMarkdown === "string" ? body.briefMarkdown : undefined,
        originMode: body.originMode,
        copyPlan: typeof body.copyPlan === "boolean" ? body.copyPlan : undefined,
        closeSource: typeof body.closeSource === "boolean" ? body.closeSource : undefined,
        initialPrompt: typeof body.initialPrompt === "string" ? body.initialPrompt : undefined,
        runnerOverride: body.runnerOverride,
      },
      {
        executor: ctx.executor,
        onSourceUpdated: () => {
          ctx.broadcastUi({ type: "task.updated", root: base, taskId });
        },
        onTargetCreated: ({ taskId: newTaskId }) => {
          ctx.broadcastUi({ type: "task.updated", root: base, taskId: newTaskId });
          ctx.broadcastUi({ type: "project.updated", root: base });
        },
      },
    );
    return jsonResponse(result, 201);
  }

  // Run logs, traces & context snapshots
  const runMatch = /^runs\/([A-Za-z0-9._-]+)\/(log|trace|context)$/.exec(sub);
  if (method === "GET" && runMatch) {
    const runId = runMatch[1]!;
    const kind = runMatch[2]!;
    if (kind === "log") {
      return jsonResponse({ log: ctx.executor.readRunLog(base, taskId, runId) });
    }
    if (kind === "context") {
      const context = ctx.executor.readRunContext(base, taskId, runId);
      return jsonResponse({ context, hasContext: context !== null });
    }
    return jsonResponse(ctx.executor.readRunTrace(base, taskId, runId));
  }

  // Worktree persistent terminals (loopback-default guard is enforced in server/index.ts)
  if (sub === "terminals" && ctx.terminalManager) {
    if (method === "GET") {
      return jsonResponse({ terminals: ctx.terminalManager.listByTask(base, taskId) });
    }
    if (method === "POST") {
      const body = await readBody<{ cols?: number; rows?: number; reuseExisting?: boolean }>(req);
      const state = readTaskState(base, taskId);
      if (state.status === "closed") {
        throw new MangosteenError("invalid_transition", "任务已关闭，请先重新打开后再打开工作区终端");
      }
      const cwd = !isGeneralWorkspace(base)
        ? (
            await ensureTaskWorktreeMounted(base, taskId, {
              activeTaskIds: ctx.executor.getActiveTaskIdsForRoot(base),
            })
          ).codeRoot
        : resolveTaskCodeRoot(base, state.worktree, taskId, { createScratch: true });
      const terminal = ctx.terminalManager.createOrGet({
        projectRoot: base,
        taskId,
        cwd,
        cols: body.cols,
        rows: body.rows,
        reuseExisting: body.reuseExisting !== false,
      });
      return jsonResponse({ terminal }, 201);
    }
  }

  const termMatch = /^terminals\/(term-[a-z0-9]{6,24})$/.exec(sub);
  if (termMatch && method === "DELETE" && ctx.terminalManager) {
    const termId = termMatch[1]!;
    const info = ctx.terminalManager.getInfo(termId);
    if (!info || info.taskId !== taskId || info.projectRoot !== base) {
      return jsonResponse({ closed: false }, 404);
    }
    return jsonResponse({ closed: ctx.terminalManager.close(termId) });
  }

  // Attachments
  const attMatch = /^attachments\/([A-Za-z0-9._-]+)$/.exec(sub);
  if (attMatch) {
    const attId = attMatch[1]!;
    if (method === "GET") {
      const served = serveTaskAttachment(base, taskId, attId);
      return new Response(new Uint8Array(served.bytes), {
        status: 200,
        headers: served.headers,
      });
    }
    if (method === "DELETE") {
      await deleteTaskAttachment(base, taskId, attId);
      ctx.broadcastUi({ type: "task.updated", root: base, taskId });
      return jsonResponse({ deleted: true });
    }
  }

  return null;
}
