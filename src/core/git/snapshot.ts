import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MangosteenError } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import type { BaselineSnapshot, ChangedFile } from "../types.ts";
import { EXCLUDE_PATHSPECS, GIT_TIMEOUT_MS, execGit, isExcludedGitPath, parsePorcelainZ, resolveGitToplevel, revParseCommit, type ExecResult } from "./commands.ts";
import { GIT_REF_RE } from "../validate/git.ts";

const MAX_HASHED_FILES = 2000;
const MAX_SINGLE_FILE_HASH_BYTES = 2 * 1024 * 1024;
const TRACKED_EXCLUDED_CACHE_MAX = 512;
const DIRTY_TREE_CACHE_MAX = 256;
const WIP_COMMIT_CACHE_MAX = 128;

export interface GitSnapshotWithEntries {
  snapshot: BaselineSnapshot;
  entries: Array<{ xy: string; path: string; origPath?: string }>;
}

const inFlightSnapshots = new Map<string, Promise<GitSnapshotWithEntries | null>>();
/** Immutable commit OIDs never change their tracked excluded directories. */
const trackedExcludedCache = new Map<string, boolean>();
/** Content-hashed dirty working tree -> deterministic Git tree OID cache (avoids temp index rebuilds & loose objects). */
const dirtyTreeOidCache = new Map<string, string>();
/** Content-hashed dirty worktree -> ephemeral commit OID cache for merge-tree checks. */
const wipCommitOidCache = new Map<string, string>();

function lruCacheSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function buildDirtyPathsContentKey(gitRoot: string, uniqueDirtyPaths: string[]): string | null {
  if (uniqueDirtyPaths.length > 256) return null;
  const hash = createHash("sha256");
  for (const relPath of uniqueDirtyPaths) {
    const full = path.join(gitRoot, relPath);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        hash.update(`L:${relPath}:${fs.readlinkSync(full)}\0`);
      } else if (stat.isDirectory()) {
        hash.update(`D:${relPath}:${stat.mtimeMs}\0`);
      } else if (!stat.isFile()) {
        hash.update(`O:${relPath}:${stat.mode}\0`);
      } else if (stat.size > 256 * 1024) {
        hash.update(`B:${relPath}:${stat.size}:${stat.mtimeMs}:${stat.ino}:${stat.mode & 0o777}\0`);
      } else {
        const bytes = fs.readFileSync(full);
        const contentHash = createHash("sha256").update(bytes).digest("hex");
        hash.update(`F:${relPath}:${stat.mode & 0o111}:${contentHash}\0`);
      }
    } catch {
      hash.update(`M:${relPath}\0`);
    }
  }
  return hash.digest("hex");
}

function hashWorkingEntry(base: string, relPath: string): string {
  const full = path.join(base, relPath);
  try {
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      return `symlink:${fs.readlinkSync(full)}`;
    }
    if (stat.isDirectory()) {
      return "dir";
    }
    if (!stat.isFile()) {
      return "other";
    }
    if (stat.size > MAX_SINGLE_FILE_HASH_BYTES) {
      return `large:${stat.size}:${stat.mtimeMs}`;
    }
    const bytes = fs.readFileSync(full);
    return createHash("sha256").update(bytes).digest("hex");
  } catch {
    return "missing";
  }
}

/**
 * Shared temporary-`GIT_INDEX_FILE` tree builder: seeds from `baseRef`, optionally strips
 * `stripTrackedExcludedDirs`, applies `uniqueDirtyPaths` in chunks with single-path fallback,
 * and returns the resulting Git tree OID without touching the repository's real index.
 */
async function buildTempIndexTreeOid(opts: {
  gitRoot: string;
  writeTreeCwd?: string;
  baseRef: string | null;
  uniqueDirtyPaths: readonly string[];
  stripTrackedExcludedDirs?: readonly string[];
  strict?: boolean;
  tmpPrefix: string;
}): Promise<string | null> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), opts.tmpPrefix));
  const tmpIndex = path.join(tmpDir, "index");
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  const strict = opts.strict === true;
  try {
    if (opts.baseRef) {
      const readRes = await execGit(opts.gitRoot, ["read-tree", opts.baseRef], GIT_TIMEOUT_MS, undefined, env);
      if (readRes.code !== 0) {
        if (strict) {
          throw new MangosteenError("execution_failed", "初始化临时 Git 索引失败，已中止快照以防数据丢失");
        }
        return null;
      }
      if (opts.stripTrackedExcludedDirs && opts.stripTrackedExcludedDirs.length > 0) {
        await execGit(
          opts.gitRoot,
          ["rm", "-r", "--cached", "--ignore-unmatch", "--", ...opts.stripTrackedExcludedDirs],
          GIT_TIMEOUT_MS,
          undefined,
          env,
        );
      }
    }
    for (let i = 0; i < opts.uniqueDirtyPaths.length; i += 100) {
      const chunk = opts.uniqueDirtyPaths.slice(i, i + 100);
      const addRes = await execGit(opts.gitRoot, ["--literal-pathspecs", "add", "-A", "--", ...chunk], 30_000, undefined, env);
      if (addRes.code !== 0) {
        for (const p of chunk) {
          let existsOnDisk = false;
          try {
            fs.lstatSync(path.join(opts.gitRoot, p));
            existsOnDisk = true;
          } catch {
            existsOnDisk = false;
          }
          if (existsOnDisk) {
            const singleRes = await execGit(opts.gitRoot, ["--literal-pathspecs", "add", "-A", "--", p], 30_000, undefined, env);
            if (singleRes.code !== 0) {
              const forceRes = await execGit(opts.gitRoot, ["--literal-pathspecs", "add", "-f", "--", p], 30_000, undefined, env);
              if (forceRes.code !== 0) {
                if (strict) {
                  throw new MangosteenError("execution_failed", `无法快照工作区文件 ${p}，已中止回退以防数据丢失`);
                }
                if (opts.stripTrackedExcludedDirs) return null;
              }
            }
          } else {
            const rmRes = await execGit(
              opts.gitRoot,
              ["--literal-pathspecs", "rm", "--cached", "--ignore-unmatch", "--", p],
              30_000,
              undefined,
              env,
            );
            if (rmRes.code !== 0) {
              if (strict) {
                throw new MangosteenError("execution_failed", `无法快照已删除文件 ${p}，已中止回退以防数据丢失`);
              }
              if (opts.stripTrackedExcludedDirs) return null;
            }
          }
        }
      }
    }
    const writeRes = await execGit(opts.writeTreeCwd ?? opts.gitRoot, ["write-tree"], GIT_TIMEOUT_MS, undefined, env);
    if (writeRes.code !== 0) return null;
    const oid = writeRes.stdout.toString("utf8").trim();
    return GIT_REF_RE.test(oid) ? oid : null;
  } catch (err) {
    if (strict) throw err;
    return null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function resolveExcludedGitDirs(base: string, gitRoot: string): {
  extraExcluded: string[];
  excludedDirs: string[];
} {
  const relBase = base !== gitRoot ? path.relative(gitRoot, base).split(path.sep).join("/") : "";
  const extraExcluded =
    relBase && !relBase.startsWith("..") ? [`${relBase}/.mangosteen`, `${relBase}/.omp/mangosteen`] : [];
  const excludedDirs = [".mangosteen", ".omp/mangosteen", "node_modules", ...extraExcluded];
  return { extraExcluded, excludedDirs };
}

/**
 * Computes a deterministic Git content-tree OID for the working tree (HEAD + dirty/untracked edits,
 * excluding .mangosteen, .omp/mangosteen, and node_modules) without mutating the real index.
 * Identical file contents before and after a WIP commit or history squash produce the exact same tree OID.
 */
async function computeWorkingTreeContentTreeOid(
  base: string,
  gitRoot: string,
  head: string,
  headTreeOid: string,
  entries: Array<{ xy: string; path: string; origPath?: string }>,
): Promise<string | null> {
  const { extraExcluded, excludedDirs } = resolveExcludedGitDirs(base, gitRoot);

  const dirtyPaths: string[] = [];
  for (const entry of entries) {
    if (!isExcludedGitPath(entry.path, extraExcluded)) dirtyPaths.push(entry.path);
    if (entry.origPath && !isExcludedGitPath(entry.origPath, extraExcluded)) dirtyPaths.push(entry.origPath);
  }
  const uniqueDirtyPaths = Array.from(new Set(dirtyPaths)).sort();
  const excludedKey = excludedDirs.join("\0");

  // Fast path: clean working tree with valid HEAD and no tracked mangosteen metadata in HEAD.
  if (head && uniqueDirtyPaths.length === 0) {
    const exclCacheKey = `${gitRoot}\0${head}\0${excludedKey}`;
    let hasTrackedExcluded = trackedExcludedCache.get(exclCacheKey);
    if (hasTrackedExcluded === undefined) {
      const trackedExcluded = await execGit(gitRoot, ["ls-tree", "-d", "--name-only", head, "--", ...excludedDirs]);
      if (trackedExcluded.code === 0) {
        hasTrackedExcluded = trackedExcluded.stdout.toString("utf8").trim().length > 0;
        lruCacheSet(trackedExcludedCache, exclCacheKey, hasTrackedExcluded, TRACKED_EXCLUDED_CACHE_MAX);
      }
    }
    if (hasTrackedExcluded === false) {
      if (headTreeOid && GIT_REF_RE.test(headTreeOid)) return headTreeOid;
      const treeRes = await execGit(gitRoot, ["rev-parse", "--verify", `${head}^{tree}`]);
      if (treeRes.code === 0) {
        const oid = treeRes.stdout.toString("utf8").trim();
        if (GIT_REF_RE.test(oid)) return oid;
      }
    }
  }

  // Content-hashed dirty tree cache: skip temp index rebuild & loose object writes when no dirty file bytes changed.
  const dirtyContentKey = buildDirtyPathsContentKey(gitRoot, uniqueDirtyPaths);
  const dirtyCacheKey = dirtyContentKey ? `${gitRoot}\0${head}\0${excludedKey}\0${dirtyContentKey}` : null;
  if (dirtyCacheKey) {
    const cachedOid = dirtyTreeOidCache.get(dirtyCacheKey);
    if (cachedOid) return cachedOid;
  }

  const oid = await buildTempIndexTreeOid({
    gitRoot,
    baseRef: head || null,
    uniqueDirtyPaths,
    stripTrackedExcludedDirs: excludedDirs,
    tmpPrefix: "mgs-snap-idx-",
  });
  if (oid && dirtyCacheKey) {
    lruCacheSet(dirtyTreeOidCache, dirtyCacheKey, oid, DIRTY_TREE_CACHE_MAX);
  }
  return oid;
}

async function computeGitSnapshotUncached(base: string): Promise<GitSnapshotWithEntries | null> {
  // L4 Fast Snapshot: run repo/toplevel check, HEAD + HEAD^{tree} resolution, and porcelain status in 1 parallel wave.
  let revRes: ExecResult;
  let headRes: ExecResult;
  let statusRes: ExecResult;
  try {
    [revRes, headRes, statusRes] = await Promise.all([
      execGit(base, ["rev-parse", "--is-inside-work-tree", "--show-toplevel"]),
      execGit(base, ["rev-parse", "HEAD", "HEAD^{tree}"]),
      execGit(base, ["status", "--porcelain=v1", "-z", "-uall", "--", ".", ...EXCLUDE_PATHSPECS]),
    ]);
  } catch {
    return null;
  }

  if (revRes.code !== 0) {
    return null;
  }
  const revLines = revRes.stdout.toString("utf8").trim().split(/\r?\n/);
  if (revLines[0]?.trim() !== "true") {
    return null;
  }
  const rawTop = revLines[1]?.trim();
  const gitRoot = rawTop ? canonicalRoot(rawTop) : await resolveGitToplevel(base);
  const headLines = headRes.code === 0 ? headRes.stdout.toString("utf8").trim().split(/\r?\n/) : [];
  const head = headLines[0]?.trim() ?? "";
  const headTreeOid = headLines[1]?.trim() ?? "";
  const entries = statusRes.code === 0 ? parsePorcelainZ(statusRes.stdout) : [];
  entries.sort((a, b) => a.path.localeCompare(b.path));

  const treeOid = await computeWorkingTreeContentTreeOid(base, gitRoot, head, headTreeOid, entries);
  let fingerprint: string;
  if (treeOid) {
    fingerprint = createHash("sha256").update(`tree:${treeOid}\n`).digest("hex");
  } else {
    const hash = createHash("sha256");
    hash.update(`head:${head}\n`);
    for (let i = 0; i < Math.min(entries.length, MAX_HASHED_FILES); i++) {
      const entry = entries[i]!;
      const contentHash = entry.xy[1] === "D" || entry.xy[0] === "D" ? "deleted" : hashWorkingEntry(gitRoot, entry.path);
      hash.update(`${entry.xy}:${entry.path}:${contentHash}\n`);
    }
    if (entries.length > MAX_HASHED_FILES) {
      hash.update(`truncated:${entries.length}`);
    }
    fingerprint = hash.digest("hex");
  }

  return {
    snapshot: {
      head,
      fingerprint,
      dirty: entries.length > 0,
      capturedAt: Date.now(),
    },
    entries,
  };
}

/**
 * Computes the exact same `codeTreeHash` / `fingerprint` format as `observeGitSnapshot`
 * for a committed Git revision (e.g. a landed 3-way merge commit), excluding Mangosteen metadata and node_modules.
 */
export async function computeCommitContentTreeFingerprint(
  repoDir: string,
  commitHash: string,
): Promise<string | null> {
  const base = canonicalRoot(repoDir);
  const gitRoot = await resolveGitToplevel(base);
  const treeRes = await execGit(gitRoot, ["rev-parse", "--verify", `${commitHash}^{tree}`]);
  if (treeRes.code !== 0) return null;
  const headTreeOid = treeRes.stdout.toString("utf8").trim();
  const treeOid = await computeWorkingTreeContentTreeOid(base, gitRoot, commitHash, headTreeOid, []);
  if (!treeOid) return null;
  return createHash("sha256").update(`tree:${treeOid}\n`).digest("hex");
}

/** Captures a content-tree snapshot together with parsed porcelain status entries (avoids duplicate `git status`). */
export async function observeGitSnapshotWithEntries(
  root: string,
  opts: { bypassCoalesce?: boolean } = {},
): Promise<GitSnapshotWithEntries | null> {
  const base = canonicalRoot(root);
  if (opts.bypassCoalesce) {
    return computeGitSnapshotUncached(base);
  }
  const existing = inFlightSnapshots.get(base);
  if (existing) return existing;
  const promise = computeGitSnapshotUncached(base).finally(() => {
    if (inFlightSnapshots.get(base) === promise) {
      inFlightSnapshots.delete(base);
    }
  });
  inFlightSnapshots.set(base, promise);
  return promise;
}

/** Captures a fast, deterministic content-tree workspace snapshot excluding .mangosteen/ metadata (with optional in-flight coalescing). */
export async function observeGitSnapshot(
  root: string,
  opts: { bypassCoalesce?: boolean } = {},
): Promise<BaselineSnapshot | null> {
  const observed = await observeGitSnapshotWithEntries(root, opts);
  return observed ? observed.snapshot : null;
}

/**
 * Lightweight read-only dirty check using the exact same filtered porcelain status as
 * `observeGitSnapshot` / `mergeTaskToMain`, without staging files or writing objects to `.git/objects`.
 */
export async function observeGitDirtyStatus(root: string): Promise<{ dirty: boolean; filesCount: number } | null> {
  const base = canonicalRoot(root);
  let statusRes: ExecResult;
  try {
    statusRes = await execGit(base, ["status", "--porcelain=v1", "-z", "-uall", "--", ".", ...EXCLUDE_PATHSPECS]);
  } catch {
    return null;
  }
  if (statusRes.code !== 0) return null;
  const entries = parsePorcelainZ(statusRes.stdout);
  return {
    dirty: entries.length > 0,
    filesCount: entries.length,
  };
}

/**
 * Captures an in-memory Git tree OID for a worktree including uncommitted & untracked edits
 * (excluding .mangosteen, .omp/mangosteen, and node_modules) without mutating the real index or files.
 * When `opts.strict` is true (e.g. durable rewind backup), fails closed if any dirty path cannot be staged.
 */
export async function captureWorkingTreeTreeOid(
  wtDir: string,
  headRef = "HEAD",
  opts: { strict?: boolean; stripExcludedDirs?: boolean } = {},
): Promise<string> {
  const wt = canonicalRoot(wtDir);
  const strict = opts.strict === true;
  const stripExcludedDirs = opts.stripExcludedDirs === true;
  const [statusRes, headOid, gitRoot] = await Promise.all([
    execGit(wt, ["status", "--porcelain=v1", "-z", "-uall", "--", ".", ...EXCLUDE_PATHSPECS]),
    revParseCommit(wt, headRef),
    resolveGitToplevel(wt),
  ]);
  if (strict && statusRes.code !== 0) {
    throw new MangosteenError("execution_failed", "无法读取工作区状态，已中止快照以防数据丢失");
  }
  const { extraExcluded, excludedDirs } = resolveExcludedGitDirs(wt, gitRoot);
  const entries = statusRes.code === 0 ? parsePorcelainZ(statusRes.stdout) : [];
  const dirtyPaths: string[] = [];
  for (const entry of entries) {
    if (!isExcludedGitPath(entry.path, extraExcluded)) dirtyPaths.push(entry.path);
    if (entry.origPath && !isExcludedGitPath(entry.origPath, extraExcluded)) dirtyPaths.push(entry.origPath);
  }
  const uniquePaths = Array.from(new Set(dirtyPaths)).sort();
  if (uniquePaths.length === 0) {
    return headOid ?? headRef;
  }

  const dirtyContentKey = buildDirtyPathsContentKey(gitRoot, uniquePaths);
  const wipCacheKey =
    !strict && dirtyContentKey
      ? `${gitRoot}\0${headOid ?? headRef}\0${stripExcludedDirs ? excludedDirs.join("\0") : ""}\0${dirtyContentKey}`
      : null;
  if (wipCacheKey) {
    const cachedCommit = wipCommitOidCache.get(wipCacheKey);
    if (cachedCommit) {
      const existsRes = await execGit(wt, ["cat-file", "-e", `${cachedCommit}^{commit}`]).catch(() => null);
      if (existsRes?.code === 0) return cachedCommit;
      wipCommitOidCache.delete(wipCacheKey);
    }
  }

  const treeOid = await buildTempIndexTreeOid({
    gitRoot,
    writeTreeCwd: wt,
    baseRef: headOid ?? headRef,
    uniqueDirtyPaths: uniquePaths,
    ...(stripExcludedDirs ? { stripTrackedExcludedDirs: excludedDirs } : {}),
    strict,
    tmpPrefix: "mgs-git-idx-",
  });
  if (treeOid) {
    const commitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "Mangosteen",
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "mangosteen@local",
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "Mangosteen",
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "mangosteen@local",
    };
    const commitArgs = headOid
      ? ["commit-tree", treeOid, "-p", headOid, "-m", "mgs-wip-snapshot"]
      : ["commit-tree", treeOid, "-m", "mgs-wip-snapshot"];
    const commitRes = await execGit(wt, commitArgs, GIT_TIMEOUT_MS, undefined, commitEnv);
    if (commitRes.code === 0) {
      const commitOid = commitRes.stdout.toString("utf8").trim();
      if (GIT_REF_RE.test(commitOid)) {
        if (wipCacheKey) {
          lruCacheSet(wipCommitOidCache, wipCacheKey, commitOid, WIP_COMMIT_CACHE_MAX);
        }
        return commitOid;
      }
    }
  }
  if (strict) {
    throw new MangosteenError("execution_failed", "生成工作区快照提交对象失败，已中止回退以防数据丢失");
  }
  return headOid ?? headRef;
}
