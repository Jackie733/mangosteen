import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { MangosteenError } from "./errors.ts";

/**
 * Pure `node:crypto` Noise Protocol Framework (Revision 34) implementation for Mangosteen Mobile E2EE:
 * - `Noise_XX_25519_AESGCM_SHA256`: initial QR pairing with mutual static key exchange + 6-digit SAS
 * - `Noise_IK_25519_AESGCM_SHA256`: 1-RTT mutually authenticated reconnect using pinned static public keys
 *
 * Uses X25519 + AES-256-GCM + SHA-256 + HKDF-SHA256 so both Bun (`node:crypto`) and iOS (`CryptoKit` /
 * `swift-crypto`) run hardware-accelerated native primitives with zero third-party crypto dependencies.
 */

export const NOISE_PROTOCOL_XX = "Noise_XX_25519_AESGCM_SHA256";
export const NOISE_PROTOCOL_IK = "Noise_IK_25519_AESGCM_SHA256";
export const MANGOSTEEN_NOISE_PROLOGUE = Buffer.from("mangosteen-mobile-e2ee/v1", "ascii");
export const MANGOSTEEN_SAS_INFO = Buffer.from("mangosteen-sas-v1", "ascii");

export const NOISE_DHLEN = 32;
export const NOISE_HASHLEN = 32;
export const NOISE_TAGLEN = 16;
export const NOISE_MAX_MESSAGE_BYTES = 65_535;
export const NOISE_MAX_PLAINTEXT_BYTES = NOISE_MAX_MESSAGE_BYTES - NOISE_TAGLEN;

const MAX_NONCE = 0xffffffffffffffffn;
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

export type NoisePattern = "XX" | "IK";
export type NoiseRole = "initiator" | "responder";

export interface X25519KeyPair {
  /** Raw 32-byte X25519 private key scalar. */
  privateKey: Buffer;
  /** Raw 32-byte X25519 public key. */
  publicKey: Buffer;
}

function toBuffer(data: Uint8Array | Buffer): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function privateKeyObjectFromRaw(rawPrivate: Uint8Array): KeyObject {
  if (rawPrivate.byteLength !== NOISE_DHLEN) {
    throw new MangosteenError("invalid_input", `X25519 私钥长度必须为 ${NOISE_DHLEN} 字节`);
  }
  const der = Buffer.concat([X25519_PKCS8_PREFIX, toBuffer(rawPrivate)]);
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

function publicKeyObjectFromRaw(rawPublic: Uint8Array): KeyObject {
  if (rawPublic.byteLength !== NOISE_DHLEN) {
    throw new MangosteenError("invalid_input", `X25519 公钥长度必须为 ${NOISE_DHLEN} 字节`);
  }
  const der = Buffer.concat([X25519_SPKI_PREFIX, toBuffer(rawPublic)]);
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

/** Derives the raw 32-byte X25519 public key from a raw 32-byte private key. */
export function x25519PublicKeyFromPrivate(rawPrivate: Uint8Array): Buffer {
  const privObj = privateKeyObjectFromRaw(rawPrivate);
  const pubDer = createPublicKey(privObj).export({ format: "der", type: "spki" }) as Buffer;
  if (pubDer.byteLength !== X25519_SPKI_PREFIX.byteLength + NOISE_DHLEN) {
    throw new MangosteenError("execution_failed", "导出的 X25519 SPKI 公钥格式异常");
  }
  return Buffer.from(pubDer.subarray(X25519_SPKI_PREFIX.byteLength));
}

/** Generates a fresh raw 32-byte X25519 key pair. */
export function generateX25519KeyPair(): X25519KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const privDer = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  const pubDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return {
    privateKey: Buffer.from(privDer.subarray(X25519_PKCS8_PREFIX.byteLength)),
    publicKey: Buffer.from(pubDer.subarray(X25519_SPKI_PREFIX.byteLength)),
  };
}

/** Reconstructs an X25519 key pair from a raw 32-byte private key. */
export function x25519KeyPairFromPrivate(rawPrivate: Uint8Array): X25519KeyPair {
  const privateKey = Buffer.from(toBuffer(rawPrivate));
  const publicKey = x25519PublicKeyFromPrivate(privateKey);
  return { privateKey, publicKey };
}

/** Computes X25519 Diffie-Hellman shared secret and rejects low-order all-zero outputs. */
export function x25519Dh(privateKey: Uint8Array, publicKey: Uint8Array): Buffer {
  const secret = diffieHellman({
    privateKey: privateKeyObjectFromRaw(privateKey),
    publicKey: publicKeyObjectFromRaw(publicKey),
  });
  let nonZero = 0;
  for (let i = 0; i < secret.length; i++) {
    nonZero |= secret[i]!;
  }
  if (nonZero === 0) {
    throw new MangosteenError("forbidden", "检测到无效的弱 X25519 共享密钥");
  }
  return secret;
}

export function sha256(data: Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** Noise Protocol Rev 34 Section 4.3 HKDF using HMAC-SHA256. */
export function noiseHkdf2(chainingKey: Uint8Array, inputKeyMaterial: Uint8Array): [Buffer, Buffer] {
  const tempKey = hmacSha256(chainingKey, inputKeyMaterial);
  const out1 = hmacSha256(tempKey, Buffer.from([0x01]));
  const out2 = hmacSha256(tempKey, Buffer.concat([out1, Buffer.from([0x02])]));
  return [out1, out2];
}

function encodeAesGcmNonce(nonce: bigint): Buffer {
  const buf = Buffer.alloc(12);
  buf.writeBigUInt64BE(nonce, 4);
  return buf;
}

/** Noise AESGCM CipherState (32-bit zero prefix + 64-bit big-endian nonce). */
export class NoiseCipherState {
  private key: Buffer | null = null;
  private nonce = 0n;

  constructor(key?: Uint8Array | null) {
    if (key) {
      this.initializeKey(key);
    }
  }

  initializeKey(key: Uint8Array | null): void {
    if (key === null) {
      this.key = null;
      this.nonce = 0n;
      return;
    }
    if (key.byteLength !== 32) {
      throw new MangosteenError("invalid_input", "AES-256-GCM 密钥长度必须为 32 字节");
    }
    this.key = Buffer.from(toBuffer(key));
    this.nonce = 0n;
  }

  hasKey(): boolean {
    return this.key !== null;
  }

  getNonce(): bigint {
    return this.nonce;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Buffer {
    const pt = toBuffer(plaintext);
    if (!this.key) return Buffer.from(pt);
    if (this.nonce >= MAX_NONCE) {
      throw new MangosteenError("execution_failed", "Noise 传输 Nonce 溢出，必须重建会话");
    }
    const iv = encodeAesGcmNonce(this.nonce);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv, { authTagLength: NOISE_TAGLEN });
    if (ad.byteLength > 0) cipher.setAAD(ad);
    const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
    const tag = cipher.getAuthTag();
    this.nonce += 1n;
    return Buffer.concat([ct, tag]);
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Buffer {
    const input = toBuffer(ciphertext);
    if (!this.key) return Buffer.from(input);
    if (this.nonce >= MAX_NONCE) {
      throw new MangosteenError("execution_failed", "Noise 传输 Nonce 溢出，必须重建会话");
    }
    if (input.byteLength < NOISE_TAGLEN) {
      throw new MangosteenError("forbidden", "密文长度不足，无法校验认证标签");
    }
    const iv = encodeAesGcmNonce(this.nonce);
    const body = input.subarray(0, input.byteLength - NOISE_TAGLEN);
    const tag = input.subarray(input.byteLength - NOISE_TAGLEN);
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv, { authTagLength: NOISE_TAGLEN });
      if (ad.byteLength > 0) decipher.setAAD(ad);
      decipher.setAuthTag(tag);
      const pt = Buffer.concat([decipher.update(body), decipher.final()]);
      this.nonce += 1n;
      return pt;
    } catch {
      throw new MangosteenError("forbidden", "Noise 密文认证失败（密钥不匹配、数据篡改或顺序错乱）");
    }
  }
}

class NoiseSymmetricState {
  private readonly cipher = new NoiseCipherState();
  private ck: Buffer;
  private h: Buffer;

  constructor(protocolName: string) {
    const nameBytes = Buffer.from(protocolName, "ascii");
    if (nameBytes.byteLength <= NOISE_HASHLEN) {
      const padded = Buffer.alloc(NOISE_HASHLEN);
      nameBytes.copy(padded);
      this.h = padded;
    } else {
      this.h = sha256(nameBytes);
    }
    this.ck = Buffer.from(this.h);
    this.cipher.initializeKey(null);
  }

  mixKey(ikm: Uint8Array): void {
    const [nextCk, tempK] = noiseHkdf2(this.ck, ikm);
    this.ck = nextCk;
    this.cipher.initializeKey(tempK);
  }

  mixHash(data: Uint8Array): void {
    this.h = sha256(Buffer.concat([this.h, toBuffer(data)]));
  }

  encryptAndHash(plaintext: Uint8Array): Buffer {
    const ct = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ct);
    return ct;
  }

  decryptAndHash(ciphertext: Uint8Array): Buffer {
    const pt = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return pt;
  }

  hasKey(): boolean {
    return this.cipher.hasKey();
  }

  getHandshakeHash(): Buffer {
    return Buffer.from(this.h);
  }

  split(): [NoiseCipherState, NoiseCipherState] {
    const [k1, k2] = noiseHkdf2(this.ck, Buffer.alloc(0));
    return [new NoiseCipherState(k1), new NoiseCipherState(k2)];
  }
}

/** Post-handshake bidirectional Noise transport cipher pair. */
export class NoiseTransport {
  readonly handshakeHash: Buffer;
  readonly remoteStaticPublicKey: Buffer;
  private readonly sendCipher: NoiseCipherState;
  private readonly recvCipher: NoiseCipherState;

  constructor(opts: {
    sendCipher: NoiseCipherState;
    recvCipher: NoiseCipherState;
    handshakeHash: Buffer;
    remoteStaticPublicKey: Buffer;
  }) {
    this.sendCipher = opts.sendCipher;
    this.recvCipher = opts.recvCipher;
    this.handshakeHash = Buffer.from(opts.handshakeHash);
    this.remoteStaticPublicKey = Buffer.from(opts.remoteStaticPublicKey);
  }

  /** Encrypts a single Noise transport message (<= 65,519 plaintext bytes). */
  encrypt(plaintext: Uint8Array): Buffer {
    if (plaintext.byteLength > NOISE_MAX_PLAINTEXT_BYTES) {
      throw new MangosteenError(
        "payload_too_large",
        `单条 Noise 传输消息超过上限 (${NOISE_MAX_PLAINTEXT_BYTES} 字节)`,
      );
    }
    return this.sendCipher.encryptWithAd(Buffer.alloc(0), plaintext);
  }

  /** Decrypts a single Noise transport message (<= 65,535 ciphertext bytes). */
  decrypt(ciphertext: Uint8Array): Buffer {
    if (ciphertext.byteLength > NOISE_MAX_MESSAGE_BYTES) {
      throw new MangosteenError(
        "payload_too_large",
        `单条 Noise 密文消息超过上限 (${NOISE_MAX_MESSAGE_BYTES} 字节)`,
      );
    }
    return this.recvCipher.decryptWithAd(Buffer.alloc(0), ciphertext);
  }

  /** Derives the 6-digit SAS verification code from the final handshake hash. */
  sasCode(): string {
    return deriveSasCode(this.handshakeHash);
  }
}

/** Derives a deterministic 6-digit SAS code ("582913") from a 32-byte Noise handshake hash. */
export function deriveSasCode(handshakeHash: Uint8Array): string {
  if (handshakeHash.byteLength !== NOISE_HASHLEN) {
    throw new MangosteenError("invalid_input", "handshakeHash 必须为 32 字节");
  }
  const mac = hmacSha256(handshakeHash, MANGOSTEEN_SAS_INFO);
  const value = mac.readUInt32BE(0) % 1_000_000;
  return String(value).padStart(6, "0");
}

/** Formats a 6-digit SAS code as "582 913" for visual comparison across devices. */
export function formatSasCode(code: string): string {
  const digits = code.replace(/\D/g, "");
  if (digits.length !== 6) return code;
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** Derives a short colon/dot-separated hex fingerprint for a static public key (e.g. "3D8A · 6F09 · 92A1 · E5B2"). */
export function formatPublicKeyFingerprint(publicKey: Uint8Array): string {
  const digest = sha256(publicKey);
  const hex = digest.subarray(0, 8).toString("hex").toUpperCase();
  return `${hex.slice(0, 4)} · ${hex.slice(4, 8)} · ${hex.slice(8, 12)} · ${hex.slice(12, 16)}`;
}

export interface NoiseHandshakeOptions {
  pattern: NoisePattern;
  role: NoiseRole;
  localStatic: X25519KeyPair;
  /** Required for `IK` initiator (the known responder static public key). */
  remoteStaticPublicKey?: Uint8Array;
  /** Defaults to `MANGOSTEEN_NOISE_PROLOGUE`. */
  prologue?: Uint8Array;
  /** Deterministic ephemeral keypair generator hook for cross-platform test vectors ONLY. */
  generateEphemeral?: () => X25519KeyPair;
}

type HandshakeToken = "e" | "s" | "ee" | "es" | "se" | "ss";

const PATTERN_MESSAGES: Record<NoisePattern, readonly (readonly HandshakeToken[])[]> = {
  XX: [
    ["e"],
    ["e", "ee", "s", "es"],
    ["s", "se"],
  ],
  IK: [
    ["e", "es", "s", "ss"],
    ["e", "ee", "se"],
  ],
};

export interface NoiseHandshakeResult {
  payload: Buffer;
  transport?: NoiseTransport;
}

/**
 * Stateful Noise handshake machine implementing `Noise_XX_25519_AESGCM_SHA256` and
 * `Noise_IK_25519_AESGCM_SHA256`.
 */
export class NoiseHandshake {
  readonly pattern: NoisePattern;
  readonly role: NoiseRole;
  private readonly symmetric: NoiseSymmetricState;
  private readonly s: X25519KeyPair;
  private e: X25519KeyPair | null = null;
  private rs: Buffer | null = null;
  private re: Buffer | null = null;
  private readonly generateEphemeral: () => X25519KeyPair;
  private stepIndex = 0;
  private completedTransport: NoiseTransport | null = null;

  constructor(options: NoiseHandshakeOptions) {
    this.pattern = options.pattern;
    this.role = options.role;
    this.s = {
      privateKey: Buffer.from(toBuffer(options.localStatic.privateKey)),
      publicKey: Buffer.from(toBuffer(options.localStatic.publicKey)),
    };
    this.generateEphemeral = options.generateEphemeral ?? generateX25519KeyPair;

    const protocolName = options.pattern === "XX" ? NOISE_PROTOCOL_XX : NOISE_PROTOCOL_IK;
    this.symmetric = new NoiseSymmetricState(protocolName);
    this.symmetric.mixHash(options.prologue ?? MANGOSTEEN_NOISE_PROLOGUE);

    if (options.pattern === "IK") {
      if (options.role === "initiator") {
        if (!options.remoteStaticPublicKey || options.remoteStaticPublicKey.byteLength !== NOISE_DHLEN) {
          throw new MangosteenError("invalid_input", "Noise_IK initiator 必须提供 32 字节服务端静态公钥");
        }
        this.rs = Buffer.from(toBuffer(options.remoteStaticPublicKey));
        this.symmetric.mixHash(this.rs);
      } else {
        this.symmetric.mixHash(this.s.publicKey);
      }
    }
  }

  get isComplete(): boolean {
    return this.completedTransport !== null;
  }

  get remoteStaticPublicKey(): Buffer | null {
    return this.rs ? Buffer.from(this.rs) : null;
  }

  private expectTurn(action: "write" | "read"): readonly HandshakeToken[] {
    const messages = PATTERN_MESSAGES[this.pattern];
    if (this.stepIndex >= messages.length) {
      throw new MangosteenError("invalid_transition", "Noise 握手已经结束");
    }
    const initiatorSends = this.stepIndex % 2 === 0;
    const isMyWrite = this.role === "initiator" ? initiatorSends : !initiatorSends;
    if ((action === "write") !== isMyWrite) {
      throw new MangosteenError(
        "invalid_transition",
        `Noise 握手阶段 ${this.stepIndex} 不允许执行 ${action}`,
      );
    }
    return messages[this.stepIndex]!;
  }

  private maybeFinalize(): NoiseTransport | undefined {
    const messages = PATTERN_MESSAGES[this.pattern];
    if (this.stepIndex < messages.length) return undefined;
    if (!this.rs) {
      throw new MangosteenError("execution_failed", "Noise 握手完成时缺少对端静态公钥");
    }
    const [c1, c2] = this.symmetric.split();
    const transport = new NoiseTransport({
      sendCipher: this.role === "initiator" ? c1 : c2,
      recvCipher: this.role === "initiator" ? c2 : c1,
      handshakeHash: this.symmetric.getHandshakeHash(),
      remoteStaticPublicKey: this.rs,
    });
    this.completedTransport = transport;
    return transport;
  }

  writeMessage(payload: Uint8Array = Buffer.alloc(0)): { message: Buffer; transport?: NoiseTransport } {
    const tokens = this.expectTurn("write");
    const chunks: Buffer[] = [];

    for (const token of tokens) {
      switch (token) {
        case "e": {
          this.e = this.generateEphemeral();
          chunks.push(this.e.publicKey);
          this.symmetric.mixHash(this.e.publicKey);
          break;
        }
        case "s": {
          chunks.push(this.symmetric.encryptAndHash(this.s.publicKey));
          break;
        }
        case "ee": {
          if (!this.e || !this.re) throw new MangosteenError("invalid_transition", "缺少 ee 所需的临时密钥");
          this.symmetric.mixKey(x25519Dh(this.e.privateKey, this.re));
          break;
        }
        case "es": {
          if (this.role === "initiator") {
            if (!this.e || !this.rs) throw new MangosteenError("invalid_transition", "缺少 es 密钥");
            this.symmetric.mixKey(x25519Dh(this.e.privateKey, this.rs));
          } else {
            if (!this.re) throw new MangosteenError("invalid_transition", "缺少 es 密钥");
            this.symmetric.mixKey(x25519Dh(this.s.privateKey, this.re));
          }
          break;
        }
        case "se": {
          if (this.role === "initiator") {
            if (!this.re) throw new MangosteenError("invalid_transition", "缺少 se 密钥");
            this.symmetric.mixKey(x25519Dh(this.s.privateKey, this.re));
          } else {
            if (!this.e || !this.rs) throw new MangosteenError("invalid_transition", "缺少 se 密钥");
            this.symmetric.mixKey(x25519Dh(this.e.privateKey, this.rs));
          }
          break;
        }
        case "ss": {
          if (!this.rs) throw new MangosteenError("invalid_transition", "缺少 ss 密钥");
          this.symmetric.mixKey(x25519Dh(this.s.privateKey, this.rs));
          break;
        }
      }
    }

    chunks.push(this.symmetric.encryptAndHash(payload));
    const message = Buffer.concat(chunks);
    if (message.byteLength > NOISE_MAX_MESSAGE_BYTES) {
      throw new MangosteenError("payload_too_large", "Noise 握手消息超过 65535 字节上限");
    }

    this.stepIndex += 1;
    const transport = this.maybeFinalize();
    return transport ? { message, transport } : { message };
  }

  readMessage(message: Uint8Array): NoiseHandshakeResult {
    const tokens = this.expectTurn("read");
    const buf = toBuffer(message);
    if (buf.byteLength > NOISE_MAX_MESSAGE_BYTES) {
      throw new MangosteenError("payload_too_large", "Noise 握手消息超过 65535 字节上限");
    }
    let offset = 0;

    for (const token of tokens) {
      switch (token) {
        case "e": {
          if (offset + NOISE_DHLEN > buf.byteLength) {
            throw new MangosteenError("forbidden", "Noise 握手消息截断（缺少 e）");
          }
          this.re = Buffer.from(buf.subarray(offset, offset + NOISE_DHLEN));
          offset += NOISE_DHLEN;
          this.symmetric.mixHash(this.re);
          break;
        }
        case "s": {
          const len = this.symmetric.hasKey() ? NOISE_DHLEN + NOISE_TAGLEN : NOISE_DHLEN;
          if (offset + len > buf.byteLength) {
            throw new MangosteenError("forbidden", "Noise 握手消息截断（缺少 s）");
          }
          const encStatic = buf.subarray(offset, offset + len);
          offset += len;
          const decrypted = this.symmetric.decryptAndHash(encStatic);
          if (decrypted.byteLength !== NOISE_DHLEN) {
            throw new MangosteenError("forbidden", "解密后的对端静态公钥长度异常");
          }
          this.rs = decrypted;
          break;
        }
        case "ee": {
          if (!this.e || !this.re) throw new MangosteenError("invalid_transition", "缺少 ee 密钥");
          this.symmetric.mixKey(x25519Dh(this.e.privateKey, this.re));
          break;
        }
        case "es": {
          if (this.role === "initiator") {
            if (!this.e || !this.rs) throw new MangosteenError("invalid_transition", "缺少 es 密钥");
            this.symmetric.mixKey(x25519Dh(this.e.privateKey, this.rs));
          } else {
            if (!this.re) throw new MangosteenError("invalid_transition", "缺少 es 密钥");
            this.symmetric.mixKey(x25519Dh(this.s.privateKey, this.re));
          }
          break;
        }
        case "se": {
          if (this.role === "initiator") {
            if (!this.re) throw new MangosteenError("invalid_transition", "缺少 se 密钥");
            this.symmetric.mixKey(x25519Dh(this.s.privateKey, this.re));
          } else {
            if (!this.e || !this.rs) throw new MangosteenError("invalid_transition", "缺少 se 密钥");
            this.symmetric.mixKey(x25519Dh(this.e.privateKey, this.rs));
          }
          break;
        }
        case "ss": {
          if (!this.rs) throw new MangosteenError("invalid_transition", "缺少 ss 密钥");
          this.symmetric.mixKey(x25519Dh(this.s.privateKey, this.rs));
          break;
        }
      }
    }

    const payload = this.symmetric.decryptAndHash(buf.subarray(offset));
    this.stepIndex += 1;
    const transport = this.maybeFinalize();
    return transport ? { payload, transport } : { payload };
  }
}

export function toBase64Url(data: Uint8Array): string {
  return toBuffer(data).toString("base64url");
}

export function fromBase64Url(encoded: string): Buffer {
  const cleaned = encoded.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(cleaned)) {
    throw new MangosteenError("invalid_input", "无效的 Base64URL 编码");
  }
  return Buffer.from(cleaned, "base64url");
}
