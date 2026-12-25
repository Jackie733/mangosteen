import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { withCodeRootLock } from "./code_lock.ts";
import { MangosteenError } from "./errors.ts";
import { atomicWriteFile, canonicalRoot } from "./fs.ts";
import { isGeneralWorkspaceMeta } from "./general_workspace.ts";
import { observeGitSnapshot } from "./git.ts";
import { buildSanitizedChildEnv } from "../hub/env_sanitizer.ts";
import {
  isUntrustedSandboxEnabled,
  resolveWorktreeWriteSandboxPaths,
  wrapSpawnWithOsSandbox,
  wrapSpawnWithResourceLimits,
} from "../hub/sandbox_guard.ts";
import { appendTaskMessage, recordTaskChecks } from "./task_engine.ts";
import { readProjectMeta, readTaskState, taskChecksDir } from "./task_store.ts";
import { inspectTaskWorktree, resolveBaseBranchTipAsync, resolveTaskCodeRoot } from "./task_worktree.ts";
import {
  MAX_CHECK_LOG_BYTES,
  type ProjectCheckCommand,
  type TaskCheckResult,
  type TaskChecksSnapshot,
  type TaskDiffStats,
} from "./types.ts";
import { sanitizeOutput } from "./validate.ts";

const DEFAULT_CHECK_TIMEOUT_MS = 5 * 60_000;

function resolveMaxConcurrentChecks(): number {
  const raw = Number(process.env.MANGOSTEEN_CHECK_CONCURRENCY ?? "");
  if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
  return 2;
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
    const shellBin = process.platform === "win32" ? "sh" : (Bun.which("bash") ?? "sh");
    let spawnSpec = {
      command: shellBin,
      args: ["-lc", command],
      displayCommand: command,
      stdioPipe: false,
    };
    if (sandboxCtx && isUntrustedSandboxEnabled()) {
      const paths = resolveWorktreeWriteSandboxPaths(sandboxCtx.projectRoot, cwd, {
        ...(sandboxCtx.expectedWorktreePath !== undefined
          ? { expectedWorktreePath: sandboxCtx.expectedWorktreePath }
          : {}),
        ...(sandboxCtx.expectedBranch !== undefined ? { expectedBranch: sandboxCtx.expectedBranch } : {}),
      });
      const wrapped = wrapSpawnWithOsSandbox(spawnSpec, {
        readOnly: false,
        allowedWriteRoots: paths.allowedWriteRoots,
        readOnlyRoots: paths.readOnlyRoots,
        lockedReadOnlyPaths: paths.lockedReadOnlyPaths,
        purpose: "check",
      });
      if (!wrapped.wrapped) {
        resolve({
          exitCode: 1,
          timedOut: false,
          cancelled: false,
          durationMs: 0,
          rawOutput: "所需系统沙箱不可用（MANGOSTEEN_UNTRUSTED_SANDBOX=1 下运行 Checks 必须启用 OS 沙箱）",
        });
        return;
      }
      spawnSpec = wrapped.spawn;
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
