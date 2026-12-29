import { GENERAL_WORKSPACE_ID } from "../core/types.ts";
import { LOCAL_NODE_ID, parseScopedProjectId } from "../hub/nodes/types.ts";

export const STREAM_BATCH_MS = 32;

export type RuntimeEventSource = "local" | "node";
export type RuntimeEventScope = "all" | "local";
export type RuntimeEventPayload = Record<string, unknown>;

export interface RuntimeEventFilter {
  /** `"local"` excludes `source === "node"` and any event carrying a remote `nodeId` or remote scoped `projectId`. */
  scope?: RuntimeEventScope;
  /** Restrict delivery to events published from a specific source (`"local"` or `"node"`). */
  source?: RuntimeEventSource;
  /** Exclude events belonging to the built-in general workspace (`__general__` or general root). */
  excludeGeneralWorkspace?: boolean;
  /** Exclude events carrying a remote `nodeId` or remote scoped `projectId`. */
  excludeRemoteNodes?: boolean;
  /** Optional custom root check used alongside `excludeGeneralWorkspace`. */
  isGeneralWorkspaceRoot?: (root: string) => boolean;
  /** Optional additional predicate. */
  predicate?: (event: RuntimeEventPayload, source: RuntimeEventSource) => boolean;
}

export type RuntimeEventFilterInput =
  | RuntimeEventFilter
  | ((event: RuntimeEventPayload, source: RuntimeEventSource) => boolean)
  | null
  | undefined;

export type RuntimeEventHandler = (event: RuntimeEventPayload, source: RuntimeEventSource) => void;

export interface RuntimeEventBusOptions {
  /** Resolves missing `projectId` from `event.root` for local events. */
  resolveProjectIdByRoot?: (root: string) => string | undefined;
  /** Recognizes local general workspace root paths for filters with `excludeGeneralWorkspace`. */
  isGeneralWorkspaceRoot?: (root: string) => boolean;
  /** Coalescing interval in ms for `run.delta` and `run.log` (default: 32ms). */
  streamBatchMs?: number;
  /** Maximum number of structural events retained in memory for mobile `sinceSeq` replay (default: 1000). */
  maxReplayEvents?: number;
  /** Optional hook invoked when a subscriber callback throws. */
  onSubscriberError?: (error: unknown) => void;
}

export interface SequencedRuntimeEvent {
  seq: number;
  source: RuntimeEventSource;
  event: RuntimeEventPayload;
}

export type RuntimeEventReplayResult =
  | { ok: true; currentSeq: number; events: SequencedRuntimeEvent[] }
  | { ok: false; reason: "window_exceeded"; currentSeq: number; oldestSeq: number | null };

interface SubscriberEntry {
  filter: RuntimeEventFilterInput;
  handler: RuntimeEventHandler;
}

interface PendingStreamEntry {
  source: RuntimeEventSource;
  event: RuntimeEventPayload;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function hasRemoteNodeMarker(record: Record<string, unknown>): boolean {
  if (typeof record.nodeId === "string" && record.nodeId.length > 0 && record.nodeId !== LOCAL_NODE_ID) {
    return true;
  }
  if (typeof record.projectId === "string" && record.projectId.length > 0) {
    if (parseScopedProjectId(record.projectId).isRemote) return true;
  }
  return false;
}

/** Returns `true` when an event originated from or references a remote node. */
export function isRemoteNodeEvent(event: RuntimeEventPayload, source: RuntimeEventSource): boolean {
  if (source === "node") return true;
  if (hasRemoteNodeMarker(event)) return true;
  const run = asRecord(event.run);
  if (run && hasRemoteNodeMarker(run)) return true;
  const item = asRecord(event.item);
  if (item && hasRemoteNodeMarker(item)) return true;
  return false;
}

function hasGeneralWorkspaceMarker(
  record: Record<string, unknown>,
  isGeneralWorkspaceRoot?: (root: string) => boolean,
): boolean {
  if (record.projectId === GENERAL_WORKSPACE_ID) return true;
  if (isGeneralWorkspaceRoot && typeof record.root === "string" && record.root.length > 0) {
    try {
      if (isGeneralWorkspaceRoot(record.root)) return true;
    } catch {
      // Ignore path check errors.
    }
  }
  return false;
}

/** Returns `true` when an event belongs to the built-in general conversation workspace. */
export function isGeneralWorkspaceEvent(
  event: RuntimeEventPayload,
  isGeneralWorkspaceRoot?: (root: string) => boolean,
): boolean {
  if (hasGeneralWorkspaceMarker(event, isGeneralWorkspaceRoot)) return true;
  const run = asRecord(event.run);
  if (run && hasGeneralWorkspaceMarker(run, isGeneralWorkspaceRoot)) return true;
  const item = asRecord(event.item);
  if (item && hasGeneralWorkspaceMarker(item, isGeneralWorkspaceRoot)) return true;
  return false;
}

export function matchesRuntimeEventFilter(
  event: RuntimeEventPayload,
  source: RuntimeEventSource,
  filter: RuntimeEventFilterInput,
  options?: { isGeneralWorkspaceRoot?: (root: string) => boolean },
): boolean {
  if (!filter) return true;
  if (typeof filter === "function") {
    return filter(event, source);
  }
  if (filter.source && source !== filter.source) {
    return false;
  }
  if (filter.scope === "local" || filter.excludeRemoteNodes) {
    if (isRemoteNodeEvent(event, source)) return false;
  }
  if (filter.excludeGeneralWorkspace) {
    const checkGeneralRoot = filter.isGeneralWorkspaceRoot ?? options?.isGeneralWorkspaceRoot;
    if (isGeneralWorkspaceEvent(event, checkGeneralRoot)) return false;
  }
  if (filter.predicate && !filter.predicate(event, source)) {
    return false;
  }
  return true;
}

/** Filter factory for UI WebSocket subscribers (`/ws` vs `/ws?scope=local`). */
export function createUiScopeFilter(scope: RuntimeEventScope = "all"): RuntimeEventFilter {
  return { scope };
}

/**
 * Filter factory for outbound `NodeExportTransport` subscribers:
 * accepts ONLY local events, excludes remote node echoes and the local `__general__` workspace,
 * and preserves all event fields (including `previewState` and `previewPort`).
 */
export function createNodeExportEventFilter(options?: {
  isGeneralWorkspaceRoot?: (root: string) => boolean;
}): RuntimeEventFilter {
  return {
    source: "local",
    excludeRemoteNodes: true,
    excludeGeneralWorkspace: true,
    ...(options?.isGeneralWorkspaceRoot ? { isGeneralWorkspaceRoot: options.isGeneralWorkspaceRoot } : {}),
  };
}

function isCoalescableStreamEvent(event: RuntimeEventPayload): boolean {
  return (
    (event.type === "run.delta" && typeof event.runId === "string" && typeof event.text === "string") ||
    (event.type === "run.log" && typeof event.runId === "string" && typeof event.chunk === "string")
  );
}

/**
 * Unified Runtime event bus replacing `uiSockets`-coupled broadcasting.
 * - Enriches missing `projectId` via `resolveProjectIdByRoot` and attaches `at`.
 * - Coalesces `run.delta` and `run.log` with 32ms batching keyed by `(source, nodeId, type, runId, kind)`
 *   so local and remote node streams never collide.
 * - Drops published/buffered events ONLY when `subscribers.size === 0` (fixing the zero-UI-socket drop bug
 *   so outbound node tunnels still receive batched streams when no local browser is connected).
 */
export class RuntimeEventBus {
  private readonly resolveProjectIdByRoot?: (root: string) => string | undefined;
  private readonly isGeneralWorkspaceRoot?: (root: string) => boolean;
  private readonly streamBatchMs: number;
  private readonly maxReplayEvents: number;
  private readonly onSubscriberError?: (error: unknown) => void;
  private readonly subscribers = new Set<SubscriberEntry>();
  private readonly pendingStreamEvents = new Map<string, PendingStreamEntry>();
  private readonly replayBuffer: SequencedRuntimeEvent[] = [];
  private nextSeq = 0;
  private evictedUpToSeq = 0;
  private streamFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: RuntimeEventBusOptions = {}) {
    this.resolveProjectIdByRoot = options.resolveProjectIdByRoot;
    this.isGeneralWorkspaceRoot = options.isGeneralWorkspaceRoot;
    this.streamBatchMs = options.streamBatchMs ?? STREAM_BATCH_MS;
    this.maxReplayEvents = Math.max(0, options.maxReplayEvents ?? 1_000);
    this.onSubscriberError = options.onSubscriberError;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** Monotonic sequence cursor of the latest recorded structural event (0 before first event). */
  getCurrentSeq(): number {
    return this.nextSeq;
  }

  /**
   * Returns missed structural events strictly after `sinceSeq` matching `filter`.
   * Signals `window_exceeded` if events after `sinceSeq` were evicted from the ring buffer,
   * instructing mobile clients to perform a full snapshot resync.
   */
  replaySince(sinceSeq: number, filter?: RuntimeEventFilterInput): RuntimeEventReplayResult {
    const currentSeq = this.nextSeq;
    const normalizedSince = Number.isSafeInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0;
    if (normalizedSince > currentSeq || normalizedSince < this.evictedUpToSeq) {
      return {
        ok: false,
        reason: "window_exceeded",
        currentSeq,
        oldestSeq: this.replayBuffer[0]?.seq ?? null,
      };
    }
    const events: SequencedRuntimeEvent[] = [];
    for (const item of this.replayBuffer) {
      if (item.seq <= normalizedSince) continue;
      if (
        !matchesRuntimeEventFilter(item.event, item.source, filter, {
          isGeneralWorkspaceRoot: this.isGeneralWorkspaceRoot,
        })
      ) {
        continue;
      }
      events.push(item);
    }
    return { ok: true, currentSeq, events };
  }

  subscribe(filter: RuntimeEventFilterInput, handler: RuntimeEventHandler): () => void {
    if (this.disposed) {
      return () => {};
    }
    const entry: SubscriberEntry = { filter, handler };
    this.subscribers.add(entry);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.subscribers.delete(entry);
      if (this.subscribers.size === 0) {
        this.clearPendingStreams();
      }
    };
  }

  publish(event: RuntimeEventPayload, source: RuntimeEventSource = "local"): void {
    if (this.disposed) return;

    const isCoalescable = isCoalescableStreamEvent(event);
    if (isCoalescable && this.subscribers.size === 0) return;

    const hasProjectId = typeof event.projectId === "string" && event.projectId.length > 0;
    const resolvedProjectId = hasProjectId
      ? (event.projectId as string)
      : source === "local" && typeof event.root === "string"
        ? this.resolveProjectIdByRoot?.(event.root)
        : undefined;
    const enrichedBase: RuntimeEventPayload =
      !hasProjectId && resolvedProjectId
        ? { ...event, projectId: resolvedProjectId, at: event.at ?? Date.now() }
        : { ...event, at: event.at ?? Date.now() };

    if (isCoalescable) {
      if (!this.hasMatchingSubscriber(enrichedBase, source)) {
        return;
      }
      const eventType = enrichedBase.type as "run.delta" | "run.log";
      const kind = typeof enrichedBase.kind === "string" ? enrichedBase.kind : "";
      const nodeKey = source === "node" && typeof enrichedBase.nodeId === "string" ? enrichedBase.nodeId : "";
      const key = `${source}:${nodeKey}:${eventType}:${enrichedBase.runId as string}:${kind}`;
      const existing = this.pendingStreamEvents.get(key);
      if (existing) {
        if (eventType === "run.delta") {
          existing.event.text = String(existing.event.text ?? "") + String(enrichedBase.text);
        } else {
          existing.event.chunk = String(existing.event.chunk ?? "") + String(enrichedBase.chunk);
        }
        existing.event.at = enrichedBase.at;
      } else {
        this.pendingStreamEvents.set(key, { source, event: { ...enrichedBase } });
      }
      if (!this.streamFlushTimer) {
        this.streamFlushTimer = setTimeout(() => this.flush(), this.streamBatchMs);
      }
      return;
    }

    const seq = ++this.nextSeq;
    const enriched: RuntimeEventPayload = { ...enrichedBase, seq };
    if (this.maxReplayEvents > 0) {
      this.replayBuffer.push({ seq, source, event: enriched });
      if (this.replayBuffer.length > this.maxReplayEvents) {
        const dropped = this.replayBuffer.shift();
        if (dropped) this.evictedUpToSeq = dropped.seq;
      }
    }

    if (this.subscribers.size === 0) return;

    if (this.pendingStreamEvents.size > 0) {
      this.flush();
    }
    this.dispatch(enriched, source);
  }

  flush(): void {
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer);
      this.streamFlushTimer = null;
    }
    if (this.pendingStreamEvents.size === 0) return;
    if (this.disposed || this.subscribers.size === 0) {
      this.pendingStreamEvents.clear();
      return;
    }
    const batch = Array.from(this.pendingStreamEvents.values());
    this.pendingStreamEvents.clear();
    for (const item of batch) {
      this.dispatch(item.event, item.source);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearPendingStreams();
    this.subscribers.clear();
  }

  private clearPendingStreams(): void {
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer);
      this.streamFlushTimer = null;
    }
    this.pendingStreamEvents.clear();
  }

  private hasMatchingSubscriber(event: RuntimeEventPayload, source: RuntimeEventSource): boolean {
    for (const sub of this.subscribers) {
      try {
        if (
          matchesRuntimeEventFilter(event, source, sub.filter, {
            isGeneralWorkspaceRoot: this.isGeneralWorkspaceRoot,
          })
        ) {
          return true;
        }
      } catch (error) {
        this.onSubscriberError?.(error);
      }
    }
    return false;
  }

  private dispatch(event: RuntimeEventPayload, source: RuntimeEventSource): void {
    for (const sub of Array.from(this.subscribers)) {
      let matched = false;
      try {
        matched = matchesRuntimeEventFilter(event, source, sub.filter, {
          isGeneralWorkspaceRoot: this.isGeneralWorkspaceRoot,
        });
      } catch (error) {
        this.onSubscriberError?.(error);
        continue;
      }
      if (!matched) continue;
      try {
        sub.handler(event, source);
      } catch (error) {
        this.onSubscriberError?.(error);
      }
    }
  }
}
