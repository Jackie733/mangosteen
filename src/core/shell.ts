import * as fs from "node:fs";
import * as path from "node:path";
import type { ProjectShellPreference } from "./types/project.ts";

export const DEFAULT_HUB_PORT_POSIX = 4318;
export const DEFAULT_HUB_PORT_WIN32 = 4319;

/** Returns the default loopback port for a local Hub runtime (`4319` on Windows to avoid WSL2 `4318` forwarding collisions). */
export function defaultHubPort(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? DEFAULT_HUB_PORT_WIN32 : DEFAULT_HUB_PORT_POSIX;
}

export interface ShellResolveDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  which?: (cmd: string) => string | null;
  existsSync?: (target: string) => boolean;
  isExecutable?: (target: string) => boolean;
  readFileSync?: (target: string, encoding: "utf8") => string;
}

export interface ResolvedShellCommand {
  command: string;
  args: string[];
  kind: "bash" | "sh" | "powershell" | "git-bash" | "cmd";
}

function defaultWhich(cmd: string): string | null {
  return Bun.which(cmd) ?? null;
}

function defaultIsExecutable(target: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(target, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findWindowsGitBash(deps: {
  env: NodeJS.ProcessEnv;
  which: (cmd: string) => string | null;
  existsSync: (target: string) => boolean;
}): string | null {
  const candidates: string[] = [];
  const gitBin = deps.which("git.exe") ?? deps.which("git");
  if (gitBin) {
    const gitDir = path.win32.dirname(gitBin);
    const gitRoot = path.win32.dirname(gitDir);
    candidates.push(
      path.win32.join(gitRoot, "bin", "bash.exe"),
      path.win32.join(gitRoot, "usr", "bin", "bash.exe"),
    );
  }
  const programFiles = deps.env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = deps.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localAppData = deps.env.LOCALAPPDATA;
  candidates.push(
    path.win32.join(programFiles, "Git", "bin", "bash.exe"),
    path.win32.join(programFiles, "Git", "usr", "bin", "bash.exe"),
    path.win32.join(programFilesX86, "Git", "bin", "bash.exe"),
  );
  if (localAppData) {
    candidates.push(path.win32.join(localAppData, "Programs", "Git", "bin", "bash.exe"));
  }
  const onPath = deps.which("bash.exe") ?? deps.which("bash");
  if (onPath && !/\\system32\\bash\.exe$/i.test(onPath)) {
    candidates.push(onPath);
  }
  for (const candidate of candidates) {
    if (candidate && deps.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findWindowsPowerShell(which: (cmd: string) => string | null): string {
  return (
    which("pwsh.exe") ??
    which("pwsh") ??
    which("powershell.exe") ??
    which("powershell") ??
    "powershell.exe"
  );
}

/**
 * Resolves the shell binary and argument list for executing project checks, worktree setup scripts,
 * and preview commands. Defaults to PowerShell (`pwsh` -> `powershell.exe`) on Windows and `bash`/`sh` on POSIX.
 */
export function resolveExecutionShell(
  script: string,
  options: ShellResolveDeps & { preference?: ProjectShellPreference } = {},
): ResolvedShellCommand {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const which = options.which ?? defaultWhich;
  const existsSync = options.existsSync ?? fs.existsSync;
  const preference = options.preference ?? "auto";

  if (platform !== "win32") {
    const bash = which("bash");
    if (bash) {
      return { command: bash, args: ["-lc", script], kind: "bash" };
    }
    return { command: "sh", args: ["-lc", script], kind: "sh" };
  }

  if (preference === "cmd") {
    const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim() || "cmd.exe";
    return { command: comspec, args: ["/d", "/s", "/c", script], kind: "cmd" };
  }

  if (preference === "git-bash") {
    const gitBash = findWindowsGitBash({ env, which, existsSync });
    if (gitBash) {
      return { command: gitBash, args: ["-lc", script], kind: "git-bash" };
    }
  }

  const ps = findWindowsPowerShell(which);
  return {
    command: ps,
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    kind: "powershell",
  };
}

/**
 * Resolves the interactive shell for persistent worktree terminals.
 * Uses PowerShell (`pwsh.exe` -> `powershell.exe` -> `cmd.exe`) on Windows ConPTY and `$SHELL`/`bash`/`zsh`/`sh` on POSIX.
 */
export function resolveInteractiveTerminalShell(
  options: ShellResolveDeps & { override?: string } = {},
): { cmd: string; args: string[] } {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const which = options.which ?? defaultWhich;
  const isExec = options.isExecutable ?? ((target: string) => defaultIsExecutable(target, platform));

  if (platform === "win32") {
    const candidates: Array<{ value: string | null | undefined; isPs?: boolean }> = [
      { value: options.override },
      { value: which("pwsh.exe") ?? which("pwsh"), isPs: true },
      { value: which("powershell.exe") ?? which("powershell"), isPs: true },
      { value: env.ComSpec ?? env.COMSPEC ?? which("cmd.exe") ?? "cmd.exe", isPs: false },
    ];
    for (const item of candidates) {
      const raw = item.value?.trim();
      if (!raw) continue;
      const isPs = item.isPs ?? /(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(raw);
      return { cmd: raw, args: isPs ? ["-NoLogo"] : [] };
    }
    return { cmd: "powershell.exe", args: ["-NoLogo"] };
  }

  const candidates = [
    options.override,
    env.SHELL,
    "/bin/bash",
    "/bin/zsh",
    "/bin/sh",
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const candidate of candidates) {
    if (isExec(candidate)) {
      const base = path.basename(candidate);
      const args = base === "bash" || base === "zsh" ? ["-i"] : [];
      return { cmd: candidate, args };
    }
  }
  return { cmd: "/bin/sh", args: [] };
}

/** Escapes a single argument safely for Windows `cmd.exe /d /s /c`. */
export function escapeWindowsCmdArg(arg: string): string {
  if (/[\0\r\n]/.test(arg)) {
    throw new Error("Windows 命令参数不能包含控制字符或换行符");
  }
  const doubleEscaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1");
  const quoted = `"${doubleEscaped}"`;
  // Escape cmd.exe metacharacters outside/around variable expansion.
  return quoted.replace(/([%!^&|<>()])/g, "^$1");
}

export function buildWindowsCmdLine(executable: string, args: readonly string[]): string {
  return [escapeWindowsCmdArg(executable), ...args.map(escapeWindowsCmdArg)].join(" ");
}

/**
 * Parses standard npm / pnpm / bun Windows `.cmd` shims to extract the underlying JS entry point
 * and interpreter so Mangosteen can spawn the runtime directly without going through `cmd.exe`.
 */
export function parseWindowsCmdShim(
  shimPath: string,
  options: Pick<ShellResolveDeps, "existsSync" | "readFileSync" | "which"> = {},
): { command: string; prefixArgs: string[] } | null {
  const existsSync = options.existsSync ?? fs.existsSync;
  const readFileSync = options.readFileSync ?? ((p: string, enc: "utf8") => fs.readFileSync(p, enc));
  const which = options.which ?? defaultWhich;
  const dir = path.win32.dirname(shimPath);

  let content: string;
  try {
    content = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }

  // Pattern 1: npm / pnpm shim: `"%_prog%"  "%dp0%\node_modules\..." %*`
  // Pattern 2: direct node/bun invocation: `"%~dp0\node.exe" "%~dp0\..." %*` or `node "%~dp0\..." %*`
  const scriptMatch =
    /(?:"%(?:~?dp0|basedir)%[\\/]+([^"\r\n]+\.(?:[cm]?js|ts))")/i.exec(content);
  if (!scriptMatch?.[1]) {
    return null;
  }
  const relScript = scriptMatch[1].replace(/\//g, "\\");
  const resolvedScript = path.win32.normalize(path.win32.join(dir, relScript));
  if (!existsSync(resolvedScript)) {
    return null;
  }

  const usesBun = /\bbun(?:\.exe)?\b/i.test(content) && !/\bnode(?:\.exe)?\b/i.test(content);
  const localNode = path.win32.join(dir, "node.exe");
  const localBun = path.win32.join(dir, "bun.exe");

  if (usesBun) {
    const bunCmd = existsSync(localBun) ? localBun : (which("bun.exe") ?? which("bun"));
    if (!bunCmd) return null;
    return { command: bunCmd, prefixArgs: [resolvedScript] };
  }

  const nodeCmd = existsSync(localNode) ? localNode : (which("node.exe") ?? which("node"));
  if (!nodeCmd) return null;
  return { command: nodeCmd, prefixArgs: [resolvedScript] };
}

export interface ResolvedCommandSpawn {
  command: string;
  args: string[];
  usedCmdFallback: boolean;
}

/**
 * Resolves a command + arguments for safe spawning on Windows without `shell: true`:
 * - `.exe` / `.com`: spawned directly.
 * - `.cmd` / `.bat`: prefers a sibling `.exe`, then parses npm/pnpm/bun shims to invoke `node.exe`/`bun.exe` directly,
 *   falling back to `cmd.exe /d /s /c` with strict escaping only for arbitrary batch files.
 * - POSIX: returns `{ command, args }` unchanged.
 */
export function resolveCommandSpawn(
  command: string,
  args: readonly string[],
  options: ShellResolveDeps = {},
): ResolvedCommandSpawn {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args: [...args], usedCmdFallback: false };
  }

  const env = options.env ?? process.env;
  const which = options.which ?? defaultWhich;
  const existsSync = options.existsSync ?? fs.existsSync;
  const readFileSync = options.readFileSync ?? ((p: string, enc: "utf8") => fs.readFileSync(p, enc));

  const trimmed = command.trim();
  const resolved = path.win32.isAbsolute(trimmed) ? trimmed : (which(trimmed) ?? trimmed);
  const ext = path.win32.extname(resolved).toLowerCase();

  if (ext === ".cmd" || ext === ".bat") {
    const siblingExe = `${resolved.slice(0, -ext.length)}.exe`;
    if (existsSync(siblingExe)) {
      return { command: siblingExe, args: [...args], usedCmdFallback: false };
    }
    const parsed = parseWindowsCmdShim(resolved, { existsSync, readFileSync, which });
    if (parsed) {
      return {
        command: parsed.command,
        args: [...parsed.prefixArgs, ...args],
        usedCmdFallback: false,
      };
    }
    const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim() || "cmd.exe";
    return {
      command: comspec,
      args: ["/d", "/s", "/c", buildWindowsCmdLine(resolved, args)],
      usedCmdFallback: true,
    };
  }

  return { command: resolved, args: [...args], usedCmdFallback: false };
}
