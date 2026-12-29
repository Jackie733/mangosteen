import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runCli } from "../../src/cli/index.ts";
import { runServiceHold, type ServiceHoldProbeResult } from "../../src/cli/service.ts";
import { nodeExportConfigPath, readNodeExportConfig } from "../../src/core/node_export.ts";
import {
  ensureRuntimeId,
  readRuntimeId,
  readRuntimeLockRecord,
  RUNTIME_CONFLICT_EXIT_CODE,
  runtimeIdPath,
  runtimeLockPath,
} from "../../src/core/runtime_lease.ts";
import { nodeClientConfigPath, readNodeClientConfig, writeNodeClientConfig } from "../../src/hub/nodes/node_registry.ts";
import { registerHubProject, writeDaemonInfo } from "../../src/hub/registry.ts";
import { createSessionVerifier, ensureAuthCredentials } from "../../src/server/auth.ts";

const cliPath = path.resolve(import.meta.dir, "../../src/cli/index.ts");
const tempDirs: string[] = [];
const activeProcs: Array<ReturnType<typeof Bun.spawn>> = [];
const activeServers: Array<Server<undefined>> = [];
let prevHubDir: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

function trackProc(proc: ReturnType<typeof Bun.spawn>) {
  activeProcs.push(proc);
  return proc;
}

function trackServer(server: Server<undefined>) {
  activeServers.push(server);
  return server;
}

async function waitForCondition(check: () => boolean, timeoutMs = 15_000, stepMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(stepMs);
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

async function readStreamText(stream: ReadableStream<Uint8Array> | number | null | undefined): Promise<string> {
  if (!stream || typeof stream === "number") return "";
  return new Response(stream).text();
}

function createIsolatedEnv(hubDir: string, homeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    MANGOSTEEN_HUB_DIR: hubDir,
  };
  delete env.MANGOSTEEN_ROOT;
  delete env.INVOCATION_ID;
  delete env.XPC_SERVICE_NAME;
  return env;
}

async function runCliCapture(
  argv: string[],
  services?: Parameters<typeof runCli>[1],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await runCli(argv, services);
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

const stubNoService = {
  readServiceInstallation: () => null,
  installUserService: async () => {
    throw new Error("unused");
  },
  controlUserService: async () => {
    throw new Error("unused");
  },
};

afterEach(async () => {
  for (const proc of activeProcs.splice(0)) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    try {
      await proc.exited;
    } catch {
      // Ignore.
    }
  }
  for (const server of activeServers.splice(0)) {
    try {
      server.stop(true);
    } catch {
      // Ignore.
    }
  }
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  prevHubDir = undefined;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CLI runtime process lease (dual-process exit 78, clean release, stale reclaim)", () => {
  test("second runtime process exits with code 78 before orphan recovery; clean stop and crash-stale lock allow restart", async () => {
    const root = makeTempDir("mgs-dual-proc-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const projectDir = path.join(root, "proj");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(path.join(projectDir, ".mangosteen", "tasks", "task-orphan", "runs"), { recursive: true });

    const env = createIsolatedEnv(hubDir, homeDir);

    // 1. Start first runtime process (`mgs serve --port 0`).
    const proc1 = trackProc(
      Bun.spawn([process.execPath, cliPath, "serve", "--port", "0", "--root", projectDir], {
        cwd: projectDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );

    await waitForCondition(() => {
      const lock = readRuntimeLockRecord(hubDir);
      return Boolean(lock && lock.pid === proc1.pid && typeof lock.port === "number" && lock.port > 0);
    }, 15_000);

    const lock1 = readRuntimeLockRecord(hubDir)!;
    expect(lock1.pid).toBe(proc1.pid);
    expect(lock1.port).toBeGreaterThan(0);
    expect(fs.statSync(runtimeLockPath(hubDir)).mode & 0o777).toBe(0o600);

    const runtimeId1 = readRuntimeId(hubDir);
    expect(runtimeId1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(fs.statSync(runtimeIdPath(hubDir)).mode & 0o777).toBe(0o600);

    // Plant an orphan running-run record AFTER proc1 started to verify proc2 exits 78 BEFORE orphan recovery.
    fs.writeFileSync(
      path.join(projectDir, ".mangosteen", "project.json"),
      JSON.stringify({ schemaVersion: 1, name: "orphan-proj", privacyMode: "local" }),
    );
    const orphanRunPath = path.join(projectDir, ".mangosteen", "tasks", "task-orphan", "runs", "run-orphan.json");
    const orphanRunContent = JSON.stringify({
      schemaVersion: 1,
      id: "run-orphan",
      taskId: "task-orphan",
      status: "running",
      pid: 999999,
      startedAt: Date.now() - 60_000,
    });
    fs.writeFileSync(orphanRunPath, orphanRunContent);
    prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    registerHubProject(projectDir);

    // Seed node_client.json to verify `node run` and foreground `node connect` also exit 78 without clobbering config.
    writeNodeClientConfig({ hubUrl: "http://127.0.0.1:14318", nodeId: "wsl-orig", token: "mgsn_orig_secret" }, hubDir);

    // 2. Spawn conflicting `mgs serve --json`: must fail immediately with exit code 78.
    const proc2 = trackProc(
      Bun.spawn([process.execPath, cliPath, "serve", "--port", "0", "--root", projectDir, "--json"], {
        cwd: projectDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const [p2Code, p2Err] = await Promise.all([proc2.exited, readStreamText(proc2.stderr)]);
    expect(p2Code).toBe(RUNTIME_CONFLICT_EXIT_CODE);
    const p2Json = JSON.parse(p2Err) as { error: { code: string; message: string; details?: Record<string, unknown> } };
    expect(p2Json.error.code).toBe("runtime_already_running");
    expect(p2Json.error.details?.exitCode).toBe(78);
    expect(p2Json.error.details?.holderPid).toBe(proc1.pid);
    expect(p2Json.error.details?.holderPort).toBe(lock1.port);
    // Orphan run file was NOT modified by proc2 (confirms rejection happened before HubExecutor orphan recovery).
    expect(fs.readFileSync(orphanRunPath, "utf8")).toBe(orphanRunContent);

    // 3. Spawn conflicting `mgs node run --json`: must also exit with code 78.
    const procNodeRun = trackProc(
      Bun.spawn([process.execPath, cliPath, "node", "run", "--json"], {
        cwd: projectDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const [nodeRunCode, nodeRunErr] = await Promise.all([procNodeRun.exited, readStreamText(procNodeRun.stderr)]);
    expect(nodeRunCode).toBe(RUNTIME_CONFLICT_EXIT_CODE);
    expect(nodeRunErr).toContain('"runtime_already_running"');

    // 4. Spawn conflicting foreground `mgs node connect`: exits 78 and MUST NOT overwrite node_client.json!
    const procNodeConnect = trackProc(
      Bun.spawn(
        [process.execPath, cliPath, "node", "connect", "http://127.0.0.1:19999", "--id", "wsl-hijack", "--token", "mgsn_hijack"],
        {
          cwd: projectDir,
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      ),
    );
    const [nodeConnectCode, nodeConnectErr] = await Promise.all([
      procNodeConnect.exited,
      readStreamText(procNodeConnect.stderr),
    ]);
    expect(nodeConnectCode).toBe(RUNTIME_CONFLICT_EXIT_CODE);
    expect(nodeConnectErr).toContain("runtime_already_running");
    expect(readNodeClientConfig(hubDir)?.nodeId).toBe("wsl-orig");
    expect(readNodeClientConfig(hubDir)?.hubUrl).toBe("http://127.0.0.1:14318");

    // 5. `--save-only` does NOT acquire the runtime lease and succeeds while proc1 is running.
    const procSaveOnly = trackProc(
      Bun.spawn(
        [
          process.execPath,
          cliPath,
          "node",
          "connect",
          "http://127.0.0.1:14318",
          "--id",
          "wsl-updated",
          "--token",
          "mgsn_rotated_token",
          "--save-only",
          "--json",
        ],
        {
          cwd: projectDir,
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      ),
    );
    const [saveCode, saveOut] = await Promise.all([procSaveOnly.exited, readStreamText(procSaveOnly.stdout)]);
    expect(saveCode).toBe(0);
    expect(JSON.parse(saveOut)).toMatchObject({ saved: true, nodeId: "wsl-updated" });
    expect(readNodeClientConfig(hubDir)?.nodeId).toBe("wsl-updated");

    // 6. Clean SIGTERM on proc1 -> exits 0 and releases runtime.lock cleanly.
    proc1.kill("SIGTERM");
    const p1Code = await proc1.exited;
    expect(p1Code).toBe(0);
    expect(fs.existsSync(runtimeLockPath(hubDir))).toBe(false);

    // 7. New process starts cleanly after clean stop and preserves the same runtimeId.
    const proc3 = trackProc(
      Bun.spawn([process.execPath, cliPath, "serve", "--port", "0", "--root", projectDir], {
        cwd: projectDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    await waitForCondition(() => {
      const lock = readRuntimeLockRecord(hubDir);
      return Boolean(lock && lock.pid === proc3.pid && typeof lock.port === "number" && lock.port > 0);
    }, 15_000);
    expect(readRuntimeId(hubDir)).toBe(runtimeId1);

    // 8. Hard crash (SIGKILL) leaves stale runtime.lock on disk -> next process reclaims stale lock and starts cleanly!
    proc3.kill("SIGKILL");
    await proc3.exited;
    expect(fs.existsSync(runtimeLockPath(hubDir))).toBe(true);

    const proc4 = trackProc(
      Bun.spawn([process.execPath, cliPath, "serve", "--port", "0", "--root", projectDir], {
        cwd: projectDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    await waitForCondition(() => {
      const lock = readRuntimeLockRecord(hubDir);
      return Boolean(lock && lock.pid === proc4.pid && typeof lock.port === "number" && lock.port > 0);
    }, 15_000);
    proc4.kill("SIGTERM");
    expect(await proc4.exited).toBe(0);
    expect(fs.existsSync(runtimeLockPath(hubDir))).toBe(false);
  }, 30_000);

  test("corrupt runtime.json fails closed with corrupt_record, preserves file, and releases runtime.lock", async () => {
    const root = makeTempDir("mgs-corrupt-rid-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(runtimeIdPath(hubDir), "{corrupt runtime json", "utf8");

    const proc = trackProc(
      Bun.spawn([process.execPath, cliPath, "serve", "--port", "0", "--root", root, "--json"], {
        cwd: root,
        env: createIsolatedEnv(hubDir, homeDir),
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const [code, stderr] = await Promise.all([proc.exited, readStreamText(proc.stderr)]);
    expect(code).toBe(1);
    const parsed = JSON.parse(stderr) as { error: { code: string } };
    expect(parsed.error.code).toBe("corrupt_record");
    // Must not silently regenerate runtime.json and must release runtime.lock in finally.
    expect(fs.readFileSync(runtimeIdPath(hubDir), "utf8")).toBe("{corrupt runtime json");
    expect(fs.existsSync(runtimeLockPath(hubDir))).toBe(false);
  }, 15_000);
});

describe("mgs service hold (WSL keepalive client)", () => {
  test("stays alive while service is unreachable, logs state transitions, never acquires runtime.lock, and exits 0 on SIGTERM", async () => {
    const root = makeTempDir("mgs-hold-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });

    const proc = trackProc(
      Bun.spawn([process.execPath, cliPath, "service", "hold", "--interval", "60", "--json"], {
        cwd: root,
        env: createIsolatedEnv(hubDir, homeDir),
        stdout: "pipe",
        stderr: "pipe",
      }),
    );

    const lines: string[] = [];
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readLoop = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n");
        while (idx >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) lines.push(line);
          idx = buffer.indexOf("\n");
        }
      }
    })();

    // 1. Starts unavailable and stays alive across multiple intervals without acquiring runtime.lock.
    await waitForCondition(() => lines.length >= 1, 5_000);
    const first = JSON.parse(lines[0]!) as { event: string; state: string };
    expect(first.event).toBe("status");
    expect(first.state).toBe("unavailable");
    await delay(180);
    expect(proc.exitCode).toBeNull();
    expect(fs.existsSync(runtimeLockPath(hubDir))).toBe(false);
    // Repeated identical unavailable probes should not spam duplicate lines.
    expect(lines.length).toBe(1);

    // 2. Local Hub becomes healthy -> hold logs healthy transition with runtimeId.
    const fakeRuntimeId = "11111111-2222-4333-8444-555555555555";
    const mockHub = trackServer(
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          if (new URL(req.url).pathname === "/api/health") {
            return Response.json({ ok: true, serverPid: process.pid, runtimeId: fakeRuntimeId });
          }
          return new Response("Not Found", { status: 404 });
        },
      }),
    );
    fs.writeFileSync(
      path.join(hubDir, "daemon.json"),
      JSON.stringify({
        pid: process.pid,
        port: mockHub.port,
        hostname: "127.0.0.1",
        url: `http://127.0.0.1:${mockHub.port}`,
        startedAt: Date.now(),
        version: "test",
      }),
    );

    await waitForCondition(() => lines.length >= 2, 5_000);
    const second = JSON.parse(lines[1]!) as { event: string; state: string; runtimeId: string | null };
    expect(second.event).toBe("status");
    expect(second.state).toBe("healthy");
    expect(second.runtimeId).toBe(fakeRuntimeId);

    // 3. Local Hub stops -> hold transitions back to unavailable and stays alive.
    mockHub.stop(true);
    await waitForCondition(() => lines.length >= 3, 5_000);
    const third = JSON.parse(lines[2]!) as { event: string; state: string };
    expect(third.event).toBe("status");
    expect(third.state).toBe("unavailable");
    expect(proc.exitCode).toBeNull();

    // 4. SIGTERM exits cleanly with code 0.
    proc.kill("SIGTERM");
    const exitCode = await proc.exited;
    await readLoop;
    expect(exitCode).toBe(0);
    const last = JSON.parse(lines[lines.length - 1]!) as { event: string; signal: string };
    expect(last.event).toBe("stopped");
    expect(last.signal).toBe("SIGTERM");
  }, 15_000);

  test("runServiceHold validates --interval flags and deduplicates human-readable output", async () => {
    const bad1 = await runCliCapture(["service", "hold", "--interval", "10", "--json"], stubNoService);
    expect(bad1.code).toBe(1);
    expect(bad1.stderr).toContain('"code": "invalid_input"');

    const bad2 = await runCliCapture(["service", "hold", "--interval", "abc"], stubNoService);
    expect(bad2.code).toBe(1);
    expect(bad2.stderr).toContain("--interval");

    const bad3 = await runCliCapture(["service", "hold", "--unknown"], stubNoService);
    expect(bad3.code).toBe(1);
    expect(bad3.stderr).toContain("未知服务参数");

    const controller = new AbortController();
    const out: string[] = [];
    const states: ServiceHoldProbeResult[] = [
      { state: "unavailable", url: null, runtimeId: null, error: "offline" },
      { state: "unavailable", url: null, runtimeId: null, error: "offline" },
      { state: "healthy", url: "http://127.0.0.1:4318", runtimeId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    ];
    let idx = 0;
    const code = await runServiceHold({
      intervalMs: 20,
      asJson: false,
      signal: controller.signal,
      write: (line) => out.push(line),
      probe: async () => {
        const res = states[Math.min(idx, states.length - 1)]!;
        idx += 1;
        if (idx >= 3) {
          setTimeout(() => controller.abort(), 15);
        }
        return res;
      },
    });
    expect(code).toBe(0);
    // 1 unavailable + 1 healthy (deduped second unavailable) + 1 stopped = 3 lines
    expect(out).toHaveLength(3);
    expect(out[0]).toContain("unavailable — offline");
    expect(out[1]).toContain("healthy — http://127.0.0.1:4318 (runtimeId=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee)");
    expect(out[2]).toContain("stopped");
  });
});

describe("mgs node export enable|disable|status", () => {
  test("enforces client config, --allow-insecure-lan gate, offline status honesty, idempotent disable, and never prints token", async () => {
    prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    const hubDir = makeTempDir("mgs-export-offline-");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    const secretToken = "mgsn_SUPER_SECRET_NEVER_PRINT_12345";

    // 1. Fails with helpful error before node_client.json exists.
    const noClient = await runCliCapture(["node", "export", "enable", "--json"], stubNoService);
    expect(noClient.code).toBe(1);
    expect(noClient.stderr).toContain('"code": "not_initialized"');
    expect(noClient.stderr).toContain("mgs node connect");

    // 2. Offline status when disabled -> serviceReachable: false, enabled: false, connected: false.
    const statusEmpty = await runCliCapture(["node", "export", "status", "--json"], stubNoService);
    expect(statusEmpty.code).toBe(0);
    expect(JSON.parse(statusEmpty.stdout)).toEqual({
      enabled: false,
      connected: false,
      nodeId: null,
      hubUrl: null,
      error: "服务不可达",
      serviceReachable: false,
    });

    // 3. Cleartext non-loopback LAN URL is blocked without --allow-insecure-lan and does NOT write node_export.json.
    writeNodeClientConfig({ hubUrl: "http://192.168.1.50:4318", nodeId: "wsl-lan", token: secretToken }, hubDir);
    const blocked = await runCliCapture(["node", "export", "enable"], stubNoService);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("ssh -N -L");
    expect(blocked.stderr).toContain("WireGuard");
    expect(blocked.stderr).toContain("--allow-insecure-lan");
    expect(blocked.stderr).not.toContain(secretToken);
    expect(blocked.stdout).not.toContain(secretToken);
    expect(fs.existsSync(nodeExportConfigPath(hubDir))).toBe(false);

    // 4. With --allow-insecure-lan, writes 0600 node_export.json (without token) and reports offline note.
    const allowed = await runCliCapture(["node", "export", "enable", "--allow-insecure-lan", "--json"], stubNoService);
    expect(allowed.code).toBe(0);
    expect(allowed.stdout).not.toContain(secretToken);
    expect(allowed.stderr).not.toContain(secretToken);
    const allowedPayload = JSON.parse(allowed.stdout) as Record<string, unknown>;
    expect(allowedPayload).toMatchObject({
      enabled: true,
      connected: false,
      nodeId: "wsl-lan",
      hubUrl: "http://192.168.1.50:4318",
      reloaded: false,
      serviceReachable: false,
      note: "配置已写入，将在本机服务下次启动时生效",
    });
    expect(typeof allowedPayload.warning).toBe("string");
    expect(fs.statSync(nodeExportConfigPath(hubDir)).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(nodeExportConfigPath(hubDir), "utf8")).not.toContain(secretToken);

    // 5. Offline status with node_export.json present MUST NOT report connected: true!
    const statusOffline = await runCliCapture(["node", "export", "status", "--json"], stubNoService);
    expect(statusOffline.code).toBe(0);
    expect(statusOffline.stdout).not.toContain(secretToken);
    expect(JSON.parse(statusOffline.stdout)).toEqual({
      enabled: true,
      connected: false,
      nodeId: "wsl-lan",
      hubUrl: "http://192.168.1.50:4318",
      error: "服务不可达",
      serviceReachable: false,
    });

    const statusHuman = await runCliCapture(["node", "export", "status"], stubNoService);
    expect(statusHuman.code).toBe(0);
    expect(statusHuman.stdout).toContain("服务不可达");
    expect(statusHuman.stdout).toContain("wsl-lan");
    expect(statusHuman.stdout).not.toContain(secretToken);

    // 6. Offline disable is idempotent.
    const disable1 = await runCliCapture(["node", "export", "disable", "--json"], stubNoService);
    expect(disable1.code).toBe(0);
    expect(JSON.parse(disable1.stdout)).toMatchObject({
      enabled: false,
      connected: false,
      removed: true,
      reloaded: false,
      serviceReachable: false,
    });
    expect(readNodeExportConfig(hubDir)).toBeNull();

    const disable2 = await runCliCapture(["node", "export", "disable", "--json"], stubNoService);
    expect(disable2.code).toBe(0);
    expect(JSON.parse(disable2.stdout)).toMatchObject({
      enabled: false,
      connected: false,
      removed: false,
      reloaded: false,
      serviceReachable: false,
    });

    // 7. Rejects invalid flags on export subcommands.
    const badFlag = await runCliCapture(["node", "export", "disable", "--allow-insecure-lan"], stubNoService);
    expect(badFlag.code).toBe(1);
    expect(badFlag.stderr).toContain("未知节点共享参数");

    const badVal = await runCliCapture(["node", "export", "enable", "--allow-insecure-lan=true"], stubNoService);
    expect(badVal.code).toBe(1);
    expect(badVal.stderr).toContain("--allow-insecure-lan 不接受参数值");

    // 8. Also check cleartext ws:// non-loopback triggers warning gate.
    fs.writeFileSync(
      nodeClientConfigPath(hubDir),
      JSON.stringify({ schemaVersion: 1, hubUrl: "ws://10.0.0.8:4318/ws/node", nodeId: "wsl-ws", token: secretToken }),
      { mode: 0o600 },
    );
    const blockedWs = await runCliCapture(["node", "export", "enable"], stubNoService);
    expect(blockedWs.code).toBe(1);
    expect(blockedWs.stderr).toContain("--allow-insecure-lan");
    expect(blockedWs.stderr).not.toContain(secretToken);
  });

  test("reloads running local Hub over loopback HTTP (including session auth) and sanitizes live responses", async () => {
    prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    const hubDir = makeTempDir("mgs-export-online-");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    const secretToken = "mgsn_LOOPBACK_SECRET_98765";

    // Loopback SSH-forward URL succeeds without --allow-insecure-lan.
    writeNodeClientConfig({ hubUrl: "http://127.0.0.1:14318", nodeId: "wsl-ssh", token: secretToken }, hubDir);
    ensureAuthCredentials(hubDir);
    const verifySession = createSessionVerifier(hubDir);

    let reloadCount = 0;
    let statusCount = 0;
    let liveState = {
      enabled: false,
      connected: false,
      nodeId: null as string | null,
      hubUrl: null as string | null,
      error: null as string | null,
    };

    const mockHub = trackServer(
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/api/health") {
            return Response.json({ ok: true, serverPid: process.pid });
          }
          // Enforce session Bearer token challenge to verify hub_http.ts auth flow.
          if (!verifySession(req)) {
            return Response.json(
              { error: { code: "forbidden", message: "auth required" } },
              { status: 401, headers: { "x-mangosteen-auth": "session" } },
            );
          }
          if (url.pathname === "/api/hub/node-export/reload" && req.method === "POST") {
            reloadCount += 1;
            const cfg = readNodeExportConfig(hubDir);
            liveState = cfg
              ? { enabled: true, connected: true, nodeId: cfg.nodeId, hubUrl: cfg.hubUrl, error: null }
              : { enabled: false, connected: false, nodeId: null, hubUrl: null, error: null };
            // Intentionally inject a stray `token` field to confirm CLI strips it.
            return Response.json({ ...liveState, token: secretToken });
          }
          if (url.pathname === "/api/hub/node-export" && req.method === "GET") {
            statusCount += 1;
            return Response.json({ ...liveState, token: secretToken });
          }
          return new Response("Not Found", { status: 404 });
        },
      }),
    );

    writeDaemonInfo({
      pid: process.pid,
      port: mockHub.port!,
      hostname: "127.0.0.1",
      url: `http://127.0.0.1:${mockHub.port}`,
      startedAt: Date.now(),
      version: "test",
    });

    // Enable -> writes node_export.json and invokes POST /api/hub/node-export/reload.
    const enableRes = await runCliCapture(["node", "export", "enable", "--json"], stubNoService);
    expect(enableRes.code).toBe(0);
    expect(reloadCount).toBe(1);
    expect(enableRes.stdout).not.toContain(secretToken);
    expect(JSON.parse(enableRes.stdout)).toEqual({
      enabled: true,
      connected: true,
      nodeId: "wsl-ssh",
      hubUrl: "http://127.0.0.1:14318",
      error: null,
      reloaded: true,
      serviceReachable: true,
    });
    expect(readNodeExportConfig(hubDir)).toEqual({
      schemaVersion: 1,
      nodeId: "wsl-ssh",
      hubUrl: "http://127.0.0.1:14318",
    });

    // Status -> calls GET /api/hub/node-export and never leaks token.
    const statusRes = await runCliCapture(["node", "export", "status", "--json"], stubNoService);
    expect(statusRes.code).toBe(0);
    expect(statusCount).toBe(1);
    expect(statusRes.stdout).not.toContain(secretToken);
    expect(JSON.parse(statusRes.stdout)).toEqual({
      enabled: true,
      connected: true,
      nodeId: "wsl-ssh",
      hubUrl: "http://127.0.0.1:14318",
      error: null,
      serviceReachable: true,
    });

    // Disable -> removes node_export.json and invokes POST /api/hub/node-export/reload.
    const disableRes = await runCliCapture(["node", "export", "disable", "--json"], stubNoService);
    expect(disableRes.code).toBe(0);
    expect(reloadCount).toBe(2);
    expect(disableRes.stdout).not.toContain(secretToken);
    expect(JSON.parse(disableRes.stdout)).toEqual({
      enabled: false,
      connected: false,
      nodeId: null,
      hubUrl: null,
      error: null,
      removed: true,
      reloaded: true,
      serviceReachable: true,
    });
    expect(readNodeExportConfig(hubDir)).toBeNull();
  });
});

describe("mgs status --json runtimeId & capabilities (and no mgs runtime-id command)", () => {
  test("reports uninitialized null+error, valid persisted runtimeId, corrupt error, and live health capabilities", async () => {
    prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    const hubDir = makeTempDir("mgs-status-runtime-");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    // 0. Rejected top-level `mgs runtime-id` command must NOT exist.
    const rejectedCmd = await runCliCapture(["runtime-id", "--json"], stubNoService);
    expect(rejectedCmd.code).toBe(1);
    expect(rejectedCmd.stderr).toContain('"code": "invalid_input"');

    // 1. Uninitialized hubDir -> runtimeId: null, runtimeIdError present, capabilities: [], read-only (no runtime.json created).
    const uninit = await runCliCapture(["status", "--json"], stubNoService);
    expect(uninit.code).toBe(0);
    const uninitPayload = JSON.parse(uninit.stdout) as {
      running: boolean;
      info: unknown;
      url: string | null;
      projectsCount: number;
      activeProjectId: string | null;
      runtimeId: string | null;
      runtimeIdError?: string;
      capabilities: string[];
      service: unknown;
    };
    expect(uninitPayload.running).toBe(false);
    expect(uninitPayload.info).toBeNull();
    expect(uninitPayload.url).toBeNull();
    expect(uninitPayload.projectsCount).toBe(0);
    expect(uninitPayload.activeProjectId).toBeNull();
    expect(uninitPayload.service).toBeNull();
    expect(uninitPayload.runtimeId).toBeNull();
    expect(uninitPayload.runtimeIdError).toContain("尚未初始化");
    expect(uninitPayload.capabilities).toEqual([]);
    expect(fs.existsSync(runtimeIdPath(hubDir))).toBe(false);

    // 2. Valid runtime.json on disk (stopped) -> returns persisted runtimeId without runtimeIdError.
    const validId = ensureRuntimeId(hubDir);
    const validStopped = await runCliCapture(["status", "--json"], stubNoService);
    expect(validStopped.code).toBe(0);
    const validStoppedPayload = JSON.parse(validStopped.stdout) as {
      running: boolean;
      runtimeId: string | null;
      runtimeIdError?: string;
      capabilities: string[];
    };
    expect(validStoppedPayload.running).toBe(false);
    expect(validStoppedPayload.runtimeId).toBe(validId);
    expect(validStoppedPayload.runtimeIdError).toBeUndefined();
    expect(validStoppedPayload.capabilities).toEqual([]);

    // 3. Running Hub returning runtimeId + capabilities from /api/health.
    const mockHub = trackServer(
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          if (new URL(req.url).pathname === "/api/health") {
            return Response.json({
              ok: true,
              serverPid: process.pid,
              runtimeId: validId,
              capabilities: ["runtime-id", "attached-runtime", "scope-local"],
            });
          }
          return new Response("Not Found", { status: 404 });
        },
      }),
    );
    writeDaemonInfo({
      pid: process.pid,
      port: mockHub.port!,
      hostname: "127.0.0.1",
      url: `http://127.0.0.1:${mockHub.port}`,
      startedAt: Date.now(),
      version: "test",
    });

    const liveStatus = await runCliCapture(["status", "--json"], stubNoService);
    expect(liveStatus.code).toBe(0);
    const livePayload = JSON.parse(liveStatus.stdout) as {
      running: boolean;
      url: string | null;
      runtimeId: string | null;
      runtimeIdError?: string;
      capabilities: string[];
      info: { pid: number; port: number; url: string };
    };
    expect(livePayload.running).toBe(true);
    expect(livePayload.url).toBe(`http://127.0.0.1:${mockHub.port}`);
    expect(livePayload.info.pid).toBe(process.pid);
    expect(livePayload.runtimeId).toBe(validId);
    expect(livePayload.runtimeIdError).toBeUndefined();
    expect(livePayload.capabilities).toEqual(["runtime-id", "attached-runtime", "scope-local"]);

    // Human-readable status also displays Runtime ID and capabilities.
    const liveHuman = await runCliCapture(["status"], stubNoService);
    expect(liveHuman.code).toBe(0);
    expect(liveHuman.stdout).toContain(`Runtime ID：${validId}`);
    expect(liveHuman.stdout).toContain("scope-local");

    // 4. Corrupt runtime.json -> runtimeId: null with runtimeIdError, exit code 0.
    mockHub.stop(true);
    fs.writeFileSync(runtimeIdPath(hubDir), "{not valid json", "utf8");
    const corrupt = await runCliCapture(["status", "--json"], stubNoService);
    expect(corrupt.code).toBe(0);
    const corruptPayload = JSON.parse(corrupt.stdout) as {
      runtimeId: string | null;
      runtimeIdError?: string;
      capabilities: string[];
    };
    expect(corruptPayload.runtimeId).toBeNull();
    expect(corruptPayload.runtimeIdError).toBeTruthy();
    expect(corruptPayload.capabilities).toEqual([]);
  });

  test("end-to-end: real `mgs serve` + `mgs status --json` return matching runtimeId, capabilities, and runtime.lock instanceNonce", async () => {
    const root = makeTempDir("mgs-e2e-serve-status-");
    const homeDir = path.join(root, "home");
    const hubDir = path.join(root, "hub");
    const projectDir = path.join(root, "proj");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    const env = createIsolatedEnv(hubDir, homeDir);

    // 1. Start a real foreground Hub via `mgs serve --port 0`.
    const serveProc = trackProc(
      Bun.spawn([process.execPath, cliPath, "serve", "--port", "0", "--root", projectDir], {
        cwd: projectDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );

    await waitForCondition(() => {
      const lock = readRuntimeLockRecord(hubDir);
      return Boolean(
        lock &&
          lock.pid === serveProc.pid &&
          typeof lock.port === "number" &&
          lock.port > 0 &&
          fs.existsSync(path.join(hubDir, "daemon.json")),
      );
    }, 15_000);

    const lock = readRuntimeLockRecord(hubDir)!;
    const boundPort = lock.port!;
    expect(boundPort).toBeGreaterThan(0);
    const diskRuntimeId = readRuntimeId(hubDir)!;
    expect(diskRuntimeId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    // 2. Verify real `/api/health` matches `runtime.lock` `instanceNonce`, `runtimeId`, and capabilities.
    const healthRes = await fetch(`http://127.0.0.1:${boundPort}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      serverPid: number;
      runtimeId: string;
      instanceNonce: string;
      capabilities: string[];
    };
    expect(health.ok).toBe(true);
    expect(health.serverPid).toBe(serveProc.pid);
    expect(health.runtimeId).toBe(diskRuntimeId);
    expect(health.instanceNonce).toBe(lock.instanceNonce);
    expect(health.capabilities).toEqual(["runtime-id", "attached-runtime", "scope-local"]);

    // 3. Verify real `mgs status --json` against the running `mgs serve` Hub.
    const statusProc = trackProc(
      Bun.spawn([process.execPath, cliPath, "status", "--json"], {
        cwd: projectDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const [statusCode, statusOut, statusErr] = await Promise.all([
      statusProc.exited,
      readStreamText(statusProc.stdout),
      readStreamText(statusProc.stderr),
    ]);
    expect(statusCode).toBe(0);
    expect(statusErr).toBe("");
    const statusPayload = JSON.parse(statusOut) as {
      running: boolean;
      url: string | null;
      runtimeId: string | null;
      runtimeIdError?: string;
      capabilities: string[];
      info: { pid: number; port: number; url: string; version: string } | null;
    };
    expect(statusPayload.running).toBe(true);
    expect(statusPayload.url).toBe(`http://127.0.0.1:${boundPort}`);
    expect(statusPayload.info?.pid).toBe(serveProc.pid);
    expect(statusPayload.info?.port).toBe(boundPort);
    expect(statusPayload.runtimeId).toBe(diskRuntimeId);
    expect(statusPayload.runtimeId).toBe(health.runtimeId);
    expect(statusPayload.runtimeIdError).toBeUndefined();
    expect(statusPayload.capabilities).toEqual(["runtime-id", "attached-runtime", "scope-local"]);

    // 4. Verify a conflicting `mgs serve` probe confirms `instanceNonce` via `/api/health` (`healthConfirmed: true`).
    const conflictProc = trackProc(
      Bun.spawn([process.execPath, cliPath, "serve", "--port", "0", "--root", projectDir, "--json"], {
        cwd: projectDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const [conflictCode, conflictErr] = await Promise.all([
      conflictProc.exited,
      readStreamText(conflictProc.stderr),
    ]);
    expect(conflictCode).toBe(RUNTIME_CONFLICT_EXIT_CODE);
    const conflictJson = JSON.parse(conflictErr) as {
      error: {
        code: string;
        message: string;
        details?: { holderPid?: number; holderPort?: number; holderInstanceNonce?: string; healthConfirmed?: boolean };
      };
    };
    expect(conflictJson.error.code).toBe("runtime_already_running");
    expect(conflictJson.error.details?.holderPid).toBe(serveProc.pid);
    expect(conflictJson.error.details?.holderPort).toBe(boundPort);
    expect(conflictJson.error.details?.holderInstanceNonce).toBe(lock.instanceNonce);
    expect(conflictJson.error.details?.healthConfirmed).toBe(true);
    expect(conflictJson.error.message).toContain(`127.0.0.1:${boundPort}`);

    // 5. Clean shutdown -> `runtime.lock` removed and `mgs status --json` reports stopped with persisted runtimeId.
    serveProc.kill("SIGTERM");
    expect(await serveProc.exited).toBe(0);
    expect(fs.existsSync(runtimeLockPath(hubDir))).toBe(false);

    const stoppedStatusProc = trackProc(
      Bun.spawn([process.execPath, cliPath, "status", "--json"], {
        cwd: projectDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const [stoppedCode, stoppedOut] = await Promise.all([
      stoppedStatusProc.exited,
      readStreamText(stoppedStatusProc.stdout),
    ]);
    expect(stoppedCode).toBe(0);
    const stoppedPayload = JSON.parse(stoppedOut) as {
      running: boolean;
      runtimeId: string | null;
      runtimeIdError?: string;
      capabilities: string[];
    };
    expect(stoppedPayload.running).toBe(false);
    expect(stoppedPayload.runtimeId).toBe(diskRuntimeId);
    expect(stoppedPayload.runtimeIdError).toBeUndefined();
    expect(stoppedPayload.capabilities).toEqual([]);
  }, 25_000);
});
