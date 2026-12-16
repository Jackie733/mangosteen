import {
  discardStagedAttachments,
  stageUpload,
  type StageUploadInput,
} from "../../core/attachments.ts";
import { claimTaskAttachments, createTask, listTasks, readTaskStateOrNull } from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import type {
  AttachmentMeta,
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
import { readHubConfig } from "../registry.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../types.ts";
import type { ChannelModelOption, ChannelWorkspace } from "./controller.ts";

export interface ChannelDispatchResult {
  kind: string;
  checksAllPassed?: boolean;
  attachmentCount?: number;
}

export interface ChannelWorkspaceBackend {
  listTasks(ws: ChannelWorkspace, opts?: { scope?: "open" | "closed" | "all"; query?: string }): Promise<TaskSummary[]>;
  readTask(ws: ChannelWorkspace, taskId: string): Promise<TaskState | null>;
  createTask(ws: ChannelWorkspace, input: { initialPrompt: string; useWorktree: boolean }): Promise<{ id: string }>;
  dispatchTaskTurn(
    ws: ChannelWorkspace,
    taskId: string,
    input: { text: string; files?: StageUploadInput[]; runnerOverride?: ModelTarget },
  ): Promise<ChannelDispatchResult>;
  cancelTaskRun(ws: ChannelWorkspace, taskId: string): Promise<boolean>;
  listPendingElicitations(ws: ChannelWorkspace): Promise<PendingElicitationItem[]>;
  resolveElicitation(
    ws: ChannelWorkspace,
    runId: string,
    elicitationId: string,
    response: ElicitationResponsePayload,
  ): Promise<void>;
  listModelsForNode?(nodeId: string): ChannelModelOption[];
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
  subscribeHubEvents?: (listener: (event: Record<string, unknown>) => void) => () => void;
}): ChannelWorkspaceBackend {
  const { executor, nodeTunnel, subscribeHubEvents } = options;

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
            dispatch: "send",
          });
          return {
            kind: result.kind,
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
        result?: { kind?: string; checksAllPassed?: boolean };
        dispatch?: { kind?: string; checksAllPassed?: boolean };
        kind?: string;
        checksAllPassed?: boolean;
      }>(nodeId, "POST", `/api/tasks/${encodeURIComponent(taskId)}/turns?${remoteProjectQuery(ws)}`, {
        text: input.text,
        ...(stagedAttachmentIds.length ? { stagedAttachmentIds } : {}),
        ...(input.runnerOverride ? { runnerOverride: input.runnerOverride } : {}),
        dispatch: "send",
      });
      return {
        kind: res.result?.kind ?? res.dispatch?.kind ?? res.kind ?? "dispatched",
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

    subscribe(listener) {
      if (subscribeHubEvents) return subscribeHubEvents(listener);
      return executor.subscribe((ev) => listener({ ...ev, nodeId: LOCAL_NODE_ID }));
    },
  };
}
