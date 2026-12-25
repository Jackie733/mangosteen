import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/** Encodes a password or bearer token as a salted scrypt hash (`scrypt$<saltHex>$<hashHex>`). */
export function encodeScryptSecret(secret: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(secret, Buffer.from(salt, "hex"), 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

/** Verifies a plaintext secret against a stored `scrypt$<saltHex>$<hashHex>` digest in constant time. */
export function verifyScryptSecret(secret: string, encoded: string): boolean {
  const parts = encoded.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const salt = Buffer.from(parts[1]!, "hex");
    const expected = Buffer.from(parts[2]!, "hex");
    if (salt.length === 0 || expected.length === 0) return false;
    const actual = scryptSync(secret, salt, expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}
