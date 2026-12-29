import * as fs from "node:fs";
import {
  appendTaskMessage,
  captureTaskRunCheckpoint,
  claimVerifiedTaskChecks,
  inspectTaskWorktree,
  isGeneralWorkspaceMeta,
  readTaskPlanMarkdown,
  readTaskState,
  taskDir,
  taskHandoffPath,
  updateTaskMeta,
  upsertTaskRun,
  writeTaskPlanMarkdown,
} from "../../core/engine.ts";
import { normalizePersistedQuestions } from "../../core/elicitation.ts";
import { atomicWriteFile, atomicWriteJson, readJsonStrict } from "../../core/fs.ts";
import { isPureGitSyncAfterTurn, type GitSyncBaseline } from "../../core/git.ts";
import { reviewKeys } from "../../core/review_evidence.ts";
import { formatReviewReportMarkdown } from "../../core/review_report.ts";
import {
  MAX_RUN_LOG_BYTES,
  type AgentRunRecord,
  type AttachmentMeta,
  type ModelTarget,
  type OutputLanguage,
  type ProjectMetadata,
  type ProviderSessionCursor,
  type RunBillingMode,
  type RunContextSnapshot,
  type RunFailureCategory,
  type RunHandoffMode,
  type TaskCheckResult,
  type TaskChecksSnapshot,
  type TaskState,
} from "../../core/types.ts";
import { sanitizeOutput } from "../../core/validate.ts";
import {
  buildLivingHandoffMarkdown,
  computePlanHash,
  extractTraceFileOps,
  mergeCompactedFileOps,
  type WorkspaceSignalSummary,
} from "../context_brief.ts";
import type { ElicitationBroker } from "../elicitation_broker.ts";
import { collectAndIngestRunMedia, type PreRunImageSnapshot } from "../media_ingest.ts";
import { computeRunCost, type ResolvedModelPriceSpec } from "../pricing.ts";
import {
  buildMessageTimelineBlocks,
  parseConsultationFromReply,
  parseReviewReportFromReply,
  summarizeTraceSteps,
} from "../prompt.ts";
import { classifyRateLimitOrQuotaError, recoveryHint } from "../routing.ts";
import { recordModelRunOutcome } from "../telemetry.ts";
import { pruneSupersededReviewArtifacts } from "./review_workspace.ts";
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
  matchedBucketKey?: string;
  existingCursor?: ProviderSessionCursor;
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
  mcpSignature?: string;
  reuseKey?: string;
  launched: LaunchedRunContext;
}

function shouldPersistPlanReply(reply: string, hasExistingPlan: boolean): boolean {
  const trimmed = reply.trim();
  if (trimmed.length < 60) return false;
  const headings = trimmed.match(/^#{1,3}\s+\S+/gm) ?? [];
  const stepLines = trimmed.match(/^(?:\d+\.\s+|\-\s+\S+)/gm) ?? [];
  if (hasExistingPlan) {
    // Never let a short Q&A / clarifying reply clobber an already-written plan.md.
    const hasStrongStructure = headings.length >= 2 || (headings.length >= 1 && stepLines.length >= 3);
    if (!hasStrongStructure) return false;
    if (headings.length < 2 && (trimmed.length < 160 || /[?？]\s*$/.test(trimmed))) return false;
    return true;
  }
  // On a fresh task without plan.md, accept valid single-heading plans as well as
  // numbered/bulleted step plans without headings (while rejecting clarifying questions).
  if (headings.length >= 1) {
    return !(headings.length === 1 && stepLines.length === 0 && trimmed.length < 160 && /[?？]\s*$/.test(trimmed));
  }
  return stepLines.length >= 3 && trimmed.length >= 80 && !/[?？]\s*$/.test(trimmed);
}

const DEFAULT_ACP_HANDSHAKE_RETRY_MS = 1500;
const TRANSIENT_ACP_HANDSHAKE_ERROR_RE =
  /无法加载可用模型目录|exited unexpectedly|econnreset|etimedout|econnrefused|enotfound|fetch failed|socket|network|proxy|tls|timed?\s*out|50[234]|temporar/i;

function resolveAcpHandshakeRetryDelayMs(): number {
  const raw = process.env.MANGOSTEEN_ACP_HANDSHAKE_RETRY_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(10_000, Math.floor(parsed));
    }
  }
  return DEFAULT_ACP_HANDSHAKE_RETRY_MS;
}

export function isTransientAcpHandshakeFailure(input: {
  driverId: string;
  handshakeFailed?: boolean;
  cancelled: boolean;
  timedOut: boolean;
  rateLimited: boolean;
  spawnErrorMsg?: string;
  exitCode: number | null;
  codeChanged: boolean;
  retriedTransientHandshake?: boolean;
  action: string;
  errorSummary?: string;
}): boolean {
  if (input.driverId !== "acp" || input.handshakeFailed !== true) return false;
  if (
    input.cancelled ||
    input.timedOut ||
    input.rateLimited ||
    input.spawnErrorMsg ||
    input.codeChanged ||
    input.retriedTransientHandshake ||
    input.action === "summarize" ||
    input.exitCode === 127
  ) {
    return false;
  }
  return Boolean(input.errorSummary && TRANSIENT_ACP_HANDSHAKE_ERROR_RE.test(input.errorSummary));
}

async function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (ms <= 0) return true;
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Handles post-run settlement: non-intrusive snapshot checkpointing, trace/log flush,
 * cooldown tracking, review persistence bound to pre-run snapshot, provider session cursor
 * commit, living handoff refresh, passive check claiming, memory eviction, and queued turn draining.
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
      fallbackDeterministicCompact?: (base: string, taskId: string) => Promise<void>;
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
      matchedBucketKey,
      existingCursor,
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
      mcpSignature,
      launched,
    } = input;
    const { handle, driver, initialRunRecord, traceCollector, watchdog, isTimedOut, readRuntimeOutputs } = launched;
    const planHashBefore = opts.action === "plan" ? computePlanHash(readTaskPlanMarkdown(base, opts.taskId)) : null;
    const runId = handle.runId;
    const startedAt = handle.startedAt;
    const session = handle.session!;
    let workerReleased = false;
    const releaseWorkerOnce = (healthy: boolean, reason: string) => {
      if (workerReleased) return;
      workerReleased = true;
      this.deps.supervisor.releaseWorkerForRun(runId, { healthy, reason });
    };
    let lockReleased = false;
    let persistedFinalRun = false;
    let persistedFinalRecord: AgentRunRecord | null = null;
    let settledPostRun = opts.action === "summarize" || opts.action === "ask";
    const releaseLockOnce = () => {
      if (lockReleased) return;
      lockReleased = true;
      handle.lockLease?.release();
    };
    const taskStillExists = () => {
      try {
        return fs.existsSync(taskDir(base, opts.taskId));
      } catch {
        return false;
      }
    };

    void session.done
      .then(async (driverResult) => {
        clearInterval(watchdog);
        session.flush();
        this.deps.elicitationBroker.clearRun(runId);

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
        const timeoutDetail = launched.getTimeoutDetail();
        const hibernation = launched.getHibernationState();
        const timedOut = timeoutDetail.timedOut;
        const rateLimitInput = driverResult.errorMessage
          ? `${handle.rawLog}\n${driverResult.errorMessage}`
          : handle.rawLog;
        const rateLimitKind =
          !handle.cancelled && !hibernation.hibernated
            ? classifyRateLimitOrQuotaError(rateLimitInput, exitCode)
            : null;
        const rateLimited = rateLimitKind !== null;
        const effectiveHandoffMode: RunHandoffMode =
          canResume && driverResult.resumed === false ? "fresh_handoff" : handoffMode;

        const taskKey = makeTaskKey(base, opts.taskId);
        const isAsk = opts.action === "ask";
        let settledUpdateEmitted = false;
        const releaseRunBusyState = () => {
          this.deps.supervisor.evictRun(runId, taskKey);
          this.deps.supervisor.removePipelineBusy(taskKey, runId);
          this.deps.supervisor.clearPipelinePhase(base, opts.taskId, runId);
        };
        if (!isAsk) {
          this.deps.supervisor.addPipelineBusy(taskKey, runId);
        }
        try {
          // Clear active task lock before potential continuation (keep activeOracleByTask set
          // until evictRun so close/delete/rewind still see the settling oracle as busy).
          if (!isAsk) {
            this.deps.supervisor.clearActiveTaskRun(taskKey, runId);
          }

          if (!taskStillExists()) {
            releaseLockOnce();
            releaseWorkerOnce(false, "task_deleted");
            handle.status = handle.cancelled ? "cancelled" : "failed";
            handle.endedAt = endedAt;
            handle.exitCode = exitCode;
            handle.durationMs = durationMs;
            if (opts.action === "summarize") {
              this.deps.resolveSummaryWaiter(opts.summarizeToken, {
                succeeded: false,
                replyText: "",
                reason: "任务已删除",
              });
            }
            releaseRunBusyState();
            this.deps.emit({
              type: "run.ended",
              automation: opts.automation,
              root: base,
              taskId: opts.taskId,
              run: {
                ...initialRunRecord,
                handoffMode: effectiveHandoffMode,
                status: handle.status,
                endedAt,
                exitCode,
                durationMs,
                errorSummary: handle.cancelled ? "已手动停止" : "任务已删除",
              },
            });
            settledUpdateEmitted = true;
            return;
          }

          // Check if code changed & create automatic WIP checkpoint for worktree write turns
          // while still holding the run's code-root write lease so concurrent delivery/cleanup
          // cannot race between agent exit and WIP checkpointing.
          const isGeneral = isGeneralWorkspaceMeta(projectMeta);
          const isTurnOrHeal = opts.action === "turn" || opts.action === "heal";
          const isCodingRun = !isGeneral && isTurnOrHeal;
          let codeChanged = false;
          let pureGitSync = false;
          let wipCommitHash: string | undefined;
          let afterCodeTreeHash: string | null = codeTreeBefore;
          let afterHead: string | null = headBefore;
          let afterSnapshotCommit: string | null = headBefore;
          let afterWorkspace: WorkspaceSignalSummary | undefined = workspaceBefore;
          let reviewPostObservation: {
            codeTreeHash: string | null;
            baseHead: string | null;
            currentBaseBranchHead: string | null;
          } | null = null;
          const baseSucceeded =
            !handle.cancelled && !hibernation.hibernated && !timedOut && !spawnErrorMsg && exitCode === 0 && !rateLimited;
          try {
            if (baseSucceeded && isCodingRun) {
              this.deps.supervisor.setPipelinePhase(base, opts.taskId, runId, "wip");
            }
            if (opts.action === "review" && baseSucceeded && !handle.skipPostRunWorktree && taskStillExists()) {
              // Re-verify working tree & base branch head BEFORE releasing the `"read"` lock so
              // external mid-review edits accurately downgrade direct-mode `evidence.coverage` to "partial".
              const insp = await inspectTaskWorktree(base, opts.taskId, { fresh: true }).catch(() => null);
              if (insp) {
                reviewPostObservation = {
                  codeTreeHash: insp.codeTreeHash ?? null,
                  baseHead: insp.baseHead ?? null,
                  currentBaseBranchHead: insp.currentBaseBranchHead ?? null,
                };
              }
            }
            if (isCodingRun && !handle.skipPostRunWorktree && taskStillExists()) {
              const insp = await inspectTaskWorktree(base, opts.taskId, { syncIndex: true, fresh: true });
              afterCodeTreeHash = insp.codeTreeHash;
              afterHead = insp.head;
              afterSnapshotCommit = insp.head;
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
              // Capture a non-intrusive hidden Git snapshot under `refs/mangosteen/run-checkpoints/`
              // instead of mutating HEAD / `.git/index` with `git add -A && git commit`.
              // Preserves IDE Unstaged Changes & clean `attach` branch history while still enabling
              // exact snapshot rollback and external-edit detection.
              if ((codeChanged || insp.dirty) && taskStillExists()) {
                const runSnap = await captureTaskRunCheckpoint(base, opts.taskId, runId, {
                  parentLeaseId: handle.lockLease?.id,
                }).catch(() => null);
                if (runSnap?.captured && runSnap.commitOid) {
                  afterSnapshotCommit = runSnap.commitOid;
                  if (codeChanged) {
                    wipCommitHash = runSnap.commitOid;
                  }
                }
              }
            }
          } finally {
            releaseLockOnce();
          }

          if (!taskStillExists()) {
            releaseWorkerOnce(false, "task_deleted");
            handle.status = handle.cancelled ? "cancelled" : "failed";
            handle.endedAt = endedAt;
            handle.exitCode = exitCode;
            handle.durationMs = durationMs;
            if (opts.action === "summarize") {
              this.deps.resolveSummaryWaiter(opts.summarizeToken, {
                succeeded: false,
                replyText: "",
                reason: "任务已删除",
              });
            }
            releaseRunBusyState();
            this.deps.emit({
              type: "run.ended",
              automation: opts.automation,
              root: base,
              taskId: opts.taskId,
              run: {
                ...initialRunRecord,
                handoffMode: effectiveHandoffMode,
                status: handle.status,
                endedAt,
                exitCode,
                durationMs,
                errorSummary: handle.cancelled ? "已手动停止" : "任务已删除",
              },
            });
            settledUpdateEmitted = true;
            return;
          }
          const shouldNotifyReady = codeChanged && !pureGitSync;

          // Degraded empty-completion guard (excludes Plan runs which may legitimately write plan.md only).
          const rawReplyText = replyParts.join("\n\n").trim() || session.readReplyTail().trim();
          const preMetrics = traceCollector.snapshotMetrics(endedAt);
          const preUsage = authoritativeUsage ?? preMetrics.usage;
          const prePeakCtx = preMetrics.peakContextTokens ?? preUsage?.inputTokens ?? 0;
          const preCtxWin = preMetrics.contextWindow ?? modelSpec.contextWindow;
          const degradedEmptyReply = Boolean(
            baseSucceeded &&
              isTurnOrHeal &&
              !opts.forceNativeCompact &&
              !codeChanged &&
              rawReplyText === "" &&
              capturedMedia.length === 0 &&
              (preMetrics.toolCallsCount ?? 0) === 0 &&
              ((preUsage && preUsage.outputTokens <= 8 && (preUsage.inputTokens > 0 || prePeakCtx > 0)) ||
                (preCtxWin && prePeakCtx >= preCtxWin * 0.85)),
          );
          const succeeded = baseSucceeded && !degradedEmptyReply;
          const status: AgentRunRecord["status"] =
            handle.cancelled || hibernation.hibernated ? "cancelled" : succeeded ? "succeeded" : "failed";

          // Release warm worker back to pool (or destroy on error/cancel/hibernate/rate-limit/overflow)
          // BEFORE auto-check, auto-heal, or queued turn draining so the next turn can reuse it cleanly.
          releaseWorkerOnce(
            succeeded && driverResult.reusable !== false,
            succeeded
              ? "turn_completed"
              : hibernation.hibernated
                ? "hibernated"
                : handle.cancelled
                  ? "cancelled"
                  : "run_failed",
          );

          if (contextPath) {
            try {
              const snap = readJsonStrict<RunContextSnapshot>(contextPath, 2 * 1024 * 1024);
              const protocolSetupMs = launched.getProtocolSetupMs();
              atomicWriteJson(
                contextPath,
                {
                  ...snap,
                  workerMode: launched.workerMode,
                  ...(protocolSetupMs !== undefined ? { protocolSetupMs } : {}),
                } satisfies RunContextSnapshot,
                { durable: false },
              );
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

          const recovery =
            status === "failed" && !timedOut
              ? rateLimitKind
                ? (() => {
                    const fromErr = driverResult.errorMessage
                      ? recoveryHint(driverResult.errorMessage, rateLimitKind, endedAt)
                      : undefined;
                    return fromErr?.cooldownMs !== undefined
                      ? fromErr
                      : recoveryHint(rateLimitInput, rateLimitKind, endedAt);
                  })()
                : recoveryHint(driverResult.errorMessage || handle.rawLog, null, endedAt)
              : undefined;
          const errorSummary =
            status === "succeeded"
              ? undefined
              : hibernation.hibernated
                ? "等待回复超时，已休眠并释放工作区锁，回复下方问题即可继续"
                : handle.cancelled
                  ? "已手动停止"
                  : timedOut
                    ? timeoutDetail.message || "运行超时"
                    : recovery
                      ? recovery.message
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
          await traceCollector.flushAsync();
          const effectiveUsage = authoritativeUsage ?? traceFinal.usage;
          const costSummary = computeRunCost(effectiveUsage, modelSpec, billingMode, quotaPool);
          atomicWriteFile(logPath, sanitizeOutput(handle.rawLog, MAX_RUN_LOG_BYTES).text);

          const willRetryTransientHandshake = opts.action !== "review" && opts.action !== "ask" && isTransientAcpHandshakeFailure({
            driverId: driver.id,
            handshakeFailed: driverResult.handshakeFailed,
            cancelled: handle.cancelled,
            timedOut: isTimedOut(),
            rateLimited,
            spawnErrorMsg,
            exitCode,
            codeChanged,
            retriedTransientHandshake: opts.retriedTransientHandshake,
            action: opts.action,
            errorSummary,
          });

          if (!willRetryTransientHandshake) {
            const normalizedInputTokens = effectiveUsage
              ? Math.max(
                  effectiveUsage.inputTokens,
                  effectiveUsage.uncachedInputTokens + effectiveUsage.cacheReadTokens + effectiveUsage.cacheWriteTokens,
                )
              : undefined;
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
              ...(rateLimited ? { cooldownMs: recovery?.cooldownMs ?? 5 * 60_000 } : {}),
              ...(effectiveUsage
                ? {
                    tokens: effectiveUsage.totalTokens,
                    inputTokens: normalizedInputTokens,
                    cacheReadTokens: effectiveUsage.cacheReadTokens,
                  }
                : {}),
              ...(costSummary ? { apiCostUsd: costSummary.apiCostUsd, equivalentCostUsd: costSummary.equivalentCostUsd } : {}),
            });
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
            ...(typeof driverResult.handshakeFailed === "boolean"
              ? { handshakeFailed: driverResult.handshakeFailed }
              : {}),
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
            codeChanged,
            ...(wipCommitHash ? { wipCommitHash } : {}),
          };
          await upsertTaskRun(base, opts.taskId, finalRecord);
          persistedFinalRun = true;
          persistedFinalRecord = finalRecord;

          // Transient pre-dispatch ACP handshake failure single-hop short-backoff retry
          // (e.g. cold proxy/catalog blip before promptDispatched).
          if (willRetryTransientHandshake) {
            const retryController = this.deps.supervisor.beginPipelineCancellationScope(taskKey);
            let proceed = false;
            try {
              proceed = await waitAbortable(resolveAcpHandshakeRetryDelayMs(), retryController.signal);
            } finally {
              this.deps.supervisor.endPipelineCancellationScope(taskKey, retryController);
            }
            if (proceed && !handle.cancelled) {
              this.deps.supervisor.clearPipelinePhase(base, opts.taskId, runId);
              this.deps.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord, ephemeral: true });
              await this.deps.startRun({
                ...opts,
                runnerOverride: target,
                retriedTransientHandshake: true,
                parentRunId: runId,
                consumeQueuedTurnId: undefined,
              });
              return;
            }
            handle.cancelled = true;
            const cancelledRecord: AgentRunRecord = {
              ...finalRecord,
              status: "cancelled",
              endedAt: Date.now(),
              errorSummary: "已手动停止",
            };
            await upsertTaskRun(base, opts.taskId, cancelledRecord);
            releaseRunBusyState();
            this.deps.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: cancelledRecord });
            this.deps.emit({ type: "task.updated", root: base, taskId: opts.taskId });
            settledUpdateEmitted = true;
            return;
          }

          // When ACP native `/compact` fails (e.g. remote session expired before resume), fall back
          // transparently to deterministic compaction instead of saving an empty session or failing `/compact`.
          if (
            opts.forceNativeCompact &&
            !succeeded &&
            !handle.cancelled &&
            !hibernation.hibernated &&
            this.deps.fallbackDeterministicCompact
          ) {
            await this.deps.sessions.invalidateSession(base, opts.taskId, bucketKey, matchedBucketKey);
            await this.deps.fallbackDeterministicCompact(base, opts.taskId);
            releaseRunBusyState();
            this.deps.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord });
            this.deps.emit({ type: "task.updated", root: base, taskId: opts.taskId });
            settledUpdateEmitted = true;
            await this.deps.drainNextQueuedTurn(base, opts.taskId);
            return;
          }

          const finalReply =
            rawReplyText ||
            (hibernation.hibernated
              ? "等待回复超时，当前会话已休眠并释放工作区锁。请直接回复下方问题以继续。"
              : succeeded
                ? "已完成本轮处理。"
                : errorSummary || "执行失败。");
          const recentTraceEvents = traceCollector.getRecentMemoryEvents();
          const stepsSummary = summarizeTraceSteps(recentTraceEvents, codeRoot);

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
          } else if (opts.action === "ask") {
            if (succeeded) {
              const report = parseConsultationFromReply({
                replyText: finalReply,
                oracleHarness: target.harness,
                oracleModel: handle.effectiveModel || target.model,
                question: opts.consultationQuestion || opts.userText,
                consultedCodeTreeHash: codeTreeBefore,
              });
              const { message } = await appendTaskMessage(base, opts.taskId, {
                role: "system",
                text: report.summary,
                runId,
                harness: target.harness,
                model: target.model,
                effectiveModel: handle.effectiveModel,
                modelFallback: handle.modelFallback,
                stepsSummary,
                consultation: report,
              });
              latestMessageId = message.id;
            }
          } else if (opts.action === "review" && succeeded) {
            // ALWAYS bind the review report to the code snapshot captured before launching
            // the reviewer so mid-review edits accurately mark it stale / partial.
            const current =
              reviewPostObservation ??
              (await inspectTaskWorktree(base, opts.taskId, { fresh: true })
                .then((insp) => ({
                  codeTreeHash: insp.codeTreeHash ?? null,
                  baseHead: insp.baseHead ?? null,
                  currentBaseBranchHead: insp.currentBaseBranchHead ?? null,
                }))
                .catch(() => null));
            const report = parseReviewReportFromReply({
              replyText: finalReply,
              reviewerHarness: target.harness,
              reviewerModel: handle.effectiveModel || target.model,
              reviewedCodeTreeHash: codeTreeBefore,
              reviewedBaseBranchHead: baseBranchHeadBefore ?? null,
              reviewedCommit: headBefore ?? undefined,
              reviewerSessionId: capturedSessionId,
            });
            const pinned = initialRunRecord.reviewInput!;
            const snapshot = pinned.snapshot;
            const keys =
              launched.reviewMeta?.keys ??
              (snapshot ? { requirements: snapshot.requirements, scope: snapshot.scope } : reviewKeys(task, opts.userText ?? ""));
            const coverage: "full" | "partial" =
              launched.reviewMeta?.mode === "pinned" || snapshot
                ? launched.reviewCopy?.intact() && snapshot
                  ? snapshot.coverage
                  : "partial"
                : Boolean(
                      reviewPostObservation &&
                      codeTreeBefore &&
                      baseBranchHeadBefore &&
                      reviewPostObservation.codeTreeHash === codeTreeBefore &&
                      reviewPostObservation.currentBaseBranchHead === baseBranchHeadBefore,
                    )
                  ? "full"
                  : "partial";
            report.evidence = {
              dispatchSeq,
              baselineHead: pinned.baselineHead,
              requirements: keys.requirements,
              scope: keys.scope,
              coverage,
            };
            const { message, state: recorded } = await appendTaskMessage(base, opts.taskId, {
              role: "reviewer",
              ...(current
                ? {
                    reviewObservation: {
                      codeTreeHash: current.codeTreeHash ?? null,
                      baseHead: current.baseHead ?? null,
                      currentBaseBranchHead: current.currentBaseBranchHead ?? null,
                    },
                  }
                : {}),
              text: sanitizeOutput(formatReviewReportMarkdown(report), 256 * 1024).text,
              runId,
              harness: target.harness,
              model: target.model,
              effectiveModel: handle.effectiveModel,
              modelFallback: handle.modelFallback,
              stepsSummary,
              reviewReport: report,
            });
            latestMessageId = message.id;
            if (report.verdict === "block" && recorded.latestReview?.id === report.id) {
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
            let rewriteMediaText: ((markdown: string) => string) | undefined;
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
              rewriteMediaText = ingested.rewriteText;
              if (ingested.attachments.length > 0) {
                persistedAttachments = ingested.attachments;
              }
            } catch {
              // Best-effort media ingestion must never block persisting the assistant reply.
            }
            const normalizedQuestions = hibernation.hibernated
              ? normalizePersistedQuestions(hibernation.questions)
              : succeeded
                ? normalizePersistedQuestions(structuredQuestions)
                : [];
            const persistedQuestions = normalizedQuestions.length > 0 ? normalizedQuestions : undefined;
            if (
              opts.action === "plan" &&
              succeeded &&
              !persistedQuestions &&
              shouldPersistPlanReply(persistedReplyText, planHashBefore !== null)
            ) {
              const planHashAfter = computePlanHash(readTaskPlanMarkdown(base, opts.taskId));
              if (planHashAfter === planHashBefore) {
                try {
                  writeTaskPlanMarkdown(base, opts.taskId, persistedReplyText);
                } catch {
                  // Best-effort plan.md persistence on read-only Plan turns.
                }
              }
            }
            const persistedBlocks = buildMessageTimelineBlocks(
              recentTraceEvents,
              persistedReplyText,
              codeRoot,
              rewriteMediaText,
            );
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
              ...(persistedBlocks ? { blocks: persistedBlocks } : {}),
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
          if (opts.action === "summarize" || opts.action === "ask") {
            // Intentionally skipped: one-shot summarize and read-only /ask oracle runs never touch
            // lead providerSessions or task attention state.
          } else if ((succeeded || (hibernation.hibernated && hibernation.clean)) && capturedSessionId) {
            // Independent review runs never resume, so skip storing a dead cursor while still
            // preserving failure attention notifications below when a review fails.
            if (opts.action !== "review") {
              // On native `/compact`, only advance past the `/compact` message pair if there were
              // no intervening unsynced messages (e.g. independent `/review` or other-model replies).
              let effectiveSyncedMessageId = latestMessageId;
              if (opts.forceNativeCompact && existingCursor?.lastSyncedMessageId) {
                const postCompactTask = readTaskState(base, opts.taskId);
                const prevIdx = postCompactTask.messages.findIndex(
                  (m) => m.id === existingCursor.lastSyncedMessageId,
                );
                const compactUserIdx = opts.userMessageId
                  ? postCompactTask.messages.findIndex((m) => m.id === opts.userMessageId)
                  : -1;
                const hasInterveningMessages =
                  prevIdx === -1 || (compactUserIdx !== -1 && compactUserIdx > prevIdx + 1);
                if (hasInterveningMessages) {
                  effectiveSyncedMessageId = existingCursor.lastSyncedMessageId;
                }
              }
              await this.deps.sessions.commitCursorOnSuccess({
                root: base,
                taskId: opts.taskId,
                bucketKey,
                target,
                sessionId: capturedSessionId,
                latestMessageId: effectiveSyncedMessageId,
                runId,
                endedAt,
                dispatchSeq,
                afterCodeTreeHash,
                afterHead: afterSnapshotCommit ?? afterHead,
                afterBaseBranchHead: afterWorkspace?.currentBaseBranchHead ?? baseBranchHeadBefore ?? null,
                action: opts.action,
                outputLanguage,
                mcpSignature,
                reuseKey: input.reuseKey,
              });
            }
          } else if (!succeeded && !handle.cancelled && !hibernation.hibernated) {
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
          settledPostRun = true;

          // Prune superseded review snapshot refs & multi-MB manifests on open tasks
          // (retaining active runs, latest retryable failed run, and latest full reviewed commit).
          if (opts.action !== "summarize" && opts.action !== "ask" && !isGeneral) {
            try {
              pruneSupersededReviewArtifacts(base, opts.taskId);
            } catch {
              // Best-effort review artifact pruning.
            }
          }

          // Incrementally merge touched working-set files into task.compactedFiles in O(1)
          // and refresh deterministic living handoff archive (non-durable mirror, no fsync stall).
          if (opts.action !== "summarize" && opts.action !== "ask") {
            try {
              let latestTaskForHandoff = readTaskState(base, opts.taskId);
              const seedFiles =
                latestTaskForHandoff.compactedFiles === undefined || latestTaskForHandoff.compactedFiles === null
                  ? extractTraceFileOps(base, opts.taskId, null)
                  : latestTaskForHandoff.compactedFiles;
              const hasNewTouched =
                traceFinal.touchedFiles.modified.length > 0 ||
                traceFinal.touchedFiles.read.length > 0 ||
                (afterWorkspace?.changedFiles?.length ?? 0) > 0;
              if (
                hasNewTouched ||
                latestTaskForHandoff.compactedFiles === undefined ||
                latestTaskForHandoff.compactedFiles === null
              ) {
                const mergedFiles = mergeCompactedFileOps(seedFiles, {
                  modified: [...traceFinal.touchedFiles.modified, ...(afterWorkspace?.changedFiles ?? [])],
                  read: traceFinal.touchedFiles.read,
                });
                latestTaskForHandoff = await updateTaskMeta(base, opts.taskId, {
                  compactedFiles: mergedFiles,
                });
              }
              atomicWriteFile(
                taskHandoffPath(base, opts.taskId),
                buildLivingHandoffMarkdown({
                  projectRoot: base,
                  task: latestTaskForHandoff,
                  workspace: afterWorkspace,
                  recentCommands: traceFinal.recentCommands,
                }),
                { durable: false },
              );
            } catch {
              // Living handoff archive write is best-effort.
            }
          }

          // Zero-overhead passive check claiming: if the agent executed any configured check
          // commands that passed on the exact final `codeTreeHash`, silently claim them into
          // `task.latestChecks` BEFORE releasing busy state and emitting `run.ended` so clients
          // immediately observe the settled idle state and claimed checks in one fetch.
          let claimedSnap: TaskChecksSnapshot | null = null;
          if (succeeded && isCodingRun) {
            try {
              const verifiedResults = await launched.resolveReusableChecks(afterCodeTreeHash).catch(() => undefined);
              if (verifiedResults && verifiedResults.size > 0) {
                claimedSnap = await claimVerifiedTaskChecks(base, opts.taskId, verifiedResults, {
                  codeTreeHash: afterCodeTreeHash,
                  baseBranchHead: afterWorkspace?.currentBaseBranchHead ?? baseBranchHeadBefore ?? null,
                  changedFiles: afterWorkspace?.changedFiles,
                  diffStats: afterWorkspace?.diffStats,
                });
              }
            } catch {
              // Passive check claiming is best-effort and must never block turn settlement.
            }
            if (claimedSnap) {
              try {
                const postClaimTask = readTaskState(base, opts.taskId);
                atomicWriteFile(
                  taskHandoffPath(base, opts.taskId),
                  buildLivingHandoffMarkdown({
                    projectRoot: base,
                    task: postClaimTask,
                    workspace: afterWorkspace,
                    recentCommands: traceFinal.recentCommands,
                  }),
                  { durable: false },
                );
              } catch {
                // Living handoff archive write is best-effort.
              }
            }
          }

          // State-Before-Event: release in-memory run/pipeline busy flags BEFORE broadcasting
          // `run.ended` and `task.updated` so any client refetching task detail on `run.ended`
          // immediately observes `isRunning: false` unless a queued turn starts next.
          releaseRunBusyState();
          this.deps.emit({ type: "run.ended", root: base, taskId: opts.taskId, run: finalRecord, automation: opts.automation });
          this.deps.emit({ type: "task.updated", root: base, taskId: opts.taskId });
          settledUpdateEmitted = true;

          if (succeeded && isCodingRun && shouldNotifyReady) {
            const readyTaskTitle = readTaskState(base, opts.taskId).title || opts.taskId;
            const readyBody =
              claimedSnap && !claimedSnap.partial
                ? "本轮代码改动已完成，轮内已覆盖全部项目 Checks，可以查看 Diff、发起审查或直接合并交付。"
                : "本轮代码改动已完成，可以查看 Diff、按需运行 Checks / 审查或直接合并交付。";
            this.deps.emit({
              type: "task.attention",
              kind: "ready_to_deliver",
              root: base,
              taskId: opts.taskId,
              taskTitle: readyTaskTitle,
              title: "Mangosteen · 产码已完成，待审查或交付",
              body: readyBody,
              at: Date.now(),
            });
          }

          // A review retry or independent /ask oracle must not resume the lead queue or consume pending user messages.
          if (!opts.retry && opts.action !== "ask" && !handle.cancelled && !hibernation.hibernated) {
            await this.deps.drainNextQueuedTurn(base, opts.taskId);
            return;
          }
        } finally {
          releaseLockOnce();
          releaseWorkerOnce(false, "pipeline_finally");
          launched.reviewCopy?.dispose();
          releaseRunBusyState();
          if (!settledUpdateEmitted) {
            this.deps.emit({ type: "task.updated", root: base, taskId: opts.taskId });
          }
        }
      })
      .catch(async (err) => {
        clearInterval(watchdog);
        this.deps.elicitationBroker.clearRun(runId);
        releaseLockOnce();
        releaseWorkerOnce(false, "pipeline_catch");
        launched.reviewCopy?.dispose();
        const activeKey = `${base}::${opts.taskId}`;
        handle.status = "failed";
        handle.endedAt = Date.now();
        const stillExists = taskStillExists();
        if (stillExists) {
          try {
            atomicWriteFile(logPath, sanitizeOutput(handle.rawLog, MAX_RUN_LOG_BYTES).text);
          } catch {
            // Best-effort log flush.
          }
        }
        this.deps.supervisor.evictRun(runId, activeKey);
        this.deps.supervisor.removePipelineBusy(activeKey, runId);
        this.deps.supervisor.clearPipelinePhase(base, opts.taskId, runId);
        const msg = err instanceof Error ? err.message : String(err);
        if (stillExists && (!persistedFinalRun || !settledPostRun)) {
          await upsertTaskRun(base, opts.taskId, {
            ...(persistedFinalRecord ?? initialRunRecord),
            status: "failed",
            failureCategory: "execution_error",
            endedAt: handle.endedAt,
            errorSummary: msg,
          }).catch(() => {});
        }
        if (opts.action === "summarize") {
          this.deps.resolveSummaryWaiter(opts.summarizeToken, {
            succeeded: false,
            replyText: "",
            reason: msg,
          });
        } else if (opts.action !== "ask" && stillExists) {
          await updateTaskMeta(base, opts.taskId, { attentionReason: msg }).catch(() => {});
        }
        this.deps.emit({ type: "task.updated", root: base, taskId: opts.taskId });
        if (!opts.retry && opts.action !== "ask" && stillExists && !handle.cancelled) {
          await this.deps.drainNextQueuedTurn(base, opts.taskId).catch(() => {});
        }
      });
  }
}
