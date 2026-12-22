import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  driveCodexAppServerProcess,
  formatCodexTurnError,
} from "../../src/hub/codex_app_server.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Codex app-server error diagnostics", () => {
  test("formatCodexTurnError enriches workspace routing discovery failures with connectivity hints while preserving raw message", () => {
    const withStderr = formatCodexTurnError("workspace routing discovery failed", {
      sawBackendConnectionError: true,
    });
    expect(withStderr).toContain("workspace routing discovery failed");
    expect(withStderr).toContain("chatgpt.com");
    expect(withStderr).toContain("代理出口节点");

    const withoutStderr = formatCodexTurnError("workspace routing discovery failed", {
      sawBackendConnectionError: false,
    });
    expect(withoutStderr).toContain("workspace routing discovery failed");
    expect(withoutStderr).toContain("后端路由发现失败");
    expect(withoutStderr).toContain("chatgpt.com");

    const connectErr = formatCodexTurnError("Connection failed: error sending request");
    expect(connectErr).toContain("Connection failed: error sending request");
    expect(connectErr).toContain("OpenAI/ChatGPT");

    const withDetails = formatCodexTurnError("workspace routing discovery failed", {
      additionalDetails: "tls handshake eof",
      sawBackendConnectionError: true,
    });
    expect(withDetails).toContain("tls handshake eof");
    expect(withDetails).toContain("代理出口节点");

    // Non-network errors stay untouched
    expect(formatCodexTurnError("Model not found")).toBe("Model not found");
  });

  test("driveCodexAppServerProcess correlates stderr connection errors with turn/completed workspace routing failure", async () => {
    const dir = makeTempDir("mgs-codex-err-diag-");
    const mockBin = path.join(dir, "mock-codex-fail.ts");
    const script = `#!${process.execPath}
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex" } });
    } else if (msg.method === "thread/start") {
      process.stderr.write("2026-12-22T04:55:04Z ERROR codex_models_manager::manager: failed to refresh available models: Connection failed: error sending request\\n");
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-net-fail-1" } } });
    } else if (msg.method === "turn/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-net-fail-1" } } });
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "error",
          params: { willRetry: false, error: { message: "workspace routing discovery failed" } },
        });
        send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: {
            turn: {
              id: "turn-net-fail-1",
              status: "failed",
              error: { message: "workspace routing discovery failed" },
            },
          },
        });
      }, 20);
    }
  }
});
`;
    fs.writeFileSync(mockBin, script, "utf8");
    fs.chmodSync(mockBin, 0o755);

    const child = spawn(mockBin, [], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    const displayLines: string[] = [];
    const traceErrors: string[] = [];

    const handle = driveCodexAppServerProcess(child, {
      cwd: dir,
      prompt: "review this diff",
      model: "gpt-6.2-sol",
      permissionPolicy: "active_review",
      externalSandboxActive: false,
      onDisplayText: (text) => displayLines.push(text),
      onTraceEvent: (ev) => {
        if (ev.type === "run.error" && typeof ev.message === "string") {
          traceErrors.push(ev.message);
        }
      },
      onApprovalRequest: () => false,
    });

    const result = await handle.done;
    expect(result.exitCode).toBe(1);
    expect(result.errorMessage).toBeDefined();
    expect(result.errorMessage).toContain("workspace routing discovery failed");
    expect(result.errorMessage).toContain("chatgpt.com");
    expect(result.errorMessage).toContain("代理出口节点");
    expect(traceErrors).toHaveLength(1);
    expect(traceErrors[0]).toBe(result.errorMessage!);
    expect(displayLines.some((l) => l.includes("代理出口节点"))).toBe(true);
  });
});
