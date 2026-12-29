import { randomUUID } from "node:crypto";
import type { ServerWebSocket } from "bun";

/**
 * Stateless, zero-knowledge Blind E2EE WebSocket Relay for Mangosteen Mobile.
 *
 * Security model:
 * - Never holds Noise keys, never inspects or decrypts business traffic, never persists messages.
 * - Runtimes register via `GET /v1/runtime?mailbox=<32-hex>[&token=<RELAY_TOKEN>]`.
 * - Mobile clients dial via `GET /v1/client?mailbox=<32-hex>[&token=<RELAY_TOKEN>]`.
 * - Relay simply bridges binary Noise frames between the client WS and a multiplexed
 *   `sessionId` over the Runtime's outbound WS connection.
 */

const MAILBOX_RE = /^[a-f0-9]{16,64}$/;
const MAX_FRAME_BYTES = 128 * 1024;
const MAX_SESSIONS_PER_MAILBOX = 16;

type RelayWsData =
  | { kind: "runtime"; mailboxId: string }
  | { kind: "client"; mailboxId: string; sessionId: string };

export interface StartBlindRelayOptions {
  port?: number;
  hostname?: string;
  /** Optional shared secret restricting relay usage to your own devices/runtimes. */
  relayToken?: string | null;
}

export interface BlindRelayHandle {
  port: number;
  url: string;
  wsBaseUrl: string;
  stats(): { onlineMailboxes: number; activeClientSessions: number };
  stop(): void;
}

export function startBlindRelayServer(options: StartBlindRelayOptions = {}): BlindRelayHandle {
  const hostname = options.hostname ?? process.env.RELAY_HOST ?? "0.0.0.0";
  const port = options.port ?? Number(process.env.RELAY_PORT ?? "8787");
  const expectedToken =
    options.relayToken !== undefined
      ? options.relayToken?.trim() || null
      : process.env.RELAY_TOKEN?.trim() || null;

  const runtimeByMailbox = new Map<string, ServerWebSocket<RelayWsData>>();
  const clientsByMailbox = new Map<string, Map<string, ServerWebSocket<RelayWsData>>>();

  const removeClient = (mailboxId: string, sessionId: string, notifyRuntime: boolean, code?: number, reason?: string) => {
    const map = clientsByMailbox.get(mailboxId);
    if (!map) return;
    const existed = map.delete(sessionId);
    if (map.size === 0) clientsByMailbox.delete(mailboxId);
    if (existed && notifyRuntime) {
      const rt = runtimeByMailbox.get(mailboxId);
      if (rt) {
        try {
          rt.send(JSON.stringify({ type: "session_close", sessionId, code, reason }));
        } catch {
          // Ignore broken runtime socket.
        }
      }
    }
  };

  const server = Bun.serve<RelayWsData>({
    hostname,
    port,
    idleTimeout: 120,
    fetch(req, bunServer) {
      const url = new URL(req.url);
      if (url.pathname === "/health" || url.pathname === "/v1/health") {
        let activeClientSessions = 0;
        for (const map of clientsByMailbox.values()) activeClientSessions += map.size;
        return new Response(
          JSON.stringify({
            ok: true,
            service: "mangosteen-blind-relay",
            onlineMailboxes: runtimeByMailbox.size,
            activeClientSessions,
          }),
          { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } },
        );
      }

      if (url.pathname === "/v1/runtime" || url.pathname === "/v1/client") {
        if (expectedToken) {
          const authHeader = req.headers.get("authorization") ?? "";
          const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
          const queryToken = url.searchParams.get("token")?.trim() ?? "";
          if (bearer !== expectedToken && queryToken !== expectedToken) {
            return new Response("Unauthorized", { status: 401 });
          }
        }

        const mailboxId = url.searchParams.get("mailbox")?.trim().toLowerCase() ?? "";
        if (!MAILBOX_RE.test(mailboxId)) {
          return new Response("Invalid mailbox ID", { status: 400 });
        }

        if (url.pathname === "/v1/runtime") {
          const ok = bunServer.upgrade(req, { data: { kind: "runtime", mailboxId } });
          return ok ? undefined : new Response("Upgrade failed", { status: 400 });
        }

        // Client connect requires target Runtime to be online on this relay.
        if (!runtimeByMailbox.has(mailboxId)) {
          return new Response(
            JSON.stringify({ error: { code: "runtime_offline", message: "目标设备当前未连接到中继" } }),
            { status: 503, headers: { "Content-Type": "application/json; charset=utf-8" } },
          );
        }
        const existingClients = clientsByMailbox.get(mailboxId);
        if (existingClients && existingClients.size >= MAX_SESSIONS_PER_MAILBOX) {
          return new Response("Too many sessions for mailbox", { status: 429 });
        }

        const sessionId = `rs-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const ok = bunServer.upgrade(req, { data: { kind: "client", mailboxId, sessionId } });
        return ok ? undefined : new Response("Upgrade failed", { status: 400 });
      }

      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      maxPayloadLength: MAX_FRAME_BYTES,
      open(ws) {
        if (ws.data.kind === "runtime") {
          const prev = runtimeByMailbox.get(ws.data.mailboxId);
          runtimeByMailbox.set(ws.data.mailboxId, ws);
          if (prev && prev !== ws) {
            try {
              prev.close(4000, "replaced by newer runtime connection");
            } catch {
              // Ignore.
            }
          }
          return;
        }

        const rt = runtimeByMailbox.get(ws.data.mailboxId);
        if (!rt) {
          ws.close(1013, "runtime offline");
          return;
        }
        let map = clientsByMailbox.get(ws.data.mailboxId);
        if (!map) {
          map = new Map();
          clientsByMailbox.set(ws.data.mailboxId, map);
        }
        map.set(ws.data.sessionId, ws);
        try {
          rt.send(JSON.stringify({ type: "session_open", sessionId: ws.data.sessionId }));
        } catch {
          removeClient(ws.data.mailboxId, ws.data.sessionId, false);
          ws.close(1011, "runtime send failed");
        }
      },
      message(ws, message) {
        if (ws.data.kind === "client") {
          const rt = runtimeByMailbox.get(ws.data.mailboxId);
          if (!rt) {
            ws.close(1013, "runtime offline");
            return;
          }
          const bin = typeof message === "string" ? Buffer.from(message, "utf8") : Buffer.from(message);
          try {
            rt.send(
              JSON.stringify({
                type: "opaque_frame",
                sessionId: ws.data.sessionId,
                dataB64: bin.toString("base64"),
              }),
            );
          } catch {
            ws.close(1011, "runtime forward failed");
          }
          return;
        }

        // Runtime -> Relay -> Client
        const raw = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        if (parsed.type === "ping") {
          try {
            ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
          } catch {
            // Ignore.
          }
          return;
        }
        const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId : "";
        if (!sessionId) return;
        const clientWs = clientsByMailbox.get(ws.data.mailboxId)?.get(sessionId);
        if (!clientWs) return;

        if (parsed.type === "opaque_frame" && typeof parsed.dataB64 === "string") {
          try {
            clientWs.send(Buffer.from(parsed.dataB64, "base64"));
          } catch {
            removeClient(ws.data.mailboxId, sessionId, true, 1011, "client send failed");
          }
          return;
        }
        if (parsed.type === "session_close") {
          removeClient(ws.data.mailboxId, sessionId, false);
          try {
            const closeCode = typeof parsed.code === "number" ? parsed.code : 1000;
            const closeReason = typeof parsed.reason === "string" ? parsed.reason : "";
            clientWs.close(closeCode, closeReason);
          } catch {
            // Ignore.
          }
        }
      },
      close(ws, code, reason) {
        if (ws.data.kind === "client") {
          removeClient(ws.data.mailboxId, ws.data.sessionId, true, code, reason);
          return;
        }
        if (runtimeByMailbox.get(ws.data.mailboxId) === ws) {
          runtimeByMailbox.delete(ws.data.mailboxId);
          const clients = clientsByMailbox.get(ws.data.mailboxId);
          if (clients) {
            clientsByMailbox.delete(ws.data.mailboxId);
            for (const c of clients.values()) {
              try {
                c.close(1013, "runtime disconnected");
              } catch {
                // Ignore.
              }
            }
          }
        }
      },
    },
  });

  const boundPort = server.port ?? port;
  const displayHost = hostname === "0.0.0.0" ? "127.0.0.1" : hostname;
  return {
    port: boundPort,
    url: `http://${displayHost}:${boundPort}`,
    wsBaseUrl: `ws://${displayHost}:${boundPort}/v1`,
    stats() {
      let activeClientSessions = 0;
      for (const map of clientsByMailbox.values()) activeClientSessions += map.size;
      return { onlineMailboxes: runtimeByMailbox.size, activeClientSessions };
    },
    stop() {
      void server.stop(true);
    },
  };
}

if (import.meta.main) {
  const handle = startBlindRelayServer();
  process.stdout.write(`[mangosteen-blind-relay] listening on ${handle.url} (ws base: ${handle.wsBaseUrl})\n`);
}
