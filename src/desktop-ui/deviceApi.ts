import type {
  AutomationInput,
  AutomationReport,
  AutomationRule,
  AutomationRun,
} from "../hub/automation_types.ts";
import type { HubModelVisibilityConfig, HubTerminalConfig } from "../hub/types.ts";
import type { AcpAgentsResponse, api, HubStateResponse } from "../web/api.ts";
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
