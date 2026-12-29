/**
 * Zero-dependency runtime bridge for Mangosteen Desktop (Tauri 2).
 * Degrades cleanly to no-ops in regular browsers so Web builds carry zero overhead.
 */

export interface DesktopInfo {
  version: string;
  platform: "macos" | "windows" | "linux" | string;
  arch: string;
  bridgeUrl: string;
  bridgePort?: number;
  activeProfileId: string | null;
  activeProfileName: string | null;
  activeHubUrl: string | null;
  activeProfileKind?: "manual_url" | "local_mac" | "local_windows" | "local_wsl" | "remote_ssh" | null;
  activeProfileUsesSshTunnel?: boolean;
  activeProfileIsLocal?: boolean;
  windowProfileId?: string | null;
  windowRuntimeId?: string | null;
  windowMode?: "bundled" | "local" | "aggregated" | null;
  workspaceMode?: boolean;
  badgeManagedByDesktop?: boolean;
  nativeWatcherNotifications?: boolean;
  closeToTray: boolean;
  preferredEditor?: string | null;
  quickBarShortcut?: string;
}

export type DesktopMenuAction =
  | "open-settings"
  | "check-update"
  | "new-task"
  | "global-search"
  | "close-or-hide";

export type DesktopConnectionStatus =
  | "idle"
  | "connecting"
  | "online"
  | "offline"
  | "auth_required"
  | "identity_mismatch"
  | "upgrade_required";

export interface DesktopHubProfile {
  id: string;
  name: string;
  url: string;
  kind?: "manual_url" | "local_mac" | "local_windows" | "local_wsl" | "remote_ssh";
  wslDistro?: string | null;
  sshTarget?: string | null;
  sshRemotePort?: number | null;
  useSshTunnel?: boolean;
  hasPassword: boolean;
  isActive: boolean;
  runtimeId?: string | null;
  observedRuntimeId?: string | null;
  includeInWorkspace?: boolean;
  wslKeepaliveEnabled?: boolean;
  bridgeHost?: string | null;
  connectionStatus?: DesktopConnectionStatus;
  lastSeenAt?: number | null;
  lastError?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DesktopEnvironmentInfo {
  platform: string;
  arch: string;
  defaultLocalPort?: number;
  bundledSeedAvailable?: boolean;
  localHubReachable: boolean;
  localHubVersion: string | null;
  localMgsPath: string | null;
  wslDistros: string[];
  sshAvailable: boolean;
  sshHosts: string[];
}

export interface DesktopProvisionResult {
  ok: boolean;
  url: string;
  version: string | null;
  serviceMode: string | null;
  logs: string[];
}

export interface DesktopUpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  downloadUrl: string | null;
  error: string | null;
}

export interface DesktopProvisionLogEvent {
  line: string;
  stream: string;
}

export interface DesktopNavigatePayload {
  profileId?: string | null;
  runtimeId?: string | null;
  project?: string | null;
  task?: string | null;
}

export interface DesktopDetectedEditor {
  id: string;
  label: string;
  command: string;
  supportsWslRemote: boolean;
}

export interface DesktopEditorEnvironment {
  editors: DesktopDetectedEditor[];
  preferredEditor: string | null;
  wslDistros: string[];
  nodeWslMap: Record<string, string>;
}

export interface DesktopOpenInEditorRequest {
  path: string;
  line?: number;
  column?: number;
  editorId?: string | null;
  nodeId?: string | null;
  wslDistro?: string | null;
}

interface TauriGlobalWindow {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
  isFullscreen?(): Promise<boolean>;
  startDragging(): Promise<void>;
}

interface TauriGlobal {
  core?: {
    invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  };
  event?: {
    listen<T = unknown>(
      event: string,
      handler: (ev: { payload: T }) => void,
    ): Promise<() => void>;
  };
  window?: {
    getCurrentWindow(): TauriGlobalWindow;
  };
}

const desktopInfoCacheByRuntime = new WeakMap<TauriGlobal, DesktopInfo>();

function getTauriGlobal(): TauriGlobal | null {
  if (typeof window === "undefined") return null;
  const g = window as unknown as { __TAURI__?: TauriGlobal; __TAURI_INTERNALS__?: unknown };
  if (g.__TAURI__?.core?.invoke) return g.__TAURI__;
  return null;
}

export function isDesktopApp(): boolean {
  return getTauriGlobal() !== null;
}

export function getCachedDesktopInfo(): DesktopInfo | null {
  const tauri = getTauriGlobal();
  if (!tauri) return null;
  return desktopInfoCacheByRuntime.get(tauri) ?? null;
}

async function invokeDesktop<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  const tauri = getTauriGlobal();
  if (!tauri?.core?.invoke) return null;
  return tauri.core.invoke<T>(cmd, args);
}

export function getDesktopInfo(): Promise<DesktopInfo | null> {
  const tauri = getTauriGlobal();
  return invokeDesktop<DesktopInfo>("desktop_get_info").then((info) => {
    if (tauri && info) {
      desktopInfoCacheByRuntime.set(tauri, info);
    }
    return info;
  });
}

export function listDesktopProfiles(): Promise<DesktopHubProfile[]> {
  return invokeDesktop<DesktopHubProfile[]>("desktop_list_profiles").then((res) => res ?? []);
}

export function switchDesktopProfile(id: string): Promise<DesktopInfo | null> {
  return invokeDesktop<DesktopInfo>("desktop_switch_profile", { id, navigate: true });
}

/** Navigates the Desktop main window back to the built-in Workspace Home overview (`launcher_url()`). */
export function openDesktopOverview(): Promise<void> {
  return invokeDesktop<void>("desktop_open_overview").then(() => undefined);
}

/** Navigates the Desktop main window to the built-in `#manage` connection management screen. */
export function openDesktopLauncher(): Promise<void> {
  return invokeDesktop<void>("desktop_open_launcher").then(() => undefined);
}

/**
 * In M4 multi-connection workspace mode, the native Rust desktop layer computes a deduplicated
 * tray badge across all online runtimes. Detail views must NOT overwrite it with a single-runtime count.
 */
export function shouldSyncDesktopBadgeFromWeb(info: DesktopInfo | null | undefined): boolean {
  if (!info) return true;
  return info.badgeManagedByDesktop !== true && info.workspaceMode !== true;
}

export function shouldSuppressWebDesktopNotifications(info: DesktopInfo | null | undefined): boolean {
  return info?.nativeWatcherNotifications === true;
}

export function setDesktopBadgeCount(count: number): Promise<void> {
  return invokeDesktop<void>("desktop_set_badge_count", { count: Math.max(0, Math.floor(count)) }).then(() => undefined);
}

export async function syncDesktopBadgeCount(
  count: number,
  info?: DesktopInfo | null,
): Promise<boolean> {
  if (!isDesktopApp()) return false;
  const resolved = info !== undefined ? info : (getCachedDesktopInfo() ?? (await getDesktopInfo()));
  if (!shouldSyncDesktopBadgeFromWeb(resolved)) return false;
  await setDesktopBadgeCount(count);
  return true;
}

export function sendDesktopNotification(title: string, body?: string): Promise<void> {
  return invokeDesktop<void>("desktop_send_notification", { title, body: body ?? null }).then(() => undefined);
}

export function setDesktopNotificationsEnabled(enabled: boolean): Promise<void> {
  return invokeDesktop<boolean>("desktop_set_notifications_enabled", { enabled }).then(() => undefined);
}

export function focusDesktopTask(
  projectId?: string | null,
  taskId?: string | null,
  scope?: { profileId?: string | null; runtimeId?: string | null },
): Promise<void> {
  const args: Record<string, unknown> = {
    projectId: projectId ?? null,
    taskId: taskId ?? null,
  };
  if (scope?.profileId !== undefined) args.profileId = scope.profileId;
  if (scope?.runtimeId !== undefined) args.runtimeId = scope.runtimeId;
  return invokeDesktop<void>("desktop_focus_task", args).then(() => undefined);
}

const LOOPBACK_IPV4_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export function isLoopbackHubUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (
      LOOPBACK_IPV4_RE.test(host) ||
      host === "localhost" ||
      (host.length > ".localhost".length && host.endsWith(".localhost") && !host.startsWith(".")) ||
      host === "::1" ||
      host === "[::1]"
    );
  } catch {
    return false;
  }
}

export function isDesktopLocalHub(info: DesktopInfo | null | undefined): boolean {
  if (!info) return false;
  if (typeof info.activeProfileIsLocal === "boolean") {
    return info.activeProfileIsLocal;
  }
  if (info.activeProfileKind === "remote_ssh" || info.activeProfileUsesSshTunnel) {
    return false;
  }
  return isLoopbackHubUrl(info.activeHubUrl);
}

export function formatDesktopShortcut(shortcut: string | null | undefined, isMac: boolean): string {
  const clean = shortcut?.trim() ?? "";
  if (!clean || !isMac) return clean;
  return clean
    .split("+")
    .map((part) => {
      const lower = part.trim().toLowerCase();
      switch (lower) {
        case "commandorcontrol":
        case "cmdorctrl":
        case "command":
        case "cmd":
        case "super":
        case "meta":
          return "⌘";
        case "shift":
          return "⇧";
        case "alt":
        case "option":
          return "⌥";
        case "control":
        case "ctrl":
          return "⌃";
        case "enter":
        case "return":
          return "↩";
        case "escape":
        case "esc":
          return "⎋";
        case "space":
          return "Space";
        default:
          return part.trim().toUpperCase();
      }
    })
    .join("");
}

/**
 * Determines whether a worktree/project path can safely be opened on the local desktop OS.
 * Only permits:
 * 1. Paths on the Hub's local node when connected to a genuine local loopback Hub (never an SSH tunnel), OR
 * 2. Linux paths on Windows that have an explicit node -> WSL distro mapping configured.
 */
export function canOpenPathLocally(params: {
  hubUrl: string | null | undefined;
  platform: string | null | undefined;
  nodeId: string | null | undefined;
  path: string | null | undefined;
  nodeWslMap?: Record<string, string> | null;
  profileKind?: string | null;
  usesSshTunnel?: boolean;
  isLocalHub?: boolean;
}): boolean {
  const cleanPath = params.path?.trim();
  if (!cleanPath) return false;
  const effectiveNode = params.nodeId?.trim() || "local";
  const genuinelyLocalHub =
    typeof params.isLocalHub === "boolean"
      ? params.isLocalHub
      : params.profileKind !== "remote_ssh" && !params.usesSshTunnel && isLoopbackHubUrl(params.hubUrl);
  if (genuinelyLocalHub && effectiveNode === "local") {
    return true;
  }
  if (params.platform === "windows" && cleanPath.startsWith("/")) {
    const mapped = params.nodeWslMap?.[effectiveNode]?.trim();
    return Boolean(mapped);
  }
  return false;
}

export function openDesktopExternalUrl(url: string): Promise<void> {
  return invokeDesktop<void>("desktop_open_external_url", { url }).then(() => undefined);
}

// ---------- M2: Editors, Terminal, File Manager & WSL ----------

export function listDesktopEditors(): Promise<DesktopEditorEnvironment | null> {
  return invokeDesktop<DesktopEditorEnvironment>("desktop_list_editors");
}

export function setDesktopPreferredEditor(editorId: string | null): Promise<string | null> {
  return invokeDesktop<string | null>("desktop_set_preferred_editor", { editorId });
}

export function setDesktopNodeWslDistro(nodeId: string, distro: string | null): Promise<void> {
  return invokeDesktop<void>("desktop_set_node_wsl_distro", { nodeId, distro }).then(() => undefined);
}

export function openInDesktopEditor(req: DesktopOpenInEditorRequest): Promise<string | null> {
  return invokeDesktop<string>("desktop_open_in_editor", { req });
}

export function openInDesktopTerminal(
  path: string,
  options?: { nodeId?: string | null; wslDistro?: string | null },
): Promise<void> {
  return invokeDesktop<void>("desktop_open_in_terminal", {
    path,
    nodeId: options?.nodeId ?? null,
    wslDistro: options?.wslDistro ?? null,
  }).then(() => undefined);
}

export function revealInDesktopFileManager(
  path: string,
  options?: { nodeId?: string | null; wslDistro?: string | null },
): Promise<void> {
  return invokeDesktop<void>("desktop_reveal_in_file_manager", {
    path,
    nodeId: options?.nodeId ?? null,
    wslDistro: options?.wslDistro ?? null,
  }).then(() => undefined);
}

export function joinDesktopPath(baseDir: string, relPath: string): string {
  const cleanRel = relPath.replace(/^[/\\]+/, "");
  if (!cleanRel) return baseDir;
  const sep = baseDir.includes("\\") && !baseDir.startsWith("/") ? "\\" : "/";
  const trimmedBase = baseDir.replace(/[/\\]+$/, "");
  const normalizedRel = sep === "\\" ? cleanRel.replaceAll("/", "\\") : cleanRel.replaceAll("\\", "/");
  return `${trimmedBase}${sep}${normalizedRel}`;
}

// ---------- M2: Quick Command Bar ----------

export function openDesktopQuickBar(): Promise<void> {
  return invokeDesktop<void>("desktop_open_quickbar").then(() => undefined);
}

// ---------- M2: Native Dialog ----------

export function pickDesktopDirectory(defaultPath?: string): Promise<string | null> {
  return invokeDesktop<string | null>("desktop_pick_directory", {
    defaultPath: defaultPath ?? null,
  });
}

// ---------- Window Controls & Events ----------

export function desktopWindowControl(action: "minimize" | "toggleMaximize" | "close" | "startDragging"): Promise<void> {
  const win = getTauriGlobal()?.window?.getCurrentWindow?.();
  if (!win) return Promise.resolve();
  return win[action]().catch(() => undefined);
}

export function isDesktopWindowFullscreen(): Promise<boolean> {
  const win = getTauriGlobal()?.window?.getCurrentWindow?.();
  if (!win?.isFullscreen) return Promise.resolve(false);
  return win.isFullscreen().catch(() => false);
}

export function subscribeDesktopFullscreen(handler: (fullscreen: boolean) => void): () => void {
  const listen = getTauriGlobal()?.event?.listen;
  if (!listen) return () => {};
  let unlisten: (() => void) | null = null;
  let disposed = false;
  void listen<{ fullscreen?: boolean }>("desktop:fullscreen-changed", (ev) => {
    if (!disposed && typeof ev?.payload?.fullscreen === "boolean") {
      handler(ev.payload.fullscreen);
    }
  }).then((fn) => {
    if (disposed) fn();
    else unlisten = fn;
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export function subscribeDesktopMenuAction(handler: (action: DesktopMenuAction) => void): () => void {
  const listen = getTauriGlobal()?.event?.listen;
  if (!listen) return () => {};
  let unlisten: (() => void) | null = null;
  let disposed = false;
  void listen<{ action?: DesktopMenuAction }>("desktop:menu-action", (ev) => {
    if (!disposed && ev?.payload?.action) {
      handler(ev.payload.action);
    }
  }).then((fn) => {
    if (disposed) fn();
    else unlisten = fn;
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export function subscribeDesktopNavigate(handler: (target: DesktopNavigatePayload) => void): () => void {
  const listen = getTauriGlobal()?.event?.listen;
  if (!listen) return () => {};
  let unlisten: (() => void) | null = null;
  let disposed = false;
  void listen<DesktopNavigatePayload>("desktop:navigate", (ev) => {
    if (!disposed && ev?.payload) handler(ev.payload);
  }).then((fn) => {
    if (disposed) fn();
    else unlisten = fn;
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

// ---------- Unified Provisioning & Auto-Update ----------

export function detectDesktopEnvironment(): Promise<DesktopEnvironmentInfo | null> {
  return invokeDesktop<DesktopEnvironmentInfo>("desktop_detect_environment").catch(() => null);
}

export function provisionDesktopLocalNode(input: {
  hubUrl: string;
  nodeId: string;
  token: string;
}): Promise<DesktopProvisionResult | null> {
  return invokeDesktop<DesktopProvisionResult>("desktop_provision_local_node", { input });
}

export function provisionDesktopWslNode(input: {
  distro: string;
  hubUrl: string;
  nodeId: string;
  token: string;
}): Promise<DesktopProvisionResult | null> {
  return invokeDesktop<DesktopProvisionResult>("desktop_provision_wsl_node", { input });
}

export function provisionDesktopSshNode(input: {
  sshTarget: string;
  hubUrl: string;
  nodeId: string;
  token: string;
}): Promise<DesktopProvisionResult | null> {
  return invokeDesktop<DesktopProvisionResult>("desktop_provision_ssh_node", { input });
}

export function checkDesktopAppUpdate(): Promise<DesktopUpdateCheckResult | null> {
  return invokeDesktop<DesktopUpdateCheckResult>("desktop_check_update").catch(() => null);
}

export function subscribeDesktopProvisionLogs(handler: (ev: DesktopProvisionLogEvent) => void): () => void {
  const listen = getTauriGlobal()?.event?.listen;
  if (!listen) return () => {};
  let unlisten: (() => void) | null = null;
  let disposed = false;
  void listen<DesktopProvisionLogEvent>("desktop:provision-log", (ev) => {
    if (!disposed && ev?.payload) handler(ev.payload);
  }).then((fn) => {
    if (disposed) fn();
    else unlisten = fn;
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}
