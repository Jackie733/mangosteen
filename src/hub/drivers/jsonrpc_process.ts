import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { resolveCommandSpawn } from "../../core/shell.ts";
import { killProcessGroup } from "../executor/types.ts";

const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

export interface LineFramer {
  push(buf: Buffer): void;
  flush(): void;
}

/**
 * Shared UTF-8 newline-delimited JSON-RPC stream framer for persistent stdio protocol workers
 * (Codex App-Server, AGY ACP, Custom ACP). Protects long-lived workers against unbounded
 * buffer growth if an oversized corrupted line arrives without breaking sync for subsequent lines.
 */
export function createLineFramer(
  onLine: (line: string) => void,
  opts: { onActivity?: () => void; maxLineBytes?: number } = {},
): LineFramer {
  const maxBytes = opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const decoder = new StringDecoder("utf8");
  let lineBuf = "";
  let droppingOversized = false;

  const emitLine = (raw: string) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    onLine(line);
  };

  return {
    push(buf: Buffer) {
      if (buf.length > 0) opts.onActivity?.();
      const chunk = decoder.write(buf);
      let nlIdx = chunk.indexOf("\n");
      if (nlIdx === -1) {
        if (!droppingOversized) {
          lineBuf += chunk;
          if (lineBuf.length > maxBytes) {
            lineBuf = "";
            droppingOversized = true;
          }
        }
        return;
      }

      let start = 0;
      let first = true;
      while (nlIdx !== -1) {
        const piece = chunk.slice(start, nlIdx);
        if (first) {
          first = false;
          if (droppingOversized) {
            droppingOversized = false;
            lineBuf = "";
          } else {
            const line = lineBuf + piece;
            lineBuf = "";
            if (line.length <= maxBytes) emitLine(line);
          }
        } else if (piece.length <= maxBytes) {
          emitLine(piece);
        }
        start = nlIdx + 1;
        nlIdx = chunk.indexOf("\n", start);
      }

      if (start < chunk.length) {
        const tail = chunk.slice(start);
        if (tail.length > maxBytes) {
          lineBuf = "";
          droppingOversized = true;
        } else {
          lineBuf = tail;
        }
      }
    },
    flush() {
      const rest = decoder.end();
      if (droppingOversized) {
        lineBuf = "";
        droppingOversized = false;
        return;
      }
      const combined = lineBuf + rest;
      lineBuf = "";
      if (combined.trim()) emitLine(combined);
    },
  };
}

/**
 * Runs a minimal JSON-RPC 2.0 `initialize` handshake over stdio and terminates the probe process group cleanly.
 */
export function probeJsonRpcInitialize(opts: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  params: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<{ ok: boolean; latencyMs: number; result?: Record<string, unknown>; error?: string }> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? 6_000;
  return new Promise((resolve) => {
    let settled = false;
    let stderrBuf = "";
    const resolvedSpawn = resolveCommandSpawn(opts.command, opts.args);
    const child = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const finish = (res: { ok: boolean; latencyMs: number; result?: Record<string, unknown>; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killProcessGroup(child);
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `ACP initialize 握手超时（>${Math.round(timeoutMs / 1000)}s）`,
      });
    }, timeoutMs);
    timer.unref?.();

    const framer = createLineFramer((rawLine) => {
      const line = rawLine.trim();
      if (!line.startsWith("{")) return;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.id === 1 && parsed.result && typeof parsed.result === "object") {
          finish({
            ok: true,
            latencyMs: Date.now() - startedAt,
            result: parsed.result as Record<string, unknown>,
          });
          return;
        }
        if (parsed.id === 1 && parsed.error) {
          const errMsg =
            typeof (parsed.error as Record<string, unknown>).message === "string"
              ? String((parsed.error as Record<string, unknown>).message)
              : JSON.stringify(parsed.error);
          finish({
            ok: false,
            latencyMs: Date.now() - startedAt,
            error: `ACP initialize 返回错误: ${errMsg}`,
          });
        }
      } catch {
        // Ignore non-JSON log lines before handshake response.
      }
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `无法启动命令 ${opts.command}: ${err.message}`,
      });
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 1024) stderrBuf += chunk.toString("utf8");
    });
    child.stdout?.on("data", (chunk: Buffer) => framer.push(chunk));
    child.on("close", (code) => {
      framer.flush();
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `进程提前退出 (code=${code ?? "null"})${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 240)}` : ""}`,
      });
    });

    try {
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: opts.params })}\n`,
      );
    } catch (err) {
      finish({
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
