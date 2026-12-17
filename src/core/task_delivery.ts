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
  createEmptyGitObservation,
  getGitRemoteUrl,
  inspectMergeTreeConflict,
  isBranchContentLanded,
  observeCommitChanges,
  observeGitChanges,
  observeGitSnapshot,
  observeGitSnapshotWithEntries,
  pushBranchToRemote,
  readGitCommitFile,
  resolveDefaultBaseBranch,
  resolveGitCommitEnv,
  squashBranchCommitsToSingleCommit,
} from "./git.ts";
import { resolveGitToplevel } from "./git/commands.ts";
import { createOrUpdateGiteePr, parseGiteeRepoFromRemoteUrl, viewGiteePr, type GiteeApiDeps } from "./gitee.ts";
import { createOrUpdateGitHubPr, parseGitHubRepoFromRemoteUrl, viewGitHubPr, type GitHubCommandDeps } from "./github.ts";
import {
  appendTaskMessage,
  recordTaskChecks,
  recordTaskDelivery,
} from "./task_engine.ts";
import {
  readProjectMeta,
  readTaskState,
  taskChecksDir,
  updateTaskIndexDiffStats,
} from "./task_store.ts";
import {
  cascadeFastForwardCleanWorktrees,
  cleanupTaskWorktree,
  commitTaskWipCheckpoint,
  inspectTaskWorktree,
  listTaskWipCheckpoints,
  resolveBaseBranchTipAsync,
  resolveTaskCodeRoot,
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
  type TaskCheckResult,
  type TaskChecksSnapshot,
  type TaskDeliveryState,
  type TaskDiffStats,
  type TaskPrLink,
} from "./types.ts";
import { sanitizeOutput, validateGitRemoteName } from "./validate.ts";

const DEFAULT_CHECK_TIMEOUT_MS = 5 * 60_000;

function resolveMaxConcurrentChecks(): number {
  const raw = Number(process.env.MANGOSTEEN_CHECK_CONCURRENCY ?? "");
  if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
  return 1;
}

let activeCheckSlots = 0;
const pendingCheckWaiters: Array<() => void> = [];

async function withGlobalCheckSlot<T>(
  onWait: (() => void) | undefined,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) return null;
  const limit = resolveMaxConcurrentChecks();
  if (activeCheckSlots >= limit) {
    onWait?.();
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
      pendingCheckWaiters.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (!acquired || signal?.aborted) return null;
  }
  activeCheckSlots += 1;
  try {
    return await fn();
  } finally {
    activeCheckSlots = Math.max(0, activeCheckSlots - 1);
    const next = pendingCheckWaiters.shift();
    if (next) next();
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
  branch: string | null;
  baseBranch: string | null;
  baseHead: string | null;
  behindCommits?: number;
  mainDirty?: boolean;
  mainDirtyFilesCount?: number;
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

function resolveDeliveredCommitCandidates(delivery: TaskDeliveryState | null): string[] {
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
      branch: null,
      baseBranch: null,
      baseHead: null,
      mainDirty: false,
      mainDirtyFilesCount: 0,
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
  const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: true });
  const hasActiveWorktree = inspection.exists;
  // Prefer historical delivered commit only when a closed+delivered task has NO unsaved work
  // in an active worktree (e.g. cleaned-up worktree or clean/resurrected worktree); if the user
  // created a PR, edited further, and closed with "keep worktree", preserve the live worktree diff.
  const usesLiveWorkingTree =
    !(state.status === "closed" && Boolean(state.delivery) && !inspection.hasUnsavedWork) &&
    (hasActiveWorktree || (!state.worktree.enabled && state.status !== "closed"));

  let observation: GitObservation;
  let diffStats: TaskDiffStats;
  let baseHead: string | null;
  let baseBranch: string | null = state.worktree.baseBranch;

  if (usesLiveWorkingTree) {
    observation = await observeGitChanges(inspection.codeRoot, {
      sinceHead: inspection.baseHead,
      includeDiff: true,
      includeCommits: true,
    });
    diffStats = inspection.diffStats;
    baseHead = inspection.baseHead;
  } else {
    baseBranch = state.delivery?.targetBranch ?? state.delivery?.pr?.baseBranch ?? state.worktree.baseBranch;
    const candidates = resolveDeliveredCommitCandidates(state.delivery);
    let resolved: Awaited<ReturnType<typeof observeCommitChanges>> | null = null;
    for (const candidate of candidates) {
      const attempt = await observeCommitChanges(base, candidate, {
        includeDiff: true,
        includeCommits: true,
      });
      resolved = attempt;
      if (attempt.found) break;
    }
    if (resolved) {
      observation = resolved.observation;
      diffStats = resolved.diffStats;
      baseHead = resolved.observation.baselineHead;
    } else if (state.delivery) {
      observation = createEmptyGitObservation({
        isGitRepo: inspection.isGitRepo,
        diffStatus: "unavailable",
        diffReason: "该任务缺少可还原的交付提交记录",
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
  const [remote, originRemoteUrl, mainObserved] = await Promise.all([
    detectRemoteProvider(base, projectMeta),
    getGitRemoteUrl(base, "origin").catch(() => null),
    hasActiveWorktree && usesLiveWorkingTree
      ? observeGitSnapshotWithEntries(base).catch(() => null)
      : Promise.resolve(null),
  ]);
  const suggestedCommitMessage = state.title.trim() || `Update from ${state.id}`;

  return {
    taskId,
    codeRoot: inspection.codeRoot,
    isWorktree: hasActiveWorktree,
    branch: state.worktree.branch,
    baseBranch,
    baseHead,
    behindCommits: inspection.behindCommits,
    mainDirty: Boolean(mainObserved?.snapshot.dirty),
    mainDirtyFilesCount: mainObserved?.entries.length ?? 0,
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
  const state = readTaskState(base, taskId);
  const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
  const hasActiveWorktree = inspection.exists;
  const usesLiveWorkingTree =
    !(state.status === "closed" && Boolean(state.delivery) && !inspection.hasUnsavedWork) &&
    (hasActiveWorktree || (!state.worktree.enabled && state.status !== "closed"));

  if (usesLiveWorkingTree) {
    let liveRel = validated.relPath;
    if (inspection.isGitRepo) {
      const gitRoot = await resolveGitToplevel(inspection.codeRoot);
      const subRel = path.relative(gitRoot, inspection.codeRoot).split(path.sep).join("/");
      if (subRel && subRel !== "." && !subRel.startsWith("..") && liveRel.startsWith(`${subRel}/`)) {
        liveRel = liveRel.slice(subRel.length + 1);
      }
    }
    return serveWorktreeImage(inspection.codeRoot, liveRel, opts);
  }

  const candidates = resolveDeliveredCommitCandidates(state.delivery);
  for (const candidate of candidates) {
    const read = await readGitCommitFile(base, candidate, validated.relPath, MAX_ATTACHMENT_BYTES);
    if (read.kind === "commit_missing") {
      continue;
    }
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
    throw new MangosteenError("not_found", `已交付提交中未找到图片: ${validated.relPath}`);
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
    const child = spawn("sh", ["-lc", command], {
      cwd,
      env: { ...process.env, CI: process.env.CI ?? "1", FORCE_COLOR: "0" },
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
  durationMs: number;
  output: string;
  ranAt: number;
}

function canReuseVerifiedCheck(
  reused: ReusableCheckResult | undefined,
  currentTreeHash: string | null,
  currentBaseBranchHead: string | null,
): boolean {
  if (!reused || !currentTreeHash || reused.codeTreeHash !== currentTreeHash) {
    return false;
  }
  if (currentBaseBranchHead) {
    return Boolean(reused.baseBranchHead && reused.baseBranchHead === currentBaseBranchHead);
  }
  return true;
}

export async function runTaskChecks(
  projectRoot: string,
  taskId: string,
  opts: {
    onlyAutoCheck?: boolean;
    checkIds?: string[];
    postSystemMessage?: boolean;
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
    if (opts.onlyAutoCheck) return cmd.runOnAutoCheck !== false;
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
  const allowReuse = opts.onlyAutoCheck === true && !forceAllSelected && Boolean(opts.reusableResults && opts.reusableResults.size > 0);
  const [preSnap, preBaseBranchHead] = allowReuse
    ? await Promise.all([
        observeGitSnapshot(codeRoot).catch(() => null),
        state.worktree.enabled ? resolveBaseBranchTipAsync(base, state.worktree.baseBranch).catch(() => null) : Promise.resolve(null),
      ])
    : [null, null];
  const preHash = preSnap?.fingerprint ?? null;
  const hasCommandNeedingExec = commandsToExecute.some((item) => {
    if (item.skip) return false;
    if (allowReuse && canReuseVerifiedCheck(opts.reusableResults?.get(item.cmd.id), preHash, preBaseBranchHead)) {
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
        state.worktree.enabled ? resolveBaseBranchTipAsync(base, state.worktree.baseBranch) : Promise.resolve(null),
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
        const reused = allowReuse ? opts.reusableResults?.get(cmd.id) : undefined;
        if (canReuseVerifiedCheck(reused, codeTreeHash, baseBranchHead)) {
          const matchedReused = reused!;
          const header = `[mangosteen] 复用本轮执行中在同一代码快照（${codeTreeHash!.slice(0, 10)}）上通过的检查结果\n`;
          const fullLog = matchedReused.output ? `${header}\n${matchedReused.output}` : header;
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
        const res = await execCheckCommand(codeRoot, cmd.command, DEFAULT_CHECK_TIMEOUT_MS, opts.signal);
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

  const snapshot: TaskChecksSnapshot = {
    id: snapId,
    ranAt: Date.now(),
    codeTreeHash,
    ...(baseBranchHead ? { baseBranchHead } : {}),
    allPassed: results.length > 0 ? results.every((r) => r.passed) : true,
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
 * Transparent local merge delivery (zero hard verification/acceptance gates):
 * 1. Commits any remaining working tree edits in the task worktree;
 * 2. Squashes WIP commits into one clean commit;
 * 3. Fast-forwards or merges into local main (aborts cleanly on conflict);
 * 4. Immediately cleans up the worktree & branch, closes the task, and fast-forwards clean siblings.
 */
export async function mergeTaskToMain(
  projectRoot: string,
  taskId: string,
  opts: {
    commitMessage?: string;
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
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持合入主干操作");
  }
  const remoteName =
    opts.push || opts.remote !== undefined
      ? validateGitRemoteName(opts.remote?.trim() || "origin")
      : "origin";
  const state = readTaskState(base, taskId);
  if (!state.worktree.enabled || !state.worktree.path || !fs.existsSync(state.worktree.path) || !state.worktree.branch) {
    throw new MangosteenError("invalid_input", "当前任务没有可合入主干的独立 Worktree 沙箱");
  }
  const wt = canonicalRoot(state.worktree.path);
  const branch = state.worktree.branch;
  const commitMessage = (opts.commitMessage?.trim() || state.title || `Task ${taskId}`).trim();

  // Safety check: ensure main checkout does not have dirty uncommitted edits that would be overwritten.
  const mainSnap = await observeGitSnapshot(base);
  if (!mainSnap) {
    throw new MangosteenError("invalid_input", "项目根目录不是有效的 Git 仓库");
  }
  if (mainSnap.dirty) {
    throw new MangosteenError("conflict", "主仓库工作区存在未提交改动，请先清理或暂存主仓库后再合入");
  }

  // Commit any unstaged edits in the worktree first.
  await commitTaskWipCheckpoint(base, taskId, "final");

  let wtInspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
  if (wtInspection.aheadCommits === 0 && !wtInspection.dirty) {
    throw new MangosteenError("invalid_input", "当前沙箱相对主干没有代码改动可合入");
  }

  let targetBranch = "";
  let landedHash = "";
  // Serialize conflict pre-check, branch squash, and main merge under the SAME main repo write lock
  // so concurrent merges can never pass pre-check against an old main commit and squash before failing.
  await withCodeRootLock(base, "write", { kind: "delivery:merge", taskId }, async () => {
    const lockedMainSnap = await observeGitSnapshot(base);
    if (!lockedMainSnap) {
      throw new MangosteenError("invalid_input", "项目根目录不是有效的 Git 仓库");
    }
    if (lockedMainSnap.dirty) {
      throw new MangosteenError("conflict", "主仓库工作区存在未提交改动，请先清理或暂存主仓库后再合入");
    }

    targetBranch =
      state.worktree.baseBranch ||
      (await resolveDefaultBaseBranch(base)) ||
      execFileSync("git", ["-C", base, "rev-parse", "--abbrev-ref", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] })
        .toString("utf8")
        .trim();

    wtInspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
    if (wtInspection.aheadCommits === 0 && !wtInspection.dirty) {
      throw new MangosteenError("invalid_input", "当前沙箱相对主干没有代码改动可合入");
    }

    const preConflict = await inspectMergeTreeConflict(base, {
      leftRef: targetBranch,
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
        `合入主干存在冲突${fileHint}，未改写当前任务分支。建议先同步主干并在对话中让 Agent 解决冲突。`,
      );
    }

    // Keep incorporated upstream commits out of the squashed task commit.
    const squashBase = wtInspection.baseHead;
    if (squashBase) {
      await withCodeRootLock(wt, "write", { kind: "delivery:squash", taskId }, async () => {
        await squashBranchCommitsToSingleCommit(wt, squashBase, commitMessage);
      });
    }

    try {
      const currentMainBranch = execFileSync("git", ["-C", base, "rev-parse", "--abbrev-ref", "HEAD"], {
        stdio: ["ignore", "pipe", "pipe"],
      })
        .toString("utf8")
        .trim();
      if (currentMainBranch !== targetBranch && targetBranch && targetBranch !== "HEAD") {
        execFileSync("git", ["-C", base, "checkout", targetBranch], {
          stdio: ["ignore", "pipe", "pipe"],
          env: resolveGitCommitEnv(base),
        });
      }
      // Prefer fast-forward; fall back to clean merge commit if main advanced.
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
        `合入主干遇到冲突，已自动中止合并。建议先同步主干并在对话中让 Agent 解决冲突：${sanitizeOutput(msg, 500).text}`,
      );
    }
  });

  let delivery: TaskDeliveryState = {
    deliveredAt: Date.now(),
    mode: "local_merge",
    commitHash: landedHash,
    shortHash: landedHash.slice(0, 8),
    commitMessage,
    targetBranch,
    filesCount: wtInspection.diffStats.filesChanged,
  };

  // Level 1 cleanup: immediately remove worktree & branch, mark closed.
  await cleanupTaskWorktree(base, taskId, { force: true, deleteBranch: true });
  await recordTaskDelivery(base, taskId, delivery, { closeTask: true, clearWorktree: true });

  // Optional non-force push after local merge has safely landed. A push failure never rolls back
  // the local merge commit; the failure reason is persisted so the user can retry cleanly.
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
    await recordTaskDelivery(base, taskId, delivery, { closeTask: true, clearWorktree: true });
  }

  const cascadeResults = await cascadeFastForwardCleanWorktrees(base, taskId, opts.activeTaskIds);
  return { delivery, cascadeResults };
}

/**
 * Pushes an already locally-merged task's target branch to the configured Git remote
 * (strictly non-force). Persists push success or failure on `task.delivery`.
 */
export async function pushTaskDeliveryToRemote(
  projectRoot: string,
  taskId: string,
  opts: { remote?: string } = {},
): Promise<{ delivery: TaskDeliveryState }> {
  const base = canonicalRoot(projectRoot);
  if (isGeneralWorkspace(base)) {
    throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持推送操作");
  }
  const state = readTaskState(base, taskId);
  const existing = state.delivery;
  if (!existing || existing.mode !== "local_merge" || !existing.targetBranch) {
    throw new MangosteenError("invalid_input", "仅已合入本地主干的任务支持推送主干到远端");
  }
  const remoteName = validateGitRemoteName(opts.remote?.trim() || existing.pushRemote || "origin");
  const remoteUrl = await getGitRemoteUrl(base, remoteName);
  if (!remoteUrl) {
    throw new MangosteenError("invalid_input", `未配置远程仓库 ${remoteName}，无法执行推送`);
  }
  const targetBranch = existing.targetBranch;
  try {
    await withCodeRootLock(base, "read", { kind: "delivery:push", taskId }, async () => {
      await pushBranchToRemote(base, targetBranch, remoteName, { forceWithLease: false });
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
  const baseBranch =
    opts.baseBranch?.trim() ||
    projectMeta.github?.defaultBaseBranch ||
    projectMeta.gitee?.defaultBaseBranch ||
    state.worktree.baseBranch ||
    (await resolveDefaultBaseBranch(base)) ||
    "main";

  await commitTaskWipCheckpoint(base, taskId, "pr");
  const inspection = await inspectTaskWorktree(base, taskId, { syncIndex: false });
  if (inspection.aheadCommits === 0 && !inspection.dirty) {
    throw new MangosteenError("invalid_input", "当前沙箱没有可推送的代码改动");
  }

  const squashBase = inspection.baseHead;
  if (squashBase) {
    await withCodeRootLock(wt, "write", { kind: "delivery:squash", taskId }, async () => {
      await squashBranchCommitsToSingleCommit(wt, squashBase, commitMessage);
    });
  }

  const headHash = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] })
    .toString("utf8")
    .trim();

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

  await pushBranchToRemote(wt, branch, "origin", { forceWithLease: true });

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

      const evaluateAndCleanSafely = async (): Promise<{
        cleaned: boolean;
        retainReason?: PrWorktreeRetainReason;
      }> => {
        if (opts.isTaskBusy) {
          return { cleaned: false, retainReason: "task_busy" };
        }
        let insp: Awaited<ReturnType<typeof inspectTaskWorktree>>;
        try {
          insp = await inspectTaskWorktree(base, taskId, { syncIndex: false });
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

        const cleanup = await cleanupTaskWorktree(base, taskId, { force: true, deleteBranch: true });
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
            evaluateAndCleanSafely,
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
