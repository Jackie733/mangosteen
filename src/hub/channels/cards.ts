import type { HarnessId, ModelTarget, PendingElicitationItem, ReasoningEffort, TaskDerivedStatus } from "../../core/types.ts";

export interface TasksCardItem {
  index: number;
  projectId: string;
  taskId: string;
  workspaceName: string;
  title: string;
  status: TaskDerivedStatus;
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
  current: ModelTarget | null;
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
  isRunning: boolean;
  queuedCount: number;
  pendingElicitations: number;
  isFocus: boolean;
  modelLabel?: string;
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
  modelLabel?: string;
  body: string;
  images?: ResultCardImage[];
  openUrl?: string;
}

export interface ProgressCardPayload {
  type: "progress";
  projectId: string;
  workspaceName: string;
  taskId: string;
  title: string;
  index?: number;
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

export type ChannelCardPayload =
  | TasksCardPayload
  | ProjectsCardPayload
  | ModelsCardPayload
  | StatusCardPayload
  | ElicitationCardPayload
  | AttentionCardPayload
  | ResultCardPayload
  | ProgressCardPayload
  | DiffCardPayload
  | CloseConfirmCardPayload;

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
