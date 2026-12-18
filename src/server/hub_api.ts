import packageInfo from "../../package.json";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readStagedAttachmentForServe, stageUpload } from "../core/attachments.ts";
import {
  ensureGeneralWorkspaceInitializedSync,
  getProjectStatus,
  getTask,
  initProject,
  isGeneralWorkspacePath,
  isProjectInitialized,
  listTasks,
  recordTaskPromotion,
  updateProjectConfig,
  type TaskPromotionCloseSkippedReason,
} from "../core/engine.ts";
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import { DEFAULT_OUTPUT_LANGUAGE, normalizeOutputLanguage } from "../core/language.ts";
import {
  GENERAL_WORKSPACE_ID,
  GENERAL_WORKSPACE_NAME,
  MAX_ATTACHMENT_TOTAL_BYTES,
  type ModelTarget,
  type PrivacyMode,
  type TaskSummary,
  type WorkspaceKind,
} from "../core/types.ts";
import type { FeishuChannelManager } from "../hub/channels/feishu_manager.ts";
import type { HubExecutor } from "../hub/executor.ts";
import {
  createRegisteredNode,
  removeRegisteredNode,
  rotateRegisteredNodeToken,
} from "../hub/nodes/node_registry.ts";
import type { NodeTunnelServer } from "../hub/nodes/node_tunnel_server.ts";
import type { RemotePreviewProxyManager } from "../hub/nodes/remote_preview_proxy.ts";
import type { SandboxPreviewInfo } from "../hub/preview.ts";
import {
  formatScopedProjectId,
  LOCAL_NODE_ID,
  parseScopedProjectId,
  type NodeSummary,
} from "../hub/nodes/types.ts";
import {
  checkHubUpdate,
  getHubVersionInfo,
  performHubUpgrade,
  scheduleHubRestart,
} from "../hub/self_update.ts";
import {
  prepareGeneralTaskPromoteBundle,
  promoteGeneralTaskToProject,
  readVerifiedPromotedAttachmentBytes,
} from "../hub/promote.ts";
import {
  deleteCustomAcpAgent,
  readAcpConfigFile,
  sanitizeCustomAcpAgent,
  testCustomAcpAgent,
  tryReadAcpConfigStatus,
  upsertCustomAcpAgent,
} from "../hub/acp_config.ts";
import {
  browseDirectory,
  clearActiveProjectForNode,
  readHubConfig,
  registerHubProject,
  removeHubProject,
  setActiveGeneralWorkspace,
  setActiveHubProject,
  setActiveRemoteProject,
  updateHubPreferences,
  updateHubProject,
  updateHubProjectMeta,
} from "../hub/registry.ts";
import { isHarnessDisabled } from "../hub/model_visibility.ts";
import { sendWebhookNotification } from "../hub/notifications.ts";
import { clearModelCooldown, summarizeTelemetry } from "../hub/telemetry.ts";
import {
  HARNESS_IDS,
  type HubConfig,
  type HubModelVisibilityConfig,
  type HubNotificationsConfig,
  type HubTerminalConfig,
} from "../hub/types.ts";
import { buildLocalProjectSnapshot, jsonResponse, readBody, type LocalProjectSnapshot } from "./project_api.ts";

export const findProjectId = (cfg: HubConfig, root: string): string | undefined => {
  if (root && isGeneralWorkspacePath(root)) return GENERAL_WORKSPACE_ID;
  return cfg.projects.find((project) => project.root === root)?.id;
};

interface HubApiContext {
  defaultRoot: string;
  /** Present in Hub mode only. */
  feishu?: FeishuChannelManager;
  /** Present in Hub mode only: manages outbound WS tunnels from remote execution nodes. */
  nodeTunnel?: NodeTunnelServer;
  /** Present in Hub mode only: reverse-proxies remote node sandbox preview ports (HTTP + WS). */
  remotePreviewProxy?: RemotePreviewProxyManager;
  hubDir?: string;
  hubMode: boolean;
  runtimeRole?: "hub" | "node";
  getBindTarget?: () => { hostname: string; port: number };
  shutdownSelf?: () => void;
  executor: HubExecutor;
  reloadWebBundle: (opts?: { manual?: boolean; broadcast?: boolean }) => Promise<{ reloaded: boolean }>;
  broadcastUi: (event: Record<string, unknown>) => void;
  ensureWatcherFor: (projectRoot: string) => void;
  closeWatcherFor?: (projectRoot: string) => void;
  stopProjectPreviews?: (projectRoot: string) => void;
  handleProjectApi: (req: Request, url: URL, root: string) => Promise<Response | null>;
}

interface CachedProjectSnapshot {
  snapshot: LocalProjectSnapshot;
  at: number;
}

const PROJECT_SNAPSHOT_TTL_MS = 3_000;

export function createHubApiHandler(context: HubApiContext) {
  const {
    feishu,
    nodeTunnel,
    remotePreviewProxy,
    hubDir,
    defaultRoot,
    hubMode,
    runtimeRole = "hub",
    getBindTarget,
    shutdownSelf,
    executor,
    reloadWebBundle,
    broadcastUi,
    ensureWatcherFor,
    closeWatcherFor,
    stopProjectPreviews,
    handleProjectApi,
  } = context;

  const localNodeName = (): string => os.hostname() || "本机";

  const buildLocalNodeSummary = (localProjectCount: number): NodeSummary => {
    const cfg = readHubConfig();
    const telemetry = summarizeTelemetry();
    return {
      id: LOCAL_NODE_ID,
      name: localNodeName(),
      isLocal: true,
      online: true,
      platform: process.platform,
      arch: process.arch,
      version: packageInfo.version,
      hostname: os.hostname(),
      lastSeenAt: Date.now(),
      connectedAt: null,
      projectCount: localProjectCount,
      harnesses: executor.getHarnessesSnapshot(),
      activeCooldowns: telemetry.activeCooldowns,
      poolCooldowns: telemetry.poolCooldowns,
      modelVisibility: cfg.modelVisibility ?? {},
      terminal: cfg.terminal,
    };
  };

  const buildAllNodeSummaries = (localProjectCount?: number): NodeSummary[] => {
    const count = localProjectCount ?? (hubMode ? readHubConfig().projects.length : 1);
    const localSummary = buildLocalNodeSummary(count);
    return nodeTunnel ? nodeTunnel.listNodeSummaries(localSummary) : [localSummary];
  };

  const hubOriginFromRequest = (req: Request, url: URL): string => {
    const host = req.headers.get("host")?.trim() || url.host;
    const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "");
    return `${proto}://${host}`;
  };

  const formatConnectCommand = (req: Request, url: URL, nodeId: string, token: string): string => {
    const origin = hubOriginFromRequest(req, url);
    return `mgs node connect ${origin} --id ${nodeId} --token ${token}`;
  };

  const resolveExplicitRemoteNodeId = (req: Request, url: URL): string | null => {
    const fromQuery = url.searchParams.get("node")?.trim();
    const fromHeader = req.headers.get("x-mangosteen-node")?.trim();
    const candidate = fromQuery || fromHeader || "";
    if (!candidate || candidate === LOCAL_NODE_ID) return null;
    return candidate;
  };

  const stripNodeQuery = (url: URL): string => {
    const next = new URL(url.toString());
    next.searchParams.delete("node");
    return `${next.pathname}${next.search}`;
  };

  const rewriteScopedProjectPath = (url: URL, localProjectId: string): string => {
    const next = new URL(url.toString());
    next.searchParams.delete("node");
    next.searchParams.set("project", localProjectId);
    return `${next.pathname}${next.search}`;
  };

  const resolveGeneralTarget = (): { root: string; projectId: string } => {
    const { root } = ensureGeneralWorkspaceInitializedSync();
    ensureWatcherFor(root);
    return { root, projectId: GENERAL_WORKSPACE_ID };
  };

  const resolveRequestTarget = (
    req: Request,
    url: URL,
    allowEmpty = false,
  ): { root: string; projectId: string | null } | null => {
    const param = url.searchParams.get("project") ?? req.headers.get("x-mangosteen-project");
    if (param) {
      if (hubMode && param === GENERAL_WORKSPACE_ID) {
        return resolveGeneralTarget();
      }
      const cfg = readHubConfig();
      const byId = cfg.projects.find((p) => p.id === param);
      if (byId) return { root: byId.root, projectId: byId.id };
      if (!hubMode && param === "default") return { root: defaultRoot, projectId: null };
      if (allowEmpty) return null;
      throw new MangosteenError("not_found", `未找到目标项目: ${param}`);
    }
    if (hubMode) {
      const cfg = readHubConfig();
      if (cfg.activeProjectId === GENERAL_WORKSPACE_ID) {
        return resolveGeneralTarget();
      }
      const active = cfg.projects.find((p) => p.id === cfg.activeProjectId) ?? cfg.projects[0];
      if (active) return { root: active.root, projectId: active.id };
      return resolveGeneralTarget();
    }
    return { root: defaultRoot, projectId: null };
  };

  const projectSnapshotCache = new Map<string, CachedProjectSnapshot>();
  let statsRefresh: Promise<void> | null = null;
  let statsRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const buildHubProjectsFast = (cfg: HubConfig) => {
    if (!hubMode) return [];
    const activeRuns = executor.listActiveRuns();
    const localRunCounts = new Map<string, number>();
    for (const run of activeRuns) {
      localRunCounts.set(run.root, (localRunCounts.get(run.root) ?? 0) + 1);
    }
    return cfg.projects.map((entry) => {
      const snap = projectSnapshotCache.get(entry.root)?.snapshot ?? buildLocalProjectSnapshot(entry.root, executor);
      projectSnapshotCache.set(entry.root, { snapshot: snap, at: Date.now() });
      return {
        ...entry,
        initialized: snap.initialized,
        isGitRepo: fs.existsSync(path.join(entry.root, ".git")),
        openCount: snap.openCount,
        attentionCount: snap.attentionCount,
        runningCount: localRunCounts.get(entry.root) ?? 0,
      };
    });
  };

  const buildGeneralWorkspaceSummary = (opts: { forceRefresh?: boolean } = {}) => {
    if (!hubMode) return null;
    const { root } = ensureGeneralWorkspaceInitializedSync();
    ensureWatcherFor(root);
    const now = Date.now();
    const cached = projectSnapshotCache.get(root);
    const snap =
      opts.forceRefresh || !cached || now - cached.at > PROJECT_SNAPSHOT_TTL_MS
        ? (() => {
            const next = buildLocalProjectSnapshot(root, executor);
            projectSnapshotCache.set(root, { snapshot: next, at: now });
            return next;
          })()
        : cached.snapshot;
    const runningCount = executor.listActiveRuns(root).length;
    return {
      id: GENERAL_WORKSPACE_ID,
      kind: "general" as const,
      name: GENERAL_WORKSPACE_NAME,
      openCount: snap.openCount,
      attentionCount: snap.attentionCount,
      runningCount,
    };
  };

  const buildHubProjectsSnapshot = (opts: { forceRefresh?: boolean } = {}) => {
    const cfg = readHubConfig();
    if (!hubMode) return { cfg, projects: [] };
    if (opts.forceRefresh) {
      for (const entry of cfg.projects) {
        try {
          projectSnapshotCache.set(entry.root, {
            snapshot: buildLocalProjectSnapshot(entry.root, executor),
            at: Date.now(),
          });
        } catch {
          // Ignore individual project refresh error.
        }
      }
    } else {
      const now = Date.now();
      for (const entry of cfg.projects) {
        const cached = projectSnapshotCache.get(entry.root);
        if (!cached || now - cached.at > PROJECT_SNAPSHOT_TTL_MS) {
          try {
            projectSnapshotCache.set(entry.root, {
              snapshot: buildLocalProjectSnapshot(entry.root, executor),
              at: now,
            });
          } catch {
            // Ignore.
          }
        }
      }
    }
    return { cfg, projects: buildHubProjectsFast(cfg) };
  };

  const handleApi = async (req: Request, url: URL): Promise<Response> => {
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    if (method === "GET" && pathname === "/api/health") {
      const versionInfo = getHubVersionInfo(hubDir);
      return jsonResponse({
        ok: true,
        root: defaultRoot,
        serverPid: process.pid,
        hubMode,
        schemaVersion: 7,
        version: versionInfo.version,
        commit: versionInfo.commit,
        installMode: versionInfo.installMode,
        protocolVersion: versionInfo.protocolVersion,
      });
    }

    if (method === "GET" && pathname === "/api/hub/version") {
      return jsonResponse(getHubVersionInfo(hubDir));
    }

    if (method === "GET" && pathname === "/api/hub/update-check") {
      if (!hubMode && runtimeRole !== "node") {
        throw new MangosteenError("capability_unsupported", "仅 Hub 或节点模式支持检查服务更新");
      }
      const result = await checkHubUpdate();
      return jsonResponse(result);
    }

    if (method === "POST" && pathname === "/api/hub/restart") {
      if (!hubMode && runtimeRole !== "node") {
        throw new MangosteenError("capability_unsupported", "仅 Hub 或节点模式支持重启主控服务");
      }
      const bind = getBindTarget?.();
      const result = scheduleHubRestart({
        hubDir,
        role: runtimeRole,
        hostname: bind?.hostname,
        port: bind?.port,
        root: defaultRoot,
        onShutdown: shutdownSelf,
      });
      return jsonResponse({ ok: true, ...result }, 202);
    }

    if (method === "POST" && pathname === "/api/hub/upgrade") {
      if (!hubMode && runtimeRole !== "node") {
        throw new MangosteenError("capability_unsupported", "仅 Hub 或节点模式支持升级主控服务");
      }
      const bind = getBindTarget?.();
      const result = await performHubUpgrade({
        hubDir,
        role: runtimeRole,
        hostname: bind?.hostname,
        port: bind?.port,
        root: defaultRoot,
        onShutdown: shutdownSelf,
      });
      return jsonResponse(result, result.restarting ? 202 : 200);
    }

    // Explicit node proxy prefix: /api/nodes/:nodeId/... (reject nested node prefixes)
    const nodeProxyMatch = /^\/api\/nodes\/([a-z0-9][a-z0-9-]{0,31})(\/.*)$/.exec(pathname);
    if (nodeProxyMatch) {
      const targetNodeId = nodeProxyMatch[1]!;
      const innerPath = nodeProxyMatch[2]!;
      if (/^\/api\/nodes\//.test(innerPath)) {
        throw new MangosteenError("invalid_input", "不支持嵌套的节点代理路径");
      }
      const restPath = `${innerPath}${url.search}`;
      if (targetNodeId === LOCAL_NODE_ID) {
        const localUrl = new URL(restPath, url.origin);
        return handleApi(req, localUrl);
      }
      if (!nodeTunnel) {
        throw new MangosteenError("capability_unsupported", "仅 Hub 模式支持远端节点代理");
      }
      return nodeTunnel.proxyHttp(targetNodeId, req, restPath);
    }

    if (method === "POST" && pathname === "/api/uploads") {
      const remoteNodeId = resolveExplicitRemoteNodeId(req, url);
      if (remoteNodeId && nodeTunnel) {
        return nodeTunnel.proxyHttp(remoteNodeId, req, stripNodeQuery(url));
      }
      const contentLength = Number(req.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > MAX_ATTACHMENT_TOTAL_BYTES) {
        throw new MangosteenError(
          "payload_too_large",
          `附件上传内容超过 ${Math.round(MAX_ATTACHMENT_TOTAL_BYTES / (1024 * 1024))} MB 上限`,
        );
      }
      const contentType = req.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("multipart/form-data")) {
        throw new MangosteenError("invalid_input", "附件上传必须使用 multipart/form-data");
      }
      const form = await req.formData();
      const files = form.getAll("files").filter((v): v is File => typeof v !== "string");
      if (files.length === 0) {
        throw new MangosteenError("invalid_input", "请选择至少一个附件文件");
      }
      const inputs = await Promise.all(
        files.map(async (file) => ({
          name: file.name,
          bytes: Buffer.from(await file.arrayBuffer()),
        })),
      );
      const attachments = stageUpload(inputs);
      return jsonResponse({ attachments }, 201);
    }

    const stagedAttachmentMatch = /^\/api\/uploads\/(ATT-[A-Za-z0-9][A-Za-z0-9._-]{0,59})$/.exec(pathname);
    if (method === "GET" && stagedAttachmentMatch) {
      const remoteNodeId = resolveExplicitRemoteNodeId(req, url);
      if (remoteNodeId && nodeTunnel) {
        return nodeTunnel.proxyHttp(remoteNodeId, req, stripNodeQuery(url));
      }
      const served = readStagedAttachmentForServe(decodeURIComponent(stagedAttachmentMatch[1]!));
      return new Response(new Uint8Array(served.bytes), { status: 200, headers: served.headers });
    }

    if (pathname === "/api/hub/nodes") {
      if (!hubMode) throw new MangosteenError("capability_unsupported", "仅 Hub 模式支持多设备节点管理");
      if (method === "GET") {
        return jsonResponse({ nodes: buildAllNodeSummaries() });
      }
      if (method === "POST") {
        const body = await readBody<{ id?: string; name?: string }>(req);
        const rawId = typeof body.id === "string" ? body.id : typeof body.name === "string" ? body.name : "";
        const { node, token } = createRegisteredNode(
          { id: rawId, name: typeof body.name === "string" ? body.name : undefined },
          hubDir,
        );
        broadcastUi({ type: "hub.updated", reason: "node.added", nodeId: node.id, at: Date.now() });
        const nodes = buildAllNodeSummaries();
        return jsonResponse(
          {
            node: nodes.find((n) => n.id === node.id) ?? null,
            token,
            connectCommand: formatConnectCommand(req, url, node.id, token),
            nodes,
          },
          201,
        );
      }
    }

    const hubNodeMatch = /^\/api\/hub\/nodes\/([a-z0-9][a-z0-9-]{0,31})(?:\/(rotate-token))?$/.exec(pathname);
    if (hubNodeMatch) {
      if (!hubMode) throw new MangosteenError("capability_unsupported", "仅 Hub 模式支持多设备节点管理");
      const targetNodeId = hubNodeMatch[1]!;
      const subAction = hubNodeMatch[2];
      if (targetNodeId === LOCAL_NODE_ID) {
        throw new MangosteenError("invalid_input", "本机节点不可修改或删除");
      }
      if (method === "POST" && subAction === "rotate-token") {
        const { node, token } = rotateRegisteredNodeToken(targetNodeId, hubDir);
        nodeTunnel?.disconnectNode(targetNodeId, "token rotated");
        broadcastUi({ type: "hub.updated", reason: "node.token_rotated", nodeId: node.id, at: Date.now() });
        const nodes = buildAllNodeSummaries();
        return jsonResponse({
          node: nodes.find((n) => n.id === node.id) ?? null,
          token,
          connectCommand: formatConnectCommand(req, url, node.id, token),
          nodes,
        });
      }
      if (method === "DELETE" && !subAction) {
        removeRegisteredNode(targetNodeId, hubDir);
        clearActiveProjectForNode(targetNodeId);
        nodeTunnel?.disconnectNode(targetNodeId, "node removed");
        broadcastUi({ type: "hub.updated", reason: "node.removed", nodeId: targetNodeId, at: Date.now() });
        return jsonResponse({ ok: true, nodes: buildAllNodeSummaries() });
      }
    }

    if (method === "GET" && pathname === "/api/hub/state") {
      const forceStats = url.searchParams.get("stats") === "1";
      const { cfg, projects: localProjects } = buildHubProjectsSnapshot({ forceRefresh: forceStats });
      const generalWorkspace = buildGeneralWorkspaceSummary({ forceRefresh: forceStats });
      const harnesses = executor.getHarnessesSnapshot();
      const telemetry = summarizeTelemetry();
      const hostName = localNodeName();
      const taggedLocalProjects = localProjects.map((p) => ({
        ...p,
        nodeId: LOCAL_NODE_ID,
        nodeName: hostName,
        nodeOnline: true,
      }));
      const remoteProjects = hubMode && nodeTunnel ? nodeTunnel.listRemoteProjects() : [];
      const allProjects = hubMode ? [...taggedLocalProjects, ...remoteProjects] : [];
      const nodes = buildAllNodeSummaries(localProjects.length);
      const activeId = hubMode
        ? cfg.activeProjectId === GENERAL_WORKSPACE_ID
          ? GENERAL_WORKSPACE_ID
          : cfg.activeProjectId && allProjects.some((p) => p.id === cfg.activeProjectId)
            ? cfg.activeProjectId
            : (allProjects[0]?.id ?? GENERAL_WORKSPACE_ID)
        : null;
      const localActiveRuns = executor.listActiveRuns().map((run) => ({
        ...run,
        projectId: findProjectId(cfg, run.root),
        nodeId: LOCAL_NODE_ID,
        nodeName: hostName,
      }));
      const remoteActiveRuns = hubMode && nodeTunnel ? nodeTunnel.listRemoteActiveRuns() : [];
      const localElicitations = executor.listPendingElicitations().map((item) => ({
        ...item,
        projectId: findProjectId(cfg, item.root),
        nodeId: LOCAL_NODE_ID,
        nodeName: hostName,
      }));
      const remoteElicitations = hubMode && nodeTunnel ? nodeTunnel.listRemotePendingElicitations() : [];

      return jsonResponse({
        hubMode,
        activeProjectId: activeId,
        generalWorkspace,
        nodes,
        projects: allProjects,
        harnesses,
        outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
        modelVisibility: cfg.modelVisibility ?? {},
        notifications: cfg.notifications ?? {},
        terminal: cfg.terminal ?? {},
        activeRuns: [...localActiveRuns, ...remoteActiveRuns],
        pendingElicitations: [...localElicitations, ...remoteElicitations],
        cooldownCount: telemetry.activeCooldowns.length,
        activeCooldowns: telemetry.activeCooldowns,
        poolCooldowns: telemetry.poolCooldowns,
      });
    }

    if (method === "PUT" && pathname === "/api/hub/preferences") {
      const remoteNodeId = resolveExplicitRemoteNodeId(req, url);
      if (remoteNodeId && nodeTunnel) {
        const res = await nodeTunnel.proxyHttp(remoteNodeId, req, stripNodeQuery(url));
        if (res.ok) {
          broadcastUi({ type: "hub.updated", reason: "preferences.updated", nodeId: remoteNodeId, at: Date.now() });
        }
        return res;
      }
      const body = await readBody(req);
      const outputLanguage = body.outputLanguage !== undefined ? normalizeOutputLanguage(body.outputLanguage) : undefined;
      if (body.outputLanguage !== undefined && !outputLanguage) {
        throw new MangosteenError("invalid_input", `不支持的输出语言: ${String(body.outputLanguage)}`);
      }
      let modelVisibility: HubModelVisibilityConfig | null | undefined;
      if (body.modelVisibility !== undefined) {
        if (body.modelVisibility === null) {
          modelVisibility = null;
        } else if (typeof body.modelVisibility === "object" && !Array.isArray(body.modelVisibility)) {
          modelVisibility = body.modelVisibility as HubModelVisibilityConfig;
        } else {
          throw new MangosteenError("invalid_input", "modelVisibility 必须为对象或 null");
        }
      }
      let notifications: HubNotificationsConfig | null | undefined;
      if (body.notifications !== undefined) {
        if (body.notifications === null) {
          notifications = null;
        } else if (typeof body.notifications === "object" && !Array.isArray(body.notifications)) {
          notifications = body.notifications as HubNotificationsConfig;
        } else {
          throw new MangosteenError("invalid_input", "notifications 必须为对象或 null");
        }
      }
      let terminal: HubTerminalConfig | null | undefined;
      if (body.terminal !== undefined) {
        if (body.terminal === null) {
          terminal = null;
        } else if (typeof body.terminal === "object" && !Array.isArray(body.terminal)) {
          terminal = body.terminal as HubTerminalConfig;
        } else {
          throw new MangosteenError("invalid_input", "terminal 必须为对象或 null");
        }
      }
      const prevVisibility = readHubConfig().modelVisibility;
      const cfg = updateHubPreferences({ outputLanguage, modelVisibility, notifications, terminal });
      const reenabledAny = HARNESS_IDS.some(
        (id) => isHarnessDisabled(prevVisibility, id) && !isHarnessDisabled(cfg.modelVisibility, id),
      );
      if (reenabledAny) {
        executor.triggerHarnessesCheck();
      }
      broadcastUi({ type: "hub.updated", reason: "preferences.updated", at: Date.now() });
      return jsonResponse({
        outputLanguage: cfg.outputLanguage ?? DEFAULT_OUTPUT_LANGUAGE,
        modelVisibility: cfg.modelVisibility ?? {},
        notifications: cfg.notifications ?? {},
        terminal: cfg.terminal ?? {},
      });
    }

    if (pathname === "/api/hub/feishu" || pathname.startsWith("/api/hub/feishu/")) {
      if (!feishu) throw new MangosteenError("capability_unsupported", "仅 Hub 模式支持飞书机器人");
      if (method === "GET" && pathname === "/api/hub/feishu") {
        return jsonResponse(feishu.getSettings());
      }
      if (method === "PUT" && pathname === "/api/hub/feishu") {
        const body = await readBody<unknown>(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new MangosteenError("invalid_input", "请求体必须为 JSON 对象");
        }
        const fields = body as Record<string, unknown>;
        const optionalString = (key: string) => {
          const value = fields[key];
          if (value === undefined || value === null) return undefined;
          if (typeof value !== "string") throw new MangosteenError("invalid_input", `${key} 必须为字符串`);
          return value;
        };
        if (fields.enabled !== undefined && typeof fields.enabled !== "boolean") {
          throw new MangosteenError("invalid_input", "enabled 必须为布尔值");
        }
        if (fields.clearSecret !== undefined && typeof fields.clearSecret !== "boolean") {
          throw new MangosteenError("invalid_input", "clearSecret 必须为布尔值");
        }
        const settings = await feishu.update({
          enabled: fields.enabled as boolean | undefined,
          appId: optionalString("appId"),
          openId: optionalString("openId"),
          defaultProjectId: optionalString("defaultProjectId"),
          appSecret: optionalString("appSecret"),
          clearSecret: fields.clearSecret === true,
        });
        return jsonResponse(settings);
      }
      if (method === "POST" && pathname === "/api/hub/feishu/test") {
        await feishu.sendTest();
        return jsonResponse({ ok: true });
      }
      if (method === "DELETE" && pathname === "/api/hub/feishu/focus") {
        feishu.clearFocus(url.searchParams.get("taskId") ?? undefined);
        return jsonResponse(feishu.getSettings());
      }
      throw new MangosteenError("not_found", "未知的飞书接口");
    }

    if (method === "POST" && pathname === "/api/hub/notifications/test") {
      const body = await readBody<{ webhookUrl?: string; publicBaseUrl?: string }>(req);
      const saved = readHubConfig().notifications;
      const testConfig: HubNotificationsConfig = {
        webhookEnabled: true,
        webhookUrl: typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : saved?.webhookUrl,
        publicBaseUrl: typeof body.publicBaseUrl === "string" ? body.publicBaseUrl.trim() : saved?.publicBaseUrl,
      };
      const result = await sendWebhookNotification(
        testConfig,
        {
          kind: "ready_to_deliver",
          projectId: readHubConfig().activeProjectId,
          projectName: readHubConfig().projects.find((p) => p.id === readHubConfig().activeProjectId)?.name,
          taskId: "test-notification",
          taskTitle: "Webhook 连通性测试",
          title: "Mangosteen · 通知通道测试成功",
          body: "当你离开工位时，只有在需要确认信息、检查失败、审查阻塞或可交付时才会推送通知。",
          at: Date.now(),
        },
        { strict: true },
      );
      return jsonResponse({ ok: result.sent, status: result.status });
    }

    if (method === "POST" && pathname === "/api/hub/projects") {
      const body = await readBody<Record<string, unknown>>(req);
      const targetNodeId =
        typeof body.nodeId === "string" && body.nodeId.trim() && body.nodeId.trim() !== LOCAL_NODE_ID
          ? body.nodeId.trim()
          : resolveExplicitRemoteNodeId(req, url);
      if (targetNodeId && nodeTunnel) {
        const forwardedBody = { ...body };
        delete forwardedBody.nodeId;
        const remoteRes = await nodeTunnel.requestJson<{ project: { id: string; name: string; root: string } }>(
          targetNodeId,
          "POST",
          "/api/hub/projects",
          forwardedBody,
        );
        const scopedId = formatScopedProjectId(targetNodeId, remoteRes.project.id);
        if (body.activate !== false) {
          setActiveRemoteProject(scopedId);
        }
        broadcastUi({ type: "hub.updated", reason: "project.added", nodeId: targetNodeId, projectId: scopedId, at: Date.now() });
        const { projects: localProjects } = buildHubProjectsSnapshot();
        const hostName = localNodeName();
        const allProjects = [
          ...localProjects.map((p) => ({ ...p, nodeId: LOCAL_NODE_ID, nodeName: hostName, nodeOnline: true })),
          ...nodeTunnel.listRemoteProjects(),
        ];
        return jsonResponse(
          {
            project: {
              ...remoteRes.project,
              id: scopedId,
              nodeId: targetNodeId,
              nodeName: nodeTunnel.getNodeDisplayName(targetNodeId),
              nodeOnline: true,
            },
            activeProjectId: scopedId,
            projects: allProjects,
          },
          201,
        );
      }

      const rawRoot = typeof body.root === "string" ? body.root : "";
      const initPrivacy = body.initPrivacy === "local" || body.initPrivacy === "tracked" ? (body.initPrivacy as PrivacyMode) : "local";

      const { project } = registerHubProject(rawRoot, {
        name: typeof body.name === "string" ? body.name : undefined,
        activate: body.activate !== false,
      });
      if (!getProjectStatus(project.root).initialized) {
        await initProject(project.root, {
          name: project.name,
          privacyMode: initPrivacy,
        });
      }
      ensureWatcherFor(project.root);
      broadcastUi({ type: "hub.updated", reason: "project.added", projectId: project.id, at: Date.now() });
      const { cfg, projects } = buildHubProjectsSnapshot({ forceRefresh: true });
      return jsonResponse({ project, activeProjectId: cfg.activeProjectId, projects }, 201);
    }

    const hubActivateMatch = /^\/api\/hub\/projects\/([^/]+)\/activate$/.exec(pathname);
    if (method === "POST" && hubActivateMatch) {
      const projectId = decodeURIComponent(hubActivateMatch[1]!);
      const scoped = parseScopedProjectId(projectId);
      if (scoped.isRemote && nodeTunnel) {
        await nodeTunnel.requestJson(
          scoped.nodeId,
          "POST",
          `/api/hub/projects/${encodeURIComponent(scoped.localProjectId)}/activate`,
        );
        setActiveRemoteProject(projectId);
        broadcastUi({ type: "hub.updated", reason: "project.activated", nodeId: scoped.nodeId, projectId, at: Date.now() });
        const hostName = localNodeName();
        const allProjects = [
          ...buildHubProjectsSnapshot().projects.map((p) => ({ ...p, nodeId: LOCAL_NODE_ID, nodeName: hostName, nodeOnline: true })),
          ...nodeTunnel.listRemoteProjects(),
        ];
        const activated = allProjects.find((p) => p.id === projectId) ?? null;
        return jsonResponse({
          project: activated,
          activeProjectId: projectId,
          generalWorkspace: buildGeneralWorkspaceSummary(),
          projects: allProjects,
        });
      }
      if (hubMode && projectId === GENERAL_WORKSPACE_ID) {
        const { root } = ensureGeneralWorkspaceInitializedSync();
        setActiveGeneralWorkspace();
        ensureWatcherFor(root);
        broadcastUi({ type: "hub.updated", reason: "project.activated", projectId: GENERAL_WORKSPACE_ID, at: Date.now() });
        const { projects } = buildHubProjectsSnapshot();
        const generalWorkspace = buildGeneralWorkspaceSummary();
        return jsonResponse({
          project: generalWorkspace,
          activeProjectId: GENERAL_WORKSPACE_ID,
          generalWorkspace,
          projects,
        });
      }
      const { project } = setActiveHubProject(projectId);
      ensureWatcherFor(project.root);
      broadcastUi({ type: "hub.updated", reason: "project.activated", projectId: project.id, at: project.lastOpenedAt });
      const { cfg, projects } = buildHubProjectsSnapshot();
      return jsonResponse({
        project,
        activeProjectId: cfg.activeProjectId,
        generalWorkspace: buildGeneralWorkspaceSummary(),
        projects,
      });
    }

    if (method === "POST" && pathname === "/api/hub/projects/meta") {
      const body = await readBody(req);
      const id = typeof body.projectId === "string" ? body.projectId.trim() : "";
      const scoped = parseScopedProjectId(id);
      if (scoped.isRemote && nodeTunnel) {
        await nodeTunnel.requestJson(scoped.nodeId, "POST", "/api/hub/projects/meta", {
          ...body,
          projectId: scoped.localProjectId,
        });
        broadcastUi({ type: "hub.updated", reason: "project.meta", nodeId: scoped.nodeId, projectId: id, at: Date.now() });
        return jsonResponse({ ok: true });
      }
      if (id === GENERAL_WORKSPACE_ID) {
        throw new MangosteenError("invalid_input", "内置通用会话空间不支持修改项目属性");
      }
      if (!id || typeof body.pinned !== "boolean") {
        throw new MangosteenError("invalid_input", "请提供 projectId 与 pinned 字段");
      }
      updateHubProjectMeta(id, { pinned: body.pinned });
      broadcastUi({ type: "hub.updated", reason: "project.meta", projectId: id, at: Date.now() });
      return jsonResponse({ ok: true });
    }

    const hubProjectMatch = /^\/api\/hub\/projects\/([^/]+)$/.exec(pathname);
    if (method === "PATCH" && hubProjectMatch) {
      const projectId = decodeURIComponent(hubProjectMatch[1]!);
      const scoped = parseScopedProjectId(projectId);
      if (scoped.isRemote && nodeTunnel) {
        const body = await readBody(req);
        const res = await nodeTunnel.requestJson<{ project: { id: string; name: string; root: string }; rootChanged?: boolean }>(
          scoped.nodeId,
          "PATCH",
          `/api/hub/projects/${encodeURIComponent(scoped.localProjectId)}`,
          body,
        );
        broadcastUi({ type: "hub.updated", reason: "project.updated", nodeId: scoped.nodeId, projectId, at: Date.now() });
        return jsonResponse({
          ...res,
          project: { ...res.project, id: projectId, nodeId: scoped.nodeId },
        });
      }
      if (projectId === GENERAL_WORKSPACE_ID) {
        throw new MangosteenError("invalid_input", "内置通用会话空间不支持重命名或修改目录");
      }
      const body = await readBody(req);
      const existing = readHubConfig().projects.find((p) => p.id === projectId);
      if (!existing) throw new MangosteenError("not_found", `未找到已注册的项目: ${projectId}`);
      if (typeof body.root === "string") {
        const candidateRoot = canonicalRoot(body.root.trim());
        if (candidateRoot !== existing.root && executor.listActiveRuns(existing.root).length > 0) {
          throw new MangosteenError("invalid_transition", "该项目有正在运行的任务，请先停止后再修改目录路径");
        }
      }
      const { project, previousRoot } = updateHubProject(projectId, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.root === "string" ? { root: body.root } : {}),
        ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
      });
      const rootChanged = project.root !== previousRoot;
      if (rootChanged) {
        stopProjectPreviews?.(previousRoot);
        closeWatcherFor?.(previousRoot);
        projectSnapshotCache.delete(previousRoot);
        projectSnapshotCache.delete(project.root);
        ensureWatcherFor(project.root);
      }
      if (typeof body.name === "string" && isProjectInitialized(project.root)) {
        await updateProjectConfig(project.root, { name: project.name });
      }
      broadcastUi({ type: "hub.updated", reason: "project.updated", projectId: project.id, rootChanged, at: Date.now() });
      const { cfg, projects } = buildHubProjectsSnapshot({ forceRefresh: true });
      return jsonResponse({ project, rootChanged, activeProjectId: cfg.activeProjectId, projects });
    }

    if (method === "DELETE" && hubProjectMatch) {
      const projectId = decodeURIComponent(hubProjectMatch[1]!);
      const scoped = parseScopedProjectId(projectId);
      if (scoped.isRemote && nodeTunnel) {
        await nodeTunnel.requestJson(
          scoped.nodeId,
          "DELETE",
          `/api/hub/projects/${encodeURIComponent(scoped.localProjectId)}`,
        );
        broadcastUi({ type: "hub.updated", reason: "project.removed", nodeId: scoped.nodeId, projectId, at: Date.now() });
        const hostName = localNodeName();
        return jsonResponse({
          activeProjectId: readHubConfig().activeProjectId ?? (hubMode ? GENERAL_WORKSPACE_ID : null),
          generalWorkspace: buildGeneralWorkspaceSummary(),
          projects: [
            ...buildHubProjectsSnapshot().projects.map((p) => ({ ...p, nodeId: LOCAL_NODE_ID, nodeName: hostName, nodeOnline: true })),
            ...nodeTunnel.listRemoteProjects(),
          ],
        });
      }
      if (projectId === GENERAL_WORKSPACE_ID) {
        throw new MangosteenError("invalid_input", "内置通用会话空间不可移除");
      }
      const existing = readHubConfig().projects.find((p) => p.id === projectId);
      if (!existing) throw new MangosteenError("not_found", `未找到已注册的项目: ${projectId}`);
      if (executor.listActiveRuns(existing.root).length > 0) {
        throw new MangosteenError("invalid_transition", "该项目有正在运行的任务，请先停止后再移除");
      }
      stopProjectPreviews?.(existing.root);
      closeWatcherFor?.(existing.root);
      projectSnapshotCache.delete(existing.root);
      const cfg = removeHubProject(projectId);
      broadcastUi({ type: "hub.updated", reason: "project.removed", projectId, at: Date.now() });
      return jsonResponse({
        activeProjectId: cfg.activeProjectId ?? (hubMode ? GENERAL_WORKSPACE_ID : null),
        generalWorkspace: buildGeneralWorkspaceSummary(),
        projects: buildHubProjectsSnapshot().projects,
      });
    }

    if (method === "GET" && pathname === "/api/fs/browse") {
      const remoteNodeId = resolveExplicitRemoteNodeId(req, url);
      if (remoteNodeId && nodeTunnel) {
        return nodeTunnel.proxyHttp(remoteNodeId, req, stripNodeQuery(url));
      }
      return jsonResponse(browseDirectory(url.searchParams.get("path") ?? undefined));
    }

    if (method === "GET" && pathname === "/api/hub/harnesses") {
      const remoteNodeId = resolveExplicitRemoteNodeId(req, url);
      if (remoteNodeId && nodeTunnel) {
        return nodeTunnel.proxyHttp(remoteNodeId, req, stripNodeQuery(url));
      }
      return jsonResponse({ harnesses: executor.getHarnessesSnapshot() });
    }

    if (pathname === "/api/hub/acp-agents") {
      const remoteNodeId = resolveExplicitRemoteNodeId(req, url);
      if (remoteNodeId && nodeTunnel) {
        return nodeTunnel.proxyHttp(remoteNodeId, req, stripNodeQuery(url));
      }
      if (method === "GET") {
        const status = tryReadAcpConfigStatus();
        if (!status.ok) {
          return jsonResponse({
            ok: false,
            configPath: status.configPath,
            error: status.error,
            messageKey: status.messageKey,
            agents: [],
          });
        }
        return jsonResponse({
          ok: true,
          configPath: status.configPath,
          agents: status.config.agents.map(sanitizeCustomAcpAgent),
        });
      }
      if (method === "PUT") {
        const body = await readBody(req);
        const updated = upsertCustomAcpAgent(body);
        executor.triggerHarnessesCheck();
        broadcastUi({ type: "hub.updated", reason: "acp_agents.updated", at: Date.now() });
        return jsonResponse({
          ok: true,
          agents: updated.agents.map(sanitizeCustomAcpAgent),
        });
      }
    }

    const acpAgentMatch = /^\/api\/hub\/acp-agents\/([a-z0-9][a-z0-9-]{0,31})(?:\/(test))?$/.exec(pathname);
    if (acpAgentMatch) {
      const remoteNodeId = resolveExplicitRemoteNodeId(req, url);
      if (remoteNodeId && nodeTunnel) {
        return nodeTunnel.proxyHttp(remoteNodeId, req, stripNodeQuery(url));
      }
      const agentId = acpAgentMatch[1]!;
      const subAction = acpAgentMatch[2];
      if (method === "DELETE" && !subAction) {
        const res = deleteCustomAcpAgent(agentId);
        if (!res.removed) {
          throw new MangosteenError("not_found", `未找到自定义 ACP Agent: ${agentId}`);
        }
        executor.triggerHarnessesCheck();
        broadcastUi({ type: "hub.updated", reason: "acp_agents.updated", at: Date.now() });
        return jsonResponse({
          ok: true,
          removed: true,
          agents: res.config.agents.map(sanitizeCustomAcpAgent),
        });
      }
      if (method === "POST" && subAction === "test") {
        const cfg = readAcpConfigFile();
        const agent = cfg.agents.find((a) => a.id === agentId);
        if (!agent) {
          throw new MangosteenError("not_found", `未找到自定义 ACP Agent: ${agentId}`);
        }
        const result = await testCustomAcpAgent(agent, { cwd: defaultRoot });
        return jsonResponse(result);
      }
    }

    if (method === "POST" && pathname === "/api/hub/harnesses/refresh") {
      const remoteNodeId = resolveExplicitRemoteNodeId(req, url);
      if (remoteNodeId && nodeTunnel) {
        return nodeTunnel.proxyHttp(remoteNodeId, req, stripNodeQuery(url));
      }
      const harnesses = await executor.refreshHarnesses();
      broadcastUi({ type: "hub.updated", reason: "harnesses.refreshed", at: Date.now() });
      return jsonResponse({ harnesses });
    }

    if (method === "POST" && pathname === "/api/hub/telemetry/clear-cooldown") {
      const remoteNodeId = resolveExplicitRemoteNodeId(req, url);
      if (remoteNodeId && nodeTunnel) {
        return nodeTunnel.proxyHttp(remoteNodeId, req, stripNodeQuery(url));
      }
      const body = await readBody(req);
      clearModelCooldown(
        typeof body.harness === "string" ? body.harness : undefined,
        typeof body.model === "string" ? body.model : undefined,
      );
      broadcastUi({ type: "hub.updated", reason: "telemetry.cleared", at: Date.now() });
      return jsonResponse({ telemetry: summarizeTelemetry() });
    }

    if (method === "POST" && pathname === "/api/hub/reload-web") {
      const res = await reloadWebBundle({ manual: true });
      return jsonResponse({ ok: true, ...res });
    }

    if (method === "GET" && pathname === "/api/runs/elicitations") {
      const cfg = hubMode ? readHubConfig() : null;
      const elicitations = executor.listPendingElicitations().map((item) => ({
        ...item,
        ...(cfg ? { projectId: findProjectId(cfg, item.root) } : {}),
      }));
      return jsonResponse({ elicitations });
    }

    // Hub-wide cross-workspace attention queue (general workspace + all registered projects)
    if (method === "GET" && pathname === "/api/hub/attention") {
      const cfg = hubMode ? readHubConfig() : null;
      const workspaces: Array<{
        projectId: string | null;
        projectName: string;
        workspaceKind: WorkspaceKind;
        root: string;
      }> = [];
      if (hubMode && cfg) {
        const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
        workspaces.push({
          projectId: GENERAL_WORKSPACE_ID,
          projectName: GENERAL_WORKSPACE_NAME,
          workspaceKind: "general",
          root: generalRoot,
        });
        for (const proj of cfg.projects) {
          workspaces.push({
            projectId: proj.id,
            projectName: proj.name,
            workspaceKind: "project",
            root: proj.root,
          });
        }
      } else {
        const localStatus = getProjectStatus(defaultRoot);
        workspaces.push({
          projectId: null,
          projectName: localStatus.project?.name || path.basename(defaultRoot) || "当前项目",
          workspaceKind: "project",
          root: defaultRoot,
        });
      }

      const attentionStatuses = new Set(["needs_attention", "checks_failed", "review_concern", "ready_to_deliver"]);
      const hostName = localNodeName();
      const tasks: Array<
        TaskSummary & {
          projectId: string | null;
          projectName: string;
          workspaceKind: WorkspaceKind;
          nodeId: string;
          nodeName: string;
        }
      > = [];
      const workspaceByRoot = new Map<string, { projectId: string | null; projectName: string; workspaceKind: WorkspaceKind }>();

      for (const ws of workspaces) {
        workspaceByRoot.set(ws.root, {
          projectId: ws.projectId,
          projectName: ws.projectName,
          workspaceKind: ws.workspaceKind,
        });
        try {
          const runtime = executor.getRuntimeSignalsForRoot(ws.root);
          const openTasks = listTasks(ws.root, { scope: "open", runtimeByTaskId: runtime });
          for (const task of openTasks) {
            if (!attentionStatuses.has(task.derivedStatus)) continue;
            tasks.push({
              ...task,
              projectId: ws.projectId,
              projectName: ws.projectName,
              workspaceKind: ws.workspaceKind,
              nodeId: LOCAL_NODE_ID,
              nodeName: hostName,
            });
          }
        } catch {
          // Skip unreadable or uninitialized workspaces.
        }
      }

      const elicitations: Array<
        Omit<ReturnType<HubExecutor["listPendingElicitations"]>[number], "projectId"> & {
          projectId?: string | null;
          projectName?: string;
          workspaceKind?: WorkspaceKind;
          nodeId: string;
          nodeName: string;
        }
      > = executor.listPendingElicitations().map((item) => {
        const ws = workspaceByRoot.get(item.root);
        return {
          ...item,
          projectId: ws ? ws.projectId : (cfg ? findProjectId(cfg, item.root) : undefined),
          projectName: ws?.projectName,
          workspaceKind: ws?.workspaceKind,
          nodeId: LOCAL_NODE_ID,
          nodeName: hostName,
        };
      });

      if (hubMode && nodeTunnel) {
        const onlineNodeIds = nodeTunnel.listOnlineNodeIds();
        const remoteResults = await Promise.allSettled(
          onlineNodeIds.map(async (nodeId) => {
            const data = await nodeTunnel.requestJson<{
              tasks?: Array<TaskSummary & { projectId: string | null; projectName: string; workspaceKind: WorkspaceKind }>;
              elicitations?: Array<
                ReturnType<HubExecutor["listPendingElicitations"]>[number] & {
                  projectId?: string | null;
                  projectName?: string;
                  workspaceKind?: WorkspaceKind;
                }
              >;
            }>(nodeId, "GET", "/api/hub/attention", undefined, { timeoutMs: 4_000 });
            return { nodeId, nodeName: nodeTunnel.getNodeDisplayName(nodeId), data };
          }),
        );
        for (const res of remoteResults) {
          if (res.status !== "fulfilled") continue;
          const { nodeId, nodeName, data } = res.value;
          for (const task of data.tasks ?? []) {
            if (task.workspaceKind === "general" || task.projectId === GENERAL_WORKSPACE_ID) continue;
            tasks.push({
              ...task,
              projectId: task.projectId ? formatScopedProjectId(nodeId, task.projectId) : null,
              nodeId,
              nodeName,
            });
          }
          for (const item of data.elicitations ?? []) {
            if (item.workspaceKind === "general" || item.projectId === GENERAL_WORKSPACE_ID) continue;
            elicitations.push({
              ...item,
              projectId: item.projectId ? formatScopedProjectId(nodeId, item.projectId) : undefined,
              nodeId,
              nodeName,
            });
          }
        }
      }

      return jsonResponse({ tasks, elicitations });
    }

    // Promote a general conversation into a project task (cross-root)
    const promoteMatch = /^\/api\/tasks\/(task-[a-z0-9]{6,24})\/promote$/.exec(pathname);
    if (method === "POST" && promoteMatch) {
      if (!hubMode) {
        throw new MangosteenError("invalid_input", "仅多项目 Hub 模式支持将通用会话转入项目");
      }
      const sourceTaskId = promoteMatch[1]!;
      const sourceTarget = resolveRequestTarget(req, url)!;
      if (sourceTarget.projectId !== GENERAL_WORKSPACE_ID) {
        throw new MangosteenError("invalid_input", "仅支持从通用会话转入本地项目");
      }
      const body = await readBody<{
        targetProjectId?: string;
        title?: string;
        useWorktree?: boolean;
        closeSource?: boolean;
        initialPrompt?: string;
        runnerOverride?: ModelTarget;
      }>(req);
      const wantCloseSource = body.closeSource !== false;
      const finalizeSourcePromotionBestEffort = async (opts: {
        projectId: string;
        projectName: string;
        targetTaskId: string;
        targetTaskTitle: string;
      }): Promise<{
        sourceClosed: boolean;
        sourceCloseSkippedReason?: TaskPromotionCloseSkippedReason;
        sourceUpdateError?: string;
      }> => {
        try {
          let recorded: Awaited<ReturnType<typeof recordTaskPromotion>>;
          let closeSkippedReason: TaskPromotionCloseSkippedReason | undefined;
          if (wantCloseSource) {
            try {
              recorded = await executor.withExclusiveTaskLock(
                sourceTarget.root,
                sourceTaskId,
                "源通用会话正在运行，转入后将保持打开",
                async () =>
                  recordTaskPromotion(sourceTarget.root, sourceTaskId, {
                    projectId: opts.projectId,
                    projectName: opts.projectName,
                    targetTaskId: opts.targetTaskId,
                    targetTaskTitle: opts.targetTaskTitle,
                    closeSource: true,
                  }),
              );
              closeSkippedReason = recorded.closeSkippedReason;
            } catch (err) {
              if (err instanceof MangosteenError && err.code === "already_running") {
                closeSkippedReason = "running";
                recorded = await recordTaskPromotion(sourceTarget.root, sourceTaskId, {
                  projectId: opts.projectId,
                  projectName: opts.projectName,
                  targetTaskId: opts.targetTaskId,
                  targetTaskTitle: opts.targetTaskTitle,
                  closeSource: false,
                });
              } else {
                throw err;
              }
            }
          } else {
            recorded = await recordTaskPromotion(sourceTarget.root, sourceTaskId, {
              projectId: opts.projectId,
              projectName: opts.projectName,
              targetTaskId: opts.targetTaskId,
              targetTaskTitle: opts.targetTaskTitle,
              closeSource: false,
            });
            closeSkippedReason = recorded.closeSkippedReason;
          }
          projectSnapshotCache.delete(sourceTarget.root);
          broadcastUi({
            type: "task.updated",
            root: sourceTarget.root,
            projectId: GENERAL_WORKSPACE_ID,
            taskId: sourceTaskId,
          });
          return {
            sourceClosed: recorded.state.status === "closed",
            ...(closeSkippedReason ? { sourceCloseSkippedReason: closeSkippedReason } : {}),
          };
        } catch (err) {
          // Target task is already persisted; degrade cleanly instead of dropping targetTaskId.
          return {
            sourceClosed: false,
            sourceUpdateError: err instanceof Error ? err.message : String(err),
          };
        }
      };
      const targetProjectId = typeof body.targetProjectId === "string" ? body.targetProjectId.trim() : "";
      if (!targetProjectId || targetProjectId === GENERAL_WORKSPACE_ID) {
        throw new MangosteenError("invalid_input", "请选择有效的目标本地项目");
      }
      const scopedTarget = parseScopedProjectId(targetProjectId);
      if (scopedTarget.isRemote) {
        if (!nodeTunnel || !nodeTunnel.isNodeOnline(scopedTarget.nodeId)) {
          throw new MangosteenError("node_offline", "目标远端节点当前离线，请待节点上线后再转入");
        }
        const remoteProj = nodeTunnel.listRemoteProjects().find((p) => p.id === targetProjectId);
        if (!remoteProj) {
          throw new MangosteenError("not_found", `未找到目标远端项目: ${targetProjectId}`);
        }
        const bundle = prepareGeneralTaskPromoteBundle({
          sourceRoot: sourceTarget.root,
          sourceTaskId,
          title: typeof body.title === "string" ? body.title : undefined,
        });

        let stagedAttachmentIds: string[] = [];
        let attachmentMetadata: Array<{ stagedId: string; source?: "user" | "assistant"; caption?: string }> = [];
        if (bundle.attachments.length > 0) {
          const form = new FormData();
          for (const item of bundle.attachments) {
            const bytes = readVerifiedPromotedAttachmentBytes(item);
            form.append("files", new Blob([new Uint8Array(bytes)], { type: item.meta.mimeType }), item.meta.name);
          }
          const uploadReq = new Request("http://hub.internal/api/uploads", { method: "POST", body: form });
          const uploadRes = await nodeTunnel.proxyHttp(scopedTarget.nodeId, uploadReq, "/api/uploads");
          const uploadJson = (await uploadRes.json().catch(() => null)) as {
            attachments?: Array<{ id: string }>;
            error?: { message?: string };
          } | null;
          if (!uploadRes.ok || !uploadJson?.attachments) {
            throw new MangosteenError("execution_failed", uploadJson?.error?.message || "跨设备转入时附件上传失败");
          }
          stagedAttachmentIds = uploadJson.attachments.map((att) => att.id);
          attachmentMetadata = uploadJson.attachments.flatMap((att, index) => {
            const srcMeta = bundle.attachments[index]?.meta;
            if (!srcMeta || (!srcMeta.source && !srcMeta.caption)) return [];
            return [{
              stagedId: att.id,
              ...(srcMeta.source ? { source: srcMeta.source } : {}),
              ...(srcMeta.caption ? { caption: srcMeta.caption } : {}),
            }];
          });
        }

        const remoteRes = await nodeTunnel.requestJson<{
          detail: { state: { id: string; title?: string } };
          copiedPlan: boolean;
          copiedAttachmentsCount: number;
          hasSummary: boolean;
          dispatch?: unknown;
          dispatchError?: string;
        }>(
          scopedTarget.nodeId,
          "POST",
          `/api/tasks/import-promoted?project=${encodeURIComponent(scopedTarget.localProjectId)}`,
          {
            title: bundle.title,
            useWorktree: body.useWorktree,
            planMarkdown: bundle.planMarkdown,
            compactedSummary: bundle.compactedSummary,
            handoffMarkdown: bundle.handoffMarkdown,
            stagedAttachmentIds,
            ...(attachmentMetadata.length > 0 ? { attachmentMetadata } : {}),
            systemNotice: bundle.systemNotice,
            ...(typeof body.initialPrompt === "string" && body.initialPrompt.trim()
              ? { initialPrompt: body.initialPrompt.trim() }
              : {}),
            ...(body.runnerOverride ? { runnerOverride: body.runnerOverride } : {}),
          },
        );

        setActiveRemoteProject(targetProjectId);
        const createdTaskId = remoteRes.detail?.state?.id;
        const remoteProjectName = `[${remoteProj.nodeName}] ${remoteProj.name}`;
        let sourceStatus: {
          sourceClosed: boolean;
          sourceCloseSkippedReason?: TaskPromotionCloseSkippedReason;
          sourceUpdateError?: string;
        } = { sourceClosed: false };
        if (createdTaskId) {
          sourceStatus = await finalizeSourcePromotionBestEffort({
            projectId: targetProjectId,
            projectName: remoteProjectName,
            targetTaskId: createdTaskId,
            targetTaskTitle: remoteRes.detail?.state?.title || bundle.title,
          });
          broadcastUi({
            type: "task.updated",
            root: remoteProj.root,
            projectId: targetProjectId,
            nodeId: scopedTarget.nodeId,
            taskId: createdTaskId,
          });
        }
        broadcastUi({
          type: "hub.updated",
          reason: "task.promoted",
          nodeId: scopedTarget.nodeId,
          projectId: targetProjectId,
          at: Date.now(),
        });
        return jsonResponse(
          {
            projectId: targetProjectId,
            projectName: remoteProjectName,
            detail: remoteRes.detail,
            copiedPlan: remoteRes.copiedPlan,
            copiedAttachmentsCount: remoteRes.copiedAttachmentsCount,
            hasSummary: remoteRes.hasSummary,
            sourceClosed: sourceStatus.sourceClosed,
            ...(sourceStatus.sourceCloseSkippedReason
              ? { sourceCloseSkippedReason: sourceStatus.sourceCloseSkippedReason }
              : {}),
            ...(sourceStatus.sourceUpdateError ? { sourceUpdateError: sourceStatus.sourceUpdateError } : {}),
            dispatch: remoteRes.dispatch ?? null,
            ...(remoteRes.dispatchError ? { dispatchError: remoteRes.dispatchError } : {}),
          },
          201,
        );
      }
      const cfg = readHubConfig();
      const targetProject = cfg.projects.find((p) => p.id === targetProjectId);
      if (!targetProject) {
        throw new MangosteenError("not_found", `未找到目标项目: ${targetProjectId}`);
      }

      const promoted = await promoteGeneralTaskToProject({
        sourceRoot: sourceTarget.root,
        sourceTaskId,
        targetRoot: targetProject.root,
        title: typeof body.title === "string" ? body.title : undefined,
        useWorktree: body.useWorktree,
      });

      const sourceStatus = await finalizeSourcePromotionBestEffort({
        projectId: targetProject.id,
        projectName: targetProject.name,
        targetTaskId: promoted.task.id,
        targetTaskTitle: promoted.task.title,
      });

      setActiveHubProject(targetProject.id);
      ensureWatcherFor(targetProject.root);

      let dispatchResult = null;
      let dispatchError: string | null = null;
      if (typeof body.initialPrompt === "string" && body.initialPrompt.trim()) {
        try {
          dispatchResult = await executor.dispatchTaskTurn(targetProject.root, promoted.task.id, {
            text: body.initialPrompt.trim(),
            mode: "auto",
            runnerOverride: body.runnerOverride,
            dispatch: "send",
          });
        } catch (err) {
          dispatchError = err instanceof Error ? err.message : String(err);
        }
      }

      const runtime = executor.getRuntimeSignalsForRoot(targetProject.root).get(promoted.task.id);
      const detail = getTask(targetProject.root, promoted.task.id, { runtime });
      projectSnapshotCache.delete(targetProject.root);
      broadcastUi({
        type: "task.updated",
        root: targetProject.root,
        projectId: targetProject.id,
        taskId: promoted.task.id,
      });
      broadcastUi({
        type: "hub.updated",
        reason: "task.promoted",
        projectId: targetProject.id,
        at: Date.now(),
      });

      return jsonResponse(
        {
          projectId: targetProject.id,
          projectName: targetProject.name,
          detail,
          copiedPlan: promoted.copiedPlan,
          copiedAttachmentsCount: promoted.copiedAttachmentsCount,
          hasSummary: promoted.hasSummary,
          sourceClosed: sourceStatus.sourceClosed,
          ...(sourceStatus.sourceCloseSkippedReason
            ? { sourceCloseSkippedReason: sourceStatus.sourceCloseSkippedReason }
            : {}),
          ...(sourceStatus.sourceUpdateError ? { sourceUpdateError: sourceStatus.sourceUpdateError } : {}),
          dispatch: dispatchResult,
          ...(dispatchError ? { dispatchError } : {}),
        },
        201,
      );
    }

    // Elicitation responses may omit `?project=`, so auto-route by explicit node or live ownership.
    const elicitRespondMatch = /^\/api\/runs\/([A-Za-z0-9._-]+)\/elicitations\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (method === "POST" && elicitRespondMatch && nodeTunnel) {
      const runId = elicitRespondMatch[1]!;
      const elicitationId = elicitRespondMatch[2]!;
      const projectParam = url.searchParams.get("project") ?? req.headers.get("x-mangosteen-project") ?? "";
      const remoteNodeId =
        resolveExplicitRemoteNodeId(req, url) ??
        (parseScopedProjectId(projectParam).isRemote ? parseScopedProjectId(projectParam).nodeId : null) ??
        nodeTunnel.findNodeForElicitation(elicitationId) ??
        nodeTunnel.findNodeForRun(runId);
      if (remoteNodeId && remoteNodeId !== LOCAL_NODE_ID) {
        const parsedProject = parseScopedProjectId(projectParam);
        const rewrittenPath = parsedProject.isRemote
          ? rewriteScopedProjectPath(url, parsedProject.localProjectId)
          : stripNodeQuery(url);
        return nodeTunnel.proxyHttp(remoteNodeId, req, rewrittenPath);
      }
    }

    // Project-scoped routes (?project=<id> or ?project=<nodeId>::<localId>)
    const projectParam = url.searchParams.get("project") ?? req.headers.get("x-mangosteen-project");
    if (projectParam && nodeTunnel) {
      const scoped = parseScopedProjectId(projectParam);
      if (scoped.isRemote) {
        const rewrittenPath = rewriteScopedProjectPath(url, scoped.localProjectId);
        const remotePreviewMatch = /^\/api\/tasks\/(task-[a-z0-9]{6,24})(?:\/(preview))?$/.exec(pathname);
        if (remotePreviewProxy && remotePreviewMatch) {
          const taskId = remotePreviewMatch[1]!;
          const isPreviewRoute = remotePreviewMatch[2] === "preview";
          if (isPreviewRoute && method === "DELETE") {
            remotePreviewProxy.closeForTask(scoped.nodeId, scoped.localProjectId, taskId);
            return nodeTunnel.proxyHttp(scoped.nodeId, req, rewrittenPath);
          }
          if ((isPreviewRoute && (method === "GET" || method === "POST")) || (!isPreviewRoute && method === "GET")) {
            const upstreamRes = await nodeTunnel.proxyHttp(scoped.nodeId, req, rewrittenPath);
            if (!upstreamRes.ok) return upstreamRes;
            const parsed = (await upstreamRes.json().catch(() => null)) as Record<string, unknown> | null;
            if (!parsed || typeof parsed !== "object") return upstreamRes;
            if (parsed.preview && typeof parsed.preview === "object" && !Array.isArray(parsed.preview)) {
              parsed.preview = remotePreviewProxy.rewritePreviewInfo(
                scoped.nodeId,
                scoped.localProjectId,
                taskId,
                parsed.preview as SandboxPreviewInfo,
                req.headers.get("host"),
              );
            }
            return jsonResponse(parsed, upstreamRes.status);
          }
        }
        return nodeTunnel.proxyHttp(scoped.nodeId, req, rewrittenPath);
      }
    }

    const target = resolveRequestTarget(req, url)!;
    const handled = await handleProjectApi(req, url, target.root);
    if (handled) return handled;

    return jsonResponse({ error: { code: "not_found", message: `未知接口: ${method} ${pathname}` } }, 404);
  };

  return Object.assign(handleApi, {
    stop() {
      stopped = true;
      void statsRefresh;
      clearTimeout(statsRefreshTimer);
      statsRefreshTimer = undefined;
    },
  });
}
