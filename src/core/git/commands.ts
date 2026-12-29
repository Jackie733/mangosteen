import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { canonicalRoot } from "../fs.ts";

export const GIT_TIMEOUT_MS = 10_000;
export const EXCLUDE_PATHSPECS = [":(exclude).mangosteen", ":(exclude).omp/mangosteen"];

/** Shared predicate for paths excluded from Mangosteen snapshots, checkpoints, and tree hashes. */
export function isExcludedGitPath(
  relPath: string,
  extraPrefixes?: readonly string[],
): boolean {
  if (!relPath || relPath.endsWith("/")) return true;
  if (
    relPath === "node_modules" ||
    relPath.startsWith("node_modules/") ||
    relPath === ".mangosteen" ||
    relPath.startsWith(".mangosteen/") ||
    relPath === ".omp/mangosteen" ||
    relPath.startsWith(".omp/mangosteen/")
  ) {
    return true;
  }
  if (extraPrefixes) {
    for (const prefix of extraPrefixes) {
      if (relPath === prefix || relPath.startsWith(`${prefix}/`)) return true;
    }
  }
  return false;
}

/**
 * Resolves commit environment variables, preserving the repository's configured `user.name` / `user.email`
 * and only injecting `Mangosteen <mangosteen@local>` as fallback when Git identity is unset.
 */
export function resolveGitCommitEnv(repoDir: string): NodeJS.ProcessEnv {
  const readCfg = (key: string): string => {
    try {
      return execFileSync("git", ["-C", repoDir, "config", "--get", key], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      }).trim();
    } catch {
      return "";
    }
  };
  const cfgName = readCfg("user.name");
  const cfgEmail = readCfg("user.email");
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (!env.GIT_AUTHOR_NAME && !cfgName) env.GIT_AUTHOR_NAME = "Mangosteen";
  if (!env.GIT_COMMITTER_NAME && !cfgName) env.GIT_COMMITTER_NAME = env.GIT_AUTHOR_NAME || "Mangosteen";
  if (!env.GIT_AUTHOR_EMAIL && !cfgEmail) env.GIT_AUTHOR_EMAIL = "mangosteen@local";
  if (!env.GIT_COMMITTER_EMAIL && !cfgEmail) env.GIT_COMMITTER_EMAIL = env.GIT_AUTHOR_EMAIL || "mangosteen@local";
  return env;
}

/** Async non-blocking variant of `resolveGitCommitEnv` to avoid stalling the Bun event loop. */
export async function resolveGitCommitEnvAsync(repoDir: string): Promise<NodeJS.ProcessEnv> {
  const [nameRes, emailRes] = await Promise.all([
    execGit(repoDir, ["config", "--get", "user.name"]).catch(() => ({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })),
    execGit(repoDir, ["config", "--get", "user.email"]).catch(() => ({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })),
  ]);
  const cfgName = nameRes.code === 0 ? nameRes.stdout.toString("utf8").trim() : "";
  const cfgEmail = emailRes.code === 0 ? emailRes.stdout.toString("utf8").trim() : "";
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (!env.GIT_AUTHOR_NAME && !cfgName) env.GIT_AUTHOR_NAME = "Mangosteen";
  if (!env.GIT_COMMITTER_NAME && !cfgName) env.GIT_COMMITTER_NAME = env.GIT_AUTHOR_NAME || "Mangosteen";
  if (!env.GIT_AUTHOR_EMAIL && !cfgEmail) env.GIT_AUTHOR_EMAIL = "mangosteen@local";
  if (!env.GIT_COMMITTER_EMAIL && !cfgEmail) env.GIT_COMMITTER_EMAIL = env.GIT_AUTHOR_EMAIL || "mangosteen@local";
  return env;
}

export interface ExecResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

export function execGit(
  cwd: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
  stdinText?: string,
  env?: NodeJS.ProcessEnv,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(cwd)) {
      reject(Object.assign(new Error(`cwd no longer exists: ${cwd}`), { code: "ENOENT" }));
      return;
    }
    try {
      const effectiveArgs = process.platform === "win32" ? ["-c", "core.longpaths=true", ...args] : args;
      const child = execFile(
        "git",
        effectiveArgs,
        {
          cwd,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          encoding: "buffer",
          windowsHide: true,
          ...(env ? { env } : {}),
        },
        (error, stdout, stderr) => {
          if (error) {
            const errObj = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null };
            // Reject spawn/OS errors, timeouts, signal-terminated processes, and any non-numeric exit failure
            // so killed Git operations (e.g. a 60s timed-out merge) can never resolve as exit code 0.
            if (typeof errObj.code !== "number" || errObj.killed || errObj.signal) {
              reject(error);
              return;
            }
          }
          const exitCode =
            error && typeof (error as { code?: unknown }).code === "number"
              ? (error as { code: number }).code
              : 0;
          resolve({
            code: exitCode,
            stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
            stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? ""),
          });
        },
      );
      if (stdinText !== undefined) {
        child.stdin?.end(stdinText, "utf8");
      }
    } catch (err) {
      reject(err);
    }
  });
}

/** Resolves the enclosing Git repository toplevel so repo-root-relative porcelain paths work inside monorepo subdirectories. */
export async function resolveGitToplevel(dir: string): Promise<string> {
  const res = await execGit(dir, ["rev-parse", "--show-toplevel"]);
  if (res.code === 0) {
    const top = res.stdout.toString("utf8").trim();
    if (top) return canonicalRoot(top);
  }
  return dir;
}

export function parsePorcelainZ(buf: Buffer): Array<{ xy: string; path: string; origPath?: string }> {
  const entries: Array<{ xy: string; path: string; origPath?: string }> = [];
  const raw = buf.toString("utf8");
  const tokens = raw.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i]!;
    i += 1;
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (!filePath) continue;
    if (xy[0] === "R" || xy[0] === "C") {
      const origPath = tokens[i] ?? "";
      i += 1;
      entries.push({ xy, path: filePath, origPath });
    } else {
      entries.push({ xy, path: filePath });
    }
  }
  return entries;
}

export async function revParseCommit(repoDir: string, ref: string): Promise<string | null> {
  try {
    const res = await execGit(repoDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
    if (res.code !== 0) return null;
    const oid = res.stdout.toString("utf8").trim();
    return /^[0-9a-f]{7,64}$/i.test(oid) ? oid : null;
  } catch {
    return null;
  }
}

export function deleteGitRefsWithPrefixSync(repoDir: string, prefix: string): void {
  try {
    const out = execFileSync("git", ["-C", repoDir, "for-each-ref", "--format=%(refname)", prefix], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    if (!out) return;
    for (const refName of out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      try {
        execFileSync("git", ["-C", repoDir, "update-ref", "-d", refName], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch {
        // Ignore already-deleted ref.
      }
    }
  } catch {
    // Best-effort cleanup when directory is not a git repo.
  }
}
