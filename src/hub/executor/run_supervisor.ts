import { randomBytes } from "node:crypto";
import { Delegations, type DelegationTimeoutOptions } from "./delegation.ts";
import { reconcileDelegationDelivery, settleDelegation } from "../../core/task_delegation.ts";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireCodeRootLock } from "../../core/code_lock.ts";
import {
  HUB_INTERRUPTED_ATTENTION_REASON,
  applyHarnessTaskTitle,
  finalizeRunStartCommit,
  generalScratchRoot,
  readTaskState,
  resolveBaseBranchTipAsync,
  resolveHubBaseDir,
  taskDir,
  taskPlanPath,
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
import { mapAcpAttachOptions, resolveCustomAcpRuntimeTarget } from "../drivers/acp_driver.ts";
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
import { isElicitationHibernatable, type ElicitationBroker } from "../elicitation_broker.ts";
import { buildLocalNoProxyEnv, buildSanitizedChildEnv } from "../env_sanitizer.ts";
import { resolveElicitationTtlMs, resolveRunTimeouts } from "../harness_cmd.ts";
import type { CapturedGeneratedMedia } from "../media_ingest.ts";
import type { ResolvedMcpServer } from "../mcp_config.ts";
import type { ResolvedModelPriceSpec } from "../pricing.ts";
import { resolveRuntimeIdentity, resolveSessionRuntimeBucket } from "../routing.ts";
import { RunTraceCollector } from "../trace_collector.ts";
import type { HarnessInfo, HarnessSlashCommand } from "../types.ts";
import { AgentVerifiedCheckTracker } from "./check_reuse.ts";
import {
  ProtocolWorkerPool,
  computeEnvSignature,
  computeWorkerLeaseKey,
  resolveAcpProfileForHarness,
  type AcquireWorkerResult,
  type ProtocolWorkerPoolOptions,
  type WorkerPoolStats,
} from "./worker_pool.ts";
import {
  canonicalOrSelf,
  isProcessGroupAlive,
  killProcessGroup,
  makeTaskKey,
  readProcessIdentity,
  resolveGitCommonDirs,
  terminateOrphanedProcessGroup,
  type ExecutorEventEmitter,
  type LiveRunHandle,
  type StartRunOptions,
  type PipelinePhaseName,
  type PipelinePhaseState,
} from "./types.ts";
import { materializeReview, type prepareReview } from "./review_workspace.ts";
import { unavailableReview } from "./review_retry.ts";

const REVIEW_ENV_ALLOWLIST = [
  "HOME",
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "CODEX_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

const REVIEW_ENV_WIN32_ALLOWLIST = ["SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ComSpec"] as const;

export function buildReviewSpawnEnv(
  hostEnv: NodeJS.ProcessEnv = process.env,
  driverEnv?: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const base: Record<string, string | undefined> = {};
  for (const key of REVIEW_ENV_ALLOWLIST) {
    if (hostEnv[key] !== undefined) base[key] = hostEnv[key];
  }
  if (platform === "win32") {
    for (const key of REVIEW_ENV_WIN32_ALLOWLIST) {
      if (hostEnv[key] !== undefined) base[key] = hostEnv[key];
    }
  }
  if (!base.LANG) base.LANG = "C.UTF-8";
  return buildSanitizedChildEnv({
    purpose: "agent",
    baseEnv: base,
    overrides: {
      ...buildLocalNoProxyEnv(hostEnv),
      ...(driverEnv ?? {}),
    },
  });
}

export interface LaunchRunInput {
  requestDelegation?: DriverAttachOptions["requestDelegation"];
  delegationKind?: DriverAttachOptions["delegationKind"];
  deliveredChildren?: string[];
  checkTarget: () => void;
  reuseKey?: string;
  /** Optional prior write-mode reuseKey eligible for a one-shot live ACP Auto -> Plan switch. */
  warmSwitchFromReuseKey?: string;
  /** True when `canResume` was authorized exclusively via `warmSwitchFromReuseKey`. */
  warmSwitchResume?: boolean;
  remoteCheck?: () => void;
  review?: Awaited<ReturnType<typeof prepareReview>>;
  retry?: StartRunOptions["retry"];
  base: string;
  taskId: string;
  codeRoot: string;
  workspaceKind?: WorkspaceKind;
  runId: string;
  action: AgentAction;
  dispatchReason: RunDispatchReason;
  consultationQuestion?: string;
  target: ModelTarget;
  targetHarnessInfo?: HarnessInfo;
  harnesses: HarnessInfo[];
  prompt: string;
  developerInstructions?: string;
  promptWithoutRolePrefix?: string;
  fallbackFreshPrompt?: string | (() => string);
  nativeSlashPrompt?: NativeSlashPromptPayload;
  fallbackNativeSlashPrompt?: () => NativeSlashPromptPayload;
  inputAttachments?: DriverInputAttachment[];
  fallbackInputAttachments?: DriverInputAttachment[];
  extraDirs?: string[];
  mcpServers?: ResolvedMcpServer[];
  mcpSignature?: string;
  mcpSkippedWarnings?: string[];
  canResume: boolean;
  existingCursor?: ProviderSessionCursor;
  handoffMode: RunHandoffMode;
  parentRunId?: string;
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
  reviewCopy?: Awaited<ReturnType<typeof materializeReview>>;
  handle: LiveRunHandle;
  driver: HarnessRunDriver;
  initialRunRecord: AgentRunRecord;
  dispatchSeq: number;
  workerMode: RunWorkerMode;
  getProtocolSetupMs: () => number | undefined;
  traceCollector: RunTraceCollector;
  watchdog: ReturnType<typeof setInterval>;
  isTimedOut: () => boolean;
  getTimeoutDetail: () => {
    timedOut: boolean;
    reason?: "idle" | "max_duration" | "elicitation_ttl";
    message?: string;
  };
  getHibernationState: () => {
    hibernated: boolean;
    questions: ElicitationField[];
    clean: boolean;
  };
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
  readonly hubBootId = `boot-${randomBytes(6).toString("hex")}`;
  readonly delegations: Delegations;
  private readonly runs = new Map<string, LiveRunHandle>();
  private readonly activeRunByTask = new Map<string, string>();
  private readonly activeOracleByTask = new Map<string, string>();
  private readonly pendingRunStarts = new Set<string>();
  private readonly exclusiveOps = new Set<string>();
  private readonly drainingTasks = new Set<string>();
  private readonly pipelineBusyTasks = new Map<string, Set<string>>();
  private readonly pipelinePhases = new Map<string, PipelinePhaseState>();
  private readonly pipelineAbortControllers = new Map<string, AbortController>();
  private readonly taskIdleWaiters = new Map<string, Set<{ wake: () => void; ignoreExclusive?: boolean }>>();
  private readonly workerPool: ProtocolWorkerPool;
  private readonly workerByRunId = new Map<string, { workerId: string; detachListeners: () => void }>();

  constructor(
    private readonly deps: {
      driverRegistry: RunDriverRegistry;
      elicitationBroker: ElicitationBroker;
      emit: ExecutorEventEmitter;
      onAvailableCommands?: (harness: HarnessId, commands: HarnessSlashCommand[], runtimeIdentity?: string) => void;
      onDiscoveredModels?: (agentId: string, models: Array<{ id: string; label?: string }>) => void;
      workerPoolOptions?: ProtocolWorkerPoolOptions;
      delegationTimeouts?: DelegationTimeoutOptions;
    },
  ) {
    this.workerPool = new ProtocolWorkerPool(deps.workerPoolOptions);
    this.delegations = new Delegations(
      deps.emit,
      key => this.notifyTaskIdleWaitersIfIdle(key),
      key => this.drainingTasks.has(key) || this.exclusiveOps.has(key),
      this.hubBootId,
      deps.delegationTimeouts,
    );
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

  evictRuntimeWorkers(runtimeIdentity: string, reason?: string): number {
    return this.workerPool.evictRuntime(runtimeIdentity, reason);
  }

  evictAllWorkers(reason?: string): number {
    return this.workerPool.evictAll(reason);
  }

  /** One deterministic proof for native cursors, warm workers and compaction. Never persist paths or credentials in it. */
  executionKey(input: {
    root: string; taskId: string; codeRoot: string; extraDirs: string[]; mcpSignature: string;
    target: ModelTarget; targetHarnessInfo?: HarnessInfo; action: AgentAction; workspaceKind?: WorkspaceKind;
  }): string | undefined {
    const driver = this.deps.driverRegistry.driverFor(input);
    if (!driver) return;
    const caps = driver.capabilities(input);
    const readonly = input.action === "review" || input.action === "ask" || input.action === "summarize";
    if (!readonly && !caps.nativeResume) return;
    const dirs = [input.root, input.codeRoot, ...input.extraDirs];
    const mounts: string[] = [];
    for (const dir of dirs) {
      try {
        const st = fs.statSync(dir, { bigint: true });
        if (!st.isDirectory()) return;
        mounts.push(`${fs.realpathSync(dir)}:${st.dev}:${st.ino}:${st.birthtimeNs}`);
      } catch {
        return;
      }
    }
    let spawn: ReturnType<HarnessRunDriver["resolveSpawn"]> | undefined;
    if (driver.warmPoolProtocol) {
      try {
        spawn = driver.resolveSpawn(input);
      } catch {
        return undefined;
      }
    }
    const env = buildSanitizedChildEnv({ purpose: "agent", harness: input.target.harness, overrides: spawn?.env });
    const policy = readonly ? "readonly" : input.action === "plan" ? "plan" : "write";
    return computeWorkerLeaseKey({
      harness: input.target.harness, runtimeIdentity: resolveSessionRuntimeBucket(input.target),
      root: input.root, taskId: input.taskId, codeRoot: input.codeRoot,
      scope: readonly ? "readonly" : "lead",
      command: spawn?.command ?? input.targetHarnessInfo?.executable ?? driver.id,
      args: [driver.id, policy, caps.osSandbox ?? "none", input.workspaceKind ?? "project",
        JSON.stringify(mounts), ...(spawn?.args ?? [])],
      envSignature: computeEnvSignature(env), mcpSignature: input.mcpSignature,
    });
  }

  /**
   * Checks whether a live idle ACP write worker is currently eligible for a one-shot
   * `Auto -> Plan` transition via `session/set_mode("plan")` without aliasing persisted reuseKeys.
   */
  resolveWarmPlanSwitchReuseKey(input: {
    root: string; taskId: string; codeRoot: string; extraDirs: string[]; mcpSignature: string;
    target: ModelTarget; targetHarnessInfo?: HarnessInfo; action: AgentAction; workspaceKind?: WorkspaceKind;
  }): string | undefined {
    if (input.action !== "plan") return undefined;
    const driver = this.deps.driverRegistry.driverFor(input);
    if (!driver || driver.warmPoolProtocol !== "acp") return undefined;
    const writeKey = this.executionKey({ ...input, action: "turn" });
    if (!writeKey) return undefined;
    return this.workerPool.canSwitchToPlan(writeKey) ? writeKey : undefined;
  }

  async compactCodexThread(opts: {
    root: string;
    taskId: string;
    threadId: string;
    cwd?: string;
    reuseKey: string;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; reason?: string }> {
    const base = canonicalRoot(opts.root);
    const timeoutMs = opts.timeoutMs ?? 90_000;
    const worker = this.workerPool.leaseIdleCodexWorker(base, opts.taskId, opts.reuseKey, opts.threadId);
    if (worker) {
      let healthy = false;
      try {
        const res = await worker.connection.compactThread(opts.threadId, {
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          timeoutMs,
        });
        healthy = res.ok && worker.connection.isReusable();
        return res;
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      } finally {
        this.workerPool.release(worker.id, {
          healthy,
          reason: healthy ? "native_compact_ok" : "native_compact_failed",
        });
      }
    }

    // No matching process after restart, expiry or a policy change. Use local compaction.
    return { ok: false, reason: "no_compatible_worker" };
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

  isDraining(root: string, taskId: string): boolean {
    return this.drainingTasks.has(makeTaskKey(root, taskId));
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
    try {
      return await fn();
    } finally {
      this.exclusiveOps.delete(key);
      this.notifyTaskIdleWaitersIfIdle(key);
    }
  }

  /**
   * Drain-before-cleanup barrier for destructive operations (close, delete):
   * synchronously blocks all new dispatches/delegations/queued-turn drains, cancels both lead
   * and child delegations, verifies complete settlement (throwing conflict on hang), and holds
   * the exclusive lock through `fn`.
   */
  async withTaskDrainLock<T>(
    root: string,
    taskId: string,
    opts: { skipPostRunWorktree?: boolean; waitForSettleMs?: number } = {},
    fn: () => Promise<T>,
  ): Promise<T> {
    const base = canonicalRoot(root);
    const key = makeTaskKey(base, taskId);
    if (this.drainingTasks.has(key) || this.exclusiveOps.has(key)) {
      throw new MangosteenError("conflict", "任务正在执行清理、关闭或回退操作，请稍后再试");
    }
    this.drainingTasks.add(key);
    this.exclusiveOps.add(key);
    try {
      await this.cancelTaskRun(base, taskId, undefined, {
        includeDelegations: true,
        skipPostRunWorktree: opts.skipPostRunWorktree,
        waitForSettleMs: opts.waitForSettleMs ?? 5_000,
        ignoreExclusive: true,
      });
      if (this.isTaskKeyBusy(key, { ignoreExclusive: true })) {
        throw new MangosteenError("conflict", "等待当前运行和只读委派结束后再清理任务");
      }
      try {
        const state = readTaskState(base, taskId);
        if (state.messages.some(m => m.delegation?.status === "running")) {
          throw new MangosteenError("conflict", "任务仍有未落盘结束的只读委派，请稍后重试");
        }
      } catch (err) {
        if (err instanceof MangosteenError && err.code === "conflict") throw err;
        // Task may not exist; let caller handle not_found.
      }
      return await fn();
    } finally {
      this.drainingTasks.delete(key);
      this.exclusiveOps.delete(key);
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

  getActiveOracleHandle(root: string, taskId: string): LiveRunHandle | undefined {
    const activeOracleId = this.activeOracleByTask.get(makeTaskKey(root, taskId));
    return activeOracleId ? this.runs.get(activeOracleId) : undefined;
  }

  hasActiveOracle(root: string, taskId: string): boolean {
    return this.activeOracleByTask.has(makeTaskKey(root, taskId));
  }

  getRunHandle(runId: string): LiveRunHandle | undefined {
    return this.runs.get(runId);
  }

  getLiveRunCount(): number {
    return this.runs.size + this.delegations.live.size;
  }

  clearActiveTaskRun(taskKey: string, runId: string): void {
    if (this.activeRunByTask.get(taskKey) === runId) {
      this.activeRunByTask.delete(taskKey);
    }
    if (this.activeOracleByTask.get(taskKey) === runId) {
      this.activeOracleByTask.delete(taskKey);
    }
  }

  /** Evicts a completed/failed/aborted run handle from memory (logs/traces already on disk). */
  evictRun(runId: string, taskKey?: string): void {
    const handle = this.runs.get(runId);
    const key = taskKey ?? (handle ? makeTaskKey(handle.root, handle.taskId) : undefined);
    if (key && this.activeRunByTask.get(key) === runId) {
      this.activeRunByTask.delete(key);
    }
    if (key && this.activeOracleByTask.get(key) === runId) {
      this.activeOracleByTask.delete(key);
    }
    this.runs.delete(runId);
    if (key) {
      const child = this.delegations.forTask(key);
      if (child?.parentId === runId && handle && handle.status !== "succeeded") {
        this.delegations.abort(child.runId, "cancelled");
      }
      this.notifyTaskIdleWaitersIfIdle(key);
    }
  }

  // The lead queue is independent. Cleanup and settlement must also wait for children and active/settling oracles.
  private isTaskKeyBusy(key: string, opts?: { leadOnly?: boolean; ignoreExclusive?: boolean }): boolean {
    const activeId = this.activeRunByTask.get(key);
    const active = activeId ? this.runs.get(activeId) : undefined;
    return Boolean(
      (!opts?.leadOnly && (this.delegations.forTask(key) || this.activeOracleByTask.has(key))) ||
      (active && active.status === "running") ||
      this.pipelineBusyTasks.has(key) ||
      this.pendingRunStarts.has(key) ||
      (!opts?.ignoreExclusive && (this.exclusiveOps.has(key) || this.drainingTasks.has(key))),
    );
  }

  private notifyTaskIdleWaitersIfIdle(key: string): void {
    const waiters = this.taskIdleWaiters.get(key);
    if (!waiters || waiters.size === 0) return;
    for (const waiter of Array.from(waiters)) {
      if (this.isTaskKeyBusy(key, { ignoreExclusive: waiter.ignoreExclusive })) continue;
      waiters.delete(waiter);
      try {
        waiter.wake();
      } catch {
        // Ignore waiter errors.
      }
    }
    if (waiters.size === 0) {
      this.taskIdleWaiters.delete(key);
    }
  }

  async waitForTaskSettled(root: string, taskId: string, timeoutMs = 5_000, ignoreExclusive = false): Promise<boolean> {
    const key = makeTaskKey(canonicalOrSelf(root), taskId);
    if (!this.isTaskKeyBusy(key, { ignoreExclusive })) return true;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (idle: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.taskIdleWaiters.get(key);
        if (set) {
          set.delete(entry);
          if (set.size === 0) this.taskIdleWaiters.delete(key);
        }
        resolve(idle);
      };
      const entry = { wake: () => done(true), ignoreExclusive };
      const timer = setTimeout(() => done(!this.isTaskKeyBusy(key, { ignoreExclusive })), Math.max(50, timeoutMs));
      timer.unref?.();
      let set = this.taskIdleWaiters.get(key);
      if (!set) {
        set = new Set<{ wake: () => void; ignoreExclusive?: boolean }>();
        this.taskIdleWaiters.set(key, set);
      }
      set.add(entry);
      if (!this.isTaskKeyBusy(key, { ignoreExclusive })) {
        done(true);
      }
    });
  }

  isTaskBusy(root: string, taskId: string, opts?: { ignoreExclusive?: boolean }): boolean {
    return this.isTaskKeyBusy(makeTaskKey(root, taskId), opts);
  }

  isLeadBusy(root: string, taskId: string): boolean {
    return this.isTaskKeyBusy(makeTaskKey(root, taskId), { leadOnly: true });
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
    for (const child of this.delegations.live.values()) {
      if (child.key.startsWith(prefix)) ids.add(child.key.slice(prefix.length));
    }
    for (const key of this.pipelineBusyTasks.keys()) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    for (const key of this.pendingRunStarts) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    for (const key of this.exclusiveOps) {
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
      // Independent read-only /ask oracle consultations never hijack lead `isRunning` / Composer busy semantics.
      if (handle.action === "ask") continue;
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
    for (const key of this.exclusiveOps) {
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
    consultationQuestion?: string;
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
        ...(h.consultationQuestion ? { consultationQuestion: h.consultationQuestion } : {}),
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
      const events = live.traceCollector ? live.traceCollector.getRecentMemoryEvents() : [...live.traceEvents];
      return { events, hasTrace: events.length > 0 };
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
    opts?: {
      skipPostRunWorktree?: boolean;
      waitForSettleMs?: number;
      exact?: boolean;
      includeDelegations?: boolean;
      ignoreExclusive?: boolean;
    },
  ): Promise<boolean> {
    const base = canonicalRoot(root);
    const key = makeTaskKey(base, taskId);
    const delegated = this.delegations.forTask(key);
    if (runId && delegated?.runId === runId && !opts?.exact) {
      return this.delegations.cancel(runId);
    }
    // Validate ownership against active run, live task handle, or post-run pipeline busy set
    // (covers ACP transient-handshake retry backoff after activeRunByTask is cleared) while
    // rejecting stale or foreign run IDs.
    if (runId) {
      const handle = this.runs.get(runId);
      const isActive = this.activeRunByTask.get(key) === runId;
      const isTaskHandle = Boolean(handle && handle.root === base && handle.taskId === taskId);
      const isPipelineBusy = Boolean(this.pipelineBusyTasks.get(key)?.has(runId));
      if (!isActive && !isTaskHandle && !isPipelineBusy) {
        return false;
      }
    }
    if (opts?.exact) {
      const active = this.getActiveHandle(base, taskId);
      if (!active || active.runId !== runId || active.root !== base || active.taskId !== taskId ||
          active.status !== "running" || active.cancelled) return false;
    }
    let cancelledAny = false;
    const parent = runId ?? this.activeRunByTask.get(key);
    if (
      delegated &&
      (delegated.parentId === parent ||
        (!runId && (!parent || opts?.includeDelegations || opts?.waitForSettleMs)))
    ) {
      if (this.delegations.abort(delegated.runId, "cancelled")) {
        cancelledAny = true;
      }
    }

    const pipelineAbort = opts?.exact ? undefined : this.pipelineAbortControllers.get(key);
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

    const activeIdsToCancel: string[] = [];
    if (runId) {
      activeIdsToCancel.push(runId);
    } else {
      const leadId = this.activeRunByTask.get(key);
      if (leadId) activeIdsToCancel.push(leadId);
      const oracleId = this.activeOracleByTask.get(key);
      if (oracleId && (opts?.includeDelegations || opts?.waitForSettleMs || !leadId)) {
        activeIdsToCancel.push(oracleId);
      }
    }
    for (const activeId of activeIdsToCancel) {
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
      } else if (handle && this.pipelineBusyTasks.get(key)?.has(activeId) && !handle.cancelled) {
        handle.cancelled = true;
        if (opts?.skipPostRunWorktree) {
          handle.skipPostRunWorktree = true;
        }
        cancelledAny = true;
      }
    }
    if (opts?.waitForSettleMs && opts.waitForSettleMs > 0) {
      const settled = await this.waitForTaskSettled(base, taskId, opts.waitForSettleMs, opts.ignoreExclusive === true);
      if (!settled) {
        throw new MangosteenError("conflict", "等待当前运行和只读委派结束后再清理任务");
      }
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
            for (const message of state.messages) {
              const d = message.delegation;
              if (d?.status !== "running" || !message.runId || this.delegations.live.has(message.runId)) continue;
              const parent = state.runs.find(r => r.id === d.delegatedByRunId);
              const orphanByBoot =
                d.hubBootId !== undefined
                  ? d.hubBootId !== this.hubBootId || !d.hubPid || !isProcessAlive(d.hubPid)
                  : (!d.hubPid || !isProcessAlive(d.hubPid)) &&
                    (!parent || parent.status !== "running" || !parent.hubPid || !isProcessAlive(parent.hubPid));
              if (orphanByBoot) {
                await settleDelegation(base, state.id, message.runId, {
                  status: "failed",
                  summary: "委派因 Hub 中断或缺乏进程身份，已暂停，请核实，未自动重试",
                  needsVerification: true,
                });
              }
            }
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
            const latestState = readTaskState(base, state.id);
            for (const message of latestState.messages) {
              const d = message.delegation;
              if (
                !message.runId ||
                d?.status !== "succeeded" ||
                !d.deliveryAttemptRunId ||
                d.deliveredToRunId ||
                this.runs.has(d.deliveryAttemptRunId)
              ) {
                continue;
              }
              const attemptRun = latestState.runs.find(r => r.id === d.deliveryAttemptRunId);
              if (
                attemptRun &&
                (attemptRun.childPid ||
                  attemptRun.status === "succeeded" ||
                  attemptRun.usage ||
                  (attemptRun.turnsCount ?? 0) > 0)
              ) {
                await reconcileDelegationDelivery(base, state.id, message.runId, {
                  kind: "promote",
                  leadRunId: attemptRun.id,
                });
              } else if (
                attemptRun &&
                attemptRun.status === "failed" &&
                attemptRun.handshakeFailed === true &&
                !attemptRun.codeChanged &&
                !attemptRun.usage &&
                !attemptRun.turnsCount
              ) {
                await reconcileDelegationDelivery(base, state.id, message.runId, {
                  kind: "rollback",
                  leadRunId: attemptRun.id,
                });
              } else {
                await reconcileDelegationDelivery(base, state.id, message.runId, { kind: "verify" });
              }
            }
            if (recoveredAny && !state.attentionReason) {
              await updateTaskMeta(base, state.id, {
                attentionReason: HUB_INTERRUPTED_ATTENTION_REASON,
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
    for (const child of this.delegations.live.values()) this.delegations.abort(child.runId, "cancelled");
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
    const isAsk = input.action === "ask";
    const isSummarize = input.action === "summarize";
    const isReadOnlyAction = isReview || isAsk || isSummarize || !!input.remoteCheck;
    const isPlan = input.action === "plan";
    const permissionPolicy: RunPermissionPolicy = isReadOnlyAction ? "active_review" : isPlan ? "plan" : "write";
    const lockMode = isReadOnlyAction || isPlan ? "read" : "write";

    // Phase 1: pure driver resolution BEFORE taking any lock.
    const resolveCtx = {
      target: input.target,
      targetHarnessInfo: input.targetHarnessInfo,
      action: input.action,
      resumedSessionId: input.canResume ? input.existingCursor?.sessionId : undefined,
      ...(input.extraDirs && input.extraDirs.length > 0 ? { extraDirs: input.extraDirs } : {}),
    };
    const driverPlan = this.deps.driverRegistry.resolve(resolveCtx);
    const driver = driverPlan.driver;

    if (input.requestDelegation && (!driverPlan.capabilities.controlledDelegation || input.action !== "turn" ||
        input.dispatchReason !== "user" || input.remoteCheck || input.reuseKey || input.canResume)) {
      throw new MangosteenError("forbidden", "当前驱动无法提供独立的委派通道");
    }
    const isGeneral = input.workspaceKind === "general";
    const nativeReadOnly = (isReadOnlyAction || isPlan) && driverPlan.capabilities.osSandbox === "native";

    input.summarySignal?.throwIfAborted();

    if (isReview && (!input.review || input.canResume || input.reuseKey || input.extraDirs?.length ||
        input.mcpServers?.length || input.inputAttachments?.length || input.fallbackInputAttachments?.length)) {
      throw new MangosteenError("forbidden", "审查必须使用独立的固定输入");
    }
    if (input.retry && (!isReview || !input.review || input.canResume ||
        (input.retry.input.nativeReadOnly && !nativeReadOnly))) {
      throw new MangosteenError("forbidden", "目标模型无法保持原审查的只读隔离，请选择同等隔离的模型");
    }
    if (input.remoteCheck) {
      input.remoteCheck();
      if (!nativeReadOnly || driver.id !== "codex_app_server" || input.target.harness !== "codex" ||
          input.canResume || input.mcpServers?.length || input.extraDirs?.length || input.inputAttachments?.length) {
        throw new MangosteenError("forbidden", "远程询问必须使用独立只读沙箱");
      }
    }
    const baseSpawnEnv = isReview || isAsk
      ? buildReviewSpawnEnv(process.env, driverPlan.spawn.env)
      : input.remoteCheck
        ? {
            HOME: process.env.HOME,
            PATH: "/usr/local/bin:/usr/bin:/bin",
            LANG: "C.UTF-8",
          }
        : buildSanitizedChildEnv({
            purpose: "agent",
            harness: input.target.harness,
            overrides: {
              ...(driverPlan.spawn.env ?? {}),
              ...buildLocalNoProxyEnv(process.env),
              ...(isGeneral ? { GIT_CEILING_DIRECTORIES: resolveHubBaseDir() } : {}),
              MANGOSTEEN_TASK_ID: input.taskId,
              MANGOSTEEN_ROOT: input.base,
            },
          });
    const spawnSpec = driverPlan.spawn;
    const osSandboxActive = nativeReadOnly;
    const capabilities: DriverCapabilities = {
      ...driverPlan.capabilities,
      osSandbox: nativeReadOnly ? "native" : "none",
    };

    // Phase 2: acquire code-root lock and execute all stateful startup inside RAII rollback.
    const taskKey = makeTaskKey(input.base, input.taskId);
    if (isAsk && this.activeOracleByTask.has(taskKey)) {
      throw new MangosteenError("already_running", "当前任务已有进行中的会诊，请等待完成或先停止");
    }
    let lockLease: ReturnType<typeof acquireCodeRootLock>;
    try {
      lockLease = acquireCodeRootLock(input.codeRoot, lockMode, {
        kind: `run:${input.action}`,
        taskId: input.taskId,
        runId: input.runId,
      });
    } catch (err) {
      if (isAsk && err instanceof MangosteenError && (err.code === "already_running" || err.code === "revision_conflict")) {
        throw new MangosteenError("already_running", "主程正在修改工作区，请待本轮结束后再会诊");
      }
      throw err;
    }

    const initialRunRecord: AgentRunRecord = {
      id: input.runId,
      taskId: input.taskId,
      action: input.action,
      ...(input.review ? { reviewInput: { ...input.review.input, nativeReadOnly } } : {}),
      ...(input.retry ? { reviewRetry: input.retry.receipt } : {}),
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

    let reviewCopy: LaunchedRunContext["reviewCopy"];
    let runPersisted = false;
    let markedFailedOnAbort = false;
    let dispatchSeq = 0;
    let workerMode: RunWorkerMode = "ephemeral";
    let protocolSetupMs: number | undefined;
    let child: ChildProcess | undefined;
    let watchdog: ReturnType<typeof setInterval> | undefined;

    try {
      if (input.review) {
        reviewCopy = await materializeReview(input.codeRoot, input.taskId, input.review);
        const tip = await resolveBaseBranchTipAsync(input.base, input.worktreeBaseBranch, input.worktreeBaseRef);
        if (tip !== input.review.input.baseBranchHead) return unavailableReview();
      }
      const cwd = reviewCopy?.cwd ?? input.codeRoot;
      input.checkTarget();
      const persistedTask = await upsertTaskRun(input.base, input.taskId, initialRunRecord, {
        allocateDispatchSeq: input.action !== "summarize" && input.action !== "ask",
        expectedRevision: input.retry?.revision,
        deliverChildren: input.deliveredChildren,
      });
      dispatchSeq = input.action === "summarize" || input.action === "ask" ? 0 : (persistedTask.nextDispatchSeq ?? 1);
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
        ...(input.consultationQuestion ? { consultationQuestion: input.consultationQuestion } : {}),
        capabilities,
        lockLease,
        rawLog: `$ ${spawnSpec.displayCommand}\n`,
        traceEvents: [],
        cancelled: false,
        waitingElicitationCount: 0,
      };
      this.runs.set(input.runId, handle);
      if (isAsk) {
        this.activeOracleByTask.set(taskKey, input.runId);
      } else {
        this.activeRunByTask.set(taskKey, input.runId);
      }

      // Spawn or borrow a warm protocol worker in a detached process group for clean -pgid termination.
      // Keep everything from acquire/spawn through attach/executeTurn synchronous (zero awaits)
      // so fast-exiting child processes never miss stdout/stderr/exit listeners.
      const runtimeIdentity = resolveRuntimeIdentity(input.target);
      const customAcpRuntime =
        driver.warmPoolProtocol === "acp" && input.target.harness === "acp"
          ? (() => {
              try {
                return resolveCustomAcpRuntimeTarget(input.target.model);
              } catch {
                return undefined;
              }
            })()
          : undefined;
      const acpProfile =
        driver.warmPoolProtocol === "acp"
          ? customAcpRuntime
            ? customAcpRuntime.agent.warmPool === false
              ? undefined
              : customAcpRuntime.profile
            : resolveAcpProfileForHarness(input.target.harness)
          : undefined;
      const isCodexAppServer = driver.warmPoolProtocol === "codex";
      const workerScope = isReadOnlyAction ? "readonly" : "lead";
      const useWarmPool = Boolean(
        input.reuseKey && !input.remoteCheck && spawnSpec.stdioPipe &&
          this.workerPool.isHarnessEnabled(input.target.harness) &&
          (Boolean(acpProfile) || isCodexAppServer),
      );

      input.checkTarget();
      let leasedWorker: AcquireWorkerResult | undefined;
      if (useWarmPool && isCodexAppServer) {
        leasedWorker = this.workerPool.acquire({
          protocol: "codex",
          scope: workerScope,
          reuseKey: input.reuseKey,
          harness: input.target.harness,
          runtimeIdentity,
          root: input.base,
          taskId: input.taskId,
          codeRoot: input.codeRoot,
          command: spawnSpec.command,
          args: spawnSpec.args,
          env: baseSpawnEnv,
          ...(input.mcpSignature ? { mcpSignature: input.mcpSignature } : {}),
        });
        workerMode = leasedWorker.workerMode;
        child = leasedWorker.worker.child;
      } else if (useWarmPool && acpProfile) {
        leasedWorker = this.workerPool.acquire({
          protocol: "acp",
          scope: workerScope,
          reuseKey: input.reuseKey,
          ...(input.warmSwitchFromReuseKey ? { transitionFromReuseKey: input.warmSwitchFromReuseKey } : {}),
          harness: input.target.harness,
          runtimeIdentity,
          profile: acpProfile,
          root: input.base,
          taskId: input.taskId,
          codeRoot: input.codeRoot,
          command: spawnSpec.command,
          args: spawnSpec.args,
          env: baseSpawnEnv,
          ...(input.mcpSignature ? { mcpSignature: input.mcpSignature } : {}),
        });
        workerMode = leasedWorker.workerMode;
        child = leasedWorker.worker.child;
      } else {
        workerMode = "ephemeral";
        input.remoteCheck?.();
        child = spawn(spawnSpec.command, spawnSpec.args, {
          cwd,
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
          this.deps.emit({ type: "run.trace", root: input.base, taskId: input.taskId, runId: input.runId, event: ev });
        },
      });
      handle.traceCollector = traceCollector;

      this.deps.emit({
        type: "run.started",
        root: input.base,
        taskId: input.taskId,
        ...(input.consumeQueuedTurnId ? { queuedTurnId: input.consumeQueuedTurnId } : {}),
        run: {
          ...initialRunRecord,
          ...(input.consultationQuestion ? { consultationQuestion: input.consultationQuestion } : {}),
          capabilities,
        },
      });

      if (workerMode === "cold_spawn" || workerMode === "ephemeral") {
        this.deps.emit({
          type: "run.phase",
          root: input.base,
          taskId: input.taskId,
          runId: input.runId,
          phase: "spawning",
          workerMode,
        });
      }

      // If an ACP Auto -> Plan resume depended on a live warm worker that expired before acquire,
      // downgrade cleanly to a cold fresh handoff instead of resuming a write session cold or 409ing.
      const downgradedWarmSwitch = Boolean(input.warmSwitchResume && workerMode !== "warm_reuse");
      const effectiveCanResume = input.canResume && !downgradedWarmSwitch;
      const effectiveHandoffMode: RunHandoffMode = downgradedWarmSwitch ? "fresh_handoff" : input.handoffMode;
      const effectivePrompt =
        downgradedWarmSwitch && input.fallbackFreshPrompt
          ? typeof input.fallbackFreshPrompt === "function"
            ? input.fallbackFreshPrompt()
            : input.fallbackFreshPrompt
          : input.prompt;
      const effectiveNativeSlashPrompt =
        downgradedWarmSwitch && input.fallbackNativeSlashPrompt
          ? input.fallbackNativeSlashPrompt()
          : input.nativeSlashPrompt;
      const effectiveInputAttachments =
        downgradedWarmSwitch && input.fallbackInputAttachments
          ? input.fallbackInputAttachments
          : input.inputAttachments;

      traceCollector.append({
        type: "run.init",
        action: input.action,
        harness: input.target.harness,
        model: input.target.model,
        ...(input.target.reasoningEffort ? { reasoningEffort: input.target.reasoningEffort } : {}),
        quotaPool: input.quotaPool,
        billingMode: input.billingMode,
        dispatchReason: input.dispatchReason,
        handoffMode: effectiveHandoffMode,
        workerMode,
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        ...(effectiveCanResume && input.existingCursor?.sessionId ? { resumedSessionId: input.existingCursor.sessionId } : {}),
        structuredJson: true,
      });

      let lastActivityAt = Date.now();
      let capturedSessionId: string | undefined = effectiveCanResume ? input.existingCursor?.sessionId : undefined;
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

      if (input.mcpSkippedWarnings && input.mcpSkippedWarnings.length > 0) {
        for (const warn of input.mcpSkippedWarnings) {
          appendLog(`[mangosteen] ⚠️ ${warn}\n`);
        }
      }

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
        ...(input.requestDelegation ? { requestDelegation: input.requestDelegation, delegationKind: input.delegationKind } : {}),
        cwd,
        prompt: effectivePrompt,
        ...(!downgradedWarmSwitch && input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
        ...(!downgradedWarmSwitch && input.promptWithoutRolePrefix ? { promptWithoutRolePrefix: input.promptWithoutRolePrefix } : {}),
        ...(input.fallbackFreshPrompt ? { fallbackFreshPrompt: input.fallbackFreshPrompt } : {}),
        ...(effectiveNativeSlashPrompt ? { nativeSlashPrompt: effectiveNativeSlashPrompt } : {}),
        ...(input.fallbackNativeSlashPrompt ? { fallbackNativeSlashPrompt: input.fallbackNativeSlashPrompt } : {}),
        ...(effectiveInputAttachments && effectiveInputAttachments.length > 0
          ? { inputAttachments: effectiveInputAttachments }
          : {}),
        ...(input.fallbackInputAttachments && input.fallbackInputAttachments.length > 0
          ? { fallbackInputAttachments: input.fallbackInputAttachments }
          : {}),
        ...(input.extraDirs && input.extraDirs.length > 0 ? { extraDirs: input.extraDirs } : {}),
        ...(input.mcpServers && input.mcpServers.length > 0 ? { mcpServers: input.mcpServers } : {}),
        ...(input.mcpSignature ? { mcpSignature: input.mcpSignature } : {}),
        harness: input.target.harness,
        model: input.target.model,
        reasoningEffort: input.target.reasoningEffort,
        targetModelInfo:
          input.targetHarnessInfo?.models.find((m) => m.id === input.target.model) ??
          input.targetHarnessInfo?.models.find(
            (m) => m.effortVariants && Object.values(m.effortVariants).includes(input.target.model),
          ),
        resumedSessionId: effectiveCanResume ? input.existingCursor?.sessionId : undefined,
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
                this.deps.onAvailableCommands?.(input.target.harness, commands, runtimeIdentity);
              },
            }
          : {}),
        ...(this.deps.onDiscoveredModels && customAcpRuntime
          ? {
              onDiscoveredModels: (models: Array<{ id: string; label?: string }>) => {
                this.deps.onDiscoveredModels?.(customAcpRuntime.agent.id, models);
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
        onApprovalRequest: isReview || input.remoteCheck ? () => false : createRunApprovalPolicy(permissionPolicy, osSandboxActive, {
          ...(isPlan ? { allowedWritePaths: [taskPlanPath(input.base, input.taskId)] } : {}),
        }),
        onElicitationRequest: async (req) => {
          if (isAsk) return { action: "cancel" };
          if ((isReview || input.remoteCheck) && req.source !== "codex_user_input") return { action: "cancel" };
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
                gracefulInterrupt: codexHandle.gracefulInterrupt,
                steer: codexHandle.steer,
                flush: () => {},
                readReplyTail: () => "",
              };
            })()
          : (() => {
              const acpHandle = leasedWorker.worker.connection.executeTurn(
                mapAcpAttachOptions({
                  ...attachOptions,
                  ...(customAcpRuntime ? { model: customAcpRuntime.bareModel ?? "" } : {}),
                }),
              );
              return {
                driverId: "acp",
                capabilities,
                done: downgradedWarmSwitch
                  ? acpHandle.done.then((res) => ({ ...res, resumed: false }))
                  : acpHandle.done,
                cancel: acpHandle.cancel,
                gracefulInterrupt: acpHandle.gracefulInterrupt,
                steer: acpHandle.steer,
                flush: () => {},
                readReplyTail: () => "",
              };
            })()
        : driver.attach(child, attachOptions);
      handle.session = session;

      // Per-action sliding idle + protective wall-clock timeout watchdog + elicitation TTL guard.
      const { idleTimeoutMs, maxDurationMs } = resolveRunTimeouts(input.action);
      const elicitationTtlMs = resolveElicitationTtlMs();
      let timeoutReason: "idle" | "max_duration" | "elicitation_ttl" | undefined;
      let timeoutMessage: string | undefined;
      let hibernated = false;
      let hibernatedQuestions: ElicitationField[] = [];
      let hibernatedCleanly = false;
      let ttlHandling = false;

      const isTimedOut = () =>
        Boolean(timeoutReason) || input.summarySignal?.aborted === true;
      const getTimeoutDetail = () => ({
        timedOut: isTimedOut(),
        ...(timeoutReason ? { reason: timeoutReason } : {}),
        ...(timeoutMessage ? { message: timeoutMessage } : {}),
      });
      const getHibernationState = () => ({
        hibernated,
        questions: hibernatedQuestions,
        clean: hibernatedCleanly,
      });

      const terminateForTimeout = (reason: "idle" | "max_duration", message: string) => {
        timeoutReason = reason;
        timeoutMessage = message;
        appendLog(`\n[timeout] ${message}\n`);
        this.deps.elicitationBroker.clearRun(input.runId);
        try {
          session.cancel();
        } catch {
          // Ignore cancel errors during timeout teardown.
        }
        if (this.workerByRunId.has(input.runId)) {
          this.releaseWorkerForRun(input.runId, { healthy: false, reason: "timeout" });
        } else {
          killProcessGroup(spawnedChild);
        }
      };

      const spawnedChild = child;
      const watchdogIntervalMs = Math.min(10_000, Math.max(50, Math.floor(elicitationTtlMs / 3)));
      watchdog = setInterval(() => {
        if (ttlHandling || timeoutReason || handle.cancelled) return;
        const now = Date.now();
        if (now - input.startedAt > maxDurationMs) {
          terminateForTimeout("max_duration", "运行超过最大时长上限，已自动终止");
          return;
        }
        if (handle.waitingElicitationCount > 0) {
          const pendingItems = this.deps.elicitationBroker.listPendingForRun(input.runId);
          const oldest = pendingItems[0];
          if (!oldest || now - oldest.requestedAt < elicitationTtlMs) {
            lastActivityAt = now;
            return;
          }
          ttlHandling = true;
          const canHibernate = pendingItems.every((item) => isElicitationHibernatable(item));
          const flushPending = () => {
            this.deps.elicitationBroker.cancelRunPending(input.runId, "timeout");
          };
          if (canHibernate) {
            hibernated = true;
            hibernatedQuestions = pendingItems.flatMap((item) => item.fields);
            // Assume clean settlement while graceful interrupt is in flight; flipped to false
            // ONLY if graceful interrupt times out before hard-cancelling.
            hibernatedCleanly = Boolean(session.gracefulInterrupt);
            appendLog("\n[hibernate] 等待回复超过阈值，正在休眠会话并释放工作区锁\n");
            void (async () => {
              let clean = false;
              try {
                if (session.gracefulInterrupt) {
                  clean = await session.gracefulInterrupt(4000, flushPending, () => {
                    hibernatedCleanly = false;
                  });
                } else {
                  hibernatedCleanly = false;
                  flushPending();
                  session.cancel();
                }
              } catch {
                clean = false;
              }
              if (!clean) {
                hibernatedCleanly = false;
                if (this.workerByRunId.has(input.runId)) {
                  this.releaseWorkerForRun(input.runId, { healthy: false, reason: "hibernated_forced" });
                } else {
                  killProcessGroup(spawnedChild);
                }
              }
            })();
          } else {
            timeoutReason = "elicitation_ttl";
            timeoutMessage = "外部授权或敏感表单等待超时，已自动取消并释放工作区锁，请重新触发";
            appendLog(`\n[timeout] ${timeoutMessage}\n`);
            void (async () => {
              let clean = false;
              try {
                if (session.gracefulInterrupt) {
                  clean = await session.gracefulInterrupt(3000, flushPending);
                } else {
                  flushPending();
                  session.cancel();
                }
              } catch {
                clean = false;
              }
              if (!clean) {
                if (this.workerByRunId.has(input.runId)) {
                  this.releaseWorkerForRun(input.runId, { healthy: false, reason: "elicitation_timeout" });
                } else {
                  killProcessGroup(spawnedChild);
                }
              }
            })();
          }
          return;
        }
        if (now - lastActivityAt > idleTimeoutMs) {
          terminateForTimeout("idle", "运行长时间无输出，已自动终止");
          return;
        }
      }, watchdogIntervalMs);
      watchdog.unref();

      return {
        reviewCopy,
        handle,
        driver,
        initialRunRecord,
        dispatchSeq,
        workerMode,
        getProtocolSetupMs: () => protocolSetupMs,
        traceCollector,
        watchdog,
        isTimedOut,
        getTimeoutDetail,
        getHibernationState,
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
          if (initialRunRecord.childPid || initialRunRecord.childIdentity || input.consumeQueuedTurnId || input.deliveredChildren?.length) {
            const commit = () =>
              finalizeRunStartCommit(input.base, input.taskId, input.runId, {
                deliveredChildren: input.deliveredChildren,
                childPid: initialRunRecord.childPid,
                childIdentity: initialRunRecord.childIdentity,
                consumeQueuedTurnId: input.consumeQueuedTurnId,
              });
            try {
              await commit();
            } catch (firstErr) {
              if (input.deliveredChildren?.length) {
                try {
                  await commit();
                } catch (secondErr) {
                  // deliveryAttemptRunId was already persisted atomically before spawn, preventing
                  // duplicate delivery; post-run finalization or restart recovery will reconcile it.
                  console.warn("Unable to commit delegation delivery receipt", input.runId, firstErr, secondErr);
                }
              }
            }
          }
        },
      };
    } catch (err) {
      reviewCopy?.dispose();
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
        await upsertTaskRun(
          input.base,
          input.taskId,
          {
            ...initialRunRecord,
            status: "failed",
            endedAt: Date.now(),
            errorSummary: msg,
          },
          { rollbackDelivery: !child?.pid },
        ).catch(() => {});
      }
      throw err;
    }
  }
}
