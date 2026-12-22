import fs from "node:fs";
import { atomicWriteJson } from "../../core/fs.ts";
import { HARNESS_IDS, type ModelTarget } from "../../core/types.ts";

export interface TaskRef {
  root: string;
  taskId: string;
  /** Execution node id ("local" or omitted for Primary Hub local projects). */
  nodeId?: string;
}

export type OutboundKind = "ack" | "result" | "elicitation" | "attention" | "info";

export interface MessageRef extends TaskRef {
  kind: OutboundKind;
  runId?: string;
  elicitationId?: string;
}

/** Persisted state of one single-owner private chat channel. */
export interface ChannelState {
  version: 1;
  focus: TaskRef | null;
  focusAt: number | null;
  /** Cached display title of the focus task (useful when focus is on a remote node). */
  focusTitle?: string | null;
  /** Workspace selected via `/projects` card or `/new 项目` for the next plain message. */
  pendingProjectId: string | null;
  /** Legacy/local CLI/model override kept synced with `runnerOverridesByNode.local`. */
  runnerOverride: ModelTarget | null;
  /** Per-node CLI/model override keyed by normalized nodeId ("local" or remote node id). */
  runnerOverridesByNode?: Record<string, ModelTarget>;
  /** Per-node independent reviewer CLI/model override (used for /review without touching lead model). */
  reviewOverridesByNode?: Record<string, ModelTarget>;
  /** `/tasks` numbering snapshot, so `/use 2` stays stable between listings. */
  taskList: TaskRef[];
  /** `/projects` numbering snapshot, so `/new 2 需求` resolves the listed project. */
  projectList: string[];
  /** Outbound message id → task, used by quote replies across Hub restarts. */
  messages: Record<string, MessageRef>;
  /** Inbound event ids already handled (dedup window). */
  seen: Record<string, number>;
  /** Tasks started from or focused in the channel; their run results are pushed back. */
  tracked: Record<string, number>;
}

const MAX_MESSAGES = 5000;
const MAX_SEEN = 5000;
const MAX_TRACKED = 500;
const SEEN_TTL_MS = 24 * 60 * 60 * 1000;

export function normalizeTaskRefNodeId(nodeId?: string): string {
  return nodeId && nodeId !== "local" ? nodeId : "local";
}

export function sameTaskRef(a: TaskRef | null | undefined, b: TaskRef | null | undefined): boolean {
  if (!a || !b) return false;
  return normalizeTaskRefNodeId(a.nodeId) === normalizeTaskRefNodeId(b.nodeId) && a.root === b.root && a.taskId === b.taskId;
}

export function taskKey(ref: TaskRef): string {
  const node = normalizeTaskRefNodeId(ref.nodeId);
  return node === "local" ? `${ref.root}\u0000${ref.taskId}` : `${node}\u0000${ref.root}\u0000${ref.taskId}`;
}

function emptyState(): ChannelState {
  return {
    version: 1,
    focus: null,
    focusAt: null,
    focusTitle: null,
    pendingProjectId: null,
    runnerOverride: null,
    runnerOverridesByNode: {},
    reviewOverridesByNode: {},
    taskList: [],
    projectList: [],
    messages: {},
    seen: {},
    tracked: {},
  };
}

function cloneModelTarget(target: ModelTarget): ModelTarget {
  return {
    harness: target.harness,
    model: target.model,
    ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
  };
}

function isModelTarget(value: unknown): value is ModelTarget {
  const obj = value as ModelTarget | null;
  return Boolean(
    obj
    && typeof obj === "object"
    && typeof obj.harness === "string"
    && (HARNESS_IDS as readonly string[]).includes(obj.harness.trim())
    && typeof obj.model === "string"
    && obj.model.trim()
    && (obj.reasoningEffort === undefined || typeof obj.reasoningEffort === "string"),
  );
}

function isTaskRef(value: unknown): value is TaskRef {
  const ref = value as TaskRef | null;
  return Boolean(
    ref &&
      typeof ref.root === "string" &&
      typeof ref.taskId === "string" &&
      (ref.nodeId === undefined || typeof ref.nodeId === "string"),
  );
}

function cloneTaskRef(ref: TaskRef): TaskRef {
  return ref.nodeId && ref.nodeId !== "local"
    ? { root: ref.root, taskId: ref.taskId, nodeId: ref.nodeId }
    : { root: ref.root, taskId: ref.taskId };
}

function record<T>(value: unknown, keep: (item: unknown) => item is T): Record<string, T> {
  const out: Record<string, T> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, item] of Object.entries(value)) if (keep(item)) out[key] = item;
  return out;
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function parseChannelState(raw: unknown): ChannelState {
  if (!raw || typeof raw !== "object") return emptyState();
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return emptyState();
  const parsedFocus = isTaskRef(obj.focus) ? cloneTaskRef(obj.focus) : null;
  const legacyOverride = isModelTarget(obj.runnerOverride) ? cloneModelTarget(obj.runnerOverride) : null;
  const overridesByNode: Record<string, ModelTarget> = {};
  const hasPerNodeMap = Boolean(
    obj.runnerOverridesByNode && typeof obj.runnerOverridesByNode === "object" && !Array.isArray(obj.runnerOverridesByNode),
  );
  if (hasPerNodeMap) {
    for (const [nodeId, target] of Object.entries(obj.runnerOverridesByNode as Record<string, unknown>)) {
      if (nodeId.trim() && isModelTarget(target)) {
        overridesByNode[normalizeTaskRefNodeId(nodeId.trim())] = cloneModelTarget(target);
      }
    }
  }
  if (legacyOverride && !hasPerNodeMap) {
    const migrationNode = normalizeTaskRefNodeId(parsedFocus?.nodeId);
    overridesByNode[migrationNode] = cloneModelTarget(legacyOverride);
  }
  const reviewOverridesByNode: Record<string, ModelTarget> = {};
  if (obj.reviewOverridesByNode && typeof obj.reviewOverridesByNode === "object" && !Array.isArray(obj.reviewOverridesByNode)) {
    for (const [nodeId, target] of Object.entries(obj.reviewOverridesByNode as Record<string, unknown>)) {
      if (nodeId.trim() && isModelTarget(target)) {
        reviewOverridesByNode[normalizeTaskRefNodeId(nodeId.trim())] = cloneModelTarget(target);
      }
    }
  }
  return {
    version: 1,
    focus: parsedFocus,
    focusAt: isNumber(obj.focusAt) ? obj.focusAt : null,
    focusTitle: typeof obj.focusTitle === "string" && obj.focusTitle.trim() ? obj.focusTitle.trim() : null,
    pendingProjectId: typeof obj.pendingProjectId === "string" && obj.pendingProjectId.trim() ? obj.pendingProjectId.trim() : null,
    runnerOverride: overridesByNode.local ? cloneModelTarget(overridesByNode.local) : null,
    runnerOverridesByNode: overridesByNode,
    reviewOverridesByNode,
    taskList: Array.isArray(obj.taskList) ? obj.taskList.filter(isTaskRef).map(cloneTaskRef).slice(0, 50) : [],
    projectList: Array.isArray(obj.projectList) ? obj.projectList.filter((id): id is string => typeof id === "string").slice(0, 100) : [],
    messages: record(obj.messages, (item): item is MessageRef => isTaskRef(item) && typeof (item as MessageRef).kind === "string"),
    seen: record(obj.seen, isNumber),
    tracked: record(obj.tracked, isNumber),
  };
}

/** Drops the oldest insertion-ordered keys beyond `max`. */
function trim(map: Record<string, unknown>, max: number) {
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length - max; i++) delete map[keys[i]!];
}

export interface ChannelStore {
  readonly state: ChannelState;
  /** Returns false when the event id was already handled. */
  markSeen(eventId: string, now?: number): boolean;
  setFocus(ref: TaskRef | null, now?: number, title?: string | null): void;
  setFocusTitle(ref: TaskRef, title: string | null): void;
  setPendingProject(projectId: string | null): void;
  setRunnerOverride(target: ModelTarget | null, nodeId?: string): void;
  getRunnerOverride(nodeId?: string): ModelTarget | null;
  setReviewOverride(target: ModelTarget | null, nodeId?: string): void;
  getReviewOverride(nodeId?: string): ModelTarget | null;
  track(ref: TaskRef, now?: number): void;
  isTracked(ref: TaskRef): boolean;
  recordMessage(messageId: string, ref: MessageRef): void;
  lookupMessage(messageId: string): MessageRef | undefined;
  save(): void;
}

/**
 * Channel state persisted as one small JSON file under the Hub directory.
 * Writes are synchronous and atomic; a corrupt or missing file starts empty.
 */
export function createChannelStore(filePath: string | null): ChannelStore {
  let state = emptyState();
  if (filePath) {
    try {
      state = parseChannelState(JSON.parse(fs.readFileSync(filePath, "utf8")));
    } catch {
      // Missing or corrupt state: start fresh.
    }
  }
  const store: ChannelStore = {
    get state() {
      return state;
    },
    markSeen(eventId, now = Date.now()) {
      for (const [id, at] of Object.entries(state.seen)) {
        if (now - at < SEEN_TTL_MS) break;
        delete state.seen[id];
      }
      if (state.seen[eventId] !== undefined) return false;
      state.seen[eventId] = now;
      trim(state.seen, MAX_SEEN);
      return true;
    },
    setFocus(ref, now = Date.now(), title) {
      const same = sameTaskRef(state.focus, ref);
      state.focus = ref ? cloneTaskRef(ref) : null;
      state.focusAt = ref ? now : null;
      if (!ref) {
        state.focusTitle = null;
      } else if (title !== undefined) {
        state.focusTitle = title?.trim() || null;
      } else if (!same) {
        state.focusTitle = null;
      }
      if (ref) {
        state.pendingProjectId = null;
        store.track(ref, now);
      }
    },
    setFocusTitle(ref, title) {
      if (sameTaskRef(state.focus, ref)) {
        state.focusTitle = title?.trim() || null;
      }
    },
    setPendingProject(projectId) {
      state.pendingProjectId = projectId ? projectId.trim() || null : null;
      if (state.pendingProjectId) {
        state.focus = null;
        state.focusAt = null;
        state.focusTitle = null;
      }
    },
    setRunnerOverride(target, nodeId) {
      const normNode = normalizeTaskRefNodeId(nodeId);
      const map = (state.runnerOverridesByNode ??= {});
      if (target) {
        map[normNode] = cloneModelTarget(target);
      } else {
        delete map[normNode];
      }
      if (normNode === "local") {
        state.runnerOverride = target ? cloneModelTarget(target) : null;
      }
    },
    getRunnerOverride(nodeId) {
      const normNode = normalizeTaskRefNodeId(nodeId);
      const fromMap = state.runnerOverridesByNode?.[normNode];
      if (fromMap) return cloneModelTarget(fromMap);
      if (normNode === "local" && state.runnerOverride) return cloneModelTarget(state.runnerOverride);
      return null;
    },
    setReviewOverride(target, nodeId) {
      const normNode = normalizeTaskRefNodeId(nodeId);
      const map = (state.reviewOverridesByNode ??= {});
      if (target) {
        map[normNode] = cloneModelTarget(target);
      } else {
        delete map[normNode];
      }
    },
    getReviewOverride(nodeId) {
      const normNode = normalizeTaskRefNodeId(nodeId);
      const fromMap = state.reviewOverridesByNode?.[normNode];
      return fromMap ? cloneModelTarget(fromMap) : null;
    },
    track(ref, now = Date.now()) {
      const key = taskKey(ref);
      delete state.tracked[key];
      state.tracked[key] = now;
      trim(state.tracked, MAX_TRACKED);
    },
    isTracked(ref) {
      return state.tracked[taskKey(ref)] !== undefined;
    },
    recordMessage(messageId, ref) {
      state.messages[messageId] = { ...ref };
      trim(state.messages, MAX_MESSAGES);
    },
    lookupMessage(messageId) {
      return state.messages[messageId];
    },
    save() {
      if (!filePath) return;
      try {
        atomicWriteJson(filePath, state, { mode: 0o600 });
      } catch {
        console.warn("[mangosteen] 消息渠道状态保存失败");
      }
    },
  };
  return store;
}
