import {
  appendTaskMessage,
  commitTaskWipCheckpoint,
  inspectTaskWorktree,
  isGeneralWorkspaceMeta,
  readTaskState,
  recordTaskReview,
  runTaskChecks,
  taskHandoffPath,
  updateTaskMeta,
  upsertTaskRun,
} from "../../core/engine.ts";
import { normalizePersistedQuestions } from "../../core/elicitation.ts";
import { atomicWriteFile, atomicWriteJson, readJsonStrict } from "../../core/fs.ts";
import { isPureGitSyncAfterTurn, type GitSyncBaseline } from "../../core/git.ts";
import {
  DEFAULT_PROJECT_AUTOMATION,
  MAX_RUN_LOG_BYTES,
  type AgentRunRecord,
  type AttachmentMeta,
  type ModelTarget,
  type OutputLanguage,
  type ProjectMetadata,
  type RunBillingMode,
  type RunContextSnapshot,
  type RunFailureCategory,
  type RunHandoffMode,
  type TaskCheckResult,
  type TaskState,
} from "../../core/types.ts";
import { sanitizeOutput } from "../../core/validate.ts";
import { buildLivingHandoffMarkdown, type WorkspaceSignalSummary } from "../context_brief.ts";
import { shouldFallbackToHeadless } from "../drivers/headless_driver.ts";
import type { ElicitationBroker } from "../elicitation_broker.ts";
import { isSessionExpiredError } from "../harness_cmd.ts";
import { collectAndIngestRunMedia, type PreRunImageSnapshot } from "../media_ingest.ts";
import { computeRunCost, type ResolvedModelPriceSpec } from "../pricing.ts";
import { parseReviewReportFromReply, summarizeTraceSteps } from "../prompt.ts";
import { classifyRateLimitOrQuotaError } from "../routing.ts";
import { recordModelRunOutcome } from "../telemetry.ts";
import type { LaunchedRunContext, RunSupervisor } from "./run_supervisor.ts";
import type { SessionCoordinator } from "./session_coordinator.ts";
import {
  makeTaskKey,
  type ExecutorEventEmitter,
  type StartRunOptions,
  type SummaryCompletion,
} from "./types.ts";

export interface AttachCompletionInput {
  base: string;
  codeRoot: string;
  opts: StartRunOptions;
  task: TaskState;
  projectMeta: ProjectMetadata;
  target: ModelTarget;
  logPath: string;
  contextPath?: string;
  dispatchSeq: number;
  bucketKey: string;
  canResume: boolean;
  handoffMode: RunHandoffMode;
  codeTreeBefore: string | null;
  headBefore: string | null;
  baseBranchHeadBefore?: string | null;
  gitSyncBefore?: GitSyncBaseline | null;
  workspaceBefore?: WorkspaceSignalSummary;
  preRunImageSnapshot?: PreRunImageSnapshot;
  quotaPool: string;
  billingMode: RunBillingMode;
  modelSpec: ResolvedModelPriceSpec;
  outputLanguage?: OutputLanguage;
  launched: LaunchedRunContext;
}

const PORT_OR_RESOURCE_CONFLICT_RE = /\bEADDRINUSE\b|address already in use/i;

export function classifyCheckInfraFailure(
  results: readonly Pick<TaskCheckResult, "passed" | "skipped" | "cancelled" | "timedOut" | "exitCode" | "outputPreview">[],
): "none" | "infra" | "resource_conflict" {
  let hasResourceConflict = false;
  for (const r of results) {
    if (r.passed || r.skipped || r.cancelled) continue;
    if (r.timedOut || r.exitCode === 127) return "infra";
    if (PORT_OR_RESOURCE_CONFLICT_RE.test(r.outputPreview ?? "")) {
      hasResourceConflict = true;
    }
  }
  return hasResourceConflict ? "resource_conflict" : "none";
}

/**
 * Handles post-run settlement: WIP checkpointing, trace/log flush, telemetry,
 * handshake/expired-session retries, review persistence bound to the immutable
 * pre-run code snapshot, provider session cursor commit, living handoff refresh,
 * L1 auto-check + bounded auto-heal, memory eviction, and queued turn draining.
 */
export class PostRunPipeline {
  constructor(
    private readonly deps: {
      supervisor: RunSupervisor;
      sessions: SessionCoordinator;
      elicitationBroker: ElicitationBroker;
      emit: ExecutorEventEmitter;
      startRun: (opts: StartRunOptions) => Promise<string>;
      drainNextQueuedTurn: (root: string, taskId: string) => Promise<void>;
      resolveSummaryWaiter: (token: string | undefined, completion: SummaryCompletion) => void;
    },
  ) {}

  attach(input: AttachCompletionInput): void {
    const {
      base,
      codeRoot,
      opts,
      task,
      projectMeta,
      target,
      logPath,
      contextPath,
      dispatchSeq,
      bucketKey,
      canResume,
      handoffMode,
      codeTreeBefore,
      headBefore,
      baseBranchHeadBefore,
      gitSyncBefore,
      workspaceBefore,
      preRunImageSnapshot,
      quotaPool,
      billingMode,
      modelSpec,
      outputLanguage,
      launched,
    } = input;
    const { handle, driver, initialRunRecord, traceCollector, watchdog, isTimedOut, readRuntimeOutputs } = launched;
    const runId = handle.runId;
    const startedAt = handle.startedAt;
    const session = handle.session!;
    let workerReleased = false;
    const releaseWorkerOnce = (healthy: boolean, reason: string) => {
      if (workerReleased) return;
      workerReleased = true;
      this.deps.supervisor.releaseWorkerForRun(runId, { healthy, reason });
    };

    void session.done
      .then(async (driverResult) => {
        clearInterval(watchdog);
        session.flush();
        this.deps.elicitationBroker.clearRun(runId);
        handle.lockLease?.release();

        const {
          capturedSessionId,
          replyParts,
          capturedMedia,
          structuredQuestions,
          authoritativeUsage,
          authoritativeTurnsCount,
          spawnErrorMsg,
        } = readRuntimeOutputs();
        const endedAt = Date.now();
        const durationMs = Math.max(0, endedAt - startedAt);
        const exitCode = driverResult.exitCode;
        const timedOut = isTimedOut();
        const rateLimitInput = driverResult.errorMessage
          ? `${handle.rawLog}\n${driverResult.errorMessage}`
          : handle.rawLog;
        const rateLimitKind = !handle.cancelled ? classifyRateLimitOrQuotaError(rateLimitInput, exitCode) : null;
        const rateLimited = rateLimitKind !== null;
        const effectiveHandoffMode: RunHandoffMode =
          canResume && driverResult.resumed === false ? "fresh_handoff" : handoffMode;

        const taskKey = makeTaskKey(base, opts.taskId);
        this.deps.supervisor.addPipelineBusy(taskKey, runId);
        try {
          // Clear active task lock before potential continuation.
          this.deps.supervisor.clearActiveTaskRun(taskKey, runId);

          // Check if code changed & create automatic WIP checkpoint for worktree write turns.
          const isGeneral = isGeneralWorkspaceMeta(projectMeta);
          const isTurnOrHeal = opts.action === "turn" || opts.action === "heal";
          const isCodingRun = !isGeneral && isTurnOrHeal;
          let codeChanged = false;
          let pureGitSync = false;
          let wipCommitHash: string | undefined;
          let afterCodeTreeHash: string | null = codeTreeBefore;
          let afterHead: string | null = headBefore;
          let afterWorkspace: WorkspaceSignalSummary | undefined = workspaceBefore;
          const baseSucceeded = !handle.cancelled && !timedOut && !spawnErrorMsg && exitCode === 0 && !rateLimited;
          if (baseSucceeded && isCodingRun) {
            this.deps.supervisor.setPipelinePhase(base, opts.taskId, runId, "wip");
          }
          if (isCodingRun) {
            const insp = await inspectTaskWorktree(base, opts.taskId, { syncIndex: true });
            afterCodeTreeHash = insp.codeTreeHash;
            afterHead = insp.head;
            afterWorkspace = {
              branch: insp.branch,
              baseBranch: task.worktree.baseBranch,
              diffStats: insp.diffStats,
              changedFiles: insp.changedFiles,
              codeTreeHash: insp.codeTreeHash,
              behindCommits: insp.behindCommits,
              currentBaseBranchHead: insp.currentBaseBranchHead,
            };
            codeChanged = Boolean(afterCodeTreeHash && afterCodeTreeHash !== codeTreeBefore);
            // Classify pure Git sync against the post-agent, pre-checkpoint state so the
            // executor's own WIP checkpoint commit does not mask an unchanged dirty overlay.
            if (
              baseSucceeded &&
              opts.action === "turn" &&
              codeChanged &&
              gitSyncBefore &&
              afterHead &&
              afterHead !== headBefore
            ) {
              pureGitSync = await isPureGitSyncAfterTurn(insp.codeRoot || codeRoot, gitSyncBefore, afterHead);
            }
            if (insp.dirty) {
              const wip = await commitTaskWipCheckpoint(base, opts.taskId, opts.action);
              if (wip.committed) {
                codeChanged = true;
                wipCommitHash = wip.commitHash;
                afterHead = wip.commitHash ?? afterHead;
              }
            }
          }
          const shouldRunAutoCheck = codeChanged && !pureGitSync;

          // Degraded empty-completion guard (excludes Plan runs which may legitimately write plan.md only).
          const rawReplyText = replyParts.join("\n\n").trim() || session.readReplyTail().trim();
          const preMetrics = traceCollector.snapshotMetrics(endedAt);
          const preUsage = authoritativeUsage ?? preMetrics.usage;
          const prePeakCtx = preMetrics.peakContextTokens ?? preUsage?.inputTokens ?? 0;
          const preCtxWin = preMetrics.contextWindow ?? modelSpec.contextWindow;
          const degradedEmptyReply = Boolean(
            baseSucceeded &&
              isTurnOrHeal &&
              !codeChanged &&
              rawReplyText === "" &&
              capturedMedia.length === 0 &&
              (preMetrics.toolCallsCount ?? 0) === 0 &&
              ((preUsage && preUsage.outputTokens <= 8 && (preUsage.inputTokens > 0 || prePeakCtx > 0)) ||
                (preCtxWin && prePeakCtx >= preCtxWin * 0.85)),
          );
          const succeeded = baseSucceeded && !degradedEmptyReply;
          const status: AgentRunRecord["status"] = handle.cancelled ? "cancelled" : succeeded ? "succeeded" : "failed";

          // Release warm worker back to pool (or destroy on error/cancel/rate-limit/overflow)
          // BEFORE auto-check, auto-heal, or queued turn draining so the next turn can reuse it cleanly.
          releaseWorkerOnce(
            succeeded && driverResult.reusable !== false,
            succeeded ? "turn_completed" : handle.cancelled ? "cancelled" : "run_failed",
          );

          if (contextPath) {
            try {
              const snap = readJsonStrict<RunContextSnapshot>(contextPath, 2 * 1024 * 1024);
              const protocolSetupMs = launched.getProtocolSetupMs();
              atomicWriteJson(contextPath, {
                ...snap,
                workerMode: launched.workerMode,
                ...(protocolSetupMs !== undefined ? { protocolSetupMs } : {}),
              } satisfies RunContextSnapshot);
            } catch {
              // Best-effort audit enrichment.
            }
          }

          handle.status = status;
          handle.endedAt = endedAt;
          handle.exitCode = exitCode;
          handle.durationMs = durationMs;

          const failureCategory: RunFailureCategory | undefined =
            status !== "failed"
              ? undefined
              : timedOut
                ? "timeout"
                : rateLimitKind === "quota_exhausted"
                  ? "quota_exhausted"
                  : rateLimitKind === "rate_limit"
                    ? "rate_limit"
                    : degradedEmptyReply
                      ? "context_overflow"
                      : spawnErrorMsg || exitCode === 127
                        ? "infra_error"
                        : "execution_error";

          const errorSummary =
            status === "succeeded"
              ? undefined
              : handle.cancelled
                ? "已手动停止"
                : timedOut
                  ? "运行超时"
                  : rateLimitKind === "quota_exhausted"
                    ? "触发模型订阅/API 额度耗尽"
                    : rateLimited
                      ? "触发模型限流（429）"
                      : degradedEmptyReply
                        ? `模型返回空响应（输入 ${preUsage?.inputTokens ?? prePeakCtx} / 输出 ${preUsage?.outputTokens ?? 0} tokens），疑似触及上下文窗口上限，建议执行 /compact 后重试`
                        : spawnErrorMsg || driverResult.errorMessage || `进程异常退出（code ${exitCode ?? "?"}）`;

          const traceFinal = traceCollector.finalizeRun({
            status,
            exitCode,
            durationMs,
            codeChanged,
            errorSummary,
          });
          const effectiveUsage = authoritativeUsage ?? traceFinal.usage;
          const costSummary = computeRunCost(effectiveUsage, modelSpec, billingMode, quotaPool);
          atomicWriteFile(logPath, sanitizeOutput(handle.rawLog, MAX_RUN_LOG_BYTES).text);

          recordModelRunOutcome({
            harness: target.harness,
            model: target.model,
            action: opts.action,
            status,
            durationMs,
            quotaPool,
            rateLimited,
            timedOut,
            ...(handle.modelFallback ? { modelFallback: true } : {}),
            ...(traceFinal.toolCallsCount !== undefined ? { toolCalls: traceFinal.toolCallsCount } : {}),
            ...(rateLimited ? { cooldownMs: 5 * 60_000 } : {}),
            ...(effectiveUsage ? { tokens: effectiveUsage.totalTokens, cacheReadTokens: effectiveUsage.cacheReadTokens } : {}),
            ...(costSummary ? { apiCostUsd: costSummary.apiCostUsd, equivalentCostUsd: costSummary.equivalentCostUsd } : {}),
          });

          // Establish the post-run phase before run.ended so the UI never falls back to idle
          // between the main run card disappearing and Checks starting.
          if (succeeded && isCodingRun) {
            const automation = projectMeta.automation ?? DEFAULT_PROJECT_AUTOMATION;
            const autoCheckCmds = (projectMeta.checks?.commands ?? []).filter((c) => c.runOnAutoCheck !== false);
            if (shouldRunAutoCheck && automation.autoCheck && autoCheckCmds.length > 0) {
              this.deps.supervisor.setPipelinePhase(base, opts.taskId, runId, "checks");
            } else {
              this.deps.supervisor.clearPipelinePhase(base, opts.taskId, runId);
            }
          }

          const finalRecord: AgentRunRecord = {
            ...initialRunRecord,
            handoffMode: effectiveHandoffMode,
            status,
            endedAt,
            exitCode,
            durationMs,
            ...(handle.effectiveModel ? { effectiveModel: handle.effectiveModel } : {}),
            ...(handle.modelFallback ? { modelFallback: true } : {}),
            ...(capturedSessionId ? { nativeSessionId: capturedSessionId } : {}),
            ...(rateLimited ? { rateLimited: true } : {}),
            ...(failureCategory ? { failureCategory } : {}),
            ...(errorSummary ? { errorSummary } : {}),
            ...(effectiveUsage ? { usage: effectiveUsage, usageSource: "reported" } : {}),
            ...(costSummary ? { cost: costSummary } : {}),
            ...(authoritativeTurnsCount !== undefined
              ? { turnsCount: authoritativeTurnsCount }
              : traceFinal.turnsCount !== undefined
                ? { turnsCount: traceFinal.turnsCount }
                : {}),
            ...(traceFinal.toolCallsCount !== undefined ? { toolCallsCount: traceFinal.toolCallsCount } : {}),
            ...(traceFinal.toolErrorCount !== undefined ? { toolErrorCount: traceFinal.toolErrorCount } : {}),
            ...(traceFinal.compactionCount !== undefined ? { compactionCount: traceFinal.compactionCount } : {}),
            ...(traceFinal.peakContextTokens !== undefined ? { peakContextTokens: traceFinal.peakContextTokens } : {}),
            ...(traceFinal.contextWindow !== undefined ? { contextWindow: traceFinal.contextWindow } : {}),
            llmDurationMs: traceFinal.llmDurationMs,
            toolDurationMs: traceFinal.toolDurationMs,
            ...(traceFinal.ttftMs !== undefined ? { ttftMs: traceFinal.ttftMs } : {}),
            ...(traceFinal.traceTruncated ? { traceTruncated: true } : {}),
            ...(traceFinal.healthWarnings ? { healthWarnings: traceFinal.healthWarnings } : {}),
            codeChanged,
            ...(wipCommitHash ? { wipCommitHash } : {}),
          };
          await upsertTaskRun(base, opts.taskId, finalRecord);

          // Handshake failure single-hop downgrade to Headless CLI (disabled for protocol-only harnesses like AGY/ACP).
          if (
            shouldFallbackToHeadless({
              harness: target.harness,
              rpcStdio: driver.id !== "headless_cli",
              disableRpcStdio: opts.disableRpcStdio,
              cancelled: handle.cancelled,
              timedOut: isTimedOut(),
              spawnErr: spawnErrorMsg,
              exitCode,
              handshakeFailed: driverResult.handshakeFailed,
            })
          ) {
            this.deps.supervisor.clearPipelinePhase(base, opts.taskId, runId);
            this.deps.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord, ephemeral: true });
            try {
              await this.deps.startRun({
                ...opts,
                runnerOverride: target,
                disableRpcStdio: true,
                parentRunId: runId,
                consumeQueuedTurnId: undefined,
              });
            } catch (err) {
              if (!opts.summarySignal?.aborted || err !== opts.summarySignal.reason) throw err;
              this.deps.supervisor.removePipelineBusy(taskKey, runId);
              await this.deps.drainNextQueuedTurn(base, opts.taskId);
            }
            return;
          }

          // Headless CLI expired-session single-hop recovery: invalidate dead cursor and re-run with fresh_handoff.
          if (
            driver.id === "headless_cli" &&
            canResume &&
            !handle.cancelled &&
            !succeeded &&
            !codeChanged &&
            !opts.retriedExpiredSession &&
            isSessionExpiredError(handle.rawLog, exitCode)
          ) {
            await this.deps.sessions.invalidateSession(base, opts.taskId, bucketKey);
            this.deps.supervisor.clearPipelinePhase(base, opts.taskId, runId);
            this.deps.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord, ephemeral: true });
            await this.deps.startRun({
              ...opts,
              runnerOverride: target,
              forceFreshHandoff: true,
              retriedExpiredSession: true,
              parentRunId: runId,
              consumeQueuedTurnId: undefined,
            });
            return;
          }

          const finalReply = rawReplyText || (succeeded ? "已完成本轮处理。" : errorSummary || "执行失败。");
          const stepsSummary = summarizeTraceSteps(handle.traceEvents, codeRoot);

          // Persist conversation reply message. Summarize runs are one-shot read-only
          // extractions: they never append a task message (see cursor guard below).
          let latestMessageId: string | undefined;
          if (opts.action === "summarize") {
            this.deps.resolveSummaryWaiter(opts.summarizeToken, {
              succeeded,
              replyText: finalReply,
              ...(timedOut ? { timedOut: true, reason: "timeout" } : {}),
              ...(!succeeded && errorSummary ? { reason: errorSummary } : {}),
            });
          } else if (opts.action === "review" && succeeded) {
            // Sync index stats only; ALWAYS bind the review report to the immutable code snapshot
            // captured before launching the reviewer so mid-review edits accurately mark it stale.
            await inspectTaskWorktree(base, opts.taskId, { syncIndex: true }).catch(() => null);
            const report = parseReviewReportFromReply({
              replyText: finalReply,
              reviewerHarness: target.harness,
              reviewerModel: handle.effectiveModel || target.model,
              reviewedCodeTreeHash: codeTreeBefore,
              reviewedBaseBranchHead: baseBranchHeadBefore ?? null,
              reviewedCommit: headBefore ?? undefined,
              reviewerSessionId: capturedSessionId,
            });
            await recordTaskReview(base, opts.taskId, report);
            const { message } = await appendTaskMessage(base, opts.taskId, {
              role: "reviewer",
              text: report.markdown,
              runId,
              harness: target.harness,
              model: target.model,
              effectiveModel: handle.effectiveModel,
              modelFallback: handle.modelFallback,
              stepsSummary,
              reviewReport: report,
            });
            latestMessageId = message.id;
            if (report.verdict === "block") {
              const reviewTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
              this.deps.emit({
                type: "task.attention",
                kind: "review_block",
                root: base,
                taskId: opts.taskId,
                taskTitle: reviewTaskTitle,
                title: "Mangosteen · 异构审查发现阻塞项",
                body: report.summary || `发现 ${report.findings?.length ?? 0} 条建议，请决定是否让主程修复`,
                at: Date.now(),
              });
            }
          } else {
            let persistedReplyText = finalReply;
            let persistedAttachments: AttachmentMeta[] | undefined;
            try {
              const ingested = await collectAndIngestRunMedia({
                projectRoot: base,
                taskId: opts.taskId,
                codeRoot: handle.codeRoot,
                isGeneral,
                harness: target.harness,
                sessionId: capturedSessionId,
                startedAt,
                replyText: finalReply,
                capturedMedia,
                preRunSnapshot: preRunImageSnapshot,
              });
              persistedReplyText = ingested.rewrittenReplyText;
              if (ingested.attachments.length > 0) {
                persistedAttachments = ingested.attachments;
              }
            } catch {
              // Best-effort media ingestion must never block persisting the assistant reply.
            }
            const normalizedQuestions = succeeded ? normalizePersistedQuestions(structuredQuestions) : [];
            const persistedQuestions = normalizedQuestions.length > 0 ? normalizedQuestions : undefined;
            const { message } = await appendTaskMessage(base, opts.taskId, {
              role: "assistant",
              text: persistedReplyText,
              mode: opts.mode,
              runId,
              harness: target.harness,
              model: target.model,
              effectiveModel: handle.effectiveModel,
              modelFallback: handle.modelFallback,
              ...(persistedAttachments ? { attachments: persistedAttachments } : {}),
              ...(persistedQuestions ? { questions: persistedQuestions } : {}),
              stepsSummary,
            });
            latestMessageId = message.id;
            if (persistedQuestions) {
              const qTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
              this.deps.emit({
                type: "task.attention",
                kind: "attention",
                root: base,
                taskId: opts.taskId,
                taskTitle: qTaskTitle,
                title: "Mangosteen · 模型提出了问题等待回复",
                body:
                  persistedQuestions.length === 1
                    ? persistedQuestions[0]!.title
                    : `共 ${persistedQuestions.length} 个问题：${persistedQuestions[0]!.title}`,
                at: Date.now(),
              });
            }
          }

          // Persist provider session cursor with persisted monotonic dispatchSeq.
          if (opts.action === "summarize") {
            // Intentionally skipped: one-shot summarize runs have no conversation cursor or task attention state.
          } else if (succeeded && capturedSessionId) {
            // Independent review runs never resume, so skip storing a dead cursor while still
            // preserving failure attention notifications below when a review fails.
            if (opts.action !== "review") {
              await this.deps.sessions.commitCursorOnSuccess({
                root: base,
                taskId: opts.taskId,
                bucketKey,
                target,
                sessionId: capturedSessionId,
                latestMessageId,
                runId,
                endedAt,
                dispatchSeq,
                afterCodeTreeHash,
                afterHead,
                afterBaseBranchHead: afterWorkspace?.currentBaseBranchHead ?? baseBranchHeadBefore ?? null,
                action: opts.action,
                outputLanguage,
              });
            }
          } else if (!succeeded && !handle.cancelled) {
            const failReason = errorSummary || "运行失败";
            await updateTaskMeta(base, opts.taskId, {
              attentionReason: failReason,
            });
            const failTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
            this.deps.emit({
              type: "task.attention",
              kind: "attention",
              root: base,
              taskId: opts.taskId,
              taskTitle: failTaskTitle,
              title: "Mangosteen · 任务运行失败",
              body: failReason,
              at: Date.now(),
            });
          }

          // Refresh deterministic living handoff archive after every non-summarize run.
          if (opts.action !== "summarize") {
            try {
              const latestTaskForHandoff = readTaskState(base, opts.taskId);
              atomicWriteFile(
                taskHandoffPath(base, opts.taskId),
                buildLivingHandoffMarkdown({
                  projectRoot: base,
                  task: latestTaskForHandoff,
                  workspace: afterWorkspace,
                }),
              );
            } catch {
              // Living handoff archive write is best-effort.
            }
          }

          this.deps.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord });
          this.deps.emit({ type: "task.updated", root: base, taskId: opts.taskId });

          // L1 background async post-run pipeline (only for successful authored code-changing turn/heal).
          let pipelineCancelled = false;
          if (succeeded && isCodingRun && shouldRunAutoCheck) {
            const automation = projectMeta.automation ?? DEFAULT_PROJECT_AUTOMATION;
            const autoCheckCmds = (projectMeta.checks?.commands ?? []).filter((c) => c.runOnAutoCheck !== false);

            if (automation.autoCheck && autoCheckCmds.length > 0) {
              const pipelineController = this.deps.supervisor.beginPipelineCancellationScope(taskKey);
              try {
                this.deps.supervisor.setPipelinePhase(base, opts.taskId, runId, "checks");
                const reusableResults = await launched.resolveReusableChecks(afterCodeTreeHash).catch(() => undefined);
                const snap = await runTaskChecks(base, opts.taskId, {
                  onlyAutoCheck: true,
                  postSystemMessage: true,
                  signal: pipelineController.signal,
                  ...(reusableResults && reusableResults.size > 0 ? { reusableResults } : {}),
                  onCheckStart: (info) =>
                    this.deps.supervisor.setPipelinePhase(base, opts.taskId, runId, "checks", info.name),
                });
                // Refresh living handoff archive after autoCheck completes so checks status
                // and system check messages are up to date (never left stale).
                try {
                  const postCheckTask = readTaskState(base, opts.taskId);
                  atomicWriteFile(
                    taskHandoffPath(base, opts.taskId),
                    buildLivingHandoffMarkdown({
                      projectRoot: base,
                      task: postCheckTask,
                      workspace: afterWorkspace,
                    }),
                  );
                } catch {
                  // Living handoff archive write is best-effort.
                }
                this.deps.emit({ type: "task.updated", root: base, taskId: opts.taskId });

                if (pipelineController.signal.aborted || snap.results.some((r) => r.cancelled)) {
                  pipelineCancelled = true;
                } else if (!snap.allPassed) {
                  const infraFailureKind = classifyCheckInfraFailure(snap.results);
                  const isInfraFailure = infraFailureKind !== "none";
                  const nextHealAttempt = (opts.healAttempt ?? 0) + 1;
                  if (!isInfraFailure && automation.autoHeal && nextHealAttempt <= 2 && !pipelineController.signal.aborted) {
                    this.deps.supervisor.setPipelinePhase(base, opts.taskId, runId, "heal_prepare");
                    await this.deps.startRun({
                      root: base,
                      taskId: opts.taskId,
                      action: "heal",
                      dispatchReason: "auto_heal",
                      userText: "自动修复失败的 Checks",
                      mode: "auto",
                      healAttempt: nextHealAttempt,
                      runnerOverride: target,
                      forceFreshHandoff: nextHealAttempt >= 2,
                      parentRunId: runId,
                    });
                    return;
                  }
                  const attentionText =
                    infraFailureKind === "resource_conflict"
                      ? "项目检查遇到端口占用（EADDRINUSE）等外部资源冲突，已跳过自动修复，请人工确认"
                      : infraFailureKind === "infra"
                        ? "项目检查执行环境异常或超时"
                        : "自动修复已达上限，检查仍未通过";
                  await updateTaskMeta(base, opts.taskId, {
                    attentionReason: attentionText,
                  });
                  this.deps.emit({ type: "task.updated", root: base, taskId: opts.taskId });
                  const attTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
                  this.deps.emit({
                    type: "task.attention",
                    kind: "attention",
                    root: base,
                    taskId: opts.taskId,
                    taskTitle: attTaskTitle,
                    title: "Mangosteen · 检查未通过，需人工介入",
                    body: attentionText,
                    at: Date.now(),
                  });
                } else {
                  const readyTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
                  const checkLines = snap.results.map((r) => {
                    const icon = r.skipped ? "⊘" : "✓";
                    const detail = r.skipped
                      ? "跳过"
                      : `${(r.durationMs / 1000).toFixed(1)}s${r.reusedFromRun ? " · 复用" : ""}`;
                    return `- ${icon} ${r.name} · ${detail}`;
                  });
                  const readyBody = checkLines.length > 0
                    ? `代码改动与项目 Checks 已全部通过：\n${checkLines.join("\n")}\n\n可以查看 Diff、发起审查或直接合并交付。`
                    : "代码改动与项目 Checks 已全部通过，可以查看 Diff、发起审查或直接合并交付。";
                  this.deps.emit({
                    type: "task.attention",
                    kind: "ready_to_deliver",
                    root: base,
                    taskId: opts.taskId,
                    taskTitle: readyTaskTitle,
                    title: "Mangosteen · 检查已通过，待交付",
                    body: readyBody,
                    at: Date.now(),
                  });
                }
              } finally {
                this.deps.supervisor.endPipelineCancellationScope(taskKey, pipelineController);
              }
            } else {
              const readyTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
              this.deps.emit({
                type: "task.attention",
                kind: "ready_to_deliver",
                root: base,
                taskId: opts.taskId,
                taskTitle: readyTaskTitle,
                title: "Mangosteen · 产码已完成，待审查或交付",
                body: "本轮代码改动已提交 WIP 检查点，可以查看 Diff 或触发审查。",
                at: Date.now(),
              });
            }
          }

          // Finally, automatically drain the next queued turn if present.
          if (!handle.cancelled && !pipelineCancelled) {
            this.deps.supervisor.removePipelineBusy(taskKey, runId);
            await this.deps.drainNextQueuedTurn(base, opts.taskId);
            return;
          }
        } finally {
          releaseWorkerOnce(false, "pipeline_finally");
          this.deps.supervisor.evictRun(runId, taskKey);
          this.deps.supervisor.removePipelineBusy(taskKey, runId);
          this.deps.supervisor.clearPipelinePhase(base, opts.taskId, runId);
          this.deps.emit({ type: "task.updated", root: base, taskId: opts.taskId });
        }
      })
      .catch(async (err) => {
        clearInterval(watchdog);
        this.deps.elicitationBroker.clearRun(runId);
        handle.lockLease?.release();
        releaseWorkerOnce(false, "pipeline_catch");
        const activeKey = `${base}::${opts.taskId}`;
        handle.status = "failed";
        handle.endedAt = Date.now();
        try {
          atomicWriteFile(logPath, sanitizeOutput(handle.rawLog, MAX_RUN_LOG_BYTES).text);
        } catch {
          // Best-effort log flush.
        }
        this.deps.supervisor.evictRun(runId, activeKey);
        this.deps.supervisor.removePipelineBusy(activeKey, runId);
        this.deps.supervisor.clearPipelinePhase(base, opts.taskId, runId);
        const msg = err instanceof Error ? err.message : String(err);
        await upsertTaskRun(base, opts.taskId, {
          ...initialRunRecord,
          status: "failed",
          failureCategory: "execution_error",
          endedAt: handle.endedAt,
          errorSummary: msg,
        }).catch(() => {});
        if (opts.action === "summarize") {
          this.deps.resolveSummaryWaiter(opts.summarizeToken, {
            succeeded: false,
            replyText: "",
            reason: msg,
          });
        } else {
          await updateTaskMeta(base, opts.taskId, { attentionReason: msg }).catch(() => {});
        }
        this.deps.emit({ type: "task.updated", root: base, taskId: opts.taskId });
      });
  }
}
