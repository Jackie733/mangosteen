import { MangosteenError } from "../errors.ts";
import { CONTROL_CHARS, LONE_SURROGATE, isSafeText } from "./primitives.ts";
import { MAX_HANDOFF_BYTES, MAX_PLAN_BYTES, MAX_REASON_CHARS, MAX_TITLE_CHARS } from "../types/shared.ts";

/** Derives a clean single-line title from raw user prompt text. */
export function deriveTitleFromPrompt(text: string): string {
  const firstNonEmpty =
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, "").replace(/^\/[a-z]+\s*/i, "").trim())
      .find((line) => line.length > 0) ?? "";
  if (!firstNonEmpty) {
    return "新任务";
  }
  const chars = Array.from(firstNonEmpty);
  return chars.length <= 60 ? firstNonEmpty : `${chars.slice(0, 57).join("").trimEnd()}...`;
}

export function normalizeTitle(title: string): string {
  const clean = title.replace(/\s+/g, " ").trim();
  if (!clean) {
    throw new MangosteenError("invalid_input", "任务标题不能为空");
  }
  const chars = Array.from(clean);
  if (chars.length > MAX_TITLE_CHARS || CONTROL_CHARS.test(clean) || LONE_SURROGATE.test(clean)) {
    throw new MangosteenError("invalid_input", `任务标题无效或超过 ${MAX_TITLE_CHARS} 字符`);
  }
  return clean;
}

export function normalizeReason(reason: string, label = "原因"): string {
  const clean = reason.trim();
  if (!clean) {
    throw new MangosteenError("invalid_input", `${label}不能为空`);
  }
  if (Array.from(clean).length > MAX_REASON_CHARS || CONTROL_CHARS.test(clean) || LONE_SURROGATE.test(clean)) {
    throw new MangosteenError("invalid_input", `${label}无效或超过 ${MAX_REASON_CHARS} 字符`);
  }
  return clean;
}

export function validateMarkdownContent(
  content: string,
  kind: "plan" | "handoff",
  allowEmpty: boolean,
): string {
  const maxBytes = kind === "plan" ? MAX_PLAN_BYTES : MAX_HANDOFF_BYTES;
  if (!isSafeText(content, maxBytes, allowEmpty)) {
    throw new MangosteenError("invalid_input", `${kind}.md 内容无效或超出 ${maxBytes} 字节上限`);
  }
  return content;
}

/** Strips ANSI sequences, redacts common credentials, and truncates safely by UTF-8 byte limit. */
export function sanitizeOutput(raw: string, maxBytes: number): { text: string; truncated: boolean } {
  const cleaned = raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[PRIVATE KEY REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]")
    .replace(/\b((?:api[_-]?key|access[_-]?token|token|password|secret|authorization)\s*[:=]\s*)[^\s,;'"`&]+/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})/g, "[CREDENTIAL REDACTED]");

  const bytes = Buffer.from(cleaned, "utf8");
  if (bytes.length <= maxBytes) {
    return { text: cleaned, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end--;
  }
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

export function clipHeadTailUtf8(
  raw: string,
  headBytes: number,
  tailBytes: number,
  options?: { alreadySanitized?: boolean },
): { text: string; bytes: number; truncated: boolean } {
  const cleaned = options?.alreadySanitized ? raw : sanitizeOutput(raw, Number.MAX_SAFE_INTEGER).text;
  const buf = Buffer.from(cleaned, "utf8");
  const totalBytes = buf.length;
  const maxBytes = headBytes + tailBytes;
  if (totalBytes <= maxBytes) {
    return { text: cleaned, bytes: totalBytes, truncated: false };
  }
  const omitted = Math.max(0, totalBytes - maxBytes);
  const head = sliceUtf8Head(buf, headBytes).trimEnd();
  const tail = sliceUtf8Tail(buf, tailBytes).trimStart();
  const sep = `\n\n… [已截断中间 ${omitted} 字节，保留头 ${headBytes}B + 尾 ${tailBytes}B] …\n\n`;
  return {
    text: `${head}${sep}${tail}`,
    bytes: totalBytes,
    truncated: true,
  };
}
