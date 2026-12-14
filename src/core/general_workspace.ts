import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "./errors.ts";
import { canonicalRoot, resolveSafePath } from "./fs.ts";
import { projectMetaPath, readProjectMetaOrNull, rebuildTaskIndex, tasksIndexPath, writeProjectMeta } from "./task_store.ts";
import { GENERAL_WORKSPACE_NAME, SCHEMA_VERSION, type ProjectMetadata, type WorkspaceKind } from "./types.ts";
import { assertTaskId } from "./validate.ts";

export const GENERAL_PROJECT_META_ID = "general-workspace";

export function resolveHubBaseDir(): string {
  const custom = process.env.MANGOSTEEN_HUB_DIR?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), ".mangosteen-hub");
}

export function generalWorkspaceRoot(): string {
  return path.join(resolveHubBaseDir(), "general");
}

export function generalScratchRoot(): string {
  return path.join(resolveHubBaseDir(), "scratch");
}

export function generalTaskScratchDirPath(taskId: string): string {
  assertTaskId(taskId);
  return path.join(generalScratchRoot(), taskId);
}

export function ensureGeneralTaskScratchDir(taskId: string): string {
  assertTaskId(taskId);
  const scratchRoot = generalScratchRoot();
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  const dir = resolveSafePath(canonicalRoot(scratchRoot), taskId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return canonicalRoot(dir);
}

export function removeGeneralTaskScratchDir(taskId: string): void {
  try {
    assertTaskId(taskId);
    const scratchRoot = generalScratchRoot();
    if (!fs.existsSync(scratchRoot)) return;
    const dir = resolveSafePath(canonicalRoot(scratchRoot), taskId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Best-effort scratch cleanup.
  }
}

export function resolveWorkspaceKind(meta: ProjectMetadata | null | undefined): WorkspaceKind {
  return meta?.kind === "general" ? "general" : "project";
}

export function isGeneralWorkspaceMeta(meta: ProjectMetadata | null | undefined): boolean {
  return meta?.kind === "general";
}

export function isGeneralWorkspace(root: string): boolean {
  try {
    return isGeneralWorkspaceMeta(readProjectMetaOrNull(root));
  } catch {
    return false;
  }
}

function canonicalizePathAllowNonExistent(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    return canonicalRoot(abs);
  }
  const missingParts: string[] = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    missingParts.unshift(path.basename(cur));
    cur = parent;
  }
  const base = fs.existsSync(cur) ? canonicalRoot(cur) : cur;
  return path.join(base, ...missingParts);
}

export function isGeneralWorkspacePath(root: string): boolean {
  try {
    const target = canonicalizePathAllowNonExistent(root);
    const generalDir = canonicalizePathAllowNonExistent(generalWorkspaceRoot());
    return target === generalDir;
  } catch {
    return false;
  }
}

/**
 * Lazily and idempotently initializes `~/.mangosteen-hub/general/.mangosteen/project.json`
 * for the built-in non-project general conversation workspace.
 */
export function ensureGeneralWorkspaceInitializedSync(): { root: string; project: ProjectMetadata } {
  const dir = generalWorkspaceRoot();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = canonicalRoot(dir);
  const metaPath = projectMetaPath(base);
  const metaExists = fs.existsSync(metaPath);
  const existing = readProjectMetaOrNull(base);
  if (existing) {
    if (existing.kind === "general") {
      if (!fs.existsSync(tasksIndexPath(base))) {
        rebuildTaskIndex(base);
      }
      return { root: base, project: existing };
    }
    throw new MangosteenError(
      "conflict",
      `目录 ${base} 已包含普通 Mangosteen 项目「${existing.name}」(${existing.projectId})，拒绝覆写为内置通用会话空间`,
    );
  }
  if (metaExists) {
    throw new MangosteenError(
      "conflict",
      `目录 ${base} 已存在非通用会话的 .mangosteen/project.json，拒绝覆写为内置通用会话空间`,
    );
  }
  const now = Date.now();
  const project = writeProjectMeta(base, {
    schemaVersion: SCHEMA_VERSION,
    projectId: GENERAL_PROJECT_META_ID,
    kind: "general",
    name: GENERAL_WORKSPACE_NAME,
    privacyMode: "local",
    automation: { autoCheck: false, autoHeal: false },
    checks: { commands: [] },
    worktree: { enabled: false, autoCleanupIdleHours: 0 },
    createdAt: now,
    updatedAt: now,
  });
  if (!fs.existsSync(tasksIndexPath(base))) {
    rebuildTaskIndex(base);
  }
  return { root: base, project };
}

export interface ScratchFileEntry {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  isText: boolean;
  isImage: boolean;
  mimeType: string;
}

const SCRATCH_SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", ".cache"]);
const SCRATCH_IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const SCRATCH_TEXT_MIME: Record<string, string> = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".sh": "text/plain; charset=utf-8",
  ".sql": "text/plain; charset=utf-8",
  ".go": "text/plain; charset=utf-8",
  ".rs": "text/plain; charset=utf-8",
  ".java": "text/plain; charset=utf-8",
  ".c": "text/plain; charset=utf-8",
  ".cpp": "text/plain; charset=utf-8",
  ".h": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
};
const MAX_SCRATCH_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_SCRATCH_TEXT_PREVIEW_BYTES = 256 * 1024;
const MAX_SCRATCH_WALK_FILES = 5_000;

/**
 * Validates that `<hub>/scratch/<taskId>` is a real, non-symlink directory
 * strictly contained under the canonical scratch parent before following any path.
 */
export function resolveValidatedTaskScratchDir(taskId: string): string | null {
  assertTaskId(taskId);
  const scratchBase = generalScratchRoot();
  if (!fs.existsSync(scratchBase)) return null;
  const canonicalScratchBase = canonicalRoot(scratchBase);
  // resolveSafePath checks lstat on `taskId` under canonicalScratchBase and throws symlink_not_allowed on symlinks.
  const safeTaskDir = resolveSafePath(canonicalScratchBase, taskId);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(safeTaskDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new MangosteenError("symlink_not_allowed", "禁止读取符号链接临时目录");
  }
  if (!st.isDirectory()) {
    throw new MangosteenError("invalid_path", "临时文件目录路径不是目录");
  }
  const realTaskDir = fs.realpathSync(safeTaskDir);
  if (realTaskDir !== safeTaskDir || !realTaskDir.startsWith(`${canonicalScratchBase}${path.sep}`)) {
    throw new MangosteenError("symlink_not_allowed", "临时文件目录越出受控沙箱根目录");
  }
  return realTaskDir;
}

function classifyScratchFile(name: string, filePath: string, size: number): {
  isText: boolean;
  isImage: boolean;
  mimeType: string;
} {
  const ext = path.extname(name).toLowerCase();
  if (SCRATCH_IMAGE_MIME[ext]) {
    return { isText: false, isImage: true, mimeType: SCRATCH_IMAGE_MIME[ext]! };
  }
  if (SCRATCH_TEXT_MIME[ext]) {
    return { isText: true, isImage: false, mimeType: SCRATCH_TEXT_MIME[ext]! };
  }
  if (ext === ".pdf") {
    return { isText: false, isImage: false, mimeType: "application/pdf" };
  }
  if (ext === ".zip") {
    return { isText: false, isImage: false, mimeType: "application/zip" };
  }
  if (size <= 64 * 1024) {
    try {
      const fd = fs.openSync(filePath, "r");
      try {
        const probe = Buffer.alloc(Math.min(size, 4096));
        const read = fs.readSync(fd, probe, 0, probe.length, 0);
        if (!probe.subarray(0, read).includes(0)) {
          return { isText: true, isImage: false, mimeType: "text/plain; charset=utf-8" };
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Fall back to binary classification.
    }
  }
  return { isText: false, isImage: false, mimeType: "application/octet-stream" };
}

export function listGeneralTaskScratchFiles(taskId: string, limit = 200): ScratchFileEntry[] {
  const root = resolveValidatedTaskScratchDir(taskId);
  if (!root) return [];
  const cap = Math.max(1, Math.min(limit, 500));
  const rawEntries: Array<{
    absFile: string;
    relPath: string;
    name: string;
    size: number;
    mtimeMs: number;
  }> = [];

  const walk = (absDir: string, relPrefix: string) => {
    if (rawEntries.length >= MAX_SCRATCH_WALK_FILES) return;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (rawEntries.length >= MAX_SCRATCH_WALK_FILES) return;
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        if (SCRATCH_SKIP_DIRS.has(d.name)) continue;
        walk(path.join(absDir, d.name), relPrefix ? `${relPrefix}/${d.name}` : d.name);
      } else if (d.isFile()) {
        const absFile = path.join(absDir, d.name);
        try {
          const st = fs.lstatSync(absFile);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          const relPath = relPrefix ? `${relPrefix}/${d.name}` : d.name;
          rawEntries.push({
            absFile,
            relPath,
            name: d.name,
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        } catch {
          // Skip unreadable files.
        }
      }
    }
  };

  walk(root, "");
  rawEntries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));
  return rawEntries.slice(0, cap).map((item) => {
    const kind = classifyScratchFile(item.name, item.absFile, item.size);
    return {
      path: item.relPath,
      name: item.name,
      size: item.size,
      mtimeMs: item.mtimeMs,
      ...kind,
    };
  });
}

export function readGeneralTaskScratchFile(
  taskId: string,
  relPath: string,
  opts: { download?: boolean; raw?: boolean } = {},
): {
  entry: ScratchFileEntry;
  bytes: Buffer;
  text: string | null;
  truncated: boolean;
  headers: Record<string, string>;
} {
  assertTaskId(taskId);
  const cleanRel = relPath.trim().replace(/^\/+/, "");
  if (!cleanRel || cleanRel.includes("\0")) {
    throw new MangosteenError("invalid_input", "无效的文件路径");
  }
  const root = resolveValidatedTaskScratchDir(taskId);
  if (!root) {
    throw new MangosteenError("not_found", "当前会话暂无临时文件");
  }
  const segments = cleanRel.split("/").filter(Boolean);
  if (segments.length === 0) {
    throw new MangosteenError("invalid_input", "无效的文件路径");
  }
  const absFile = resolveSafePath(root, ...segments);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absFile);
  } catch {
    throw new MangosteenError("not_found", `未找到文件: ${cleanRel}`);
  }
  if (st.isSymbolicLink()) {
    throw new MangosteenError("symlink_not_allowed", "禁止读取符号链接文件");
  }
  if (!st.isFile()) {
    throw new MangosteenError("invalid_input", "目标路径不是普通文件");
  }
  const realFile = fs.realpathSync(absFile);
  if (!realFile.startsWith(`${root}${path.sep}`)) {
    throw new MangosteenError("symlink_not_allowed", "目标文件越出受控沙箱目录");
  }
  if (st.size > MAX_SCRATCH_DOWNLOAD_BYTES) {
    throw new MangosteenError("payload_too_large", "文件超过 20 MB 读取上限");
  }

  const name = path.basename(absFile);
  const kind = classifyScratchFile(name, absFile, st.size);
  const entry: ScratchFileEntry = {
    path: segments.join("/"),
    name,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ...kind,
  };

  const wantsRaw = Boolean(opts.download || opts.raw);
  let bytes: Buffer;
  let truncated = false;
  if (!wantsRaw && kind.isText && st.size > MAX_SCRATCH_TEXT_PREVIEW_BYTES) {
    const fd = fs.openSync(absFile, "r");
    try {
      const buf = Buffer.alloc(MAX_SCRATCH_TEXT_PREVIEW_BYTES);
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      bytes = buf.subarray(0, read);
      truncated = true;
    } finally {
      fs.closeSync(fd);
    }
  } else {
    bytes = fs.readFileSync(absFile);
  }

  const safeAsciiName = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\\r\n]/g, "_") || "download";
  const encodedName = encodeURIComponent(name).replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const disposition = opts.download || (!kind.isImage && !kind.isText) ? "attachment" : "inline";
  const headers: Record<string, string> = {
    "Content-Type": kind.mimeType,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox",
    "Cache-Control": "no-store",
    "Content-Disposition": `${disposition}; filename="${safeAsciiName}"; filename*=UTF-8''${encodedName}`,
  };

  return {
    entry,
    bytes,
    text: !wantsRaw && kind.isText ? bytes.toString("utf8") : null,
    truncated,
    headers,
  };
}
