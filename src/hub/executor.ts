import * as fs from "node:fs";
import * as path from "node:path";
import {
  ensureTaskWorktreeMounted,
  getTaskDiff,
  inspectTaskWorktree,
  listRecentCommitSubjects,
  makeRunId,
  readProjectMeta,
  readTaskState,
  recycleIdleCleanWorktrees,
  taskRunsDir,
} from "../core/engine.ts";
import { atomicWriteJson, canonicalRoot } from "../core/fs.ts";
import { resolveEffectiveOutputLanguage } from "../core/language.ts";
import type {
  AgentAction,
  DeliverySuggestResponse,
  DriverCapabilities,
  ElicitationResponsePayload,
  HarnessId,
  ModelTarget,
  PendingElicitationItem,
  RunTraceEvent,
} from "../core/types.ts";
import { detectExternalCodeChanges, type WorkspaceSignalSummary } from "./context_brief.ts";
import { DEFAULT_RUN_DRIVERS, RunDriverRegistry } from "./drivers/registry.ts";
import { ElicitationBroker } from "./elicitation_broker.ts";
import { DeliverySummarizer } from "./executor/delivery_summarizer.ts";
import { PostRunPipeline } from "./executor/post_run_pipeline.ts";
import { RunSupervisor } from "./executor/run_supervisor.ts";
import { SessionCoordinator } from "./executor/session_coordinator.ts";
import { TurnDispatcher } from "./executor/turn_queue.ts";
import {
  IDLE_WORKTREE_SWEEP_MS,
  type DispatchTurnInput,
  type DispatchTurnResult,
  type HubExecutorOptions,
  type LiveRunHandle,
  type PipelinePhaseName,
  type PipelinePhaseState,
  type StartRunOptions,
} from "./executor/types.ts";
import { HarnessCatalog } from "./harness_catalog.ts";
import { isHarnessDisabled } from "./model_visibility.ts";
import { resolveModelSpec, resolveQuotaPool } from "./pricing.ts";
import {
  buildDeliverySummaryPrompt,
  buildHealPrompt,
  buildReviewPrompt,
  buildTurnPrompt,
} from "./prompt.ts";
import { readHubConfig } from "./registry.ts";
import { resolveConversationTarget, resolveTargetVariant } from "./routing.ts";
import type { HarnessInfo } from "./types.ts";

export type {
  DispatchTurnInput,
  DispatchTurnResult,
  HubExecutorOptions,
  LiveRunHandle,
  PipelinePhaseName,
  PipelinePhaseState,
};

export class HubExecutor {
  private readonly listeners = new Set<(event: Record<string, unknown>) => void>();
  private readonly driverRegistry: RunDriverRegistry;
  private readonly getHubPreferences: NonNullable<HubExecutorOptions["getHubPreferences"]>;
  private readonly harnessCatalog: HarnessCatalog;
  private readonly elicitationBroker: ElicitationBroker;
  private readonly supervisor: RunSupervisor;
  private readonly sessions: SessionCoordinator;
  private readonly pipeline: PostRunPipeline;
  private readonly turns: TurnDispatcher;
  private readonly deliverySummarizer: DeliverySummarizer;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: HubExecutorOptions = {}) {
    this.driverRegistry = options.driverRegistry ?? new RunDriverRegistry(DEFAULT_RUN_DRIVERS);
    this.getHubPreferences =
      options.getHubPreferences ??
      (() => {
        const cfg = readHubConfig();
        return {
          outputLanguage: cfg.outputLanguage,
          modelVisibility: cfg.modelVisibility,
          observability: cfg.observability,
        };
      });
    this.harnessCatalog = new HarnessCatalog({
      initialHarnesses: options.initialHarnesses,
      harnessProbe: options.harnessProbe,
      isHarnessDisabled: (id) => isHarnessDisabled(this.getHubPreferences().modelVisibility, id),
      onChange: () => this.emit({ type: "hub.updated", reason: "harnesses" }),
    });
    if (options.onBroadcast) {
      this.listeners.add(options.onBroadcast);
    }

    this.elicitationBroker = new ElicitationBroker({
      onPendingCountChanged: (runId, nextCount) => {
        this.supervisor.setWaitingElicitationCount(runId, nextCount);
      },
      onRequested: (item, waitingCount) => {
        this.emit({ type: "elicitation.pending", item, waitingElicitationCount: waitingCount });
        let taskTitle = item.taskId;
        try {
          taskTitle = readTaskState(item.root, item.taskId).title || item.taskId;
        } catch {
          // Best-effort title lookup.
        }
        this.emit({
          type: "task.attention",
          kind: "elicitation",
          root: item.root,
          taskId: item.taskId,
          taskTitle,
          title: "Workbench · 需要你确认信息",
          body: item.message,
          at: Date.now(),
        });
      },
      onResolved: (payload) => {
        this.emit({ type: "elicitation.resolved", ...payload });
      },
    });

    this.supervisor = new RunSupervisor({
      driverRegistry: this.driverRegistry,
      elicitationBroker: this.elicitationBroker,
      emit: (ev) => this.emit(ev),
    });

    this.sessions = new SessionCoordinator();

    this.turns = new TurnDispatcher({
      supervisor: this.supervisor,
      emit: (ev) => this.emit(ev),
      startRun: (opts) => this.startRunInternal(opts),
    });

    this.deliverySummarizer = new DeliverySummarizer({
      supervisor: this.supervisor,
      getHarnessesSnapshot: () => this.getHarnessesSnapshot(),
      getModelVisibility: () => this.getHubPreferences().modelVisibility,
      startRun: (opts) => this.startRunInternal(opts),
      drainNextQueuedTurn: (root, taskId) => this.turns.drainNextQueuedTurn(root, taskId),
    });

    this.pipeline = new PostRunPipeline({
      supervisor: this.supervisor,
      sessions: this.sessions,
      elicitationBroker: this.elicitationBroker,
      emit: (ev) => this.emit(ev),
      startRun: (opts) => this.startRunInternal(opts),
      drainNextQueuedTurn: (root, taskId) => this.turns.drainNextQueuedTurn(root, taskId),
      resolveSummaryWaiter: (token, completion) => this.deliverySummarizer.resolveWaiter(token, completion),
    });
  }

  subscribe(listener: (event: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: Record<string, unknown>): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Keep other listeners healthy.
      }
    }
  }

  getPipelinePhase(root: string, taskId: string): PipelinePhaseState | null {
    return this.supervisor.getPipelinePhase(root, taskId);
  }

  startHarnessDiscovery(): void {
    this.harnessCatalog.start();
  }

  getHarnessesSnapshot(): HarnessInfo[] {
    return this.harnessCatalog.snapshot();
  }

  refreshHarnesses(): Promise<HarnessInfo[]> {
    return this.harnessCatalog.refresh();
  }

  triggerHarnessesCheck(): void {
    this.harnessCatalog.checkNow();
  }

  getInstalledHarnessIds(): Promise<Set<HarnessId>> {
    return this.harnessCatalog.installedIds();
  }

  startBackgroundSweep(getRoots: () => string[]): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      const roots = getRoots();
      for (const root of roots) {
        const activeIds = this.getActiveTaskIdsForRoot(root);
        void recycleIdleCleanWorktrees(root, { activeTaskIds: activeIds }).catch(() => {});
      }
    }, IDLE_WORKTREE_SWEEP_MS);
    this.sweepTimer.unref();
  }

  isTaskBusy(root: string, taskId: string): boolean {
    return this.supervisor.isTaskBusy(root, taskId);
  }

  getLiveRunCount(): number {
    return this.supervisor.getLiveRunCount();
  }

  getActiveTaskIdsForRoot(root: string): Set<string> {
    return this.supervisor.getActiveTaskIdsForRoot(root);
  }

  getRuntimeSignalsForRoot(root: string): Map<
    string,
    { isRunning: boolean; waitingElicitationCount: number }
  > {
    return this.supervisor.getRuntimeSignalsForRoot(root);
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
    return this.supervisor.listActiveRuns(root);
  }

  listPendingElicitations(root?: string): PendingElicitationItem[] {
    return this.elicitationBroker.listPending(root ? { root: canonicalRoot(root) } : undefined);
  }

  resolveElicitation(runId: string, elicitationId: string, payload: ElicitationResponsePayload) {
    return this.elicitationBroker.resolve({ runId, elicitationId, response: payload });
  }

  readRunLog(root: string, taskId: string, runId: string): string {
    return this.supervisor.readRunLog(root, taskId, runId);
  }

  readRunTrace(root: string, taskId: string, runId: string): { events: RunTraceEvent[]; hasTrace: boolean } {
    return this.supervisor.readRunTrace(root, taskId, runId);
  }

  async recoverOrphanedRuns(roots: string[]): Promise<void> {
    await this.supervisor.recoverOrphanedRuns(roots);
  }

  async cancelTaskRun(root: string, taskId: string, runId?: string): Promise<boolean> {
    return this.supervisor.cancelTaskRun(root, taskId, runId);
  }

  async shutdownAll(): Promise<void> {
    this.harnessCatalog.stop();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.supervisor.shutdownAll();
  }

  async dispatchTaskTurn(root: string, taskId: string, input: DispatchTurnInput): Promise<DispatchTurnResult> {
    return this.turns.dispatchTaskTurn(root, taskId, input);
  }

  async summarizeDelivery(
    root: string,
    taskId: string,
    opts: { target?: ModelTarget; force?: boolean; timeoutMs?: number } = {},
  ): Promise<DeliverySuggestResponse> {
    return this.deliverySummarizer.summarizeDelivery(root, taskId, opts);
  }

  private async startRunInternal(opts: StartRunOptions): Promise<string> {
    const base = canonicalRoot(opts.root);
    const harnesses = this.getHarnessesSnapshot();
    const projectMeta = readProjectMeta(base);
    const { codeRoot } = await ensureTaskWorktreeMounted(base, opts.taskId);
    opts.summarySignal?.throwIfAborted();
    const task = readTaskState(base, opts.taskId);

    const requestedTarget =
      opts.runnerOverride ?? resolveConversationTarget(harnesses, task.runs, this.getHubPreferences().modelVisibility);
    const target = resolveTargetVariant(requestedTarget, harnesses);
    const targetHarnessInfo = harnesses.find((h) => h.id === target.harness);
    const runId = makeRunId();
    this.deliverySummarizer.trackSummaryRun(opts.summarizeToken, runId);

    const dispatchSeq =
      opts.action === "summarize" ? 0 : await this.sessions.allocateDispatchSeq(base, opts.taskId);

    const runsDir = taskRunsDir(base, opts.taskId);
    fs.mkdirSync(runsDir, { recursive: true });
    const logPath = path.join(runsDir, `${runId}.log`);
    const tracePath = path.join(runsDir, `${runId}.events.jsonl`);
    const contextPath = path.join(runsDir, `${runId}.context.json`);

    const { bucketKey, existingCursor, canResume, handoffMode } = this.sessions.resolveSession({
      task,
      action: opts.action,
      target,
      harnesses,
      forceFreshHandoff: opts.forceFreshHandoff,
    });

    const hubPrefs = this.getHubPreferences();
    const outputLanguage = resolveEffectiveOutputLanguage({
      projectLanguage: projectMeta.outputLanguage,
      hubLanguage: hubPrefs.outputLanguage,
    });

    let prompt = "";
    let fallbackFreshPrompt: string | undefined;
    let codeTreeBefore: string | null = null;
    let headBefore: string | null = null;
    let workspaceBefore: WorkspaceSignalSummary | undefined;

    if (opts.action === "summarize") {
      const diffRes = await getTaskDiff(base, opts.taskId);
      codeTreeBefore = diffRes.observation.fingerprint;
      headBefore = diffRes.observation.head ?? null;
      const recentCommitSubjects = await listRecentCommitSubjects(
        codeRoot,
        diffRes.baseBranch ?? "HEAD",
        20,
      ).catch(() => []);
      prompt = buildDeliverySummaryPrompt({
        projectRoot: base,
        codeRoot,
        task,
        diffText: diffRes.observation.diff,
        changedFiles: diffRes.observation.files.map((f) => f.path),
        diffStats: diffRes.diffStats,
        baselineHead: diffRes.observation.baselineHead,
        codeTreeHash: codeTreeBefore,
        recentCommitSubjects,
        outputLanguage,
      });
    } else if (opts.action === "review") {
      const diffRes = await getTaskDiff(base, opts.taskId);
      codeTreeBefore = diffRes.observation.fingerprint;
      headBefore = diffRes.observation.head ?? null;
      prompt = buildReviewPrompt({
        projectRoot: base,
        codeRoot,
        task,
        diffText: diffRes.observation.diff,
        changedFiles: diffRes.observation.files.map((f) => f.path),
        baselineHead: diffRes.observation.baselineHead,
        codeTreeHash: codeTreeBefore,
        userFocus: opts.userText,
        outputLanguage,
      });
    } else if (opts.action === "heal" && task.latestChecks) {
      const insp = await inspectTaskWorktree(base, opts.taskId, { syncIndex: false });
      codeTreeBefore = insp.codeTreeHash;
      headBefore = insp.head;
      workspaceBefore = {
        branch: insp.branch,
        baseBranch: task.worktree.baseBranch,
        diffStats: insp.diffStats,
        changedFiles: insp.changedFiles,
        codeTreeHash: insp.codeTreeHash,
      };
      prompt = buildHealPrompt({
        projectRoot: base,
        codeRoot,
        task,
        checks: task.latestChecks,
        attempt: opts.healAttempt ?? 1,
        handoffMode,
        workspace: workspaceBefore,
        outputLanguage,
      });
      if (canResume) {
        fallbackFreshPrompt = buildHealPrompt({
          projectRoot: base,
          codeRoot,
          task,
          checks: task.latestChecks,
          attempt: opts.healAttempt ?? 1,
          handoffMode: "fresh_handoff",
          workspace: workspaceBefore,
          outputLanguage,
        });
      }
    } else {
      const insp = await inspectTaskWorktree(base, opts.taskId, { syncIndex: false });
      codeTreeBefore = insp.codeTreeHash;
      headBefore = insp.head;
      workspaceBefore = {
        branch: insp.branch,
        baseBranch: task.worktree.baseBranch,
        diffStats: insp.diffStats,
        changedFiles: insp.changedFiles,
        codeTreeHash: insp.codeTreeHash,
      };
      const externalCodeChanges = canResume
        ? await detectExternalCodeChanges(codeRoot, existingCursor, insp)
        : undefined;
      const effectiveMode = opts.action === "plan" ? "plan" : "auto";
      prompt = buildTurnPrompt({
        projectRoot: base,
        codeRoot,
        task,
        userText: opts.userText,
        mode: effectiveMode,
        handoffMode,
        lastSyncedMessageId: canResume ? existingCursor?.lastSyncedMessageId : undefined,
        cursor: canResume ? existingCursor : undefined,
        workspace: workspaceBefore,
        externalCodeChanges,
        mentions: opts.mentions,
        attachments: opts.attachments,
        skillName: opts.skillName,
        outputLanguage,
        excludeMessageId: opts.userMessageId,
      });
      if (canResume) {
        fallbackFreshPrompt = buildTurnPrompt({
          projectRoot: base,
          codeRoot,
          task,
          userText: opts.userText,
          mode: effectiveMode,
          handoffMode: "fresh_handoff",
          workspace: workspaceBefore,
          mentions: opts.mentions,
          attachments: opts.attachments,
          skillName: opts.skillName,
          outputLanguage,
          excludeMessageId: opts.userMessageId,
        });
      }
    }

    opts.summarySignal?.throwIfAborted();

    atomicWriteJson(contextPath, {
      schemaVersion: 1,
      runId,
      taskId: opts.taskId,
      action: opts.action,
      capturedAt: Date.now(),
      handoffMode,
      ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
      ...(canResume && existingCursor?.sessionId ? { resumedSessionId: existingCursor.sessionId } : {}),
      dispatchReason: opts.dispatchReason,
      selectedTarget: target,
      routeCandidates: [target],
      codeTreeHashBefore: codeTreeBefore,
      handoffTotalBytes: Buffer.byteLength(prompt, "utf8"),
      handoffBudgetBytes: 64 * 1024,
      handoffEstTokens: Math.ceil(Buffer.byteLength(prompt, "utf8") / 4),
      promptBytes: Buffer.byteLength(prompt, "utf8"),
      promptEstTokens: Math.ceil(Buffer.byteLength(prompt, "utf8") / 4),
      sections: [],
      truncatedSections: [],
      handoffMarkdown: "",
      promptText: prompt,
    });

    const quotaInfo = resolveQuotaPool(target.harness, target.model);
    const modelSpec = resolveModelSpec(target.harness, target.model, harnesses);
    const startedAt = Date.now();

    const launched = await this.supervisor.launchRun({
      base,
      taskId: opts.taskId,
      codeRoot,
      runId,
      action: opts.action,
      dispatchReason: opts.dispatchReason,
      target,
      targetHarnessInfo,
      harnesses,
      prompt,
      fallbackFreshPrompt,
      canResume,
      existingCursor,
      handoffMode,
      parentRunId: opts.parentRunId,
      disableRpcStdio: opts.disableRpcStdio,
      summarySignal: opts.summarySignal,
      consumeQueuedTurnId: opts.consumeQueuedTurnId,
      tracePath,
      startedAt,
      quotaPool: quotaInfo.quotaPool,
      billingMode: quotaInfo.billingMode,
      modelSpec,
    });

    this.pipeline.attach({
      base,
      opts,
      task,
      projectMeta,
      target,
      logPath,
      dispatchSeq,
      bucketKey,
      canResume,
      handoffMode,
      codeTreeBefore,
      headBefore,
      workspaceBefore,
      quotaPool: quotaInfo.quotaPool,
      billingMode: quotaInfo.billingMode,
      modelSpec,
      launched,
    });

    await launched.commitStartMetadata();
    return runId;
  }
}
