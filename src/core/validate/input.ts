import * as path from "node:path";
import { MangosteenError } from "../errors.ts";
import { CONTROL_CHARS, LONE_SURROGATE, isSafeText } from "./primitives.ts";
import { MAX_HANDOFF_BYTES, MAX_PLAN_BYTES, MAX_REASON_CHARS, MAX_TITLE_CHARS } from "../types/shared.ts";

export interface DeriveTitleOptions {
  fallback?: string;
  attachments?: readonly { name?: string }[];
  mentions?: readonly { path?: string }[];
  pasteBlocks?: readonly { start: number; end: number; kind?: "code" | "text" }[];
}

const DEFAULT_TASK_TITLES = new Set(["新任务", "新对话", "New Task", "New Chat"]);
const DERIVED_TITLE_MAX_CHARS = 40;
const DERIVED_TITLE_MIN_BREAK_CHARS = 14;
const MAX_HARNESS_TITLE_CHARS = 80;

const LEADING_FILLER_ZH_RE =
  /^(?:你好|您好|嗨|哈喽|请问一下|请问|麻烦帮我|麻烦帮忙|麻烦|请帮我|请帮忙|请|帮我看看|帮我看下|帮忙看看|帮我|帮忙|可以帮我|能不能帮我|能否帮我|我想让你帮我|我想让你)[，,、：:\s]*/;
const LEADING_FILLER_EN_RE =
  /^(?:hi|hello|hey|please|pls|could you please|could you|can you please|can you|would you please|would you|help me|i want you to|i need you to)[\s,:-]+/i;
const STACK_OR_NOISE_LINE_RE =
  /^(?:traceback \(most recent call last\):?|at\s+\S+\s*\(.*:\d+|file\s+"[^"]+",\s+line\s+\d+|https?:\/\/\S+$|[-=_*~`#]{3,}$|[\[\]{}(),.;:]+$|\d+\s*\|\s*)/i;
const CODE_STATEMENT_LINE_RE =
  /^(?:import\s+(?:\*|\{|["'`]|[\w$]+\s+from\b|[\w$.]+(?:\s+as\s+[\w$]+)?\s*;?$)|export\s+(?:default\b|const\b|let\b|var\b|function\b|class\b|interface\b|type\b|async\b|\{|\*)|from\s+[\w.]+\s+import\b|(?:const|let|var)\s+[a-z_$][\w$]*\s*(?::|=)|(?:async\s+)?function\s+[a-z_$][\w$]*\s*\(|class\s+[A-Z][\w$]*\s*(?:extends\b|implements\b|\{|:)|interface\s+[A-Z][\w$]*\s*(?:extends\b|\{)|type\s+[A-Z][\w$]*\s*=|def\s+[a-z_]\w*\s*\(|return(?:\s*;?$|\s+[({["'`0-9!]|\s+[a-z_$][\w$.(]*;)|raise\s+[A-Z]\w*|throw\s+new\s+|package\s+[\w.]+;?$|\#include\s*[<"]|<[A-Za-z][\w.-]*(?:\s[^>]*)?>)/;
const ERROR_SUMMARY_LINE_RE =
  /\b(?:[A-Z]\w*(?:Error|Exception|Panic)|ERR_[A-Z0-9_]+|FATAL|FAIL(?:ED)?)\b\s*[:：]/;
const FILE_MENTION_TOKEN_RE = /(^|[\s(（【])@((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10})(?::\d+(?:-\d+)?)?(?=$|[\s,，。?!？！)）】;；])/g;

const PLACEHOLDER_HARNESS_TITLE_RE =
  /^(?:new\s+(?:session|chat|conversation|task)(?:\s*[-–—:·].*)?|empty\s+conversation|untitled(?:\s+(?:session|chat|conversation|task))?|新任务|新对话|未命名)$/i;
const SYSTEM_WRAPPER_TITLE_RE =
  /^(?:you are (?:working inside mangosteen|collaborating in (?:a )?mangosteen|an ai assistant in (?:a )?mangosteen|an independent heterogeneous|drafting the final)|#\s*task handoff|###\s*user message|请接力执行工作台需求)/i;

export function isDefaultTaskTitle(title: string): boolean {
  return DEFAULT_TASK_TITLES.has(title.trim());
}

function stripPasteBlocks(
  text: string,
  pasteBlocks?: readonly { start: number; end: number }[],
): string {
  if (!pasteBlocks || pasteBlocks.length === 0) return text;
  const sorted = [...pasteBlocks]
    .filter((b) => Number.isInteger(b.start) && Number.isInteger(b.end) && b.start >= 0 && b.end > b.start && b.end <= text.length)
    .sort((a, b) => a.start - b.start);
  if (sorted.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const block of sorted) {
    if (block.start < cursor) continue;
    out += text.slice(cursor, block.start);
    out += "\n";
    cursor = block.end;
  }
  out += text.slice(cursor);
  return out;
}

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, "\n");
}

function cleanPromptLine(rawLine: string): string {
  let line = rawLine
    .replace(/^#+\s*/, "")
    .replace(/^>\s*/, "")
    .replace(/^(?:[-*•]|\d+[.)、])\s+/, "")
    .replace(/^\/[a-z][a-z0-9_-]*(?:\s+|$)/i, "")
    .replace(FILE_MENTION_TOKEN_RE, (_m, lead: string, filePath: string) => `${lead}${path.basename(filePath)}`)
    .replace(/`([^`]{1,60})`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return "";

  for (let i = 0; i < 2; i += 1) {
    const next = line.replace(LEADING_FILLER_ZH_RE, "").replace(LEADING_FILLER_EN_RE, "").trim();
    if (!next || next === line) break;
    const nextChars = Array.from(next);
    const hasCjk = /[\u3400-\u9fff]/.test(next);
    if ((hasCjk && nextChars.length >= 4) || (!hasCjk && nextChars.length >= 6)) {
      line = next;
    } else {
      break;
    }
  }

  line = line.replace(/^["""'‘《「【]+/, "").replace(/["""'’》」】]+$/, "").trim();
  line = line.replace(/[。，,;；、:：]+$/, "").trim();
  return line;
}

function isLowSignalLine(line: string): boolean {
  if (!line) return true;
  if (STACK_OR_NOISE_LINE_RE.test(line)) return true;
  if (CODE_STATEMENT_LINE_RE.test(line) && !/[?？]$/.test(line)) return true;
  return false;
}

function pickBestLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return "";

  for (const raw of lines) {
    if (raw.startsWith("```")) continue;
    const cleaned = cleanPromptLine(raw);
    if (!cleaned) continue;
    if (!isLowSignalLine(cleaned)) return cleaned;
  }

  for (const raw of lines) {
    if (ERROR_SUMMARY_LINE_RE.test(raw)) {
      const cleaned = cleanPromptLine(raw);
      if (cleaned) return cleaned;
    }
  }

  for (const raw of lines) {
    if (raw.startsWith("```")) continue;
    const cleaned = cleanPromptLine(raw);
    if (cleaned) return cleaned;
  }
  return "";
}

function truncateDerivedTitle(line: string): string {
  const chars = Array.from(line);
  if (chars.length <= DERIVED_TITLE_MAX_CHARS) return line;

  const head = chars.slice(0, DERIVED_TITLE_MAX_CHARS).join("");
  // Prefer natural sentence/clause punctuation when it keeps enough meaning.
  const sentenceBreaks = [/[。？！?!]/g, /[；;，,：:]/g];
  for (const re of sentenceBreaks) {
    let bestEnd = -1;
    for (const match of head.matchAll(re)) {
      const idx = match.index ?? -1;
      if (idx < 0) continue;
      const charCount = Array.from(head.slice(0, idx + 1)).length;
      if (charCount >= DERIVED_TITLE_MIN_BREAK_CHARS && charCount <= DERIVED_TITLE_MAX_CHARS) {
        bestEnd = idx + 1;
      }
    }
    if (bestEnd > 0) {
      const sliced = head.slice(0, bestEnd).replace(/[。，,;；、:：]+$/, "").trim();
      if (Array.from(sliced).length >= DERIVED_TITLE_MIN_BREAK_CHARS) {
        return sliced;
      }
    }
  }

  let cut = chars.slice(0, DERIVED_TITLE_MAX_CHARS - 3).join("").trimEnd();
  // Avoid cutting an ASCII word mid-way when a recent space exists.
  if (/[A-Za-z0-9]$/.test(cut) && /[A-Za-z0-9]/.test(chars[DERIVED_TITLE_MAX_CHARS - 3] ?? "")) {
    const lastSpace = cut.lastIndexOf(" ");
    if (lastSpace >= Math.floor(cut.length * 0.55)) {
      cut = cut.slice(0, lastSpace).trimEnd();
    }
  }
  cut = cut.replace(/[，,;；、:：\-–—]+$/, "").trimEnd();
  return `${cut || chars.slice(0, DERIVED_TITLE_MAX_CHARS - 3).join("")}...`;
}

function fallbackTitleFromContext(opts?: DeriveTitleOptions): string | null {
  const mentionNames = (opts?.mentions ?? [])
    .map((m) => (m.path ? path.basename(m.path.trim()) : ""))
    .filter(Boolean);
  if (mentionNames.length > 0) {
    const first = mentionNames[0]!;
    return mentionNames.length === 1 ? `处理 ${first}` : `处理 ${first} 等 ${mentionNames.length} 个文件`;
  }
  const attNames = (opts?.attachments ?? [])
    .map((a) => (a.name ? path.basename(a.name.trim()) : ""))
    .filter(Boolean);
  if (attNames.length > 0) {
    const first = attNames[0]!;
    return attNames.length === 1 ? `查看 ${first}` : `查看 ${first} 等 ${attNames.length} 个附件`;
  }
  return null;
}

/** Derives a clean single-line title from raw user prompt text and optional context hints. */
export function deriveTitleFromPrompt(text: string, opts?: DeriveTitleOptions): string {
  const withoutPastes = stripPasteBlocks(text, opts?.pasteBlocks);
  const withoutCode = stripFencedCodeBlocks(withoutPastes);

  const picked = pickBestLine(withoutCode) || pickBestLine(withoutPastes) || pickBestLine(text);
  if (picked) {
    return truncateDerivedTitle(picked);
  }
  return fallbackTitleFromContext(opts) ?? opts?.fallback ?? "新任务";
}

/**
 * Validates and cleans a protocol-native session title emitted by an upstream agent harness
 * (e.g. AGY / Codex / Custom ACP). Returns `null` for placeholders, multiline/overlong raw prompts, or
 * Mangosteen system wrapper text so callers can safely ignore noisy harness titles.
 */
export function sanitizeHarnessSessionTitle(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;

  let clean = trimmed.replace(/\s+/g, " ");
  for (let i = 0; i < 4; i += 1) {
    const unquoted = clean
      .replace(/^["""'‘《「]+/, "")
      .replace(/["""'’》」]+$/, "")
      .trim();
    if (SYSTEM_WRAPPER_TITLE_RE.test(clean) || SYSTEM_WRAPPER_TITLE_RE.test(unquoted)) {
      return null;
    }
    const next = unquoted
      .replace(/^#+\s*/, "")
      .replace(/[。；;]+$/, "")
      .trim();
    if (next === clean) break;
    clean = next;
  }
  if (!clean) return null;

  const chars = Array.from(clean);
  if (chars.length < 2 || chars.length > Math.min(MAX_HARNESS_TITLE_CHARS, MAX_TITLE_CHARS)) {
    return null;
  }
  if (CONTROL_CHARS.test(clean) || LONE_SURROGATE.test(clean)) {
    return null;
  }
  if (PLACEHOLDER_HARNESS_TITLE_RE.test(clean) || SYSTEM_WRAPPER_TITLE_RE.test(clean)) {
    return null;
  }
  return clean;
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
