import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  attachmentExtension,
  detectRasterImageFormat,
  normalizeAttachmentName,
} from "../core/attachments.ts";
import { ingestTaskGeneratedAttachments } from "../core/engine.ts";
import { atomicWriteBuffer, canonicalRoot, resolveSafePath } from "../core/fs.ts";
import {
  MAX_ATTACHMENTS_PER_ITEM,
  MAX_ATTACHMENT_BYTES,
  type AttachmentMeta,
  type HarnessId,
} from "../core/types.ts";

export const MGS_ATTACHMENT_SCHEME = "mgs-attachment://";

export interface CapturedGeneratedMedia {
  savedPath?: string;
  base64Data?: string;
  mimeType?: string;
  fileName?: string;
  caption?: string;
  origin: "codex_image_gen" | "acp_content" | "markdown_ref" | "trusted_dir_scan";
}

export interface TrustedMediaPathOverrides {
  codexHome?: string;
  agyBrainBase?: string;
}

export interface PreRunImageSnapshot {
  files: Map<string, { size: number; mtimeMs: number }>;
}

const RASTER_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SKIP_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  ".cache",
  ".mangosteen",
  ".system_generated",
  ".user_uploaded",
]);
const MAX_SCAN_FILES = 1000;

function canonicalIfExists(dirPath: string): string | null {
  try {
    if (!dirPath || !fs.existsSync(dirPath)) return null;
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    return canonicalRoot(dirPath);
  } catch {
    return null;
  }
}

export function resolveCodexGeneratedImagesDir(
  sessionId?: string,
  overrides?: TrustedMediaPathOverrides,
): string | null {
  if (!sessionId || !SAFE_SESSION_ID_RE.test(sessionId)) return null;
  const codexHome = overrides?.codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  return path.join(codexHome, "generated_images", sessionId);
}

export function resolveAgyBrainDir(
  sessionId?: string,
  overrides?: TrustedMediaPathOverrides,
): string | null {
  if (!sessionId || !SAFE_SESSION_ID_RE.test(sessionId)) return null;
  const brainBase =
    overrides?.agyBrainBase?.trim() || path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  return path.join(brainBase, sessionId);
}

/**
 * 解析当前 run 允许读取并入库的受信任图片根目录白名单：
 * - 始终包含当前任务的 `codeRoot`（通用会话 scratch 或项目 worktree）；
 * - Codex 仅追加本轮 `threadId` 专属的 `$CODEX_HOME/generated_images/<threadId>`；
 * - AGY 仅追加本轮 `conversationId` 专属的 `~/.gemini/antigravity-cli/brain/<conversationId>`。
 */
export function resolveTrustedMediaRoots(input: {
  harness: HarnessId;
  codeRoot: string;
  sessionId?: string;
  overrides?: TrustedMediaPathOverrides;
}): { allRoots: string[]; sessionOutputRoots: string[]; canonicalCodeRoot: string | null } {
  const canonicalCodeRoot = canonicalIfExists(input.codeRoot);
  const sessionOutputRoots: string[] = [];

  if (input.harness === "codex") {
    const dir = resolveCodexGeneratedImagesDir(input.sessionId, input.overrides);
    const canon = dir ? canonicalIfExists(dir) : null;
    if (canon) sessionOutputRoots.push(canon);
  } else if (input.harness === "agy") {
    const dir = resolveAgyBrainDir(input.sessionId, input.overrides);
    const canon = dir ? canonicalIfExists(dir) : null;
    if (canon) sessionOutputRoots.push(canon);
  }

  const allSet = new Set<string>();
  if (canonicalCodeRoot) allSet.add(canonicalCodeRoot);
  for (const r of sessionOutputRoots) allSet.add(r);
  return {
    allRoots: Array.from(allSet),
    sessionOutputRoots,
    canonicalCodeRoot,
  };
}

function isContainedInAnyRoot(realFile: string, roots: readonly string[]): boolean {
  return roots.some((root) => realFile.startsWith(`${root}${path.sep}`));
}

function walkRasterImages(rootDir: string, maxDepth = 4): Array<{ realPath: string; size: number; mtimeMs: number }> {
  const results: Array<{ realPath: string; size: number; mtimeMs: number }> = [];
  const canonRoot = canonicalIfExists(rootDir);
  if (!canonRoot) return results;

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || results.length >= MAX_SCAN_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= MAX_SCAN_FILES) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        const ext = attachmentExtension(entry.name);
        if (!RASTER_EXTS.has(ext)) continue;
        const abs = path.join(dir, entry.name);
        try {
          const st = fs.lstatSync(abs);
          if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_ATTACHMENT_BYTES) continue;
          const real = fs.realpathSync(abs);
          if (!real.startsWith(`${canonRoot}${path.sep}`)) continue;
          results.push({ realPath: real, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // Skip unreadable files.
        }
      }
    }
  };

  walk(canonRoot, 0);
  return results;
}

/**
 * 运行前拍摄受信任目录中的图片快照，供 run 结束后精准识别“本轮新生成/更新”的图片。
 */
export function snapshotTrustedRunImages(input: {
  harness: HarnessId;
  codeRoot: string;
  isGeneral: boolean;
  existingSessionId?: string;
  overrides?: TrustedMediaPathOverrides;
}): PreRunImageSnapshot {
  const files = new Map<string, { size: number; mtimeMs: number }>();
  const { sessionOutputRoots, canonicalCodeRoot } = resolveTrustedMediaRoots({
    harness: input.harness,
    codeRoot: input.codeRoot,
    sessionId: input.existingSessionId,
    overrides: input.overrides,
  });

  const dirsToScan: string[] = [...sessionOutputRoots];
  if (input.isGeneral && canonicalCodeRoot) {
    dirsToScan.push(canonicalCodeRoot);
  }

  for (const dir of dirsToScan) {
    for (const item of walkRasterImages(dir)) {
      files.set(item.realPath, { size: item.size, mtimeMs: item.mtimeMs });
    }
  }
  return { files };
}

export function readTrustedRasterImage(
  candidatePath: string,
  trustedRoots: readonly string[],
): { realPath: string; name: string; bytes: Buffer } | null {
  if (!candidatePath || candidatePath.includes("\0") || trustedRoots.length === 0) return null;
  const ext = attachmentExtension(candidatePath);
  if (!RASTER_EXTS.has(ext)) return null;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(candidatePath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null;
  if (stat.size <= 0 || stat.size > MAX_ATTACHMENT_BYTES) return null;

  let realPath: string;
  try {
    realPath = fs.realpathSync(candidatePath);
  } catch {
    return null;
  }
  if (!isContainedInAnyRoot(realPath, trustedRoots)) return null;

  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(realPath);
  } catch {
    return null;
  }
  if (!detectRasterImageFormat(bytes)) return null;
  return {
    realPath,
    name: path.basename(realPath),
    bytes,
  };
}

function decodeBase64Image(
  rawBase64: string,
  preferredName?: string,
): { name: string; bytes: Buffer } | null {
  const trimmed = rawBase64.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
  // Quick upper bound check before decoding (base64 expands bytes by ~4/3).
  if (cleaned.length === 0 || cleaned.length > Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 64) {
    return null;
  }
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) return null;
  const detected = detectRasterImageFormat(bytes);
  if (!detected) return null;
  const baseName = preferredName?.trim()
    ? normalizeAttachmentName(preferredName.trim())
    : `generated-${Date.now().toString(36)}.${detected.ext}`;
  const currentExt = attachmentExtension(baseName);
  const name =
    currentExt && RASTER_EXTS.has(currentExt)
      ? baseName
      : `${baseName.replace(/\.[^.]+$/, "") || "generated"}.${detected.ext}`;
  return { name, bytes };
}

function safeDecodeUriPath(raw: string): string {
  return raw
    .split("/")
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join("/");
}

function parseLocalTargetToAbsPath(rawTarget: string, codeRoot: string): string | null {
  let target = rawTarget.trim();
  if (!target) return null;
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  }
  if (!target) return null;
  if (
    /^(?:https?:|data:|blob:|javascript:|mailto:|mgs-attachment:|#)/i.test(target) ||
    target.startsWith("/api/")
  ) {
    return null;
  }

  let filePath = target;
  if (/^file:/i.test(filePath)) {
    let body = filePath.slice("file:".length);
    const hashIdx = body.indexOf("#");
    if (hashIdx >= 0) body = body.slice(0, hashIdx);
    const queryIdx = body.indexOf("?");
    if (queryIdx >= 0) body = body.slice(0, queryIdx);
    if (body.startsWith("//localhost/")) {
      body = body.slice("//localhost".length);
    } else if (body.startsWith("///")) {
      body = body.slice(2);
    } else if (body.startsWith("//")) {
      const slash = body.indexOf("/", 2);
      if (slash < 0) return null;
      body = body.slice(slash);
    }
    filePath = safeDecodeUriPath(body);
    if (/^\/[a-zA-Z]:[/\\]/.test(filePath)) {
      filePath = filePath.slice(1);
    }
  } else {
    const hashIdx = filePath.indexOf("#");
    if (hashIdx >= 0) filePath = filePath.slice(0, hashIdx);
    const queryIdx = filePath.indexOf("?");
    if (queryIdx >= 0) filePath = filePath.slice(0, queryIdx);
    filePath = safeDecodeUriPath(filePath);
  }

  if (!filePath || filePath.includes("\0")) return null;
  const ext = attachmentExtension(filePath);
  if (!RASTER_EXTS.has(ext)) return null;

  return path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(codeRoot, filePath);
}

interface MarkdownRefMatch {
  destStart: number;
  destEnd: number;
  isAutolink: boolean;
  rawTarget: string;
}

interface MdastLikeNode {
  type: string;
  url?: string;
  children?: MdastLikeNode[];
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
}

function findMatchingClosingBracket(markdown: string, openIdx: number, limitEnd: number): number {
  let depth = 0;
  for (let i = openIdx; i < limitEnd; i += 1) {
    const ch = markdown[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseDestinationToken(
  markdown: string,
  afterDelimIdx: number,
  limitEnd: number,
): { destStart: number; destEnd: number } | null {
  let pos = afterDelimIdx;
  while (pos < limitEnd && (markdown[pos] === " " || markdown[pos] === "\t" || markdown[pos] === "\r" || markdown[pos] === "\n")) {
    pos += 1;
  }
  if (pos >= limitEnd) return null;
  if (markdown[pos] === "<") {
    const start = pos;
    pos += 1;
    while (pos < limitEnd) {
      const ch = markdown[pos]!;
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === ">") {
        return { destStart: start, destEnd: pos + 1 };
      }
      if (ch === "\n") return null;
      pos += 1;
    }
    return null;
  }
  const start = pos;
  let parenDepth = 0;
  while (pos < limitEnd) {
    const ch = markdown[pos]!;
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      pos += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      pos += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") break;
    pos += 1;
  }
  return pos > start ? { destStart: start, destEnd: pos } : null;
}

function extractNodeDestinationMatch(markdown: string, node: MdastLikeNode): MarkdownRefMatch | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== "number" || typeof end !== "number" || start < 0 || end <= start || end > markdown.length) {
    return null;
  }

  if (node.type === "image") {
    if (markdown[start] !== "!" || markdown[start + 1] !== "[" || markdown[end - 1] !== ")") return null;
    const closeBracket = findMatchingClosingBracket(markdown, start + 1, end - 1);
    if (closeBracket < 0 || markdown[closeBracket + 1] !== "(") return null;
    const dest = parseDestinationToken(markdown, closeBracket + 2, end - 1);
    if (!dest) return null;
    return {
      destStart: dest.destStart,
      destEnd: dest.destEnd,
      isAutolink: false,
      rawTarget: markdown.slice(dest.destStart, dest.destEnd),
    };
  }

  if (node.type === "link") {
    if (markdown[start] === "<" && markdown[end - 1] === ">") {
      return {
        destStart: start,
        destEnd: end,
        isAutolink: true,
        rawTarget: markdown.slice(start, end),
      };
    }
    if (markdown[start] !== "[" || markdown[end - 1] !== ")") return null;
    const children = Array.isArray(node.children) ? node.children : [];
    const lastChildEnd = children.length > 0 ? children[children.length - 1]?.position?.end?.offset : undefined;
    let closeBracket = -1;
    if (typeof lastChildEnd === "number" && lastChildEnd >= start + 1 && lastChildEnd < end - 1) {
      closeBracket = markdown.indexOf("](", lastChildEnd);
    }
    if (closeBracket < 0 || closeBracket >= end - 1) {
      closeBracket = findMatchingClosingBracket(markdown, start, end - 1);
    }
    if (closeBracket < 0 || markdown[closeBracket + 1] !== "(") return null;
    const dest = parseDestinationToken(markdown, closeBracket + 2, end - 1);
    if (!dest) return null;
    return {
      destStart: dest.destStart,
      destEnd: dest.destEnd,
      isAutolink: false,
      rawTarget: markdown.slice(dest.destStart, dest.destEnd),
    };
  }

  if (node.type === "definition") {
    if (markdown[start] !== "[") return null;
    const closeBracket = findMatchingClosingBracket(markdown, start, end);
    if (closeBracket < 0 || markdown[closeBracket + 1] !== ":") return null;
    const dest = parseDestinationToken(markdown, closeBracket + 2, end);
    if (!dest) return null;
    return {
      destStart: dest.destStart,
      destEnd: dest.destEnd,
      isAutolink: false,
      rawTarget: markdown.slice(dest.destStart, dest.destEnd),
    };
  }

  return null;
}

/**
 * 基于真实 Markdown AST（含 GFM）提取图片、链接与引用定义节点的目标位置，
 * 天然跳过围栏代码块、4 空格缩进代码块、多反引号行内代码与转义文本。
 */
function findMarkdownMediaRefsOutsideCode(markdown: string): MarkdownRefMatch[] {
  if (!markdown) return [];
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as unknown as MdastLikeNode;
  const matches: MarkdownRefMatch[] = [];

  const visit = (node: MdastLikeNode) => {
    if (node.type === "image" || node.type === "link" || node.type === "definition") {
      const extracted = extractNodeDestinationMatch(markdown, node);
      if (extracted) {
        matches.push(extracted);
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };
  visit(tree);
  return matches;
}

function mirrorImageToScratch(scratchRoot: string, preferredName: string, bytes: Buffer): void {
  try {
    const canonScratch = canonicalIfExists(scratchRoot);
    if (!canonScratch) return;
    const cleanName = normalizeAttachmentName(preferredName);
    const ext = attachmentExtension(cleanName) || "png";
    const stem = cleanName.slice(0, cleanName.length - (ext.length + 1)) || "generated";
    const incomingHash = createHash("sha256").update(bytes).digest("hex");

    // Check if an identical file already exists directly in scratch root.
    for (const existing of walkRasterImages(canonScratch, 2)) {
      if (existing.size !== bytes.length) continue;
      try {
        const existingBytes = fs.readFileSync(existing.realPath);
        if (createHash("sha256").update(existingBytes).digest("hex") === incomingHash) {
          return;
        }
      } catch {
        // Ignore read error.
      }
    }

    let dest = resolveSafePath(canonScratch, `${stem}.${ext}`);
    for (let suffix = 2; fs.existsSync(dest) && suffix <= 20; suffix += 1) {
      dest = resolveSafePath(canonScratch, `${stem}-${suffix}.${ext}`);
    }
    if (!fs.existsSync(dest)) {
      atomicWriteBuffer(dest, bytes, 0o600);
    }
  } catch {
    // Best-effort mirror to scratch directory.
  }
}

export interface IngestRunMediaInput {
  projectRoot: string;
  taskId: string;
  codeRoot: string;
  isGeneral: boolean;
  harness: HarnessId;
  sessionId?: string;
  startedAt: number;
  replyText: string;
  capturedMedia?: CapturedGeneratedMedia[];
  preRunSnapshot?: PreRunImageSnapshot;
  overrides?: TrustedMediaPathOverrides;
}

export interface IngestRunMediaResult {
  attachments: AttachmentMeta[];
  rewrittenReplyText: string;
  /** Rewrites any trusted local image / file:// links that were ingested for this run into `mgs-attachment://` URLs. */
  rewriteText?: (markdown: string) => string;
}

/**
 * Run 结束后的统一多模态产物收口：
 * 1. 收集协议直出媒体（Codex `imageGeneration` 等）；
 * 2. 收集回复 Markdown 中引用且落在受信任根目录内的本地图片（AGY `brain/<convId>` / `scratch` / worktree）；
 * 3. 扫描受信任目录中本轮新生成/更新的位图（覆盖 Codex/AGY/Python 绘图兜底）；
 * 4. 校验魔数与路径 Containment 后归档到任务 `attachments/`，通用会话下同步镜像到 `scratch/`；
 * 5. 将正文里的受信任本地图片路径与 `file://` 链接安全重写为 `mgs-attachment://<attId>`。
 */
export async function collectAndIngestRunMedia(
  input: IngestRunMediaInput,
): Promise<IngestRunMediaResult> {
  const { allRoots, sessionOutputRoots, canonicalCodeRoot } = resolveTrustedMediaRoots({
    harness: input.harness,
    codeRoot: input.codeRoot,
    sessionId: input.sessionId,
    overrides: input.overrides,
  });

  interface PendingCandidate {
    name: string;
    bytes: Buffer;
    caption?: string;
    realPath?: string;
    sha256: string;
    needsScratchMirror: boolean;
  }

  const candidates: PendingCandidate[] = [];
  const byRealPath = new Map<string, PendingCandidate>();
  const bySha256 = new Map<string, PendingCandidate>();

  const registerCandidate = (item: {
    name: string;
    bytes: Buffer;
    caption?: string;
    realPath?: string;
  }): PendingCandidate | null => {
    const sha256 = createHash("sha256").update(item.bytes).digest("hex");
    const existingByHash = bySha256.get(sha256);
    if (existingByHash) {
      if (item.realPath && !byRealPath.has(item.realPath)) {
        byRealPath.set(item.realPath, existingByHash);
      }
      if (item.caption && !existingByHash.caption) {
        existingByHash.caption = item.caption;
      }
      return existingByHash;
    }
    if (candidates.length >= MAX_ATTACHMENTS_PER_ITEM) return null;
    const inScratch = Boolean(
      input.isGeneral &&
        canonicalCodeRoot &&
        item.realPath &&
        item.realPath.startsWith(`${canonicalCodeRoot}${path.sep}`),
    );
    const pending: PendingCandidate = {
      name: item.name,
      bytes: item.bytes,
      ...(item.caption ? { caption: item.caption } : {}),
      ...(item.realPath ? { realPath: item.realPath } : {}),
      sha256,
      needsScratchMirror: input.isGeneral && !inScratch,
    };
    candidates.push(pending);
    bySha256.set(sha256, pending);
    if (item.realPath) byRealPath.set(item.realPath, pending);
    return pending;
  };

  // 1. Protocol-captured media (e.g. Codex imageGeneration item).
  for (const media of input.capturedMedia ?? []) {
    if (media.savedPath) {
      const trusted = readTrustedRasterImage(media.savedPath, allRoots);
      if (trusted) {
        registerCandidate({
          name: media.fileName?.trim() || trusted.name,
          bytes: trusted.bytes,
          caption: media.caption,
          realPath: trusted.realPath,
        });
        continue;
      }
    }
    if (media.base64Data) {
      const decoded = decodeBase64Image(media.base64Data, media.fileName || (media.savedPath ? path.basename(media.savedPath) : undefined));
      if (decoded) {
        registerCandidate({
          name: decoded.name,
          bytes: decoded.bytes,
          caption: media.caption,
        });
      }
    }
  }

  // 2. Markdown-referenced local image paths / file:// image links inside trusted roots.
  const mdRefs = findMarkdownMediaRefsOutsideCode(input.replyText);
  const resolvedRefTargets = new Map<MarkdownRefMatch, PendingCandidate>();
  for (const ref of mdRefs) {
    const abs = parseLocalTargetToAbsPath(ref.rawTarget, input.codeRoot);
    if (!abs) continue;
    const trusted = readTrustedRasterImage(abs, allRoots);
    if (!trusted) continue;
    const pending = registerCandidate({
      name: trusted.name,
      bytes: trusted.bytes,
      realPath: trusted.realPath,
    });
    if (pending) {
      resolvedRefTargets.set(ref, pending);
    }
  }

  // 3. Scan trusted output roots for newly created/updated raster images during this run.
  const scanDirs: string[] = [...sessionOutputRoots];
  if (input.isGeneral && canonicalCodeRoot) {
    scanDirs.push(canonicalCodeRoot);
  }
  const preFiles = input.preRunSnapshot?.files;
  const freshThresholdMs = input.startedAt - 2000;

  for (const dir of scanDirs) {
    if (candidates.length >= MAX_ATTACHMENTS_PER_ITEM) break;
    const found = walkRasterImages(dir).sort((a, b) => a.mtimeMs - b.mtimeMs || a.realPath.localeCompare(b.realPath));
    for (const file of found) {
      if (candidates.length >= MAX_ATTACHMENTS_PER_ITEM) break;
      if (byRealPath.has(file.realPath)) continue;
      const prev = preFiles?.get(file.realPath);
      const isNewOrUpdated = prev
        ? prev.size !== file.size || Math.abs(prev.mtimeMs - file.mtimeMs) > 1
        : file.mtimeMs >= freshThresholdMs;
      if (!isNewOrUpdated) continue;
      const trusted = readTrustedRasterImage(file.realPath, allRoots);
      if (!trusted) continue;
      registerCandidate({
        name: trusted.name,
        bytes: trusted.bytes,
        realPath: trusted.realPath,
      });
    }
  }

  if (candidates.length === 0) {
    return { attachments: [], rewrittenReplyText: input.replyText };
  }

  // 4. Persist into task attachments directory (atomic & deduped under project write lock).
  const ingested = await ingestTaskGeneratedAttachments(
    input.projectRoot,
    input.taskId,
    candidates.map((c) => ({
      name: c.name,
      bytes: c.bytes,
      ...(c.caption ? { caption: c.caption } : {}),
    })),
  );

  if (ingested.length === 0) {
    return { attachments: [], rewrittenReplyText: input.replyText };
  }

  const metaBySha = new Map<string, AttachmentMeta>();
  for (const meta of ingested) {
    metaBySha.set(meta.sha256, meta);
  }

  // Mirror external generated images (e.g. Codex generated_images / AGY brain) into scratch for general tasks.
  if (input.isGeneral && canonicalCodeRoot) {
    for (const cand of candidates) {
      if (!cand.needsScratchMirror) continue;
      const meta = metaBySha.get(cand.sha256);
      if (!meta) continue;
      mirrorImageToScratch(canonicalCodeRoot, meta.name, cand.bytes);
    }
  }

  // 5. Rewrite matched local Markdown image & file:// link targets to portable `mgs-attachment://<id>`.
  let rewritten = input.replyText;
  const metaByRawTarget = new Map<string, AttachmentMeta>();
  if (resolvedRefTargets.size > 0) {
    const replacements = Array.from(resolvedRefTargets.entries())
      .map(([ref, cand]) => {
        const meta = metaBySha.get(cand.sha256);
        if (meta) metaByRawTarget.set(ref.rawTarget, meta);
        return meta ? { ref, meta } : null;
      })
      .filter((entry): entry is { ref: MarkdownRefMatch; meta: AttachmentMeta } => entry !== null)
      .sort((a, b) => b.ref.destStart - a.ref.destStart);

    let lastReplacedStart = rewritten.length + 1;
    for (const { ref, meta } of replacements) {
      if (ref.destEnd > lastReplacedStart) continue;
      const replacement = ref.isAutolink
        ? `[${meta.name}](${MGS_ATTACHMENT_SCHEME}${meta.id})`
        : `${MGS_ATTACHMENT_SCHEME}${meta.id}`;
      rewritten = `${rewritten.slice(0, ref.destStart)}${replacement}${rewritten.slice(ref.destEnd)}`;
      lastReplacedStart = ref.destStart;
    }
  }

  const rewriteText =
    metaByRawTarget.size > 0
      ? (markdown: string): string => {
          if (!markdown) return markdown;
          const refs = findMarkdownMediaRefsOutsideCode(markdown);
          if (refs.length === 0) return markdown;
          const reps: Array<{ ref: MarkdownRefMatch; meta: AttachmentMeta }> = [];
          for (const ref of refs) {
            const meta = metaByRawTarget.get(ref.rawTarget);
            if (meta) reps.push({ ref, meta });
          }
          if (reps.length === 0) return markdown;
          reps.sort((a, b) => b.ref.destStart - a.ref.destStart);
          let out = markdown;
          let lastStart = out.length + 1;
          for (const { ref, meta } of reps) {
            if (ref.destEnd > lastStart) continue;
            const replacement = ref.isAutolink
              ? `[${meta.name}](${MGS_ATTACHMENT_SCHEME}${meta.id})`
              : `${MGS_ATTACHMENT_SCHEME}${meta.id}`;
            out = `${out.slice(0, ref.destStart)}${replacement}${out.slice(ref.destEnd)}`;
            lastStart = ref.destStart;
          }
          return out;
        }
      : undefined;

  return {
    attachments: ingested,
    rewrittenReplyText: rewritten,
    ...(rewriteText ? { rewriteText } : {}),
  };
}
