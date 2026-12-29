declare const __MANGOSTEEN_BUILD_COMMIT__: string | undefined;
declare const __MANGOSTEEN_BUILD_TIME__: string | undefined;

interface SwExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface SwFetchEvent extends SwExtendableEvent {
  readonly request: Request;
  respondWith(response: Response | Promise<Response>): void;
}

interface SwNotificationData {
  url?: string;
  projectId?: string | null;
  taskId?: string | null;
}

interface SwNotification {
  data?: SwNotificationData;
  close(): void;
}

interface SwNotificationEvent extends SwExtendableEvent {
  readonly notification: SwNotification;
}

interface SwWindowClient {
  readonly url: string;
  focus(): Promise<SwWindowClient>;
  navigate?(url: string): Promise<SwWindowClient | null>;
  postMessage(message: unknown): void;
}

interface SwClients {
  claim(): Promise<void>;
  matchAll(options?: { type?: "window" | "worker" | "sharedworker" | "all"; includeUncontrolled?: boolean }): Promise<SwWindowClient[]>;
  openWindow(url: string): Promise<SwWindowClient | null>;
}

interface SwGlobalScope {
  readonly location: Location;
  readonly clients: SwClients;
  skipWaiting(): Promise<void>;
  addEventListener(type: "install", listener: (event: SwExtendableEvent) => void): void;
  addEventListener(type: "activate", listener: (event: SwExtendableEvent) => void): void;
  addEventListener(type: "fetch", listener: (event: SwFetchEvent) => void): void;
  addEventListener(type: "notificationclick", listener: (event: SwNotificationEvent) => void): void;
}

const sw = self as unknown as SwGlobalScope;

const CACHE_PREFIX = "mgs-";
const BUILD_VERSION =
  (typeof __MANGOSTEEN_BUILD_COMMIT__ !== "undefined" && __MANGOSTEEN_BUILD_COMMIT__) ||
  (typeof __MANGOSTEEN_BUILD_TIME__ !== "undefined" && __MANGOSTEEN_BUILD_TIME__) ||
  "v1";
const CHUNK_CACHE = `${CACHE_PREFIX}chunks-${BUILD_VERSION}`;
const SHELL_CACHE = `${CACHE_PREFIX}shell-${BUILD_VERSION}`;
const ACTIVE_CACHES = new Set([CHUNK_CACHE, SHELL_CACHE]);

function isNetworkOnlyPath(pathname: string): boolean {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/ws" ||
    pathname.startsWith("/ws/") ||
    pathname === "/sw.js"
  );
}

function isAppShellPath(pathname: string, request: Request): boolean {
  if (request.mode === "navigate") return true;
  if (
    pathname === "/" ||
    pathname === "/app.js" ||
    pathname === "/styles.css" ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/favicon.svg" ||
    pathname === "/favicon.ico" ||
    pathname === "/apple-touch-icon.png" ||
    pathname === "/xterm.css"
  ) {
    return true;
  }
  return pathname.startsWith("/brand/") || pathname.startsWith("/vendor/");
}

/**
 * Only cache clean, same-origin 2xx responses that were NOT redirected.
 * This prevents SSO / reverse-proxy 302 login pages from poisoning the App Shell cache.
 */
function isCacheableResponse(res: Response): boolean {
  return res.ok && res.type === "basic" && !res.redirected;
}

/**
 * Gateway / SSO redirects (navigation requests use redirect:"manual" and resolve as
 * type:"opaqueredirect") and 401/403 auth responses must always pass straight through
 * without caching or falling back to a stale cached shell.
 */
function isGatewayAuthOrRedirectResponse(res: Response): boolean {
  return res.type === "opaqueredirect" || res.status === 401 || res.status === 403;
}

function createOfflineResponse(request: Request): Response {
  if (request.mode === "navigate") {
    return new Response(
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" /><title>Mangosteen · 离线</title><style>body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;font:14px/1.6 system-ui,sans-serif;background:#ffffff;color:#18181b;padding:24px;text-align:center}@media(prefers-color-scheme:dark){body{background:#141418;color:#f4f4f5}}</style></head><body><div><strong>Mangosteen 暂时无法连接</strong><p>请检查网络或 Hub 服务状态后重试。</p></div></body></html>',
      {
        status: 503,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      },
    );
  }
  return new Response("Offline", {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function handleChunkCacheFirst(request: Request): Promise<Response> {
  const cache = await caches.open(CHUNK_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const res = await fetch(request);
    if (isCacheableResponse(res)) {
      await cache.put(request, res.clone());
    }
    return res;
  } catch {
    return createOfflineResponse(request);
  }
}

async function handleShellNetworkFirst(request: Request): Promise<Response> {
  const cache = await caches.open(SHELL_CACHE);
  const cacheKey = request.mode === "navigate" ? new Request("/") : request;
  try {
    const res = await fetch(request);
    // Explicitly pass SSO / gateway auth redirects and 401/403 responses straight
    // through without caching so a valid gateway 302 is never masked by cached "/".
    if (isGatewayAuthOrRedirectResponse(res)) {
      return res;
    }
    if (isCacheableResponse(res)) {
      await cache.put(cacheKey, res.clone());
    }
    return res;
  } catch {
    // Only fall back to cached App Shell on actual network failure (e.g. offline);
    // navigation 302 redirects resolve above as opaqueredirect and never enter catch.
    const cached = (await cache.match(cacheKey)) ?? (request.mode === "navigate" ? await cache.match("/") : undefined);
    if (cached) return cached;
    return createOfflineResponse(request);
  }
}

function resolveNotificationTargetUrl(rawUrl: string | undefined): string {
  try {
    const resolved = new URL(rawUrl || "/", sw.location.origin);
    if (resolved.origin !== sw.location.origin) {
      return `${sw.location.origin}/`;
    }
    return resolved.href;
  } catch {
    return `${sw.location.origin}/`;
  }
}

sw.addEventListener("install", (event) => {
  event.waitUntil(sw.skipWaiting());
});

sw.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && !ACTIVE_CACHES.has(key))
          .map((key) => caches.delete(key)),
      );
      await sw.clients.claim();
    })(),
  );
});

sw.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== sw.location.origin) return;

  // Strictly network-only: never intercept API, WebSocket, or SW script requests.
  if (isNetworkOnlyPath(url.pathname)) return;

  if (url.pathname.startsWith("/chunks/")) {
    event.respondWith(handleChunkCacheFirst(request));
    return;
  }

  if (isAppShellPath(url.pathname, request)) {
    event.respondWith(handleShellNetworkFirst(request));
  }
});

sw.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data;
  const targetUrl = resolveNotificationTargetUrl(data?.url);

  event.waitUntil(
    (async () => {
      const clientList = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
      const sameOriginClients = clientList.filter((client) => {
        try {
          return new URL(client.url).origin === sw.location.origin;
        } catch {
          return false;
        }
      });

      const exactMatch = sameOriginClients.find((client) => client.url === targetUrl);
      const targetClient = exactMatch ?? sameOriginClients[0];
      if (targetClient) {
        try {
          targetClient.postMessage({
            type: "mgs.notification.click",
            url: targetUrl,
            projectId: data?.projectId ?? null,
            taskId: data?.taskId ?? null,
          });
        } catch {
          // Ignore postMessage failures on closing windows.
        }
        if (targetClient.url !== targetUrl && typeof targetClient.navigate === "function") {
          try {
            await targetClient.navigate(targetUrl);
          } catch {
            // Fall through to focusing the existing window.
          }
        }
        await targetClient.focus();
        return;
      }

      await sw.clients.openWindow(targetUrl);
    })(),
  );
});
