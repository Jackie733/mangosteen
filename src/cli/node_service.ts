import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isCompiledBinary } from "../core/runtime_binary.ts";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteFile, atomicWriteJson } from "../core/fs.ts";
import { readNodeClientConfig } from "../hub/nodes/node_registry.ts";
import { resolveHubDir } from "../hub/registry.ts";
import { ensureUserLinger, probeUserLinger, type LingerResult, type LingerStatus } from "./linger.ts";

type Manager = "launchd" | "systemd";
export type NodeServiceAction = "install" | "start" | "stop" | "restart" | "status" | "uninstall";

export interface NodeServiceInstallation {
  schemaVersion: 1;
  manager: Manager;
  id: string;
  definitionPath: string;
  bunPath: string;
  cliPath: string;
  workingDirectory: string;
  hubDir: string;
  path: string;
  proxyEnv?: Record<string, string>;
}

export interface NodeServiceStatus {
  installed: boolean;
  manager: Manager | null;
  id: string | null;
  active: boolean;
  definitionPath: string | null;
  hubUrl: string | null;
  nodeId: string | null;
  linger?: LingerStatus;
  lingerWarning?: string;
}

export interface NodeServiceControlOptions {
  noLinger?: boolean;
}

export interface NodeServiceCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface NodeServiceOptions {
  hubDir?: string;
  home?: string;
  platform?: NodeJS.Platform;
  cliPath?: string;
  execPath?: string;
  uid?: number;
  username?: string;
  env?: NodeJS.ProcessEnv;
  runCommand?: (command: string, args: string[]) => Promise<NodeServiceCommandResult>;
}

const NOT_INSTALLED: NodeServiceStatus = {
  installed: false,
  manager: null,
  id: null,
  active: false,
  definitionPath: null,
  hubUrl: null,
  nodeId: null,
};

// Managed services do not inherit the installing shell's environment. Persist only the standard
// proxy variables (both casings are used by different agent CLIs) so model traffic on remote
// nodes can reach the network through the user's system proxy.
const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

function fail(message: string): never {
  throw new MangosteenError("execution_failed", message);
}

function validateText(value: string): string {
  if (/[\0\r\n]/.test(value)) {
    throw new MangosteenError("invalid_input", "服务配置包含不允许的控制字符或换行符");
  }
  return value;
}

function collectProxyEnv(env: NodeJS.ProcessEnv): Record<string, string> | undefined {
  const proxyEnv: Record<string, string> = {};
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value) proxyEnv[key] = validateText(value);
  }
  return Object.keys(proxyEnv).length > 0 ? proxyEnv : undefined;
}

function validateProxyEnv(proxyEnv: unknown): void {
  if (!proxyEnv || typeof proxyEnv !== "object" || Array.isArray(proxyEnv)) {
    fail("节点服务安装记录字段无效: proxyEnv");
  }
  for (const [key, value] of Object.entries(proxyEnv)) {
    if (!(PROXY_ENV_KEYS as readonly string[]).includes(key)) {
      fail(`节点服务安装记录字段无效: proxyEnv.${key}`);
    }
    if (typeof value !== "string" || !value) {
      fail(`节点服务安装记录字段无效: proxyEnv.${key}`);
    }
    validateText(value);
  }
}

function escapeXml(value: string): string {
  return validateText(value).replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[ch]!,
  );
}

// ExecStart is parsed by systemd, not a shell. Escape both specifiers (%) and variable expansion ($).
export function escapeSystemdValue(value: string, executableArgument = false): string {
  let escaped = validateText(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  if (executableArgument) escaped = escaped.replace(/\$/g, "$$$$");
  return `"${escaped}"`;
}

export function nodeCommandTimeoutMs(cmd: string): number | undefined {
  // Only bound auxiliary loginctl probes/enable calls. Lifecycle systemctl/launchctl operations
  // (e.g. restart/stop of a control-group unit) must respect the service manager's own stop timeout
  // rather than aborting the client early and triggering rollback while systemd is still running a job.
  return cmd === "loginctl" ? 5_000 : undefined;
}

function execCommand(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<NodeServiceCommandResult> {
  const execEnv = cmd === "loginctl" ? { ...env, LC_ALL: "C" } : env;
  const timeout = nodeCommandTimeoutMs(cmd);
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        env: execEnv,
        encoding: "utf8",
        ...(timeout !== undefined ? { timeout } : {}),
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ exitCode: 0, stdout, stderr });
        const code = (err as NodeJS.ErrnoException).code;
        resolve({
          exitCode: err.killed ? 1 : typeof code === "number" ? code : 1,
          stdout,
          stderr: stderr || err.message,
        });
      },
    );
  });
}

export function renderNodeServiceDefinition(s: NodeServiceInstallation, home: string): string {
  const logPath = path.join(s.hubDir, "node_service.log");
  // Fixed keys come last so a tampered record can never override HOME/PATH/MANGOSTEEN_HUB_DIR.
  const envVars: Record<string, string> = {
    ...(s.proxyEnv ?? {}),
    HOME: home,
    PATH: s.path,
    MANGOSTEEN_HUB_DIR: s.hubDir,
  };
  const nodeArgs = s.cliPath === s.bunPath ? [s.bunPath, "node", "run"] : [s.bunPath, "run", s.cliPath, "node", "run"];
  if (s.manager === "launchd") {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `  <key>Label</key><string>${escapeXml(s.id)}</string>`,
      "  <key>ProgramArguments</key><array>",
      ...nodeArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`),
      "  </array>",
      `  <key>WorkingDirectory</key><string>${escapeXml(s.workingDirectory)}</string>`,
      "  <key>EnvironmentVariables</key><dict>",
      ...Object.entries(envVars).map(([k, v]) => `    <key>${escapeXml(k)}</key><string>${escapeXml(v)}</string>`),
      "  </dict>",
      "  <key>RunAtLoad</key><true/>",
      "  <key>KeepAlive</key><true/>",
      `  <key>StandardOutPath</key><string>${escapeXml(logPath)}</string>`,
      `  <key>StandardErrorPath</key><string>${escapeXml(logPath)}</string>`,
      "</dict></plist>\n",
    ].join("\n");
  }
  return [
    "[Unit]",
    "Description=Mangosteen Remote Execution Node",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${validateText(s.workingDirectory).replace(/%/g, "%%")}`,
    ...Object.entries(envVars).map(([k, v]) => `Environment=${escapeSystemdValue(`${k}=${v}`)}`),
    `ExecStart=${nodeArgs.map((arg) => escapeSystemdValue(arg, true)).join(" ")}`,
    "Restart=always",
    "RestartSec=2",
    "KillMode=control-group",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function createNodeServiceManager(options: NodeServiceOptions = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = path.resolve(options.home ?? env.HOME ?? os.homedir());
  const hubDir = path.resolve(options.hubDir ?? resolveHubDir());
  const configPath = path.join(hubDir, "node_service.json");
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const domain = `gui/${uid}`;
  const run = options.runCommand ?? ((cmd: string, args: string[]) => execCommand(cmd, args, env));

  const manager = (): Manager => {
    if (platform === "darwin") return "launchd";
    if (platform === "linux") return "systemd";
    fail(`不支持在当前平台 (${platform}) 安装节点常驻服务`);
  };

  const identity = (kind: Manager): { id: string; definitionPath: string } => {
    const suffix =
      hubDir === path.join(home, ".mangosteen-hub")
        ? ""
        : `-${createHash("sha256").update(hubDir).digest("hex").slice(0, 8)}`;
    const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
    return kind === "launchd"
      ? {
          id: `io.mangosteen.node${suffix}`,
          definitionPath: path.join(home, "Library", "LaunchAgents", `io.mangosteen.node${suffix}.plist`),
        }
      : {
          id: `mangosteen-node${suffix}.service`,
          definitionPath: path.join(configHome, "systemd", "user", `mangosteen-node${suffix}.service`),
        };
  };

  const readInstallation = (): NodeServiceInstallation | null => {
    if (!fs.existsSync(configPath)) return null;
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as NodeServiceInstallation;
    if (!raw || raw.schemaVersion !== 1 || !raw.id || !raw.definitionPath) return null;
    if (raw.proxyEnv !== undefined) validateProxyEnv(raw.proxyEnv);
    return raw;
  };

  const checked = async (kind: Manager, args: string[]) => {
    const cmd = kind === "systemd" ? "systemctl" : "launchctl";
    const fullArgs = kind === "systemd" ? ["--user", ...args] : args;
    const res = await run(cmd, fullArgs);
    if (res.exitCode !== 0) {
      fail(`${cmd} ${fullArgs.join(" ")} 失败: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return res;
  };

  const nativeState = async (s: NodeServiceInstallation): Promise<{ loaded: boolean; active: boolean }> => {
    if (s.manager === "systemd") {
      const res = await run("systemctl", ["--user", "is-active", s.id]);
      const active = res.stdout.trim() === "active";
      return { loaded: active, active };
    }
    const res = await run("launchctl", ["print", `${domain}/${s.id}`]);
    return {
      loaded: res.exitCode === 0,
      active: res.exitCode === 0 && /state\s*=\s*running/.test(res.stdout),
    };
  };

  const lingerProbeOptions = () => ({
    env,
    uid: options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined),
    username: options.username,
    runCommand: run,
  });

  const getStatus = async (
    s: NodeServiceInstallation | null = readInstallation(),
    lingerOverride?: LingerResult,
  ): Promise<NodeServiceStatus> => {
    const clientCfg = readNodeClientConfig(hubDir);
    if (!s) {
      return {
        ...NOT_INSTALLED,
        hubUrl: clientCfg?.hubUrl ?? null,
        nodeId: clientCfg?.nodeId ?? null,
      };
    }
    const state = await nativeState(s);
    const lingerRes =
      s.manager === "systemd"
        ? (lingerOverride ?? (await probeUserLinger(lingerProbeOptions())))
        : undefined;
    return {
      installed: true,
      manager: s.manager,
      id: s.id,
      active: state.active,
      definitionPath: s.definitionPath,
      hubUrl: clientCfg?.hubUrl ?? null,
      nodeId: clientCfg?.nodeId ?? null,
      ...(lingerRes
        ? {
            linger: lingerRes.linger,
            ...(lingerRes.lingerWarning ? { lingerWarning: lingerRes.lingerWarning } : {}),
          }
        : {}),
    };
  };

  const control = async (
    action: NodeServiceAction,
    controlOptions: NodeServiceControlOptions = {},
  ): Promise<NodeServiceStatus> => {
    if (action === "install") {
      const clientCfg = readNodeClientConfig(hubDir);
      if (!clientCfg) {
        fail("尚未配置节点连接信息；请先运行 mgs node connect <hubUrl> --id <id> --token <token> --save-only");
      }
      const kind = manager();
      const id = identity(kind);
      const bunPath = fs.realpathSync(options.execPath ?? process.execPath);
      const cliPath = !options.cliPath && isCompiledBinary()
        ? bunPath
        : path.resolve(options.cliPath ?? path.join(import.meta.dir, "index.ts"));
      const searchPath = [
        ...new Set([
          ...(env.PATH ?? "").split(path.delimiter).filter((p) => p && path.isAbsolute(p)),
          path.dirname(bunPath),
        ]),
      ].join(path.delimiter);
      const proxyEnv = collectProxyEnv(env);
      const next: NodeServiceInstallation = {
        schemaVersion: 1,
        manager: kind,
        id: id.id,
        definitionPath: id.definitionPath,
        bunPath,
        cliPath,
        workingDirectory: home,
        hubDir,
        path: validateText(searchPath),
        ...(proxyEnv ? { proxyEnv } : {}),
      };
      const rendered = renderNodeServiceDefinition(next, home);
      const prevDef = fs.existsSync(next.definitionPath) ? fs.readFileSync(next.definitionPath, "utf8") : null;
      const prevDefMode = prevDef !== null ? fs.statSync(next.definitionPath).mode & 0o777 : 0o644;
      const prevState = await nativeState(next);
      const prevEnabled =
        kind === "systemd" && prevDef !== null
          ? await run("systemctl", ["--user", "is-enabled", next.id])
              .then((res) => res.exitCode === 0 && /^enabled\b/.test(res.stdout.trim()))
              .catch(() => false)
          : false;
      fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.dirname(next.definitionPath), { recursive: true });
      // Proxy URLs may embed credentials. systemd --user and launchd gui load the file as the same
      // user, so a private mode does not affect service startup.
      atomicWriteFile(next.definitionPath, rendered, next.proxyEnv ? 0o600 : 0o644);
      try {
        if (kind === "systemd") {
          await checked("systemd", ["daemon-reload"]);
          await checked("systemd", ["enable", "--now", next.id]);
          if (prevState.active) {
            // `enable --now` is a no-op for already-active units; restart so updated env/unit takes effect.
            await checked("systemd", ["restart", next.id]);
          }
        } else {
          if (prevState.loaded) {
            await run("launchctl", ["bootout", domain, next.definitionPath]);
          }
          await checked("launchd", ["bootstrap", domain, next.definitionPath]);
        }
      } catch (err) {
        // Roll back unit/plist file on failure and restore any previously working service so a
        // failed reinstall never leaves an already-running node offline.
        try {
          if (prevDef !== null) {
            atomicWriteFile(next.definitionPath, prevDef, prevDefMode);
          } else if (fs.existsSync(next.definitionPath)) {
            fs.unlinkSync(next.definitionPath);
          }
          if (kind === "systemd") {
            if (prevDef !== null) {
              if (!prevEnabled) {
                await run("systemctl", ["--user", "disable", next.id]).catch(() => {});
              }
              await run("systemctl", ["--user", "daemon-reload"]).catch(() => {});
              if (prevEnabled) {
                await run("systemctl", ["--user", "enable", next.id]).catch(() => {});
              }
              if (prevState.active) {
                await run("systemctl", ["--user", "restart", next.id]).catch(() => {});
              }
            } else {
              await run("systemctl", ["--user", "disable", next.id]).catch(() => {});
              await run("systemctl", ["--user", "daemon-reload"]).catch(() => {});
            }
          } else if (prevDef !== null && prevState.loaded) {
            await run("launchctl", ["bootstrap", domain, next.definitionPath]).catch(() => {});
          }
        } catch {
          // Best-effort rollback.
        }
        throw err;
      }
      // Persist installation record only AFTER native service registration succeeds.
      atomicWriteJson(configPath, next, 0o600);
      const lingerRes =
        kind === "systemd"
          ? await ensureUserLinger({ ...lingerProbeOptions(), noLinger: controlOptions.noLinger })
          : undefined;
      await delay(options.runCommand ? 0 : 300);
      return getStatus(next, lingerRes);
    }

    const existing = readInstallation();
    if (!existing) {
      if (action === "status" || action === "uninstall") return getStatus(null);
      fail("尚未安装节点常驻服务；运行 mgs node install");
    }
    if (action === "status") return getStatus(existing);
    if (action === "start" || action === "restart") {
      if (existing.manager === "systemd") {
        await checked("systemd", [action === "restart" ? "restart" : "start", existing.id]);
      } else {
        const state = await nativeState(existing);
        if (state.loaded) {
          await checked("launchd", ["kickstart", ...(action === "restart" ? ["-k"] : []), `${domain}/${existing.id}`]);
        } else {
          await checked("launchd", ["bootstrap", domain, existing.definitionPath]);
        }
      }
      await delay(options.runCommand ? 0 : 200);
      return getStatus(existing);
    }
    if (existing.manager === "systemd") {
      await checked("systemd", action === "uninstall" ? ["disable", "--now", existing.id] : ["stop", existing.id]);
    } else {
      const state = await nativeState(existing);
      if (state.loaded) {
        await checked("launchd", ["bootout", domain, existing.definitionPath]);
      }
    }
    if (action === "uninstall") {
      if (fs.existsSync(existing.definitionPath)) fs.unlinkSync(existing.definitionPath);
      if (existing.manager === "systemd") {
        await checked("systemd", ["daemon-reload"]).catch(() => {});
      }
      if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
      return getStatus(null);
    }
    return getStatus(existing);
  };

  return { readInstallation, getStatus, control };
}
