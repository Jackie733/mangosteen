import {
  buildFallbackDeliveryText,
  composePrBody,
  getTaskDiff,
  makeRunId,
  readTaskState,
  resolveBaseBranchTipAsync,
} from "../../core/engine.ts";
import { canonicalRoot } from "../../core/fs.ts";
import type { DeliverySuggestResponse, ModelTarget } from "../../core/types.ts";
import { parseDeliverySuggestionFromReply } from "../prompt.ts";
import { resolveConversationTarget, resolveTargetVariant } from "../routing.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../types.ts";
import type { RunSupervisor } from "./run_supervisor.ts";
import {
  DELIVERY_SUMMARY_CACHE_MAX,
  DELIVERY_SUMMARY_TIMEOUT_MS,
  makeTaskKey,
  type DeliverySuggestionCacheEntry,
  type StartRunOptions,
  type SummaryCompletion,
} from "./types.ts";

/**
 * Generates commit/PR delivery text suggestions via one-shot read-only
 * `summarize` runs with fingerprint-keyed caching and deterministic fallback.
 */
export class DeliverySummarizer {
  private readonly summaryWaiters = new Map<string, (completion: SummaryCompletion) => void>();
  private readonly summaryRunIds = new Map<string, string>();
  private readonly cache = new Map<string, DeliverySuggestionCacheEntry>();

  constructor(
    private readonly deps: {
      supervisor: RunSupervisor;
      getHarnessesSnapshot: () => HarnessInfo[];
      getModelVisibility: () => HubModelVisibilityConfig | undefined;
      startRun: (opts: StartRunOptions) => Promise<string>;
      drainNextQueuedTurn: (root: string, taskId: string) => Promise<void>;
    },
  ) {}

  trackSummaryRun(token: string | undefined, runId: string): void {
    if (token) {
      this.summaryRunIds.set(token, runId);
    }
  }

  resolveWaiter(token: string | undefined, completion: SummaryCompletion): void {
    if (!token) return;
    const resolve = this.summaryWaiters.get(token);
    if (!resolve) return;
    this.summaryWaiters.delete(token);
    resolve(completion);
  }

  async summarizeDelivery(
    root: string,
    taskId: string,
    opts: { target?: ModelTarget; force?: boolean; timeoutMs?: number } = {},
  ): Promise<DeliverySuggestResponse> {
    const base = canonicalRoot(root);
    const diffRes = await getTaskDiff(base, taskId);
    const fingerprint = diffRes.observation.fingerprint;
    const state = readTaskState(base, taskId);
    const currentBaseBranchHead = state.worktree.enabled
      ? await resolveBaseBranchTipAsync(base, state.worktree.baseBranch, state.worktree.baseRef).catch(() => null)
      : null;
    const checksBaseDrifted = Boolean(
      currentBaseBranchHead &&
        state.latestChecks?.baseBranchHead &&
        state.latestChecks.baseBranchHead !== currentBaseBranchHead,
    );
    const reviewBaseDrifted = Boolean(
      currentBaseBranchHead &&
        state.latestReview?.reviewedBaseBranchHead &&
        state.latestReview.reviewedBaseBranchHead !== currentBaseBranchHead,
    );
    const verification = {
      ...(fingerprint && state.latestChecks?.codeTreeHash === fingerprint && !checksBaseDrifted
        ? {
            checks: state.latestChecks.results.map((r) => ({
              name: r.name,
              passed: r.passed,
              ...(r.skipped ? { skipped: true, ...(r.skipReason ? { skipReason: r.skipReason } : {}) } : {}),
              ...(r.cancelled ? { cancelled: true } : {}),
              ...(r.timedOut ? { timedOut: true } : {}),
            })),
          }
        : {}),
      ...(fingerprint && state.latestReview?.reviewedCodeTreeHash === fingerprint && !reviewBaseDrifted
        ? {
            review: {
              verdict: state.latestReview.verdict,
              ...(state.latestReview.summary ? { summary: state.latestReview.summary } : {}),
            },
          }
        : {}),
    };
    const fallback = buildFallbackDeliveryText({
      subject: diffRes.suggestedCommitMessage,
      files: diffRes.observation.files,
      diffStats: diffRes.diffStats,
      verification,
    });
    const fallbackResponse = (resolvedTarget?: ModelTarget, reason?: string): DeliverySuggestResponse => ({
      subject: fallback.subject,
      body: fallback.body,
      prBody: fallback.prBody,
      source: "fallback",
      fingerprint,
      ...(resolvedTarget ? { resolvedTarget } : {}),
      ...(reason ? { reason } : {}),
    });

    const harnesses = this.deps.getHarnessesSnapshot();
    const requestedTarget = opts.target ?? resolveConversationTarget(harnesses, state.runs, this.deps.getModelVisibility());
    const resolvedTarget = resolveTargetVariant(requestedTarget, harnesses);
    const targetKey = `${resolvedTarget.harness}::${resolvedTarget.model}::${resolvedTarget.reasoningEffort ?? ""}`;
    const cacheKey = `${base}::${taskId}`;

    if (!opts.force && fingerprint) {
      const cached = this.cache.get(cacheKey);
      if (cached && cached.fingerprint === fingerprint && cached.targetKey === targetKey) {
        return {
          subject: cached.subject,
          body: cached.body,
          // Rebuild prBody from this request's fresh verification signal.
          prBody: composePrBody({ body: cached.body, verification }),
          source: cached.source,
          fingerprint,
          ...(cached.model ? { model: cached.model } : {}),
          ...(cached.resolvedTarget ?? resolvedTarget ? { resolvedTarget: cached.resolvedTarget ?? resolvedTarget } : {}),
        };
      }
    }

    const taskKey = makeTaskKey(base, taskId);
    if (this.deps.supervisor.isTaskBusy(base, taskId)) {
      return fallbackResponse(resolvedTarget, "task_busy");
    }
    this.deps.supervisor.addPendingStart(taskKey);

    const token = makeRunId();
    let resolveWaiter!: (completion: SummaryCompletion) => void;
    const completionPromise = new Promise<SummaryCompletion>((resolve) => {
      resolveWaiter = resolve;
    });
    this.summaryWaiters.set(token, resolveWaiter);
    const summaryTimeout = new AbortController();
    const timeoutMs = opts.timeoutMs ?? DELIVERY_SUMMARY_TIMEOUT_MS;
    const startupTimeoutMs = Math.max(timeoutMs, 15_000);
    let runId: string | undefined;
    let resolveStartupAbort!: () => void;
    const startupAbortPromise = new Promise<never>((_resolve, reject) => {
      resolveStartupAbort = () => reject(new Error("summary_startup_timeout"));
    });
    // Prevent unhandled rejection if startupAbortPromise rejects after startRun already won.
    startupAbortPromise.catch(() => {});
    const triggerTimeout = () => {
      summaryTimeout.abort();
      const currentRunId = this.summaryRunIds.get(token) ?? runId;
      if (currentRunId) {
        this.deps.supervisor.abortRunningHandle(currentRunId);
      }
      this.resolveWaiter(token, { succeeded: false, replyText: "", timedOut: true, reason: "timeout" });
      resolveStartupAbort();
    };
    const startupTimer = setTimeout(triggerTimeout, startupTimeoutMs);
    startupTimer.unref?.();

    let summarizeStarted = false;
    try {
      const hasUsableHarness = harnesses.some((h) => h.installed && (h.defaultModel || h.models.length > 0));
      const harnessUsable = harnesses.some(
        (h) => h.id === resolvedTarget.harness && h.installed && (h.defaultModel || h.models.length > 0),
      );
      if (!hasUsableHarness || !harnessUsable) {
        clearTimeout(startupTimer);
        this.summaryWaiters.delete(token);
        return fallbackResponse(resolvedTarget, "no_usable_harness");
      }

      const startRunPromise = this.deps.startRun({
        root: base,
        taskId,
        action: "summarize",
        dispatchReason: "delivery_suggest",
        userText: "",
        runnerOverride: resolvedTarget,
        summarizeToken: token,
        summarySignal: summaryTimeout.signal,
      });
      try {
        runId = await Promise.race([startRunPromise, startupAbortPromise]);
      } catch (err) {
        clearTimeout(startupTimer);
        const timedOutDuringStart = err instanceof Error && err.message === "summary_startup_timeout";
        if (timedOutDuringStart) {
          // If a stalled startRun eventually resolves after we gave up, abort that late run immediately.
          void startRunPromise
            .then((lateRunId) => {
              if (lateRunId) this.deps.supervisor.abortRunningHandle(lateRunId);
            })
            .catch(() => {});
        }
        const failedRunId = this.summaryRunIds.get(token);
        this.summaryWaiters.delete(token);
        this.summaryRunIds.delete(token);
        if (failedRunId) {
          this.deps.supervisor.forceCleanupPartialRun(failedRunId, taskKey);
        }
        return fallbackResponse(resolvedTarget, timedOutDuringStart ? "timeout" : "run_start_failed");
      }
      clearTimeout(startupTimer);
      summarizeStarted = true;
      this.summaryRunIds.set(token, runId);
      if (summaryTimeout.signal.aborted) {
        this.deps.supervisor.abortRunningHandle(runId);
      }
    } finally {
      clearTimeout(startupTimer);
      this.deps.supervisor.removePendingStart(taskKey);
      if (!summarizeStarted) {
        await this.deps.drainNextQueuedTurn(base, taskId).catch(() => {});
      }
    }

    const timer = setTimeout(triggerTimeout, timeoutMs);
    timer.unref?.();

    let completion: SummaryCompletion;
    try {
      completion = await completionPromise;
    } finally {
      clearTimeout(timer);
      this.summaryWaiters.delete(token);
      this.summaryRunIds.delete(token);
    }

    if (!completion.succeeded) {
      return fallbackResponse(resolvedTarget, completion.reason ?? "run_failed");
    }

    const parsed = parseDeliverySuggestionFromReply({
      replyText: completion.replyText,
      fallbackSubject: fallback.subject,
    });
    if (!parsed || !parsed.subject) {
      return fallbackResponse(resolvedTarget, "unparseable_reply");
    }

    const suggestion: DeliverySuggestResponse = {
      subject: parsed.subject,
      body: parsed.body,
      prBody: composePrBody({ body: parsed.body, verification }),
      source: "model",
      model: resolvedTarget.model,
      resolvedTarget,
      fingerprint,
    };

    if (fingerprint) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, {
        fingerprint,
        targetKey,
        subject: suggestion.subject,
        body: suggestion.body,
        source: suggestion.source,
        model: suggestion.model,
        resolvedTarget: suggestion.resolvedTarget,
        createdAt: Date.now(),
      });
      while (this.cache.size > DELIVERY_SUMMARY_CACHE_MAX) {
        const oldest = this.cache.keys().next().value as string | undefined;
        if (!oldest) break;
        this.cache.delete(oldest);
      }
    }

    return suggestion;
  }
}
