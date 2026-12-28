import * as fs from "node:fs";
import * as path from "node:path";
import {
  cleanupTaskWorktree,
  commitTaskAttachedBranch,
  createTaskPr,
  getTask,
  getTaskDiff,
  inspectTaskWorktree,
  isGeneralWorkspace,
  mergeTaskToMain,
  pushTaskDeliveryToRemote,
  readProjectMeta,
  readTaskIndex,
  readTaskState,
  resolveTaskCodeRoot,
  rollbackTaskToWipCheckpoint,
  serveTaskDiffImage,
  syncTaskPrStatus,
  syncTaskWorktreeWithMain,
  taskChecksDir,
} from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import { readBoundedText } from "../../core/fs.ts";
import { MAX_CHECK_LOG_BYTES } from "../../core/types.ts";
import { validateModelTarget } from "../../core/validate.ts";
import { detectDefaultPreviewCommand } from "../../hub/preview.ts";
import { jsonResponse, readBody, type ProjectApiContext } from "./shared.ts";

export async function handleTaskDeliveryRoutes(
  req: Request,
  url: URL,
  method: string,
  pathname: string,
  base: string,
  ctx: ProjectApiContext,
): Promise<Response | null> {
  const match = /^\/api\/tasks\/(task-[a-z0-9]{6,24})\/(.*)$/.exec(pathname);
  if (!match) return null;
  const taskId = match[1]!;
  const sub = match[2]!;

  if (method === "GET" && sub === "diff") {
    const diff = await getTaskDiff(base, taskId);
    return jsonResponse(diff);
  }

  if (method === "GET" && sub === "diff/file") {
    const relPath = url.searchParams.get("path") ?? "";
    const download = url.searchParams.get("download") === "1";
    const served = await serveTaskDiffImage(base, taskId, relPath, { download });
    return new Response(new Uint8Array(served.bytes), { status: 200, headers: served.headers });
  }

  if (method === "POST" && sub === "checks") {
    const body = await readBody<{ checkIds?: string[]; postSystemMessage?: boolean; forceFresh?: boolean }>(req);
    const snapshot = await ctx.executor.runManualTaskChecks(base, taskId, {
      checkIds: body.checkIds,
      postSystemMessage: body.postSystemMessage === true,
      forceFresh: body.forceFresh === true,
    });
    const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false }).catch(() => null);
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse({
      snapshot,
      detail: getTask(base, taskId, {
        diffStats: inspection?.diffStats,
        currentCodeTreeHash: inspection?.codeTreeHash ?? null,
        behindCommits: inspection?.behindCommits ?? 0,
        currentBaseBranchHead: inspection?.currentBaseBranchHead ?? null,
        currentBaselineHead: inspection?.baseHead ?? null,
      }),
    });
  }

  const checkLogMatch = /^checks\/([A-Za-z0-9._-]+)\/log$/.exec(sub);
  if (method === "GET" && checkLogMatch) {
    const resultId = checkLogMatch[1]!;
    const filePath = path.join(taskChecksDir(base, taskId), `${resultId}.log`);
    if (!fs.existsSync(filePath)) {
      throw new MangosteenError("not_found", "未找到该检查项的原始日志");
    }
    return jsonResponse({ log: readBoundedText(filePath, MAX_CHECK_LOG_BYTES) });
  }

  if (method === "POST" && sub === "deliver/suggest") {
    if (isGeneralWorkspace(base)) {
      throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持生成交付文本");
    }
    const body = await readBody<{ target?: unknown; force?: boolean }>(req);
    // An explicitly supplied target that fails validation is a client error (422 via corrupt_record),
    // never silently downgraded to the fallback chain.
    const target = body.target !== undefined ? validateModelTarget(body.target, "deliver.suggest.target") : undefined;
    const res = await ctx.executor.summarizeDelivery(base, taskId, {
      target,
      force: body.force === true,
    });
    return jsonResponse(res);
  }

  if (method === "POST" && sub === "deliver/merge") {
    const body = await readBody<{
      commitMessage?: string;
      targetBranch?: string;
      deleteSourceBranch?: boolean;
      push?: boolean;
      remote?: string;
    }>(req);
    const { res, activeIds } = await ctx.executor.withExclusiveTaskLock(
      base,
      taskId,
      "任务正在运行中，请等待当前运行完成或停止后再合入分支",
      async () => {
        ctx.executor.evictTaskWorkers(base, taskId, "deliver_merge");
        ctx.previewManager.stopPreview(base, taskId, "cleanup");
        ctx.terminalManager?.closeByTask(base, taskId);
        const ids = ctx.executor.getActiveTaskIdsForRoot(base);
        ids.delete(taskId);
        const merged = await mergeTaskToMain(base, taskId, {
          commitMessage: body.commitMessage,
          targetBranch: body.targetBranch,
          deleteSourceBranch: body.deleteSourceBranch === true,
          push: body.push === true,
          remote: body.remote,
          activeTaskIds: ids,
        });
        return { res: merged, activeIds: ids };
      },
    );
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    const siblingIdsToRefresh = new Set<string>();
    for (const item of res.cascadeResults) {
      if (item.taskId !== taskId) siblingIdsToRefresh.add(item.taskId);
    }
    for (const activeId of activeIds) {
      if (activeId !== taskId) siblingIdsToRefresh.add(activeId);
    }
    for (const siblingId of siblingIdsToRefresh) {
      ctx.broadcastUi({ type: "task.updated", root: base, taskId: siblingId });
    }
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse({ ...res, detail: getTask(base, taskId) });
  }

  if (method === "POST" && sub === "deliver/commit") {
    const body = await readBody<{
      commitMessage?: string;
      push?: boolean;
      remote?: string;
      releaseLocalWorktree?: boolean;
    }>(req);
    const release = body.releaseLocalWorktree !== false;
    const res = await ctx.executor.withExclusiveTaskLock(
      base,
      taskId,
      "任务正在运行中，请等待当前运行完成或停止后再整理提交",
      async () => {
        if (release) {
          ctx.executor.evictTaskWorkers(base, taskId, "deliver_commit");
          ctx.previewManager.stopPreview(base, taskId, "cleanup");
          ctx.terminalManager?.closeByTask(base, taskId);
        }
        return commitTaskAttachedBranch(base, taskId, {
          commitMessage: body.commitMessage,
          push: body.push === true,
          remote: body.remote,
          releaseLocalWorktree: release,
        });
      },
    );
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    ctx.broadcastUi({ type: "project.updated", root: base });
    const diffStats = readTaskIndex(base).tasks.find((t) => t.id === taskId)?.diffStats;
    return jsonResponse({ ...res, detail: getTask(base, taskId, { diffStats }) });
  }

  if (method === "POST" && sub === "deliver/push") {
    const body = await readBody<{ remote?: string; expectedCommitHash?: string }>(req);
    const res = await pushTaskDeliveryToRemote(base, taskId, {
      remote: body.remote,
      expectedCommitHash: body.expectedCommitHash,
    });
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    ctx.broadcastUi({ type: "project.updated", root: base });
    return jsonResponse({ ...res, detail: getTask(base, taskId) });
  }

  if (method === "POST" && sub === "deliver/pr") {
    const body = await readBody<{
      commitMessage?: string;
      prTitle?: string;
      prBody?: string;
      baseBranch?: string;
      releaseLocalWorktree?: boolean;
    }>(req);
    const res = await ctx.executor.withExclusiveTaskLock(
      base,
      taskId,
      "任务正在运行中，请等待当前运行完成或停止后再创建或更新 PR",
      async () => {
        if (body.releaseLocalWorktree) {
          ctx.executor.evictTaskWorkers(base, taskId, "deliver_pr");
          ctx.previewManager.stopPreview(base, taskId, "cleanup");
          ctx.terminalManager?.closeByTask(base, taskId);
        }
        return createTaskPr(base, taskId, {
          commitMessage: body.commitMessage,
          prTitle: body.prTitle,
          prBody: body.prBody,
          baseBranch: body.baseBranch,
          releaseLocalWorktree: body.releaseLocalWorktree,
          githubDeps: ctx.githubDeps,
        });
      },
    );
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    const diffStats = readTaskIndex(base).tasks.find((t) => t.id === taskId)?.diffStats;
    return jsonResponse({ ...res, detail: getTask(base, taskId, { diffStats }) });
  }

  if (method === "POST" && sub === "deliver/sync-pr") {
    const body = await readBody<{ forceDiscardWorktree?: boolean }>(req);
    const res = await syncTaskPrStatus(base, taskId, {
      githubDeps: ctx.githubDeps,
      forceDiscardWorktree: body.forceDiscardWorktree === true,
      checkTaskBusy: () => ctx.executor.isTaskBusy(base, taskId, { ignoreExclusive: true }),
      withCleanupLock: (fn) =>
        ctx.executor.withExclusiveTaskLock(base, taskId, "当前任务正在运行，无法清理 Worktree", fn),
    });
    if (res.cleanedWorktree) {
      ctx.executor.evictTaskWorkers(base, taskId, "sync_pr_cleanup");
      ctx.previewManager.stopPreview(base, taskId, "cleanup");
      ctx.terminalManager?.closeByTask(base, taskId);
    }
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    const diffStats = readTaskIndex(base).tasks.find((t) => t.id === taskId)?.diffStats;
    return jsonResponse({ ...res, detail: getTask(base, taskId, { diffStats }) });
  }

  if (method === "POST" && sub === "worktree/sync") {
    const res = await ctx.executor.withExclusiveTaskLock(
      base,
      taskId,
      "任务正在运行中，请等待当前运行完成或停止后再同步主干",
      () => {
        ctx.executor.evictTaskWorkers(base, taskId, "worktree_sync");
        return syncTaskWorktreeWithMain(base, taskId);
      },
    );
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse(res);
  }

  if (method === "POST" && sub === "worktree/rollback") {
    const body = await readBody<{ commitHash?: string }>(req);
    if (!body.commitHash) throw new MangosteenError("invalid_input", "缺少目标检查点 commitHash");
    const res = await ctx.executor.withExclusiveTaskLock(
      base,
      taskId,
      "任务正在运行中，请等待当前运行完成或停止后再回滚检查点",
      () => {
        ctx.executor.evictTaskWorkers(base, taskId, "worktree_rollback");
        return rollbackTaskToWipCheckpoint(base, taskId, body.commitHash!);
      },
    );
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse(res);
  }

  if (method === "POST" && sub === "worktree/cleanup") {
    const body = await readBody<{ force?: boolean }>(req);
    const res = await ctx.executor.withExclusiveTaskLock(
      base,
      taskId,
      "任务正在运行中，请先停止当前运行后再清理沙箱",
      async () => {
        ctx.executor.evictTaskWorkers(base, taskId, "worktree_cleanup");
        ctx.previewManager.stopPreview(base, taskId, "cleanup");
        ctx.terminalManager?.closeByTask(base, taskId);
        return cleanupTaskWorktree(base, taskId, {
          force: body.force === true,
          deleteBranch: true,
        });
      },
    );
    ctx.broadcastUi({ type: "task.updated", root: base, taskId });
    return jsonResponse(res);
  }

  if (sub === "preview") {
    const projectMeta = readProjectMeta(base);
    const configuredCommand = projectMeta.worktree?.previewCommand?.trim() ?? "";
    if (method === "GET") {
      const current = ctx.previewManager.getPreview(base, taskId, configuredCommand);
      if (current.state === "running") {
        const touched = ctx.previewManager.touchPreview(base, taskId);
        return jsonResponse({ preview: touched.preview });
      }
      if (!configuredCommand && !isGeneralWorkspace(base)) {
        try {
          const state = readTaskState(base, taskId);
          const codeRoot = resolveTaskCodeRoot(base, state.worktree, taskId);
          const detected = detectDefaultPreviewCommand(codeRoot) ?? "";
          if (detected) {
            return jsonResponse({ preview: { ...current, command: detected } });
          }
        } catch {
          // Best-effort auto-detect hint.
        }
      }
      return jsonResponse({ preview: current });
    }
    if (method === "POST") {
      if (isGeneralWorkspace(base)) {
        throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持沙箱预览");
      }
      const state = readTaskState(base, taskId);
      const codeRoot = resolveTaskCodeRoot(base, state.worktree, taskId);
      const preview = await ctx.previewManager.startPreview({
        projectRoot: base,
        taskId,
        codeRoot,
        command: configuredCommand,
        ...(state.worktree.enabled
          ? {
              expectedWorktreePath: state.worktree.path,
              expectedBranch: state.worktree.branch,
            }
          : {}),
      });
      return jsonResponse({ preview });
    }
    if (method === "DELETE") {
      const preview = ctx.previewManager.stopPreview(base, taskId, "manual");
      return jsonResponse({ preview });
    }
  }

  return null;
}
