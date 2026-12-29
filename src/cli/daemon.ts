import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import { isProcessAlive } from "../core/fs.ts";
import { buildSelfSpawnArgs, isCompiledBinary } from "../core/runtime_binary.ts";
import { defaultHubPort } from "../core/shell.ts";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  hubLogPath,
  readDaemonInfo,
  readHubConfig,
  removeDaemonInfo,
  resolveHubDir,
} from "../hub/registry.ts";
import type { DaemonInfo } from "../hub/types.ts";
import { getLocalHubJson } from "./hub_http.ts";

const DEFAULT_HUB_PORT = defaultHubPort();
const DEFAULT_HUB_HOST = "127.0.0.1";
const MAX_HUB_LOG_BYTES = 5 * 1024 * 1024;

const isPidAlive = isProcessAlive;

export interface DaemonHealthProbe {
  healthy: boolean;
  runtimeId?: string;
  capabilities?: string[];
  instanceNonce?: string;
}

export async function probeDaemonHealth(info: DaemonInfo, hubDir = resolveHubDir()): Promise<DaemonHealthProbe> {
  if (!isPidAlive(info.pid)) return { healthy: false };
  try {
    const host = info.hostname ?? new URL(info.url).hostname;
    const body = (await getLocalHubJson(host, info.port, "/api/health", hubDir, AbortSignal.timeout(800))) as {
      ok?: boolean;
      serverPid?: number;
      runtimeId?: unknown;
      capabilities?: unknown;
      instanceNonce?: unknown;
    };
    const healthy = body.ok === true && (body.serverPid === undefined || body.serverPid === info.pid);
    if (!healthy) return { healthy: false };
    return {
      healthy: true,
      ...(typeof body.runtimeId === "string" && body.runtimeId.trim() ? { runtimeId: body.runtimeId } : {}),
      ...(Array.isArray(body.capabilities) && body.capabilities.every((cap): cap is string => typeof cap === "string")
        ? { capabilities: body.capabilities }
        : {}),
      ...(typeof body.instanceNonce === "string" && body.instanceNonce.trim()
        ? { instanceNonce: body.instanceNonce }
        : {}),
    };
  } catch {
    return { healthy: false };
  }
}

export async function isDaemonHealthy(info: DaemonInfo, hubDir = resolveHubDir()): Promise<boolean> {
  return (await probeDaemonHealth(info, hubDir)).healthy;
}

export async function getDaemonStatusWithHealth(hubDir = resolveHubDir()): Promise<{
  running: boolean;
  info: DaemonInfo | null;
  projectsCount: number;
  activeProjectId: string | null;
  health: DaemonHealthProbe | null;
}> {
  const cfg = readHubConfig();
  const info = readDaemonInfo();
  const health = info ? await probeDaemonHealth(info, hubDir) : null;
  const running = Boolean(health?.healthy);
  if (info && !running && !isPidAlive(info.pid)) {
    removeDaemonInfo(info.pid);
  }
  return {
    running,
    info: running ? info : null,
    projectsCount: cfg.projects.length,
    activeProjectId: cfg.activeProjectId,
    health: running ? health : null,
  };
}

export async function getDaemonStatus(): Promise<{
  running: boolean;
  info: DaemonInfo | null;
  projectsCount: number;
  activeProjectId: string | null;
}> {
  const { running, info, projectsCount, activeProjectId } = await getDaemonStatusWithHealth();
  return { running, info, projectsCount, activeProjectId };
}

export async function startDaemon(options: {
  port?: number;
  hostname?: string;
  cliEntryPath?: string;
  registerRoot?: string;
} = {}): Promise<{ started: boolean; info: DaemonInfo }> {
  const existing = readDaemonInfo();
  if (existing && (await isDaemonHealthy(existing))) {
    return { started: false, info: existing };
  }
  if (existing && !isPidAlive(existing.pid)) {
    removeDaemonInfo(existing.pid);
  }

  const hubDir = resolveHubDir();
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  const logFile = hubLogPath();
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_HUB_LOG_BYTES) {
      fs.writeFileSync(logFile, "");
    }
  } catch {
    // Ignore log rotate errors.
  }

  const outFd = fs.openSync(logFile, "a", 0o600);
  const binaryMode = !options.cliEntryPath && isCompiledBinary();
  const cliEntry = options.cliEntryPath ?? path.resolve(import.meta.dir, "./index.ts");
  const port = options.port ?? DEFAULT_HUB_PORT;
  const hostname = options.hostname ?? DEFAULT_HUB_HOST;

  const subArgs = ["serve", "--hub", "--port", String(port), "--host", hostname];
  if (options.registerRoot) {
    subArgs.push("--root", options.registerRoot);
  }
  const { cmd, args } = buildSelfSpawnArgs(subArgs, { cliPath: cliEntry, binaryMode });

  // Strip service-manager markers inherited from a hosted parent (e.g. Hub systemd/launchd service)
  // so CLI-spawned daemons are not misclassified as externally managed services.
  const childEnv = { ...process.env };
  delete childEnv.INVOCATION_ID;
  delete childEnv.XPC_SERVICE_NAME;

  const child = spawn(cmd, args, {
    cwd: binaryMode ? os.homedir() : path.resolve(cliEntry, "../../.."),
    detached: true,
    windowsHide: true,
    stdio: ["ignore", outFd, outFd],
    env: childEnv,
  });
  child.unref();
  fs.closeSync(outFd);

  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    const info = readDaemonInfo();
    if (info && (await isDaemonHealthy(info))) {
      return { started: true, info };
    }
    await delay(80);
  }

  throw new Error(`启动 Mangosteen Hub 后台守护进程超时，请检查日志: ${logFile}`);
}

function isLikelyMangosteenDaemonPid(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") {
    try {
      const cmdline = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`,
        ],
        {
          stdio: ["ignore", "pipe", "ignore"],
          encoding: "utf8",
          timeout: 3_000,
          windowsHide: true,
        },
      ).trim();
      if (!cmdline) return false;
      return /(?:\bmangosteen\b|\bmgs(?:\.exe)?\b|src[\\/]cli[\\/]index\.ts).*serve\b|\bserve\b.*--hub\b/i.test(cmdline);
    } catch {
      return false;
    }
  }
  try {
    const cmdline = execFileSync("ps", ["-o", "args=", "-p", String(pid)], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    if (!cmdline) return false;
    return /(?:\bmangosteen\b|\bmgs\b|src[\\/]cli[\\/]index\.ts).*serve\b|\bserve\b.*--hub\b/i.test(cmdline);
  } catch {
    return false;
  }
}

export async function stopDaemon(): Promise<{ stopped: boolean; pid: number | null }> {
  const info = readDaemonInfo();
  if (!info) return { stopped: false, pid: null };
  if (!isPidAlive(info.pid)) {
    removeDaemonInfo(info.pid);
    return { stopped: false, pid: info.pid };
  }
  const parentHubPid = Number(process.env.MANGOSTEEN_HUB_PID);
  if (
    info.managedService === true ||
    info.pid === process.pid ||
    info.pid === process.ppid ||
    (Number.isSafeInteger(parentHubPid) && parentHubPid > 0 && info.pid === parentHubPid)
  ) {
    return { stopped: false, pid: info.pid };
  }

  // Guard against PID reuse: only signal the recorded PID if it responds as our healthy Hub
  // or its OS command line matches a Mangosteen Hub server invocation.
  const verifiedHub = (await isDaemonHealthy(info)) || isLikelyMangosteenDaemonPid(info.pid);
  if (!verifiedHub) {
    removeDaemonInfo(info.pid);
    return { stopped: false, pid: info.pid };
  }

  try {
    process.kill(info.pid, "SIGTERM");
  } catch {
    removeDaemonInfo(info.pid);
    return { stopped: false, pid: info.pid };
  }

  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    if (!isPidAlive(info.pid)) {
      removeDaemonInfo(info.pid);
      return { stopped: true, pid: info.pid };
    }
    await delay(60);
  }

  try {
    process.kill(info.pid, "SIGKILL");
  } catch {
    // Already dead.
  }
  removeDaemonInfo(info.pid);
  return { stopped: true, pid: info.pid };
}

export function openUrlInBrowser(url: string): void {
  try {
    if (process.platform === "win32") {
      spawn("cmd.exe", ["/c", "start", "", url], { detached: true, windowsHide: true, stdio: "ignore" }).unref();
    } else if (process.platform === "linux" && fs.existsSync("/mnt/c/Windows/System32/cmd.exe")) {
      spawn("/mnt/c/Windows/System32/cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // Ignore browser launch error; URL is still printed cleanly.
  }
}

/** Human-reachable LAN URL for wildcard binds; null for loopback/specific binds. */
export function lanUrlFor(hostname: string, port: number): string | null {
  if (hostname !== "0.0.0.0" && hostname !== "::") return null;
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) return `http://${address.address}:${port}`;
    }
  }
  return null;
}
