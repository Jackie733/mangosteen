import { MangosteenError } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import { sanitizeOutput, validateGitBranchName, validateGitRemoteName } from "../validate.ts";
import { listGitWorktrees, readCurrentGitBranch } from "./branches.ts";
import { EXCLUDE_PATHSPECS, GIT_REF_RE, execGit, resolveGitCommitEnv, revParseCommit } from "./commands.ts";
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

export interface UncheckedOutBranchMergeResult {
  landedHash: string;
  mode: "fast_forward" | "merge_tree" | "detached_fallback";
  createdLocalBranch: boolean;
}

const ZERO_OID = "0000000000000000000000000000000000000000";

/**
 * Merges `taskHeadOid` into a local branch that is NOT checked out in any worktree without
 * touching or switching the main working tree:
 * - Fast-forward: atomic CAS `git update-ref`
 * - 3-way merge: `git merge-tree --write-tree` + `git commit-tree` + CAS `git update-ref` (Git 2.38+)
 * - Legacy fallback: detached merge inside `fallbackWorktreePath` + CAS `git update-ref`
 */
export async function mergeIntoUncheckedOutBranch(
  repoDir: string,
  options: {
    targetBranch: string;
    taskHeadOid: string;
    commitMessage: string;
    remote?: string;
    fallbackWorktreePath?: string;
    taskId?: string;
  },
): Promise<UncheckedOutBranchMergeResult> {
  const base = canonicalRoot(repoDir);
  const safeTarget = validateGitBranchName(options.targetBranch);
  const safeRemote = validateGitRemoteName(options.remote?.trim() || "origin");
  if (!/^[0-9a-f]{7,64}$/i.test(options.taskHeadOid)) {
    throw new MangosteenError("invalid_input", "无效的任务提交 SHA，无法执行合入");
  }
  const targetRef = `refs/heads/${safeTarget}`;
  const remoteRef = `refs/remotes/${safeRemote}/${safeTarget}`;
  const commitEnv = resolveGitCommitEnv(base);

  // Fail-closed guard: never update a ref via object-layer update-ref if that branch is
  // currently checked out in the main checkout or any active worktree.
  const [currentMainBranch, activeWorktrees] = await Promise.all([
    readCurrentGitBranch(base),
    listGitWorktrees(base, { strict: true }),
  ]);
  if (
    currentMainBranch === safeTarget ||
    activeWorktrees.some((w) => w.branch === safeTarget && !(w.prunable && w.missing))
  ) {
    throw new MangosteenError(
      "conflict",
      `目标分支 ${safeTarget} 当前已在工作区检出，拒绝通过对象层直接更新引用以避免工作区与 HEAD 脱节`,
    );
  }

  const localTip = await revParseCommit(base, targetRef);
  const remoteTip = localTip ? null : await revParseCommit(base, remoteRef);
  const creatingLocalBranch = !localTip;
  const oldTargetOid = localTip ?? remoteTip;

  if (!oldTargetOid) {
    throw new MangosteenError("not_found", `未找到目标分支 ${safeTarget}（本地与 ${safeRemote} 均不存在）`);
  }

  const updateBranchRefCas = async (newOid: string, reflogMsg: string) => {
    const expectedOld = creatingLocalBranch ? ZERO_OID : oldTargetOid;
    const upd = await execGit(
      base,
      ["update-ref", "-m", reflogMsg, targetRef, newOid, expectedOld],
      15_000,
      undefined,
      commitEnv,
    );
    if (upd.code !== 0) {
      const detail = sanitizeOutput(upd.stderr.toString("utf8").trim() || upd.stdout.toString("utf8").trim(), 400).text;
      throw new MangosteenError(
        "revision_conflict",
        `目标分支 ${safeTarget} 在合入期间已发生变更，请重试合入${detail ? `：${detail}` : ""}`,
      );
    }
    if (creatingLocalBranch && remoteTip) {
      await execGit(
        base,
        ["branch", `--set-upstream-to=${safeRemote}/${safeTarget}`, safeTarget],
        10_000,
        undefined,
        commitEnv,
      ).catch(() => {});
    }
  };

  // Path 1: Fast-forward via atomic CAS update-ref.
  if (await isAncestorCommit(base, oldTargetOid, options.taskHeadOid)) {
    await updateBranchRefCas(
      options.taskHeadOid,
      `mangosteen: ff ${options.taskId ?? "task"} -> ${safeTarget}`,
    );
    return {
      landedHash: options.taskHeadOid,
      mode: "fast_forward",
      createdLocalBranch: creatingLocalBranch,
    };
  }

  // Path 2: In-memory 3-way merge using Git 2.38+ `merge-tree --write-tree` + `commit-tree`.
  const mtRes = await execGit(
    base,
    ["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", oldTargetOid, options.taskHeadOid],
    20_000,
    undefined,
    commitEnv,
  );
  if (mtRes.code === 0) {
    const tokens = mtRes.stdout.toString("utf8").split("\0");
    const treeOid = (tokens[0] ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
    if (!/^[0-9a-f]{40,64}$/i.test(treeOid)) {
      throw new MangosteenError("execution_failed", "对象层合并返回的 Tree OID 无效");
    }
    const commitRes = await execGit(
      base,
      ["commit-tree", treeOid, "-p", oldTargetOid, "-p", options.taskHeadOid, "-F", "-"],
      15_000,
      `${options.commitMessage.trim()}\n`,
      commitEnv,
    );
    if (commitRes.code !== 0) {
      const detail = sanitizeOutput(commitRes.stderr.toString("utf8").trim(), 400).text;
      throw new MangosteenError("execution_failed", `生成合入提交失败${detail ? `：${detail}` : ""}`);
    }
    const mergeCommitOid = commitRes.stdout.toString("utf8").trim();
    if (!/^[0-9a-f]{40,64}$/i.test(mergeCommitOid)) {
      throw new MangosteenError("execution_failed", "生成合入提交返回的 Commit OID 无效");
    }
    await updateBranchRefCas(
      mergeCommitOid,
      `mangosteen: merge ${options.taskId ?? "task"} -> ${safeTarget}`,
    );
    return {
      landedHash: mergeCommitOid,
      mode: "merge_tree",
      createdLocalBranch: creatingLocalBranch,
    };
  }

  if (mtRes.code === 1) {
    const tokens = mtRes.stdout.toString("utf8").split("\0");
    const conflictFiles = Array.from(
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
    const fileHint =
      conflictFiles.length > 0
        ? `（冲突文件：${conflictFiles.slice(0, 6).join(", ")}${
            conflictFiles.length > 6 ? ` 等共 ${conflictFiles.length} 个` : ""
          }）`
        : "";
    throw new MangosteenError(
      "conflict",
      `合入 ${safeTarget} 存在冲突${fileHint}，未改写当前任务分支。建议先同步 ${safeTarget} 并在对话中让 Agent 解决冲突。`,
    );
  }

  // Path 3: Fallback for older Git (< 2.38) where `merge-tree --write-tree` is unavailable.
  // Performs detached merge inside the task's own worktree so the main directory stays untouched.
  if (options.fallbackWorktreePath) {
    const wt = canonicalRoot(options.fallbackWorktreePath);
    const wtEnv = resolveGitCommitEnv(wt);
    const prevRef = await execGit(wt, ["symbolic-ref", "--short", "HEAD"]).catch(() => null);
    const prevBranch = prevRef && prevRef.code === 0 ? prevRef.stdout.toString("utf8").trim() : null;
    try {
      const detachRes = await execGit(wt, ["checkout", "--detach", oldTargetOid], 15_000, undefined, wtEnv);
      if (detachRes.code !== 0) {
        throw new MangosteenError("execution_failed", `无法在任务沙箱内准备合入基线 ${safeTarget}`);
      }
      const mergeRes = await execGit(
        wt,
        ["merge", "--no-ff", "-m", options.commitMessage.trim(), options.taskHeadOid],
        20_000,
        undefined,
        wtEnv,
      );
      if (mergeRes.code !== 0) {
        await execGit(wt, ["merge", "--abort"]).catch(() => {});
        if (prevBranch) {
          await execGit(wt, ["checkout", prevBranch], 15_000, undefined, wtEnv).catch(() => {});
        }
        const detail = sanitizeOutput(mergeRes.stderr.toString("utf8").trim() || mergeRes.stdout.toString("utf8").trim(), 400).text;
        throw new MangosteenError(
          "conflict",
          `合入 ${safeTarget} 遇到冲突，已自动中止合并。建议先同步 ${safeTarget} 后重试${detail ? `：${detail}` : ""}`,
        );
      }
      const landedHash = await revParseCommit(wt, "HEAD");
      if (!landedHash) {
        throw new MangosteenError("execution_failed", "未能读取合入后的提交 SHA");
      }
      await updateBranchRefCas(
        landedHash,
        `mangosteen: merge ${options.taskId ?? "task"} -> ${safeTarget}`,
      );
      return {
        landedHash,
        mode: "detached_fallback",
        createdLocalBranch: creatingLocalBranch,
      };
    } catch (err) {
      if (prevBranch) {
        await execGit(wt, ["checkout", prevBranch], 15_000, undefined, wtEnv).catch(() => {});
      }
      throw err;
    }
  }

  const detail = sanitizeOutput(mtRes.stderr.toString("utf8").trim(), 400).text;
  throw new MangosteenError(
    "execution_failed",
    `当前 Git 版本不支持对象层合入 ${safeTarget}${detail ? `：${detail}` : ""}`,
  );
}
