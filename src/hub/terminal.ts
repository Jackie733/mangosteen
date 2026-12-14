import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";

export const MAX_TERMINAL_SCROLLBACK_CHARS = 64 * 1024;
export const MAX_TERMINAL_INPUT_BYTES = 1024 * 1024;
export const MAX_TERMINALS_PER_TASK = 4;
export const TERMINAL_COALESCE_MS = 16;
export const TERMINAL_COALESCE_BYTES = 16 * 1024;
export const TERMINAL_MIN_DIM = 1;
export const TERMINAL_MAX_DIM = 500;

export interface TerminalSessionInfo {
  id: string;
  projectRoot: string;
  taskId: string;
  cwd: string;
  cols: number;
  rows: number;
  status: "running" | "exited";
  exitCode: number | null;
  createdAt: number;
  cursor: number;
}

export type TerminalEvent =
  | { type: "output"; data: string; cursor: number }
  | { type: "exit"; exitCode: number | null; cursor: number };

export type TerminalListener = (event: TerminalEvent) => void;

export interface CreateTerminalOptions {
  projectRoot: string;
  taskId: string;
  cwd: string;
  cols?: number;
  rows?: number;
  reuseExisting?: boolean;
  /** Optional shell override (primarily for tests). */
  shell?: string;
}

/**
 * Append output to a UTF-16 surrogate-safe bounded scrollback ring buffer
 * while advancing a monotonic UTF-16 code-unit cursor.
 */
export class TerminalRingBuffer {
  private buf = "";
  private endCursor = 0;

  constructor(private readonly maxChars = MAX_TERMINAL_SCROLLBACK_CHARS) {}

  get cursor(): number {
    return this.endCursor;
  }

  get startCursor(): number {
    return this.endCursor - this.buf.length;
  }

  append(chunk: string): number {
    if (!chunk) return this.endCursor;
    this.endCursor += chunk.length;
    this.buf += chunk;
    if (this.buf.length > this.maxChars) {
      let cut = this.buf.length - this.maxChars;
      // Avoid slicing in the middle of a UTF-16 surrogate pair (low surrogate at cut boundary)
      if (cut < this.buf.length) {
        const code = this.buf.charCodeAt(cut);
        if (code >= 0xdc00 && code <= 0xdfff) {
          cut += 1;
        }
      }
      this.buf = this.buf.slice(cut);
    }
    return this.endCursor;
  }

  replaySince(cursor?: number): { data: string; cursor: number; truncated: boolean } {
    const start = this.startCursor;
    if (cursor === undefined || !Number.isFinite(cursor) || cursor < 0) {
      return { data: this.buf, cursor: this.endCursor, truncated: start > 0 };
    }
    if (cursor >= this.endCursor) {
      return { data: "", cursor: this.endCursor, truncated: false };
    }
    if (cursor < start) {
      return { data: this.buf, cursor: this.endCursor, truncated: true };
    }
    return {
      data: this.buf.slice(cursor - start),
      cursor: this.endCursor,
      truncated: false,
    };
  }
}

export function validateTerminalDimensions(
  cols: unknown,
  rows: unknown,
): { cols: number; rows: number } {
  const c = cols === undefined ? 100 : Number(cols);
  const r = rows === undefined ? 30 : Number(rows);
  if (
    !Number.isInteger(c) ||
    !Number.isInteger(r) ||
    c < TERMINAL_MIN_DIM ||
    c > TERMINAL_MAX_DIM ||
    r < TERMINAL_MIN_DIM ||
    r > TERMINAL_MAX_DIM
  ) {
    throw new MangosteenError(
      "invalid_input",
      `终端尺寸必须在 ${TERMINAL_MIN_DIM}..${TERMINAL_MAX_DIM} 之间`,
    );
  }
  return { cols: c, rows: r };
}

function resolveDefaultShell(override?: string): { cmd: string; args: string[] } {
  const candidates = [
    override,
    process.env.SHELL,
    "/bin/bash",
    "/bin/zsh",
    "/bin/sh",
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const base = path.basename(candidate);
      // Avoid -l on /bin/sh since dash doesn't like some profile assumptions in minimal envs
      const args = base === "bash" || base === "zsh" ? ["-i"] : [];
      return { cmd: candidate, args };
    } catch {
      // try next candidate
    }
  }
  return { cmd: "/bin/sh", args: [] };
}

const ALLOWED_ENV_PREFIXES = ["XDG_", "LC_", "GIT_", "NVM_", "FNM_", "BUN_", "CARGO_", "RUSTUP_", "GOPATH", "GOROOT", "PYENV_", "VOLTA_", "PNPM_", "HOMEBREW_"];
const ALLOWED_ENV_KEYS = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "PATH",
  "SHELL",
  "LANG",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SSH_AUTH_SOCK",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "TZ",
  "DISPLAY",
  "WAYLAND_DISPLAY",
]);

function buildCleanShellEnv(taskId: string, shellPath: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue;
    if (ALLOWED_ENV_KEYS.has(key) || ALLOWED_ENV_PREFIXES.some((p) => key.startsWith(p))) {
      env[key] = val;
    }
  }
  env.SHELL = shellPath;
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.MANGOSTEEN_TASK_ID = taskId;
  return env;
}

interface InternalTerminalSession {
  id: string;
  projectRoot: string;
  taskId: string;
  cwd: string;
  cols: number;
  rows: number;
  status: "running" | "exited";
  exitCode: number | null;
  createdAt: number;
  ring: TerminalRingBuffer;
  decoder: TextDecoder;
  pendingOut: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
  listeners: Set<TerminalListener>;
  proc: ReturnType<typeof Bun.spawn>;
}

export class TerminalManager {
  private readonly sessions = new Map<string, InternalTerminalSession>();

  private toInfo(s: InternalTerminalSession): TerminalSessionInfo {
    return {
      id: s.id,
      projectRoot: s.projectRoot,
      taskId: s.taskId,
      cwd: s.cwd,
      cols: s.cols,
      rows: s.rows,
      status: s.status,
      exitCode: s.exitCode,
      createdAt: s.createdAt,
      cursor: s.ring.cursor,
    };
  }

  private flushPending(session: InternalTerminalSession): void {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    if (!session.pendingOut) return;
    const chunk = session.pendingOut;
    session.pendingOut = "";
    const cursor = session.ring.cursor;
    for (const listener of session.listeners) {
      try {
        listener({ type: "output", data: chunk, cursor });
      } catch {
        // Ignore individual subscriber errors
      }
    }
  }

  private scheduleOutput(session: InternalTerminalSession, text: string): void {
    if (!text) return;
    session.ring.append(text);
    session.pendingOut += text;
    if (session.pendingOut.length >= TERMINAL_COALESCE_BYTES) {
      this.flushPending(session);
      return;
    }
    if (!session.flushTimer) {
      session.flushTimer = setTimeout(() => {
        this.flushPending(session);
      }, TERMINAL_COALESCE_MS);
    }
  }

  listByTask(projectRoot: string, taskId: string): TerminalSessionInfo[] {
    const base = canonicalRoot(projectRoot);
    const out: TerminalSessionInfo[] = [];
    for (const s of this.sessions.values()) {
      if (s.projectRoot === base && s.taskId === taskId) {
        out.push(this.toInfo(s));
      }
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }

  getInfo(termId: string): TerminalSessionInfo | null {
    const s = this.sessions.get(termId);
    return s ? this.toInfo(s) : null;
  }

  createOrGet(options: CreateTerminalOptions): TerminalSessionInfo {
    const base = canonicalRoot(options.projectRoot);
    const { cols, rows } = validateTerminalDimensions(options.cols, options.rows);

    if (!fs.existsSync(options.cwd) || !fs.statSync(options.cwd).isDirectory()) {
      throw new MangosteenError("not_found", `终端工作目录不存在：${options.cwd}`);
    }

    const existingForTask = Array.from(this.sessions.values()).filter(
      (s) => s.projectRoot === base && s.taskId === options.taskId,
    );
    if (options.reuseExisting) {
      const alive = existingForTask.find((s) => s.status === "running");
      if (alive) {
        return this.toInfo(alive);
      }
    }

    // Prune exited sessions if at cap, otherwise reject creating too many live PTYs
    const liveCount = existingForTask.filter((s) => s.status === "running").length;
    if (liveCount >= MAX_TERMINALS_PER_TASK) {
      throw new MangosteenError(
        "invalid_input",
        `单个任务最多同时打开 ${MAX_TERMINALS_PER_TASK} 个终端会话`,
      );
    }
    for (const stale of existingForTask) {
      if (stale.status === "exited") {
        this.sessions.delete(stale.id);
      }
    }

    const id = `term-${randomBytes(5).toString("hex")}`;
    const { cmd, args } = resolveDefaultShell(options.shell);
    const env = buildCleanShellEnv(options.taskId, cmd);
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const ring = new TerminalRingBuffer(MAX_TERMINAL_SCROLLBACK_CHARS);

    let sessionRef: InternalTerminalSession | null = null;
    const proc = Bun.spawn([cmd, ...args], {
      cwd: options.cwd,
      env,
      terminal: {
        cols,
        rows,
        data: (_term, data) => {
          if (!sessionRef) return;
          const decoded = sessionRef.decoder.decode(data, { stream: true });
          if (decoded) {
            this.scheduleOutput(sessionRef, decoded);
          }
        },
      },
    });

    const session: InternalTerminalSession = {
      id,
      projectRoot: base,
      taskId: options.taskId,
      cwd: options.cwd,
      cols,
      rows,
      status: "running",
      exitCode: null,
      createdAt: Date.now(),
      ring,
      decoder,
      pendingOut: "",
      flushTimer: null,
      killTimer: null,
      listeners: new Set(),
      proc,
    };
    sessionRef = session;
    this.sessions.set(id, session);

    void proc.exited.then((code) => {
      if (session.killTimer) {
        clearTimeout(session.killTimer);
        session.killTimer = null;
      }
      const tail = session.decoder.decode();
      if (tail) {
        this.scheduleOutput(session, tail);
      }
      this.flushPending(session);
      session.status = "exited";
      session.exitCode = typeof code === "number" ? code : null;
      for (const listener of session.listeners) {
        try {
          listener({
            type: "exit",
            exitCode: session.exitCode,
            cursor: session.ring.cursor,
          });
        } catch {
          // ignore
        }
      }
    });

    return this.toInfo(session);
  }

  replay(termId: string, cursor?: number): {
    info: TerminalSessionInfo;
    data: string;
    cursor: number;
    truncated: boolean;
  } | null {
    const s = this.sessions.get(termId);
    if (!s) return null;
    this.flushPending(s);
    const replay = s.ring.replaySince(cursor);
    return {
      info: this.toInfo(s),
      ...replay,
    };
  }

  write(termId: string, data: string): void {
    const s = this.sessions.get(termId);
    if (!s) throw new MangosteenError("not_found", "终端会话不存在");
    if (s.status !== "running") return;
    if (Buffer.byteLength(data, "utf8") > MAX_TERMINAL_INPUT_BYTES) {
      throw new MangosteenError("invalid_input", "单次终端输入超过 1 MiB 限制");
    }
    try {
      s.proc.terminal?.write(data);
    } catch {
      // PTY already closed
    }
  }

  resize(termId: string, cols: number, rows: number): void {
    const s = this.sessions.get(termId);
    if (!s) throw new MangosteenError("not_found", "终端会话不存在");
    const validated = validateTerminalDimensions(cols, rows);
    s.cols = validated.cols;
    s.rows = validated.rows;
    if (s.status === "running") {
      try {
        s.proc.terminal?.resize(validated.cols, validated.rows);
      } catch {
        // PTY already closed
      }
    }
  }

  subscribe(termId: string, listener: TerminalListener): () => void {
    const s = this.sessions.get(termId);
    if (!s) return () => {};
    s.listeners.add(listener);
    return () => {
      s.listeners.delete(listener);
    };
  }

  close(termId: string): boolean {
    const s = this.sessions.get(termId);
    if (!s) return false;
    this.sessions.delete(termId);
    if (s.flushTimer) {
      clearTimeout(s.flushTimer);
      s.flushTimer = null;
    }
    if (s.status === "running") {
      try {
        s.proc.kill("SIGHUP");
      } catch {
        // already exited
      }
      try {
        s.proc.terminal?.close();
      } catch {
        // already closed
      }
      s.killTimer = setTimeout(() => {
        s.killTimer = null;
        if (s.status === "running") {
          try {
            s.proc.kill("SIGKILL");
          } catch {
            // already exited
          }
        }
      }, 1000);
      if (typeof (s.killTimer as { unref?: () => void }).unref === "function") {
        (s.killTimer as { unref: () => void }).unref();
      }
    }
    s.listeners.clear();
    return true;
  }

  closeByTask(projectRoot: string, taskId: string): number {
    const base = canonicalRoot(projectRoot);
    let count = 0;
    for (const s of Array.from(this.sessions.values())) {
      if (s.projectRoot === base && s.taskId === taskId) {
        if (this.close(s.id)) count += 1;
      }
    }
    return count;
  }

  closeByProject(projectRoot: string): number {
    const base = canonicalRoot(projectRoot);
    let count = 0;
    for (const s of Array.from(this.sessions.values())) {
      if (s.projectRoot === base) {
        if (this.close(s.id)) count += 1;
      }
    }
    return count;
  }

  closeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.close(id);
    }
  }
}
