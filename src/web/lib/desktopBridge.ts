/**
 * Zero-dependency runtime bridge for Mangosteen Desktop (Tauri 2).
 * Degrades cleanly to no-ops in regular browsers so Web builds carry zero overhead.
 */

export interface DesktopInfo {
  version: string;
  platform: "macos" | "windows" | "linux" | string;
  arch: string;
  bridgeUrl: string;
  activeProfileId: string | null;
  activeProfileName: string | null;
  activeHubUrl: string | null;
  activeProfileKind?: "manual_url" | "local_mac" | "local_wsl" | "remote_ssh" | null;
  activeProfileUsesSshTunnel?: boolean;
  activeProfileIsLocal?: boolean;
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

export interface DesktopHubProfile {
  id: string;
  name: string;
  url: string;
  kind?: "manual_url" | "local_mac" | "local_wsl" | "remote_ssh";
  wslDistro?: string | null;
  sshTarget?: string | null;
  sshRemotePort?: number | null;
  useSshTunnel?: boolean;
  hasPassword: boolean;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface DesktopEnvironmentInfo {
  platform: string;
  arch: string;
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

export interface DesktopScreenshotResult {
  cancelled: boolean;
  fileName?: string | null;
  mimeType?: string | null;
  base64?: string | null;
  byteSize?: number | null;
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

function getTauriGlobal(): TauriGlobal | null {
  if (typeof window === "undefined") return null;
  const g = window as unknown as { __TAURI__?: TauriGlobal; __TAURI_INTERNALS__?: unknown };
  if (g.__TAURI__?.core?.invoke) return g.__TAURI__;
  return null;
}

export function isDesktopApp(): boolean {
  return getTauriGlobal() !== null;
}

async function invokeDesktop<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  const tauri = getTauriGlobal();
  if (!tauri?.core?.invoke) return null;
  return tauri.core.invoke<T>(cmd, args);
}

export function getDesktopInfo(): Promise<DesktopInfo | null> {
  return invokeDesktop<DesktopInfo>("desktop_get_info");
}

export function listDesktopProfiles(): Promise<DesktopHubProfile[]> {
  return invokeDesktop<DesktopHubProfile[]>("desktop_list_profiles").then((res) => res ?? []);
}

export function switchDesktopProfile(id: string): Promise<DesktopInfo | null> {
  return invokeDesktop<DesktopInfo>("desktop_switch_profile", { id, navigate: true });
}

export function openDesktopLauncher(): Promise<void> {
  return invokeDesktop<void>("desktop_open_launcher").then(() => undefined);
}

export function setDesktopBadgeCount(count: number): Promise<void> {
  return invokeDesktop<void>("desktop_set_badge_count", { count: Math.max(0, Math.floor(count)) }).then(() => undefined);
}

export function sendDesktopNotification(title: string, body?: string): Promise<void> {
  return invokeDesktop<void>("desktop_send_notification", { title, body: body ?? null }).then(() => undefined);
}

export function setDesktopNotificationsEnabled(enabled: boolean): Promise<void> {
  return invokeDesktop<boolean>("desktop_set_notifications_enabled", { enabled }).then(() => undefined);
}

export function focusDesktopTask(projectId?: string | null, taskId?: string | null): Promise<void> {
  return invokeDesktop<void>("desktop_focus_task", {
    projectId: projectId ?? null,
    taskId: taskId ?? null,
  }).then(() => undefined);
}

export function isLoopbackHubUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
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

export function setDesktopQuickBarShortcut(shortcut: string): Promise<string | null> {
  return invokeDesktop<string>("desktop_set_quickbar_shortcut", { shortcut });
}

// ---------- M2: Native Dialog, Clipboard & Screenshot ----------

export function pickDesktopDirectory(defaultPath?: string): Promise<string | null> {
  return invokeDesktop<string | null>("desktop_pick_directory", {
    defaultPath: defaultPath ?? null,
  });
}

export function readDesktopClipboardText(): Promise<string | null> {
  return invokeDesktop<string>("desktop_read_clipboard_text").catch(() => null);
}

export function writeDesktopClipboardText(text: string): Promise<boolean> {
  return invokeDesktop<void>("desktop_write_clipboard_text", { text })
    .then((res) => res !== undefined)
    .catch(() => false);
}

export function captureDesktopScreenshot(): Promise<DesktopScreenshotResult | null> {
  return invokeDesktop<DesktopScreenshotResult>("desktop_capture_screenshot");
}

export function screenshotResultToFile(shot: DesktopScreenshotResult | null | undefined): File | null {
  if (!shot || shot.cancelled || !shot.base64) return null;
  const binary = atob(shot.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const mimeType = shot.mimeType || "image/png";
  const fileName = shot.fileName || `screenshot-${Date.now()}.png`;
  return new File([bytes], fileName, { type: mimeType });
}

// ---------- Window Controls & Events ----------

export function desktopWindowControl(action: "minimize" | "toggleMaximize" | "close" | "startDragging"): Promise<void> {
  const win = getTauriGlobal()?.window?.getCurrentWindow?.();
  if (!win) return Promise.resolve();
  return win[action]().catch(() => undefined);
}

export function isDesktopWindowMaximized(): Promise<boolean> {
  const win = getTauriGlobal()?.window?.getCurrentWindow?.();
  if (!win) return Promise.resolve(false);
  return win.isMaximized().catch(() => false);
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
