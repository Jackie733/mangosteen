import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { listenRemote, watchRemoteAccess } from "../../src/server/remote_access.ts";
import {
  disableRemote, readRemoteConfig, remoteConfigPath, revokeRemoteSessions, setRemotePassword,
} from "../../src/server/remote_config.ts";

let dir: string;
let port: number;
let base: string;
let origin: string;
let password: string;
let listener: { stop(): void } | undefined;
const host = "127.0.0.1";

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-remote-"));
  const probe = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
  port = probe.port!;
  await probe.stop(true);
  base = `http://${host}:${port}`;
  origin = `https://${host}:${port}`;
  password = setRemotePassword(dir, { bind: host, peer: host, origin, port, projects: ["project-a"], roots: [dir] });
});

afterEach(() => {
  listener?.stop();
  listener = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

function call(route: string, token = "", body?: unknown, extra: Record<string, string> = {}) {
  return fetch(base + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin, "x-forwarded-proto": "https", "content-type": "application/json", cookie: token, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function login() {
  const res = await call("/api/auth/login", "", { password });
  expect(res.status).toBe(200);
  const value = res.headers.get("set-cookie")!;
  expect(value).toContain("__Host-mgs_remote=");
  expect(value).toContain("HttpOnly; Secure; SameSite=Lax");
  return value.split(";")[0]!;
}

test("only private addresses, explicit projects and a canonical HTTPS origin are accepted", () => {
  const cfg = readRemoteConfig(dir)!;
  expect(fs.statSync(remoteConfigPath(dir)).mode & 0o777).toBe(0o600);
  expect(JSON.stringify(cfg)).not.toContain(password);
  for (const change of [
    { bind: "0.0.0.0" }, { peer: "0.0.0.0" }, { origin: "http://mgs.example.com" },
    { projects: ["*"] }, { projects: [] }, { mode: "write" }, { port: 0 }, { passwordHash: "" },
  ]) {
    fs.writeFileSync(remoteConfigPath(dir), JSON.stringify({ ...cfg, ...change }));
    expect(() => readRemoteConfig(dir)).toThrow();
  }
  disableRemote(dir);
  expect(readRemoteConfig(dir)).toBeNull();
});

test("loopback cannot skip remote login; strict host, origin, protocol and session checks", async () => {
  let now = 0;
  listener = listenRemote(readRemoteConfig(dir)!, () => now);
  const status = "/api/auth/status";
  expect(await (await call(status)).json()).toMatchObject({ required: true, authenticated: false });
  const invalid: Record<string, string>[] = [{ origin: "null" }, { origin: "https://another.test" }, { host: "localhost" },
    { authorization: "Bearer " + password }, { "x-forwarded-proto": "http" }];
  for (const extra of invalid) {
    expect((await call("/api/auth/login", "", { password }, extra)).status).toBe(403);
  }
  expect((await fetch(base + "/api/auth/login", { method: "POST", headers: { "x-forwarded-proto": "https" } })).status).toBe(403);
  expect((await call("/api/tasks", "mgs_session=old")).status).toBe(401);
  const token = await login();
  expect(await (await call(status, token)).json()).toMatchObject({ authenticated: true });
  expect((await call("/api/hub/restart", token, {})).status).toBe(403);
  await call("/api/auth/logout", token, {});
  expect(await (await call(status, token)).json()).toMatchObject({ authenticated: false });
  const fresh = await login();
  now += 30 * 60_000;
  expect(await (await call(status, fresh)).json()).toMatchObject({ authenticated: false });
  for (let i = 0; i < 5; i++) expect((await call("/api/auth/login", "", { password: "123456" })).status).toBe(401);
  expect((await call("/api/auth/login", "", { password })).status).toBe(429);
});

test("only authenticated foreground activity renews idle time, never past eight hours", async () => {
  const minute = 60_000;
  let now = 0;
  listener = listenRemote(readRemoteConfig(dir)!, () => now);
  const token = await login();
  const activity = "/api/auth/activity";
  const touch = (cookie: string, extra: Record<string, string> = {}, url = activity) => fetch(base + url, {
    method: "POST", headers: { cookie, origin, "x-forwarded-proto": "https", ...extra },
  });
  now = 29 * minute;
  expect((await touch("")).status).toBe(401);
  expect((await touch(token, { origin: "https://another.test" })).status).toBe(403);
  expect((await touch(token, {}, activity + "?project=other")).status).toBe(403);
  expect((await call(activity, token, { timestamp: now })).status).toBe(400);
  expect((await call(activity, token)).status).toBe(403);
  expect(await (await call("/api/auth/status", token)).json()).toMatchObject({ expiresInMs: minute });
  now = 30 * minute;
  expect((await touch(token)).status).toBe(401);

  const active = await login();
  const start = now;
  for (let elapsed = 20; elapsed < 480; elapsed += 20) {
    now = start + elapsed * minute;
    const res = await touch(active);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ expiresInMs: Math.min(30, 480 - elapsed) * minute });
  }
  now = start + 480 * minute;
  expect((await touch(active)).status).toBe(401);
  expect(await (await call("/api/auth/status", active)).json()).toMatchObject({ authenticated: false });
});

test("peer check ignores spoofed forwarding headers", async () => {
  listener = listenRemote({ ...readRemoteConfig(dir)!, peer: "10.66.0.1" });
  expect((await call("/api/auth/status", "", undefined, { "x-forwarded-for": "10.66.0.1" })).status).toBe(403);
});

test("revocation closes active sockets; rotation invalidates credentials and disable closes the port", async () => {
  listener = watchRemoteAccess(dir, 4318);
  const token = await login();
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", {
    headers: { cookie: token, origin, "x-forwarded-proto": "https" },
  } as unknown as string[]);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("Handshake failed"));
  });
  const closed = new Promise<void>(resolve => { ws.onclose = () => resolve(); });
  revokeRemoteSessions(dir);
  await closed;
  expect(await (await call("/api/auth/status", token)).json()).toMatchObject({ authenticated: false });
  const previous = password;
  password = setRemotePassword(dir);
  await Bun.sleep(1200);
  expect((await call("/api/auth/login", "", { password: previous })).status).toBe(401);
  await login();
  disableRemote(dir);
  await Bun.sleep(1200);
  await expect(call("/api/auth/status")).rejects.toThrow();
}, 9000);

test("busy port and malformed configuration fail closed without taking over the primary service", async () => {
  const primary = Bun.serve({ hostname: host, port, fetch: () => new Response("local") });
  try {
    listener = watchRemoteAccess(dir, 4318);
    expect(await (await call("/api/auth/status")).text()).toBe("local");
    await primary.stop(true);
    await Bun.sleep(1200);
    await login();
    fs.writeFileSync(remoteConfigPath(dir), "{");
    await Bun.sleep(1200);
    await expect(call("/api/auth/status")).rejects.toThrow();
  } finally {
    await primary.stop(true);
  }
});
