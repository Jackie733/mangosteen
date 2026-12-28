import {
  allocateTaskDispatchSeq,
  markTaskProviderSessionUnhealthy,
  readTaskPlanMarkdown,
  updateTaskProviderSession,
} from "../../core/engine.ts";
import type {
  AgentAction,
  ModelTarget,
  OutputLanguage,
  ProviderSessionCursor,
  RunHandoffMode,
  TaskState,
} from "../../core/types.ts";
import { computePlanHash } from "../context_brief.ts";
import { providerSessionBucketKeys, resolveSessionRuntimeBucket } from "../routing.ts";
import type { HarnessInfo } from "../types.ts";

export interface ResolvedSessionContext {
  sessionScope: "lead" | "review";
  bucketKey: string;
  /** Actual persisted key matched in `task.providerSessions` (may be a legacy pre-isolation key). */
  matchedBucketKey?: string;
  existingCursor: ProviderSessionCursor | undefined;
  canResume: boolean;
  /** True when `canResume` was authorized solely by a one-shot live ACP Auto -> Plan transition. */
  warmSwitchResume: boolean;
  handoffMode: RunHandoffMode;
  handoffReason: string;
}

/**
 * Coordinates provider session lookup, persisted task-level monotonic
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
    reuseKey?: string;
    warmSwitchFromReuseKey?: string;
  }): ResolvedSessionContext {
    const sessionScope = input.action === "review" || input.action === "ask" ? "review" : "lead";
    const bucketKey = `${sessionScope}::${resolveSessionRuntimeBucket(input.target)}`;
    let matchedBucketKey: string | undefined;
    let matchedCursor: ProviderSessionCursor | undefined;
    for (const key of providerSessionBucketKeys(sessionScope, input.target, input.harnesses)) {
      const cursor = input.task.providerSessions[key];
      if (cursor) {
        matchedBucketKey = key;
        matchedCursor = cursor;
        break;
      }
    }
    const directCompatible = !!input.reuseKey && matchedCursor?.reuseKey === input.reuseKey;
    const warmSwitchCompatible = Boolean(
      !directCompatible &&
        input.reuseKey &&
        input.warmSwitchFromReuseKey &&
        matchedCursor?.reuseKey === input.warmSwitchFromReuseKey &&
        matchedCursor?.lastSyncedMode === "auto",
    );
    const compatible = directCompatible || warmSwitchCompatible;
    const existingCursor = !input.forceFreshHandoff && compatible ? matchedCursor : undefined;
    const canResume = Boolean(
      existingCursor?.healthy &&
        existingCursor.sessionId &&
        input.action !== "review" &&
        input.action !== "ask" &&
        input.action !== "summarize",
    );
    const warmSwitchResume = Boolean(canResume && warmSwitchCompatible);
    const hasCompactedSummary = Boolean(input.task.compactedSummary?.trim());
    const hasPromotedSummary = hasCompactedSummary && !input.task.compactedUpToMessageId;
    const activeRuns = input.task.runs.filter((r) => !r.rewound);
    const handoffMode: RunHandoffMode = canResume
      ? "native_resume"
      : activeRuns.length === 0 && !hasCompactedSummary
        ? "first_run"
        : "fresh_handoff";

    let handoffReason: string;
    if (input.action === "review") {
      handoffReason = "独立代码审查：每次均以干净只读会话执行";
    } else if (input.action === "ask") {
      handoffReason = "跨模型只读会诊：独立一次性只读会话";
    } else if (input.action === "summarize") {
      handoffReason = "交付摘要提取：一次性只读会话";
    } else if (canResume) {
      handoffReason = "原生续聊：命中已有健康会话游标，按四水印增量注入";
    } else if (handoffMode === "first_run") {
      handoffReason = "首次运行：新建会话并注入基础工作区上下文";
    } else if (input.forceFreshHandoff) {
      handoffReason = "新建会话：强制触发 Fresh Handoff（二次自愈或过期降级）";
    } else if (matchedCursor && !compatible) {
      handoffReason = "新建会话：运行环境、目录、工具或权限已变化，或旧会话缺少兼容性记录";
    } else if (matchedCursor && !matchedCursor.healthy) {
      handoffReason = "新建会话：原生会话已失效，降级为 Hot Brief + handoff.md 交接";
    } else if (activeRuns.length === 0 && hasPromotedSummary) {
      handoffReason = "新建会话：已继承通用会话讨论摘要，基于 Hot Brief + handoff.md 启动";
    } else if (hasCompactedSummary && Object.keys(input.task.providerSessions).length === 0) {
      handoffReason = "新建会话：已执行 /compact 压缩，基于紧凑摘要重建上下文";
    } else {
      const prevLeadRun = [...activeRuns].reverse().find((r) => r.action === "turn" || r.action === "plan");
      if (
        prevLeadRun &&
        resolveSessionRuntimeBucket({ harness: prevLeadRun.harness, model: prevLeadRun.model }) !==
          resolveSessionRuntimeBucket(input.target)
      ) {
        handoffReason = `新建会话：跨引擎切换（${prevLeadRun.harness}/${prevLeadRun.model} → ${input.target.harness}/${input.target.model}），注入 Hot Brief + handoff.md`;
      } else {
        handoffReason = "新建会话：当前运行时尚无健康原生游标，注入 Hot Brief + handoff.md 交接";
      }
    }

    return {
      sessionScope,
      bucketKey,
      ...(matchedBucketKey ? { matchedBucketKey } : {}),
      existingCursor,
      canResume,
      warmSwitchResume,
      handoffMode,
      handoffReason,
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
    afterBaseBranchHead?: string | null;
    action: AgentAction;
    outputLanguage?: OutputLanguage;
    mcpSignature?: string;
    reuseKey?: string;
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
      ...(input.afterBaseBranchHead !== undefined
        ? { lastSyncedBaseBranchHead: input.afterBaseBranchHead }
        : {}),
      lastSyncedMode: input.action === "plan" ? "plan" : "auto",
      ...(input.outputLanguage ? { lastSyncedOutputLanguage: input.outputLanguage } : {}),
      reuseKey: input.reuseKey,
      lastSyncedMcpSignature: input.mcpSignature || null,
    });
  }

  async invalidateSession(
    root: string,
    taskId: string,
    bucketKey: string,
    matchedBucketKey?: string,
  ): Promise<void> {
    await markTaskProviderSessionUnhealthy(root, taskId, bucketKey);
    if (matchedBucketKey && matchedBucketKey !== bucketKey) {
      await markTaskProviderSessionUnhealthy(root, taskId, matchedBucketKey);
    }
  }
}
