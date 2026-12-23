import type { ServerWebSocket } from "bun";
import { isCrossOriginRequest } from "../../server/auth.ts";
import type { SandboxPreviewInfo } from "../preview.ts";
import type { NodeTunnelServer, TunnelStreamHandle } from "./node_tunnel_server.ts";

interface PreviewWsBridge {
  stream: TunnelStreamHandle;
  buffered: Array<{ kind: "text"; text: string } | { kind: "binary"; bytes: Uint8Array }>;
  closedEarly: { code: number; reason: string } | null;
  ws: ServerWebSocket<PreviewWsData> | null;
}

interface PreviewWsData {
  bridge: PreviewWsBridge;
}

interface RemotePreviewProxyEntry {
  key: string;
  nodeId: string;
  localProjectId: string;
  taskId: string;
  remotePort: number;
  localPort: number;
  server: ReturnType<typeof Bun.serve<PreviewWsData>>;
}

const WS_OPEN_HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * Normalizes a WebSocket close code so reserved wire codes (1005, 1006, 1015) or
 * out-of-range values never throw when passed to `ws.close(code, reason)`.
 */
export function normalizeWsCloseCode(code?: number): number {
  if (typeof code !== "number" || !Number.isInteger(code)) return 1000;
  if (code === 1000) return 1000;
  if (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) return code;
  if (code >= 3000 && code <= 4999) return code;
  return 1011;
}

function safeCloseSocket(ws: ServerWebSocket<PreviewWsData>, code?: number, reason?: string): void {
  const safeCode = normalizeWsCloseCode(code);
  const safeReason = typeof reason === "string" ? reason.slice(0, 120) : "";
  try {
    ws.close(safeCode, safeReason);
  } catch {
    try {
      ws.close(1000);
    } catch {
      // Ignore already-closed socket.
    }
  }
}

function resolveProxyHost(bindHost: string, requestHostHeader?: string | null): string {
  const raw = requestHostHeader?.trim();
  if (raw) {
    try {
      const parsed = new URL(`http://${raw}`);
      if (parsed.hostname) return parsed.hostname;
    } catch {
      // Ignore malformed Host header.
    }
  }
  if (!bindHost || bindHost === "0.0.0.0" || bindHost === "::") return "127.0.0.1";
  return bindHost;
}

export interface RemotePreviewProxyOptions {
  /** Returns true when a request on the preview proxy port is authorized (mirrors Hub LAN auth). */
  authenticateRequest?: (req: Request, remoteAddress: string | null) => boolean;
  /** Identifies Authorization headers carrying Hub credentials (stripped before forwarding to preview apps). */
  isHubAuthorizationHeader?: (authorizationHeader: string | null) => boolean;
}

/**
 * Allocates dynamic HTTP + WebSocket reverse-proxy ports on the Primary Hub for
 * remote execution node sandbox previews, preserving origin isolation from the Hub
 * and supporting SPA root-relative paths & dev-server HMR WebSockets natively.
 */
export class RemotePreviewProxyManager {
  private readonly entries = new Map<string, RemotePreviewProxyEntry>();

  constructor(
    private readonly nodeTunnel: NodeTunnelServer,
    private readonly bindHost: string,
    private readonly options: RemotePreviewProxyOptions = {},
  ) {}

  private makeKey(nodeId: string, localProjectId: string, taskId: string): string {
    return `${nodeId}::${localProjectId}::${taskId}`;
  }

  ensureProxy(input: {
    nodeId: string;
    localProjectId: string;
    taskId: string;
    remotePort: number;
    requestHostHeader?: string | null;
  }): { port: number; url: string } {
    const key = this.makeKey(input.nodeId, input.localProjectId, input.taskId);
    const existing = this.entries.get(key);
    const urlHost = resolveProxyHost(this.bindHost, input.requestHostHeader);
    if (existing && existing.remotePort === input.remotePort) {
      return { port: existing.localPort, url: `http://${urlHost}:${existing.localPort}` };
    }
    if (existing) {
      this.closeEntry(existing);
    }

    const { nodeId, taskId, remotePort } = input;
    const nodeTunnel = this.nodeTunnel;
    const authenticateRequest = this.options.authenticateRequest;
    const isHubAuthorizationHeader = this.options.isHubAuthorizationHeader;

    const server = Bun.serve<PreviewWsData>({
      hostname: this.bindHost,
      port: 0,
      idleTimeout: 120,
      fetch: async (req, bunServer) => {
        if (isCrossOriginRequest(req)) {
          return new Response("Forbidden: cross-origin request rejected", {
            status: 403,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
        }
        if (authenticateRequest) {
          const remoteAddress = bunServer.requestIP(req)?.address ?? null;
          if (!authenticateRequest(req, remoteAddress)) {
            return new Response("Unauthorized: please sign in to Mangosteen Hub first", {
              status: 401,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            });
          }
        }

        const url = new URL(req.url);
        const targetPath = `${url.pathname}${url.search}`;
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const protoHeader = req.headers.get("sec-websocket-protocol");
          const protocols = protoHeader
            ? protoHeader.split(",").map((s) => s.trim()).filter(Boolean)
            : undefined;

          const bridge: PreviewWsBridge = {
            stream: null as unknown as TunnelStreamHandle,
            buffered: [],
            closedEarly: null,
            ws: null,
          };

          let negotiatedProtocol: string | undefined;
          try {
            negotiatedProtocol = await new Promise<string | undefined>((resolve, reject) => {
              let settled = false;
              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                bridge.stream?.close(1011, "upstream open timeout");
                reject(new Error("远端预览 WebSocket 连接超时"));
              }, WS_OPEN_HANDSHAKE_TIMEOUT_MS);

              const finishOpen = (protocol?: string) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(protocol);
              };

              bridge.stream = nodeTunnel.openPreviewWsStream(
                nodeId,
                remotePort,
                targetPath,
                protocols,
                {
                  onOpen: (protocol) => finishOpen(protocol),
                  onMessage: (text) => {
                    finishOpen(undefined);
                    if (bridge.ws) {
                      try {
                        bridge.ws.send(text);
                      } catch {
                        // Ignore broken browser socket.
                      }
                    } else {
                      bridge.buffered.push({ kind: "text", text });
                    }
                  },
                  onBinary: (bytes) => {
                    finishOpen(undefined);
                    if (bridge.ws) {
                      try {
                        bridge.ws.send(bytes);
                      } catch {
                        // Ignore broken browser socket.
                      }
                    } else {
                      bridge.buffered.push({ kind: "binary", bytes });
                    }
                  },
                  onClose: (code, reason) => {
                    if (!settled) {
                      settled = true;
                      clearTimeout(timer);
                      reject(new Error(reason || "远端预览 WebSocket 连接失败"));
                      return;
                    }
                    const safeCode = normalizeWsCloseCode(code);
                    const safeReason = reason ?? "";
                    if (bridge.ws) {
                      const target = bridge.ws;
                      bridge.ws = null;
                      safeCloseSocket(target, safeCode, safeReason);
                    } else {
                      bridge.closedEarly = { code: safeCode, reason: safeReason };
                    }
                  },
                },
                { taskId },
              );
            });
          } catch (err) {
            return new Response(
              `远端沙箱预览 WebSocket 不可用：${err instanceof Error ? err.message : String(err)}`,
              { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8" } },
            );
          }

          const upgradeHeaders = negotiatedProtocol
            ? { "Sec-WebSocket-Protocol": negotiatedProtocol }
            : undefined;
          const upgraded = bunServer.upgrade(req, {
            ...(upgradeHeaders ? { headers: upgradeHeaders } : {}),
            data: { bridge },
          });
          if (upgraded) return undefined;
          bridge.stream.close(1001, "upgrade failed");
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
        try {
          // Strip Authorization by default (fail-closed) or whenever it carries Hub credentials;
          // preserve upstream app credentials (e.g. Basic / app Bearer JWT) when explicitly distinguished.
          const authHeader = req.headers.get("authorization");
          const stripAuthorization =
            !authHeader
              ? true
              : isHubAuthorizationHeader
                ? isHubAuthorizationHeader(authHeader)
                : true;
          return await nodeTunnel.proxyPreviewHttp(nodeId, remotePort, req, targetPath, {
            taskId,
            stripAuthorization,
          });
        } catch (err) {
          return new Response(
            `远端沙箱预览不可用：${err instanceof Error ? err.message : String(err)}`,
            { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8" } },
          );
        }
      },
      websocket: {
        open(ws: ServerWebSocket<PreviewWsData>) {
          const bridge = ws.data.bridge;
          bridge.ws = ws;
          for (const frame of bridge.buffered.splice(0)) {
            try {
              if (frame.kind === "text") ws.send(frame.text);
              else ws.send(frame.bytes);
            } catch {
              break;
            }
          }
          if (bridge.closedEarly) {
            const { code, reason } = bridge.closedEarly;
            bridge.closedEarly = null;
            bridge.ws = null;
            safeCloseSocket(ws, code, reason);
          }
        },
        message(ws: ServerWebSocket<PreviewWsData>, message) {
          const stream = ws.data.bridge.stream;
          if (!stream) return;
          if (typeof message === "string") {
            stream.send(message);
          } else {
            stream.sendBinary?.(new Uint8Array(message));
          }
        },
        close(ws: ServerWebSocket<PreviewWsData>, code, reason) {
          const bridge = ws.data.bridge;
          bridge.ws = null;
          bridge.stream?.close(normalizeWsCloseCode(code), reason);
        },
      },
    });

    const localPort = server.port ?? 0;
    const entry: RemotePreviewProxyEntry = {
      key,
      nodeId: input.nodeId,
      localProjectId: input.localProjectId,
      taskId: input.taskId,
      remotePort: input.remotePort,
      localPort,
      server,
    };
    this.entries.set(key, entry);
    return { port: localPort, url: `http://${urlHost}:${localPort}` };
  }

  rewritePreviewInfo(
    nodeId: string,
    localProjectId: string,
    taskId: string,
    preview: SandboxPreviewInfo | undefined,
    requestHostHeader?: string | null,
  ): SandboxPreviewInfo | undefined {
    if (!preview) return preview;
    if (preview.state === "running" && typeof preview.port === "number" && preview.port > 0) {
      const proxy = this.ensureProxy({
        nodeId,
        localProjectId,
        taskId,
        remotePort: preview.port,
        requestHostHeader,
      });
      return {
        ...preview,
        port: proxy.port,
        url: proxy.url,
      };
    }
    this.closeForTask(nodeId, localProjectId, taskId);
    return preview;
  }

  closeForTask(nodeId: string, localProjectId: string, taskId: string): void {
    const key = this.makeKey(nodeId, localProjectId, taskId);
    const entry = this.entries.get(key);
    if (entry) this.closeEntry(entry);
  }

  closeForNodeTask(nodeId: string, taskId: string): void {
    for (const entry of Array.from(this.entries.values())) {
      if (entry.nodeId === nodeId && entry.taskId === taskId) {
        this.closeEntry(entry);
      }
    }
  }

  closeForNode(nodeId: string): void {
    for (const entry of Array.from(this.entries.values())) {
      if (entry.nodeId === nodeId) this.closeEntry(entry);
    }
  }

  stopAll(): void {
    for (const entry of Array.from(this.entries.values())) {
      this.closeEntry(entry);
    }
    this.entries.clear();
  }

  private closeEntry(entry: RemotePreviewProxyEntry): void {
    this.entries.delete(entry.key);
    try {
      void entry.server.stop(true);
    } catch {
      // Ignore already-stopped server.
    }
  }
}
