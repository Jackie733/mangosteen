import * as os from "node:os";
import { MangosteenError } from "../../core/errors.ts";
import {
  findPairedMobileClientByPublicKey,
  isProjectAllowedForMobileClient,
  type MobileClientRecord,
  type MobileIdentity,
  type PairingInviteStore,
  touchMobileClientLastSeen,
} from "../../core/mobile_auth.ts";
import {
  MANGOSTEEN_NOISE_PROLOGUE,
  NoiseHandshake,
  type NoiseTransport,
} from "../../core/noise_e2ee.ts";
import { GENERAL_WORKSPACE_ID } from "../../core/types.ts";
import type { RuntimeEventBus } from "../event_bus.ts";
import type { MobileRpcRequest, MobileV1Router } from "./mobile_router.ts";

/** 1-byte outer wire frame discriminators shared identically with Swift `MangosteenTransport`. */
export const MOBILE_WIRE_PAIR_HS = 0x10;
export const MOBILE_WIRE_SESSION_HS = 0x11;
export const MOBILE_WIRE_TRANSPORT = 0x20;
export const MOBILE_WIRE_CONTROL_ERR = 0x7f;

/** Keep individual encrypted JSON chunks safely below Noise's 65,519-byte plaintext cap. */
const MAX_ENCRYPTED_JSON_BYTES = 48 * 1024;

export interface MobileConnectionSink {
  sendBinary(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface MobileChannelManagerDeps {
  runtimeId: string;
  instanceNonce: string;
  hubDir: string;
  identity: MobileIdentity;
  inviteStore: PairingInviteStore;
  router: MobileV1Router;
  eventBus: RuntimeEventBus;
  onPairingUpdate?: () => void;
}

interface ActiveMobileSession {
  id: string;
  sink: MobileConnectionSink;
  mode: "unknown" | "pair" | "session";
  handshake: NoiseHandshake | null;
  transport: NoiseTransport | null;
  client: MobileClientRecord | null;
  inviteId: string | null;
  eventUnsub: (() => void) | null;
  reqChunks: Map<string, { total: number; parts: Map<number, Buffer>; totalBytes: number }>;
  closed: boolean;
}

const MAX_CHUNKED_REQ_BYTES = 16 * 1024 * 1024;

function frameBinary(tag: number, payload: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(1 + payload.byteLength);
  out[0] = tag;
  Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, 1);
  return out;
}

function encodeControlError(code: string, message: string, details?: Record<string, unknown>): Buffer {
  const json = Buffer.from(JSON.stringify({ code, message, ...(details ? { details } : {}) }), "utf8");
  return frameBinary(MOBILE_WIRE_CONTROL_ERR, json);
}

/**
 * Manages Noise-encrypted mobile connections across both direct LAN WebSockets (`/ws/mobile`)
 * and virtual sessions multiplexed over the outbound Blind Relay tunnel.
 */
export class MobileChannelManager {
  private readonly deps: MobileChannelManagerDeps;
  private readonly sessions = new Map<string, ActiveMobileSession>();
  private nextSessionSeq = 0;

  constructor(deps: MobileChannelManagerDeps) {
    this.deps = deps;
  }

  openSession(sink: MobileConnectionSink): string {
    const id = `msess-${++this.nextSessionSeq}`;
    this.sessions.set(id, {
      id,
      sink,
      mode: "unknown",
      handshake: null,
      transport: null,
      client: null,
      inviteId: null,
      eventUnsub: null,
      reqChunks: new Map(),
      closed: false,
    });
    return id;
  }

  closeSession(sessionId: string): void {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    sess.closed = true;
    sess.eventUnsub?.();
    sess.eventUnsub = null;
    sess.reqChunks.clear();
    this.sessions.delete(sessionId);
  }

  getActiveClientSessionCount(clientId?: string): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (!s.client) continue;
      if (!clientId || s.client.id === clientId) count += 1;
    }
    return count;
  }

  /** Immediately sends an encrypted revocation notice and disconnects every socket owned by `clientId`. */
  revokeActiveClient(clientId: string, reason = "revoked_by_host"): number {
    let disconnected = 0;
    for (const sess of Array.from(this.sessions.values())) {
      if (sess.client?.id !== clientId) continue;
      disconnected += 1;
      try {
        if (sess.transport) {
          this.sendEncryptedJson(sess, { type: "auth_revoked", reason });
        }
      } catch {
        // Ignore send errors on closing sockets.
      }
      this.closeSession(sess.id);
      try {
        sess.sink.close(4001, "client revoked");
      } catch {
        // Ignore.
      }
    }
    return disconnected;
  }

  closeAll(): void {
    for (const sess of Array.from(this.sessions.values())) {
      this.closeSession(sess.id);
      try {
        sess.sink.close(1001, "server shutting down");
      } catch {
        // Ignore.
      }
    }
  }

  private sendEncryptedJson(sess: ActiveMobileSession, obj: Record<string, unknown>): void {
    if (sess.closed || !sess.transport) return;
    const raw = Buffer.from(JSON.stringify(obj), "utf8");
    if (raw.byteLength <= MAX_ENCRYPTED_JSON_BYTES) {
      const ct = sess.transport.encrypt(raw);
      sess.sink.sendBinary(frameBinary(MOBILE_WIRE_TRANSPORT, ct));
      return;
    }
    // Chunk oversized payloads (e.g. large Diff or Snapshot) cleanly inside Noise 64 KiB frame limit.
    const reqId = typeof obj.reqId === "string" ? obj.reqId : `chunk-${Date.now()}`;
    const chunkSize = 36 * 1024;
    const total = Math.ceil(raw.byteLength / chunkSize);
    for (let index = 0; index < total; index++) {
      const slice = raw.subarray(index * chunkSize, (index + 1) * chunkSize);
      const envelope = Buffer.from(
        JSON.stringify({
          type: "rpc_res_chunk",
          reqId,
          index,
          total,
          dataB64: slice.toString("base64"),
        }),
        "utf8",
      );
      const ct = sess.transport.encrypt(envelope);
      sess.sink.sendBinary(frameBinary(MOBILE_WIRE_TRANSPORT, ct));
    }
  }

  private failAndClose(
    sess: ActiveMobileSession,
    code: string,
    message: string,
    wsCode = 4000,
    details?: Record<string, unknown>,
  ): void {
    try {
      sess.sink.sendBinary(encodeControlError(code, message, details));
    } catch {
      // Ignore broken socket.
    }
    this.closeSession(sess.id);
    try {
      sess.sink.close(wsCode, code);
    } catch {
      // Ignore.
    }
  }

  async handleBinaryMessage(sessionId: string, rawData: Uint8Array | ArrayBuffer | Buffer): Promise<void> {
    const sess = this.sessions.get(sessionId);
    if (!sess || sess.closed) return;

    const buf =
      rawData instanceof ArrayBuffer
        ? Buffer.from(rawData)
        : Buffer.isBuffer(rawData)
          ? rawData
          : Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength);

    if (buf.byteLength < 1) {
      this.failAndClose(sess, "invalid_frame", "空二进制帧", 1002);
      return;
    }

    const tag = buf[0]!;
    const body = buf.subarray(1);

    try {
      if (tag === MOBILE_WIRE_PAIR_HS) {
        await this.handlePairingHandshake(sess, body);
        return;
      }
      if (tag === MOBILE_WIRE_SESSION_HS) {
        await this.handleSessionHandshake(sess, body);
        return;
      }
      if (tag === MOBILE_WIRE_TRANSPORT) {
        await this.handleTransportMessage(sess, body);
        return;
      }
      this.failAndClose(sess, "invalid_frame", `未知帧类型: 0x${tag.toString(16)}`, 1002);
    } catch (err) {
      const code = err instanceof MangosteenError ? err.code : "handshake_failed";
      const message = err instanceof Error ? err.message : String(err);
      const details = err instanceof MangosteenError ? err.details : undefined;
      this.failAndClose(sess, code, message, 4003, details);
    }
  }

  private async handlePairingHandshake(sess: ActiveMobileSession, body: Buffer): Promise<void> {
    if (sess.mode === "session") {
      throw new MangosteenError("invalid_transition", "会话通道不允许切换为配对握手");
    }
    if (sess.mode === "unknown") {
      sess.mode = "pair";
      sess.handshake = new NoiseHandshake({
        pattern: "XX",
        role: "responder",
        localStatic: this.deps.identity.keyPair,
        prologue: MANGOSTEEN_NOISE_PROLOGUE,
      });

      // Step 1: read -> e (payload contains { inviteId, clientName })
      const step1 = sess.handshake.readMessage(body);
      let meta: { inviteId?: string; clientName?: string } = {};
      try {
        meta = JSON.parse(step1.payload.toString("utf8")) as { inviteId?: string; clientName?: string };
      } catch {
        throw new MangosteenError("invalid_input", "配对握手首包格式无效");
      }
      const inviteId = typeof meta.inviteId === "string" ? meta.inviteId.trim() : "";
      const invite = inviteId ? this.deps.inviteStore.getInvite(inviteId) : null;
      if (!invite) {
        throw new MangosteenError("not_found", "配对邀请不存在或已清理", { reason: "invite_not_found" });
      }
      if (invite.status === "expired") {
        throw new MangosteenError("conflict", "配对邀请已过期，请在电脑端重新生成二维码", { reason: "invite_expired" });
      }
      if (invite.status !== "waiting_scan") {
        throw new MangosteenError("conflict", "该配对邀请已被使用或取消，无法重复使用", { reason: "invite_used" });
      }
      sess.inviteId = inviteId;

      // Step 2: write <- e, ee, s, es
      const respPayload = Buffer.from(
        JSON.stringify({
          runtimeId: this.deps.runtimeId,
          hostName: os.hostname() || "Mangosteen",
        }),
        "utf8",
      );
      const step2 = sess.handshake.writeMessage(respPayload);
      sess.sink.sendBinary(frameBinary(MOBILE_WIRE_PAIR_HS, step2.message));
      return;
    }

    // Step 3: read -> s, se -> finalize Noise_XX and derive 6-digit SAS code
    if (!sess.handshake || sess.transport || !sess.inviteId) {
      throw new MangosteenError("invalid_transition", "配对握手状态异常");
    }
    const step3 = sess.handshake.readMessage(body);
    if (!step3.transport) {
      throw new MangosteenError("execution_failed", "配对握手未完成");
    }
    sess.transport = step3.transport;

    let clientInfo: { clientName?: string } = {};
    try {
      clientInfo = JSON.parse(step3.payload.toString("utf8")) as { clientName?: string };
    } catch {
      clientInfo = {};
    }

    const sasCode = sess.transport.sasCode();
    const decisionPromise = this.deps.inviteStore.claimForApproval(sess.inviteId, {
      clientPublicKey: sess.transport.remoteStaticPublicKey,
      clientName: clientInfo.clientName || "iPhone",
      sasCode,
    });
    this.deps.onPairingUpdate?.();

    const invite = this.deps.inviteStore.getInvite(sess.inviteId);
    this.sendEncryptedJson(sess, {
      type: "pair_waiting",
      inviteId: sess.inviteId,
      sasCode,
      defaultPolicy: invite?.defaultPolicy ?? null,
    });

    const decision = await decisionPromise;
    if (sess.closed) return;
    if (decision.approved) {
      this.sendEncryptedJson(sess, {
        type: "pair_approved",
        clientId: decision.client.id,
        runtimeId: this.deps.runtimeId,
        hostName: os.hostname() || "Mangosteen",
        policy: decision.client.policy,
      });
      this.closeSession(sess.id);
      try {
        sess.sink.close(1000, "paired");
      } catch {
        // Ignore.
      }
    } else {
      this.sendEncryptedJson(sess, {
        type: "pair_rejected",
        reason: decision.reason,
      });
      this.closeSession(sess.id);
      try {
        sess.sink.close(4002, decision.reason);
      } catch {
        // Ignore.
      }
    }
  }

  private async handleSessionHandshake(sess: ActiveMobileSession, body: Buffer): Promise<void> {
    if (sess.mode !== "unknown") {
      throw new MangosteenError("invalid_transition", "会话握手不能重复发起");
    }
    sess.mode = "session";
    const hs = new NoiseHandshake({
      pattern: "IK",
      role: "responder",
      localStatic: this.deps.identity.keyPair,
      prologue: MANGOSTEEN_NOISE_PROLOGUE,
    });
    sess.handshake = hs;

    // Noise_IK msg 1: -> e, es, s, ss (authenticates client static pubkey in 1 message!)
    hs.readMessage(body);
    const clientPub = hs.remoteStaticPublicKey;
    if (!clientPub) {
      throw new MangosteenError("forbidden", "缺少客户端身份公钥");
    }

    const client = findPairedMobileClientByPublicKey(clientPub, this.deps.hubDir);
    if (!client) {
      this.failAndClose(sess, "client_revoked", "此设备未配对或已被电脑撤销访问权限", 4001);
      return;
    }

    const ackPayload = Buffer.from(
      JSON.stringify({
        runtimeId: this.deps.runtimeId,
        instanceNonce: this.deps.instanceNonce,
        hostName: os.hostname() || "Mangosteen",
        clientId: client.id,
        policy: client.policy,
        currentSeq: this.deps.eventBus.getCurrentSeq(),
      }),
      "utf8",
    );
    const step2 = hs.writeMessage(ackPayload);
    if (!step2.transport) {
      throw new MangosteenError("execution_failed", "Noise_IK 会话建立失败");
    }

    sess.transport = step2.transport;
    sess.client = client;
    sess.sink.sendBinary(frameBinary(MOBILE_WIRE_SESSION_HS, step2.message));
    void touchMobileClientLastSeen(client.id, this.deps.hubDir).catch(() => {});
  }

  private async handleTransportMessage(sess: ActiveMobileSession, body: Buffer): Promise<void> {
    if (sess.mode !== "session" || !sess.transport || !sess.client) {
      throw new MangosteenError("forbidden", "尚未完成 Noise 认证握手");
    }

    // Re-check revocation on every incoming encrypted frame so revoking on disk takes effect immediately.
    const latestClient = findPairedMobileClientByPublicKey(sess.client.publicKeyB64, this.deps.hubDir);
    if (!latestClient) {
      this.revokeActiveClient(sess.client.id, "revoked_by_host");
      return;
    }
    sess.client = latestClient;

    const plaintext = sess.transport.decrypt(body);
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(plaintext.toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new MangosteenError("invalid_input", "解密后的消息不是合法 JSON");
    }

    if (msg.type === "ping") {
      this.sendEncryptedJson(sess, {
        type: "pong",
        ts: Date.now(),
        ...(msg.ts !== undefined ? { echoTs: msg.ts } : {}),
      });
      return;
    }

    if (msg.type === "stream_resume") {
      const requestedNonce = typeof msg.instanceNonce === "string" ? msg.instanceNonce : null;
      const sinceSeq = typeof msg.sinceSeq === "number" ? msg.sinceSeq : null;
      this.attachEventStream(sess, latestClient, requestedNonce, sinceSeq);
      return;
    }

    if (msg.type === "rpc_req_chunk") {
      const reqId = typeof msg.reqId === "string" ? msg.reqId : "";
      const index = typeof msg.index === "number" ? msg.index : -1;
      const total = typeof msg.total === "number" ? msg.total : 0;
      const dataB64 = typeof msg.dataB64 === "string" ? msg.dataB64 : "";
      if (!reqId || index < 0 || total <= 0 || total > 512 || index >= total) {
        throw new MangosteenError("invalid_input", "无效的分块请求帧");
      }
      const chunkBytes = Buffer.from(dataB64, "base64");
      let entry = sess.reqChunks.get(reqId);
      if (!entry) {
        entry = { total, parts: new Map(), totalBytes: 0 };
        sess.reqChunks.set(reqId, entry);
      }
      if (!entry.parts.has(index)) {
        entry.totalBytes += chunkBytes.byteLength;
        if (entry.totalBytes > MAX_CHUNKED_REQ_BYTES) {
          sess.reqChunks.delete(reqId);
          throw new MangosteenError("payload_too_large", "分块请求总大小超过上限");
        }
        entry.parts.set(index, chunkBytes);
      }
      if (entry.parts.size === entry.total) {
        sess.reqChunks.delete(reqId);
        const ordered: Buffer[] = [];
        for (let i = 0; i < entry.total; i++) {
          const part = entry.parts.get(i);
          if (!part) throw new MangosteenError("invalid_input", "分块请求缺少片段");
          ordered.push(part);
        }
        const assembled = JSON.parse(Buffer.concat(ordered).toString("utf8")) as Record<string, unknown>;
        if (assembled.type === "rpc_req") {
          const rpcReq: MobileRpcRequest = {
            reqId: typeof assembled.reqId === "string" ? assembled.reqId : reqId,
            method: typeof assembled.method === "string" ? assembled.method : "GET",
            path: typeof assembled.path === "string" ? assembled.path : "",
            ...(typeof assembled.idempotencyKey === "string" ? { idempotencyKey: assembled.idempotencyKey } : {}),
            ...(assembled.body !== undefined ? { body: assembled.body } : {}),
          };
          const res = await this.deps.router.dispatch(latestClient, rpcReq);
          if (!sess.closed) {
            this.sendEncryptedJson(sess, {
              type: "rpc_res",
              reqId: res.reqId,
              status: res.status,
              body: res.body,
              ...(res.replayed ? { replayed: true } : {}),
            });
          }
        }
      }
      return;
    }

    if (msg.type === "rpc_req") {
      const rpcReq: MobileRpcRequest = {
        reqId: typeof msg.reqId === "string" ? msg.reqId : `req-${Date.now()}`,
        method: typeof msg.method === "string" ? msg.method : "GET",
        path: typeof msg.path === "string" ? msg.path : "",
        ...(typeof msg.idempotencyKey === "string" ? { idempotencyKey: msg.idempotencyKey } : {}),
        ...(msg.body !== undefined ? { body: msg.body } : {}),
      };
      const res = await this.deps.router.dispatch(latestClient, rpcReq);
      if (!sess.closed) {
        this.sendEncryptedJson(sess, {
          type: "rpc_res",
          reqId: res.reqId,
          status: res.status,
          body: res.body,
          ...(res.replayed ? { replayed: true } : {}),
        });
      }
      return;
    }
  }

  private attachEventStream(
    sess: ActiveMobileSession,
    client: MobileClientRecord,
    requestedNonce: string | null,
    sinceSeq: number | null,
  ): void {
    sess.eventUnsub?.();
    sess.eventUnsub = null;

    const filter = {
      scope: "local" as const,
      predicate: (event: Record<string, unknown>) => {
        if (event.type === "web.reload" || event.type === "mangosteen.reload_ui" || event.type === "channel.updated") {
          return false;
        }
        const pid = typeof event.projectId === "string" && event.projectId ? event.projectId : null;
        if (pid && !isProjectAllowedForMobileClient(client, pid)) {
          return false;
        }
        if (pid === null && event.root && !isProjectAllowedForMobileClient(client, GENERAL_WORKSPACE_ID)) {
          return false;
        }
        return true;
      },
    };

    if (requestedNonce && requestedNonce !== this.deps.instanceNonce) {
      this.sendEncryptedJson(sess, {
        type: "stream_resync",
        reason: "runtime_restarted",
        instanceNonce: this.deps.instanceNonce,
        currentSeq: this.deps.eventBus.getCurrentSeq(),
      });
    } else if (sinceSeq !== null) {
      const replay = this.deps.eventBus.replaySince(sinceSeq, filter);
      if (!replay.ok) {
        this.sendEncryptedJson(sess, {
          type: "stream_resync",
          reason: "window_exceeded",
          instanceNonce: this.deps.instanceNonce,
          currentSeq: replay.currentSeq,
        });
      } else {
        for (const item of replay.events) {
          this.sendEncryptedJson(sess, {
            type: "stream_event",
            seq: item.seq,
            instanceNonce: this.deps.instanceNonce,
            event: item.event,
          });
        }
        this.sendEncryptedJson(sess, {
          type: "stream_caught_up",
          instanceNonce: this.deps.instanceNonce,
          currentSeq: replay.currentSeq,
        });
      }
    }

    sess.eventUnsub = this.deps.eventBus.subscribe(filter, (event) => {
      if (sess.closed) return;
      try {
        this.sendEncryptedJson(sess, {
          type: "stream_event",
          ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
          instanceNonce: this.deps.instanceNonce,
          event,
        });
      } catch {
        this.closeSession(sess.id);
      }
    });
  }
}
