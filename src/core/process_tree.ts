import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import * as os from "node:os";

let cachedWin32BootId: string | null = null;

export interface WindowsExecDeps {
  execFileSync?: (file: string, args: readonly string[], options?: { encoding: "utf8"; timeout?: number; windowsHide?: boolean }) => string;
  execFile?: (file: string, args: readonly string[], options?: { windowsHide?: boolean; timeout?: number }) => void;
  uptimeSeconds?: () => number;
  nowMs?: () => number;
}

function defaultExecSync(
  file: string,
  args: readonly string[],
  options?: { encoding: "utf8"; timeout?: number; windowsHide?: boolean },
): string {
  return execFileSync(file, [...args], {
    encoding: options?.encoding ?? "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: options?.timeout ?? 3_000,
    windowsHide: options?.windowsHide ?? true,
  });
}

function defaultExecAsync(
  file: string,
  args: readonly string[],
  options?: { windowsHide?: boolean; timeout?: number },
): void {
  try {
    const child = execFile(
      file,
      [...args],
      {
        windowsHide: options?.windowsHide ?? true,
        timeout: options?.timeout ?? 5_000,
      },
      () => {
        // Best-effort termination helper.
      },
    );
    child.unref?.();
  } catch {
    // Ignore missing/already-exited target.
  }
}

/**
 * Normalizes a PowerShell/CIM ISO timestamp (or numeric ticks string) into a stable boot/start identifier.
 */
export function parseWindowsBootTimeOutput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isoMatch = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/i.exec(trimmed);
  if (isoMatch?.[1]) {
    return `win32:${isoMatch[1]}`;
  }
  const ticksMatch = /^(\d{10,})$/.exec(trimmed);
  if (ticksMatch?.[1]) {
    return `win32:${ticksMatch[1]}`;
  }
  return null;
}

/**
 * Reads a stable boot identifier on Windows (cached once per process lifetime so lock checks stay fast).
 * Prefers `Win32_OperatingSystem.LastBootUpTime`, falling back to a quantized `Date.now() - os.uptime()` bucket.
 */
export function readWindowsSystemBootId(deps: WindowsExecDeps = {}): string {
  const hasCustomDeps = Boolean(deps.execFileSync || deps.uptimeSeconds || deps.nowMs);
  if (!hasCustomDeps && cachedWin32BootId) {
    return cachedWin32BootId;
  }
  const runSync = deps.execFileSync ?? defaultExecSync;
  try {
    const out = runSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')",
    ]);
    const parsed = parseWindowsBootTimeOutput(out);
    if (parsed) {
      if (!hasCustomDeps) cachedWin32BootId = parsed;
      return parsed;
    }
  } catch {
    // Fall back to quantized uptime boot timestamp.
  }
  const now = (deps.nowMs ?? Date.now)();
  const up = (deps.uptimeSeconds ?? os.uptime)();
  const bootSlot = Math.floor((now - up * 1000) / 10_000) * 10;
  const fallback = `win32-uptime:${bootSlot}`;
  if (!hasCustomDeps) cachedWin32BootId = fallback;
  return fallback;
}

/**
 * Reads a stable per-process start timestamp on Windows (`win32:<ticks>`) to defeat PID-reuse races.
 */
export function readWindowsProcessStartTicks(pid: number, deps: WindowsExecDeps = {}): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const runSync = deps.execFileSync ?? defaultExecSync;
  try {
    const out = runSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().Ticks }`,
    ]);
    return parseWindowsBootTimeOutput(out);
  } catch {
    return null;
  }
}

/**
 * Terminates a Windows process tree via `taskkill /PID <pid> /T` (or `/F` for hard kill).
 */
export function terminateWindowsProcessTree(
  pid: number,
  options: { force?: boolean; execFile?: WindowsExecDeps["execFile"] } = {},
): void {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  const runAsync = options.execFile ?? defaultExecAsync;
  const args = options.force ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"];
  runAsync("taskkill", args, { windowsHide: true, timeout: 5_000 });
}

/**
 * Cross-platform process-tree termination for spawned child processes:
 * - POSIX: sends SIGTERM to `-pid` process group, escalates to SIGKILL after `graceMs`.
 * - Windows: invokes `taskkill /PID <pid> /T`, escalates to `taskkill /PID <pid> /T /F` after `graceMs`.
 */
export function killChildProcessTree(
  child: ChildProcess | undefined,
  options: {
    graceMs?: number;
    platform?: NodeJS.Platform;
    execFile?: WindowsExecDeps["execFile"];
    isGroupAlive?: (pgid: number) => boolean;
  } = {},
): void {
  if (!child?.pid) return;
  const pid = child.pid;
  const platform = options.platform ?? process.platform;
  const graceMs = options.graceMs ?? 1_500;

  if (platform === "win32") {
    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    terminateWindowsProcessTree(pid, { force: alreadyExited, execFile: options.execFile });
    if (alreadyExited) return;
    const timer = setTimeout(() => {
      terminateWindowsProcessTree(pid, { force: true, execFile: options.execFile });
    }, graceMs);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      // Clean up any surviving grandchildren in the tree even after parent exits.
      terminateWindowsProcessTree(pid, { force: true, execFile: options.execFile });
    });
    return;
  }

  const checkGroupAlive = options.isGroupAlive ?? ((pgid: number) => {
    if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid) return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === "EPERM";
    }
  });

  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (alreadyExited && !checkGroupAlive(pid)) {
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    if (!alreadyExited) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    }
  }
  const timer = setTimeout(() => {
    const exitedNow = child.exitCode !== null || child.signalCode !== null;
    if (exitedNow) {
      if (checkGroupAlive(pid)) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      return;
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }, graceMs);
  timer.unref?.();
  child.once("exit", () => {
    if (!checkGroupAlive(pid)) {
      clearTimeout(timer);
    }
  });
}

export interface WindowsListeningSocket {
  host: "127.0.0.1" | "::1";
  port: number;
  pid: number;
}

/**
 * Parses `netstat -ano -p tcp` (and `tcpv6`) output into normalized loopback/wildcard LISTEN entries.
 */
export function parseWindowsNetstatListeningPorts(output: string): WindowsListeningSocket[] {
  const results: WindowsListeningSocket[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !/^TCP\b/i.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 5) continue;
    const localAddr = cols[1] ?? "";
    const state = (cols[3] ?? "").toUpperCase();
    const pid = Number(cols[4]);
    if (state !== "LISTENING" || !Number.isSafeInteger(pid) || pid <= 0) continue;

    const colonIdx = localAddr.lastIndexOf(":");
    if (colonIdx < 0) continue;
    const hostPart = localAddr.slice(0, colonIdx);
    const port = Number(localAddr.slice(colonIdx + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;

    if (hostPart === "127.0.0.1" || hostPart === "0.0.0.0") {
      results.push({ host: "127.0.0.1", port, pid });
    } else if (hostPart === "[::1]" || hostPart === "[::]" || hostPart === "::1" || hostPart === "::") {
      results.push({ host: "::1", port, pid });
    }
  }
  return results;
}

/**
 * Parses `pid,ppid` lines from PowerShell `Win32_Process` query into a `pid -> parentPid` map.
 */
export function parseWindowsProcessParentMap(output: string): Map<number, number> {
  const map = new Map<number, number>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/[,\s]+/).filter(Boolean);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(ppid) && ppid >= 0) {
      map.set(pid, ppid);
    }
  }
  return map;
}

/**
 * Resolves loopback hosts (`127.0.0.1` / `::1`) actively listened on by `rootPid` or any of its
 * descendants on Windows, enforcing the same anti-SSRF ownership guarantee as Linux `/proc` and macOS `lsof`.
 */
export function resolveWindowsOwnedLoopbackHosts(
  rootPid: number,
  port: number,
  deps: WindowsExecDeps = {},
): Array<"127.0.0.1" | "::1"> {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 1 || rootPid === process.pid) return [];
  const runSync = deps.execFileSync ?? defaultExecSync;
  try {
    const netstatOut = runSync("netstat.exe", ["-ano", "-p", "TCP"], { encoding: "utf8", timeout: 2_000, windowsHide: true });
    let netstatV6Out = "";
    try {
      netstatV6Out = runSync("netstat.exe", ["-ano", "-p", "TCPv6"], { encoding: "utf8", timeout: 2_000, windowsHide: true });
    } catch {
      // IPv6 table may be unavailable.
    }
    const candidates = parseWindowsNetstatListeningPorts(`${netstatOut}\n${netstatV6Out}`).filter(
      (entry) => entry.port === port && entry.pid !== process.pid,
    );
    if (candidates.length === 0) return [];

    // Fast path: directly owned by rootPid.
    const owned = new Set<"127.0.0.1" | "::1">();
    const needTreeCheck = candidates.filter((entry) => {
      if (entry.pid === rootPid) {
        owned.add(entry.host);
        return false;
      }
      return true;
    });

    if (needTreeCheck.length > 0) {
      const procOut = runSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId),$($_.ParentProcessId)\" }",
        ],
        { encoding: "utf8", timeout: 3_000, windowsHide: true },
      );
      const parentByPid = parseWindowsProcessParentMap(procOut);
      for (const entry of needTreeCheck) {
        let cur: number | undefined = entry.pid;
        for (let depth = 0; depth < 16 && cur !== undefined; depth++) {
          const parent = parentByPid.get(cur);
          if (parent === undefined || parent <= 1 || parent === process.pid) break;
          if (parent === rootPid) {
            owned.add(entry.host);
            break;
          }
          cur = parent;
        }
      }
    }

    return Array.from(owned);
  } catch {
    return [];
  }
}
