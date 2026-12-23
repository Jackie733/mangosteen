import { randomBytes } from "node:crypto";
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
import { withCodeRootLock } from "./code_lock.ts";
import { MangosteenError } from "./errors.ts";
import { atomicWriteFile, canonicalRoot } from "./fs.ts";
import { isGeneralWorkspace, isGeneralWorkspaceMeta } from "./general_workspace.ts";
import {
  computeCommitContentTreeFingerprint,
  createEmptyGitObservation,
  getGitRemoteUrl,
  hasMergeCommitsBetween,
  inspectMergeTreeConflict,
  isAncestorCommit,
  isBranchContentLanded,
  listGitWorktrees,
  mergeIntoUncheckedOutBranch,
  observeCommitChanges,
  observeGitChanges,
  observeGitDirtyStatus,
  observeGitSnapshot,
  pushBranchToRemote,
  readGitCommitFile,
  resolveDefaultBaseBranch,
  resolveGitCommitEnv,
  squashBranchCommitsToSingleCommit,
} from "./git.ts";
import { execGit, resolveGitToplevel, revParseCommit } from "./git/commands.ts";
import { buildSanitizedChildEnv } from "../hub/env_sanitizer.ts";
import {
  isFullAccessUnsandboxedAllowed,
  resolveWorktreeWriteSandboxPaths,
  wrapSpawnWithOsSandbox,
  wrapSpawnWithResourceLimits,
} from "../hub/sandbox_guard.ts";
import { createOrUpdateGiteePr, parseGiteeRepoFromRemoteUrl, viewGiteePr, type GiteeApiDeps } from "./gitee.ts";
import { createOrUpdateGitHubPr, parseGitHubRepoFromRemoteUrl, viewGitHubPr, type GitHubCommandDeps } from "./github.ts";
import {
  appendTaskMessage,
  listCodeRootFiles,
  recordTaskChecks,
  recordTaskDelivery,
} from "./task_engine.ts";
import {
  readProjectMeta,
  readTaskIndex,
  readTaskState,
  taskChecksDir,
  updateTaskIndexDiffStats,
} from "./task_store.ts";
import {
  cascadeFastForwardCleanWorktrees,
  cleanupTaskWorktree,
  commitTaskWipCheckpoint,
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
  MAX_CHECK_LOG_BYTES,
  type CascadeSyncItemResult,
  type ChangedFile,
  type CommitInfo,
  type GitObservation,
  type GitRemoteProvider,
  type ProjectCheckCommand,
  type TaskBranchMode,
  type TaskCheckResult,
  type TaskChecksSnapshot,
  type TaskDeliveryState,
  type TaskDiffStats,
  type TaskPrLink,
  type TaskState,
} from "./types.ts";
import { sanitizeOutput, validateGitBranchName, validateGitRemoteName } from "./validate.ts";

const DEFAULT_CHECK_TIMEOUT_MS = 5 * 60_000;

function resolveMaxConcurrentChecks(): number {
  const raw = Number(process.env.MANGOSTEEN_CHECK_CONCURRENCY ?? "");
  if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
  return 1;
}

let activeCheckSlots = 0;
const pendingCheckWaiters: Array<() => void> = [];

function wakeNextCheckWaiter(): void {
  if (activeCheckSlots >= resolveMaxConcurrentChecks()) return;
  const next = pendingCheckWaiters.shift();
  if (next) next();
}

async function withGlobalCheckSlot<T>(
  onWait: (() => void) | undefined,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) return null;
  let notifiedWait = false;
  let requeueFront = false;
  while (activeCheckSlots >= resolveMaxConcurrentChecks()) {
    if (!notifiedWait) {
      notifiedWait = true;
      onWait?.();
    }
    const acquired = await new Promise<boolean>((resolve) => {
      let settled = false;
      const wake = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = pendingCheckWaiters.indexOf(wake);
        if (idx >= 0) pendingCheckWaiters.splice(idx, 1);
        resolve(false);
      };
      if (requeueFront) {
        pendingCheckWaiters.unshift(wake);
      } else {
        pendingCheckWaiters.push(wake);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (!acquired || signal?.aborted) {
      if (acquired) wakeNextCheckWaiter();
      return null;
    }
    requeueFront = true;
  }
  activeCheckSlots += 1;
  if (activeCheckSlots < resolveMaxConcurrentChecks()) {
    wakeNextCheckWaiter();
  }
  try {
    return await fn();
  } finally {
    activeCheckSlots = Math.max(0, activeCheckSlots - 1);
    wakeNextCheckWaiter();
  }
}

function globToRegExp(rawPattern: string): RegExp {
  const normalized = rawPattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  let pattern = normalized;
  if (pattern.endsWith("/")) pattern += "**";
  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

/** Returns true if any changed relative path matches any configured glob pattern. */
export function matchesCheckPathPatterns(changedFiles: readonly string[], patterns: readonly string[]): boolean {
  const cleaned = patterns.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) return true;
  if (changedFiles.length === 0) return false;
  const regexes = cleaned.map(globToRegExp);
  return changedFiles.some((file) => {
    const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "");
    return regexes.some((re) => re.test(normalized));
  });
}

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

async function detectRemoteProvider(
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

export interface DeliveryVerificationSignal {
  checks?: Array<{ name: string; passed: boolean; skipped?: boolean; skipReason?: string; timedOut?: boolean; cancelled?: boolean }>;
  review?: { verdict: string; summary?: string } | null;
}

/** Deterministic PR body: model output only feeds `## 变更`; verification is composed in code. */
export function composePrBody(input: { body: string; verification?: DeliveryVerificationSignal }): string {
  const sections: string[] = [`## 变更\n${input.body.trim() || "- 见 Diff"}`];
  const lines: string[] = [];
  for (const check of input.verification?.checks ?? []) {
    const label = check.skipped
      ? `已跳过${check.skipReason ? `（${check.skipReason}）` : ""}`
      : check.cancelled
        ? "已取消"
        : check.timedOut
          ? "超时"
          : check.passed
            ? "通过"
            : "失败";
    lines.push(`- ${check.name}：${label}`);
  }
  if (input.verification?.review) {
    const { verdict, summary } = input.verification.review;
    lines.push(`- 代码审查：${verdict}${summary ? `（${summary}）` : ""}`);
  }
  if (lines.length > 0) sections.push(`## 验证\n${lines.join("\n")}`);
  return sections.join("\n\n");
}

/** Deterministic delivery text used before any model call and whenever the model path fails. */
export function buildFallbackDeliveryText(input: {
  subject: string;
  files: ChangedFile[];
  diffStats: TaskDiffStats;
  verification?: DeliveryVerificationSignal;
}): { subject: string; body: string; prBody: string } {
  const subject = input.subject.trim();
  const body = input.files
    .slice(0, 8)
    .map((file) => {
      const stats =
        typeof file.additions === "number" || typeof file.deletions === "number"
          ? `（+${file.additions ?? 0}/-${file.deletions ?? 0}）`
          : "";
      return `- \`${file.path}\`${stats}`;
    })
    .join("\n");
  return { subject, body, prBody: composePrBody({ body, verification: input.verification }) };
}

function execCheckCommand(
  cwd: string,
  command: string,
  timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
  signal?: AbortSignal,
  sandboxCtx?: {
    projectRoot: string;
    expectedWorktreePath?: string | null;
    expectedBranch?: string | null;
  },
): Promise<{ exitCode: number | null; timedOut: boolean; cancelled: boolean; durationMs: number; rawOutput: string }> {
  if (signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      timedOut: false,
      cancelled: true,
      durationMs: 0,
      rawOutput: "已手动停止检查",
    });
  }
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const childEnv = buildSanitizedChildEnv({
      purpose: "check",
      overrides: {
        CI: process.env.CI ?? "1",
        FORCE_COLOR: "0",
      },
    });
    let spawnSpec = {
      command: "sh",
      args: ["-lc", command],
      displayCommand: command,
      stdioPipe: false,
    };
    if (sandboxCtx && !isFullAccessUnsandboxedAllowed()) {
      const paths = resolveWorktreeWriteSandboxPaths(sandboxCtx.projectRoot, cwd, {
        ...(sandboxCtx.expectedWorktreePath !== undefined
          ? { expectedWorktreePath: sandboxCtx.expectedWorktreePath }
          : {}),
        ...(sandboxCtx.expectedBranch !== undefined ? { expectedBranch: sandboxCtx.expectedBranch } : {}),
      });
      spawnSpec = wrapSpawnWithOsSandbox(spawnSpec, {
        readOnly: false,
        allowedWriteRoots: paths.allowedWriteRoots,
        readOnlyRoots: paths.readOnlyRoots,
        lockedReadOnlyPaths: paths.lockedReadOnlyPaths,
        purpose: "check",
      }).spawn;
    }
    spawnSpec = wrapSpawnWithResourceLimits(spawnSpec, { env: childEnv }).spawn;

    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let output = "";
    const append = (buf: Buffer) => {
      if (output.length < MAX_CHECK_LOG_BYTES * 2) {
        output += buf.toString("utf8");
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    const terminateChild = () => {
      if (!child.pid) return;
      const pid = child.pid;
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore.
        }
      }
      setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
        }
      }, 1000).unref();
    };

    let timedOut = false;
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      terminateChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);

    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: cancelled ? null : code,
        timedOut,
        cancelled,
        durationMs: Math.max(0, Date.now() - startedAt),
        rawOutput: cancelled && !output.trim() ? "已手动停止检查" : output,
      });
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: cancelled ? null : 127,
        timedOut: false,
        cancelled,
        durationMs: Math.max(0, Date.now() - startedAt),
        rawOutput: cancelled ? "已手动停止检查" : err.message,
      });
    });
  });
}

/**
 * Executes configured project checks in the task's codeRoot and persists transparent
 * check results (never blocks delivery).
 */
export interface TaskCheckStartInfo {
  id: string;
  name: string;
  command: string;
}

export interface ReusableCheckResult {
  codeTreeHash: string;
  /** Base branch tip commit hash captured when the agent ran this check (required for OCC-safe reuse). */
  baseBranchHead?: string | null;
  /** Exact configured command string that actually ran (prevents crediting a pass after command edits). */
  command?: string;
  durationMs: number;
  output: string;
  ranAt: number;
}

function canReuseVerifiedCheck(
  reused: ReusableCheckResult | undefined,
  currentTreeHash: string | null,
  currentBaseBranchHead: string | null,
  expectedCommand?: string,
): boolean {
  if (!reused || !currentTreeHash || reused.codeTreeHash !== currentTreeHash) {
    return false;
  }
  if (expectedCommand !== undefined && reused.command !== undefined && reused.command.trim() !== expectedCommand.trim()) {
    return false;
  }
  if (currentBaseBranchHead) {
    return Boolean(reused.baseBranchHead && reused.baseBranchHead === currentBaseBranchHead);
  }
  return true;
}

function readPriorCheckLog(checksDir: string, prior: TaskCheckResult): string {
  try {
    const logFile = path.join(checksDir, `${prior.id}.log`);
    if (fs.existsSync(logFile)) {
      return fs.readFileSync(logFile, "utf8");
    }
  } catch {
    // Fall back to outputPreview when log file is missing.
  }
  return prior.outputPreview ?? "";
}

function collectExistingSnapshotReusableChecks(
  latestChecks: TaskChecksSnapshot | null | undefined,
  commands: readonly ProjectCheckCommand[],
  checksDir: string,
  expectedTreeHash: string | null,
  expectedBaseBranchHead: string | null,
): Map<string, ReusableCheckResult> {
  const map = new Map<string, ReusableCheckResult>();
  if (!latestChecks || !expectedTreeHash || latestChecks.codeTreeHash !== expectedTreeHash) {
    return map;
  }
  if (expectedBaseBranchHead && latestChecks.baseBranchHead !== expectedBaseBranchHead) {
    return map;
  }
  const cmdById = new Map(commands.map((c) => [c.id, c.command.trim()]));
  for (const r of latestChecks.results) {
    if (!r.passed || r.skipped || r.cancelled || r.outcome === "cancelled") continue;
    const configuredCmd = cmdById.get(r.checkId);
    if (!configuredCmd || configuredCmd !== r.command.trim()) continue;
    map.set(r.checkId, {
      codeTreeHash: expectedTreeHash,
      baseBranchHead: latestChecks.baseBranchHead ?? null,
      command: r.command.trim(),
      durationMs: r.durationMs,
      output: readPriorCheckLog(checksDir, r),
      ranAt: r.ranAt,
    });
  }
  return map;
}

function collectExistingSnapshotFailures(
  latestChecks: TaskChecksSnapshot | null | undefined,
  commands: readonly ProjectCheckCommand[],
  expectedTreeHash: string | null,
  expectedBaseBranchHead: string | null,
): Map<string, TaskCheckResult> {
  const map = new Map<string, TaskCheckResult>();
  if (!latestChecks || !expectedTreeHash || latestChecks.codeTreeHash !== expectedTreeHash) {
    return map;
  }
  if (expectedBaseBranchHead && latestChecks.baseBranchHead !== expectedBaseBranchHead) {
    return map;
  }
  const cmdById = new Map(commands.map((c) => [c.id, c.command.trim()]));
  for (const r of latestChecks.results) {
    if (r.passed || r.skipped || r.cancelled || r.outcome === "cancelled") continue;
    const configuredCmd = cmdById.get(r.checkId);
    if (!configuredCmd || configuredCmd !== r.command.trim()) continue;
    map.set(r.checkId, r);
  }
  return map;
}

/**
 * Passively claims configured check commands verified by the agent during a coding turn
 * onto the exact final `(codeTreeHash, baseBranchHead)` without spawning any child processes
 * or posting noisy system messages to the conversation stream.
 *
 * Returns `null` when zero applicable configured checks were verified on the final tree.
 */
export async function claimVerifiedTaskChecks(
  projectRoot: string,
  taskId: string,
  verifiedResults: ReadonlyMap<string, ReusableCheckResult> | undefined,
  opts: {
    codeTreeHash: string | null;
    baseBranchHead?: string | null;
    changedFiles?: readonly string[];
    diffStats?: TaskDiffStats;
  },
): Promise<TaskChecksSnapshot | null> {
  if (!opts.codeTreeHash || !verifiedResults || verifiedResults.size === 0) return null;
  const base = canonicalRoot(projectRoot);
  const projectMeta = readProjectMeta(base);
  if (isGeneralWorkspaceMeta(projectMeta)) return null;
  const allCommands: ProjectCheckCommand[] = projectMeta.checks?.commands ?? [];
  if (allCommands.length === 0) return null;

  const state = readTaskState(base, taskId);
  const effectiveBaseBranchHead = state.worktree.enabled ? (opts.baseBranchHead ?? null) : null;
  const checksDir = taskChecksDir(base, taskId);

  const mergedReusable = collectExistingSnapshotReusableChecks(
    state.latestChecks,
    allCommands,
    checksDir,
    opts.codeTreeHash,
    effectiveBaseBranchHead,
  );
  const priorFailures = collectExistingSnapshotFailures(
    state.latestChecks,
    allCommands,
    opts.codeTreeHash,
    effectiveBaseBranchHead,
  );
  const cmdById = new Map(allCommands.map((c) => [c.id, c.command.trim()]));
  let freshlyAcceptedCount = 0;
  for (const [checkId, res] of verifiedResults.entries()) {
    const expectedCmd = cmdById.get(checkId);
    if (!expectedCmd) continue;
    if (canReuseVerifiedCheck(res, opts.codeTreeHash, effectiveBaseBranchHead, expectedCmd)) {
      mergedReusable.set(checkId, res);
      priorFailures.delete(checkId);
      freshlyAcceptedCount += 1;
    }
  }
  if (freshlyAcceptedCount === 0) return null;

  const needsPathFilter = allCommands.some((cmd) => Array.isArray(cmd.matchPaths) && cmd.matchPaths.length > 0);
  const changedFiles: readonly string[] =
    opts.changedFiles !== undefined
      ? opts.changedFiles
      : needsPathFilter
        ? ((await inspectTaskWorktree(base, taskId, { syncIndex: false })).changedFiles ?? [])
        : [];

  let applicableCount = 0;
  let verifiedApplicableCount = 0;
  let preservedFailureCount = 0;
  const evaluated = allCommands.map((cmd) => {
    const patterns = (cmd.matchPaths ?? []).map((p) => p.trim()).filter(Boolean);
    const skip = patterns.length > 0 && !matchesCheckPathPatterns(changedFiles, patterns);
    if (!skip) applicableCount += 1;
    const matched = !skip ? mergedReusable.get(cmd.id) : undefined;
    const preservedFailure = !skip && !matched ? priorFailures.get(cmd.id) : undefined;
    if (matched) verifiedApplicableCount += 1;
    if (preservedFailure) preservedFailureCount += 1;
    return { cmd, skip, patterns, matched, preservedFailure };
  });

  if (verifiedApplicableCount === 0) return null;

  const snapId = `chk-${randomBytes(4).toString("hex")}`;
  fs.mkdirSync(checksDir, { recursive: true });
  const results: TaskCheckResult[] = [];
  for (const item of evaluated) {
    const resultId = `${snapId}-${item.cmd.id}`;
    const logRelPath = `checks/${resultId}.log`;
    if (item.skip) {
      const skipReason = "未命中触发路径";
      const skipText = `已跳过：当前任务变更未涉及匹配路径（${item.patterns.join(", ")}）`;
      atomicWriteFile(path.join(checksDir, `${resultId}.log`), `${skipText}\n`);
      results.push({
        id: resultId,
        checkId: item.cmd.id,
        name: item.cmd.name,
        command: item.cmd.command,
        passed: true,
        outcome: "skipped",
        skipped: true,
        skipReason,
        exitCode: 0,
        timedOut: false,
        durationMs: 0,
        outputPreview: skipText,
        logPath: logRelPath,
        ranAt: Date.now(),
      });
      continue;
    }
    if (item.preservedFailure) {
      const prior = item.preservedFailure;
      const priorLog = readPriorCheckLog(checksDir, prior);
      atomicWriteFile(path.join(checksDir, `${resultId}.log`), priorLog);
      results.push({
        ...prior,
        id: resultId,
        name: item.cmd.name,
        command: item.cmd.command,
        logPath: logRelPath,
      });
      continue;
    }
    if (!item.matched) continue;
    const header = `[mangosteen] 复用本轮执行中在同一代码快照（${opts.codeTreeHash.slice(0, 10)}）上通过的检查结果\n`;
    const rawOut = item.matched.output?.startsWith("[mangosteen] 复用")
      ? item.matched.output
      : item.matched.output
        ? `${header}\n${item.matched.output}`
        : header;
    const sanitized = sanitizeOutput(rawOut, MAX_CHECK_LOG_BYTES).text;
    atomicWriteFile(path.join(checksDir, `${resultId}.log`), sanitized);
    const preview = sanitized.length > 2000 ? `${sanitized.slice(0, 600)}\n…\n${sanitized.slice(-1200)}` : sanitized;
    results.push({
      id: resultId,
      checkId: item.cmd.id,
      name: item.cmd.name,
      command: item.cmd.command,
      passed: true,
      outcome: "passed",
      reusedFromRun: true,
      exitCode: 0,
      timedOut: false,
      durationMs: item.matched.durationMs,
      outputPreview: preview,
      logPath: logRelPath,
      ranAt: item.matched.ranAt,
    });
  }

  const allPassed = preservedFailureCount === 0;
  const partial = verifiedApplicableCount + preservedFailureCount < applicableCount;
  const snapshot: TaskChecksSnapshot = {
    id: snapId,
    ranAt: Date.now(),
    codeTreeHash: opts.codeTreeHash,
    ...(effectiveBaseBranchHead ? { baseBranchHead: effectiveBaseBranchHead } : {}),
    allPassed,
    ...(partial ? { partial: true, applicableCount } : {}),
    results,
  };
  await recordTaskChecks(base, taskId, snapshot, opts.diffStats);
  return snapshot;
}

export async function runTaskChecks(
  projectRoot: string,
  taskId: string,
  opts: {
    checkIds?: string[];
    postSystemMessage?: boolean;
    /** Force fresh execution of every selected command even if an identical passing result exists on the current codeTreeHash. */
    forceFresh?: boolean;
    onCheckStart?: (info: TaskCheckStartInfo) => void;
    signal?: AbortSignal;
    /** Optional check results verified during the coding run, reused ONLY when codeTreeHash matches identically. */
    reusableResults?: ReadonlyMap<string, ReusableCheckResult>;
  } = {},
): Promise<TaskChecksSnapshot> {
  const base = canonicalRoot(projectRoot);
  const projectMeta = readProjectMeta(base);
  if (isGeneralWorkspaceMeta(projectMeta)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持项目 Checks");
  }
  const state = readTaskState(base, taskId);
  const codeRoot = resolveTaskCodeRoot(base, state.worktree, taskId);
  const allCommands: ProjectCheckCommand[] = projectMeta.checks?.commands ?? [];
  const selected = allCommands.filter((cmd) => {
    if (opts.checkIds && opts.checkIds.length > 0) return opts.checkIds.includes(cmd.id);
    return true;
  });

  const snapId = `chk-${randomBytes(4).toString("hex")}`;
  const checksDir = taskChecksDir(base, taskId);
  fs.mkdirSync(checksDir, { recursive: true });

  const results: TaskCheckResult[] = [];
  const forceAllSelected = Boolean(opts.checkIds && opts.checkIds.length > 0);
  const needsPathFilter =
    !forceAllSelected && selected.some((cmd) => Array.isArray(cmd.matchPaths) && cmd.matchPaths.length > 0);
  const evaluateCommands = async (): Promise<Array<{ cmd: ProjectCheckCommand; skip: boolean }>> => {
    const preInspection = needsPathFilter ? await inspectTaskWorktree(base, taskId, { syncIndex: false }) : null;
    const changedFilesForFilter = preInspection?.changedFiles ?? [];
    return selected.map((cmd) => {
      const patterns = (cmd.matchPaths ?? []).map((p) => p.trim()).filter(Boolean);
      const skip = !forceAllSelected && patterns.length > 0 && !matchesCheckPathPatterns(changedFilesForFilter, patterns);
      return { cmd, skip };
    });
  };

  let commandsToExecute = await evaluateCommands();
  const failFast = projectMeta.checks?.failFast === true;
  const [preSnap, preBaseBranchHead] = await Promise.all([
    observeGitSnapshot(codeRoot).catch(() => null),
    state.worktree.enabled
      ? resolveBaseBranchTipAsync(base, state.worktree.baseBranch, state.worktree.baseRef).catch(() => null)
      : Promise.resolve(null),
  ]);
  const preHash = preSnap?.fingerprint ?? null;

  // Build effective reuse pool for same-(codeTreeHash, baseBranchHead) passing results:
  // - Disabled when `forceFresh` is true or when the user explicitly requests specific `checkIds`.
  // - Disabled when `state.latestChecks` is already a complete green snapshot on this exact tree
  //   (so clicking "Re-run" / `/check` on an already-passing snapshot always performs a real fresh run).
  const alreadyFullGreenOnCurrentTree = Boolean(
    state.latestChecks &&
      state.latestChecks.allPassed &&
      !state.latestChecks.partial &&
      preHash &&
      state.latestChecks.codeTreeHash === preHash &&
      (!preBaseBranchHead || state.latestChecks.baseBranchHead === preBaseBranchHead),
  );
  const effectiveReusable = new Map<string, ReusableCheckResult>();
  if (!opts.forceFresh && !forceAllSelected) {
    if (!alreadyFullGreenOnCurrentTree) {
      for (const [id, res] of collectExistingSnapshotReusableChecks(
        state.latestChecks,
        allCommands,
        checksDir,
        preHash,
        preBaseBranchHead,
      )) {
        effectiveReusable.set(id, res);
      }
    }
    if (opts.reusableResults) {
      for (const [id, res] of opts.reusableResults.entries()) {
        effectiveReusable.set(id, res);
      }
    }
  }
  const allowReuse = effectiveReusable.size > 0;
  const hasCommandNeedingExec = commandsToExecute.some((item) => {
    if (item.skip) return false;
    if (allowReuse && canReuseVerifiedCheck(effectiveReusable.get(item.cmd.id), preHash, preBaseBranchHead, item.cmd.command)) {
      return false;
    }
    return true;
  });
  let codeTreeHash: string | null = null;
  let baseBranchHead: string | null = null;

  const runSelectedCommands = async (refreshSnapshot: boolean) =>
    withCodeRootLock(codeRoot, "read", { kind: "checks:run", taskId }, async () => {
      if (refreshSnapshot) {
        commandsToExecute = await evaluateCommands();
      }
      const [gitSnap, capturedBaseHead] = await Promise.all([
        observeGitSnapshot(codeRoot),
        state.worktree.enabled
          ? resolveBaseBranchTipAsync(base, state.worktree.baseBranch, state.worktree.baseRef)
          : Promise.resolve(null),
      ]);
      codeTreeHash = gitSnap?.fingerprint ?? null;
      baseBranchHead = capturedBaseHead;
      let priorFailed = false;
      let executedAnyCommand = false;

      for (const { cmd, skip } of commandsToExecute) {
        const resultId = `${snapId}-${cmd.id}`;
        const logRelPath = `checks/${resultId}.log`;
        if (opts.signal?.aborted) {
          const cancelText = "已手动停止检查";
          atomicWriteFile(path.join(checksDir, `${resultId}.log`), `${cancelText}\n`);
          results.push({
            id: resultId,
            checkId: cmd.id,
            name: cmd.name,
            command: cmd.command,
            passed: false,
            outcome: "cancelled",
            cancelled: true,
            exitCode: null,
            timedOut: false,
            durationMs: 0,
            outputPreview: cancelText,
            logPath: logRelPath,
            ranAt: Date.now(),
          });
          continue;
        }
        if (skip) {
          const patterns = (cmd.matchPaths ?? []).map((p) => p.trim()).filter(Boolean);
          const skipReason = "未命中触发路径";
          const skipText = `已跳过：当前任务变更未涉及匹配路径（${patterns.join(", ")}）`;
          atomicWriteFile(path.join(checksDir, `${resultId}.log`), `${skipText}\n`);
          results.push({
            id: resultId,
            checkId: cmd.id,
            name: cmd.name,
            command: cmd.command,
            passed: true,
            outcome: "skipped",
            skipped: true,
            skipReason,
            exitCode: 0,
            timedOut: false,
            durationMs: 0,
            outputPreview: skipText,
            logPath: logRelPath,
            ranAt: Date.now(),
          });
          continue;
        }
        if (failFast && priorFailed) {
          const skipReason = "前置检查未通过";
          const skipText = "已跳过：前置检查未通过（failFast 已短路后续检查）";
          atomicWriteFile(path.join(checksDir, `${resultId}.log`), `${skipText}\n`);
          results.push({
            id: resultId,
            checkId: cmd.id,
            name: cmd.name,
            command: cmd.command,
            passed: true,
            outcome: "skipped",
            skipped: true,
            skipReason,
            exitCode: 0,
            timedOut: false,
            durationMs: 0,
            outputPreview: skipText,
            logPath: logRelPath,
            ranAt: Date.now(),
          });
          continue;
        }
        const reused = allowReuse ? effectiveReusable.get(cmd.id) : undefined;
        if (canReuseVerifiedCheck(reused, codeTreeHash, baseBranchHead, cmd.command)) {
          const matchedReused = reused!;
          const header = `[mangosteen] 复用本轮执行中在同一代码快照（${codeTreeHash!.slice(0, 10)}）上通过的检查结果\n`;
          const fullLog = matchedReused.output?.startsWith("[mangosteen] 复用")
            ? matchedReused.output
            : matchedReused.output
              ? `${header}\n${matchedReused.output}`
              : header;
          const sanitized = sanitizeOutput(fullLog, MAX_CHECK_LOG_BYTES).text;
          atomicWriteFile(path.join(checksDir, `${resultId}.log`), sanitized);
          const preview = sanitized.length > 2000 ? `${sanitized.slice(0, 600)}\n…\n${sanitized.slice(-1200)}` : sanitized;
          results.push({
            id: resultId,
            checkId: cmd.id,
            name: cmd.name,
            command: cmd.command,
            passed: true,
            outcome: "passed",
            reusedFromRun: true,
            exitCode: 0,
            timedOut: false,
            durationMs: matchedReused.durationMs,
            outputPreview: preview,
            logPath: logRelPath,
            ranAt: matchedReused.ranAt,
          });
          continue;
        }
        opts.onCheckStart?.({ id: cmd.id, name: cmd.name, command: cmd.command });
        executedAnyCommand = true;
        const res = await execCheckCommand(codeRoot, cmd.command, DEFAULT_CHECK_TIMEOUT_MS, opts.signal, {
          projectRoot: base,
          ...(state.worktree.enabled
            ? {
                expectedWorktreePath: state.worktree.path,
                expectedBranch: state.worktree.branch,
              }
            : {}),
        });
        const sanitized = sanitizeOutput(res.rawOutput, MAX_CHECK_LOG_BYTES).text;
        atomicWriteFile(path.join(checksDir, `${resultId}.log`), sanitized);
        const preview = sanitized.length > 2000 ? `${sanitized.slice(0, 600)}\n…\n${sanitized.slice(-1200)}` : sanitized;
        const passed = !res.cancelled && !res.timedOut && res.exitCode === 0;
        if (!passed && !res.cancelled) {
          priorFailed = true;
        }
        results.push({
          id: resultId,
          checkId: cmd.id,
          name: cmd.name,
          command: cmd.command,
          passed,
          outcome: res.cancelled ? "cancelled" : res.timedOut ? "timed_out" : passed ? "passed" : "failed",
          ...(res.cancelled ? { cancelled: true } : {}),
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          durationMs: res.durationMs,
          outputPreview: preview,
          logPath: logRelPath,
          ranAt: Date.now(),
        });
      }

      // Guard against out-of-band file mutations during check execution: if the working tree
      // fingerprint drifted while checks were running, never stamp the result as valid for the pre-run hash.
      if (executedAnyCommand && codeTreeHash) {
        const afterSnap = await observeGitSnapshot(codeRoot).catch(() => null);
        if (!afterSnap?.fingerprint || afterSnap.fingerprint !== codeTreeHash) {
          codeTreeHash = null;
        }
      }
    });

  if (hasCommandNeedingExec) {
    const slotRan = await withGlobalCheckSlot(
      () => opts.onCheckStart?.({ id: "__queue__", name: "等待检查槽位", command: "" }),
      () => runSelectedCommands(true),
      opts.signal,
    );
    if (slotRan === null && opts.signal?.aborted) {
      for (const { cmd } of commandsToExecute) {
        const resultId = `${snapId}-${cmd.id}`;
        const logRelPath = `checks/${resultId}.log`;
        const cancelText = "已手动停止检查";
        atomicWriteFile(path.join(checksDir, `${resultId}.log`), `${cancelText}\n`);
        results.push({
          id: resultId,
          checkId: cmd.id,
          name: cmd.name,
          command: cmd.command,
          passed: false,
          outcome: "cancelled",
          cancelled: true,
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          outputPreview: cancelText,
          logPath: logRelPath,
          ranAt: Date.now(),
        });
      }
    }
  } else {
    await runSelectedCommands(false);
  }

  const isSubsetRun = forceAllSelected && selected.length < allCommands.length;
  const snapshot: TaskChecksSnapshot = {
    id: snapId,
    ranAt: Date.now(),
    codeTreeHash,
    ...(baseBranchHead ? { baseBranchHead } : {}),
    allPassed: results.length > 0 ? results.every((r) => r.passed) : true,
    ...(isSubsetRun ? { partial: true, applicableCount: allCommands.length } : {}),
    results,
  };

  const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
  await recordTaskChecks(base, taskId, snapshot, inspection.diffStats);

  if (opts.postSystemMessage) {
    const summaryLines =
      results.length === 0
        ? ["项目未配置任何 Check 命令，可在项目设置中添加 `typecheck` / `test` 等检查项。"]
        : results.map((r) =>
            r.skipped
              ? `- ⊘ **${r.name}** (\`${r.command}\`) · 已跳过（${r.skipReason ?? "未命中触发路径"}）`
              : r.cancelled
                ? `- ⊘ **${r.name}** (\`${r.command}\`) · 已手动停止`
                : `- ${r.passed ? "✓" : "✗"} **${r.name}** (\`${r.command}\`) · ${(r.durationMs / 1000).toFixed(1)}s${
                    r.passed
                      ? r.reusedFromRun
                        ? "（复用本轮验证）"
                        : ""
                      : r.timedOut
                        ? "（超时）"
                        : `（退出码 ${r.exitCode ?? "?"}）`
                  }`,
          );
    await appendTaskMessage(base, taskId, {
      role: "system",
      text: summaryLines.join("\n"),
      checksSnapshot: snapshot,
    });
  }

  return snapshot;
}

/**
 * History-safe commit preparation before delivery:
 * - Ephemeral `spawn` branches: squashes all task commits since `squashBase` into 1 clean commit.
 * - User-owned `attach` branches: never rewrites commits predating `state.worktree.baseHead` or
 *   already pushed to `origin/<branch>`, and never collapses across merge commits.
 */
async function squashWorktreeForDelivery(
  wt: string,
  taskId: string,
  state: TaskState,
  squashBase: string | null,
  commitMessage: string,
  remoteName = "origin",
): Promise<string> {
  const isOwned = isTaskOwnedEphemeralBranch(state.worktree);
  return withCodeRootLock(wt, "write", { kind: "delivery:squash", taskId }, async () => {
    const curHead = await revParseCommit(wt, "HEAD");
    if (!curHead) {
      throw new MangosteenError("execution_failed", "无法读取当前 Worktree HEAD");
    }
    // Pin and verify the expected task branch at the start of squash so a concurrent checkout to
    // another branch pointing at the same commit can never have that unrelated branch rewritten.
    const expectedBranch = state.worktree.branch?.trim() || null;
    const expectedHeadRef = expectedBranch ? `refs/heads/${expectedBranch}` : null;
    const initialHeadRefRes = await execGit(wt, ["symbolic-ref", "-q", "HEAD"]);
    const initialHeadRef = initialHeadRefRes.code === 0 ? initialHeadRefRes.stdout.toString("utf8").trim() : "";
    if (expectedHeadRef && initialHeadRef !== expectedHeadRef) {
      throw new MangosteenError(
        "conflict",
        `Worktree 当前检出分支与任务分支 ${expectedBranch} 不一致，已中止压缩提交以防改写无关分支`,
      );
    }
    const pinnedTargetRef = expectedHeadRef ?? (initialHeadRef || null);
    if (pinnedTargetRef) {
      const refTip = await revParseCommit(wt, pinnedTargetRef);
      if (refTip !== curHead) {
        throw new MangosteenError(
          "revision_conflict",
          `目标分支 ${expectedBranch ?? pinnedTargetRef} 引用与当前 HEAD 不一致，请重试`,
        );
      }
    }

    if (isOwned) {
      if (squashBase && squashBase !== curHead) {
        await squashBranchCommitsToSingleCommit(wt, squashBase, commitMessage);
      }
      return (await revParseCommit(wt, "HEAD")) ?? curHead;
    }

    // Attach mode: protect pre-task history & commits already published on remote.
    let floor = state.worktree.baseHead ?? squashBase;
    const branch = state.worktree.branch;
    if (branch) {
      const remoteTip = await revParseCommit(wt, `refs/remotes/${remoteName}/${branch}`);
      if (remoteTip && (await isAncestorCommit(wt, remoteTip, curHead))) {
        if (!floor || (await isAncestorCommit(wt, floor, remoteTip))) {
          floor = remoteTip;
        }
      }
    }

    if (!floor || floor === curHead || !(await isAncestorCommit(wt, floor, curHead))) {
      return curHead;
    }

    const hasMerges = await hasMergeCommitsBetween(wt, floor, curHead);
    if (!hasMerges) {
      await squashBranchCommitsToSingleCommit(wt, floor, commitMessage);
      return (await revParseCommit(wt, "HEAD")) ?? curHead;
    }

    // When merges exist inside `floor..HEAD`:
    // 1) If the entire first-parent lineage since `floor` consists ONLY of platform-created sync merges
    //    (`sync(taskId):`) and `wip(taskId):` checkpoints (zero manual user commits or manual merges),
    //    synthesize a single clean commit with `commitMessage` that preserves ALL external merged upstream
    //    parents (`-p floor -p ext1 ...`) so Git merge ancestry remains intact while eliminating raw `wip(...)` noise.
    const wipPrefix = `wip(${taskId}):`;
    const syncMergePrefix = `sync(${taskId}):`;
    const firstParentRes = await execGit(wt, [
      "log",
      "--first-parent",
      "--reverse",
      "--format=%H%x1f%P%x1f%s",
      `${floor}..${curHead}`,
    ]);
    if (firstParentRes.code === 0) {
      const chain = firstParentRes.stdout
        .toString("utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [hash = "", parentsRaw = "", ...subjParts] = line.split("\x1f");
          return {
            hash,
            parents: parentsRaw.split(/\s+/).filter(Boolean),
            subject: subjParts.join("\x1f").trim(),
          };
        });
      const chainStartsAtFloor = chain.length > 0 && chain[0]!.parents[0] === floor;
      const mergeCommits = chain.filter((c) => c.parents.length >= 2);
      const nonMergeCommits = chain.filter((c) => c.parents.length <= 1);
      const canSynthesizeSyncHistory =
        chainStartsAtFloor &&
        mergeCommits.length > 0 &&
        nonMergeCommits.length > 0 &&
        mergeCommits.every((c) => c.subject.startsWith(syncMergePrefix)) &&
        nonMergeCommits.every((c) => c.subject.startsWith(wipPrefix));
      if (canSynthesizeSyncHistory) {
        const rawExtParents: string[] = [];
        for (const c of chain) {
          if (c.parents.length >= 2) {
            for (const p of c.parents.slice(1)) {
              if (p && p !== floor && !rawExtParents.includes(p)) {
                rawExtParents.push(p);
              }
            }
          }
        }
        // Keep only non-redundant external parents (not already an ancestor of floor or a newer external parent).
        const keptExtParents: string[] = [];
        for (let i = 0; i < rawExtParents.length; i++) {
          const candidate = rawExtParents[i]!;
          if (await isAncestorCommit(wt, candidate, floor)) continue;
          let subsumed = false;
          for (let j = i + 1; j < rawExtParents.length; j++) {
            if (await isAncestorCommit(wt, candidate, rawExtParents[j]!)) {
              subsumed = true;
              break;
            }
          }
          if (!subsumed) keptExtParents.push(candidate);
        }
        const treeRes = await execGit(wt, ["rev-parse", `${curHead}^{tree}`]);
        const treeOid = treeRes.code === 0 ? treeRes.stdout.toString("utf8").trim() : "";
        if (!/^[0-9a-f]{40,64}$/i.test(treeOid)) {
          throw new MangosteenError("execution_failed", "创建压缩交付提交失败：无法解析当前提交树");
        }
        const commitEnv = resolveGitCommitEnv(wt);
        const gpgSignRes = await execGit(wt, ["config", "--bool", "--get", "commit.gpgSign"]);
        const shouldSign = gpgSignRes.code === 0 && gpgSignRes.stdout.toString("utf8").trim().toLowerCase() === "true";
        const commitArgs = ["commit-tree", treeOid, "-p", floor];
        for (const ext of keptExtParents) {
          commitArgs.push("-p", ext);
        }
        if (shouldSign) {
          commitArgs.push("--gpg-sign");
        }
        commitArgs.push("-F", "-");
        const synthRes = await execGit(
          wt,
          commitArgs,
          30_000,
          `${commitMessage.trim()}\n`,
          commitEnv,
        );
        if (synthRes.code !== 0) {
          const detail = sanitizeOutput(
            synthRes.stderr.toString("utf8").trim() || synthRes.stdout.toString("utf8").trim(),
            400,
          ).text;
          throw new MangosteenError(
            "execution_failed",
            detail ? `创建压缩交付提交失败：${detail}` : "创建压缩交付提交失败",
          );
        }
        const synthOid = synthRes.stdout.toString("utf8").trim();
        if (!/^[0-9a-f]{40,64}$/i.test(synthOid)) {
          throw new MangosteenError("execution_failed", "创建压缩交付提交失败：返回了无效的提交哈希");
        }
        // New and old commits share the exact same tree (`${curHead}^{tree}`), so advance ONLY the
        // pinned task branch ref atomically with expected old HEAD instead of `git reset --hard` —
        // never clobbering concurrent editor saves or rewriting an unrelated branch.
        if (pinnedTargetRef) {
          const currentHeadRefRes = await execGit(wt, ["symbolic-ref", "-q", "HEAD"]);
          const currentHeadRef = currentHeadRefRes.code === 0 ? currentHeadRefRes.stdout.toString("utf8").trim() : "";
          if (currentHeadRef !== pinnedTargetRef) {
            throw new MangosteenError(
              "revision_conflict",
              `Worktree 分支在提交期间已切换（预期 ${expectedBranch ?? pinnedTargetRef}），已中止以防改写无关分支`,
            );
          }
        }
        const updateArgs = pinnedTargetRef
          ? ["update-ref", "-m", `mangosteen: deliver squash (${taskId})`, pinnedTargetRef, synthOid, curHead]
          : ["update-ref", "--no-deref", "-m", `mangosteen: deliver squash (${taskId})`, "HEAD", synthOid, curHead];
        const updateRes = await execGit(wt, updateArgs, 15_000, undefined, commitEnv);
        if (updateRes.code !== 0) {
          const detail = sanitizeOutput(
            updateRes.stderr.toString("utf8").trim() || updateRes.stdout.toString("utf8").trim(),
            400,
          ).text;
          throw new MangosteenError(
            "revision_conflict",
            detail
              ? `分支 HEAD 在提交期间发生变化，已中止以防覆盖并发改动：${detail}`
              : "分支 HEAD 在提交期间发生变化，已中止以防覆盖并发改动",
          );
        }
        return synthOid;
      }
    }

    // 2) Otherwise (manual non-WIP commits exist before the latest merge), only squash trailing
    //    contiguous `wip(taskId):` checkpoints after the latest merge commit, preserving manual history.
    const latestMergeRes = await execGit(wt, ["rev-list", "--merges", "-n", "1", `${floor}..${curHead}`]);
    const latestMerge = latestMergeRes.code === 0 ? latestMergeRes.stdout.toString("utf8").trim() : "";
    if (!latestMerge || latestMerge === curHead) {
      return curHead;
    }
    const afterMergeRes = await execGit(wt, ["log", "--format=%s", `${latestMerge}..${curHead}`]);
    if (afterMergeRes.code === 0) {
      const subjects = afterMergeRes.stdout
        .toString("utf8")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (subjects.length > 0 && subjects.every((s) => s.startsWith(wipPrefix))) {
        await squashBranchCommitsToSingleCommit(wt, latestMerge, commitMessage);
      }
    }
    return (await revParseCommit(wt, "HEAD")) ?? curHead;
  });
}

/**
 * Transparent local merge delivery (zero hard verification/acceptance gates) with 3-state
 * topology-aware merge:
 * - State A (targetBranch unchecked out): atomic object-layer merge (`update-ref` / `merge-tree`
 *   + `commit-tree`), never switches or blocks on an unrelated dirty main checkout.
 * - State B (targetBranch checked out in main): merges cleanly in main after dirty check.
 * - State C (targetBranch checked out in another worktree): merges in that worktree if idle & clean.
 */
export async function mergeTaskToMain(
  projectRoot: string,
  taskId: string,
  opts: {
    commitMessage?: string;
    targetBranch?: string;
    deleteSourceBranch?: boolean;
    push?: boolean;
    remote?: string;
    activeTaskIds?: ReadonlySet<string>;
  } = {},
): Promise<{
  delivery: TaskDeliveryState;
  cascadeResults: CascadeSyncItemResult[];
}> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持合入分支操作");
  }
  const remoteName =
    opts.push || opts.remote !== undefined
      ? validateGitRemoteName(opts.remote?.trim() || "origin")
      : "origin";
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path) || !state.worktree.branch) {
    throw new MangosteenError("invalid_input", "当前任务没有可合入的独立 Worktree 沙箱");
  }
  const wt = canonicalRoot(state.worktree.path);
  const branch = state.worktree.branch;
  const isOwned = isTaskOwnedEphemeralBranch(state.worktree);
  const commitMessage = (opts.commitMessage?.trim() || state.title || `Task ${taskId}`).trim();

  const mainSnap = await observeGitSnapshot(base);
  if (!mainSnap) {
    throw new MangosteenError("invalid_input", "项目根目录不是有效的 Git 仓库");
  }

  // Commit any unstaged edits in the worktree first; fail loudly if git commit fails (e.g. GPG signing error).
  await commitTaskWipCheckpoint(base, taskId, "final", { throwOnError: true });
  const postWipDirty = await observeGitDirtyStatus(wt);
  if (postWipDirty?.dirty) {
    throw new MangosteenError("execution_failed", "工作区仍存在未提交改动，已中止合入以防止数据丢失");
  }

  let wtInspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
  if (isOwned && wtInspection.aheadCommits === 0 && !wtInspection.dirty) {
    throw new MangosteenError("invalid_input", "当前沙箱相对目标分支没有代码改动可合入");
  }

  let targetBranch = "";
  let landedHash = "";
  // Serialize conflict pre-check, branch squash, and target merge under the main repo write lock.
  await withCodeRootLock(base, "write", { kind: "delivery:merge", taskId }, async () => {
    const lockedMainSnap = await observeGitSnapshot(base);
    if (!lockedMainSnap) {
      throw new MangosteenError("invalid_input", "项目根目录不是有效的 Git 仓库");
    }

    const rawTarget =
      opts.targetBranch?.trim() ||
      state.worktree.baseBranch?.trim() ||
      (await resolveDefaultBaseBranch(base)) ||
      execFileSync("git", ["-C", base, "rev-parse", "--abbrev-ref", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] })
        .toString("utf8")
        .trim();
    targetBranch = validateGitBranchName(rawTarget);

    if (targetBranch === branch) {
      throw new MangosteenError("invalid_input", `目标分支与当前任务分支相同（${branch}），请使用「整理提交 / 推送」或选择其他目标分支`);
    }

    wtInspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
    const targetLocalTip = await revParseCommit(base, `refs/heads/${targetBranch}`);
    const targetRemoteTip = targetLocalTip ? null : await revParseCommit(base, `refs/remotes/${remoteName}/${targetBranch}`);
    const targetRefForDiff = targetLocalTip
      ? `refs/heads/${targetBranch}`
      : targetRemoteTip
        ? `refs/remotes/${remoteName}/${targetBranch}`
        : null;
    if (!targetRefForDiff) {
      throw new MangosteenError("not_found", `未找到目标分支 ${targetBranch}`);
    }

    const taskHeadBeforeSquash = await revParseCommit(wt, "HEAD");
    if (taskHeadBeforeSquash && (await isAncestorCommit(base, taskHeadBeforeSquash, targetRefForDiff))) {
      throw new MangosteenError("invalid_input", `当前分支相对 ${targetBranch} 没有新的代码改动可合入`);
    }

    // Locate where `targetBranch` is currently checked out (State A / B / C); fail closed if topology cannot be read.
    const worktrees = await listGitWorktrees(base, { strict: true });
    const targetWt = worktrees.find((w) => !(w.prunable && w.missing) && w.branch === targetBranch) ?? null;

    if (targetWt?.isMain && lockedMainSnap.dirty) {
      throw new MangosteenError(
        "conflict",
        `主仓库当前正检出 ${targetBranch} 且存在未提交改动，请先清理或暂存主仓库后再合入`,
      );
    }

    if (targetWt && !targetWt.isMain) {
      const idx = readTaskIndex(base);
      const occupantTask = idx.tasks.find((t) => t.worktreePath && canonicalRoot(t.worktreePath) === targetWt.path);
      if (occupantTask && opts.activeTaskIds?.has(occupantTask.id)) {
        throw new MangosteenError(
          "conflict",
          `目标分支 ${targetBranch} 正在被运行中的任务「${occupantTask.title}」使用，请等待其完成后再合入`,
        );
      }
      const otherDirty = await observeGitDirtyStatus(targetWt.path).catch(() => null);
      if (otherDirty?.dirty) {
        throw new MangosteenError(
          "conflict",
          `目标分支 ${targetBranch} 所在工作区（${occupantTask ? `任务「${occupantTask.title}」` : targetWt.path}）存在未提交改动，请先清理后再合入`,
        );
      }
    }

    const preConflict = await inspectMergeTreeConflict(base, {
      leftRef: targetRefForDiff,
      rightRef: branch,
    });
    if (!preConflict.unavailable && !preConflict.clean) {
      const fileHint =
        preConflict.conflictFiles.length > 0
          ? `（冲突文件：${preConflict.conflictFiles.slice(0, 6).join(", ")}${
              preConflict.conflictFiles.length > 6 ? ` 等共 ${preConflict.conflictFiles.length} 个` : ""
            }）`
          : "";
      throw new MangosteenError(
        "conflict",
        `合入 ${targetBranch} 存在冲突${fileHint}，未改写当前任务分支。建议先同步 ${targetBranch} 并在对话中让 Agent 解决冲突。`,
      );
    }

    const taskHeadOid = await squashWorktreeForDelivery(
      wt,
      taskId,
      state,
      wtInspection.baseHead,
      commitMessage,
      remoteName,
    );

    if (!targetWt) {
      // State A: targetBranch is not checked out anywhere — atomic object-layer merge.
      const merged = await mergeIntoUncheckedOutBranch(base, {
        targetBranch,
        taskHeadOid,
        commitMessage,
        remote: remoteName,
        fallbackWorktreePath: wt,
        taskId,
      });
      landedHash = merged.landedHash;
    } else if (targetWt.isMain) {
      // State B: targetBranch is checked out in main workspace.
      try {
        try {
          execFileSync("git", ["-C", base, "merge", "--ff-only", branch], {
            stdio: ["ignore", "pipe", "pipe"],
            env: resolveGitCommitEnv(base),
          });
        } catch {
          execFileSync("git", ["-C", base, "merge", "--no-ff", "-m", commitMessage, branch], {
            stdio: ["ignore", "pipe", "pipe"],
            env: resolveGitCommitEnv(base),
          });
        }
        landedHash = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] })
          .toString("utf8")
          .trim();
      } catch (err) {
        try {
          execFileSync("git", ["-C", base, "merge", "--abort"], { stdio: "ignore" });
        } catch {
          // Ignore.
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new MangosteenError(
          "conflict",
          `合入 ${targetBranch} 遇到冲突，已自动中止合并。建议先同步 ${targetBranch} 并在对话中让 Agent 解决冲突：${sanitizeOutput(msg, 500).text}`,
        );
      }
    } else {
      // State C: targetBranch is checked out in another clean, idle worktree.
      await withCodeRootLock(targetWt.path, "write", { kind: "delivery:merge-target-wt", taskId }, () => {
        try {
          try {
            execFileSync("git", ["-C", targetWt.path, "merge", "--ff-only", branch], {
              stdio: ["ignore", "pipe", "pipe"],
              env: resolveGitCommitEnv(targetWt.path),
            });
          } catch {
            execFileSync("git", ["-C", targetWt.path, "merge", "--no-ff", "-m", commitMessage, branch], {
              stdio: ["ignore", "pipe", "pipe"],
              env: resolveGitCommitEnv(targetWt.path),
            });
          }
          landedHash = execFileSync("git", ["-C", targetWt.path, "rev-parse", "HEAD"], {
            stdio: ["ignore", "pipe", "pipe"],
          })
            .toString("utf8")
            .trim();
        } catch (err) {
          try {
            execFileSync("git", ["-C", targetWt.path, "merge", "--abort"], { stdio: "ignore" });
          } catch {
            // Ignore.
          }
          const msg = err instanceof Error ? err.message : String(err);
          throw new MangosteenError(
            "conflict",
            `合入 ${targetBranch} 遇到冲突，已自动中止合并。建议先同步 ${targetBranch} 后重试：${sanitizeOutput(msg, 500).text}`,
          );
        }
      });
    }
  });

  const landedCodeTreeHash = await computeCommitContentTreeFingerprint(base, landedHash);
  let delivery: TaskDeliveryState = {
    deliveredAt: Date.now(),
    mode: "local_merge",
    commitHash: landedHash,
    shortHash: landedHash.slice(0, 8),
    commitMessage,
    targetBranch,
    filesCount: wtInspection.diffStats.filesChanged,
    codeTreeHash: landedCodeTreeHash,
  };

  // Cleanup: spawn branches are removed automatically; attached user branches are preserved unless explicitly requested.
  const shouldDeleteSourceBranch = isOwned || opts.deleteSourceBranch === true;
  await cleanupTaskWorktree(base, taskId, {
    force: true,
    deleteBranch: shouldDeleteSourceBranch,
    allowDeleteUnownedBranch: opts.deleteSourceBranch === true,
  });
  await recordTaskDelivery(base, taskId, delivery, {
    closeTask: true,
    clearWorktree: true,
    preserveBranch: !shouldDeleteSourceBranch,
  });

  if (opts.push && targetBranch) {
    try {
      const remoteUrl = await getGitRemoteUrl(base, remoteName);
      if (!remoteUrl) {
        throw new MangosteenError("invalid_input", `未配置远程仓库 ${remoteName}，无法执行推送`);
      }
      await withCodeRootLock(base, "read", { kind: "delivery:push", taskId }, async () => {
        await pushBranchToRemote(base, targetBranch, remoteName, { forceWithLease: false });
      });
      delivery = {
        ...delivery,
        pushedToRemote: true,
        pushRemote: remoteName,
        pushedAt: Date.now(),
        pushError: null,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      delivery = {
        ...delivery,
        pushedToRemote: false,
        pushRemote: remoteName,
        pushError: sanitizeOutput(reason, 600).text,
      };
    }
    await recordTaskDelivery(base, taskId, delivery, {
      closeTask: true,
      clearWorktree: true,
      preserveBranch: !shouldDeleteSourceBranch,
    });
  }

  const cascadeResults = await cascadeFastForwardCleanWorktrees(base, {
    excludeTaskId: taskId,
    targetBranch,
    targetRef: `refs/heads/${targetBranch}`,
    targetHead: landedHash,
    activeTaskIds: opts.activeTaskIds,
  });
  return { delivery, cascadeResults };
}

/**
 * Direct commit & optional non-force push delivery for tasks attached to an existing branch:
 * squashes only this task's unpushed WIP commits on top of the existing branch history,
 * optionally pushes to origin, and releases the physical worktree while keeping the branch ref intact.
 */
export async function commitTaskAttachedBranch(
  projectRoot: string,
  taskId: string,
  opts: {
    commitMessage?: string;
    push?: boolean;
    remote?: string;
    releaseLocalWorktree?: boolean;
  } = {},
): Promise<{ delivery: TaskDeliveryState }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持分支提交操作");
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path) || !state.worktree.branch) {
    throw new MangosteenError("invalid_input", "当前任务没有活跃的 Worktree 沙箱");
  }
  const remoteName =
    opts.push || opts.remote !== undefined
      ? validateGitRemoteName(opts.remote?.trim() || "origin")
      : "origin";
  const wt = canonicalRoot(state.worktree.path);
  const branch = state.worktree.branch;
  const commitMessage = (opts.commitMessage?.trim() || state.title || `Task ${taskId}`).trim();

  // Fail loudly if git commit fails (e.g. GPG signing failure) so worktree is NEVER cleaned with dirty edits.
  await commitTaskWipCheckpoint(base, taskId, "final", { throwOnError: true });
  const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
  if (inspection.dirty) {
    throw new MangosteenError("execution_failed", "工作区仍存在未提交改动，已保留 Worktree 以防止改动丢失");
  }
  if (inspection.aheadCommits === 0) {
    throw new MangosteenError("invalid_input", "当前分支工作区没有新的改动可整理提交");
  }

  const headHash = await squashWorktreeForDelivery(
    wt,
    taskId,
    state,
    inspection.baseHead,
    commitMessage,
    remoteName,
  );

  // Verify the branch ref actually contains the new commit and the worktree has zero pending edits
  // before recording delivery or releasing the worktree directory.
  const [postDirty, branchRefTip] = await Promise.all([
    observeGitDirtyStatus(wt),
    revParseCommit(base, `refs/heads/${branch}`),
  ]);
  if (postDirty?.dirty) {
    throw new MangosteenError("execution_failed", "整理提交后工作区仍存在未提交改动，已保留 Worktree 以防止改动丢失");
  }
  if (!branchRefTip || branchRefTip !== headHash) {
    throw new MangosteenError("execution_failed", `目标分支 ${branch} 未包含已整理提交，已中止释放 Worktree`);
  }
  if (state.worktree.baseHead && headHash === state.worktree.baseHead) {
    throw new MangosteenError("execution_failed", "未能生成新的交付提交，已保留 Worktree 以防止改动丢失");
  }

  const committedCodeTreeHash = (await computeCommitContentTreeFingerprint(base, headHash)) ?? inspection.codeTreeHash;
  let delivery: TaskDeliveryState = {
    deliveredAt: Date.now(),
    mode: "branch_commit",
    commitHash: headHash,
    shortHash: headHash.slice(0, 8),
    commitMessage,
    targetBranch: branch,
    filesCount: inspection.diffStats.filesChanged,
    codeTreeHash: committedCodeTreeHash,
  };

  if (opts.push) {
    try {
      const remoteUrl = await getGitRemoteUrl(base, remoteName);
      if (!remoteUrl) {
        throw new MangosteenError("invalid_input", `未配置远程仓库 ${remoteName}，无法执行推送`);
      }
      await withCodeRootLock(wt, "read", { kind: "delivery:push-branch", taskId }, async () => {
        await pushBranchToRemote(wt, branch, remoteName, { forceWithLease: false });
      });
      delivery = {
        ...delivery,
        pushedToRemote: true,
        pushRemote: remoteName,
        pushedAt: Date.now(),
        pushError: null,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      delivery = {
        ...delivery,
        pushedToRemote: false,
        pushRemote: remoteName,
        pushError: sanitizeOutput(reason, 600).text,
      };
    }
  }

  const release = opts.releaseLocalWorktree !== false;
  if (release) {
    await cleanupTaskWorktree(base, taskId, { force: true, deleteBranch: false });
  }
  await recordTaskDelivery(base, taskId, delivery, {
    closeTask: release,
    clearWorktree: release,
    preserveBranch: true,
    // Advance baseHead when retaining the worktree so staged milestone commits are never
    // squashed away by subsequent delivery rounds on the same attached branch.
    ...(!release
      ? {
          advanceBaseHead: headHash,
          diffStats: { additions: 0, deletions: 0, filesChanged: 0 },
        }
      : {}),
  });
  return { delivery };
}

/**
 * Pushes an already locally-merged or branch-committed task's target branch to the configured
 * Git remote (strictly non-force). Persists push success or failure on `task.delivery`.
 */
export async function pushTaskDeliveryToRemote(
  projectRoot: string,
  taskId: string,
  opts: { remote?: string; expectedCommitHash?: string } = {},
): Promise<{ delivery: TaskDeliveryState }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持推送操作");
  }
  const state = readTaskState(base, taskId);
  const existing = state.delivery;
  if (!existing || (existing.mode !== "local_merge" && existing.mode !== "branch_commit") || !existing.targetBranch) {
    throw new MangosteenError("invalid_input", "仅已本地合入或已提交分支的任务支持推送到远端");
  }
  const expectedCommitHash = opts.expectedCommitHash?.trim();
  if (expectedCommitHash && existing.commitHash && existing.commitHash !== expectedCommitHash) {
    throw new MangosteenError("revision_conflict", "该推送操作对应的交付提交已过期，请重新打开交付状态后再操作");
  }
  const remoteName = validateGitRemoteName(opts.remote?.trim() || existing.pushRemote || "origin");
  const remoteUrl = await getGitRemoteUrl(base, remoteName);
  if (!remoteUrl) {
    throw new MangosteenError("invalid_input", `未配置远程仓库 ${remoteName}，无法执行推送`);
  }
  const targetBranch = existing.targetBranch;
  // Validate that the confirmed delivery commit is still the exact branch tip for branch_commit
  // (or still present in targetBranch history for local_merge) BEFORE touching the remote or overwriting pushError.
  await withCodeRootLock(base, "read", { kind: "delivery:push-preflight", taskId }, async () => {
    const branchTip = await revParseCommit(base, `refs/heads/${targetBranch}`);
    if (!branchTip) {
      throw new MangosteenError("not_found", `本地分支 ${targetBranch} 不存在，无法推送`);
    }
    if (existing.mode === "branch_commit" && existing.commitHash) {
      if (branchTip !== existing.commitHash) {
        throw new MangosteenError(
          "revision_conflict",
          `分支 ${targetBranch} 已包含后续新提交（当前交付为 ${existing.shortHash ?? existing.commitHash.slice(0, 8)}），已拒绝直接推送以防发布未整理 WIP；请先重新交付提交后再推送`,
        );
      }
    } else if (existing.mode === "local_merge" && existing.commitHash) {
      if (!(await isAncestorCommit(base, existing.commitHash, branchTip))) {
        throw new MangosteenError(
          "revision_conflict",
          `目标分支 ${targetBranch} 已不再包含原交付提交 ${existing.shortHash ?? existing.commitHash.slice(0, 8)}，已中止推送`,
        );
      }
    }
  });
  try {
    await withCodeRootLock(base, "read", { kind: "delivery:push", taskId }, async () => {
      await pushBranchToRemote(base, targetBranch, remoteName, {
        forceWithLease: false,
        // Pin branch_commit push to the exact confirmed commit OID so concurrent commits cannot be published.
        ...(existing.mode === "branch_commit" && existing.commitHash ? { commitHash: existing.commitHash } : {}),
      });
    });
    const updated: TaskDeliveryState = {
      ...existing,
      pushedToRemote: true,
      pushRemote: remoteName,
      pushedAt: Date.now(),
      pushError: null,
    };
    await recordTaskDelivery(base, taskId, updated, { closeTask: state.status === "closed", clearWorktree: false });
    return { delivery: updated };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const failed: TaskDeliveryState = {
      ...existing,
      pushedToRemote: false,
      pushRemote: remoteName,
      pushError: sanitizeOutput(reason, 600).text,
    };
    await recordTaskDelivery(base, taskId, failed, { closeTask: state.status === "closed", clearWorktree: false }).catch(() => {});
    if (err instanceof MangosteenError) throw err;
    throw new MangosteenError("execution_failed", `推送 ${targetBranch} 到 ${remoteName} 失败: ${sanitizeOutput(reason, 600).text}`);
  }
}

/**
 * Squashes worktree commits, pushes branch, and opens a GitHub or Gitee PR.
 * Optionally releases the local worktree immediately if the user prefers.
 */
export async function createTaskPr(
  projectRoot: string,
  taskId: string,
  opts: {
    commitMessage?: string;
    prTitle?: string;
    prBody?: string;
    baseBranch?: string;
    releaseLocalWorktree?: boolean;
    githubDeps?: GitHubCommandDeps;
    giteeDeps?: GiteeApiDeps;
  } = {},
): Promise<{ delivery: TaskDeliveryState; pr: TaskPrLink }> {
  const base = canonicalRoot(projectRoot);
  const projectMeta = readProjectMeta(base);
  if (isGeneralWorkspaceMeta(projectMeta)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持创建 PR 操作");
  }
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path) || !state.worktree.branch) {
    throw new MangosteenError("invalid_input", "当前任务没有活跃的 Worktree 沙箱");
  }
  const remote = await detectRemoteProvider(base, projectMeta);
  if (!remote.provider || !remote.repo) {
    throw new MangosteenError("invalid_input", "未检测到有效的 GitHub 或 Gitee 远程仓库配置");
  }

  const wt = canonicalRoot(state.worktree.path);
  const branch = state.worktree.branch;
  const commitMessage = (opts.commitMessage?.trim() || state.title || `Task ${taskId}`).trim();
  const prTitle = (opts.prTitle?.trim() || commitMessage).trim();
  const explicitPrBody = opts.prBody !== undefined && opts.prBody.trim() ? opts.prBody.trim() : undefined;
  const isOwned = isTaskOwnedEphemeralBranch(state.worktree);
  const baseBranch =
    opts.baseBranch?.trim() ||
    state.worktree.baseBranch ||
    projectMeta.github?.defaultBaseBranch ||
    projectMeta.gitee?.defaultBaseBranch ||
    (await resolveDefaultBaseBranch(base)) ||
    "main";

  await commitTaskWipCheckpoint(base, taskId, "pr", { throwOnError: true });
  const prePrDirty = await observeGitDirtyStatus(wt);
  if (prePrDirty?.dirty) {
    throw new MangosteenError("execution_failed", "工作区仍存在未提交改动，无法创建/更新 PR");
  }
  const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
  if (isOwned && inspection.aheadCommits === 0 && !inspection.dirty) {
    throw new MangosteenError("invalid_input", "当前沙箱没有可推送的代码改动");
  }

  const squashBase = inspection.baseHead;
  const headHash = await squashWorktreeForDelivery(wt, taskId, state, squashBase, commitMessage, "origin");

  let defaultCreateBody = `Created by Mangosteen for ${taskId}.`;
  if (!explicitPrBody) {
    const obs = await observeGitChanges(wt, {
      sinceHead: squashBase,
      includeDiff: false,
      includeCommits: false,
    }).catch(() => null);
    if (obs) {
      const fallback = buildFallbackDeliveryText({
        subject: prTitle,
        files: obs.files,
        diffStats: inspection.diffStats,
      });
      if (fallback.prBody.trim()) defaultCreateBody = fallback.prBody.trim();
    }
  }

  await pushBranchToRemote(wt, branch, "origin", { forceWithLease: isOwned });

  let pr: TaskPrLink;
  if (remote.provider === "github") {
    const created = await createOrUpdateGitHubPr(
      {
        root: wt,
        repo: remote.repo,
        headBranch: branch,
        baseBranch,
        title: prTitle,
        ...(explicitPrBody !== undefined ? { body: explicitPrBody } : {}),
        defaultCreateBody,
      },
      opts.githubDeps,
    );
    pr = {
      provider: "github",
      repo: remote.repo,
      number: created.number,
      url: created.url,
      title: created.title || prTitle,
      headBranch: branch,
      baseBranch,
      state: "open",
      lastSyncedAt: Date.now(),
    };
  } else {
    const created = await createOrUpdateGiteePr(
      {
        repo: remote.repo,
        enterprise: projectMeta.gitee?.enterprise ?? null,
        headBranch: branch,
        baseBranch,
        title: prTitle,
        ...(explicitPrBody !== undefined ? { body: explicitPrBody } : {}),
        defaultCreateBody,
      },
      opts.giteeDeps,
    );
    pr = {
      provider: "gitee",
      repo: remote.repo,
      number: created.number,
      providerId: created.providerId ?? null,
      url: created.url,
      title: created.title || prTitle,
      headBranch: branch,
      baseBranch,
      state: "open",
      lastSyncedAt: Date.now(),
    };
  }

  const delivery: TaskDeliveryState = {
    deliveredAt: Date.now(),
    mode: "pr",
    commitHash: headHash,
    shortHash: headHash.slice(0, 8),
    commitMessage,
    targetBranch: baseBranch,
    filesCount: inspection.diffStats.filesChanged,
    codeTreeHash: inspection.codeTreeHash,
    pr,
  };

  if (opts.releaseLocalWorktree) {
    await cleanupTaskWorktree(base, taskId, { force: true, deleteBranch: false });
  }
  await recordTaskDelivery(base, taskId, delivery, {
    closeTask: false,
    clearWorktree: Boolean(opts.releaseLocalWorktree),
  });
  await updateTaskIndexDiffStats(base, taskId, opts.releaseLocalWorktree ? { additions: 0, deletions: 0, filesChanged: 0 } : inspection.diffStats).catch(() => {});

  return { delivery, pr };
}

export type PrWorktreeRetainReason = "task_busy" | "worktree_locked" | "git_unreadable" | "dirty_or_diverged";

/**
 * Syncs PR state from GitHub/Gitee; if merged, safely cleans up the local
 * worktree & branch and closes the task only when local edits cannot be lost.
 * Both manual and background sync share the same fail-closed protection by default.
 */
export async function syncTaskPrStatus(
  projectRoot: string,
  taskId: string,
  opts: {
    githubDeps?: GitHubCommandDeps;
    giteeDeps?: GiteeApiDeps;
    /**
     * Kept for backward compatibility. Fail-closed safe cleanup is now always the default
     * unless `forceDiscardWorktree: true` is explicitly passed.
     */
    safeAutoCleanup?: boolean;
    /** Explicitly discard dirty or diverged local worktree edits on merged PR sync. Defaults to false. */
    forceDiscardWorktree?: boolean;
    /** True when the task currently has an active run/pipeline; blocks destructive cleanup. */
    isTaskBusy?: boolean;
  } = {},
): Promise<{
  pr: TaskPrLink;
  merged: boolean;
  cleanedWorktree: boolean;
  retainedWorktree?: boolean;
  retainReason?: PrWorktreeRetainReason;
}> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持同步 PR 状态");
  }
  const state = readTaskState(base, taskId);
  const existingPr = state.delivery?.pr;
  if (!existingPr) {
    throw new MangosteenError("not_found", "当前任务尚未关联 PR");
  }

  let updatedPr: TaskPrLink;
  if (existingPr.provider === "github") {
    const view = await viewGitHubPr({ root: base, repo: existingPr.repo, prNumber: existingPr.number }, opts.githubDeps);
    updatedPr = {
      ...existingPr,
      state: view.state,
      mergedAt: view.mergedAt ?? null,
      mergeCommit: view.mergeCommit ?? null,
      ...(view.headRefOid ? { headRefOid: view.headRefOid } : {}),
      ...(view.ciStatus !== undefined ? { ciStatus: view.ciStatus } : {}),
      ...(view.ciFailedNames ? { ciFailedNames: view.ciFailedNames } : { ciFailedNames: undefined }),
      lastSyncedAt: Date.now(),
    };
  } else {
    const view = await viewGiteePr(
      {
        repo: existingPr.repo,
        enterprise: readProjectMeta(base).gitee?.enterprise ?? null,
        prNumber: existingPr.number,
        providerId: existingPr.providerId ?? null,
      },
      opts.giteeDeps,
    );
    updatedPr = {
      ...existingPr,
      state: view.state,
      mergedAt: view.mergedAt ?? null,
      mergeCommit: view.mergeCommit ?? null,
      lastSyncedAt: Date.now(),
    };
  }

  const merged = updatedPr.state === "merged";
  let cleanedWorktree = false;
  let retainedWorktree = false;
  let retainReason: PrWorktreeRetainReason | undefined;

  if (merged) {
    const latestState = readTaskState(base, taskId);
    const hasWorktree = Boolean(latestState.worktree.path || latestState.worktree.branch);
    const forceDiscard = opts.forceDiscardWorktree === true;

    if (hasWorktree && forceDiscard) {
      if (opts.isTaskBusy) {
        throw new MangosteenError("revision_conflict", "当前任务正在运行，无法强制清理 Worktree");
      }
      const cleanup = await cleanupTaskWorktree(base, taskId, { force: true, deleteBranch: true });
      cleanedWorktree = cleanup.cleaned;
    } else if (hasWorktree) {
      const deliveredSha = latestState.delivery?.commitHash ?? updatedPr.headRefOid ?? null;

      const evaluateAndCleanSafely = async (
        parentLeaseId?: string,
      ): Promise<{
        cleaned: boolean;
        retainReason?: PrWorktreeRetainReason;
      }> => {
        if (opts.isTaskBusy) {
          return { cleaned: false, retainReason: "task_busy" };
        }
        let insp: Awaited<ReturnType<typeof inspectTaskWorktree>>;
        try {
          insp = await inspectTaskWorktree(base, taskId, { syncIndex: false, fresh: true });
        } catch {
          return { cleaned: false, retainReason: "git_unreadable" };
        }

        if (insp.exists) {
          // Fail-closed: if Git state or HEAD cannot be read reliably, keep the worktree.
          if (!insp.isGitRepo || !insp.head || !insp.codeTreeHash) {
            return { cleaned: false, retainReason: "git_unreadable" };
          }
          if (insp.dirty) {
            return { cleaned: false, retainReason: "dirty_or_diverged" };
          }
          if (deliveredSha) {
            if (insp.head !== deliveredSha) {
              return { cleaned: false, retainReason: "dirty_or_diverged" };
            }
          } else if (insp.hasUnsavedWork) {
            const landed =
              latestState.worktree.branch && latestState.worktree.baseBranch
                ? await isBranchContentLanded(base, latestState.worktree.baseBranch, latestState.worktree.branch).catch(
                    () => false,
                  )
                : false;
            if (!landed) {
              return { cleaned: false, retainReason: "dirty_or_diverged" };
            }
          }
        } else if (latestState.worktree.branch) {
          let branchTip: string | null = null;
          let refMissing = false;
          try {
            branchTip = execFileSync("git", ["-C", base, "rev-parse", "--verify", `refs/heads/${latestState.worktree.branch}`], {
              stdio: ["ignore", "pipe", "pipe"],
            })
              .toString("utf8")
              .trim();
          } catch {
            // Check whether the branch ref genuinely does not exist vs Git command failed.
            try {
              execFileSync("git", ["-C", base, "rev-parse", "--git-dir"], { stdio: "ignore" });
              refMissing = true;
            } catch {
              return { cleaned: false, retainReason: "git_unreadable" };
            }
          }
          if (!refMissing) {
            if (!branchTip) {
              return { cleaned: false, retainReason: "git_unreadable" };
            }
            if (deliveredSha) {
              if (branchTip !== deliveredSha) {
                return { cleaned: false, retainReason: "dirty_or_diverged" };
              }
            } else {
              const landed = latestState.worktree.baseBranch
                ? await isBranchContentLanded(base, latestState.worktree.baseBranch, latestState.worktree.branch).catch(
                    () => false,
                  )
                : false;
              if (!landed) {
                return { cleaned: false, retainReason: "dirty_or_diverged" };
              }
            }
          }
        }

        const cleanup = await cleanupTaskWorktree(base, taskId, {
          force: true,
          deleteBranch: true,
          ...(parentLeaseId ? { parentLeaseId } : {}),
        });
        return { cleaned: cleanup.cleaned };
      };

      const wtPath = latestState.worktree.path;
      let outcome: { cleaned: boolean; retainReason?: PrWorktreeRetainReason };
      if (wtPath && fs.existsSync(wtPath)) {
        try {
          outcome = await withCodeRootLock(
            wtPath,
            "write",
            { kind: "delivery:sync-pr-cleanup", taskId },
            (lease) => evaluateAndCleanSafely(lease.id),
          );
        } catch (err) {
          if (err instanceof MangosteenError && err.code === "revision_conflict") {
            outcome = { cleaned: false, retainReason: "worktree_locked" };
          } else {
            throw err;
          }
        }
      } else {
        outcome = await evaluateAndCleanSafely();
      }

      cleanedWorktree = outcome.cleaned;
      if (outcome.retainReason) {
        retainedWorktree = true;
        retainReason = outcome.retainReason;
        const retainMessage =
          retainReason === "task_busy" || retainReason === "worktree_locked"
            ? `远端 PR #${updatedPr.number} 已合并，但当前任务或 Worktree 正在执行中，已为你保留工作区供确认。`
            : retainReason === "git_unreadable"
              ? `远端 PR #${updatedPr.number} 已合并，但未能安全读取本地 Worktree Git 状态，已为你保留工作区供确认。`
              : `远端 PR #${updatedPr.number} 已合并，但本地 Worktree 存在未提交改动或新提交，已为你保留工作区供确认。`;
        await appendTaskMessage(base, taskId, {
          role: "system",
          text: retainMessage,
        });
      }
    }
  }

  await recordTaskDelivery(
    base,
    taskId,
    {
      ...state.delivery!,
      pr: updatedPr,
    },
    { closeTask: merged && !retainedWorktree, clearWorktree: merged && cleanedWorktree },
  );

  return {
    pr: updatedPr,
    merged,
    cleanedWorktree,
    ...(retainedWorktree ? { retainedWorktree: true, retainReason } : {}),
  };
}
