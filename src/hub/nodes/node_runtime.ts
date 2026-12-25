import packageInfo from "../../../package.json";
import * as fs from "node:fs";
import * as path from "node:path";
import { MangosteenError } from "../../core/errors.ts";
import { canonicalRoot } from "../../core/fs.ts";
import type { GiteeApiDeps } from "../../core/gitee.ts";
import type { GitHubCommandDeps } from "../../core/github.ts";
import { MANGOSTEEN_DIR } from "../../core/types.ts";
import { HubExecutor } from "../executor.ts";
import { PreviewManager } from "../preview.ts";
import { PrWatcher } from "../pr_watcher.ts";
import { findHubProjectIdByRoot, readHubConfig } from "../registry.ts";
import { summarizeTelemetry } from "../telemetry.ts";
import { TerminalManager } from "../terminal.ts";
import { createHubApiHandler, findProjectId } from "../../server/hub_api.ts";
import { buildLocalProjectSnapshot, createProjectApiHandler, httpStatusForError, jsonResponse } from "../../server/project_api.ts";
import { NodeTunnelClient, type NodeClientStatus } from "./node_tunnel_client.ts";
import type { NodeRuntimeSnapshot } from "./types.ts";

export interface StartMangosteenNodeOptions {
  hubUrl: string;
  nodeId: string;
  token: string;
  root?: string;
  executor?: HubExecutor;
  githubDeps?: GitHubCommandDeps;
  giteeDeps?: GiteeApiDeps;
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

/**
 * Starts a headless Mangosteen execution node without binding any TCP port.
 * All project APIs, streaming run events, and PTY terminals are served in-process
 * over a single outbound WebSocket tunnel to the Primary Hub.
 */
export async function startMangosteenNode(options: StartMangosteenNodeOptions): Promise<MangosteenNodeHandle> {
  const defaultRoot = canonicalRoot(options.root ?? process.cwd());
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

  const watchers = new Map<string, fs.FSWatcher>();
  const watchDebounces = new Map<string, ReturnType<typeof setTimeout>>();

  let tunnelClient: NodeTunnelClient | null = null;

  const STREAM_BATCH_MS = 32;
  const pendingStreamEvents = new Map<string, Record<string, unknown>>();
  let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;

  const flushPendingStreamEvents = () => {
    if (streamFlushTimer) {
      clearTimeout(streamFlushTimer);
      streamFlushTimer = null;
    }
    if (pendingStreamEvents.size === 0) return;
    for (const ev of pendingStreamEvents.values()) {
      tunnelClient?.sendEvent(ev);
    }
    pendingStreamEvents.clear();
  };

  const broadcastUi = (event: Record<string, unknown>) => {
    const hasProjectId = typeof event.projectId === "string" && event.projectId.length > 0;
    const projectId = hasProjectId
      ? (event.projectId as string)
      : typeof event.root === "string"
        ? findHubProjectIdByRoot(event.root)
        : undefined;
    const enriched: Record<string, unknown> =
      !hasProjectId && projectId
        ? { ...event, projectId, at: event.at ?? Date.now() }
        : { ...event, at: event.at ?? Date.now() };

    const eventType = enriched.type;
    if (
      (eventType === "run.delta" && typeof enriched.runId === "string" && typeof enriched.text === "string") ||
      (eventType === "run.log" && typeof enriched.runId === "string" && typeof enriched.chunk === "string")
    ) {
      const kind = typeof enriched.kind === "string" ? enriched.kind : "";
      const key = `${eventType}:${enriched.runId}:${kind}`;
      const existing = pendingStreamEvents.get(key);
      if (existing) {
        if (eventType === "run.delta") {
          existing.text = String(existing.text ?? "") + String(enriched.text);
        } else {
          existing.chunk = String(existing.chunk ?? "") + String(enriched.chunk);
        }
        existing.at = enriched.at;
      } else {
        pendingStreamEvents.set(key, { ...enriched });
      }
      if (!streamFlushTimer) {
        streamFlushTimer = setTimeout(flushPendingStreamEvents, STREAM_BATCH_MS);
      }
      return;
    }

    if (pendingStreamEvents.size > 0) {
      flushPendingStreamEvents();
    }
    tunnelClient?.sendEvent(enriched);

    if (
      eventType === "hub.updated" ||
      eventType === "project.updated" ||
      eventType === "run.started" ||
      eventType === "run.ended" ||
      eventType === "elicitation.pending" ||
      eventType === "elicitation.resolved" ||
      eventType === "task.updated" ||
      eventType === "task.deleted"
    ) {
      tunnelClient?.scheduleSnapshotPush();
    }
  };

  await executor.recoverOrphanedRuns(getManagedRoots()).catch((err) => {
    console.error(`[mangosteen-node] orphan run recovery warning: ${err instanceof Error ? err.message : String(err)}`);
  });

  executor.startBackgroundSweep(getManagedRoots);

  const unsubExecutor = executor.subscribe((ev) => {
    broadcastUi(ev);
  });

  const ensureWatcherFor = (projectRoot: string) => {
    if (watchers.has(projectRoot)) return;
    const mgsDir = path.join(projectRoot, MANGOSTEEN_DIR);
    if (!fs.existsSync(mgsDir)) return;
    try {
      const w = fs.watch(mgsDir, { recursive: true }, (_eventType, filename) => {
        if (
          typeof filename === "string" &&
          (filename.includes(".tmp-") || filename === ".lock" || filename.endsWith("/.lock") || filename.endsWith("\\.lock"))
        ) {
          return;
        }
        const prevTimer = watchDebounces.get(projectRoot);
        if (prevTimer) clearTimeout(prevTimer);
        watchDebounces.set(
          projectRoot,
          setTimeout(() => {
            watchDebounces.delete(projectRoot);
            broadcastUi({ type: "project.updated", reason: "fs", root: projectRoot, at: Date.now() });
          }, 80),
        );
      });
      watchers.set(projectRoot, w);
    } catch {
      // Non-fatal on unsupported filesystems.
    }
  };

  const closeWatcherFor = (projectRoot: string) => {
    const prevTimer = watchDebounces.get(projectRoot);
    if (prevTimer) clearTimeout(prevTimer);
    watchDebounces.delete(projectRoot);
    const watcher = watchers.get(projectRoot);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore.
      }
      watchers.delete(projectRoot);
    }
  };

  for (const root of getManagedRoots()) {
    ensureWatcherFor(root);
  }

  const previewManager = new PreviewManager({
    onChange: (info) => {
      broadcastUi({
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
    broadcastUi,
    ensureWatcherFor,
    githubDeps: options.githubDeps,
    giteeDeps: options.giteeDeps,
  });

  const handleApi = createHubApiHandler({
    defaultRoot,
    hubMode: true,
    runtimeRole: "node",
    executor,
    reloadWebBundle: async () => ({ reloaded: false }),
    broadcastUi,
    ensureWatcherFor,
    closeWatcherFor,
    stopProjectPreviews: (projectRoot) => {
      previewManager.stopProjectPreviews(projectRoot);
      terminalManager.closeByProject(projectRoot);
    },
    onDisableRemoteTerminal: () => {
      tunnelClient?.scheduleSnapshotPush(0);
    },
    handleProjectApi,
  });

  const buildSnapshot = (): NodeRuntimeSnapshot => {
    const cfg = readHubConfig();
    const activeRuns = executor.listActiveRuns();
    const runCountByRoot = new Map<string, number>();
    for (const run of activeRuns) {
      runCountByRoot.set(run.root, (runCountByRoot.get(run.root) ?? 0) + 1);
    }
    const projects = cfg.projects.map((entry) => {
      let snap = { initialized: false, openCount: 0, attentionCount: 0, runningCount: 0 };
      try {
        snap = buildLocalProjectSnapshot(entry.root, executor);
      } catch {
        // Keep zeroed summary for inaccessible project directory.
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
      };
    });

    const telemetry = summarizeTelemetry();
    return {
      projects,
      harnesses: executor.getHarnessesSnapshot(),
      activeRuns: activeRuns.map((run) => ({
        ...run,
        projectId: findProjectId(cfg, run.root),
      })),
      pendingElicitations: executor.listPendingElicitations().map((item) => ({
        ...item,
        projectId: findProjectId(cfg, item.root),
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
    version: packageInfo.version,
    baseReconnectMs: options.baseReconnectMs,
    maxReconnectMs: options.maxReconnectMs,
    getSnapshot: buildSnapshot,
    handleHttp: async (req, url, ctx) => {
      try {
        return await handleApi(req, url, { isLocal: ctx.isLocal });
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
        if (lower === "host" || lower === "connection" || lower === "content-length" || lower === "transfer-encoding") return;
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
          unsubscribe();
        },
      };
    },
    onStatusChange: options.onStatusChange,
  });

  const prWatcher = new PrWatcher({
    getRoots: getManagedRoots,
    githubDeps: options.githubDeps,
    giteeDeps: options.giteeDeps,
    isTaskBusy: (root, taskId) => executor.isTaskBusy(root, taskId),
    onTaskUpdated: (root, taskId) => {
      broadcastUi({ type: "task.updated", root, taskId });
    },
    onWorktreeCleaned: (root, taskId) => {
      previewManager.stopPreview(root, taskId, "cleanup");
      terminalManager.closeByTask(root, taskId);
    },
    onAttention: (ev) => {
      broadcastUi({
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
    tunnelClient?.scheduleSnapshotPush(50);
  }, 1500);
  harnessRefreshTimer.unref?.();

  tunnelClient.start();

  let shutdownPromise: Promise<void> | null = null;
  return {
    nodeId: options.nodeId,
    hubUrl: options.hubUrl,
    getStatus: () => tunnelClient!.getStatus(),
    waitUntilConnected: (timeoutMs) => tunnelClient!.waitUntilConnected(timeoutMs),
    stop() {
      clearTimeout(harnessRefreshTimer);
      tunnelClient?.stop();
      handleApi.stop();
      unsubExecutor();
      prWatcher.stop();
      shutdownPromise ??= executor.shutdownAll();
      previewManager.stopAll();
      terminalManager.closeAll();
      for (const timer of watchDebounces.values()) clearTimeout(timer);
      watchDebounces.clear();
      if (streamFlushTimer) {
        clearTimeout(streamFlushTimer);
        streamFlushTimer = null;
      }
      pendingStreamEvents.clear();
      for (const w of watchers.values()) w.close();
      watchers.clear();
    },
    waitForShutdown() {
      return shutdownPromise ?? Promise.resolve();
    },
  };
}
