import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DriverSpawn } from "./drivers/types.ts";

const PUSH_BLOCK_PREFIXES = ["https://", "http://", "ssh://", "git@", "git://"] as const;
const SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec";
const LINUX_BWRAP_CANDIDATES = ["/usr/bin/bwrap", "/bin/bwrap"] as const;

const SENSITIVE_CREDENTIAL_DIR_NAMES = [".ssh", ".aws", ".gnupg", ".kube"] as const;
const SENSITIVE_CREDENTIAL_FILE_NAMES = [".netrc"] as const;

const COMMON_HARNESS_STATE_REL_DIRS = [
  ".codex",
  ".qodercn",
  ".qoder",
  ".qoder-cn",
  ".opencode",
  ".config",
  path.join(".local", "share"),
  path.join(".local", "state"),
  ".gemini",
  ".claude",
  ".bun",
  ".cache",
  ".omp",
  ".pi",
] as const;

let cachedLinuxBwrapProbe: { bin: string | null; ok: boolean } | null = null;

/**
 * Ensures localhost addresses bypass any inherited HTTP_PROXY so local bridges
 * (Codex PreToolUse hook, preview servers, Active Reviewer curl) never route via proxy.
 */
export function buildLocalNoProxyEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const existing = (baseEnv.NO_PROXY ?? baseEnv.no_proxy ?? "").trim();
  const entries = existing ? existing.split(",").map((s) => s.trim()).filter(Boolean) : [];
  for (const host of ["127.0.0.1", "localhost", "::1"]) {
    if (!entries.includes(host)) entries.push(host);
  }
  const value = entries.join(",");
  return { NO_PROXY: value, no_proxy: value };
}

/**
 * Best-effort push URL rewriting for agent subprocesses.
 * Explicit remote pushurl and command-line/environment overrides can bypass it.
 * The native approval policy independently rejects push requests. Repository hooks are preserved.
 */
export function buildAgentGitGuardEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const existingCount = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? "0", 10);
  const startIdx = Number.isFinite(existingCount) && existingCount > 0 ? existingCount : 0;
  const out: Record<string, string> = {
    ...buildLocalNoProxyEnv(baseEnv),
  };
  let idx = startIdx;
  for (const prefix of PUSH_BLOCK_PREFIXES) {
    out[`GIT_CONFIG_KEY_${idx}`] = "url.disabled://mangosteen-push-blocked/.pushInsteadOf";
    out[`GIT_CONFIG_VALUE_${idx}`] = prefix;
    idx += 1;
  }
  out.GIT_CONFIG_COUNT = String(idx);
  return out;
}

function escapeSeatbeltString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function resolveRealOrAbs(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameOrSubpath(target: string, parent: string): boolean {
  const rel = path.relative(parent, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveLinuxBwrapBin(): string | null {
  for (const candidate of LINUX_BWRAP_CANDIDATES) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "bwrap");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try next PATH entry.
    }
  }
  return null;
}

function probeLinuxBwrap(): { bin: string | null; ok: boolean } {
  if (cachedLinuxBwrapProbe !== null) {
    return cachedLinuxBwrapProbe;
  }
  const bin = resolveLinuxBwrapBin();
  if (!bin) {
    cachedLinuxBwrapProbe = { bin: null, ok: false };
    return cachedLinuxBwrapProbe;
  }
  try {
    const res = spawnSync(
      bin,
      ["--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/sh", "-c", "true"],
      { stdio: "ignore", timeout: 3000 },
    );
    cachedLinuxBwrapProbe = { bin, ok: res.status === 0 };
  } catch {
    cachedLinuxBwrapProbe = { bin, ok: false };
  }
  return cachedLinuxBwrapProbe;
}

export function isMacOsSandboxAvailable(): boolean {
  if (process.platform !== "darwin") return false;
  if (process.env.MANGOSTEEN_DISABLE_OS_SANDBOX === "1") return false;
  try {
    return fs.existsSync(SANDBOX_EXEC_BIN);
  } catch {
    return false;
  }
}

export function isLinuxBwrapSandboxAvailable(): boolean {
  if (process.platform !== "linux") return false;
  if (process.env.MANGOSTEEN_DISABLE_OS_SANDBOX === "1") return false;
  return probeLinuxBwrap().ok;
}

export function isOsSandboxAvailable(): boolean {
  return isMacOsSandboxAvailable() || isLinuxBwrapSandboxAvailable();
}

/**
 * Builds a minimal macOS Seatbelt profile for Layer 1 OS isolation:
 * - Denies reads of host secret directories (~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, ~/.netrc).
 * - Denies filesystem writes outside explicit allowed roots (worktree, .mangosteen, tmp, harness caches).
 * - Leaves Mach ports / DNS / exec intact so Bun, Node, Git, and CLI auth sessions work reliably.
 */
export function buildMacOsSeatbeltProfile(opts: {
  readOnly: boolean;
  allowedWriteRoots: string[];
  readOnlyRoots?: string[];
}): string {
  const home = resolveRealOrAbs(os.homedir());
  const tmpDir = resolveRealOrAbs(os.tmpdir());

  const denyReadPaths = SENSITIVE_CREDENTIAL_DIR_NAMES.map((name) => path.join(home, name));
  const denyReadLiterals = SENSITIVE_CREDENTIAL_FILE_NAMES.map((name) => path.join(home, name));

  const harnessStateDirs = [
    ...COMMON_HARNESS_STATE_REL_DIRS.map((rel) => path.join(home, rel)),
    path.join(home, "Library", "Caches"),
    path.join(home, "Library", "Application Support"),
  ];

  const writeRoots = new Set<string>([
    "/dev",
    "/tmp",
    "/private/tmp",
    tmpDir,
    ...harnessStateDirs.map(resolveRealOrAbs),
  ]);
  for (const root of opts.allowedWriteRoots) {
    if (root) writeRoots.add(resolveRealOrAbs(root));
  }

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    ...denyReadPaths.map((p) => `(deny file-read* (subpath "${escapeSeatbeltString(p)}"))`),
    ...denyReadLiterals.map((p) => `(deny file-read* (literal "${escapeSeatbeltString(p)}"))`),
    '(deny file-write* (subpath "/"))',
    ...Array.from(writeRoots).map((p) => `(allow file-write* (subpath "${escapeSeatbeltString(p)}"))`),
  ];
  for (const root of opts.readOnlyRoots ?? []) {
    const exceptions = opts.allowedWriteRoots
      .filter((p) => isSameOrSubpath(resolveRealOrAbs(p), resolveRealOrAbs(root)))
      .map((p) => `(require-not (subpath "${escapeSeatbeltString(resolveRealOrAbs(p))}"))`);
    lines.push(`(deny file-write* (require-all (subpath "${escapeSeatbeltString(resolveRealOrAbs(root))}") ${exceptions.join(" ")}))`);
  }
  return lines.join("\n");
}

/**
 * Builds Linux bubblewrap (`bwrap`) arguments for Layer 1 OS isolation:
 * - Mounts `/` read-only (`--ro-bind / /`) with minimal `/dev` and `/proc`, preserving host networking & PID group.
 * - Bind-mounts only tmp, existing harness state/cache directories, and explicit `allowedWriteRoots` as writable.
 * - Masks host secret directories/files (~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, ~/.netrc) AFTER writable mounts
 *   so they return EACCES on both read and write even if a parent directory is writable.
 */
export function buildLinuxBwrapArgs(
  spawn: DriverSpawn,
  opts: {
    readOnly: boolean;
    allowedWriteRoots: string[];
    readOnlyRoots?: string[];
    homeDir?: string;
    tmpDir?: string;
  },
): string[] {
  const home = resolveRealOrAbs(opts.homeDir ?? os.homedir());
  const tmpDir = resolveRealOrAbs(opts.tmpDir ?? os.tmpdir());

  const sensitivePaths = [
    ...SENSITIVE_CREDENTIAL_DIR_NAMES.map((name) => resolveRealOrAbs(path.join(home, name))),
    ...SENSITIVE_CREDENTIAL_FILE_NAMES.map((name) => resolveRealOrAbs(path.join(home, name))),
  ];

  const candidateWriteRoots = new Set<string>([
    resolveRealOrAbs("/tmp"),
    tmpDir,
    ...COMMON_HARNESS_STATE_REL_DIRS.map((rel) => resolveRealOrAbs(path.join(home, rel))),
  ]);
  for (const root of opts.allowedWriteRoots) {
    if (root) candidateWriteRoots.add(resolveRealOrAbs(root));
  }

  const writableMounts = Array.from(candidateWriteRoots)
    .filter((p) => {
      if (!p || p === "/") return false;
      if (sensitivePaths.some((sp) => isSameOrSubpath(p, sp))) return false;
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    })
    .sort((a, b) => a.length - b.length || a.localeCompare(b));

  const args: string[] = [
    "--die-with-parent",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
  ];

  for (const root of writableMounts) {
    args.push("--bind-try", root, root);
  }

  for (const root of opts.readOnlyRoots ?? []) {
    const canonical = resolveRealOrAbs(root);
    args.push("--ro-bind", canonical, canonical);
    for (const writable of opts.allowedWriteRoots) {
      if (isSameOrSubpath(resolveRealOrAbs(writable), canonical)) {
        args.push("--bind-try", writable, writable);
      }
    }
  }

  // Apply credential masks last so they cannot be shadowed by any writable bind mount.
  const maskedSet = new Set<string>();
  for (const target of sensitivePaths) {
    if (maskedSet.has(target)) continue;
    maskedSet.add(target);
    try {
      const stat = fs.statSync(target);
      if (stat.isDirectory()) {
        args.push("--tmpfs", target, "--chmod", "0000", target);
      } else {
        args.push("--ro-bind", "/dev/null", target);
      }
    } catch {
      // Path does not exist on host; read-only root already prevents creating it in $HOME.
    }
  }

  args.push("--", spawn.command, ...spawn.args);
  return args;
}

/**
 * Wraps a DriverSpawn with an OS sandbox when available (macOS `sandbox-exec` or Linux `bwrap`).
 * Returns `{ spawn, wrapped: true }` if wrapped, otherwise `{ spawn, wrapped: false }`.
 */
export function wrapSpawnWithOsSandbox(
  spawn: DriverSpawn,
  opts: {
    readOnly: boolean;
    allowedWriteRoots: string[];
    readOnlyRoots?: string[];
  },
): { spawn: DriverSpawn; wrapped: boolean } {
  if (isMacOsSandboxAvailable()) {
    const profile = buildMacOsSeatbeltProfile(opts);
    return {
      wrapped: true,
      spawn: {
        command: SANDBOX_EXEC_BIN,
        args: ["-p", profile, spawn.command, ...spawn.args],
        displayCommand: spawn.displayCommand,
        stdioPipe: spawn.stdioPipe,
      },
    };
  }
  if (isLinuxBwrapSandboxAvailable()) {
    const bwrapBin = probeLinuxBwrap().bin!;
    const args = buildLinuxBwrapArgs(spawn, opts);
    return {
      wrapped: true,
      spawn: {
        command: bwrapBin,
        args,
        displayCommand: spawn.displayCommand,
        stdioPipe: spawn.stdioPipe,
      },
    };
  }
  return { spawn, wrapped: false };
}
