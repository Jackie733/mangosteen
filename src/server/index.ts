import packageInfo from "../../package.json";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ServerWebSocket } from "bun";
import {
  ensureGeneralWorkspaceInitializedSync,
  generalWorkspaceRoot,
  isGeneralWorkspacePath,
} from "../core/engine.ts";
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import type { GitHubCommandDeps } from "../core/github.ts";
import { hubBindUrl } from "../core/net.ts";
import {
  readNodeExportConfig,
  validateNodeExportAgainstClient,
  type NodeExportConfig,
} from "../core/node_export.ts";
import {
  buildRuntimeCapabilities,
  ensureRuntimeId,
  readRuntimeLockRecord,
} from "../core/runtime_lease.ts";
import { GENERAL_WORKSPACE_ID, GENERAL_WORKSPACE_NAME } from "../core/types.ts";
import { appendHubLifecycleEvent, isPidAlive } from "../hub/diagnostics.ts";
import { HubExecutor } from "../hub/executor.ts";
import { createFeishuChannelManager } from "../hub/channels/feishu_manager.ts";
import { createHubChannelBackend } from "../hub/channels/workspace_backend.ts";
import { readNodeClientConfig } from "../hub/nodes/node_registry.ts";
import {
  attachNodeTransport,
  buildOutboundNodeEventFilter,
  type AttachedNodeTransportHandle,
} from "../hub/nodes/node_runtime.ts";
import { NodeTunnelServer, type TunnelStreamHandle } from "../hub/nodes/node_tunnel_server.ts";
import { RemotePreviewProxyManager } from "../hub/nodes/remote_preview_proxy.ts";
import {
  LOCAL_NODE_ID,
  parseScopedProjectId,
  type NodeClientConfig,
  type NodeExportStatus,
} from "../hub/nodes/types.ts";
import { AutomationService } from "../hub/automations.ts";
import { queryAutomationTask } from "../hub/automation_ask.ts";
import { queryGitee } from "../hub/automation_gitee.ts";
import { sendWebhookNotification, type AttentionNotificationKind } from "../hub/notifications.ts";
import { PreviewManager } from "../hub/preview.ts";
import { createProjectWatchers } from "../hub/project_watchers.ts";
import { PrWatcher } from "../hub/pr_watcher.ts";
import { TerminalManager } from "../hub/terminal.ts";
import {
  findHubProjectIdByRoot,
  isAutoRegistrableProjectRoot,
  readDaemonInfo,
  readHubConfig,
  registerHubProject,
  removeDaemonInfo,
  resolveHubDir,
  writeDaemonInfo,
} from "../hub/registry.ts";
import {
  clearLoginFailures,
  createHubAuthorizationMatcher,
  createSessionVerifier,
  ensureAuthCredentials,
  expiredSessionCookieHeader,
  isCrossOriginRequest,
  isLocalRequest,
  isLoopbackBind,
  isSecureRequest,
  issueSessionToken,
  loginLockRemainingMs,
  parseAllowedOrigins,
  recordLoginFailure,
  sessionCookieHeader,
  verifyLoginPassword,
} from "./auth.ts";
import {
  createUiScopeFilter,
  RuntimeEventBus,
  type RuntimeEventScope,
  type RuntimeEventSource,
} from "./event_bus.ts";
import { createHubApiHandler } from "./hub_api.ts";
import { createMobileSubsystem, type MobileSubsystem } from "./mobile/index.ts";
import { createProjectApiHandler, httpStatusForError, jsonResponse, readBody } from "./project_api.ts";
import { createWebAssets } from "./web_assets.ts";

type WsClientData =
  | { kind: "ui"; scope: RuntimeEventScope; isLocal: boolean; unsubscribe?: () => void }
  | { kind: "node"; nodeId: string; nodeName: string; tokenHash: string }
  | { kind: "mobile"; sessionId?: string }
  | { kind: "terminal"; termId: string; cursor?: number; isLocal?: boolean; unsubscribe?: () => void }
  | { kind: "remote_terminal"; nodeId: string; termId: string; cursor?: number; isLocal?: boolean; tunnelStream?: TunnelStreamHandle };

export interface StartMangosteenServerOptions {
  root: string;
  port?: number;
  hostname?: string;
  writeDiscovery?: boolean;
  hubMode?: boolean;
  webDir?: string;
  executor?: HubExecutor;
  githubDeps?: GitHubCommandDeps;
  /** Extra browser origins allowed to call the API (defaults to `MANGOSTEEN_ALLOW_ORIGINS`). */
  allowedOrigins?: string[];
  /** Optional pre-resolved runtimeId (defaults to `ensureRuntimeId(hubDir)`). */
  runtimeId?: string;
  /** Optional pre-resolved instanceNonce (defaults to `readRuntimeLockRecord(hubDir)?.instanceNonce ?? randomUUID()`). */
  instanceNonce?: string;
  /** Injectable fetch implementation for Bark E2EE push tests. */
  barkFetchImpl?: typeof fetch;
}

export interface MangosteenServerHandle {
  port: number;
  url: string;
  root: string;
  stop(): void;
  waitForShutdown?(): Promise<void>;
}

/**
 * Single authoritative terminal target-node resolver shared by the remote-terminal security guard,
 * `/ws/terminal` upgrade, and HTTP terminal route dispatch so authorization and routing can never
 * disagree on selector precedence. Returns `null` on malformed or nested `/api/nodes/` paths.
 */
export function resolveTerminalTargetNode(req: Request, url: URL): { targetNodeId: string } | null {
  const pathname = url.pathname;
  if (pathname === "/ws/terminal") {
    const explicitNode = url.searchParams.get("node")?.trim();
    const projectParam = url.searchParams.get("project")?.trim() ?? "";
    return { targetNodeId: explicitNode || parseScopedProjectId(projectParam).nodeId };
  }
  if (pathname.startsWith("/api/nodes/")) {
    const match = /^\/api\/nodes\/([a-z0-9][a-z0-9-]{0,31})(\/.*)$/.exec(pathname);
    if (!match) return null;
    const nodeId = match[1]!;
    const innerPath = match[2]!;
    if (/^\/api\/nodes\//.test(innerPath)) return null;
    if (nodeId !== LOCAL_NODE_ID) {
      return { targetNodeId: nodeId };
    }
    // `/api/nodes/local/...` recurses locally into `handleApi` with `innerPath`.
    const projectParam = url.searchParams.get("project") ?? req.headers.get("x-mangosteen-project") ?? "";
    return { targetNodeId: parseScopedProjectId(projectParam.trim()).nodeId };
  }
  // Direct HTTP terminal routes (`/api/tasks/:id/terminals...`) route strictly by scoped project.
  const projectParam = url.searchParams.get("project") ?? req.headers.get("x-mangosteen-project") ?? "";
  return { targetNodeId: parseScopedProjectId(projectParam.trim()).nodeId };
}

export async function startMangosteenServer(options: StartMangosteenServerOptions): Promise<MangosteenServerHandle> {
  const defaultRoot = canonicalRoot(options.root);
  const hubMode = options.hubMode === true;
  const hostname = options.hostname ?? "127.0.0.1";
  const hubDir = resolveHubDir();
  const runtimeId = options.runtimeId ?? ensureRuntimeId(hubDir);
  const instanceNonce = options.instanceNonce ?? readRuntimeLockRecord(hubDir)?.instanceNonce ?? randomUUID();
  const runtimeCapabilities = buildRuntimeCapabilities({
    scopeLocal: true,
    attachedRuntime: true,
    automations: hubMode,
  });
  if (!isLoopbackBind(hostname)) ensureAuthCredentials(hubDir);
  const isAuthenticated = createSessionVerifier(hubDir);
  const isHubAuthHeader = createHubAuthorizationMatcher(hubDir);
  const allowedOrigins = options.allowedOrigins
    ? parseAllowedOrigins(options.allowedOrigins.join(","))
    : parseAllowedOrigins(process.env.MANGOSTEEN_ALLOW_ORIGINS);
  const webDir = options.webDir ?? path.resolve(import.meta.dir, "../web");
  const isDevWeb = process.env.MANGOSTEEN_DEV_WEB === "1";

  const executor =
    options.executor ??
    new HubExecutor({
      getHubPreferences: () => {
        const cfg = readHubConfig();
        return {
          outputLanguage: cfg.outputLanguage,
          modelVisibility: cfg.modelVisibility,
          observability: cfg.observability,
        };
      },
    });

  if (hubMode && isAutoRegistrableProjectRoot(defaultRoot)) {
    registerHubProject(defaultRoot, { activate: false });
  }
  const generalWorkspace = hubMode ? ensureGeneralWorkspaceInitializedSync() : undefined;

  const getManagedRoots = () => {
    if (!hubMode) return [defaultRoot];
    const roots = [defaultRoot, ...readHubConfig().projects.map((p) => p.root)];
    const generalDir = generalWorkspaceRoot();
    if (fs.existsSync(generalDir)) {
      try {
        roots.push(canonicalRoot(generalDir));
      } catch {
        // Ignore unreadable general workspace dir.
      }
    }
    return Array.from(new Set(roots));
  };

  const uiSockets = new Set<ServerWebSocket<WsClientData>>();
  const remoteClientTerminalSockets = new Set<ServerWebSocket<WsClientData>>();

  const eventBus = new RuntimeEventBus({
    resolveProjectIdByRoot: (root) => (hubMode ? findHubProjectIdByRoot(root) : undefined),
    isGeneralWorkspaceRoot: (root) => hubMode && isGeneralWorkspacePath(root),
  });

  const broadcastUi = (event: Record<string, unknown>, source: RuntimeEventSource = "local") => {
    eventBus.publish(event, source);
  };

  const webAssets = await createWebAssets(webDir, isDevWeb, (event) => broadcastUi(event));

  executor.startBackgroundSweep(getManagedRoots);

  const hubEventListeners = new Set<(ev: Record<string, unknown>) => void>();
  const emitHubEvent = (ev: Record<string, unknown>) => {
    for (const listener of hubEventListeners) {
      try {
        listener(ev);
      } catch {
        // Ignore subscriber errors.
      }
    }
  };

  const dispatchAttentionWebhook = (ev: Record<string, unknown>, opts?: { nodeId?: string; nodeName?: string }) => {
    if (ev.type !== "task.attention" || typeof ev.taskId !== "string" || typeof ev.title !== "string") return;
    const cfg = readHubConfig();
    if (!cfg.notifications?.webhookEnabled || !cfg.notifications.webhookUrl) return;
    const rootStr = typeof ev.root === "string" ? ev.root : "";
    const isRemote = Boolean(opts?.nodeId && opts.nodeId !== LOCAL_NODE_ID);
    const isGeneralRoot = Boolean(!isRemote && hubMode && rootStr && isGeneralWorkspacePath(rootStr));
    const project = !isRemote && hubMode && rootStr && !isGeneralRoot ? cfg.projects.find((p) => p.root === rootStr) : undefined;
    const projectId =
      typeof ev.projectId === "string" && ev.projectId
        ? ev.projectId
        : isGeneralRoot
          ? GENERAL_WORKSPACE_ID
          : (project?.id ?? null);
    const rawProjectName = isGeneralRoot
      ? GENERAL_WORKSPACE_NAME
      : typeof ev.projectName === "string" && ev.projectName
        ? ev.projectName
        : project?.name;
    const projectName =
      isRemote && opts?.nodeName
        ? `[${opts.nodeName}] ${rawProjectName || projectId || ""}`.trim()
        : rawProjectName;
    void sendWebhookNotification(cfg.notifications, {
      kind: (ev.kind as AttentionNotificationKind) ?? "attention",
      projectId,
      projectName,
      taskId: ev.taskId,
      taskTitle: typeof ev.taskTitle === "string" ? ev.taskTitle : ev.taskId,
      title: ev.title,
      body: typeof ev.body === "string" ? ev.body : "",
      at: typeof ev.at === "number" ? ev.at : Date.now(),
    }).then((res) => {
      if (!res.sent && res.error) {
        console.error(`[mangosteen] webhook notification failed: ${res.error}`);
      }
    });
  };

  let mobileSubsystem: MobileSubsystem | undefined;

  const dispatchMobileBark = (ev: Record<string, unknown>) => {
    if (!mobileSubsystem) return;
    if (ev.type === "elicitation.pending" && ev.item && typeof ev.item === "object" && !Array.isArray(ev.item)) {
      const item = ev.item as { taskId?: unknown; root?: unknown; projectId?: unknown; elicitationId?: unknown };
      if (typeof item.taskId === "string") {
        const pid =
          typeof item.projectId === "string"
            ? item.projectId
            : typeof item.root === "string" && hubMode
              ? findHubProjectIdByRoot(item.root) ?? null
              : null;
        mobileSubsystem.notifyAttention({
          category: "approval",
          projectId: pid,
          taskId: item.taskId,
          elicitationId: typeof item.elicitationId === "string" ? item.elicitationId : null,
        });
      }
      return;
    }
    if (ev.type === "task.attention" && typeof ev.taskId === "string") {
      const kind = typeof ev.kind === "string" ? ev.kind : "attention";
      const category =
        kind === "elicitation"
          ? "approval"
          : kind === "ready_to_deliver"
            ? "finished"
            : "failure";
      const pid =
        typeof ev.projectId === "string"
          ? ev.projectId
          : typeof ev.root === "string" && hubMode
            ? findHubProjectIdByRoot(ev.root) ?? null
            : null;
      mobileSubsystem.notifyAttention({
        category,
        projectId: pid,
        taskId: ev.taskId,
        elicitationId: null,
      });
    }
  };

  const unsubExecutor = executor.subscribe((ev) => {
    let enrichedEv = ev;
    if (
      ev.type === "elicitation.pending" &&
      ev.item &&
      typeof ev.item === "object" &&
      !Array.isArray(ev.item) &&
      typeof (ev.item as { root?: unknown }).root === "string" &&
      !ev.root
    ) {
      enrichedEv = { ...ev, root: (ev.item as { root: string }).root };
    }
    broadcastUi(enrichedEv, "local");
    emitHubEvent({ ...enrichedEv, nodeId: LOCAL_NODE_ID });
    dispatchAttentionWebhook(enrichedEv);
    dispatchMobileBark(enrichedEv);
  });

  const { ensureWatcherFor, closeWatcherFor, closeAll: closeAllWatchers } = createProjectWatchers((ev) => {
    broadcastUi(ev, "local");
  });

  const previewManager = new PreviewManager({
    getExcludedPorts: () => (actualBoundPort > 0 ? new Set([actualBoundPort]) : new Set()),
    onChange: (info) => {
      broadcastUi(
        {
          type: "task.updated",
          reason: "preview.updated",
          root: info.projectRoot,
          taskId: info.taskId,
          previewState: info.state,
          previewPort: info.port,
          at: Date.now(),
        },
        "local",
      );
    },
  });

  const terminalManager = new TerminalManager();
  const isTerminalPath = (pathname: string) => {
    let resolved = pathname;
    // Unwrap any number of `/api/nodes/:id` proxy prefixes so nested prefixes can never bypass terminal auth.
    for (let depth = 0; depth < 8; depth++) {
      const m = /^\/api\/nodes\/[^/]+(\/.*)$/.exec(resolved);
      if (!m) break;
      resolved = m[1]!;
    }
    return resolved === "/ws/terminal" || /^\/api\/tasks\/[^/]+\/terminals(?:\/.*)?$/.test(resolved);
  };

  const handleProjectApi = createProjectApiHandler({
    executor,
    previewManager,
    terminalManager,
    broadcastUi,
    ensureWatcherFor,
    githubDeps: options.githubDeps,
  });

  const closeRemoteClientTerminals = (nodeId?: string) => {
    for (const ws of Array.from(remoteClientTerminalSockets)) {
      if (nodeId && (ws.data.kind !== "remote_terminal" || ws.data.nodeId !== nodeId)) {
        continue;
      }
      remoteClientTerminalSockets.delete(ws);
      try {
        ws.close(4003, "remote terminal disabled");
      } catch {
        // Ignore already-closed socket.
      }
    }
  };

  let feishu: ReturnType<typeof createFeishuChannelManager> | undefined;
  let remotePreviewProxy: RemotePreviewProxyManager | undefined;

  const nodeTunnel = hubMode
    ? new NodeTunnelServer({
        hubDir,
        hubVersion: packageInfo.version,
        localRuntimeId: runtimeId,
        capabilities: runtimeCapabilities,
        onNodeEvent: (nodeId, ev) => {
          if (
            ev.type === "task.updated" &&
            ev.reason === "preview.updated" &&
            typeof ev.taskId === "string" &&
            ev.previewState !== "running"
          ) {
            remotePreviewProxy?.closeForNodeTask(nodeId, ev.taskId);
          }
          broadcastUi(ev, "node");
          emitHubEvent(ev);
          const nodeName = typeof ev.nodeName === "string" ? ev.nodeName : nodeTunnel?.getNodeDisplayName(nodeId);
          dispatchAttentionWebhook(ev, { nodeId, nodeName });
        },
        onNodeStateChange: (nodeId, online) => {
          if (!online) remotePreviewProxy?.closeForNode(nodeId);
        },
        onNodeTerminalDisabled: (nodeId) => {
          closeRemoteClientTerminals(nodeId);
        },
      })
    : undefined;

  remotePreviewProxy = nodeTunnel
    ? new RemotePreviewProxyManager(nodeTunnel, hostname, {
        authenticateRequest: (req, remoteAddress) =>
          isLocalRequest(remoteAddress, req.headers.get("host"), hostname) || isAuthenticated(req, remoteAddress),
        isHubAuthorizationHeader: isHubAuthHeader,
      })
    : undefined;

  feishu = hubMode && generalWorkspace ? createFeishuChannelManager({
    channel: {
      executor,
      backend: createHubChannelBackend({
        executor,
        nodeTunnel,
        previewManager,
        terminalManager,
        ensureWatcherFor,
        broadcastUi,
        subscribeHubEvents: (listener) => {
          hubEventListeners.add(listener);
          return () => hubEventListeners.delete(listener);
        },
      }),
      general: { id: GENERAL_WORKSPACE_ID, name: GENERAL_WORKSPACE_NAME, root: generalWorkspace.root, nodeId: LOCAL_NODE_ID, online: true },
      projects: () => [
        ...readHubConfig()
          .projects.filter(({ root }) => fs.statSync(root, { throwIfNoEntry: false })?.isDirectory())
          .map((p) => ({ id: p.id, name: p.name, root: p.root, nodeId: LOCAL_NODE_ID, online: true })),
        ...(nodeTunnel
          ? nodeTunnel.listRemoteProjects().map((p) => ({
              id: p.id,
              name: p.name,
              root: p.root,
              nodeId: p.nodeId,
              nodeName: p.nodeName,
              online: p.nodeOnline,
            }))
          : []),
      ],
      onTaskUpdated: ({ root, id, projectUpdated }) => {
        ensureWatcherFor(root);
        broadcastUi({ type: "task.updated", root, taskId: id });
        if (projectUpdated) {
          broadcastUi({ type: "project.updated", root });
        }
      },
    },
    onStatusChange: () => broadcastUi({ type: "channel.updated", channel: "feishu", at: Date.now() }),
  }) : undefined;

  let actualBoundPort = options.port ?? 0;
  let shutdownSelfHandle: (() => void) | undefined;

  // Outbound node export manager (active ONLY in multi-project hubMode; explicit config + reload API,
  // zero file watching and zero polling timers).
  const outboundEventFilter = buildOutboundNodeEventFilter();
  let exportStopped = false;
  let exportAttemptGen = 0;
  let activeExportTransport: AttachedNodeTransportHandle | null = null;
  let activeExportKey: { hubUrl: string; nodeId: string; token: string } | null = null;
  let exportMeta: { enabled: boolean; nodeId: string | null; hubUrl: string | null; error: string | null } = {
    enabled: false,
    nodeId: null,
    hubUrl: null,
    error: null,
  };
  let exportTransportError: string | null = null;
  let exportReloadQueue: Promise<NodeExportStatus> = Promise.resolve({
    enabled: false,
    connected: false,
    nodeId: null,
    hubUrl: null,
    error: null,
  });

  const teardownExportTransport = () => {
    exportAttemptGen += 1;
    if (activeExportTransport) {
      try {
        activeExportTransport.stop();
      } catch {
        // Ignore teardown errors.
      }
      activeExportTransport = null;
    }
    activeExportKey = null;
    exportTransportError = null;
  };

  const getNodeExportStatus = (): NodeExportStatus => {
    const connected = activeExportTransport?.getStatus() === "connected";
    return {
      enabled: exportMeta.enabled,
      connected,
      nodeId: exportMeta.nodeId,
      hubUrl: exportMeta.hubUrl,
      error: exportMeta.error ?? (connected ? null : exportTransportError),
    };
  };

  const reloadNodeExportInternal = async (opts: { waitForConnect: boolean }): Promise<NodeExportStatus> => {
    if (!hubMode || exportStopped) {
      teardownExportTransport();
      exportMeta = { enabled: false, nodeId: null, hubUrl: null, error: null };
      return getNodeExportStatus();
    }

    let exportCfg: NodeExportConfig | null = null;
    try {
      exportCfg = readNodeExportConfig(hubDir);
    } catch (err) {
      teardownExportTransport();
      exportMeta = {
        enabled: false,
        nodeId: null,
        hubUrl: null,
        error: err instanceof Error ? err.message : String(err),
      };
      return getNodeExportStatus();
    }

    if (!exportCfg) {
      teardownExportTransport();
      exportMeta = { enabled: false, nodeId: null, hubUrl: null, error: null };
      return getNodeExportStatus();
    }

    let clientCfg: NodeClientConfig | null = null;
    try {
      clientCfg = readNodeClientConfig(hubDir);
    } catch (err) {
      teardownExportTransport();
      exportMeta = {
        enabled: true,
        nodeId: exportCfg.nodeId,
        hubUrl: exportCfg.hubUrl,
        error: err instanceof Error ? err.message : String(err),
      };
      return getNodeExportStatus();
    }

    const validation = validateNodeExportAgainstClient(exportCfg, clientCfg);
    if (!validation.ok) {
      teardownExportTransport();
      exportMeta = {
        enabled: true,
        nodeId: exportCfg.nodeId,
        hubUrl: exportCfg.hubUrl,
        error: validation.message,
      };
      return getNodeExportStatus();
    }

    const token = clientCfg!.token;
    const sameConfig =
      activeExportTransport !== null &&
      activeExportKey !== null &&
      activeExportKey.hubUrl === validation.hubUrl &&
      activeExportKey.nodeId === validation.nodeId &&
      activeExportKey.token === token;

    if (sameConfig && activeExportTransport!.getStatus() === "connected") {
      exportMeta = { enabled: true, nodeId: validation.nodeId, hubUrl: validation.hubUrl, error: null };
      exportTransportError = null;
      return getNodeExportStatus();
    }

    teardownExportTransport();
    const attemptGen = ++exportAttemptGen;
    exportMeta = { enabled: true, nodeId: validation.nodeId, hubUrl: validation.hubUrl, error: null };
    exportTransportError = null;

    let settleInitialAttempt: (() => void) | null = null;
    const initialAttemptDone = new Promise<void>((resolve) => {
      settleInitialAttempt = resolve;
    });

    const transport = attachNodeTransport({
      hubUrl: validation.hubUrl,
      nodeId: validation.nodeId,
      token,
      runtimeId,
      hubDir,
      defaultRoot,
      attachedMode: true,
      executor,
      previewManager,
      terminalManager,
      handleProjectApi,
      ensureWatcherFor,
      closeWatcherFor,
      stopProjectPreviews: (projectRoot) => {
        previewManager.stopProjectPreviews(projectRoot);
        terminalManager.closeByProject(projectRoot);
      },
      publishEvent: (ev) => broadcastUi(ev, "local"),
      subscribeEvents: (handler) => eventBus.subscribe(outboundEventFilter, (ev) => handler(ev)),
      capabilities: buildRuntimeCapabilities({ scopeLocal: true, attachedRuntime: true }),
      onStatusChange: (status, detail) => {
        if (attemptGen !== exportAttemptGen) return;
        if (status === "connected") {
          exportTransportError = null;
        } else if (status === "auth_failed" || status === "reconnecting") {
          exportTransportError = detail ?? null;
        }
        if (status !== "connecting") {
          settleInitialAttempt?.();
          settleInitialAttempt = null;
        }
        broadcastUi({ type: "hub.updated", reason: "node_export.updated", at: Date.now() }, "local");
      },
    });

    activeExportTransport = transport;
    activeExportKey = { hubUrl: validation.hubUrl, nodeId: validation.nodeId, token };

    if (exportStopped) {
      teardownExportTransport();
      return getNodeExportStatus();
    }

    if (opts.waitForConnect && transport.getStatus() === "connecting") {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        initialAttemptDone,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1_500);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }

    return getNodeExportStatus();
  };

  const reloadNodeExport = (opts: { waitForConnect: boolean }): Promise<NodeExportStatus> => {
    const next = exportReloadQueue.then(() => reloadNodeExportInternal(opts));
    exportReloadQueue = next.catch(() => getNodeExportStatus());
    return next;
  };

  const automations = hubMode ? new AutomationService(
    hubDir,
    async ({ action, token }, previous, now, signal) => {
      if (action.kind === "ask") return { report: await queryAutomationTask(executor, action, signal), notify: true };
      return queryGitee(action, token!, previous, now, signal);
    },
    (update) => {
      // Private rule metadata must never enter the shared node export or non-loopback event stream.
      const message = JSON.stringify({ type: "automation.updated", ...update });
      for (const ws of uiSockets) {
        if (ws.data.kind === "ui" && ws.data.isLocal && ws.data.scope === "local") ws.send(message);
      }
    },
  ) : undefined;

  const handleApi = createHubApiHandler({
    automations,
    feishu,
    nodeTunnel,
    remotePreviewProxy,
    hubDir,
    defaultRoot,
    hubMode,
    runtimeId,
    instanceNonce,
    capabilities: runtimeCapabilities,
    getNodeExportStatus,
    reloadNodeExport: () => reloadNodeExport({ waitForConnect: true }),
    getBindTarget: () => ({ hostname, port: actualBoundPort }),
    shutdownSelf: () => shutdownSelfHandle?.(),
    executor,
    reloadWebBundle: webAssets.reloadWebBundle,
    broadcastUi,
    ensureWatcherFor,
    closeWatcherFor,
    stopProjectPreviews: (projectRoot) => {
      previewManager.stopProjectPreviews(projectRoot);
      terminalManager.closeByProject(projectRoot);
    },
    onDisableRemoteTerminal: (nodeId) => {
      closeRemoteClientTerminals(nodeId);
      if (!nodeId && activeExportTransport) {
        activeExportTransport.closeRemoteTerminalStreams("remote terminal disabled");
        activeExportTransport.scheduleSnapshotPush(0);
      }
    },
    handleProjectApi,
  });

  mobileSubsystem = createMobileSubsystem({
    runtimeId,
    instanceNonce,
    hubDir,
    hubMode,
    defaultRoot,
    executor,
    eventBus,
    handleHubApi: handleApi,
    getLanAddressHint: () => {
      if (actualBoundPort <= 0) return null;
      const host = hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname;
      return `${host}:${actualBoundPort}`;
    },
    broadcastUi: (ev) => broadcastUi(ev, "local"),
    barkFetchImpl: options.barkFetchImpl,
  });

  const server = Bun.serve<WsClientData>({
    hostname,
    port: options.port ?? 0,
    idleTimeout: 255,
    async fetch(req, bunServer) {
      const url = new URL(req.url);

      // Remote node outbound tunnel authenticates with its dedicated per-node Bearer token.
      if (url.pathname === "/ws/node") {
        if (!nodeTunnel) return new Response("Not Found", { status: 404 });
        const nodeAuth = nodeTunnel.authenticateUpgrade(req);
        if (!nodeAuth) return new Response("Unauthorized", { status: 401 });
        const upgraded = bunServer.upgrade(req, {
          data: { kind: "node", nodeId: nodeAuth.nodeId, nodeName: nodeAuth.name, tokenHash: nodeAuth.tokenHash },
        });
        if (upgraded) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      // Noise-authenticated mobile endpoint (Noise_XX pairing or Noise_IK 1-RTT session).
      // Rejects cross-origin browser requests while permitting native mobile sockets without Origin.
      if (url.pathname === "/ws/mobile") {
        if (isCrossOriginRequest(req, allowedOrigins)) {
          return new Response("Forbidden", { status: 403 });
        }
        const upgraded = bunServer.upgrade(req, { data: { kind: "mobile" } });
        if (upgraded) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (
        (url.pathname === "/ws" || url.pathname === "/ws/terminal" || url.pathname.startsWith("/api/")) &&
        isCrossOriginRequest(req, allowedOrigins)
      ) {
        if (url.pathname === "/ws" || url.pathname === "/ws/terminal") return new Response("Forbidden", { status: 403 });
        return jsonResponse({ error: { code: "forbidden", message: "拒绝来自其他来源的跨站请求" } }, 403);
      }
      const remoteAddress = bunServer.requestIP(req)?.address ?? null;
      const local = isLocalRequest(remoteAddress, req.headers.get("host"), hostname);
      const authed = local || isAuthenticated(req, remoteAddress);

      if (url.pathname === "/api/auth/status" && req.method === "GET") {
        return jsonResponse({ required: !local, authenticated: authed });
      }
      if (url.pathname === "/api/auth/login" && req.method === "POST") {
        const lockedMs = loginLockRemainingMs(remoteAddress);
        if (lockedMs > 0) {
          return jsonResponse(
            { error: { code: "rate_limited", message: `登录尝试过于频繁，请 ${Math.ceil(lockedMs / 1000)} 秒后再试` } },
            429,
          );
        }
        const body = await readBody(req);
        const password = typeof body.password === "string" ? body.password : "";
        if (!verifyLoginPassword(password, hubDir)) {
          recordLoginFailure(remoteAddress);
          return jsonResponse({ error: { code: "unauthorized", message: "密码错误" } }, 401);
        }
        clearLoginFailures(remoteAddress);
        return new Response(JSON.stringify({ authenticated: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Set-Cookie": sessionCookieHeader(issueSessionToken(hubDir), { secure: isSecureRequest(req) }),
          },
        });
      }
      if (url.pathname === "/api/auth/logout" && req.method === "POST") {
        return new Response(JSON.stringify({ authenticated: false }), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Set-Cookie": expiredSessionCookieHeader({ secure: isSecureRequest(req) }),
          },
        });
      }

      if (!authed) {
        if (url.pathname.startsWith("/api/")) {
          return new Response(
            JSON.stringify({ error: { code: "unauthorized", message: "需要登录；请在登录页输入访问密码" } }),
            {
              status: 401,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store",
                "X-Mangosteen-Auth": "session",
              },
            },
          );
        }
        if (url.pathname === "/ws" || url.pathname === "/ws/terminal") {
          return new Response("Unauthorized", { status: 401 });
        }
      }

      // Loopback-default security boundary for Worktree PTY terminals (remote access requires explicit opt-in).
      const terminalRoute = isTerminalPath(url.pathname) ? resolveTerminalTargetNode(req, url) : undefined;
      if (terminalRoute !== undefined && !local) {
        const targetNodeId = terminalRoute?.targetNodeId ?? null;
        const hubAllowed = readHubConfig().terminal?.allowRemote === true;
        const remoteNodeAllowed =
          targetNodeId !== null &&
          (targetNodeId === LOCAL_NODE_ID ||
            !nodeTunnel ||
            nodeTunnel.getNodeTerminalAllowed(targetNodeId));
        if (!hubAllowed || !remoteNodeAllowed) {
          if (url.pathname === "/ws/terminal") {
            return new Response("Forbidden: remote terminal disabled", { status: 403 });
          }
          return jsonResponse(
            {
              error: {
                code: "forbidden",
                message: "远程终端默认关闭；如需在局域网使用，请在本机全局设置中显式开启远程终端",
              },
            },
            403,
          );
        }
      }

      if (url.pathname === "/ws") {
        const scope: RuntimeEventScope = url.searchParams.get("scope") === "local" ? "local" : "all";
        const upgraded = bunServer.upgrade(req, { data: { kind: "ui", scope, isLocal: local } });
        if (upgraded) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname === "/ws/terminal") {
        const termId = url.searchParams.get("termId")?.trim() ?? "";
        const cursorRaw = url.searchParams.get("cursor");
        const cursorParsed = cursorRaw !== null ? Number(cursorRaw) : undefined;
        const cursor =
          cursorParsed !== undefined && Number.isFinite(cursorParsed) && cursorParsed >= 0
            ? Math.floor(cursorParsed)
            : undefined;
        const targetNodeId = terminalRoute?.targetNodeId ?? LOCAL_NODE_ID;

        if (targetNodeId !== LOCAL_NODE_ID) {
          if (!termId) return new Response("Terminal session not found", { status: 404 });
          if (!nodeTunnel || !nodeTunnel.isNodeOnline(targetNodeId)) {
            return new Response("Remote node offline", { status: 503 });
          }
          const upgraded = bunServer.upgrade(req, {
            data: { kind: "remote_terminal", nodeId: targetNodeId, termId, cursor, isLocal: local },
          });
          if (upgraded) return undefined;
          return new Response("WebSocket upgrade failed", { status: 400 });
        }

        if (!termId || !terminalManager.getInfo(termId)) {
          return new Response("Terminal session not found", { status: 404 });
        }
        const upgraded = bunServer.upgrade(req, { data: { kind: "terminal", termId, cursor, isLocal: local } });
        if (upgraded) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname.startsWith("/api/")) {
        try {
          const mobileAdminRes = await mobileSubsystem?.handleAdminApi(req, url, { isLocal: local });
          const response = mobileAdminRes ?? (await handleApi(req, url, { isLocal: local }));
          const acceptEncoding = req.headers.get("accept-encoding") ?? "";
          const contentType = response.headers.get("content-type") ?? "";
          if (
            response.status === 200 &&
            req.method !== "HEAD" &&
            /\bgzip\b/i.test(acceptEncoding) &&
            contentType.startsWith("application/json") &&
            !response.headers.has("content-encoding")
          ) {
            const rawBuf = new Uint8Array(await response.arrayBuffer());
            if (rawBuf.byteLength >= 1024) {
              const compressed = Bun.gzipSync(rawBuf);
              const headers = new Headers(response.headers);
              headers.set("Content-Encoding", "gzip");
              headers.set("Vary", "Accept-Encoding");
              headers.set("Content-Length", String(compressed.byteLength));
              return new Response(compressed, { status: response.status, headers });
            }
            return new Response(rawBuf, { status: response.status, headers: response.headers });
          }
          return response;
        } catch (error) {
          if (error instanceof MangosteenError) {
            return jsonResponse({ error: error.toJSON() }, httpStatusForError(error));
          }
          return jsonResponse(
            {
              error: {
                code: "execution_failed",
                message: error instanceof Error ? error.message : String(error),
              },
            },
            500,
          );
        }
      }

      return webAssets.fetch(req, url);
    },
    websocket: {
      open(ws) {
        if (ws.data.kind === "mobile") {
          if (!mobileSubsystem) {
            ws.close(1011, "mobile subsystem unavailable");
            return;
          }
          ws.data.sessionId = mobileSubsystem.channels.openSession({
            sendBinary: (data) => {
              try {
                ws.sendBinary(data);
              } catch {
                // Ignore broken socket.
              }
            },
            close: (code, reason) => {
              try {
                ws.close(code ?? 1000, reason ?? "");
              } catch {
                // Ignore.
              }
            },
          });
          return;
        }
        if (ws.data.kind === "node") {
          nodeTunnel?.handleOpen(ws, ws.data.nodeId, ws.data.nodeName, ws.data.tokenHash);
          return;
        }
        if (ws.data.kind === "remote_terminal") {
          const remoteTermData = ws.data;
          if (!nodeTunnel) {
            ws.close(1011, "node tunnel unavailable");
            return;
          }
          if (remoteTermData.isLocal === false) {
            remoteClientTerminalSockets.add(ws);
          }
          try {
            remoteTermData.tunnelStream = nodeTunnel.openTerminalStream(remoteTermData.nodeId, remoteTermData.termId, remoteTermData.cursor, {
              onMessage: (text) => {
                try {
                  ws.send(text);
                } catch {
                  // Ignore broken client socket.
                }
              },
              onClose: (code, reason) => {
                remoteTermData.tunnelStream = undefined;
                remoteClientTerminalSockets.delete(ws);
                try {
                  ws.close(code ?? 1000, reason ?? "");
                } catch {
                  // Ignore.
                }
              },
            });
          } catch (err) {
            remoteClientTerminalSockets.delete(ws);
            ws.close(1011, err instanceof Error ? err.message : "remote terminal failed");
          }
          return;
        }
        if (ws.data.kind === "terminal") {
          const termId = ws.data.termId;
          const replayed = terminalManager.replay(termId, ws.data.cursor);
          if (!replayed) {
            ws.close(1008, "terminal not found");
            return;
          }
          if (ws.data.isLocal === false) {
            remoteClientTerminalSockets.add(ws);
          }
          ws.send(
            JSON.stringify({
              type: "replay",
              data: replayed.data,
              cursor: replayed.cursor,
              truncated: replayed.truncated,
              status: replayed.info.status,
              exitCode: replayed.info.exitCode,
              cols: replayed.info.cols,
              rows: replayed.info.rows,
            }),
          );
          ws.data.unsubscribe = terminalManager.subscribe(termId, (event) => {
            try {
              ws.send(JSON.stringify(event));
            } catch {
              // ignore broken socket
            }
          });
          return;
        }
        uiSockets.add(ws);
        const uiData = ws.data;
        if (automations && uiData.isLocal && uiData.scope === "local") {
          ws.send(JSON.stringify({ type: "automation.updated", attentionCount: automations.attentionCount }));
        }
        uiData.unsubscribe = eventBus.subscribe(createUiScopeFilter(uiData.scope), (event) => {
          try {
            ws.send(JSON.stringify(event));
          } catch {
            uiData.unsubscribe?.();
            uiData.unsubscribe = undefined;
            uiSockets.delete(ws);
          }
        });
      },
      message(ws, message) {
        if (ws.data.kind === "mobile") {
          if (!mobileSubsystem || !ws.data.sessionId) return;
          const bin = typeof message === "string" ? Buffer.from(message, "utf8") : message;
          void mobileSubsystem.channels.handleBinaryMessage(ws.data.sessionId, bin);
          return;
        }
        if (ws.data.kind === "node") {
          nodeTunnel?.handleMessage(ws, ws.data.nodeId, message);
          return;
        }
        if (ws.data.kind === "remote_terminal") {
          const raw = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
          ws.data.tunnelStream?.send(raw);
          return;
        }
        if (ws.data.kind === "ui") {
          const raw = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            return;
          }
          if (parsed.type === "ping") {
            try {
              ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
            } catch {
              ws.data.unsubscribe?.();
              ws.data.unsubscribe = undefined;
              uiSockets.delete(ws);
            }
          }
          return;
        }
        if (ws.data.kind !== "terminal") return;
        const raw = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        try {
          if (parsed.type === "input" && typeof parsed.data === "string") {
            terminalManager.write(ws.data.termId, parsed.data);
          } else if (parsed.type === "resize") {
            terminalManager.resize(ws.data.termId, Number(parsed.cols), Number(parsed.rows));
          }
        } catch (err) {
          try {
            ws.send(
              JSON.stringify({
                type: "error",
                message: err instanceof Error ? err.message : String(err),
              }),
            );
          } catch {
            // ignore
          }
        }
      },
      close(ws, code, reason) {
        if (ws.data.kind === "mobile") {
          if (mobileSubsystem && ws.data.sessionId) {
            mobileSubsystem.channels.closeSession(ws.data.sessionId);
            ws.data.sessionId = undefined;
          }
          return;
        }
        if (ws.data.kind === "node") {
          nodeTunnel?.handleClose(ws, ws.data.nodeId, code, reason);
          return;
        }
        if (ws.data.kind === "remote_terminal") {
          remoteClientTerminalSockets.delete(ws);
          ws.data.tunnelStream?.close(code, reason);
          ws.data.tunnelStream = undefined;
          return;
        }
        if (ws.data.kind === "terminal") {
          remoteClientTerminalSockets.delete(ws);
          ws.data.unsubscribe?.();
          ws.data.unsubscribe = undefined;
          return;
        }
        ws.data.unsubscribe?.();
        ws.data.unsubscribe = undefined;
        uiSockets.delete(ws);
      },
    },
  });

  const actualPort = server.port ?? 0;
  actualBoundPort = actualPort;
  if (!isLoopbackBind(hostname)) {
    mobileSubsystem?.startBonjour(actualPort);
  }
  const serverUrl = hubBindUrl(hostname, actualPort);
  const startedAt = Date.now();
  if (hubMode) {
    const staleDaemon = readDaemonInfo();
    if (staleDaemon && staleDaemon.pid !== process.pid && !isPidAlive(staleDaemon.pid)) {
      appendHubLifecycleEvent("unclean_shutdown", {
        stalePid: staleDaemon.pid,
        stalePort: staleDaemon.port,
        staleStartedAt: staleDaemon.startedAt,
        detectedByPid: process.pid,
      });
    }
    const managedService = Boolean(process.env.INVOCATION_ID || process.env.XPC_SERVICE_NAME);
    writeDaemonInfo({
      pid: process.pid,
      port: actualPort,
      hostname,
      url: serverUrl,
      startedAt,
      version: packageInfo.version,
      ...(managedService ? { managedService: true } : {}),
    });
  }

  const prWatcher = new PrWatcher({
    getRoots: getManagedRoots,
    githubDeps: options.githubDeps,
    isTaskBusy: (root, taskId, opts) => executor.isTaskBusy(root, taskId, opts),
    withExclusiveTaskLock: (root, taskId, busyMessage, fn) =>
      executor.withExclusiveTaskLock(root, taskId, busyMessage, fn),
    onTaskUpdated: (root, taskId) => {
      broadcastUi({ type: "task.updated", root, taskId });
    },
    onWorktreeCleaned: (root, taskId) => {
      executor.evictTaskWorkers(root, taskId, "pr_cleanup");
      previewManager.stopPreview(root, taskId, "cleanup");
      terminalManager.closeByTask(root, taskId);
    },
    onAttention: (ev) => {
      const at = Date.now();
      broadcastUi({
        type: "task.attention",
        root: ev.root,
        taskId: ev.taskId,
        kind: ev.kind,
        title: ev.title,
        body: ev.body,
        at,
      });
      // PR watcher alerts bypass executor events, so forward them to the phone channel explicitly.
      feishu?.notifyAttention({ root: ev.root, taskId: ev.taskId, kind: `pr_${ev.kind}`, title: ev.title, body: ev.body, at });
      dispatchMobileBark({ type: "task.attention", root: ev.root, taskId: ev.taskId, kind: ev.kind });
    },
  });
  prWatcher.start();
  automations?.start();

  executor.startHarnessDiscovery();

  // Defer project filesystem scans (orphan recovery + watchers) until after HTTP/daemon readiness
  // so an inaccessible or macOS TCC-gated repository path can never block Hub port binding.
  queueMicrotask(() => {
    for (const root of getManagedRoots()) {
      try {
        ensureWatcherFor(root);
      } catch (err) {
        console.error(`[mangosteen] watcher init warning (${root}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    void executor.recoverOrphanedRuns(getManagedRoots()).catch((err) => {
      console.error(`[mangosteen] orphan run recovery warning: ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  void feishu?.start();

  // In multi-project Hub mode only, load `<hubDir>/node_export.json` once at startup.
  // Never blocks on upstream network availability or crashes local startup on missing/corrupt/mismatched config.
  if (hubMode) {
    await reloadNodeExport({ waitForConnect: false });
  }

  let shutdownPromise: Promise<void> | null = null;
  const serverHandle: MangosteenServerHandle = {
    port: actualPort,
    url: serverUrl,
    root: defaultRoot,
    stop() {
      exportStopped = true;
      mobileSubsystem?.stop();
      teardownExportTransport();
      feishu?.stop();
      remotePreviewProxy?.stopAll();
      nodeTunnel?.stop();
      handleApi.stop();
      unsubExecutor();
      prWatcher.stop();
      automations?.stop();
      shutdownPromise ??= executor.shutdownAll();
      previewManager.stopAll();
      terminalManager.closeAll();
      closeAllWatchers();
      eventBus.dispose();
      if (hubMode) {
        removeDaemonInfo(process.pid);
      }
      void server.stop(true);
    },
    waitForShutdown() {
      return shutdownPromise ?? Promise.resolve();
    },
  };
  shutdownSelfHandle = () => serverHandle.stop();
  return serverHandle;
}
