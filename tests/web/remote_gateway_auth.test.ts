import { afterEach, describe, expect, it } from "bun:test";
import { reqJson } from "../../src/web/api.ts";
import { ApiError } from "../../src/web/api_error.ts";
import {
  __resetGatewayAuthReloadForTest,
  gatewayAuthRequired,
  reloadForGatewayAuth,
} from "../../src/web/lib/gatewayAuth.ts";
import { parseRemoteRoute } from "../../src/web/lib/taskRoute.ts";

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: originalWindow,
  });
  __resetGatewayAuthReloadForTest();
});

describe("remote gateway auth error classification", () => {
  it("classifies 401 with X-Mgs-Gateway-Auth: required as gateway_auth_required", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: "gateway expired" } }), {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "X-Mgs-Gateway-Auth": "required",
        },
      })) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await reqJson("/api/auth/status", { redirect: "error" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect(gatewayAuthRequired(caught)).toBe(true);
    expect((caught as ApiError).status).toBe(401);
  });

  it("keeps ordinary application 401 distinct from gateway auth expiry", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: "unauthorized", message: "远程口令错误" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await reqJson("/api/auth/login", { method: "POST", redirect: "error" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect(gatewayAuthRequired(caught)).toBe(false);
    expect((caught as ApiError).status).toBe(401);
    expect((caught as ApiError).code).toBe("unauthorized");
  });

  it("triggers single-shot reload preserving the exact remote-scoped task query string", () => {
    const search = "?project=wsl%3A%3Ademo&task=task-abc123";
    let reloadCount = 0;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        location: {
          search,
          reload() {
            reloadCount += 1;
          },
        },
      },
    });

    reloadForGatewayAuth();
    reloadForGatewayAuth();
    expect(reloadCount).toBe(1);
    expect(parseRemoteRoute(window.location.search)).toEqual({
      projectId: "wsl::demo",
      taskId: "task-abc123",
    });
  });
});
