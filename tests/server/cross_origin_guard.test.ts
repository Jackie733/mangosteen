import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { isCrossOriginRequest, parseAllowedOrigins } from "../../src/server/auth.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

function req(url: string, init: { method?: string; headers?: Record<string, string> } = {}): Request {
  return new Request(url, { method: init.method ?? "GET", headers: init.headers });
}

describe("isCrossOriginRequest", () => {
  const url = "http://127.0.0.1:4318/api/tasks";

  test("passes non-browser clients that send neither Origin nor Sec-Fetch-Site", () => {
    expect(isCrossOriginRequest(req(url, { method: "POST" }))).toBe(false);
  });

  test("passes requests whose Origin matches the addressed host", () => {
    const headers = { origin: "http://127.0.0.1:4318", host: "127.0.0.1:4318" };
    expect(isCrossOriginRequest(req(url, { method: "POST", headers }))).toBe(false);
  });

  test("honors X-Forwarded-Proto and default-port normalization behind a TLS proxy", () => {
    const headers = { origin: "https://mgs.example.com", host: "mgs.example.com:443", "x-forwarded-proto": "https" };
    expect(isCrossOriginRequest(req(url, { method: "POST", headers }))).toBe(false);
  });

  test("rejects another site, another port on the same host, and opaque origins", () => {
    for (const origin of ["http://evil.example", "http://127.0.0.1:5173", "null", "file://"]) {
      const headers = { origin, host: "127.0.0.1:4318" };
      expect(isCrossOriginRequest(req(url, { method: "POST", headers })), origin).toBe(true);
      expect(isCrossOriginRequest(req(url, { headers })), `${origin} GET`).toBe(true);
    }
  });

  test("rejects cross-site and same-site unsafe requests that omit Origin", () => {
    for (const site of ["cross-site", "same-site"]) {
      expect(isCrossOriginRequest(req(url, { method: "POST", headers: { "sec-fetch-site": site } }))).toBe(true);
    }
    expect(isCrossOriginRequest(req(url, { method: "POST", headers: { "sec-fetch-site": "same-origin" } }))).toBe(false);
    expect(isCrossOriginRequest(req(url, { headers: { "sec-fetch-site": "cross-site" } }))).toBe(false);
  });

  test("accepts explicitly allowed origins for Host-rewriting reverse proxies", () => {
    const allowed = parseAllowedOrigins(" https://MGS.example.com/ , not a url,http://x.test ");
    expect(allowed).toEqual(["https://mgs.example.com", "http://x.test"]);
    const headers = { origin: "https://mgs.example.com", host: "127.0.0.1:4318" };
    expect(isCrossOriginRequest(req(url, { method: "POST", headers }), allowed)).toBe(false);
    expect(isCrossOriginRequest(req(url, { method: "POST", headers }))).toBe(true);
  });
});

describe("Hub server cross-origin guard", () => {
  let tempRoot = "";
  let server: MangosteenServerHandle;
  const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-cross-origin-"));
    const projectRoot = path.join(tempRoot, "project");
    const hubDir = path.join(tempRoot, "hub");
    fs.mkdirSync(projectRoot);
    fs.mkdirSync(hubDir);
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    server = await startMangosteenServer({
      root: projectRoot,
      port: 0,
      writeDiscovery: false,
      allowedOrigins: ["https://proxy.example"],
      executor: new HubExecutor({ harnessProbe: async () => [], driverRegistry: new RunDriverRegistry([]) }),
    });
  }, 30_000);

  afterAll(() => {
    server?.stop();
    if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
    else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("blocks a cross-site text/plain POST that would skip the CORS preflight", async () => {
    const res = await fetch(`${server.url}/api/auth/logout`, {
      method: "POST",
      headers: { origin: "http://evil.example", "content-type": "text/plain" },
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("forbidden");
  });

  test("blocks a same-host dev preview on another port", async () => {
    const res = await fetch(`${server.url}/api/hub/state`, { headers: { origin: "http://127.0.0.1:5173" } });
    expect(res.status).toBe(403);
  });

  test("keeps same-origin browsers, configured proxies and CLI clients working", async () => {
    const own = new URL(server.url).origin;
    const sameOrigin = await fetch(`${server.url}/api/auth/logout`, { method: "POST", headers: { origin: own } });
    expect(sameOrigin.status).toBe(200);
    const proxied = await fetch(`${server.url}/api/auth/logout`, { method: "POST", headers: { origin: "https://proxy.example" } });
    expect(proxied.status).toBe(200);
    const cli = await fetch(`${server.url}/api/health`);
    expect(cli.status).toBe(200);
  });

  test("refuses WebSocket handshakes from other origins before upgrading", async () => {
    const res = await fetch(`${server.url}/ws`, { headers: { origin: "http://evil.example" } });
    expect(res.status).toBe(403);

    const wsUrl = `${server.url.replace(/^http/, "ws")}/ws`;
    const opened = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { origin: new URL(server.url).origin } } as unknown as string[]);
      ws.onopen = () => {
        ws.close();
        resolve(true);
      };
      ws.onerror = () => resolve(false);
    });
    expect(opened).toBe(true);
  });
});
