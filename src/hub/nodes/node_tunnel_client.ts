import * as os from "node:os";
import { RUNTIME_PROTOCOL_VERSION } from "../../core/runtime_lease.ts";
import {
  type HubToNodeFrame,
  type NodeRuntimeSnapshot,
  type NodeToHubFrame,
} from "./types.ts";

const CHUNK_SIZE_BYTES = 64 * 1024;
const MAX_TUNNEL_BODY_BYTES = 64 * 1024 * 1024;
const DEFAULT_BASE_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;

export type NodeClientStatus = "connecting" | "connected" | "reconnecting" | "auth_failed" | "stopped";

export interface NodeTerminalStreamHandle {
  write(text: string): void;
  writeBinary?(bytes: Uint8Array): void;
  close(): void;
}

export interface NodeTunnelClientOptions {
  hubUrl: string;
  nodeId: string;
  token: string;
  version: string;
  commit?: string;
  runtimeId?: string;
  protocolVersion?: number;
  capabilities?: string[];
  baseReconnectMs?: number;
  maxReconnectMs?: number;
  getSnapshot: () => NodeRuntimeSnapshot;
  handleHttp: (req: Request, url: URL, ctx: { isLocal: boolean }) => Promise<Response>;
  handlePreviewHttp?: (port: number, req: Request, path: string, taskId?: string) => Promise<Response>;
  openTerminal?: (
    termId: string,
    cursor: number | undefined,
    callbacks: { onMessage: (text: string) => void; onClose: (code?: number, reason?: string) => void },
  ) => NodeTerminalStreamHandle | null;
  openPreviewWs?: (
    port: number,
    path: string,
    protocols: string[] | undefined,
    callbacks: {
      onOpen?: (protocol?: string) => void;
      onMessage: (text: string) => void;
      onBinary: (bytes: Uint8Array) => void;
      onClose: (code?: number, reason?: string) => void;
    },
    taskId?: string,
  ) => NodeTerminalStreamHandle | null;
  onStatusChange?: (status: NodeClientStatus, detail?: string) => void;
}

interface IncomingHttpRequest {
  reqId: string;
  previewPort?: number;
  previewTaskId?: string;
  isLocal: boolean;
  method: string;
  path: string;
  headers: Array<[string, string]>;
  chunks: Uint8Array[];
  totalBytes: number;
  aborted: boolean;
}

function hubWsUrl(hubUrl: string): string {
  const parsed = new URL(hubUrl);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  parsed.pathname = "/ws/node";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export class NodeTunnelClient {
  private readonly options: NodeTunnelClientOptions;
  private readonly baseReconnectMs: number;
  private readonly maxReconnectMs: number;
  private ws: WebSocket | null = null;
  private status: NodeClientStatus = "connecting";
  private stopped = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private incomingHttp = new Map<string, IncomingHttpRequest>();
  private abortedRequests = new Set<string>();
  private activeStreams = new Map<string, { kind: "terminal" | "preview_ws"; handle: NodeTerminalStreamHandle }>();
  private connectedWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  constructor(options: NodeTunnelClientOptions) {
    this.options = options;
    this.baseReconnectMs = options.baseReconnectMs ?? DEFAULT_BASE_RECONNECT_MS;
    this.maxReconnectMs = options.maxReconnectMs ?? DEFAULT_MAX_RECONNECT_MS;
  }

  start(): void {
    if (this.stopped) return;
    this.connect();
  }

  getStatus(): NodeClientStatus {
    return this.status;
  }

  waitUntilConnected(timeoutMs = 10_000): Promise<void> {
    if (this.status === "connected") return Promise.resolve();
    if (this.stopped) return Promise.reject(new Error("Node client stopped"));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.connectedWaiters = this.connectedWaiters.filter((w) => w.resolve !== wrappedResolve);
        reject(new Error("Timed out waiting for node tunnel connection"));
      }, timeoutMs);
      const wrappedResolve = () => {
        clearTimeout(timer);
        resolve();
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.connectedWaiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  sendEvent(event: Record<string, unknown>): void {
    if (this.status !== "connected") return;
    this.sendFrame({ type: "event", event });
  }

  scheduleSnapshotPush(delayMs = 200): void {
    if (this.status !== "connected" || this.stopped) return;
    if (this.snapshotTimer) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      if (this.status !== "connected" || this.stopped) return;
      try {
        this.sendFrame({ type: "snapshot", snapshot: this.buildEnrichedSnapshot() });
      } catch {
        // Ignore transient snapshot errors.
      }
    }, delayMs);
  }

  closeStreamsByKind(kind: "terminal" | "preview_ws", code = 4003, reason = "stream closed"): void {
    for (const [streamId, entry] of Array.from(this.activeStreams.entries())) {
      if (entry.kind !== kind) continue;
      this.activeStreams.delete(streamId);
      try {
        entry.handle.close();
      } catch {
        // Ignore stream close errors.
      }
      this.sendFrame({ type: "stream_close", streamId, code, reason });
    }
  }

  stop(): void {
    this.stopped = true;
    this.setStatus("stopped");
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    this.closeActiveResources();
    try {
      this.ws?.close(1000, "node stopping");
    } catch {
      // Ignore.
    }
    this.ws = null;
    for (const waiter of this.connectedWaiters.splice(0)) {
      waiter.reject(new Error("Node client stopped"));
    }
  }

  private setStatus(next: NodeClientStatus, detail?: string): void {
    this.status = next;
    this.options.onStatusChange?.(next, detail);
  }

  private buildEnrichedSnapshot(): NodeRuntimeSnapshot {
    const raw = this.options.getSnapshot();
    const runtimeId = raw.runtimeId ?? this.options.runtimeId;
    const protocolVersion = raw.protocolVersion ?? this.options.protocolVersion;
    const capabilities = raw.capabilities ?? this.options.capabilities;
    if (
      runtimeId === raw.runtimeId &&
      protocolVersion === raw.protocolVersion &&
      capabilities === raw.capabilities
    ) {
      return raw;
    }
    return {
      ...raw,
      ...(runtimeId ? { runtimeId } : {}),
      ...(protocolVersion !== undefined ? { protocolVersion } : {}),
      ...(capabilities ? { capabilities } : {}),
    };
  }

  private connect(): void {
    if (this.stopped) return;
    const url = hubWsUrl(this.options.hubUrl);
    this.setStatus(this.reconnectAttempts === 0 ? "connecting" : "reconnecting");

    const ws = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${this.options.token}`,
        "X-Mangosteen-Node-Id": this.options.nodeId,
      },
    } as unknown as string[]);
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.ws !== ws || this.stopped) {
        try {
          ws.close();
        } catch {
          // Ignore.
        }
        return;
      }
      const snapshot = this.buildEnrichedSnapshot();
      const runtimeId = this.options.runtimeId ?? snapshot.runtimeId;
      const capabilities = this.options.capabilities ?? snapshot.capabilities;
      const protocolVersion = this.options.protocolVersion ?? snapshot.protocolVersion ?? RUNTIME_PROTOCOL_VERSION;
      this.sendFrame({
        type: "hello",
        protocolVersion,
        nodeId: this.options.nodeId,
        ...(runtimeId ? { runtimeId } : {}),
        ...(capabilities ? { capabilities } : {}),
        version: this.options.version,
        ...(this.options.commit ? { commit: this.options.commit } : {}),
        platform: process.platform,
        arch: process.arch,
        hostname: os.hostname(),
        snapshot,
      });
    });

    ws.addEventListener("message", (evt) => {
      if (this.ws !== ws || this.stopped) return;
      const raw = typeof evt.data === "string" ? evt.data : Buffer.from(evt.data as ArrayBuffer).toString("utf8");
      let frame: HubToNodeFrame;
      try {
        frame = JSON.parse(raw) as HubToNodeFrame;
      } catch {
        return;
      }
      void this.handleFrame(frame);
    });

    ws.addEventListener("close", (evt) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.closeActiveResources();
      if (this.stopped) return;

      const closeCode = evt.code;
      const reason = evt.reason || "";
      if (closeCode === 4026) {
        this.setStatus("auth_failed", `协议版本不兼容: ${reason}`);
        this.scheduleReconnect(true);
        return;
      }
      if (closeCode === 1008 || closeCode === 4003) {
        this.setStatus("auth_failed", reason || "节点认证失败");
        this.scheduleReconnect(true);
        return;
      }
      this.scheduleReconnect(false);
    });

    ws.addEventListener("error", () => {
      // Close handler manages backoff & status transitions.
    });
  }

  private scheduleReconnect(slow: boolean): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const base = slow ? Math.max(this.baseReconnectMs * 5, 5_000) : this.baseReconnectMs;
    const exp = Math.min(this.maxReconnectMs, base * 2 ** Math.min(this.reconnectAttempts - 1, 5));
    const jitter = Math.floor(Math.random() * Math.min(500, exp * 0.2));
    this.setStatus("reconnecting", `将在 ${Math.round((exp + jitter) / 1000)}s 后重连`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, exp + jitter);
  }

  private closeActiveResources(): void {
    this.incomingHttp.clear();
    this.abortedRequests.clear();
    for (const entry of this.activeStreams.values()) {
      try {
        entry.handle.close();
      } catch {
        // Ignore.
      }
    }
    this.activeStreams.clear();
  }

  private sendFrame(frame: NodeToHubFrame): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(frame));
    } catch {
      // Close listener will handle reconnect.
    }
  }

  private async handleFrame(frame: HubToNodeFrame): Promise<void> {
    switch (frame.type) {
      case "hello_ack": {
        this.reconnectAttempts = 0;
        this.setStatus("connected", `已连接到 ${this.options.hubUrl} (${frame.nodeName})`);
        for (const waiter of this.connectedWaiters.splice(0)) {
          waiter.resolve();
        }
        break;
      }

      case "ping": {
        this.sendFrame({ type: "pong", at: Date.now() });
        break;
      }

      case "http_req": {
        const isLocal = frame.isLocal === true;
        if (!frame.hasBody) {
          void this.executeHttp(frame.reqId, frame.method, frame.path, frame.headers, null, isLocal);
        } else {
          this.incomingHttp.set(frame.reqId, {
            reqId: frame.reqId,
            isLocal,
            method: frame.method,
            path: frame.path,
            headers: frame.headers,
            chunks: [],
            totalBytes: 0,
            aborted: false,
          });
        }
        break;
      }

      case "preview_http_req": {
        if (!frame.hasBody) {
          void this.executeHttp(frame.reqId, frame.method, frame.path, frame.headers, null, false, frame.port, frame.taskId);
        } else {
          this.incomingHttp.set(frame.reqId, {
            reqId: frame.reqId,
            previewPort: frame.port,
            previewTaskId: frame.taskId,
            isLocal: false,
            method: frame.method,
            path: frame.path,
            headers: frame.headers,
            chunks: [],
            totalBytes: 0,
            aborted: false,
          });
        }
        break;
      }

      case "http_req_chunk": {
        const entry = this.incomingHttp.get(frame.reqId);
        if (!entry || entry.aborted) return;
        const buf = new Uint8Array(Buffer.from(frame.dataBase64, "base64"));
        entry.totalBytes += buf.byteLength;
        if (entry.totalBytes > MAX_TUNNEL_BODY_BYTES) {
          entry.aborted = true;
          this.incomingHttp.delete(frame.reqId);
          this.sendFrame({
            type: "http_res_head",
            reqId: frame.reqId,
            status: 413,
            headers: [["content-type", "application/json; charset=utf-8"]],
          });
          this.sendFrame({
            type: "http_res_chunk",
            reqId: frame.reqId,
            dataBase64: Buffer.from(
              JSON.stringify({ error: { code: "payload_too_large", message: "请求体超过隧道大小上限" } }),
              "utf8",
            ).toString("base64"),
          });
          this.sendFrame({ type: "http_res_end", reqId: frame.reqId });
          return;
        }
        entry.chunks.push(buf);
        break;
      }

      case "http_req_end": {
        const entry = this.incomingHttp.get(frame.reqId);
        if (!entry) return;
        this.incomingHttp.delete(frame.reqId);
        if (entry.aborted) return;
        const body = Buffer.concat(entry.chunks);
        void this.executeHttp(entry.reqId, entry.method, entry.path, entry.headers, body, entry.isLocal, entry.previewPort, entry.previewTaskId);
        break;
      }

      case "http_req_abort": {
        this.incomingHttp.delete(frame.reqId);
        this.abortedRequests.add(frame.reqId);
        break;
      }

      case "stream_open": {
        if (frame.kind === "preview_ws") {
          if (!this.options.openPreviewWs) {
            this.sendFrame({ type: "stream_close", streamId: frame.streamId, code: 1008, reason: "preview ws unsupported" });
            return;
          }
          let openedSent = false;
          const notifyOpened = (protocol?: string) => {
            if (openedSent) return;
            openedSent = true;
            this.sendFrame({
              type: "stream_opened",
              streamId: frame.streamId,
              ...(protocol ? { protocol } : {}),
            });
          };
          const handle = this.options.openPreviewWs(
            frame.port,
            frame.path,
            frame.protocols,
            {
              onOpen: notifyOpened,
              onMessage: (text) => {
                notifyOpened();
                this.sendFrame({ type: "stream_data", streamId: frame.streamId, text });
              },
              onBinary: (bytes) => {
                notifyOpened();
                this.sendFrame({
                  type: "stream_data",
                  streamId: frame.streamId,
                  dataBase64: Buffer.from(bytes).toString("base64"),
                });
              },
              onClose: (code, reason) => {
                this.activeStreams.delete(frame.streamId);
                this.sendFrame({ type: "stream_close", streamId: frame.streamId, code, reason });
              },
            },
            frame.taskId,
          );
          if (!handle) {
            this.sendFrame({ type: "stream_close", streamId: frame.streamId, code: 1008, reason: "preview not active" });
            return;
          }
          this.activeStreams.set(frame.streamId, { kind: "preview_ws", handle });
          break;
        }
        if (frame.kind !== "terminal" || !this.options.openTerminal) {
          this.sendFrame({ type: "stream_close", streamId: frame.streamId, code: 1008, reason: "unsupported stream" });
          return;
        }
        let closedSynchronously = false;
        const handle = this.options.openTerminal(frame.termId, frame.cursor, {
          onMessage: (text) => {
            this.sendFrame({ type: "stream_data", streamId: frame.streamId, text });
          },
          onClose: (code, reason) => {
            closedSynchronously = true;
            this.activeStreams.delete(frame.streamId);
            this.sendFrame({ type: "stream_close", streamId: frame.streamId, code, reason });
          },
        });
        if (closedSynchronously) return;
        if (!handle) {
          this.sendFrame({ type: "stream_close", streamId: frame.streamId, code: 1008, reason: "terminal not found" });
          return;
        }
        this.activeStreams.set(frame.streamId, { kind: "terminal", handle });
        this.sendFrame({ type: "stream_opened", streamId: frame.streamId });
        break;
      }

      case "stream_data": {
        const entry = this.activeStreams.get(frame.streamId);
        if (!entry) return;
        const { handle } = entry;
        if (typeof frame.dataBase64 === "string" && handle.writeBinary) {
          handle.writeBinary(new Uint8Array(Buffer.from(frame.dataBase64, "base64")));
          break;
        }
        if (typeof frame.text === "string") {
          handle.write(frame.text);
          break;
        }
        if (typeof frame.dataBase64 === "string") {
          handle.write(Buffer.from(frame.dataBase64, "base64").toString("utf8"));
        }
        break;
      }

      case "stream_close": {
        const entry = this.activeStreams.get(frame.streamId);
        if (!entry) return;
        this.activeStreams.delete(frame.streamId);
        entry.handle.close();
        break;
      }
    }
  }

  private async executeHttp(
    reqId: string,
    method: string,
    reqPath: string,
    headers: Array<[string, string]>,
    body: Buffer | null,
    isLocal: boolean,
    previewPort?: number,
    previewTaskId?: string,
  ): Promise<void> {
    if (this.abortedRequests.delete(reqId)) return;
    try {
      const normalizedPath = reqPath.startsWith("/") ? reqPath : `/${reqPath}`;
      const url = new URL(normalizedPath, "http://node.internal");
      const reqHeaders = new Headers();
      for (const [k, v] of headers) {
        try {
          reqHeaders.append(k, v);
        } catch {
          // Ignore invalid header.
        }
      }
      const req = new Request(url.toString(), {
        method,
        headers: reqHeaders,
        ...(body && method !== "GET" && method !== "HEAD" ? { body: new Uint8Array(body) } : {}),
      });
      const res = previewPort !== undefined
        ? this.options.handlePreviewHttp
          ? await this.options.handlePreviewHttp(previewPort, req, normalizedPath, previewTaskId)
          : new Response("Preview proxy unsupported", { status: 501 })
        : await this.options.handleHttp(req, url, { isLocal });
      if (this.abortedRequests.delete(reqId)) return;

      const resHeaders: Array<[string, string]> = [];
      res.headers.forEach((value, key) => {
        resHeaders.push([key, value]);
      });

      this.sendFrame({
        type: "http_res_head",
        reqId,
        status: res.status,
        headers: resHeaders,
      });

      if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          if (this.abortedRequests.delete(reqId)) {
            await reader.cancel().catch(() => {});
            return;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          for (let offset = 0; offset < value.byteLength; offset += CHUNK_SIZE_BYTES) {
            const slice = value.subarray(offset, offset + CHUNK_SIZE_BYTES);
            this.sendFrame({
              type: "http_res_chunk",
              reqId,
              dataBase64: Buffer.from(slice).toString("base64"),
            });
          }
        }
      }
      this.sendFrame({ type: "http_res_end", reqId });
    } catch (err) {
      this.sendFrame({
        type: "http_res_end",
        reqId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
