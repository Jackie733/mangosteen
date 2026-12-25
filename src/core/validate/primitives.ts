import { MangosteenError } from "../errors.ts";

export const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const TASK_ID_RE = /^task-[a-z0-9]{6,24}$/;

export const TOKEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const SHA256_RE = /^[a-f0-9]{64}$/;

export function isSafeHttpsUrl(raw: unknown, maxBytes = 1024): raw is string {
  if (!isSafeText(raw, maxBytes)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSafeText(value: unknown, maxBytes: number, allowEmpty = false): value is string {
  if (typeof value !== "string") return false;
  if (!allowEmpty && value.trim().length === 0) return false;
  if (Buffer.byteLength(value, "utf8") > maxBytes) return false;
  if (CONTROL_CHARS.test(value) || LONE_SURROGATE.test(value)) return false;
  return true;
}

export function isSafeInt(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

const FORBIDDEN_EXTENSION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function assertSafeExtensionKeys(
  obj: Record<string, unknown>,
  label: string,
  errorCode: "corrupt_record" | "invalid_input" = "corrupt_record",
  maxKeyBytes = 128,
): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_EXTENSION_KEYS.has(key) || !isSafeText(key, maxKeyBytes)) {
      throw new MangosteenError(errorCode, `${label} 包含非法字段名`);
    }
  }
}

export function assertTaskId(id: string): string {
  if (typeof id !== "string" || !TASK_ID_RE.test(id)) {
    throw new MangosteenError("invalid_input", `无效的任务编号: ${String(id)}`);
  }
  return id;
}

/** Truncates UTF-8 text to at most `maxBytes` without splitting multi-byte characters or surrogate pairs. */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}
