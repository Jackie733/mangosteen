import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HarnessId } from "../core/types.ts";
import type { DriverSpawn } from "./drivers/types.ts";

const PUSH_BLOCK_PREFIXES = ["https://", "http://", "ssh://", "git@", "git://"] as const;
const SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec";
const LINUX_BWRAP_CANDIDATES = ["/usr/bin/bwrap", "/bin/bwrap"] as const;
const LINUX_SYSTEMD_RUN_CANDIDATES = ["/usr/bin/systemd-run", "/bin/systemd-run"] as const;

export const SENSITIVE_CREDENTIAL_DIR_NAMES = [".ssh", ".aws", ".gnupg", ".kube"] as const;
export const SENSITIVE_CREDENTIAL_FILE_NAMES = [
  ".netrc",
  path.join(".docker", "config.json"),
  ".npmrc",
  ".pypirc",
  ".git-credentials",
] as const;
export const SENSITIVE_HUB_FILE_NAMES = ["auth.json", "nodes.json", "acp.json", "hub.json"] as const;
export const SENSITIVE_HUB_DIR_NAMES = ["secrets"] as const;

export type SandboxPurpose = "agent" | "check" | "preview";

/** Narrow per-harness runtime/auth state subdirectories (never blanket `~/.config` or `~/.local/share`). */
const HARNESS_STATE_REL_DIRS: Readonly<Record<HarnessId, readonly string[]>> = {
  codex: [".codex", path.join(".config", "codex")],
  agy: [
    ".gemini",
    path.join(".config", "antigravity"),
    path.join(".cache", "antigravity"),
    path.join(".local", "share", "antigravity"),
    path.join(".local", "state", "antigravity"),
  ],
  omp: [".omp", ".pi", path.join(".config", "omp"), path.join(".local", "share", "omp")],
  acp: [path.join(".config", "acp"), path.join(".cache", "acp")],
};

/** Targeted developer toolchain/build cache subdirectories (never blanket `~/.config` or `~/.local/share`). */
const BUILD_CACHE_REL_DIRS = [
  ".bun",
  ".npm",
  ".pnpm-store",
  ".yarn",
  path.join(".cache", "bun"),
  path.join(".cache", "npm"),
  path.join(".cache", "pnpm"),
  path.join(".cache", "yarn"),
  path.join(".cache", "node"),
  path.join(".cache", "node-gyp"),
  path.join(".cache", "typescript"),
  path.join(".cache", "ms-playwright"),
  path.join(".cache", "puppeteer"),
  path.join(".cache", "pip"),
  path.join(".cache", "uv"),
  path.join(".cache", "go-build"),
  path.join(".cache", "mise"),
  path.join(".cache", "fontconfig"),
  path.join(".cache", "sccache"),
  path.join(".cache", "biome"),
  path.join(".cache", "deno"),
  path.join(".local", "share", "pnpm"),
  path.join(".local", "share", "uv"),
  path.join(".cargo", "registry"),
  path.join(".cargo", "git"),
  path.join("go", "pkg", "mod"),
] as const;

const ALL_HARNESS_STATE_REL_DIRS: readonly string[] = Array.from(
  new Set(Object.values(HARNESS_STATE_REL_DIRS).flat()),
);

const DEFAULT_SANDBOX_TASKS_MAX = 1024;
const MEMORY_HIGH_RE = /^\d+(?:\.\d+)?[KMGT%]?$/i;

let cachedLinuxBwrapProbe: { bin: string | null; ok: boolean; pidIsolationOk: boolean } | null = null;
let cachedSystemdRunProbe: { bin: string | null; ok: boolean } | null = null;

export interface WorktreeSandboxPaths {
  allowedWriteRoots: string[];
  readOnlyRoots: string[];
  lockedReadOnlyPaths: string[];
}

export interface WorktreeSandboxPathOptions {
  /** Hub-confirmed worktree path (`task.worktree.path`); mismatch refuses extra Git mounts. */
  expectedWorktreePath?: string | null;
  /** Hub-confirmed branch name (`task.worktree.branch`); avoids trusting writable `<gitDir>/HEAD`. */
  expectedBranch?: string | null;
}

export interface OsSandboxOptions {
  readOnly: boolean;
  allowedWriteRoots: string[];
  readOnlyRoots?: string[];
  /** Paths forced read-only AFTER `allowedWriteRoots` (never overridden by writable mounts, e.g. `.git/hooks`, `.git/config`, `refs/heads/main`). */
  lockedReadOnlyPaths?: string[];
  harness?: HarnessId;
  purpose?: SandboxPurpose;
  homeDir?: string;
  tmpDir?: string;
  hubDir?: string;
  /** Override Linux `--unshare-pid` behavior (defaults to auto-probed capability when not disabled). */
  unsharePid?: boolean;
}

export interface ResourceLimitsOptions {
  memoryHigh?: string;
  tasksMax?: number;
  /** Child environment; used to verify systemd user bus reachability (`XDG_RUNTIME_DIR` / `DBUS_SESSION_BUS_ADDRESS`). */
  env?: Record<string, string | undefined>;
}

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

const SENSITIVE_GIT_CONFIG_KEY_RE =
  /(?:extraheader|credential|askpass|password|passwd|token|secret|auth|proxy|sshcommand|hookspath|fsmonitor)/i;
const GIT_URL_EMBEDDED_CREDS_RE = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;

/**
 * Best-effort push URL rewriting for agent subprocesses.
 * Explicit remote pushurl and command-line/environment overrides can bypass it.
 * The native approval policy independently rejects push requests. Repository hooks are preserved.
 * Rebuilds `GIT_CONFIG_COUNT`/`KEY_*`/`VALUE_*` contiguously from index 0 after dropping sensitive
 * or incomplete host entries so sanitized child processes always receive a valid Git config tuple.
 */
export function buildAgentGitGuardEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
  const existingCount = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? "0", 10);
  const safeCount = Number.isFinite(existingCount) && existingCount > 0 ? Math.min(existingCount, 256) : 0;
  const out: Record<string, string> = {
    ...buildLocalNoProxyEnv(baseEnv),
  };
  let idx = 0;
  for (let i = 0; i < safeCount; i++) {
    const k = baseEnv[`GIT_CONFIG_KEY_${i}`];
    const v = baseEnv[`GIT_CONFIG_VALUE_${i}`];
    if (typeof k !== "string" || typeof v !== "string" || !k.trim()) continue;
    if (SENSITIVE_GIT_CONFIG_KEY_RE.test(k) || GIT_URL_EMBEDDED_CREDS_RE.test(v)) continue;
    out[`GIT_CONFIG_KEY_${idx}`] = k;
    out[`GIT_CONFIG_VALUE_${idx}`] = v;
    idx += 1;
  }
  for (const prefix of PUSH_BLOCK_PREFIXES) {
    out[`GIT_CONFIG_KEY_${idx}`] = "url.disabled://mangosteen-push-blocked/.pushInsteadOf";
    out[`GIT_CONFIG_VALUE_${idx}`] = prefix;
    idx += 1;
  }
  out.GIT_CONFIG_COUNT = String(idx);
  return out;
}

export function isFullAccessUnsandboxedAllowed(): boolean {
  return process.env.MANGOSTEEN_ALLOW_FULL_ACCESS_UNSANDBOXED === "1";
}

export function isPidIsolationEnabled(): boolean {
  return process.env.MANGOSTEEN_ENABLE_PID_ISOLATION === "1" && process.env.MANGOSTEEN_DISABLE_PID_ISOLATION !== "1";
}

export function isResourceLimitsDisabled(): boolean {
  return process.env.MANGOSTEEN_DISABLE_RESOURCE_LIMITS === "1";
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

function resolveExecutable(candidates: readonly string[], binName: string): string | null {
  for (const candidate of candidates) {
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
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try next PATH entry.
    }
  }
  return null;
}

function probeLinuxBwrap(): { bin: string | null; ok: boolean; pidIsolationOk: boolean } {
  if (cachedLinuxBwrapProbe !== null) {
    return cachedLinuxBwrapProbe;
  }
  const bin = resolveExecutable(LINUX_BWRAP_CANDIDATES, "bwrap");
  if (!bin) {
    cachedLinuxBwrapProbe = { bin: null, ok: false, pidIsolationOk: false };
    return cachedLinuxBwrapProbe;
  }
  try {
    const res = spawnSync(
      bin,
      ["--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/sh", "-c", "true"],
      { stdio: "ignore", timeout: 3000 },
    );
    if (res.status !== 0) {
      cachedLinuxBwrapProbe = { bin, ok: false, pidIsolationOk: false };
      return cachedLinuxBwrapProbe;
    }
    const pidRes = spawnSync(
      bin,
      [
        "--die-with-parent",
        "--unshare-pid",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--",
        "/bin/sh",
        "-c",
        "true",
      ],
      { stdio: "ignore", timeout: 3000 },
    );
    cachedLinuxBwrapProbe = { bin, ok: true, pidIsolationOk: pidRes.status === 0 };
  } catch {
    cachedLinuxBwrapProbe = { bin, ok: false, pidIsolationOk: false };
  }
  return cachedLinuxBwrapProbe;
}

function probeLinuxSystemdRun(): { bin: string | null; ok: boolean } {
  if (cachedSystemdRunProbe !== null) {
    return cachedSystemdRunProbe;
  }
  if (process.platform !== "linux") {
    cachedSystemdRunProbe = { bin: null, ok: false };
    return cachedSystemdRunProbe;
  }
  const bin = resolveExecutable(LINUX_SYSTEMD_RUN_CANDIDATES, "systemd-run");
  if (!bin) {
    cachedSystemdRunProbe = { bin: null, ok: false };
    return cachedSystemdRunProbe;
  }
  try {
    const res = spawnSync(
      bin,
      ["--user", "--scope", "-q", "-p", "MemoryHigh=4G", "-p", `TasksMax=${DEFAULT_SANDBOX_TASKS_MAX}`, "--", "/bin/sh", "-c", "true"],
      { stdio: "ignore", timeout: 3000 },
    );
    cachedSystemdRunProbe = { bin, ok: res.status === 0 };
  } catch {
    cachedSystemdRunProbe = { bin, ok: false };
  }
  return cachedSystemdRunProbe;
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

export function isLinuxPidIsolationAvailable(): boolean {
  if (!isLinuxBwrapSandboxAvailable()) return false;
  if (!isPidIsolationEnabled()) return false;
  return probeLinuxBwrap().pidIsolationOk;
}

export function isLinuxResourceLimitsAvailable(): boolean {
  if (process.platform !== "linux") return false;
  if (isResourceLimitsDisabled()) return false;
  return probeLinuxSystemdRun().ok;
}

export function isOsSandboxAvailable(): boolean {
  return isMacOsSandboxAvailable() || isLinuxBwrapSandboxAvailable();
}

function resolveWritableHomeSubdirs(opts: Pick<OsSandboxOptions, "harness" | "purpose">): string[] {
  const dirs = new Set<string>(BUILD_CACHE_REL_DIRS);
  if (opts.purpose === "check" || opts.purpose === "preview") {
    return Array.from(dirs);
  }
  if (opts.harness) {
    for (const rel of HARNESS_STATE_REL_DIRS[opts.harness] ?? []) {
      dirs.add(rel);
    }
    return Array.from(dirs);
  }
  for (const rel of ALL_HARNESS_STATE_REL_DIRS) {
    dirs.add(rel);
  }
  return Array.from(dirs);
}

function resolveSensitiveMaskTargets(home: string, hubDirOverride?: string): {
  dirs: string[];
  files: string[];
} {
  const dirSet = new Set<string>(
    SENSITIVE_CREDENTIAL_DIR_NAMES.map((name) => resolveRealOrAbs(path.join(home, name))),
  );
  const fileSet = new Set<string>(
    SENSITIVE_CREDENTIAL_FILE_NAMES.map((name) => resolveRealOrAbs(path.join(home, name))),
  );
  const hubDirs = new Set<string>([resolveRealOrAbs(path.join(home, ".mangosteen-hub"))]);
  const envHubDir = (hubDirOverride ?? process.env.MANGOSTEEN_HUB_DIR)?.trim();
  if (envHubDir) {
    hubDirs.add(resolveRealOrAbs(envHubDir));
  }
  for (const hubDir of hubDirs) {
    for (const name of SENSITIVE_HUB_DIR_NAMES) {
      dirSet.add(resolveRealOrAbs(path.join(hubDir, name)));
    }
    for (const name of SENSITIVE_HUB_FILE_NAMES) {
      fileSet.add(resolveRealOrAbs(path.join(hubDir, name)));
    }
  }
  return { dirs: Array.from(dirSet), files: Array.from(fileSet) };
}

function readPackedRefOid(commonGitDir: string, fullRef: string): string | null {
  const packedPath = path.join(commonGitDir, "packed-refs");
  if (!isRealFile(packedPath)) return null;
  try {
    const raw = fs.readFileSync(packedPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      const oid = line.slice(0, space).trim();
      const ref = line.slice(space + 1).trim();
      if (ref === fullRef && /^[0-9a-f]{40,64}$/i.test(oid)) {
        return oid;
      }
    }
  } catch {
    // Ignore unreadable packed-refs.
  }
  return null;
}

function ensureEmptyReadOnlyPlaceholderFile(filePath: string): void {
  if (fs.existsSync(filePath)) return;
  try {
    const fd = fs.openSync(
      filePath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o644,
    );
    fs.closeSync(fd);
  } catch {
    // Ignore EEXIST or read-only filesystem errors.
  }
}

function resolveGitRefOidLive(commonGitDir: string, fullRef: string): string | null {
  try {
    const res = spawnSync("git", ["--git-dir", commonGitDir, "rev-parse", "--verify", "--quiet", fullRef], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 3000,
    });
    if (res.status !== 0) return null;
    const oid = (res.stdout ?? "").trim();
    return /^[0-9a-f]{40,64}$/i.test(oid) ? oid : null;
  } catch {
    return null;
  }
}

function sleepSyncMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

/**
 * Safely materializes a packed protected ref (e.g. `refs/heads/main`) as an identical loose ref
 * while holding Git's native `<ref>.lock` file so concurrent `git update-ref`/`commit`/`merge`/`branch -D`
 * cannot race with materialization (preventing branch rollback or resurrecting deleted branches).
 * Returns:
 * - `"loose"`: loose ref exists on disk and can be read-only bind-mounted.
 * - `"absent"`: ref does not exist (or was deleted before lock acquisition).
 * - `"locked_conflict"`: another Git transaction currently holds `<ref>.lock` or creation failed (caller fails closed).
 */
function materializePackedRefIfNeeded(
  commonGitDir: string,
  protectedRef: string,
  fullRef: string,
): "loose" | "absent" | "locked_conflict" {
  if (fs.existsSync(protectedRef)) return "loose";
  if (!readPackedRefOid(commonGitDir, fullRef)) return "absent";

  const lockPath = `${protectedRef}.lock`;
  try {
    fs.mkdirSync(path.dirname(protectedRef), { recursive: true });
  } catch {
    return "locked_conflict";
  }

  let lockFd: number | null = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (fs.existsSync(protectedRef)) return "loose";
    try {
      lockFd = fs.openSync(
        lockPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o644,
      );
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && attempt < 4) {
        sleepSyncMs(20);
        continue;
      }
      return fs.existsSync(protectedRef) ? "loose" : "locked_conflict";
    }
  }
  if (lockFd === null) return fs.existsSync(protectedRef) ? "loose" : "locked_conflict";

  try {
    if (fs.existsSync(protectedRef)) return "loose";
    // Re-read the authoritative OID via Git ONLY while holding `<ref>.lock`, which mutually
    // excludes concurrent Git updates and deletions of `fullRef`.
    const liveOid = resolveGitRefOidLive(commonGitDir, fullRef);
    if (!liveOid) {
      // Ref was concurrently deleted before we acquired `<ref>.lock`; never resurrect it.
      return "absent";
    }
    fs.writeFileSync(lockFd, `${liveOid}\n`, "utf8");
    fs.fsyncSync(lockFd);
    fs.closeSync(lockFd);
    lockFd = null;
    try {
      fs.linkSync(lockPath, protectedRef);
      return "loose";
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") return "loose";
      if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
        if (!fs.existsSync(protectedRef)) {
          fs.renameSync(lockPath, protectedRef);
        }
        return fs.existsSync(protectedRef) ? "loose" : "locked_conflict";
      }
      return "locked_conflict";
    }
  } catch {
    return fs.existsSync(protectedRef) ? "loose" : "locked_conflict";
  } finally {
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // Ignore close error.
      }
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Already renamed or cleaned up.
    }
  }
}

function isRealDir(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isRealFile(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isSafeBranchName(name: string | null | undefined): name is string {
  if (!name) return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  return !trimmed.includes("..") && !trimmed.startsWith("/") && !trimmed.includes("\\") && !trimmed.includes("\0");
}

function resolveAuthoritativeCommonGitDir(canonicalBase: string): string | null {
  const baseDotGit = path.join(canonicalBase, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(baseDotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) {
    return resolveRealOrAbs(baseDotGit);
  }
  if (stat.isFile()) {
    try {
      const content = fs.readFileSync(baseDotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (!match?.[1]) return null;
      const raw = match[1].trim();
      const gitDir = resolveRealOrAbs(path.isAbsolute(raw) ? raw : path.resolve(canonicalBase, raw));
      if (!fs.existsSync(gitDir)) return null;
      const commondirFile = path.join(gitDir, "commondir");
      if (fs.existsSync(commondirFile)) {
        const relCommon = fs.readFileSync(commondirFile, "utf8").trim();
        if (relCommon) {
          const common = resolveRealOrAbs(path.isAbsolute(relCommon) ? relCommon : path.resolve(gitDir, relCommon));
          if (fs.existsSync(common)) return common;
        }
      }
      return gitDir;
    } catch {
      return null;
    }
  }
  return null;
}

function readCheckedOutBranchName(gitDir: string): string | null {
  const headFile = path.join(gitDir, "HEAD");
  if (!isRealFile(headFile)) return null;
  try {
    const headContent = fs.readFileSync(headFile, "utf8").trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(headContent);
    const branchName = refMatch?.[1]?.trim();
    return isSafeBranchName(branchName) ? branchName : null;
  } catch {
    return null;
  }
}

function ensureSafeSubdir(root: string, segments: readonly string[]): string | null {
  let cur = root;
  for (const seg of segments) {
    const next = path.join(cur, seg);
    try {
      const st = fs.lstatSync(next);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch {
      try {
        fs.mkdirSync(next);
      } catch {
        return null;
      }
    }
    cur = next;
  }
  return resolveRealOrAbs(cur);
}

function verifyLinkedWorktreeGitDir(
  canonicalCode: string,
  canonicalDotGit: string,
  authoritativeCommonGitDir: string,
): { gitDir: string; reverseGitdirFile: string; commondirFile: string } | null {
  const worktreesMetaRoot = resolveRealOrAbs(path.join(authoritativeCommonGitDir, "worktrees"));
  if (!isRealDir(worktreesMetaRoot)) return null;

  try {
    const content = fs.readFileSync(canonicalDotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (!match?.[1]) return null;

    const rawGitDir = match[1].trim();
    const candidateGitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(canonicalCode, rawGitDir);
    if (!isRealDir(candidateGitDir)) return null;

    const gitDir = resolveRealOrAbs(candidateGitDir);
    if (gitDir === worktreesMetaRoot || path.dirname(gitDir) !== worktreesMetaRoot) return null;

    const reverseGitdirFile = path.join(gitDir, "gitdir");
    const commondirFile = path.join(gitDir, "commondir");
    if (!isRealFile(reverseGitdirFile) || !isRealFile(commondirFile)) return null;

    const reverseRaw = fs.readFileSync(reverseGitdirFile, "utf8").trim();
    const commonRaw = fs.readFileSync(commondirFile, "utf8").trim();
    if (!reverseRaw || !commonRaw) return null;

    const resolvedReverse = resolveRealOrAbs(
      path.isAbsolute(reverseRaw) ? reverseRaw : path.resolve(gitDir, reverseRaw),
    );
    const resolvedCommon = resolveRealOrAbs(
      path.isAbsolute(commonRaw) ? commonRaw : path.resolve(gitDir, commonRaw),
    );
    if (resolvedReverse !== canonicalDotGit || resolvedCommon !== authoritativeCommonGitDir) return null;

    return { gitDir, reverseGitdirFile, commondirFile };
  } catch {
    return null;
  }
}

/**
 * Computes write-scoped OS sandbox paths for a Git repo or linked worktree.
 *
 * Invariants:
 * - Full repo (`<codeRoot>/.git` is a directory): `codeRoot` is writable while `.git/hooks` and `.git/config` are locked RO.
 * - Linked worktree (`<codeRoot>/.git` is a file, whether task worktree or a linked worktree registered as project root):
 *   derives `commonGitDir` from `projectRoot`, requires bidirectional ownership (`dotGit <-> gitDir <-> commonGitDir`),
 *   locks link control files & `.git/hooks`/`.git/config`/`refs/heads/main` RO, and mounts only the minimal Git dirs needed
 *   for `git add`/`commit`/`fetch`/`pull`. Any verification mismatch refuses all external write mounts.
 */
export function resolveWorktreeWriteSandboxPaths(
  projectRoot: string,
  codeRoot: string,
  opts: WorktreeSandboxPathOptions = {},
): WorktreeSandboxPaths {
  const canonicalBase = resolveRealOrAbs(projectRoot);
  const canonicalCode = resolveRealOrAbs(codeRoot);
  const allowedWriteRoots = new Set<string>([canonicalCode]);
  const readOnlyRoots = new Set<string>();
  const lockedReadOnlyPaths = new Set<string>();
  const finish = (): WorktreeSandboxPaths => ({
    allowedWriteRoots: Array.from(allowedWriteRoots),
    readOnlyRoots: Array.from(readOnlyRoots),
    lockedReadOnlyPaths: Array.from(lockedReadOnlyPaths),
  });

  if (canonicalBase !== canonicalCode && fs.existsSync(canonicalBase)) {
    readOnlyRoots.add(canonicalBase);
  }

  const dotGit = path.join(canonicalCode, ".git");
  let dotGitStat: fs.Stats | null = null;
  try {
    dotGitStat = fs.lstatSync(dotGit);
  } catch {
    dotGitStat = null;
  }

  // Standard full Git repo checkout (`main_dir` on a regular repo).
  if (canonicalCode === canonicalBase && dotGitStat?.isDirectory()) {
    const hooksTarget = path.join(dotGit, "hooks");
    if (!fs.existsSync(hooksTarget)) {
      try {
        fs.mkdirSync(hooksTarget);
      } catch {
        // Best-effort so Linux bwrap can mount `.git/hooks` read-only even on `--template=""` repos.
      }
    }
    for (const rel of ["hooks", "config"]) {
      const target = path.join(dotGit, rel);
      lockedReadOnlyPaths.add(resolveRealOrAbs(target));
    }
    return finish();
  }

  // Linked worktree (either a Hub-managed task worktree OR a linked worktree registered directly as a project).
  const authoritativeCommonGitDir = resolveAuthoritativeCommonGitDir(canonicalBase);
  if (authoritativeCommonGitDir && fs.existsSync(authoritativeCommonGitDir)) {
    readOnlyRoots.add(authoritativeCommonGitDir);
    for (const rel of ["hooks", "config"]) {
      const target = path.join(authoritativeCommonGitDir, rel);
      lockedReadOnlyPaths.add(resolveRealOrAbs(target));
    }
  }

  if (!dotGitStat || dotGitStat.isSymbolicLink() || !dotGitStat.isFile()) return finish();
  const canonicalDotGit = resolveRealOrAbs(dotGit);
  lockedReadOnlyPaths.add(canonicalDotGit);

  if (canonicalCode !== canonicalBase && opts.expectedWorktreePath !== undefined) {
    if (!opts.expectedWorktreePath || resolveRealOrAbs(opts.expectedWorktreePath) !== canonicalCode) {
      return finish();
    }
  }
  if (!authoritativeCommonGitDir) return finish();

  const verified = verifyLinkedWorktreeGitDir(canonicalCode, canonicalDotGit, authoritativeCommonGitDir);
  if (!verified) return finish();

  // Verified bidirectional ownership: grant minimal Git write paths and lock control files.
  allowedWriteRoots.add(verified.gitDir);
  lockedReadOnlyPaths.add(resolveRealOrAbs(verified.reverseGitdirFile));
  lockedReadOnlyPaths.add(resolveRealOrAbs(verified.commondirFile));
  const worktreeConfigFile = path.join(verified.gitDir, "config.worktree");
  // Pre-create an empty no-op `config.worktree` if absent so Linux bwrap can lock it read-only
  // (preventing sandboxed agents from injecting `core.fsmonitor`/`core.hooksPath`/`core.sshCommand`).
  ensureEmptyReadOnlyPlaceholderFile(worktreeConfigFile);
  lockedReadOnlyPaths.add(resolveRealOrAbs(worktreeConfigFile));

  const objectsDir = path.join(authoritativeCommonGitDir, "objects");
  if (isRealDir(objectsDir)) allowedWriteRoots.add(resolveRealOrAbs(objectsDir));

  // Ensure standard remote-tracking/tag directories exist inside the verified common Git dir
  // so first-time `git fetch`/`git pull` works even on `git init` + `git remote add` repos.
  for (const segments of [
    ["refs", "remotes"],
    ["logs", "refs", "remotes"],
    ["refs", "tags"],
  ] as const) {
    const dir = ensureSafeSubdir(authoritativeCommonGitDir, segments);
    if (dir) allowedWriteRoots.add(dir);
  }

  const mainRepoBranch = readCheckedOutBranchName(authoritativeCommonGitDir);
  const protectedBranches = new Set<string>(["main", "master"]);
  if (mainRepoBranch) protectedBranches.add(mainRepoBranch);

  const hasAuthoritativeBranch = opts.expectedBranch !== undefined;
  const rawBranch = hasAuthoritativeBranch
    ? opts.expectedBranch?.trim() || null
    : readCheckedOutBranchName(verified.gitDir);
  const branchName = isSafeBranchName(rawBranch) ? rawBranch.trim() : null;
  const branchAuthorized = Boolean(
    branchName &&
      branchName !== mainRepoBranch &&
      (hasAuthoritativeBranch || !protectedBranches.has(branchName)),
  );

  if (branchAuthorized && branchName) {
    const headsDir = resolveRealOrAbs(path.join(authoritativeCommonGitDir, "refs", "heads"));
    const logHeadsDir = resolveRealOrAbs(path.join(authoritativeCommonGitDir, "logs", "refs", "heads"));
    const refParent = resolveRealOrAbs(path.dirname(path.join(headsDir, branchName)));
    const logRefParent = resolveRealOrAbs(path.dirname(path.join(logHeadsDir, branchName)));

    if (refParent !== headsDir && isSameOrSubpath(refParent, headsDir)) {
      if (isRealDir(refParent)) allowedWriteRoots.add(refParent);
      if (isSameOrSubpath(logRefParent, logHeadsDir) && isRealDir(logRefParent)) {
        allowedWriteRoots.add(logRefParent);
      }
    } else if (refParent === headsDir) {
      let protectedRefsReady = true;
      const pendingLockedRefs: string[] = [];
      for (const protectedBranch of protectedBranches) {
        if (branchName === protectedBranch) continue;
        const protectedRef = path.join(headsDir, protectedBranch);
        // Safely materialize packed protected refs (e.g. `main` after `git pack-refs` / `git gc`)
        // under Git's `<ref>.lock` so Linux bwrap can bind-mount them read-only without race hazards.
        const outcome = materializePackedRefIfNeeded(
          authoritativeCommonGitDir,
          protectedRef,
          `refs/heads/${protectedBranch}`,
        );
        if (outcome === "locked_conflict") {
          protectedRefsReady = false;
          break;
        }
        pendingLockedRefs.push(resolveRealOrAbs(protectedRef));
      }
      if (protectedRefsReady) {
        if (isRealDir(headsDir)) allowedWriteRoots.add(headsDir);
        if (isRealDir(logHeadsDir)) allowedWriteRoots.add(logHeadsDir);
        for (const lockedRef of pendingLockedRefs) {
          lockedReadOnlyPaths.add(lockedRef);
        }
      }
    }
  }

  return finish();
}

/**
 * Builds a minimal macOS Seatbelt profile for Layer 1 OS isolation:
 * - Denies reads & writes of host secret directories/files (~/.ssh, ~/.aws, ~/.gnupg, ~/.kube,
 *   ~/.netrc, ~/.docker/config.json, ~/.npmrc, ~/.pypirc, ~/.git-credentials, ~/.mangosteen-hub/{auth,nodes}.json).
 * - Denies filesystem writes outside explicit allowed roots (worktree, narrow harness dirs, build caches, tmp).
 * - Locks `lockedReadOnlyPaths` (e.g. `.git/hooks`, `.git/config`, `refs/heads/main`) unconditionally.
 */
export function buildMacOsSeatbeltProfile(opts: OsSandboxOptions): string {
  const home = resolveRealOrAbs(opts.homeDir ?? os.homedir());
  const tmpDir = resolveRealOrAbs(opts.tmpDir ?? os.tmpdir());
  const sensitive = resolveSensitiveMaskTargets(home, opts.hubDir);
  const writableHomeSubdirs = resolveWritableHomeSubdirs(opts);

  const harnessStateDirs = [
    ...writableHomeSubdirs.map((rel) => path.join(home, rel)),
    path.join(home, "Library", "Caches"),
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
    ...sensitive.dirs.map((p) => `(deny file-read* (subpath "${escapeSeatbeltString(p)}"))`),
    ...sensitive.files.map((p) => `(deny file-read* (literal "${escapeSeatbeltString(p)}"))`),
    '(deny file-write* (subpath "/"))',
    ...Array.from(writeRoots).map((p) => `(allow file-write* (subpath "${escapeSeatbeltString(p)}"))`),
  ];
  for (const root of opts.readOnlyRoots ?? []) {
    const canonicalRoot = resolveRealOrAbs(root);
    const exceptions = opts.allowedWriteRoots
      .filter((p) => isSameOrSubpath(resolveRealOrAbs(p), canonicalRoot))
      .map((p) => `(require-not (subpath "${escapeSeatbeltString(resolveRealOrAbs(p))}"))`);
    lines.push(
      `(deny file-write* (require-all (subpath "${escapeSeatbeltString(canonicalRoot)}") ${exceptions.join(" ")}))`,
    );
  }
  for (const locked of opts.lockedReadOnlyPaths ?? []) {
    const canonicalLocked = resolveRealOrAbs(locked);
    let isFile = false;
    try {
      isFile = fs.lstatSync(canonicalLocked).isFile();
    } catch {
      isFile = false;
    }
    lines.push(
      isFile
        ? `(deny file-write* (literal "${escapeSeatbeltString(canonicalLocked)}"))`
        : `(deny file-write* (subpath "${escapeSeatbeltString(canonicalLocked)}"))`,
    );
  }
  for (const p of sensitive.dirs) {
    lines.push(`(deny file-write* (subpath "${escapeSeatbeltString(p)}"))`);
  }
  for (const p of sensitive.files) {
    lines.push(`(deny file-write* (literal "${escapeSeatbeltString(p)}"))`);
  }
  return lines.join("\n");
}

/**
 * Builds Linux bubblewrap (`bwrap`) arguments for Layer 1 OS isolation:
 * - Mounts `/` read-only (`--ro-bind / /`) with minimal `/dev` and `/proc`, preserving host networking & PGID.
 * - Enables `--unshare-pid` when supported by the kernel and not disabled (never adds `--unshare-ipc` / `--new-session`).
 * - Bind-mounts only tmp, narrow harness/build cache subdirs, and explicit `allowedWriteRoots` as writable.
 * - Applies `readOnlyRoots` (re-binding allowed subpaths), then unconditional `lockedReadOnlyPaths`
 *   (e.g. `.git/hooks`, `.git/config`, `refs/heads/main`), and finally masks host secrets last.
 */
export function buildLinuxBwrapArgs(spawn: DriverSpawn, opts: OsSandboxOptions): string[] {
  const home = resolveRealOrAbs(opts.homeDir ?? os.homedir());
  const tmpDir = resolveRealOrAbs(opts.tmpDir ?? os.tmpdir());
  const sensitive = resolveSensitiveMaskTargets(home, opts.hubDir);
  const sensitivePaths = [...sensitive.dirs, ...sensitive.files];
  const writableHomeSubdirs = resolveWritableHomeSubdirs(opts);

  const lockedPaths = Array.from(
    new Set((opts.lockedReadOnlyPaths ?? []).filter(Boolean).map((p) => resolveRealOrAbs(p))),
  ).sort((a, b) => a.length - b.length || a.localeCompare(b));

  const candidateWriteRoots = new Set<string>([
    resolveRealOrAbs("/tmp"),
    tmpDir,
    ...writableHomeSubdirs.map((rel) => resolveRealOrAbs(path.join(home, rel))),
  ]);
  for (const root of opts.allowedWriteRoots) {
    if (root) candidateWriteRoots.add(resolveRealOrAbs(root));
  }

  const writableMounts = Array.from(candidateWriteRoots)
    .filter((p) => {
      if (!p || p === "/") return false;
      if (sensitivePaths.some((sp) => isSameOrSubpath(p, sp))) return false;
      if (lockedPaths.some((lp) => isSameOrSubpath(p, lp))) return false;
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    })
    .sort((a, b) => a.length - b.length || a.localeCompare(b));

  // Keep `--unshare-pid` opt-in (`MANGOSTEEN_ENABLE_PID_ISOLATION=1`): PID namespace virtualization
  // maps every worker to PID 2 inside the namespace, breaking host PID uniqueness and descendant PID checks.
  const useUnsharePid =
    opts.unsharePid !== undefined
      ? opts.unsharePid
      : process.platform === "linux" && isPidIsolationEnabled() && probeLinuxBwrap().pidIsolationOk;

  const args: string[] = ["--die-with-parent"];
  if (useUnsharePid) {
    args.push("--unshare-pid");
  }
  args.push("--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc");

  const resolvedTmpRoot = resolveRealOrAbs("/tmp");
  const homeUnderTmp =
    (isSameOrSubpath(home, resolvedTmpRoot) || isSameOrSubpath(home, tmpDir)) &&
    home !== resolvedTmpRoot &&
    home !== tmpDir &&
    fs.existsSync(home);

  for (const root of writableMounts) {
    args.push("--bind-try", root, root);
    // When `$HOME` itself lives under `/tmp` (e.g. CI or isolated tests), immediately lock `$HOME`
    // read-only after mounting `/tmp` so only explicit allowed subdirs inside `$HOME` become writable.
    if (homeUnderTmp && (root === resolvedTmpRoot || root === tmpDir) && isSameOrSubpath(home, root)) {
      args.push("--ro-bind", home, home);
    }
  }

  const sortedReadOnlyRoots = Array.from(
    new Set((opts.readOnlyRoots ?? []).filter(Boolean).map((p) => resolveRealOrAbs(p))),
  ).sort((a, b) => a.length - b.length || a.localeCompare(b));

  const sortedAllowedWriteRoots = Array.from(
    new Set(opts.allowedWriteRoots.filter(Boolean).map((p) => resolveRealOrAbs(p))),
  ).sort((a, b) => a.length - b.length || a.localeCompare(b));

  for (const canonical of sortedReadOnlyRoots) {
    const exists = fs.existsSync(canonical);
    args.push(exists ? "--ro-bind" : "--ro-bind-try", canonical, canonical);
    for (const canonicalWritable of sortedAllowedWriteRoots) {
      if (lockedPaths.some((lp) => isSameOrSubpath(canonicalWritable, lp))) continue;
      if (sensitivePaths.some((sp) => isSameOrSubpath(canonicalWritable, sp))) continue;
      if (isSameOrSubpath(canonicalWritable, canonical)) {
        args.push("--bind-try", canonicalWritable, canonicalWritable);
      }
    }
  }

  // Unconditional read-only locks (e.g. `.git/hooks`, `.git/config`, `refs/heads/main`) applied after writable binds.
  for (const locked of lockedPaths) {
    if (!fs.existsSync(locked)) continue;
    args.push("--ro-bind", locked, locked);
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
  opts: OsSandboxOptions,
): { spawn: DriverSpawn; wrapped: boolean } {
  if (isMacOsSandboxAvailable()) {
    const profile = buildMacOsSeatbeltProfile(opts);
    return {
      wrapped: true,
      spawn: {
        ...spawn,
        command: SANDBOX_EXEC_BIN,
        args: ["-p", profile, spawn.command, ...spawn.args],
      },
    };
  }
  if (isLinuxBwrapSandboxAvailable()) {
    const bwrapBin = probeLinuxBwrap().bin!;
    const args = buildLinuxBwrapArgs(spawn, opts);
    return {
      wrapped: true,
      spawn: {
        ...spawn,
        command: bwrapBin,
        args,
      },
    };
  }
  return { spawn, wrapped: false };
}

function resolveDefaultMemoryHigh(): string {
  const raw = process.env.MANGOSTEEN_SANDBOX_MEMORY_HIGH?.trim();
  if (raw && MEMORY_HIGH_RE.test(raw)) {
    return raw;
  }
  const halfGiB = Math.floor((os.totalmem() / 1024 ** 3) * 0.5);
  const clampedGiB = Math.min(8, Math.max(2, halfGiB));
  return `${clampedGiB}G`;
}

function resolveDefaultTasksMax(): number {
  const raw = process.env.MANGOSTEEN_SANDBOX_TASKS_MAX?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 64) {
      return Math.min(16_384, parsed);
    }
  }
  return DEFAULT_SANDBOX_TASKS_MAX;
}

/**
 * Wraps a Linux subprocess with `systemd-run --user --scope` applying elastic `MemoryHigh`
 * (soft memory throttling rather than hard OOM kill) and `TasksMax` (fork-bomb cap).
 * Gracefully degrades to no-op when `systemd --user` is unavailable or disabled.
 */
export function wrapSpawnWithResourceLimits(
  spawn: DriverSpawn,
  opts: ResourceLimitsOptions = {},
): { spawn: DriverSpawn; wrapped: boolean } {
  if (!isLinuxResourceLimitsAvailable()) {
    return { spawn, wrapped: false };
  }
  if (opts.env && !opts.env.XDG_RUNTIME_DIR && !opts.env.DBUS_SESSION_BUS_ADDRESS) {
    return { spawn, wrapped: false };
  }
  const bin = probeLinuxSystemdRun().bin;
  if (!bin) {
    return { spawn, wrapped: false };
  }
  const memoryHigh =
    opts.memoryHigh && MEMORY_HIGH_RE.test(opts.memoryHigh.trim())
      ? opts.memoryHigh.trim()
      : resolveDefaultMemoryHigh();
  const tasksMax =
    typeof opts.tasksMax === "number" && Number.isFinite(opts.tasksMax) && opts.tasksMax >= 64
      ? Math.min(16_384, Math.floor(opts.tasksMax))
      : resolveDefaultTasksMax();

  return {
    wrapped: true,
    spawn: {
      ...spawn,
      command: bin,
      args: [
        "--user",
        "--scope",
        "-q",
        "-p",
        `MemoryHigh=${memoryHigh}`,
        "-p",
        `TasksMax=${tasksMax}`,
        "--",
        spawn.command,
        ...spawn.args,
      ],
    },
  };
}
