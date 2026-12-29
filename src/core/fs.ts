import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { MangosteenError } from "./errors.ts";
import { MANGOSTEEN_DIR } from "./types.ts";

const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 5_000;
const WIN32_TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const inProcessQueue = new Map<string, Promise<void>>();

/**
 * Normalizes a Windows drive letter prefix (`c:\repo` -> `C:\repo`) so project IDs and prefix
 * containment checks stay consistent across tools that report mixed drive casing.
 */
export function normalizePlatformPath(filePath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32" && /^[a-z]:[\\/]/.test(filePath)) {
    return `${filePath[0]!.toUpperCase()}${filePath.slice(1)}`;
  }
  return filePath;
}

/** Returns `O_NOFOLLOW` on POSIX and `0` on Windows (where symlink checks rely on `lstatSync`). */
export function noFollowFlag(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? 0 : (fs.constants.O_NOFOLLOW ?? 0);
}

/** Applies POSIX `fchmodSync` on non-Windows platforms and no-ops safely on Windows. */
export function fchmodBestEffort(fd: number, mode: number, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") return;
  fs.fchmodSync(fd, mode);
}

/** Applies POSIX `chmodSync` on non-Windows platforms and no-ops safely on Windows. */
export function chmodBestEffort(filePath: string, mode: number, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") return;
  fs.chmodSync(filePath, mode);
}

/**
 * Runs a synchronous filesystem mutation with bounded retry on Windows transient lock errors
 * (`EBUSY` / `EPERM` / `EACCES` caused by Defender or Search Indexer holding brief handles).
 */
export function retryWin32FsSync<T>(fn: () => T, platform: NodeJS.Platform = process.platform): T {
  const maxAttempts = platform === "win32" ? 5 : 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return fn();
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (attempt + 1 >= maxAttempts || !code || !WIN32_TRANSIENT_FS_CODES.has(code)) {
        throw error;
      }
      if (typeof Bun !== "undefined" && typeof Bun.sleepSync === "function") {
        Bun.sleepSync(30 * (attempt + 1));
      }
    }
  }
  throw lastError;
}

/** Resolves and validates the canonical project root directory. */
export function canonicalRoot(root: string): string {
  if (!root || /[\x00-\x1f\x7f]/.test(root)) {
    throw new MangosteenError("invalid_path", "项目路径无效");
  }
  let resolved: string;
  try {
    resolved = normalizePlatformPath(fs.realpathSync(root));
  } catch {
    throw new MangosteenError("invalid_path", `项目目录不存在或无法访问: ${root}`);
  }
  const info = fs.statSync(resolved);
  if (!info.isDirectory()) {
    throw new MangosteenError("invalid_path", `项目路径不是目录: ${root}`);
  }
  return resolved;
}

/** Validates relative segments under an already-verified non-symlink directory inside canonicalRoot. */
export function resolveSafeSubpath(verifiedDir: string, base: string, ...relativeParts: string[]): string {
  const parts: string[] = [];
  for (const raw of relativeParts) {
    if (typeof raw !== "string" || !raw || /[\x00-\x1f\x7f\\]/.test(raw) || path.isAbsolute(raw)) {
      throw new MangosteenError("invalid_path", `非法相对路径: ${String(raw)}`);
    }
    for (const seg of raw.split("/")) {
      if (!seg || seg === "." || seg === "..") {
        throw new MangosteenError("invalid_path", `路径不允许包含空段或越界段: ${raw}`);
      }
      parts.push(seg);
    }
  }
  let cursor = verifiedDir;
  for (const seg of parts) {
    cursor = path.join(cursor, seg);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new MangosteenError("symlink_not_allowed", `不允许访问符号链接路径: ${path.relative(base, cursor)}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      if (error instanceof MangosteenError) throw error;
      throw new MangosteenError("invalid_path", `无法校验路径安全性: ${path.relative(base, cursor)}`);
    }
  }
  const baseWithSep = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  const normalizedCursor = normalizePlatformPath(cursor);
  const normalizedBase = normalizePlatformPath(baseWithSep);
  if (!normalizedCursor.startsWith(normalizedBase)) {
    throw new MangosteenError("invalid_path", "路径越出项目根目录");
  }
  return normalizedCursor;
}

/** Validates a relative path and ensures no traversal or symlink escape exists inside canonicalRoot. */
export function resolveSafePath(root: string, ...relativeParts: string[]): string {
  const base = canonicalRoot(root);
  return resolveSafeSubpath(base, base, ...relativeParts);
}

/** Reads a regular non-symlink UTF-8 file within maxBytes. */
export function readBoundedText(filePath: string, maxBytes: number): string {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new MangosteenError("not_found", `文件不存在: ${path.basename(filePath)}`);
    }
    throw error;
  }
  if (lstat.isSymbolicLink()) {
    throw new MangosteenError("symlink_not_allowed", `不允许读取符号链接: ${filePath}`);
  }
  if (!lstat.isFile()) {
    throw new MangosteenError("invalid_path", `目标不是普通文件: ${filePath}`);
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollowFlag());
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new MangosteenError("invalid_path", `目标不是普通文件: ${filePath}`);
    }
    if (stat.size > maxBytes) {
      throw new MangosteenError("corrupt_record", `文件超出最大长度限制 (${maxBytes} 字节): ${path.basename(filePath)}`);
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const bytesRead = fs.readSync(fd, buf, offset, stat.size - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, offset));
  } catch (error) {
    if (error instanceof MangosteenError) throw error;
    throw new MangosteenError("corrupt_record", `读取或解码 UTF-8 文件失败: ${path.basename(filePath)}`);
  } finally {
    fs.closeSync(fd);
  }
}

export function readJsonStrict<T>(filePath: string, maxBytes: number): T {
  const raw = readBoundedText(filePath, maxBytes);
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new MangosteenError("corrupt_record", `JSON 解析失败: ${path.basename(filePath)}`);
  }
}

function syncDirBestEffort(dir: string): void {
  try {
    const fd = fs.openSync(dir, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Some filesystems do not support fsync on directory descriptors.
  }
}

export interface AtomicWriteOptions {
  mode?: number;
  /** Defaults to true. Set false only for reproducible caches/mirrors that do not require fsync barriers. */
  durable?: boolean;
}

function normalizeAtomicWriteOptions(modeOrOptions?: number | AtomicWriteOptions): { mode?: number; durable: boolean } {
  if (typeof modeOrOptions === "number") {
    return { mode: modeOrOptions, durable: true };
  }
  return {
    mode: modeOrOptions?.mode,
    durable: modeOrOptions?.durable !== false,
  };
}

/** Atomically writes raw bytes via temp file + optional fsync + rename. */
export function atomicWriteBuffer(
  filePath: string,
  content: Buffer,
  modeOrOptions?: number | AtomicWriteOptions,
): void {
  const { mode, durable } = normalizeAtomicWriteOptions(modeOrOptions);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.tmp-${randomUUID()}`;
  const fd = fs.openSync(
    tempPath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag(),
    mode ?? 0o644,
  );
  try {
    try {
      let offset = 0;
      while (offset < content.length) {
        const written = fs.writeSync(fd, content, offset, content.length - offset);
        if (written === 0) break;
        offset += written;
      }
      if (mode !== undefined) {
        fchmodBestEffort(fd, mode);
      }
      if (durable) {
        fs.fsyncSync(fd);
      }
    } finally {
      fs.closeSync(fd);
    }
    retryWin32FsSync(() => fs.renameSync(tempPath, filePath));
    if (durable) {
      syncDirBestEffort(dir);
    }
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
}

/** Atomically writes UTF-8 text via temp file + optional fsync + rename. */
export function atomicWriteFile(
  filePath: string,
  content: string,
  modeOrOptions?: number | AtomicWriteOptions,
): void {
  atomicWriteBuffer(filePath, Buffer.from(content, "utf8"), modeOrOptions);
}

export function atomicWriteJson(
  filePath: string,
  value: unknown,
  modeOrOptions?: number | AtomicWriteOptions,
): void {
  atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`, modeOrOptions);
}

interface JsonlTraceCacheEntry {
  dev: number;
  ino: number;
  mtimeMs: number;
  parsedBytes: number;
  events: Array<{ seq: number; type: string; [key: string]: unknown }>;
  monotonic: boolean;
}

const TRACE_FILE_CACHE_MAX = 64;
const jsonlTraceCache = new Map<string, JsonlTraceCacheEntry>();

function touchTraceCache(filePath: string, entry: JsonlTraceCacheEntry): void {
  jsonlTraceCache.delete(filePath);
  jsonlTraceCache.set(filePath, entry);
  if (jsonlTraceCache.size > TRACE_FILE_CACHE_MAX) {
    const oldestKey = jsonlTraceCache.keys().next().value;
    if (oldestKey !== undefined) jsonlTraceCache.delete(oldestKey);
  }
}

/**
 * Incrementally parses append-only JSONL trace files by byte offset so `afterSeq`
 * polling is O(deltaBytes + log E) instead of re-reading and parsing the entire file.
 */
export function readJsonlTraceIncremental<T extends { seq: number; type: string }>(
  filePath: string,
  maxBytes: number,
  afterSeq: number,
  limit: number,
): { events: T[]; nextSeq: number; totalEvents: number; hasMore: boolean } {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (error) {
    jsonlTraceCache.delete(filePath);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new MangosteenError("not_found", `文件不存在: ${path.basename(filePath)}`);
    }
    throw error;
  }
  if (lstat.isSymbolicLink()) {
    jsonlTraceCache.delete(filePath);
    throw new MangosteenError("symlink_not_allowed", `不允许读取符号链接: ${filePath}`);
  }
  if (!lstat.isFile()) {
    jsonlTraceCache.delete(filePath);
    throw new MangosteenError("invalid_path", `目标不是普通文件: ${filePath}`);
  }
  if (lstat.size > maxBytes) {
    jsonlTraceCache.delete(filePath);
    throw new MangosteenError("corrupt_record", `文件超出最大长度限制 (${maxBytes} 字节): ${path.basename(filePath)}`);
  }

  let entry = jsonlTraceCache.get(filePath);
  if (!entry || entry.dev !== lstat.dev || entry.ino !== lstat.ino || lstat.size < entry.parsedBytes) {
    entry = {
      dev: lstat.dev,
      ino: lstat.ino,
      mtimeMs: lstat.mtimeMs,
      parsedBytes: 0,
      events: [],
      monotonic: true,
    };
  }

  if (lstat.size > entry.parsedBytes) {
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollowFlag());
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw new MangosteenError("invalid_path", `目标不是普通文件: ${filePath}`);
      }
      if (stat.size > maxBytes) {
        throw new MangosteenError("corrupt_record", `文件超出最大长度限制 (${maxBytes} 字节): ${path.basename(filePath)}`);
      }
      if (stat.size < entry.parsedBytes) {
        entry.parsedBytes = 0;
        entry.events = [];
        entry.monotonic = true;
      }
      const deltaSize = stat.size - entry.parsedBytes;
      if (deltaSize > 0) {
        const buf = Buffer.alloc(deltaSize);
        let offset = 0;
        while (offset < deltaSize) {
          const bytesRead = fs.readSync(fd, buf, offset, deltaSize - offset, entry.parsedBytes + offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        const slice = buf.subarray(0, offset);
        // Advance parsedBytes only up to the last complete newline so a partially written
        // trailing line will be re-read once completed.
        const lastNewlineIdx = slice.lastIndexOf(0x0a);
        const completeLen = lastNewlineIdx >= 0 ? lastNewlineIdx + 1 : 0;
        const decoder = new TextDecoder("utf-8", { fatal: true });
        if (completeLen > 0) {
          const completeText = decoder.decode(slice.subarray(0, completeLen));
          for (const line of completeText.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const obj = JSON.parse(trimmed) as { seq?: unknown; type?: unknown; [key: string]: unknown };
              if (obj && typeof obj === "object" && typeof obj.seq === "number" && typeof obj.type === "string") {
                if (entry.events.length > 0 && obj.seq < entry.events[entry.events.length - 1]!.seq) {
                  entry.monotonic = false;
                }
                entry.events.push(obj as { seq: number; type: string; [key: string]: unknown });
              }
            } catch {
              // Ignore malformed line safely.
            }
          }
          entry.parsedBytes += completeLen;
        }
        // Check any trailing line without newline (may be complete JSON at EOF).
        if (completeLen < offset) {
          try {
            const tailText = new TextDecoder("utf-8", { fatal: true }).decode(slice.subarray(completeLen));
            const trimmed = tailText.trim();
            if (trimmed) {
              const obj = JSON.parse(trimmed) as { seq?: unknown; type?: unknown; [key: string]: unknown };
              if (obj && typeof obj === "object" && typeof obj.seq === "number" && typeof obj.type === "string") {
                if (entry.events.length > 0 && obj.seq < entry.events[entry.events.length - 1]!.seq) {
                  entry.monotonic = false;
                }
                entry.events.push(obj as { seq: number; type: string; [key: string]: unknown });
                entry.parsedBytes += offset - completeLen;
              }
            }
          } catch {
            // Partial trailing line while active process writes; leave parsedBytes before it.
          }
        }
        entry.mtimeMs = stat.mtimeMs;
      }
    } catch (error) {
      jsonlTraceCache.delete(filePath);
      if (error instanceof MangosteenError) throw error;
      throw new MangosteenError("corrupt_record", `读取或解码 UTF-8 文件失败: ${path.basename(filePath)}`);
    } finally {
      fs.closeSync(fd);
    }
  }
  touchTraceCache(filePath, entry);

  const parsed = entry.events as T[];
  const totalEvents = parsed.length;
  let events: T[];
  let hasMore: boolean;

  if (entry.monotonic) {
    // Binary search for first event with seq > afterSeq.
    let lo = 0;
    let hi = totalEvents;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (parsed[mid]!.seq <= afterSeq) lo = mid + 1;
      else hi = mid;
    }
    const remaining = totalEvents - lo;
    hasMore = remaining > limit;
    events = parsed.slice(lo, hasMore ? lo + limit : totalEvents);
  } else {
    const filtered = parsed.filter((ev) => ev.seq > afterSeq);
    hasMore = filtered.length > limit;
    events = hasMore ? filtered.slice(0, limit) : filtered;
  }

  const lastAllSeq = totalEvents > 0 ? parsed[totalEvents - 1]!.seq : afterSeq;
  const nextSeq = events.length > 0 ? events[events.length - 1]!.seq : Math.max(afterSeq, lastAllSeq);
  return { events, nextSeq, totalEvents, hasMore };
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function tryBreakStaleLock(lockPath: string, staleMs = LOCK_STALE_MS): boolean {
  let preStat: fs.Stats | undefined;
  try {
    preStat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  } catch {
    return false;
  }
  if (!preStat) return false;

  let shouldBreak = false;
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: number; createdAt?: number };
    if (typeof parsed.pid === "number") {
      // Never steal a lock owned by a live process (eliminates wall-clock jump / slow-op theft).
      shouldBreak = !isProcessAlive(parsed.pid);
    } else {
      shouldBreak =
        typeof parsed.createdAt === "number"
          ? Date.now() - parsed.createdAt > staleMs
          : Date.now() - preStat.mtimeMs > staleMs;
    }
  } catch {
    shouldBreak = Date.now() - preStat.mtimeMs > staleMs;
  }
  if (!shouldBreak) return false;

  // Re-verify inode identity right before unlinking to narrow concurrent stale-break ABA races.
  try {
    const curStat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!curStat || curStat.dev !== preStat.dev || curStat.ino !== preStat.ino) {
      return false;
    }
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

function tryCreateLockFile(lockPath: string, holderMeta?: Record<string, string>): string | null {
  const token = randomUUID();
  const payload = JSON.stringify({
    token,
    pid: process.pid,
    createdAt: Date.now(),
    ...(holderMeta && Object.keys(holderMeta).length > 0 ? { holder: holderMeta } : {}),
  });
  // Write payload to a private temp file and publish via atomic `linkSync` (fails with EEXIST
  // atomically on POSIX) so no concurrent process ever observes a zero-byte lock file.
  const tmpPath = `${lockPath}.init-${token}`;
  try {
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag(),
      0o600,
    );
    try {
      fs.writeFileSync(fd, payload, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(tmpPath, lockPath);
      return token;
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        return null;
      }
      // Fallback for filesystems that do not support hard links (e.g. FAT/certain network mounts).
      if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
        try {
          const fallbackFd = fs.openSync(
            lockPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag(),
            0o600,
          );
          try {
            fs.writeFileSync(fallbackFd, payload, "utf8");
          } finally {
            fs.closeSync(fallbackFd);
          }
          return token;
        } catch (fallbackErr) {
          if ((fallbackErr as NodeJS.ErrnoException).code === "EEXIST") return null;
          throw fallbackErr;
        }
      }
      throw linkErr;
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore already-removed init file.
    }
  }
}

function readLockHolder(lockPath: string): Record<string, string> | null {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { holder?: unknown };
    if (!parsed.holder || typeof parsed.holder !== "object" || Array.isArray(parsed.holder)) {
      return null;
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.holder as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

export interface NamedAdvisoryLockOptions {
  waitTimeoutMs?: number;
  staleMs?: number;
  pollMs?: number;
  busyMessage?: string;
  holderMeta?: Record<string, string>;
  onWait?: (info: { waitedMs: number; holder: Record<string, string> | null }) => void;
  waitNotifyIntervalMs?: number;
}

const inProcessHolders = new Map<string, Record<string, string> | null>();

async function acquireAdvisoryLock(
  lockPath: string,
  options: NamedAdvisoryLockOptions = {},
): Promise<string> {
  const waitTimeoutMs = options.waitTimeoutMs ?? LOCK_WAIT_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const pollMs = options.pollMs ?? 25;
  const notifyIntervalMs = options.waitNotifyIntervalMs ?? 15_000;
  const startedWaitAt = Date.now();
  const deadline = startedWaitAt + waitTimeoutMs;
  let notifiedOnce = false;
  let lastNotifiedAt = 0;

  while (true) {
    const token = tryCreateLockFile(lockPath, options.holderMeta);
    if (token) return token;
    if (tryBreakStaleLock(lockPath, staleMs)) continue;
    const now = Date.now();
    if (now >= deadline) {
      throw new MangosteenError("lock_timeout", options.busyMessage ?? "项目正在被另一个工作台进程写入，请稍后重试");
    }
    const waitedMs = now - startedWaitAt;
    if (
      options.onWait &&
      ((!notifiedOnce && waitedMs >= 200) || (notifiedOnce && now - lastNotifiedAt >= notifyIntervalMs))
    ) {
      notifiedOnce = true;
      lastNotifiedAt = now;
      try {
        options.onWait({ waitedMs, holder: readLockHolder(lockPath) });
      } catch {
        // Progress notifications are strictly best-effort.
      }
    }
    await delay(pollMs);
  }
}

function acquireAdvisoryLockSync(lockPath: string): string {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    const token = tryCreateLockFile(lockPath);
    if (token) return token;
    if (tryBreakStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      throw new MangosteenError("lock_timeout", "文件正在被另一个工作台进程写入，请稍后重试");
    }
    if (typeof Bun !== "undefined" && typeof Bun.sleepSync === "function") {
      Bun.sleepSync(15);
    }
  }
}

function releaseAdvisoryLock(lockPath: string, token: string): void {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { token?: string };
    if (parsed.token === token) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // Lock already removed or replaced.
  }
}

/** Serializes read-modify-write operations on a shared lock file synchronously across processes. */
export function withFileLockSync<T>(lockPath: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const token = acquireAdvisoryLockSync(lockPath);
  try {
    return fn();
  } finally {
    releaseAdvisoryLock(lockPath, token);
  }
}

/** Serializes async operations both in-process and across CLI/MCP/Server processes using a named lock file. */
export async function withNamedAdvisoryLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  options: NamedAdvisoryLockOptions = {},
): Promise<T> {
  const queueKey = path.resolve(lockPath);
  const hasPrevious = inProcessQueue.has(queueKey);
  const previous = inProcessQueue.get(queueKey) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = previous.then(() => current, () => current);
  inProcessQueue.set(queueKey, tail);

  if (hasPrevious && options.onWait) {
    const waitStartedAt = Date.now();
    const notifyIntervalMs = options.waitNotifyIntervalMs ?? 15_000;
    const emitInProcessWait = () => {
      try {
        options.onWait?.({
          waitedMs: Date.now() - waitStartedAt,
          holder: inProcessHolders.get(queueKey) ?? readLockHolder(queueKey),
        });
      } catch {
        // Best-effort wait progress notification.
      }
    };
    const initialTimer = setTimeout(emitInProcessWait, 200);
    const repeatTimer = setInterval(emitInProcessWait, notifyIntervalMs);
    initialTimer.unref?.();
    repeatTimer.unref?.();
    try {
      await previous.catch(() => {});
    } finally {
      clearTimeout(initialTimer);
      clearInterval(repeatTimer);
    }
  } else {
    await previous.catch(() => {});
  }

  let token: string | null = null;
  try {
    fs.mkdirSync(path.dirname(queueKey), { recursive: true, mode: 0o700 });
    token = await acquireAdvisoryLock(queueKey, options);
    inProcessHolders.set(queueKey, options.holderMeta ?? null);
    return await fn();
  } finally {
    inProcessHolders.delete(queueKey);
    if (token !== null) {
      releaseAdvisoryLock(queueKey, token);
    }
    releaseQueue();
    if (inProcessQueue.get(queueKey) === tail) {
      inProcessQueue.delete(queueKey);
    }
  }
}

/** Serializes project writes both in-process and across CLI/MCP/Server processes. */
export async function withProjectWriteLock<T>(root: string, fn: () => Promise<T> | T): Promise<T> {
  const base = canonicalRoot(root);
  const previous = inProcessQueue.get(base) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = previous.then(() => current, () => current);
  inProcessQueue.set(base, tail);

  await previous.catch(() => {});
  const mgsDir = path.join(base, MANGOSTEEN_DIR);
  const lockPath = path.join(mgsDir, ".lock");
  let token: string | null = null;
  try {
    if (fs.existsSync(mgsDir)) {
      token = await acquireAdvisoryLock(lockPath);
    }
    return await fn();
  } finally {
    if (token !== null) {
      releaseAdvisoryLock(lockPath, token);
    }
    releaseQueue();
    if (inProcessQueue.get(base) === tail) {
      inProcessQueue.delete(base);
    }
  }
}

/** Safely lists non-symlink directory entries inside a resolved directory. */
export function listDirSafe(dirPath: string): fs.Dirent[] {
  if (!fs.existsSync(dirPath)) return [];
  const lstat = fs.lstatSync(dirPath);
  if (lstat.isSymbolicLink()) {
    throw new MangosteenError("symlink_not_allowed", `不允许读取符号链接目录: ${dirPath}`);
  }
  if (!lstat.isDirectory()) {
    throw new MangosteenError("invalid_path", `路径不是目录: ${dirPath}`);
  }
  return fs.readdirSync(dirPath, { withFileTypes: true }).filter((entry) => !entry.isSymbolicLink());
}
