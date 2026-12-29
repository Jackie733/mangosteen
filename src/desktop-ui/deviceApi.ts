import type { HubModelVisibilityConfig, HubTerminalConfig } from "../hub/types.ts";
import type { AcpAgentsResponse, api, HubStateResponse } from "../web/api.ts";
import { desktopIpc } from "./ipc.ts";
import type { WorkspaceSourceSnapshot } from "./types.ts";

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
    const errObj = (parsed as { error?: { message?: string }; message?: string } | null);
    throw new Error(errObj?.error?.message || errObj?.message || `HTTP ${res.status}`);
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

export function createDeviceApi(baseUrl: string) {
  return {
    hubState: () => deviceReqJson<HubStateResponse>(baseUrl, "/api/hub/state?scope=local"),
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
