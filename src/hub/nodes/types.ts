import { RUNTIME_PROTOCOL_VERSION } from "../../core/runtime_lease.ts";
import type { PendingElicitationItem, TaskSummary } from "../../core/types.ts";
import type { HarnessInfo, HubModelVisibilityConfig, HubTerminalConfig } from "../types.ts";

export const LOCAL_NODE_ID = "local";
export const NODE_PROTOCOL_VERSION = RUNTIME_PROTOCOL_VERSION;
export const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const NODE_TOKEN_PREFIX = "mgsn_";

export interface ScopedProjectRef {
  nodeId: string;
  localProjectId: string;
  isRemote: boolean;
}

export function isValidRemoteNodeId(value: string): boolean {
  return value !== LOCAL_NODE_ID && NODE_ID_RE.test(value);
}

export function formatScopedProjectId(nodeId: string, localProjectId: string): string {
  if (!nodeId || nodeId === LOCAL_NODE_ID) return localProjectId;
  return `${nodeId}::${localProjectId}`;
}

export function parseScopedProjectId(scopedId: string): ScopedProjectRef {
  const idx = scopedId.indexOf("::");
  if (idx <= 0) {
    return { nodeId: LOCAL_NODE_ID, localProjectId: scopedId, isRemote: false };
  }
  const nodeId = scopedId.slice(0, idx);
  const localProjectId = scopedId.slice(idx + 2);
  if (!localProjectId || nodeId === LOCAL_NODE_ID) {
    return { nodeId: LOCAL_NODE_ID, localProjectId: scopedId, isRemote: false };
  }
  return { nodeId, localProjectId, isRemote: true };
}

export interface NodeProjectSnapshot {
  id: string;
  name: string;
  root: string;
  pinned?: boolean;
  initialized: boolean;
  isGitRepo: boolean;
  openCount: number;
  attentionCount: number;
  runningCount: number;
  openTasks?: TaskSummary[];
}

export interface NodeLiveRunSnapshot {
  id: string;
  taskId: string;
  root: string;
  projectId?: string;
  action: string;
  harness: string;
  model: string;
  effectiveModel?: string;
  modelFallback?: boolean;
  reasoningEffort?: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  durationMs: number;
  capabilities?: {
    steerMode: "native_mid_turn" | "cancel_and_continue" | "none";
    tokenStreaming: boolean;
    nativeResume: boolean;
  };
  waitingElicitationCount: number;
}

export interface NodeRuntimeSnapshot {
  runtimeId?: string;
  protocolVersion?: number;
  capabilities?: string[];
  projects: NodeProjectSnapshot[];
  harnesses: HarnessInfo[];
  activeRuns: NodeLiveRunSnapshot[];
  pendingElicitations: PendingElicitationItem[];
  activeCooldowns: Array<{ harness: string; model: string; until: number }>;
  poolCooldowns: Record<string, number>;
  modelVisibility?: HubModelVisibilityConfig;
  terminal?: HubTerminalConfig;
}

export interface NodeSummary {
  id: string;
  name: string;
  isLocal: boolean;
  online: boolean;
  runtimeId?: string;
  protocolVersion?: number;
  capabilities?: string[];
  duplicateRuntimeWarning?: boolean;
  platform?: string;
  arch?: string;
  version?: string;
  commit?: string;
  hostname?: string;
  createdAt?: number;
  lastSeenAt: number | null;
  connectedAt: number | null;
  projectCount: number;
  harnesses: HarnessInfo[];
  activeCooldowns: Array<{ harness: string; model: string; until: number }>;
  poolCooldowns: Record<string, number>;
  modelVisibility?: HubModelVisibilityConfig;
  terminal?: HubTerminalConfig;
}

export interface NodeExportStatus {
  enabled: boolean;
  connected: boolean;
  nodeId: string | null;
  hubUrl: string | null;
  error: string | null;
}

export interface StoredCachedProject {
  id: string;
  name: string;
  root: string;
  pinned?: boolean;
  initialized: boolean;
  isGitRepo: boolean;
}

export interface StoredNodeRecord {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number | null;
  lastMeta?: {
    platform?: string;
    arch?: string;
    hostname?: string;
    version?: string;
    commit?: string;
    runtimeId?: string;
    protocolVersion?: number;
    capabilities?: string[];
  };
  cachedProjects?: StoredCachedProject[];
}

export interface NodeRegistryFile {
  schemaVersion: 1;
  nodes: StoredNodeRecord[];
}

export interface NodeClientConfig {
  schemaVersion: 1;
  hubUrl: string;
  nodeId: string;
  token: string;
  updatedAt: number;
}

/** Tunnel frames exchanged over `/ws/node`. */
export type NodeToHubFrame =
  | {
      type: "hello";
      protocolVersion?: number;
      nodeId: string;
      runtimeId?: string;
      capabilities?: string[];
      version: string;
      commit?: string;
      platform: string;
      arch: string;
      hostname: string;
      snapshot: NodeRuntimeSnapshot;
    }
  | {
      type: "snapshot";
      snapshot: NodeRuntimeSnapshot;
    }
  | {
      type: "event";
      event: Record<string, unknown>;
    }
  | {
      type: "pong";
      at: number;
    }
  | {
      type: "http_res_head";
      reqId: string;
      status: number;
      headers: Array<[string, string]>;
    }
  | {
      type: "http_res_chunk";
      reqId: string;
      dataBase64: string;
    }
  | {
      type: "http_res_end";
      reqId: string;
      error?: string;
    }
  | {
      type: "stream_opened";
      streamId: string;
      protocol?: string;
    }
  | {
      type: "stream_data";
      streamId: string;
      text?: string;
      dataBase64?: string;
    }
  | {
      type: "stream_close";
      streamId: string;
      code?: number;
      reason?: string;
    };

export type HubToNodeFrame =
  | {
      type: "hello_ack";
      protocolVersion: number;
      hubVersion: string;
      hubRuntimeId?: string;
      capabilities?: string[];
      nodeId: string;
      nodeName: string;
      heartbeatMs: number;
    }
  | {
      type: "ping";
      at: number;
    }
  | {
      type: "http_req";
      reqId: string;
      method: string;
      path: string;
      headers: Array<[string, string]>;
      hasBody: boolean;
      /** Trusted locality propagated from the Primary Hub (absent => false / fail-closed). */
      isLocal?: boolean;
    }
  | {
      type: "preview_http_req";
      reqId: string;
      port: number;
      taskId?: string;
      method: string;
      path: string;
      headers: Array<[string, string]>;
      hasBody: boolean;
    }
  | {
      type: "http_req_chunk";
      reqId: string;
      dataBase64: string;
    }
  | {
      type: "http_req_end";
      reqId: string;
    }
  | {
      type: "http_req_abort";
      reqId: string;
    }
  | {
      type: "stream_open";
      streamId: string;
      kind: "terminal";
      termId: string;
      cursor?: number;
    }
  | {
      type: "stream_open";
      streamId: string;
      kind: "preview_ws";
      port: number;
      taskId?: string;
      path: string;
      protocols?: string[];
    }
  | {
      type: "stream_data";
      streamId: string;
      text?: string;
      dataBase64?: string;
    }
  | {
      type: "stream_close";
      streamId: string;
      code?: number;
      reason?: string;
    };
