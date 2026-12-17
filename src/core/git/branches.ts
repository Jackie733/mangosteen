import { MangosteenError, type StructuredMessageRef } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import { sanitizeOutput, validateGitBranchName, validateGitRemoteName } from "../validate.ts";
import { execGit, revParseCommit } from "./commands.ts";
import { countCommitsBetween } from "./commits.ts";
import { isAncestorCommit } from "./merge.ts";
import { inspectWorkingTreeForDelivery } from "./snapshot.ts";

/** Reads the configured URL of a Git remote (defaults to origin), or null if unavailable. */
export async function getGitRemoteUrl(root: string, remote = "origin"): Promise<string | null> {
  const base = canonicalRoot(root);
  const safeRemote = validateGitRemoteName(remote);
  try {
    const res = await execGit(base, ["remote", "get-url", "--", safeRemote]);
    if (res.code !== 0) return null;
    const url = res.stdout.toString("utf8").trim();
    return url || null;
  } catch {
    return null;
  }
}

/** Reads the currently checked-out branch name in root (including unborn repos), or null if detached or non-Git. */
export async function readCurrentGitBranch(root: string): Promise<string | null> {
  const base = canonicalRoot(root);
  try {
    const sym = await execGit(base, ["symbolic-ref", "--short", "HEAD"]);
    if (sym.code === 0) {
      const name = sym.stdout.toString("utf8").trim();
      if (name) return name;
    }
    const cur = await execGit(base, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (cur.code === 0) {
      const name = cur.stdout.toString("utf8").trim();
      if (name && name !== "HEAD") return name;
    }
  } catch {
    // Ignore git inspection failures.
  }
  return null;
}

/** Resolves the repository's default base branch from origin/HEAD or common branch names. */
export async function resolveDefaultBaseBranch(
  root: string,
  remote = "origin",
  options: { allowCurrentBranch?: boolean } = {},
): Promise<string | null> {
  const base = canonicalRoot(root);
  const safeRemote = validateGitRemoteName(remote);
  try {
    const [sym, refsRes, cur] = await Promise.all([
      execGit(base, ["symbolic-ref", `refs/remotes/${safeRemote}/HEAD`]),
      execGit(base, [
        "for-each-ref",
        "--format=%(refname)",
        `refs/remotes/${safeRemote}/main`,
        `refs/remotes/${safeRemote}/master`,
        "refs/heads/main",
        "refs/heads/master",
      ]),
      options.allowCurrentBranch === false
        ? Promise.resolve({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
        : execGit(base, ["rev-parse", "--abbrev-ref", "HEAD"]),
    ]);
    if (sym.code === 0) {
      const ref = sym.stdout.toString("utf8").trim();
      const prefix = `refs/remotes/${safeRemote}/`;
      if (ref.startsWith(prefix)) {
        const name = ref.slice(prefix.length).trim();
        if (name) return name;
      }
    }
    if (refsRes.code === 0) {
      const present = new Set(refsRes.stdout.toString("utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
      for (const candidate of ["main", "master"]) {
        if (present.has(`refs/remotes/${safeRemote}/${candidate}`)) return candidate;
      }
      for (const candidate of ["main", "master"]) {
        if (present.has(`refs/heads/${candidate}`)) return candidate;
      }
    }
    if (options.allowCurrentBranch === false) return null;
    if (cur.code === 0) {
      const name = cur.stdout.toString("utf8").trim();
      if (name && name !== "HEAD") return name;
    }
  } catch {
    // Ignore git inspection failures.
  }
  return null;
}

/** Creates and checks out a feature branch at current HEAD, or switches to it if already at HEAD. */
export async function createFeatureBranchAtHead(root: string, branchName: string): Promise<string> {
  const base = canonicalRoot(root);
  const safeBranch = validateGitBranchName(branchName);
  const curRes = await execGit(base, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const curBranch = curRes.code === 0 ? curRes.stdout.toString("utf8").trim() : "";
  if (curBranch === safeBranch) return safeBranch;

  const exists = await execGit(base, ["rev-parse", "--verify", `refs/heads/${safeBranch}`]);
  if (exists.code === 0) {
    throw new MangosteenError("revision_conflict", `本地分支 ${safeBranch} 已存在，请换用其他分支名或先切换过去`, {
      messageKey: "git.errBranchExists",
      messageParams: { branch: safeBranch },
    });
  }
  const createRes = await execGit(base, ["checkout", "-b", safeBranch], 15_000);
  if (createRes.code !== 0) {
    const msg = sanitizeOutput(createRes.stderr.toString("utf8").trim() || createRes.stdout.toString("utf8").trim(), 512).text;
    throw new MangosteenError("execution_failed", `创建分支 ${safeBranch} 失败: ${msg || "git checkout -b 返回非零"}`, {
      messageKey: msg ? "git.errCreateBranchFailedDetail" : "git.errCreateBranchFailed",
      messageParams: msg ? { branch: safeBranch, detail: msg } : { branch: safeBranch },
    });
  }
  return safeBranch;
}

/** Pushes branchName to remote (defaults to origin) with upstream tracking. */
export async function pushBranchToRemote(
  root: string,
  branchName: string,
  remote = "origin",
  options: { forceWithLease?: boolean } = {},
): Promise<void> {
  const base = canonicalRoot(root);
  const safeRemote = validateGitRemoteName(remote);
  const safeBranch = validateGitBranchName(branchName);
  const remoteUrl = await getGitRemoteUrl(base, safeRemote);
  if (!remoteUrl) {
    throw new MangosteenError("invalid_input", `未配置远程仓库 ${safeRemote}，无法执行推送`);
  }
  const args = options.forceWithLease
    ? ["push", "--force-with-lease", "-u", "--", safeRemote, safeBranch]
    : ["push", "-u", "--", safeRemote, safeBranch];
  const res = await execGit(base, args, 60_000);
  if (res.code !== 0) {
    const raw = res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim();
    const msg = sanitizeOutput(raw, 800).text;
    throw new MangosteenError("execution_failed", `推送分支 ${safeBranch} 至 ${safeRemote} 失败: ${msg || "git push 返回非零"}`, {
      messageKey: msg ? "git.errPushFailedDetail" : "git.errPushFailed",
      messageParams: msg ? { branch: safeBranch, remote: safeRemote, detail: msg } : { branch: safeBranch, remote: safeRemote },
    });
  }
}

const inFlightRemoteFetches = new Map<string, Promise<{ ok: boolean; error?: string }>>();

/** Fetches remote tracking ref `<remote>/<branchName>` without modifying any working tree. */
export async function fetchRemoteBranch(
  root: string,
  branchName: string,
  remote = "origin",
  timeoutMs = 15_000,
): Promise<{ ok: boolean; error?: string }> {
  const base = canonicalRoot(root);
  const safeRemote = validateGitRemoteName(remote);
  const safeBranch = validateGitBranchName(branchName);
  const key = `${base}\0${safeRemote}\0${safeBranch}`;
  const existing = inFlightRemoteFetches.get(key);
  if (existing) return existing;

  const task = (async () => {
    try {
      const remoteUrl = await getGitRemoteUrl(base, safeRemote);
      if (!remoteUrl) return { ok: false, error: "no remote" };
      const res = await execGit(base, ["fetch", "--", safeRemote, safeBranch], timeoutMs);
      if (res.code !== 0) {
        return { ok: false, error: sanitizeOutput(res.stderr.toString("utf8").trim(), 400).text || "git fetch failed" };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  })().finally(() => {
    if (inFlightRemoteFetches.get(key) === task) {
      inFlightRemoteFetches.delete(key);
    }
  });
  inFlightRemoteFetches.set(key, task);
  return task;
}

export interface TargetMainRefInfo {
  baseBranch: string;
  refName: string;
  oid: string;
  localOid: string | null;
  remoteOid: string | null;
  remoteAheadCount: number;
}

/**
 * Resolves the freshest main integration target across local baseBranch (or HEAD) and origin/<baseBranch>,
 * allowing isolated worktrees to track origin/<baseBranch> even when the main checkout is dirty or on another branch.
 */
export async function resolveTargetMainRef(
  root: string,
  preferredBaseBranch?: string | null,
  remote = "origin",
): Promise<TargetMainRefInfo | null> {
  const base = canonicalRoot(root);
  const baseBranch = preferredBaseBranch?.trim() || (await resolveDefaultBaseBranch(base, remote)) || "main";
  const [headOid, localBranchOid, remoteBranchOid] = await Promise.all([
    revParseCommit(base, "HEAD"),
    revParseCommit(base, `refs/heads/${baseBranch}`),
    revParseCommit(base, `refs/remotes/${remote}/${baseBranch}`),
  ]);

  const localOid = localBranchOid ?? headOid;
  if (!localOid && !remoteBranchOid) return null;

  let refName = localBranchOid ? `refs/heads/${baseBranch}` : "HEAD";
  let oid = localOid ?? remoteBranchOid!;
  let remoteAheadCount = 0;

  if (remoteBranchOid && localOid && remoteBranchOid !== localOid) {
    const [ahead, isAnc] = await Promise.all([
      countCommitsBetween(base, localOid, remoteBranchOid),
      isAncestorCommit(base, localOid, remoteBranchOid),
    ]);
    remoteAheadCount = ahead;
    if (remoteAheadCount > 0 && isAnc) {
      refName = `${remote}/${baseBranch}`;
      oid = remoteBranchOid;
    }
  } else if (remoteBranchOid && !localOid) {
    refName = `${remote}/${baseBranch}`;
    oid = remoteBranchOid;
  }

  return {
    baseBranch,
    refName,
    oid,
    localOid: localOid ?? null,
    remoteOid: remoteBranchOid ?? null,
    remoteAheadCount,
  };
}

/** Checks local remote-tracking ref for divergence (e.g. stale remote branch from an earlier PR attempt). */
export async function inspectRemoteBranchDivergence(
  root: string,
  branchName: string,
  remote = "origin",
): Promise<{ remoteBranchExists: boolean; behindRemoteCount: number; diverged: boolean }> {
  const base = canonicalRoot(root);
  try {
    const safeBranch = validateGitBranchName(branchName);
    const remoteOid = await revParseCommit(base, `refs/remotes/${remote}/${safeBranch}`);
    if (!remoteOid) {
      return { remoteBranchExists: false, behindRemoteCount: 0, diverged: false };
    }
    const localOid = (await revParseCommit(base, `refs/heads/${safeBranch}`)) ?? (await revParseCommit(base, "HEAD"));
    if (!localOid) {
      return { remoteBranchExists: true, behindRemoteCount: 0, diverged: false };
    }
    if (remoteOid === localOid) {
      return { remoteBranchExists: true, behindRemoteCount: 0, diverged: false };
    }
    const behindRemoteCount = await countCommitsBetween(base, localOid, remoteOid);
    const isFf = await isAncestorCommit(base, remoteOid, localOid);
    return {
      remoteBranchExists: true,
      behindRemoteCount,
      diverged: behindRemoteCount > 0 && !isFf,
    };
  } catch {
    return { remoteBranchExists: false, behindRemoteCount: 0, diverged: false };
  }
}

/** Safely fetches and fast-forwards targetBranch in root only when root is clean and on targetBranch. */
export async function fetchAndFastForwardBranch(
  root: string,
  targetBranch: string,
  remote = "origin",
): Promise<{ updated: boolean; reason: string | null; reasonRef?: StructuredMessageRef }> {
  const base = canonicalRoot(root);
  const safeBranch = validateGitBranchName(targetBranch);
  const tree = await inspectWorkingTreeForDelivery(base);
  if (!tree.isGitRepo) {
    return {
      updated: false,
      reason: "主目录不是 Git 仓库",
      reasonRef: { key: "git.ff.notGitRepo" },
    };
  }
  if (tree.branch !== safeBranch) {
    const current = tree.branch ?? "HEAD";
    return {
      updated: false,
      reason: `主仓库当前位于分支 ${current}（非 ${safeBranch}），已保留主仓库现状`,
      reasonRef: { key: "git.ff.branchMismatch", params: { current, target: safeBranch } },
    };
  }
  if (tree.dirty) {
    return {
      updated: false,
      reason: "主仓库存在未提交改动，已跳过自动快进合并，请手工执行 git pull",
      reasonRef: { key: "git.ff.dirtyWorktree" },
    };
  }
  const fetchRes = await execGit(base, ["fetch", remote, safeBranch], 30_000);
  if (fetchRes.code !== 0) {
    const msg = sanitizeOutput(fetchRes.stderr.toString("utf8").trim(), 400).text;
    return {
      updated: false,
      reason: `git fetch 失败: ${msg || "未知错误"}`,
      reasonRef: msg ? { key: "git.ff.fetchFailedDetail", params: { detail: msg } } : { key: "git.ff.fetchFailed" },
    };
  }
  const ffRes = await execGit(base, ["merge", "--ff-only", `${remote}/${safeBranch}`], 20_000);
  if (ffRes.code !== 0) {
    const msg = sanitizeOutput(ffRes.stderr.toString("utf8").trim(), 400).text;
    return {
      updated: false,
      reason: `无法快进合并 ${remote}/${safeBranch}: ${msg || "存在分叉提交"}`,
      reasonRef: msg
        ? { key: "git.ff.mergeFailedDetail", params: { remote, branch: safeBranch, detail: msg } }
        : { key: "git.ff.mergeFailed", params: { remote, branch: safeBranch } },
    };
  }
  return { updated: true, reason: null };
}
