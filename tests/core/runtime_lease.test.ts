import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../../src/core/errors.ts";
import {
  acquireRuntimeLease,
  buildRuntimeCapabilities,
  ensureRuntimeId,
  parseLinuxProcStatStartTicks,
  parseMacOsBootTime,
  readProcessStartTicks,
  readRuntimeId,
  readRuntimeLockRecord,
  readSystemBootId,
  RUNTIME_CAPABILITIES_M0,
  RUNTIME_CAPABILITIES_M2,
  RUNTIME_CONFLICT_EXIT_CODE,
  runtimeIdPath,
  runtimeLockPath,
  type RuntimeLockRecord,
} from "../../src/core/runtime_lease.ts";
import { httpStatusForError } from "../../src/server/project_api/shared.ts";

const tempDirs: string[] = [];

function makeTempHubDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-runtime-lease-"));
  tempDirs.push(dir);
  return dir;
}

function writeRawLock(hubDir: string, record: RuntimeLockRecord): string {
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  const file = runtimeLockPath(hubDir);
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return file;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("runtime_lease", () => {
  test("exports conflict exit code, capabilities, and error HTTP status mappings", () => {
    expect(RUNTIME_CONFLICT_EXIT_CODE).toBe(78);
    expect(RUNTIME_CAPABILITIES_M0).toEqual(["runtime-id", "attached-runtime"]);
    expect(RUNTIME_CAPABILITIES_M2).toEqual(["runtime-id", "attached-runtime", "scope-local"]);
    expect(buildRuntimeCapabilities()).toEqual(["runtime-id", "attached-runtime"]);
    expect(buildRuntimeCapabilities({ scopeLocal: true })).toEqual(["runtime-id", "attached-runtime", "scope-local"]);
    expect(buildRuntimeCapabilities({ attachedRuntime: false, scopeLocal: true })).toEqual([
      "runtime-id",
      "scope-local",
    ]);
    expect(buildRuntimeCapabilities({ scopeLocal: true, automations: true })).toEqual([
      "runtime-id",
      "attached-runtime",
      "scope-local",
      "automations",
    ]);

    expect(httpStatusForError(new MangosteenError("runtime_already_running", "busy"))).toBe(409);
    expect(httpStatusForError(new MangosteenError("corrupt_record", "corrupt"))).toBe(422);
    expect(httpStatusForError(new MangosteenError("capability_unsupported", "unsupported"))).toBe(501);
  });

  test("parses Linux /proc/<pid>/stat field 22 even when comm has spaces and parentheses", () => {
    // Fields: 1:pid 2:(comm) 3:state ... 22:starttime
    // Indices after ')': 0:S 1:ppid ... 19:starttime
    const trickyStat =
      "4242 (bun (worker) v2) S 1 4242 4242 0 -1 4194304 100 0 0 0 12 3 0 0 20 0 4 0 987654321 123456 500";
    expect(parseLinuxProcStatStartTicks(trickyStat)).toBe("987654321");
    expect(parseLinuxProcStatStartTicks("invalid stat")).toBeNull();
    expect(parseLinuxProcStatStartTicks("4242 (short) S 1 2 3")).toBeNull();

    // Also test real host parsing on Linux.
    if (process.platform === "linux") {
      expect(readSystemBootId()).not.toBe("unknown");
      const selfTicks = readProcessStartTicks(process.pid);
      expect(selfTicks).toBeTruthy();
      expect(/^\d+$/.test(selfTicks!)).toBe(true);
    }
  });

  test("parses macOS sysctl kern.boottime into timezone-independent boot id", () => {
    expect(parseMacOsBootTime("{ sec = 1700000000, usec = 123456 } Tue Nov 14 22:13:20 2023\n")).toBe(
      "1700000000:123456",
    );
    expect(parseMacOsBootTime("custom-boot-string\n")).toBe("custom-boot-string");
    expect(parseMacOsBootTime("   ")).toBeNull();
  });

  test("acquires lease atomically with 0600 mode, updates port, and releases idempotently", async () => {
    const hubDir = makeTempHubDir();
    const lease = await acquireRuntimeLease(hubDir, {
      getBootId: () => "boot-abc",
      getStartTicks: () => "111222",
      generateNonce: () => "nonce-1",
    });

    expect(lease.lockPath).toBe(runtimeLockPath(hubDir));
    expect(lease.record).toEqual({
      schemaVersion: 1,
      pid: process.pid,
      bootId: "boot-abc",
      startTicks: "111222",
      port: null,
      instanceNonce: "nonce-1",
    });

    const stat = fs.statSync(lease.lockPath);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(readRuntimeLockRecord(hubDir)).toEqual(lease.record);

    lease.updatePort(4318);
    expect(lease.record.port).toBe(4318);
    expect(readRuntimeLockRecord(hubDir)?.port).toBe(4318);
    expect(fs.statSync(lease.lockPath).mode & 0o777).toBe(0o600);

    lease.release();
    expect(fs.existsSync(lease.lockPath)).toBe(false);
    // Second release is a safe no-op.
    lease.release();
    // updatePort after release is a safe no-op and must not recreate the lock.
    lease.updatePort(4319);
    expect(fs.existsSync(lease.lockPath)).toBe(false);
  });

  test("falls back safely when hardlinks are unsupported on the filesystem", async () => {
    const hubDir = makeTempHubDir();
    const lease = await acquireRuntimeLease(hubDir, {
      port: 4318,
      getBootId: () => "boot-fallback",
      getStartTicks: () => "777",
      generateNonce: () => "nonce-fb",
      linkFile: () => {
        const err = new Error("Operation not supported") as NodeJS.ErrnoException;
        err.code = "ENOTSUP";
        throw err;
      },
    });

    expect(fs.existsSync(lease.lockPath)).toBe(true);
    expect(fs.statSync(lease.lockPath).mode & 0o777).toBe(0o600);
    expect(readRuntimeLockRecord(hubDir)?.instanceNonce).toBe("nonce-fb");
    lease.release();
    expect(fs.existsSync(lease.lockPath)).toBe(false);
  });

  test("reclaims stale lock when PID is alive but bootId differs (e.g. cold boot after wsl --shutdown)", async () => {
    const hubDir = makeTempHubDir();
    writeRawLock(hubDir, {
      schemaVersion: 1,
      pid: 9001,
      bootId: "boot-old",
      startTicks: "55555",
      port: 4318,
      instanceNonce: "old-nonce",
    });

    let probeCalled = false;
    const lease = await acquireRuntimeLease(hubDir, {
      currentPid: 9002,
      getBootId: () => "boot-new",
      isProcessAlive: () => true,
      getStartTicks: () => "55555",
      probeHealth: async () => {
        probeCalled = true;
        return { instanceNonce: "old-nonce" };
      },
    });

    expect(probeCalled).toBe(false);
    expect(lease.record.pid).toBe(9002);
    expect(lease.record.bootId).toBe("boot-new");
    expect(lease.record.instanceNonce).not.toBe("old-nonce");
    lease.release();
  });

  test("reclaims stale lock when pid === process.pid (PID reuse onto self)", async () => {
    const hubDir = makeTempHubDir();
    writeRawLock(hubDir, {
      schemaVersion: 1,
      pid: process.pid,
      bootId: "boot-same",
      startTicks: "12345",
      port: 4318,
      instanceNonce: "stale-self-nonce",
    });

    const lease = await acquireRuntimeLease(hubDir, {
      getBootId: () => "boot-same",
      isProcessAlive: () => true,
      getStartTicks: () => "12345",
      generateNonce: () => "fresh-self-nonce",
    });

    expect(lease.record.pid).toBe(process.pid);
    expect(lease.record.instanceNonce).toBe("fresh-self-nonce");
    lease.release();
  });

  test("reclaims stale lock when PID is alive with same bootId but different startTicks", async () => {
    const hubDir = makeTempHubDir();
    writeRawLock(hubDir, {
      schemaVersion: 1,
      pid: 7777,
      bootId: "boot-same",
      startTicks: "1000",
      port: 4318,
      instanceNonce: "reused-pid-nonce",
    });

    const lease = await acquireRuntimeLease(hubDir, {
      currentPid: 8888,
      getBootId: () => "boot-same",
      isProcessAlive: (pid) => pid === 7777 || pid === 8888,
      getStartTicks: (pid) => (pid === 7777 ? "9999" : "10000"),
      generateNonce: () => "winner-nonce",
    });

    expect(lease.record.pid).toBe(8888);
    expect(lease.record.instanceNonce).toBe("winner-nonce");
    lease.release();
  });

  test("reclaims stale lock when recorded process is no longer alive", async () => {
    const hubDir = makeTempHubDir();
    writeRawLock(hubDir, {
      schemaVersion: 1,
      pid: 65432,
      bootId: "boot-same",
      startTicks: "4200",
      port: 4318,
      instanceNonce: "dead-proc-nonce",
    });

    const lease = await acquireRuntimeLease(hubDir, {
      currentPid: 65433,
      getBootId: () => "boot-same",
      isProcessAlive: (pid) => pid === 65433,
      getStartTicks: (pid) => (pid === 65433 ? "4300" : null),
    });

    expect(lease.record.pid).toBe(65433);
    lease.release();
  });

  test("throws runtime_already_running on live same-instance conflict and never uses probeHealth for staleness", async () => {
    const hubDir = makeTempHubDir();
    writeRawLock(hubDir, {
      schemaVersion: 1,
      pid: 5001,
      bootId: "boot-live",
      startTicks: "33333",
      port: 4318,
      instanceNonce: "live-nonce-1",
    });

    // Case 1: probeHealth confirms nonce -> helpful 127.0.0.1:<port> message.
    const probedPorts: number[] = [];
    let caughtError: unknown = null;
    try {
      await acquireRuntimeLease(hubDir, {
        currentPid: 5002,
        getBootId: () => "boot-live",
        isProcessAlive: () => true,
        getStartTicks: (pid) => (pid === 5001 ? "33333" : "44444"),
        probeHealth: async (port) => {
          probedPorts.push(port);
          return { instanceNonce: "live-nonce-1" };
        },
      });
    } catch (err) {
      caughtError = err;
    }

    expect(probedPorts).toEqual([4318]);
    expect(caughtError).toBeInstanceOf(MangosteenError);
    const conflict = caughtError as MangosteenError;
    expect(conflict.code).toBe("runtime_already_running");
    expect(conflict.message).toContain("127.0.0.1:4318");
    expect(conflict.details?.exitCode).toBe(RUNTIME_CONFLICT_EXIT_CODE);
    expect(conflict.details?.holderPid).toBe(5001);
    expect(conflict.details?.holderPort).toBe(4318);
    expect(conflict.details?.healthConfirmed).toBe(true);

    // Case 2: probeHealth fails / returns null -> STILL throws runtime_already_running (never treated as stale!).
    let caughtUnreachable: unknown = null;
    try {
      await acquireRuntimeLease(hubDir, {
        currentPid: 5003,
        getBootId: () => "boot-live",
        isProcessAlive: () => true,
        getStartTicks: (pid) => (pid === 5001 ? "33333" : "55555"),
        probeHealth: async () => {
          throw new Error("ECONNREFUSED");
        },
      });
    } catch (err) {
      caughtUnreachable = err;
    }

    expect(caughtUnreachable).toBeInstanceOf(MangosteenError);
    expect((caughtUnreachable as MangosteenError).code).toBe("runtime_already_running");
    expect((caughtUnreachable as MangosteenError).details?.healthConfirmed).toBe(false);
    // Lock file remains untouched and owned by original holder.
    expect(readRuntimeLockRecord(hubDir)?.instanceNonce).toBe("live-nonce-1");
  });

  test("release never removes a lock owned by a different instanceNonce", async () => {
    const hubDir = makeTempHubDir();
    const lease = await acquireRuntimeLease(hubDir, {
      currentPid: 1111,
      getBootId: () => "boot-1",
      getStartTicks: () => "100",
      generateNonce: () => "nonce-a",
    });

    // Simulate external replacement with a different instanceNonce.
    writeRawLock(hubDir, {
      schemaVersion: 1,
      pid: 2222,
      bootId: "boot-1",
      startTicks: "200",
      port: 4318,
      instanceNonce: "nonce-b",
    });

    lease.release();
    expect(readRuntimeLockRecord(hubDir)?.instanceNonce).toBe("nonce-b");
  });

  test("ensureRuntimeId and readRuntimeId persist 0600 UUID and fail closed on corrupt runtime.json", () => {
    const hubDir = makeTempHubDir();
    expect(readRuntimeId(hubDir)).toBeNull();

    const firstId = ensureRuntimeId(hubDir);
    expect(firstId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(readRuntimeId(hubDir)).toBe(firstId);
    expect(ensureRuntimeId(hubDir)).toBe(firstId);

    const idFile = runtimeIdPath(hubDir);
    expect(fs.statSync(idFile).mode & 0o777).toBe(0o600);
    const parsed = JSON.parse(fs.readFileSync(idFile, "utf8")) as { schemaVersion: number; runtimeId: string };
    expect(parsed).toEqual({ schemaVersion: 1, runtimeId: firstId });

    // Corrupt JSON must throw corrupt_record and NEVER silently regenerate.
    fs.writeFileSync(idFile, "{ broken json", "utf8");
    expect(() => readRuntimeId(hubDir)).toThrow(MangosteenError);
    let err: unknown = null;
    try {
      ensureRuntimeId(hubDir);
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(MangosteenError);
    expect((err as MangosteenError).code).toBe("corrupt_record");
    // Verify corrupt content was NOT silently overwritten.
    expect(fs.readFileSync(idFile, "utf8")).toBe("{ broken json");

    // Wrong schemaVersion / non-UUID must also throw corrupt_record.
    fs.writeFileSync(idFile, JSON.stringify({ schemaVersion: 1, runtimeId: "not-a-uuid" }), "utf8");
    try {
      ensureRuntimeId(hubDir);
      expect.unreachable("expected corrupt_record");
    } catch (caught) {
      expect(caught).toBeInstanceOf(MangosteenError);
      expect((caught as MangosteenError).code).toBe("corrupt_record");
    }
  });

  test("reclaims corrupt runtime.lock and rejects symlink runtime.lock / runtime.json", async () => {
    const hubDir = makeTempHubDir();
    // Corrupt lock file is treated as stale and reclaimed cleanly.
    fs.writeFileSync(runtimeLockPath(hubDir), "{truncated", { mode: 0o600 });
    const lease = await acquireRuntimeLease(hubDir, {
      getBootId: () => "boot-1",
      getStartTicks: () => "101",
    });
    expect(lease.record.pid).toBe(process.pid);
    lease.release();

    // Symlink lock file must be rejected with symlink_not_allowed.
    const target = path.join(hubDir, "other.txt");
    fs.writeFileSync(target, "x", "utf8");
    fs.symlinkSync(target, runtimeLockPath(hubDir));
    try {
      await acquireRuntimeLease(hubDir, {
        getBootId: () => "boot-1",
        getStartTicks: () => "101",
      });
      expect.unreachable("expected symlink_not_allowed");
    } catch (caught) {
      expect(caught).toBeInstanceOf(MangosteenError);
      expect((caught as MangosteenError).code).toBe("symlink_not_allowed");
    }

    // Symlink runtime.json must throw corrupt_record.
    fs.symlinkSync(target, runtimeIdPath(hubDir));
    try {
      readRuntimeId(hubDir);
      expect.unreachable("expected corrupt_record");
    } catch (caught) {
      expect(caught).toBeInstanceOf(MangosteenError);
      expect((caught as MangosteenError).code).toBe("corrupt_record");
    }
  });

  test("default health probe enriches conflict message via live /api/health endpoint", async () => {
    const hubDir = makeTempHubDir();
    const healthServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/api/health") {
          return Response.json({ ok: true, instanceNonce: "live-http-nonce" });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    try {
      writeRawLock(hubDir, {
        schemaVersion: 1,
        pid: 6001,
        bootId: "boot-http",
        startTicks: "8888",
        port: healthServer.port!,
        instanceNonce: "live-http-nonce",
      });

      try {
        await acquireRuntimeLease(hubDir, {
          currentPid: 6002,
          getBootId: () => "boot-http",
          isProcessAlive: () => true,
          getStartTicks: (pid) => (pid === 6001 ? "8888" : "9999"),
        });
        expect.unreachable("expected runtime_already_running");
      } catch (caught) {
        expect(caught).toBeInstanceOf(MangosteenError);
        const err = caught as MangosteenError;
        expect(err.code).toBe("runtime_already_running");
        expect(err.message).toContain(`127.0.0.1:${healthServer.port}`);
        expect(err.details?.healthConfirmed).toBe(true);
      }
    } finally {
      healthServer.stop(true);
    }
  });
});
