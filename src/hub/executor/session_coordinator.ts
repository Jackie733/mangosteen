import {
  allocateTaskDispatchSeq,
  markTaskProviderSessionUnhealthy,
  readTaskPlanMarkdown,
  updateTaskProviderSession,
} from "../../core/engine.ts";
import type {
  AgentAction,
  ModelTarget,
  ProviderSessionCursor,
  RunHandoffMode,
  TaskState,
} from "../../core/types.ts";
import { computePlanHash } from "../context_brief.ts";
import { providerSessionBucketKeys } from "../routing.ts";
import type { HarnessInfo } from "../types.ts";

export interface ResolvedSessionContext {
  sessionScope: "lead" | "review";
  bucketKey: string;
  existingCursor: ProviderSessionCursor | undefined;
  canResume: boolean;
  handoffMode: RunHandoffMode;
}

/**
 * Coordinates WB-26 provider session lookup, persisted task-level monotonic
 * dispatch sequencing (surviving Hub restarts), cursor watermarks, and
 * unhealthy-session invalidation.
 */
export class SessionCoordinator {
  async allocateDispatchSeq(root: string, taskId: string): Promise<number> {
    return allocateTaskDispatchSeq(root, taskId);
  }

  resolveSession(input: {
    task: TaskState;
    action: AgentAction;
    target: ModelTarget;
    harnesses: HarnessInfo[];
    forceFreshHandoff?: boolean;
  }): ResolvedSessionContext {
    const sessionScope = input.action === "review" ? "review" : "lead";
    const bucketKey = `${sessionScope}::${input.target.harness}::${input.target.model}`;
    const existingCursor = input.forceFreshHandoff
      ? undefined
      : providerSessionBucketKeys(sessionScope, input.target, input.harnesses)
          .map((key) => input.task.providerSessions[key])
          .find((cursor) => Boolean(cursor));
    const canResume = Boolean(
      existingCursor?.healthy &&
        existingCursor.sessionId &&
        input.action !== "review" &&
        input.action !== "summarize",
    );
    const handoffMode: RunHandoffMode = canResume
      ? "native_resume"
      : input.task.runs.length === 0
        ? "first_run"
        : "fresh_handoff";

    return {
      sessionScope,
      bucketKey,
      existingCursor,
      canResume,
      handoffMode,
    };
  }

  async commitCursorOnSuccess(input: {
    root: string;
    taskId: string;
    bucketKey: string;
    target: ModelTarget;
    sessionId: string;
    latestMessageId?: string;
    runId: string;
    endedAt: number;
    dispatchSeq: number;
    afterCodeTreeHash: string | null;
    afterHead: string | null;
    action: AgentAction;
  }): Promise<void> {
    const finalPlanHash = computePlanHash(readTaskPlanMarkdown(input.root, input.taskId));
    await updateTaskProviderSession(input.root, input.taskId, input.bucketKey, {
      harness: input.target.harness,
      model: input.target.model,
      sessionId: input.sessionId,
      lastSyncedMessageId: input.latestMessageId,
      lastSyncedRunId: input.runId,
      lastSyncedAt: input.endedAt,
      lastDispatchId: input.runId,
      dispatchSeq: input.dispatchSeq,
      healthy: true,
      lastSyncedPlanHash: finalPlanHash,
      lastSyncedCodeTreeHash: input.afterCodeTreeHash,
      lastSyncedHead: input.afterHead,
      lastSyncedMode: input.action === "plan" ? "plan" : "auto",
    });
  }

  async invalidateSession(root: string, taskId: string, bucketKey: string): Promise<void> {
    await markTaskProviderSessionUnhealthy(root, taskId, bucketKey);
  }
}
