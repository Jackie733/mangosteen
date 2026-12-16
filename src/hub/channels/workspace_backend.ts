import {
  discardStagedAttachments,
  stageUpload,
  type StageUploadInput,
} from "../../core/attachments.ts";
import {
  claimTaskAttachments,
  cleanupTaskWorktree,
  closeTask as closeTaskCore,
  createTask,
  discoverProjectSkills,
  getTaskDiff as getTaskDiffCore,
  listTasks,
  readTaskStateOrNull,
  serveTaskAttachment,
  type TaskDiffResponse,
} from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import type {
  AttachmentMeta,
  DiscoveredSkill,
  ElicitationResponsePayload,
  ModelTarget,
  PendingElicitationItem,
  TaskDetail,
  TaskState,
  TaskSummary,
} from "../../core/types.ts";
import type { HubExecutor } from "../executor.ts";
import { getVisibleModelsForHarness, isHarnessDisabled } from "../model_visibility.ts";
import type { NodeTunnelServer } from "../nodes/node_tunnel_server.ts";
import { LOCAL_NODE_ID, parseScopedProjectId } from "../nodes/types.ts";
import type { PreviewManager } from "../preview.ts";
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

export interface ChannelWorkspaceBackend {
  listTasks(ws: ChannelWorkspace, opts?: { scope?: "open" | "closed" | "all"; query?: string }): Promise<TaskSummary[]>;
  readTask(ws: ChannelWorkspace, taskId: string): Promise<TaskState | null>;
  createTask(ws: ChannelWorkspace, input: { initialPrompt: string; useWorktree: boolean }): Promise<{ id: string }>;
  dispatchTaskTurn(
    ws: ChannelWorkspace,
    taskId: string,
    input: { text: string; files?: StageUploadInput[]; runnerOverride?: ModelTarget; skillName?: string },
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
  closeTask?(ws: ChannelWorkspace, taskId: string, opts?: { discardWorktree?: boolean }): Promise<ChannelCloseTaskResult>;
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
    | "getHarnessesSnapshot"
  >;
  nodeTunnel?: NodeTunnelServer;
  previewManager?: Pick<PreviewManager, "stopPreview">;
  terminalManager?: Pick<TerminalManager, "closeByTask">;
  subscribeHubEvents?: (listener: (event: Record<string, unknown>) => void) => () => void;
}): ChannelWorkspaceBackend {
  const { executor, nodeTunnel, previewManager, terminalManager, subscribeHubEvents } = options;

  const isRemote = (ws: ChannelWorkspace): boolean => Boolean(ws.nodeId && ws.nodeId !== LOCAL_NODE_ID);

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
        const created = await createTask(ws.root, {
          initialPrompt: input.initialPrompt,
          ...(input.useWorktree ? { worktree: { enabled: true } } : {}),
        });
        return { id: created.id };
      }
      const nodeId = assertOnline(ws);
      const res = await nodeTunnel!.requestJson<{ detail: TaskDetail }>(
        nodeId,
        "POST",
        `/api/tasks?${remoteProjectQuery(ws)}`,
        {
          title: input.initialPrompt.slice(0, 60),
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
        await executor.cancelTaskRun(ws.root, taskId);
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

    listModelsForNode(nodeId) {
      if (!nodeId || nodeId === LOCAL_NODE_ID || !nodeTunnel) {
        return visibleModelsFromHarnesses(executor.getHarnessesSnapshot(), readHubConfig().modelVisibility);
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
