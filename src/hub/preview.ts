import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import { sanitizeOutput } from "../core/validate.ts";
import { buildSanitizedChildEnv } from "./env_sanitizer.ts";
import {
  isUntrustedSandboxEnabled,
  resolveWorktreeWriteSandboxPaths,
  wrapSpawnWithOsSandbox,
} from "./sandbox_guard.ts";

export type SandboxPreviewState = "idle" | "starting" | "running" | "failed" | "stopped";

export interface SandboxPreviewInfo {
  projectRoot: string;
  taskId: string;
  codeRoot: string;
  command: string;
  state: SandboxPreviewState;
  port: number | null;
  url: string | null;
  pid: number | null;
  startedAt: number | null;
  lastAccessAt: number | null;
  idleTimeoutMs: number;
  error?: string;
  logTail?: string;
}

export interface PreviewManagerOptions {
  bindHost?: string;
  defaultIdleTimeoutMs?: number;
  readyTimeoutMs?: number;
  /** Ports that must NEVER be accepted by port sniffing (e.g. Hub's own listening port). */
  getExcludedPorts?: () => ReadonlySet<number>;
  onChange?: (info: SandboxPreviewInfo) => void;
}

interface PreviewEntry {
  key: string;
  projectRoot: string;
  taskId: string;
  codeRoot: string;
  command: string;
  state: SandboxPreviewState;
  host: string;
  port: number | null;
  url: string | null;
  pid: number | null;
  child: ChildProcess | null;
  startedAt: number | null;
  lastAccessAt: number | null;
  idleTimeoutMs: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  logTail: string;
  error?: string;
  stopping: boolean;
  childExited: boolean;
  exitCode: number | null;
  spawnError?: string;
  startingPromise?: Promise<SandboxPreviewInfo>;
}

const MAX_LOG_TAIL_CHARS = 16 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_READY_TIMEOUT_MS = 45_000;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const LOCAL_URL_PORT_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{2,5})\b/gi;
const PORT_CONFLICT_LINE_RE = /\b(?:already\s+in\s+use|in\s+use|EADDRINUSE|trying\s+another)\b/i;

export function stripAnsiCodes(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

/**
 * Extracts candidate local TCP ports from a single stdout/stderr log line after stripping ANSI codes.
 * Intentionally ignores lines reporting port conflicts (e.g. Vite "Port 5173 is in use, trying another...").
 */
export function extractCandidatePortsFromLine(rawLine: string): number[] {
  const clean = stripAnsiCodes(rawLine);
  if (!clean || PORT_CONFLICT_LINE_RE.test(clean)) return [];
  const ports: number[] = [];
  LOCAL_URL_PORT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LOCAL_URL_PORT_RE.exec(clean)) !== null) {
    const port = Number(match[1]);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      ports.push(port);
    }
  }
  return ports;
}

/**
 * Zero-config preview command detector: inspects `package.json` for a `dev` script and picks the
 * repository's package manager based on lockfiles (`bun`, `pnpm`, `yarn`, fallback `npm`).
 */
export function detectDefaultPreviewCommand(codeRoot: string): string | null {
  try {
    const pkgPath = path.join(codeRoot, "package.json");
    if (!fs.existsSync(pkgPath)) return null;
    const raw = fs.readFileSync(pkgPath, "utf8");
    if (raw.length > 512 * 1024) return null;
    const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    const devScript = typeof parsed?.scripts?.dev === "string" ? parsed.scripts.dev.trim() : "";
    if (!devScript) return null;
    if (fs.existsSync(path.join(codeRoot, "bun.lock")) || fs.existsSync(path.join(codeRoot, "bun.lockb"))) {
      return "bun run dev";
    }
    if (fs.existsSync(path.join(codeRoot, "pnpm-lock.yaml"))) {
      return "pnpm run dev";
    }
    if (fs.existsSync(path.join(codeRoot, "yarn.lock"))) {
      return "yarn dev";
    }
    return "npm run dev";
  } catch {
    return null;
  }
}

function formatPreviewUrl(host: string, port: number): string {
  return host.includes(":") ? `http://[${host}]:${port}` : `http://${host}:${port}`;
}

const IS_LITTLE_ENDIAN = os.endianness() === "LE";
const PROC_IPV4_LOOPBACK_HEX = IS_LITTLE_ENDIAN ? "0100007F" : "7F000001";
const PROC_IPV4_ANY_HEX = "00000000";
const PROC_IPV6_LOOPBACK_HEX = IS_LITTLE_ENDIAN
  ? "00000000000000000000000001000000"
  : "00000000000000000000000000000001";
const PROC_IPV6_ANY_HEX = "00000000000000000000000000000000";
const PROC_IPV6_V4MAPPED_LOOPBACK_HEX = IS_LITTLE_ENDIAN
  ? "0000000000000000FFFF00000100007F"
  : "00000000000000000000FFFF7F000001";
const PROC_IPV6_V4MAPPED_ANY_HEX = IS_LITTLE_ENDIAN
  ? "0000000000000000FFFF000000000000"
  : "00000000000000000000FFFF00000000";
const MAX_LINE_BUF_CHARS = 8192;

/**
 * Resolves the exact loopback host addresses (`"127.0.0.1"` / `"::1"`) on `port` that are actively
 * listened on by a process belonging to `rootPid`'s process group (`-pgid` or descendant tree),
 * and NEVER by the Hub process itself.
 * Only verifies the exact address family owned by the child (e.g. a listener on `[::1]:port`
 * authorizes `"::1"` only, never an unrelated IPv4 listener on `127.0.0.1:port`).
 * Fail-closed (`[]`) on unknown/unreadable OS state to prevent SSRF via spoofed stdout URLs.
 */
export function resolveOwnedLoopbackHostsForProcessGroup(rootPid: number, port: number): string[] {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 1 || rootPid === process.pid) return [];
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];

  if (process.platform === "linux") {
    try {
      const groupPids = new Set<number>();
      const parentByPid = new Map<number, number>();
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid === process.pid) continue;
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
          const closeParen = stat.lastIndexOf(")");
          if (closeParen < 0) continue;
          const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
          // fields[0]=state, fields[1]=ppid, fields[2]=pgrp
          const ppid = Number(fields[1]);
          const pgrp = Number(fields[2]);
          if (Number.isFinite(ppid)) parentByPid.set(pid, ppid);
          if (pid === rootPid || pgrp === rootPid) {
            groupPids.add(pid);
          }
        } catch {
          // Process exited mid-scan.
        }
      }
      // Include descendants even if a child created a sub-process-group.
      for (const pid of parentByPid.keys()) {
        if (groupPids.has(pid)) continue;
        let cur: number | undefined = pid;
        for (let depth = 0; depth < 16 && cur !== undefined; depth++) {
          const parent = parentByPid.get(cur);
          if (parent === undefined || parent <= 1 || parent === process.pid) break;
          if (parent === rootPid || groupPids.has(parent)) {
            groupPids.add(pid);
            break;
          }
          cur = parent;
        }
      }
      if (groupPids.size === 0) return [];

      const socketInodes = new Set<string>();
      for (const pid of groupPids) {
        try {
          for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
            try {
              const link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
              const m = /^socket:\[(\d+)\]$/.exec(link);
              if (m?.[1]) socketInodes.add(m[1]);
            } catch {
              // Fd closed.
            }
          }
        } catch {
          // Process exited or unreadable.
        }
      }
      if (socketInodes.size === 0) return [];

      const ownedHosts = new Set<string>();
      const portHex = port.toString(16).toUpperCase().padStart(4, "0");
      for (const procFile of ["/proc/net/tcp", "/proc/net/tcp6"] as const) {
        try {
          const content = fs.readFileSync(procFile, "utf8");
          for (const line of content.split(/\r?\n/).slice(1)) {
            const cols = line.trim().split(/\s+/);
            if (cols.length < 10) continue;
            const localAddr = cols[1] ?? "";
            const state = cols[3] ?? "";
            const inode = cols[9] ?? "";
            if (state !== "0A") continue; // TCP_LISTEN
            const colonIdx = localAddr.lastIndexOf(":");
            if (colonIdx < 0) continue;
            if (localAddr.slice(colonIdx + 1).toUpperCase() !== portHex || !socketInodes.has(inode)) {
              continue;
            }
            const ipHex = localAddr.slice(0, colonIdx).toUpperCase();
            if (procFile === "/proc/net/tcp") {
              if (ipHex === PROC_IPV4_LOOPBACK_HEX || ipHex === PROC_IPV4_ANY_HEX) {
                ownedHosts.add("127.0.0.1");
              }
            } else {
              if (ipHex === PROC_IPV6_LOOPBACK_HEX || ipHex === PROC_IPV6_ANY_HEX) {
                ownedHosts.add("::1");
              } else if (ipHex === PROC_IPV6_V4MAPPED_LOOPBACK_HEX || ipHex === PROC_IPV6_V4MAPPED_ANY_HEX) {
                ownedHosts.add("127.0.0.1");
              }
            }
          }
        } catch {
          // Ignore unavailable proc net table (e.g. IPv6 disabled).
        }
      }
      return Array.from(ownedHosts);
    } catch {
      return [];
    }
  }

  if (process.platform === "darwin") {
    try {
      const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fptn"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      });
      const ownedHosts = new Set<string>();
      const pidOwnedCache = new Map<number, boolean>();
      const isPidOwned = (pid: number): boolean => {
        if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
        const cached = pidOwnedCache.get(pid);
        if (cached !== undefined) return cached;
        let owned = pid === rootPid;
        if (!owned) {
          try {
            const pgidStr = execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
              timeout: 1000,
            }).trim();
            owned = Number(pgidStr) === rootPid;
          } catch {
            owned = false;
          }
        }
        pidOwnedCache.set(pid, owned);
        return owned;
      };
      let currentPid = -1;
      let currentFamily = "";
      for (const line of out.split(/\r?\n/)) {
        if (!line) continue;
        const tag = line[0];
        const value = line.slice(1).trim();
        if (tag === "p") {
          currentPid = Number(value);
          currentFamily = "";
        } else if (tag === "t") {
          currentFamily = value;
        } else if (tag === "n" && isPidOwned(currentPid)) {
          const suffix = `:${port}`;
          if (!value.endsWith(suffix)) continue;
          const hostPart = value.slice(0, -suffix.length);
          if (hostPart === "127.0.0.1" || hostPart === "0.0.0.0" || (hostPart === "*" && currentFamily === "IPv4")) {
            ownedHosts.add("127.0.0.1");
          } else if (
            hostPart === "[::1]" ||
            hostPart === "[::]" ||
            (hostPart === "*" && currentFamily === "IPv6")
          ) {
            ownedHosts.add("::1");
          }
        }
      }
      return Array.from(ownedHosts);
    } catch {
      return [];
    }
  }

  return [];
}

/**
 * Verifies via OS socket tables that `port` (and optionally an exact loopback `host`) is actively
 * listened on by a process belonging to `rootPid`'s process group (`-pgid` or descendant tree),
 * and NEVER by the Hub process itself.
 */
export function verifyPortOwnedByProcessGroup(rootPid: number, port: number, host?: string): boolean {
  const hosts = resolveOwnedLoopbackHostsForProcessGroup(rootPid, port);
  if (host) return hosts.includes(host);
  return hosts.length > 0;
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isGroupAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function reapProcessGroup(pid: number | undefined | null, child?: ChildProcess | null): void {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      if (!child || (child.exitCode === null && child.signalCode === null)) {
        process.kill(pid, "SIGTERM");
      }
    } catch {
      // Ignore exited process.
    }
    return;
  }
  const pgid = -pid;
  const childAlreadyExited = Boolean(child && (child.exitCode !== null || child.signalCode !== null));
  if (childAlreadyExited && !isGroupAlive(pid)) {
    return;
  }
  let alive = true;
  try {
    process.kill(pgid, "SIGTERM");
  } catch {
    alive = false;
  }
  if (!alive && !childAlreadyExited) {
    try {
      process.kill(pid, "SIGTERM");
      alive = true;
    } catch {
      alive = false;
    }
  }
  if (alive) {
    const timer = setTimeout(() => {
      const exitedNow = Boolean(child && (child.exitCode !== null || child.signalCode !== null));
      if (exitedNow) {
        if (isGroupAlive(pid)) {
          try {
            process.kill(pgid, "SIGKILL");
          } catch {
            // Process group already exited.
          }
        }
        return;
      }
      try {
        process.kill(pgid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }, 1500);
    timer.unref?.();
    child?.once("exit", () => {
      if (!isGroupAlive(pid)) {
        clearTimeout(timer);
      }
    });
  }
}

export function allocateFreePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("无法分配空闲预览端口")));
        return;
      }
      const { port } = addr;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

export function probeTcpPort(host: string, port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function appendLogTail(current: string, chunk: string): string {
  const clean = sanitizeOutput(chunk, MAX_LOG_TAIL_CHARS).text;
  if (!clean) return current;
  const combined = `${current}${clean}`;
  return combined.length > MAX_LOG_TAIL_CHARS
    ? combined.slice(combined.length - MAX_LOG_TAIL_CHARS)
    : combined;
}

function toSnapshot(entry: PreviewEntry): SandboxPreviewInfo {
  return {
    projectRoot: entry.projectRoot,
    taskId: entry.taskId,
    codeRoot: entry.codeRoot,
    command: entry.command,
    state: entry.state,
    port: entry.port,
    url: entry.url,
    pid: entry.pid,
    startedAt: entry.startedAt,
    lastAccessAt: entry.lastAccessAt,
    idleTimeoutMs: entry.idleTimeoutMs,
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.logTail ? { logTail: entry.logTail } : {}),
  };
}

export class PreviewManager {
  private readonly entries = new Map<string, PreviewEntry>();
  private readonly bindHost: string;
  private readonly defaultIdleTimeoutMs: number;
  private readonly defaultReadyTimeoutMs: number;
  private readonly getExcludedPorts?: () => ReadonlySet<number>;
  private readonly onChange?: (info: SandboxPreviewInfo) => void;

  constructor(options: PreviewManagerOptions = {}) {
    this.bindHost = options.bindHost ?? "127.0.0.1";
    this.defaultIdleTimeoutMs = options.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.defaultReadyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.getExcludedPorts = options.getExcludedPorts;
    this.onChange = options.onChange;
  }

  private isExcludedPort(port: number): boolean {
    const excluded = this.getExcludedPorts?.();
    if (excluded?.has(port)) return true;
    return false;
  }

  private makeKey(projectRoot: string, taskId: string): { key: string; base: string } {
    const base = canonicalRoot(projectRoot);
    return { key: `${base}::${taskId}`, base };
  }

  private armIdleTimer(entry: PreviewEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.idleTimeoutMs <= 0 || entry.state !== "running") return;
    entry.idleTimer = setTimeout(() => {
      if (this.entries.get(entry.key) !== entry || entry.state !== "running") return;
      this.stopPreview(entry.projectRoot, entry.taskId, "idle_timeout");
    }, entry.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  getPreview(projectRoot: string, taskId: string, commandHint = ""): SandboxPreviewInfo {
    const { key, base } = this.makeKey(projectRoot, taskId);
    const entry = this.entries.get(key);
    if (!entry) {
      return {
        projectRoot: base,
        taskId,
        codeRoot: "",
        command: commandHint,
        state: "idle",
        port: null,
        url: null,
        pid: null,
        startedAt: null,
        lastAccessAt: null,
        idleTimeoutMs: this.defaultIdleTimeoutMs,
      };
    }
    if (entry.state === "running" && !isPidAlive(entry.pid)) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      entry.state = "stopped";
      entry.pid = null;
      entry.port = null;
      entry.url = null;
      entry.child = null;
    }
    return toSnapshot(entry);
  }

  touchPreview(projectRoot: string, taskId: string): { touched: boolean; preview: SandboxPreviewInfo } {
    const { key, base } = this.makeKey(projectRoot, taskId);
    const entry = this.entries.get(key);
    if (!entry) {
      return {
        touched: false,
        preview: this.getPreview(base, taskId),
      };
    }
    if (entry.state === "running") {
      if (!isPidAlive(entry.pid)) {
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }
        entry.state = "stopped";
        entry.pid = null;
        entry.port = null;
        entry.url = null;
        entry.child = null;
        return { touched: false, preview: toSnapshot(entry) };
      }
      entry.lastAccessAt = Date.now();
      this.armIdleTimer(entry);
      const snap = toSnapshot(entry);
      this.onChange?.(snap);
      return { touched: true, preview: snap };
    }
    return { touched: false, preview: toSnapshot(entry) };
  }

  async startPreview(input: {
    projectRoot: string;
    taskId: string;
    codeRoot: string;
    command: string;
    expectedWorktreePath?: string | null;
    expectedBranch?: string | null;
    idleTimeoutMs?: number;
    readyTimeoutMs?: number;
  }): Promise<SandboxPreviewInfo> {
    const { key, base } = this.makeKey(input.projectRoot, input.taskId);
    const resolvedCodeRoot = canonicalRoot(input.codeRoot);
    const cleanCommand = input.command.trim() || detectDefaultPreviewCommand(resolvedCodeRoot) || "";
    if (!cleanCommand) {
      throw new MangosteenError(
        "invalid_input",
        "项目尚未配置沙箱预览命令（worktree.previewCommand），且未检测到 package.json dev 脚本",
        {
          messageKey: "preview.errCommandNotConfigured",
        },
      );
    }

    const existing = this.entries.get(key);
    if (
      existing &&
      existing.state === "running" &&
      existing.command === cleanCommand &&
      existing.codeRoot === resolvedCodeRoot &&
      isPidAlive(existing.pid)
    ) {
      existing.lastAccessAt = Date.now();
      this.armIdleTimer(existing);
      return toSnapshot(existing);
    }
    if (
      existing &&
      existing.state === "starting" &&
      existing.command === cleanCommand &&
      existing.codeRoot === resolvedCodeRoot &&
      existing.startingPromise
    ) {
      return existing.startingPromise;
    }
    if (existing) {
      this.stopPreview(base, input.taskId, "cleanup");
    }

    const idleTimeoutMs = input.idleTimeoutMs ?? this.defaultIdleTimeoutMs;
    const readyTimeoutMs = input.readyTimeoutMs ?? this.defaultReadyTimeoutMs;
    const now = Date.now();

    // Reserve entry synchronously before any `await` so concurrent starts join cleanly
    // and stop/shutdown during port allocation cancels before spawning a child.
    const entry: PreviewEntry = {
      key,
      projectRoot: base,
      taskId: input.taskId,
      codeRoot: resolvedCodeRoot,
      command: cleanCommand,
      state: "starting",
      host: this.bindHost,
      port: null,
      url: null,
      pid: null,
      child: null,
      startedAt: now,
      lastAccessAt: now,
      idleTimeoutMs,
      idleTimer: null,
      logTail: "",
      stopping: false,
      childExited: false,
      exitCode: null,
    };
    this.entries.set(key, entry);

    const isCancelled = () => entry.stopping || this.entries.get(key) !== entry;
    const destroyChildStreams = (child: ChildProcess | null) => {
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
        // Ignore stream destroy errors.
      }
    };

    const waitReady = (async (): Promise<SandboxPreviewInfo> => {
      let port: number;
      try {
        port = await allocateFreePort(this.bindHost);
      } catch (err) {
        if (!isCancelled()) {
          entry.state = "failed";
          entry.error = err instanceof Error ? err.message : String(err);
          this.onChange?.(toSnapshot(entry));
        }
        throw err instanceof MangosteenError
          ? err
          : new MangosteenError("execution_failed", `分配预览端口失败：${err instanceof Error ? err.message : String(err)}`);
      }

      if (isCancelled()) {
        throw new MangosteenError("invalid_transition", "预览启动已被取消");
      }

      const childEnv = buildSanitizedChildEnv({
        purpose: "preview",
        overrides: {
          PORT: String(port),
          HOST: this.bindHost,
          MANGOSTEEN_PREVIEW_PORT: String(port),
          MANGOSTEEN_PREVIEW_HOST: this.bindHost,
          MANGOSTEEN_ROOT: base,
          MANGOSTEEN_TASK_ID: input.taskId,
        },
      });
      const untrustedSandbox = isUntrustedSandboxEnabled();
      const failSandboxUnavailable = (): never => {
        const err = new MangosteenError(
          "capability_unsupported",
          "所需系统沙箱不可用（MANGOSTEEN_UNTRUSTED_SANDBOX=1 下预览必须启用 OS 沙箱）",
        );
        if (!isCancelled()) {
          entry.state = "failed";
          entry.error = err.message;
          this.onChange?.(toSnapshot(entry));
        }
        throw err;
      };
      if (process.platform === "win32" && untrustedSandbox) {
        failSandboxUnavailable();
      }
      const posixSpawn =
        process.platform === "win32"
          ? null
          : (() => {
              const baseSpawn = {
                command: "bash",
                args: ["-lc", cleanCommand],
                displayCommand: cleanCommand,
                stdioPipe: false,
              };
              if (!untrustedSandbox) return baseSpawn;
              const paths = resolveWorktreeWriteSandboxPaths(base, resolvedCodeRoot, {
                ...(input.expectedWorktreePath !== undefined
                  ? { expectedWorktreePath: input.expectedWorktreePath }
                  : {}),
                ...(input.expectedBranch !== undefined ? { expectedBranch: input.expectedBranch } : {}),
              });
              const wrapped = wrapSpawnWithOsSandbox(baseSpawn, {
                readOnly: false,
                allowedWriteRoots: paths.allowedWriteRoots,
                readOnlyRoots: paths.readOnlyRoots,
                lockedReadOnlyPaths: paths.lockedReadOnlyPaths,
                purpose: "preview",
              });
              if (!wrapped.wrapped) {
                failSandboxUnavailable();
              }
              return wrapped.spawn;
            })();

      const child =
        process.platform === "win32"
          ? spawn("cmd", ["/c", cleanCommand], {
              cwd: resolvedCodeRoot,
              stdio: ["ignore", "pipe", "pipe"],
              env: childEnv,
            })
          : spawn(posixSpawn!.command, posixSpawn!.args, {
              cwd: resolvedCodeRoot,
              detached: true,
              stdio: ["ignore", "pipe", "pipe"],
              env: childEnv,
            });

      entry.port = port;
      entry.pid = child.pid ?? null;
      entry.child = child;

      if (isCancelled()) {
        reapProcessGroup(child.pid, child);
        destroyChildStreams(child);
        throw new MangosteenError("invalid_transition", "预览启动已被停止");
      }

      const candidatePorts = new Set<number>();
      let stdoutLineBuf = "";
      let stderrLineBuf = "";
      const ingestLogForPorts = (chunk: string, isStderr: boolean) => {
        const combined = (isStderr ? stderrLineBuf : stdoutLineBuf) + chunk;
        const lines = combined.split(/\r?\n/);
        const rawTrailing = lines.pop() ?? "";
        const trailing = rawTrailing.length > MAX_LINE_BUF_CHARS ? rawTrailing.slice(-MAX_LINE_BUF_CHARS) : rawTrailing;
        if (isStderr) stderrLineBuf = trailing;
        else stdoutLineBuf = trailing;
        for (const line of lines) {
          for (const p of extractCandidatePortsFromLine(line)) {
            candidatePorts.add(p);
          }
        }
        // Also peek partial trailing line in case a dev server prints its URL without a newline.
        if (trailing) {
          for (const p of extractCandidatePortsFromLine(trailing)) {
            candidatePorts.add(p);
          }
        }
      };

      child.stdout?.on("data", (buf: Buffer) => {
        const text = buf.toString("utf8");
        entry.logTail = appendLogTail(entry.logTail, text);
        ingestLogForPorts(text, false);
      });
      child.stderr?.on("data", (buf: Buffer) => {
        const text = buf.toString("utf8");
        entry.logTail = appendLogTail(entry.logTail, text);
        ingestLogForPorts(text, true);
      });
      child.on("error", (err) => {
        entry.childExited = true;
        entry.spawnError = err.message;
      });
      child.on("close", (code) => {
        entry.childExited = true;
        entry.exitCode = code;
        if (entry.stopping || this.entries.get(key) !== entry) return;
        if (entry.state === "running") {
          if (entry.idleTimer) {
            clearTimeout(entry.idleTimer);
            entry.idleTimer = null;
          }
          entry.state = code === 0 ? "stopped" : "failed";
          entry.pid = null;
          entry.port = null;
          entry.url = null;
          entry.child = null;
          if (code !== 0) {
            entry.error = `预览服务已退出（exit code ${code ?? "unknown"}）`;
          }
          this.onChange?.(toSnapshot(entry));
        }
      });

      const isPortUsedByOtherEntry = (candPort: number): boolean => {
        for (const other of this.entries.values()) {
          if (other === entry) continue;
          if ((other.state === "running" || other.state === "starting") && other.port === candPort && isPidAlive(other.pid)) {
            return true;
          }
        }
        return false;
      };

      const deadline = Date.now() + readyTimeoutMs;
      while (!isCancelled() && !entry.childExited && Date.now() <= deadline) {
        let readyPort: number | null = null;
        let readyHost = this.bindHost;

        // 1. Probe Hub-allocated $PORT first (supports IPv4 127.0.0.1 and, when owned by child, IPv6 ::1).
        if (!this.isExcludedPort(port)) {
          if (await probeTcpPort(this.bindHost, port, 250)) {
            readyPort = port;
            readyHost = this.bindHost;
          } else if (
            this.bindHost === "127.0.0.1" &&
            (process.platform === "win32" ||
              (typeof child.pid === "number" && child.pid > 0 && verifyPortOwnedByProcessGroup(child.pid, port, "::1"))) &&
            (await probeTcpPort("::1", port, 250))
          ) {
            readyPort = port;
            readyHost = "::1";
          }
        }

        // 2. If the dev server ignored $PORT (e.g. hardcoded Vite 5173 / Next 3000), check
        //    ANSI-stripped sniffed ports ONLY on exact loopback hosts verified by OS socket-table
        //    `-pgid` ownership to prevent SSRF or connecting to a sibling/unrelated listener.
        if (readyPort === null && typeof child.pid === "number" && child.pid > 0 && candidatePorts.size > 0) {
          for (const candPort of Array.from(candidatePorts)) {
            if (candPort === port || this.isExcludedPort(candPort) || isPortUsedByOtherEntry(candPort)) {
              continue;
            }
            const ownedHosts = resolveOwnedLoopbackHostsForProcessGroup(child.pid, candPort);
            if (ownedHosts.length === 0) {
              continue;
            }
            const orderedHosts = ownedHosts.includes(this.bindHost)
              ? [this.bindHost, ...ownedHosts.filter((h) => h !== this.bindHost)]
              : ownedHosts;
            for (const candHost of orderedHosts) {
              if (await probeTcpPort(candHost, candPort, 250)) {
                readyPort = candPort;
                readyHost = candHost;
                break;
              }
            }
            if (readyPort !== null) break;
          }
        }

        if (isCancelled()) {
          reapProcessGroup(child.pid, child);
          destroyChildStreams(child);
          throw new MangosteenError("invalid_transition", "预览启动已被停止");
        }
        if (readyPort !== null && !entry.childExited) {
          entry.state = "running";
          entry.port = readyPort;
          entry.host = readyHost;
          entry.url = formatPreviewUrl(readyHost, readyPort);
          entry.lastAccessAt = Date.now();
          this.armIdleTimer(entry);
          const snap = toSnapshot(entry);
          this.onChange?.(snap);
          return snap;
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      if (isCancelled()) {
        reapProcessGroup(child.pid, child);
        destroyChildStreams(child);
        throw new MangosteenError("invalid_transition", "预览启动已被停止");
      }

      const failMsg = entry.spawnError
        ? `预览启动失败：${entry.spawnError}`
        : entry.childExited
          ? `预览进程在端口 ${port} 就绪前提前退出（exit code ${entry.exitCode ?? "unknown"}）`
          : `预览服务在 ${Math.round(readyTimeoutMs / 1000)}s 内未监听端口 ${port}`;
      reapProcessGroup(child.pid, child);
      destroyChildStreams(child);
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      entry.state = "failed";
      entry.pid = null;
      entry.port = null;
      entry.url = null;
      entry.child = null;
      entry.error = failMsg;
      const snap = toSnapshot(entry);
      this.onChange?.(snap);
      throw new MangosteenError("execution_failed", failMsg, { preview: snap });
    })();

    entry.startingPromise = waitReady;
    try {
      return await waitReady;
    } finally {
      delete entry.startingPromise;
    }
  }

  stopPreview(
    projectRoot: string,
    taskId: string,
    reason: "manual" | "idle_timeout" | "cleanup" | "shutdown" = "manual",
  ): { stopped: boolean; preview: SandboxPreviewInfo } {
    const { key, base } = this.makeKey(projectRoot, taskId);
    const entry = this.entries.get(key);
    if (!entry) {
      return {
        stopped: false,
        preview: {
          projectRoot: base,
          taskId,
          codeRoot: "",
          command: "",
          state: "idle",
          port: null,
          url: null,
          pid: null,
          startedAt: null,
          lastAccessAt: null,
          idleTimeoutMs: this.defaultIdleTimeoutMs,
        },
      };
    }

    const wasActive = entry.state === "running" || entry.state === "starting" || isPidAlive(entry.pid);
    entry.stopping = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    const targetPid = entry.pid;
    const child = entry.child;
    reapProcessGroup(targetPid, child);
    try {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    } catch {
      // Ignore stream destroy errors.
    }
    entry.state = "stopped";
    entry.pid = null;
    entry.port = null;
    entry.url = null;
    entry.child = null;
    delete entry.error;
    const snap = toSnapshot(entry);
    if (reason !== "shutdown" && wasActive) {
      this.onChange?.(snap);
    }
    return { stopped: wasActive, preview: snap };
  }

  stopProjectPreviews(projectRoot: string): number {
    let targetRoot = projectRoot;
    try {
      targetRoot = canonicalRoot(projectRoot);
    } catch {
      // Directory may have been moved or removed before cleanup; match raw path if needed.
    }
    let stopped = 0;
    for (const entry of Array.from(this.entries.values())) {
      if (entry.projectRoot !== targetRoot) continue;
      this.stopPreview(entry.projectRoot, entry.taskId, "cleanup");
      this.entries.delete(entry.key);
      stopped += 1;
    }
    return stopped;
  }

  isActivePort(port: number, taskId?: string): boolean {
    if (!Number.isInteger(port) || port <= 0) return false;
    for (const entry of this.entries.values()) {
      if ((entry.state === "running" || entry.state === "starting") && entry.port === port && isPidAlive(entry.pid)) {
        if (taskId && entry.taskId !== taskId) continue;
        return true;
      }
    }
    return false;
  }

  /**
   * Validates that `port` belongs to an active preview entry (anti-SSRF gate for remote preview
   * proxying), refreshes its idle lease so active browsing never hits the 15m idle kill, and
   * returns the verified loopback target host (`127.0.0.1` or `::1`).
   */
  touchActivePort(port: number, taskId?: string): { host: string; port: number } | null {
    if (!Number.isInteger(port) || port <= 0) return null;
    for (const entry of this.entries.values()) {
      if ((entry.state === "running" || entry.state === "starting") && entry.port === port && isPidAlive(entry.pid)) {
        if (taskId && entry.taskId !== taskId) continue;
        if (entry.state === "running") {
          entry.lastAccessAt = Date.now();
          this.armIdleTimer(entry);
        }
        return { host: entry.host || this.bindHost, port };
      }
    }
    return null;
  }

  stopAll(): void {
    for (const entry of Array.from(this.entries.values())) {
      this.stopPreview(entry.projectRoot, entry.taskId, "shutdown");
    }
    this.entries.clear();
  }
}
