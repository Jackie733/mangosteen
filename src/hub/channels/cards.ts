import type {
  GitRemoteProvider,
  HarnessId,
  ModelTarget,
  PendingElicitationItem,
  ReasoningEffort,
  ReviewVerdict,
  TaskBranchMode,
  TaskDerivedStatus,
  TaskInteractionMode,
} from "../../core/types.ts";
import type { ModelSlotScope } from "./router.ts";

export interface TasksCardItem {
  index: number;
  projectId: string;
  taskId: string;
  workspaceName: string;
  title: string;
  status: TaskDerivedStatus;
  mode?: TaskInteractionMode;
  isRunning: boolean;
  isFocus: boolean;
}

export interface TasksCardPayload {
  type: "tasks";
  items: TasksCardItem[];
}

export interface ProjectsCardItem {
  index: number;
  id: string;
  name: string;
  isGeneral: boolean;
  isDefault: boolean;
}

export interface ProjectsCardPayload {
  type: "projects";
  pendingProjectId: string | null;
  items: ProjectsCardItem[];
}

export interface ModelsCardItem {
  index: number;
  harness: HarnessId;
  harnessLabel: string;
  model: string;
  label: string;
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  effortLocked?: boolean;
}

export interface ModelsCardPayload {
  type: "models";
  nodeId?: string;
  nodeName?: string;
  scope?: ModelSlotScope;
  current: ModelTarget | null;
  leadCurrent?: ModelTarget | null;
  reviewCurrent?: ModelTarget | null;
  items: ModelsCardItem[];
}

export interface StatusCardPayload {
  type: "status";
  projectId: string;
  workspaceName: string;
  taskId: string;
  title: string;
  index?: number;
  status: TaskDerivedStatus;
  mode?: TaskInteractionMode;
  isGeneral?: boolean;
  hasPlan?: boolean;
  isRunning: boolean;
  queuedCount: number;
  pendingElicitations: number;
  isFocus: boolean;
  modelLabel?: string;
  reviewModelLabel?: string;
  preview?: string;
  heading?: string;
  openUrl?: string;
}

export interface ElicitationCardPayload {
  type: "elicitation";
  projectId: string;
  workspaceName: string;
  taskId: string;
  title: string;
  index?: number;
  item: PendingElicitationItem;
  resolvedStatus?: "accepted" | "cancelled" | "declined";
  resolvedSummary?: string;
  openUrl?: string;
}

export interface AttentionCardPayload {
  type: "attention";
  projectId: string;
  workspaceName: string;
  taskId: string;
  title: string;
  index?: number;
  kind: string;
  alertTitle: string;
  body?: string;
  isFocus: boolean;
  isGeneral?: boolean;
  openUrl?: string;
}

export interface ResultCardImage {
  imageKey: string;
  caption?: string;
}

export interface ResultCardPayload {
  type: "result";
  projectId: string;
  workspaceName: string;
  taskId: string;
  title: string;
  index?: number;
  status: "succeeded" | "failed" | "cancelled";
  action?: "turn" | "plan" | "review";
  mode?: TaskInteractionMode;
  isGeneral?: boolean;
  hasChanges?: boolean;
  reviewVerdict?: ReviewVerdict;
  reviewFindingsCount?: number;
  modelLabel?: string;
  body: string;
  images?: ResultCardImage[];
  openUrl?: string;
}

export interface PlanCardPayload {
  type: "plan";
  projectId: string;
  workspaceName: string;
  taskId: string;
  title: string;
  index?: number;
  heading?: string;
  mode: TaskInteractionMode;
  isGeneral?: boolean;
  hasPlan: boolean;
  modelLabel?: string;
  note?: string;
  body: string;
  outline?: string[];
  truncated?: boolean;
  totalChars?: number;
  openUrl?: string;
}

export interface DeliverCardPayload {
  type: "deliver";
  projectId: string;
  workspaceName: string;
  taskId: string;
  title: string;
  index?: number;
  phase: "confirm" | "submitting" | "succeeded" | "partial_push_failed" | "failed" | "cancelled";
  mode: "merge" | "commit" | "pr";
  branchMode?: TaskBranchMode;
  branch?: string | null;
  baseBranch?: string | null;
  targetBranch?: string | null;
  targetBranchCheckedOutIn?: "main" | "other_worktree" | "none";
  filesChanged: number;
  additions: number;
  deletions: number;
  behindCommits?: number;
  mainDirty?: boolean;
  mainDirtyFilesCount?: number;
  targetWorktreeDirty?: boolean;
  targetWorktreeDirtyFilesCount?: number;
  hasOriginRemote?: boolean;
  remoteProvider?: GitRemoteProvider | null;
  remoteRepo?: string | null;
  checksSummary?: string;
  reviewSummary?: string;
  commitMessage: string;
  /** Exact delivered commit hash bound to push/retry actions so stale cards cannot publish newer WIP commits. */
  commitHash?: string;
  suggestedByAi?: boolean;
  existingPr?: { number: number; url: string; state: string; title?: string } | null;
  naturalIntentHint?: string;
  escapeToken?: string;
  submittingTitle?: string;
  statusMessage?: string;
  canPushAfterMerge?: boolean;
  canSyncPr?: boolean;
  conflictDetected?: boolean;
  mainDirtyDetected?: boolean;
  prUrl?: string;
  openUrl?: string;
}

export interface ProgressCardPayload {
  type: "progress";
  projectId: string;
  workspaceName: string;
  taskId: string;
  title: string;
  index?: number;
  kind?: "run" | "checks";
  mode?: TaskInteractionMode;
  phase: "running" | "succeeded" | "failed" | "cancelled";
  stageText: string;
  note?: string;
  modelLabel?: string;
  toolCount?: number;
  elapsedSec?: number;
  openUrl?: string;
}

export interface DiffCardFileItem {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface DiffCardPayload {
  type: "diff";
  projectId: string;
  workspaceName: string;
  taskId: string;
  title: string;
  index?: number;
  branch?: string | null;
  baseBranch?: string | null;
  filesChanged: number;
  additions: number;
  deletions: number;
  files: DiffCardFileItem[];
  truncatedCount?: number;
  openUrl?: string;
}

export interface CloseConfirmCardPayload {
  type: "close_confirm";
  projectId: string;
  workspaceName: string;
  taskId: string;
  title: string;
  index?: number;
  message: string;
  resolvedSummary?: string;
  openUrl?: string;
}

export interface PromoteCardProjectItem {
  index: number;
  id: string;
  name: string;
  online: boolean;
}

export interface PromoteCardPreviousItem {
  projectId: string;
  projectName: string;
  taskId: string;
  taskTitle: string;
}

export interface PromoteCardPayload {
  type: "promote";
  sourceProjectId: string;
  sourceTaskId: string;
  workspaceName: string;
  title: string;
  index?: number;
  phase: "select" | "submitting" | "succeeded" | "failed" | "cancelled";
  closeSource: boolean;
  sourceCloseNote?: string;
  carrySummary?: string[];
  previousPromotions?: PromoteCardPreviousItem[];
  projects: PromoteCardProjectItem[];
  targetProjectId?: string;
  targetProjectName?: string;
  targetTaskId?: string;
  targetTaskTitle?: string;
  targetHasPlan?: boolean;
  statusMessage?: string;
  openUrl?: string;
}

export type ChannelCardPayload =
  | TasksCardPayload
  | ProjectsCardPayload
  | ModelsCardPayload
  | StatusCardPayload
  | ElicitationCardPayload
  | AttentionCardPayload
  | ResultCardPayload
  | PlanCardPayload
  | DeliverCardPayload
  | ProgressCardPayload
  | DiffCardPayload
  | CloseConfirmCardPayload
  | PromoteCardPayload;

export interface ChannelOutboundMessage {
  /** Plain-text representation used as fallback and by non-card transports. */
  text: string;
  /** Optional rich interactive card payload for card-capable transports (e.g. Feishu). */
  card?: ChannelCardPayload;
}

export interface ChannelCardActionResult {
  toast: {
    type: "success" | "info" | "warning" | "error";
    content: string;
  };
  /** When returned, replaces the card in place. */
  card?: ChannelCardPayload;
}
