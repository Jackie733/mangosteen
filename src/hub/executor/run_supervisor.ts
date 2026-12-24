import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireCodeRootLock } from "../../core/code_lock.ts";
import {
  applyHarnessTaskTitle,
  finalizeRunStartCommit,
  generalScratchRoot,
  readTaskState,
  resolveBaseBranchTipAsync,
  resolveHubBaseDir,
  taskDir,
  taskRunsDir,
  updateTaskMeta,
  upsertTaskRun,
} from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import { canonicalRoot, isProcessAlive, readBoundedText, readJsonlTraceIncremental } from "../../core/fs.ts";
import { sanitizeHarnessSessionTitle } from "../../core/validate.ts";
import type { ReusableCheckResult } from "../../core/task_delivery.ts";
import {
  MAX_RUN_LOG_BYTES,
  MAX_RUN_TRACE_BYTES,
  type AgentAction,
  type AgentRunRecord,
  type DriverCapabilities,
  type ElicitationField,
  type HarnessId,
  type ModelTarget,
  type ProjectCheckCommand,
  type ProviderSessionCursor,
  type RunBillingMode,
  type RunDispatchReason,
  type RunHandoffMode,
  type RunTokenUsage,
  type RunTraceEvent,
  type RunWorkerMode,
  type WorkspaceKind,
} from "../../core/types.ts";
import { createRunApprovalPolicy } from "../approval_policy.ts";
import { mapAcpAttachOptions } from "../drivers/acp_driver.ts";
import { isProtocolOnlyHarness } from "../drivers/acp_profiles.ts";
import { mapCodexAttachOptions } from "../drivers/codex_driver.ts";
import type { RunDriverRegistry } from "../drivers/registry.ts";
import type {
  DriverAttachOptions,
  DriverInputAttachment,
  HarnessRunDriver,
  NativeSlashPromptPayload,
  RunDriverSession,
  RunPermissionPolicy,
} from "../drivers/types.ts";
import type { ElicitationBroker } from "../elicitation_broker.ts";
import { buildSanitizedChildEnv } from "../env_sanitizer.ts";
import { buildHarnessCommand, buildHarnessIsolationEnv } from "../harness_cmd.ts";
import type { CapturedGeneratedMedia } from "../media_ingest.ts";
import type { ResolvedModelPriceSpec } from "../pricing.ts";
import {
  buildAgentGitGuardEnv,
  isFullAccessUnsandboxedAllowed,
  resolveWorktreeWriteSandboxPaths,
  wrapSpawnWithOsSandbox,
  wrapSpawnWithResourceLimits,
} from "../sandbox_guard.ts";
import { RunTraceCollector } from "../trace_collector.ts";
import type { HarnessInfo, HarnessSlashCommand } from "../types.ts";
import { AgentVerifiedCheckTracker } from "./check_reuse.ts";
import {
  computeSandboxSignature,
  ProtocolWorkerPool,
  resolveAcpProfileForHarness,
  type AcquireWorkerResult,
  type ProtocolWorkerPoolOptions,
  type WorkerPoolStats,
} from "./worker_pool.ts";
import {
  canonicalOrSelf,
  DEFAULT_IDLE_TIMEOUT_MS,
  isProcessGroupAlive,
  killProcessGroup,
  makeTaskKey,
  readProcessIdentity,
  resolveGitCommonDirs,
  terminateOrphanedProcessGroup,
  type ExecutorEventEmitter,
  type LiveRunHandle,
  type PipelinePhaseName,
  type PipelinePhaseState,
} from "./types.ts";

export interface LaunchRunInput {
  base: string;
  taskId: string;
  codeRoot: string;
  workspaceKind?: WorkspaceKind;
  runId: string;
  action: AgentAction;
  dispatchReason: RunDispatchReason;
  target: ModelTarget;
  targetHarnessInfo?: HarnessInfo;
  harnesses: HarnessInfo[];
  prompt: string;
  fallbackFreshPrompt?: string | (() => string);
  nativeSlashPrompt?: NativeSlashPromptPayload;
  fallbackNativeSlashPrompt?: () => NativeSlashPromptPayload;
  inputAttachments?: DriverInputAttachment[];
  fallbackInputAttachments?: DriverInputAttachment[];
  extraDirs?: string[];
  canResume: boolean;
  existingCursor?: ProviderSessionCursor;
  handoffMode: RunHandoffMode;
  parentRunId?: string;
  disableRpcStdio?: boolean;
  summarySignal?: AbortSignal;
  consumeQueuedTurnId?: string;
  tracePath: string;
  startedAt: number;
  quotaPool: string;
  billingMode: RunBillingMode;
  modelSpec: ResolvedModelPriceSpec;
  /** Hub-confirmed worktree path (`task.worktree.path`) used to authorize linked worktree sandbox mounts. */
  worktreePath?: string | null;
  /** Hub-confirmed branch name (`task.worktree.branch`) used to authorize linked worktree branch ref mounts. */
  worktreeBranch?: string | null;
  /** Task worktree base branch name (when worktree isolation is enabled), used to anchor reusable checks to OCC base tip. */
  worktreeBaseBranch?: string | null;
  /** Optional explicit worktree baseRef (e.g. `origin/main` or `refs/heads/release`) for remote-first or disambiguated bases. */
  worktreeBaseRef?: string | null;
  /** Project check commands tracked for codeTreeHash-verified passive claiming on coding runs. */
  trackedCheckCommands?: ProjectCheckCommand[];
  /** True when the task title may still be upgraded by a harness-native auto-title. */
  collectSessionTitle?: boolean;
}

export interface LaunchedRunContext {
  handle: LiveRunHandle;
  driver: HarnessRunDriver;
  initialRunRecord: AgentRunRecord;
  dispatchSeq: number;
  workerMode: RunWorkerMode;
  getProtocolSetupMs: () => number | undefined;
  traceCollector: RunTraceCollector;
  watchdog: ReturnType<typeof setInterval>;
  isTimedOut: () => boolean;
  readRuntimeOutputs: () => {
    capturedSessionId: string | undefined;
    replyParts: string[];
    capturedMedia: CapturedGeneratedMedia[];
    structuredQuestions: ElicitationField[];
    authoritativeUsage: RunTokenUsage | undefined;
    authoritativeTurnsCount: number | undefined;
    spawnErrorMsg: string | undefined;
  };
  resolveReusableChecks: (finalCodeTreeHash: string | null) => Promise<Map<string, ReusableCheckResult>>;
  commitStartMetadata: () => Promise<void>;
}

/**
 * Owns active run handles, busy/phase tracking, RAII process & lock supervision,
 * memory eviction on run finish, and orphaned process recovery on Hub restart.
 */
export class RunSupervisor {
  private readonly runs = new Map<string, LiveRunHandle>();
  private readonly activeRunByTask = new Map<string, string>();
  private readonly pendingRunStarts = new Set<string>();
  private readonly exclusiveOps = new Set<string>();
  private readonly pipelineBusyTasks = new Map<string, Set<string>>();
  private readonly pipelinePhases = new Map<string, PipelinePhaseState>();
  private readonly pipelineAbortControllers = new Map<string, AbortController>();
  private readonly taskIdleWaiters = new Map<string, Set<() => void>>();
  private readonly workerPool: ProtocolWorkerPool;
  private readonly workerByRunId = new Map<string, { workerId: string; detachListeners: () => void }>();

  constructor(
    private readonly deps: {
      driverRegistry: RunDriverRegistry;
      elicitationBroker: ElicitationBroker;
      emit: ExecutorEventEmitter;
      onAvailableCommands?: (harness: HarnessId, commands: HarnessSlashCommand[]) => void;
      workerPoolOptions?: ProtocolWorkerPoolOptions;
    },
  ) {
    this.workerPool = new ProtocolWorkerPool(deps.workerPoolOptions);
  }

  releaseWorkerForRun(runId: string, opts: { healthy: boolean; reason?: string }): void {
    const binding = this.workerByRunId.get(runId);
    if (!binding) return;
    this.workerByRunId.delete(runId);
    try {
      binding.detachListeners();
    } catch {
      // Ignore listener detach errors.
    }
    this.workerPool.release(binding.workerId, opts);
  }

  evictTaskWorkers(root: string, taskId: string, reason?: string): number {
    return this.workerPool.evictTask(root, taskId, reason);
  }

  evictProjectWorkers(root: string, reason?: string): number {
    return this.workerPool.evictProject(root, reason);
  }

  getWorkerPoolStats(): WorkerPoolStats {
    return this.workerPool.snapshotStats();
  }

  addPendingStart(taskKey: string): void {
    this.pendingRunStarts.add(taskKey);
  }

  removePendingStart(taskKey: string): void {
    this.pendingRunStarts.delete(taskKey);
    this.notifyTaskIdleWaitersIfIdle(taskKey);
  }

  isExclusiveOpActive(root: string, taskId: string): boolean {
    return this.exclusiveOps.has(makeTaskKey(root, taskId));
  }

  /**
   * Atomically checks task idleness and holds a shared task reservation (blocking concurrent turns,
   * queued drains, and overlapping rewind/undo calls) for the entire duration of `fn`.
   */
  async withExclusiveTaskLock<T>(
    root: string,
    taskId: string,
    busyMessage: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = makeTaskKey(root, taskId);
    if (this.isTaskBusy(root, taskId)) {
      throw new MangosteenError("already_running", busyMessage);
    }
    this.exclusiveOps.add(key);
    this.pendingRunStarts.add(key);
    try {
      return await fn();
    } finally {
      this.exclusiveOps.delete(key);
      this.pendingRunStarts.delete(key);
      this.notifyTaskIdleWaitersIfIdle(key);
    }
  }

  addPipelineBusy(taskKey: string, runId: string): void {
    let set = this.pipelineBusyTasks.get(taskKey);
    if (!set) {
      set = new Set<string>();
      this.pipelineBusyTasks.set(taskKey, set);
    }
    set.add(runId);
  }

  removePipelineBusy(taskKey: string, runId: string): void {
    const set = this.pipelineBusyTasks.get(taskKey);
    if (!set) return;
    set.delete(runId);
    if (set.size === 0) {
      this.pipelineBusyTasks.delete(taskKey);
    }
    this.notifyTaskIdleWaitersIfIdle(taskKey);
  }

  setPipelinePhase(
    root: string,
    taskId: string,
    sourceRunId: string,
    phase: PipelinePhaseName,
    checkName?: string,
  ): void {
    const base = canonicalOrSelf(root);
    const key = makeTaskKey(base, taskId);
    const prev = this.pipelinePhases.get(key);
    const startedAt =
      prev && prev.sourceRunId === sourceRunId && prev.phase === phase ? prev.startedAt : Date.now();
    const state: PipelinePhaseState = {
      sourceRunId,
      phase,
      startedAt,
      ...(checkName ? { checkName } : {}),
    };
    this.pipelinePhases.set(key, state);
    this.deps.emit({
      type: "pipeline.phase",
      root: base,
      taskId,
      sourceRunId,
      phase,
      startedAt,
      ...(checkName ? { checkName } : {}),
    });
  }

  clearPipelinePhase(root: string, taskId: string, sourceRunId: string): void {
    const base = canonicalOrSelf(root);
    const key = makeTaskKey(base, taskId);
    const prev = this.pipelinePhases.get(key);
    if (!prev || prev.sourceRunId !== sourceRunId) return;
    this.pipelinePhases.delete(key);
    this.deps.emit({ type: "pipeline.phase", root: base, taskId, sourceRunId, phase: null });
  }

  getPipelinePhase(root: string, taskId: string): PipelinePhaseState | null {
    return this.pipelinePhases.get(makeTaskKey(root, taskId)) ?? null;
  }

  setWaitingElicitationCount(runId: string, count: number): void {
    const handle = this.runs.get(runId);
    if (handle) handle.waitingElicitationCount = count;
  }

  getActiveHandle(root: string, taskId: string): LiveRunHandle | undefined {
    const activeRunId = this.activeRunByTask.get(makeTaskKey(root, taskId));
    return activeRunId ? this.runs.get(activeRunId) : undefined;
  }

  getRunHandle(runId: string): LiveRunHandle | undefined {
    return this.runs.get(runId);
  }

  getLiveRunCount(): number {
    return this.runs.size;
  }

  clearActiveTaskRun(taskKey: string, runId: string): void {
    if (this.activeRunByTask.get(taskKey) === runId) {
      this.activeRunByTask.delete(taskKey);
    }
  }

  /** Evicts a completed/failed/aborted run handle from memory (logs/traces already on disk). */
  evictRun(runId: string, taskKey?: string): void {
    const handle = this.runs.get(runId);
    const key = taskKey ?? (handle ? makeTaskKey(handle.root, handle.taskId) : undefined);
    if (key && this.activeRunByTask.get(key) === runId) {
      this.activeRunByTask.delete(key);
    }
    this.runs.delete(runId);
    if (key) {
      this.notifyTaskIdleWaitersIfIdle(key);
    }
  }

  private isTaskKeyBusy(key: string): boolean {
    const activeId = this.activeRunByTask.get(key);
    const active = activeId ? this.runs.get(activeId) : undefined;
    return Boolean(
      (active && active.status === "running") ||
        this.pipelineBusyTasks.has(key) ||
        this.pendingRunStarts.has(key) ||
        this.exclusiveOps.has(key),
    );
  }

  private notifyTaskIdleWaitersIfIdle(key: string): void {
    if (this.isTaskKeyBusy(key)) return;
    const waiters = this.taskIdleWaiters.get(key);
    if (!waiters || waiters.size === 0) return;
    this.taskIdleWaiters.delete(key);
    for (const wake of waiters) {
      try {
        wake();
      } catch {
        // Ignore waiter errors.
      }
    }
  }

  async waitForTaskSettled(root: string, taskId: string, timeoutMs = 5_000): Promise<boolean> {
    const key = makeTaskKey(canonicalOrSelf(root), taskId);
    if (!this.isTaskKeyBusy(key)) return true;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (idle: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.taskIdleWaiters.get(key);
        if (set) {
          set.delete(onWake);
          if (set.size === 0) this.taskIdleWaiters.delete(key);
        }
        resolve(idle);
      };
      const onWake = () => done(true);
      const timer = setTimeout(() => done(!this.isTaskKeyBusy(key)), Math.max(50, timeoutMs));
      timer.unref?.();
      let set = this.taskIdleWaiters.get(key);
      if (!set) {
        set = new Set<() => void>();
        this.taskIdleWaiters.set(key, set);
      }
      set.add(onWake);
      if (!this.isTaskKeyBusy(key)) {
        done(true);
      }
    });
  }

  isTaskBusy(root: string, taskId: string): boolean {
    return this.isTaskKeyBusy(makeTaskKey(root, taskId));
  }

  getActiveTaskIdsForRoot(root: string): Set<string> {
    const base = canonicalRoot(root);
    const ids = new Set<string>();
    for (const handle of this.runs.values()) {
      if (handle.status === "running" && handle.root === base) {
        ids.add(handle.taskId);
      }
    }
    const prefix = `${base}::`;
    for (const key of this.pipelineBusyTasks.keys()) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    for (const key of this.pendingRunStarts) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    return ids;
  }

  getRuntimeSignalsForRoot(root: string): Map<
    string,
    { isRunning: boolean; waitingElicitationCount: number }
  > {
    const base = canonicalRoot(root);
    const map = new Map<string, { isRunning: boolean; waitingElicitationCount: number }>();
    for (const handle of this.runs.values()) {
      if (handle.root !== base || handle.status !== "running") continue;
      map.set(handle.taskId, {
        isRunning: true,
        waitingElicitationCount: handle.waitingElicitationCount,
      });
    }
    const prefix = `${base}::`;
    for (const key of this.pipelineBusyTasks.keys()) {
      if (!key.startsWith(prefix)) continue;
      const tid = key.slice(prefix.length);
      if (!map.has(tid)) {
        map.set(tid, { isRunning: true, waitingElicitationCount: 0 });
      }
    }
    for (const key of this.pendingRunStarts) {
      if (!key.startsWith(prefix)) continue;
      const tid = key.slice(prefix.length);
      if (!map.has(tid)) {
        map.set(tid, { isRunning: true, waitingElicitationCount: 0 });
      }
    }
    return map;
  }

  listActiveRuns(root?: string): Array<{
    id: string;
    taskId: string;
    root: string;
    action: AgentAction;
    harness: string;
    model: string;
    effectiveModel?: string;
    modelFallback?: boolean;
    reasoningEffort?: string;
    status: "running" | "succeeded" | "failed" | "cancelled";
    startedAt: number;
    endedAt: number | null;
    exitCode: number | null;
    durationMs: number;
    capabilities?: DriverCapabilities;
    waitingElicitationCount: number;
  }> {
    const base = root ? canonicalRoot(root) : null;
    const out = [];
    for (const h of this.runs.values()) {
      if (base && h.root !== base) continue;
      if (h.status !== "running") continue;
      out.push({
        id: h.runId,
        taskId: h.taskId,
        root: h.root,
        action: h.action,
        harness: h.harness,
        model: h.model,
        ...(h.effectiveModel ? { effectiveModel: h.effectiveModel } : {}),
        ...(h.modelFallback ? { modelFallback: h.modelFallback } : {}),
        ...(h.reasoningEffort ? { reasoningEffort: h.reasoningEffort } : {}),
        status: h.status,
        startedAt: h.startedAt,
        endedAt: h.endedAt,
        exitCode: h.exitCode,
        durationMs: Date.now() - h.startedAt,
        ...(h.capabilities ? { capabilities: h.capabilities } : {}),
        waitingElicitationCount: h.waitingElicitationCount,
      });
    }
    return out;
  }

  readRunLog(root: string, taskId: string, runId: string): string {
    const live = this.runs.get(runId);
    if (live && live.root === canonicalRoot(root) && live.taskId === taskId) {
      return live.rawLog;
    }
    const logPath = path.join(taskRunsDir(root, taskId), `${runId}.log`);
    if (!fs.existsSync(logPath)) return "";
    return readBoundedText(logPath, MAX_RUN_LOG_BYTES);
  }

  readRunTrace(root: string, taskId: string, runId: string): { events: RunTraceEvent[]; hasTrace: boolean } {
    const live = this.runs.get(runId);
    if (live && live.root === canonicalRoot(root) && live.taskId === taskId) {
      return { events: [...live.traceEvents], hasTrace: live.traceEvents.length > 0 };
    }
    const tracePath = path.join(taskRunsDir(root, taskId), `${runId}.events.jsonl`);
    if (!fs.existsSync(tracePath)) return { events: [], hasTrace: false };
    const parsed = readJsonlTraceIncremental<RunTraceEvent>(tracePath, MAX_RUN_TRACE_BYTES + 64 * 1024, 0, 2000);
    return { events: parsed.events, hasTrace: parsed.events.length > 0 };
  }

  beginPipelineCancellationScope(taskKey: string): AbortController {
    const existing = this.pipelineAbortControllers.get(taskKey);
    if (existing && !existing.signal.aborted) {
      return existing;
    }
    const controller = new AbortController();
    this.pipelineAbortControllers.set(taskKey, controller);
    return controller;
  }

  endPipelineCancellationScope(taskKey: string, controller: AbortController): void {
    if (this.pipelineAbortControllers.get(taskKey) === controller) {
      this.pipelineAbortControllers.delete(taskKey);
    }
  }

  async cancelTaskRun(
    root: string,
    taskId: string,
    runId?: string,
    opts?: { skipPostRunWorktree?: boolean; waitForSettleMs?: number },
  ): Promise<boolean> {
    const base = canonicalRoot(root);
    const key = makeTaskKey(base, taskId);
    let cancelledAny = false;

    const pipelineAbort = this.pipelineAbortControllers.get(key);
    if (pipelineAbort && !pipelineAbort.signal.aborted) {
      pipelineAbort.abort();
      cancelledAny = true;
    }

    if (opts?.skipPostRunWorktree) {
      for (const h of this.runs.values()) {
        if (h.root === base && h.taskId === taskId) {
          h.skipPostRunWorktree = true;
        }
      }
    }

    const activeId = runId ?? this.activeRunByTask.get(key);
    if (activeId) {
      const handle = this.runs.get(activeId);
      if (handle && handle.status === "running") {
        handle.cancelled = true;
        if (opts?.skipPostRunWorktree) {
          handle.skipPostRunWorktree = true;
        }
        this.deps.elicitationBroker.clearRun(activeId);
        try {
          handle.session?.cancel();
        } catch {
          // Ignore driver cancel error.
        }
        if (this.workerByRunId.has(activeId)) {
          this.releaseWorkerForRun(activeId, { healthy: false, reason: "cancelled" });
        } else {
          killProcessGroup(handle.child);
        }
        cancelledAny = true;
      }
    }
    if (opts?.waitForSettleMs && opts.waitForSettleMs > 0) {
      await this.waitForTaskSettled(base, taskId, opts.waitForSettleMs);
    }
    return cancelledAny;
  }

  abortRunningHandle(runId: string): void {
    const handle = this.runs.get(runId);
    if (handle?.status === "running") {
      if (this.workerByRunId.has(runId)) {
        this.releaseWorkerForRun(runId, { healthy: false, reason: "aborted" });
      } else {
        killProcessGroup(handle.child);
      }
    }
  }

  forceCleanupPartialRun(runId: string, taskKey: string): void {
    const handle = this.runs.get(runId);
    if (handle) {
      if (this.workerByRunId.has(runId)) {
        this.releaseWorkerForRun(runId, { healthy: false, reason: "partial_cleanup" });
      } else {
        killProcessGroup(handle.child);
      }
      handle.lockLease?.release();
      this.deps.elicitationBroker.clearRun(runId);
    }
    this.evictRun(runId, taskKey);
  }

  async recoverOrphanedRuns(roots: string[]): Promise<void> {
    this.workerPool.recoverOrphanedWorkers();
    for (const root of roots) {
      let base: string;
      try {
        base = canonicalRoot(root);
      } catch {
        continue;
      }
      try {
        const tasksDir = path.join(base, ".mangosteen", "tasks");
        if (!fs.existsSync(tasksDir)) continue;
        for (const entry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || !entry.name.startsWith("task-")) continue;
          try {
            const state = readTaskState(base, entry.name);
            let recoveredAny = false;
            for (const run of state.runs) {
              if (run.status === "running" && (!run.hubPid || !isProcessAlive(run.hubPid))) {
                if (run.childPid && (isProcessAlive(run.childPid) || isProcessGroupAlive(run.childPid))) {
                  terminateOrphanedProcessGroup(run.childPid, {
                    ...(run.childIdentity ? { identity: run.childIdentity } : {}),
                    envMarker: { key: "MANGOSTEEN_RUN_ID", value: run.id },
                  });
                }
                await upsertTaskRun(base, state.id, {
                  ...run,
                  status: "failed",
                  failureCategory: "hub_interrupted",
                  endedAt: Date.now(),
                  errorSummary: "Hub 重启后检测到中断的孤儿运行",
                });
                recoveredAny = true;
              }
            }
            if (recoveredAny && !state.attentionReason) {
              await updateTaskMeta(base, state.id, {
                attentionReason: "Hub 重启导致运行中断，请检查工作区后继续",
              }).catch(() => {});
            }
          } catch {
            // Skip unreadable tasks.
          }
        }
      } catch {
        // Ignore project recovery errors.
      }
    }
  }

  shutdownAll(): void {
    for (const controller of this.pipelineAbortControllers.values()) {
      if (!controller.signal.aborted) controller.abort();
    }
    this.pipelineAbortControllers.clear();
    for (const handle of this.runs.values()) {
      if (handle.status === "running") {
        handle.cancelled = true;
        this.deps.elicitationBroker.clearRun(handle.runId);
        try {
          handle.session?.cancel();
        } catch {
          // Ignore driver cancel error during shutdown.
        }
        if (this.workerByRunId.has(handle.runId)) {
          this.releaseWorkerForRun(handle.runId, { healthy: false, reason: "shutdown" });
        } else {
          killProcessGroup(handle.child);
        }
      }
    }
    this.workerPool.shutdownAll();
    this.workerByRunId.clear();
    for (const [key, phase] of Array.from(this.pipelinePhases.entries())) {
      const separator = key.lastIndexOf("::");
      if (separator > 0) {
        this.clearPipelinePhase(key.slice(0, separator), key.slice(separator + 2), phase.sourceRunId);
      }
    }
  }

  waitForWorkerShutdown(timeoutMs = 1500): Promise<void> {
    return this.workerPool.waitForDisposed(timeoutMs);
  }

  /**
   * Resolves driver/sandbox BEFORE acquiring the code-root lock, and guarantees
   * full rollback of lock, child process, maps, and elicitation state if ANY
   * step during startup throws.
   */
  async launchRun(input: LaunchRunInput): Promise<LaunchedRunContext> {
    const isReview = input.action === "review";
    const isSummarize = input.action === "summarize";
    const isReadOnlyAction = isReview || isSummarize;
    const isPlan = input.action === "plan";
    const permissionPolicy: RunPermissionPolicy = isReadOnlyAction ? "active_review" : "write";
    const lockMode = isReadOnlyAction ? "read" : "write";

    // Phase 1: pure config/driver/sandbox resolution BEFORE taking any lock.
    const built = isProtocolOnlyHarness(input.target.harness)
      ? undefined
      : buildHarnessCommand(input.target, {
          root: input.codeRoot,
          action: input.action,
          prompt: input.prompt,
          nativeSessionId: input.canResume ? input.existingCursor?.sessionId : undefined,
          harnesses: input.harnesses,
          structuredJson: true,
          ...(input.extraDirs && input.extraDirs.length > 0 ? { extraDirs: input.extraDirs } : {}),
        });

    const resolveCtx = {
      target: input.target,
      targetHarnessInfo: input.targetHarnessInfo,
      action: input.action,
      structuredJsonEnabled: true,
      rpcFallbackHarnesses: new Set<HarnessId>(),
      commandBuilderAvailable: false,
      ...(built ? { built } : {}),
      resumedSessionId: input.canResume ? input.existingCursor?.sessionId : undefined,
      ...(input.extraDirs && input.extraDirs.length > 0 ? { extraDirs: input.extraDirs } : {}),
      disableRpcStdio: input.disableRpcStdio === true,
    };
    const driverPlan = this.deps.driverRegistry.resolve(resolveCtx);
    const driver = driverPlan.driver;

    const isGeneral = input.workspaceKind === "general";
    // Plan needs writable task data but read-only code, even when a driver can sandbox itself.
    // General Auto mode confines writes to the task's isolated scratch dir and task metadata dir.
    // Standard coding runs (Auto/Heal) use write-scoped OS sandbox by default (gracefully degraded if unavailable).
    const nativeReadOnlyReview = isReadOnlyAction && driverPlan.capabilities.osSandbox === "native";
    const wantsHubSandbox = isPlan || (isReadOnlyAction && !nativeReadOnlyReview);
    const wantsGeneralAutoSandbox = isGeneral && !isPlan && !isReadOnlyAction;
    const wantsWriteScopedCodingSandbox =
      !isGeneral && !isPlan && !isReadOnlyAction && !isFullAccessUnsandboxedAllowed();

    const codingSandboxPaths = wantsWriteScopedCodingSandbox
      ? resolveWorktreeWriteSandboxPaths(input.base, input.codeRoot, {
          ...(input.worktreePath !== undefined ? { expectedWorktreePath: input.worktreePath } : {}),
          ...(input.worktreeBranch !== undefined ? { expectedBranch: input.worktreeBranch } : {}),
        })
      : null;

    const taskMetaDir = taskDir(input.base, input.taskId);
    const taskControlLockedPaths =
      isPlan || wantsGeneralAutoSandbox
        ? [
            path.join(taskMetaDir, "task.json"),
            path.join(taskMetaDir, "handoff.md"),
            path.join(taskMetaDir, "runs"),
            path.join(taskMetaDir, "checks"),
            path.join(taskMetaDir, "attachments"),
            path.join(taskMetaDir, "snapshots"),
            path.join(taskMetaDir, "rewind-backups"),
          ]
        : [];

    const sandboxAllowedWriteRoots = wantsHubSandbox
      ? isPlan
        ? [taskMetaDir]
        : []
      : wantsGeneralAutoSandbox
        ? [input.codeRoot, taskMetaDir]
        : codingSandboxPaths
          ? codingSandboxPaths.allowedWriteRoots
          : [];
    const sandboxReadOnlyRoots = wantsHubSandbox
      ? [
          ...new Set([
            ...(isPlan ? [input.base] : []),
            input.codeRoot,
            ...(isGeneral ? [] : resolveGitCommonDirs(input.codeRoot)),
          ]),
        ]
      : wantsGeneralAutoSandbox
        ? [input.base, generalScratchRoot()]
        : codingSandboxPaths
          ? codingSandboxPaths.readOnlyRoots
          : [];
    const sandboxLockedReadOnlyPaths = Array.from(
      new Set([
        ...(codingSandboxPaths ? codingSandboxPaths.lockedReadOnlyPaths : []),
        ...taskControlLockedPaths,
      ]),
    );

    const sandboxed = wantsHubSandbox
      ? wrapSpawnWithOsSandbox(driverPlan.spawn, {
          readOnly: true,
          // Plan mode may write plan.md inside taskDir, while task.json and control/audit
          // artifacts are unconditionally locked read-only so Plan cannot escalate into Auto.
          allowedWriteRoots: sandboxAllowedWriteRoots,
          readOnlyRoots: sandboxReadOnlyRoots,
          lockedReadOnlyPaths: sandboxLockedReadOnlyPaths,
          harness: input.target.harness,
          purpose: "agent",
        })
      : wantsGeneralAutoSandbox
        ? wrapSpawnWithOsSandbox(driverPlan.spawn, {
            readOnly: false,
            allowedWriteRoots: sandboxAllowedWriteRoots,
            readOnlyRoots: sandboxReadOnlyRoots,
            lockedReadOnlyPaths: sandboxLockedReadOnlyPaths,
            harness: input.target.harness,
            purpose: "agent",
          })
        : wantsWriteScopedCodingSandbox
          ? wrapSpawnWithOsSandbox(driverPlan.spawn, {
              readOnly: false,
              allowedWriteRoots: sandboxAllowedWriteRoots,
              readOnlyRoots: sandboxReadOnlyRoots,
              lockedReadOnlyPaths: sandboxLockedReadOnlyPaths,
              harness: input.target.harness,
              purpose: "agent",
            })
          : { spawn: driverPlan.spawn, wrapped: false };

    const sandboxMode = wantsHubSandbox
      ? isPlan
        ? "plan_ro"
        : "review_ro"
      : wantsGeneralAutoSandbox
        ? "general_auto"
        : wantsWriteScopedCodingSandbox && sandboxed.wrapped
          ? "write_scoped"
          : "none";
    const sandboxSignature = computeSandboxSignature({
      mode: sandboxMode,
      wrapped: sandboxed.wrapped,
      allowedWriteRoots: sandboxAllowedWriteRoots,
      readOnlyRoots: sandboxReadOnlyRoots,
      lockedReadOnlyPaths: sandboxLockedReadOnlyPaths,
    });
    const allowUnsandboxedGeneral = process.env.MANGOSTEEN_ALLOW_UNSANDBOXED_GENERAL === "1";
    if (wantsHubSandbox && !sandboxed.wrapped) {
      throw new MangosteenError(
        "invalid_transition",
        isPlan ? "所需系统沙箱不可用，无法运行源码只读的 Plan" : "所需系统沙箱不可用，无法安全启动 Agent",
      );
    }
    if (wantsGeneralAutoSandbox && !sandboxed.wrapped && !allowUnsandboxedGeneral) {
      throw new MangosteenError(
        "invalid_transition",
        "所需系统沙箱不可用，无法在隔离沙箱中启动通用会话 Auto 模式（请启用系统沙箱、切换到 Plan 模式，或显式设置 MANGOSTEEN_ALLOW_UNSANDBOXED_GENERAL=1）",
      );
    }
    const sandboxDegradedWarning =
      wantsWriteScopedCodingSandbox && !sandboxed.wrapped
        ? "[sandbox] 系统沙箱不可用，写码模式已降级为非沙箱运行（建议安装 bubblewrap 或检查权限）\n"
        : "";

    input.summarySignal?.throwIfAborted();

    const baseSpawnEnv = buildSanitizedChildEnv({
      purpose: "agent",
      harness: input.target.harness,
      overrides: {
        ...buildHarnessIsolationEnv(input.target.harness),
        ...(sandboxed.spawn.env ?? driverPlan.spawn.env ?? {}),
        ...buildAgentGitGuardEnv(process.env),
        ...(isGeneral ? { GIT_CEILING_DIRECTORIES: resolveHubBaseDir() } : {}),
        MANGOSTEEN_TASK_ID: input.taskId,
        MANGOSTEEN_ROOT: input.base,
      },
    });
    const resourceLimited = wrapSpawnWithResourceLimits(sandboxed.spawn, { env: baseSpawnEnv });
    const spawnSpec = resourceLimited.spawn;
    const osSandboxActive = nativeReadOnlyReview || sandboxed.wrapped;
    const capabilities: DriverCapabilities = {
      ...driverPlan.capabilities,
      osSandbox: nativeReadOnlyReview ? "native" : sandboxed.wrapped ? "hub_wrapped" : "none",
    };

    // Phase 2: acquire code-root lock and execute all stateful startup inside RAII rollback.
    const taskKey = makeTaskKey(input.base, input.taskId);
    const lockLease = acquireCodeRootLock(input.codeRoot, lockMode, {
      kind: `run:${input.action}`,
      taskId: input.taskId,
      runId: input.runId,
    });

    const initialRunRecord: AgentRunRecord = {
      id: input.runId,
      taskId: input.taskId,
      action: input.action,
      harness: input.target.harness,
      model: input.target.model,
      ...(input.target.reasoningEffort ? { reasoningEffort: input.target.reasoningEffort } : {}),
      hubPid: process.pid,
      status: "running",
      startedAt: input.startedAt,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      logPath: `runs/${input.runId}.log`,
      tracePath: `runs/${input.runId}.events.jsonl`,
      contextPath: `runs/${input.runId}.context.json`,
      quotaPool: input.quotaPool,
      billingMode: input.billingMode,
      dispatchReason: input.dispatchReason,
      handoffMode: input.handoffMode,
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
    };

    let runPersisted = false;
    let markedFailedOnAbort = false;
    let dispatchSeq = 0;
    let workerMode: RunWorkerMode = "ephemeral";
    let protocolSetupMs: number | undefined;
    let child: ChildProcess | undefined;
    let watchdog: ReturnType<typeof setInterval> | undefined;

    try {
      const persistedTask = await upsertTaskRun(input.base, input.taskId, initialRunRecord, {
        allocateDispatchSeq: input.action !== "summarize",
      });
      dispatchSeq = input.action === "summarize" ? 0 : (persistedTask.nextDispatchSeq ?? 1);
      runPersisted = true;

      if (input.summarySignal?.aborted) {
        markedFailedOnAbort = true;
        await upsertTaskRun(input.base, input.taskId, {
          ...initialRunRecord,
          status: "failed",
          endedAt: Date.now(),
          errorSummary: "运行超时",
        });
        input.summarySignal.throwIfAborted();
      }

      const handle: LiveRunHandle = {
        runId: input.runId,
        taskId: input.taskId,
        root: input.base,
        codeRoot: input.codeRoot,
        action: input.action,
        harness: input.target.harness,
        model: input.target.model,
        reasoningEffort: input.target.reasoningEffort,
        status: "running",
        startedAt: input.startedAt,
        endedAt: null,
        exitCode: null,
        durationMs: 0,
        capabilities,
        lockLease,
        rawLog: `$ ${spawnSpec.displayCommand}\n${sandboxDegradedWarning}`,
        traceEvents: [],
        cancelled: false,
        waitingElicitationCount: 0,
      };
      this.runs.set(input.runId, handle);
      this.activeRunByTask.set(taskKey, input.runId);

      // Spawn or borrow a warm protocol worker in a detached process group for clean -pgid termination.
      // Keep everything from acquire/spawn through attach/executeTurn synchronous (zero awaits)
      // so fast-exiting child processes never miss stdout/stderr/exit listeners.
      const acpProfile =
        driver.warmPoolProtocol === "acp" ? resolveAcpProfileForHarness(input.target.harness) : undefined;
      const isCodexAppServer = driver.warmPoolProtocol === "codex";
      const workerScope = isReadOnlyAction ? "readonly" : "lead";
      const useWarmPool = Boolean(
        spawnSpec.stdioPipe &&
          this.workerPool.isHarnessEnabled(input.target.harness) &&
          (Boolean(acpProfile) || isCodexAppServer),
      );

      let leasedWorker: AcquireWorkerResult | undefined;
      if (useWarmPool && isCodexAppServer) {
        leasedWorker = this.workerPool.acquire({
          protocol: "codex",
          scope: workerScope,
          harness: input.target.harness,
          root: input.base,
          taskId: input.taskId,
          codeRoot: input.codeRoot,
          sandboxSignature,
          command: spawnSpec.command,
          args: spawnSpec.args,
          env: baseSpawnEnv,
        });
        workerMode = leasedWorker.workerMode;
        child = leasedWorker.worker.child;
      } else if (useWarmPool && acpProfile) {
        leasedWorker = this.workerPool.acquire({
          protocol: "acp",
          scope: workerScope,
          harness: input.target.harness,
          profile: acpProfile,
          root: input.base,
          taskId: input.taskId,
          codeRoot: input.codeRoot,
          sandboxSignature,
          command: spawnSpec.command,
          args: spawnSpec.args,
          env: baseSpawnEnv,
        });
        workerMode = leasedWorker.workerMode;
        child = leasedWorker.worker.child;
      } else {
        workerMode = "ephemeral";
        child = spawn(spawnSpec.command, spawnSpec.args, {
          cwd: input.codeRoot,
          detached: true,
          stdio: spawnSpec.stdioPipe ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
          env: {
            ...baseSpawnEnv,
            MANGOSTEEN_RUN_ID: input.runId,
          },
        });
      }
      handle.child = child;
      if (typeof child.pid === "number" && child.pid > 0) {
        initialRunRecord.childPid = child.pid;
        const identity = readProcessIdentity(child.pid);
        if (identity) {
          initialRunRecord.childIdentity = identity;
        }
      }

      const checkReuseTracker =
        !isGeneral &&
        (input.action === "turn" || input.action === "heal") &&
        input.trackedCheckCommands &&
        input.trackedCheckCommands.length > 0
          ? new AgentVerifiedCheckTracker(
              input.codeRoot,
              input.trackedCheckCommands,
              undefined,
              undefined,
              input.worktreeBaseBranch !== undefined
                ? () => resolveBaseBranchTipAsync(input.base, input.worktreeBaseBranch, input.worktreeBaseRef)
                : undefined,
            )
          : null;

      const traceCollector = new RunTraceCollector({
        runId: input.runId,
        action: input.action,
        workspaceKind: input.workspaceKind,
        traceFilePath: input.tracePath,
        startedAt: input.startedAt,
        billingMode: input.billingMode,
        quotaPool: input.quotaPool,
        modelSpec: input.modelSpec,
        onToolLifecycle: (ev) => {
          checkReuseTracker?.observeEvent(ev);
        },
        onEvent: (ev) => {
          handle.traceEvents.push(ev);
          this.deps.emit({ type: "run.trace", root: input.base, taskId: input.taskId, runId: input.runId, event: ev });
        },
      });

      this.deps.emit({
        type: "run.started",
        root: input.base,
        taskId: input.taskId,
        ...(input.consumeQueuedTurnId ? { queuedTurnId: input.consumeQueuedTurnId } : {}),
        run: {
          ...initialRunRecord,
          capabilities,
        },
      });

      if (workerMode === "cold_spawn" || (workerMode === "ephemeral" && driver.id !== "headless_cli")) {
        this.deps.emit({
          type: "run.phase",
          root: input.base,
          taskId: input.taskId,
          runId: input.runId,
          phase: "spawning",
          workerMode,
        });
      }

      traceCollector.append({
        type: "run.init",
        action: input.action,
        harness: input.target.harness,
        model: input.target.model,
        ...(input.target.reasoningEffort ? { reasoningEffort: input.target.reasoningEffort } : {}),
        quotaPool: input.quotaPool,
        billingMode: input.billingMode,
        dispatchReason: input.dispatchReason,
        handoffMode: input.handoffMode,
        workerMode,
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        ...(input.canResume && input.existingCursor?.sessionId ? { resumedSessionId: input.existingCursor.sessionId } : {}),
        structuredJson: true,
      });

      let lastActivityAt = Date.now();
      let capturedSessionId: string | undefined = input.canResume ? input.existingCursor?.sessionId : undefined;
      const replyParts: string[] = [];
      const capturedMedia: CapturedGeneratedMedia[] = [];
      let structuredQuestions: ElicitationField[] = [];
      let authoritativeUsage: RunTokenUsage | undefined;
      let authoritativeTurnsCount: number | undefined;
      let spawnErrorMsg: string | undefined;

      this.deps.elicitationBroker.registerRun({
        runId: input.runId,
        root: input.base,
        taskId: input.taskId,
        action: input.action,
        harness: input.target.harness,
      });

      const appendLog = (chunk: string) => {
        if (!chunk) return;
        if (handle.rawLog.length < MAX_RUN_LOG_BYTES) {
          handle.rawLog += chunk;
        }
        this.deps.emit({ type: "run.log", root: input.base, taskId: input.taskId, runId: input.runId, chunk });
      };

      const onStderrData = (buf: Buffer) => {
        lastActivityAt = Date.now();
        appendLog(buf.toString("utf8"));
      };
      const onChildError = (err: Error) => {
        spawnErrorMsg = err.message;
        appendLog(`\n[spawn error] ${err.message}\n`);
      };
      child.stderr?.on("data", onStderrData);
      child.once("error", onChildError);

      if (leasedWorker) {
        const boundChild = child;
        this.workerByRunId.set(input.runId, {
          workerId: leasedWorker.worker.id,
          detachListeners: () => {
            boundChild.stderr?.off("data", onStderrData);
            boundChild.off("error", onChildError);
          },
        });
      }

      const attachOptions: DriverAttachOptions = {
        cwd: input.codeRoot,
        prompt: input.prompt,
        ...(spawnSpec.stdinPrompt !== undefined ? { stdinPrompt: spawnSpec.stdinPrompt } : {}),
        ...(input.fallbackFreshPrompt ? { fallbackFreshPrompt: input.fallbackFreshPrompt } : {}),
        ...(input.nativeSlashPrompt ? { nativeSlashPrompt: input.nativeSlashPrompt } : {}),
        ...(input.fallbackNativeSlashPrompt ? { fallbackNativeSlashPrompt: input.fallbackNativeSlashPrompt } : {}),
        ...(input.inputAttachments && input.inputAttachments.length > 0
          ? { inputAttachments: input.inputAttachments }
          : {}),
        ...(input.fallbackInputAttachments && input.fallbackInputAttachments.length > 0
          ? { fallbackInputAttachments: input.fallbackInputAttachments }
          : {}),
        ...(input.extraDirs && input.extraDirs.length > 0 ? { extraDirs: input.extraDirs } : {}),
        harness: input.target.harness,
        model: input.target.model,
        reasoningEffort: input.target.reasoningEffort,
        targetModelInfo:
          input.targetHarnessInfo?.models.find((m) => m.id === input.target.model) ??
          input.targetHarnessInfo?.models.find(
            (m) => m.effortVariants && Object.values(m.effortVariants).includes(input.target.model),
          ),
        resumedSessionId: input.canResume ? input.existingCursor?.sessionId : undefined,
        permissionPolicy,
        osSandboxActive,
        structuredJsonEnabled: true,
        onActivity: () => {
          lastActivityAt = Date.now();
        },
        onPhase: (phase) => {
          lastActivityAt = Date.now();
          this.deps.emit({
            type: "run.phase",
            root: input.base,
            taskId: input.taskId,
            runId: input.runId,
            phase,
            workerMode,
          });
        },
        onProtocolSetupMs: (ms) => {
          protocolSetupMs = ms;
        },
        onSessionId: (sid) => {
          if (sid) capturedSessionId = sid;
        },
        ...(input.collectSessionTitle
          ? {
              collectSessionTitle: true,
              onSessionTitle: (() => {
                let applied = false;
                let inFlight = false;
                return (rawTitle: string) => {
                  if (applied || inFlight) return;
                  const clean = sanitizeHarnessSessionTitle(rawTitle);
                  if (!clean) return;
                  inFlight = true;
                  void applyHarnessTaskTitle(input.base, input.taskId, clean)
                    .then((res) => {
                      if (res.updated) {
                        applied = true;
                        this.deps.emit({ type: "task.updated", root: input.base, taskId: input.taskId });
                      } else if (res.state && res.state.titleSource === "user") {
                        applied = true;
                      }
                    })
                    .catch(() => {})
                    .finally(() => {
                      inFlight = false;
                    });
                };
              })(),
            }
          : {}),
        onEffectiveModel: (upd) => {
          if (upd.model) handle.effectiveModel = upd.model;
          if (upd.fallback) handle.modelFallback = true;
        },
        ...(this.deps.onAvailableCommands
          ? {
              onAvailableCommands: (commands: HarnessSlashCommand[]) => {
                this.deps.onAvailableCommands?.(input.target.harness, commands);
              },
            }
          : {}),
        onDelta: (kind, text) => {
          lastActivityAt = Date.now();
          if (kind === "thinking" && text) {
            traceCollector.observeThinkingDelta(lastActivityAt);
          } else if (kind === "text" && text) {
            traceCollector.observeTextDelta(lastActivityAt);
          }
          this.deps.emit({ type: "run.delta", root: input.base, taskId: input.taskId, runId: input.runId, kind, text });
        },
        onTraceEvent: (ev) => {
          lastActivityAt = Date.now();
          traceCollector.append(ev);
        },
        onContextUsage: (update) => {
          traceCollector.observeContextUsage(update);
        },
        onAuthoritativeTotals: (totals) => {
          if (totals.usage) authoritativeUsage = totals.usage;
          if (totals.turnsCount !== undefined) authoritativeTurnsCount = totals.turnsCount;
          traceCollector.setAuthoritativeTotals(totals);
        },
        onReplyText: (text) => {
          if (text.trim()) replyParts.push(text.trim());
        },
        onReplaceReplyText: (text) => {
          const clean = text.trim();
          if (!clean) return;
          replyParts.length = 0;
          replyParts.push(clean);
        },
        onGeneratedMedia: (media) => {
          capturedMedia.push(media);
        },
        onDisplayText: (text) => {
          appendLog(text);
        },
        onWarning: (msg) => {
          appendLog(`\n[warning] ${msg}\n`);
        },
        onApprovalRequest: createRunApprovalPolicy(permissionPolicy, osSandboxActive),
        onElicitationRequest: async (req) => {
          return this.deps.elicitationBroker.request(input.runId, req);
        },
        onCancelElicitation: (elicitationId, source) => {
          this.deps.elicitationBroker.cancel(elicitationId, source);
        },
        onStructuredQuestions: (fields) => {
          structuredQuestions = fields;
        },
      };

      const session: RunDriverSession = leasedWorker
        ? leasedWorker.worker.protocol === "codex"
          ? (() => {
              const codexHandle = leasedWorker.worker.connection.executeTurn(
                mapCodexAttachOptions(attachOptions),
              );
              return {
                driverId: "codex_app_server",
                capabilities,
                done: codexHandle.done,
                cancel: codexHandle.cancel,
                steer: codexHandle.steer,
                flush: () => {},
                readReplyTail: () => "",
              };
            })()
          : (() => {
              const acpHandle = leasedWorker.worker.connection.executeTurn(
                mapAcpAttachOptions(attachOptions),
              );
              return {
                driverId: "acp",
                capabilities,
                done: acpHandle.done,
                cancel: acpHandle.cancel,
                steer: acpHandle.steer,
                flush: () => {},
                readReplyTail: () => "",
              };
            })()
        : driver.attach(child, attachOptions);
      handle.session = session;

      // Idle timeout watchdog (paused while waiting for a reply to an agent question).
      let idleTimedOut = false;
      const isTimedOut = () => idleTimedOut || input.summarySignal?.aborted === true;
      const spawnedChild = child;
      watchdog = setInterval(() => {
        if (handle.waitingElicitationCount > 0) {
          lastActivityAt = Date.now();
          return;
        }
        if (Date.now() - lastActivityAt > DEFAULT_IDLE_TIMEOUT_MS) {
          idleTimedOut = true;
          appendLog("\n[timeout] 运行长时间无输出，已自动终止\n");
          if (this.workerByRunId.has(input.runId)) {
            this.releaseWorkerForRun(input.runId, { healthy: false, reason: "timeout" });
          } else {
            killProcessGroup(spawnedChild);
          }
        }
      }, 10_000);
      watchdog.unref();

      return {
        handle,
        driver,
        initialRunRecord,
        dispatchSeq,
        workerMode,
        getProtocolSetupMs: () => protocolSetupMs,
        traceCollector,
        watchdog,
        isTimedOut,
        readRuntimeOutputs: () => ({
          capturedSessionId,
          replyParts,
          capturedMedia,
          structuredQuestions,
          authoritativeUsage,
          authoritativeTurnsCount,
          spawnErrorMsg,
        }),
        resolveReusableChecks: async (finalCodeTreeHash: string | null) =>
          checkReuseTracker ? checkReuseTracker.resolveReusableForHash(finalCodeTreeHash) : new Map(),
        commitStartMetadata: async () => {
          if (initialRunRecord.childPid || initialRunRecord.childIdentity || input.consumeQueuedTurnId) {
            await finalizeRunStartCommit(input.base, input.taskId, input.runId, {
              childPid: initialRunRecord.childPid,
              childIdentity: initialRunRecord.childIdentity,
              consumeQueuedTurnId: input.consumeQueuedTurnId,
            }).catch(() => {});
          }
        },
      };
    } catch (err) {
      if (watchdog) clearInterval(watchdog);
      if (this.workerByRunId.has(input.runId)) {
        this.releaseWorkerForRun(input.runId, { healthy: false, reason: "launch_error" });
      } else if (child) {
        killProcessGroup(child);
      }
      this.deps.elicitationBroker.clearRun(input.runId);
      lockLease.release();
      this.evictRun(input.runId, taskKey);
      if (runPersisted && !markedFailedOnAbort) {
        const msg = err instanceof Error ? err.message : String(err);
        await upsertTaskRun(input.base, input.taskId, {
          ...initialRunRecord,
          status: "failed",
          endedAt: Date.now(),
          errorSummary: msg,
        }).catch(() => {});
      }
      throw err;
    }
  }
}
