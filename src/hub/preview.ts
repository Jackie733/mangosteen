import { spawn, type ChildProcess } from "node:child_process";
import * as net from "node:net";
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import { sanitizeOutput } from "../core/validate.ts";
import { buildSanitizedChildEnv } from "./env_sanitizer.ts";
import {
  isFullAccessUnsandboxedAllowed,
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
  onChange?: (info: SandboxPreviewInfo) => void;
}

interface PreviewEntry {
  key: string;
  projectRoot: string;
  taskId: string;
  codeRoot: string;
  command: string;
  state: SandboxPreviewState;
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
const DEFAULT_READY_TIMEOUT_MS = 20_000;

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
  private readonly onChange?: (info: SandboxPreviewInfo) => void;

  constructor(options: PreviewManagerOptions = {}) {
    this.bindHost = options.bindHost ?? "127.0.0.1";
    this.defaultIdleTimeoutMs = options.defaultIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.defaultReadyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.onChange = options.onChange;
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
    const cleanCommand = input.command.trim();
    if (!cleanCommand) {
      throw new MangosteenError("invalid_input", "项目尚未配置沙箱预览命令（worktree.previewCommand）", {
        messageKey: "preview.errCommandNotConfigured",
      });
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
              if (isFullAccessUnsandboxedAllowed()) return baseSpawn;
              const paths = resolveWorktreeWriteSandboxPaths(base, resolvedCodeRoot, {
                ...(input.expectedWorktreePath !== undefined
                  ? { expectedWorktreePath: input.expectedWorktreePath }
                  : {}),
                ...(input.expectedBranch !== undefined ? { expectedBranch: input.expectedBranch } : {}),
              });
              return wrapSpawnWithOsSandbox(baseSpawn, {
                readOnly: false,
                allowedWriteRoots: paths.allowedWriteRoots,
                readOnlyRoots: paths.readOnlyRoots,
                lockedReadOnlyPaths: paths.lockedReadOnlyPaths,
                purpose: "preview",
              }).spawn;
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

      child.stdout?.on("data", (buf: Buffer) => {
        entry.logTail = appendLogTail(entry.logTail, buf.toString("utf8"));
      });
      child.stderr?.on("data", (buf: Buffer) => {
        entry.logTail = appendLogTail(entry.logTail, buf.toString("utf8"));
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

      const deadline = Date.now() + readyTimeoutMs;
      while (!isCancelled() && !entry.childExited && Date.now() <= deadline) {
        const open = await probeTcpPort(this.bindHost, port, 250);
        if (isCancelled()) {
          reapProcessGroup(child.pid, child);
          destroyChildStreams(child);
          throw new MangosteenError("invalid_transition", "预览启动已被停止");
        }
        if (open && !entry.childExited) {
          entry.state = "running";
          entry.url = `http://${this.bindHost}:${port}`;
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

  stopAll(): void {
    for (const entry of Array.from(this.entries.values())) {
      this.stopPreview(entry.projectRoot, entry.taskId, "shutdown");
    }
    this.entries.clear();
  }
}
