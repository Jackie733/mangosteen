import { afterEach, describe, expect, test } from "bun:test";
import { createDecipheriv } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initProject } from "../../src/core/engine.ts";
import { computeRelayMailboxId, parsePairingUri } from "../../src/core/mobile_auth.ts";
import {
  fromBase64Url,
  generateX25519KeyPair,
  MANGOSTEEN_NOISE_PROLOGUE,
  NoiseHandshake,
  type NoiseTransport,
  type X25519KeyPair,
} from "../../src/core/noise_e2ee.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";
import {
  MOBILE_WIRE_CONTROL_ERR,
  MOBILE_WIRE_PAIR_HS,
  MOBILE_WIRE_SESSION_HS,
  MOBILE_WIRE_TRANSPORT,
} from "../../src/server/mobile/mobile_channel.ts";
import { startBlindRelayServer, type BlindRelayHandle } from "../../services/relay/src/index.ts";

const cleanupCallbacks: Array<() => void> = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupCallbacks.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  while (cleanupCallbacks.length > 0) {
    try {
      cleanupCallbacks.pop()!();
    } catch {
      // Ignore cleanup errors.
    }
  }
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
});

function tagFrame(tag: number, body: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(1 + body.byteLength);
  out[0] = tag;
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(out, 1);
  return out;
}

/** Minimal test WebSocket binary frame queue mirroring the Swift iOS transport client. */
class TestBinaryWs {
  readonly ws: WebSocket;
  private readonly queue: Buffer[] = [];
  private readonly waiters: Array<(buf: Buffer) => void> = [];
  private closedResolve!: (info: { code: number; reason: string }) => void;
  readonly closed: Promise<{ code: number; reason: string }>;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.closed = new Promise((resolve) => {
      this.closedResolve = resolve;
    });
    ws.addEventListener("message", (ev) => {
      const buf =
        ev.data instanceof ArrayBuffer
          ? Buffer.from(ev.data)
          : Buffer.isBuffer(ev.data)
            ? ev.data
            : Buffer.from(String(ev.data), "utf8");
      const waiter = this.waiters.shift();
      if (waiter) waiter(buf);
      else this.queue.push(buf);
    });
    ws.addEventListener("close", (ev) => {
      this.closedResolve({ code: ev.code, reason: ev.reason });
    });
  }

  static connect(url: string): Promise<TestBinaryWs> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      const client = new TestBinaryWs(ws);
      ws.addEventListener("open", () => resolve(client), { once: true });
      ws.addEventListener("error", () => reject(new Error(`WS connect failed: ${url}`)), { once: true });
    });
  }

  send(buf: Buffer): void {
    this.ws.send(buf);
  }

  nextFrame(timeoutMs = 5_000): Promise<Buffer> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS binary frame")), timeoutMs);
      this.waiters.push((buf) => {
        clearTimeout(timer);
        resolve(buf);
      });
    });
  }

  close(): void {
    try {
      this.ws.close(1000, "test done");
    } catch {
      // Ignore.
    }
  }
}

async function openNoiseIkSession(
  wsUrl: string,
  clientKeys: X25519KeyPair,
  serverPubKey: Buffer,
): Promise<{
  ws: TestBinaryWs;
  transport: NoiseTransport;
  ack: Record<string, unknown>;
  rpc: (method: string, routePath: string, opts?: { body?: unknown; idempotencyKey?: string }) => Promise<Record<string, unknown>>;
  recvEncrypted: () => Promise<Record<string, unknown>>;
  sendEncrypted: (obj: Record<string, unknown>) => void;
}> {
  const ws = await TestBinaryWs.connect(wsUrl);
  const hs = new NoiseHandshake({
    pattern: "IK",
    role: "initiator",
    localStatic: clientKeys,
    remoteStaticPublicKey: serverPubKey,
    prologue: MANGOSTEEN_NOISE_PROLOGUE,
  });

  const m1 = hs.writeMessage(Buffer.from(JSON.stringify({ appVersion: "0.1.0", deviceName: "Test iPhone" })));
  ws.send(tagFrame(MOBILE_WIRE_SESSION_HS, m1.message));

  const reply = await ws.nextFrame();
  if (reply[0] === MOBILE_WIRE_CONTROL_ERR) {
    const errObj = JSON.parse(reply.subarray(1).toString("utf8")) as { code: string; message: string };
    ws.close();
    throw new Error(`HANDSHAKE_REJECTED:${errObj.code}:${errObj.message}`);
  }
  expect(reply[0]).toBe(MOBILE_WIRE_SESSION_HS);
  const r2 = hs.readMessage(reply.subarray(1));
  const transport = r2.transport!;
  const ack = JSON.parse(r2.payload.toString("utf8")) as Record<string, unknown>;

  let reqSeq = 0;
  const sendEncrypted = (obj: Record<string, unknown>) => {
    const ct = transport.encrypt(Buffer.from(JSON.stringify(obj), "utf8"));
    ws.send(tagFrame(MOBILE_WIRE_TRANSPORT, ct));
  };
  const recvEncrypted = async (): Promise<Record<string, unknown>> => {
    const frame = await ws.nextFrame();
    expect(frame[0]).toBe(MOBILE_WIRE_TRANSPORT);
    const pt = transport.decrypt(frame.subarray(1));
    return JSON.parse(pt.toString("utf8")) as Record<string, unknown>;
  };
  const rpc = async (method: string, routePath: string, opts?: { body?: unknown; idempotencyKey?: string }) => {
    const reqId = `r-${++reqSeq}`;
    sendEncrypted({
      type: "rpc_req",
      reqId,
      method,
      path: routePath,
      ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      ...(opts?.body !== undefined ? { body: opts.body } : {}),
    });
    const chunks: string[] = [];
    while (true) {
      const msg = await recvEncrypted();
      if (msg.type === "rpc_res" && msg.reqId === reqId) return msg;
      if (msg.type === "rpc_res_chunk" && msg.reqId === reqId) {
        chunks[msg.index as number] = Buffer.from(String(msg.dataB64), "base64").toString("utf8");
        if (chunks.filter(Boolean).length === (msg.total as number)) {
          return JSON.parse(chunks.join("")) as Record<string, unknown>;
        }
      }
    }
  };

  return { ws, transport, ack, rpc, recvEncrypted, sendEncrypted };
}

describe("Mobile E2EE end-to-end (LAN + Blind Relay + Idempotency + Seq Replay + Bark + Revocation)", () => {
  test("full lifecycle from QR Noise_XX pairing through Relay, permissions, idempotency, Bark E2EE, and revocation", async () => {
    const hubDir = makeTempDir("mgs-mobile-hub-");
    const projADir = makeTempDir("mgs-proj-a-");
    const projBDir = makeTempDir("mgs-proj-b-");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    await initProject(projADir, { name: "AlphaRepo", privacyMode: "local" });
    await initProject(projBDir, { name: "SecretRepo", privacyMode: "local" });
    const regA = registerHubProject(projADir, { name: "AlphaRepo", activate: true }).project;
    const regB = registerHubProject(projBDir, { name: "SecretRepo", activate: false }).project;

    // 1. Start standalone Blind Relay with token
    const relay: BlindRelayHandle = startBlindRelayServer({ port: 0, hostname: "127.0.0.1", relayToken: "relay-sec-99" });
    cleanupCallbacks.push(() => relay.stop());

    // Capture Bark pushes
    const barkRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const barkFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      barkRequests.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ code: 200, message: "success" }), { status: 200 });
    }) as unknown as typeof fetch;

    // 2. Start Mangosteen Runtime
    const server: MangosteenServerHandle = await startMangosteenServer({
      root: projADir,
      port: 0,
      hostname: "127.0.0.1",
      hubMode: true,
      barkFetchImpl: barkFetch,
    });
    cleanupCallbacks.push(() => server.stop());

    const barkEncKey = Buffer.alloc(32, 0x42).toString("base64url");
    // Configure relay & Bark via local admin API
    const cfgRes = await fetch(`${server.url}/api/hub/mobile/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        relayUrl: relay.wsBaseUrl,
        relayToken: "relay-sec-99",
        bark: {
          enabled: true,
          serverUrl: "https://bark.local.test",
          deviceKey: "bark-dev-01",
          encryptionKeyB64: barkEncKey,
        },
      }),
    });
    expect(cfgRes.status).toBe(200);
    const mobileStatus = (await cfgRes.json()) as { runtimeId: string; publicKeyB64: string; mailboxId: string };
    expect(mobileStatus.mailboxId).toBe(computeRelayMailboxId(mobileStatus.runtimeId, mobileStatus.publicKeyB64));

    // Wait briefly for Runtime outbound connection to register mailbox on Blind Relay
    for (let i = 0; i < 120 && relay.stats().onlineMailboxes === 0; i++) {
      await Bun.sleep(25);
    }
    expect(relay.stats().onlineMailboxes).toBe(1);

    // 3. Create pairing invite (only allowing AlphaRepo, no Git deliver)
    const invRes = await fetch(`${server.url}/api/hub/mobile/invites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        policy: {
          projectScope: "allowlist",
          allowedProjectIds: [regA.id],
          canChat: true,
          canElicit: true,
          canDeliver: false,
        },
      }),
    });
    expect(invRes.status).toBe(201);
    const { invite } = (await invRes.json()) as { invite: { inviteId: string; uri: string } };
    const parsedUri = parsePairingUri(invite.uri);
    expect(parsedUri.runtimeId).toBe(mobileStatus.runtimeId);

    // 4. Perform Noise_XX pairing over the Blind Relay (proving 5G E2EE pairing!)
    const iphoneKeys = generateX25519KeyPair();
    const relayClientUrl = `${relay.wsBaseUrl}/client?mailbox=${mobileStatus.mailboxId}&token=relay-sec-99`;
    const pairWs = await TestBinaryWs.connect(relayClientUrl);
    cleanupCallbacks.push(() => pairWs.close());

    const pairHs = new NoiseHandshake({
      pattern: "XX",
      role: "initiator",
      localStatic: iphoneKeys,
      prologue: MANGOSTEEN_NOISE_PROLOGUE,
    });
    const pm1 = pairHs.writeMessage(Buffer.from(JSON.stringify({ inviteId: parsedUri.inviteId, clientName: "Jackie iPhone" })));
    pairWs.send(tagFrame(MOBILE_WIRE_PAIR_HS, pm1.message));

    const pf2 = await pairWs.nextFrame();
    expect(pf2[0]).toBe(MOBILE_WIRE_PAIR_HS);
    pairHs.readMessage(pf2.subarray(1));
    // Verify server static pubkey matches QR code rpk (anti-MITM!)
    expect(pairHs.remoteStaticPublicKey?.equals(parsedUri.runtimePublicKey)).toBe(true);

    const pm3 = pairHs.writeMessage(Buffer.from(JSON.stringify({ clientName: "Jackie iPhone" })));
    pairWs.send(tagFrame(MOBILE_WIRE_PAIR_HS, pm3.message));
    const pairTx = pm3.transport!;

    const waitingFrame = await pairWs.nextFrame();
    expect(waitingFrame[0]).toBe(MOBILE_WIRE_TRANSPORT);
    const waitingMsg = JSON.parse(pairTx.decrypt(waitingFrame.subarray(1)).toString("utf8")) as {
      type: string;
      sasCode: string;
    };
    expect(waitingMsg.type).toBe("pair_waiting");
    expect(waitingMsg.sasCode).toBe(pairTx.sasCode());

    // Host verifies SAS matches and approves
    const approveRes = await fetch(`${server.url}/api/hub/mobile/invites/${parsedUri.inviteId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(approveRes.status).toBe(200);
    const { client: pairedClient } = (await approveRes.json()) as { client: { id: string } };

    const approvedFrame = await pairWs.nextFrame();
    const approvedMsg = JSON.parse(pairTx.decrypt(approvedFrame.subarray(1)).toString("utf8")) as {
      type: string;
      clientId: string;
    };
    expect(approvedMsg.type).toBe("pair_approved");
    expect(approvedMsg.clientId).toBe(pairedClient.id);
    pairWs.close();

    // 5. Connect via Noise_IK over Direct LAN `/ws/mobile`
    const lanWsUrl = `${server.url.replace("http://", "ws://")}/ws/mobile`;
    const session = await openNoiseIkSession(lanWsUrl, iphoneKeys, parsedUri.runtimePublicKey);
    cleanupCallbacks.push(() => session.ws.close());
    expect(session.ack.clientId).toBe(pairedClient.id);

    // Snapshot respects project allowlist (AlphaRepo visible, SecretRepo hidden!)
    const snap = await session.rpc("GET", "/v1/snapshot");
    expect(snap.status).toBe(200);
    const snapBody = snap.body as { projects: Array<{ id: string }>; currentSeq: number };
    expect(snapBody.projects.map((p) => p.id)).toEqual([regA.id]);

    // Unauthorized project, admin surface, terminal, and delivery must all be blocked
    const unauthProj = await session.rpc("GET", `/v1/projects/${regB.id}/tasks`);
    expect(unauthProj.status).toBe(403);
    const adminBlocked = await session.rpc("GET", "/v1/hub/acp-agents");
    expect(adminBlocked.status).toBe(501);
    const termBlocked = await session.rpc("POST", `/v1/projects/${regA.id}/tasks/task-abcdef12/terminals`);
    expect(termBlocked.status).toBe(501);

    // Create task with mandatory Idempotency-Key (replaying identical key returns cached response without duplicate task!)
    const idempKey = "mobile-create-task-001";
    const created1 = await session.rpc("POST", `/v1/projects/${regA.id}/tasks`, {
      idempotencyKey: idempKey,
      body: { title: "iOS 端创建任务", useWorktree: false },
    });
    expect(created1.status).toBe(201);
    const taskId = ((created1.body as { detail: { state: { id: string } } }).detail.state.id);

    const createdReplay = await session.rpc("POST", `/v1/projects/${regA.id}/tasks`, {
      idempotencyKey: idempKey,
      body: { title: "iOS 端创建任务", useWorktree: false },
    });
    expect(createdReplay.status).toBe(201);
    expect(createdReplay.replayed).toBe(true);
    expect(((createdReplay.body as { detail: { state: { id: string } } }).detail.state.id)).toBe(taskId);

    // Reusing same Idempotency-Key with different payload returns 409 conflict
    const mismatch = await session.rpc("POST", `/v1/projects/${regA.id}/tasks`, {
      idempotencyKey: idempKey,
      body: { title: "篡改后的标题", useWorktree: false },
    });
    expect(mismatch.status).toBe(409);

    // Idempotency receipt lookup works
    const receiptRes = await session.rpc("GET", `/v1/idempotency/${idempKey}`);
    expect(receiptRes.status).toBe(200);
    expect((receiptRes.body as { found: boolean; state: string }).found).toBe(true);

    // Test chunked request upload (`POST /v1/uploads` > 48 KiB over Noise 64 KiB frame limit)
    const bigPngBytes = Buffer.alloc(60 * 1024, 0xab);
    const bigPayloadObj = {
      type: "rpc_req",
      reqId: "r-chunk-upload",
      method: "POST",
      path: "/v1/uploads",
      body: {
        files: [{ name: "screenshot.png", dataB64: bigPngBytes.toString("base64") }],
      },
    };
    const bigRaw = Buffer.from(JSON.stringify(bigPayloadObj), "utf8");
    const chunkSlice = 28 * 1024;
    const totalChunks = Math.ceil(bigRaw.byteLength / chunkSlice);
    expect(totalChunks).toBeGreaterThan(2);
    for (let idx = 0; idx < totalChunks; idx++) {
      session.sendEncrypted({
        type: "rpc_req_chunk",
        reqId: "r-chunk-upload",
        index: idx,
        total: totalChunks,
        dataB64: bigRaw.subarray(idx * chunkSlice, (idx + 1) * chunkSlice).toString("base64"),
      });
    }
    const uploadRes = await session.recvEncrypted();
    expect(uploadRes.type).toBe("rpc_res");
    expect(uploadRes.reqId).toBe("r-chunk-upload");
    expect(uploadRes.status).toBe(201);
    expect(((uploadRes.body as { attachments: Array<{ id: string }> }).attachments)).toHaveLength(1);

    // Notification preferences read/update without exposing Bark keys
    const notifGet = await session.rpc("GET", "/v1/notifications/preferences");
    expect(notifGet.status).toBe(200);
    expect((notifGet.body as { barkConfigured: boolean; barkEncrypted: boolean }).barkConfigured).toBe(true);
    const notifPut = await session.rpc("PUT", "/v1/notifications/preferences", {
      body: { finished: true },
    });
    expect(notifPut.status).toBe(200);
    expect((notifPut.body as { categories: { finished: boolean } }).categories.finished).toBe(true);

    // Read-only sandbox preview status
    const previewRes = await session.rpc("GET", `/v1/projects/${regA.id}/tasks/${taskId}/preview`);
    expect(previewRes.status).toBe(200);
    expect((previewRes.body as { preview: { state: string } }).preview.state).toBe("idle");

    // Delivery blocked because client policy has canDeliver: false
    const deliverBlocked = await session.rpc("POST", `/v1/projects/${regA.id}/tasks/${taskId}/deliver/merge`, {
      idempotencyKey: "mobile-deliver-001",
      body: {},
    });
    expect(deliverBlocked.status).toBe(403);

    // Test Bark E2EE push encryption & desensitization
    const barkTestRes = await fetch(`${server.url}/api/hub/mobile/bark/test`, { method: "POST" });
    expect(barkTestRes.status).toBe(200);
    expect(barkRequests).toHaveLength(1);
    const pushed = barkRequests[0]!.body;
    expect(typeof pushed.ciphertext).toBe("string");
    expect(typeof pushed.iv).toBe("string");
    // Wire body contains NO plaintext title/body/url
    expect(pushed.title).toBeUndefined();
    expect(pushed.body).toBeUndefined();
    expect(pushed.url).toBeUndefined();
    // Decrypt with shared AES-256-GCM key to verify Bark NSE compatibility
    const ctBuf = Buffer.from(String(pushed.ciphertext), "base64");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      fromBase64Url(barkEncKey),
      Buffer.from(String(pushed.iv), "ascii"),
      { authTagLength: 16 },
    );
    decipher.setAuthTag(ctBuf.subarray(ctBuf.byteLength - 16));
    const decryptedBark = JSON.parse(
      Buffer.concat([decipher.update(ctBuf.subarray(0, ctBuf.byteLength - 16)), decipher.final()]).toString("utf8"),
    ) as { title: string; body: string; url: string };
    expect(decryptedBark.title).toBe("Mangosteen");
    expect(decryptedBark.body).not.toContain("AlphaRepo");
    expect(decryptedBark.url).toContain(`mangosteen://open?v=1&rid=${mobileStatus.runtimeId}`);

    // 6. Test seq replay via stream_resume after disconnect
    const seqBefore = (await session.rpc("GET", "/v1/snapshot")).body as { currentSeq: number };
    session.sendEncrypted({ type: "stream_resume", instanceNonce: session.ack.instanceNonce, sinceSeq: 0 });
    let sawCaughtUp = false;
    let replayedEvents = 0;
    for (let i = 0; i < 20; i++) {
      const ev = await session.recvEncrypted();
      if (ev.type === "stream_event") replayedEvents += 1;
      if (ev.type === "stream_caught_up") {
        sawCaughtUp = true;
        break;
      }
    }
    expect(sawCaughtUp).toBe(true);
    expect(replayedEvents).toBeGreaterThanOrEqual(1);
    expect(seqBefore.currentSeq).toBeGreaterThanOrEqual(1);

    // 7. Instant revocation disconnects active session and blocks reconnection over both LAN and Relay
    const revokeRes = await fetch(`${server.url}/api/hub/mobile/clients/${pairedClient.id}`, { method: "DELETE" });
    expect(revokeRes.status).toBe(200);
    const revokeJson = (await revokeRes.json()) as { revoked: boolean; disconnectedSessions: number };
    expect(revokeJson.revoked).toBe(true);
    expect(revokeJson.disconnectedSessions).toBe(1);

    const revokedNotice = await session.recvEncrypted();
    expect(revokedNotice.type).toBe("auth_revoked");
    const closeInfo = await session.ws.closed;
    expect(closeInfo.code).toBe(4001);

    // Subsequent Noise_IK reconnect over BOTH LAN and Blind Relay must be rejected
    await expect(openNoiseIkSession(lanWsUrl, iphoneKeys, parsedUri.runtimePublicKey)).rejects.toThrow(
      /HANDSHAKE_REJECTED:client_revoked/,
    );
    await expect(openNoiseIkSession(relayClientUrl, iphoneKeys, parsedUri.runtimePublicKey)).rejects.toThrow(
      /HANDSHAKE_REJECTED:client_revoked/,
    );
  });
});
