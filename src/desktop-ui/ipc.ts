import type {
  AnswerElicitationInput,
  AnswerElicitationResult,
  AppSyncReport,
  ConnectWslProfileInput,
  DeeplinkNotice,
  DesktopAppPreferencesView,
  DesktopEnvironmentInfo,
  DesktopFeishuSettingsView,
  DesktopInfo,
  DesktopMcpListResponse,
  DesktopUpdateCheckResult,
  DeviceRuntimeProvisionResponse,
  EnsureProfileBridgeResult,
  HubProbeResult,
  HubProfileView,
  JoinWorkspaceResponse,
  LeaveWorkspaceResponse,
  MigrateDeviceRuntimeInput,
  NavigatePayload,
  ProvisionHubResponse,
  QuickDispatchInput,
  QuickDispatchResult,
  QuickProjectsResponse,
  SaveProfileInput,
  SetMobileExportInput,
  SetMobileExportResponse,
  SetWslKeepaliveResponse,
  TraySnapshot,
  UpdateAppPreferencesInput,
  UpdateAppPreferencesResponse,
  UpdateDesktopFeishuInput,
  UpsertDesktopMcpServerInput,
  WebhookTestResult,
  WorkspaceSnapshot,
} from "./types.ts";

interface TauriEvent<T> {
  payload: T;
}

interface TauriWindowHandle {
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
  isFullscreen?: () => Promise<boolean>;
}

interface TauriGlobal {
  core?: {
    invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
  event?: {
    listen: <T = unknown>(
      event: string,
      handler: (event: TauriEvent<T>) => void,
    ) => Promise<() => void>;
  };
  window?: {
    getCurrentWindow?: () => TauriWindowHandle;
  };
}

declare global {
  interface Window {
    __TAURI__?: TauriGlobal;
  }
}

function getTauri(): TauriGlobal | undefined {
  return typeof window !== "undefined" ? window.__TAURI__ : undefined;
}

export function hasTauriIpc(): boolean {
  return Boolean(getTauri()?.core?.invoke);
}

export async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const invoke = getTauri()?.core?.invoke;
  if (!invoke) {
    throw new Error("请在 Mangosteen Desktop 客户端内打开此页面。");
  }
  return invoke<T>(cmd, args);
}

export function listenTauri<T = unknown>(
  event: string,
  handler: (payload: T) => void,
): () => void {
  const listen = getTauri()?.event?.listen;
  if (!listen) return () => {};
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void listen<T>(event, (ev) => {
    if (!disposed) handler(ev.payload);
  }).then((fn) => {
    if (disposed) {
      fn();
    } else {
      unlisten = fn;
    }
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export async function windowControl(
  action: "minimize" | "toggleMaximize" | "close",
): Promise<void> {
  const win = getTauri()?.window?.getCurrentWindow?.();
  if (!win) return;
  if (action === "minimize") await win.minimize();
  else if (action === "toggleMaximize") await win.toggleMaximize();
  else if (action === "close") await win.close();
}

export async function isWindowFullscreen(): Promise<boolean> {
  const win = getTauri()?.window?.getCurrentWindow?.();
  if (!win?.isFullscreen) return false;
  try {
    return Boolean(await win.isFullscreen());
  } catch {
    return false;
  }
}

export const desktopIpc = {
  getInfo: () => invokeTauri<DesktopInfo>("desktop_get_info"),
  listProfiles: () => invokeTauri<HubProfileView[]>("desktop_list_profiles"),
  saveProfile: (input: SaveProfileInput) =>
    invokeTauri<HubProfileView[]>("desktop_save_profile", { input }),
  deleteProfile: (id: string) =>
    invokeTauri<HubProfileView[]>("desktop_delete_profile", { id }),
  testHub: (args: { url: string; profileId?: string | null; password?: string | null }) =>
    invokeTauri<HubProbeResult>("desktop_test_hub", {
      url: args.url,
      profileId: args.profileId ?? null,
      password: args.password ?? null,
    }),
  workspaceSnapshot: () => invokeTauri<WorkspaceSnapshot>("desktop_workspace_snapshot"),
  refreshWorkspace: (profileId?: string | null) =>
    invokeTauri<WorkspaceSnapshot>("desktop_refresh_workspace", {
      profileId: profileId ?? null,
    }),
  joinWorkspace: (profileId: string) =>
    invokeTauri<JoinWorkspaceResponse>("desktop_join_workspace", { profileId }),
  leaveWorkspace: (profileId: string) =>
    invokeTauri<LeaveWorkspaceResponse>("desktop_leave_workspace", { profileId }),
  rebindRuntime: (profileId: string) =>
    invokeTauri<JoinWorkspaceResponse>("desktop_rebind_runtime", { profileId }),
  setWslKeepalive: (profileId: string, enabled: boolean) =>
    invokeTauri<SetWslKeepaliveResponse>("desktop_set_wsl_keepalive", { profileId, enabled }),
  connectWslProfile: (input: ConnectWslProfileInput) =>
    invokeTauri<JoinWorkspaceResponse>("desktop_connect_wsl_profile", { input }),
  ensureProfileBridge: (args: {
    profileId: string;
    mode?: "local" | "aggregated" | null;
  }) =>
    invokeTauri<EnsureProfileBridgeResult>("desktop_ensure_profile_bridge", {
      profileId: args.profileId,
      mode: args.mode ?? "local",
    }),
  takePendingNavigation: () =>
    invokeTauri<NavigatePayload | null>("desktop_take_pending_navigation"),
  openOverview: () => invokeTauri<void>("desktop_open_overview"),
  openLauncher: () => invokeTauri<void>("desktop_open_launcher"),
  openWorkspace: (args: {
    route?: string;
    profileId?: string | null;
    runtimeId?: string | null;
    mode?: "local" | "aggregated" | null;
  }) =>
    invokeTauri<void>("desktop_open_workspace", {
      route: args.route ?? "/",
      profileId: args.profileId ?? null,
      runtimeId: args.runtimeId ?? null,
      mode: args.mode ?? "local",
    }),
  focusTask: (args: {
    profileId?: string | null;
    runtimeId?: string | null;
    projectId?: string | null;
    taskId?: string | null;
  }) =>
    invokeTauri<void>("desktop_focus_task", {
      profileId: args.profileId ?? null,
      runtimeId: args.runtimeId ?? null,
      projectId: args.projectId ?? null,
      taskId: args.taskId ?? null,
    }),
  takeOverviewNotice: () => invokeTauri<DeeplinkNotice | null>("desktop_take_overview_notice"),
  openExternalUrl: (url: string) => invokeTauri<void>("desktop_open_external_url", { url }),
  setCloseToTray: (enabled: boolean) =>
    invokeTauri<boolean>("desktop_set_close_to_tray", { enabled }),
  setQuickbarShortcut: (shortcut: string) =>
    invokeTauri<string>("desktop_set_quickbar_shortcut", { shortcut }),
  openQuickbar: () => invokeTauri<void>("desktop_open_quickbar"),
  hideQuickbar: () => invokeTauri<void>("desktop_hide_quickbar"),
  hideTrayPopover: () => invokeTauri<void>("desktop_hide_tray_popover"),
  quickListProjects: () => invokeTauri<QuickProjectsResponse>("desktop_quick_list_projects"),
  quickDispatchTask: (input: QuickDispatchInput) =>
    invokeTauri<QuickDispatchResult>("desktop_quick_dispatch_task", { input }),
  traySnapshot: () => invokeTauri<TraySnapshot>("desktop_tray_snapshot"),
  answerElicitation: (input: AnswerElicitationInput) =>
    invokeTauri<AnswerElicitationResult>("desktop_tray_answer_elicitation", { input }),
  detectEnvironment: () => invokeTauri<DesktopEnvironmentInfo>("desktop_detect_environment"),
  bootstrapLocalOob: () => invokeTauri<void>("desktop_bootstrap_local_oob"),
  provisionLocalHub: (port?: number) =>
    invokeTauri<ProvisionHubResponse>("desktop_provision_local_hub", { port: port ?? 4318 }),
  migrateDeviceRuntime: (input: MigrateDeviceRuntimeInput) =>
    invokeTauri<DeviceRuntimeProvisionResponse>("desktop_migrate_device_runtime", { input }),
  upgradeDeviceRuntime: (profileId: string) =>
    invokeTauri<DeviceRuntimeProvisionResponse>("desktop_upgrade_device_runtime", { profileId }),
  setMobileExport: (input: SetMobileExportInput) =>
    invokeTauri<SetMobileExportResponse>("desktop_set_mobile_export", { input }),
  checkUpdate: () => invokeTauri<DesktopUpdateCheckResult>("desktop_check_update"),
  // Unified App-Level Settings & Cross-Device Sync
  setNotificationsEnabled: (enabled: boolean) =>
    invokeTauri<boolean>("desktop_set_notifications_enabled", { enabled }),
  getAppPreferences: () =>
    invokeTauri<DesktopAppPreferencesView>("desktop_get_app_preferences"),
  updateAppPreferences: (input: UpdateAppPreferencesInput) =>
    invokeTauri<UpdateAppPreferencesResponse>("desktop_update_app_preferences", { input }),
  testWebhook: (args: { webhookUrl: string; publicBaseUrl?: string }) =>
    invokeTauri<WebhookTestResult>("desktop_test_webhook", {
      webhookUrl: args.webhookUrl,
      publicBaseUrl: args.publicBaseUrl ?? null,
    }),
  listMcpServers: () => invokeTauri<DesktopMcpListResponse>("desktop_list_mcp_servers"),
  upsertMcpServer: (input: UpsertDesktopMcpServerInput) =>
    invokeTauri<DesktopMcpListResponse>("desktop_upsert_mcp_server", { input }),
  deleteMcpServer: (id: string) =>
    invokeTauri<DesktopMcpListResponse>("desktop_delete_mcp_server", { id }),
  testMcpServer: (id: string, profileId: string) =>
    invokeTauri<{ ok: boolean; latencyMs?: number; toolsCount?: number; error?: string }>(
      "desktop_test_mcp_server",
      { id, profileId },
    ),
  syncAppSettings: () => invokeTauri<AppSyncReport>("desktop_sync_app_settings"),
  // Desktop-hosted Cross-Device Feishu Channel
  getFeishuSettings: () =>
    invokeTauri<DesktopFeishuSettingsView>("desktop_get_feishu_settings"),
  updateFeishuSettings: (input: UpdateDesktopFeishuInput) =>
    invokeTauri<DesktopFeishuSettingsView>("desktop_update_feishu_settings", { input }),
  testFeishu: () => invokeTauri<{ ok: boolean }>("desktop_test_feishu"),
  clearFeishuFocus: (taskId: string) =>
    invokeTauri<DesktopFeishuSettingsView>("desktop_clear_feishu_focus", { taskId }),
};
