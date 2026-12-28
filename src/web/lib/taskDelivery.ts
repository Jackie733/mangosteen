import type {
  ChangedFile,
  GitRemoteProvider,
  ProjectCheckCommand,
  ReviewVerdict,
  TaskBranchMode,
  TaskDeliveryState,
  TaskDetail,
  TaskDiffStats,
  TaskPrLink,
} from "../../core/types.ts";
import type { TaskDiffResponse } from "../api.ts";

export type DeliveryReviewStatus = "passed" | "none" | "stale" | "unverified" | "concern" | "block";

export type DeliveryChecksStatus = "unconfigured" | "not_run" | "partial" | "stale" | "failed" | "passed";

export type TaskDeliveryBarKind =
  | "hidden"
  | "ready"
  | "paused"
  | "pr_open"
  | "pr_closed"
  | "delivered_local"
  | "delivered_pr";

export interface TaskDeliveryViewInput {
  detail: TaskDetail | null;
  detailUpdatedAt: number;
  diffData: TaskDiffResponse | null | undefined;
  diffUpdatedAt: number;
  diffFailed: boolean;
  isRunning: boolean;
  waitingForUser: boolean;
  /** Whether the active project has at least one configured Check command. */
  checksConfigured?: boolean;
  /** Configured check commands on the active project, used to detect newly added or modified checks not covered by `latestChecks`. */
  configuredCheckCommands?: readonly Pick<ProjectCheckCommand, "id" | "command">[];
  /** True while manual Checks are running so the Delivery Bar remains visible instead of vanishing. */
  checksRunning?: boolean;
}

export interface TaskDeliveryViewModel {
  barKind: TaskDeliveryBarKind;
  visible: boolean;
  shouldPrefetchDiff: boolean;
  isClosed: boolean;
  isBusy: boolean;
  busyReason: "running" | "waiting" | null;
  hasWorktree: boolean;
  branchMode: TaskBranchMode;
  branchOwned: boolean;
  hasChanges: boolean;
  diffStats: TaskDiffStats;
  canDeliverLocal: boolean;
  canCommitBranch: boolean;
  canMergeToTarget: boolean;
  canCreateOrUpdatePr: boolean;
  hasOriginRemote: boolean;
  isPrUpdate: boolean;
  remoteProvider: GitRemoteProvider | null;
  remoteRepo: string | null;
  sourceBranch: string | null;
  targetBranch: string | null;
  currentCodeTreeHash: string | null;
  reviewStatus: DeliveryReviewStatus;
  latestReviewVerdict: ReviewVerdict | null;
  checksConfigured: boolean;
  checksStatus: DeliveryChecksStatus;
  checksVerifiedCount: number;
  checksApplicableCount: number;
  checksFailed: boolean;
  checksStale: boolean;
  checksBaseDrifted: boolean;
  reviewBaseDrifted: boolean;
  behindCommits: number;
  mainDirty: boolean;
  mainDirtyFilesCount: number;
  targetBranchCheckedOutIn: "main" | "other_worktree" | "none";
  targetWorktreeDirty: boolean;
  targetWorktreeDirtyFilesCount: number;
  remoteLoadFailed: boolean;
  primaryAction: "pr" | "merge" | "commit" | "view_pr" | null;
  pr: TaskPrLink | null;
  delivery: TaskDeliveryState | null;
}

export function formatTargetBranchLabel(targetBranch: string | null | undefined, fallback = "主干"): string {
  const clean = targetBranch?.trim();
  return clean ? clean : fallback;
}

export function hasDiffChanges(stats: TaskDiffStats | null | undefined): boolean {
  if (!stats) return false;
  return stats.filesChanged > 0 || stats.additions > 0 || stats.deletions > 0;
}

export function deriveTaskDeliveryView(input: TaskDeliveryViewInput): TaskDeliveryViewModel {
  const {
    detail,
    detailUpdatedAt,
    diffData,
    diffUpdatedAt,
    diffFailed,
    isRunning,
    waitingForUser,
    checksConfigured = false,
    configuredCheckCommands,
    checksRunning = false,
  } = input;
  if (!detail) {
    return {
      barKind: "hidden",
      visible: false,
      shouldPrefetchDiff: false,
      isClosed: false,
      isBusy: false,
      busyReason: null,
      hasWorktree: false,
      branchMode: "spawn",
      branchOwned: true,
      hasChanges: false,
      diffStats: { additions: 0, deletions: 0, filesChanged: 0 },
      canDeliverLocal: false,
      canCommitBranch: false,
      canMergeToTarget: false,
      canCreateOrUpdatePr: false,
      hasOriginRemote: false,
      isPrUpdate: false,
      remoteProvider: null,
      remoteRepo: null,
      sourceBranch: null,
      targetBranch: null,
      currentCodeTreeHash: null,
      reviewStatus: "none",
      latestReviewVerdict: null,
      checksConfigured: false,
      checksStatus: "unconfigured",
      checksVerifiedCount: 0,
      checksApplicableCount: 0,
      checksFailed: false,
      checksStale: false,
      checksBaseDrifted: false,
      reviewBaseDrifted: false,
      behindCommits: 0,
      mainDirty: false,
      mainDirtyFilesCount: 0,
      targetBranchCheckedOutIn: "none",
      targetWorktreeDirty: false,
      targetWorktreeDirtyFilesCount: 0,
      remoteLoadFailed: false,
      primaryAction: null,
      pr: null,
      delivery: null,
    };
  }

  const state = detail.state;
  const isClosed = state.status === "closed";
  const delivery = state.delivery ?? null;
  const pr = delivery?.pr ?? null;
  const hasWorktree = Boolean(state.worktree.enabled && state.worktree.path && state.worktree.branch);
  const branchMode: TaskBranchMode =
    diffData?.branchMode ??
    state.worktree.branchMode ??
    (state.worktree.enabled ? "spawn" : "main_dir");
  const branchOwned =
    diffData?.branchOwned ??
    (state.worktree.branchOwned !== undefined
      ? state.worktree.branchOwned
      : branchMode === "spawn");

  const effectiveRunning = !checksRunning && (isRunning || detail.isRunning || detail.derivedStatus === "running");
  const effectiveWaiting =
    waitingForUser ||
    detail.waitingElicitationCount > 0 ||
    Boolean(state.attentionReason) ||
    detail.derivedStatus === "needs_attention";
  const isBusy = effectiveRunning || effectiveWaiting;
  const busyReason: "running" | "waiting" | null = effectiveRunning
    ? "running"
    : effectiveWaiting
      ? "waiting"
      : null;

  const diffIsFresher = Boolean(diffData && diffUpdatedAt > 0 && diffUpdatedAt >= detailUpdatedAt);
  const diffStats = diffIsFresher && diffData ? diffData.diffStats : detail.diffStats;
  const hasChanges = hasDiffChanges(diffStats);

  const detailHash = detail.currentCodeTreeHash ?? null;
  const diffHash = diffData?.observation.fingerprint ?? null;
  const currentCodeTreeHash = isClosed
    ? null
    : diffIsFresher && diffHash
      ? diffHash
      : (detailHash ?? diffHash);

  const behindCommits = isClosed ? 0 : Math.max(0, detail.behindCommits ?? 0);
  const mainDirty = isClosed ? false : Boolean(diffData?.mainDirty);
  const mainDirtyFilesCount = isClosed ? 0 : Math.max(0, diffData?.mainDirtyFilesCount ?? 0);
  const targetBranchCheckedOutIn = isClosed ? "none" : (diffData?.targetBranchCheckedOutIn ?? "none");
  const targetWorktreeDirty = isClosed
    ? false
    : diffData?.targetWorktreeDirty !== undefined
      ? Boolean(diffData.targetWorktreeDirty)
      : mainDirty;
  const targetWorktreeDirtyFilesCount = isClosed
    ? 0
    : diffData?.targetWorktreeDirtyFilesCount !== undefined
      ? Math.max(0, diffData.targetWorktreeDirtyFilesCount)
      : mainDirtyFilesCount;
  const currentBaseBranchHead = isClosed ? null : (detail.currentBaseBranchHead ?? null);
  const latestReview = state.latestReview;
  const reviewedHash = latestReview?.reviewedCodeTreeHash ?? null;
  const reviewBaseDrifted = Boolean(
    !isClosed &&
      latestReview &&
      (detail.reviewBaseDrifted ||
        Boolean(
          currentBaseBranchHead &&
            latestReview.reviewedBaseBranchHead &&
            latestReview.reviewedBaseBranchHead !== currentBaseBranchHead,
        )),
  );
  let reviewStatus: DeliveryReviewStatus = detail.reviewStale ? "unverified" : "none";
  if (latestReview) {
    const closedStale = Boolean(
      isClosed &&
        ((delivery?.codeTreeHash && reviewedHash && delivery.codeTreeHash !== reviewedHash) ||
          (!delivery?.codeTreeHash &&
            state.runs.some(
              (r) => !r.rewound && r.codeChanged === true && (r.endedAt ?? r.startedAt) > latestReview.reviewedAt,
            ))),
    );
    const hashMismatch = Boolean(!isClosed && currentCodeTreeHash && reviewedHash && reviewedHash !== currentCodeTreeHash);
    const diffConfirmsCurrentMatch = Boolean(diffIsFresher && diffHash && reviewedHash && diffHash === reviewedHash);
    const stale =
      closedStale || (!isClosed && (hashMismatch || reviewBaseDrifted || (detail.reviewStale && !diffConfirmsCurrentMatch)));
    if (stale) {
      reviewStatus = "stale";
    } else if (latestReview.evidence?.coverage === "partial" || (!isClosed && (!reviewedHash || !currentCodeTreeHash))) {
      reviewStatus = "unverified";
    } else if (latestReview.verdict === "pass") {
      reviewStatus = "passed";
    } else if (latestReview.verdict === "block") {
      reviewStatus = "block";
    } else {
      reviewStatus = "concern";
    }
  }

  const latestChecks = state.latestChecks;
  const checksHash = latestChecks?.codeTreeHash ?? null;
  const checksHashMismatch = Boolean(!isClosed && latestChecks && currentCodeTreeHash && checksHash !== currentCodeTreeHash);
  const diffConfirmsChecksMatch = Boolean(diffIsFresher && diffHash && checksHash && diffHash === checksHash);
  const checksBaseDrifted = Boolean(
    !isClosed &&
      latestChecks &&
      (detail.checksBaseDrifted ||
        Boolean(
          currentBaseBranchHead &&
            latestChecks.baseBranchHead &&
            latestChecks.baseBranchHead !== currentBaseBranchHead,
        )),
  );
  const checksStale = Boolean(
    !isClosed &&
      latestChecks &&
      (checksHashMismatch || checksBaseDrifted || (detail.checksStale && !diffConfirmsChecksMatch)),
  );
  const checksFailed = Boolean(latestChecks && !latestChecks.allPassed);
  const checksVerifiedCount = latestChecks
    ? latestChecks.results.filter((r) => r.passed && !r.skipped && !r.cancelled).length
    : 0;
  const checksIdentityUnproven = Boolean(!isClosed && latestChecks && (!checksHash || !currentCodeTreeHash));
  const missingConfiguredChecks = Boolean(
    !isClosed &&
      latestChecks &&
      configuredCheckCommands &&
      configuredCheckCommands.length > 0 &&
      configuredCheckCommands.some((cmd) => {
        const match = latestChecks.results.find((r) => r.checkId === cmd.id);
        if (!match) return true;
        if (match.skipped) return false;
        return match.command.trim() !== cmd.command.trim();
      }),
  );
  const checksApplicableCount = latestChecks
    ? latestChecks.partial && typeof latestChecks.applicableCount === "number"
      ? Math.max(latestChecks.applicableCount, configuredCheckCommands?.length ?? 0)
      : missingConfiguredChecks && configuredCheckCommands
        ? configuredCheckCommands.length
        : latestChecks.results.filter((r) => !r.skipped).length
    : 0;
  const checksPartial = Boolean(
    latestChecks &&
      latestChecks.allPassed &&
      !checksStale &&
      !checksIdentityUnproven &&
      (latestChecks.partial || missingConfiguredChecks),
  );
  const effectiveChecksConfigured = checksConfigured || Boolean(configuredCheckCommands && configuredCheckCommands.length > 0);
  const hasAnyChecksContext = effectiveChecksConfigured || Boolean(latestChecks);
  const checksStatus: DeliveryChecksStatus = !hasAnyChecksContext
    ? "unconfigured"
    : !latestChecks
      ? "not_run"
      : checksFailed
        ? "failed"
        : checksStale || (!isClosed && !checksHash)
          ? "stale"
          : checksIdentityUnproven
            ? "not_run"
            : checksPartial
              ? "partial"
              : "passed";

  const remoteProvider = diffData?.remoteProvider ?? null;
  const remoteRepo = diffData?.remoteRepo ?? pr?.repo ?? null;
  const hasOriginRemote =
    diffData?.hasOriginRemote !== undefined
      ? Boolean(diffData.hasOriginRemote)
      : Boolean(remoteProvider);
  const sourceBranch = state.worktree.branch ?? diffData?.branch ?? pr?.headBranch ?? null;
  const targetBranch =
    diffData?.baseBranch ??
    state.worktree.baseBranch ??
    pr?.baseBranch ??
    delivery?.targetBranch ??
    null;

  const canDeliverLocal = !isClosed && hasWorktree && hasChanges;
  const canCommitBranch = canDeliverLocal && branchMode === "attach";
  const canMergeToTarget =
    canDeliverLocal && (branchMode !== "attach" || (Boolean(targetBranch) && targetBranch !== sourceBranch));
  const canCreateOrUpdatePr = canDeliverLocal && Boolean(remoteProvider);
  const isPrUpdate = Boolean(pr && pr.state === "open");

  const hasDeliveryCandidate =
    !isClosed &&
    hasWorktree &&
    (hasDiffChanges(detail.diffStats) || hasChanges || Boolean(pr && pr.state !== "merged"));
  const shouldPrefetchDiff = !isBusy && hasDeliveryCandidate;

  const remoteLoadFailed = Boolean(diffFailed && !diffData && canDeliverLocal && !isBusy);

  let barKind: TaskDeliveryBarKind = "hidden";
  let primaryAction: "pr" | "merge" | "commit" | "view_pr" | null = null;

  if (delivery?.mode === "local_merge" || (delivery?.mode === "branch_commit" && (isClosed || !hasChanges))) {
    barKind = "delivered_local";
  } else if (pr?.state === "merged") {
    barKind = "delivered_pr";
    primaryAction = "view_pr";
  } else if (pr?.state === "open") {
    barKind = isBusy ? "paused" : "pr_open";
    primaryAction = "view_pr";
  } else if (pr?.state === "closed") {
    barKind = isBusy ? "paused" : "pr_closed";
    if (!isBusy) {
      primaryAction = canCreateOrUpdatePr
        ? "pr"
        : canCommitBranch
          ? "commit"
          : canMergeToTarget
            ? "merge"
            : "view_pr";
    } else {
      primaryAction = "view_pr";
    }
  } else if (isClosed) {
    barKind = "hidden";
  } else if (isBusy) {
    barKind = "hidden";
  } else if (canDeliverLocal) {
    barKind = "ready";
    primaryAction = canCommitBranch ? "commit" : canCreateOrUpdatePr ? "pr" : "merge";
  }

  return {
    barKind,
    visible: barKind !== "hidden",
    shouldPrefetchDiff,
    isClosed,
    isBusy,
    busyReason,
    hasWorktree,
    branchMode,
    branchOwned,
    hasChanges,
    diffStats,
    canDeliverLocal,
    canCommitBranch,
    canMergeToTarget,
    canCreateOrUpdatePr,
    hasOriginRemote,
    isPrUpdate,
    remoteProvider,
    remoteRepo,
    sourceBranch,
    targetBranch,
    currentCodeTreeHash,
    reviewStatus,
    latestReviewVerdict: latestReview?.verdict ?? null,
    checksConfigured: effectiveChecksConfigured,
    checksStatus,
    checksVerifiedCount,
    checksApplicableCount,
    checksFailed,
    checksStale,
    checksBaseDrifted,
    reviewBaseDrifted,
    behindCommits,
    mainDirty,
    mainDirtyFilesCount,
    targetBranchCheckedOutIn,
    targetWorktreeDirty,
    targetWorktreeDirtyFilesCount,
    remoteLoadFailed,
    primaryAction,
    pr,
    delivery,
  };
}

export function buildDeterministicDeliveryDraft(input: {
  title: string;
  suggestedCommitMessage?: string | null;
  files?: ChangedFile[];
  fingerprint?: string | null;
  latestChecks?: TaskDetail["state"]["latestChecks"];
  latestReview?: TaskDetail["state"]["latestReview"];
  checksBaseDrifted?: boolean;
  reviewBaseDrifted?: boolean;
}): { subject: string; body: string; prBody: string } {
  const subject = input.suggestedCommitMessage || input.title;
  const body = (input.files ?? [])
    .slice(0, 8)
    .map((file) =>
      typeof file.additions === "number" || typeof file.deletions === "number"
        ? `- \`${file.path}\`（+${file.additions ?? 0}/-${file.deletions ?? 0}）`
        : `- \`${file.path}\``,
    )
    .join("\n");
  const fingerprint = input.fingerprint ?? null;
  const verificationLines: string[] = [];
  if (fingerprint && input.latestChecks?.codeTreeHash === fingerprint && !input.checksBaseDrifted) {
    for (const check of input.latestChecks.results) {
      const label = check.skipped
        ? `已跳过${check.skipReason ? `（${check.skipReason}）` : ""}`
        : check.cancelled
          ? "已取消"
          : check.timedOut
            ? "超时"
            : check.passed
              ? "通过"
              : "失败";
      verificationLines.push(`- ${check.name}：${label}`);
    }
  }
  if (fingerprint && input.latestReview?.reviewedCodeTreeHash === fingerprint && input.latestReview.evidence?.coverage !== "partial" && !input.reviewBaseDrifted) {
    verificationLines.push(
      `- 代码审查：${input.latestReview.verdict}${input.latestReview.summary ? `（${input.latestReview.summary}）` : ""}`,
    );
  }
  const prBody = `## 变更\n${body || "- 见 Diff"}${verificationLines.length ? `\n\n## 验证\n${verificationLines.join("\n")}` : ""}`;
  return { subject, body, prBody };
}

/**
 * Updates only the `## 验证` section of an existing PR body (preserving AI-generated
 * change summaries when checks complete after delivery text generation).
 */
export function mergeVerificationSectionIntoPrBody(existingPrBody: string, deterministicPrBody: string): string {
  const verMatch = /\n\n(## 验证\n[\s\S]*)$/.exec(deterministicPrBody);
  const nextVerification = verMatch?.[1]?.trim() ?? "";
  if (!nextVerification) return existingPrBody;
  const existingTrimmed = existingPrBody.trimEnd();
  if (!existingTrimmed) return deterministicPrBody;
  const existingHeadingRe = /(?:^|\n)## 验证\n[\s\S]*$/;
  if (existingHeadingRe.test(existingTrimmed)) {
    return existingTrimmed.replace(existingHeadingRe, (match) =>
      match.startsWith("\n") ? `\n${nextVerification}` : nextVerification,
    );
  }
  return `${existingTrimmed}\n\n${nextVerification}`;
}

export function formatDeliveryReviewBadge(status: DeliveryReviewStatus): {
  label: string;
  dialogNotice: string | null;
  variant: "success" | "secondary" | "warning" | "error";
} {
  switch (status) {
    case "passed":
      return {
        label: "审核通过",
        dialogNotice: null,
        variant: "success",
      };
    case "none":
      return {
        label: "未审核",
        dialogNotice: "尚未进行代码审查",
        variant: "secondary",
      };
    case "stale":
      return {
        label: "审核已过期",
        dialogNotice: "代码审查已过期",
        variant: "warning",
      };
    case "unverified":
      return {
        label: "无法确认当前审核",
        dialogNotice: "无法确认当前代码审查状态",
        variant: "warning",
      };
    case "concern":
      return {
        label: "审核有待处理发现",
        dialogNotice: "代码审查存在待处理发现",
        variant: "warning",
      };
    case "block":
      return {
        label: "审核有阻塞发现",
        dialogNotice: "代码审查存在阻塞发现",
        variant: "error",
      };
  }
}

export function formatRemoteProviderLabel(provider: GitRemoteProvider | null | undefined): string {
  if (provider === "github") return "GitHub";
  if (provider === "gitee") return "Gitee";
  return "远程";
}
