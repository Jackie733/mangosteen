import { createHash, randomBytes } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { verifyScryptSecret } from "../core/scrypt.ts";
import { readRemoteSnapshot, remoteEvent, remoteProjects, type RemoteDependencies } from "./remote_reader.ts";
import { remoteRequest } from "./remote_actions.ts";
import { parseCookieValue } from "./auth.ts";
import { readRemoteConfig, type RemoteConfig } from "./remote_config.ts";

const COOKIE = "__Host-mgs_remote";
const IDLE = 30 * 60_000;
const LIFETIME = 8 * 60 * 60_000;
type Client = { key: string; deadline: number };
type Socket = ServerWebSocket<Client>;

function cookie(token: string) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${token ? LIFETIME / 1000 : 0}`;
}

function digest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function reply(status: number, body: unknown = {}, token?: string) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...(token !== undefined ? { "Set-Cookie": cookie(token) } : {}) },
  });
}

// A separate server, never the LAN router. Its sockets never join the desktop broadcast set.
export function listenRemote(config: RemoteConfig, now = Date.now, deps?: RemoteDependencies, dir?: string) {
  const sessions = new Map<string, { created: number; lastActivity: number }>();
  const sockets = new Set<Socket>();
  let failures = 0;
  let resetAt = 0;
  let stopped = false;

  function revoke(key: string) {
    sessions.delete(key);
    for (const ws of sockets) {
      if (ws.data.key === key) {
        sockets.delete(ws);
        ws.close(1008, "Session ended");
      }
    }
  }

  function remaining(key: string, at = now()) {
    const session = sessions.get(key);
    if (!session) return 0;
    const ms = Math.min(session.created + LIFETIME, session.lastActivity + IDLE) - at;
    if (ms > 0) return ms;
    revoke(key);
    return 0;
  }

  function valid(key: string) {
    return remaining(key) > 0;
  }

  function accept(ws: Socket) {
    if (!valid(ws.data.key) || now() >= ws.data.deadline || stopped) {
      sockets.delete(ws);
      ws.close(1008, "Reconnect");
      return false;
    }
    return true;
  }

  function checkProjects() {
    if (!deps) return true;
    try {
      remoteProjects(config);
      return true;
    } catch {
      for (const key of sessions.keys()) revoke(key);
      return false;
    }
  }

  const server = Bun.serve<Client>({
    development: false,
    hostname: config.bind,
    port: config.port,
    maxRequestBodySize: 4096,
    error: () => reply(503),
    async fetch(req, srv) {
      const url = new URL(req.url);
      const origin = req.headers.get("origin");
      const upgrade = req.headers.has("upgrade");
      if (stopped || srv.requestIP(req)?.address !== config.peer ||
          req.headers.get("host") !== config.origin.slice("https://".length) ||
          req.headers.get("x-forwarded-proto") !== "https" ||
          ((origin !== null || req.method !== "GET" || upgrade) && origin !== config.origin) ||
          req.headers.has("authorization")) return reply(403);

      const key = digest(parseCookieValue(req.headers.get("cookie"), COOKIE) ?? "");
      if (!checkProjects()) return reply(403);
      if (upgrade) {
        if (req.method !== "GET" || url.pathname !== "/ws" || url.search) return reply(403);
        if (!valid(key)) return reply(401);
        if (sockets.size >= 32) return reply(429);
        const data = { key, deadline: now() + 300_000 - Math.floor(Math.random() * 15_000) };
        if (srv.upgrade(req, { data })) return;
        return reply(400);
      }
      if (req.method === "GET" && deps?.webAssets.hasRemoteAsset(url.pathname)) {
        // The gated login shell and its known build artifacts only, never SPA fallback for arbitrary URLs.
        return deps.webAssets.fetch(req, url);
      }
      if (req.method === "GET" && url.pathname === "/api/auth/status") {
        const expiresInMs = remaining(key);
        return reply(200, { required: true, authenticated: expiresInMs > 0, remote: true, mode: config.mode, expiresInMs });
      }
      if (req.method === "POST" && url.pathname === "/api/auth/login") {
        if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return reply(415);
        const body = await req.json().catch(() => null) as { password?: unknown } | null;
        if (stopped) return reply(503);
        // One user behind one gateway. Never key the throttle by client-supplied IP headers.
        if (now() >= resetAt) {
          resetAt = now() + 60_000;
          failures = 0;
        }
        if (failures >= 5) return reply(429);
        if (typeof body?.password !== "string" || body.password.length !== 43 ||
            !verifyScryptSecret(body.password, config.passwordHash)) {
          failures++;
          return reply(401, { error: { message: "远程口令错误" } });
        }
        failures = 0;
        revoke(key);
        if (sessions.size >= 16) revoke(sessions.keys().next().value!);
        const token = randomBytes(32).toString("base64url");
        const created = now();
        sessions.set(digest(token), { created, lastActivity: created });
        return reply(200, { authenticated: true }, token);
      }
      if (req.method === "POST" && url.pathname === "/api/auth/logout") {
        revoke(key);
        return reply(200, { authenticated: false }, "");
      }
      if (!valid(key)) return reply(401);
      if (req.headers.has("x-mangosteen-project")) return reply(403);
      // Only explicit interaction renews idle time. Snapshot refetches, receipts and
      // socket reconnects can all occur without a person using the phone.
      if (req.method === "POST" && url.pathname === "/api/auth/activity" && !url.search) {
        if (await req.text() !== "") return reply(400);
        const at = now();
        if (!remaining(key, at)) return reply(401);
        sessions.get(key)!.lastActivity = at;
        return reply(200, { expiresInMs: remaining(key, at) });
      }
      if (!deps) return reply(403);
      if (dir && (req.method === "POST" || url.pathname.startsWith("/api/remote/requests/"))) {
        const result = await remoteRequest(req, url, config, deps, dir, key, () => !stopped && valid(key), now)
          .catch(error => reply(error?.code === "forbidden" ? 403 : 503));
        if (!valid(key)) return reply(401);
        return result;
      }
      if (req.method !== "GET") return reply(403);
      const snapshot = await readRemoteSnapshot(config, deps, url).catch(() => null);
      if (!valid(key)) return reply(401);
      if (!snapshot || stopped || !checkProjects()) return reply(403);
      return reply(200, snapshot);
    },
    websocket: {
      maxPayloadLength: 1024,
      idleTimeout: 90,
      open(ws) {
        if (accept(ws)) sockets.add(ws);
      },
      message(ws) { ws.close(1008, "Receive only"); },
      close(ws) { sockets.delete(ws); },
    },
  });

  return {
    notify(event: Record<string, unknown>) {
      if (!sockets.size || !deps) return;
      let payload;
      try {
        payload = remoteEvent(config, event);
      } catch {
        for (const key of sessions.keys()) revoke(key);
        return;
      }
      if (!payload) return;
      const message = JSON.stringify(payload);
      for (const ws of sockets) {
        if (!accept(ws)) continue;
        try {
          if (ws.send(message) < 1) ws.close(1013, "Resync");
        } catch {
          sockets.delete(ws);
        }
      }
    },
    sweep() {
      if (sessions.size && !checkProjects()) return;
      for (const key of sessions.keys()) valid(key);
      for (const ws of sockets) accept(ws);
    },
    stop() {
      stopped = true;
      sessions.clear();
      for (const ws of sockets) ws.close(1001, "Remote access stopped");
      sockets.clear();
      void server.stop(true);
    },
  };
}

// Close the previous generation before attempting a new bind. A missing tunnel must
// never change the primary listener, fall back to a wildcard, or take down the Hub.
export function watchRemoteAccess(dir: string, primaryPort: number, deps?: RemoteDependencies) {
  let current: ReturnType<typeof listenRemote> | undefined;
  let signature = "";
  let warned = false;
  function close() {
    current?.stop();
    current = undefined;
    signature = "";
  }
  function refresh() {
    try {
      const cfg = readRemoteConfig(dir);
      if (!cfg) {
        if (current) close();
        warned = false;
        return;
      }
      const next = JSON.stringify(cfg);
      if (signature !== next) {
        close();
        if (cfg.port === primaryPort) throw new Error("Conflicting port");
        current = listenRemote(cfg, Date.now, deps, dir);
        signature = next;
        console.info("[remote] 远程入口已启动", cfg.mode);
      }
      current?.sweep();
      warned = false;
    } catch {
      close();
      if (!warned) console.warn("[remote] 入口关闭，请检查 remote.json、隧道地址与端口，将自动重试");
      warned = true;
    }
  }
  refresh();
  const timer = setInterval(refresh, 1000);
  timer.unref();
  return {
    notify(event: Record<string, unknown>) { current?.notify(event); },
    stop() { clearInterval(timer); close(); },
  };
}
