import { execFileSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import type { CodeRootLockLease } from "../../core/code_lock.ts";
import { canonicalRoot } from "../../core/fs.ts";
import type {
  AgentAction,
  AgentRunRecord,
  AttachmentMeta,
  DeliverySuggestResponse,
  DriverCapabilities,
  HarnessId,
  ModelTarget,
  OutputLanguage,
  RunDispatchReason,
  RunTraceEvent,
  SlashCommandKind,
  SteerMode,
  TaskFileMention,
  TaskInteractionMode,
  TaskPasteBlock,
  TaskPasteBlockHint,
} from "../../core/types.ts";
import type { RunDriverRegistry } from "../drivers/registry.ts";
import type { RunDriverSession } from "../drivers/types.ts";
import type { RunTraceCollector } from "../trace_collector.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../types.ts";
import type { ProtocolWorkerPoolOptions } from "./worker_pool.ts";

export interface LiveRunHandle {
  runId: string;
  taskId: string;
  root: string;
  codeRoot: string;
  action: AgentAction;
  harness: HarnessId;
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
  capabilities?: DriverCapabilities;
  child?: ChildProcess;
  session?: RunDriverSession;
  lockLease?: CodeRootLockLease;
  rawLog: string;
  traceEvents: RunTraceEvent[];
  traceCollector?: RunTraceCollector;
  cancelled: boolean;
  /** When true (e.g. task delete or discard-close), post-run settlement skips WIP inspection/checkpointing and releases the worktree lease immediately. */
  skipPostRunWorktree?: boolean;
  waitingElicitationCount: number;
}

export type PipelinePhaseName = "wip" | "checks";

export interface PipelinePhaseState {
  sourceRunId: string;
  phase: PipelinePhaseName;
  startedAt: number;
  checkName?: string;
}

export interface DispatchTurnInput {
  delegation?: import("./delegation.ts").DelegationGrant;
  text: string;
  mode?: TaskInteractionMode;
  attachments?: AttachmentMeta[];
  mentions?: TaskFileMention[];
  pasteBlocks?: TaskPasteBlock[];
  pasteBlockHints?: TaskPasteBlockHint[];
  runnerOverride?: ModelTarget;
  skillName?: string;
  dispatch?: "send" | "steer" | "queue";
}

export interface DispatchTurnResult {
  kind: "dispatched" | "steered" | "queued" | "checks" | "compacted";
  runId?: string;
  queuedId?: string;
  steerMode?: SteerMode;
  checksAllPassed?: boolean;
}

export interface HubExecutorOptions {
  delegationBackend?: import("./delegation.ts").TextOnlyBackend;
  delegationTimeouts?: import("./delegation.ts").DelegationTimeoutOptions;
  getHubPreferences?: () => {
    outputLanguage?: OutputLanguage;
    modelVisibility?: HubModelVisibilityConfig;
    observability?: import("../types.ts").HubObservabilityConfig;
  };
  initialHarnesses?: HarnessInfo[];
  /** Injectable CLI probe; defaults to the real discovery scan (used by tests and forced refreshes). */
  harnessProbe?: () => Promise<HarnessInfo[]>;
  driverRegistry?: RunDriverRegistry;
  workerPoolOptions?: ProtocolWorkerPoolOptions;
  onBroadcast?: (event: Record<string, unknown>) => void;
}

export interface ConsultTaskInput {
  question: string;
  target?: ModelTarget;
  mentions?: TaskFileMention[];
  attachments?: AttachmentMeta[];
}

export interface ConsultTaskResult {
  runId: string;
  target: ModelTarget;
}

export interface StartRunOptions {
  delegation?: import("./delegation.ts").DelegationGrant;
  remotePlan?: { runId: string; tree: string; check: () => void };
  root: string;
  taskId: string;
  action: AgentAction;
  dispatchReason: RunDispatchReason;
  userText: string;
  consultationQuestion?: string;
  mode?: TaskInteractionMode;
  attachments?: AttachmentMeta[];
  mentions?: TaskFileMention[];
  skillName?: string;
  runnerOverride?: ModelTarget;
  userMessageId?: string;
  retry?: {
    input: NonNullable<AgentRunRecord["reviewInput"]>;
    receipt: NonNullable<AgentRunRecord["reviewRetry"]>;
    revision: number;
  };
  forceFreshHandoff?: boolean;
  /** Dispatches a native no-arg `/compact` slash prompt on an active protocol session. */
  forceNativeCompact?: boolean;
  retriedTransientHandshake?: boolean;
  parentRunId?: string;
  summarizeToken?: string;
  summarySignal?: AbortSignal;
  /** Atomically removes this queued turn ID when the run record is committed. */
  consumeQueuedTurnId?: string;
}

export interface SummaryCompletion {
  succeeded: boolean;
  replyText: string;
  timedOut?: boolean;
  reason?: string;
}

export interface DeliverySuggestionCacheEntry {
  fingerprint: string;
  targetKey: string;
  // Only the model-generated subject/body are cached. The PR body is always
  // recomposed from the current verification signal so a cache hit can never
  // return stale check/review conclusions for the same code fingerprint.
  subject: string;
  body: string;
  source: DeliverySuggestResponse["source"];
  model?: string;
  resolvedTarget?: ModelTarget;
  createdAt: number;
}

export type ExecutorEventEmitter = (event: Record<string, unknown>) => void;

export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
export const IDLE_WORKTREE_SWEEP_MS = 15 * 60_000;
export const DELIVERY_SUMMARY_TIMEOUT_MS = 60_000;
export const DELIVERY_SUMMARY_CACHE_MAX = 64;

export function parseSlashCommand(rawText: string): {
  command: SlashCommandKind | null;
  rest: string;
} {
  const trimmed = rawText.trim();
  const m = /^\/(plan|review|check|compact|ask)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!m) return { command: null, rest: trimmed };
  return {
    command: m[1]!.toLowerCase() as SlashCommandKind,
    rest: (m[2] ?? "").trim(),
  };
}

export function canonicalOrSelf(root: string): string {
  try {
    return canonicalRoot(root);
  } catch {
    return root;
  }
}

export function makeTaskKey(root: string, taskId: string): string {
  return `${canonicalOrSelf(root)}::${taskId}`;
}

/** Protect shared and per-worktree Git metadata. Hub owns checkpoint commits. */
export function resolveGitCommonDirs(codeRoot: string): string[] {
  try {
    const out = execFileSync(
      "git",
      ["-C", codeRoot, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"],
      {
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).toString("utf8");
    return Array.from(new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)));
  } catch {
    return [];
  }
}

export function killProcessGroup(child: ChildProcess | undefined): void {
  if (!child?.pid) return;
  const pid = child.pid;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (alreadyExited) {
    if (!isProcessGroupAlive(pid)) return;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      return;
    }
    const timer = setTimeout(() => {
      if (!isProcessGroupAlive(pid)) return;
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Ignore.
      }
    }, 1500);
    timer.unref();
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore.
    }
  }
  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) {
      if (isProcessGroupAlive(pid)) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Ignore.
        }
      }
      return;
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
    }
  }, 1500);
  timer.unref();
  child.once("exit", () => {
    if (!isProcessGroupAlive(pid)) {
      clearTimeout(timer);
    }
  });
}

/**
 * Safely checks whether a process group (`-pgid`) still has any live member.
 */
export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid) return false;
  if (process.platform === "win32") return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

const SUBREAPER_COMM_RE = /^(?:systemd|init|launchd|tini|dumb-init|s6-svscan|docker-init|catatonit|runit|supervisord)$/i;

function isOrphanSubreaperPpid(ppid: number): boolean {
  if (ppid === 1) return true;
  if (!Number.isSafeInteger(ppid) || ppid <= 0 || ppid === process.pid) return false;
  try {
    const rawComm = execFileSync("ps", ["-o", "comm=", "-p", String(ppid)], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    if (!rawComm) return false;
    const baseName = rawComm.replace(/^-/, "").split("/").pop() ?? "";
    return SUBREAPER_COMM_RE.test(baseName);
  } catch {
    return false;
  }
}

export interface OrphanProcessIdentityExpectation {
  /** Persisted OS process start identity captured via `readProcessIdentity(pid)` at spawn time. */
  identity?: string;
  /** Mangosteen environment variable injected at spawn (e.g. `MANGOSTEEN_RUN_ID` or `MANGOSTEEN_WORKER_ID`). */
  envMarker?: { key: string; value: string };
}

/**
 * Captures a stable OS-level start-time identity for a live process so subsequent orphan
 * recovery can distinguish the original Mangosteen child from an unrelated process that
 * later reused the same PID.
 */
export function readProcessIdentity(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  if (process.platform === "win32") return null;
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen >= 0) {
        const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
        // Field 22 (1-indexed) is `starttime` in clock ticks since boot; index 19 after `) `.
        const starttime = fields[19];
        if (starttime && /^\d+$/.test(starttime)) {
          return `linux:${starttime}`;
        }
      }
    } catch {
      // Fall through to `ps` fallback.
    }
  }
  try {
    const raw = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    })
      .replace(/\s+/g, " ")
      .trim();
    return raw ? `lstart:${raw}` : null;
  } catch {
    return null;
  }
}

function hasProcessEnvMarker(pid: number, marker: { key: string; value: string }): boolean | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const expectedEntry = `${marker.key}=${marker.value}`;
  if (process.platform === "linux") {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
      const entries = raw.split("\0");
      return entries.includes(expectedEntry);
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const raw = execFileSync("ps", ["-Eww", "-o", "command=", "-p", String(pid)], {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      });
      if (!raw.trim()) return null;
      return raw.split(/\s+/).includes(expectedEntry);
    } catch {
      return null;
    }
  }
  return null;
}

function isVerifiedOrphanProcessGroup(childPid: number, expected?: OrphanProcessIdentityExpectation): boolean {
  // Fail-closed: require at least one persisted process identity or Mangosteen env marker so
  // a reused PID under a supervisor (e.g. systemd --user, tini) can never be killed blindly.
  if (!expected || (!expected.identity && !expected.envMarker)) {
    return false;
  }

  let verifiedOrphan = false;
  try {
    const raw = execFileSync("ps", ["-o", "pgid=,ppid=", "-p", String(childPid)], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    if (raw) {
      const parts = raw.split(/\s+/);
      const pgid = Number(parts[0]);
      const ppid = Number(parts[1]);
      if (pgid === childPid && isOrphanSubreaperPpid(ppid)) {
        const idMatch = expected.identity ? readProcessIdentity(childPid) === expected.identity : null;
        const envMatch = expected.envMarker ? hasProcessEnvMarker(childPid, expected.envMarker) : null;
        if (idMatch === false) {
          return false;
        }
        if (idMatch === true) {
          verifiedOrphan = true;
        } else if (envMatch === true) {
          verifiedOrphan = true;
        }
      }
    }
  } catch {
    // Leader may have already exited while descendants remain in process group `-childPid`.
  }

  if (!verifiedOrphan && isProcessGroupAlive(childPid) && expected.envMarker) {
    try {
      const rawGroup = execFileSync("ps", ["-o", "pid=,ppid=", "-g", String(childPid)], {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      }).trim();
      if (rawGroup) {
        const members = rawGroup
          .split(/\r?\n/)
          .map((line) => line.trim().split(/\s+/))
          .filter((parts) => parts.length >= 2)
          .map((parts) => ({ pid: Number(parts[0]), ppid: Number(parts[1]) }))
          .filter((m) => Number.isSafeInteger(m.pid) && Number.isSafeInteger(m.ppid));
        const memberPids = new Set(members.map((m) => m.pid));
        const leaderAlive = memberPids.has(childPid);
        const rootMembers = members.filter((m) => !memberPids.has(m.ppid));
        if (!leaderAlive && rootMembers.length > 0 && rootMembers.every((m) => isOrphanSubreaperPpid(m.ppid))) {
          let matchedAny = false;
          let contradicted = false;
          for (const member of rootMembers) {
            const match = hasProcessEnvMarker(member.pid, expected.envMarker);
            if (match === true) matchedAny = true;
            else if (match === false) contradicted = true;
          }
          if (matchedAny && !contradicted) {
            verifiedOrphan = true;
          }
        }
      }
    } catch {
      return false;
    }
  }

  return verifiedOrphan;
}

/**
 * Safely verifies whether a persisted detached child PID is still an orphaned Mangosteen
 * process-group leader (or has surviving orphaned Mangosteen descendants in its process group
 * after the leader exited) by checking persisted process identity and/or spawn env markers
 * before attempting termination.
 */
export function terminateOrphanedProcessGroup(
  childPid: number,
  expected?: OrphanProcessIdentityExpectation,
): boolean {
  if (!Number.isSafeInteger(childPid) || childPid <= 1 || childPid === process.pid) return false;
  if (process.platform === "win32") return false;
  if (!isVerifiedOrphanProcessGroup(childPid, expected)) return false;

  try {
    process.kill(-childPid, "SIGTERM");
  } catch {
    return false;
  }
  setTimeout(() => {
    if (!isProcessGroupAlive(childPid)) return;
    if (!isVerifiedOrphanProcessGroup(childPid, expected)) return;
    try {
      process.kill(-childPid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }, 1500).unref();
  return true;
}
