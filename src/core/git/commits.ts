import { MangosteenError } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import { EXCLUDE_PATHSPECS, GIT_REF_RE, GIT_TIMEOUT_MS, execGit, parsePorcelainZ, resolveGitCommitEnv, resolveGitToplevel } from "./commands.ts";
import { observeGitSnapshot } from "./snapshot.ts";

/** Stages and commits ONLY the specified files using --only so unrelated staged changes are not swept in. */
export async function commitFilesInGit(
  root: string,
  files: string[],
  commitMessage: string,
): Promise<{ commitHash: string; shortHash: string; branch: string | null }> {
  const base = canonicalRoot(root);
  if (files.length === 0) {
    throw new MangosteenError("invalid_input", "请至少选择 1 个要提交的文件", {
      messageKey: "git.errCommitNoFiles",
    });
  }
  const gitRoot = await resolveGitToplevel(base);
  const addRes = await execGit(gitRoot, ["add", "--", ...files], 30_000);
  if (addRes.code !== 0) {
    const msg = addRes.stderr.toString("utf8").trim() || addRes.stdout.toString("utf8").trim();
    throw new MangosteenError("execution_failed", `暂存文件失败: ${msg || "git add 返回非零"}`, {
      messageKey: msg ? "git.errStageFailedDetail" : "git.errStageFailed",
      ...(msg ? { messageParams: { detail: msg } } : {}),
    });
  }

  const commitRes = await execGit(gitRoot, ["commit", "--only", "-F", "-", "--", ...files], 30_000, commitMessage);
  if (commitRes.code !== 0) {
    const msg = commitRes.stderr.toString("utf8").trim() || commitRes.stdout.toString("utf8").trim();
    throw new MangosteenError("execution_failed", `创建 Git 提交失败: ${msg || "git commit 返回非零"}`, {
      messageKey: msg ? "git.errCommitFailedDetail" : "git.errCommitFailed",
      ...(msg ? { messageParams: { detail: msg } } : {}),
    });
  }

  const headRes = await execGit(base, ["rev-parse", "HEAD"]);
  const shortRes = await execGit(base, ["rev-parse", "--short", "HEAD"]);
  const branchRes = await execGit(base, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const commitHash = headRes.code === 0 ? headRes.stdout.toString("utf8").trim() : "";
  const shortHash = shortRes.code === 0 ? shortRes.stdout.toString("utf8").trim() : commitHash.slice(0, 7);
  const rawBranch = branchRes.code === 0 ? branchRes.stdout.toString("utf8").trim() : "";
  const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;
  if (!commitHash) {
    throw new MangosteenError("execution_failed", "提交已创建但无法读取提交哈希", {
      messageKey: "git.errCommitNoHash",
    });
  }
  return { commitHash, shortHash, branch };
}

/** Counts automatic WIP checkpoint commits (`wip(...)`) reachable in `baseRef..headRef`. */
export async function countWipCommitsBetween(root: string, baseRef: string, headRef = "HEAD"): Promise<number> {
  const base = canonicalRoot(root);
  if (!baseRef || baseRef.includes("..") || !GIT_REF_RE.test(baseRef)) return 0;
  try {
    const res = await execGit(base, ["log", "--format=%s", `${baseRef}..${headRef}`]);
    if (res.code !== 0) return 0;
    return res.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => /^wip\(/i.test(line.trim())).length;
  } catch {
    return 0;
  }
}

/**
 * Squashes all commits since `baseRef` plus any non-mangosteen working-tree edits on a sandbox branch
 * into a single clean commit with `commitMessage`, verifying that the content-tree fingerprint is unchanged.
 */
export async function squashBranchCommitsToSingleCommit(
  wtDir: string,
  baseRef: string,
  commitMessage: string,
): Promise<{
  commitHash: string;
  shortHash: string;
  branch: string | null;
  files: string[];
  beforeFingerprint: string | null;
  afterFingerprint: string | null;
  squashedCount: number;
  origHead: string | null;
}> {
  const wt = canonicalRoot(wtDir);
  const beforeSnap = await observeGitSnapshot(wt);
  const origHead = (await getHeadCommitInfo(wt))?.commitHash ?? null;
  const aheadBefore = await countCommitsBetween(wt, baseRef, "HEAD");
  const gitRoot = await resolveGitToplevel(wt);

  const statusRes = await execGit(wt, ["status", "--porcelain=v1", "-z", "-uall", "--", ".", ...EXCLUDE_PATHSPECS]);
  const dirtyEntries = statusRes.code === 0 ? parsePorcelainZ(statusRes.stdout) : [];
  const dirtyPaths = Array.from(
    new Set(
      dirtyEntries
        .flatMap((e) => [e.path, e.origPath ?? ""])
        .filter((p) => p && p !== "node_modules" && !p.startsWith("node_modules/")),
    ),
  );

  // Soft-reset branch back to baseRef so all branch commits + dirty edits stage into 1 clean commit.
  const resetRes = await execGit(wt, ["reset", "--soft", baseRef], 30_000);
  if (resetRes.code !== 0) {
    const msg = resetRes.stderr.toString("utf8").trim() || resetRes.stdout.toString("utf8").trim();
    throw new MangosteenError("execution_failed", `压缩沙箱提交历史失败: ${msg || "git reset --soft 失败"}`);
  }

  try {
    for (let i = 0; i < dirtyPaths.length; i += 100) {
      const chunk = dirtyPaths.slice(i, i + 100);
      const addRes = await execGit(gitRoot, ["--literal-pathspecs", "add", "-A", "--", ...chunk], 30_000);
      if (addRes.code !== 0) {
        const msg = addRes.stderr.toString("utf8").trim() || addRes.stdout.toString("utf8").trim();
        throw new MangosteenError("execution_failed", `暂存压缩提交文件失败: ${msg || "git add 失败"}`);
      }
    }
    // Never include Mangosteen metadata or node_modules in squashed delivery commits.
    await execGit(gitRoot, ["reset", "-q", "HEAD", "--", ".mangosteen", ".omp/mangosteen", "node_modules"], GIT_TIMEOUT_MS).catch(() => null);

    const stagedRes = await execGit(wt, ["diff", "--cached", "--name-only", "-z"]);
    const stagedFiles =
      stagedRes.code === 0
        ? stagedRes.stdout
            .toString("utf8")
            .split("\0")
            .filter(
              (p) =>
                p &&
                p !== "node_modules" &&
                !p.startsWith("node_modules/") &&
                p !== ".mangosteen" &&
                !p.startsWith(".mangosteen/") &&
                p !== ".omp/mangosteen" &&
                !p.startsWith(".omp/mangosteen/"),
            )
        : [];
    if (stagedFiles.length === 0) {
      throw new MangosteenError("invalid_input", "沙箱相对基线没有可压缩交付的代码改动");
    }

    const commitEnv = resolveGitCommitEnv(wt);
    const commitRes = await execGit(wt, ["commit", "--no-verify", "-F", "-"], 30_000, commitMessage, commitEnv);
    if (commitRes.code !== 0) {
      const msg = commitRes.stderr.toString("utf8").trim() || commitRes.stdout.toString("utf8").trim();
      throw new MangosteenError("execution_failed", `创建压缩交付提交失败: ${msg || "git commit 失败"}`);
    }

    const headInfo = await getHeadCommitInfo(wt);
    if (!headInfo) {
      throw new MangosteenError("execution_failed", "压缩提交已创建但无法读取提交哈希");
    }
    const afterSnap = await observeGitSnapshot(wt);
    return {
      commitHash: headInfo.commitHash,
      shortHash: headInfo.shortHash,
      branch: headInfo.branch,
      files: stagedFiles,
      beforeFingerprint: beforeSnap?.fingerprint ?? null,
      afterFingerprint: afterSnap?.fingerprint ?? null,
      squashedCount: aheadBefore,
      origHead,
    };
  } catch (err) {
    if (origHead) {
      await execGit(wt, ["reset", "--soft", origHead], 30_000).catch(() => null);
    }
    throw err;
  }
}

/** Reads current HEAD commit hash, short hash, subject, and branch name. */
export async function getHeadCommitInfo(root: string): Promise<{
  commitHash: string;
  shortHash: string;
  subject: string;
  branch: string | null;
} | null> {
  const base = canonicalRoot(root);
  const [logRes, branchRes] = await Promise.all([
    execGit(base, ["log", "-1", "--format=%H%x00%h%x00%s", "HEAD"]),
    execGit(base, ["rev-parse", "--abbrev-ref", "HEAD"]),
  ]);
  if (logRes.code !== 0) return null;
  const parts = logRes.stdout.toString("utf8").replace(/\r?\n$/, "").split("\0");
  const commitHash = parts[0]?.trim() ?? "";
  if (!commitHash) return null;
  const shortHash = parts[1]?.trim() || commitHash.slice(0, 7);
  const subject = parts[2]?.trim() ?? "";
  const rawBranch = branchRes.code === 0 ? branchRes.stdout.toString("utf8").trim() : "";
  return {
    commitHash,
    shortHash,
    subject,
    branch: rawBranch && rawBranch !== "HEAD" ? rawBranch : null,
  };
}

/** Recent commit subjects on `ref` as delivery-title style samples (WIP checkpoints and merges filtered out). */
export async function listRecentCommitSubjects(root: string, ref = "HEAD", limit = 20): Promise<string[]> {
  const base = canonicalRoot(root);
  if (!ref || ref.includes("..") || !GIT_REF_RE.test(ref)) return [];
  const capped = Number.isFinite(limit) ? Math.min(50, Math.max(1, Math.floor(limit))) : 20;
  try {
    const res = await execGit(base, ["log", `-n${capped}`, "--format=%s", ref]);
    if (res.code !== 0) return [];
    return res.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !/^wip\(/i.test(line) && !/^merge\b/i.test(line));
  } catch {
    return [];
  }
}

/** Counts commits reachable from headRef that are not in baseRef. */
export async function countCommitsBetween(root: string, baseRef: string, headRef = "HEAD"): Promise<number> {
  const base = canonicalRoot(root);
  if (!baseRef || baseRef.includes("..") || !GIT_REF_RE.test(baseRef)) return 0;
  try {
    const res = await execGit(base, ["rev-list", "--count", `${baseRef}..${headRef}`]);
    if (res.code !== 0) return 0;
    const count = Number(res.stdout.toString("utf8").trim());
    return Number.isSafeInteger(count) && count >= 0 ? count : 0;
  } catch {
    return 0;
  }
}

/** Lists non-mangosteen files changed between baseRef and headRef. */
export async function listCommittedFilesBetween(root: string, baseRef: string, headRef = "HEAD"): Promise<string[]> {
  const base = canonicalRoot(root);
  if (!baseRef || baseRef.includes("..") || !GIT_REF_RE.test(baseRef)) return [];
  try {
    const res = await execGit(base, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      `${baseRef}..${headRef}`,
      "--",
      ".",
      ...EXCLUDE_PATHSPECS,
    ]);
    if (res.code !== 0) return [];
    return res.stdout.toString("utf8").split("\0").filter(Boolean);
  } catch {
    return [];
  }
}
