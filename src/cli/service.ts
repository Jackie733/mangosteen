import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isCompiledBinary } from "../core/runtime_binary.ts";
import {
  RUNTIME_CONFLICT_EXIT_CODE,
  readRuntimeId,
  readRuntimeLockRecord,
} from "../core/runtime_lease.ts";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteFile, atomicWriteJson, chmodBestEffort, isProcessAlive } from "../core/fs.ts";
import { hubBindUrl } from "../core/net.ts";
import { defaultHubPort } from "../core/shell.ts";
import { readDaemonInfo, resolveHubDir } from "../hub/registry.ts";
import type { DaemonInfo } from "../hub/types.ts";
import { ensureAuthCredentials, isLoopbackBind } from "../server/auth.ts";
import { isDaemonHealthy, lanUrlFor } from "./daemon.ts";
import { getLocalHubJson } from "./hub_http.ts";
import { ensureUserLinger, probeUserLinger, type LingerResult, type LingerStatus } from "./linger.ts";
import {
  PROXY_ENV_KEYS,
  buildWindowsTaskXml,
  escapeSystemdValue as unit,
  escapeXml as xml,
  resolveServiceProxyEnv,
  validateProxyEnvRecord,
  validateServiceText as validateText,
  type ServiceManagerKind as Manager,
} from "./user_service_core.ts";

type Action = "start" | "stop" | "restart" | "status" | "uninstall";
export interface ServiceInstallation {
  schemaVersion: 1;
  manager: Manager;
  id: string;
  definitionPath: string;
  bunPath: string;
  cliPath: string;
  workingDirectory: string;
  hubDir: string;
  port: number;
  host?: string;
  path: string;
  proxyEnv?: Record<string, string>;
}
export interface ServiceStatus {
  installed: boolean;
  manager: Manager | null;
  id: string | null;
  active: boolean;
  healthy: boolean;
  url: string | null;
  lanUrl?: string | null;
  definitionPath: string | null;
  generatedPassword?: string;
  linger?: LingerStatus;
  lingerWarning?: string;
}
export interface ServiceCommandResult { exitCode: number; stdout: string; stderr: string }
export interface UserServiceManager {
  readServiceInstallation(): ServiceInstallation | null;
  installUserService(options?: { port?: number; host?: string; noLinger?: boolean; clearProxy?: boolean }): Promise<ServiceStatus>;
  controlUserService(action: Action): Promise<ServiceStatus>;
}
export interface UserServiceOptions {
  platform?: NodeJS.Platform;
  home?: string;
  hubDir?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  cliPath?: string;
  uid?: number;
  username?: string;
  runCommand?: (command: string, args: string[]) => Promise<ServiceCommandResult>;
}
const NOT_INSTALLED: ServiceStatus = { installed: false, manager: null, id: null, active: false, healthy: false, url: null, definitionPath: null };
const MARKER = "Mangosteen managed user Hub; schemaVersion=1";

function fail(message: string): never { throw new MangosteenError("execution_failed", message); }
function canonicalPath(value: string): string {
  const absolute = path.resolve(value);
  if (fs.existsSync(absolute)) return fs.realpathSync(absolute);
  const parent = path.dirname(absolute);
  return parent === absolute ? absolute : path.join(canonicalPath(parent), path.basename(absolute));
}
function validPort(port: number): void {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new MangosteenError("invalid_input", `无效端口号: ${String(port)}`);
}
function validHost(host: string): void {
  validateText(host);
  if (!host || host.length > 253 || !/^[A-Za-z0-9.[\]:-]+$/.test(host)) {
    throw new MangosteenError("invalid_input", `无效监听地址: ${host}（可用 127.0.0.1、0.0.0.0、局域网 IP 或主机名）`);
  }
}

export async function assertPortAvailable(port: number, host: string): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const server = net.createServer();
  server.once("error", (error) => reject(new MangosteenError("execution_failed", `端口 ${host}:${port} 不可用；不会自动换端口: ${error.message}`)));
  server.listen({ host, port, exclusive: true }, () => server.close((error) => error ? reject(error) : resolve()));
  await promise;
}

function serviceArgs(s: ServiceInstallation): string[] {
  const subArgs = ["serve", "--hub", "--host", s.host ?? "127.0.0.1", "--port", String(s.port), "--root", s.workingDirectory];
  return s.cliPath === s.bunPath ? [s.bunPath, ...subArgs] : [s.bunPath, "run", s.cliPath, ...subArgs];
}
function systemdDefinition(s: ServiceInstallation, includeRestartPrevent: boolean): string {
  // Fixed keys come last so a tampered record can never override PATH/HOME.
  const environment = { ...(s.proxyEnv ?? {}), PATH: s.path, HOME: s.workingDirectory, MANGOSTEEN_HUB_DIR: s.hubDir };
  const restartPreventLine = includeRestartPrevent ? `\nRestartPreventExitStatus=${RUNTIME_CONFLICT_EXIT_CODE}` : "";
  return `# ${MARKER}\n[Unit]\nDescription=Mangosteen user Hub\n\n[Service]\nType=simple\nExecStart=${serviceArgs(s).map((arg) => unit(arg, true)).join(" ")}\nWorkingDirectory=${validateText(s.workingDirectory).replace(/%/g, "%%")}\n${Object.entries(environment).map(([key, value]) => `Environment=${unit(`${key}=${value}`)}`).join("\n")}\nRestart=on-failure\nRestartSec=5${restartPreventLine}\nTimeoutStopSec=15\nKillMode=control-group\n\n[Install]\nWantedBy=default.target\n`;
}
function definition(s: ServiceInstallation): string {
  // Fixed keys come last so a tampered record can never override PATH/HOME.
  if (s.manager === "launchd") {
    const environment = { ...(s.proxyEnv ?? {}), PATH: s.path, HOME: s.workingDirectory, MANGOSTEEN_HUB_DIR: s.hubDir };
    const log = path.join(s.hubDir, "service.log");
    return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<!-- ${MARKER} -->\n<plist version="1.0"><dict>\n<key>Label</key><string>${xml(s.id)}</string>\n<key>ProgramArguments</key><array>${serviceArgs(s).map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>\n<key>WorkingDirectory</key><string>${xml(s.workingDirectory)}</string>\n<key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join("")}</dict>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n<key>ThrottleInterval</key><integer>5</integer>\n<key>StandardOutPath</key><string>${xml(log)}</string>\n<key>StandardErrorPath</key><string>${xml(log)}</string>\n</dict></plist>\n`;
  }
  if (s.manager === "schtasks") {
    const [cmd, ...args] = serviceArgs(s);
    return buildWindowsTaskXml({
      marker: MARKER,
      description: `Mangosteen user Hub (${s.id})`,
      command: cmd!,
      arguments: args,
      workingDirectory: s.workingDirectory,
    });
  }
  return systemdDefinition(s, true);
}
function isOwnedDefinition(s: ServiceInstallation, diskContent: string): boolean {
  if (diskContent === definition(s)) return true;
  // Recognize pre-M0 owned systemd units (without RestartPreventExitStatus=78) so existing
  // installations can inspect status, uninstall, or upgrade cleanly via `mgs service install`.
  return s.manager === "systemd" && diskContent === systemdDefinition(s, false);
}
function execute(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<ServiceCommandResult> {
  const { promise, resolve, reject } = Promise.withResolvers<ServiceCommandResult>();
  const execEnv = command === "loginctl" ? { ...env, LC_ALL: "C" } : env;
  const timeout = command === "loginctl" ? 5_000 : 15_000;
  execFile(command, args, { env: execEnv, encoding: "utf8", timeout, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
    if (error && (typeof error.code !== "number" || error.killed)) {
      reject(new MangosteenError("execution_failed", `${command} ${args.join(" ")}: ${error.message}${stderr ? `\n${stderr.trim()}` : ""}`));
    } else resolve({ exitCode: error ? Number(error.code) : 0, stdout, stderr });
  });
  return promise;
}
function assertRegular(file: string): void {
  if (!fs.lstatSync(file).isFile()) fail(`拒绝访问非普通文件或符号链接: ${file}`);
}

/** The injectable boundary is native platform control; health probes remain real HTTP/PID checks. */
export function createUserServiceManager(options: UserServiceOptions = {}): UserServiceManager {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? (platform === "win32" ? (env.USERPROFILE ?? env.HOME ?? os.homedir()) : (env.HOME ?? os.homedir()));
  const hubDir = canonicalPath(options.hubDir ?? resolveHubDir());
  const configPath = path.join(hubDir, "service.json");
  const run = options.runCommand ?? ((command: string, args: string[]) => execute(command, args, env));
  const uid = options.uid ?? process.getuid?.();
  const domain = `gui/${uid}`;
  const isAbsForPlatform = (p: string) => (platform === "win32" ? path.win32.isAbsolute(p) : path.isAbsolute(p));
  const pathSepForPlatform = platform === "win32" ? ";" : path.delimiter;
  function manager(): Manager {
    if (platform === "darwin") return "launchd";
    if (platform === "linux") return "systemd";
    if (platform === "win32") return "schtasks";
    fail(`当前平台 (${platform}) 暂不支持用户级服务托管。`);
  }
  function identity(kind: Manager): { id: string; definitionPath: string } {
    const hash = createHash("sha256").update(hubDir).digest("hex").slice(0, 12);
    if (kind === "schtasks") {
      const id = `MangosteenHub-${hash}`;
      if (!isAbsForPlatform(home)) fail("USERPROFILE/HOME 必须是绝对路径");
      return { id, definitionPath: path.join(hubDir, `${id}.xml`) };
    }
    const id = kind === "launchd" ? `com.mangosteen.hub-${hash}` : `mangosteen-hub-${hash}.service`;
    if (!isAbsForPlatform(home)) fail("HOME 必须是绝对路径");
    const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
    if (kind === "systemd" && !isAbsForPlatform(configHome)) fail("XDG_CONFIG_HOME 必须是绝对路径");
    return { id, definitionPath: kind === "launchd" ? path.join(home, "Library", "LaunchAgents", `${id}.plist`) : path.join(configHome, "systemd", "user", id) };
  }
  function readServiceInstallation(): ServiceInstallation | null {
    if (!fs.existsSync(configPath)) {
      // existsSync follows symlinks; dangling links must not be treated as uninstalled.
      try { fs.lstatSync(configPath); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
      fail(`无效服务安装记录: ${configPath}`);
    }
    assertRegular(configPath);
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(configPath, "utf8")); } catch { fail(`服务安装记录损坏: ${configPath}`); }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`服务安装记录损坏: ${configPath}`);
    const s = raw as ServiceInstallation;
    if (s.schemaVersion !== 1 || s.manager !== manager()) fail(`服务安装记录版本或平台不匹配: ${configPath}`);
    for (const key of ["id", "definitionPath", "bunPath", "cliPath", "workingDirectory", "hubDir", "path"] as const) {
      if (typeof s[key] !== "string" || !s[key]) fail(`服务安装记录字段无效: ${key}`);
      validateText(s[key]);
    }
    validPort(s.port);
    if (s.host !== undefined) {
      if (typeof s.host !== "string") fail(`服务安装记录字段无效: host`);
      validHost(s.host);
    }
    if (s.proxyEnv !== undefined) {
      validateProxyEnvRecord(s.proxyEnv, "服务安装记录字段无效");
    }
    const expected = identity(s.manager);
    if (s.id !== expected.id || s.definitionPath !== expected.definitionPath || s.hubDir !== hubDir || s.workingDirectory !== home || !isAbsForPlatform(s.bunPath) || !isAbsForPlatform(s.cliPath) || s.path.split(pathSepForPlatform).some((part) => !isAbsForPlatform(part))) fail(`服务安装记录与当前用户/Hub 不匹配: ${configPath}`);
    if (!fs.existsSync(s.definitionPath)) fail(`服务定义缺失: ${s.definitionPath}；请恢复定义后卸载或重新安装`);
    assertRegular(s.definitionPath);
    if (!isOwnedDefinition(s, fs.readFileSync(s.definitionPath, "utf8"))) fail(`拒绝修改不属于当前 Mangosteen 安装的服务定义: ${s.definitionPath}`);
    return s;
  }
  async function command(kind: Manager, args: string[]): Promise<ServiceCommandResult> {
    const executable = kind === "launchd" ? "launchctl" : kind === "schtasks" ? "schtasks.exe" : "systemctl";
    const actualArgs = kind === "systemd" ? ["--user", ...args] : args;
    try { return await run(executable, actualArgs); } catch (error) { fail(`${executable} ${actualArgs.join(" ")}: ${error instanceof Error ? error.message : String(error)}\n${sessionHint()}`); }
  }
  function sessionHint(): string {
    if (platform === "win32") {
      return "需要当前 Windows 用户会话支持任务计划程序 (schtasks.exe)；安装程序不调用 UAC 或系统服务。也可直接运行 mgs serve --port 4319 前台启动。";
    }
    let wsl = Boolean(env.WSL_DISTRO_NAME);
    if (platform === "linux" && !wsl) {
      try { wsl = /microsoft|wsl/i.test(fs.readFileSync("/proc/sys/kernel/osrelease", "utf8")); } catch { /* Not WSL. */ }
    }
    return platform === "darwin" ? "需要当前用户的图形登录会话 (launchctl gui/<uid>)。" : wsl ? "WSL2 需要启用 systemd 并具有可用的 systemctl --user 会话；参见 https://learn.microsoft.com/en-us/windows/wsl/systemd 。安装程序不会修改 /etc/wsl.conf 或调用 sudo。" : "需要可用的 systemd --user 会话总线；安装程序不会调用 sudo。可主动使用 mgs serve --port 4318 前台运行。";
  }
  async function checked(kind: Manager, args: string[]): Promise<ServiceCommandResult> {
    const result = await command(kind, args);
    const label = kind === "launchd" ? "launchctl" : kind === "schtasks" ? "schtasks.exe" : "systemctl --user";
    if (result.exitCode !== 0) fail(`${label} ${args.join(" ")} 失败 (${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}\n${sessionHint()}`);
    return result;
  }
  async function ensureManager(kind: Manager): Promise<void> {
    if (kind === "launchd" && uid === undefined) fail("无法确定当前用户 UID");
    if (kind === "schtasks") {
      await checked(kind, ["/Query", "/TN", "\\"]);
      return;
    }
    await checked(kind, kind === "launchd" ? ["print", domain] : ["show-environment"]);
  }
  async function nativeState(s: ServiceInstallation): Promise<{ loaded: boolean; active: boolean; pid: number }> {
    if (s.manager === "schtasks") {
      const result = await command(s.manager, ["/Query", "/TN", s.id, "/FO", "LIST", "/V"]);
      if (result.exitCode !== 0) {
        if (/cannot find|cannot be found|not exist|找不到/i.test(`${result.stderr}\n${result.stdout}`)) {
          return { loaded: false, active: false, pid: 0 };
        }
        fail(`schtasks.exe /Query 失败: ${result.stderr || result.stdout}\n${sessionHint()}`);
      }
      const runningByTask = /Status:\s*(?:Running|正在运行)/i.test(result.stdout);
      const info = daemonInfo();
      const pid = info && isProcessAlive(info.pid) ? info.pid : 0;
      return { loaded: true, active: runningByTask || pid > 0, pid };
    }
    const result = await command(s.manager, s.manager === "launchd" ? ["print", `${domain}/${s.id}`] : ["show", s.id, "--property=LoadState,ActiveState,MainPID"]);
    if (s.manager === "launchd") {
      if (result.exitCode !== 0) {
        if (/could not find service|service not found|no such process/i.test(result.stderr)) return { loaded: false, active: false, pid: 0 };
        fail(`launchctl print 失败: ${result.stderr || result.stdout}\n${sessionHint()}`);
      }
      return { loaded: true, active: /\bstate = running\b/.test(result.stdout), pid: Number(result.stdout.match(/^\s*pid = (\d+)/m)?.[1] ?? 0) };
    }
    const props = Object.fromEntries(result.stdout.trim().split("\n").map((line) => { const index = line.indexOf("="); return [line.slice(0, index), line.slice(index + 1)]; }));
    if (props.LoadState === "not-found") return { loaded: false, active: false, pid: 0 };
    if (result.exitCode !== 0 || props.LoadState !== "loaded" || !props.ActiveState || !/^\d+$/.test(props.MainPID ?? "")) fail(`systemctl --user show 失败: ${result.stderr || result.stdout}\n${sessionHint()}`);
    return { loaded: true, active: ["active", "activating", "reloading", "deactivating"].includes(props.ActiveState), pid: Number(props.MainPID) };
  }
  function daemonInfo(): DaemonInfo | null {
    // Production uses the registry reader; isolated controllers read their own namespace.
    if (!options.hubDir) return readDaemonInfo();
    try { return JSON.parse(fs.readFileSync(path.join(hubDir, "daemon.json"), "utf8")) as DaemonInfo; } catch { return null; }
  }
  function lingerProbeOptions() {
    return {
      env,
      uid,
      username: options.username,
      runCommand: run,
    };
  }
  function withLinger(base: ServiceStatus, lingerRes: LingerResult): ServiceStatus {
    return {
      ...base,
      linger: lingerRes.linger,
      ...(lingerRes.lingerWarning ? { lingerWarning: lingerRes.lingerWarning } : {}),
    };
  }
  async function status(s: ServiceInstallation, opts: { includeLinger?: boolean } = {}): Promise<ServiceStatus> {
    const state = await nativeState(s);
    const info = daemonInfo();
    const host = s.host ?? "127.0.0.1";
    const url = hubBindUrl(host, s.port);
    const lanUrl = lanUrlFor(host, s.port);
    const healthy = Boolean(state.active && state.pid > 0 && info && info.pid === state.pid && info.port === s.port && info.url === url && await isDaemonHealthy(info, hubDir));
    const base: ServiceStatus = { installed: true, manager: s.manager, id: s.id, active: state.active, healthy, url: healthy ? url : null, ...(lanUrl ? { lanUrl } : {}), definitionPath: s.definitionPath };
    if (opts.includeLinger !== false && s.manager === "systemd") {
      return withLinger(base, await probeUserLinger(lingerProbeOptions()));
    }
    return base;
  }
  async function waitHealthy(s: ServiceInstallation, opts: { includeLinger?: boolean } = {}): Promise<ServiceStatus> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const current = await status(s, { includeLinger: false });
      if (current.healthy) {
        if (opts.includeLinger !== false && s.manager === "systemd") {
          return withLinger(current, await probeUserLinger(lingerProbeOptions()));
        }
        return current;
      }
      await delay(150);
    }
    fail(`用户服务未在 30 秒内通过健康检查（端口 ${s.port}，不会自动换端口）。检查 ${s.manager === "launchd" ? path.join(hubDir, "service.log") : s.manager === "schtasks" ? path.join(hubDir, "hub.log") : `journalctl --user -u ${s.id}`}；安装记录已保留，可运行 mgs service status/uninstall。`);
  }
  async function start(s: ServiceInstallation, restart = false, opts: { includeLinger?: boolean } = {}): Promise<ServiceStatus> {
    // A stale source/Bun location must not trigger executable discovery or detached fallback.
    for (const file of [s.bunPath, s.cliPath]) {
      try { fs.accessSync(file, fs.constants.R_OK); } catch { fail(`服务路径不可读: ${file}；请从固定源码目录重新运行部署安装`); }
    }
    if (s.manager === "systemd") await checked(s.manager, [restart ? "restart" : "start", s.id]);
    else if (s.manager === "schtasks") {
      if (restart) await stop(s, false);
      const state = await nativeState(s);
      if (!state.loaded) {
        await checked(s.manager, ["/Create", "/TN", s.id, "/XML", s.definitionPath, "/F"]);
      }
      await checked(s.manager, ["/Run", "/TN", s.id]);
    } else {
      const state = await nativeState(s);
      if (state.loaded) await checked(s.manager, ["kickstart", ...(restart ? ["-k"] : []), `${domain}/${s.id}`]);
      else await checked(s.manager, ["bootstrap", domain, s.definitionPath]);
    }
    return waitHealthy(s, opts);
  }
  async function stop(s: ServiceInstallation, uninstall = false): Promise<void> {
    const state = await nativeState(s);
    if (s.manager === "systemd") await checked(s.manager, uninstall ? ["disable", "--now", s.id] : ["stop", s.id]);
    else if (s.manager === "schtasks") {
      if (state.loaded) {
        await command(s.manager, ["/End", "/TN", s.id]);
        if (uninstall) {
          await checked(s.manager, ["/Delete", "/TN", s.id, "/F"]);
        }
      }
      const info = daemonInfo();
      if (info && isProcessAlive(info.pid)) {
        try {
          process.kill(info.pid, "SIGTERM");
        } catch {
          // Already exited.
        }
      }
    } else if (state.loaded) await checked(s.manager, ["bootout", domain, s.definitionPath]);
    const deadline = Date.now() + 30_000;
    while ((await nativeState(s)).active) {
      if (Date.now() >= deadline) fail(`服务未停止，保留安装定义和记录: ${s.id}`);
      await delay(100);
    }
  }
  async function installUserService(installOptions: { port?: number; host?: string; noLinger?: boolean; clearProxy?: boolean } = {}): Promise<ServiceStatus> {
    const kind = manager();
    const finalizeInstall = async (base: ServiceStatus, generatedPassword?: string): Promise<ServiceStatus> => {
      const enriched =
        kind === "systemd"
          ? withLinger(base, await ensureUserLinger({ ...lingerProbeOptions(), noLinger: installOptions.noLinger }))
          : base;
      return generatedPassword ? { ...enriched, generatedPassword } : enriched;
    };
    const existing = readServiceInstallation();
    const port = installOptions.port ?? existing?.port ?? defaultHubPort(platform);
    validPort(port);
    const rawHost = installOptions.host !== undefined ? installOptions.host.trim() : existing?.host;
    if (rawHost !== undefined) validHost(rawHost);
    const host = rawHost && rawHost !== "127.0.0.1" ? rawHost : undefined;
    const bindHost = host ?? "127.0.0.1";
    const id = identity(kind);
    validateText(home);
    try {
      if (!fs.statSync(home).isDirectory()) fail("HOME 不是目录");
      fs.accessSync(home, platform === "win32" ? fs.constants.R_OK | fs.constants.W_OK : fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    } catch { fail(`用户 HOME 不可访问: ${home}`); }
    let bunPath: string;
    const binaryMode = !options.cliPath && isCompiledBinary();
    let cliPath: string;
    try {
      bunPath = fs.realpathSync(options.execPath ?? process.execPath);
      fs.accessSync(bunPath, platform === "win32" ? fs.constants.R_OK : fs.constants.R_OK | fs.constants.X_OK);
      if (binaryMode) {
        cliPath = bunPath;
      } else {
        cliPath = path.resolve(options.cliPath ?? path.join(import.meta.dir, "index.ts"));
        fs.accessSync(cliPath, fs.constants.R_OK);
        fs.accessSync(path.resolve(path.dirname(cliPath), "../../package.json"), fs.constants.R_OK);
        fs.accessSync(path.resolve(path.dirname(cliPath), "../server/index.ts"), fs.constants.R_OK);
      }
    } catch { fail("Bun 或 Mangosteen 源码不完整/不可读；请保留固定源码目录及其依赖后重装"); }
    const git = await run("git", ["--version"]);
    if (git.exitCode !== 0) fail(`Git 不可用: ${git.stderr || git.stdout}`);
    await ensureManager(kind);
    const rawPath = env.PATH ?? env.Path ?? "";
    const searchPath = [...new Set([...rawPath.split(pathSepForPlatform).filter((part) => part && isAbsForPlatform(part)), path.dirname(bunPath)])].join(pathSepForPlatform);
    const proxyEnv = resolveServiceProxyEnv(env, existing?.proxyEnv, installOptions.clearProxy);
    const next: ServiceInstallation = { schemaVersion: 1, manager: kind, ...id, bunPath, cliPath, workingDirectory: home, hubDir, port, ...(host ? { host } : {}), path: validateText(searchPath), ...(proxyEnv ? { proxyEnv } : {}) };
    // Render before stopping anything so invalid manager syntax cannot interrupt a working Hub.
    const contents = definition(next);
    if (!existing) {
      try { fs.lstatSync(id.definitionPath); fail(`拒绝覆盖未知服务定义: ${id.definitionPath}`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const info = daemonInfo();
      if (info && await isDaemonHealthy(info, hubDir)) fail("发现未托管的健康 Hub；请先运行 mgs stop，避免中断正在运行的任务，再安装用户服务。");
      await assertPortAvailable(port, bindHost);
    } else if (JSON.stringify(existing) === JSON.stringify(next) && fs.readFileSync(existing.definitionPath, "utf8") === contents) {
      const current = await status(existing, { includeLinger: false });
      if (current.healthy) return finalizeInstall(current);
      const info = daemonInfo();
      if (info && await isDaemonHealthy(info, hubDir)) fail("发现未托管的健康 Hub；请先运行 mgs stop，避免中断正在运行的任务，再安装用户服务。");
      await assertPortAvailable(port, bindHost);
      let generatedPassword: string | undefined;
      if (!isLoopbackBind(bindHost)) {
        generatedPassword = ensureAuthCredentials(hubDir).password ?? undefined;
      }
      if (kind === "systemd") {
        await checked(kind, ["daemon-reload"]);
        await checked(kind, ["enable", "--now", existing.id]);
        const healthyStatus = await waitHealthy(existing, { includeLinger: false });
        return finalizeInstall(healthyStatus, generatedPassword);
      }
      const healthyStatus = await start(existing, false, { includeLinger: false });
      return finalizeInstall(healthyStatus, generatedPassword);
    } else {
      const prevState = await nativeState(existing);
      if (existing.port !== port || !prevState.active) {
        await assertPortAvailable(port, bindHost);
      }
      process.stderr.write("Mangosteen 服务配置变更，正在停止并重新安装；运行中的任务将被中断。\n");
      await stop(existing);
      if (existing.port === port && prevState.active) {
        await assertPortAvailable(port, bindHost);
      }
    }
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    let generatedPassword: string | undefined;
    if (!isLoopbackBind(bindHost)) {
      generatedPassword = ensureAuthCredentials(hubDir).password ?? undefined;
    }
    // Proxy URLs may embed credentials. systemd --user and launchd gui load the file as the same
    // user, so a private mode does not affect service startup.
    atomicWriteFile(next.definitionPath, contents, next.proxyEnv ? 0o600 : undefined);
    atomicWriteJson(configPath, next);
    chmodBestEffort(configPath, 0o600, platform);
    if (kind === "schtasks") {
      await checked(kind, ["/Create", "/TN", next.id, "/XML", next.definitionPath, "/F"]);
    }
    if (kind === "systemd") {
      await checked(kind, ["daemon-reload"]);
      await checked(kind, ["enable", "--now", next.id]);
      const healthyStatus = await waitHealthy(next, { includeLinger: false });
      return finalizeInstall(healthyStatus, generatedPassword);
    }
    const healthyStatus = await start(next, false, { includeLinger: false });
    return finalizeInstall(healthyStatus, generatedPassword);
  }
  async function controlUserService(action: Action): Promise<ServiceStatus> {
    const s = readServiceInstallation();
    if (!s) {
      if (action === "status" || action === "uninstall") return { ...NOT_INSTALLED };
      fail("尚未安装用户服务；运行 mgs service install");
    }
    await ensureManager(s.manager);
    if (action === "status") return status(s);
    if (action === "start" || action === "restart") {
      if (action === "start") {
        const current = await status(s, { includeLinger: false });
        if (current.healthy) {
          return s.manager === "systemd" ? withLinger(current, await probeUserLinger(lingerProbeOptions())) : current;
        }
      }
      return start(s, action === "restart");
    }
    await stop(s, action === "uninstall");
    if (action === "stop") return status(s);
    // Revalidate ownership after external commands, before removing either file.
    readServiceInstallation();
    fs.unlinkSync(s.definitionPath);
    if (s.manager === "systemd") {
      try {
        await checked(s.manager, ["daemon-reload"]);
      } catch (error) {
        // Keep an owned, stopped installation diagnosable and uninstallable on retry.
        // Exclusive creation never overwrites a file another actor created meanwhile.
        try { fs.writeFileSync(s.definitionPath, definition(s), { flag: "wx", mode: s.proxyEnv ? 0o600 : 0o644 }); }
        catch (restoreError) { fail(`${error instanceof Error ? error.message : String(error)}\n恢复已停用的服务定义失败: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`); }
        throw error;
      }
    }
    fs.unlinkSync(configPath);
    return { ...NOT_INSTALLED };
  }
  return { readServiceInstallation, installUserService, controlUserService };
}
export function readServiceInstallation(): ServiceInstallation | null { return createUserServiceManager().readServiceInstallation(); }
export function installUserService(options: { port?: number; host?: string; noLinger?: boolean } = {}): Promise<ServiceStatus> { return createUserServiceManager().installUserService(options); }
export function controlUserService(action: Action): Promise<ServiceStatus> { return createUserServiceManager().controlUserService(action); }

export const DEFAULT_SERVICE_HOLD_INTERVAL_MS = 30_000;
export const MIN_SERVICE_HOLD_INTERVAL_MS = 50;
export const MAX_SERVICE_HOLD_INTERVAL_MS = 3_600_000;

export interface ServiceHoldProbeResult {
  state: "healthy" | "unavailable";
  url: string | null;
  runtimeId: string | null;
  error?: string;
}

export interface ServiceHoldOptions {
  intervalMs?: number;
  asJson?: boolean;
  hubDir?: string;
  readServiceInstallation?: () => ServiceInstallation | null;
  probe?: (signal: AbortSignal) => Promise<ServiceHoldProbeResult>;
  write?: (line: string) => void;
  signal?: AbortSignal;
}

function readDaemonInfoForHold(hubDir: string): DaemonInfo | null {
  try {
    if (path.resolve(hubDir) === path.resolve(resolveHubDir())) {
      return readDaemonInfo();
    }
    const raw = fs.readFileSync(path.join(hubDir, "daemon.json"), "utf8");
    return JSON.parse(raw) as DaemonInfo;
  } catch {
    return null;
  }
}

function safeReadRuntimeId(hubDir: string): string | null {
  try {
    return readRuntimeId(hubDir);
  } catch {
    return null;
  }
}

async function probeLocalHubForHold(
  hubDir: string,
  readInstallation: (() => ServiceInstallation | null) | undefined,
  stopSignal: AbortSignal,
): Promise<ServiceHoldProbeResult> {
  const candidates: Array<{ host: string; port: number; expectedPid?: number; url: string }> = [];
  const seen = new Set<string>();
  const addCandidate = (host: string, port: number, expectedPid?: number) => {
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return;
    const key = `${host}:${port}:${expectedPid ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ host, port, expectedPid, url: hubBindUrl(host, port) });
  };

  const daemon = readDaemonInfoForHold(hubDir);
  if (daemon && isProcessAlive(daemon.pid)) {
    let host = daemon.hostname;
    if (!host) {
      try {
        host = new URL(daemon.url).hostname;
      } catch {
        host = "127.0.0.1";
      }
    }
    addCandidate(host, daemon.port, daemon.pid);
  }

  let installation: ServiceInstallation | null = null;
  try {
    installation = (readInstallation ?? readServiceInstallation)();
  } catch {
    installation = null;
  }
  if (installation) {
    addCandidate(installation.host ?? "127.0.0.1", installation.port);
  }

  const lock = readRuntimeLockRecord(hubDir);
  if (lock?.port && isProcessAlive(lock.pid)) {
    addCandidate("127.0.0.1", lock.port, lock.pid);
  }

  if (candidates.length === 0) {
    return {
      state: "unavailable",
      url: null,
      runtimeId: null,
      error: "本机服务未运行",
    };
  }

  let lastError = "本机服务不可达";
  for (const target of candidates) {
    if (stopSignal.aborted) break;
    const probeSignal = AbortSignal.any([stopSignal, AbortSignal.timeout(1_500)]);
    try {
      const body = (await getLocalHubJson(target.host, target.port, "/api/health", hubDir, probeSignal)) as {
        ok?: boolean;
        serverPid?: number;
        runtimeId?: unknown;
      };
      const pidMatches =
        target.expectedPid === undefined || body.serverPid === undefined || body.serverPid === target.expectedPid;
      if (body.ok === true && pidMatches) {
        const runtimeId =
          typeof body.runtimeId === "string" && body.runtimeId.trim()
            ? body.runtimeId
            : safeReadRuntimeId(hubDir);
        return {
          state: "healthy",
          url: target.url,
          runtimeId,
        };
      }
      lastError = "健康检查未通过";
    } catch (error) {
      if (stopSignal.aborted) break;
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    state: "unavailable",
    url: candidates[0]?.url ?? null,
    runtimeId: null,
    error: lastError,
  };
}

/**
 * Blocking keepalive client used by Windows logon tasks (`wsl.exe -d <distro> --exec <abs-mgs> service hold`).
 * Periodically probes local Hub health without acquiring `runtime.lock`, stays alive when the local service
 * is temporarily unavailable or restarting, and exits cleanly with code 0 only on SIGINT/SIGTERM.
 */
export async function runServiceHold(options: ServiceHoldOptions = {}): Promise<number> {
  const intervalMs = options.intervalMs ?? DEFAULT_SERVICE_HOLD_INTERVAL_MS;
  const asJson = options.asJson === true;
  const write = options.write ?? ((line: string) => { process.stdout.write(line); });
  const hubDir = options.hubDir ?? resolveHubDir();
  const probeFn =
    options.probe ?? ((signal: AbortSignal) => probeLocalHubForHold(hubDir, options.readServiceInstallation, signal));

  const controller = new AbortController();
  let stopSignalName: string | null = null;
  const triggerStop = (sigName: string) => {
    if (controller.signal.aborted) return;
    stopSignalName = sigName;
    controller.abort();
  };

  const onSigInt = () => triggerStop("SIGINT");
  const onSigTerm = () => triggerStop("SIGTERM");
  const onExternalAbort = () => triggerStop("ABORT");

  if (options.signal?.aborted) {
    triggerStop("ABORT");
  } else {
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  }
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  let lastFingerprint: string | null = null;
  try {
    while (!controller.signal.aborted) {
      let result: ServiceHoldProbeResult;
      try {
        result = await probeFn(controller.signal);
      } catch (error) {
        if (controller.signal.aborted) break;
        result = {
          state: "unavailable",
          url: null,
          runtimeId: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      if (controller.signal.aborted) break;

      const fingerprint = `${result.state}|${result.url ?? ""}|${result.runtimeId ?? ""}|${result.error ?? ""}`;
      if (fingerprint !== lastFingerprint) {
        lastFingerprint = fingerprint;
        const at = new Date().toISOString();
        if (asJson) {
          write(`${JSON.stringify({ event: "status", ...result, at })}\n`);
        } else if (result.state === "healthy") {
          const idPart = result.runtimeId ? ` (runtimeId=${result.runtimeId})` : "";
          write(`[${at}] [mgs service hold] healthy — ${result.url ?? "local"}${idPart}\n`);
        } else {
          const reason = result.error ? ` — ${result.error}` : "";
          write(`[${at}] [mgs service hold] unavailable${reason}\n`);
        }
      }

      try {
        await delay(intervalMs, undefined, { signal: controller.signal });
      } catch {
        break;
      }
    }

    const at = new Date().toISOString();
    if (asJson) {
      write(`${JSON.stringify({ event: "stopped", signal: stopSignalName ?? "SIGTERM", at })}\n`);
    } else {
      write(`[${at}] [mgs service hold] stopped (${stopSignalName ?? "SIGTERM"})\n`);
    }
    return 0;
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}
