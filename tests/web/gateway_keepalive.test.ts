import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
  __resetGatewayAuthReloadForTest,
  isGatewayAuthResponse,
  reloadForGatewayAuth,
} from "../../src/web/lib/gatewayAuth.ts";
import {
  GATEWAY_KEEPALIVE_INTERVAL_MS,
  sendGatewayKeepalivePing,
  startGatewayKeepalive,
} from "../../src/web/queries.ts";

const ROOT = path.resolve(import.meta.dir, "../..");
const originalWindow = globalThis.window;

afterEach(() => {
  __resetGatewayAuthReloadForTest();
  (globalThis as Record<string, unknown>).window = originalWindow;
});

function createFakeTimers() {
  let nextId = 1;
  let currentNow = 1_000_000;
  const tasks = new Map<number, { fireAt: number; fn: () => void }>();

  const setTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextId++;
    tasks.set(id, { fireAt: currentNow + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimer = (id: ReturnType<typeof setTimeout>): void => {
    tasks.delete(id as unknown as number);
  };

  const advanceBy = async (ms: number): Promise<void> => {
    const target = currentNow + ms;
    while (true) {
      let nextEntry: [number, { fireAt: number; fn: () => void }] | null = null;
      for (const entry of tasks.entries()) {
        if (entry[1].fireAt <= target && (!nextEntry || entry[1].fireAt < nextEntry[1].fireAt)) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      const [id, task] = nextEntry;
      tasks.delete(id);
      currentNow = task.fireAt;
      task.fn();
      // Let microtasks (async keepalive fetch + finally reschedule) settle.
      await Promise.resolve();
      await Promise.resolve();
    }
    currentNow = target;
  };

  return {
    now: () => currentNow,
    setTimer,
    clearTimer,
    advanceBy,
    pendingCount: () => tasks.size,
  };
}

function createFakeEventTarget() {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  return {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string, event: Event = new Event(type)) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        if (typeof listener === "function") {
          listener(event);
        } else {
          listener.handleEvent(event);
        }
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

describe("gatewayAuth helpers", () => {
  it("detects 401 with X-Mgs-Gateway-Auth: required case-insensitively", () => {
    expect(
      isGatewayAuthResponse(
        new Response(null, {
          status: 401,
          headers: { "X-Mgs-Gateway-Auth": "required" },
        }),
      ),
    ).toBe(true);

    expect(
      isGatewayAuthResponse(
        new Response(null, {
          status: 401,
          headers: { "x-mgs-gateway-auth": " REQUIRED " },
        }),
      ),
    ).toBe(true);

    // Ordinary app 401 without gateway header is NOT a gateway auth response.
    expect(isGatewayAuthResponse(new Response(null, { status: 401 }))).toBe(false);
    expect(
      isGatewayAuthResponse(
        new Response(null, {
          status: 401,
          headers: { "X-Mgs-Gateway-Auth": "optional" },
        }),
      ),
    ).toBe(false);
    // Non-401 statuses must return false even if the header is present.
    expect(
      isGatewayAuthResponse(
        new Response(null, {
          status: 200,
          headers: { "X-Mgs-Gateway-Auth": "required" },
        }),
      ),
    ).toBe(false);
    expect(
      isGatewayAuthResponse(
        new Response(null, {
          status: 403,
          headers: { "X-Mgs-Gateway-Auth": "required" },
        }),
      ),
    ).toBe(false);
  });

  it("deduplicates concurrent reloadForGatewayAuth() calls into a single reload", () => {
    let reloadCount = 0;
    (globalThis as Record<string, unknown>).window = {
      location: {
        reload: () => {
          reloadCount += 1;
        },
      },
    };

    reloadForGatewayAuth();
    reloadForGatewayAuth();
    reloadForGatewayAuth();
    expect(reloadCount).toBe(1);

    __resetGatewayAuthReloadForTest();
    reloadForGatewayAuth();
    expect(reloadCount).toBe(2);
  });

  it("safely no-ops reloadForGatewayAuth() when window is undefined", () => {
    (globalThis as Record<string, unknown>).window = undefined;
    expect(() => reloadForGatewayAuth()).not.toThrow();
  });
});

describe("foreground HTTP gateway keepalive", () => {
  it("uses a 3-minute default interval inside Authelia's 5-minute default inactivity window", () => {
    expect(GATEWAY_KEEPALIVE_INTERVAL_MS).toBe(180_000);
  });

  it("fires GET /api/auth/status with cache: no-store while visible and pauses when hidden or offline", async () => {
    const timers = createFakeTimers();
    const docTarget = createFakeEventTarget();
    const winTarget = createFakeEventTarget();
    let visibilityState: DocumentVisibilityState = "visible";
    let online = true;
    const calls: Array<{ url: string; init?: RequestInit }> = [];

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ authenticated: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const fakeDoc = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: docTarget.addEventListener,
      removeEventListener: docTarget.removeEventListener,
    } as unknown as Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;

    const fakeWin = {
      addEventListener: winTarget.addEventListener,
      removeEventListener: winTarget.removeEventListener,
    } as unknown as Pick<Window, "addEventListener" | "removeEventListener">;

    const stop = startGatewayKeepalive({
      intervalMs: GATEWAY_KEEPALIVE_INTERVAL_MS,
      fetchFn: fakeFetch,
      isVisible: () => visibilityState === "visible",
      isOnline: () => online,
      now: timers.now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      doc: fakeDoc,
      win: fakeWin,
    });

    // Does not fire immediately on startup.
    expect(calls.length).toBe(0);
    expect(timers.pendingCount()).toBe(1);

    // Fires after 180s while visible and online.
    await timers.advanceBy(GATEWAY_KEEPALIVE_INTERVAL_MS);
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe("/api/auth/status");
    expect(calls[0]!.init).toEqual({
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
    });

    // Hiding the page cancels the timer (battery friendly) and suppresses fetches.
    visibilityState = "hidden";
    docTarget.dispatch("visibilitychange");
    expect(timers.pendingCount()).toBe(0);
    await timers.advanceBy(GATEWAY_KEEPALIVE_INTERVAL_MS * 2);
    expect(calls.length).toBe(1);

    // Returning to foreground after >= intervalMs elapsed fires keepalive immediately.
    visibilityState = "visible";
    docTarget.dispatch("visibilitychange");
    await Promise.resolve();
    await Promise.resolve();
    expect(calls.length).toBe(2);
    expect(timers.pendingCount()).toBe(1);

    // Going offline pauses the keepalive timer; coming back online resumes on remaining schedule.
    await timers.advanceBy(60_000);
    online = false;
    winTarget.dispatch("offline");
    expect(timers.pendingCount()).toBe(0);
    await timers.advanceBy(30_000);
    expect(calls.length).toBe(2);

    online = true;
    winTarget.dispatch("online");
    expect(timers.pendingCount()).toBe(1);
    // 60s + 30s = 90s elapsed since last ping -> 90s remaining.
    await timers.advanceBy(89_999);
    expect(calls.length).toBe(2);
    await timers.advanceBy(1);
    expect(calls.length).toBe(3);

    // Cleanup removes all listeners and cancels pending timer.
    stop();
    expect(timers.pendingCount()).toBe(0);
    expect(docTarget.listenerCount("visibilitychange")).toBe(0);
    expect(winTarget.listenerCount("online")).toBe(0);
    expect(winTarget.listenerCount("offline")).toBe(0);
    expect(winTarget.listenerCount("pageshow")).toBe(0);
  });

  it("triggers single-shot reloadForGatewayAuth() on 401 + X-Mgs-Gateway-Auth: required and swallows network errors", async () => {
    let reloadCount = 0;
    (globalThis as Record<string, unknown>).window = {
      location: {
        reload: () => {
          reloadCount += 1;
        },
      },
    };

    const expiredFetch = (async () =>
      new Response(JSON.stringify({ error: { message: "gateway expired" } }), {
        status: 401,
        headers: { "X-Mgs-Gateway-Auth": "required" },
      })) as unknown as typeof fetch;

    const result1 = await sendGatewayKeepalivePing(expiredFetch);
    const result2 = await sendGatewayKeepalivePing(expiredFetch);
    expect(result1).toBe("auth_required");
    expect(result2).toBe("auth_required");
    // Deduplicated by reloadForGatewayAuth() single-shot guard.
    expect(reloadCount).toBe(1);

    // Transient network error is swallowed silently without triggering reload.
    __resetGatewayAuthReloadForTest();
    const failingFetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const errorResult = await sendGatewayKeepalivePing(failingFetch);
    expect(errorResult).toBe("error");
    expect(reloadCount).toBe(1);
  });
});

describe("Service Worker navigation handling behind SSO gateways", () => {
  it("passes opaqueredirect and 401/403 navigation responses straight through without serving stale cached /", async () => {
    const swBuild = await Bun.build({
      entrypoints: [path.join(ROOT, "src/web/sw.ts")],
      target: "browser",
      format: "iife",
      minify: false,
      splitting: false,
    });
    expect(swBuild.success).toBe(true);
    const swCode = await swBuild.outputs[0]!.text();

    const listeners = new Map<string, (event: unknown) => void>();
    const cacheStore = new Map<string, Response>();
    let putCount = 0;

    // Seed stale cached "/" shell.
    cacheStore.set(
      "/",
      new Response("<html>cached-shell</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );

    const fakeCache = {
      match: async (req: Request | string) => {
        const key = typeof req === "string" ? req : new URL(req.url, "https://mgs.example.com").pathname;
        return cacheStore.get(key);
      },
      put: async (req: Request | string, res: Response) => {
        putCount += 1;
        const key = typeof req === "string" ? req : new URL(req.url, "https://mgs.example.com").pathname;
        cacheStore.set(key, res);
      },
    };

    const fakeCaches = {
      open: async () => fakeCache,
      keys: async () => [],
      delete: async () => true,
    };

    let mockFetchImpl: (req: Request) => Promise<Response> = async () => new Response("ok", { status: 200 });

    const fakeSelf = {
      location: new URL("https://mgs.example.com/sw.js"),
      clients: {
        claim: async () => {},
        matchAll: async () => [],
        openWindow: async () => null,
      },
      skipWaiting: async () => {},
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.set(type, fn);
      },
    };

    const FakeRequest = class extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        const resolved =
          typeof input === "string" && input.startsWith("/")
            ? new URL(input, fakeSelf.location.origin).href
            : input;
        super(resolved, init);
      }
    };

    // Execute the IIFE with mocked SW globals.
    const runSw = new Function("self", "caches", "fetch", "Request", swCode);
    runSw(fakeSelf, fakeCaches, (req: Request) => mockFetchImpl(req), FakeRequest);

    const fetchListener = listeners.get("fetch");
    expect(fetchListener).toBeDefined();

    const dispatchNavigate = async (url: string): Promise<Response> => {
      let responsePromise: Promise<Response> | Response | undefined;
      const req = {
        url,
        method: "GET",
        mode: "navigate",
      } as unknown as Request;
      fetchListener!({
        request: req,
        respondWith(res: Response | Promise<Response>) {
          responsePromise = res;
        },
      });
      expect(responsePromise).toBeDefined();
      return await responsePromise!;
    };

    // 1. Gateway 302 redirect on navigation resolves as type:"opaqueredirect".
    // Must pass straight through without caching or returning stale cached "/".
    const opaqueRedirectRes = {
      type: "opaqueredirect",
      status: 0,
      ok: false,
      redirected: false,
    } as unknown as Response;
    mockFetchImpl = async () => opaqueRedirectRes;
    const navRedirect = await dispatchNavigate("https://mgs.example.com/?project=p1&task=t1");
    expect(navRedirect).toBe(opaqueRedirectRes);
    expect(putCount).toBe(0);

    // 2. Gateway 401 and 403 must pass straight through without caching or stale shell fallback.
    const auth401 = new Response("auth required", {
      status: 401,
      headers: { "X-Mgs-Gateway-Auth": "required" },
    });
    mockFetchImpl = async () => auth401;
    const nav401 = await dispatchNavigate("https://mgs.example.com/");
    expect(nav401).toBe(auth401);
    expect(putCount).toBe(0);

    const auth403 = new Response("forbidden", { status: 403 });
    mockFetchImpl = async () => auth403;
    const nav403 = await dispatchNavigate("https://mgs.example.com/");
    expect(nav403).toBe(auth403);
    expect(putCount).toBe(0);

    // 3. Real network failure (offline) falls back to cached "/" shell.
    mockFetchImpl = async () => {
      throw new TypeError("NetworkError");
    };
    const navOffline = await dispatchNavigate("https://mgs.example.com/");
    expect(navOffline.status).toBe(200);
    expect(await navOffline.text()).toBe("<html>cached-shell</html>");
  });
});
