declare const __MANGOSTEEN_DEV_WEB__: boolean | undefined;

type BadgeCapableNavigator = Omit<Navigator, "setAppBadge" | "clearAppBadge"> & {
  setAppBadge?: (contents?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

export function isPwaSecureContext(): boolean {
  return typeof window !== "undefined" && window.isSecureContext === true;
}

export function isPwaDevWebMode(): boolean {
  if (typeof __MANGOSTEEN_DEV_WEB__ !== "undefined" && __MANGOSTEEN_DEV_WEB__ === true) {
    return true;
  }
  if (typeof window !== "undefined") {
    const win = window as unknown as { __MANGOSTEEN_DEV_WEB__?: boolean };
    if (win.__MANGOSTEEN_DEV_WEB__ === true) return true;
  }
  if (typeof document !== "undefined") {
    const meta = document.querySelector('meta[name="mgs-dev-web"]');
    if (meta?.getAttribute("content") === "1") return true;
  }
  if (typeof process !== "undefined" && process.env?.NODE_ENV === "development") {
    return true;
  }
  return false;
}

export async function registerMangosteenServiceWorker(options?: {
  swUrl?: string;
  scope?: string;
  isDevWeb?: boolean;
}): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === "undefined" || typeof navigator === "undefined") return null;
  if (!isPwaSecureContext() || !("serviceWorker" in navigator) || !navigator.serviceWorker) {
    return null;
  }
  const devMode = options?.isDevWeb ?? isPwaDevWebMode();
  if (devMode) {
    return null;
  }
  try {
    return await navigator.serviceWorker.register(options?.swUrl ?? "/sw.js", {
      scope: options?.scope ?? "/",
    });
  } catch {
    return null;
  }
}

export function computeHubAttentionCount(hub: {
  projects: ReadonlyArray<{ attentionCount?: number }>;
  generalWorkspace?: { attentionCount?: number } | null;
}): number {
  const projectAttention = hub.projects.reduce((sum, p) => sum + (p.attentionCount ?? 0), 0);
  const generalAttention = hub.generalWorkspace?.attentionCount ?? 0;
  return projectAttention + generalAttention;
}

export async function syncAppBadge(count: number): Promise<boolean> {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (!isPwaSecureContext()) return false;
  const nav = navigator as BadgeCapableNavigator;
  if (!("setAppBadge" in nav) || typeof nav.setAppBadge !== "function") return false;
  const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  try {
    if (normalized > 0) {
      await nav.setAppBadge(normalized);
    } else if (typeof nav.clearAppBadge === "function") {
      await nav.clearAppBadge();
    } else {
      await nav.setAppBadge(0);
    }
    return true;
  } catch {
    return false;
  }
}
