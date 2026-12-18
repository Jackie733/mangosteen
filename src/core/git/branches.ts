import * as fs from "node:fs";
import * as path from "node:path";
import { withCodeRootLock } from "../code_lock.ts";
import { MangosteenError, type StructuredMessageRef } from "../errors.ts";
import { canonicalRoot } from "../fs.ts";
import { isGeneralWorkspace } from "../general_workspace.ts";
import { isProjectInitialized, readProjectMetaOrNull, readTaskIndex } from "../task_store.ts";
import type { BranchRefSource, ProjectBranchItem, ProjectBranchesResponse } from "../types.ts";
import { sanitizeOutput, validateGitBranchName, validateGitRemoteName } from "../validate.ts";
import { execGit, resolveGitCommitEnv, revParseCommit } from "./commands.ts";
import { countCommitsBetween } from "./commits.ts";
import { isAncestorCommit } from "./merge.ts";
import { inspectWorkingTreeForDelivery, observeGitDirtyStatus } from "./snapshot.ts";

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

/** Pushes branchName (or an exact pinned commitHash onto refs/heads/branchName) to remote with upstream tracking. */
export async function pushBranchToRemote(
  root: string,
  branchName: string,
  remote = "origin",
  options: { forceWithLease?: boolean; commitHash?: string } = {},
): Promise<void> {
  const base = canonicalRoot(root);
  const safeRemote = validateGitRemoteName(remote);
  const safeBranch = validateGitBranchName(branchName);
  const remoteUrl = await getGitRemoteUrl(base, safeRemote);
  if (!remoteUrl) {
    throw new MangosteenError("invalid_input", `未配置远程仓库 ${safeRemote}，无法执行推送`);
  }
  const pinnedCommit = options.commitHash?.trim();
  if (pinnedCommit && !/^[0-9a-f]{7,64}$/i.test(pinnedCommit)) {
    throw new MangosteenError("invalid_input", `无效的提交哈希: ${pinnedCommit}`);
  }
  const refspec = pinnedCommit ? `${pinnedCommit}:refs/heads/${safeBranch}` : safeBranch;
  // Explicit commit OID refspecs cannot use `-u` (no local branch source), so set upstream best-effort afterward.
  const args = pinnedCommit
    ? options.forceWithLease
      ? ["push", "--force-with-lease", "--", safeRemote, refspec]
      : ["push", "--", safeRemote, refspec]
    : options.forceWithLease
      ? ["push", "--force-with-lease", "-u", "--", safeRemote, refspec]
      : ["push", "-u", "--", safeRemote, refspec];
  const res = await execGit(base, args, 60_000);
  if (res.code !== 0) {
    const raw = res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim();
    const msg = sanitizeOutput(raw, 800).text;
    throw new MangosteenError("execution_failed", `推送分支 ${safeBranch} 至 ${safeRemote} 失败: ${msg || "git push 返回非零"}`, {
      messageKey: msg ? "git.errPushFailedDetail" : "git.errPushFailed",
      messageParams: msg ? { branch: safeBranch, remote: safeRemote, detail: msg } : { branch: safeBranch, remote: safeRemote },
    });
  }
  if (pinnedCommit) {
    await execGit(base, ["branch", `--set-upstream-to=${safeRemote}/${safeBranch}`, safeBranch], 10_000).catch(() => {});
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

export interface GitWorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  isMain: boolean;
  detached: boolean;
  bare: boolean;
  prunable: boolean;
  missing: boolean;
}

/**
 * Parses `git worktree list --porcelain` into normalized worktree entries.
 * Resilient to stale/prunable worktree registrations whose directory was manually deleted.
 * When `strict: true`, fails closed by throwing if `git worktree list` itself fails.
 */
export async function listGitWorktrees(
  root: string,
  opts: { strict?: boolean } = {},
): Promise<GitWorktreeEntry[]> {
  const base = canonicalRoot(root);
  try {
    const res = await execGit(base, ["worktree", "list", "--porcelain"]);
    if (res.code !== 0) {
      if (opts.strict) {
        const detail = sanitizeOutput(res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim(), 400).text;
        throw new MangosteenError(
          "execution_failed",
          `无法读取 Git Worktree 拓扑状态${detail ? `：${detail}` : ""}`,
        );
      }
      return [];
    }
    const raw = res.stdout.toString("utf8");
    const blocks = raw.split(/\r?\n\r?\n/);
    const entries: GitWorktreeEntry[] = [];
    for (const block of blocks) {
      const lines = block
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length === 0) continue;
      let wtPath: string | null = null;
      let head: string | null = null;
      let branch: string | null = null;
      let detached = false;
      let bare = false;
      let prunable = false;
      let missing = false;
      for (const line of lines) {
        if (line.startsWith("worktree ")) {
          const rawPath = line.slice("worktree ".length).trim();
          if (rawPath) {
            if (fs.existsSync(rawPath)) {
              try {
                wtPath = canonicalRoot(rawPath);
              } catch {
                wtPath = path.resolve(rawPath);
                missing = true;
              }
            } else {
              wtPath = path.resolve(rawPath);
              missing = true;
            }
          }
        } else if (line.startsWith("HEAD ")) {
          const sha = line.slice("HEAD ".length).trim();
          head = /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
        } else if (line.startsWith("branch ")) {
          const ref = line.slice("branch ".length).trim();
          branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref || null;
        } else if (line === "detached") {
          detached = true;
        } else if (line === "bare") {
          bare = true;
        } else if (line === "prunable" || line.startsWith("prunable ")) {
          prunable = true;
        }
      }
      if (!wtPath) continue;
      entries.push({
        path: wtPath,
        head,
        branch,
        isMain: wtPath === base,
        detached,
        bare,
        prunable,
        missing,
      });
    }
    return entries;
  } catch (err) {
    if (opts.strict) {
      if (err instanceof MangosteenError) throw err;
      throw new MangosteenError(
        "execution_failed",
        `无法读取 Git Worktree 拓扑状态：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return [];
  }
}

interface ParsedRefRow {
  refName: string;
  oid: string;
  shortOid: string;
  committedAt: number;
  upstream: string | null;
  track: string;
  subject: string;
}

function parseForEachRefOutput(raw: string): ParsedRefRow[] {
  const rows: ParsedRefRow[] = [];
  for (const record of raw.split("\x1e")) {
    const trimmed = record.replace(/^\r?\n/, "");
    if (!trimmed) continue;
    const parts = trimmed.split("\x1f");
    if (parts.length < 7) continue;
    const [refName = "", oid = "", shortOid = "", unixStr = "0", upstreamRaw = "", track = "", ...subjectRest] = parts;
    if (!refName || !oid) continue;
    const unixSec = Number.parseInt(unixStr, 10);
    rows.push({
      refName,
      oid,
      shortOid: shortOid || oid.slice(0, 8),
      committedAt: Number.isFinite(unixSec) && unixSec > 0 ? unixSec * 1000 : 0,
      upstream: upstreamRaw.trim() || null,
      track: track.trim(),
      subject: subjectRest.join("\x1f").trim(),
    });
  }
  return rows;
}

function parseAheadBehindTrack(track: string): { ahead: number; behind: number } {
  const aheadMatch = /\bahead\s+(\d+)\b/i.exec(track);
  const behindMatch = /\bbehind\s+(\d+)\b/i.exec(track);
  return {
    ahead: aheadMatch ? Number.parseInt(aheadMatch[1]!, 10) || 0 : 0,
    behind: behindMatch ? Number.parseInt(behindMatch[1]!, 10) || 0 : 0,
  };
}

/**
 * Enumerates local and remote branches for a Git repository together with worktree checkout
 * ownership and ahead/behind counts relative to remote tracking refs.
 */
export async function listProjectBranches(
  projectRoot: string,
  opts: { remote?: string; includeTaskBranches?: boolean } = {},
): Promise<ProjectBranchesResponse> {
  const base = canonicalRoot(projectRoot);
  const empty: ProjectBranchesResponse = {
    isGitRepo: false,
    currentBranch: null,
    defaultBranch: null,
    mainDirty: false,
    mainDirtyFilesCount: 0,
    hasOriginRemote: false,
    local: [],
    remote: [],
  };
  if (isGeneralWorkspace(base) || !fs.existsSync(base)) {
    return empty;
  }

  const safeRemote = validateGitRemoteName(opts.remote?.trim() || "origin");
  const checkGit = await execGit(base, ["rev-parse", "--is-inside-work-tree"]).catch(() => null);
  if (!checkGit || checkGit.code !== 0) {
    return empty;
  }

  const refFormat =
    "%(refname)%1f%(objectname)%1f%(objectname:short=8)%1f%(committerdate:unix)%1f%(upstream:short)%1f%(upstream:track)%1f%(contents:subject)%1e";

  const [refsRes, worktrees, dirtyStatus, currentBranch, resolvedDefaultBranch, remoteUrl] = await Promise.all([
    execGit(base, [
      "for-each-ref",
      "--sort=-committerdate",
      `--format=${refFormat}`,
      "refs/heads",
      `refs/remotes/${safeRemote}`,
    ]).catch(() => null),
    listGitWorktrees(base),
    observeGitDirtyStatus(base).catch(() => null),
    readCurrentGitBranch(base),
    resolveDefaultBaseBranch(base, safeRemote),
    getGitRemoteUrl(base, safeRemote),
  ]);

  const projectMeta = readProjectMetaOrNull(base);
  const configuredDefault =
    projectMeta?.github?.defaultBaseBranch?.trim() ||
    projectMeta?.gitee?.defaultBaseBranch?.trim() ||
    null;
  const defaultBranch = configuredDefault || resolvedDefaultBranch || currentBranch;

  // Map worktree paths to active tasks so UI can explain which task holds a branch checkout.
  const taskByWorktreePath = new Map<string, { id: string; title: string }>();
  if (isProjectInitialized(base)) {
    try {
      const index = readTaskIndex(base);
      for (const entry of index.tasks) {
        if (entry.worktreePath) {
          taskByWorktreePath.set(canonicalRoot(entry.worktreePath), { id: entry.id, title: entry.title });
        }
      }
    } catch {
      // Non-fatal if task index cannot be read yet.
    }
  }

  const worktreeByBranch = new Map<string, GitWorktreeEntry>();
  for (const wt of worktrees) {
    if (wt.branch && !(wt.prunable && wt.missing)) {
      worktreeByBranch.set(wt.branch, wt);
    }
  }

  const rows = refsRes && refsRes.code === 0 ? parseForEachRefOutput(refsRes.stdout.toString("utf8")) : [];
  const localPrefix = "refs/heads/";
  const remotePrefix = `refs/remotes/${safeRemote}/`;

  const localRows: Array<ParsedRefRow & { name: string }> = [];
  const remoteRows: Array<ParsedRefRow & { name: string }> = [];
  const remoteRowByName = new Map<string, ParsedRefRow & { name: string }>();
  const localRowByName = new Map<string, ParsedRefRow & { name: string }>();

  for (const row of rows) {
    if (row.refName.startsWith(localPrefix)) {
      const name = row.refName.slice(localPrefix.length);
      if (!name) continue;
      if (!opts.includeTaskBranches && name.startsWith("task/") && name !== currentBranch) continue;
      const item = { ...row, name };
      localRows.push(item);
      localRowByName.set(name, item);
    } else if (row.refName.startsWith(remotePrefix)) {
      const name = row.refName.slice(remotePrefix.length);
      if (!name || name === "HEAD") continue;
      if (!opts.includeTaskBranches && name.startsWith("task/")) continue;
      const item = { ...row, name };
      remoteRows.push(item);
      remoteRowByName.set(name, item);
    }
  }

  // Fill accurate ahead/behind counts even when a local branch has no explicit upstream configured
  // but shares the same name as `<remote>/<name>` with a different OID.
  const divergedLocalNeedingCounts = localRows
    .filter((row) => {
      const matchingRemote = remoteRowByName.get(row.name);
      if (!matchingRemote || matchingRemote.oid === row.oid) return false;
      return !row.upstream || row.upstream !== `${safeRemote}/${row.name}`;
    })
    .slice(0, 25);

  const computedCounts = new Map<string, { ahead: number; behind: number }>();
  if (divergedLocalNeedingCounts.length > 0) {
    await Promise.all(
      divergedLocalNeedingCounts.map(async (row) => {
        const remoteRow = remoteRowByName.get(row.name)!;
        const countRes = await execGit(base, [
          "rev-list",
          "--left-right",
          "--count",
          `${row.oid}...${remoteRow.oid}`,
        ]).catch(() => null);
        if (countRes && countRes.code === 0) {
          const [aheadStr = "0", behindStr = "0"] = countRes.stdout.toString("utf8").trim().split(/\s+/);
          computedCounts.set(row.name, {
            ahead: Number.parseInt(aheadStr, 10) || 0,
            behind: Number.parseInt(behindStr, 10) || 0,
          });
        }
      }),
    );
  }

  const local: ProjectBranchItem[] = localRows.map((row) => {
    const wt = worktreeByBranch.get(row.name) ?? null;
    const ownerTask = wt && !wt.isMain ? taskByWorktreePath.get(wt.path) ?? null : null;
    const parsedTrack = parseAheadBehindTrack(row.track);
    const fallbackCounts = computedCounts.get(row.name);
    const aheadRemote = fallbackCounts ? fallbackCounts.ahead : parsedTrack.ahead;
    const behindRemote = fallbackCounts ? fallbackCounts.behind : parsedTrack.behind;
    return {
      name: row.name,
      refName: row.refName,
      source: "local",
      remoteName: null,
      head: row.oid,
      shortHead: row.shortOid,
      subject: row.subject,
      committedAt: row.committedAt,
      isCurrent: row.name === currentBranch,
      isDefault: row.name === defaultBranch,
      upstream: row.upstream,
      aheadRemote,
      behindRemote,
      checkedOutIn: wt ? (wt.isMain ? "main" : "worktree") : null,
      checkedOutPath: wt ? wt.path : null,
      checkedOutTaskId: ownerTask?.id ?? null,
      checkedOutTaskTitle: ownerTask?.title ?? null,
    };
  });

  // Sort local branches: current branch first, then default branch, then by committerdate desc.
  local.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return b.committedAt - a.committedAt;
  });

  // Expose all remote tracking branches so clients can reliably validate explicit remote
  // selections even after local and remote converge to the same commit (`sameAsLocal: true`).
  const remote: ProjectBranchItem[] = [];
  for (const row of remoteRows) {
    const matchingLocal = localRowByName.get(row.name);
    const sameAsLocal = Boolean(matchingLocal && matchingLocal.oid === row.oid);
    remote.push({
      name: row.name,
      refName: row.refName,
      source: "remote",
      remoteName: safeRemote,
      remoteOnly: !matchingLocal,
      sameAsLocal,
      head: row.oid,
      shortHead: row.shortOid,
      subject: row.subject,
      committedAt: row.committedAt,
      isCurrent: false,
      isDefault: row.name === defaultBranch,
      upstream: `${safeRemote}/${row.name}`,
      aheadRemote: 0,
      behindRemote: 0,
      checkedOutIn: null,
      checkedOutPath: null,
      checkedOutTaskId: null,
      checkedOutTaskTitle: null,
    });
  }

  return {
    isGitRepo: true,
    currentBranch,
    defaultBranch,
    mainDirty: Boolean(dirtyStatus?.dirty),
    mainDirtyFilesCount: dirtyStatus?.filesCount ?? 0,
    hasOriginRemote: Boolean(remoteUrl),
    local,
    remote,
  };
}

const inFlightProjectFetches = new Map<string, Promise<ProjectBranchesResponse>>();

/** Fetches & prunes `<remote>` with single-flight deduplication and returns the refreshed branch list. */
export async function fetchProjectBranches(
  projectRoot: string,
  remote = "origin",
): Promise<ProjectBranchesResponse> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码仓库，不支持刷新远端分支");
  }
  const safeRemote = validateGitRemoteName(remote.trim() || "origin");
  const key = `${base}\0${safeRemote}`;
  const existing = inFlightProjectFetches.get(key);
  if (existing) return existing;

  const task = (async () => {
    const remoteUrl = await getGitRemoteUrl(base, safeRemote);
    if (!remoteUrl) {
      throw new MangosteenError("invalid_input", `未配置远程仓库 ${safeRemote}，无法刷新远端分支`);
    }
    const res = await execGit(base, ["fetch", "--prune", "--", safeRemote], 30_000);
    if (res.code !== 0) {
      const msg = sanitizeOutput(res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim(), 500).text;
      throw new MangosteenError("execution_failed", `刷新远端分支失败: ${msg || "git fetch 返回非零"}`);
    }
    return listProjectBranches(base, { remote: safeRemote });
  })().finally(() => {
    if (inFlightProjectFetches.get(key) === task) {
      inFlightProjectFetches.delete(key);
    }
  });
  inFlightProjectFetches.set(key, task);
  return task;
}

/**
 * Creates a new local branch from an exact local or remote ref without touching the main working tree.
 */
export async function createLocalBranchFromRef(
  projectRoot: string,
  input: {
    newBranch: string;
    fromBranch: string;
    fromSource?: BranchRefSource;
    remote?: string;
  },
): Promise<{ branch: ProjectBranchItem; branches: ProjectBranchesResponse }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码仓库，无法新建分支");
  }
  const safeNewBranch = validateGitBranchName(input.newBranch);
  if (safeNewBranch.startsWith("task/")) {
    throw new MangosteenError("invalid_input", "分支名不能以保留前缀 task/ 开头");
  }
  const safeFromBranch = validateGitBranchName(input.fromBranch);
  const safeRemote = validateGitRemoteName(input.remote?.trim() || "origin");
  const source: BranchRefSource = input.fromSource === "remote" ? "remote" : "local";

  await withCodeRootLock(base, "write", { kind: "project:branch-create" }, async () => {
    const existsRes = await execGit(base, ["rev-parse", "--verify", `refs/heads/${safeNewBranch}`]);
    if (existsRes.code === 0) {
      throw new MangosteenError("revision_conflict", `本地分支 ${safeNewBranch} 已存在`);
    }
    const startRef =
      source === "remote" ? `refs/remotes/${safeRemote}/${safeFromBranch}` : `refs/heads/${safeFromBranch}`;
    const startOid = await revParseCommit(base, startRef);
    if (!startOid) {
      throw new MangosteenError("not_found", `未找到起点分支引用 ${startRef}`);
    }
    const res = await execGit(
      base,
      ["branch", "--no-track", "--", safeNewBranch, startOid],
      15_000,
      undefined,
      resolveGitCommitEnv(base),
    );
    if (res.code !== 0) {
      const msg = sanitizeOutput(res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim(), 500).text;
      throw new MangosteenError("execution_failed", `新建分支 ${safeNewBranch} 失败: ${msg || "git branch 返回非零"}`);
    }
  });

  const branches = await listProjectBranches(base, { remote: safeRemote });
  const created = branches.local.find((b) => b.name === safeNewBranch);
  if (!created) {
    throw new MangosteenError("execution_failed", `分支 ${safeNewBranch} 已创建但未能读取分支信息`);
  }
  return { branch: created, branches };
}

/**
 * Safely switches the main project checkout to a local or remote-tracked branch.
 * Refuses when main directory is dirty, has active non-worktree tasks, or target is checked out in another worktree.
 */
export async function checkoutMainWorkspaceBranch(
  projectRoot: string,
  input: {
    branch: string;
    source?: BranchRefSource;
    remote?: string;
    hasActiveMainDirTask?: boolean;
  },
): Promise<{ branch: string; head: string | null; switched: boolean; branches: ProjectBranchesResponse }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码仓库，不支持切换分支");
  }
  const safeBranch = validateGitBranchName(input.branch);
  const safeRemote = validateGitRemoteName(input.remote?.trim() || "origin");
  const source: BranchRefSource = input.source === "remote" ? "remote" : "local";

  let switched = false;
  let head: string | null = null;

  await withCodeRootLock(base, "write", { kind: "project:checkout" }, async () => {
    if (input.hasActiveMainDirTask) {
      throw new MangosteenError("conflict", "主目录当前有任务正在运行，无法切换分支；请等待完成或改用独立 Worktree 模式");
    }
    const [currentBranch, dirtyStatus, worktrees] = await Promise.all([
      readCurrentGitBranch(base),
      observeGitDirtyStatus(base),
      listGitWorktrees(base, { strict: true }),
    ]);

    if (source === "local" && currentBranch === safeBranch) {
      head = await revParseCommit(base, "HEAD");
      switched = false;
      return;
    }

    if (dirtyStatus?.dirty) {
      throw new MangosteenError(
        "conflict",
        "主仓库存在未提交改动，无法直接切换分支；请先提交/暂存，或改用独立 Worktree 模式",
      );
    }

    const existingWt = worktrees.find((wt) => !wt.isMain && !(wt.prunable && wt.missing) && wt.branch === safeBranch);
    if (existingWt) {
      throw new MangosteenError(
        "conflict",
        `分支 ${safeBranch} 已被独立 Worktree（${existingWt.path}）检出，无法在主目录同时检出`,
      );
    }

    if (source === "remote") {
      const localExists = await revParseCommit(base, `refs/heads/${safeBranch}`);
      if (localExists) {
        throw new MangosteenError(
          "revision_conflict",
          `本地已存在同名分支 ${safeBranch}，请直接选择本地分支，或使用「新建 Worktree」基于 ${safeRemote}/${safeBranch} 派生`,
        );
      }
      const remoteRef = `refs/remotes/${safeRemote}/${safeBranch}`;
      const remoteOid = await revParseCommit(base, remoteRef);
      if (!remoteOid) {
        throw new MangosteenError("not_found", `未找到远端分支 ${safeRemote}/${safeBranch}`);
      }
      const res = await execGit(
        base,
        ["checkout", "--track", "-b", safeBranch, remoteRef],
        20_000,
        undefined,
        resolveGitCommitEnv(base),
      );
      if (res.code !== 0) {
        const msg = sanitizeOutput(res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim(), 500).text;
        throw new MangosteenError("execution_failed", `切换至远端分支 ${safeBranch} 失败: ${msg || "git checkout 失败"}`);
      }
    } else {
      const localOid = await revParseCommit(base, `refs/heads/${safeBranch}`);
      if (!localOid) {
        throw new MangosteenError("not_found", `本地分支 ${safeBranch} 不存在`);
      }
      const res = await execGit(base, ["checkout", safeBranch], 20_000, undefined, resolveGitCommitEnv(base));
      if (res.code !== 0) {
        const msg = sanitizeOutput(res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim(), 500).text;
        throw new MangosteenError("execution_failed", `切换至分支 ${safeBranch} 失败: ${msg || "git checkout 失败"}`);
      }
    }
    head = await revParseCommit(base, "HEAD");
    switched = true;
  });

  const branches = await listProjectBranches(base, { remote: safeRemote });
  return { branch: safeBranch, head, switched, branches };
}
