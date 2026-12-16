import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalRoot } from "../fs.ts";
import { EXCLUDE_PATHSPECS, execGit, parsePorcelainZ, resolveGitToplevel } from "./commands.ts";

const MAX_OVERLAY_ENTRIES = 1000;
const MAX_OVERLAY_FILE_HASH_BYTES = 2 * 1024 * 1024;
const MAX_SYNC_REFLOG_DELTA = 20;

const PURE_FAST_FORWARD_RE = /^(?:pull|merge)\b[^:]*:\s*Fast-forward$/i;
const PURE_CHECKOUT_RE = /^checkout:\s*moving from\b/i;
const PURE_RESET_RE = /^reset:\s*moving to\b/i;

export interface GitSyncBaseline {
  head: string;
  reflogCount: number;
  dirtyOverlayHash: string | null;
}

function isExcludedOverlayPath(relPath: string): boolean {
  if (!relPath || relPath.endsWith("/")) return true;
  if (relPath === "node_modules" || relPath.startsWith("node_modules/")) return true;
  if (relPath === ".mangosteen" || relPath.startsWith(".mangosteen/")) return true;
  if (relPath === ".omp/mangosteen" || relPath.startsWith(".omp/mangosteen/")) return true;
  return false;
}

function hashUntrackedFile(gitRoot: string, relPath: string): string {
  const full = path.join(gitRoot, relPath);
  try {
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) return `symlink:${fs.readlinkSync(full)}`;
    if (stat.isDirectory()) return "dir";
    if (!stat.isFile()) return "other";
    if (stat.size > MAX_OVERLAY_FILE_HASH_BYTES) {
      return `large:${stat.size}:${stat.mtimeMs}`;
    }
    return createHash("sha256").update(fs.readFileSync(full)).digest("hex");
  } catch {
    return "missing";
  }
}

/**
 * Computes a deterministic hash of uncommitted working-tree changes relative to HEAD
 * (staged/unstaged tracked diff + untracked file contents, excluding `.mangosteen/` and `node_modules/`).
 * Returns `"clean"` when there are no uncommitted changes, or `null` on error/overflow (fail-closed).
 */
export async function computeDirtyOverlayHash(codeRoot: string): Promise<string | null> {
  const base = canonicalRoot(codeRoot);
  try {
    const statusRes = await execGit(base, [
      "status",
      "--porcelain=v1",
      "-z",
      "-uall",
      "--",
      ".",
      ...EXCLUDE_PATHSPECS,
    ]);
    if (statusRes.code !== 0) return null;
    const entries = parsePorcelainZ(statusRes.stdout).filter((e) => !isExcludedOverlayPath(e.path));
    if (entries.length === 0) return "clean";
    if (entries.length > MAX_OVERLAY_ENTRIES) return null;
    entries.sort((a, b) => a.path.localeCompare(b.path));

    const hasTracked = entries.some((e) => e.xy !== "??");
    const hasStaged = entries.some((e) => e.xy[0] !== " " && e.xy[0] !== "?");
    const hasUntracked = entries.some((e) => e.xy === "??");

    const [gitRoot, diffHeadRes, diffCachedRes] = await Promise.all([
      hasUntracked ? resolveGitToplevel(base) : Promise.resolve(base),
      hasTracked ? execGit(base, ["diff", "--binary", "HEAD", "--", ".", ...EXCLUDE_PATHSPECS]) : Promise.resolve(null),
      hasStaged
        ? execGit(base, ["diff", "--binary", "--cached", "HEAD", "--", ".", ...EXCLUDE_PATHSPECS])
        : Promise.resolve(null),
    ]);

    if (diffHeadRes && diffHeadRes.code !== 0) return null;
    if (diffCachedRes && diffCachedRes.code !== 0) return null;

    const hash = createHash("sha256");
    for (const entry of entries) {
      hash.update(`${entry.xy}\0${entry.path}\0${entry.origPath ?? ""}\0`);
      if (entry.xy === "??") {
        hash.update(`untracked:${hashUntrackedFile(gitRoot, entry.path)}\0`);
      }
    }
    if (diffHeadRes) {
      hash.update("diff-head\0");
      hash.update(diffHeadRes.stdout);
      hash.update("\0");
    }
    if (diffCachedRes) {
      hash.update("diff-cached\0");
      hash.update(diffCachedRes.stdout);
      hash.update("\0");
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

/**
 * Captures lightweight pre-run Git HEAD, reflog depth, and uncommitted overlay fingerprint
 * so post-run automation can distinguish pure upstream syncs / branch switches from authored edits.
 */
export async function captureGitSyncBaseline(codeRoot: string): Promise<GitSyncBaseline | null> {
  const base = canonicalRoot(codeRoot);
  try {
    const [headRes, reflogRes, dirtyOverlayHash] = await Promise.all([
      execGit(base, ["rev-parse", "--verify", "HEAD"]),
      execGit(base, ["rev-list", "-g", "--count", "HEAD"]),
      computeDirtyOverlayHash(base),
    ]);
    if (headRes.code !== 0 || reflogRes.code !== 0) return null;
    const head = headRes.stdout.toString("utf8").trim();
    const reflogCount = Number.parseInt(reflogRes.stdout.toString("utf8").trim(), 10);
    if (!head || !Number.isInteger(reflogCount) || reflogCount < 0) return null;
    return { head, reflogCount, dirtyOverlayHash };
  } catch {
    return null;
  }
}

/**
 * Returns true ONLY when the turn's tree change came exclusively from a pure Git sync/navigation
 * operation (e.g. fast-forward `git pull` / `git merge --ff-only`, `git checkout`/`switch`, or
 * `git reset` to a remote-tracking commit) with zero net working-tree edits and zero locally
 * authored commits/merges/rebases in the HEAD reflog. Fails closed (`false`) whenever uncertain.
 */
export async function isPureGitSyncAfterTurn(
  codeRoot: string,
  before: GitSyncBaseline | null | undefined,
  afterHead: string | null,
): Promise<boolean> {
  if (!before || !afterHead || afterHead === before.head) return false;
  if (before.dirtyOverlayHash === null) return false;

  const base = canonicalRoot(codeRoot);
  try {
    const [dirtyOverlayAfter, reflogRes] = await Promise.all([
      computeDirtyOverlayHash(base),
      execGit(base, ["rev-list", "-g", "--count", "HEAD"]),
    ]);
    if (dirtyOverlayAfter === null || dirtyOverlayAfter !== before.dirtyOverlayHash) return false;
    if (reflogRes.code !== 0) return false;

    const reflogCountAfter = Number.parseInt(reflogRes.stdout.toString("utf8").trim(), 10);
    const delta = reflogCountAfter - before.reflogCount;
    if (!Number.isInteger(delta) || delta <= 0 || delta > MAX_SYNC_REFLOG_DELTA) return false;

    const fetchCount = before.reflogCount > 0 ? delta + 1 : delta;
    const logRes = await execGit(base, [
      "log",
      "-g",
      "--format=%H%x00%gs",
      "-n",
      String(fetchCount),
      "HEAD",
    ]);
    if (logRes.code !== 0) return false;

    const lines = logRes.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    if (lines.length !== fetchCount) return false;

    const parsed = lines.map((line) => {
      const sep = line.indexOf("\0");
      return {
        hash: sep >= 0 ? line.slice(0, sep) : line,
        subject: sep >= 0 ? line.slice(sep + 1) : "",
      };
    });

    if (parsed[0]?.hash !== afterHead) return false;
    if (before.reflogCount > 0 && parsed[delta]?.hash !== before.head) return false;

    const newEntries = parsed.slice(0, delta);
    let needsRemoteProvenance = false;
    for (const entry of newEntries) {
      if (PURE_CHECKOUT_RE.test(entry.subject)) continue;
      if (PURE_FAST_FORWARD_RE.test(entry.subject) || PURE_RESET_RE.test(entry.subject)) {
        needsRemoteProvenance = true;
        continue;
      }
      // Any commit, amend, non-ff merge, rebase, cherry-pick, revert, etc. disqualifies pure sync.
      return false;
    }

    if (needsRemoteProvenance) {
      const remoteRes = await execGit(base, [
        "for-each-ref",
        "--contains",
        afterHead,
        "--count=1",
        "refs/remotes/",
      ]);
      if (remoteRes.code !== 0 || remoteRes.stdout.toString("utf8").trim().length === 0) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}
