import * as fs from "node:fs";
import * as path from "node:path";
import {
  formatPublicKeyFingerprint,
  formatSasCode,
  MANGOSTEEN_NOISE_PROLOGUE,
  NoiseHandshake,
  x25519KeyPairFromPrivate,
} from "../src/core/noise_e2ee.ts";

/**
 * Generates deterministic Noise_XX and Noise_IK cross-platform test vectors shared
 * between Bun (`tests/core/noise_e2ee.test.ts`) and Swift (`MangosteenCryptoTests`).
 */
export function buildCrossPlatformNoiseVectors() {
  const initStatic = x25519KeyPairFromPrivate(Buffer.from("01".repeat(32), "hex"));
  const respStatic = x25519KeyPairFromPrivate(Buffer.from("02".repeat(32), "hex"));
  const initEph = x25519KeyPairFromPrivate(Buffer.from("03".repeat(32), "hex"));
  const respEph = x25519KeyPairFromPrivate(Buffer.from("04".repeat(32), "hex"));

  // Noise_XX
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

  const xxPayload1 = Buffer.from("pair-init", "utf8");
  const xxPayload2 = Buffer.from("pair-resp", "utf8");
  const xxPayload3 = Buffer.from("pair-fin", "utf8");

  const xxM1 = xxI.writeMessage(xxPayload1);
  xxR.readMessage(xxM1.message);
  const xxM2 = xxR.writeMessage(xxPayload2);
  xxI.readMessage(xxM2.message);
  const xxM3 = xxI.writeMessage(xxPayload3);
  const xxR3 = xxR.readMessage(xxM3.message);

  const xxTxPlain1 = Buffer.from("hello-from-ios", "utf8");
  const xxTxPlain2 = Buffer.from("hello-from-runtime", "utf8");
  const xxTxCt1 = xxM3.transport!.encrypt(xxTxPlain1);
  const xxTxCt2 = xxR3.transport!.encrypt(xxTxPlain2);

  // Noise_IK
  const ikI = new NoiseHandshake({
    pattern: "IK",
    role: "initiator",
    localStatic: initStatic,
    remoteStaticPublicKey: respStatic.publicKey,
    prologue: MANGOSTEEN_NOISE_PROLOGUE,
    generateEphemeral: () => initEph,
  });
  const ikR = new NoiseHandshake({
    pattern: "IK",
    role: "responder",
    localStatic: respStatic,
    prologue: MANGOSTEEN_NOISE_PROLOGUE,
    generateEphemeral: () => respEph,
  });

  const ikPayload1 = Buffer.from("ik-hello", "utf8");
  const ikPayload2 = Buffer.from("ik-ack", "utf8");
  const ikM1 = ikI.writeMessage(ikPayload1);
  ikR.readMessage(ikM1.message);
  const ikM2 = ikR.writeMessage(ikPayload2);
  const ikR2 = ikI.readMessage(ikM2.message);

  const ikTxPlain1 = Buffer.from("rpc-snapshot", "utf8");
  const ikTxPlain2 = Buffer.from("event-seq-1", "utf8");
  const ikTxCt1 = ikR2.transport!.encrypt(ikTxPlain1);
  const ikTxCt2 = ikM2.transport!.encrypt(ikTxPlain2);

  return {
    schemaVersion: 1,
    prologueHex: MANGOSTEEN_NOISE_PROLOGUE.toString("hex"),
    keys: {
      initiatorStaticPrivateHex: initStatic.privateKey.toString("hex"),
      initiatorStaticPublicHex: initStatic.publicKey.toString("hex"),
      responderStaticPrivateHex: respStatic.privateKey.toString("hex"),
      responderStaticPublicHex: respStatic.publicKey.toString("hex"),
      responderFingerprint: formatPublicKeyFingerprint(respStatic.publicKey),
      initiatorEphemeralPrivateHex: initEph.privateKey.toString("hex"),
      initiatorEphemeralPublicHex: initEph.publicKey.toString("hex"),
      responderEphemeralPrivateHex: respEph.privateKey.toString("hex"),
      responderEphemeralPublicHex: respEph.publicKey.toString("hex"),
    },
    xx: {
      payload1Hex: xxPayload1.toString("hex"),
      msg1Hex: xxM1.message.toString("hex"),
      payload2Hex: xxPayload2.toString("hex"),
      msg2Hex: xxM2.message.toString("hex"),
      payload3Hex: xxPayload3.toString("hex"),
      msg3Hex: xxM3.message.toString("hex"),
      handshakeHashHex: xxM3.transport!.handshakeHash.toString("hex"),
      sasCode: xxM3.transport!.sasCode(),
      sasFormatted: formatSasCode(xxM3.transport!.sasCode()),
      transportInitToRespPlainHex: xxTxPlain1.toString("hex"),
      transportInitToRespCipherHex: xxTxCt1.toString("hex"),
      transportRespToInitPlainHex: xxTxPlain2.toString("hex"),
      transportRespToInitCipherHex: xxTxCt2.toString("hex"),
    },
    ik: {
      payload1Hex: ikPayload1.toString("hex"),
      msg1Hex: ikM1.message.toString("hex"),
      payload2Hex: ikPayload2.toString("hex"),
      msg2Hex: ikM2.message.toString("hex"),
      handshakeHashHex: ikR2.transport!.handshakeHash.toString("hex"),
      sasCode: ikR2.transport!.sasCode(),
      transportInitToRespPlainHex: ikTxPlain1.toString("hex"),
      transportInitToRespCipherHex: ikTxCt1.toString("hex"),
      transportRespToInitPlainHex: ikTxPlain2.toString("hex"),
      transportRespToInitCipherHex: ikTxCt2.toString("hex"),
    },
  };
}

if (import.meta.main) {
  const vectors = buildCrossPlatformNoiseVectors();
  const outPath = path.resolve(
    import.meta.dir,
    "../apps/ios/Packages/MangosteenCrypto/Tests/MangosteenCryptoTests/Fixtures/noise_vectors.json",
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(vectors, null, 2)}\n`, "utf8");
  process.stdout.write(`Wrote cross-platform Noise vectors to ${outPath}\n`);
}
