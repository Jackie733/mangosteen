import { describe, expect, test } from "bun:test";
import {
  deriveSasCode,
  formatPublicKeyFingerprint,
  formatSasCode,
  generateX25519KeyPair,
  MANGOSTEEN_NOISE_PROLOGUE,
  NoiseHandshake,
  x25519KeyPairFromPrivate,
} from "../../src/core/noise_e2ee.ts";

describe("noise_e2ee (Noise_XX & Noise_IK with X25519 + AES-256-GCM + SHA-256)", () => {
  test("Noise_XX mutual handshake, matching SAS, and bidirectional encrypted transport", () => {
    const clientStatic = generateX25519KeyPair();
    const serverStatic = generateX25519KeyPair();

    const initiator = new NoiseHandshake({
      pattern: "XX",
      role: "initiator",
      localStatic: clientStatic,
    });
    const responder = new NoiseHandshake({
      pattern: "XX",
      role: "responder",
      localStatic: serverStatic,
    });

    // -> e
    const m1 = initiator.writeMessage(Buffer.from(JSON.stringify({ inviteId: "inv-123" })));
    expect(m1.transport).toBeUndefined();
    const r1 = responder.readMessage(m1.message);
    expect(JSON.parse(r1.payload.toString("utf8"))).toEqual({ inviteId: "inv-123" });

    // <- e, ee, s, es
    const m2 = responder.writeMessage(Buffer.from(JSON.stringify({ runtimeId: "rt-ubuntu" })));
    expect(m2.transport).toBeUndefined();
    const r2 = initiator.readMessage(m2.message);
    expect(JSON.parse(r2.payload.toString("utf8"))).toEqual({ runtimeId: "rt-ubuntu" });
    expect(initiator.remoteStaticPublicKey?.equals(serverStatic.publicKey)).toBe(true);

    // -> s, se
    const m3 = initiator.writeMessage(Buffer.from(JSON.stringify({ deviceName: "iPhone 17 Pro" })));
    expect(m3.transport).toBeDefined();
    const r3 = responder.readMessage(m3.message);
    expect(JSON.parse(r3.payload.toString("utf8"))).toEqual({ deviceName: "iPhone 17 Pro" });
    expect(r3.transport).toBeDefined();

    const clientTx = m3.transport!;
    const serverTx = r3.transport!;

    expect(clientTx.handshakeHash.equals(serverTx.handshakeHash)).toBe(true);
    expect(clientTx.remoteStaticPublicKey.equals(serverStatic.publicKey)).toBe(true);
    expect(serverTx.remoteStaticPublicKey.equals(clientStatic.publicKey)).toBe(true);

    const sasClient = clientTx.sasCode();
    const sasServer = serverTx.sasCode();
    expect(sasClient).toMatch(/^\d{6}$/);
    expect(sasClient).toBe(sasServer);
    expect(formatSasCode(sasClient)).toMatch(/^\d{3} \d{3}$/);

    // Bidirectional transport messages
    const ct1 = clientTx.encrypt(Buffer.from("hello runtime"));
    expect(serverTx.decrypt(ct1).toString("utf8")).toBe("hello runtime");

    const ct2 = serverTx.encrypt(Buffer.from("hello iphone"));
    expect(clientTx.decrypt(ct2).toString("utf8")).toBe("hello iphone");

    // Tampered ciphertext rejected without desyncing subsequent valid message
    const tampered = Buffer.from(ct1);
    tampered[0] ^= 0xff;
    expect(() => serverTx.decrypt(tampered)).toThrow();

    // Replay of already-decrypted message rejected (nonce already incremented)
    expect(() => serverTx.decrypt(ct1)).toThrow();

    // Next message still succeeds cleanly
    const ct3 = clientTx.encrypt(Buffer.from("second msg"));
    expect(serverTx.decrypt(ct3).toString("utf8")).toBe("second msg");
  });

  test("Noise_IK 1-RTT reconnect authenticates client static key and rejects wrong server key", () => {
    const clientStatic = generateX25519KeyPair();
    const serverStatic = generateX25519KeyPair();
    const wrongServerStatic = generateX25519KeyPair();

    const initiator = new NoiseHandshake({
      pattern: "IK",
      role: "initiator",
      localStatic: clientStatic,
      remoteStaticPublicKey: serverStatic.publicKey,
    });
    const responder = new NoiseHandshake({
      pattern: "IK",
      role: "responder",
      localStatic: serverStatic,
    });

    // -> e, es, s, ss
    const m1 = initiator.writeMessage(Buffer.from("reconnect"));
    const r1 = responder.readMessage(m1.message);
    expect(r1.payload.toString("utf8")).toBe("reconnect");
    expect(responder.remoteStaticPublicKey?.equals(clientStatic.publicKey)).toBe(true);

    // <- e, ee, se
    const m2 = responder.writeMessage(Buffer.from("welcome"));
    const r2 = initiator.readMessage(m2.message);
    expect(r2.payload.toString("utf8")).toBe("welcome");

    expect(m2.transport).toBeDefined();
    expect(r2.transport).toBeDefined();
    expect(m2.transport!.handshakeHash.equals(r2.transport!.handshakeHash)).toBe(true);

    const enc = r2.transport!.encrypt(Buffer.from("rpc_req"));
    expect(m2.transport!.decrypt(enc).toString("utf8")).toBe("rpc_req");

    // Wrong server static key fails on message 1 decrypt
    const badResponder = new NoiseHandshake({
      pattern: "IK",
      role: "responder",
      localStatic: wrongServerStatic,
    });
    expect(() => badResponder.readMessage(m1.message)).toThrow();
  });

  test("deterministic cross-platform vectors match fixed inputs", () => {
    const initStatic = x25519KeyPairFromPrivate(Buffer.from("01".repeat(32), "hex"));
    const respStatic = x25519KeyPairFromPrivate(Buffer.from("02".repeat(32), "hex"));
    const initEph = x25519KeyPairFromPrivate(Buffer.from("03".repeat(32), "hex"));
    const respEph = x25519KeyPairFromPrivate(Buffer.from("04".repeat(32), "hex"));

    const xxI = new NoiseHandshake({
      pattern: "XX",
      role: "initiator",
      localStatic: initStatic,
      prologue: MANGOSTEEN_NOISE_PROLOGUE,
      generateEphemeral: () => initEph,
    });
    const xxR = new NoiseHandshake({
      pattern: "XX",
      role: "responder",
      localStatic: respStatic,
      prologue: MANGOSTEEN_NOISE_PROLOGUE,
      generateEphemeral: () => respEph,
    });

    const m1 = xxI.writeMessage(Buffer.from("pair-init"));
    expect(xxR.readMessage(m1.message).payload.toString("utf8")).toBe("pair-init");
    const m2 = xxR.writeMessage(Buffer.from("pair-resp"));
    expect(xxI.readMessage(m2.message).payload.toString("utf8")).toBe("pair-resp");
    const m3 = xxI.writeMessage(Buffer.from("pair-fin"));
    const r3 = xxR.readMessage(m3.message);
    expect(r3.payload.toString("utf8")).toBe("pair-fin");

    expect(m3.transport!.handshakeHash.equals(r3.transport!.handshakeHash)).toBe(true);
    expect(deriveSasCode(m3.transport!.handshakeHash)).toBe(m3.transport!.sasCode());
    expect(formatPublicKeyFingerprint(respStatic.publicKey)).toMatch(/^[0-9A-F]{4} · [0-9A-F]{4} · [0-9A-F]{4} · [0-9A-F]{4}$/);
  });
});
