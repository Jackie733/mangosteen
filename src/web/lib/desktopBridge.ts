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
  closeToTray: boolean;
}

export interface DesktopHubProfile {
  id: string;
  name: string;
  url: string;
  hasPassword: boolean;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface DesktopNavigatePayload {
  project?: string | null;
  task?: string | null;
}

interface TauriGlobalWindow {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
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
  const g = (window as unknown as { __TAURI__?: TauriGlobal; __TAURI_INTERNALS__?: unknown });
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

export function openDesktopExternalUrl(url: string): Promise<void> {
  return invokeDesktop<void>("desktop_open_external_url", { url }).then(() => undefined);
}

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
