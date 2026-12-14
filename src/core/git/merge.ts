import { canonicalRoot } from "../fs.ts";
import { EXCLUDE_PATHSPECS, GIT_REF_RE, execGit } from "./commands.ts";
import { truncateUtf8 } from "./diff.ts";

export async function isAncestorCommit(repoDir: string, ancestor: string, descendant: string): Promise<boolean> {
  if (!ancestor || !descendant || ancestor.startsWith("-") || descendant.startsWith("-")) return false;
  try {
    const res = await execGit(repoDir, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return res.code === 0;
  } catch {
    return false;
  }
}

/** Returns true when merge commits exist in `fromRef..toRef` (e.g. after syncing main into a feature branch). */
export async function hasMergeCommitsBetween(repoDir: string, fromRef: string, toRef = "HEAD"): Promise<boolean> {
  if (!fromRef || !toRef || fromRef.includes("..") || toRef.includes("..") || fromRef.startsWith("-") || toRef.startsWith("-") || !GIT_REF_RE.test(fromRef)) {
    return true;
  }
  try {
    const res = await execGit(repoDir, ["rev-list", "--merges", "--count", `${fromRef}..${toRef}`]);
    if (res.code !== 0) return true;
    return Number(res.stdout.toString("utf8").trim()) > 0;
  } catch {
    return true;
  }
}

export interface MergeTreeConflictResult {
  clean: boolean;
  conflictFiles: string[];
  unavailable: boolean;
}

/**
 * Runs in-memory 3-way merge conflict detection via `git merge-tree --write-tree` (Git 2.38+)
 * without touching any working tree or index.
 */
export async function inspectMergeTreeConflict(
  repoDir: string,
  options: { baseRef?: string; leftRef: string; rightRef: string },
): Promise<MergeTreeConflictResult> {
  const base = canonicalRoot(repoDir);
  const args = [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "-z",
    "--no-messages",
    ...(options.baseRef ? [`--merge-base=${options.baseRef}`] : []),
    options.leftRef,
    options.rightRef,
  ];
  try {
    const res = await execGit(base, args, 15_000);
    if (res.code === 0) {
      return { clean: true, conflictFiles: [], unavailable: false };
    }
    if (res.code === 1) {
      const tokens = res.stdout.toString("utf8").split("\0");
      // First NUL token is the resulting tree OID; subsequent non-empty tokens are conflicted filenames.
      const files = Array.from(
        new Set(
          tokens
            .slice(1)
            .map((s) => s.trim())
            .filter(
              (s) =>
                s.length > 0 &&
                s !== ".mangosteen" &&
                !s.startsWith(".mangosteen/") &&
                s !== ".omp/mangosteen" &&
                !s.startsWith(".omp/mangosteen/") &&
                s !== "node_modules" &&
                !s.startsWith("node_modules/"),
            ),
        ),
      ).sort();
      if (files.length === 0) {
        return { clean: true, conflictFiles: [], unavailable: false };
      }
      return { clean: false, conflictFiles: files, unavailable: false };
    }
    return { clean: false, conflictFiles: [], unavailable: true };
  } catch {
    return { clean: false, conflictFiles: [], unavailable: true };
  }
}

/** Extracts unmerged diff / conflict marker excerpts from a worktree when a merge is already in progress. */
export async function extractMergeConflictContext(wtDir: string, maxBytes = 6144): Promise<string> {
  const wt = canonicalRoot(wtDir);
  try {
    const res = await execGit(wt, ["diff", "--diff-filter=U", "--", ".", ...EXCLUDE_PATHSPECS]);
    if (res.code !== 0) return "";
    const text = res.stdout.toString("utf8").trim();
    if (!text) return "";
    return truncateUtf8(text, maxBytes).text;
  } catch {
    return "";
  }
}

/**
 * Checks whether all committed changes on `taskRef` have already landed in `targetRef`
 * (including squash-merged or cherry-picked PRs where commit SHAs differ) using in-memory
 * `git merge-tree --write-tree` without touching any working tree or index.
 */
export async function isBranchContentLanded(
  repoDir: string,
  targetRef: string,
  taskRef: string,
): Promise<boolean> {
  if (
    !targetRef ||
    !taskRef ||
    targetRef.startsWith("-") ||
    taskRef.startsWith("-") ||
    !GIT_REF_RE.test(targetRef) ||
    !GIT_REF_RE.test(taskRef)
  ) {
    return false;
  }
  const base = canonicalRoot(repoDir);
  try {
    const targetTreeRes = await execGit(base, ["rev-parse", `${targetRef}^{tree}`], 8_000);
    if (targetTreeRes.code !== 0) return false;
    const targetTree = targetTreeRes.stdout.toString("utf8").trim();
    if (!/^[0-9a-f]{40,64}$/i.test(targetTree)) return false;

    const mergeRes = await execGit(
      base,
      ["merge-tree", "--write-tree", "--no-messages", targetRef, taskRef],
      15_000,
    );
    if (mergeRes.code !== 0) return false;
    const mergedTree = mergeRes.stdout.toString("utf8").trim().split(/\r?\n/)[0]?.trim() ?? "";
    return mergedTree === targetTree;
  } catch {
    return false;
  }
}
