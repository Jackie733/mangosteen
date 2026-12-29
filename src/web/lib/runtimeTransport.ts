export interface RuntimeTransportConfig {
  apiBaseUrl: string;
  profileId: string | null;
  runtimeId: string | null;
  generation: number | null;
  scopeLocal: boolean;
}

const DEFAULT_RUNTIME_TRANSPORT: Readonly<RuntimeTransportConfig> = Object.freeze({
  apiBaseUrl: "",
  profileId: null,
  runtimeId: null,
  generation: null,
  scopeLocal: false,
});

type RuntimeTransportListener = (cfg: Readonly<RuntimeTransportConfig>) => void;

let currentTransport: Readonly<RuntimeTransportConfig> = DEFAULT_RUNTIME_TRANSPORT;
const listeners = new Set<RuntimeTransportListener>();

function normalizeApiBaseUrl(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\/+$/, "");
}

function normalizeOptionalString(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function normalizeGeneration(raw: number | null | undefined): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

export function resolveNextRuntimeTransport(
  prev: Readonly<RuntimeTransportConfig>,
  next: Partial<RuntimeTransportConfig> | null,
): Readonly<RuntimeTransportConfig> {
  if (next === null) return DEFAULT_RUNTIME_TRANSPORT;
  return Object.freeze({
    apiBaseUrl: next.apiBaseUrl !== undefined ? normalizeApiBaseUrl(next.apiBaseUrl) : prev.apiBaseUrl,
    profileId: next.profileId !== undefined ? normalizeOptionalString(next.profileId) : prev.profileId,
    runtimeId: next.runtimeId !== undefined ? normalizeOptionalString(next.runtimeId) : prev.runtimeId,
    generation: next.generation !== undefined ? normalizeGeneration(next.generation) : prev.generation,
    scopeLocal: next.scopeLocal !== undefined ? Boolean(next.scopeLocal) : prev.scopeLocal,
  });
}

function isSameTransportConfig(
  a: Readonly<RuntimeTransportConfig>,
  b: Readonly<RuntimeTransportConfig>,
): boolean {
  return (
    a.apiBaseUrl === b.apiBaseUrl &&
    a.profileId === b.profileId &&
    a.runtimeId === b.runtimeId &&
    a.generation === b.generation &&
    a.scopeLocal === b.scopeLocal
  );
}

export function getRuntimeTransport(): Readonly<RuntimeTransportConfig> {
  return currentTransport;
}

export function setRuntimeTransport(
  next: Partial<RuntimeTransportConfig> | null,
): Readonly<RuntimeTransportConfig> {
  const resolved = resolveNextRuntimeTransport(currentTransport, next);
  if (isSameTransportConfig(currentTransport, resolved)) {
    return currentTransport;
  }
  currentTransport = resolved;
  for (const listener of Array.from(listeners)) {
    listener(currentTransport);
  }
  return currentTransport;
}

export function subscribeRuntimeTransport(listener: RuntimeTransportListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resolveApiUrl(path: string): string {
  if (!path) return path;
  if (/^https?:\/\//i.test(path)) return path;
  const { apiBaseUrl } = currentTransport;
  if (!apiBaseUrl) return path;
  return `${apiBaseUrl}${path.startsWith("/") ? path : `/${path}`}`;
}

function appendScopeLocalToWsPath(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const qIndex = normalized.indexOf("?");
  const pathname = qIndex >= 0 ? normalized.slice(0, qIndex) : normalized;
  if (pathname !== "/ws") return normalized;
  const query = qIndex >= 0 ? normalized.slice(qIndex + 1) : "";
  const params = new URLSearchParams(query);
  if (!params.has("scope")) {
    params.set("scope", "local");
  }
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

export function resolveWsUrl(path: string): string {
  if (/^wss?:\/\//i.test(path)) return path;
  const { apiBaseUrl, scopeLocal } = currentTransport;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const effectivePath = scopeLocal ? appendScopeLocalToWsPath(normalizedPath) : normalizedPath;

  if (apiBaseUrl) {
    const wsBase = apiBaseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    return `${wsBase}${effectivePath}`;
  }

  if (typeof window === "undefined" || !window.location) {
    return effectivePath;
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${effectivePath}`;
}

export function resolvePreviewUrl(path: string): string {
  if (!path) return path;
  if (/^https?:\/\//i.test(path)) return path;
  const { apiBaseUrl } = currentTransport;
  if (!apiBaseUrl) return path;
  return `${apiBaseUrl}${path.startsWith("/") ? path : `/${path}`}`;
}

export function isTrustedApiUrl(url: string): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return false;
  if (trimmed.startsWith("/")) return true;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  const windowOrigin =
    typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
      ? window.location.origin
      : null;

  if (parsed.origin === "null") return false;

  const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
  if (!isHttp) {
    // Allow matching non-HTTP app scheme (e.g., tauri://localhost) only when strictly same-origin,
    // never javascript:/data:/blob:/file:.
    if (
      windowOrigin &&
      parsed.protocol === "tauri:" &&
      parsed.origin === windowOrigin
    ) {
      return true;
    }
    return false;
  }

  if (windowOrigin && parsed.origin === windowOrigin) {
    return true;
  }

  const { apiBaseUrl } = currentTransport;
  if (apiBaseUrl) {
    try {
      const apiOrigin = new URL(apiBaseUrl).origin;
      if (apiOrigin !== "null" && parsed.origin === apiOrigin) {
        return true;
      }
    } catch {
      // Ignore invalid apiBaseUrl.
    }
  }

  return false;
}

export function getRuntimeRequestHeaders(): Record<string, string> {
  const { generation } = currentTransport;
  if (generation == null) return {};
  return { "X-Mangosteen-Generation": String(generation) };
}

export function getRuntimeFetchCredentials(): RequestCredentials {
  return currentTransport.apiBaseUrl ? "omit" : "same-origin";
}
