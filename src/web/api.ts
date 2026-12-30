import type {
  AgentRunRecord,
  AttachmentMeta,
  BranchRefSource,
  CascadeSyncItemResult,
  CommitInfo,
  DeliverySuggestResponse,
  DiscoveredSkill,
  ElicitationResponsePayload,
  GitObservation,
  GitRemoteProvider,
  HandoffSectionMetric,
  ModelTarget,
  OutputLanguage,
  PendingElicitationItem,
  PrivacyMode,
  ProjectBranchItem,
  ProjectBranchesResponse,
  ProjectChecksConfig,
  ProjectGitHubConfig,
  ProjectMetadata,
  ProjectWorktreeConfig,
  ReviewFindingDisposition,
  RunContextSnapshot,
  RunHandoffMode,
  RunTraceEvent,
  TaskBranchMode,
  TaskChecksSnapshot,
  TaskDeliveryState,
  TaskDetail,
  TaskDiffStats,
  TaskFileMention,
  TaskHandoffOriginMode,
  TaskInteractionMode,
  TaskPasteBlockHint,
  TaskPrLink,
  TaskRewindMode,
  TaskRewindPreview,
  TaskRewindResult,
  TaskSummary,
  TaskTier,
  WorkspaceKind,
} from "../core/types.ts";
import type { FeishuSettingsUpdate, FeishuSettingsView } from "../hub/channels/feishu_manager.ts";
import type { ExternalCodeChangeReport } from "../hub/context_brief.ts";
import type { McpServerTestResult, McpServerUpsertInput, SanitizedMcpServer } from "../core/mcp_types.ts";
import type { NodeSummary as BaseNodeSummary } from "../hub/nodes/types.ts";
import type {
  HarnessInfo,
  HubModelVisibilityConfig,
  HubNotificationsConfig,
  HubTerminalConfig,
} from "../hub/types.ts";
import { ApiError } from "./api_error.ts";
import { isGatewayAuthResponse } from "./lib/gatewayAuth.ts";
import type { InboxSnapshot } from "./lib/inbox.ts";
import { LOCAL_NODE_ID, resolveNodeIdForProject } from "./lib/nodeScope.ts";
import {
  getRuntimeFetchCredentials,
  getRuntimeRequestHeaders,
  getRuntimeTransport,
  resolveApiUrl,
} from "./lib/runtimeTransport.ts";

export interface NodeSummary extends BaseNodeSummary {
  runtimeId?: string;
  duplicateRuntimeWarning?: boolean;
}

export type { ProjectBranchItem, ProjectBranchesResponse };

export interface ProjectMcpResponse {
  ok: boolean;
  servers: SanitizedMcpServer[];
  globalServers: SanitizedMcpServer[];
}

export interface HubMcpResponse {
  ok: boolean;
  servers: SanitizedMcpServer[];
}

export interface HubProjectSummary {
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
  nodeId?: string;
  nodeName?: string;
  nodeOnline?: boolean;
  runtimeId?: string;
}

export interface LiveRunInfo {
  id: string;
  taskId: string;
  root: string;
  projectId?: string;
  nodeId?: string;
  nodeName?: string;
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
  consultationQuestion?: string;
  capabilities?: {
    steerMode: "native_mid_turn" | "cancel_and_continue" | "none";
    tokenStreaming: boolean;
    nativeResume: boolean;
  };
  waitingElicitationCount: number;
}

export interface HubGeneralWorkspaceSummary {
  id: string;
  kind: "general";
  name: string;
  openCount: number;
  attentionCount: number;
  runningCount: number;
  openTasks?: TaskSummary[];
}

export type HubStateScope = "local" | "all";

export interface HubStateResponse {
  hubMode: boolean;
  runtimeId?: string;
  scope?: HubStateScope;
  capabilities?: string[];
  inbox?: InboxSnapshot;
  activeProjectId: string | null;
  generalWorkspace?: HubGeneralWorkspaceSummary | null;
  nodes?: NodeSummary[];
  projects: HubProjectSummary[];
  harnesses: HarnessInfo[];
  outputLanguage: OutputLanguage;
  modelVisibility?: HubModelVisibilityConfig;
  notifications?: HubNotificationsConfig;
  terminal?: HubTerminalConfig;
  activeRuns: LiveRunInfo[];
  pendingElicitations: PendingElicitationItem[];
  cooldownCount: number;
  activeCooldowns?: Array<{ harness: string; model: string; until: number }>;
  poolCooldowns?: Record<string, number>;
}

export interface TerminalSessionInfo {
  id: string;
  projectRoot: string;
  taskId: string;
  cwd: string;
  cols: number;
  rows: number;
  status: "running" | "exited";
  exitCode: number | null;
  createdAt: number;
  cursor: number;
}

export interface SanitizedCustomAcpAgent {
  id: string;
  name: string;
  command: string;
  args: string[];
  envKeys: string[];
  models: string[];
  defaultModel?: string;
  enabled: boolean;
}

export interface AcpAgentsResponse {
  ok: boolean;
  configPath: string;
  agents: SanitizedCustomAcpAgent[];
  error?: string;
  messageKey?: string;
}

export interface CustomAcpTestResult {
  ok: boolean;
  latencyMs: number;
  serverInfo?: Record<string, unknown>;
  error?: string;
}

export interface ProjectStatusResponse {
  initialized: boolean;
  root: string;
  workspaceKind?: WorkspaceKind;
  project: ProjectMetadata | null;
  currentBranch?: string | null;
  defaultBranch?: string | null;
  skills: DiscoveredSkill[];
  activeRuns: LiveRunInfo[];
  pendingElicitations: PendingElicitationItem[];
}

export interface SandboxPreviewInfo {
  taskId: string;
  state: "idle" | "starting" | "running" | "failed" | "stopped";
  url?: string | null;
  port?: number | null;
  command?: string;
  error?: string;
}

export interface TaskPipelinePhaseInfo {
  sourceRunId: string;
  phase: "wip" | "checks";
  startedAt: number;
  checkName?: string;
}

export interface TaskDetailResponse {
  detail: TaskDetail;
  activeRun: LiveRunInfo | null;
  activeOracleRun?: LiveRunInfo | null;
  pipelinePhase?: TaskPipelinePhaseInfo | null;
  preview: SandboxPreviewInfo;
}

export interface DispatchTurnResult {
  kind: string;
  runId?: string;
  queuedId?: string;
}

export interface RepoFilePreviewResponse {
  path: string;
  content: string;
  lineCount: number;
  sizeBytes: number;
  binary: boolean;
  truncated: boolean;
  source: "worktree" | "commit" | "main";
}

export interface TaskDiffResponse {
  taskId: string;
  codeRoot: string;
  isWorktree: boolean;
  branchMode?: TaskBranchMode;
  branchOwned?: boolean;
  branch: string | null;
  baseBranch: string | null;
  baseHead: string | null;
  behindCommits?: number;
  mainDirty?: boolean;
  mainDirtyFilesCount?: number;
  targetBranchCheckedOutIn?: "main" | "other_worktree" | "none";
  targetWorktreeDirty?: boolean;
  targetWorktreeDirtyFilesCount?: number;
  observation: GitObservation;
  diffStats: TaskDiffStats;
  wipCheckpoints: CommitInfo[];
  hasOriginRemote?: boolean;
  remoteProvider: GitRemoteProvider | null;
  remoteRepo: string | null;
  suggestedCommitMessage: string;
  suggestedPrTitle: string;
}

export interface BrowseDirEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  isGitRepo: boolean;
  mangosteenInitialized: boolean;
}

export interface BrowseDirResponse {
  currentPath: string;
  parentPath: string | null;
  roots?: string[];
  isGitRepo: boolean;
  mangosteenInitialized: boolean;
  entries: BrowseDirEntry[];
}

export interface ScratchFileEntry {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  isText: boolean;
  isImage: boolean;
  mimeType: string;
}

export interface ScratchFilePreviewResponse {
  file: ScratchFileEntry;
  content: string | null;
  truncated: boolean;
}

export interface HubAttentionTaskSummary extends TaskSummary {
  projectId: string | null;
  projectName: string;
  workspaceKind: WorkspaceKind;
  nodeId?: string;
  nodeName?: string;
  runtimeId?: string;
}

export interface HubAttentionElicitation extends PendingElicitationItem {
  projectName?: string;
  workspaceKind?: WorkspaceKind;
  nodeId?: string;
  nodeName?: string;
  runtimeId?: string;
}

export interface HubAttentionResponse {
  runtimeId?: string;
  scope?: HubStateScope;
  tasks: HubAttentionTaskSummary[];
  elicitations: HubAttentionElicitation[];
}

export interface PromoteTaskResponse {
  projectId: string;
  projectName: string;
  detail: TaskDetail;
  copiedPlan: boolean;
  copiedAttachmentsCount: number;
  hasSummary: boolean;
  sourceClosed?: boolean;
  sourceCloseSkippedReason?: "running" | "queued_turns" | "size_limit" | "stale_revision";
  sourceUpdateError?: string | null;
  dispatch: { kind: string; runId?: string; queuedId?: string } | null;
  dispatchError?: string | null;
}

export interface TaskHandoffPreview {
  sourceTaskId: string;
  sourceTaskTitle: string;
  suggestedTitle: string;
  briefMarkdown: string;
  sourceBranch: string | null;
  baseBranch: string | null;
  isGitRepo: boolean;
  isGeneral: boolean;
  isDirty: boolean;
  canCarryCurrentBranch: boolean;
  canCarryCurrentState: boolean;
  hasPlan: boolean;
  diffStats: TaskDiffStats;
}

export interface HandoffTaskResponse {
  detail: TaskDetail;
  copiedPlan: boolean;
  originMode: TaskHandoffOriginMode;
  sourceClosed: boolean;
  sourceCloseSkippedReason?: "running" | "queued_turns" | "size_limit" | "dirty";
  sourceUpdateError?: string | null;
  dispatch: DispatchTurnResult | null;
  dispatchError?: string | null;
}

export interface TaskContextPreview {
  taskId: string;
  mode: TaskInteractionMode;
  selectedTarget: ModelTarget;
  handoffMode: RunHandoffMode;
  handoffReason: string;
  resumedSessionId?: string;
  codeTreeHash: string | null;
  promptBytes: number;
  promptEstTokens: number;
  sections: HandoffSectionMetric[];
  truncatedSections: string[];
  promptText: string;
  handoffMarkdown: string;
  externalCodeChanges?: ExternalCodeChangeReport;
  providerSessions: Array<{
    bucketKey: string;
    harness: string;
    model: string;
    sessionId: string;
    healthy: boolean;
    lastSyncedAt: number;
    lastSyncedMode?: "auto" | "plan";
  }>;
}

function projectUrl(pathname: string, projectId?: string | null): string {
  if (!projectId) return pathname;
  const sep = pathname.includes("?") ? "&" : "?";
  return `${pathname}${sep}project=${encodeURIComponent(projectId)}`;
}

function mergeRequestHeaders(
  defaults: Record<string, string>,
  overrides?: HeadersInit,
): Record<string, string> {
  const merged: Record<string, string> = { ...defaults };
  if (!overrides) return merged;
  const setCaseInsensitive = (key: string, value: string) => {
    const lower = key.toLowerCase();
    for (const existingKey of Object.keys(merged)) {
      if (existingKey.toLowerCase() === lower && existingKey !== key) {
        delete merged[existingKey];
      }
    }
    merged[key] = value;
  };
  if (overrides instanceof Headers) {
    overrides.forEach((value, key) => setCaseInsensitive(key, value));
  } else if (Array.isArray(overrides)) {
    for (const [key, value] of overrides) {
      setCaseInsensitive(key, value);
    }
  } else {
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined) setCaseInsensitive(key, value);
    }
  }
  return merged;
}

export async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(resolveApiUrl(url), {
    ...init,
    credentials: init?.credentials ?? getRuntimeFetchCredentials(),
    headers: mergeRequestHeaders(
      {
        ...getRuntimeRequestHeaders(),
        ...(init?.body && !(init.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
      },
      init?.headers,
    ),
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const gatewayAuth = isGatewayAuthResponse(res);
    const errObj = (parsed as { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null)?.error;
    throw new ApiError(
      gatewayAuth
        ? "网关身份验证已过期，请重新登录"
        : errObj?.message || (parsed as { message?: string } | null)?.message || `HTTP ${res.status}`,
      gatewayAuth ? "gateway_auth_required" : errObj?.code || `http_${res.status}`,
      res.status,
      (parsed as Record<string, unknown> | undefined) ?? errObj?.details,
    );
  }
  return parsed as T;
}

export function taskAttachmentUrl(taskId: string, attachmentId: string, projectId?: string | null): string {
  return resolveApiUrl(
    projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`, projectId),
  );
}

export function stagedAttachmentUrl(attachmentId: string, projectId?: string | null): string {
  const nodeId = resolveNodeIdForProject(projectId);
  const base = `/api/uploads/${encodeURIComponent(attachmentId)}`;
  return resolveApiUrl(nodeId !== LOCAL_NODE_ID ? `${base}?node=${encodeURIComponent(nodeId)}` : base);
}

export function scratchFileUrl(
  taskId: string,
  relPath: string,
  opts: { download?: boolean; raw?: boolean; v?: number } = {},
  projectId?: string | null,
): string {
  const params = new URLSearchParams({ path: relPath });
  if (opts.download) params.set("download", "1");
  if (opts.raw) params.set("raw", "1");
  if (opts.v !== undefined) params.set("v", String(opts.v));
  return resolveApiUrl(
    projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/scratch-files/content?${params.toString()}`, projectId),
  );
}

export function taskDiffImageUrl(
  taskId: string,
  relPath: string,
  opts: { download?: boolean; v?: string | number } = {},
  projectId?: string | null,
): string {
  const params = new URLSearchParams({ path: relPath });
  if (opts.download) params.set("download", "1");
  if (opts.v !== undefined && opts.v !== "") params.set("v", String(opts.v));
  return resolveApiUrl(
    projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/diff/file?${params.toString()}`, projectId),
  );
}

export interface HubVersionInfoResponse {
  version: string;
  commit: string;
  buildTime: string;
  installMode: "binary" | "source";
  protocolVersion: number;
  platform: string;
  arch: string;
  targetBinary: string | null;
  serviceManaged: boolean;
}

export interface HubUpdateCheckResponse {
  currentVersion: string;
  currentCommit: string;
  installMode: "binary" | "source";
  latestVersion: string | null;
  latestCommit: string | null;
  updateAvailable: boolean;
  downloadUrl: string | null;
  sha256: string | null;
  checkedAt: number;
  error?: string;
}

export interface HubUpgradeResponse {
  ok: boolean;
  mode: "binary" | "source";
  previousVersion: string;
  targetVersion: string | null;
  previousPid?: number;
  restarting: boolean;
  message: string;
}

function nodeSuffix(nodeId?: string): string {
  return nodeId && nodeId !== LOCAL_NODE_ID ? `?node=${encodeURIComponent(nodeId)}` : "";
}

function sendJson<T>(method: "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return reqJson<T>(url, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
}

export const api = {
  // Auth
  authStatus: (signal?: AbortSignal) => reqJson<{
    required: boolean; authenticated: boolean;
  }>("/api/auth/status", { signal, cache: "no-store", redirect: "error" }),
  logout: () => reqJson<{ authenticated: boolean }>("/api/auth/logout", {
    method: "POST",
    cache: "no-store",
    redirect: "error",
  }),
  login: (password: string) => reqJson<{ authenticated: boolean }>("/api/auth/login", {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    body: JSON.stringify({ password }),
  }),

  // Hub
  hubState: (stats = false, scope?: HubStateScope) => {
    const effectiveScope = scope ?? (getRuntimeTransport().scopeLocal ? "local" : undefined);
    const qs = new URLSearchParams();
    if (stats) qs.set("stats", "1");
    if (effectiveScope) qs.set("scope", effectiveScope);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return reqJson<HubStateResponse>(`/api/hub/state${suffix}`);
  },
  hubAttention: (scope?: HubStateScope) => {
    const effectiveScope = scope ?? (getRuntimeTransport().scopeLocal ? "local" : undefined);
    return reqJson<HubAttentionResponse>(
      `/api/hub/attention${effectiveScope ? `?scope=${encodeURIComponent(effectiveScope)}` : ""}`,
    );
  },
  hubVersion: () => reqJson<HubVersionInfoResponse>("/api/hub/version"),
  checkHubUpdate: () => reqJson<HubUpdateCheckResponse>("/api/hub/update-check"),
  restartHub: () =>
    sendJson<{ ok: boolean; scheduled: boolean; strategy: "service" | "daemon"; previousPid?: number }>("POST", "/api/hub/restart"),
  upgradeHub: () => sendJson<HubUpgradeResponse>("POST", "/api/hub/upgrade"),
  updateHubPreferences: (
    payload: {
      outputLanguage?: OutputLanguage;
      modelVisibility?: HubModelVisibilityConfig | null;
      notifications?: HubNotificationsConfig | null;
      terminal?: HubTerminalConfig | null;
    },
    nodeId?: string,
  ) =>
    sendJson<{
      outputLanguage: OutputLanguage;
      modelVisibility?: HubModelVisibilityConfig;
      notifications?: HubNotificationsConfig;
      terminal?: HubTerminalConfig;
    }>("PUT", `/api/hub/preferences${nodeSuffix(nodeId)}`, payload),
  feishuSettings: () => reqJson<FeishuSettingsView>("/api/hub/feishu"),
  updateFeishuSettings: (payload: FeishuSettingsUpdate) =>
    sendJson<FeishuSettingsView>("PUT", "/api/hub/feishu", payload),
  testFeishu: () => sendJson<{ ok: boolean }>("POST", "/api/hub/feishu/test"),
  clearFeishuFocus: (taskId: string) =>
    sendJson<FeishuSettingsView>("DELETE", `/api/hub/feishu/focus?taskId=${encodeURIComponent(taskId)}`),
  testWebhookNotification: (payload: { webhookUrl?: string; publicBaseUrl?: string }) =>
    sendJson<{ ok: boolean; status?: number }>("POST", "/api/hub/notifications/test", payload),
  addHubProject: (input: { root: string; name?: string; initPrivacy?: PrivacyMode; nodeId?: string }) =>
    sendJson<{ project: HubProjectSummary; activeProjectId: string | null; projects: HubProjectSummary[] }>("POST", "/api/hub/projects", input),
  activateHubProject: (projectId: string) =>
    sendJson<{ activeProjectId: string }>("POST", `/api/hub/projects/${encodeURIComponent(projectId)}/activate`),
  updateHubProject: (projectId: string, patch: { name?: string; root?: string; pinned?: boolean }) =>
    sendJson<{ project: HubProjectSummary; activeProjectId: string | null; projects: HubProjectSummary[] }>(
      "PATCH",
      `/api/hub/projects/${encodeURIComponent(projectId)}`,
      patch,
    ),
  removeHubProject: (projectId: string) =>
    sendJson<{ activeProjectId: string | null }>("DELETE", `/api/hub/projects/${encodeURIComponent(projectId)}`),
  browseFs: (dirPath?: string, nodeId?: string) => {
    const qs = new URLSearchParams();
    if (dirPath) qs.set("path", dirPath);
    if (nodeId && nodeId !== LOCAL_NODE_ID) qs.set("node", nodeId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return reqJson<BrowseDirResponse>(`/api/fs/browse${suffix}`);
  },
  refreshHarnesses: (nodeId?: string) =>
    sendJson<{ harnesses: HarnessInfo[] }>("POST", `/api/hub/harnesses/refresh${nodeSuffix(nodeId)}`),
  getAcpAgents: (nodeId?: string) =>
    reqJson<AcpAgentsResponse>(`/api/hub/acp-agents${nodeSuffix(nodeId)}`),
  testAcpAgent: (agentId: string, nodeId?: string) =>
    sendJson<CustomAcpTestResult>("POST", `/api/hub/acp-agents/${encodeURIComponent(agentId)}/test${nodeSuffix(nodeId)}`),
  getHubMcp: (nodeId?: string) =>
    reqJson<HubMcpResponse>(`/api/hub/mcp${nodeSuffix(nodeId)}`),
  createHubMcp: (input: McpServerUpsertInput, nodeId?: string) =>
    sendJson<HubMcpResponse>("POST", `/api/hub/mcp${nodeSuffix(nodeId)}`, input),
  upsertHubMcp: (input: McpServerUpsertInput, nodeId?: string) =>
    sendJson<HubMcpResponse>("PUT", `/api/hub/mcp${nodeSuffix(nodeId)}`, input),
  deleteHubMcp: (serverId: string, nodeId?: string) =>
    sendJson<HubMcpResponse & { removed?: boolean }>(
      "DELETE",
      `/api/hub/mcp/${encodeURIComponent(serverId)}${nodeSuffix(nodeId)}`,
    ),
  testHubMcp: (serverId: string, nodeId?: string) =>
    sendJson<McpServerTestResult>(
      "POST",
      `/api/hub/mcp/${encodeURIComponent(serverId)}/test${nodeSuffix(nodeId)}`,
    ),
  clearCooldown: (nodeId?: string) =>
    sendJson<{ ok?: boolean }>("POST", `/api/hub/telemetry/clear-cooldown${nodeSuffix(nodeId)}`, {}),

  // Nodes (multi-device execution nodes)
  createNode: (input: { id: string; name?: string }) =>
    sendJson<{ node: NodeSummary | null; token: string; connectCommand: string; nodes: NodeSummary[] }>("POST", "/api/hub/nodes", input),
  rotateNodeToken: (nodeId: string) =>
    sendJson<{ node: NodeSummary | null; token: string; connectCommand: string; nodes: NodeSummary[] }>(
      "POST",
      `/api/hub/nodes/${encodeURIComponent(nodeId)}/rotate-token`,
    ),
  deleteNode: (nodeId: string) =>
    sendJson<{ ok: boolean; nodes: NodeSummary[] }>("DELETE", `/api/hub/nodes/${encodeURIComponent(nodeId)}`),
  nodeHealth: (nodeId: string, signal?: AbortSignal) =>
    reqJson<{
      ok: boolean;
      serverPid?: number;
      version?: string;
      commit?: string;
      installMode?: "binary" | "source";
      runtimeId?: string;
      capabilities?: string[];
    }>(`/api/nodes/${encodeURIComponent(nodeId)}/api/health`, {
      cache: "no-store",
      ...(signal ? { signal } : {}),
    }),
  restartNode: (nodeId: string) =>
    sendJson<{ ok: boolean; scheduled: boolean; strategy: "service" | "daemon"; previousPid?: number }>(
      "POST",
      `/api/nodes/${encodeURIComponent(nodeId)}/api/hub/restart`,
    ),
  upgradeNode: (nodeId: string) =>
    sendJson<HubUpgradeResponse>("POST", `/api/nodes/${encodeURIComponent(nodeId)}/api/hub/upgrade`),

  // Uploads (staged)
  uploadFiles: async (files: File[], projectId?: string | null): Promise<{ attachments: AttachmentMeta[] }> => {
    const form = new FormData();
    for (const f of files) form.append("files", f);
    const nodeId = resolveNodeIdForProject(projectId);
    const url = nodeId !== LOCAL_NODE_ID ? `/api/uploads?node=${encodeURIComponent(nodeId)}` : "/api/uploads";
    return reqJson<{ attachments: AttachmentMeta[] }>(url, { method: "POST", body: form });
  },

  // Project
  getProject: (projectId?: string | null) => reqJson<ProjectStatusResponse>(projectUrl("/api/project", projectId)),
  initProject: (input: { name?: string; privacyMode?: PrivacyMode; outputLanguage?: OutputLanguage }, projectId?: string | null) =>
    reqJson<{ project: ProjectMetadata }>(projectUrl("/api/project/init", projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateProject: (
    patch: {
      name?: string;
      privacyMode?: PrivacyMode;
      outputLanguage?: OutputLanguage | null;
      checks?: ProjectChecksConfig;
      github?: ProjectGitHubConfig | null;
      worktree?: Partial<ProjectWorktreeConfig>;
    },
    projectId?: string | null,
  ) =>
    reqJson<{ project: ProjectMetadata }>(projectUrl("/api/project", projectId), {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  recycleWorktrees: (idleHours = 0, projectId?: string | null) =>
    reqJson<{ recycled: string[] }>(projectUrl("/api/worktrees/recycle", projectId), {
      method: "POST",
      body: JSON.stringify({ idleHours }),
    }),
  getWorktreeOverlaps: (projectId?: string | null) =>
    reqJson<{ overlaps: Record<string, Array<{ taskId: string; taskTitle: string; files: string[] }>> }>(
      projectUrl("/api/worktrees/overlaps", projectId),
    ),
  listProjectBranches: (projectId?: string | null) =>
    reqJson<ProjectBranchesResponse>(projectUrl("/api/project/branches", projectId)),
  fetchProjectBranches: (projectId?: string | null, remote?: string) =>
    reqJson<ProjectBranchesResponse>(projectUrl("/api/project/branches/fetch", projectId), {
      method: "POST",
      body: JSON.stringify(remote ? { remote } : {}),
    }),
  createProjectBranch: (
    input: { newBranch: string; fromBranch: string; fromSource?: BranchRefSource; remote?: string },
    projectId?: string | null,
  ) =>
    reqJson<{ branch: ProjectBranchItem; branches: ProjectBranchesResponse }>(
      projectUrl("/api/project/branches/create", projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  getProjectMcp: (projectId?: string | null) =>
    reqJson<ProjectMcpResponse>(projectUrl("/api/project/mcp", projectId)),
  createProjectMcp: (input: McpServerUpsertInput, projectId?: string | null) =>
    reqJson<{ ok: boolean; servers: SanitizedMcpServer[] }>(projectUrl("/api/project/mcp", projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  upsertProjectMcp: (input: McpServerUpsertInput, projectId?: string | null) =>
    reqJson<{ ok: boolean; servers: SanitizedMcpServer[] }>(projectUrl("/api/project/mcp", projectId), {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteProjectMcp: (serverId: string, projectId?: string | null) =>
    reqJson<{ ok: boolean; removed?: boolean; servers: SanitizedMcpServer[] }>(
      projectUrl(`/api/project/mcp/${encodeURIComponent(serverId)}`, projectId),
      { method: "DELETE" },
    ),
  testProjectMcp: (serverId: string, projectId?: string | null) =>
    reqJson<McpServerTestResult>(
      projectUrl(`/api/project/mcp/${encodeURIComponent(serverId)}/test`, projectId),
      { method: "POST" },
    ),

  // Tasks
  listTasks: (projectId?: string | null, scope: "open" | "closed" | "all" = "open", q = "") => {
    const params = new URLSearchParams({ scope });
    if (q.trim()) params.set("q", q.trim());
    return reqJson<{ items: TaskSummary[] }>(projectUrl(`/api/tasks?${params.toString()}`, projectId));
  },
  createTask: (
    input: {
      title?: string;
      initialPrompt?: string;
      mode?: TaskInteractionMode;
      tier?: TaskTier;
      useWorktree?: boolean;
      branchMode?: TaskBranchMode;
      branch?: string;
      branchSource?: BranchRefSource;
      baseBranch?: string;
      stagedAttachmentIds?: string[];
      mentions?: TaskFileMention[];
      pasteBlockHints?: TaskPasteBlockHint[];
      runnerOverride?: ModelTarget;
      skillName?: string;
    },
    projectId?: string | null,
  ) =>
    reqJson<{ detail: TaskDetail; dispatch: DispatchTurnResult | null }>(projectUrl("/api/tasks", projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getTask: (taskId: string, projectId?: string | null) =>
    reqJson<TaskDetailResponse>(projectUrl(`/api/tasks/${encodeURIComponent(taskId)}`, projectId)),
  updateTask: (
    taskId: string,
    patch: { title?: string; pinned?: boolean; mode?: TaskInteractionMode; tier?: TaskTier; expectedRevision?: number },
    projectId?: string | null,
  ) =>
    reqJson<{ detail: TaskDetail }>(projectUrl(`/api/tasks/${encodeURIComponent(taskId)}`, projectId), {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  updateReviewFindingDisposition: (
    taskId: string,
    input: {
      messageId?: string;
      reviewId?: string;
      findingId: string;
      findingIndex?: number;
      disposition: ReviewFindingDisposition;
      reason?: string;
    },
    projectId?: string | null,
  ) =>
    reqJson<{ detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/review-findings`, projectId),
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  consultTask: (
    taskId: string,
    input: {
      question: string;
      target?: ModelTarget;
      mentions?: TaskFileMention[];
      stagedAttachmentIds?: string[];
    },
    projectId?: string | null,
  ) =>
    reqJson<{ runId: string; target: ModelTarget; detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/consult`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  retryReview: (
    taskId: string,
    input: { runId: string; revision: number; idempotencyKey: string; target?: ModelTarget },
    projectId?: string | null,
  ) =>
    reqJson<{ runId: string }>(projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/retry`, projectId), {
      method: "POST",
      body: JSON.stringify(input),
    }),
  dispatchTurn: (
    taskId: string,
    input: {
      text: string;
      mode?: TaskInteractionMode;
      stagedAttachmentIds?: string[];
      mentions?: TaskFileMention[];
      pasteBlockHints?: TaskPasteBlockHint[];
      runnerOverride?: ModelTarget;
      skillName?: string;
      dispatch?: "send" | "steer" | "queue";
    },
    projectId?: string | null,
  ) =>
    reqJson<{ result: DispatchTurnResult; detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/turns`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  stopTask: (taskId: string, runId?: string, projectId?: string | null) =>
    reqJson<{ cancelled: boolean }>(projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/stop`, projectId), {
      method: "POST",
      body: JSON.stringify({ runId }),
    }),
  removeQueuedTurn: (taskId: string, queuedId: string, projectId?: string | null) =>
    reqJson<{ detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(queuedId)}`, projectId),
      { method: "DELETE" },
    ),
  promoteQueuedTurnToSteer: (taskId: string, queuedId: string, projectId?: string | null) =>
    reqJson<{ detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(queuedId)}/steer`, projectId),
      { method: "POST" },
    ),
  closeTask: (taskId: string, opts: { discardWorktree?: boolean } = {}, projectId?: string | null) =>
    reqJson<{ detail: TaskDetail; worktreeCleaned: boolean }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/close`, projectId),
      { method: "POST", body: JSON.stringify(opts) },
    ),
  dismissTaskAttention: (taskId: string, projectId?: string | null) =>
    reqJson<{ detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/attention/dismiss`, projectId),
      { method: "POST" },
    ),
  drainTaskQueue: (taskId: string, projectId?: string | null) =>
    reqJson<{ detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/queue/drain`, projectId),
      { method: "POST" },
    ),
  clearTaskQueue: (taskId: string, projectId?: string | null) =>
    reqJson<{ detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/queue`, projectId),
      { method: "DELETE" },
    ),
  reopenTask: (taskId: string, projectId?: string | null) =>
    reqJson<{ detail: TaskDetail }>(projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/reopen`, projectId), {
      method: "POST",
    }),
  deleteTask: (taskId: string, force = false, projectId?: string | null) =>
    reqJson<{ deleted: boolean }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}${force ? "?force=1" : ""}`, projectId),
      { method: "DELETE" },
    ),

  // Plan & Files & Runs
  saveTaskPlan: (taskId: string, markdown: string, projectId?: string | null) =>
    reqJson<{ planMarkdown: string }>(projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/plan`, projectId), {
      method: "PUT",
      body: JSON.stringify({ markdown }),
    }),
  searchTaskFiles: (taskId: string, q: string, projectId?: string | null) =>
    reqJson<{ files: string[] }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/files?q=${encodeURIComponent(q)}`, projectId),
    ),
  getRunLog: (taskId: string, runId: string, projectId?: string | null) =>
    reqJson<{ log: string }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/log`, projectId),
    ),
  getRunTrace: (taskId: string, runId: string, projectId?: string | null) =>
    reqJson<{ events: RunTraceEvent[]; hasTrace: boolean }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/trace`, projectId),
    ),
  getRunContext: (taskId: string, runId: string, projectId?: string | null) =>
    reqJson<{ context: RunContextSnapshot | null; hasContext: boolean }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/context`, projectId),
    ),
  getTaskContextPreview: (
    taskId: string,
    opts: { harness?: string; model?: string; mode?: TaskInteractionMode } = {},
    projectId?: string | null,
  ) => {
    const qs = new URLSearchParams();
    if (opts.harness) qs.set("harness", opts.harness);
    if (opts.model) qs.set("model", opts.model);
    if (opts.mode) qs.set("mode", opts.mode);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return reqJson<{ preview: TaskContextPreview }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/context/preview${suffix}`, projectId),
    );
  },

  // Diff, Checks, Delivery, Worktree, Preview
  getTaskDiff: (taskId: string, projectId?: string | null) =>
    reqJson<TaskDiffResponse>(projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/diff`, projectId)),
  getTaskRepoFile: (taskId: string, relPath: string, projectId?: string | null) =>
    reqJson<RepoFilePreviewResponse>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/repo-file?path=${encodeURIComponent(relPath)}`, projectId),
    ),
  runTaskChecks: (
    taskId: string,
    opts: { checkIds?: string[]; postSystemMessage?: boolean; forceFresh?: boolean } = {},
    projectId?: string | null,
  ) =>
    reqJson<{ snapshot: TaskChecksSnapshot; detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/checks`, projectId),
      { method: "POST", body: JSON.stringify(opts) },
    ),
  getCheckLog: (taskId: string, resultId: string, projectId?: string | null) =>
    reqJson<{ log: string }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/checks/${encodeURIComponent(resultId)}/log`, projectId),
    ),
  suggestDeliveryText: (
    taskId: string,
    input: { target?: ModelTarget; force?: boolean } = {},
    projectId?: string | null,
    signal?: AbortSignal,
  ) =>
    reqJson<DeliverySuggestResponse>(projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/deliver/suggest`, projectId), {
      method: "POST",
      body: JSON.stringify(input),
      signal,
    }),
  mergeTask: (
    taskId: string,
    commitMessage?: string,
    projectId?: string | null,
    opts?: { push?: boolean; remote?: string; targetBranch?: string; deleteSourceBranch?: boolean },
  ) =>
    reqJson<{ delivery: TaskDeliveryState; cascadeResults: CascadeSyncItemResult[]; detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/deliver/merge`, projectId),
      {
        method: "POST",
        body: JSON.stringify({
          commitMessage,
          ...(opts?.targetBranch ? { targetBranch: opts.targetBranch } : {}),
          ...(opts?.deleteSourceBranch ? { deleteSourceBranch: true } : {}),
          ...(opts?.push ? { push: true } : {}),
          ...(opts?.remote ? { remote: opts.remote } : {}),
        }),
      },
    ),
  commitAttachedBranch: (
    taskId: string,
    opts: { commitMessage?: string; push?: boolean; remote?: string; releaseLocalWorktree?: boolean } = {},
    projectId?: string | null,
  ) =>
    reqJson<{ delivery: TaskDeliveryState; detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/deliver/commit`, projectId),
      {
        method: "POST",
        body: JSON.stringify(opts),
      },
    ),
  pushTaskDelivery: (taskId: string, projectId?: string | null, opts?: { remote?: string; expectedCommitHash?: string }) =>
    reqJson<{ delivery: TaskDeliveryState; detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/deliver/push`, projectId),
      {
        method: "POST",
        body: JSON.stringify({
          ...(opts?.remote ? { remote: opts.remote } : {}),
          ...(opts?.expectedCommitHash ? { expectedCommitHash: opts.expectedCommitHash } : {}),
        }),
      },
    ),
  createTaskPr: (
    taskId: string,
    input: { commitMessage?: string; prTitle?: string; prBody?: string; baseBranch?: string; releaseLocalWorktree?: boolean },
    projectId?: string | null,
  ) =>
    reqJson<{ delivery: TaskDeliveryState; pr: TaskPrLink; detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/deliver/pr`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  syncTaskPr: (taskId: string, projectId?: string | null, opts?: { forceDiscardWorktree?: boolean }) =>
    reqJson<{
      pr: TaskPrLink;
      merged: boolean;
      cleanedWorktree: boolean;
      retainedWorktree?: boolean;
      retainReason?: string;
      detail: TaskDetail;
    }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/deliver/sync-pr`, projectId),
      {
        method: "POST",
        ...(opts?.forceDiscardWorktree ? { body: JSON.stringify({ forceDiscardWorktree: true }) } : {}),
      },
    ),
  syncWorktree: (taskId: string, projectId?: string | null) =>
    reqJson<{ synced: boolean; conflict: boolean; message: string }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/worktree/sync`, projectId),
      { method: "POST" },
    ),
  rollbackWorktree: (taskId: string, commitHash: string, projectId?: string | null) =>
    reqJson<{ head: string; diffStats: TaskDiffStats }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/worktree/rollback`, projectId),
      { method: "POST", body: JSON.stringify({ commitHash }) },
    ),
  previewTaskRewind: (taskId: string, messageId: string, projectId?: string | null) =>
    reqJson<{ preview: TaskRewindPreview }>(
      projectUrl(
        `/api/tasks/${encodeURIComponent(taskId)}/rewind/preview?messageId=${encodeURIComponent(messageId)}`,
        projectId,
      ),
    ),
  rewindTask: (taskId: string, input: { messageId: string; mode: TaskRewindMode }, projectId?: string | null) =>
    reqJson<{ result: TaskRewindResult; detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/rewind`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  undoTaskRewind: (taskId: string, backupId: string, projectId?: string | null) =>
    reqJson<{ restoredCode: boolean; restoredPlan: boolean; diffStats: TaskDiffStats; detail: TaskDetail }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/rewind/undo`, projectId),
      { method: "POST", body: JSON.stringify({ backupId }) },
    ),
  cleanupWorktree: (taskId: string, force = false, projectId?: string | null) =>
    reqJson<{ cleaned: boolean; hadUnsavedWork: boolean }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/worktree/cleanup`, projectId),
      { method: "POST", body: JSON.stringify({ force }) },
    ),
  startPreview: (taskId: string, projectId?: string | null) =>
    reqJson<{ preview: SandboxPreviewInfo }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/preview`, projectId),
      { method: "POST" },
    ),
  createTaskTerminal: (
    taskId: string,
    input: { cols?: number; rows?: number; reuseExisting?: boolean } = {},
    projectId?: string | null,
  ) =>
    reqJson<{ terminal: TerminalSessionInfo }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/terminals`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  closeTaskTerminal: (taskId: string, termId: string, projectId?: string | null) =>
    reqJson<{ closed: boolean }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/terminals/${encodeURIComponent(termId)}`, projectId),
      { method: "DELETE" },
    ),
  stopPreview: (taskId: string, projectId?: string | null) =>
    reqJson<{ preview: SandboxPreviewInfo }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/preview`, projectId),
      { method: "DELETE" },
    ),

  // Scratch artifacts & Promote from general conversation
  listScratchFiles: (taskId: string, projectId?: string | null) =>
    reqJson<{ files: ScratchFileEntry[] }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/scratch-files`, projectId),
    ),
  getScratchFilePreview: (taskId: string, relPath: string, projectId?: string | null) =>
    reqJson<ScratchFilePreviewResponse>(
      projectUrl(
        `/api/tasks/${encodeURIComponent(taskId)}/scratch-files/content?path=${encodeURIComponent(relPath)}`,
        projectId,
      ),
    ),
  promoteTask: (
    taskId: string,
    input: {
      targetProjectId: string;
      title?: string;
      useWorktree?: boolean;
      closeSource?: boolean;
      initialPrompt?: string;
      runnerOverride?: ModelTarget;
    },
    projectId?: string | null,
  ) =>
    reqJson<PromoteTaskResponse>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/promote`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),
  previewTaskHandoff: (taskId: string, goal?: string, projectId?: string | null) => {
    const qs = new URLSearchParams();
    if (goal && goal.trim()) qs.set("goal", goal.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return reqJson<{ preview: TaskHandoffPreview }>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/handoff/preview${suffix}`, projectId),
    );
  },
  handoffTask: (
    taskId: string,
    input: {
      title?: string;
      goal?: string;
      briefMarkdown?: string;
      originMode?: TaskHandoffOriginMode;
      copyPlan?: boolean;
      closeSource?: boolean;
      initialPrompt?: string;
      runnerOverride?: ModelTarget;
    },
    projectId?: string | null,
  ) =>
    reqJson<HandoffTaskResponse>(
      projectUrl(`/api/tasks/${encodeURIComponent(taskId)}/handoff`, projectId),
      { method: "POST", body: JSON.stringify(input) },
    ),

  // Elicitations
  resolveElicitation: (runId: string, elicitationId: string, payload: ElicitationResponsePayload, projectId?: string | null) =>
    reqJson<Record<string, unknown>>(
      projectUrl(`/api/runs/${encodeURIComponent(runId)}/elicitations/${encodeURIComponent(elicitationId)}`, projectId),
      { method: "POST", body: JSON.stringify(payload) },
    ),
};

export type { AgentRunRecord };
