import { isBackendTargetVerified, parseGrant, pendingBrief } from "./executor/delegation.ts";
import { selectReview } from "../core/review_evidence.ts";
import { prepareReview } from "./executor/review_workspace.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { attachmentFileName, taskAttachmentsDir } from "../core/attachments.ts";
import {
  appendTaskMessage,
  deleteWorktreeSnapshotRef,
  ensureTaskWorktreeMounted,
  getTaskDiff,
  inspectTaskWorktree,
  isGeneralWorkspaceMeta,
  isTaskAutoTitleEligible,
  listRecentCommitSubjects,
  listUpstreamChangedFiles,
  makeRunId,
  readProjectMeta,
  readTaskState,
  recordNativeCompactionCursor,
  recycleIdleCleanWorktrees,
  resolveBaseBranchTipAsync,
  resolveTaskCodeRoot,
  resolveWorkspaceKind,
  reviewRefName,
  runTaskChecks,
  taskHandoffPath,
  taskRunsDir,
} from "../core/engine.ts";
import { validateElicitationResponseContent } from "../core/elicitation.ts";
import { conflict, forbidden, isolatedTree, remoteControls, type RemoteAction, type RemoteGrant } from "./remote_actions.ts";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteFile, atomicWriteJson, canonicalRoot, readBoundedText, readJsonStrict } from "../core/fs.ts";
import {
  captureGitSyncBaseline,
  type GitSyncBaseline,
} from "../core/git.ts";
import { resolveConfiguredOutputLanguage } from "../core/language.ts";
import { validateModelTarget } from "../core/validate.ts";
import {
  MAX_HANDOFF_BYTES,
  type AgentAction,
  type AttachmentMeta,
  type DeliverySuggestResponse,
  type DriverCapabilities,
  type ElicitationResponsePayload,
  type HandoffSectionMetric,
  type HarnessId,
  type ModelTarget,
  type PendingElicitationItem,
  type RunContextSnapshot,
  type RunHandoffMode,
  type RunTraceEvent,
  type TaskChecksSnapshot,
  type TaskInteractionMode,
  type AgentRunRecord,
} from "../core/types.ts";
import {
  buildLivingHandoffMarkdown,
  detectExternalCodeChanges,
  type ExternalCodeChangeReport,
  type UpstreamBaseDriftReport,
  type WorkspaceSignalSummary,
} from "./context_brief.ts";
import { isProtocolOnlyHarness } from "./drivers/acp_profiles.ts";
import { DEFAULT_RUN_DRIVERS, RunDriverRegistry } from "./drivers/registry.ts";
import type { DriverInputAttachment, NativeSlashPromptPayload } from "./drivers/types.ts";
import { ElicitationBroker } from "./elicitation_broker.ts";
import { snapshotTrustedRunImages } from "./media_ingest.ts";
import { DeliverySummarizer } from "./executor/delivery_summarizer.ts";
import { PostRunPipeline } from "./executor/post_run_pipeline.ts";
import { parseReviewRetry, resolveReviewRetry, unavailableReview } from "./executor/review_retry.ts";
import { RunSupervisor, type LaunchRunInput } from "./executor/run_supervisor.ts";
import { SessionCoordinator } from "./executor/session_coordinator.ts";
import { TurnDispatcher } from "./executor/turn_queue.ts";
import {
  IDLE_WORKTREE_SWEEP_MS,
  makeTaskKey,
  type ConsultTaskInput,
  type ConsultTaskResult,
  type DispatchTurnInput,
  type DispatchTurnResult,
  type HubExecutorOptions,
  type LiveRunHandle,
  type PipelinePhaseName,
  type PipelinePhaseState,
  type StartRunOptions,
} from "./executor/types.ts";
import { HarnessCatalog } from "./harness_catalog.ts";
import { matchNativeHarnessSlashCommand } from "./harness_slash_commands.ts";
import { isHarnessDisabled } from "./model_visibility.ts";
import { resolveEffectiveMcpServers } from "./mcp_config.ts";
import { estimateTokens, resolveModelSpec, resolveQuotaPool } from "./pricing.ts";
import {
  buildDeliverySummaryPromptWithMetrics,
  buildOraclePromptWithMetrics,
  buildTurnPromptWithMetrics,
  promptBudgetBytes,
} from "./prompt.ts";
import { readHubConfig } from "./registry.ts";
import { summarizeTelemetry } from "./telemetry.ts";
import { targetBlockReason, pickEligibleTarget, resolveConversationTarget, resolveRuntimeIdentity, resolveTargetVariant } from "./routing.ts";
import type { HarnessInfo } from "./types.ts";

export interface TaskContextPreview {
  taskId: string;
  mode: TaskInteractionMode;
  selectedTarget: ModelTarget;
  handoffMode: RunHandoffMode;
  handoffReason: string;
  resumedSessionId?: string;
  codeTreeHash: string | null;
  promptBytes: number;
  promptEstTokens: number;
  sections: HandoffSectionMetric[];
  truncatedSections: string[];
  promptText: string;
  handoffMarkdown: string;
  externalCodeChanges?: ExternalCodeChangeReport;
  providerSessions: Array<{
    bucketKey: string;
    harness: string;
    model: string;
    sessionId: string;
    healthy: boolean;
    lastSyncedAt: number;
    lastSyncedMode?: "auto" | "plan";
  }>;
}

export type {
  ConsultTaskInput,
  ConsultTaskResult,
  DispatchTurnInput,
  DispatchTurnResult,
  HubExecutorOptions,
  LiveRunHandle,
  PipelinePhaseName,
  PipelinePhaseState,
};

export class HubExecutor {
  private readonly delegationBackend: HubExecutorOptions["delegationBackend"];
  private readonly pendingReviewRetries = new Map<string, Promise<string>>();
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
    this.delegationBackend = options.delegationBackend;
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
          title: "Mangosteen · 需要你确认信息",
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
      onAvailableCommands: (harness, commands, runtimeIdentity) => {
        this.harnessCatalog.updateSlashCommands(harness, commands, runtimeIdentity);
      },
      onDiscoveredModels: (agentId, models) => {
        this.harnessCatalog.updateDiscoveredCustomAcpModels(agentId, models);
      },
      workerPoolOptions: options.workerPoolOptions,
      delegationTimeouts: options.delegationTimeouts,
    });

    this.sessions = new SessionCoordinator();

    this.turns = new TurnDispatcher({
      supervisor: this.supervisor,
      emit: (ev) => this.emit(ev),
      startRun: (opts) => this.startRunInternal(opts),
      consultTask: (root, taskId, input) => this.consultTask(root, taskId, input),
      tryNativeCompact: (base, taskId, opts) => this.tryNativeCompact(base, taskId, opts),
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
      fallbackDeterministicCompact: (base, taskId) => this.turns.runDeterministicCompaction(base, taskId),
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
        void recycleIdleCleanWorktrees(root, {
          activeTaskIds: activeIds,
          isTaskActive: (taskId) => this.supervisor.isTaskBusy(root, taskId, { ignoreExclusive: true }),
          withTaskLock: (taskId, fn) =>
            this.withExclusiveTaskLock(root, taskId, "任务正在运行，跳过空闲工作区回收", fn),
          onBeforeRecycleTask: (taskId) => this.evictTaskWorkers(root, taskId, "idle_recycle"),
        }).catch(() => {});
      }
    }, IDLE_WORKTREE_SWEEP_MS);
    this.sweepTimer.unref();
  }

  isTaskBusy(root: string, taskId: string, opts?: { ignoreExclusive?: boolean }): boolean {
    return this.supervisor.isTaskBusy(root, taskId, opts);
  }

  withExclusiveTaskLock<T>(
    root: string,
    taskId: string,
    busyMessage: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.supervisor.withExclusiveTaskLock(root, taskId, busyMessage, fn);
  }

  withTaskDrainLock<T>(
    root: string,
    taskId: string,
    opts: { skipPostRunWorktree?: boolean; waitForSettleMs?: number },
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.supervisor.withTaskDrainLock(root, taskId, opts, fn);
  }

  /**
   * Runs project checks manually (from Delivery Bar / Dialog / Checks Tab / API) under the
   * exclusive task lock with live `checks` pipeline phase broadcasting and cancellation support.
   */
  async runManualTaskChecks(
    root: string,
    taskId: string,
    opts: {
      checkIds?: string[];
      postSystemMessage?: boolean;
      forceFresh?: boolean;
    } = {},
  ): Promise<TaskChecksSnapshot> {
    const base = canonicalRoot(root);
    const taskKey = makeTaskKey(base, taskId);
    const phaseRunId = `chk-${Date.now().toString(36)}`;
    return this.supervisor.withExclusiveTaskLock(
      base,
      taskId,
      "当前任务正在运行，请等待当前运行结束后再执行检查",
      async () => {
        const controller = this.supervisor.beginPipelineCancellationScope(taskKey);
        this.supervisor.setPipelinePhase(base, taskId, phaseRunId, "checks");
        try {
          const snapshot = await runTaskChecks(base, taskId, {
            checkIds: opts.checkIds,
            postSystemMessage: opts.postSystemMessage === true,
            forceFresh: opts.forceFresh === true,
            signal: controller.signal,
            onCheckStart: (info) => this.supervisor.setPipelinePhase(base, taskId, phaseRunId, "checks", info.name),
          });
          try {
            const latestState = readTaskState(base, taskId);
            const insp = await inspectTaskWorktree(base, taskId, { syncIndex: false }).catch(() => null);
            atomicWriteFile(
              taskHandoffPath(base, taskId),
              buildLivingHandoffMarkdown({
                projectRoot: base,
                task: latestState,
                workspace: insp
                  ? {
                      branch: insp.branch,
                      baseBranch: latestState.worktree.baseBranch,
                      diffStats: insp.diffStats,
                      changedFiles: insp.changedFiles,
                      codeTreeHash: insp.codeTreeHash,
                      behindCommits: insp.behindCommits,
                      currentBaseBranchHead: insp.currentBaseBranchHead,
                    }
                  : undefined,
              }),
              { durable: false },
            );
          } catch {
            // Best-effort handoff refresh after manual checks.
          }
          return snapshot;
        } finally {
          this.supervisor.endPipelineCancellationScope(taskKey, controller);
          this.supervisor.clearPipelinePhase(base, taskId, phaseRunId);
        }
      },
    );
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
    consultationQuestion?: string;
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

  readRunContext(root: string, taskId: string, runId: string): RunContextSnapshot | null {
    const base = canonicalRoot(root);
    const contextPath = path.join(taskRunsDir(base, taskId), `${runId}.context.json`);
    if (!fs.existsSync(contextPath)) return null;
    try {
      return readJsonStrict<RunContextSnapshot>(contextPath, 2 * 1024 * 1024);
    } catch {
      return null;
    }
  }

  async previewNextTurnContext(
    root: string,
    taskId: string,
    opts: { target?: ModelTarget; mode?: TaskInteractionMode; userText?: string } = {},
  ): Promise<TaskContextPreview> {
    const base = canonicalRoot(root);
    const harnesses = this.getHarnessesSnapshot();
    const projectMeta = readProjectMeta(base);
    const workspaceKind = resolveWorkspaceKind(projectMeta);
    const isGeneral = isGeneralWorkspaceMeta(projectMeta);
    const task = readTaskState(base, taskId);
    const codeRoot = resolveTaskCodeRoot(base, task.worktree, taskId);
    const effectiveMode: TaskInteractionMode = opts.mode ?? task.mode;
    const requestedTarget =
      opts.target ?? resolveConversationTarget(harnesses, task.runs, this.getHubPreferences().modelVisibility);
    const target = resolveTargetVariant(requestedTarget, harnesses);

    const effectiveMcp = resolveEffectiveMcpServers(isGeneral ? undefined : base);
    const previewKeyInput = {
      root: base, taskId, codeRoot, workspaceKind, action: (effectiveMode === "plan" ? "plan" : "turn") as AgentAction,
      target, targetHarnessInfo: harnesses.find(h => h.id === target.harness),
      extraDirs: [taskAttachmentsDir(base, taskId)], mcpSignature: effectiveMcp.signature,
    };
    const { existingCursor, canResume, handoffMode, handoffReason } = this.sessions.resolveSession({
      reuseKey: this.supervisor.executionKey(previewKeyInput),
      warmSwitchFromReuseKey: this.supervisor.resolveWarmPlanSwitchReuseKey(previewKeyInput),
      task,
      action: effectiveMode === "plan" ? "plan" : "turn",
      target,
      harnesses,
    });

    const insp = isGeneral ? null : await inspectTaskWorktree(base, taskId, { syncIndex: false }).catch(() => null);
    const upstreamChangedFiles =
      !isGeneral && insp && insp.behindCommits > 0 && insp.baseHead && insp.currentBaseBranchHead
        ? await listUpstreamChangedFiles(base, insp.baseHead, insp.currentBaseBranchHead, 15).catch(() => [])
        : [];
    const upstreamDrift: UpstreamBaseDriftReport | undefined =
      !isGeneral && insp && insp.behindCommits > 0
        ? {
            baseBranch: task.worktree.baseBranch || "main",
            behindCommits: insp.behindCommits,
            changedFiles: upstreamChangedFiles,
            currentBaseBranchHead: insp.currentBaseBranchHead,
          }
        : undefined;
    const workspace: WorkspaceSignalSummary | undefined = insp
      ? {
          branch: insp.branch,
          baseBranch: task.worktree.baseBranch,
          diffStats: insp.diffStats,
          changedFiles: insp.changedFiles,
          codeTreeHash: insp.codeTreeHash,
          behindCommits: insp.behindCommits,
          currentBaseBranchHead: insp.currentBaseBranchHead,
          upstreamChangedFiles,
        }
      : undefined;
    const externalCodeChanges =
      !isGeneral && canResume && insp ? await detectExternalCodeChanges(codeRoot, existingCursor, insp) : undefined;

    const hubPrefs = this.getHubPreferences();
    const outputLanguage = resolveConfiguredOutputLanguage({
      projectLanguage: projectMeta.outputLanguage,
      hubLanguage: hubPrefs.outputLanguage,
    });

    const previewUserText = opts.userText ?? "（下一条用户消息占位预览）";
    const built = buildTurnPromptWithMetrics({
      budgetBytes: promptBudgetBytes(
        resolveModelSpec(target.harness, target.model, harnesses, hubPrefs.observability).contextWindow,
        previewUserText,
      ),
      projectRoot: base,
      codeRoot,
      task,
      userText: previewUserText,
      mode: effectiveMode,
      workspaceKind,
      handoffMode,
      lastSyncedMessageId: canResume ? existingCursor?.lastSyncedMessageId : undefined,
      cursor: canResume ? existingCursor : undefined,
      workspace,
      externalCodeChanges,
      upstreamDrift,
      outputLanguage,
      checks: projectMeta.checks,
      mcpServers: effectiveMcp.servers,
      mcpSignature: effectiveMcp.signature,
    });

    const handoffFile = taskHandoffPath(base, taskId);
    const handoffMarkdown = fs.existsSync(handoffFile)
      ? readBoundedText(handoffFile, MAX_HANDOFF_BYTES)
      : buildLivingHandoffMarkdown({ projectRoot: base, task, workspace });
    const promptBytes = Buffer.byteLength(built.prompt, "utf8");
    const promptEstTokens = estimateTokens(built.prompt);

    return {
      taskId,
      mode: effectiveMode,
      selectedTarget: target,
      handoffMode,
      handoffReason,
      ...(canResume && existingCursor?.sessionId ? { resumedSessionId: existingCursor.sessionId } : {}),
      codeTreeHash: insp?.codeTreeHash ?? null,
      promptBytes,
      promptEstTokens,
      sections: built.sections,
      truncatedSections: built.truncatedSections,
      promptText: built.prompt,
      handoffMarkdown,
      ...(externalCodeChanges ? { externalCodeChanges } : {}),
      providerSessions: Object.entries(task.providerSessions).map(([bucketKey, cursor]) => ({
        bucketKey,
        harness: cursor.harness,
        model: cursor.model,
        sessionId: cursor.sessionId,
        healthy: cursor.healthy,
        lastSyncedAt: cursor.lastSyncedAt,
        ...(cursor.lastSyncedMode ? { lastSyncedMode: cursor.lastSyncedMode } : {}),
      })),
    };
  }

  async recoverOrphanedRuns(roots: string[]): Promise<void> {
    await this.supervisor.recoverOrphanedRuns(roots);
  }

  async cancelTaskRun(
    root: string,
    taskId: string,
    runId?: string,
    opts?: { skipPostRunWorktree?: boolean; waitForSettleMs?: number; exact?: boolean; includeDelegations?: boolean },
  ): Promise<boolean> {
    return this.supervisor.cancelTaskRun(root, taskId, runId, opts);
  }

  async waitForTaskSettled(root: string, taskId: string, timeoutMs = 5_000): Promise<boolean> {
    return this.supervisor.waitForTaskSettled(root, taskId, timeoutMs);
  }

  evictTaskWorkers(root: string, taskId: string, reason?: string): number {
    return this.supervisor.evictTaskWorkers(root, taskId, reason);
  }

  evictProjectWorkers(root: string, reason?: string): number {
    return this.supervisor.evictProjectWorkers(root, reason);
  }

  evictRuntimeWorkers(runtimeIdentity: string, reason?: string): number {
    return this.supervisor.evictRuntimeWorkers(runtimeIdentity, reason);
  }

  evictAllWorkers(reason?: string): number {
    return this.supervisor.evictAllWorkers(reason);
  }

  getWorkerPoolStats() {
    return this.supervisor.getWorkerPoolStats();
  }

  async shutdownAll(): Promise<void> {
    this.harnessCatalog.stop();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.supervisor.shutdownAll();
    await this.supervisor.waitForWorkerShutdown(1500);
  }

  // Remote commands never enter the desktop slash-command, steer or queue paths.
  async executeRemoteAction(root: string, taskId: string, action: RemoteAction, authorize: () => RemoteGrant, runId: string) {
    const grant = authorize();
    const state = readTaskState(root, taskId);
    if (state.id !== taskId || state.status !== "open") return conflict();
    const controls = remoteControls(this, root, state, grant);
    if (action.kind !== "turn") {
      if (action.runId !== controls.runId) return conflict();
      if (action.kind === "stop") {
        if (!controls.stop) return forbidden();
        if (!await this.cancelTaskRun(root, taskId, action.runId, { exact: true })) return conflict();
      } else {
        if (!grant.answer) return forbidden();
        const question = controls.questions.find(q => q.id === action.elicitationId);
        if (!question) return conflict();
        const item = this.listPendingElicitations(root).find(q => q.elicitationId === question.id && q.runId === action.runId);
        if (!item || Object.keys(action.content).some(k => !question.fields.some(f => f.key === k)) ||
            !validateElicitationResponseContent(item.fields, action.content).ok) return conflict();
        this.elicitationBroker.resolve({ root, runId: action.runId, elicitationId: question.id,
          response: { action: "accept", content: action.content } });
      }
      this.emit({ type: "task.updated", root, taskId });
      return action.runId;
    }
    const turn = grant.turn;
    if (!turn || !action.text.trim() || action.text.trimStart().startsWith("/") ||
        action.text.length > 1000 || Buffer.byteLength(action.text) > 3000) return forbidden();
    if (!controls.canSend || state.revision !== action.revision) return conflict();
    const tree = isolatedTree(root, state);
    if (!tree) return forbidden();
    return this.withExclusiveTaskLock(root, taskId, "任务忙", async () => {
      const check = () => {
        const current = authorize().turn;
        if (!current || current.model !== turn.model || current.uid !== process.getuid?.()) forbidden();
        const latest = readTaskState(root, taskId);
        if (latest.status !== "open" || isolatedTree(root, latest) !== tree ||
            [...this.getActiveTaskIdsForRoot(root)].some(id => id !== taskId)) conflict();
      };
      const { message } = await appendTaskMessage(root, taskId, {
        role: "user", mode: "plan", text: action.text, autoTitle: false,
      }, { revision: action.revision, check });
      this.emit({ type: "task.updated", root, taskId });
      check();
      return this.startRunInternal({
        root, taskId, action: "plan", mode: "plan", userText: action.text, dispatchReason: "user",
        userMessageId: message.id, runnerOverride: { harness: "codex", model: turn.model },
        forceFreshHandoff: true, remotePlan: { runId, tree, check },
      });
    });
  }

  // Recommendations belong to the executing node. The browser never combines catalogs.
  recoveryTarget(failed: AgentRunRecord, runs: AgentRunRecord[]): ModelTarget | null {
    if (failed.rewound || (failed.action === "review" && !failed.reviewInput?.snapshot)) return null;
    return this.eligibleTarget(this.getHarnessesSnapshot(), failed.action, failed, runs);
  }

  private eligibleTarget(harnesses: HarnessInfo[], action: AgentAction, failed?: AgentRunRecord, runs?: AgentRunRecord[]) {
    const { modelVisibility, observability } = this.getHubPreferences();
    const allowedTargets = harnesses.flatMap(h => h.models.flatMap(model => {
      const target = { harness: h.id, model: model.id };
      const caps = this.driverRegistry.capabilitiesFor({ target, action, targetHarnessInfo: h });
      return caps && (!failed?.reviewInput?.nativeReadOnly || caps.osSandbox === "native") ? [target] : [];
    }));
    return pickEligibleTarget({
      current: failed && { harness: failed.harness as HarnessId, model: failed.model },
      reviewLead: failed?.action === "review" ? resolveConversationTarget(harnesses, runs, modelVisibility) : undefined,
      harnesses, modelVisibility, allowedTargets, billingOverrides: observability?.billingOverrides,
      ...summarizeTelemetry(),
    });
  }

  nativeReviewTargets(): ModelTarget[] {
    const targets: ModelTarget[] = [];
    for (const h of this.getHarnessesSnapshot()) {
      if (!h.installed) continue;
      for (const model of h.models) {
        const target = { harness: h.id, model: model.id };
        const caps = this.driverRegistry.capabilitiesFor({ target, action: "review", targetHarnessInfo: h });
        if (caps?.osSandbox === "native") targets.push(target);
      }
    }
    return targets;
  }

  async retryReview(root: string, taskId: string, body: unknown): Promise<string> {
    const base = canonicalRoot(root);
    const request = parseReviewRetry(body);
    const { idempotencyKey, requestHash } = request.receipt;
    const key = JSON.stringify([base, taskId, idempotencyKey, requestHash]);
    const pending = this.pendingReviewRetries.get(key);
    if (pending) return pending;

    const state = readTaskState(base, taskId);
    if (state.id !== taskId) return unavailableReview();
    const resolved = resolveReviewRetry(base, state, request);
    if ("runId" in resolved) return resolved.runId;
    const start = this.withExclusiveTaskLock(base, taskId, "任务正在运行，请稍后重试", () =>
      this.startRunInternal(resolved.options));
    this.pendingReviewRetries.set(key, start);
    try {
      return await start;
    } finally {
      this.pendingReviewRetries.delete(key);
    }
  }

  private delegationTarget(lead: ModelTarget) {
    const backend = this.delegationBackend;
    if (!backend?.verifiedTargets.length) return null;
    const allowedTargets = backend.verifiedTargets.filter(t => isBackendTargetVerified(backend, t));
    if (!allowedTargets.length) return null;
    const prefs = this.getHubPreferences();
    return pickEligibleTarget({
      current: lead, harnesses: this.getHarnessesSnapshot(), allowedTargets,
      modelVisibility: prefs.modelVisibility, billingOverrides: prefs.observability?.billingOverrides,
      ...summarizeTelemetry(),
    });
  }

  /**
   * Selects a heterogeneous read-only oracle target different from the task's current lead model
   * (preferring a different harness first, then a different model on the same harness, then any eligible model).
   */
  resolveDefaultOracleTarget(
    harnesses: HarnessInfo[],
    taskRuns: AgentRunRecord[],
  ): ModelTarget | null {
    const { modelVisibility, observability } = this.getHubPreferences();
    const lead = resolveConversationTarget(harnesses, taskRuns, modelVisibility);
    const allowedTargets = harnesses.flatMap((h) =>
      h.models.flatMap((model) => {
        const target = { harness: h.id, model: model.id };
        const caps = this.driverRegistry.capabilitiesFor({ target, action: "ask", targetHarnessInfo: h });
        return caps ? [target] : [];
      }),
    );
    const telemetry = summarizeTelemetry();
    const differentHarness = allowedTargets.filter((t) => t.harness !== lead.harness);
    const pickedDiffHarness = differentHarness.length > 0
      ? pickEligibleTarget({
          current: lead,
          reviewLead: lead,
          harnesses,
          modelVisibility,
          allowedTargets: differentHarness,
          billingOverrides: observability?.billingOverrides,
          ...telemetry,
        })
      : null;
    if (pickedDiffHarness) return pickedDiffHarness;

    const pickedDiffModel = pickEligibleTarget({
      current: lead,
      reviewLead: lead,
      harnesses,
      modelVisibility,
      allowedTargets,
      billingOverrides: observability?.billingOverrides,
      ...telemetry,
    });
    if (pickedDiffModel) return pickedDiffModel;

    // Fallback: allow the lead model itself if it is the only installed visible non-blocked model.
    if (allowedTargets.length > 0) {
      return pickEligibleTarget({
        harnesses,
        modelVisibility,
        allowedTargets,
        billingOverrides: observability?.billingOverrides,
        ...telemetry,
      });
    }
    return null;
  }

  /**
   * Launches an independent read-only cross-model Oracle consultation (`/ask`) directly against
   * the task's live Worktree without mutating lead `providerSessions`, Composer default model,
   * or lead `activeRun` semantics.
   */
  async consultTask(root: string, taskId: string, input: ConsultTaskInput): Promise<ConsultTaskResult> {
    const base = canonicalRoot(root);
    const question = input.question.trim();
    if (!question) {
      throw new MangosteenError("invalid_input", "会诊问题不能为空");
    }
    if (Buffer.byteLength(question, "utf8") > 32 * 1024) {
      throw new MangosteenError("invalid_input", "会诊问题过长，请控制在 32KB 以内");
    }
    const state = readTaskState(base, taskId);
    if (state.status === "closed") {
      throw new MangosteenError("invalid_transition", "任务已关闭，请先重新打开后再发起会诊");
    }
    if (this.supervisor.isExclusiveOpActive(base, taskId) || this.supervisor.isDraining(base, taskId)) {
      throw new MangosteenError("conflict", "任务正在执行清理、回退或恢复操作，请稍后再发起会诊");
    }
    if (this.supervisor.hasActiveOracle(base, taskId)) {
      throw new MangosteenError("already_running", "当前任务已有进行中的会诊，请等待完成或先停止");
    }
    const harnesses = this.getHarnessesSnapshot();
    const explicitTarget = input.target ? validateModelTarget(input.target, "target") : undefined;
    const chosen = explicitTarget ?? this.resolveDefaultOracleTarget(harnesses, state.runs);
    if (!chosen) {
      throw new MangosteenError("forbidden", "当前节点没有可用于会诊的模型，请检查模型配置或明确选择会诊模型");
    }
    const target = resolveTargetVariant(chosen, harnesses);
    const runId = await this.startRunInternal({
      root: base,
      taskId,
      action: "ask",
      dispatchReason: "slash_ask",
      userText: question,
      consultationQuestion: question,
      runnerOverride: target,
      mentions: input.mentions,
      attachments: input.attachments,
      forceFreshHandoff: true,
    });
    return { runId, target };
  }

  async dispatchTaskTurn(root: string, taskId: string, input: DispatchTurnInput): Promise<DispatchTurnResult> {
    if (input.delegation !== undefined) {
      const delegation = parseGrant(input.delegation);
      if (input.runnerOverride) validateModelTarget(input.runnerOverride, "runnerOverride");
      if (!this.delegationBackend?.verifiedTargets.length) {
        throw new MangosteenError("forbidden", "本节点未验证只读委派后端，请手动审查");
      }
      if (this.supervisor.delegations.forTask(makeTaskKey(root, taskId))) {
        throw new MangosteenError("conflict", "任务已有运行中的委派，请继续普通对话");
      }
      const state = readTaskState(root, taskId);
      const catalog = this.getHarnessesSnapshot();
      const rawLead = input.runnerOverride ?? (state.runs.some(r => !r.rewound && (r.action === "turn" || r.action === "plan"))
        ? resolveConversationTarget(catalog, state.runs, this.getHubPreferences().modelVisibility)
        : this.eligibleTarget(catalog, "turn"));
      const lead = rawLead ? resolveTargetVariant(rawLead, catalog) : null;
      if (!lead || targetBlockReason(lead, catalog, this.getHubPreferences().modelVisibility, true) ||
          !this.delegationTarget(lead) ||
          !this.driverRegistry.capabilitiesFor({ target: lead, action: "turn",
            targetHarnessInfo: catalog.find(h => h.id === lead.harness) })?.controlledDelegation) {
        throw new MangosteenError("forbidden", "主程缺少受控委派通道或没有合格的只读模型，请手动审查");
      }
      return this.turns.dispatchTaskTurn(root, taskId, { ...input, delegation });
    }
    return this.turns.dispatchTaskTurn(root, taskId, input);
  }

  /**
   * Layered native compaction (Calibration 4):
   * - Tier 1 (Codex): in-place `thread/compact/start` on the idle warm worker; preserves the
   *   active cursor & warm worker without wiping `compactedUpToMessageId`.
   * - Tier 2 (ACP/AGY): no-arg native `/compact` via `session/prompt` when advertised.
   * - Any `<focus>` argument, missing healthy session, or unsupported runtime falls back cleanly
   *   to Tier 3 deterministic compaction in `TurnDispatcher`.
   */
  private async tryNativeCompact(
    base: string,
    taskId: string,
    opts: {
      rawText: string;
      rest: string;
      userMessageId: string;
      runnerOverride?: ModelTarget;
      consumeQueuedTurnId?: string;
    },
  ): Promise<{ handled: boolean; kind?: "compacted" | "dispatched"; runId?: string }> {
    // Only no-arg `/compact` may invoke protocol-native compaction: Codex has no focus parameter
    // and AGY `/compact <msg>` immediately runs `<msg>` as a new user prompt.
    if (opts.rest.trim()) {
      return { handled: false };
    }
    const harnesses = this.getHarnessesSnapshot();
    const task = readTaskState(base, taskId);
    if (opts.runnerOverride) {
      validateModelTarget(opts.runnerOverride, "runnerOverride");
    }
    const requestedTarget =
      opts.runnerOverride ?? resolveConversationTarget(harnesses, task.runs, this.getHubPreferences().modelVisibility);
    const target = resolveTargetVariant(requestedTarget, harnesses);
    if (targetBlockReason(target, harnesses, this.getHubPreferences().modelVisibility, true)) return { handled: false };
    const meta = readProjectMeta(base);
    const codeRoot = resolveTaskCodeRoot(base, task.worktree, taskId);
    const mcp = resolveEffectiveMcpServers(isGeneralWorkspaceMeta(meta) ? undefined : base);
    const reuseKey = this.supervisor.executionKey({
      root: base, taskId, codeRoot, workspaceKind: resolveWorkspaceKind(meta), action: "turn",
      target, targetHarnessInfo: harnesses.find(h => h.id === target.harness),
      extraDirs: [taskAttachmentsDir(base, taskId)], mcpSignature: mcp.signature,
    });
    const { bucketKey, existingCursor, canResume } = this.sessions.resolveSession({
      reuseKey,
      task,
      action: "turn",
      target,
      harnesses,
    });
    if (!reuseKey || !canResume || !existingCursor?.sessionId || existingCursor.lastSyncedMode !== "auto") {
      return { handled: false };
    }

    if (target.harness === "codex") {
      const res = await this.supervisor.compactCodexThread({
        root: base,
        taskId,
        threadId: existingCursor.sessionId,
        cwd: codeRoot,
        reuseKey,
      });
      if (!res.ok) {
        return { handled: false };
      }
      const { state: postState } = await appendTaskMessage(base, taskId, {
        role: "system",
        text: "已完成 Codex 原生上下文压缩（保留当前原生会话与热进程）。",
      });
      // Preserve `existingCursor.lastSyncedMessageId` instead of advancing past intervening
      // independent `/review` or other-model messages that Codex has not yet received.
      await recordNativeCompactionCursor(base, taskId, bucketKey, {
        ...existingCursor,
        lastSyncedAt: Date.now(),
      });
      try {
        const insp = await inspectTaskWorktree(base, taskId, { syncIndex: false }).catch(() => null);
        atomicWriteFile(
          taskHandoffPath(base, taskId),
          buildLivingHandoffMarkdown({
            projectRoot: base,
            task: postState,
            workspace: insp
              ? {
                  branch: insp.branch,
                  baseBranch: postState.worktree.baseBranch,
                  diffStats: insp.diffStats,
                  changedFiles: insp.changedFiles,
                  codeTreeHash: insp.codeTreeHash,
                }
              : undefined,
          }),
          { durable: false },
        );
      } catch {
        // Best-effort handoff mirror refresh.
      }
      return { handled: true, kind: "compacted" };
    }

    if (isProtocolOnlyHarness(target.harness)) {
      const runtimeIdentity = resolveRuntimeIdentity(target);
      if (!this.harnessCatalog.supportsNativeCompact(runtimeIdentity, target.harness)) {
        return { handled: false };
      }
      const runId = await this.startRunInternal({
        root: base,
        taskId,
        action: "turn",
        dispatchReason: "user",
        userText: "/compact",
        mode: "auto",
        runnerOverride: target,
        userMessageId: opts.userMessageId,
        forceNativeCompact: true,
        consumeQueuedTurnId: opts.consumeQueuedTurnId,
      });
      return { handled: true, kind: "dispatched", runId };
    }

    return { handled: false };
  }

  /** Explicitly resumes draining persisted queuedTurns for an idle task (e.g. after Hub restart). */
  async resumeQueuedTurns(root: string, taskId: string): Promise<void> {
    await this.turns.drainNextQueuedTurn(root, taskId);
  }

  async summarizeDelivery(
    root: string,
    taskId: string,
    opts: { target?: ModelTarget; force?: boolean; timeoutMs?: number } = {},
  ): Promise<DeliverySuggestResponse> {
    return this.deliverySummarizer.summarizeDelivery(root, taskId, opts);
  }

  private async startRunInternal(opts: StartRunOptions): Promise<string> {
    const cleanup = {
      base: "",
      runId: "",
      capturedReviewRef: null as string | null,
      reviewManifestPath: null as string | null,
      pendingReviewCapture: null as Promise<unknown> | null,
      contextPath: null as string | null,
    };
    try {
      return await this.startRunInternalCore(opts, cleanup);
    } catch (error) {
      if (cleanup.pendingReviewCapture) {
        await cleanup.pendingReviewCapture.catch(() => {});
      }
      if (
        cleanup.base &&
        cleanup.runId &&
        (cleanup.capturedReviewRef || cleanup.reviewManifestPath || cleanup.contextPath)
      ) {
        let persisted = false;
        try {
          persisted = readTaskState(cleanup.base, opts.taskId).runs.some((run) => run.id === cleanup.runId);
        } catch {
          persisted = false;
        }
        if (!persisted) {
          if (cleanup.capturedReviewRef) {
            deleteWorktreeSnapshotRef(cleanup.base, cleanup.capturedReviewRef);
          }
          if (cleanup.reviewManifestPath) {
            fs.rmSync(cleanup.reviewManifestPath, { force: true });
          }
          if (cleanup.contextPath) {
            fs.rmSync(cleanup.contextPath, { force: true });
          }
        }
      }
      throw error;
    }
  }

  private async startRunInternalCore(
    opts: StartRunOptions,
    cleanup: {
      base: string;
      runId: string;
      capturedReviewRef: string | null;
      reviewManifestPath: string | null;
      pendingReviewCapture: Promise<unknown> | null;
      contextPath: string | null;
    },
  ): Promise<string> {
    const base = canonicalRoot(opts.root);
    cleanup.base = base;
    const harnesses = this.getHarnessesSnapshot();
    const projectMeta = readProjectMeta(base);
    const workspaceKind = resolveWorkspaceKind(projectMeta);
    const isGeneral = isGeneralWorkspaceMeta(projectMeta);
    if (isGeneral && (opts.action === "review" || opts.action === "summarize")) {
      throw new MangosteenError("invalid_input", "通用会话未绑定代码仓库，不支持代码审查或交付总结");
    }
    const prior = readTaskState(base, opts.taskId);
    if (opts.action === "review" && (opts.dispatchReason !== "slash_review" ||
        !prior.messages.some(m => m.id === opts.userMessageId && m.role === "user" && m.slashCommand === "review"))) {
      throw new MangosteenError("forbidden", "尚无通过隔离验证的自动审查后端");
    }
    if (opts.runnerOverride) validateModelTarget(opts.runnerOverride, "runnerOverride");
    const initial = !opts.runnerOverride && !prior.runs.some(r => !r.rewound && (r.action === "turn" || r.action === "plan"));
    const requested = opts.runnerOverride ?? (initial
      ? this.eligibleTarget(harnesses, opts.action)
      : resolveConversationTarget(harnesses, prior.runs, this.getHubPreferences().modelVisibility));
    if (!requested) throw new MangosteenError("forbidden", "当前节点没有可用的订阅或免费模型，请检查模型连接、冷却状态或明确选择计费模型");
    const target = resolveTargetVariant(requested, harnesses);
    const targetHarnessInfo = harnesses.find(h => h.id === target.harness);
    const checkTarget = () => {
      const catalog = this.getHarnessesSnapshot();
      const prefs = this.getHubPreferences();
      const blocked = targetBlockReason(
        target,
        catalog,
        prefs.modelVisibility,
        !!(initial || opts.retry || opts.remotePlan || opts.action === "review" || opts.action === "ask" || targetHarnessInfo),
      );
      if (blocked) throw new MangosteenError("forbidden", blocked);
      const info = catalog.find(h => h.id === target.harness);
      const caps = this.driverRegistry.capabilitiesFor({ target, action: opts.action, targetHarnessInfo: info });
      if (!caps || (opts.retry?.input.nativeReadOnly && caps.osSandbox !== "native")) {
        throw new MangosteenError("forbidden", "目标模型不支持当前操作所需的隔离权限");
      }
      if (opts.remotePlan) {
        if (isGeneral || opts.action !== "plan" || target.harness !== "codex" ||
            target.model !== opts.runnerOverride?.model || caps.osSandbox !== "native") return forbidden();
        opts.remotePlan.check();
      }
      if (initial) {
        const billing = resolveQuotaPool(target.harness, target.model, {
          billingOverrides: prefs.observability?.billingOverrides,
          isFreeHint: info?.models.find(m => m.id === target.model)?.isFree,
          detectedBillingMode: info?.billingMode,
        });
        if (billing.billingMode === "api") throw new MangosteenError("forbidden", "费用未确认，请明确选择要使用的模型");
        const now = Date.now();
        const telemetry = summarizeTelemetry(now);
        const modelCooling = telemetry.activeCooldowns.some(
          (c) => c.harness === target.harness && c.model === target.model && c.until > now,
        );
        const poolCooling = (telemetry.poolCooldowns[billing.quotaPool] ?? 0) > now;
        if (modelCooling || poolCooling) {
          throw new MangosteenError("forbidden", "目标模型正在限流或额度冷却中，请稍后重试或切换其他模型");
        }
      }
    };
    checkTarget();
    // Retries require the existing checkout. Never remount it or run project setup on a retry.
    const mounted = opts.remotePlan || opts.retry ? null : await ensureTaskWorktreeMounted(base, opts.taskId, {
      skipSetup: opts.action === "review" || opts.action === "ask" || opts.action === "summarize",
      activeTaskIds: this.getActiveTaskIdsForRoot(base),
    });
    opts.summarySignal?.throwIfAborted();
    const persisted = readTaskState(base, opts.taskId);
    // Scoped results and read-only oracle consultations stay out of replayed lead history until explicitly adopted.
    const task = { ...persisted, messages: persisted.messages.filter(m => !m.delegation && !m.consultation) };
    const codeRoot = opts.remotePlan?.tree ?? mounted?.codeRoot ?? resolveTaskCodeRoot(base, task.worktree, opts.taskId);
    if (opts.retry) {
      let canonicalWorktree: string | null = null;
      if (task.worktree.enabled && task.worktree.path && fs.existsSync(task.worktree.path)) {
        try {
          canonicalWorktree = canonicalRoot(task.worktree.path);
        } catch {
          canonicalWorktree = null;
        }
      }
      if (
        task.revision !== opts.retry.revision ||
        !canonicalWorktree ||
        codeRoot === base ||
        codeRoot !== canonicalWorktree
      ) {
        return unavailableReview();
      }
    }
    const runId = opts.remotePlan?.runId ?? makeRunId();
    cleanup.runId = runId;
    this.deliverySummarizer.trackSummaryRun(opts.summarizeToken, runId);

    const runsDir = taskRunsDir(base, opts.taskId);
    fs.mkdirSync(runsDir, { recursive: true });
    const logPath = path.join(runsDir, `${runId}.log`);
    const tracePath = path.join(runsDir, `${runId}.events.jsonl`);
    const contextPath = path.join(runsDir, `${runId}.context.json`);

    const hubPrefs = this.getHubPreferences();
    const outputLanguage = resolveConfiguredOutputLanguage({
      projectLanguage: projectMeta.outputLanguage,
      hubLanguage: hubPrefs.outputLanguage,
    });
    const modelSpec = resolveModelSpec(target.harness, target.model, harnesses, hubPrefs.observability);
    const budgetBytes = promptBudgetBytes(modelSpec.contextWindow, opts.userText);
    const isConversationalAction = opts.action === "turn" || opts.action === "plan" || opts.action === "heal";
    const attDir = taskAttachmentsDir(base, opts.taskId);
    try {
      fs.mkdirSync(attDir, { recursive: true });
    } catch {
      // Best-effort ensure so `--add-dir` remains stable across turns.
    }
    const extraDirs =
      opts.action !== "review" &&
      !opts.remotePlan &&
      (opts.action !== "ask" || (opts.attachments && opts.attachments.length > 0)) &&
      fs.existsSync(attDir)
        ? [attDir]
        : [];
    const currentTools = () => isConversationalAction && !opts.remotePlan
      ? resolveEffectiveMcpServers(isGeneral ? undefined : base)
      : { servers: [], skipped: [], signature: "" };
    const effectiveMcp = currentTools();
    const boundaryInput = (signature: string, info = targetHarnessInfo) => ({
      root: base, taskId: opts.taskId, codeRoot, workspaceKind, action: opts.action, target,
      targetHarnessInfo: info, extraDirs, mcpSignature: signature,
    });
    const boundary = (signature: string, info = targetHarnessInfo) =>
      opts.remotePlan || opts.delegation || opts.action === "review" || opts.action === "ask"
        ? undefined
        : this.supervisor.executionKey(boundaryInput(signature, info));
    const reuseKey = boundary(effectiveMcp.signature);
    const warmSwitchFromReuseKey = opts.remotePlan || opts.delegation || opts.action === "review" || opts.action === "ask"
      ? undefined
      : this.supervisor.resolveWarmPlanSwitchReuseKey(boundaryInput(effectiveMcp.signature));
    const { bucketKey, matchedBucketKey, existingCursor, canResume, warmSwitchResume, handoffMode, handoffReason } =
      this.sessions.resolveSession({
        task,
        action: opts.action,
        target,
        harnesses,
        reuseKey,
        warmSwitchFromReuseKey,
        forceFreshHandoff: opts.forceFreshHandoff,
      });

    if (opts.forceNativeCompact && !canResume) {
      throw new MangosteenError("conflict", "压缩前会话环境已变化，请重试 /compact");
    }

    let prompt = "";
    let developerInstructions: string | undefined;
    let promptWithoutRolePrefix: string | undefined;
    let promptSections: HandoffSectionMetric[] = [];
    let truncatedSections: string[] = [];
    let fallbackFreshPrompt: string | (() => string) | undefined;
    let nativeSlashPrompt: NativeSlashPromptPayload | undefined;
    let fallbackNativeSlashPrompt: (() => NativeSlashPromptPayload) | undefined;
    let review: LaunchRunInput["review"];
    let requestDelegation: LaunchRunInput["requestDelegation"];
    let brief: ReturnType<typeof pendingBrief> | undefined;
    let codeTreeBefore: string | null = null;
    let headBefore: string | null = null;
    let baseBranchHeadBefore: string | null = null;
    let gitSyncBefore: GitSyncBaseline | null = null;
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
      const builtDelivery = buildDeliverySummaryPromptWithMetrics({
        projectRoot: base,
        codeRoot,
        task: { ...task, latestReview: selectReview(task, codeTreeBefore, diffRes.currentBaseBranchHead, diffRes.baseHead) },
        diffText: diffRes.observation.diff,
        changedFiles: diffRes.observation.files.map((f) => f.path),
        changedFileDetails: diffRes.observation.files,
        diffStats: diffRes.diffStats,
        baselineHead: diffRes.observation.baselineHead,
        codeTreeHash: codeTreeBefore,
        recentCommitSubjects,
        outputLanguage,
      });
      prompt = builtDelivery.prompt;
      promptSections = builtDelivery.sections;
      truncatedSections = builtDelivery.truncatedSections;
    } else if (opts.action === "ask") {
      const insp = isGeneral ? null : await inspectTaskWorktree(base, opts.taskId, { syncIndex: false }).catch(() => null);
      codeTreeBefore = insp?.codeTreeHash ?? null;
      headBefore = insp?.head ?? null;
      baseBranchHeadBefore = insp?.currentBaseBranchHead ?? null;
      workspaceBefore = insp
        ? {
            branch: insp.branch,
            baseBranch: task.worktree.baseBranch,
            diffStats: insp.diffStats,
            changedFiles: insp.changedFiles,
            codeTreeHash: insp.codeTreeHash,
            behindCommits: insp.behindCommits,
            currentBaseBranchHead: insp.currentBaseBranchHead,
          }
        : undefined;
      const builtOracle = buildOraclePromptWithMetrics({
        budgetBytes,
        projectRoot: base,
        codeRoot,
        task,
        question: opts.consultationQuestion || opts.userText,
        workspaceKind,
        workspace: workspaceBefore,
        changedFiles: insp?.changedFiles,
        diffStats: insp?.diffStats,
        baselineHead: insp?.baseHead ?? null,
        mentions: opts.mentions,
        attachments: opts.attachments,
        outputLanguage,
      });
      prompt = builtOracle.prompt;
      promptSections = builtOracle.sections;
      truncatedSections = builtOracle.truncatedSections;
    } else if (opts.action === "review") {
      review = await prepareReview(base, codeRoot, task, runId, opts.userMessageId!, {
        budgetBytes, outputLanguage, userFocus: opts.userText,
      }, opts.retry?.input);
      if (!opts.retry) {
        cleanup.capturedReviewRef = reviewRefName(opts.taskId, runId);
        cleanup.reviewManifestPath = path.join(runsDir, `${runId}.review.json`);
      }
      codeTreeBefore = review.input.codeTreeHash;
      headBefore = review.input.snapshot!.commit;
      baseBranchHeadBefore = review.input.baseBranchHead;
      prompt = review.manifest.prompt.prompt;
      promptSections = review.manifest.prompt.sections;
      truncatedSections = review.manifest.prompt.truncatedSections;
    } else {
      const [insp, syncBaseline] = isGeneral
        ? [null, null]
        : await Promise.all([
            inspectTaskWorktree(base, opts.taskId, { syncIndex: false }),
            opts.action === "turn" ? captureGitSyncBaseline(codeRoot) : Promise.resolve(null),
          ]);
      codeTreeBefore = insp?.codeTreeHash ?? null;
      headBefore = insp?.head ?? null;
      baseBranchHeadBefore = insp?.currentBaseBranchHead ?? null;
      gitSyncBefore = syncBaseline;
      if (opts.action === "turn" && !opts.remotePlan && !opts.forceNativeCompact && !opts.userText.trimStart().startsWith("/")) {
        brief = pendingBrief(persisted.messages, codeTreeBefore, baseBranchHeadBefore, insp?.baseHead ?? null);
      }
      if (opts.delegation) {
        const backend = this.delegationBackend;
        const pick = () => this.delegationTarget(target);
        if (!backend || opts.action !== "turn" || opts.dispatchReason !== "user" || !opts.userMessageId ||
            !this.driverRegistry.capabilitiesFor({ target, action: "turn", targetHarnessInfo })?.controlledDelegation || !pick()) {
          throw new MangosteenError("forbidden", "主程缺少受控委派通道或没有合格的只读模型，请手动审查");
        }
        requestDelegation = await this.supervisor.delegations.tool({
          root: base, task, parentId: runId, messageId: opts.userMessageId, grant: opts.delegation,
          tree: codeTreeBefore, tip: baseBranchHeadBefore, baseline: insp?.baseHead ?? null, backend, pick,
          active: () => {
            const handle = this.supervisor.getActiveHandle(base, opts.taskId);
            return handle?.runId === runId && handle.status === "running" && !handle.cancelled;
          },
        });
      }
      const [upstreamChangedFiles, externalCodeChanges] = await Promise.all([
        !isGeneral && insp && insp.behindCommits > 0 && insp.baseHead && insp.currentBaseBranchHead
          ? listUpstreamChangedFiles(base, insp.baseHead, insp.currentBaseBranchHead, 15).catch(() => [])
          : Promise.resolve([]),
        !isGeneral && canResume && insp
          ? detectExternalCodeChanges(codeRoot, existingCursor, insp)
          : Promise.resolve(undefined),
      ]);
      const upstreamDrift: UpstreamBaseDriftReport | undefined =
        !isGeneral && insp && insp.behindCommits > 0
          ? {
              baseBranch: task.worktree.baseBranch || "main",
              behindCommits: insp.behindCommits,
              changedFiles: upstreamChangedFiles,
              currentBaseBranchHead: insp.currentBaseBranchHead,
            }
          : undefined;
      workspaceBefore = insp
        ? {
            branch: insp.branch,
            baseBranch: task.worktree.baseBranch,
            diffStats: insp.diffStats,
            changedFiles: insp.changedFiles,
            codeTreeHash: insp.codeTreeHash,
            behindCommits: insp.behindCommits,
            currentBaseBranchHead: insp.currentBaseBranchHead,
            upstreamChangedFiles,
          }
        : undefined;
      const effectiveMode = opts.action === "plan" ? "plan" : "auto";
      const builtTurn = buildTurnPromptWithMetrics({
        budgetBytes,
        projectRoot: base,
        codeRoot,
        task,
        userText: opts.userText,
        delegatedResults: brief?.text,
        mode: effectiveMode,
        workspaceKind,
        handoffMode,
        lastSyncedMessageId: canResume ? existingCursor?.lastSyncedMessageId : undefined,
        cursor: canResume ? existingCursor : undefined,
        workspace: workspaceBefore,
        externalCodeChanges,
        upstreamDrift,
        mentions: opts.mentions,
        attachments: opts.attachments,
        skillName: opts.skillName,
        outputLanguage,
        checks: projectMeta.checks,
        mcpServers: effectiveMcp.servers,
        mcpSignature: effectiveMcp.signature,
        excludeMessageId: opts.userMessageId,
      });
      prompt = builtTurn.prompt;
      developerInstructions = builtTurn.rolePrefix;
      promptWithoutRolePrefix = builtTurn.promptWithoutRolePrefix;
      promptSections = builtTurn.sections;
      truncatedSections = builtTurn.truncatedSections;
      if (opts.forceNativeCompact && isProtocolOnlyHarness(target.harness)) {
        nativeSlashPrompt = {
          command: "compact",
          rawUserText: "/compact",
          contextPrefix: "",
          isNoArgCommand: true,
          requireExistingSession: true,
        };
      } else {
        const runtimeSlashCommands = isProtocolOnlyHarness(target.harness)
          ? this.harnessCatalog.getSlashCommandsForRuntime(resolveRuntimeIdentity(target), target.harness)
          : undefined;
        const matchedNativeSlash =
          opts.action === "turn" && isProtocolOnlyHarness(target.harness)
            ? matchNativeHarnessSlashCommand(opts.userText, runtimeSlashCommands)
            : null;
        if (matchedNativeSlash) {
          nativeSlashPrompt = {
            command: matchedNativeSlash.command,
            rawUserText: matchedNativeSlash.rawUserText,
            contextPrefix: builtTurn.contextPrefix,
            isNoArgCommand: matchedNativeSlash.isNoArgCommand,
          };
        }
        if (canResume && matchedNativeSlash) {
          fallbackNativeSlashPrompt = () => ({
            command: matchedNativeSlash.command,
            rawUserText: matchedNativeSlash.rawUserText,
            contextPrefix: buildTurnPromptWithMetrics({
              budgetBytes,
              projectRoot: base,
              codeRoot,
              task,
              userText: opts.userText,
              mode: effectiveMode,
              workspaceKind,
              handoffMode: "fresh_handoff",
              workspace: workspaceBefore,
              mentions: opts.mentions,
              attachments: opts.attachments,
              skillName: opts.skillName,
              outputLanguage,
              checks: projectMeta.checks,
              mcpServers: effectiveMcp.servers,
              mcpSignature: effectiveMcp.signature,
              excludeMessageId: opts.userMessageId,
            }).contextPrefix,
            isNoArgCommand: matchedNativeSlash.isNoArgCommand,
          });
        }
      }
      if (canResume) {
        const buildFreshTurn = () =>
          buildTurnPromptWithMetrics({
            budgetBytes,
            projectRoot: base,
            codeRoot,
            task,
            userText: opts.userText,
            delegatedResults: brief?.text,
            mode: effectiveMode,
            workspaceKind,
            handoffMode: "fresh_handoff",
            workspace: workspaceBefore,
            mentions: opts.mentions,
            attachments: opts.attachments,
            skillName: opts.skillName,
            outputLanguage,
            checks: projectMeta.checks,
            mcpServers: effectiveMcp.servers,
            mcpSignature: effectiveMcp.signature,
            excludeMessageId: opts.userMessageId,
          });
        fallbackFreshPrompt = () => buildFreshTurn().prompt;
      }
    }

    opts.summarySignal?.throwIfAborted();

    const handoffFile = taskHandoffPath(base, opts.taskId);
    const handoffMarkdown = fs.existsSync(handoffFile) ? readBoundedText(handoffFile, MAX_HANDOFF_BYTES) : "";
    const promptBytes = Buffer.byteLength(prompt, "utf8");
    const promptEstTokens = estimateTokens(prompt);

    atomicWriteJson(
      contextPath,
      {
        schemaVersion: 1,
        runId,
        taskId: opts.taskId,
        action: opts.action,
        capturedAt: Date.now(),
        handoffMode,
        handoffReason,
        ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
        ...(canResume && existingCursor?.sessionId ? { resumedSessionId: existingCursor.sessionId } : {}),
        dispatchReason: opts.dispatchReason,
        selectedTarget: target,
        routeCandidates: [target],
        codeTreeHashBefore: codeTreeBefore,
        handoffTotalBytes: promptBytes,
        handoffBudgetBytes: opts.action === "summarize" ? 64 * 1024 : budgetBytes,
        handoffEstTokens: promptEstTokens,
        promptBytes,
        promptEstTokens,
        sections: promptSections,
        truncatedSections,
        handoffMarkdown,
        promptText: prompt,
      } satisfies RunContextSnapshot,
      { durable: false },
    );
    cleanup.contextPath = contextPath;

    const quotaInfo = resolveQuotaPool(target.harness, target.model, {
      billingOverrides: hubPrefs.observability?.billingOverrides,
      isFreeHint: targetHarnessInfo?.models.find(m => m.id === target.model)?.isFree,
      detectedBillingMode: targetHarnessInfo?.billingMode,
    });
    const startedAt = Date.now();

    const resolveInputAttachments = (metas: AttachmentMeta[]): DriverInputAttachment[] => {
      const resolved: DriverInputAttachment[] = [];
      const seen = new Set<string>();
      for (const att of metas) {
        if (seen.has(att.id)) continue;
        seen.add(att.id);
        const absPath = path.join(attDir, attachmentFileName(att));
        if (fs.existsSync(absPath)) {
          resolved.push({
            id: att.id,
            name: att.name,
            mimeType: att.mimeType,
            path: absPath,
          });
        }
      }
      return resolved;
    };
    const freshInputMetas = isConversationalAction && !opts.remotePlan
      ? [
          ...(opts.attachments ?? []),
          ...task.attachments.filter((a) => a.source !== "assistant").slice(-6),
        ]
      : [];
    const inputAttachments = isConversationalAction
      ? resolveInputAttachments(handoffMode === "native_resume" ? [...(opts.attachments ?? [])] : freshInputMetas)
      : opts.action === "ask" && opts.attachments && opts.attachments.length > 0
        ? resolveInputAttachments(opts.attachments)
        : [];
    const fallbackInputAttachments =
      isConversationalAction && handoffMode === "native_resume" && fallbackFreshPrompt
        ? resolveInputAttachments(freshInputMetas)
        : undefined;
    const preRunImageSnapshot = isConversationalAction && !opts.remotePlan
      ? snapshotTrustedRunImages({
          harness: target.harness,
          codeRoot,
          isGeneral,
          existingSessionId: canResume ? existingCursor?.sessionId : undefined,
        })
      : undefined;

    const trackedCheckCommands = !isGeneral ? (projectMeta.checks?.commands ?? []) : [];
    const mcpSkippedWarnings = effectiveMcp.skipped.map(
      (item) => `MCP「${item.name}」(${item.id}) 未启用：${item.reason}`,
    );

    const launched = await this.supervisor.launchRun({
      requestDelegation,
      delegationKind: opts.delegation?.kind,
      deliveredChildren: brief?.ids,
      reuseKey,
      ...(warmSwitchFromReuseKey ? { warmSwitchFromReuseKey } : {}),
      ...(warmSwitchResume ? { warmSwitchResume } : {}),
      checkTarget: () => {
        checkTarget();
        const info = this.getHarnessesSnapshot().find(h => h.id === target.harness);
        if (boundary(currentTools().signature, info) !== reuseKey) {
          throw new MangosteenError("conflict", "启动前工作区、运行时或工具已变化，请重新发送");
        }
      },
      remoteCheck: opts.remotePlan?.check,
      review,
      retry: opts.retry,
      base,
      taskId: opts.taskId,
      codeRoot,
      workspaceKind,
      runId,
      action: opts.action,
      dispatchReason: opts.dispatchReason,
      ...(opts.consultationQuestion ? { consultationQuestion: opts.consultationQuestion } : {}),
      target,
      targetHarnessInfo,
      harnesses,
      prompt,
      ...(developerInstructions ? { developerInstructions } : {}),
      ...(promptWithoutRolePrefix ? { promptWithoutRolePrefix } : {}),
      fallbackFreshPrompt,
      ...(nativeSlashPrompt ? { nativeSlashPrompt } : {}),
      ...(fallbackNativeSlashPrompt ? { fallbackNativeSlashPrompt } : {}),
      inputAttachments,
      fallbackInputAttachments,
      extraDirs,
      ...(effectiveMcp.servers.length > 0 ? { mcpServers: effectiveMcp.servers } : {}),
      ...(effectiveMcp.signature ? { mcpSignature: effectiveMcp.signature } : {}),
      ...(mcpSkippedWarnings.length > 0 ? { mcpSkippedWarnings } : {}),
      canResume,
      existingCursor,
      handoffMode,
      parentRunId: opts.parentRunId,
      summarySignal: opts.summarySignal,
      consumeQueuedTurnId: opts.consumeQueuedTurnId,
      tracePath,
      startedAt,
      quotaPool: quotaInfo.quotaPool,
      billingMode: quotaInfo.billingMode,
      modelSpec,
      ...(task.worktree.enabled || review
        ? {
            worktreePath: task.worktree.path,
            worktreeBranch: task.worktree.branch,
            worktreeBaseBranch: task.worktree.baseBranch,
            worktreeBaseRef: task.worktree.baseRef,
          }
        : {}),
      trackedCheckCommands,
      collectSessionTitle:
        (opts.action === "turn" || opts.action === "plan") && isTaskAutoTitleEligible(task),
    });

    // Persist the receipt before a fast completion can drain the next queued turn.
    if (brief?.ids.length) await launched.commitStartMetadata();
    this.pipeline.attach({
      base,
      codeRoot,
      opts,
      task,
      projectMeta,
      target,
      logPath,
      contextPath,
      dispatchSeq: launched.dispatchSeq,
      reuseKey,
      bucketKey,
      ...(matchedBucketKey ? { matchedBucketKey } : {}),
      ...(existingCursor ? { existingCursor } : {}),
      canResume,
      handoffMode,
      codeTreeBefore,
      headBefore,
      baseBranchHeadBefore,
      gitSyncBefore,
      workspaceBefore,
      preRunImageSnapshot,
      quotaPool: quotaInfo.quotaPool,
      billingMode: quotaInfo.billingMode,
      modelSpec,
      outputLanguage,
      ...(effectiveMcp.signature ? { mcpSignature: effectiveMcp.signature } : {}),
      launched,
    });

    if (!brief?.ids.length) await launched.commitStartMetadata();
    return runId;
  }
}
