import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildWindowsTaskXml, quoteWindowsTaskArg } from "../../src/cli/user_service_core.ts";
import { createUserServiceManager } from "../../src/cli/service.ts";
import {
  noFollowFlag,
  normalizePlatformPath,
  retryWin32FsSync,
} from "../../src/core/fs.ts";
import {
  parseWindowsBootTimeOutput,
  parseWindowsNetstatListeningPorts,
  parseWindowsProcessParentMap,
  readWindowsProcessStartTicks,
  readWindowsSystemBootId,
  resolveWindowsOwnedLoopbackHosts,
} from "../../src/core/process_tree.ts";
import { resolveReleaseTargetName } from "../../src/core/runtime_binary.ts";
import {
  DEFAULT_HUB_PORT_POSIX,
  DEFAULT_HUB_PORT_WIN32,
  defaultHubPort,
  escapeWindowsCmdArg,
  parseWindowsCmdShim,
  resolveCommandSpawn,
  resolveExecutionShell,
  resolveInteractiveTerminalShell,
} from "../../src/core/shell.ts";
import { SCHEMA_VERSION } from "../../src/core/types.ts";
import { validateProjectMetadata } from "../../src/core/validate/project.ts";
import { defaultWhichForPlatform } from "../../src/hub/discovery.ts";
import { buildSanitizedChildEnv } from "../../src/hub/env_sanitizer.ts";
import { listFilesystemRoots } from "../../src/hub/registry.ts";
import {
  buildUnmanagedRestartPowerShellCommand,
  cleanupStaleUpgradeBackup,
  replaceBinaryAtomic,
} from "../../src/hub/self_update.ts";
import { profileKindLabel } from "../../src/desktop-ui/logic.ts";

describe("Windows native runtime primitives", () => {
  test("defaultHubPort uses 4319 on win32 to avoid WSL2 4318 forwarding collisions", () => {
    expect(defaultHubPort("win32")).toBe(DEFAULT_HUB_PORT_WIN32);
    expect(defaultHubPort("win32")).toBe(4319);
    expect(defaultHubPort("linux")).toBe(DEFAULT_HUB_PORT_POSIX);
    expect(defaultHubPort("darwin")).toBe(4318);
  });

  test("resolveReleaseTargetName maps Windows x64 and arm64 binaries", () => {
    expect(resolveReleaseTargetName("win32", "x64")).toBe("mgs-windows-x64.exe");
    expect(resolveReleaseTargetName("win32", "arm64")).toBe("mgs-windows-arm64.exe");
    expect(resolveReleaseTargetName("darwin", "arm64")).toBe("mgs-darwin-arm64");
    expect(resolveReleaseTargetName("linux", "x64")).toBe("mgs-linux-x64");
  });

  test("resolveExecutionShell defaults to PowerShell on win32 and respects git-bash/cmd overrides", () => {
    const pwshRes = resolveExecutionShell("bun test", {
      platform: "win32",
      which: (c) => (c === "pwsh.exe" ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe" : null),
    });
    expect(pwshRes.kind).toBe("powershell");
    expect(pwshRes.command).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
    expect(pwshRes.args).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "bun test"]);

    const fallbackPs = resolveExecutionShell("bun test", {
      platform: "win32",
      which: (c) => (c === "powershell.exe" ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" : null),
    });
    expect(fallbackPs.kind).toBe("powershell");
    expect(fallbackPs.command).toContain("powershell.exe");

    const gitBash = resolveExecutionShell("echo hi", {
      platform: "win32",
      preference: "git-bash",
      which: (c) => (c === "git.exe" ? "C:\\Program Files\\Git\\cmd\\git.exe" : null),
      existsSync: (p) => p === "C:\\Program Files\\Git\\bin\\bash.exe",
    });
    expect(gitBash.kind).toBe("git-bash");
    expect(gitBash.command).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
    expect(gitBash.args).toEqual(["-lc", "echo hi"]);

    const cmdShell = resolveExecutionShell("dir", {
      platform: "win32",
      preference: "cmd",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    expect(cmdShell.kind).toBe("cmd");
    expect(cmdShell.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(cmdShell.args).toEqual(["/d", "/s", "/c", "dir"]);
  });

  test("resolveInteractiveTerminalShell selects PowerShell on Windows ConPTY", () => {
    const res = resolveInteractiveTerminalShell({
      platform: "win32",
      which: (c) => (c === "pwsh.exe" ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe" : null),
    });
    expect(res).toEqual({ cmd: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", args: ["-NoLogo"] });

    const cmdFallback = resolveInteractiveTerminalShell({
      platform: "win32",
      which: () => null,
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    expect(cmdFallback).toEqual({ cmd: "C:\\Windows\\System32\\cmd.exe", args: [] });
  });

  test("resolveCommandSpawn unwraps npm .cmd shims directly to node.exe without cmd.exe", () => {
    const shimPath = "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd";
    const entryScript = "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
    const shimContent = [
      "@ECHO off",
      "GOTO start",
      ":start",
      'SET "_prog=node"',
      '"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ].join("\r\n");

    const parsed = parseWindowsCmdShim(shimPath, {
      existsSync: (p) => p === entryScript,
      readFileSync: () => shimContent,
      which: (c) => (c === "node.exe" ? "C:\\Program Files\\nodejs\\node.exe" : null),
    });
    expect(parsed).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      prefixArgs: [entryScript],
    });

    const resolved = resolveCommandSpawn("codex", ["app-server", "--stdio"], {
      platform: "win32",
      which: (c) =>
        c === "codex"
          ? shimPath
          : c === "node.exe"
            ? "C:\\Program Files\\nodejs\\node.exe"
            : null,
      existsSync: (p) => p === entryScript,
      readFileSync: () => shimContent,
    });
    expect(resolved.usedCmdFallback).toBe(false);
    expect(resolved.command).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(resolved.args).toEqual([entryScript, "app-server", "--stdio"]);

    // Sibling .exe takes precedence over .cmd shim.
    const exePreferred = resolveCommandSpawn(shimPath, ["--version"], {
      platform: "win32",
      existsSync: (p) => p === "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.exe",
    });
    expect(exePreferred.usedCmdFallback).toBe(false);
    expect(exePreferred.command).toBe("C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.exe");

    // Non-standard batch file falls back safely to escaped cmd.exe /d /s /c.
    const batchFallback = resolveCommandSpawn("C:\\Tools\\custom.bat", ["hello & calc.exe"], {
      platform: "win32",
      existsSync: () => false,
      readFileSync: () => "@echo custom",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    expect(batchFallback.usedCmdFallback).toBe(true);
    expect(batchFallback.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(batchFallback.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(batchFallback.args[3]).toContain("^&");
    expect(() => escapeWindowsCmdArg("bad\narg")).toThrow();
  });

  test("Windows bootId, process start ticks, and netstat port ownership parsing", () => {
    expect(parseWindowsBootTimeOutput("2026-12-29T08:00:00Z\r\n")).toBe("win32:2026-12-29T08:00:00Z");
    expect(parseWindowsBootTimeOutput("639000000000000000")).toBe("win32:639000000000000000");

    const bootId = readWindowsSystemBootId({
      execFileSync: () => "2026-12-29T08:00:00Z\n",
    });
    expect(bootId).toBe("win32:2026-12-29T08:00:00Z");

    const fallbackBoot = readWindowsSystemBootId({
      execFileSync: () => {
        throw new Error("cim unavailable");
      },
      nowMs: () => 1_700_000_100_000,
      uptimeSeconds: () => 100,
    });
    expect(fallbackBoot).toBe("win32-uptime:1700000000");

    const startTicks = readWindowsProcessStartTicks(4242, {
      execFileSync: () => "639000123456789000\r\n",
    });
    expect(startTicks).toBe("win32:639000123456789000");

    const netstatSample = [
      "Active Connections",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       2002",
      "  TCP    0.0.0.0:4319           0.0.0.0:0              LISTENING       9999",
      "  TCP    [::1]:5173             [::]:0                 LISTENING       2003",
      "  TCP    127.0.0.1:5173         127.0.0.1:55555        ESTABLISHED     2002",
    ].join("\r\n");

    const sockets = parseWindowsNetstatListeningPorts(netstatSample);
    expect(sockets).toEqual([
      { host: "127.0.0.1", port: 5173, pid: 2002 },
      { host: "127.0.0.1", port: 4319, pid: 9999 },
      { host: "::1", port: 5173, pid: 2003 },
    ]);

    const parentMap = parseWindowsProcessParentMap("2001,1000\r\n2002,2001\r\n2003,2001\r\n9999,4\r\n");
    expect(parentMap.get(2002)).toBe(2001);
    expect(parentMap.get(2001)).toBe(1000);

    const ownedHosts = resolveWindowsOwnedLoopbackHosts(1000, 5173, {
      execFileSync: (file) => (file === "netstat.exe" ? netstatSample : "2001,1000\r\n2002,2001\r\n2003,2001\r\n"),
    });
    expect(ownedHosts.sort()).toEqual(["127.0.0.1", "::1"]);

    const unrelated = resolveWindowsOwnedLoopbackHosts(1000, 4319, {
      execFileSync: (file) => (file === "netstat.exe" ? netstatSample : "9999,4\r\n"),
    });
    expect(unrelated).toEqual([]);
  });

  test("fs Windows helpers normalize drive letters, guard O_NOFOLLOW, and retry EBUSY", () => {
    expect(normalizePlatformPath("c:\\Users\\dev\\repo", "win32")).toBe("C:\\Users\\dev\\repo");
    expect(normalizePlatformPath("C:\\Users\\dev\\repo", "win32")).toBe("C:\\Users\\dev\\repo");
    expect(normalizePlatformPath("/home/dev/repo", "linux")).toBe("/home/dev/repo");
    expect(noFollowFlag("win32")).toBe(0);

    let attempts = 0;
    const result = retryWin32FsSync(() => {
      attempts += 1;
      if (attempts < 3) {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return "ok";
    }, "win32");
    expect(result).toBe("ok");
    expect(attempts).toBe(3);
  });

  test("env_sanitizer merges Path/PATH case-insensitively and strips hub secrets on win32", () => {
    const out = buildSanitizedChildEnv({
      purpose: "agent",
      platform: "win32",
      baseEnv: {
        Path: "C:\\Windows\\System32",
        SystemRoot: "C:\\Windows",
        mangosteen_auth_token: "secret-123",
      },
      overrides: {
        PATH: "C:\\Users\\dev\\.bun\\bin;C:\\Windows\\System32",
      },
    });
    expect(out.Path).toBeUndefined();
    expect(out.PATH).toBe("C:\\Users\\dev\\.bun\\bin;C:\\Windows\\System32");
    expect(out.SystemRoot).toBe("C:\\Windows");
    expect(out.mangosteen_auth_token).toBeUndefined();
  });

  test("discovery defaultWhichForPlatform finds Windows CLI executables and shims", () => {
    const existing = new Set([
      "C:\\Users\\dev\\AppData\\Local\\Mangosteen\\bin\\mgs.exe",
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
      "C:\\Users\\dev\\scoop\\shims\\agy.exe",
    ]);
    const opts = {
      platform: "win32" as const,
      home: "C:\\Users\\dev",
      env: {
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
        APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      },
      bunWhich: () => null,
      statSync: (p: string) => {
        if (existing.has(p)) return { isFile: () => true };
        throw new Error("ENOENT");
      },
    };
    expect(defaultWhichForPlatform("mgs", opts)).toBe("C:\\Users\\dev\\AppData\\Local\\Mangosteen\\bin\\mgs.exe");
    expect(defaultWhichForPlatform("codex", opts)).toBe("C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd");
    expect(defaultWhichForPlatform("agy", opts)).toBe("C:\\Users\\dev\\scoop\\shims\\agy.exe");
    expect(defaultWhichForPlatform("missing-cli", opts)).toBeNull();
  });

  test("listFilesystemRoots enumerates available Windows drives", () => {
    const drives = listFilesystemRoots("win32", (p) => p === "C:\\" || p === "D:\\");
    expect(drives).toEqual(["C:\\", "D:\\"]);
    expect(listFilesystemRoots("linux")).toEqual(["/"]);
  });

  test("Windows self-update rename-aside replacement and PowerShell restart command", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-win-upd-"));
    try {
      const exePath = path.join(tmpDir, "mgs.exe");
      fs.writeFileSync(exePath, Buffer.from("old-binary-v1"));

      const res = replaceBinaryAtomic(exePath, Buffer.from("new-binary-v2"), {
        platform: "win32",
        pid: 12345,
      });
      expect(res.backupPath).toBe(`${exePath}.old`);
      expect(fs.readFileSync(exePath, "utf8")).toBe("new-binary-v2");
      expect(fs.readFileSync(`${exePath}.old`, "utf8")).toBe("old-binary-v1");

      cleanupStaleUpgradeBackup(exePath);
      expect(fs.existsSync(`${exePath}.old`)).toBe(false);

      const psCmd = buildUnmanagedRestartPowerShellCommand({
        oldPid: 4321,
        cmd: "C:\\Users\\dev\\AppData\\Local\\Mangosteen\\bin\\mgs.exe",
        args: ["serve", "--hub", "--port", "4319"],
        logFile: "C:\\Users\\dev\\.mangosteen-hub\\daemon.log",
      });
      expect(psCmd).toContain("Get-Process -Id 4321");
      expect(psCmd).toContain("-WindowStyle Hidden");
      expect(psCmd).toContain("'4319'");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("validateProjectMetadata validates optional project shell preference", () => {
    const base = {
      schemaVersion: SCHEMA_VERSION,
      projectId: "proj-win",
      name: "Win Repo",
      privacyMode: "local",
      createdAt: 1,
      updatedAt: 2,
    };
    expect(validateProjectMetadata({ ...base, shell: "powershell" }).shell).toBe("powershell");
    expect(validateProjectMetadata({ ...base, shell: "git-bash" }).shell).toBe("git-bash");
    expect(validateProjectMetadata({ ...base, shell: "cmd" }).shell).toBe("cmd");
    expect(() => validateProjectMetadata({ ...base, shell: "fish" })).toThrow();
  });

  test("Windows Task Scheduler XML and user service manager defaults to port 4319", async () => {
    const xml = buildWindowsTaskXml({
      marker: "Mangosteen managed user Hub; schemaVersion=1",
      description: "Mangosteen user Hub (MangosteenHub-abc)",
      command: "C:\\Users\\dev\\AppData\\Local\\Mangosteen\\bin\\mgs.exe",
      arguments: ["serve", "--hub", "--port", "4319", "--root", "C:\\Users\\dev"],
      workingDirectory: "C:\\Users\\dev",
    });
    expect(xml).toContain("<LogonTrigger>");
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<Hidden>true</Hidden>");
    expect(xml).toContain("--port 4319");
    expect(quoteWindowsTaskArg("C:\\Program Files\\mgs.exe")).toBe('"C:\\Program Files\\mgs.exe"');

    // Verify schtasks manager selection on win32 without touching real OS scheduler.
    const tmpHub = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-win-svc-"));
    try {
      const mgr = createUserServiceManager({
        platform: "win32",
        home: "C:\\Users\\dev",
        hubDir: tmpHub,
        runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      });
      const st = await mgr.controlUserService("status");
      expect(st.installed).toBe(false);
    } finally {
      fs.rmSync(tmpHub, { recursive: true, force: true });
    }
  });

  test("Desktop UI profileKindLabel displays native Windows label", () => {
    expect(profileKindLabel({ kind: "local_windows" })).toBe("本机 Windows");
    expect(profileKindLabel({ kind: "local_mac" })).toBe("本机");
    expect(profileKindLabel({ kind: "local_wsl", wslDistro: "Ubuntu" })).toBe("WSL2 · Ubuntu");
  });

  test("CLI --version and version --json output parseable SemVer metadata", () => {
    const cliEntry = path.resolve(import.meta.dir, "../../src/cli/index.ts");
    const plain = Bun.spawnSync([process.execPath, "run", cliEntry, "--version"], { stdout: "pipe", stderr: "pipe" });
    expect(plain.exitCode).toBe(0);
    expect(plain.stdout.toString("utf8").trim()).toMatch(/^\d+\.\d+\.\d+/);

    const jsonOut = Bun.spawnSync([process.execPath, "run", cliEntry, "--version", "--json"], { stdout: "pipe", stderr: "pipe" });
    expect(jsonOut.exitCode).toBe(0);
    const parsed = JSON.parse(jsonOut.stdout.toString("utf8")) as { version?: string; protocolVersion?: number };
    expect(parsed.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(parsed.protocolVersion).toBe(1);
  });
});
