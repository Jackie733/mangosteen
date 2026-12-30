import type { TaskDeliveryState, TaskDiffStats } from "./git.ts";
import type { GitRemoteProvider, ModelTarget } from "./project.ts";
import type { ReviewReport } from "./review.ts";
import type { AgentRunRecord, ElicitationField, ProviderSessionCursor } from "./runs.ts";
import type { AttachmentMeta, SCHEMA_VERSION } from "./shared.ts";

export const TASK_STATUSES = ["open", "closed"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_TITLE_SOURCES = ["default", "derived", "harness", "user"] as const;
export type TaskTitleSource = (typeof TASK_TITLE_SOURCES)[number];

export const TASK_INTERACTION_MODES = ["auto", "plan"] as const;
export type TaskInteractionMode = (typeof TASK_INTERACTION_MODES)[number];

export const TASK_BRANCH_MODES = ["spawn", "attach", "main_dir"] as const;
export type TaskBranchMode = (typeof TASK_BRANCH_MODES)[number];

export const TASK_WORKTREE_SETUP_STATUSES = ["pending", "ok", "failed", "skipped"] as const;
export type TaskWorktreeSetupStatus = (typeof TASK_WORKTREE_SETUP_STATUSES)[number];

export const BRANCH_REF_SOURCES = ["local", "remote"] as const;
export type BranchRefSource = (typeof BRANCH_REF_SOURCES)[number];

export const TASK_TIERS = ["standard", "sota"] as const;
export type TaskTier = (typeof TASK_TIERS)[number];

export const TASK_DERIVED_STATUSES = [
  "needs_attention",
  "running",
  "checks_failed",
  "review_concern",
  "ready_to_deliver",
  "idle",
  "closed",
] as const;
export type TaskDerivedStatus = (typeof TASK_DERIVED_STATUSES)[number];

export const SLASH_COMMANDS = ["plan", "review", "check", "compact", "ask"] as const;
export type SlashCommandKind = (typeof SLASH_COMMANDS)[number];

export interface ConsultationRecommendation {
  id: string;
  title: string;
  detail?: string;
  files?: string[];
}

export interface TaskConsultationReport {
  id: string;
  oracleHarness: string;
  oracleModel: string;
  question: string;
  summary: string;
  markdown: string;
  recommendations?: ConsultationRecommendation[];
  consultedCodeTreeHash?: string | null;
  consultedAt: number;
}

export type TaskMessageRole = "user" | "assistant" | "reviewer" | "system";

export interface TaskFileMention {
  path: string;
  startLine?: number;
  endLine?: number;
}

export const MAX_PASTE_BLOCKS = 16;

export interface TaskPasteBlock {
  start: number;
  end: number;
  lineCount: number;
  kind?: "code" | "text";
}

export interface TaskPasteBlockHint {
  length: number;
  prefix: string;
  sha256: string;
  lineCount: number;
  kind?: "code" | "text";
}

export interface TaskMessageStepSummary {
  thinkingMs?: number;
  readFiles: number;
  editedFiles: string[];
  /** Total count of distinct files edited during this run (may exceed persisted preview array when huge). */
  editedFilesCount?: number;
  commandsRun: number;
  commandsFailed: number;
  totalTools: number;
}

export type TaskMessageBlock =
  | {
      kind: "steps";
      summary: TaskMessageStepSummary;
    }
  | {
      kind: "prose";
      text: string;
      /** True for brief pre-tool transitional commentary surfaced chronologically outside collapsible steps (excluded from `msg.text`). */
      commentary?: boolean;
    }
  | {
      kind: "question";
      callId: string;
      title: string;
      answerSummary?: string;
      durationMs?: number;
    };

export const TASK_REWIND_MODES = ["conversation_and_code", "conversation_only", "code_only"] as const;
export type TaskRewindMode = (typeof TASK_REWIND_MODES)[number];

export interface TaskMessageCheckpoint {
  /** Git commit OID of exact working tree state before this turn (may be a pinned snapshot commit). */
  gitCommit?: string | null;
  /** Actual branch HEAD OID before this turn (used to restore dirty edits unstaged when gitCommit !== baseHead). */
  baseHead?: string | null;
  /** Task's persisted `worktree.baseHead` (upstream/attach baseline OID) at checkpoint time so rewinding across sync restores it. */
  worktreeBaseHead?: string | null;
  /** Git commit/tree OID of the staged index when staged contents differed from HEAD (preserves staged vs unstaged split). */
  indexTree?: string | null;
  /** Pinned git ref name keeping snapshot objects reachable until garbage-collected. */
  refName?: string | null;
  /** Deterministic content-tree hash at checkpoint time. */
  codeTreeHash?: string | null;
  /** SHA-256 of plan.md snapshot (null means plan.md did not exist). */
  planHash?: string | null;
  capturedAt: number;
}

export interface TaskRewindAffectedFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface TaskRewindPreview {
  messageId: string;
  messageText: string;
  messagesToRemove: number;
  canRestoreCode: boolean;
  codeChangesDetected: boolean;
  planChangesDetected: boolean;
  affectedFiles: TaskRewindAffectedFile[];
  diffStats: TaskDiffStats;
  hasDelivery: boolean;
  hasOpenPr: boolean;
  isGeneral: boolean;
  checkpointKind: "exact" | "inferred" | "none";
}

export interface TaskRewindResult {
  backupId: string;
  mode: TaskRewindMode;
  removedMessages: number;
  restoredCode: boolean;
  restoredPlan: boolean;
  restoredMessage: TaskMessage;
  diffStats: TaskDiffStats;
}

export const CHECK_OUTCOMES = ["passed", "failed", "skipped", "timed_out", "cancelled"] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

export interface TaskCheckResult {
  id: string;
  checkId: string;
  name: string;
  command: string;
  passed: boolean;
  outcome?: CheckOutcome;
  skipped?: boolean;
  skipReason?: string;
  cancelled?: boolean;
  /** True when the passing result was transparently reused from an identical command executed during the coding run on the exact same codeTreeHash. */
  reusedFromRun?: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputPreview: string;
  logPath: string;
  ranAt: number;
}

export interface TaskChecksSnapshot {
  id: string;
  ranAt: number;
  codeTreeHash: string | null;
  /** Base branch tip commit hash captured when checks executed (for OCC baseline drift detection). */
  baseBranchHead?: string | null;
  allPassed: boolean;
  /** True when snapshot only covers a subset of applicable project checks passively claimed from a coding run. */
  partial?: boolean;
  /** Total number of applicable (non-skipped) project checks when `partial` is true. */
  applicableCount?: number;
  results: TaskCheckResult[];
}

export interface TaskMessage {
  /** One durable entry per restricted request. Never a lead turn or a provider session. */
  delegation?: {
    kind: "research" | "review";
    status: "running" | "succeeded" | "failed" | "cancelled";
    delegatedByRunId: string;
    sourceMessageId: string;
    dispatchSeq: number;
    commit: string;
    tree: string;
    baseline: string;
    tip: string;
    files: string[];
    objective: string;
    evidence?: string;
    decision?: string;
    deliveredToRunId?: string;
    deliveryAttemptRunId?: string;
    hubPid?: number;
    hubBootId?: string;
    needsVerification?: boolean;
  };
  id: string;
  role: TaskMessageRole;
  at: number;
  text: string;
  mode?: TaskInteractionMode;
  runId?: string;
  harness?: string;
  model?: string;
  effectiveModel?: string;
  modelFallback?: boolean;
  attachments?: AttachmentMeta[];
  mentions?: TaskFileMention[];
  pasteBlocks?: TaskPasteBlock[];
  slashCommand?: SlashCommandKind;
  skillName?: string;
  stepsSummary?: TaskMessageStepSummary;
  /** Optional chronological semantic blocks persisted when a turn contains substantial mid-turn prose or answered questions. */
  blocks?: TaskMessageBlock[];
  checkpoint?: TaskMessageCheckpoint;
  reviewReport?: ReviewReport;
  consultation?: TaskConsultationReport;
  checksSnapshot?: TaskChecksSnapshot;
  /** Persisted structured follow-up questions emitted by non-blocking turns (e.g. Codex async `agentMessage.questions`). */
  questions?: ElicitationField[];
}

export interface QueuedTurn {
  id: string;
  createdAt: number;
  text: string;
  mode: TaskInteractionMode;
  attachments?: AttachmentMeta[];
  mentions?: TaskFileMention[];
  pasteBlocks?: TaskPasteBlock[];
  runnerOverride?: ModelTarget;
  slashCommand?: SlashCommandKind;
  skillName?: string;
}

export interface TaskWorktreeState {
  enabled: boolean;
  /** Execution mode: spawn a task/* branch, attach an existing branch in worktree, or run in main_dir. */
  branchMode?: TaskBranchMode;
  /**
   * Whether the branch ref is owned and ephemeral to this task.
   * - spawn mode (`task/<shortId>`): true
   * - attach / main_dir mode: false (auto-cleanup/close/recycle must never delete the branch ref).
   */
  branchOwned?: boolean;
  path: string | null;
  branch: string | null;
  baseBranch: string | null;
  /** Exact baseline ref locked on task creation (e.g. `refs/heads/release/2.x` or `refs/remotes/origin/release/2.x`). */
  baseRef?: string | null;
  baseHead: string | null;
  setupStatus?: "pending" | "ok" | "failed" | "skipped";
  setupError?: string;
  copiedFiles?: string[];
  recycledAt?: number;
}

export interface TaskCompactedFileSet {
  modified: string[];
  read: string[];
}

export interface TaskPromotionRecord {
  projectId: string;
  projectName: string;
  taskId: string;
  taskTitle: string;
  promotedAt: number;
  /** Optional target Desktop device profile ID when promoted across distinct Hubs. */
  profileId?: string;
}

export const TASK_HANDOFF_ORIGIN_MODES = ["base", "current_branch", "current_state"] as const;
export type TaskHandoffOriginMode = (typeof TASK_HANDOFF_ORIGIN_MODES)[number];

export interface TaskHandoffOrigin {
  taskId: string;
  taskTitle: string;
  branch?: string | null;
  handedOffAt: number;
  originMode: TaskHandoffOriginMode;
}

export interface TaskHandoffTarget {
  taskId: string;
  taskTitle: string;
  handedOffAt: number;
}

export interface TaskState {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  title: string;
  /** Origin of `title` so harness-native auto-titles never overwrite user edits. */
  titleSource?: TaskTitleSource;
  status: TaskStatus;
  pinned?: boolean;
  revision: number;
  mode: TaskInteractionMode;
  tier: TaskTier;
  worktree: TaskWorktreeState;
  messages: TaskMessage[];
  queuedTurns: QueuedTurn[];
  runs: AgentRunRecord[];
  providerSessions: Record<string, ProviderSessionCursor>;
  /** Persisted monotonic dispatch sequence for session cursor fencing across Hub restarts. */
  nextDispatchSeq?: number;
  latestChecks: TaskChecksSnapshot | null;
  latestReview: ReviewReport | null;
  delivery: TaskDeliveryState | null;
  attachments: AttachmentMeta[];
  /** Non-null when auto-heal exhausted or a run failed and needs human attention. */
  attentionReason?: string | null;
  /** Compact summary generated by /compact to seed the next fresh session. */
  compactedSummary?: string | null;
  /** Message ID covered by the latest /compact (inclusive), preventing pre-compaction messages from being re-injected. */
  compactedUpToMessageId?: string | null;
  /** Modified/read file sets carried across successive /compact boundaries. */
  compactedFiles?: TaskCompactedFileSet | null;
  /** Project tasks created by promoting this general conversation. */
  promotedTo?: TaskPromotionRecord[];
  /** Source task from which this task was handed off / forked. */
  handedOffFrom?: TaskHandoffOrigin;
  /** Downstream tasks created by handing off from this task (capped at 50). */
  handedOffTo?: TaskHandoffTarget[];
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
}

export interface TaskPrSummary {
  provider: GitRemoteProvider;
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
  ciStatus?: "pending" | "success" | "failure" | "neutral" | null;
}

export interface TaskIndexEntry {
  id: string;
  title: string;
  status: TaskStatus;
  pinned?: boolean;
  mode?: TaskInteractionMode;
  tier: TaskTier;
  branch: string | null;
  baseBranch?: string | null;
  branchMode?: TaskBranchMode;
  worktreePath: string | null;
  hasPlan: boolean;
  messageCount: number;
  queuedCount: number;
  checksAllPassed: boolean | null;
  reviewVerdict: "pass" | "concern" | "block" | null;
  hasDelivery: boolean;
  /** Lightweight PR summary for sidebar display without reading task.json. */
  pr?: TaskPrSummary | null;
  /** True when an open-PR task has local code changes after the latest PR delivery. */
  hasUndeliveredChanges?: boolean;
  /** Last observed worktree codeTreeHash cached on index so metadata writes keep stale checks/review accurate. */
  observedCodeTreeHash?: string | null;
  /** Last observed base branch head commit hash cached on index for base-drift staleness consistency. */
  observedBaseBranchHead?: string | null;
  observedBaselineHead?: string | null;
  attentionReason: string | null;
  /** True when the open task's latest assistant message carries unanswered structured questions. */
  hasPendingQuestions?: boolean;
  diffStats: TaskDiffStats;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
}

export interface TaskIndexFile {
  schemaVersion: typeof SCHEMA_VERSION;
  tasks: TaskIndexEntry[];
}

export interface TaskSummary extends TaskIndexEntry {
  derivedStatus: TaskDerivedStatus;
  isRunning: boolean;
  waitingElicitationCount: number;
}

export interface TaskDetail {
  recoveryTarget?: ModelTarget | null;
  /** Transient UI hint for failed native-sandbox reviews. The executor rechecks on launch. */
  nativeReviewTargets?: ModelTarget[];
  state: TaskState;
  derivedStatus: TaskDerivedStatus;
  planMarkdown: string | null;
  diffStats: TaskDiffStats;
  checksStale: boolean;
  reviewStale: boolean;
  /** True when latest checks ran against an older base branch tip than the current base branch head. */
  checksBaseDrifted?: boolean;
  /** True when latest review ran against an older base branch tip than the current base branch head. */
  reviewBaseDrifted?: boolean;
  /** Number of commits the task worktree is behind its base branch tip (0 when up-to-date or closed). */
  behindCommits?: number;
  /** Current tip commit hash of the task's base branch (null when unavailable or closed). */
  currentBaseBranchHead?: string | null;
  currentCodeTreeHash: string | null;
  isRunning: boolean;
  waitingElicitationCount: number;
}

export interface DiscoveredSkill {
  name: string;
  description: string;
  path: string;
  source: "project" | "user";
}
