import * as fs from "node:fs";
import * as path from "node:path";
import { isGeneralWorkspacePath } from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import { canonicalRoot } from "../../core/fs.ts";
import type { GitHubCommandDeps } from "../../core/github.ts";
import { getRuntimeBuildMetadata } from "../../core/runtime_binary.ts";
import {
  buildRuntimeCapabilities,
  ensureRuntimeId,
  RUNTIME_PROTOCOL_VERSION,
} from "../../core/runtime_lease.ts";
import { HubExecutor } from "../executor.ts";
import { PreviewManager } from "../preview.ts";
import { createProjectWatchers } from "../project_watchers.ts";
import { PrWatcher } from "../pr_watcher.ts";
import { findHubProjectIdByRoot, readHubConfig, resolveHubDir } from "../registry.ts";
import { summarizeTelemetry } from "../telemetry.ts";
import { TerminalManager } from "../terminal.ts";
import {
  createNodeExportEventFilter,
  RuntimeEventBus,
  type RuntimeEventFilter,
} from "../../server/event_bus.ts";
import { createHubApiHandler } from "../../server/hub_api.ts";
import {
  buildLocalProjectSnapshot,
  createProjectApiHandler,
  httpStatusForError,
  jsonResponse,
} from "../../server/project_api.ts";
import { NodeTunnelClient, type NodeClientStatus } from "./node_tunnel_client.ts";
import type { NodeRuntimeSnapshot } from "./types.ts";

export interface AttachNodeTransportOptions {
  hubUrl: string;
  nodeId: string;
  token: string;
  runtimeId: string;
  hubDir?: string;
  defaultRoot: string;
  /**
   * `true` when attached to a full local TCP Runtime (`startMangosteenServer`):
   * enforces strict non-local tunnel boundary (`isLocal: false`) and disables remote restart/upgrade.
   * `false` for legacy headless `startMangosteenNode` deployments.
   * Defaults to `true`.
   */
  attachedMode?: boolean;
  executor: HubExecutor;
  previewManager: PreviewManager;
  terminalManager: TerminalManager;
  handleProjectApi: (req: Request, url: URL, root: string, reqCtx?: { isLocal?: boolean }) => Promise<Response | null>;
  ensureWatcherFor: (projectRoot: string) => void;
  closeWatcherFor?: (projectRoot: string) => void;
  stopProjectPreviews?: (projectRoot: string) => void;
  /** Publish local mutations handled via the tunnel back into the host's RuntimeEventBus. */
  publishEvent: (event: Record<string, unknown>) => void;
  /** Subscribe to local outbound-exportable events from the host's RuntimeEventBus. */
  subscribeEvents: (handler: (event: Record<string, unknown>) => void) => () => void;
  /** Only honored in non-attached legacy headless mode (`attachedMode: false`). */
  shutdownSelf?: () => void;
  version?: string;
  commit?: string;
  protocolVersion?: number;
  capabilities?: string[];
  baseReconnectMs?: number;
  maxReconnectMs?: number;
  onStatusChange?: (status: NodeClientStatus, detail?: string) => void;
}

export interface AttachedNodeTransportHandle {
  nodeId: string;
  hubUrl: string;
  getStatus(): NodeClientStatus;
  waitUntilConnected(timeoutMs?: number): Promise<void>;
  closeRemoteTerminalStreams(reason?: string): void;
  scheduleSnapshotPush(delayMs?: number): void;
  stop(): void;
}

export interface StartMangosteenNodeOptions {
  hubUrl: string;
  nodeId: string;
  token: string;
  root?: string;
  hubDir?: string;
  runtimeId?: string;
  executor?: HubExecutor;
  githubDeps?: GitHubCommandDeps;
  baseReconnectMs?: number;
  maxReconnectMs?: number;
  onStatusChange?: (status: NodeClientStatus, detail?: string) => void;
}

export interface MangosteenNodeHandle {
  nodeId: string;
  hubUrl: string;
  getStatus(): NodeClientStatus;
  waitUntilConnected(timeoutMs?: number): Promise<void>;
  stop(): void;
  waitForShutdown?(): Promise<void>;
}

const STRUCTURAL_SNAPSHOT_EVENTS = new Set([
  "hub.updated",
  "project.updated",
  "run.started",
  "run.ended",
  "elicitation.pending",
  "elicitation.resolved",
  "task.updated",
  "task.deleted",
]);

function isNodeTerminalHttpPath(pathname: string): boolean {
  return /^\/api\/tasks\/[^/]+\/terminals(?:\/.*)?$/.test(pathname);
}

/**
 * Shared filter for outbound node-export bus subscriptions:
 * forwards ONLY local events for registered projects/hub metadata, excluding remote echoes,
 * the local `__general__` workspace, purely local UI/channel events, and unregistered roots.
 */
export function buildOutboundNodeEventFilter(): RuntimeEventFilter {
  return {
    ...createNodeExportEventFilter({
      isGeneralWorkspaceRoot: (root) => isGeneralWorkspacePath(root),
    }),
    predicate: (event) => {
      if (event.type === "web.reloaded" || event.type === "channel.updated") return false;
      if (event.type === "hub.updated" && event.reason === "node_export.updated") return false;
      if (typeof event.root === "string" && event.root.length > 0 && typeof event.projectId !== "string") {
        return false;
      }
      return true;
    },
  };
}

/**
 * Attaches an outbound WebSocket node transport to an existing Runtime without constructing
 * or owning `HubExecutor`, `PrWatcher`, `PreviewManager`, `TerminalManager`, or project watchers.
 * Stopping or losing the upstream connection tears down ONLY tunnel streams and the event bus
 * subscription; local runs, PTYs, previews, watchers, and local Web keep running undisturbed.
 */
export function attachNodeTransport(options: AttachNodeTransportOptions): AttachedNodeTransportHandle {
  const attachedMode = options.attachedMode !== false;
  const hubDir = options.hubDir ?? resolveHubDir();
  const buildMeta = getRuntimeBuildMetadata();
  const version = options.version ?? buildMeta.version;
  const commit = options.commit ?? (buildMeta.commit || undefined);
  const protocolVersion = options.protocolVersion ?? RUNTIME_PROTOCOL_VERSION;
  const capabilities =
    options.capabilities ?? buildRuntimeCapabilities({ scopeLocal: true, attachedRuntime: attachedMode });

  const { executor, previewManager, terminalManager } = options;

  let tunnelClient!: NodeTunnelClient;
  let unsubEvents: (() => void) | null = null;
  let stopped = false;

  const detachEventSubscription = () => {
    if (unsubEvents) {
      unsubEvents();
      unsubEvents = null;
    }
  };

  const attachEventSubscription = () => {
    if (stopped || unsubEvents) return;
    unsubEvents = options.subscribeEvents((ev) => {
      tunnelClient.sendEvent(ev);
      if (typeof ev.type === "string" && STRUCTURAL_SNAPSHOT_EVENTS.has(ev.type)) {
        tunnelClient.scheduleSnapshotPush();
      }
    });
  };

  const handleApi = createHubApiHandler({
    defaultRoot: options.defaultRoot,
    hubDir,
    hubMode: true,
    runtimeRole: "node",
    attachedMode,
    runtimeId: options.runtimeId,
    capabilities,
    shutdownSelf: attachedMode ? undefined : options.shutdownSelf,
    executor,
    reloadWebBundle: async () => ({ reloaded: false }),
    broadcastUi: options.publishEvent,
    ensureWatcherFor: options.ensureWatcherFor,
    closeWatcherFor: options.closeWatcherFor,
    stopProjectPreviews: options.stopProjectPreviews,
    onDisableRemoteTerminal: () => {
      tunnelClient.closeStreamsByKind("terminal", 4003, "remote terminal disabled");
      tunnelClient.scheduleSnapshotPush(0);
    },
    handleProjectApi: options.handleProjectApi,
  });

  const buildSnapshot = (): NodeRuntimeSnapshot => {
    const cfg = readHubConfig();
    const registeredProjectIdByRoot = new Map(cfg.projects.map((p) => [p.root, p.id]));
    const activeRuns = executor.listActiveRuns();
    const runCountByRoot = new Map<string, number>();
    for (const run of activeRuns) {
      runCountByRoot.set(run.root, (runCountByRoot.get(run.root) ?? 0) + 1);
    }
    const projects = cfg.projects.map((entry) => {
      let snap: ReturnType<typeof buildLocalProjectSnapshot> = {
        initialized: false,
        openCount: 0,
        attentionCount: 0,
        runningCount: 0,
      };
      try {
        snap = buildLocalProjectSnapshot(entry.root, executor);
      } catch {
        // Keep zeroed summary without `openTasks` for inaccessible project directory.
      }
      return {
        id: entry.id,
        name: entry.name,
        root: entry.root,
        ...(entry.pinned ? { pinned: true } : {}),
        initialized: snap.initialized,
        isGitRepo: fs.existsSync(path.join(entry.root, ".git")),
        openCount: snap.openCount,
        attentionCount: snap.attentionCount,
        runningCount: runCountByRoot.get(entry.root) ?? 0,
        ...(snap.openTasks !== undefined ? { openTasks: snap.openTasks } : {}),
      };
    });

    const telemetry = summarizeTelemetry();
    return {
      runtimeId: options.runtimeId,
      protocolVersion,
      capabilities,
      projects,
      harnesses: executor.getHarnessesSnapshot(),
      activeRuns: activeRuns
        .filter((run) => registeredProjectIdByRoot.has(run.root) && !isGeneralWorkspacePath(run.root))
        .map((run) => ({
          ...run,
          projectId: registeredProjectIdByRoot.get(run.root),
        })),
      pendingElicitations: executor
        .listPendingElicitations()
        .filter((item) => registeredProjectIdByRoot.has(item.root) && !isGeneralWorkspacePath(item.root))
        .map((item) => ({
          ...item,
          projectId: registeredProjectIdByRoot.get(item.root),
        })),
      activeCooldowns: telemetry.activeCooldowns,
      poolCooldowns: telemetry.poolCooldowns,
      modelVisibility: cfg.modelVisibility,
      terminal: cfg.terminal,
    };
  };

  tunnelClient = new NodeTunnelClient({
    hubUrl: options.hubUrl,
    nodeId: options.nodeId,
    token: options.token,
    version,
    commit,
    runtimeId: options.runtimeId,
    protocolVersion,
    capabilities,
    baseReconnectMs: options.baseReconnectMs,
    maxReconnectMs: options.maxReconnectMs,
    getSnapshot: buildSnapshot,
    handleHttp: async (req, url, ctx) => {
      // In attached mode, ALL tunnel requests are strictly non-local — NEVER trust forwarded `isLocal`
      // even when WSL->Ubuntu traverses SSH loopback forwarding.
      const effectiveIsLocal = attachedMode ? false : ctx.isLocal === true;
      if (!effectiveIsLocal && isNodeTerminalHttpPath(url.pathname)) {
        if (readHubConfig().terminal?.allowRemote !== true) {
          return jsonResponse(
            {
              error: {
                code: "forbidden",
                message: "远程终端默认关闭；如需在局域网或远端使用，请在本机全局设置中显式开启远程终端",
              },
            },
            403,
          );
        }
      }
      try {
        return await handleApi(req, url, { isLocal: effectiveIsLocal });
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
    },
    handlePreviewHttp: async (port, req, reqPath, taskId) => {
      const activeTarget = previewManager.touchActivePort(port, taskId);
      if (!activeTarget) {
        return new Response("Preview server is not running on this port", { status: 502 });
      }
      const hostAuthority = activeTarget.host.includes(":")
        ? `[${activeTarget.host}]:${port}`
        : `${activeTarget.host}:${port}`;
      const upstreamUrl = `http://${hostAuthority}${reqPath}`;
      const upstreamHeaders = new Headers();
      req.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === "host" || lower === "connection" || lower === "content-length" || lower === "transfer-encoding") {
          return;
        }
        upstreamHeaders.append(key, value);
      });
      upstreamHeaders.set("host", hostAuthority);
      const method = req.method.toUpperCase();
      const body = method !== "GET" && method !== "HEAD" ? await req.arrayBuffer() : undefined;
      try {
        const upstreamRes = await fetch(upstreamUrl, {
          method,
          headers: upstreamHeaders,
          ...(body && body.byteLength > 0 ? { body } : {}),
          redirect: "manual",
        });
        const resHeaders = new Headers(upstreamRes.headers);
        const location = resHeaders.get("location");
        if (location) {
          try {
            const locUrl = new URL(location);
            if (
              (locUrl.hostname === "127.0.0.1" ||
                locUrl.hostname === "localhost" ||
                locUrl.hostname === "[::1]" ||
                locUrl.hostname === "::1") &&
              Number(locUrl.port) === port
            ) {
              resHeaders.set("location", `${locUrl.pathname}${locUrl.search}${locUrl.hash}`);
            }
          } catch {
            // Relative Location header is already safe.
          }
        }
        return new Response(upstreamRes.body, {
          status: upstreamRes.status,
          headers: resHeaders,
        });
      } catch (err) {
        return new Response(
          `远端沙箱预览连接失败：${err instanceof Error ? err.message : String(err)}`,
          { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8" } },
        );
      }
    },
    openPreviewWs: (port, reqPath, protocols, callbacks, taskId) => {
      const activeTarget = previewManager.touchActivePort(port, taskId);
      if (!activeTarget) return null;
      const hostAuthority = activeTarget.host.includes(":")
        ? `[${activeTarget.host}]:${port}`
        : `${activeTarget.host}:${port}`;
      const upstreamUrl = `ws://${hostAuthority}${reqPath.startsWith("/") ? reqPath : `/${reqPath}`}`;
      let ws: WebSocket;
      try {
        ws = protocols && protocols.length > 0 ? new WebSocket(upstreamUrl, protocols) : new WebSocket(upstreamUrl);
      } catch {
        return null;
      }
      ws.binaryType = "arraybuffer";
      const pendingQueue: Array<string | Uint8Array> = [];
      let closed = false;

      ws.addEventListener("open", () => {
        if (closed) {
          try {
            ws.close();
          } catch {
            // Ignore.
          }
          return;
        }
        callbacks.onOpen?.(ws.protocol || undefined);
        for (const msg of pendingQueue.splice(0)) {
          try {
            ws.send(msg);
          } catch {
            // Ignore.
          }
        }
      });
      ws.addEventListener("message", (evt) => {
        if (closed) return;
        if (typeof evt.data === "string") {
          callbacks.onMessage(evt.data);
        } else if (evt.data instanceof ArrayBuffer) {
          callbacks.onBinary(new Uint8Array(evt.data));
        } else if (ArrayBuffer.isView(evt.data)) {
          callbacks.onBinary(new Uint8Array(evt.data.buffer, evt.data.byteOffset, evt.data.byteLength));
        }
      });
      ws.addEventListener("close", (evt) => {
        if (closed) return;
        closed = true;
        callbacks.onClose(evt.code || 1000, evt.reason || "");
      });
      ws.addEventListener("error", () => {
        // Close event handles teardown.
      });

      return {
        write: (text) => {
          if (closed) return;
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(text);
            } catch {
              // Ignore.
            }
          } else if (ws.readyState === WebSocket.CONNECTING) {
            pendingQueue.push(text);
          }
        },
        writeBinary: (bytes) => {
          if (closed) return;
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(bytes);
            } catch {
              // Ignore.
            }
          } else if (ws.readyState === WebSocket.CONNECTING) {
            pendingQueue.push(bytes);
          }
        },
        close: () => {
          if (closed) return;
          closed = true;
          pendingQueue.length = 0;
          try {
            ws.close(1000, "closed");
          } catch {
            // Ignore.
          }
        },
      };
    },
    openTerminal: (termId, cursor, callbacks) => {
      if (readHubConfig().terminal?.allowRemote !== true) {
        callbacks.onClose(4003, "remote terminal disabled");
        return null;
      }
      const replayed = terminalManager.replay(termId, cursor);
      if (!replayed) return null;
      callbacks.onMessage(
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
      const unsubscribe = terminalManager.subscribe(termId, (event) => {
        callbacks.onMessage(JSON.stringify(event));
      });
      return {
        write: (raw) => {
          if (readHubConfig().terminal?.allowRemote !== true) {
            unsubscribe();
            callbacks.onClose(4003, "remote terminal disabled");
            return;
          }
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            return;
          }
          try {
            if (parsed.type === "input" && typeof parsed.data === "string") {
              terminalManager.write(termId, parsed.data);
            } else if (parsed.type === "resize") {
              terminalManager.resize(termId, Number(parsed.cols), Number(parsed.rows));
            }
          } catch (err) {
            callbacks.onMessage(
              JSON.stringify({
                type: "error",
                message: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        },
        close: () => {
          // Detach ONLY the remote listener; never kill the underlying local PTY session.
          unsubscribe();
        },
      };
    },
    onStatusChange: (status, detail) => {
      if (status === "connected") {
        attachEventSubscription();
      } else {
        detachEventSubscription();
      }
      options.onStatusChange?.(status, detail);
    },
  });

  tunnelClient.start();

  return {
    nodeId: options.nodeId,
    hubUrl: options.hubUrl,
    getStatus: () => tunnelClient.getStatus(),
    waitUntilConnected: (timeoutMs) => tunnelClient.waitUntilConnected(timeoutMs),
    closeRemoteTerminalStreams: (reason = "remote terminal disabled") => {
      tunnelClient.closeStreamsByKind("terminal", 4003, reason);
    },
    scheduleSnapshotPush: (delayMs = 200) => {
      tunnelClient.scheduleSnapshotPush(delayMs);
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      detachEventSubscription();
      tunnelClient.stop();
      handleApi.stop();
    },
  };
}

/**
 * Starts a legacy headless Mangosteen execution node without binding any TCP port.
 * Owns its execution resources and delegates the outbound tunnel transport to `attachNodeTransport`
 * with `attachedMode: false` so headless service-management contracts remain intact.
 */
export async function startMangosteenNode(options: StartMangosteenNodeOptions): Promise<MangosteenNodeHandle> {
  const defaultRoot = canonicalRoot(options.root ?? process.cwd());
  const hubDir = options.hubDir ?? resolveHubDir();
  const runtimeId = options.runtimeId ?? ensureRuntimeId(hubDir);

  const executor =
    options.executor ??
    new HubExecutor({
      getHubPreferences: () => {
        const cfg = readHubConfig();
        return { outputLanguage: cfg.outputLanguage, observability: cfg.observability };
      },
    });

  const getManagedRoots = () => {
    const roots = readHubConfig().projects.map((p) => p.root);
    return Array.from(new Set(roots));
  };

  const eventBus = new RuntimeEventBus({
    resolveProjectIdByRoot: (root) => findHubProjectIdByRoot(root),
    isGeneralWorkspaceRoot: (root) => isGeneralWorkspacePath(root),
  });

  const publishLocalEvent = (event: Record<string, unknown>) => {
    if (
      event.type === "elicitation.pending" &&
      event.item &&
      typeof event.item === "object" &&
      !Array.isArray(event.item)
    ) {
      const item = event.item as { root?: unknown; projectId?: unknown };
      if (typeof item.root === "string" && !event.root) {
        eventBus.publish({ ...event, root: item.root }, "local");
        return;
      }
    }
    eventBus.publish(event, "local");
  };

  await executor.recoverOrphanedRuns(getManagedRoots()).catch((err) => {
    console.error(`[mangosteen-node] orphan run recovery warning: ${err instanceof Error ? err.message : String(err)}`);
  });

  executor.startBackgroundSweep(getManagedRoots);

  const unsubExecutor = executor.subscribe((ev) => {
    publishLocalEvent(ev);
  });

  const { ensureWatcherFor, closeWatcherFor, closeAll: closeAllWatchers } = createProjectWatchers((ev) => {
    publishLocalEvent(ev);
  });

  for (const root of getManagedRoots()) {
    ensureWatcherFor(root);
  }

  const previewManager = new PreviewManager({
    onChange: (info) => {
      publishLocalEvent({
        type: "task.updated",
        reason: "preview.updated",
        root: info.projectRoot,
        taskId: info.taskId,
        previewState: info.state,
        previewPort: info.port,
        at: Date.now(),
      });
    },
  });

  const terminalManager = new TerminalManager();

  const handleProjectApi = createProjectApiHandler({
    executor,
    previewManager,
    terminalManager,
    broadcastUi: publishLocalEvent,
    ensureWatcherFor,
    githubDeps: options.githubDeps,
  });

  let stopRuntime: (() => void) | null = null;
  const exportFilter = buildOutboundNodeEventFilter();

  const transport = attachNodeTransport({
    hubUrl: options.hubUrl,
    nodeId: options.nodeId,
    token: options.token,
    runtimeId,
    hubDir,
    defaultRoot,
    attachedMode: false,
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
    publishEvent: publishLocalEvent,
    subscribeEvents: (handler) => eventBus.subscribe(exportFilter, (ev) => handler(ev)),
    shutdownSelf: () => stopRuntime?.(),
    capabilities: buildRuntimeCapabilities({ scopeLocal: true, attachedRuntime: false }),
    baseReconnectMs: options.baseReconnectMs,
    maxReconnectMs: options.maxReconnectMs,
    onStatusChange: options.onStatusChange,
  });

  const prWatcher = new PrWatcher({
    getRoots: getManagedRoots,
    githubDeps: options.githubDeps,
    isTaskBusy: (root, taskId, opts) => executor.isTaskBusy(root, taskId, opts),
    withExclusiveTaskLock: (root, taskId, busyMessage, fn) =>
      executor.withExclusiveTaskLock(root, taskId, busyMessage, fn),
    onTaskUpdated: (root, taskId) => {
      publishLocalEvent({ type: "task.updated", root, taskId });
    },
    onWorktreeCleaned: (root, taskId) => {
      executor.evictTaskWorkers(root, taskId, "pr_cleanup");
      previewManager.stopPreview(root, taskId, "cleanup");
      terminalManager.closeByTask(root, taskId);
    },
    onAttention: (ev) => {
      publishLocalEvent({
        type: "task.attention",
        root: ev.root,
        taskId: ev.taskId,
        kind: ev.kind,
        title: ev.title,
        body: ev.body,
        at: Date.now(),
      });
    },
  });
  prWatcher.start();

  executor.startHarnessDiscovery();
  // Push updated harnesses once initial discovery finishes.
  const harnessRefreshTimer = setTimeout(() => {
    transport.scheduleSnapshotPush(50);
  }, 1500);
  harnessRefreshTimer.unref?.();

  let shutdownPromise: Promise<void> | null = null;
  const stop = () => {
    clearTimeout(harnessRefreshTimer);
    transport.stop();
    unsubExecutor();
    prWatcher.stop();
    shutdownPromise ??= executor.shutdownAll();
    previewManager.stopAll();
    terminalManager.closeAll();
    closeAllWatchers();
    eventBus.dispose();
  };
  stopRuntime = stop;

  return {
    nodeId: options.nodeId,
    hubUrl: options.hubUrl,
    getStatus: () => transport.getStatus(),
    waitUntilConnected: (timeoutMs) => transport.waitUntilConnected(timeoutMs),
    stop,
    waitForShutdown() {
      return shutdownPromise ?? Promise.resolve();
    },
  };
}
