import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ensureAuthCredentials,
  expiredSessionCookieHeader,
  isSecureRequest,
  sessionCookieHeader,
} from "../../src/server/auth.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";
import { createWebAssets } from "../../src/server/web_assets.ts";
import { computeWsReconnectDelay, WS_BACKOFF_DELAYS_MS } from "../../src/web/queries.ts";
import {
  computeHubAttentionCount,
  isPwaSecureContext,
  registerMangosteenServiceWorker,
  syncAppBadge,
} from "../../src/web/lib/pwa.ts";
import { deliverDesktopNotification } from "../../src/web/lib/desktopNotifications.ts";

const ROOT = path.resolve(import.meta.dir, "../..");
const WEB_DIR = path.join(ROOT, "src/web");

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } {
  const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < pngSig.length; i++) {
    expect(bytes[i]).toBe(pngSig[i]);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false),
  };
}

describe("PWA server assets, HTML shell, WS heartbeat & Secure cookies", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-pwa-assets-"));
  const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
  let hubDir: string;
  let loginPassword: string;
  let server: MangosteenServerHandle;

  beforeAll(async () => {
    hubDir = path.join(tempRoot, "hub");
    const projectRoot = path.join(tempRoot, "project");
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    const creds = ensureAuthCredentials(hubDir);
    loginPassword = creds.password!;

    server = await startMangosteenServer({
      root: projectRoot,
      port: 0,
      writeDiscovery: false,
      webDir: WEB_DIR,
    });
  }, 30_000);

  afterAll(() => {
    server?.stop();
    if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
    else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("serves /manifest.webmanifest with valid PWA metadata, ETag, and 304 support", async () => {
    const res = await fetch(`${server.url}/manifest.webmanifest`, {
      headers: { host: "mangosteen-remote.example" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    const etag = res.headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);

    const manifest = (await res.json()) as {
      name: string;
      short_name: string;
      start_url: string;
      display: string;
      display_override: string[];
      background_color: string;
      theme_color: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
      shortcuts: Array<{ name: string; url: string }>;
      share_target: { action: string; method: string; params: Record<string, string> };
    };

    expect(manifest.name).toBe("Mangosteen");
    expect(manifest.short_name).toBe("Mangosteen");
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.display_override).toEqual(["window-controls-overlay", "standalone"]);
    expect(manifest.background_color).toBe("#ffffff");
    expect(manifest.theme_color).toBe("#ffffff");
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: "/brand/icon-192.png", sizes: "192x192", type: "image/png" }),
        expect.objectContaining({ src: "/brand/icon-512.png", sizes: "512x512", type: "image/png" }),
        expect.objectContaining({
          src: "/brand/icon-maskable-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        }),
      ]),
    );
    expect(manifest.shortcuts.length).toBeGreaterThanOrEqual(2);
    expect(manifest.share_target).toEqual({
      action: "/",
      method: "GET",
      params: { title: "title", text: "text", url: "url" },
    });

    const notModified = await fetch(`${server.url}/manifest.webmanifest`, {
      headers: { "if-none-match": etag! },
    });
    expect(notModified.status).toBe(304);
  });

  test("serves /sw.js as a single-file bundle with no-cache and Service-Worker-Allowed: /", async () => {
    const res = await fetch(`${server.url}/sw.js`, {
      headers: { host: "mangosteen-remote.example" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("service-worker-allowed")).toBe("/");
    const etag = res.headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);

    const body = await res.text();
    expect(body.length).toBeGreaterThan(200);
    // Single-file IIFE build must not contain ESM chunk imports or exports (WebKit/Safari safety).
    expect(body).not.toMatch(/\bimport\s+["'(]/);
    expect(body).not.toMatch(/\bexport\s+\{/);
    expect(body).toContain("notificationclick");
    expect(body).toContain("/chunks/");
    expect(body).toContain("/api/");
    expect(body).toContain("redirected");

    const notModified = await fetch(`${server.url}/sw.js`, {
      headers: { "if-none-match": etag! },
    });
    expect(notModified.status).toBe(304);
  });

  test("serves new PWA PNG icons with public max-age=86400, ETag/304, and exact dimensions", async () => {
    const expectedIcons = [
      { pathname: "/brand/icon-192.png", width: 192, height: 192 },
      { pathname: "/brand/icon-512.png", width: 512, height: 512 },
      { pathname: "/brand/icon-maskable-512.png", width: 512, height: 512 },
    ] as const;

    for (const icon of expectedIcons) {
      const res = await fetch(`${server.url}${icon.pathname}`, {
        headers: { host: "mangosteen-remote.example" },
      });
      expect(res.status, icon.pathname).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
      const etag = res.headers.get("etag");
      expect(etag).toMatch(/^"[a-f0-9]{64}"$/);

      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(readPngDimensions(bytes)).toEqual({ width: icon.width, height: icon.height });

      const cached = await fetch(`${server.url}${icon.pathname}`, {
        headers: { "if-none-match": etag! },
      });
      expect(cached.status).toBe(304);
      expect(cached.headers.get("etag")).toBe(etag);
      expect(cached.headers.get("cache-control")).toBe("public, max-age=86400");
    }
  });

  test("index.html declares static PWA viewport, manifest, iOS tags, and single theme-color with pre-paint script", async () => {
    const res = await fetch(`${server.url}/`);
    expect(res.status).toBe(200);
    const html = await res.text();

    // Viewport: viewport-fit=cover + interactive-widget=resizes-content, NO maximum-scale=1.
    expect(html).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />',
    );
    expect(html).not.toContain("maximum-scale=1");

    // Manifest with credentials for SSO reverse proxies.
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />');

    // iOS standalone meta tags & apple-touch-icon matching served brand path.
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Mangosteen" />');
    expect(html).toContain('<link rel="apple-touch-icon" href="/brand/icon-192.png" />');

    // Single theme-color meta tag + pre-paint script for Plum Light (#ffffff) / Plum Dark (#141418).
    const themeColorMatches = html.match(/<meta\s+name="theme-color"[^>]*>/g) ?? [];
    expect(themeColorMatches.length).toBe(1);
    expect(themeColorMatches[0]).toContain('id="mgs-theme-color"');
    expect(html).toContain('localStorage.getItem("mgs.theme")');
    expect(html).toContain("#141418");
    expect(html).toContain("#ffffff");
  });

  test("UI WebSocket replies with pong + timestamp on ping", async () => {
    const wsUrl = server.url.replace(/^http:/, "ws:") + "/ws";
    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("Timed out waiting for WS pong"));
      }, 5000);
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "ping" }));
      };
      ws.onmessage = (event) => {
        const data = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (data.type === "pong") {
          clearTimeout(timer);
          ws.close();
          resolve(data);
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("WebSocket error"));
      };
    });

    expect(reply.type).toBe("pong");
    expect(typeof reply.ts).toBe("number");
    expect(reply.ts as number).toBeGreaterThan(0);
  });

  test("appends Secure to mgs_session cookie only on HTTPS or X-Forwarded-Proto: https", async () => {
    expect(isSecureRequest(new Request("http://192.168.1.5:4318/api/auth/login"))).toBe(false);
    expect(isSecureRequest(new Request("https://mgs.example.com/api/auth/login"))).toBe(true);
    expect(
      isSecureRequest(
        new Request("http://127.0.0.1:4318/api/auth/login", {
          headers: { "x-forwarded-proto": "https" },
        }),
      ),
    ).toBe(true);
    expect(
      isSecureRequest(
        new Request("http://127.0.0.1:4318/api/auth/login", {
          headers: { "x-forwarded-proto": "https, http" },
        }),
      ),
    ).toBe(true);
    expect(sessionCookieHeader("tok", { secure: false })).not.toContain("; Secure");
    expect(sessionCookieHeader("tok", { secure: true })).toContain("; Secure");
    expect(expiredSessionCookieHeader({ secure: false })).not.toContain("; Secure");
    expect(expiredSessionCookieHeader({ secure: true })).toContain("; Secure");

    // Live HTTP login without forwarded proto -> no Secure attribute.
    const httpLogin = await fetch(`${server.url}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: loginPassword }),
    });
    expect(httpLogin.status).toBe(200);
    const httpCookie = httpLogin.headers.get("set-cookie") ?? "";
    expect(httpCookie).toContain("mgs_session=");
    expect(httpCookie).not.toContain("; Secure");

    // Live login behind HTTPS reverse proxy -> Secure attribute appended.
    const httpsLogin = await fetch(`${server.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ password: loginPassword }),
    });
    expect(httpsLogin.status).toBe(200);
    const httpsCookie = httpsLogin.headers.get("set-cookie") ?? "";
    expect(httpsCookie).toContain("mgs_session=");
    expect(httpsCookie).toContain("; Secure");

    // Logout behind HTTPS reverse proxy also includes Secure.
    const httpsLogout = await fetch(`${server.url}/api/auth/logout`, {
      method: "POST",
      headers: { "x-forwarded-proto": "https" },
    });
    expect(httpsLogout.status).toBe(200);
    expect(httpsLogout.headers.get("set-cookie") ?? "").toContain("; Secure");
  });

  test("CSS @import relative modules compile cleanly through Tailwind pipeline", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-css-import-"));
    try {
      fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
      fs.mkdirSync(path.join(dir, "styles"), { recursive: true });
      fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><body></body></html>");
      fs.writeFileSync(path.join(dir, "app.ts"), 'console.log("ok");\n');
      fs.writeFileSync(
        path.join(dir, "styles/tokens.css"),
        ":root { --surface-paper: #ffffff; --brand: #7a2264; }\n",
      );
      fs.writeFileSync(
        path.join(dir, "styles.css"),
        '@import "tailwindcss";\n@import "./styles/tokens.css";\n.mgs-probe { color: var(--brand); }\n',
      );

      const assets = await createWebAssets(dir, false, () => {});
      const cssUrl = new URL("/styles.css", "http://localhost");
      const cssRes = await assets.fetch(new Request(cssUrl), cssUrl);
      expect(cssRes.status).toBe(200);
      const cssText = await cssRes.text();
      expect(cssText).toContain("--surface-paper");
      expect(cssText).toContain("#7a2264");
      expect(cssText).toContain(".mgs-probe");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PWA client helpers & WS reconnect backoff", () => {
  test("computeWsReconnectDelay follows 1s -> 2s -> 4s -> 8s -> 15s backoff with jitter", () => {
    expect(WS_BACKOFF_DELAYS_MS).toEqual([1_000, 2_000, 4_000, 8_000, 15_000]);
    // Midpoint random=0.5 gives exact base delay (factor 1.0).
    expect(computeWsReconnectDelay(0, () => 0.5)).toBe(1_000);
    expect(computeWsReconnectDelay(1, () => 0.5)).toBe(2_000);
    expect(computeWsReconnectDelay(2, () => 0.5)).toBe(4_000);
    expect(computeWsReconnectDelay(3, () => 0.5)).toBe(8_000);
    expect(computeWsReconnectDelay(4, () => 0.5)).toBe(15_000);
    expect(computeWsReconnectDelay(99, () => 0.5)).toBe(15_000);
    // Jitter bounds: +-20%.
    expect(computeWsReconnectDelay(0, () => 0)).toBe(800);
    expect(computeWsReconnectDelay(0, () => 1)).toBe(1_200);
  });

  test("PWA helpers safely no-op outside secure browser contexts and skip SW in dev web mode", async () => {
    expect(isPwaSecureContext()).toBe(false);
    expect(await registerMangosteenServiceWorker()).toBeNull();
    expect(await syncAppBadge(3)).toBe(false);

    const origWindow = globalThis.window;
    const origNavigator = globalThis.navigator;
    const state: {
      registeredUrl: string | null;
      badgeValue: number | null;
      clearedBadge: boolean;
    } = {
      registeredUrl: null,
      badgeValue: null,
      clearedBadge: false,
    };

    try {
      (globalThis as Record<string, unknown>).window = { isSecureContext: true };
      (globalThis as Record<string, unknown>).navigator = {
        serviceWorker: {
          register: async (url: string) => {
            state.registeredUrl = url;
            return { scope: "/" };
          },
        },
        setAppBadge: async (n: number) => {
          state.badgeValue = n;
        },
        clearAppBadge: async () => {
          state.clearedBadge = true;
        },
      };

      expect(isPwaSecureContext()).toBe(true);
      // Dev web mode skips SW registration.
      expect(await registerMangosteenServiceWorker({ isDevWeb: true })).toBeNull();
      expect(state.registeredUrl).toBeNull();

      // Production secure context registers /sw.js.
      const reg = await registerMangosteenServiceWorker({ isDevWeb: false });
      expect(reg).not.toBeNull();
      expect(state.registeredUrl).toBe("/sw.js");

      expect(await syncAppBadge(5)).toBe(true);
      expect(state.badgeValue).toBe(5);

      expect(await syncAppBadge(0)).toBe(true);
      expect(state.clearedBadge).toBe(true);

      expect(
        computeHubAttentionCount({
          projects: [{ attentionCount: 2 }, { attentionCount: 0 }, {}],
          generalWorkspace: { attentionCount: 3 },
        }),
      ).toBe(5);
      expect(computeHubAttentionCount({ projects: [], generalWorkspace: null })).toBe(0);
    } finally {
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).navigator = origNavigator;
    }
  });

  test("deliverDesktopNotification prefers SW registration.showNotification and catches Android Notification constructor errors", async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origNavigator = globalThis.navigator;
    const origNotification = globalThis.Notification;

    const shownViaSw: Array<{ title: string; options: Record<string, unknown> }> = [];
    const ThrowingNotification = Object.assign(
      function NotificationCtor() {
        throw new TypeError("Illegal constructor");
      },
      { permission: "granted" as NotificationPermission },
    );

    try {
      const activeReg = {
        active: {},
        showNotification: async (title: string, options: Record<string, unknown>) => {
          shownViaSw.push({ title, options });
        },
      };
      (globalThis as Record<string, unknown>).window = {
        isSecureContext: true,
        location: { origin: "https://mgs.example.com" },
        focus: () => {},
      };
      (globalThis as Record<string, unknown>).document = { hidden: true };
      (globalThis as Record<string, unknown>).Notification = ThrowingNotification;
      (globalThis as Record<string, unknown>).navigator = {
        serviceWorker: {
          getRegistration: async () => activeReg,
          ready: Promise.resolve(activeReg),
        },
      };

      const delivered = deliverDesktopNotification(
        {
          title: "Mangosteen · 任务执行已完成",
          body: "完成",
          tag: "mgs-run-1",
          projectId: "proj-1",
          taskId: "task-123",
        },
        { enabled: true, onSelectTask: () => {} },
      );
      expect(delivered).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(shownViaSw.length).toBe(1);
      expect(shownViaSw[0]!.title).toBe("Mangosteen · 任务执行已完成");
      expect((shownViaSw[0]!.options.data as { url: string }).url).toBe("/?project=proj-1&task=task-123");

      // Insecure context falls back to new Notification() inside try/catch without throwing.
      (globalThis as Record<string, unknown>).window = {
        isSecureContext: false,
        location: { origin: "http://192.168.1.5:4318" },
        focus: () => {},
      };
      const fallbackResult = deliverDesktopNotification(
        {
          title: "Fallback",
          body: "test",
          tag: "mgs-fallback",
          projectId: null,
          taskId: "task-123",
        },
        { enabled: true, onSelectTask: () => {} },
      );
      expect(fallbackResult).toBe(false);
    } finally {
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).document = origDocument;
      (globalThis as Record<string, unknown>).navigator = origNavigator;
      (globalThis as Record<string, unknown>).Notification = origNotification;
    }
  });
});
