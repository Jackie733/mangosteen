import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

function execFileAsync(
  command: string,
  args: string[],
  opts: { cwd: string; timeout: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd: opts.cwd, encoding: "utf8", timeout: opts.timeout, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message || "").trim();
          reject(new Error(detail || err.message));
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}
import { createNodeServiceManager } from "../cli/node_service.ts";
import { createUserServiceManager } from "../cli/service.ts";
import { MangosteenError } from "../core/errors.ts";
import { defaultHubPort } from "../core/shell.ts";
import {
  buildSelfSpawnArgs,
  DEFAULT_GITHUB_REPO,
  getRuntimeBuildMetadata,
  resolveReleaseTargetName,
  type InstallMode,
} from "../core/runtime_binary.ts";
import { readDaemonInfo, resolveHubDir } from "./registry.ts";

const DEFAULT_HUB_HOST = "127.0.0.1";
const DEFAULT_HUB_PORT = defaultHubPort();

export interface ReleaseManifestBinary {
  file: string;
  sha256: string;
  size: number;
  url?: string;
}

export interface ReleaseManifest {
  schemaVersion: number;
  version: string;
  commit?: string;
  buildTime?: string;
  protocolVersion?: number;
  binaries: Record<string, ReleaseManifestBinary>;
}

export interface HubVersionInfo {
  version: string;
  commit: string;
  buildTime: string;
  installMode: InstallMode;
  protocolVersion: number;
  platform: NodeJS.Platform;
  arch: string;
  targetBinary: string | null;
  serviceManaged: boolean;
}

export interface HubUpdateCheckResult {
  currentVersion: string;
  currentCommit: string;
  installMode: InstallMode;
  latestVersion: string | null;
  latestCommit: string | null;
  updateAvailable: boolean;
  downloadUrl: string | null;
  sha256: string | null;
  checkedAt: number;
  error?: string;
}

export type UpdateFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
}

interface GitHubReleaseRecord {
  draft?: boolean;
  prerelease?: boolean;
  tag_name?: string;
  assets?: GitHubReleaseAsset[];
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .replace(/^(?:hub-)?v/i, "")
      .split("-")[0]!
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

export function getHubVersionInfo(hubDir?: string, role: "hub" | "node" = "hub"): HubVersionInfo {
  const meta = getRuntimeBuildMetadata();
  let serviceManaged = false;
  try {
    if (role === "node") {
      const nodeSvc = createNodeServiceManager({ hubDir });
      serviceManaged = nodeSvc.readInstallation() !== null;
    } else {
      const svc = createUserServiceManager({ hubDir });
      serviceManaged = svc.readServiceInstallation() !== null;
    }
  } catch {
    serviceManaged = false;
  }
  return {
    ...meta,
    platform: process.platform,
    arch: process.arch,
    targetBinary: resolveReleaseTargetName(),
    serviceManaged,
  };
}

export function resolveExplicitManifestUrl(opts?: { manifestUrl?: string }): string | null {
  if (opts?.manifestUrl?.trim()) return opts.manifestUrl.trim();
  const envUrl = process.env.MANGOSTEEN_UPDATE_MANIFEST_URL?.trim();
  return envUrl || null;
}

/**
 * Selects the newest non-draft Hub release from GitHub Releases API output,
 * ignoring `desktop-v*` releases so Desktop updates never mask Hub releases.
 */
export function selectLatestHubRelease(releases: readonly GitHubReleaseRecord[]): {
  tagName: string;
  manifestUrl: string;
} | null {
  for (const rel of releases) {
    if (rel.draft) continue;
    const tag = rel.tag_name?.trim() ?? "";
    if (!tag || tag.startsWith("desktop-v")) continue;
    const manifestAsset = rel.assets?.find(
      (a) => a.name === "manifest.json" && typeof a.browser_download_url === "string" && a.browser_download_url.length > 0,
    );
    if (manifestAsset?.browser_download_url) {
      return { tagName: tag, manifestUrl: manifestAsset.browser_download_url };
    }
  }
  return null;
}

async function fetchWithTimeout(
  fetchFn: UpdateFetchFn,
  url: string,
  headers: Record<string, string>,
  timeoutMs = 10_000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function checkHubUpdate(opts?: {
  manifestUrl?: string;
  repo?: string;
  fetchFn?: UpdateFetchFn;
}): Promise<HubUpdateCheckResult> {
  const meta = getRuntimeBuildMetadata();
  const checkedAt = Date.now();
  const fetchFn = opts?.fetchFn ?? fetch;
  const repo = opts?.repo?.trim() || process.env.MANGOSTEEN_REPO?.trim() || DEFAULT_GITHUB_REPO;

  try {
    let manifestUrl = resolveExplicitManifestUrl(opts);
    let resolvedTag: string | null = null;

    if (!manifestUrl) {
      const apiUrl = `https://api.github.com/repos/${repo}/releases?per_page=20`;
      const relResp = await fetchWithTimeout(fetchFn, apiUrl, {
        Accept: "application/vnd.github+json",
        "User-Agent": `MangosteenHub/${meta.version}`,
      });
      if (!relResp.ok) {
        return {
          currentVersion: meta.version,
          currentCommit: meta.commit,
          installMode: meta.installMode,
          latestVersion: null,
          latestCommit: null,
          updateAvailable: false,
          downloadUrl: null,
          sha256: null,
          checkedAt,
          error: `查询 Hub 发布列表失败 (HTTP ${relResp.status})`,
        };
      }
      const releases = (await relResp.json()) as GitHubReleaseRecord[];
      const hubRelease = Array.isArray(releases) ? selectLatestHubRelease(releases) : null;
      if (!hubRelease) {
        return {
          currentVersion: meta.version,
          currentCommit: meta.commit,
          installMode: meta.installMode,
          latestVersion: null,
          latestCommit: null,
          updateAvailable: false,
          downloadUrl: null,
          sha256: null,
          checkedAt,
          error: "暂未找到已发布的 Hub 独立版本",
        };
      }
      manifestUrl = hubRelease.manifestUrl;
      resolvedTag = hubRelease.tagName;
    }

    const resp = await fetchWithTimeout(fetchFn, manifestUrl, { Accept: "application/json" });
    if (!resp.ok) {
      return {
        currentVersion: meta.version,
        currentCommit: meta.commit,
        installMode: meta.installMode,
        latestVersion: null,
        latestCommit: null,
        updateAvailable: false,
        downloadUrl: null,
        sha256: null,
        checkedAt,
        error: `拉取版本清单失败 (HTTP ${resp.status})`,
      };
    }

    const manifest = (await resp.json()) as ReleaseManifest;
    const latestVersion = typeof manifest.version === "string" ? manifest.version.trim() : null;
    const latestCommit = typeof manifest.commit === "string" ? manifest.commit.trim() : null;
    const targetName = resolveReleaseTargetName();
    const targetKey = targetName ? targetName.replace(/^mgs-/, "") : null;
    const binEntry = targetKey && manifest.binaries ? manifest.binaries[targetKey] : undefined;

    const downloadUrl =
      binEntry?.url ??
      (binEntry?.file && resolvedTag
        ? `https://github.com/${repo}/releases/download/${resolvedTag}/${binEntry.file}`
        : null);

    let updateAvailable = false;
    if (latestVersion && compareSemver(latestVersion, meta.version) > 0) {
      updateAvailable = true;
    } else if (
      latestVersion &&
      compareSemver(latestVersion, meta.version) === 0 &&
      latestCommit &&
      meta.commit &&
      !latestCommit.startsWith(meta.commit) &&
      !meta.commit.startsWith(latestCommit)
    ) {
      updateAvailable = true;
    }

    return {
      currentVersion: meta.version,
      currentCommit: meta.commit,
      installMode: meta.installMode,
      latestVersion,
      latestCommit,
      updateAvailable,
      downloadUrl,
      sha256: binEntry?.sha256 ?? null,
      checkedAt,
    };
  } catch (err) {
    return {
      currentVersion: meta.version,
      currentCommit: meta.commit,
      installMode: meta.installMode,
      latestVersion: null,
      latestCommit: null,
      updateAvailable: false,
      downloadUrl: null,
      sha256: null,
      checkedAt,
      error: err instanceof Error ? err.message : "检查更新失败",
    };
  }
}

export function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

export function quotePowerShellSingle(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Builds a POSIX shell handoff that waits for the exiting Hub/Node process to release
 * its port before exec'ing the replacement process with preserved bind host/port.
 */
export function buildUnmanagedRestartShellCommand(opts: {
  oldPid: number;
  cmd: string;
  args: string[];
  logFile?: string;
}): string {
  const execLine = [opts.cmd, ...opts.args].map(shellQuotePosix).join(" ");
  const redirect = opts.logFile ? `>> ${shellQuotePosix(opts.logFile)} 2>&1` : ">/dev/null 2>&1";
  return [
    `i=0; while [ "$i" -lt 100 ] && kill -0 ${Math.trunc(opts.oldPid)} 2>/dev/null; do sleep 0.1; i=$((i+1)); done`,
    `unset MANGOSTEEN_HUB_PID INVOCATION_ID XPC_SERVICE_NAME`,
    `exec ${execLine} </dev/null ${redirect}`,
  ].join("; ");
}

/**
 * Builds a Windows PowerShell handoff that waits for the exiting process PID to finish
 * before launching the replacement binary hidden in the background.
 */
export function buildUnmanagedRestartPowerShellCommand(opts: {
  oldPid: number;
  cmd: string;
  args: string[];
  logFile?: string;
}): string {
  const argList = opts.args.map(quotePowerShellSingle).join(", ");
  const redirect = opts.logFile
    ? `-RedirectStandardOutput ${quotePowerShellSingle(opts.logFile)} -RedirectStandardError ${quotePowerShellSingle(opts.logFile)}`
    : "";
  return [
    `for ($i = 0; $i -lt 100; $i++) { if (-not (Get-Process -Id ${Math.trunc(opts.oldPid)} -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 100 }`,
    `Remove-Item Env:MANGOSTEEN_HUB_PID -ErrorAction SilentlyContinue`,
    `Start-Process -FilePath ${quotePowerShellSingle(opts.cmd)} -ArgumentList @(${argList}) -WindowStyle Hidden ${redirect}`.trim(),
  ].join("; ");
}

/**
 * Atomically replaces an executable on disk. On Windows, renames the running `.exe` aside to
 * `<execPath>.old` before moving the staged binary into place because Windows forbids overwriting
 * an actively executing image directly.
 */
export function replaceBinaryAtomic(
  execPath: string,
  bytes: Buffer,
  options: { platform?: NodeJS.Platform; pid?: number } = {},
): { backupPath: string | null } {
  const platform = options.platform ?? process.platform;
  const pid = options.pid ?? process.pid;
  const tmpPath = `${execPath}.upgrade.${pid}`;
  fs.writeFileSync(tmpPath, bytes, { mode: 0o755 });
  if (platform !== "win32") {
    fs.chmodSync(tmpPath, 0o755);
    fs.renameSync(tmpPath, execPath);
    return { backupPath: null };
  }
  const backupPath = `${execPath}.old`;
  try {
    if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true });
  } catch {
    // Best-effort removal of previous backup.
  }
  fs.renameSync(execPath, backupPath);
  try {
    fs.renameSync(tmpPath, execPath);
  } catch (err) {
    // Roll back so the installation never ends up missing its executable.
    try {
      if (!fs.existsSync(execPath) && fs.existsSync(backupPath)) {
        fs.renameSync(backupPath, execPath);
      }
    } catch {
      // Ignore rollback failure.
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
  return { backupPath };
}

/** Best-effort removal of a stale `<execPath>.old` left behind by a Windows rename-aside self-update. */
export function cleanupStaleUpgradeBackup(execPath: string = process.execPath): void {
  try {
    const resolved = fs.realpathSync(execPath);
    const oldPath = `${resolved}.old`;
    if (fs.existsSync(oldPath)) {
      fs.rmSync(oldPath, { force: true });
    }
  } catch {
    // Ignore when backup is still held or absent.
  }
}

export function buildServiceRestartSubArgs(role: "hub" | "node"): string[] {
  return role === "node" ? ["node", "restart"] : ["service", "restart"];
}

export function scheduleHubRestart(opts?: {
  hubDir?: string;
  delayMs?: number;
  role?: "hub" | "node";
  hostname?: string;
  port?: number;
  root?: string;
  onShutdown?: () => void;
  spawnFn?: typeof spawn;
}): {
  scheduled: boolean;
  strategy: "service" | "daemon";
  previousPid: number;
} {
  const delayMs = opts?.delayMs ?? 350;
  const role = opts?.role ?? "hub";
  const spawnImpl = opts?.spawnFn ?? spawn;
  const previousPid = process.pid;
  let strategy: "service" | "daemon" = "daemon";
  try {
    if (role === "node") {
      const nodeSvc = createNodeServiceManager({ hubDir: opts?.hubDir });
      if (nodeSvc.readInstallation() !== null) strategy = "service";
    } else {
      const svc = createUserServiceManager({ hubDir: opts?.hubDir });
      if (svc.readServiceInstallation() !== null) strategy = "service";
    }
  } catch {
    strategy = "daemon";
  }

  if (strategy === "service") {
    const subArgs = buildServiceRestartSubArgs(role);
    const { cmd, args } = buildSelfSpawnArgs(subArgs);
    setTimeout(() => {
      try {
        const childEnv: NodeJS.ProcessEnv = {
          ...process.env,
          ...(opts?.hubDir ? { MANGOSTEEN_HUB_DIR: opts.hubDir } : {}),
        };
        const child = spawnImpl(cmd, args, {
          detached: true,
          windowsHide: true,
          stdio: "ignore",
          env: childEnv,
        });
        child.unref?.();
      } catch {
        // Best-effort service restart trigger.
      }
    }, delayMs);
    return { scheduled: true, strategy, previousPid };
  }

  // Unmanaged daemon handoff: spawn an external waiter that relaunches with the exact
  // current host/port once this process exits cleanly, avoiding stopDaemon()'s parent guard.
  const hubDir = opts?.hubDir ?? resolveHubDir();
  const daemon = role === "hub" ? readDaemonInfo() : null;
  const bindHost = opts?.hostname ?? daemon?.hostname ?? DEFAULT_HUB_HOST;
  const bindPort = opts?.port ?? daemon?.port ?? DEFAULT_HUB_PORT;
  const subArgs =
    role === "node"
      ? ["node", "run"]
      : [
          "serve",
          "--hub",
          "--host",
          bindHost,
          "--port",
          String(bindPort),
          ...(opts?.root ? ["--root", opts.root] : []),
        ];
  const { cmd, args } = buildSelfSpawnArgs(subArgs);
  const logFile = path.join(hubDir, role === "node" ? "node.log" : "daemon.log");
  const isWin = process.platform === "win32";
  const handoffCmd = isWin
    ? buildUnmanagedRestartPowerShellCommand({ oldPid: previousPid, cmd, args, logFile })
    : buildUnmanagedRestartShellCommand({ oldPid: previousPid, cmd, args, logFile });

  setTimeout(() => {
    try {
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...(opts?.hubDir ? { MANGOSTEEN_HUB_DIR: opts.hubDir } : {}),
      };
      delete childEnv.MANGOSTEEN_HUB_PID;
      delete childEnv.INVOCATION_ID;
      delete childEnv.XPC_SERVICE_NAME;
      const child = isWin
        ? spawnImpl("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", handoffCmd], {
            detached: true,
            windowsHide: true,
            stdio: "ignore",
            env: childEnv,
          })
        : spawnImpl("sh", ["-c", handoffCmd], {
            detached: true,
            stdio: "ignore",
            env: childEnv,
          });
      child.unref?.();
    } catch {
      return;
    }
    try {
      opts?.onShutdown?.();
    } catch {
      // Ignore shutdown hook errors.
    }
    setTimeout(() => process.exit(0), 100);
  }, delayMs);

  return { scheduled: true, strategy, previousPid };
}

export async function performHubUpgrade(opts?: {
  hubDir?: string;
  role?: "hub" | "node";
  manifestUrl?: string;
  repo?: string;
  fetchFn?: UpdateFetchFn;
  skipRestart?: boolean;
  hostname?: string;
  port?: number;
  root?: string;
  onShutdown?: () => void;
}): Promise<{
  ok: boolean;
  mode: InstallMode;
  previousVersion: string;
  targetVersion: string | null;
  previousPid: number;
  restarting: boolean;
  message: string;
}> {
  const meta = getRuntimeBuildMetadata();
  const role = opts?.role ?? "hub";
  const label = role === "node" ? "节点" : "Hub";

  if (meta.installMode === "binary") {
    const check = await checkHubUpdate({
      manifestUrl: opts?.manifestUrl,
      repo: opts?.repo,
      fetchFn: opts?.fetchFn,
    });
    if (check.error) {
      throw new MangosteenError("execution_failed", check.error);
    }
    if (!check.updateAvailable) {
      if (check.latestVersion && compareSemver(check.latestVersion, meta.version) < 0) {
        throw new MangosteenError(
          "conflict",
          `远端发布版本 (v${check.latestVersion}) 低于当前版本 (v${meta.version})，已拒绝降级`,
        );
      }
      return {
        ok: true,
        mode: "binary",
        previousVersion: meta.version,
        targetVersion: check.latestVersion,
        previousPid: process.pid,
        restarting: false,
        message: `当前${label} (v${meta.version}) 已是最新版本，无需升级`,
      };
    }
    if (!check.downloadUrl) {
      throw new MangosteenError("capability_unsupported", `未找到适配当前平台 (${process.platform}-${process.arch}) 的安装包`);
    }

    const fetchFn = opts?.fetchFn ?? fetch;
    const resp = await fetchFn(check.downloadUrl, { signal: AbortSignal.timeout(120_000) });
    if (!resp.ok) {
      throw new MangosteenError("execution_failed", `下载新版本失败 (HTTP ${resp.status})`);
    }
    const bytes = Buffer.from(await resp.arrayBuffer());
    if (!check.sha256 || !/^[0-9a-f]{64}$/i.test(check.sha256.trim())) {
      throw new MangosteenError("execution_failed", "发布清单缺少有效的 SHA256 校验值，已中止升级");
    }
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual.toLowerCase() !== check.sha256.trim().toLowerCase()) {
      throw new MangosteenError("execution_failed", "下载文件 SHA256 校验失败，已中止升级");
    }

    const execPath = fs.realpathSync(process.execPath);
    replaceBinaryAtomic(execPath, bytes);

    const restarting = !opts?.skipRestart;
    if (restarting) {
      scheduleHubRestart({
        hubDir: opts?.hubDir,
        role,
        hostname: opts?.hostname,
        port: opts?.port,
        root: opts?.root,
        onShutdown: opts?.onShutdown,
      });
    }
    return {
      ok: true,
      mode: "binary",
      previousVersion: meta.version,
      targetVersion: check.latestVersion,
      previousPid: process.pid,
      restarting,
      message: `已升级${label}至 ${check.latestVersion ?? "最新版本"}，正在重启服务…`,
    };
  }

  // Source-mode upgrade: verify clean git worktree, fast-forward pull, refresh locked deps, then restart.
  const sourceRoot = path.resolve(import.meta.dir, "../..");
  try {
    const statusRes = await execFileAsync("git", ["status", "--porcelain"], {
      cwd: sourceRoot,
      timeout: 5_000,
    });
    if (statusRes.stdout.trim()) {
      throw new MangosteenError("conflict", "源码目录存在未提交改动，请先提交或暂存后再执行自动升级");
    }
    await execFileAsync("git", ["pull", "--ff-only"], {
      cwd: sourceRoot,
      timeout: 30_000,
    });
  } catch (err) {
    if (err instanceof MangosteenError) throw err;
    throw new MangosteenError(
      "execution_failed",
      `源码拉取更新失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Refresh locked dependencies (mirroring scripts/deploy.ts) before restarting.
  const hasDevDeps = fs.existsSync(path.join(sourceRoot, "node_modules", "typescript"));
  const installArgs = hasDevDeps
    ? ["install", "--frozen-lockfile"]
    : ["install", "--production", "--frozen-lockfile"];
  try {
    await execFileAsync(process.execPath, installArgs, {
      cwd: sourceRoot,
      timeout: 120_000,
    });
  } catch (err) {
    throw new MangosteenError(
      "execution_failed",
      `刷新锁定依赖失败，已取消重启：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const restarting = !opts?.skipRestart;
  if (restarting) {
    scheduleHubRestart({
      hubDir: opts?.hubDir,
      role,
      hostname: opts?.hostname,
      port: opts?.port,
      root: opts?.root,
      onShutdown: opts?.onShutdown,
    });
  }
  return {
    ok: true,
    mode: "source",
    previousVersion: meta.version,
    targetVersion: null,
    previousPid: process.pid,
    restarting,
    message: `已拉取最新源码并刷新依赖，正在重启${label}服务…`,
  };
}
