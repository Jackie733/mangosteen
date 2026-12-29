import { computeRelayMailboxId } from "../../core/mobile_auth.ts";
import type { MobileChannelManager } from "./mobile_channel.ts";

export type MobileRelayClientStatus = "disabled" | "connecting" | "connected" | "reconnecting" | "error";

export interface MobileRelayClientOptions {
  relayUrl: string;
  relayToken?: string | null;
  runtimeId: string;
  runtimePublicKeyB64: string;
  channelManager: MobileChannelManager;
  baseReconnectMs?: number;
  maxReconnectMs?: number;
  onStatusChange?: (status: MobileRelayClientStatus, detail?: string) => void;
}

/**
 * Outbound blind-relay transport client maintained by each Mangosteen Runtime.
 * Connects to `services/relay` with an opaque `mailboxId`, multiplexes incoming iOS
 * sessions over the single outbound WSS connection, and feeds every opaque Noise frame
 * directly into `MobileChannelManager` (identical to LAN `/ws/mobile`).
 */
export class MobileRelayClient {
  private readonly opts: MobileRelayClientOptions;
  private readonly mailboxId: string;
  private readonly virtualToLocal = new Map<string, string>();
  private ws: WebSocket | null = null;
  private status: MobileRelayClientStatus = "connecting";
  private lastError: string | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private attempt = 0;

  constructor(opts: MobileRelayClientOptions) {
    this.opts = opts;
    this.mailboxId = computeRelayMailboxId(opts.runtimeId, opts.runtimePublicKeyB64);
  }

  getMailboxId(): string {
    return this.mailboxId;
  }

  getStatus(): { status: MobileRelayClientStatus; mailboxId: string; relayUrl: string; error: string | null } {
    return {
      status: this.status,
      mailboxId: this.mailboxId,
      relayUrl: this.opts.relayUrl,
      error: this.lastError,
    };
  }

  start(): void {
    if (this.stopped) return;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.closeAllVirtualSessions();
    if (this.ws) {
      try {
        this.ws.close(1000, "runtime stopping");
      } catch {
        // Ignore.
      }
      this.ws = null;
    }
    this.setStatus("disabled");
  }

  private setStatus(next: MobileRelayClientStatus, detail?: string): void {
    this.status = next;
    this.lastError = detail ?? null;
    this.opts.onStatusChange?.(next, detail);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private closeAllVirtualSessions(): void {
    for (const localId of this.virtualToLocal.values()) {
      this.opts.channelManager.closeSession(localId);
    }
    this.virtualToLocal.clear();
  }

  private buildWsUrl(): string {
    const raw = this.opts.relayUrl.trim().replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    const url = new URL(raw);
    if (!url.pathname.endsWith("/runtime")) {
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/runtime`;
    }
    url.searchParams.set("mailbox", this.mailboxId);
    if (this.opts.relayToken) {
      url.searchParams.set("token", this.opts.relayToken);
    }
    return url.toString();
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearTimers();
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting", this.lastError ?? undefined);

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.buildWsUrl());
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : String(err));
      return;
    }
    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.ws !== socket || this.stopped) return;
      this.attempt = 0;
      this.setStatus("connected");
      this.heartbeatTimer = setInterval(() => {
        if (this.ws === socket && socket.readyState === WebSocket.OPEN) {
          try {
            socket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          } catch {
            // Will trigger close/reconnect.
          }
        }
      }, 25_000);
      this.heartbeatTimer.unref?.();
    });

    socket.addEventListener("message", (ev) => {
      if (this.ws !== socket || this.stopped) return;
      const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }

      if (frame.type === "session_open" && typeof frame.sessionId === "string") {
        const remoteSid = frame.sessionId;
        const localId = this.opts.channelManager.openSession({
          sendBinary: (data) => {
            if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
            socket.send(
              JSON.stringify({
                type: "opaque_frame",
                sessionId: remoteSid,
                dataB64: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"),
              }),
            );
          },
          close: (code, reason) => {
            this.virtualToLocal.delete(remoteSid);
            if (this.ws === socket && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: "session_close", sessionId: remoteSid, code, reason }));
            }
          },
        });
        this.virtualToLocal.set(remoteSid, localId);
        return;
      }

      if (frame.type === "opaque_frame" && typeof frame.sessionId === "string" && typeof frame.dataB64 === "string") {
        const localId = this.virtualToLocal.get(frame.sessionId);
        if (!localId) return;
        const bin = Buffer.from(frame.dataB64, "base64");
        void this.opts.channelManager.handleBinaryMessage(localId, bin);
        return;
      }

      if (frame.type === "session_close" && typeof frame.sessionId === "string") {
        const localId = this.virtualToLocal.get(frame.sessionId);
        if (localId) {
          this.virtualToLocal.delete(frame.sessionId);
          this.opts.channelManager.closeSession(localId);
        }
      }
    });

    socket.addEventListener("close", (ev) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearTimers();
      this.closeAllVirtualSessions();
      if (!this.stopped) {
        this.scheduleReconnect(ev.reason || `closed (${ev.code})`);
      }
    });

    socket.addEventListener("error", () => {
      // `close` event handles reconnect cleanly.
    });
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
    const base = this.opts.baseReconnectMs ?? 1_000;
    const max = this.opts.maxReconnectMs ?? 30_000;
    const delay = Math.min(max, base * 2 ** Math.min(this.attempt, 5));
    this.attempt += 1;
    this.setStatus("reconnecting", reason);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
