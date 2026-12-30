import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { MangosteenError } from "../../core/errors.ts";
import {
  GENERAL_WORKSPACE_ID,
  GENERAL_WORKSPACE_NAME,
  type AttachmentMeta,
  type CascadeSyncItemResult,
  type DeliverySuggestResponse,
  type DiscoveredSkill,
  type PendingElicitationItem,
  type TaskDeliveryState,
  type TaskDetail,
  type TaskPrLink,
  type TaskState,
  type TaskSummary,
} from "../../core/types.ts";
import type { TaskDiffResponse, TaskPromotionCloseSkippedReason } from "../../core/engine.ts";
import type { ExportedPromoteBundle, FinalizeSourceTaskPromotionResult } from "../promote.ts";
import { PromoteTransferError, transferPromotedAttachments } from "../promote_transfer.ts";
import { getVisibleModelsForHarness, isHarnessDisabled } from "../model_visibility.ts";
import { buildTaskDeepLink } from "../notifications.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../types.ts";
import { createChannelStore, normalizeTaskRefNodeId, type ChannelStore } from "./channel_store.ts";
import type { ChannelModelOption, ChannelWorkspace } from "./controller.ts";
import { startFeishuChannel, type FeishuChannelHandle } from "./feishu.ts";
import type { ChannelWorkspaceBackend } from "./workspace_backend.ts";

export interface DesktopFeishuContextProject {
  id: string;
  name: string;
  root: string;
  isGeneral?: boolean;
}

export interface DesktopFeishuContextDevice {
  profileId: string;
  profileName: string;
  runtimeId?: string | null;
  generation?: number | null;
  apiBaseUrl: string;
  online: boolean;
  isLocalHost?: boolean;
  projects: DesktopFeishuContextProject[];
}

export interface DesktopFeishuContextSnapshot {
  publicBaseUrl?: string;
  defaultGeneralProfileId?: string | null;
  defaultTarget?: { profileId: string; projectId: string } | null;
  devices: DesktopFeishuContextDevice[];
}

interface DeviceModelCacheEntry {
  models: ChannelModelOption[];
  fetchedAt: number;
}

function makeScopedProjectId(profileId: string, projectId: string): string {
  return `${profileId}::${projectId}`;
}

export function buildDesktopTaskDeepLink(
  publicBaseUrl: string | undefined,
  runtimeId: string | null | undefined,
  localProjectId: string,
  taskId: string,
): string | null {
  const base = buildTaskDeepLink(publicBaseUrl || "mangosteen://open", localProjectId, taskId);
  if (!base) return null;
  const cleanRuntime = runtimeId?.trim();
  if (!cleanRuntime) return base;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}runtime=${encodeURIComponent(cleanRuntime)}`;
}

export function resolveDesktopFeishuWorkspaces(context: DesktopFeishuContextSnapshot): {
  general: ChannelWorkspace;
  projects: ChannelWorkspace[];
  defaultWorkspace: ChannelWorkspace;
} {
  const all: ChannelWorkspace[] = [];
  const generalEntries: Array<{ ws: ChannelWorkspace; dev: DesktopFeishuContextDevice }> = [];
  for (const dev of context.devices) {
    for (const proj of dev.projects) {
      const isGen = Boolean(proj.isGeneral || proj.id === GENERAL_WORKSPACE_ID);
      const ws: ChannelWorkspace = {
        id: makeScopedProjectId(dev.profileId, proj.id),
        name: isGen ? `${GENERAL_WORKSPACE_NAME}` : proj.name || proj.id,
        root: proj.root || `${dev.profileId}:${proj.id}`,
        nodeId: dev.profileId,
        nodeName: dev.profileName,
        online: dev.online,
        ...(isGen ? { isGeneral: true } : {}),
      };
      if (isGen) {
        generalEntries.push({ ws, dev });
      }
      all.push(ws);
    }
  }

  const onlineGenerals = generalEntries.filter((e) => e.dev.online);
  const preferredId = context.defaultGeneralProfileId?.trim();
  const chosenEntry =
    (preferredId ? onlineGenerals.find((e) => e.dev.profileId === preferredId) : undefined) ??
    onlineGenerals.find((e) => Boolean(e.dev.isLocalHost)) ??
    onlineGenerals[0] ??
    generalEntries[0] ??
    null;

  const chosen = chosenEntry?.ws ?? null;
  const general: ChannelWorkspace = chosen
    ? { ...chosen, isGeneral: true }
    : {
        id: GENERAL_WORKSPACE_ID,
        name: GENERAL_WORKSPACE_NAME,
        root: "__offline__",
        nodeId: undefined,
        nodeName: undefined,
        online: false,
        isGeneral: true,
      };
  const projects = chosen ? all.filter((w) => w !== chosen) : all;

  let defaultWorkspace = general;
  const target = context.defaultTarget;
  if (
    target?.profileId &&
    target?.projectId &&
    target.projectId !== GENERAL_WORKSPACE_ID
  ) {
    const targetId = makeScopedProjectId(target.profileId, target.projectId);
    const matched = [general, ...projects].find((p) => p.id === targetId);
    if (matched) {
      defaultWorkspace = matched;
    }
  }

  return { general, projects, defaultWorkspace };
}

function splitScopedProjectId(scopedId: string): { profileId: string; localProjectId: string } {
  const idx = scopedId.indexOf("::");
  if (idx > 0) {
    return {
      profileId: scopedId.slice(0, idx),
      localProjectId: scopedId.slice(idx + 2),
    };
  }
  return { profileId: "", localProjectId: scopedId };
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

let activeInternalToken = "";

async function bridgeJson<T>(
  baseUrl: string,
  pathname: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const { timeoutMs = 15_000, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `${baseUrl.replace(/\/+$/, "")}${pathname}`;
    const res = await fetch(url, {
      ...rest,
      signal: controller.signal,
      headers: {
        ...(activeInternalToken ? { "X-Mangosteen-Internal-Token": activeInternalToken } : {}),
        ...(rest.body && !(rest.body instanceof FormData)
          ? { "Content-Type": "application/json; charset=utf-8" }
          : {}),
        ...(rest.headers ?? {}),
      },
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      const errObj = (parsed as { error?: { code?: string; message?: string }; message?: string } | null);
      const code = (errObj?.error?.code as MangosteenError["code"] | undefined) ?? "execution_failed";
      const msg = errObj?.error?.message || errObj?.message || `HTTP ${res.status}`;
      throw new MangosteenError(res.status === 404 ? "not_found" : code, msg);
    }
    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

export function createDesktopBridgeChannelBackend(options: {
  getDevices: () => DesktopFeishuContextDevice[];
  getModelsForDevice: (profileId: string) => ChannelModelOption[];
  subscribeEvents: (listener: (event: Record<string, unknown>) => void) => () => void;
}): ChannelWorkspaceBackend {
  const resolveDevice = (ws: ChannelWorkspace): DesktopFeishuContextDevice => {
    const pid = ws.nodeId || splitScopedProjectId(ws.id).profileId;
    const dev = options.getDevices().find((d) => d.profileId === pid);
    if (!dev || !dev.online || !dev.apiBaseUrl) {
      throw new MangosteenError(
        "node_offline",
        `设备「${ws.nodeName ?? pid}」当前离线，重新连接后可继续操作`,
      );
    }
    return dev;
  };

  const projectQuery = (ws: ChannelWorkspace): string => {
    const { localProjectId } = splitScopedProjectId(ws.id);
    return `project=${encodeURIComponent(localProjectId)}`;
  };

  return {
    async listTasks(ws, opts = {}) {
      const pid = ws.nodeId || splitScopedProjectId(ws.id).profileId;
      const dev = options.getDevices().find((d) => d.profileId === pid);
      if (!dev || !dev.online || !dev.apiBaseUrl) return [];
      const params = new URLSearchParams();
      params.set("project", splitScopedProjectId(ws.id).localProjectId);
      if (opts.scope) params.set("scope", opts.scope);
      if (opts.query) params.set("q", opts.query);
      try {
        const res = await bridgeJson<{ items?: TaskSummary[] }>(
          dev.apiBaseUrl,
          `/api/tasks?${params.toString()}`,
          { method: "GET", timeoutMs: 5_000 },
        );
        return res.items ?? [];
      } catch {
        return [];
      }
    },

    async readTask(ws, taskId) {
      const dev = resolveDevice(ws);
      try {
        const res = await bridgeJson<{ detail?: TaskDetail }>(
          dev.apiBaseUrl,
          `/api/tasks/${encodeURIComponent(taskId)}?${projectQuery(ws)}`,
          { method: "GET", timeoutMs: 6_000 },
        );
        return res.detail?.state ?? null;
      } catch (err) {
        if (err instanceof MangosteenError && (err.code === "not_found" || err.code === "not_initialized")) {
          return null;
        }
        throw err;
      }
    },

    async createTask(ws, input) {
      const dev = resolveDevice(ws);
      const res = await bridgeJson<{ detail: TaskDetail }>(
        dev.apiBaseUrl,
        `/api/tasks?${projectQuery(ws)}`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(input.mode ? { mode: input.mode } : {}),
            useWorktree: input.useWorktree,
          }),
        },
      );
      return { id: res.detail.state.id };
    },

    async dispatchTaskTurn(ws, taskId, input) {
      const dev = resolveDevice(ws);
      let stagedAttachmentIds: string[] = [];
      if (input.files?.length) {
        const form = new FormData();
        for (const file of input.files) {
          form.append("files", new Blob([new Uint8Array(file.bytes)]), file.name);
        }
        const uploadRes = await bridgeJson<{ attachments?: AttachmentMeta[] }>(
          dev.apiBaseUrl,
          "/api/uploads",
          { method: "POST", body: form, timeoutMs: 20_000 },
        );
        stagedAttachmentIds = (uploadRes.attachments ?? []).map((item) => item.id);
      }

      const res = await bridgeJson<{
        result?: { kind?: string; runId?: string; checksAllPassed?: boolean };
        dispatch?: { kind?: string; runId?: string; checksAllPassed?: boolean };
        kind?: string;
        runId?: string;
        checksAllPassed?: boolean;
      }>(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}/turns?${projectQuery(ws)}`,
        {
          method: "POST",
          body: JSON.stringify({
            text: input.text,
            ...(input.mode ? { mode: input.mode } : {}),
            ...(stagedAttachmentIds.length ? { stagedAttachmentIds } : {}),
            ...(input.runnerOverride ? { runnerOverride: input.runnerOverride } : {}),
            ...(input.skillName ? { skillName: input.skillName } : {}),
            dispatch: "send",
          }),
        },
      );
      return {
        kind: res.result?.kind ?? res.dispatch?.kind ?? res.kind ?? "dispatched",
        runId: res.result?.runId ?? res.dispatch?.runId ?? res.runId,
        checksAllPassed:
          res.result?.checksAllPassed ?? res.dispatch?.checksAllPassed ?? res.checksAllPassed,
        attachmentCount: stagedAttachmentIds.length,
      };
    },

    async cancelTaskRun(ws, taskId) {
      const dev = resolveDevice(ws);
      const res = await bridgeJson<{ cancelled?: boolean }>(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}/stop?${projectQuery(ws)}`,
        { method: "POST", body: "{}" },
      );
      return Boolean(res.cancelled);
    },

    async listPendingElicitations(ws) {
      const pid = ws.nodeId || splitScopedProjectId(ws.id).profileId;
      const dev = options.getDevices().find((d) => d.profileId === pid);
      if (!dev || !dev.online || !dev.apiBaseUrl) return [];
      try {
        const res = await bridgeJson<{ elicitations?: PendingElicitationItem[] }>(
          dev.apiBaseUrl,
          "/api/runs/elicitations",
          { method: "GET", timeoutMs: 5_000 },
        );
        return (res.elicitations ?? []).filter((item) => item.root === ws.root);
      } catch {
        return [];
      }
    },

    async resolveElicitation(ws, runId, elicitationId, response) {
      const dev = resolveDevice(ws);
      await bridgeJson(
        dev.apiBaseUrl,
        `/api/runs/${encodeURIComponent(runId)}/elicitations/${encodeURIComponent(elicitationId)}?${projectQuery(ws)}`,
        { method: "POST", body: JSON.stringify(response) },
      );
    },

    async listSkills(ws) {
      const pid = ws.nodeId || splitScopedProjectId(ws.id).profileId;
      const dev = options.getDevices().find((d) => d.profileId === pid);
      if (!dev || !dev.online || !dev.apiBaseUrl) return [];
      try {
        const res = await bridgeJson<{ skills?: DiscoveredSkill[] }>(
          dev.apiBaseUrl,
          `/api/skills?${projectQuery(ws)}`,
          { method: "GET", timeoutMs: 5_000 },
        );
        return res.skills ?? [];
      } catch {
        return [];
      }
    },

    async getTaskDiff(ws, taskId) {
      const dev = resolveDevice(ws);
      return bridgeJson<TaskDiffResponse>(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}/diff?${projectQuery(ws)}`,
        { method: "GET", timeoutMs: 10_000 },
      );
    },

    async readTaskPlan(ws, taskId) {
      const dev = resolveDevice(ws);
      try {
        const res = await bridgeJson<{ planMarkdown?: string | null }>(
          dev.apiBaseUrl,
          `/api/tasks/${encodeURIComponent(taskId)}/plan?${projectQuery(ws)}`,
          { method: "GET", timeoutMs: 6_000 },
        );
        return typeof res.planMarkdown === "string" ? res.planMarkdown : null;
      } catch {
        return null;
      }
    },

    async setTaskMode(ws, taskId, mode) {
      const dev = resolveDevice(ws);
      await bridgeJson(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}?${projectQuery(ws)}`,
        { method: "PATCH", body: JSON.stringify({ mode }) },
      );
    },

    async suggestDelivery(ws, taskId, opts = {}) {
      const dev = resolveDevice(ws);
      return bridgeJson<DeliverySuggestResponse>(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/suggest?${projectQuery(ws)}`,
        { method: "POST", body: JSON.stringify(opts), timeoutMs: 45_000 },
      );
    },

    async mergeTaskToMain(ws, taskId, opts = {}) {
      const dev = resolveDevice(ws);
      return bridgeJson<{ delivery: TaskDeliveryState; cascadeResults: CascadeSyncItemResult[] }>(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/merge?${projectQuery(ws)}`,
        { method: "POST", body: JSON.stringify(opts), timeoutMs: 90_000 },
      );
    },

    async commitTaskAttachedBranch(ws, taskId, opts = {}) {
      const dev = resolveDevice(ws);
      return bridgeJson<{ delivery: TaskDeliveryState }>(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/commit?${projectQuery(ws)}`,
        { method: "POST", body: JSON.stringify(opts), timeoutMs: 90_000 },
      );
    },

    async pushTaskDelivery(ws, taskId, opts = {}) {
      const dev = resolveDevice(ws);
      return bridgeJson<{ delivery: TaskDeliveryState }>(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/push?${projectQuery(ws)}`,
        { method: "POST", body: JSON.stringify(opts), timeoutMs: 65_000 },
      );
    },

    async createTaskPr(ws, taskId, opts = {}) {
      const dev = resolveDevice(ws);
      return bridgeJson<{ delivery: TaskDeliveryState; pr: TaskPrLink }>(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/pr?${projectQuery(ws)}`,
        { method: "POST", body: JSON.stringify(opts), timeoutMs: 90_000 },
      );
    },

    async syncTaskPr(ws, taskId) {
      const dev = resolveDevice(ws);
      return bridgeJson<{
        pr: TaskPrLink;
        merged: boolean;
        cleanedWorktree: boolean;
        retainedWorktree?: boolean;
        retainReason?: string;
      }>(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}/deliver/sync-pr?${projectQuery(ws)}`,
        { method: "POST", body: "{}", timeoutMs: 30_000 },
      );
    },

    async syncWorktreeWithMain(ws, taskId) {
      const dev = resolveDevice(ws);
      return bridgeJson<{ synced: boolean; conflict: boolean; message: string }>(
        dev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(taskId)}/worktree/sync?${projectQuery(ws)}`,
        { method: "POST", body: "{}", timeoutMs: 30_000 },
      );
    },

    async closeTask(ws, taskId, opts = {}) {
      const dev = resolveDevice(ws);
      const url = `${dev.apiBaseUrl.replace(/\/+$/, "")}/api/tasks/${encodeURIComponent(taskId)}/close?${projectQuery(ws)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ...(activeInternalToken ? { "X-Mangosteen-Internal-Token": activeInternalToken } : {}),
        },
        body: JSON.stringify(opts.discardWorktree !== undefined ? { discardWorktree: opts.discardWorktree } : {}),
      });
      const body = (await res.json().catch(() => null)) as {
        needsWorktreeDecision?: boolean;
        message?: string;
        worktreeCleaned?: boolean;
        error?: { message?: string };
      } | null;
      if (res.status === 409 && body?.needsWorktreeDecision) {
        return {
          closed: false,
          needsWorktreeDecision: true,
          message: body.message || "此任务沙箱中存在未合并代码改动，请确认关闭方式。",
        };
      }
      if (!res.ok) {
        throw new MangosteenError("execution_failed", body?.error?.message || `关闭任务失败（HTTP ${res.status}）`);
      }
      return { closed: true, worktreeCleaned: Boolean(body?.worktreeCleaned) };
    },

    async promoteGeneralTask(sourceWs, sourceTaskId, targetWs, opts = {}) {
      const srcDev = resolveDevice(sourceWs);
      const dstDev = resolveDevice(targetWs);
      const targetLocalProjectId = splitScopedProjectId(targetWs.id).localProjectId;
      const baseAuthHeaders: Record<string, string> = activeInternalToken
        ? { "X-Mangosteen-Internal-Token": activeInternalToken }
        : {};
      const srcHeaders: Record<string, string> = {
        ...baseAuthHeaders,
        ...(typeof srcDev.generation === "number" && srcDev.generation > 0
          ? { "X-Mangosteen-Generation": String(srcDev.generation) }
          : {}),
      };
      const dstHeaders: Record<string, string> = {
        ...baseAuthHeaders,
        ...(typeof dstDev.generation === "number" && dstDev.generation > 0
          ? { "X-Mangosteen-Generation": String(dstDev.generation) }
          : {}),
      };
      // Cover target worktree init scripts up to task_worktree.ts's 5-minute ceiling plus transfer overhead.
      const PROMOTE_IMPORT_TIMEOUT_MS = 330_000;

      if (srcDev.profileId === dstDev.profileId) {
        const res = await bridgeJson<{
          projectId: string;
          projectName: string;
          detail: { state: { id: string; title?: string } };
          copiedPlan: boolean;
          copiedAttachmentsCount: number;
          hasSummary: boolean;
          sourceClosed?: boolean;
          sourceCloseSkippedReason?: TaskPromotionCloseSkippedReason;
          sourceUpdateError?: string;
        }>(
          srcDev.apiBaseUrl,
          `/api/tasks/${encodeURIComponent(sourceTaskId)}/promote?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
          {
            method: "POST",
            headers: srcHeaders,
            body: JSON.stringify({
              targetProjectId: targetLocalProjectId,
              ...(opts.title ? { title: opts.title } : {}),
              ...(opts.closeSource !== undefined ? { closeSource: opts.closeSource } : {}),
            }),
            timeoutMs: PROMOTE_IMPORT_TIMEOUT_MS,
          },
        );
        return {
          projectId: targetWs.id,
          projectName: res.projectName || targetWs.name,
          targetRoot: targetWs.root,
          nodeId: dstDev.profileId,
          taskId: res.detail?.state?.id ?? "",
          taskTitle: res.detail?.state?.title || opts.title || "转入任务",
          copiedPlan: Boolean(res.copiedPlan),
          copiedAttachmentsCount: Number(res.copiedAttachmentsCount ?? 0),
          hasSummary: Boolean(res.hasSummary),
          sourceClosed: Boolean(res.sourceClosed),
          ...(res.sourceCloseSkippedReason ? { sourceCloseSkippedReason: res.sourceCloseSkippedReason } : {}),
          ...(res.sourceUpdateError ? { sourceUpdateError: res.sourceUpdateError } : {}),
        };
      }

      // Cross-device promotion: export bundle -> verify/batch transfer attachments -> import on target -> record on source
      const bundle = await bridgeJson<ExportedPromoteBundle>(
        srcDev.apiBaseUrl,
        `/api/tasks/${encodeURIComponent(sourceTaskId)}/promote-bundle?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
        {
          method: "POST",
          headers: srcHeaders,
          body: JSON.stringify(opts.title ? { title: opts.title } : {}),
          timeoutMs: 30_000,
        },
      );

      let stagedAttachmentIds: string[] = [];
      let attachmentMetadata: Array<{ stagedId: string; source?: "user" | "assistant"; caption?: string }> = [];
      if (bundle.attachments.length > 0) {
        try {
          const transferred = await transferPromotedAttachments({
            sourceBaseUrl: srcDev.apiBaseUrl,
            sourceTaskId,
            targetBaseUrl: dstDev.apiBaseUrl,
            targetProfileName: dstDev.profileName,
            attachments: bundle.attachments,
            sourceHeaders: srcHeaders,
            targetHeaders: dstHeaders,
          });
          stagedAttachmentIds = transferred.stagedAttachmentIds;
          attachmentMetadata = transferred.attachmentMetadata;
        } catch (err) {
          if (err instanceof PromoteTransferError) {
            throw new MangosteenError(
              err.code === "corrupt_record" ? "corrupt_record" : "execution_failed",
              err.message,
            );
          }
          throw err;
        }
      }

      const imported = await bridgeJson<{
        detail: { state: { id: string; title?: string } };
        copiedPlan: boolean;
        copiedAttachmentsCount: number;
        hasSummary: boolean;
      }>(
        dstDev.apiBaseUrl,
        `/api/tasks/import-promoted?project=${encodeURIComponent(targetLocalProjectId)}`,
        {
          method: "POST",
          headers: dstHeaders,
          body: JSON.stringify({
            title: bundle.title,
            planMarkdown: bundle.planMarkdown,
            compactedSummary: bundle.compactedSummary,
            handoffMarkdown: bundle.handoffMarkdown,
            stagedAttachmentIds,
            ...(attachmentMetadata.length > 0 ? { attachmentMetadata } : {}),
            systemNotice: bundle.systemNotice,
          }),
          timeoutMs: PROMOTE_IMPORT_TIMEOUT_MS,
        },
      );

      const createdTaskId = imported.detail?.state?.id ?? "";
      const createdTaskTitle = imported.detail?.state?.title || bundle.title;
      const displayProjectName = `[${dstDev.profileName}] ${targetWs.name}`;
      let sourceStatus: FinalizeSourceTaskPromotionResult = { sourceClosed: false };
      if (createdTaskId) {
        try {
          sourceStatus = await bridgeJson<FinalizeSourceTaskPromotionResult>(
            srcDev.apiBaseUrl,
            `/api/tasks/${encodeURIComponent(sourceTaskId)}/record-promotion?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
            {
              method: "POST",
              headers: srcHeaders,
              body: JSON.stringify({
                profileId: dstDev.profileId,
                projectId: targetLocalProjectId,
                projectName: displayProjectName,
                targetTaskId: createdTaskId,
                targetTaskTitle: createdTaskTitle,
                closeSource: opts.closeSource,
                ...(typeof bundle.sourceRevision === "number"
                  ? { expectedSourceRevision: bundle.sourceRevision }
                  : {}),
              }),
              timeoutMs: 20_000,
            },
          );
        } catch (err) {
          sourceStatus = {
            sourceClosed: false,
            sourceUpdateError: err instanceof Error ? err.message : String(err),
          };
        }
      }

      return {
        projectId: targetWs.id,
        projectName: displayProjectName,
        targetRoot: targetWs.root,
        nodeId: dstDev.profileId,
        taskId: createdTaskId,
        taskTitle: createdTaskTitle,
        copiedPlan: Boolean(imported.copiedPlan),
        copiedAttachmentsCount: Number(imported.copiedAttachmentsCount ?? 0),
        hasSummary: Boolean(imported.hasSummary),
        sourceClosed: sourceStatus.sourceClosed,
        ...(sourceStatus.sourceCloseSkippedReason
          ? { sourceCloseSkippedReason: sourceStatus.sourceCloseSkippedReason }
          : {}),
        ...(sourceStatus.sourceUpdateError ? { sourceUpdateError: sourceStatus.sourceUpdateError } : {}),
      };
    },

    async readAttachment(ws, taskId, attachment) {
      const pid = ws.nodeId || splitScopedProjectId(ws.id).profileId;
      const dev = options.getDevices().find((d) => d.profileId === pid);
      if (!dev || !dev.online || !dev.apiBaseUrl) return null;
      try {
        const url = `${dev.apiBaseUrl.replace(/\/+$/, "")}/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachment.id)}?${projectQuery(ws)}`;
        const res = await fetch(url, {
          headers: activeInternalToken ? { "X-Mangosteen-Internal-Token": activeInternalToken } : undefined,
        });
        if (!res.ok) return null;
        return Buffer.from(await res.arrayBuffer());
      } catch {
        return null;
      }
    },

    listModelsForNode(nodeId) {
      return options.getModelsForDevice(nodeId);
    },

    getNodeDisplayName(nodeId) {
      return options.getDevices().find((d) => d.profileId === nodeId)?.profileName ?? nodeId;
    },

    subscribe(listener) {
      return options.subscribeEvents(listener);
    },
  };
}

const TEST_MESSAGE = "Mangosteen Desktop · 测试消息：跨设备飞书机器人连接正常。发送 /help 查看可用命令。";

/**
 * Runs the desktop-hosted cross-device Feishu bridge daemon (`mgs desktop-feishu`).
 * Communicates with Tauri over JSON-lines (stdout status events, stdin commands)
 * and fetches live device bridge routes from the loopback internal context endpoint.
 */
export async function runDesktopFeishuDaemon(): Promise<number> {
  const contextUrl = process.env.MANGOSTEEN_DESKTOP_FEISHU_CONTEXT_URL?.trim() || "";
  const internalToken = process.env.MANGOSTEEN_DESKTOP_INTERNAL_TOKEN?.trim() || "";
  activeInternalToken = internalToken;
  const appId = process.env.MANGOSTEEN_FEISHU_APP_ID?.trim() || "";
  const openId = process.env.MANGOSTEEN_FEISHU_OPEN_ID?.trim() || "";
  const secretFile = process.env.MANGOSTEEN_FEISHU_APP_SECRET_FILE?.trim() || "";
  const statePath =
    process.env.MANGOSTEEN_DESKTOP_FEISHU_STATE_PATH?.trim() ||
    path.join(process.cwd(), "feishu-desktop-state.json");

  const emitLine = (obj: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  let appSecret = "";
  try {
    appSecret = secretFile ? fs.readFileSync(secretFile, "utf8").trim() : "";
  } catch {
    appSecret = "";
  }

  if (!contextUrl || !internalToken || !appId || !openId || !appSecret) {
    emitLine({
      type: "status",
      state: "incomplete",
      error: "飞书托管桥接缺少必要配置参数",
      connectedAt: null,
      focus: null,
    });
    return 1;
  }

  let context: DesktopFeishuContextSnapshot = { devices: [] };
  const modelCache = new Map<string, DeviceModelCacheEntry>();
  const wsHandles = new Map<string, { url: string; ws: WebSocket }>();
  const eventListeners = new Set<(event: Record<string, unknown>) => void>();

  let connectionState: "connecting" | "connected" | "reconnecting" | "failed" = "connecting";
  let connectionError: string | null = null;
  let connectedAt: number | null = null;
  let handle: FeishuChannelHandle | undefined;
  let stopped = false;

  const store: ChannelStore = createChannelStore(statePath);

  const liveGeneral: ChannelWorkspace = {
    id: GENERAL_WORKSPACE_ID,
    name: GENERAL_WORKSPACE_NAME,
    root: "__offline__",
    online: false,
    isGeneral: true,
  };

  const buildAllWorkspaces = (): { general: ChannelWorkspace; projects: ChannelWorkspace[] } => {
    const resolved = resolveDesktopFeishuWorkspaces(context);
    liveGeneral.id = resolved.general.id;
    liveGeneral.name = resolved.general.name;
    liveGeneral.root = resolved.general.root;
    liveGeneral.nodeId = resolved.general.nodeId;
    liveGeneral.nodeName = resolved.general.nodeName;
    liveGeneral.online = resolved.general.online;
    liveGeneral.isGeneral = true;
    return { general: liveGeneral, projects: resolved.projects };
  };

  const resolveDefaultWorkspace = (): ChannelWorkspace => {
    const resolved = resolveDesktopFeishuWorkspaces(context);
    liveGeneral.id = resolved.general.id;
    liveGeneral.name = resolved.general.name;
    liveGeneral.root = resolved.general.root;
    liveGeneral.nodeId = resolved.general.nodeId;
    liveGeneral.nodeName = resolved.general.nodeName;
    liveGeneral.online = resolved.general.online;
    liveGeneral.isGeneral = true;
    // Return an immutable snapshot so an in-flight createAndDispatch cannot be mutated mid-await by reloadContext().
    return { ...resolved.defaultWorkspace };
  };

  const resolveFocusView = () => {
    const focus = store.state.focus;
    if (!focus) return null;
    const focusNode = normalizeTaskRefNodeId(focus.nodeId);
    const { general, projects } = buildAllWorkspaces();
    const matched = [general, ...projects].find(
      (ws) => normalizeTaskRefNodeId(ws.nodeId) === focusNode && ws.root === focus.root,
    );
    const localProjId = matched ? splitScopedProjectId(matched.id).localProjectId : GENERAL_WORKSPACE_ID;
    return {
      profileId: matched?.nodeId ?? focus.nodeId ?? null,
      profileName: matched?.nodeName ?? null,
      projectId: localProjId,
      taskId: focus.taskId,
      title: store.state.focusTitle?.trim() || focus.taskId,
    };
  };

  const emitStatus = () => {
    emitLine({
      type: "status",
      state: connectionState,
      error: connectionError,
      connectedAt,
      focus: resolveFocusView(),
    });
  };

  const syncDeviceWsConnections = () => {
    const activeIds = new Set<string>();
    for (const dev of context.devices) {
      if (!dev.online || !dev.apiBaseUrl) continue;
      activeIds.add(dev.profileId);
      const wsUrl = `${dev.apiBaseUrl.replace(/^http/i, "ws").replace(/\/+$/, "")}/ws?scope=local`;
      const existing = wsHandles.get(dev.profileId);
      if (existing && existing.url === wsUrl && existing.ws.readyState <= WebSocket.OPEN) {
        continue;
      }
      if (existing) {
        try {
          existing.ws.close();
        } catch {}
        wsHandles.delete(dev.profileId);
      }
      try {
        const WsCtor = WebSocket as unknown as new (
          url: string,
          opts?: { headers?: Record<string, string> },
        ) => WebSocket;
        const ws = new WsCtor(
          wsUrl,
          internalToken ? { headers: { "X-Mangosteen-Internal-Token": internalToken } } : undefined,
        );
        ws.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
            const tagged = { ...parsed, nodeId: dev.profileId };
            for (const listener of eventListeners) {
              try {
                listener(tagged);
              } catch {}
            }
          } catch {}
        };
        ws.onclose = () => {
          if (wsHandles.get(dev.profileId)?.ws === ws) {
            wsHandles.delete(dev.profileId);
          }
        };
        ws.onerror = () => {};
        wsHandles.set(dev.profileId, { url: wsUrl, ws });
      } catch {}
    }

    for (const [pid, entry] of wsHandles.entries()) {
      if (!activeIds.has(pid)) {
        try {
          entry.ws.close();
        } catch {}
        wsHandles.delete(pid);
      }
    }
  };

  const refreshDeviceModels = async (dev: DesktopFeishuContextDevice) => {
    if (!dev.online || !dev.apiBaseUrl) return;
    try {
      const state = await bridgeJson<{
        harnesses?: HarnessInfo[];
        modelVisibility?: HubModelVisibilityConfig;
        nodes?: Array<{ isLocal?: boolean; harnesses?: HarnessInfo[]; modelVisibility?: HubModelVisibilityConfig }>;
      }>(dev.apiBaseUrl, "/api/hub/state?scope=local", { method: "GET", timeoutMs: 5_000 });
      const localNode = state.nodes?.find((n) => n.isLocal);
      const harnesses = localNode?.harnesses ?? state.harnesses ?? [];
      const vis = localNode?.modelVisibility ?? state.modelVisibility;
      modelCache.set(dev.profileId, {
        models: visibleModelsFromHarnesses(harnesses, vis),
        fetchedAt: Date.now(),
      });
    } catch {}
  };

  const reloadContext = async () => {
    if (stopped) return;
    try {
      const res = await fetch(contextUrl, {
        headers: { "X-Mangosteen-Internal-Token": internalToken },
      });
      if (!res.ok) return;
      const next = (await res.json()) as DesktopFeishuContextSnapshot;
      if (next && Array.isArray(next.devices)) {
        context = next;
        buildAllWorkspaces();
        syncDeviceWsConnections();
        for (const dev of context.devices) {
          const cached = modelCache.get(dev.profileId);
          if (!cached || Date.now() - cached.fetchedAt > 60_000) {
            void refreshDeviceModels(dev);
          }
        }
      }
    } catch {}
  };

  await reloadContext();

  const backend = createDesktopBridgeChannelBackend({
    getDevices: () => context.devices,
    getModelsForDevice: (profileId) => modelCache.get(profileId)?.models ?? [],
    subscribeEvents: (listener) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
  });

  // Stub executor (never invoked directly because `backend` handles all operations via bridge HTTP).
  const stubExecutor = {
    subscribe: backend.subscribe!,
    dispatchTaskTurn: () => {
      throw new MangosteenError("capability_unsupported", "Desktop Feishu daemon uses bridge backend");
    },
    getRuntimeSignalsForRoot: () => new Map(),
    cancelTaskRun: async () => false,
    listPendingElicitations: () => [],
    resolveElicitation: () => {},
  };

  emitStatus();

  try {
    handle = await startFeishuChannel(
      { appId, appSecret, openId },
      {
        general: buildAllWorkspaces().general,
        projects: () => buildAllWorkspaces().projects,
        defaultWorkspace: resolveDefaultWorkspace,
        executor: stubExecutor as unknown as Parameters<typeof startFeishuChannel>[1]["executor"],
        backend,
        listModels: () => {
          const def = resolveDefaultWorkspace();
          return def.nodeId ? modelCache.get(def.nodeId)?.models ?? [] : [];
        },
        buildTaskUrl: (projectId, taskId) => {
          const { profileId, localProjectId } = splitScopedProjectId(projectId);
          const runtimeId = context.devices.find((d) => d.profileId === profileId)?.runtimeId ?? null;
          return buildDesktopTaskDeepLink(
            context.publicBaseUrl || "mangosteen://open",
            runtimeId,
            localProjectId,
            taskId,
          );
        },
        onTaskUpdated: () => {},
        store,
        onFocusChange: emitStatus,
      },
      {
        onReady: () => {
          connectionState = "connected";
          connectionError = null;
          connectedAt = Date.now();
          emitStatus();
        },
        onReconnecting: () => {
          connectionState = "reconnecting";
          connectionError = null;
          emitStatus();
        },
        onError: () => {
          connectionState = "failed";
          connectionError = "飞书长连接失败，请检查 App ID、App Secret 和网络";
          emitStatus();
        },
      },
    );
  } catch (err) {
    connectionState = "failed";
    connectionError = err instanceof Error ? err.message : "飞书机器人初始化失败";
    emitStatus();
    return 1;
  }

  const refreshTimer = setInterval(() => {
    void reloadContext();
  }, 30_000);

  const shutdown = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(refreshTimer);
    handle?.stop();
    for (const entry of wsHandles.values()) {
      try {
        entry.ws.close();
      } catch {}
    }
    wsHandles.clear();
  };

  const { promise: donePromise, resolve: resolveDone } = Promise.withResolvers<void>();
  process.on("SIGINT", () => {
    shutdown();
    resolveDone();
  });
  process.on("SIGTERM", () => {
    shutdown();
    resolveDone();
  });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let cmd: { type?: string; reqId?: string; taskId?: string };
    try {
      cmd = JSON.parse(trimmed) as { type?: string; reqId?: string; taskId?: string };
    } catch {
      return;
    }
    if (cmd.type === "reload_devices") {
      void reloadContext();
    } else if (cmd.type === "test") {
      const reqId = cmd.reqId ?? "";
      if (!handle || connectionState !== "connected") {
        emitLine({ type: "ack", reqId, ok: false, error: "飞书机器人尚未连接" });
        return;
      }
      void handle
        .sendText(TEST_MESSAGE)
        .then(() => emitLine({ type: "ack", reqId, ok: true }))
        .catch((err) =>
          emitLine({
            type: "ack",
            reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
    } else if (cmd.type === "clear_focus") {
      const reqId = cmd.reqId ?? "";
      if (cmd.taskId && store.state.focus?.taskId !== cmd.taskId) {
        emitLine({
          type: "ack",
          reqId,
          ok: false,
          error: "当前焦点任务已变化，请刷新后重试",
        });
        return;
      }
      store.setFocus(null);
      store.save();
      emitStatus();
      emitLine({ type: "ack", reqId, ok: true });
    } else if (cmd.type === "stop") {
      shutdown();
      resolveDone();
    }
  });
  rl.on("close", () => {
    shutdown();
    resolveDone();
  });

  await donePromise;
  return 0;
}
