import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "./errors.ts";
import { atomicWriteJson, fchmodBestEffort, isProcessAlive, noFollowFlag, readJsonStrict } from "./fs.ts";
import { resolveHubBaseDir } from "./general_workspace.ts";
import { readWindowsProcessStartTicks, readWindowsSystemBootId } from "./process_tree.ts";

/** Exit code returned when another Mangosteen Runtime already owns the hubDir lease (systemd RestartPreventExitStatus=78). */
export const RUNTIME_CONFLICT_EXIT_CODE = 78;
export const RUNTIME_PROTOCOL_VERSION = 1;
export const RUNTIME_LOCK_FILENAME = "runtime.lock";
export const RUNTIME_ID_FILENAME = "runtime.json";

export const RUNTIME_CAPABILITY_RUNTIME_ID = "runtime-id" as const;
export const RUNTIME_CAPABILITY_ATTACHED_RUNTIME = "attached-runtime" as const;
export const RUNTIME_CAPABILITY_SCOPE_LOCAL = "scope-local" as const;
export const RUNTIME_CAPABILITY_AUTOMATIONS = "automations" as const;

export const RUNTIME_CAPABILITIES_M0 = [
  RUNTIME_CAPABILITY_RUNTIME_ID,
  RUNTIME_CAPABILITY_ATTACHED_RUNTIME,
] as const;

export const RUNTIME_CAPABILITIES_M2 = [
  ...RUNTIME_CAPABILITIES_M0,
  RUNTIME_CAPABILITY_SCOPE_LOCAL,
] as const;

export type RuntimeCapability =
  | (typeof RUNTIME_CAPABILITIES_M2)[number]
  | typeof RUNTIME_CAPABILITY_AUTOMATIONS
  | (string & {});

const RUNTIME_LOCK_MAX_BYTES = 16 * 1024;
const RUNTIME_ID_MAX_BYTES = 4 * 1024;
const MAX_ACQUIRE_ATTEMPTS = 6;
const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RuntimeLockRecord {
  schemaVersion: 1;
  pid: number;
  bootId: string;
  startTicks: string;
  port: number | null;
  instanceNonce: string;
}

export interface RuntimeIdentityRecord {
  schemaVersion: 1;
  runtimeId: string;
}

export interface RuntimeHealthProbeResult {
  instanceNonce?: string;
  [key: string]: unknown;
}

export interface RuntimeLeaseOptions {
  /** Initial bound port, if already known before listen (usually updated after bind via `updatePort`). */
  port?: number | null;
  /**
   * Optional health probe called ONLY when a live conflict is confirmed, solely to enrich the user-facing
   * error message (`127.0.0.1:<port>`). Never used to decide whether an existing lock is stale.
   * Pass `null` to skip probing entirely.
   */
  probeHealth?: ((port: number) => Promise<RuntimeHealthProbeResult | null>) | null;
  /** Injectable process/OS hooks for deterministic unit tests. */
  currentPid?: number;
  getBootId?: () => string;
  getStartTicks?: (pid: number) => string | null;
  isProcessAlive?: (pid: number) => boolean;
  generateNonce?: () => string;
  linkFile?: (existingPath: string, newPath: string) => void;
}

export interface RuntimeLeaseHandle {
  readonly lockPath: string;
  readonly record: RuntimeLockRecord;
  updatePort(port: number): void;
  release(): void;
}

export function buildRuntimeCapabilities(options?: {
  scopeLocal?: boolean;
  attachedRuntime?: boolean;
  automations?: boolean;
}): string[] {
  const caps: string[] = [RUNTIME_CAPABILITY_RUNTIME_ID];
  if (options?.attachedRuntime !== false) {
    caps.push(RUNTIME_CAPABILITY_ATTACHED_RUNTIME);
  }
  if (options?.scopeLocal === true) {
    caps.push(RUNTIME_CAPABILITY_SCOPE_LOCAL);
  }
  if (options?.automations === true) {
    caps.push(RUNTIME_CAPABILITY_AUTOMATIONS);
  }
  return caps;
}

export function runtimeLockPath(hubDir: string = resolveHubBaseDir()): string {
  return path.join(hubDir, RUNTIME_LOCK_FILENAME);
}

export function runtimeIdPath(hubDir: string = resolveHubBaseDir()): string {
  return path.join(hubDir, RUNTIME_ID_FILENAME);
}

/**
 * Parses field 22 (`starttime`, clock ticks since boot) from Linux `/proc/<pid>/stat`.
 * Locates the last `)` to safely handle process names (`comm`) containing spaces or parentheses.
 */
export function parseLinuxProcStatStartTicks(statContent: string): string | null {
  const closeParen = statContent.lastIndexOf(")");
  if (closeParen < 0) return null;
  const remainder = statContent.slice(closeParen + 1).trim();
  if (!remainder) return null;
  const fields = remainder.split(/\s+/);
  // Field 3 (`state`) is at index 0 after `)`, so field 22 (`starttime`) is at index 19.
  const startTicks = fields[19];
  if (!startTicks || !/^\d+$/.test(startTicks)) return null;
  return startTicks;
}

/**
 * Parses macOS `sysctl -n kern.boottime` output (e.g. `{ sec = 1700000000, usec = 123456 } ...`)
 * into a timezone-independent boot identifier.
 */
export function parseMacOsBootTime(sysctlOutput: string): string | null {
  const trimmed = sysctlOutput.trim();
  if (!trimmed) return null;
  const match = /sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/i.exec(trimmed);
  if (match) {
    return `${match[1]}:${match[2]}`;
  }
  return trimmed;
}

export function readSystemBootId(): string {
  if (process.platform === "linux") {
    try {
      const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (bootId) return bootId;
    } catch {
      // Fall through.
    }
  } else if (process.platform === "darwin") {
    try {
      const output = execFileSync("sysctl", ["-n", "kern.boottime"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const parsed = parseMacOsBootTime(output);
      if (parsed) return parsed;
    } catch {
      // Fall through.
    }
  } else if (process.platform === "win32") {
    return readWindowsSystemBootId();
  }
  return "unknown";
}

export function readProcessStartTicks(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return parseLinuxProcStatStartTicks(stat);
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const output = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      }).trim();
      return output || null;
    } catch {
      return null;
    }
  }
  if (process.platform === "win32") {
    return readWindowsProcessStartTicks(pid);
  }
  return null;
}

function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isSafeInteger(port) && port >= 1 && port <= 65535;
}

function parseRuntimeLockPayload(raw: unknown): RuntimeLockRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (typeof obj.pid !== "number" || !Number.isSafeInteger(obj.pid) || obj.pid <= 0) return null;
  if (typeof obj.bootId !== "string" || obj.bootId.trim().length === 0) return null;
  const startTicks =
    typeof obj.startTicks === "string" && obj.startTicks.trim().length > 0
      ? obj.startTicks
      : typeof obj.startTicks === "number" && Number.isFinite(obj.startTicks)
        ? String(obj.startTicks)
        : null;
  if (!startTicks) return null;
  if (typeof obj.instanceNonce !== "string" || obj.instanceNonce.trim().length === 0) return null;
  const port = obj.port === null || obj.port === undefined ? null : isValidPort(obj.port) ? obj.port : null;
  return {
    schemaVersion: 1,
    pid: obj.pid,
    bootId: obj.bootId,
    startTicks,
    port,
    instanceNonce: obj.instanceNonce,
  };
}

/** Reads the current runtime lock file if present and valid; returns null if absent or malformed. */
export function readRuntimeLockRecord(hubDir: string = resolveHubBaseDir()): RuntimeLockRecord | null {
  const file = runtimeLockPath(hubDir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null;
  try {
    const raw = readJsonStrict<unknown>(file, RUNTIME_LOCK_MAX_BYTES);
    return parseRuntimeLockPayload(raw);
  } catch {
    return null;
  }
}

function tryPublishLockFile(
  lockPath: string,
  record: RuntimeLockRecord,
  linkFile: (existingPath: string, newPath: string) => void,
): boolean {
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  const tmpPath = `${lockPath}.init-${record.instanceNonce}`;
  try {
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag(),
      0o600,
    );
    try {
      fs.writeFileSync(fd, payload, "utf8");
      fchmodBestEffort(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    try {
      linkFile(tmpPath, lockPath);
      return true;
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        return false;
      }
      // Fallback for filesystems without hardlink support (matches src/core/fs.ts).
      if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
        try {
          const fallbackFd = fs.openSync(
            lockPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag(),
            0o600,
          );
          try {
            fs.writeFileSync(fallbackFd, payload, "utf8");
            fchmodBestEffort(fallbackFd, 0o600);
          } finally {
            fs.closeSync(fallbackFd);
          }
          return true;
        } catch (fallbackErr) {
          if ((fallbackErr as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw fallbackErr;
        }
      }
      throw linkErr;
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore already-removed init temp file.
    }
  }
}

function unlinkIfSameInode(lockPath: string, expectedStat: fs.Stats): boolean {
  try {
    const curStat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!curStat || curStat.dev !== expectedStat.dev || curStat.ino !== expectedStat.ino) {
      return false;
    }
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

async function defaultProbeHealth(port: number): Promise<RuntimeHealthProbeResult | null> {
  if (!isValidPort(port)) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(DEFAULT_HEALTH_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data as RuntimeHealthProbeResult;
  } catch {
    return null;
  }
}

type StaleReason = "corrupt_lock" | "boot_id_mismatch" | "same_pid" | "pid_not_alive" | "start_ticks_mismatch";

function evaluateLockStaleness(
  existing: RuntimeLockRecord | null,
  ctx: {
    currentPid: number;
    currentBootId: string;
    checkProcessAlive: (pid: number) => boolean;
    getStartTicks: (pid: number) => string | null;
  },
): StaleReason | null {
  if (!existing) return "corrupt_lock";
  if (existing.bootId !== ctx.currentBootId) return "boot_id_mismatch";
  if (existing.pid === ctx.currentPid) return "same_pid";
  if (!ctx.checkProcessAlive(existing.pid)) return "pid_not_alive";
  const observedStartTicks = ctx.getStartTicks(existing.pid);
  if (!observedStartTicks || observedStartTicks !== existing.startTicks) {
    return "start_ticks_mismatch";
  }
  return null;
}

/**
 * Acquires the exclusive per-hubDir Runtime process lease (`<hubDir>/runtime.lock`).
 * Uses atomic `linkSync` publishing (mode 0600) and multi-signal staleness detection
 * (`bootId`, `pid === process.pid`, liveness, `startTicks`). Throws `MangosteenError("runtime_already_running")`
 * when another live Runtime holds the lease.
 */
export async function acquireRuntimeLease(
  hubDir: string = resolveHubBaseDir(),
  options: RuntimeLeaseOptions = {},
): Promise<RuntimeLeaseHandle> {
  const resolvedHubDir = path.resolve(hubDir);
  fs.mkdirSync(resolvedHubDir, { recursive: true, mode: 0o700 });

  const lockPath = runtimeLockPath(resolvedHubDir);
  const currentPid = options.currentPid ?? process.pid;
  const getBootId = options.getBootId ?? readSystemBootId;
  const getStartTicks = options.getStartTicks ?? readProcessStartTicks;
  const checkProcessAlive = options.isProcessAlive ?? isProcessAlive;
  const generateNonce = options.generateNonce ?? randomUUID;
  const linkFile = options.linkFile ?? fs.linkSync;
  const probeHealth = options.probeHealth === undefined ? defaultProbeHealth : options.probeHealth;

  const initialPort =
    options.port === undefined || options.port === null
      ? null
      : isValidPort(options.port)
        ? options.port
        : (() => {
            throw new MangosteenError("invalid_input", `无效的 Runtime 端口: ${String(options.port)}`);
          })();

  const currentBootId = getBootId() || "unknown";
  const currentStartTicks = getStartTicks(currentPid) ?? "unknown";
  const record: RuntimeLockRecord = {
    schemaVersion: 1,
    pid: currentPid,
    bootId: currentBootId,
    startTicks: currentStartTicks,
    port: initialPort,
    instanceNonce: generateNonce(),
  };

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
    if (tryPublishLockFile(lockPath, record, linkFile)) {
      let released = false;

      const isStillOwnedBySelf = (): boolean => {
        try {
          const stat = fs.lstatSync(lockPath);
          if (stat.isSymbolicLink() || !stat.isFile()) return false;
          const disk = parseRuntimeLockPayload(readJsonStrict<unknown>(lockPath, RUNTIME_LOCK_MAX_BYTES));
          return disk?.instanceNonce === record.instanceNonce;
        } catch {
          return false;
        }
      };

      return {
        lockPath,
        get record(): RuntimeLockRecord {
          return { ...record };
        },
        updatePort(port: number): void {
          if (!isValidPort(port)) {
            throw new MangosteenError("invalid_input", `无效的 Runtime 端口: ${String(port)}`);
          }
          if (released) return;
          if (!isStillOwnedBySelf()) return;
          record.port = port;
          atomicWriteJson(lockPath, record, 0o600);
        },
        release(): void {
          if (released) return;
          released = true;
          try {
            const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
            if (!stat || stat.isSymbolicLink() || !stat.isFile()) return;
            const disk = parseRuntimeLockPayload(readJsonStrict<unknown>(lockPath, RUNTIME_LOCK_MAX_BYTES));
            if (disk?.instanceNonce === record.instanceNonce) {
              unlinkIfSameInode(lockPath, stat);
            }
          } catch {
            // Lock already removed or replaced.
          }
        },
      };
    }

    let preStat: fs.Stats | undefined;
    try {
      preStat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (!preStat) continue;
    if (preStat.isSymbolicLink()) {
      throw new MangosteenError("symlink_not_allowed", `拒绝使用符号链接作为 Runtime 锁文件: ${lockPath}`);
    }
    if (!preStat.isFile()) {
      throw new MangosteenError("invalid_path", `Runtime 锁路径不是普通文件: ${lockPath}`);
    }

    let existing: RuntimeLockRecord | null = null;
    try {
      existing = parseRuntimeLockPayload(readJsonStrict<unknown>(lockPath, RUNTIME_LOCK_MAX_BYTES));
    } catch {
      existing = null;
    }

    const staleReason = evaluateLockStaleness(existing, {
      currentPid,
      currentBootId,
      checkProcessAlive,
      getStartTicks,
    });

    if (staleReason !== null) {
      unlinkIfSameInode(lockPath, preStat);
      continue;
    }

    // Confirmed live Runtime conflict. Optional health probe ONLY enriches the error message,
    // and NEVER downgrades a live lock to stale.
    const liveHolder = existing!;
    let healthProbe: RuntimeHealthProbeResult | null = null;
    if (probeHealth && isValidPort(liveHolder.port)) {
      try {
        healthProbe = await probeHealth(liveHolder.port);
      } catch {
        healthProbe = null;
      }
    }

    const healthConfirmed = Boolean(
      healthProbe &&
        (healthProbe.instanceNonce === undefined || healthProbe.instanceNonce === liveHolder.instanceNonce),
    );
    const message = isValidPort(liveHolder.port)
      ? healthConfirmed
        ? `另一个 Mangosteen Runtime 实例 (PID ${liveHolder.pid}) 正在运行；请连接 127.0.0.1:${liveHolder.port} 上的已有服务`
        : `另一个 Mangosteen Runtime 实例 (PID ${liveHolder.pid}) 正在运行，已记录地址 127.0.0.1:${liveHolder.port}`
      : `另一个 Mangosteen Runtime 实例 (PID ${liveHolder.pid}) 正在运行`;

    throw new MangosteenError("runtime_already_running", message, {
      exitCode: RUNTIME_CONFLICT_EXIT_CODE,
      lockPath,
      holderPid: liveHolder.pid,
      holderPort: liveHolder.port,
      holderInstanceNonce: liveHolder.instanceNonce,
      healthConfirmed,
    });
  }

  throw new MangosteenError(
    "runtime_already_running",
    `无法获取 Runtime 独占锁（并发竞争）: ${lockPath}`,
    {
      exitCode: RUNTIME_CONFLICT_EXIT_CODE,
      lockPath,
    },
  );
}

/**
 * Reads `<hubDir>/runtime.json` if present.
 * Returns `null` only when the file does not exist; throws `MangosteenError("corrupt_record")`
 * if the file is unreadable, non-regular, invalid JSON, or fails schema validation.
 */
export function readRuntimeId(hubDir: string = resolveHubBaseDir()): string | null {
  const file = runtimeIdPath(hubDir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new MangosteenError("corrupt_record", `无法读取 Runtime 身份文件: ${file}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new MangosteenError("corrupt_record", `拒绝读取非普通文件的 Runtime 身份记录: ${file}`);
  }
  const raw = readJsonStrict<Record<string, unknown>>(file, RUNTIME_ID_MAX_BYTES);
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    raw.schemaVersion !== 1 ||
    typeof raw.runtimeId !== "string" ||
    !UUID_RE.test(raw.runtimeId)
  ) {
    throw new MangosteenError("corrupt_record", `Runtime 身份文件损坏: ${file}`);
  }
  return raw.runtimeId;
}

/**
 * Returns the persistent `runtimeId` from `<hubDir>/runtime.json`, creating it atomically (mode 0600)
 * with `randomUUID()` ONLY when the file does not exist.
 * Never silently regenerates a corrupt file — throws `MangosteenError("corrupt_record")`.
 */
export function ensureRuntimeId(hubDir: string = resolveHubBaseDir()): string {
  const existing = readRuntimeId(hubDir);
  if (existing !== null) return existing;

  const resolvedHubDir = path.resolve(hubDir);
  fs.mkdirSync(resolvedHubDir, { recursive: true, mode: 0o700 });
  const record: RuntimeIdentityRecord = {
    schemaVersion: 1,
    runtimeId: randomUUID(),
  };
  atomicWriteJson(runtimeIdPath(resolvedHubDir), record, 0o600);
  return record.runtimeId;
}
