import type { PendingElicitationItem, TaskDerivedStatus } from "../../core/types.ts";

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
  body: string;
}

export type ChannelCardPayload =
  | TasksCardPayload
  | ProjectsCardPayload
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
