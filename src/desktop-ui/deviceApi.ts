import type {
  AutomationInput,
  AutomationReport,
  AutomationRule,
  AutomationRun,
} from "../hub/automation_types.ts";
import type { ExportedPromoteBundle, FinalizeSourceTaskPromotionResult } from "../hub/promote.ts";
import { PromoteTransferError, transferPromotedAttachments } from "../hub/promote_transfer.ts";
import type { HubModelVisibilityConfig, HubTerminalConfig } from "../hub/types.ts";
import { GENERAL_WORKSPACE_ID, type ModelTarget, type TaskDetail } from "../core/types.ts";
import type { AcpAgentsResponse, api, HubStateResponse, PromoteTaskResponse } from "../web/api.ts";
import { desktopIpc } from "./ipc.ts";
import type { WorkspaceSourceSnapshot } from "./types.ts";

export class DeviceApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "DeviceApiError";
    this.status = status;
    this.code = code;
  }
}

async function deviceReqJson<T>(baseUrl: string, pathname: string, init?: RequestInit): Promise<T> {
  const base = baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}${pathname}`, {
    ...init,
    credentials: "omit",
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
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
    throw new DeviceApiError(
      errObj?.error?.message || errObj?.message || `HTTP ${res.status}`,
      res.status,
      errObj?.error?.code,
    );
  }
  return parsed as T;
}

export async function resolveDeviceApiBaseUrl(
  source: Pick<WorkspaceSourceSnapshot, "profileId" | "apiBaseUrl">,
): Promise<string> {
  if (source.apiBaseUrl?.trim()) {
    return source.apiBaseUrl.trim().replace(/\/+$/, "");
  }
  const ensured = await desktopIpc.ensureProfileBridge({
    profileId: source.profileId,
    mode: "local",
  });
  if (!ensured.apiBaseUrl?.trim()) {
    throw new Error("目标设备未返回有效的本地桥接地址");
  }
  return ensured.apiBaseUrl.trim().replace(/\/+$/, "");
}

export interface AutomationList {
  rules: AutomationRule[];
  loadFailures: number;
}

export interface AutomationApi {
  listAutomations(): Promise<AutomationList>;
  createAutomation(input: AutomationInput): Promise<{ rule: AutomationRule }>;
  previewAutomation(input: AutomationInput & { id?: string }): Promise<{ report: AutomationReport }>;
  updateAutomation(id: string, input: AutomationInput | { enabled: boolean }): Promise<{ rule: AutomationRule }>;
  deleteAutomation(id: string): Promise<void>;
  runAutomation(id: string): Promise<{ rule: AutomationRule }>;
  automationHistory(id: string): Promise<{ runs: AutomationRun[] }>;
}

const automationsPath = "/api/hub/automations";
const automationPath = (id: string) => `${automationsPath}/${encodeURIComponent(id)}`;

export function createDeviceApi(baseUrl: string) {
  return {
    hubState: () => deviceReqJson<HubStateResponse>(baseUrl, "/api/hub/state?scope=local"),
    listAutomations: () => deviceReqJson<AutomationList>(baseUrl, automationsPath),
    createAutomation: (input: AutomationInput) =>
      deviceReqJson<{ rule: AutomationRule }>(baseUrl, automationsPath, {
        method: "POST",
        redirect: "error",
        body: JSON.stringify(input),
      }),
    previewAutomation: (input: AutomationInput & { id?: string }) =>
      deviceReqJson<{ report: AutomationReport }>(baseUrl, `${automationsPath}/preview`, {
        method: "POST",
        redirect: "error",
        body: JSON.stringify(input),
      }),
    updateAutomation: (id: string, input: AutomationInput | { enabled: boolean }) =>
      deviceReqJson<{ rule: AutomationRule }>(baseUrl, automationPath(id), {
        method: "PUT",
        redirect: "error",
        body: JSON.stringify(input),
      }),
    deleteAutomation: (id: string) =>
      deviceReqJson<void>(baseUrl, automationPath(id), { method: "DELETE" }),
    runAutomation: (id: string) =>
      deviceReqJson<{ rule: AutomationRule }>(baseUrl, `${automationPath(id)}/run`, {
        method: "POST",
      }),
    automationHistory: (id: string) =>
      deviceReqJson<{ runs: AutomationRun[] }>(baseUrl, `${automationPath(id)}/history`),
    updatePreferences: (payload: {
      modelVisibility?: HubModelVisibilityConfig | null;
      terminal?: HubTerminalConfig | null;
    }) =>
      deviceReqJson<{
        modelVisibility?: HubModelVisibilityConfig;
        terminal?: HubTerminalConfig;
      }>(baseUrl, "/api/hub/preferences", {
        method: "PUT",
        body: JSON.stringify(payload),
      }),
    refreshHarnesses: () =>
      deviceReqJson<{ ok?: boolean }>(baseUrl, "/api/hub/harnesses/refresh", {
        method: "POST",
      }),
    clearCooldown: () =>
      deviceReqJson<{ ok?: boolean }>(baseUrl, "/api/hub/telemetry/clear-cooldown", {
        method: "POST",
        body: "{}",
      }),
    restartHub: () =>
      deviceReqJson<{ ok: boolean; scheduled: boolean; previousPid?: number }>(
        baseUrl,
        "/api/hub/restart",
        { method: "POST" },
      ),
    getAcpAgents: (_nodeId?: string) =>
      deviceReqJson<AcpAgentsResponse>(baseUrl, "/api/hub/acp-agents"),
    testAcpAgent: (agentId: string, _nodeId?: string) =>
      deviceReqJson<Awaited<ReturnType<typeof api.testAcpAgent>>>(
        baseUrl,
        `/api/hub/acp-agents/${encodeURIComponent(agentId)}/test`,
        { method: "POST" },
      ),
  };
}

export interface CrossDevicePromoteInput {
  sourceProfileId: string;
  sourceBaseUrl: string;
  sourceGeneration?: number | null;
  sourceTaskId: string;
  targetProfileId: string;
  targetProfileName: string;
  targetBaseUrl: string;
  targetGeneration?: number | null;
  targetProjectId: string;
  targetProjectName: string;
  title?: string;
  useWorktree?: boolean;
  closeSource?: boolean;
  initialPrompt?: string;
  runnerOverride?: ModelTarget;
  extraHeaders?: Record<string, string>;
}

export interface CrossDevicePromoteResult extends PromoteTaskResponse {
  targetProfileId: string;
  targetProfileName: string;
}

function withGenerationHeader(
  baseHeaders: Record<string, string>,
  generation?: number | null,
): Record<string, string> {
  if (typeof generation === "number" && Number.isFinite(generation) && generation > 0) {
    return { ...baseHeaders, "X-Mangosteen-Generation": String(generation) };
  }
  return baseHeaders;
}

/**
 * Promotes a general conversation from `sourceProfileId` into a project on `targetProfileId`.
 * - Same device: delegates to `POST /api/tasks/:id/promote`.
 * - Different devices: exports bundle from source -> downloads/verifies/batches attachments to target ->
 *   imports promoted task on target -> best-effort records promotion / closes source task.
 */
export async function promoteGeneralTaskAcrossDevices(
  input: CrossDevicePromoteInput,
): Promise<CrossDevicePromoteResult> {
  const srcBase = input.sourceBaseUrl.replace(/\/+$/, "");
  const dstBase = input.targetBaseUrl.replace(/\/+$/, "");
  const extraHeaders = input.extraHeaders ?? {};
  const srcHeaders = withGenerationHeader(extraHeaders, input.sourceGeneration);
  const dstHeaders = withGenerationHeader(extraHeaders, input.targetGeneration);

  if (input.sourceProfileId === input.targetProfileId) {
    const res = await deviceReqJson<PromoteTaskResponse>(
      srcBase,
      `/api/tasks/${encodeURIComponent(input.sourceTaskId)}/promote?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: srcHeaders,
        body: JSON.stringify({
          targetProjectId: input.targetProjectId,
          ...(input.title ? { title: input.title } : {}),
          ...(input.useWorktree !== undefined ? { useWorktree: input.useWorktree } : {}),
          ...(input.closeSource !== undefined ? { closeSource: input.closeSource } : {}),
          ...(input.initialPrompt ? { initialPrompt: input.initialPrompt } : {}),
          ...(input.runnerOverride ? { runnerOverride: input.runnerOverride } : {}),
        }),
      },
    );
    return {
      ...res,
      targetProfileId: input.targetProfileId,
      targetProfileName: input.targetProfileName,
    };
  }

  // 1. Export bundle from source general workspace
  let bundle: ExportedPromoteBundle;
  try {
    bundle = await deviceReqJson<ExportedPromoteBundle>(
      srcBase,
      `/api/tasks/${encodeURIComponent(input.sourceTaskId)}/promote-bundle?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "POST",
        headers: srcHeaders,
        body: JSON.stringify(input.title ? { title: input.title } : {}),
      },
    );
  } catch (err) {
    if (err instanceof DeviceApiError && err.status === 404 && err.message.includes("未知接口")) {
      throw new DeviceApiError(
        "源设备上的 Mangosteen Hub 版本较旧，暂不支持跨设备转入，请先在「设置 -> 设备与连接」升级该设备。",
        404,
        "upgrade_required",
      );
    }
    throw err;
  }

  // 2. Verify and transfer attachments in multipart-safe batches bound to selected device generations
  let stagedAttachmentIds: string[] = [];
  let attachmentMetadata: Array<{ stagedId: string; source?: "user" | "assistant"; caption?: string }> = [];
  if (bundle.attachments.length > 0) {
    try {
      const transferred = await transferPromotedAttachments({
        sourceBaseUrl: srcBase,
        sourceTaskId: input.sourceTaskId,
        targetBaseUrl: dstBase,
        targetProfileName: input.targetProfileName,
        attachments: bundle.attachments,
        sourceHeaders: srcHeaders,
        targetHeaders: dstHeaders,
      });
      stagedAttachmentIds = transferred.stagedAttachmentIds;
      attachmentMetadata = transferred.attachmentMetadata;
    } catch (err) {
      if (err instanceof PromoteTransferError) {
        throw new DeviceApiError(err.message, err.status, err.code);
      }
      throw err;
    }
  }

  // 3. Import promoted task into target Hub project
  let imported: {
    detail: TaskDetail;
    copiedPlan: boolean;
    copiedAttachmentsCount: number;
    hasSummary: boolean;
    dispatch: { kind: string; runId?: string; queuedId?: string } | null;
    dispatchError?: string | null;
  };
  try {
    imported = await deviceReqJson<typeof imported>(
      dstBase,
      `/api/tasks/import-promoted?project=${encodeURIComponent(input.targetProjectId)}`,
      {
        method: "POST",
        headers: dstHeaders,
        body: JSON.stringify({
          title: bundle.title,
          ...(input.useWorktree !== undefined ? { useWorktree: input.useWorktree } : {}),
          planMarkdown: bundle.planMarkdown,
          compactedSummary: bundle.compactedSummary,
          handoffMarkdown: bundle.handoffMarkdown,
          stagedAttachmentIds,
          ...(attachmentMetadata.length > 0 ? { attachmentMetadata } : {}),
          systemNotice: bundle.systemNotice,
          ...(input.initialPrompt ? { initialPrompt: input.initialPrompt } : {}),
          ...(input.runnerOverride ? { runnerOverride: input.runnerOverride } : {}),
        }),
      },
    );
  } catch (err) {
    if (err instanceof DeviceApiError && err.status === 404 && err.message.includes("未知接口")) {
      throw new DeviceApiError(
        `目标设备「${input.targetProfileName}」上的 Mangosteen Hub 版本较旧，暂不支持跨设备转入，请先升级该设备。`,
        404,
        "upgrade_required",
      );
    }
    throw err;
  }

  const createdTaskId = imported.detail?.state?.id ?? "";
  const createdTaskTitle = imported.detail?.state?.title || bundle.title;
  const displayProjectName = `[${input.targetProfileName}] ${input.targetProjectName}`;

  // 4. Best-effort record promotion & close source general conversation (only if source revision unchanged)
  let sourceStatus: FinalizeSourceTaskPromotionResult = { sourceClosed: false };
  if (createdTaskId) {
    try {
      sourceStatus = await deviceReqJson<FinalizeSourceTaskPromotionResult>(
        srcBase,
        `/api/tasks/${encodeURIComponent(input.sourceTaskId)}/record-promotion?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
        {
          method: "POST",
          headers: srcHeaders,
          body: JSON.stringify({
            profileId: input.targetProfileId,
            projectId: input.targetProjectId,
            projectName: displayProjectName,
            targetTaskId: createdTaskId,
            targetTaskTitle: createdTaskTitle,
            closeSource: input.closeSource,
            ...(typeof bundle.sourceRevision === "number"
              ? { expectedSourceRevision: bundle.sourceRevision }
              : {}),
          }),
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
    projectId: input.targetProjectId,
    projectName: displayProjectName,
    targetProfileId: input.targetProfileId,
    targetProfileName: input.targetProfileName,
    detail: imported.detail,
    copiedPlan: imported.copiedPlan,
    copiedAttachmentsCount: imported.copiedAttachmentsCount,
    hasSummary: imported.hasSummary,
    sourceClosed: sourceStatus.sourceClosed,
    ...(sourceStatus.sourceCloseSkippedReason
      ? { sourceCloseSkippedReason: sourceStatus.sourceCloseSkippedReason }
      : {}),
    ...(sourceStatus.sourceUpdateError ? { sourceUpdateError: sourceStatus.sourceUpdateError } : {}),
    dispatch: imported.dispatch ?? null,
    ...(imported.dispatchError ? { dispatchError: imported.dispatchError } : {}),
  };
}
