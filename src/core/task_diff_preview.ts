import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  buildServedImageResponse,
  formatAttachmentSize,
  serveWorktreeImage,
  validateExactRelativeImagePath,
  type ServedAttachment,
} from "./attachments.ts";
import { MangosteenError } from "./errors.ts";
import { canonicalRoot } from "./fs.ts";
import { isGeneralWorkspace, isGeneralWorkspaceMeta } from "./general_workspace.ts";
import {
  createEmptyGitObservation,
  getGitRemoteUrl,
  listGitWorktrees,
  observeCommitChanges,
  observeGitChanges,
  observeGitDirtyStatus,
  readGitCommitFile,
  resolveDefaultBaseBranch,
} from "./git.ts";
import { execGit, resolveGitToplevel, revParseCommit } from "./git/commands.ts";
import { parseGiteeRepoFromRemoteUrl } from "./gitee.ts";
import { parseGitHubRepoFromRemoteUrl } from "./github.ts";
import { listCodeRootFiles } from "./task_engine.ts";
import { readProjectMeta, readTaskState, updateTaskIndexDiffStats } from "./task_store.ts";
import {
  inspectTaskWorktree,
  isTaskOwnedEphemeralBranch,
  listTaskWipCheckpoints,
  resolveBaseBranchTipAsync,
  resolveTaskBranchMode,
  resolveTaskCodeRoot,
  type TaskWorktreeInspection,
} from "./task_worktree.ts";
import {
  MAX_ATTACHMENT_BYTES,
  type CommitInfo,
  type GitObservation,
  type GitRemoteProvider,
  type TaskBranchMode,
  type TaskDeliveryState,
  type TaskDiffStats,
  type TaskState,
} from "./types.ts";

export interface TaskDiffResponse {
  taskId: string;
  codeRoot: string;
  isWorktree: boolean;
  branchMode?: TaskBranchMode;
  branchOwned?: boolean;
  branch: string | null;
  baseBranch: string | null;
  baseHead: string | null;
  behindCommits?: number;
  mainDirty?: boolean;
  mainDirtyFilesCount?: number;
  targetBranchCheckedOutIn?: "main" | "other_worktree" | "none";
  targetWorktreeDirty?: boolean;
  targetWorktreeDirtyFilesCount?: number;
  observation: GitObservation;
  diffStats: TaskDiffStats;
  wipCheckpoints: CommitInfo[];
  hasOriginRemote?: boolean;
  remoteProvider: GitRemoteProvider | null;
  remoteRepo: string | null;
  suggestedCommitMessage: string;
  suggestedPrTitle: string;
}

export async function detectRemoteProvider(
  projectRoot: string,
  projectMeta: ReturnType<typeof readProjectMeta>,
): Promise<{ provider: GitRemoteProvider | null; repo: string | null }> {
  if (projectMeta.github?.repo) return { provider: "github", repo: projectMeta.github.repo };
  if (projectMeta.gitee?.repo) return { provider: "gitee", repo: projectMeta.gitee.repo };
  const remoteUrl = await getGitRemoteUrl(projectRoot);
  if (!remoteUrl) return { provider: null, repo: null };
  const gh = parseGitHubRepoFromRemoteUrl(remoteUrl);
  if (gh) return { provider: "github", repo: gh };
  const gitee = parseGiteeRepoFromRemoteUrl(remoteUrl);
  if (gitee) return { provider: "gitee", repo: gitee };
  return { provider: null, repo: null };
}

export function resolveDeliveredCommitCandidates(delivery: TaskDeliveryState | null): string[] {
  if (!delivery) return [];
  const candidates: string[] = [];
  if (delivery.pr?.state === "merged" && delivery.pr.mergeCommit?.trim()) {
    candidates.push(delivery.pr.mergeCommit.trim());
  }
  if (delivery.commitHash?.trim()) {
    const hash = delivery.commitHash.trim();
    if (!candidates.includes(hash)) candidates.push(hash);
  }
  return candidates;
}

export type TaskRevisionSource =
  | {
      kind: "live";
      codeRoot: string;
      source: "worktree" | "main";
      hasActiveWorktree: boolean;
      inspection: TaskWorktreeInspection;
      state: TaskState;
    }
  | {
      kind: "commit";
      commitHash: string;
      hasActiveWorktree: boolean;
      inspection: TaskWorktreeInspection;
      state: TaskState;
    }
  | {
      kind: "branch_snapshot";
      commitHash: string;
      branch: string;
      hasActiveWorktree: boolean;
      inspection: TaskWorktreeInspection;
      state: TaskState;
    }
  | {
      kind: "snapshot_unavailable";
      reason: string;
      hasActiveWorktree: boolean;
      inspection: TaskWorktreeInspection;
      state: TaskState;
    }
  | {
      kind: "no_delivery_closed";
      hasActiveWorktree: boolean;
      inspection: TaskWorktreeInspection;
      state: TaskState;
    };

/**
 * Single authoritative revision source resolver shared by `getTaskDiff`, `serveTaskDiffImage`,
 * and `readTaskRepoFilePreview` so text, image, and diff views always agree on live vs historical snapshot.
 */
export async function resolveTaskRevisionSource(
  projectRoot: string,
  taskId: string,
  opts: { syncIndex?: boolean } = {},
): Promise<TaskRevisionSource> {
  const base = canonicalRoot(projectRoot);
  const state = readTaskState(base, taskId);
  const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: opts.syncIndex ?? false });
  const hasActiveWorktree = inspection.exists;
  // Prefer historical delivered commit only when a live worktree is absent (including open PRs with
  // released worktrees) or when a closed+delivered task has NO unsaved work in its worktree.
  const usesLiveWorkingTree =
    !(state.status === "closed" && Boolean(state.delivery) && !inspection.hasUnsavedWork) &&
    (hasActiveWorktree || (!state.worktree.enabled && state.status !== "closed"));

  if (usesLiveWorkingTree) {
    return {
      kind: "live",
      codeRoot: inspection.codeRoot,
      source: hasActiveWorktree ? "worktree" : "main",
      hasActiveWorktree,
      inspection,
      state,
    };
  }

  for (const candidate of resolveDeliveredCommitCandidates(state.delivery)) {
    const resolvedHash = await revParseCommit(base, candidate);
    if (resolvedHash) {
      return {
        kind: "commit",
        commitHash: resolvedHash,
        hasActiveWorktree,
        inspection,
        state,
      };
    }
  }

  if (state.delivery) {
    return {
      kind: "snapshot_unavailable",
      reason: "该任务缺少可还原的交付提交记录",
      hasActiveWorktree,
      inspection,
      state,
    };
  }

  // Undelivered worktree task whose local worktree was recycled/released: resolve its own
  // branch tip commit rather than falling back to whatever branch the main repo currently has checked out.
  if (state.worktree.enabled) {
    const branchName = state.worktree.branch?.trim();
    if (branchName) {
      const branchHash = await revParseCommit(base, `refs/heads/${branchName}`);
      if (branchHash) {
        return {
          kind: "branch_snapshot",
          commitHash: branchHash,
          branch: branchName,
          hasActiveWorktree,
          inspection,
          state,
        };
      }
    }
  }

  return {
    kind: "no_delivery_closed",
    hasActiveWorktree,
    inspection,
    state,
  };
}

const MAX_REPO_FILE_PREVIEW_BYTES = 512 * 1024;

export interface TaskRepoFilePreview {
  path: string;
  content: string;
  lineCount: number;
  sizeBytes: number;
  binary: boolean;
  truncated: boolean;
  source: "worktree" | "commit" | "main";
}

function normalizeSafeRepoRelPath(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("\0")) return null;
  if (cleaned.startsWith("/") || /^[a-zA-Z]:\//.test(cleaned)) return null;
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (part === ".." || part === "." || part === ".git") return null;
  }
  return parts.join("/");
}

function isBinaryPreviewBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.byteLength, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function verifyOpenedFdInsideRepo(
  fd: number,
  stat: fs.Stats,
  realRoot: string,
  target: string,
  expectedRealTarget: string,
): boolean {
  // On Linux, inspect the kernel-authoritative resolved path of the ALREADY-OPEN file descriptor
  // (`/proc/self/fd/<fd>`) so concurrent ancestor-directory symlink swaps between realpathSync
  // and openSync can never escape the repository root or reach `.git`.
  if (process.platform === "linux") {
    try {
      const fdPath = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (!fdPath || fdPath.endsWith(" (deleted)")) return false;
      const relOpened = path.relative(realRoot, fdPath);
      if (!relOpened || relOpened.startsWith("..") || path.isAbsolute(relOpened) || !normalizeSafeRepoRelPath(relOpened)) {
        return false;
      }
      const postStat = fs.lstatSync(fdPath);
      return postStat.dev === stat.dev && postStat.ino === stat.ino;
    } catch {
      return false;
    }
  }
  // Fallback on non-Linux platforms: re-resolve the full path after open and verify inode identity.
  try {
    const postReal = fs.realpathSync(target);
    if (postReal !== expectedRealTarget) return false;
    const relOpened = path.relative(realRoot, postReal);
    if (!relOpened || relOpened.startsWith("..") || path.isAbsolute(relOpened) || !normalizeSafeRepoRelPath(relOpened)) {
      return false;
    }
    const postStat = fs.lstatSync(postReal);
    return postStat.dev === stat.dev && postStat.ino === stat.ino;
  } catch {
    return false;
  }
}

function readLocalRepoFileSafe(
  rootDir: string,
  relPath: string,
): { bytes: Buffer; sizeBytes: number; truncated: boolean } | null {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return null;
  }
  const target = path.resolve(realRoot, relPath);
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(target);
  } catch {
    return null;
  }
  const relCheck = path.relative(realRoot, realTarget);
  if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck) || !normalizeSafeRepoRelPath(relCheck)) {
    return null;
  }
  // Pre-check via lstat so obvious FIFOs/sockets/devices/directories are rejected immediately,
  // AND open with O_NONBLOCK | O_NOFOLLOW so a writerless FIFO or final-component symlink swap cannot block/escape.
  let preStat: fs.Stats;
  try {
    preStat = fs.lstatSync(realTarget);
  } catch {
    return null;
  }
  if (!preStat.isFile()) return null;

  const openFlags =
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0) |
    (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  let fd: number;
  try {
    fd = fs.openSync(realTarget, openFlags);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (!verifyOpenedFdInsideRepo(fd, stat, realRoot, target, realTarget)) {
      return null;
    }
    const sizeBytes = stat.size;
    const readLen = Math.min(sizeBytes, MAX_REPO_FILE_PREVIEW_BYTES);
    const buf = Buffer.alloc(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const n = fs.readSync(fd, buf, totalRead, readLen - totalRead, totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    const truncated = sizeBytes > MAX_REPO_FILE_PREVIEW_BYTES && totalRead === MAX_REPO_FILE_PREVIEW_BYTES;
    return {
      bytes: totalRead === readLen ? buf : buf.subarray(0, totalRead),
      sizeBytes: truncated ? sizeBytes : totalRead,
      truncated,
    };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

async function listCommitRepoFilesMatching(
  repoRoot: string,
  commitHash: string,
  relPath: string,
): Promise<string[]> {
  const res = await execGit(repoRoot, ["ls-tree", "-r", "-z", "--name-only", commitHash], 8_000);
  if (res.code !== 0) return [];
  const matches: string[] = [];
  for (const raw of res.stdout.toString("utf8").split("\0")) {
    if (!raw) continue;
    if (raw === relPath || raw.endsWith(`/${relPath}`)) {
      matches.push(raw);
      if (matches.length >= 60) break;
    }
  }
  return matches;
}

/**
 * Streams at most `MAX_REPO_FILE_PREVIEW_BYTES` (512 KiB) from a committed Git blob of ANY size
 * without buffering multi-megabyte objects in memory, keeping delivered previews consistent with live worktrees.
 */
async function readCommitRepoFileSafe(
  repoRoot: string,
  commitHash: string,
  relPath: string,
): Promise<{ bytes: Buffer; sizeBytes: number; truncated: boolean } | null> {
  const spec = `${commitHash}:${relPath}`;
  const typeRes = await execGit(repoRoot, ["cat-file", "-t", spec], 5_000);
  if (typeRes.code !== 0 || typeRes.stdout.toString("utf8").trim() !== "blob") {
    return null;
  }
  const sizeRes = await execGit(repoRoot, ["cat-file", "-s", spec], 5_000);
  if (sizeRes.code !== 0) return null;
  const sizeBytes = Number.parseInt(sizeRes.stdout.toString("utf8").trim(), 10);
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) return null;
  if (sizeBytes === 0) {
    return { bytes: Buffer.alloc(0), sizeBytes: 0, truncated: false };
  }

  const expectTruncate = sizeBytes > MAX_REPO_FILE_PREVIEW_BYTES;
  const targetBytes = Math.min(sizeBytes, MAX_REPO_FILE_PREVIEW_BYTES);

  return new Promise((resolve) => {
    const child = spawn("git", ["-C", repoRoot, "cat-file", "blob", spec], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let collected = 0;
    let stoppedEarly = false;
    let settled = false;

    const finish = (result: { bytes: Buffer; sizeBytes: number; truncated: boolean } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(null);
    }, 8_000);

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || stoppedEarly) return;
      const remaining = targetBytes - collected;
      if (remaining <= 0) {
        if (expectTruncate) {
          stoppedEarly = true;
          child.stdout.destroy();
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        return;
      }
      if (chunk.byteLength >= remaining) {
        chunks.push(chunk.subarray(0, remaining));
        collected += remaining;
        if (expectTruncate) {
          stoppedEarly = true;
          child.stdout.destroy();
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
      } else {
        chunks.push(chunk);
        collected += chunk.byteLength;
      }
    });

    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (settled) return;
      if (!stoppedEarly && code !== 0) {
        finish(null);
        return;
      }
      const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, collected);
      const truncated = expectTruncate && collected === MAX_REPO_FILE_PREVIEW_BYTES;
      finish({
        bytes,
        sizeBytes: truncated ? sizeBytes : collected,
        truncated,
      });
    });
  });
}

/**
 * Safe read-only repository source file preview sharing the exact revision source selection
 * of `getTaskDiff` and `serveTaskDiffImage` (refusing main-repo fallback when a delivered snapshot is missing).
 */
export async function readTaskRepoFilePreview(
  projectRoot: string,
  taskId: string,
  rawRelPath: string,
): Promise<TaskRepoFilePreview> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话不支持仓库源码预览");
  }
  const relPath = normalizeSafeRepoRelPath(rawRelPath);
  if (!relPath) {
    throw new MangosteenError("invalid_input", "无效的仓库文件路径");
  }
  const revSource = await resolveTaskRevisionSource(base, taskId, { syncIndex: false });
  if (revSource.kind === "snapshot_unavailable") {
    throw new MangosteenError("not_found", "该任务的交付提交快照在本地不可用，无法预览历史源码");
  }
  if (revSource.kind === "no_delivery_closed" && revSource.state.worktree.enabled) {
    throw new MangosteenError("not_found", "该任务的 Worktree 与分支快照均不可用，无法预览对应分支源码");
  }

  const snapshotCommitHash =
    revSource.kind === "commit" || revSource.kind === "branch_snapshot" ? revSource.commitHash : null;

  const tryReadExact = async (candidateRel: string): Promise<{
    path: string;
    source: "worktree" | "commit" | "main";
    bytes: Buffer;
    sizeBytes: number;
    truncated: boolean;
  } | null> => {
    if (revSource.kind === "live") {
      const hit = readLocalRepoFileSafe(revSource.codeRoot, candidateRel);
      if (hit) return { path: candidateRel, source: revSource.source, ...hit };
      return null;
    }
    if (snapshotCommitHash) {
      const hit = await readCommitRepoFileSafe(base, snapshotCommitHash, candidateRel);
      if (hit) return { path: candidateRel, source: "commit", ...hit };
      return null;
    }
    const mainHit = readLocalRepoFileSafe(base, candidateRel);
    if (mainHit) return { path: candidateRel, source: "main", ...mainHit };
    return null;
  };

  let found = await tryReadExact(relPath);
  if (!found) {
    // Fallback for basename / suffix links (e.g. `RightPanel.tsx` or `mangosteen/RightPanel.tsx`)
    let candidates: string[];
    if (snapshotCommitHash) {
      candidates = await listCommitRepoFilesMatching(base, snapshotCommitHash, relPath);
    } else {
      const searchRoot = revSource.kind === "live" ? revSource.codeRoot : base;
      const baseName = path.posix.basename(relPath);
      candidates = listCodeRootFiles(searchRoot, baseName, 60).filter(
        (f) => f === relPath || f.endsWith(`/${relPath}`),
      );
    }
    if (candidates.length === 1) {
      const resolvedRel = normalizeSafeRepoRelPath(candidates[0]!);
      if (resolvedRel) {
        found = await tryReadExact(resolvedRel);
      }
    } else if (candidates.length > 1) {
      throw new MangosteenError("conflict", `找到多个同名文件（${candidates.slice(0, 3).join("、")}），请提供更完整路径`);
    }
  }

  if (!found) {
    throw new MangosteenError("not_found", `仓库中未找到文件：${relPath}`);
  }

  const binary = isBinaryPreviewBuffer(found.bytes);
  const content = binary ? "" : found.bytes.toString("utf8");
  const lineCount = binary ? 0 : content.length === 0 ? 0 : content.replace(/\r\n/g, "\n").split("\n").length;
  return {
    path: found.path,
    content,
    lineCount,
    sizeBytes: found.sizeBytes,
    binary,
    truncated: found.truncated,
    source: found.source,
  };
}

export async function getTaskDiff(projectRoot: string, taskId: string): Promise<TaskDiffResponse> {
  const base = canonicalRoot(projectRoot);
  const projectMeta = readProjectMeta(base);
  const state = readTaskState(base, taskId);
  if (isGeneralWorkspaceMeta(projectMeta)) {
    const suggestedCommitMessage = state.title.trim() || `Update from ${state.id}`;
    return {
      taskId,
      codeRoot: resolveTaskCodeRoot(base, state.worktree, taskId),
      isWorktree: false,
      branchMode: "main_dir",
      branchOwned: false,
      branch: null,
      baseBranch: null,
      baseHead: null,
      mainDirty: false,
      mainDirtyFilesCount: 0,
      targetBranchCheckedOutIn: "none",
      targetWorktreeDirty: false,
      targetWorktreeDirtyFilesCount: 0,
      observation: createEmptyGitObservation({
        isGitRepo: false,
        diffStatus: "unavailable",
        diffReason: "通用会话未绑定代码仓库，无 Diff 信息",
      }),
      diffStats: { additions: 0, deletions: 0, filesChanged: 0 },
      wipCheckpoints: [],
      hasOriginRemote: false,
      remoteProvider: null,
      remoteRepo: null,
      suggestedCommitMessage,
      suggestedPrTitle: suggestedCommitMessage,
    };
  }
  const revSource = await resolveTaskRevisionSource(base, taskId, { syncIndex: true });
  const { inspection, hasActiveWorktree } = revSource;
  const usesLiveWorkingTree = revSource.kind === "live";

  let observation: GitObservation;
  let diffStats: TaskDiffStats;
  let baseHead: string | null;
  let baseBranch: string | null = state.worktree.baseBranch;

  if (revSource.kind === "live") {
    observation = await observeGitChanges(revSource.codeRoot, {
      sinceHead: inspection.baseHead,
      includeDiff: true,
      includeCommits: true,
    });
    diffStats = inspection.diffStats;
    baseHead = inspection.baseHead;
  } else {
    baseBranch = state.delivery?.targetBranch ?? state.delivery?.pr?.baseBranch ?? state.worktree.baseBranch;
    if (revSource.kind === "commit") {
      const resolved = await observeCommitChanges(base, revSource.commitHash, {
        includeDiff: true,
        includeCommits: true,
      });
      observation = resolved.observation;
      diffStats = resolved.diffStats;
      baseHead = resolved.observation.baselineHead;
    } else if (revSource.kind === "snapshot_unavailable") {
      observation = createEmptyGitObservation({
        isGitRepo: inspection.isGitRepo,
        diffStatus: "unavailable",
        diffReason: revSource.reason,
        baselineAvailable: false,
      });
      diffStats = { additions: 0, deletions: 0, filesChanged: 0 };
      baseHead = null;
    } else {
      observation = createEmptyGitObservation({
        isGitRepo: inspection.isGitRepo,
        diffStatus: inspection.isGitRepo ? "empty" : "unavailable",
        diffReason: inspection.isGitRepo ? null : "代码根目录不是 Git 仓库，无法采集 Diff",
      });
      diffStats = { additions: 0, deletions: 0, filesChanged: 0 };
      baseHead = null;
    }
  }

  const wipCheckpoints = listTaskWipCheckpoints(base, taskId);
  const branchMode = resolveTaskBranchMode(state.worktree);
  const branchOwned = isTaskOwnedEphemeralBranch(state.worktree);
  const [remote, originRemoteUrl, mainDirtyStatus, gitWorktrees] = await Promise.all([
    detectRemoteProvider(base, projectMeta),
    getGitRemoteUrl(base, "origin").catch(() => null),
    hasActiveWorktree && usesLiveWorkingTree
      ? observeGitDirtyStatus(base).catch(() => null)
      : Promise.resolve(null),
    hasActiveWorktree && usesLiveWorkingTree
      ? listGitWorktrees(base).catch(() => [])
      : Promise.resolve([]),
  ]);
  let targetBranchCheckedOutIn: "main" | "other_worktree" | "none" = "none";
  let targetWorktreeDirty = false;
  let targetWorktreeDirtyFilesCount = 0;
  if (hasActiveWorktree && usesLiveWorkingTree && baseBranch) {
    const targetWt = gitWorktrees.find((w) => !(w.prunable && w.missing) && w.branch === baseBranch);
    if (!targetWt) {
      targetBranchCheckedOutIn = "none";
    } else if (targetWt.isMain) {
      targetBranchCheckedOutIn = "main";
      targetWorktreeDirty = Boolean(mainDirtyStatus?.dirty);
      targetWorktreeDirtyFilesCount = mainDirtyStatus?.filesCount ?? 0;
    } else if (targetWt.path !== inspection.codeRoot) {
      targetBranchCheckedOutIn = "other_worktree";
      const otherDirty = await observeGitDirtyStatus(targetWt.path).catch(() => null);
      targetWorktreeDirty = Boolean(otherDirty?.dirty);
      targetWorktreeDirtyFilesCount = otherDirty?.filesCount ?? 0;
    }
  }
  const suggestedCommitMessage = state.title.trim() || `Update from ${state.id}`;

  return {
    taskId,
    codeRoot: inspection.codeRoot,
    isWorktree: hasActiveWorktree,
    branchMode,
    branchOwned,
    branch: state.worktree.branch,
    baseBranch,
    baseHead,
    behindCommits: inspection.behindCommits,
    mainDirty: Boolean(mainDirtyStatus?.dirty),
    mainDirtyFilesCount: mainDirtyStatus?.filesCount ?? 0,
    targetBranchCheckedOutIn,
    targetWorktreeDirty,
    targetWorktreeDirtyFilesCount,
    observation,
    diffStats,
    wipCheckpoints,
    hasOriginRemote: Boolean(originRemoteUrl),
    remoteProvider: remote.provider,
    remoteRepo: remote.repo,
    suggestedCommitMessage,
    suggestedPrTitle: suggestedCommitMessage,
  };
}

/**
 * Serves an image for a project task's Diff / relative preview using the exact same revision
 * source as `getTaskDiff`:
 * - active worktree or live open task -> reads safely from the live working tree;
 * - cleaned-up worktree / closed task -> reads from the exact delivered Git commit resolved by `getTaskDiff`.
 */
export async function serveTaskDiffImage(
  projectRoot: string,
  taskId: string,
  relPath: string,
  opts: { download?: boolean } = {},
): Promise<ServedAttachment> {
  const base = canonicalRoot(projectRoot);
  const projectMeta = readProjectMeta(base);
  if (isGeneralWorkspaceMeta(projectMeta)) {
    throw new MangosteenError("invalid_input", "通用会话请通过临时文件接口访问产物");
  }
  const validated = validateExactRelativeImagePath(relPath);
  const revSource = await resolveTaskRevisionSource(base, taskId, { syncIndex: false });

  if (revSource.kind === "live") {
    let liveRel = validated.relPath;
    if (revSource.inspection.isGitRepo) {
      const gitRoot = await resolveGitToplevel(revSource.codeRoot);
      const subRel = path.relative(gitRoot, revSource.codeRoot).split(path.sep).join("/");
      if (subRel && subRel !== "." && !subRel.startsWith("..") && liveRel.startsWith(`${subRel}/`)) {
        liveRel = liveRel.slice(subRel.length + 1);
      }
    }
    return serveWorktreeImage(revSource.codeRoot, liveRel, opts);
  }

  if (revSource.kind === "commit" || revSource.kind === "branch_snapshot") {
    const read = await readGitCommitFile(base, revSource.commitHash, validated.relPath, MAX_ATTACHMENT_BYTES);
    if (read.kind === "ok") {
      return buildServedImageResponse(validated, read.bytes, opts);
    }
    if (read.kind === "symlink") {
      throw new MangosteenError("symlink_not_allowed", "禁止读取符号链接图片");
    }
    if (read.kind === "not_file") {
      throw new MangosteenError("invalid_input", "目标路径不是普通文件");
    }
    if (read.kind === "too_large") {
      throw new MangosteenError(
        "payload_too_large",
        `图片超过 ${formatAttachmentSize(MAX_ATTACHMENT_BYTES)} 预览上限`,
      );
    }
    if (read.kind !== "commit_missing") {
      throw new MangosteenError("not_found", `已交付提交中未找到图片: ${validated.relPath}`);
    }
  }

  throw new MangosteenError("not_found", "该任务缺少可还原的交付提交记录");
}
