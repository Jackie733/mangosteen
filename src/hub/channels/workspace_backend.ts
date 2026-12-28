import fs from "node:fs";
import path from "node:path";
import {
  discardStagedAttachments,
  stageUpload,
  type StageUploadInput,
} from "../../core/attachments.ts";
import {
  claimTaskAttachments,
  cleanupTaskWorktree,
  closeTask as closeTaskCore,
  commitTaskAttachedBranch as commitTaskAttachedBranchCore,
  createTask,
  createTaskPr as createTaskPrCore,
  createTaskWorktree,
  discoverProjectSkills,
  getTaskDiff as getTaskDiffCore,
  listTasks,
  mergeTaskToMain as mergeTaskToMainCore,
  pushTaskDeliveryToRemote as pushTaskDeliveryToRemoteCore,
  readTaskPlanMarkdown,
  readTaskStateOrNull,
  serveTaskAttachment,
  syncTaskPrStatus as syncTaskPrStatusCore,
  syncTaskWorktreeWithMain as syncTaskWorktreeWithMainCore,
  updateTaskMeta,
  type TaskDiffResponse,
  type TaskPromotionCloseSkippedReason,
} from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import {
  GENERAL_WORKSPACE_ID,
  type AttachmentMeta,
  type CascadeSyncItemResult,
  type DeliverySuggestResponse,
  type DiscoveredSkill,
  type ElicitationResponsePayload,
  type ModelTarget,
  type PendingElicitationItem,
  type TaskDeliveryState,
  type TaskDetail,
  type TaskInteractionMode,
  type TaskPrLink,
  type TaskState,
  type TaskSummary,
} from "../../core/types.ts";
import type { HubExecutor } from "../executor.ts";
import { getVisibleModelsForHarness, isHarnessDisabled } from "../model_visibility.ts";
import type { NodeTunnelServer } from "../nodes/node_tunnel_server.ts";
import { LOCAL_NODE_ID, parseScopedProjectId } from "../nodes/types.ts";
import type { PreviewManager } from "../preview.ts";
import { orchestratePromoteGeneralTask } from "../promote.ts";
import { readHubConfig } from "../registry.ts";
import type { TerminalManager } from "../terminal.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../types.ts";
import type { ChannelModelOption, ChannelWorkspace } from "./controller.ts";

export interface ChannelDispatchResult {
  kind: string;
  runId?: string;
  checksAllPassed?: boolean;
  attachmentCount?: number;
}

export interface ChannelCloseTaskResult {
  closed: boolean;
  needsWorktreeDecision?: boolean;
  message?: string;
  worktreeCleaned?: boolean;
}

export interface ChannelPromoteTaskResult {
  projectId: string;
  projectName: string;
  targetRoot: string;
  nodeId?: string;
  taskId: string;
  taskTitle: string;
  copiedPlan: boolean;
  copiedAttachmentsCount: number;
  hasSummary: boolean;
  sourceClosed: boolean;
  sourceCloseSkippedReason?: TaskPromotionCloseSkippedReason;
  sourceUpdateError?: string;
}

export interface ChannelWorkspaceBackend {
  listTasks(ws: ChannelWorkspace, opts?: { scope?: "open" | "closed" | "all"; query?: string }): Promise<TaskSummary[]>;
  readTask(ws: ChannelWorkspace, taskId: string): Promise<TaskState | null>;
  createTask(
    ws: ChannelWorkspace,
    input: { initialPrompt: string; useWorktree: boolean; mode?: TaskInteractionMode },
  ): Promise<{ id: string }>;
  dispatchTaskTurn(
    ws: ChannelWorkspace,
    taskId: string,
    input: {
      text: string;
      mode?: TaskInteractionMode;
      files?: StageUploadInput[];
      runnerOverride?: ModelTarget;
      skillName?: string;
    },
  ): Promise<ChannelDispatchResult>;
  cancelTaskRun(ws: ChannelWorkspace, taskId: string): Promise<boolean>;
  listPendingElicitations(ws: ChannelWorkspace): Promise<PendingElicitationItem[]>;
  resolveElicitation(
    ws: ChannelWorkspace,
    runId: string,
    elicitationId: string,
    response: ElicitationResponsePayload,
  ): Promise<void>;
  listSkills?(ws: ChannelWorkspace): Promise<DiscoveredSkill[]>;
  getTaskDiff?(ws: ChannelWorkspace, taskId: string): Promise<TaskDiffResponse>;
  readTaskPlan?(ws: ChannelWorkspace, taskId: string): Promise<string | null>;
  setTaskMode?(ws: ChannelWorkspace, taskId: string, mode: TaskInteractionMode): Promise<void>;
  suggestDelivery?(
    ws: ChannelWorkspace,
    taskId: string,
    opts?: { target?: ModelTarget; force?: boolean },
  ): Promise<DeliverySuggestResponse>;
  mergeTaskToMain?(
    ws: ChannelWorkspace,
    taskId: string,
    opts?: { commitMessage?: string; push?: boolean; remote?: string },
  ): Promise<{ delivery: TaskDeliveryState; cascadeResults: CascadeSyncItemResult[] }>;
  commitTaskAttachedBranch?(
    ws: ChannelWorkspace,
    taskId: string,
    opts?: { commitMessage?: string; push?: boolean; remote?: string; releaseLocalWorktree?: boolean },
  ): Promise<{ delivery: TaskDeliveryState }>;
  pushTaskDelivery?(
    ws: ChannelWorkspace,
    taskId: string,
    opts?: { remote?: string; expectedCommitHash?: string },
  ): Promise<{ delivery: TaskDeliveryState }>;
  createTaskPr?(
    ws: ChannelWorkspace,
    taskId: string,
    opts?: {
      commitMessage?: string;
      prTitle?: string;
      prBody?: string;
      baseBranch?: string;
      releaseLocalWorktree?: boolean;
    },
  ): Promise<{ delivery: TaskDeliveryState; pr: TaskPrLink }>;
  syncTaskPr?(
    ws: ChannelWorkspace,
    taskId: string,
  ): Promise<{
    pr: TaskPrLink;
    merged: boolean;
    cleanedWorktree: boolean;
    retainedWorktree?: boolean;
    retainReason?: string;
  }>;
  syncWorktreeWithMain?(
    ws: ChannelWorkspace,
    taskId: string,
  ): Promise<{ synced: boolean; conflict: boolean; message: string }>;
  closeTask?(ws: ChannelWorkspace, taskId: string, opts?: { discardWorktree?: boolean }): Promise<ChannelCloseTaskResult>;
  promoteGeneralTask?(
    sourceWs: ChannelWorkspace,
    sourceTaskId: string,
    targetWs: ChannelWorkspace,
    opts?: { title?: string; closeSource?: boolean },
  ): Promise<ChannelPromoteTaskResult>;
  readAttachment?(ws: ChannelWorkspace, taskId: string, attachment: AttachmentMeta): Promise<Buffer | null>;
  listModelsForNode?(nodeId: string): ChannelModelOption[];
  getNodeDisplayName?(nodeId: string): string | undefined;
  subscribe?(listener: (event: Record<string, unknown>) => void): () => void;
}

function visibleModelsFromHarnesses(
  harnesses: HarnessInfo[],
  visibility?: HubModelVisibilityConfig,
): ChannelModelOption[] {
  const out: ChannelModelOption[] = [];
  for (const harness of harnesses) {
    if (!harness.installed || isHarnessDisabled(visibility, harness.id)) continue;
    for (const model of getVisibleModelsForHarness(harness, visibility)) {
      out.push({
        harness: harness.id,
        harnessLabel: harness.label,
        model: model.id,
        label: model.label || model.id,
        ...(model.supportedEfforts?.length ? { supportedEfforts: model.supportedEfforts } : {}),
        ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
        ...(model.effortLocked ? { effortLocked: true } : {}),
      });
    }
  }
  return out;
}

function remoteProjectQuery(ws: ChannelWorkspace): string {
  const { localProjectId } = parseScopedProjectId(ws.id);
  return `project=${encodeURIComponent(localProjectId)}`;
}

export function createHubChannelBackend(options: {
  executor: Pick<
    HubExecutor,
    | "subscribe"
    | "dispatchTaskTurn"
    | "getRuntimeSignalsForRoot"
    | "cancelTaskRun"
    | "listPendingElicitations"
    | "resolveElicitation"
  > &
    Partial<
      Pick<
        HubExecutor,
        | "getHarnessesSnapshot"
        | "summarizeDelivery"
        | "getActiveTaskIdsForRoot"
        | "isTaskBusy"
        | "withExclusiveTaskLock"
        | "withTaskDrainLock"
        | "evictTaskWorkers"
      >
    >;
  createTask?: typeof createTask;
  resolveProjects?: () => ChannelWorkspace[];
  nodeTunnel?: NodeTunnelServer;
  previewManager?: Pick<PreviewManager, "stopPreview">;
  terminalManager?: Pick<TerminalManager, "closeByTask">;
  ensureWatcherFor?: (root: string) => void;
  broadcastUi?: (event: Record<string, unknown>) => void;
  subscribeHubEvents?: (listener: (event: Record<string, unknown>) => void) => () => void;
}): ChannelWorkspaceBackend {
  const { executor, nodeTunnel, previewManager, terminalManager, ensureWatcherFor, broadcastUi, subscribeHubEvents } = options;
  const createTaskImpl = options.createTask ?? createTask;

  const isRemote = (ws: ChannelWorkspace): boolean => Boolean(ws.nodeId && ws.nodeId !== LOCAL_NODE_ID);

  const releaseLocalTaskRuntime = (root: string, taskId: string, opts: { closeTerminal?: boolean } = {}) => {
    executor.evictTaskWorkers?.(root, taskId);
    previewManager?.stopPreview(root, taskId, "cleanup");
    if (opts.closeTerminal !== false) {
      terminalManager?.closeByTask(root, taskId);
    }
  };

  const runExclusiveLocal = async <T>(
    root: string,
    taskId: string,
    busyMessage: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    if (executor.withExclusiveTaskLock) {
      return executor.withExclusiveTaskLock(root, taskId, busyMessage, fn);
    }
    if (executor.isTaskBusy?.(root, taskId)) {
      throw new MangosteenError("conflict", busyMessage);
    }
    return fn();
  };

  const assertOnline = (ws: ChannelWorkspace): string => {
    const nodeId = ws.nodeId ?? LOCAL_NODE_ID;
    if (!nodeTunnel || !nodeTunnel.isNodeOnline(nodeId)) {
      throw new MangosteenError(
        "node_offline",
        `设备「${ws.nodeName ?? nodeId}」当前离线，开机重连后可继续操作`,
      );
    }
    return nodeId;
  };

  return {
    async listTasks(ws, opts = {}) {
      if (!isRemote(ws)) {
        return listTasks(ws.root, {
          scope: opts.scope,
          query: opts.query,
          runtimeByTaskId: executor.getRuntimeSignalsForRoot(ws.root),
        });
      }
      const nodeId = ws.nodeId!;
      if (!nodeTunnel || !nodeTunnel.isNodeOnline(nodeId)) return [];
      const params = new URLSearchParams();
      params.set("project", parseScopedProjectId(ws.id).localProjectId);
      if (opts.scope) params.set("scope", opts.scope);
      if (opts.query) params.set("q", opts.query);
      try {
        const res = await nodeTunnel.requestJson<{ items?: TaskSummary[] }>(
          nodeId,
          "GET",
          `/api/tasks?${params.toString()}`,
          undefined,
          { timeoutMs: 4_000 },
        );
        return res.items ?? [];
      } catch {
        return [];
      }
    },

    async readTask(ws, taskId) {
      if (!isRemote(ws)) {
        try {
          return readTaskStateOrNull(ws.root, taskId);
        } catch {
          return null;
        }
      }
      const nodeId = assertOnline(ws);
      try {
        const res = await nodeTunnel!.requestJson<{ detail?: TaskDetail }>(
          nodeId,
          "GET",
          `/api/tasks/${encodeURIComponent(taskId)}?${remoteProjectQuery(ws)}`,
          undefined,
          { timeoutMs: 5_000 },
        );
        return res.detail?.state ?? null;
      } catch (err) {
        // Only treat an explicit 404/not_found as a missing task; propagate transient
        // tunnel/network errors so the channel controller does not discard focus.
        if (err instanceof MangosteenError && (err.code === "not_found" || err.code === "not_initialized")) {
          return null;
        }
        throw err;
      }
    },

    async createTask(ws, input) {
      if (!isRemote(ws)) {
        const created = await createTaskImpl(ws.root, {
          initialPrompt: input.initialPrompt,
          ...(input.mode ? { mode: input.mode } : {}),
          ...(input.useWorktree ? { worktree: { enabled: true } } : {}),
        });
        if (input.useWorktree && !options.createTask && fs.existsSync(path.join(ws.root, ".git"))) {
          await createTaskWorktree(ws.root, created.id).catch(() => {});
        }
        return { id: created.id };
      }
      const nodeId = assertOnline(ws);
      const res = await nodeTunnel!.requestJson<{ detail: TaskDetail }>(
        nodeId,
        "POST",
        `/api/tasks?${remoteProjectQuery(ws)}`,
        {
          ...(input.mode ? { mode: input.mode } : {}),
          useWorktree: input.useWorktree,
        },
      );
      return { id: res.detail.state.id };
    },

    async dispatchTaskTurn(ws, taskId, input) {
      if (!isRemote(ws)) {
        let stagedIds: string[] = [];
        try {
          let attachments: AttachmentMeta[] | undefined;
          if (input.files?.length) {
            const staged = stageUpload(input.files);
            stagedIds = staged.map((item) => item.id);
            attachments = await claimTaskAttachments(ws.root, taskId, stagedIds);
            stagedIds = [];
          }
          const result = await executor.dispatchTaskTurn(ws.root, taskId, {
            text: input.text,
            ...(input.mode ? { mode: input.mode } : {}),
            ...(attachments?.length ? { attachments } : {}),
            ...(input.runnerOverride ? { runnerOverride: input.runnerOverride } : {}),
            ...(input.skillName ? { skillName: input.skillName } : {}),
            dispatch: "send",
          });
          return {
            kind: result.kind,
            ...("runId" in result && typeof result.runId === "string" ? { runId: result.runId } : {}),
            checksAllPassed: "checksAllPassed" in result ? result.checksAllPassed : undefined,
            attachmentCount: attachments?.length ?? 0,
          };
        } catch (error) {
          if (stagedIds.length) discardStagedAttachments(stagedIds);
          throw error;
        }
      }

      const nodeId = assertOnline(ws);
      let stagedAttachmentIds: string[] = [];
      if (input.files?.length) {
        const form = new FormData();
        for (const file of input.files) {
          form.append("files", new Blob([new Uint8Array(file.bytes)]), file.name);
        }
        const uploadReq = new Request("http://hub.internal/api/uploads", { method: "POST", body: form });
        const uploadRes = await nodeTunnel!.proxyHttp(nodeId, uploadReq, "/api/uploads");
        const uploadJson = (await uploadRes.json().catch(() => null)) as {
          attachments?: AttachmentMeta[];
          error?: { message?: string };
        } | null;
        if (!uploadRes.ok || !uploadJson?.attachments) {
          throw new MangosteenError("execution_failed", uploadJson?.error?.message || "远端附件上传失败");
        }
        stagedAttachmentIds = uploadJson.attachments.map((item) => item.id);
      }

      const res = await nodeTunnel!.requestJson<{
        result?: { kind?: string; runId?: string; checksAllPassed?: boolean };
        dispatch?: { kind?: string; runId?: string; checksAllPassed?: boolean };
        kind?: string;
        runId?: string;
        checksAllPassed?: boolean;
      }>(nodeId, "POST", `/api/tasks/${encodeURIComponent(taskId)}/turns?${remoteProjectQuery(ws)}`, {
        text: input.text,
        ...(input.mode ? { mode: input.mode } : {}),
        ...(stagedAttachmentIds.length ? { stagedAttachmentIds } : {}),
        ...(input.runnerOverride ? { runnerOverride: input.runnerOverride } : {}),
        ...(input.skillName ? { skillName: input.skillName } : {}),
        dispatch: "send",
      });
      return {
        kind: res.result?.kind ?? res.dispatch?.kind ?? res.kind ?? "dispatched",
        runId: res.result?.runId ?? res.dispatch?.runId ?? res.runId,
        checksAllPassed: res.result?.checksAllPassed ?? res.dispatch?.checksAllPassed ?? res.checksAllPassed,
        attachmentCount: stagedAttachmentIds.length,
      };
    },

    async cancelTaskRun(ws, taskId) {
      if (!isRemote(ws)) {
        return executor.cancelTaskRun(ws.root, taskId);
      }
      const nodeId = assertOnline(ws);
      const res = await nodeTunnel!.requestJson<{ cancelled?: boolean }>(
        nodeId,
        "POST",
        `/api/tasks/${encodeURIComponent(taskId)}/stop?${remoteProjectQuery(ws)}`,
        {},
      );
      return Boolean(res.cancelled);
    },

    async listPendingElicitations(ws) {
      if (!isRemote(ws)) {
        return executor.listPendingElicitations(ws.root);
      }
      const nodeId = ws.nodeId!;
      if (!nodeTunnel || !nodeTunnel.isNodeOnline(nodeId)) return [];
      const cached = nodeTunnel
        .listRemotePendingElicitations()
        .filter((item) => item.nodeId === nodeId && item.root === ws.root);
      if (cached.length > 0) return cached;
      try {
        const live = await nodeTunnel.requestJson<{ elicitations?: PendingElicitationItem[] }>(
          nodeId,
          "GET",
          "/api/runs/elicitations",
          undefined,
          { timeoutMs: 4_000 },
        );
        return (live.elicitations ?? []).filter((item) => item.root === ws.root);
      } catch {
        return [];
      }
    },

    async resolveElicitation(ws, runId, elicitationId, response) {
      if (!isRemote(ws)) {
        executor.resolveElicitation(runId, elicitationId, response);
        return;
      }
      const nodeId = assertOnline(ws);
      await nodeTunnel!.requestJson(
        nodeId,
        "POST",
        `/api/runs/${encodeURIComponent(runId)}/elicitations/${encodeURIComponent(elicitationId)}?${remoteProjectQuery(ws)}`,
        response,
      );
    },

    async listSkills(ws) {
      if (!isRemote(ws)) {
        try {
          return discoverProjectSkills(ws.root);
        } catch {
          return [];
        }
      }
      const nodeId = ws.nodeId!;
      if (!nodeTunnel || !nodeTunnel.isNodeOnline(nodeId)) return [];
      try {
        const res = await nodeTunnel.requestJson<{ skills?: DiscoveredSkill[] }>(
          nodeId,
          "GET",
          `/api/skills?${remoteProjectQuery(ws)}`,
          undefined,
          { timeoutMs: 4_000 },
        );
        return res.skills ?? [];
      } catch {
        return [];
      }
    },

    async getTaskDiff(ws, taskId) {
      if (!isRemote(ws)) {
        return getTaskDiffCore(ws.root, taskId);
      }
      const nodeId = assertOnline(ws);
      return nodeTunnel!.requestJson<TaskDiffResponse>(
        nodeId,
        "GET",
        `/api/tasks/${encodeURIComponent(taskId)}/diff?${remoteProjectQuery(ws)}`,
        undefined,
        { timeoutMs: 10_000 },
      );
    },

    async readTaskPlan(ws, taskId) {
      if (!isRemote(ws)) {
        try {
          return readTaskPlanMarkdown(ws.root, taskId);
        } catch {
          return null;
        }
      }
      const nodeId = assertOnline(ws);
      try {
        const res = await nodeTunnel!.requestJson<{ planMarkdown?: string | null }>(
          nodeId,
          "GET",
          `/api/tasks/${encodeURIComponent(taskId)}/plan?${remoteProjectQuery(ws)}`,
          undefined,
          { timeoutMs: 5_000 },
        );
        return typeof res.planMarkdown === "string" ? res.planMarkdown : null;
      } catch {
        return null;
      }
    },

    async setTaskMode(ws, taskId, mode) {
      if (!isRemote(ws)) {
        await updateTaskMeta(ws.root, taskId, { mode });
        return;
      }
      const nodeId = assertOnline(ws);
      await nodeTunnel!.requestJson(
        nodeId,
        "PATCH",
        `/api/tasks/${encodeURIComponent(taskId)}?${remoteProjectQuery(ws)}`,
        { mode },
        { timeoutMs: 5_000 },
      );
    },

    async suggestDelivery(ws, taskId, opts = {}) {
      if (!isRemote(ws)) {
        if (!executor.summarizeDelivery) {
          throw new MangosteenError("capability_unsupported", "当前执行器不支持 AI 生成提交文本");
        }
        return executor.summarizeDelivery(ws.root, taskId, opts);
      }
      const nodeId = assertOnline(ws);
      return nodeTunnel!.requestJson<DeliverySuggestResponse>(
        nodeId,
        "POST",
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/suggest?${remoteProjectQuery(ws)}`,
        opts,
        { timeoutMs: 45_000 },
      );
    },

    async mergeTaskToMain(ws, taskId, opts = {}) {
      if (!isRemote(ws)) {
        return runExclusiveLocal(
          ws.root,
          taskId,
          "任务正在运行中，请等待当前运行完成或停止后再合入主干",
          async () => {
            releaseLocalTaskRuntime(ws.root, taskId);
            const activeIds = executor.getActiveTaskIdsForRoot
              ? new Set(executor.getActiveTaskIdsForRoot(ws.root))
              : undefined;
            activeIds?.delete(taskId);
            return mergeTaskToMainCore(ws.root, taskId, {
              commitMessage: opts.commitMessage,
              push: opts.push === true,
              remote: opts.remote,
              activeTaskIds: activeIds,
            });
          },
        );
      }
      const nodeId = assertOnline(ws);
      return nodeTunnel!.requestJson<{ delivery: TaskDeliveryState; cascadeResults: CascadeSyncItemResult[] }>(
        nodeId,
        "POST",
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/merge?${remoteProjectQuery(ws)}`,
        {
          ...(opts.commitMessage ? { commitMessage: opts.commitMessage } : {}),
          ...(opts.push ? { push: true } : {}),
          ...(opts.remote ? { remote: opts.remote } : {}),
        },
        { timeoutMs: 90_000 },
      );
    },

    async commitTaskAttachedBranch(ws, taskId, opts = {}) {
      if (!isRemote(ws)) {
        return runExclusiveLocal(
          ws.root,
          taskId,
          "任务正在运行中，请等待当前运行完成或停止后再提交分支",
          async () => {
            if (opts.releaseLocalWorktree !== false) {
              releaseLocalTaskRuntime(ws.root, taskId);
            } else {
              executor.evictTaskWorkers?.(ws.root, taskId);
            }
            return commitTaskAttachedBranchCore(ws.root, taskId, {
              commitMessage: opts.commitMessage,
              push: opts.push === true,
              remote: opts.remote,
              releaseLocalWorktree: opts.releaseLocalWorktree,
            });
          },
        );
      }
      const nodeId = assertOnline(ws);
      return nodeTunnel!.requestJson<{ delivery: TaskDeliveryState }>(
        nodeId,
        "POST",
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/commit?${remoteProjectQuery(ws)}`,
        {
          ...(opts.commitMessage ? { commitMessage: opts.commitMessage } : {}),
          ...(opts.push ? { push: true } : {}),
          ...(opts.remote ? { remote: opts.remote } : {}),
          ...(opts.releaseLocalWorktree !== undefined ? { releaseLocalWorktree: opts.releaseLocalWorktree } : {}),
        },
        { timeoutMs: 90_000 },
      );
    },

    async pushTaskDelivery(ws, taskId, opts = {}) {
      if (!isRemote(ws)) {
        return pushTaskDeliveryToRemoteCore(ws.root, taskId, opts);
      }
      const nodeId = assertOnline(ws);
      return nodeTunnel!.requestJson<{ delivery: TaskDeliveryState }>(
        nodeId,
        "POST",
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/push?${remoteProjectQuery(ws)}`,
        {
          ...(opts.remote ? { remote: opts.remote } : {}),
          ...(opts.expectedCommitHash ? { expectedCommitHash: opts.expectedCommitHash } : {}),
        },
        { timeoutMs: 65_000 },
      );
    },

    async createTaskPr(ws, taskId, opts = {}) {
      if (!isRemote(ws)) {
        return runExclusiveLocal(
          ws.root,
          taskId,
          "任务正在运行中，请等待当前运行完成或停止后再创建或更新 PR",
          async () => {
            if (opts.releaseLocalWorktree) {
              releaseLocalTaskRuntime(ws.root, taskId);
            } else {
              executor.evictTaskWorkers?.(ws.root, taskId);
            }
            return createTaskPrCore(ws.root, taskId, opts);
          },
        );
      }
      const nodeId = assertOnline(ws);
      return nodeTunnel!.requestJson<{ delivery: TaskDeliveryState; pr: TaskPrLink }>(
        nodeId,
        "POST",
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/pr?${remoteProjectQuery(ws)}`,
        opts,
        { timeoutMs: 90_000 },
      );
    },

    async syncTaskPr(ws, taskId) {
      if (!isRemote(ws)) {
        const res = await syncTaskPrStatusCore(ws.root, taskId, {
          checkTaskBusy: () => executor.isTaskBusy?.(ws.root, taskId, { ignoreExclusive: true }) ?? false,
          ...(executor.withExclusiveTaskLock
            ? {
                withCleanupLock: <T>(fn: () => Promise<T>) =>
                  executor.withExclusiveTaskLock!(ws.root, taskId, "当前任务正在运行，无法清理 Worktree", fn),
              }
            : {}),
        });
        if (res.cleanedWorktree) {
          releaseLocalTaskRuntime(ws.root, taskId);
        }
        return res;
      }
      const nodeId = assertOnline(ws);
      return nodeTunnel!.requestJson<{
        pr: TaskPrLink;
        merged: boolean;
        cleanedWorktree: boolean;
        retainedWorktree?: boolean;
        retainReason?: string;
      }>(
        nodeId,
        "POST",
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/sync-pr?${remoteProjectQuery(ws)}`,
        {},
        { timeoutMs: 30_000 },
      );
    },

    async syncWorktreeWithMain(ws, taskId) {
      if (!isRemote(ws)) {
        return runExclusiveLocal(
          ws.root,
          taskId,
          "任务正在运行中，请等待当前运行完成或停止后再同步主干",
          async () => {
            executor.evictTaskWorkers?.(ws.root, taskId);
            return syncTaskWorktreeWithMainCore(ws.root, taskId);
          },
        );
      }
      const nodeId = assertOnline(ws);
      return nodeTunnel!.requestJson<{ synced: boolean; conflict: boolean; message: string }>(
        nodeId,
        "POST",
        `/api/tasks/${encodeURIComponent(taskId)}/worktree/sync?${remoteProjectQuery(ws)}`,
        {},
        { timeoutMs: 30_000 },
      );
    },

    async closeTask(ws, taskId, opts = {}) {
      if (!isRemote(ws)) {
        if (opts.discardWorktree === undefined) {
          const check = await cleanupTaskWorktree(ws.root, taskId, { dryRun: true });
          if (check.hadUnsavedWork) {
            return {
              closed: false,
              needsWorktreeDecision: true,
              message: "此任务沙箱中存在未合并代码改动，请选择保留 Worktree 仅关闭，或丢弃改动并清理磁盘。",
            };
          }
        }
        const doClose = async () => {
          executor.evictTaskWorkers?.(ws.root, taskId);
          previewManager?.stopPreview(ws.root, taskId, "cleanup");
          const cleanup = await cleanupTaskWorktree(ws.root, taskId, {
            force: opts.discardWorktree === true,
            deleteBranch: true,
          });
          if (cleanup.cleaned) {
            terminalManager?.closeByTask(ws.root, taskId);
          }
          if (cleanup.hadUnsavedWork && opts.discardWorktree === undefined) {
            return {
              closed: false,
              needsWorktreeDecision: true,
              message: "此任务沙箱中存在未合并代码改动，请选择保留 Worktree 仅关闭，或丢弃改动并清理磁盘。",
            };
          }
          await closeTaskCore(ws.root, taskId);
          return { closed: true, worktreeCleaned: cleanup.cleaned };
        };
        if (executor.withTaskDrainLock) {
          return executor.withTaskDrainLock(
            ws.root,
            taskId,
            { skipPostRunWorktree: opts.discardWorktree === true, waitForSettleMs: 5_000 },
            doClose,
          );
        }
        await executor.cancelTaskRun(ws.root, taskId, undefined, {
          skipPostRunWorktree: opts.discardWorktree === true,
          waitForSettleMs: 5_000,
          includeDelegations: true,
        });
        return doClose();
      }
      const nodeId = assertOnline(ws);
      const req = new Request(`http://hub.internal/api/tasks/${encodeURIComponent(taskId)}/close?${remoteProjectQuery(ws)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(opts.discardWorktree !== undefined ? { discardWorktree: opts.discardWorktree } : {}),
      });
      const res = await nodeTunnel!.proxyHttp(
        nodeId,
        req,
        `/api/tasks/${encodeURIComponent(taskId)}/close?${remoteProjectQuery(ws)}`,
      );
      const body = (await res.json().catch(() => null)) as {
        needsWorktreeDecision?: boolean;
        message?: string;
        worktreeCleaned?: boolean;
        error?: { code?: string; message?: string };
      } | null;
      if (res.status === 409 && body?.needsWorktreeDecision) {
        return {
          closed: false,
          needsWorktreeDecision: true,
          message: body.message || "此任务沙箱中存在未合并代码改动，请确认关闭方式。",
        };
      }
      if (!res.ok) {
        throw new MangosteenError(
          (body?.error?.code as MangosteenError["code"] | undefined) ?? "execution_failed",
          body?.error?.message || `关闭任务失败（HTTP ${res.status}）`,
        );
      }
      return { closed: true, worktreeCleaned: Boolean(body?.worktreeCleaned) };
    },

    async promoteGeneralTask(sourceWs, sourceTaskId, targetWs, opts = {}) {
      const result = await orchestratePromoteGeneralTask(
        {
          sourceRoot: sourceWs.root,
          sourceTaskId,
          targetProjectId: targetWs.id,
          title: opts.title,
          closeSource: opts.closeSource,
        },
        {
          executor,
          nodeTunnel,
          resolveLocalProject: (projectId) => {
            if (projectId === targetWs.id && !isRemote(targetWs)) {
              return { id: targetWs.id, name: targetWs.name, root: targetWs.root };
            }
            const fromDeps = options.resolveProjects?.().find((p) => p.id === projectId);
            if (fromDeps) {
              return { id: fromDeps.id, name: fromDeps.name, root: fromDeps.root };
            }
            return readHubConfig().projects.find((p) => p.id === projectId);
          },
          onSourceUpdated: ({ sourceRoot, sourceTaskId: srcId }) => {
            broadcastUi?.({
              type: "task.updated",
              root: sourceRoot,
              projectId: GENERAL_WORKSPACE_ID,
              taskId: srcId,
            });
          },
          onTargetCreated: ({ targetProjectId, targetRoot, nodeId, taskId, isRemote: remote }) => {
            if (!remote) ensureWatcherFor?.(targetRoot);
            broadcastUi?.({
              type: "task.updated",
              root: targetRoot,
              projectId: targetProjectId,
              ...(nodeId ? { nodeId } : {}),
              taskId,
            });
            broadcastUi?.({
              type: "hub.updated",
              reason: "task.promoted",
              ...(nodeId ? { nodeId } : {}),
              projectId: targetProjectId,
              at: Date.now(),
            });
          },
        },
      );
      return {
        projectId: result.projectId,
        projectName: result.projectName,
        targetRoot: result.targetRoot,
        ...(result.nodeId ? { nodeId: result.nodeId } : {}),
        taskId: result.taskId,
        taskTitle: result.taskTitle,
        copiedPlan: result.copiedPlan,
        copiedAttachmentsCount: result.copiedAttachmentsCount,
        hasSummary: result.hasSummary,
        sourceClosed: result.sourceClosed,
        ...(result.sourceCloseSkippedReason ? { sourceCloseSkippedReason: result.sourceCloseSkippedReason } : {}),
        ...(result.sourceUpdateError ? { sourceUpdateError: result.sourceUpdateError } : {}),
      };
    },

    async readAttachment(ws, taskId, attachment) {
      if (!isRemote(ws)) {
        try {
          return serveTaskAttachment(ws.root, taskId, attachment.id).bytes;
        } catch {
          return null;
        }
      }
      const nodeId = ws.nodeId!;
      if (!nodeTunnel || !nodeTunnel.isNodeOnline(nodeId)) return null;
      try {
        const pathWithQuery = `/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachment.id)}?${remoteProjectQuery(ws)}`;
        const req = new Request(`http://hub.internal${pathWithQuery}`, { method: "GET" });
        const res = await nodeTunnel.proxyHttp(nodeId, req, pathWithQuery, { timeoutMs: 10_000 });
        if (!res.ok) return null;
        return Buffer.from(await res.arrayBuffer());
      } catch {
        return null;
      }
    },

    ...(executor.getHarnessesSnapshot || nodeTunnel
      ? {
          listModelsForNode(nodeId: string | null | undefined) {
            if (!nodeId || nodeId === LOCAL_NODE_ID || !nodeTunnel) {
              return executor.getHarnessesSnapshot
                ? visibleModelsFromHarnesses(executor.getHarnessesSnapshot(), readHubConfig().modelVisibility)
                : [];
            }
            const localPlaceholder = {
              id: LOCAL_NODE_ID,
              name: "local",
              isLocal: true,
              online: true,
              lastSeenAt: Date.now(),
              connectedAt: null,
              projectCount: 0,
              harnesses: [],
              activeCooldowns: [],
              poolCooldowns: {},
            };
            const node = nodeTunnel.listNodeSummaries(localPlaceholder).find((n) => n.id === nodeId);
            return visibleModelsFromHarnesses(node?.harnesses ?? [], node?.modelVisibility);
          },
        }
      : {}),

    getNodeDisplayName(nodeId) {
      if (!nodeId || nodeId === LOCAL_NODE_ID) return "本机";
      return nodeTunnel?.getNodeDisplayName(nodeId) ?? nodeId;
    },

    subscribe(listener) {
      if (subscribeHubEvents) return subscribeHubEvents(listener);
      return executor.subscribe((ev) => listener({ ...ev, nodeId: LOCAL_NODE_ID }));
    },
  };
}
