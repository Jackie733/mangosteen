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
}

export type ChannelCardPayload =
  | TasksCardPayload
  | ProjectsCardPayload
  | ModelsCardPayload
  | StatusCardPayload
  | ElicitationCardPayload
  | AttentionCardPayload
  | ResultCardPayload;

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
