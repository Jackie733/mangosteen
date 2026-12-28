import { afterEach, describe, expect, it } from "bun:test";
import { reqJson } from "../../src/web/api.ts";
import { ApiError } from "../../src/web/api_error.ts";
import { gatewayAuthRequired } from "../../src/web/lib/gatewayAuth.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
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
});
