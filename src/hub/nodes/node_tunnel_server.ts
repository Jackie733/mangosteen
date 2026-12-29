import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type { ServerWebSocket } from "bun";
import { MangosteenError } from "../../core/errors.ts";
import { RUNTIME_PROTOCOL_VERSION } from "../../core/runtime_lease.ts";
import type { PendingElicitationItem } from "../../core/types.ts";
import { SESSION_COOKIE } from "../../server/auth.ts";
import { resolveHubDir } from "../registry.ts";
import {
  getRegisteredNode,
  listRegisteredNodes,
  nodesRegistryPath,
  updateRegisteredNodeCache,
  verifyRegisteredNodeToken,
} from "./node_registry.ts";
import {
  formatScopedProjectId,
  LOCAL_NODE_ID,
  NODE_PROTOCOL_VERSION,
  type HubToNodeFrame,
  type NodeLiveRunSnapshot,
  type NodeProjectSnapshot,
  type NodeRuntimeSnapshot,
  type NodeSummary,
  type NodeToHubFrame,
} from "./types.ts";

const CHUNK_SIZE_BYTES = 64 * 1024;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
const DEFAULT_HTTP_TIMEOUT_MS = 60_000;

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "cookie",
  "authorization",
  "origin",
  "referer",
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
  "set-cookie",
]);

const PREVIEW_HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);

const PREVIEW_HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
]);

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function stripHubSessionCookieHeader(cookieHeader: string): string | null {
  const target = SESSION_COOKIE.toLowerCase();
  const kept = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const eq = part.indexOf("=");
      const name = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
      return name !== target;
    });
  return kept.length > 0 ? kept.join("; ") : null;
}

function isHubSessionSetCookie(setCookieValue: string): boolean {
  const eq = setCookieValue.indexOf("=");
  const name = (eq === -1 ? setCookieValue : setCookieValue.slice(0, eq)).trim().toLowerCase();
  return name === SESSION_COOKIE.toLowerCase();
}

export interface AggregatedProjectSummary extends NodeProjectSnapshot {
  nodeId: string;
  nodeName: string;
  nodeOnline: boolean;
  runtimeId?: string;
}

export interface TunnelStreamCallbacks {
  onOpen?: (protocol?: string) => void;
  onMessage: (text: string) => void;
  onBinary?: (bytes: Uint8Array) => void;
  onClose: (code?: number, reason?: string) => void;
}

export interface TunnelStreamHandle {
  send(text: string): void;
  sendBinary?(bytes: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

interface PendingHttpRequest {
  reqId: string;
  resolveHead: (res: Response) => void;
  rejectHead: (err: Error) => void;
  headResolved: boolean;
  uploadAborted: boolean;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  timer: ReturnType<typeof setTimeout>;
  timeoutMs: number;
  preserveSetCookie?: boolean;
}

interface ConnectedNodeSession {
  nodeId: string;
  name: string;
  tokenHash: string;
  ws: ServerWebSocket<unknown>;
  connectedAt: number;
  lastPongAt: number;
  handshaked: boolean;
  meta: {
    platform?: string;
    arch?: string;
    hostname?: string;
    version?: string;
    commit?: string;
    runtimeId?: string;
    protocolVersion?: number;
    capabilities?: string[];
  };
  snapshot: NodeRuntimeSnapshot;
  cachedProjectsSig: string;
  pendingHttp: Map<string, PendingHttpRequest>;
  streams: Map<string, TunnelStreamCallbacks>;
}

export interface NodeTunnelServerOptions {
  hubDir?: string;
  hubVersion: string;
  localRuntimeId?: string;
  capabilities?: string[];
  heartbeatMs?: number;
  heartbeatTimeoutMs?: number;
  defaultHttpTimeoutMs?: number;
  onNodeEvent?: (nodeId: string, event: Record<string, unknown>) => void;
  onNodeStateChange?: (nodeId: string, online: boolean) => void;
  onNodeTerminalDisabled?: (nodeId: string) => void;
}

function normalizeOptionalRuntimeId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalCapabilities(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function emptySnapshot(): NodeRuntimeSnapshot {
  return {
    projects: [],
    harnesses: [],
    activeRuns: [],
    pendingElicitations: [],
    activeCooldowns: [],
    poolCooldowns: {},
  };
}

function projectsSignature(projects: NodeProjectSnapshot[]): string {
  return JSON.stringify(
    projects.map((p) => [p.id, p.name, p.root, Boolean(p.pinned), p.initialized, p.isGitRepo]),
  );
}

function scopeProjectIdForNode(nodeId: string, rawProjectId: string): string {
  const prefix = `${nodeId}::`;
  if (rawProjectId.startsWith(prefix)) return rawProjectId;
  const sepIdx = rawProjectId.indexOf("::");
  const localId = sepIdx >= 0 ? rawProjectId.slice(sepIdx + 2) : rawProjectId;
  return formatScopedProjectId(nodeId, localId);
}

function scopeEventForNode(
  nodeId: string,
  nodeName: string,
  rawEvent: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawEvent, nodeId, nodeName };
  if (typeof out.projectId === "string" && out.projectId.length > 0) {
    out.projectId = scopeProjectIdForNode(nodeId, out.projectId);
  }
  if (out.run && typeof out.run === "object" && !Array.isArray(out.run)) {
    const run = { ...(out.run as Record<string, unknown>) };
    if (typeof run.projectId === "string" && run.projectId.length > 0) {
      run.projectId = scopeProjectIdForNode(nodeId, run.projectId);
    }
    run.nodeId = nodeId;
    out.run = run;
  }
  if (out.item && typeof out.item === "object" && !Array.isArray(out.item)) {
    const item = { ...(out.item as Record<string, unknown>) };
    if (typeof item.projectId === "string" && item.projectId.length > 0) {
      item.projectId = scopeProjectIdForNode(nodeId, item.projectId);
    }
    item.nodeId = nodeId;
    out.item = item;
  }
  return out;
}

export class NodeTunnelServer {
  private readonly hubDir: string;
  private readonly hubVersion: string;
  private readonly localRuntimeId?: string;
  private readonly capabilities?: string[];
  private readonly heartbeatMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly defaultHttpTimeoutMs: number;
  private readonly onNodeEvent?: (nodeId: string, event: Record<string, unknown>) => void;
  private readonly onNodeStateChange?: (nodeId: string, online: boolean) => void;
  private readonly onNodeTerminalDisabled?: (nodeId: string) => void;
  private readonly sessions = new Map<string, ConnectedNodeSession>();
  private readonly elicitationOwner = new Map<string, string>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private registryWatcher: fs.FSWatcher | null = null;
  private registryCheckTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: NodeTunnelServerOptions) {
    this.hubDir = options.hubDir ?? resolveHubDir();
    this.hubVersion = options.hubVersion;
    this.localRuntimeId = normalizeOptionalRuntimeId(options.localRuntimeId);
    this.capabilities = normalizeOptionalCapabilities(options.capabilities);
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.defaultHttpTimeoutMs = options.defaultHttpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.onNodeEvent = options.onNodeEvent;
    this.onNodeStateChange = options.onNodeStateChange;
    this.onNodeTerminalDisabled = options.onNodeTerminalDisabled;

    this.heartbeatTimer = setInterval(() => this.tickHeartbeat(), this.heartbeatMs);
    this.heartbeatTimer.unref?.();
    this.startRegistryWatcher();
  }

  private startRegistryWatcher(): void {
    try {
      fs.mkdirSync(this.hubDir, { recursive: true, mode: 0o700 });
      this.registryWatcher = fs.watch(this.hubDir, (_eventType, filename) => {
        if (typeof filename === "string" && !filename.includes("nodes.json")) return;
        if (this.registryCheckTimer) clearTimeout(this.registryCheckTimer);
        this.registryCheckTimer = setTimeout(() => {
          this.registryCheckTimer = null;
          this.revalidateSessionsAgainstRegistry();
        }, 50);
      });
      this.registryWatcher.unref?.();
    } catch {
      // Non-fatal on unsupported filesystems; heartbeat still revalidates.
    }
  }

  /** Disconnects any live session whose node record was removed or whose token hash changed on disk. */
  revalidateSessionsAgainstRegistry(): void {
    if (this.sessions.size === 0) return;
    let registered: Map<string, string>;
    try {
      registered = new Map(listRegisteredNodes(this.hubDir).map((rec) => [rec.id, rec.tokenHash]));
    } catch {
      return;
    }
    for (const session of Array.from(this.sessions.values())) {
      const currentHash = registered.get(session.nodeId);
      if (!currentHash || currentHash !== session.tokenHash) {
        this.disconnectNode(session.nodeId, currentHash ? "token rotated" : "node removed");
      }
    }
  }

  authenticateUpgrade(req: Request): { nodeId: string; name: string; tokenHash: string } | null {
    const nodeId = req.headers.get("x-mangosteen-node-id")?.trim() ?? "";
    const auth = req.headers.get("authorization") ?? "";
    if (!nodeId || !auth.toLowerCase().startsWith("bearer ")) return null;
    const token = auth.slice(7).trim();
    const record = verifyRegisteredNodeToken(nodeId, token, this.hubDir);
    if (!record) return null;
    return { nodeId: record.id, name: record.name, tokenHash: record.tokenHash };
  }

  handleOpen(ws: ServerWebSocket<unknown>, nodeId: string, name: string, tokenHash?: string): void {
    const resolvedHash = tokenHash ?? getRegisteredNode(nodeId, this.hubDir)?.tokenHash ?? "";
    const prev = this.sessions.get(nodeId);
    if (prev && prev.ws !== ws) {
      this.cleanupSession(prev, 4001, "replaced by new connection", false);
      try {
        prev.ws.close(4001, "replaced");
      } catch {
        // Ignore already-closed socket.
      }
    }
    const now = Date.now();
    const session: ConnectedNodeSession = {
      nodeId,
      name,
      tokenHash: resolvedHash,
      ws,
      connectedAt: now,
      lastPongAt: now,
      handshaked: false,
      meta: {},
      snapshot: emptySnapshot(),
      cachedProjectsSig: "",
      pendingHttp: new Map(),
      streams: new Map(),
    };
    this.sessions.set(nodeId, session);
  }

  handleMessage(ws: ServerWebSocket<unknown>, nodeId: string, raw: string | Buffer | Uint8Array): void {
    const session = this.sessions.get(nodeId);
    if (!session || session.ws !== ws) return;

    const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
    let frame: NodeToHubFrame;
    try {
      frame = JSON.parse(text) as NodeToHubFrame;
    } catch {
      return;
    }

    session.lastPongAt = Date.now();

    switch (frame.type) {
      case "hello": {
        // Legacy headless nodes may omit protocolVersion; default to protocol v1 while rejecting mismatched versions.
        const protoVersion =
          frame.protocolVersion === undefined ? RUNTIME_PROTOCOL_VERSION : frame.protocolVersion;
        if (protoVersion !== NODE_PROTOCOL_VERSION) {
          this.cleanupSession(session, 4026, "protocol_mismatch", true);
          try {
            ws.close(4026, `protocol_mismatch:${NODE_PROTOCOL_VERSION}`);
          } catch {
            // Ignore.
          }
          return;
        }
        const reportedRuntimeId =
          normalizeOptionalRuntimeId(frame.runtimeId) ??
          normalizeOptionalRuntimeId(frame.snapshot?.runtimeId);
        const reportedCapabilities =
          normalizeOptionalCapabilities(frame.capabilities) ??
          normalizeOptionalCapabilities(frame.snapshot?.capabilities);
        session.handshaked = true;
        session.meta = {
          platform: frame.platform,
          arch: frame.arch,
          hostname: frame.hostname,
          version: frame.version,
          ...(typeof frame.commit === "string" && frame.commit.trim() ? { commit: frame.commit.trim() } : {}),
          ...(reportedRuntimeId ? { runtimeId: reportedRuntimeId } : {}),
          ...(frame.protocolVersion !== undefined ? { protocolVersion: protoVersion } : {}),
          ...(reportedCapabilities ? { capabilities: reportedCapabilities } : {}),
        };
        if (reportedRuntimeId) {
          this.warnIfDuplicateRuntimeId(session.nodeId, reportedRuntimeId);
        }
        this.applySnapshot(session, frame.snapshot, true);
        this.sendFrame(session, {
          type: "hello_ack",
          protocolVersion: NODE_PROTOCOL_VERSION,
          hubVersion: this.hubVersion,
          ...(this.localRuntimeId ? { hubRuntimeId: this.localRuntimeId } : {}),
          ...(this.capabilities ? { capabilities: this.capabilities } : {}),
          nodeId: session.nodeId,
          nodeName: session.name,
          heartbeatMs: this.heartbeatMs,
        });
        this.onNodeStateChange?.(session.nodeId, true);
        this.onNodeEvent?.(session.nodeId, {
          type: "hub.updated",
          reason: "node.online",
          nodeId: session.nodeId,
          nodeName: session.name,
          at: Date.now(),
        });
        break;
      }

      case "snapshot": {
        if (!session.handshaked) return;
        this.applySnapshot(session, frame.snapshot, false);
        this.onNodeEvent?.(session.nodeId, {
          type: "hub.updated",
          reason: "node.snapshot",
          nodeId: session.nodeId,
          nodeName: session.name,
          at: Date.now(),
        });
        break;
      }

      case "event": {
        if (!session.handshaked || !frame.event || typeof frame.event !== "object") return;
        const scoped = scopeEventForNode(session.nodeId, session.name, frame.event);
        // Update live elicitation/run caches synchronously BEFORE emitting to Feishu/UI,
        // so an immediate card click or reply never races ahead of the next snapshot push.
        if (scoped.type === "elicitation.pending" && frame.event.item && typeof frame.event.item === "object") {
          const rawItem = frame.event.item as PendingElicitationItem;
          if (typeof rawItem.elicitationId === "string" && rawItem.elicitationId) {
            const existingOwner = this.elicitationOwner.get(rawItem.elicitationId);
            if (!existingOwner || !this.isNodeOnline(existingOwner)) {
              this.elicitationOwner.set(rawItem.elicitationId, session.nodeId);
            }
            const rawProjectId =
              typeof rawItem.projectId === "string" && rawItem.projectId
                ? rawItem.projectId
                : typeof frame.event.projectId === "string" && frame.event.projectId
                  ? frame.event.projectId
                  : undefined;
            const nextList = session.snapshot.pendingElicitations.filter(
              (existing) => existing.elicitationId !== rawItem.elicitationId,
            );
            nextList.push(rawProjectId ? { ...rawItem, projectId: rawProjectId } : rawItem);
            session.snapshot.pendingElicitations = nextList;
          }
        } else if (scoped.type === "elicitation.resolved" && typeof scoped.elicitationId === "string") {
          this.elicitationOwner.delete(scoped.elicitationId);
          session.snapshot.pendingElicitations = session.snapshot.pendingElicitations.filter(
            (existing) => existing.elicitationId !== scoped.elicitationId,
          );
        } else if (scoped.type === "run.started" && frame.event.run && typeof frame.event.run === "object") {
          const rawRun = frame.event.run as NodeLiveRunSnapshot;
          if (typeof rawRun.id === "string" && rawRun.id) {
            const rawProjectId =
              typeof rawRun.projectId === "string" && rawRun.projectId
                ? rawRun.projectId
                : typeof frame.event.projectId === "string" && frame.event.projectId
                  ? frame.event.projectId
                  : undefined;
            const nextRuns = session.snapshot.activeRuns.filter((r) => r.id !== rawRun.id);
            nextRuns.push(rawProjectId ? { ...rawRun, projectId: rawProjectId } : rawRun);
            session.snapshot.activeRuns = nextRuns;
          }
        } else if (scoped.type === "run.ended" && frame.event.run && typeof frame.event.run === "object") {
          const endedId = (frame.event.run as { id?: unknown }).id;
          if (typeof endedId === "string" && endedId) {
            session.snapshot.activeRuns = session.snapshot.activeRuns.filter((r) => r.id !== endedId);
          }
        }
        this.onNodeEvent?.(session.nodeId, scoped);
        break;
      }

      case "pong": {
        session.lastPongAt = Date.now();
        break;
      }

      case "http_res_head": {
        const pending = session.pendingHttp.get(frame.reqId);
        if (!pending || pending.headResolved) return;
        pending.uploadAborted = true;
        this.resetHttpTimer(session, pending);
        const strippedResHeaders = pending.preserveSetCookie
          ? PREVIEW_HOP_BY_HOP_RESPONSE_HEADERS
          : HOP_BY_HOP_RESPONSE_HEADERS;
        const headers = new Headers();
        for (const [k, v] of frame.headers) {
          const lower = k.toLowerCase();
          if (strippedResHeaders.has(lower)) continue;
          if (pending.preserveSetCookie && lower === "set-cookie" && isHubSessionSetCookie(v)) continue;
          try {
            headers.append(k, v);
          } catch {
            // Ignore invalid header.
          }
        }
        pending.headResolved = true;
        if (NULL_BODY_STATUSES.has(frame.status)) {
          pending.controller = null;
          pending.resolveHead(new Response(null, { status: frame.status, headers }));
          break;
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            pending.controller = controller;
          },
          cancel: () => {
            if (session.pendingHttp.delete(frame.reqId)) {
              pending.uploadAborted = true;
              clearTimeout(pending.timer);
              this.sendFrame(session, { type: "http_req_abort", reqId: frame.reqId });
            }
          },
        });
        pending.resolveHead(new Response(stream, { status: frame.status, headers }));
        break;
      }

      case "http_res_chunk": {
        const pending = session.pendingHttp.get(frame.reqId);
        if (!pending || !pending.controller) return;
        this.resetHttpTimer(session, pending);
        try {
          pending.controller.enqueue(new Uint8Array(Buffer.from(frame.dataBase64, "base64")));
        } catch {
          // Stream already cancelled/closed.
        }
        break;
      }

      case "http_res_end": {
        const pending = session.pendingHttp.get(frame.reqId);
        if (!pending) return;
        pending.uploadAborted = true;
        clearTimeout(pending.timer);
        session.pendingHttp.delete(frame.reqId);
        if (!pending.headResolved) {
          pending.rejectHead(
            new MangosteenError(
              "node_unreachable",
              frame.error || `远端节点 ${session.name} 返回了无效响应`,
            ),
          );
          return;
        }
        if (pending.controller) {
          try {
            if (frame.error) {
              pending.controller.error(new Error(frame.error));
            } else {
              pending.controller.close();
            }
          } catch {
            // Ignore already-closed stream.
          }
        }
        break;
      }

      case "stream_opened": {
        const handler = session.streams.get(frame.streamId);
        handler?.onOpen?.(frame.protocol);
        break;
      }

      case "stream_data": {
        const handler = session.streams.get(frame.streamId);
        if (!handler) return;
        if (typeof frame.dataBase64 === "string" && handler.onBinary) {
          handler.onBinary(new Uint8Array(Buffer.from(frame.dataBase64, "base64")));
          break;
        }
        if (typeof frame.text === "string") {
          handler.onMessage(frame.text);
          break;
        }
        if (typeof frame.dataBase64 === "string") {
          handler.onMessage(Buffer.from(frame.dataBase64, "base64").toString("utf8"));
        }
        break;
      }

      case "stream_close": {
        const handler = session.streams.get(frame.streamId);
        if (!handler) return;
        session.streams.delete(frame.streamId);
        handler.onClose(frame.code, frame.reason);
        break;
      }
    }
  }

  handleClose(ws: ServerWebSocket<unknown>, nodeId: string, code?: number, reason?: string): void {
    const session = this.sessions.get(nodeId);
    if (!session || session.ws !== ws) return;
    this.cleanupSession(session, code, reason, true);
  }

  disconnectNode(nodeId: string, reason = "disconnected"): void {
    const session = this.sessions.get(nodeId);
    if (!session) return;
    this.cleanupSession(session, 4000, reason, true);
    try {
      session.ws.close(4000, reason);
    } catch {
      // Ignore.
    }
  }

  isNodeOnline(nodeId: string): boolean {
    if (nodeId === LOCAL_NODE_ID) return true;
    const session = this.sessions.get(nodeId);
    return Boolean(session?.handshaked);
  }

  findNodeForElicitation(elicitationId: string): string | null {
    const mapped = this.elicitationOwner.get(elicitationId);
    if (mapped && this.isNodeOnline(mapped)) return mapped;
    for (const session of this.sessions.values()) {
      if (!session.handshaked) continue;
      if (session.snapshot.pendingElicitations.some((item) => item.elicitationId === elicitationId)) {
        return session.nodeId;
      }
    }
    return null;
  }

  findNodeForRun(runId: string): string | null {
    for (const session of this.sessions.values()) {
      if (!session.handshaked) continue;
      if (session.snapshot.activeRuns.some((run) => run.id === runId)) {
        return session.nodeId;
      }
    }
    return null;
  }

  listOnlineNodeIds(): string[] {
    const ids: string[] = [];
    for (const session of this.sessions.values()) {
      if (session.handshaked) ids.push(session.nodeId);
    }
    return ids;
  }

  private warnIfDuplicateRuntimeId(nodeId: string, runtimeId: string): void {
    const conflicts: string[] = [];
    if (this.localRuntimeId && this.localRuntimeId === runtimeId) {
      conflicts.push(LOCAL_NODE_ID);
    }
    try {
      for (const rec of listRegisteredNodes(this.hubDir)) {
        if (rec.id === nodeId) continue;
        const otherSession = this.sessions.get(rec.id);
        const otherRuntimeId =
          otherSession?.meta.runtimeId ??
          otherSession?.snapshot.runtimeId ??
          rec.lastMeta?.runtimeId;
        if (otherRuntimeId && otherRuntimeId === runtimeId) {
          conflicts.push(rec.id);
        }
      }
    } catch {
      // Non-fatal registry read error.
    }
    if (conflicts.length > 0) {
      console.warn(
        `[mangosteen] duplicate runtimeId warning: node "${nodeId}" shares runtimeId ${runtimeId} with ${conflicts.join(", ")}`,
      );
    }
  }

  listNodeSummaries(localNode: NodeSummary): NodeSummary[] {
    const registered = listRegisteredNodes(this.hubDir);
    const resolvedLocalRuntimeId = normalizeOptionalRuntimeId(localNode.runtimeId) ?? this.localRuntimeId;
    const runtimeIdCounts = new Map<string, number>();
    if (resolvedLocalRuntimeId) {
      runtimeIdCounts.set(resolvedLocalRuntimeId, 1);
    }

    const remoteMeta = registered.map((rec) => {
      const session = this.sessions.get(rec.id);
      const online = Boolean(session?.handshaked);
      const runtimeId =
        (online && session ? (session.meta.runtimeId ?? session.snapshot.runtimeId) : undefined) ??
        rec.lastMeta?.runtimeId;
      const protocolVersion =
        (online && session ? (session.meta.protocolVersion ?? session.snapshot.protocolVersion) : undefined) ??
        rec.lastMeta?.protocolVersion;
      const capabilities =
        (online && session ? (session.meta.capabilities ?? session.snapshot.capabilities) : undefined) ??
        rec.lastMeta?.capabilities;
      if (runtimeId) {
        runtimeIdCounts.set(runtimeId, (runtimeIdCounts.get(runtimeId) ?? 0) + 1);
      }
      return { rec, session, online, runtimeId, protocolVersion, capabilities };
    });

    const localDuplicate = Boolean(resolvedLocalRuntimeId && (runtimeIdCounts.get(resolvedLocalRuntimeId) ?? 0) > 1);
    const localSummary: NodeSummary = {
      ...localNode,
      ...(resolvedLocalRuntimeId ? { runtimeId: resolvedLocalRuntimeId } : {}),
      ...(localDuplicate ? { duplicateRuntimeWarning: true } : {}),
    };

    const remotes: NodeSummary[] = remoteMeta.map(({ rec, session, online, runtimeId, protocolVersion, capabilities }) => {
      const duplicateRuntimeWarning = Boolean(runtimeId && (runtimeIdCounts.get(runtimeId) ?? 0) > 1);
      return {
        id: rec.id,
        name: rec.name,
        isLocal: false,
        online,
        ...(runtimeId ? { runtimeId } : {}),
        ...(protocolVersion !== undefined ? { protocolVersion } : {}),
        ...(capabilities ? { capabilities } : {}),
        ...(duplicateRuntimeWarning ? { duplicateRuntimeWarning: true } : {}),
        platform: session?.meta.platform ?? rec.lastMeta?.platform,
        arch: session?.meta.arch ?? rec.lastMeta?.arch,
        version: session?.meta.version ?? rec.lastMeta?.version,
        commit: session?.meta.commit ?? rec.lastMeta?.commit,
        hostname: session?.meta.hostname ?? rec.lastMeta?.hostname,
        createdAt: rec.createdAt,
        lastSeenAt: online ? Date.now() : rec.lastSeenAt,
        connectedAt: online ? (session?.connectedAt ?? null) : null,
        projectCount: online ? session!.snapshot.projects.length : (rec.cachedProjects?.length ?? 0),
        harnesses: online ? session!.snapshot.harnesses : [],
        activeCooldowns: online ? session!.snapshot.activeCooldowns : [],
        poolCooldowns: online ? session!.snapshot.poolCooldowns : {},
        modelVisibility: online ? session!.snapshot.modelVisibility : undefined,
        terminal: online ? session!.snapshot.terminal : undefined,
      };
    });
    return [localSummary, ...remotes];
  }

  listRemoteProjects(): AggregatedProjectSummary[] {
    const registered = listRegisteredNodes(this.hubDir);
    const out: AggregatedProjectSummary[] = [];
    for (const rec of registered) {
      const session = this.sessions.get(rec.id);
      const online = Boolean(session?.handshaked);
      const runtimeId =
        (online && session ? (session.meta.runtimeId ?? session.snapshot.runtimeId) : undefined) ??
        rec.lastMeta?.runtimeId;
      if (online && session) {
        for (const p of session.snapshot.projects) {
          out.push({
            ...p,
            id: formatScopedProjectId(rec.id, p.id),
            nodeId: rec.id,
            nodeName: rec.name,
            nodeOnline: true,
            ...(runtimeId ? { runtimeId } : {}),
          });
        }
      } else if (rec.cachedProjects && rec.cachedProjects.length > 0) {
        for (const p of rec.cachedProjects) {
          out.push({
            ...p,
            id: formatScopedProjectId(rec.id, p.id),
            openCount: 0,
            attentionCount: 0,
            runningCount: 0,
            nodeId: rec.id,
            nodeName: rec.name,
            nodeOnline: false,
            ...(runtimeId ? { runtimeId } : {}),
          });
        }
      }
    }
    return out;
  }

  listRemoteActiveRuns(): Array<NodeLiveRunSnapshot & { nodeId: string; nodeName: string }> {
    const out: Array<NodeLiveRunSnapshot & { nodeId: string; nodeName: string }> = [];
    for (const session of this.sessions.values()) {
      if (!session.handshaked) continue;
      for (const run of session.snapshot.activeRuns) {
        out.push({
          ...run,
          projectId: run.projectId ? formatScopedProjectId(session.nodeId, run.projectId) : undefined,
          nodeId: session.nodeId,
          nodeName: session.name,
        });
      }
    }
    return out;
  }

  listRemotePendingElicitations(): Array<PendingElicitationItem & { nodeId: string; nodeName: string }> {
    const out: Array<PendingElicitationItem & { nodeId: string; nodeName: string }> = [];
    for (const session of this.sessions.values()) {
      if (!session.handshaked) continue;
      for (const item of session.snapshot.pendingElicitations) {
        out.push({
          ...item,
          projectId: item.projectId ? formatScopedProjectId(session.nodeId, item.projectId) : undefined,
          nodeId: session.nodeId,
          nodeName: session.name,
        });
      }
    }
    return out;
  }

  getNodeDisplayName(nodeId: string): string {
    if (nodeId === LOCAL_NODE_ID) return "本机";
    return this.sessions.get(nodeId)?.name ?? getRegisteredNode(nodeId, this.hubDir)?.name ?? nodeId;
  }

  getNodeTerminalAllowed(nodeId: string): boolean {
    const session = this.sessions.get(nodeId);
    if (!session?.handshaked) return false;
    return session.snapshot.terminal?.allowRemote === true;
  }

  setNodeTerminalAllowed(nodeId: string, allowRemote: boolean): void {
    const session = this.sessions.get(nodeId);
    if (!session) return;
    session.snapshot = {
      ...session.snapshot,
      terminal: {
        ...(session.snapshot.terminal ?? {}),
        allowRemote,
      },
    };
    if (!allowRemote) {
      this.onNodeTerminalDisabled?.(nodeId);
    }
  }

  private pumpRequestBody(
    session: ConnectedNodeSession,
    pending: PendingHttpRequest,
    body: ReadableStream<Uint8Array>,
  ): void {
    const reader = body.getReader();
    void (async () => {
      try {
        while (true) {
          if (pending.uploadAborted || !session.pendingHttp.has(pending.reqId)) {
            await reader.cancel().catch(() => {});
            return;
          }
          const { done, value } = await reader.read();
          if (pending.uploadAborted || !session.pendingHttp.has(pending.reqId)) {
            await reader.cancel().catch(() => {});
            return;
          }
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          for (let offset = 0; offset < value.byteLength; offset += CHUNK_SIZE_BYTES) {
            if (pending.uploadAborted || !session.pendingHttp.has(pending.reqId)) {
              await reader.cancel().catch(() => {});
              return;
            }
            const slice = value.subarray(offset, offset + CHUNK_SIZE_BYTES);
            this.sendFrame(session, {
              type: "http_req_chunk",
              reqId: pending.reqId,
              dataBase64: Buffer.from(slice).toString("base64"),
            });
          }
        }
        if (!pending.uploadAborted && session.pendingHttp.has(pending.reqId)) {
          this.sendFrame(session, { type: "http_req_end", reqId: pending.reqId });
        }
      } catch (err) {
        const active = session.pendingHttp.get(pending.reqId);
        if (active && !active.uploadAborted) {
          active.uploadAborted = true;
          clearTimeout(active.timer);
          session.pendingHttp.delete(pending.reqId);
          if (!active.headResolved) {
            active.rejectHead(
              err instanceof Error ? err : new MangosteenError("node_unreachable", String(err)),
            );
          }
          this.sendFrame(session, { type: "http_req_abort", reqId: pending.reqId });
        }
      }
    })();
  }

  async proxyHttp(
    nodeId: string,
    req: Request,
    targetPath: string,
    options: { timeoutMs?: number; isLocal?: boolean; stripNodeHeader?: boolean; stripProjectHeader?: boolean } = {},
  ): Promise<Response> {
    const session = this.sessions.get(nodeId);
    if (!session || !session.handshaked) {
      const displayName = this.getNodeDisplayName(nodeId);
      throw new MangosteenError("node_offline", `设备节点「${displayName}」当前离线`);
    }

    const reqId = randomUUID();
    const timeoutMs = options.timeoutMs ?? this.defaultHttpTimeoutMs;
    const method = req.method.toUpperCase();
    const headers: Array<[string, string]> = [];
    req.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) return;
      if (options.stripNodeHeader && lower === "x-mangosteen-node") return;
      if (options.stripProjectHeader && lower === "x-mangosteen-project") return;
      headers.push([key, value]);
    });
    const hasBody = method !== "GET" && method !== "HEAD" && req.body !== null;

    let pendingRef!: PendingHttpRequest;
    const responsePromise = new Promise<Response>((resolveHead, rejectHead) => {
      const pending: PendingHttpRequest = {
        reqId,
        resolveHead,
        rejectHead,
        headResolved: false,
        uploadAborted: false,
        controller: null,
        timeoutMs,
        timer: setTimeout(() => {
          pending.uploadAborted = true;
          session.pendingHttp.delete(reqId);
          this.sendFrame(session, { type: "http_req_abort", reqId });
          const err = new MangosteenError("node_unreachable", `远端节点「${session.name}」请求超时`);
          if (!pending.headResolved) {
            rejectHead(err);
          } else {
            try {
              pending.controller?.error(err);
            } catch {
              // Ignore.
            }
          }
        }, timeoutMs),
      };
      pendingRef = pending;
      session.pendingHttp.set(reqId, pending);
    });

    this.sendFrame(session, {
      type: "http_req",
      reqId,
      method,
      path: targetPath,
      headers,
      hasBody,
      isLocal: options.isLocal === true,
    });

    if (hasBody && req.body) {
      this.pumpRequestBody(session, pendingRef, req.body);
    }

    return responsePromise;
  }

  async requestJson<T>(
    nodeId: string,
    method: string,
    targetPath: string,
    body?: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<T> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    const req = new Request(`http://hub.internal${targetPath}`, init);
    const res = await this.proxyHttp(nodeId, req, targetPath, options);
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      const errObj = (parsed as { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null)?.error;
      const code = (errObj?.code as MangosteenError["code"] | undefined) ?? "execution_failed";
      throw new MangosteenError(code, errObj?.message || `远端节点 HTTP ${res.status}`, errObj?.details);
    }
    return parsed as T;
  }

  async proxyPreviewHttp(
    nodeId: string,
    port: number,
    req: Request,
    targetPath: string,
    options: { timeoutMs?: number; taskId?: string; stripAuthorization?: boolean } = {},
  ): Promise<Response> {
    const session = this.sessions.get(nodeId);
    if (!session || !session.handshaked) {
      const displayName = this.getNodeDisplayName(nodeId);
      throw new MangosteenError("node_offline", `设备节点「${displayName}」当前离线`);
    }

    const reqId = randomUUID();
    const timeoutMs = options.timeoutMs ?? this.defaultHttpTimeoutMs;
    const stripAuthorization = options.stripAuthorization !== false;
    const method = req.method.toUpperCase();
    const headers: Array<[string, string]> = [];
    req.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (PREVIEW_HOP_BY_HOP_REQUEST_HEADERS.has(lower)) return;
      if (lower === "authorization" && stripAuthorization) return;
      if (lower === "cookie") {
        const sanitized = stripHubSessionCookieHeader(value);
        if (sanitized) headers.push([key, sanitized]);
        return;
      }
      headers.push([key, value]);
    });
    const hasBody = method !== "GET" && method !== "HEAD" && req.body !== null;

    let pendingRef!: PendingHttpRequest;
    const responsePromise = new Promise<Response>((resolveHead, rejectHead) => {
      const pending: PendingHttpRequest = {
        reqId,
        resolveHead,
        rejectHead,
        headResolved: false,
        uploadAborted: false,
        controller: null,
        timeoutMs,
        preserveSetCookie: true,
        timer: setTimeout(() => {
          pending.uploadAborted = true;
          session.pendingHttp.delete(reqId);
          this.sendFrame(session, { type: "http_req_abort", reqId });
          const err = new MangosteenError("node_unreachable", `远端节点「${session.name}」预览响应超时`);
          if (!pending.headResolved) {
            rejectHead(err);
          } else {
            try {
              pending.controller?.error(err);
            } catch {
              // Ignore.
            }
          }
        }, timeoutMs),
      };
      pendingRef = pending;
      session.pendingHttp.set(reqId, pending);
    });

    this.sendFrame(session, {
      type: "preview_http_req",
      reqId,
      port,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      method,
      path: targetPath,
      headers,
      hasBody,
    });

    if (hasBody && req.body) {
      this.pumpRequestBody(session, pendingRef, req.body);
    }

    return responsePromise;
  }

  openPreviewWsStream(
    nodeId: string,
    port: number,
    targetPath: string,
    protocols: string[] | undefined,
    callbacks: TunnelStreamCallbacks,
    options: { taskId?: string } = {},
  ): TunnelStreamHandle {
    const session = this.sessions.get(nodeId);
    if (!session || !session.handshaked) {
      throw new MangosteenError("node_offline", `设备节点「${this.getNodeDisplayName(nodeId)}」当前离线`);
    }
    const streamId = randomUUID();
    session.streams.set(streamId, callbacks);
    this.sendFrame(session, {
      type: "stream_open",
      streamId,
      kind: "preview_ws",
      port,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      path: targetPath,
      ...(protocols?.length ? { protocols } : {}),
    });

    return {
      send: (text: string) => {
        if (!session.streams.has(streamId)) return;
        this.sendFrame(session, { type: "stream_data", streamId, text });
      },
      sendBinary: (bytes: Uint8Array) => {
        if (!session.streams.has(streamId)) return;
        this.sendFrame(session, {
          type: "stream_data",
          streamId,
          dataBase64: Buffer.from(bytes).toString("base64"),
        });
      },
      close: (code?: number, reason?: string) => {
        if (!session.streams.delete(streamId)) return;
        this.sendFrame(session, { type: "stream_close", streamId, code, reason });
      },
    };
  }

  openTerminalStream(
    nodeId: string,
    termId: string,
    cursor: number | undefined,
    callbacks: TunnelStreamCallbacks,
  ): TunnelStreamHandle {
    const session = this.sessions.get(nodeId);
    if (!session || !session.handshaked) {
      throw new MangosteenError("node_offline", `设备节点「${this.getNodeDisplayName(nodeId)}」当前离线`);
    }
    const streamId = randomUUID();
    session.streams.set(streamId, callbacks);
    this.sendFrame(session, {
      type: "stream_open",
      streamId,
      kind: "terminal",
      termId,
      ...(cursor !== undefined ? { cursor } : {}),
    });

    return {
      send: (text: string) => {
        if (!session.streams.has(streamId)) return;
        this.sendFrame(session, { type: "stream_data", streamId, text });
      },
      close: (code?: number, reason?: string) => {
        if (!session.streams.delete(streamId)) return;
        this.sendFrame(session, { type: "stream_close", streamId, code, reason });
      },
    };
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.registryCheckTimer) {
      clearTimeout(this.registryCheckTimer);
      this.registryCheckTimer = null;
    }
    if (this.registryWatcher) {
      try {
        this.registryWatcher.close();
      } catch {
        // Ignore.
      }
      this.registryWatcher = null;
    }
    for (const session of Array.from(this.sessions.values())) {
      this.cleanupSession(session, 1001, "hub stopping", false);
      try {
        session.ws.close(1001, "hub stopping");
      } catch {
        // Ignore.
      }
    }
    this.sessions.clear();
  }

  private applySnapshot(session: ConnectedNodeSession, snapshot: NodeRuntimeSnapshot, persistMeta: boolean): void {
    const snapRuntimeId = normalizeOptionalRuntimeId(snapshot.runtimeId) ?? session.meta.runtimeId;
    const snapProtocolVersion =
      typeof snapshot.protocolVersion === "number" ? snapshot.protocolVersion : session.meta.protocolVersion;
    const snapCapabilities = normalizeOptionalCapabilities(snapshot.capabilities) ?? session.meta.capabilities;
    let metaChanged = false;
    if (snapRuntimeId && snapRuntimeId !== session.meta.runtimeId) {
      session.meta.runtimeId = snapRuntimeId;
      metaChanged = true;
      this.warnIfDuplicateRuntimeId(session.nodeId, snapRuntimeId);
    }
    if (snapProtocolVersion !== undefined && snapProtocolVersion !== session.meta.protocolVersion) {
      session.meta.protocolVersion = snapProtocolVersion;
      metaChanged = true;
    }
    if (
      snapCapabilities &&
      JSON.stringify(snapCapabilities) !== JSON.stringify(session.meta.capabilities)
    ) {
      session.meta.capabilities = snapCapabilities;
      metaChanged = true;
    }

    session.snapshot = {
      ...(snapRuntimeId ? { runtimeId: snapRuntimeId } : {}),
      ...(snapProtocolVersion !== undefined ? { protocolVersion: snapProtocolVersion } : {}),
      ...(snapCapabilities ? { capabilities: snapCapabilities } : {}),
      projects: Array.isArray(snapshot.projects) ? snapshot.projects : [],
      harnesses: Array.isArray(snapshot.harnesses) ? snapshot.harnesses : [],
      activeRuns: Array.isArray(snapshot.activeRuns) ? snapshot.activeRuns : [],
      pendingElicitations: Array.isArray(snapshot.pendingElicitations) ? snapshot.pendingElicitations : [],
      activeCooldowns: Array.isArray(snapshot.activeCooldowns) ? snapshot.activeCooldowns : [],
      poolCooldowns: snapshot.poolCooldowns && typeof snapshot.poolCooldowns === "object" ? snapshot.poolCooldowns : {},
      modelVisibility: snapshot.modelVisibility,
      terminal: snapshot.terminal,
    };
    for (const [eid, owner] of this.elicitationOwner) {
      if (owner === session.nodeId) this.elicitationOwner.delete(eid);
    }
    for (const item of session.snapshot.pendingElicitations) {
      if (!item.elicitationId) continue;
      const existingOwner = this.elicitationOwner.get(item.elicitationId);
      if (!existingOwner || !this.isNodeOnline(existingOwner)) {
        this.elicitationOwner.set(item.elicitationId, session.nodeId);
      }
    }
    if (session.snapshot.terminal?.allowRemote !== true) {
      this.onNodeTerminalDisabled?.(session.nodeId);
    }
    const sig = projectsSignature(session.snapshot.projects);
    if (persistMeta || metaChanged || sig !== session.cachedProjectsSig) {
      session.cachedProjectsSig = sig;
      try {
        updateRegisteredNodeCache(
          session.nodeId,
          {
            lastSeenAt: Date.now(),
            ...(persistMeta || metaChanged ? { meta: session.meta } : {}),
            projects: session.snapshot.projects,
          },
          this.hubDir,
        );
      } catch {
        // Non-fatal cache persistence failure.
      }
    }
  }

  private resetHttpTimer(session: ConnectedNodeSession, pending: PendingHttpRequest): void {
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      pending.uploadAborted = true;
      session.pendingHttp.delete(pending.reqId);
      this.sendFrame(session, { type: "http_req_abort", reqId: pending.reqId });
      const err = new MangosteenError("node_unreachable", `远端节点「${session.name}」响应超时`);
      if (!pending.headResolved) {
        pending.rejectHead(err);
      } else {
        try {
          pending.controller?.error(err);
        } catch {
          // Ignore.
        }
      }
    }, pending.timeoutMs);
  }

  private sendFrame(session: ConnectedNodeSession, frame: HubToNodeFrame): void {
    try {
      session.ws.send(JSON.stringify(frame));
    } catch {
      this.cleanupSession(session, 1006, "send failed", true);
    }
  }

  private tickHeartbeat(): void {
    this.revalidateSessionsAgainstRegistry();
    const now = Date.now();
    for (const session of Array.from(this.sessions.values())) {
      if (now - session.lastPongAt > this.heartbeatTimeoutMs) {
        this.cleanupSession(session, 4008, "heartbeat timeout", true);
        try {
          session.ws.close(4008, "heartbeat timeout");
        } catch {
          // Ignore.
        }
        continue;
      }
      this.sendFrame(session, { type: "ping", at: now });
    }
  }

  private cleanupSession(
    session: ConnectedNodeSession,
    code: number | undefined,
    reason: string | undefined,
    emitOffline: boolean,
  ): void {
    if (this.sessions.get(session.nodeId) === session) {
      this.sessions.delete(session.nodeId);
    }
    const err = new MangosteenError("node_offline", `设备节点「${session.name}」已断开连接`);
    for (const pending of session.pendingHttp.values()) {
      pending.uploadAborted = true;
      clearTimeout(pending.timer);
      if (!pending.headResolved) {
        pending.rejectHead(err);
      } else {
        try {
          pending.controller?.error(err);
        } catch {
          // Ignore.
        }
      }
    }
    session.pendingHttp.clear();

    for (const handler of session.streams.values()) {
      try {
        handler.onClose(code ?? 1001, reason ?? "node disconnected");
      } catch {
        // Ignore.
      }
    }
    session.streams.clear();

    for (const [eid, owner] of this.elicitationOwner) {
      if (owner === session.nodeId) this.elicitationOwner.delete(eid);
    }

    if (session.handshaked) {
      try {
        updateRegisteredNodeCache(session.nodeId, { lastSeenAt: Date.now() }, this.hubDir);
      } catch {
        // Ignore.
      }
      if (emitOffline) {
        this.onNodeStateChange?.(session.nodeId, false);
        this.onNodeEvent?.(session.nodeId, {
          type: "hub.updated",
          reason: "node.offline",
          nodeId: session.nodeId,
          nodeName: session.name,
          at: Date.now(),
        });
      }
    }
  }
}
