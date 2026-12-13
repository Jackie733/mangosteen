import { execFileSync, type ChildProcess } from "node:child_process";
import type { CodeRootLockLease } from "../../core/code_lock.ts";
import { canonicalRoot } from "../../core/fs.ts";
import type {
  AgentAction,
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
import type { HarnessInfo, HubModelVisibilityConfig } from "../types.ts";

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
  capabilities?: DriverCapabilities;
  child?: ChildProcess;
  session?: RunDriverSession;
  lockLease?: CodeRootLockLease;
  rawLog: string;
  traceEvents: RunTraceEvent[];
  cancelled: boolean;
  waitingElicitationCount: number;
}

export type PipelinePhaseName = "wip" | "checks" | "heal_prepare";

export interface PipelinePhaseState {
  sourceRunId: string;
  phase: PipelinePhaseName;
  startedAt: number;
  checkName?: string;
}

export interface DispatchTurnInput {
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
  getHubPreferences?: () => {
    outputLanguage?: OutputLanguage;
    modelVisibility?: HubModelVisibilityConfig;
    observability?: unknown;
  };
  initialHarnesses?: HarnessInfo[];
  /** Injectable CLI probe; defaults to the real discovery scan (used by tests and forced refreshes). */
  harnessProbe?: () => Promise<HarnessInfo[]>;
  driverRegistry?: RunDriverRegistry;
  onBroadcast?: (event: Record<string, unknown>) => void;
}

export interface StartRunOptions {
  root: string;
  taskId: string;
  action: AgentAction;
  dispatchReason: RunDispatchReason;
  userText: string;
  mode?: TaskInteractionMode;
  attachments?: AttachmentMeta[];
  mentions?: TaskFileMention[];
  skillName?: string;
  runnerOverride?: ModelTarget;
  userMessageId?: string;
  healAttempt?: number;
  disableRpcStdio?: boolean;
  forceFreshHandoff?: boolean;
  retriedExpiredSession?: boolean;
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
  const m = /^\/(plan|review|check|compact)(?:\s+([\s\S]*))?$/i.exec(trimmed);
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
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore.
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
    }
  }, 1500).unref();
}

/**
 * Safely verifies whether a persisted detached child PID is still an orphaned
 * process-group leader (not a reused arbitrary PID) before attempting termination.
 */
export function terminateOrphanedProcessGroup(childPid: number): boolean {
  if (!Number.isSafeInteger(childPid) || childPid <= 1 || childPid === process.pid) return false;
  if (process.platform === "win32") return false;
  try {
    const raw = execFileSync("ps", ["-o", "pgid=,ppid=", "-p", String(childPid)], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    if (!raw) return false;
    const parts = raw.split(/\s+/);
    const pgid = Number(parts[0]);
    const ppid = Number(parts[1]);
    // Detached Hub children are process-group leaders (pgid === childPid) and get reparented to init (ppid === 1)
    // once their parent Hub dies. Requiring both guards against killing unrelated reused PIDs.
    if (pgid !== childPid || ppid !== 1) return false;
  } catch {
    return false;
  }
  try {
    process.kill(-childPid, "SIGTERM");
  } catch {
    return false;
  }
  setTimeout(() => {
    try {
      process.kill(-childPid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }, 1500).unref();
  return true;
}
