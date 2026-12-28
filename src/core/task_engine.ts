import { delegationVersions, trimTaskMessages } from "./task_delegation.ts";
import { selectReview } from "./review_evidence.ts";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  claimAttachments,
  readAttachmentForServe,
  removeAttachment,
  storeDirectAttachment,
  taskAttachmentsDir,
  type ServedAttachment,
} from "./attachments.ts";
import { normalizePersistedQuestions } from "./elicitation.ts";
import { MangosteenError } from "./errors.ts";
import { canonicalRoot, withProjectWriteLock } from "./fs.ts";
import { truncateUtf8 } from "./validate/primitives.ts";
import { deleteGitRefsWithPrefixSync } from "./git/commands.ts";
import { isGeneralWorkspace, removeGeneralTaskScratchDir } from "./general_workspace.ts";
import {
  MAX_AGENT_RUNS,
  MAX_ATTACHMENTS_PER_ITEM,
  MAX_PASTE_BLOCKS,
  MAX_QUEUED_TURNS,
  MAX_TASK_ATTACHMENTS,
  MAX_TASK_MESSAGES,
  SCHEMA_VERSION,
  type AgentRunRecord,
  type AttachmentMeta,
  type ModelTarget,
  type OutputLanguage,
  type PrivacyMode,
  type ProjectCheckCommand,
  type ProjectChecksConfig,
  type ProjectGitHubConfig,
  type ProjectMetadata,
  type ProjectWorktreeConfig,
  type ProviderSessionCursor,
  type QueuedTurn,
  type ReviewFinding,
  type ReviewFindingDisposition,
  type ReviewReport,
  type SlashCommandKind,
  type TaskChecksSnapshot,
  type TaskCompactedFileSet,
  type TaskDeliveryState,
  type TaskDerivedStatus,
  type TaskDetail,
  type TaskDiffStats,
  type TaskFileMention,
  type TaskIndexEntry,
  type TaskInteractionMode,
  type TaskMessage,
  type TaskPasteBlock,
  type TaskPasteBlockHint,
  type TaskHandoffTarget,
  type TaskPromotionRecord,
  type TaskState,
  type TaskStatus,
  type TaskSummary,
  type TaskTier,
  type TaskTitleSource,
  type TaskWorktreeState,
} from "./types.ts";
import {
  computeEffectiveTaskSignals,
  createTaskRecord,
  deleteTaskRecord,
  ensureGitLocalExclude,
  generateTaskId,
  isProjectInitialized,
  mutateTask,
  readProjectMeta,
  readProjectMetaOrNull,
  readTaskIndex,
  readTaskPlanMarkdown,
  readTaskState,
  rebuildTaskIndex,
  writeProjectMeta,
} from "./task_store.ts";
import {
  assertTaskId,
  deriveTitleFromPrompt,
  isDefaultTaskTitle,
  normalizeTitle,
  sanitizeHarnessSessionTitle,
  sanitizeOutput,
} from "./validate.ts";

export const HUB_INTERRUPTED_ATTENTION_REASON = "Hub 重启导致运行中断，请检查工作区后继续";

export interface RuntimeTaskSignals {
  isRunning?: boolean;
  waitingElicitationCount?: number;
}

export function autoDetectProjectChecks(root: string): ProjectCheckCommand[] {
  const base = canonicalRoot(root);
  const pkgPath = path.join(base, "package.json");
  if (!fs.existsSync(pkgPath)) return [];
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
    const scripts = pkg.scripts ?? {};
    const useBun = fs.existsSync(path.join(base, "bun.lock")) || fs.existsSync(path.join(base, "bun.lockb"));
    const runner = useBun ? "bun run" : "npm run";
    const commands: ProjectCheckCommand[] = [];
    if (scripts.typecheck) {
      commands.push({ id: "typecheck", name: "Typecheck", command: `${runner} typecheck` });
    }
    if (scripts.test) {
      commands.push({ id: "test", name: "Tests", command: `${runner} test` });
    }
    if (scripts.lint && commands.length < 3) {
      commands.push({ id: "lint", name: "Lint", command: `${runner} lint` });
    }
    return commands;
  } catch {
    return [];
  }
}

export function getProjectStatus(root: string): {
  initialized: boolean;
  root: string;
  project: ProjectMetadata | null;
} {
  const base = canonicalRoot(root);
  const project = readProjectMetaOrNull(base);
  return {
    initialized: project !== null,
    root: base,
    project,
  };
}

export async function initProject(
  root: string,
  input: {
    name?: string;
    privacyMode?: PrivacyMode;
    outputLanguage?: OutputLanguage;
    /** @deprecated Legacy field accepted as no-op for caller compatibility and never persisted. */
    automation?: Record<string, unknown>;
    checks?: ProjectChecksConfig;
    worktree?: ProjectWorktreeConfig;
  } = {},
): Promise<ProjectMetadata> {
  const base = canonicalRoot(root);
  return withProjectWriteLock(base, () => {
    const existing = readProjectMetaOrNull(base);
    if (existing) return existing;

    const now = Date.now();
    const privacyMode: PrivacyMode = input.privacyMode ?? "local";
    const detectedChecks = input.checks?.commands ?? autoDetectProjectChecks(base);
    const meta = writeProjectMeta(base, {
      schemaVersion: SCHEMA_VERSION,
      projectId: `proj-${randomBytes(4).toString("hex")}`,
      name: normalizeTitle(input.name?.trim() || path.basename(base) || "project"),
      privacyMode,
      ...(input.outputLanguage ? { outputLanguage: input.outputLanguage } : {}),
      checks: {
        commands: detectedChecks,
        ...(input.checks?.failFast !== undefined ? { failFast: input.checks.failFast } : {}),
      },
      worktree: {
        enabled: true,
        autoCleanupIdleHours: 24,
        ...(input.worktree ?? {}),
      },
      createdAt: now,
      updatedAt: now,
    });
    if (privacyMode === "local") {
      ensureGitLocalExclude(base);
    }
    rebuildTaskIndex(base);
    return meta;
  });
}

export async function updateProjectConfig(
  root: string,
  patch: {
    name?: string;
    privacyMode?: PrivacyMode;
    outputLanguage?: OutputLanguage | null;
    /** @deprecated Legacy field accepted as no-op for caller compatibility and never persisted. */
    automation?: Record<string, unknown>;
    checks?: ProjectChecksConfig;
    github?: ProjectGitHubConfig | null;
    worktree?: Partial<ProjectWorktreeConfig>;
  },
): Promise<ProjectMetadata> {
  const base = canonicalRoot(root);
  return withProjectWriteLock(base, () => {
    const current = readProjectMeta(base);
    const next = writeProjectMeta(base, {
      ...current,
      ...(patch.name !== undefined ? { name: normalizeTitle(patch.name) } : {}),
      ...(patch.privacyMode !== undefined ? { privacyMode: patch.privacyMode } : {}),
      ...(patch.outputLanguage === null
        ? { outputLanguage: undefined }
        : patch.outputLanguage !== undefined
          ? { outputLanguage: patch.outputLanguage }
          : {}),
      ...(patch.checks !== undefined ? { checks: patch.checks } : {}),
      ...(patch.github === null
        ? { github: undefined }
        : patch.github !== undefined
          ? { github: patch.github }
          : {}),
      ...(patch.worktree !== undefined
        ? {
            worktree: {
              ...(current.worktree ?? { enabled: true, autoCleanupIdleHours: 24 }),
              ...patch.worktree,
            },
          }
        : {}),
      updatedAt: Date.now(),
    });
    if (next.privacyMode === "local") {
      ensureGitLocalExclude(base);
    }
    return next;
  });
}

export function deriveTaskStatus(
  input: {
    status: TaskStatus;
    attentionReason?: string | null;
    hasPendingQuestions?: boolean;
    checksAllPassed: boolean | null;
    reviewVerdict: "pass" | "concern" | "block" | null;
    hasCodeChanges: boolean;
    hasOpenPr?: boolean;
    hasUndeliveredChanges?: boolean;
  },
  runtime: RuntimeTaskSignals = {},
): TaskDerivedStatus {
  if (input.status === "closed") return "closed";
  if (
    (runtime.waitingElicitationCount ?? 0) > 0 ||
    Boolean(input.attentionReason) ||
    (!runtime.isRunning && Boolean(input.hasPendingQuestions))
  ) {
    return "needs_attention";
  }
  if (runtime.isRunning) return "running";
  if (input.checksAllPassed === false) return "checks_failed";
  if (input.reviewVerdict === "block" || input.reviewVerdict === "concern") return "review_concern";
  if (input.hasOpenPr) {
    return input.hasUndeliveredChanges ? "ready_to_deliver" : "idle";
  }
  if (input.hasCodeChanges) return "ready_to_deliver";
  return "idle";
}

export function compareTaskSummaries(
  a: Pick<TaskSummary, "pinned" | "isRunning" | "derivedStatus" | "updatedAt">,
  b: Pick<TaskSummary, "pinned" | "isRunning" | "derivedStatus" | "updatedAt">,
): number {
  const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
  if (pinDiff !== 0) return pinDiff;
  const runDiff =
    Number(Boolean(b.isRunning || b.derivedStatus === "running")) -
    Number(Boolean(a.isRunning || a.derivedStatus === "running"));
  if (runDiff !== 0) return runDiff;
  return b.updatedAt - a.updatedAt;
}

export function computeTaskSummary(entry: TaskIndexEntry, runtime: RuntimeTaskSignals = {}): TaskSummary {
  const hasCodeChanges = entry.diffStats.filesChanged > 0 || entry.diffStats.additions > 0 || entry.diffStats.deletions > 0;
  return {
    ...entry,
    derivedStatus: deriveTaskStatus(
      {
        status: entry.status,
        attentionReason: entry.attentionReason,
        hasPendingQuestions: entry.hasPendingQuestions,
        checksAllPassed: entry.checksAllPassed,
        reviewVerdict: entry.reviewVerdict,
        hasCodeChanges,
        hasOpenPr: entry.pr?.state === "open",
        hasUndeliveredChanges: entry.hasUndeliveredChanges,
      },
      runtime,
    ),
    isRunning: Boolean(runtime.isRunning),
    waitingElicitationCount: runtime.waitingElicitationCount ?? 0,
  };
}

export function computeTaskDetail(
  root: string,
  state: TaskState,
  opts: {
    diffStats?: TaskDiffStats;
    currentCodeTreeHash?: string | null;
    behindCommits?: number;
    currentBaseBranchHead?: string | null;
    currentBaselineHead?: string | null;
    runtime?: RuntimeTaskSignals;
  } = {},
): TaskDetail {
  const planMarkdown = readTaskPlanMarkdown(root, state.id);
  const diffStats = opts.diffStats ?? { additions: 0, deletions: 0, filesChanged: 0 };
  const isClosed = state.status === "closed";
  const currentCodeTreeHash = isClosed ? null : (opts.currentCodeTreeHash ?? null);
  const currentBaseBranchHead = isClosed ? null : (opts.currentBaseBranchHead ?? null);
  const behindCommits = isClosed ? 0 : Math.max(0, opts.behindCommits ?? 0);
  const signals = computeEffectiveTaskSignals(state, {
    currentCodeTreeHash,
    currentBaseBranchHead,
    currentBaselineHead: opts.currentBaselineHead,
  });
  const hasCodeChanges = diffStats.filesChanged > 0 || diffStats.additions > 0 || diffStats.deletions > 0;
  const hasOpenPr = !isClosed && state.delivery?.mode === "pr" && state.delivery.pr?.state === "open";
  const derivedStatus = deriveTaskStatus(
    {
      status: state.status,
      attentionReason: state.attentionReason,
      hasPendingQuestions: signals.hasPendingQuestions,
      checksAllPassed: signals.checksAllPassed,
      reviewVerdict: signals.reviewVerdict,
      hasCodeChanges,
      hasOpenPr,
      hasUndeliveredChanges: signals.hasUndeliveredChanges,
    },
    opts.runtime,
  );
  return {
    state: { ...state, latestReview: selectReview(state, currentCodeTreeHash, currentBaseBranchHead, opts.currentBaselineHead) },
    ...(state.messages.some(m => m.delegation) ? {
      delegationVersions: delegationVersions(state.messages, currentCodeTreeHash, currentBaseBranchHead, opts.currentBaselineHead),
    } : {}),
    derivedStatus,
    planMarkdown,
    diffStats,
    checksStale: signals.checksStale,
    reviewStale: signals.reviewStale,
    checksBaseDrifted: signals.checksBaseDrifted,
    reviewBaseDrifted: signals.reviewBaseDrifted,
    behindCommits,
    currentBaseBranchHead,
    currentCodeTreeHash,
    isRunning: Boolean(opts.runtime?.isRunning),
    waitingElicitationCount: opts.runtime?.waitingElicitationCount ?? 0,
  };
}

export function listTasks(
  root: string,
  opts: {
    scope?: "open" | "closed" | "all";
    query?: string;
    runtimeByTaskId?: Map<string, RuntimeTaskSignals>;
  } = {},
): TaskSummary[] {
  const base = canonicalRoot(root);
  if (!isProjectInitialized(base)) return [];
  const index = readTaskIndex(base);
  const scope = opts.scope ?? "open";
  const q = opts.query?.trim().toLowerCase() ?? "";

  const summaries: TaskSummary[] = [];
  for (const entry of index.tasks) {
    if (scope === "open" && entry.status !== "open") continue;
    if (scope === "closed" && entry.status !== "closed") continue;
    if (
      q &&
      !entry.title.toLowerCase().includes(q) &&
      !entry.id.toLowerCase().includes(q) &&
      !(entry.branch ?? "").toLowerCase().includes(q) &&
      !(entry.baseBranch ?? "").toLowerCase().includes(q)
    ) {
      continue;
    }
    summaries.push(computeTaskSummary(entry, opts.runtimeByTaskId?.get(entry.id)));
  }
  summaries.sort(compareTaskSummaries);
  return summaries;
}

export function getTask(
  root: string,
  taskId: string,
  opts: {
    diffStats?: TaskDiffStats;
    currentCodeTreeHash?: string | null;
    behindCommits?: number;
    currentBaseBranchHead?: string | null;
    currentBaselineHead?: string | null;
    runtime?: RuntimeTaskSignals;
  } = {},
): TaskDetail {
  const base = canonicalRoot(root);
  assertTaskId(taskId);
  const state = readTaskState(base, taskId);
  if (opts.currentCodeTreeHash === undefined && opts.currentBaseBranchHead === undefined &&
      (state.latestReview?.evidence || state.messages.some(m => m.reviewReport?.evidence))) {
    const cached = readTaskIndex(base).tasks.find(t => t.id === state.id);
    return computeTaskDetail(base, state, { ...opts, currentCodeTreeHash: cached?.observedCodeTreeHash,
      currentBaseBranchHead: cached?.observedBaseBranchHead, currentBaselineHead: cached?.observedBaselineHead });
  }
  return computeTaskDetail(base, state, opts);
}

export async function createTask(
  root: string,
  input: {
    title?: string;
    initialPrompt?: string;
    mentions?: TaskFileMention[];
    pasteBlockHints?: TaskPasteBlockHint[];
    mode?: TaskInteractionMode;
    tier?: TaskTier;
    worktree?: Partial<TaskWorktreeState>;
  } = {},
): Promise<TaskState> {
  const base = canonicalRoot(root);
  if (!isProjectInitialized(base)) {
    await initProject(base);
  }
  const isGeneral = isGeneralWorkspace(base);
  const now = Date.now();
  const id = generateTaskId();
  const defaultTitle = isGeneral ? "新对话" : "新任务";
  let title: string;
  let titleSource: TaskTitleSource;
  if (input.title?.trim()) {
    title = normalizeTitle(input.title);
    titleSource = "user";
  } else if (input.initialPrompt?.trim()) {
    const normalizedPrompt = input.initialPrompt.trim();
    const resolvedPasteBlocks = resolvePasteBlocksFromHints(normalizedPrompt, input.pasteBlockHints);
    title = deriveTitleFromPrompt(normalizedPrompt, {
      fallback: defaultTitle,
      mentions: input.mentions,
      pasteBlocks: resolvedPasteBlocks,
    });
    titleSource = isDefaultTaskTitle(title) ? "default" : "derived";
  } else {
    title = defaultTitle;
    titleSource = "default";
  }

  const state: TaskState = {
    schemaVersion: SCHEMA_VERSION,
    id,
    title,
    titleSource,
    status: "open",
    revision: 1,
    mode: input.mode ?? "auto",
    tier: input.tier ?? "standard",
    worktree: isGeneral
      ? {
          enabled: false,
          branchMode: "main_dir",
          branchOwned: false,
          path: null,
          branch: null,
          baseBranch: null,
          baseRef: null,
          baseHead: null,
        }
      : {
          enabled: input.worktree?.enabled ?? true,
          branchMode: input.worktree?.branchMode ?? ((input.worktree?.enabled ?? true) ? "spawn" : "main_dir"),
          branchOwned: input.worktree?.branchOwned ?? ((input.worktree?.branchMode ?? ((input.worktree?.enabled ?? true) ? "spawn" : "main_dir")) === "spawn"),
          path: input.worktree?.path ?? null,
          branch: input.worktree?.branch ?? null,
          baseBranch: input.worktree?.baseBranch ?? null,
          ...(input.worktree?.baseRef !== undefined ? { baseRef: input.worktree.baseRef } : {}),
          baseHead: input.worktree?.baseHead ?? null,
          ...(input.worktree?.setupStatus ? { setupStatus: input.worktree.setupStatus } : {}),
          ...(input.worktree?.setupError ? { setupError: input.worktree.setupError } : {}),
          ...(input.worktree?.copiedFiles ? { copiedFiles: input.worktree.copiedFiles } : {}),
        },
    messages: [],
    queuedTurns: [],
    runs: [],
    providerSessions: {},
    latestChecks: null,
    latestReview: null,
    delivery: null,
    attachments: [],
    attentionReason: null,
    compactedSummary: null,
    createdAt: now,
    updatedAt: now,
  };
  const created = await createTaskRecord(base, state);
  try {
    fs.mkdirSync(taskAttachmentsDir(base, created.id), { recursive: true });
  } catch {
    // Best-effort pre-creation keeps `--add-dir` stable across turns.
  }
  return created;
}

export async function updateTaskMeta(
  root: string,
  taskId: string,
  patch: {
    title?: string;
    pinned?: boolean;
    mode?: TaskInteractionMode;
    tier?: TaskTier;
    worktree?: Partial<TaskWorktreeState>;
    attentionReason?: string | null;
    compactedSummary?: string | null;
    compactedFiles?: TaskCompactedFileSet | null;
  },
  expectedRevisionOrOpts?: number | { expectedRevision?: number; preserveUpdatedAt?: boolean },
): Promise<TaskState> {
  const expectedRevision =
    typeof expectedRevisionOrOpts === "number" ? expectedRevisionOrOpts : expectedRevisionOrOpts?.expectedRevision;
  const explicitPreserveUpdatedAt =
    typeof expectedRevisionOrOpts === "object" && expectedRevisionOrOpts !== null
      ? expectedRevisionOrOpts.preserveUpdatedAt
      : undefined;
  const preserveUpdatedAt =
    explicitPreserveUpdatedAt ??
    (patch.pinned !== undefined &&
      patch.title === undefined &&
      patch.mode === undefined &&
      patch.tier === undefined &&
      patch.worktree === undefined &&
      patch.attentionReason === undefined &&
      patch.compactedSummary === undefined &&
      patch.compactedFiles === undefined);
  return mutateTask(root, taskId, expectedRevision, (current) => {
    const nextState: TaskState = {
      ...current,
      ...(patch.title !== undefined ? { title: normalizeTitle(patch.title), titleSource: "user" as const } : {}),
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.tier !== undefined ? { tier: patch.tier } : {}),
      ...(patch.worktree !== undefined ? { worktree: { ...current.worktree, ...patch.worktree } } : {}),
      ...(patch.attentionReason !== undefined ? { attentionReason: patch.attentionReason } : {}),
      ...(patch.compactedSummary !== undefined ? { compactedSummary: patch.compactedSummary } : {}),
      ...(patch.compactedFiles !== undefined ? { compactedFiles: patch.compactedFiles } : {}),
    };
    if (patch.pinned !== undefined) {
      if (patch.pinned) {
        nextState.pinned = true;
      } else {
        delete nextState.pinned;
      }
    }
    return { state: nextState, preserveUpdatedAt };
  });
}

/** Returns true when a task's title is still eligible to be upgraded by a harness-native session title. */
export function isTaskAutoTitleEligible(state: Pick<TaskState, "title" | "titleSource">): boolean {
  if (state.titleSource === "default" || state.titleSource === "derived") return true;
  if (state.titleSource === "user" || state.titleSource === "harness") return false;
  // Backward compatibility for legacy task.json records without `titleSource`.
  return isDefaultTaskTitle(state.title);
}

/**
 * Applies a protocol-native session title reported by an upstream agent harness (e.g. AGY / Codex / Custom ACP).
 * Never overwrites user-edited titles or previously applied harness titles, and preserves `updatedAt`.
 */
export async function applyHarnessTaskTitle(
  root: string,
  taskId: string,
  rawTitle: string,
): Promise<{ updated: boolean; state: TaskState | null }> {
  const cleanTitle = sanitizeHarnessSessionTitle(rawTitle);
  if (!cleanTitle) {
    return { updated: false, state: null };
  }
  let updated = false;
  const state = await mutateTask(root, taskId, undefined, (current) => {
    if (!isTaskAutoTitleEligible(current)) {
      return { state: current, preserveUpdatedAt: true };
    }
    if (current.title === cleanTitle) {
      if (current.titleSource === "harness") {
        return { state: current, preserveUpdatedAt: true };
      }
      updated = true;
      return {
        state: { ...current, titleSource: "harness" },
        preserveUpdatedAt: true,
      };
    }
    updated = true;
    return {
      state: {
        ...current,
        title: cleanTitle,
        titleSource: "harness",
      },
      preserveUpdatedAt: true,
    };
  });
  return { updated, state };
}

const PASTE_SHA256_RE = /^[a-f0-9]{64}$/i;

/**
 * Resolve client paste-block hints against the normalized message text on the server.
 * Locates each pasted snippet by prefix + exact UTF-16 length + SHA-256 verification.
 * Any hint that cannot be located cleanly (e.g., user edited or trimmed) is dropped silently
 * so message submission never fails due to presentation hints.
 */
export function resolvePasteBlocksFromHints(
  text: string,
  hints?: readonly TaskPasteBlockHint[] | null,
): TaskPasteBlock[] {
  if (!text || !Array.isArray(hints) || hints.length === 0) return [];
  const blocks: TaskPasteBlock[] = [];
  let cursor = 0;
  for (const hint of hints) {
    if (blocks.length >= MAX_PASTE_BLOCKS) break;
    if (!hint || typeof hint !== "object") continue;
    const len = hint.length;
    const prefix = hint.prefix;
    const sha256 = hint.sha256;
    const lineCount = hint.lineCount;
    if (
      typeof len !== "number" ||
      !Number.isInteger(len) ||
      len <= 0 ||
      len > text.length ||
      typeof prefix !== "string" ||
      prefix.length === 0 ||
      prefix.length > len ||
      typeof sha256 !== "string" ||
      !PASTE_SHA256_RE.test(sha256) ||
      typeof lineCount !== "number" ||
      !Number.isInteger(lineCount) ||
      lineCount < 1
    ) {
      continue;
    }
    const targetSha = sha256.toLowerCase();
    let searchFrom = cursor;
    while (searchFrom <= text.length - len) {
      const idx = text.indexOf(prefix, searchFrom);
      if (idx === -1 || idx + len > text.length) break;
      const candidate = text.slice(idx, idx + len);
      const actualSha = createHash("sha256").update(candidate, "utf8").digest("hex");
      if (actualSha === targetSha) {
        blocks.push({
          start: idx,
          end: idx + len,
          lineCount,
          ...(hint.kind === "code" || hint.kind === "text" ? { kind: hint.kind } : {}),
        });
        cursor = idx + len;
        break;
      }
      searchFrom = idx + 1;
    }
  }
  return blocks;
}

function sanitizeExplicitPasteBlocks(
  text: string,
  blocks?: readonly TaskPasteBlock[] | null,
): TaskPasteBlock[] {
  if (!text || !Array.isArray(blocks) || blocks.length === 0) return [];
  const out: TaskPasteBlock[] = [];
  let prevEnd = 0;
  for (const b of blocks) {
    if (out.length >= MAX_PASTE_BLOCKS) break;
    if (
      !b ||
      typeof b !== "object" ||
      !Number.isInteger(b.start) ||
      !Number.isInteger(b.end) ||
      !Number.isInteger(b.lineCount) ||
      b.start < prevEnd ||
      b.start >= b.end ||
      b.end > text.length ||
      b.lineCount < 1
    ) {
      continue;
    }
    out.push({
      start: b.start,
      end: b.end,
      lineCount: b.lineCount,
      ...(b.kind === "code" || b.kind === "text" ? { kind: b.kind } : {}),
    });
    prevEnd = b.end;
  }
  return out;
}

export async function appendTaskMessage(
  root: string,
  taskId: string,
  input: Omit<TaskMessage, "id" | "at"> & {
    id?: string;
    at?: number;
    autoTitle?: boolean;
    pasteBlockHints?: TaskPasteBlockHint[];
    preserveUpdatedAt?: boolean;
    reviewObservation?: { codeTreeHash: string | null; currentBaseBranchHead: string | null; baseHead?: string | null };
  },
  precondition?: { revision: number; check: () => void },
): Promise<{ state: TaskState; message: TaskMessage }> {
  let createdMessage!: TaskMessage;
  const resolvedPasteBlocks =
    input.pasteBlocks && input.pasteBlocks.length > 0
      ? sanitizeExplicitPasteBlocks(input.text, input.pasteBlocks)
      : input.pasteBlockHints && input.pasteBlockHints.length > 0
        ? resolvePasteBlocksFromHints(input.text, input.pasteBlockHints)
        : [];
  const normalizedQuestions =
    input.questions && input.questions.length > 0 ? normalizePersistedQuestions(input.questions) : [];
  const state = await mutateTask(root, taskId, precondition?.revision, (current, now) => {
    precondition?.check();
    createdMessage = {
      id: input.id ?? `msg-${randomBytes(5).toString("hex")}`,
      at: input.at ?? now,
      role: input.role,
      text: input.text,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.harness ? { harness: input.harness } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effectiveModel ? { effectiveModel: input.effectiveModel } : {}),
      ...(input.modelFallback ? { modelFallback: input.modelFallback } : {}),
      ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
      ...(input.mentions && input.mentions.length > 0 ? { mentions: input.mentions } : {}),
      ...(resolvedPasteBlocks.length > 0 ? { pasteBlocks: resolvedPasteBlocks } : {}),
      ...(input.slashCommand ? { slashCommand: input.slashCommand } : {}),
      ...(input.skillName ? { skillName: input.skillName } : {}),
      ...(input.stepsSummary ? { stepsSummary: input.stepsSummary } : {}),
      ...(input.blocks && input.blocks.length > 0 ? { blocks: input.blocks } : {}),
      ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
      ...(input.reviewReport ? { reviewReport: input.reviewReport } : {}),
      ...(input.consultation ? { consultation: input.consultation } : {}),
      ...(input.checksSnapshot ? { checksSnapshot: input.checksSnapshot } : {}),
      ...(normalizedQuestions.length > 0 ? { questions: normalizedQuestions } : {}),
    };
    const nextMessages = trimTaskMessages([...current.messages, createdMessage]);
    const hasTitleSignal =
      input.text.trim().length > 0 ||
      (input.attachments?.length ?? 0) > 0 ||
      (input.mentions?.length ?? 0) > 0;
    const isDefaultUnsetTitle =
      current.titleSource === "default" ||
      (current.titleSource === undefined && isDefaultTaskTitle(current.title));
    const shouldAutoTitle =
      input.autoTitle !== false &&
      input.role === "user" &&
      current.messages.length === 0 &&
      isDefaultUnsetTitle &&
      hasTitleSignal;
    const derivedTitle = shouldAutoTitle
      ? deriveTitleFromPrompt(input.text, {
          fallback: current.title,
          attachments: input.attachments,
          mentions: input.mentions,
          pasteBlocks: resolvedPasteBlocks,
        })
      : current.title;
    const nextTitleSource = shouldAutoTitle
      ? isDefaultTaskTitle(derivedTitle)
        ? "default"
        : "derived"
      : current.titleSource;
    // Archive and select in one project-lock transaction. Only an independent workspace
    // observation may update the index, never a hash supplied by the returning reviewer.
    const observation = input.reviewObservation;
    const reviewUpdate: Pick<Partial<TaskState>, "latestReview"> = {};
    if (input.reviewReport?.evidence) {
      const cached = observation ? undefined : readTaskIndex(root).tasks.find(t => t.id === taskId);
      reviewUpdate.latestReview = selectReview(
        { ...current, messages: nextMessages },
        observation?.codeTreeHash ?? cached?.observedCodeTreeHash,
        observation?.currentBaseBranchHead ?? cached?.observedBaseBranchHead,
        observation?.baseHead ?? cached?.observedBaselineHead,
      );
    }
    return {
      state: {
        ...current,
        ...reviewUpdate,
        title: derivedTitle,
        ...(nextTitleSource ? { titleSource: nextTitleSource } : {}),
        messages: nextMessages,
        attentionReason: input.role === "user" ? null : current.attentionReason,
      },
      ...(observation ? {
        observedCodeTreeHash: observation.codeTreeHash,
        observedBaseBranchHead: observation.currentBaseBranchHead,
        observedBaselineHead: observation.baseHead ?? observation.currentBaseBranchHead,
      } : {}),
      ...(input.preserveUpdatedAt ? { preserveUpdatedAt: true } : {}),
    };
  });
  return { state, message: createdMessage };
}

export async function removeTaskMessage(root: string, taskId: string, messageId: string): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => ({
    state: {
      ...current,
      messages: current.messages.filter((m) => m.id !== messageId),
    },
  }));
}

export async function enqueueTurn(
  root: string,
  taskId: string,
  input: {
    text: string;
    mode: TaskInteractionMode;
    attachments?: AttachmentMeta[];
    mentions?: TaskFileMention[];
    pasteBlocks?: TaskPasteBlock[];
    pasteBlockHints?: TaskPasteBlockHint[];
    runnerOverride?: ModelTarget;
    slashCommand?: SlashCommandKind;
    skillName?: string;
  },
): Promise<{ state: TaskState; queued: QueuedTurn }> {
  let queued!: QueuedTurn;
  const resolvedPasteBlocks =
    input.pasteBlocks && input.pasteBlocks.length > 0
      ? sanitizeExplicitPasteBlocks(input.text, input.pasteBlocks)
      : input.pasteBlockHints && input.pasteBlockHints.length > 0
        ? resolvePasteBlocksFromHints(input.text, input.pasteBlockHints)
        : [];
  const state = await mutateTask(root, taskId, undefined, (current, now) => {
    if (current.queuedTurns.length >= MAX_QUEUED_TURNS) {
      throw new MangosteenError("invalid_input", `排队消息已达上限（${MAX_QUEUED_TURNS} 条）`);
    }
    queued = {
      id: `q-${randomBytes(4).toString("hex")}`,
      createdAt: now,
      text: input.text,
      mode: input.mode,
      ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
      ...(input.mentions && input.mentions.length > 0 ? { mentions: input.mentions } : {}),
      ...(resolvedPasteBlocks.length > 0 ? { pasteBlocks: resolvedPasteBlocks } : {}),
      ...(input.runnerOverride ? { runnerOverride: input.runnerOverride } : {}),
      ...(input.slashCommand ? { slashCommand: input.slashCommand } : {}),
      ...(input.skillName ? { skillName: input.skillName } : {}),
    };
    return {
      state: {
        ...current,
        queuedTurns: [...current.queuedTurns, queued],
      },
    };
  });
  return { state, queued };
}

export async function peekQueuedTurn(
  root: string,
  taskId: string,
): Promise<{ status: TaskStatus; mode: TaskInteractionMode; turn: QueuedTurn | null }> {
  const base = canonicalRoot(root);
  const current = readTaskState(base, taskId);
  return {
    status: current.status,
    mode: current.mode,
    turn: current.queuedTurns[0] ?? null,
  };
}

export async function removeQueuedTurn(root: string, taskId: string, queuedId: string): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => ({
    state: {
      ...current,
      queuedTurns: current.queuedTurns.filter((item) => item.id !== queuedId),
    },
  }));
}

export async function clearQueuedTurns(root: string, taskId: string): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => ({
    state: {
      ...current,
      queuedTurns: [],
    },
  }));
}

export async function updateQueuedTurn(
  root: string,
  taskId: string,
  queuedId: string,
  text: string,
): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => ({
    state: {
      ...current,
      queuedTurns: current.queuedTurns.map((item) => (item.id === queuedId ? { ...item, text } : item)),
    },
  }));
}

export async function saveTaskPlan(root: string, taskId: string, markdown: string): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => ({
    state: current,
    planMarkdown: markdown,
  }));
}

export async function deleteTaskPlan(root: string, taskId: string): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => ({
    state: current,
    planMarkdown: null,
  }));
}

export async function upsertTaskRun(
  root: string,
  taskId: string,
  run: AgentRunRecord,
  opts?: {
    consumeQueuedTurnId?: string;
    allocateDispatchSeq?: boolean;
    expectedRevision?: number;
    deliverChildren?: string[];
    promoteDelivery?: boolean;
    rollbackDelivery?: boolean;
  },
): Promise<TaskState> {
  return mutateTask(root, taskId, opts?.expectedRevision, (current) => {
    const idx = current.runs.findIndex((r) => r.id === run.id);
    const nextRuns =
      idx === -1
        ? [...current.runs, run].slice(-MAX_AGENT_RUNS)
        : current.runs.map((r, i) => (i === idx ? run : r));
    const nextQueuedTurns = opts?.consumeQueuedTurnId
      ? current.queuedTurns.filter((item) => item.id !== opts.consumeQueuedTurnId)
      : current.queuedTurns;
    let nextMessages = current.messages;
    if (opts?.deliverChildren?.length) {
      nextMessages = nextMessages.map((m) =>
        m.runId &&
        opts.deliverChildren!.includes(m.runId) &&
        m.delegation?.status === "succeeded" &&
        !m.delegation.deliveredToRunId &&
        !m.delegation.deliveryAttemptRunId
          ? { ...m, delegation: { ...m.delegation, deliveryAttemptRunId: run.id } }
          : m,
      );
    }
    if (opts?.rollbackDelivery) {
      nextMessages = nextMessages.map((m) => {
        if (m.delegation?.deliveryAttemptRunId !== run.id || m.delegation.deliveredToRunId) return m;
        const { deliveryAttemptRunId: _drop, ...rest } = m.delegation;
        return { ...m, delegation: rest };
      });
    } else if (opts?.promoteDelivery) {
      nextMessages = nextMessages.map((m) => {
        if (m.delegation?.deliveryAttemptRunId !== run.id || m.delegation.deliveredToRunId) return m;
        const { deliveryAttemptRunId: _drop, needsVerification: _dropV, ...rest } = m.delegation;
        return { ...m, delegation: { ...rest, deliveredToRunId: run.id } };
      });
    }
    let nextDispatchSeq = current.nextDispatchSeq;
    if (opts?.allocateDispatchSeq) {
      let floor = current.nextDispatchSeq ?? 0;
      for (const cursor of Object.values(current.providerSessions)) {
        if (typeof cursor.dispatchSeq === "number" && cursor.dispatchSeq > floor) {
          floor = cursor.dispatchSeq;
        }
      }
      nextDispatchSeq = floor + 1;
    }
    const retriedId = run.reviewRetry?.retryOfRunId;
    const retriedSource = retriedId ? current.runs.find((r) => r.id === retriedId) : undefined;
    const clearsRetriedAttention = Boolean(
      retriedSource &&
        run.status === "running" &&
        current.attentionReason &&
        (retriedSource.errorSummary === current.attentionReason ||
          (retriedSource.failureCategory === "hub_interrupted" &&
            current.attentionReason === HUB_INTERRUPTED_ATTENTION_REASON)),
    );
    return {
      state: {
        ...current,
        messages: nextMessages,
        runs: nextRuns,
        ...(clearsRetriedAttention ? { attentionReason: null } : {}),
        queuedTurns: nextQueuedTurns,
        ...(nextDispatchSeq !== undefined ? { nextDispatchSeq } : {}),
      },
    };
  });
}

export async function finalizeRunStartCommit(
  root: string,
  taskId: string,
  runId: string,
  opts: { childPid?: number; childIdentity?: string; consumeQueuedTurnId?: string; deliveredChildren?: string[] },
): Promise<void> {
  if (!opts.childPid && !opts.childIdentity && !opts.consumeQueuedTurnId && !opts.deliveredChildren?.length) return;
  await mutateTask(root, taskId, undefined, (current) => {
    const nextRuns =
      opts.childPid || opts.childIdentity
        ? current.runs.map((r) =>
            r.id === runId && r.status === "running"
              ? {
                  ...r,
                  ...(opts.childPid ? { childPid: opts.childPid } : {}),
                  ...(opts.childIdentity ? { childIdentity: opts.childIdentity } : {}),
                }
              : r,
          )
        : current.runs;
    const nextQueuedTurns = opts.consumeQueuedTurnId
      ? current.queuedTurns.filter((item) => item.id !== opts.consumeQueuedTurnId)
      : current.queuedTurns;
    return {
      state: {
        ...current,
        messages: opts.deliveredChildren?.length ? current.messages.map(m => {
          const d = m.delegation;
          if (!m.runId || !opts.deliveredChildren!.includes(m.runId) || d?.status !== "succeeded" || d.deliveredToRunId) {
            return m;
          }
          if (d.deliveryAttemptRunId && d.deliveryAttemptRunId !== runId) {
            return m;
          }
          const { deliveryAttemptRunId: _drop, needsVerification: _dropV, ...rest } = d;
          return { ...m, delegation: { ...rest, deliveredToRunId: runId } };
        }) : current.messages,
        runs: nextRuns,
        queuedTurns: nextQueuedTurns,
      },
      // Internal childPid metadata patch does not alter user-visible task activity;
      // preserve updatedAt when queue length is unchanged so tasks/index.json rewrite is skipped.
      preserveUpdatedAt: !opts.consumeQueuedTurnId,
    };
  });
}

export async function allocateTaskDispatchSeq(root: string, taskId: string): Promise<number> {
  let allocated = 1;
  await mutateTask(root, taskId, undefined, (current) => {
    let floor = current.nextDispatchSeq ?? 0;
    for (const cursor of Object.values(current.providerSessions)) {
      if (typeof cursor.dispatchSeq === "number" && cursor.dispatchSeq > floor) {
        floor = cursor.dispatchSeq;
      }
    }
    allocated = floor + 1;
    return {
      state: {
        ...current,
        nextDispatchSeq: allocated,
      },
      preserveUpdatedAt: true,
    };
  });
  return allocated;
}

export async function updateTaskProviderSession(
  root: string,
  taskId: string,
  bucketKey: string,
  cursor: ProviderSessionCursor,
): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => {
    const prev = current.providerSessions[bucketKey];
    if (
      prev?.dispatchSeq !== undefined &&
      cursor.dispatchSeq !== undefined &&
      cursor.dispatchSeq < prev.dispatchSeq
    ) {
      return { state: current };
    }
    return {
      state: {
        ...current,
        providerSessions: {
          ...current.providerSessions,
          [bucketKey]: cursor,
        },
      },
    };
  });
}

export async function clearTaskProviderSessions(
  root: string,
  taskId: string,
  compactedSummary: string,
  opts?: {
    compactedUpToMessageId?: string | null;
    compactedFiles?: TaskCompactedFileSet | null;
  },
): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => ({
    state: {
      ...current,
      providerSessions: {},
      compactedSummary,
      ...(opts?.compactedUpToMessageId !== undefined
        ? { compactedUpToMessageId: opts.compactedUpToMessageId }
        : {}),
      ...(opts?.compactedFiles !== undefined ? { compactedFiles: opts.compactedFiles } : {}),
    },
  }));
}

/**
 * Records a native in-session compaction (e.g. Codex `thread/compact/start`):
 * keeps the compacted runtime cursor healthy with `lastSyncedMessageId` advanced past the
 * `/compact` message, clears other stale runtime buckets, and preserves `compactedUpToMessageId`
 * so cross-runtime `handoff.md` fallback never loses pre-compaction context.
 */
export async function recordNativeCompactionCursor(
  root: string,
  taskId: string,
  preservedBucketKey: string,
  updatedCursor: ProviderSessionCursor,
): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => ({
    state: {
      ...current,
      providerSessions: {
        [preservedBucketKey]: updatedCursor,
      },
    },
  }));
}

export async function markTaskProviderSessionUnhealthy(
  root: string,
  taskId: string,
  bucketKey: string,
): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => {
    const existing = current.providerSessions[bucketKey];
    if (!existing || existing.healthy === false) {
      return { state: current };
    }
    return {
      state: {
        ...current,
        providerSessions: {
          ...current.providerSessions,
          [bucketKey]: {
            ...existing,
            healthy: false,
          },
        },
      },
    };
  });
}

export async function recordTaskChecks(
  root: string,
  taskId: string,
  snapshot: TaskChecksSnapshot,
  diffStats?: TaskDiffStats,
): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => ({
    state: {
      ...current,
      latestChecks: snapshot,
    },
    ...(diffStats ? { diffStats } : {}),
    ...(snapshot.codeTreeHash ? { observedCodeTreeHash: snapshot.codeTreeHash } : {}),
    ...(snapshot.baseBranchHead ? { observedBaseBranchHead: snapshot.baseBranchHead } : {}),
  }));
}

export async function recordTaskReview(
  root: string,
  taskId: string,
  report: ReviewReport,
): Promise<TaskState> {
  if (report.evidence) {
    const { state } = await appendTaskMessage(root, taskId, {
      role: "reviewer", text: report.markdown || report.summary, reviewReport: report,
    });
    return state;
  }
  return mutateTask(root, taskId, undefined, (current) => ({
    state: { ...current, latestReview: current.latestReview?.evidence ? current.latestReview : report },
  }));
}

function applyFindingDisposition(
  findings: readonly ReviewFinding[] | undefined,
  input: {
    findingId: string;
    findingIndex?: number;
    disposition: ReviewFindingDisposition;
    reason?: string;
    now: number;
  },
): { updated: ReviewFinding[]; changed: boolean } {
  if (!findings || findings.length === 0) return { updated: [], changed: false };
  let idx = -1;
  if (
    typeof input.findingIndex === "number" &&
    Number.isInteger(input.findingIndex) &&
    input.findingIndex >= 0 &&
    input.findingIndex < findings.length &&
    findings[input.findingIndex]?.id === input.findingId
  ) {
    idx = input.findingIndex;
  } else {
    idx = findings.findIndex((f) => f.id === input.findingId);
  }
  if (idx === -1) return { updated: [...findings], changed: false };

  const target = findings[idx]!;
  const nextFindings = [...findings];
  if (input.disposition === "waived") {
    const cleanReason = input.reason?.trim() ? sanitizeOutput(input.reason.trim(), 400).text : undefined;
    nextFindings[idx] = {
      ...target,
      disposition: "waived",
      waivedAt: input.now,
      ...(cleanReason ? { waivedReason: cleanReason } : {}),
    };
  } else {
    const { disposition: _d, waivedReason: _r, waivedAt: _a, ...rest } = target;
    nextFindings[idx] = rest;
  }
  return { updated: nextFindings, changed: true };
}

export async function updateReviewFindingDisposition(
  root: string,
  taskId: string,
  input: {
    messageId?: string;
    reviewId?: string;
    findingId: string;
    findingIndex?: number;
    disposition: ReviewFindingDisposition;
    reason?: string;
  },
): Promise<TaskState> {
  const findingId = input.findingId.trim();
  if (!findingId) {
    throw new MangosteenError("invalid_input", "缺少审查问题 ID");
  }
  if (input.disposition !== "open" && input.disposition !== "waived") {
    throw new MangosteenError("invalid_input", "无效的审查问题处置状态");
  }

  return mutateTask(root, taskId, undefined, (current, now) => {
    const requestedMessageId = input.messageId?.trim() || undefined;
    const requestedReviewId = input.reviewId?.trim() || undefined;

    let targetReviewId: string | undefined;
    if (requestedMessageId) {
      const matchedMsg = current.messages.find((m) => m.id === requestedMessageId);
      if (!matchedMsg || matchedMsg.role !== "reviewer" || !matchedMsg.reviewReport) {
        throw new MangosteenError("not_found", `未找到对应的审查消息：${requestedMessageId}`);
      }
      if (requestedReviewId && matchedMsg.reviewReport.id !== requestedReviewId) {
        throw new MangosteenError("invalid_input", "messageId 与 reviewId 指向不同的审查报告");
      }
      targetReviewId = matchedMsg.reviewReport.id;
    } else if (requestedReviewId) {
      targetReviewId = requestedReviewId;
    } else if (current.latestReview) {
      targetReviewId = current.latestReview.id;
    } else {
      throw new MangosteenError("not_found", "任务尚无审查报告");
    }

    let matchedAny = false;
    const nextMessages = current.messages.map((msg) => {
      if (msg.role !== "reviewer" || !msg.reviewReport) return msg;
      if (msg.reviewReport.id !== targetReviewId) return msg;

      const applied = applyFindingDisposition(msg.reviewReport.findings, {
        findingId,
        findingIndex: input.findingIndex,
        disposition: input.disposition,
        reason: input.reason,
        now,
      });
      if (!applied.changed) return msg;
      matchedAny = true;
      return {
        ...msg,
        reviewReport: {
          ...msg.reviewReport,
          findings: applied.updated,
        },
      };
    });

    let nextLatestReview = current.latestReview;
    if (nextLatestReview && nextLatestReview.id === targetReviewId) {
      const applied = applyFindingDisposition(nextLatestReview.findings, {
        findingId,
        findingIndex: input.findingIndex,
        disposition: input.disposition,
        reason: input.reason,
        now,
      });
      if (applied.changed) {
        matchedAny = true;
        nextLatestReview = {
          ...nextLatestReview,
          findings: applied.updated,
        };
      }
    }

    if (!matchedAny) {
      throw new MangosteenError("not_found", `未找到审查问题：${findingId}`);
    }

    return {
      state: {
        ...current,
        messages: nextMessages,
        latestReview: nextLatestReview,
      },
    };
  });
}

export async function recordTaskDelivery(
  root: string,
  taskId: string,
  delivery: TaskDeliveryState,
  opts: {
    closeTask?: boolean;
    clearWorktree?: boolean;
    clearAttention?: boolean | ((currentAttentionReason: string | null | undefined) => boolean);
    preserveBranch?: boolean;
    preserveUpdatedAt?: boolean;
    advanceBaseHead?: string | null;
    diffStats?: TaskDiffStats;
  } = {},
): Promise<TaskState> {
  const state = await mutateTask(root, taskId, undefined, (current, now) => {
    const keepBranch =
      opts.preserveBranch === true ||
      (opts.preserveBranch !== false &&
        (current.worktree.branchMode === "attach" || current.worktree.branchOwned === false));
    const nextWorktree = opts.clearWorktree
      ? {
          ...current.worktree,
          path: null,
          branch: keepBranch ? current.worktree.branch : null,
          ...(opts.advanceBaseHead ? { baseHead: opts.advanceBaseHead } : {}),
        }
      : opts.advanceBaseHead
        ? {
            ...current.worktree,
            baseHead: opts.advanceBaseHead,
          }
        : undefined;
    const shouldClearAttention =
      !opts.closeTask &&
      (typeof opts.clearAttention === "function"
        ? opts.clearAttention(current.attentionReason)
        : Boolean(opts.clearAttention));
    const deliveredNewTree =
      !opts.closeTask &&
      !opts.clearWorktree &&
      Boolean(delivery.codeTreeHash) &&
      (current.delivery?.deliveredAt !== delivery.deliveredAt ||
        (current.delivery?.codeTreeHash ?? null) !== delivery.codeTreeHash);
    return {
      state: {
        ...current,
        delivery,
        ...(opts.closeTask ? { status: "closed" as const, closedAt: now, attentionReason: null } : {}),
        ...(shouldClearAttention ? { attentionReason: null } : {}),
        ...(nextWorktree ? { worktree: nextWorktree } : {}),
      },
      ...(opts.preserveUpdatedAt ? { preserveUpdatedAt: true } : {}),
      ...(opts.closeTask || opts.clearWorktree
        ? { observedCodeTreeHash: null, observedBaseBranchHead: null }
        : deliveredNewTree
          ? { observedCodeTreeHash: delivery.codeTreeHash ?? null }
          : {}),
      ...(opts.diffStats
        ? { diffStats: opts.diffStats }
        : opts.clearWorktree
          ? { diffStats: { additions: 0, deletions: 0, filesChanged: 0 } }
          : {}),
    };
  });
  if (opts.closeTask && !isGeneralWorkspace(canonicalRoot(root))) {
    const base = canonicalRoot(root);
    // Preserve `checkpoints/` and `rewind-backups/` so reopening a closed task retains Rewind across git gc.
    deleteGitRefsWithPrefixSync(base, `refs/mangosteen/run-checkpoints/${taskId}/`);
    deleteGitRefsWithPrefixSync(base, `refs/mangosteen/reviews/${taskId}/`);
  }
  return state;
}

export async function closeTask(root: string, taskId: string): Promise<TaskState> {
  const state = await mutateTask(root, taskId, undefined, (current, now) => ({
    state: {
      ...current,
      status: "closed",
      closedAt: now,
      attentionReason: null,
      queuedTurns: [],
    },
  }));
  const base = canonicalRoot(root);
  if (!isGeneralWorkspace(base)) {
    // Preserve `checkpoints/` and `rewind-backups/` until permanent `deleteTask` so reopenable tasks keep Rewind.
    deleteGitRefsWithPrefixSync(base, `refs/mangosteen/run-checkpoints/${taskId}/`);
    deleteGitRefsWithPrefixSync(base, `refs/mangosteen/reviews/${taskId}/`);
  }
  return state;
}

function sanitizePromotionField(raw: string, fallback: string, maxBytes = 200): string {
  const cleaned = raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const base = cleaned || fallback;
  if (Buffer.byteLength(base, "utf8") <= maxBytes) return base;
  return `${truncateUtf8(base, Math.max(0, maxBytes - 3)).text.trimEnd()}...`;
}

export type TaskPromotionCloseSkippedReason = "running" | "queued_turns" | "size_limit";

export async function recordTaskPromotion(
  root: string,
  taskId: string,
  input: {
    projectId: string;
    projectName: string;
    targetTaskId: string;
    targetTaskTitle: string;
    closeSource?: boolean;
  },
): Promise<{
  state: TaskState;
  record: TaskPromotionRecord;
  closedNow: boolean;
  closeSkippedReason?: Exclude<TaskPromotionCloseSkippedReason, "running">;
}> {
  assertTaskId(input.targetTaskId);
  const projectId = sanitizePromotionField(input.projectId, "project", 256);
  const projectName = sanitizePromotionField(input.projectName, projectId, 200);
  const taskTitle = sanitizePromotionField(input.targetTaskTitle, "转入任务", 200);

  let createdRecord!: TaskPromotionRecord;
  let closedNow = false;
  let closeSkippedReason: Exclude<TaskPromotionCloseSkippedReason, "running"> | undefined;

  const attemptWrite = async (includeNotice: boolean): Promise<TaskState> =>
    mutateTask(root, taskId, undefined, (current, now) => {
      const existing = current.promotedTo ?? [];
      const existingMatch = existing.find((item) => item.projectId === projectId && item.taskId === input.targetTaskId);
      createdRecord = {
        projectId,
        projectName,
        taskId: input.targetTaskId,
        taskTitle,
        promotedAt: existingMatch?.promotedAt ?? now,
      };
      const promotedTo = [
        ...existing.filter((item) => !(item.projectId === projectId && item.taskId === input.targetTaskId)),
        createdRecord,
      ]
        .sort((a, b) => a.promotedAt - b.promotedAt)
        .slice(-50);

      const canClose = input.closeSource === true && current.status !== "closed";
      const hasQueuedTurns = canClose && current.queuedTurns.length > 0;
      const shouldClose = canClose && !hasQueuedTurns;
      closedNow = shouldClose;
      closeSkippedReason = hasQueuedTurns ? "queued_turns" : undefined;

      let nextMessages = current.messages;
      if (includeNotice) {
        const noticeText = shouldClose
          ? `已转入项目「${projectName}」的任务「${taskTitle}」，当前通用会话已关闭归档。`
          : hasQueuedTurns
            ? `已转入项目「${projectName}」的任务「${taskTitle}」（当前存在待执行指令，原会话保持打开）。`
            : `已转入项目「${projectName}」的任务「${taskTitle}」。`;
        const noticeMessage: TaskMessage = {
          id: `msg-${randomBytes(5).toString("hex")}`,
          at: now,
          role: "system",
          text: noticeText,
        };
        nextMessages = trimTaskMessages([...current.messages, noticeMessage]);
      }

      return {
        state: {
          ...current,
          promotedTo,
          messages: nextMessages,
          ...(shouldClose
            ? {
                status: "closed" as const,
                closedAt: now,
                attentionReason: null,
                queuedTurns: [],
              }
            : {}),
        },
      };
    });

  try {
    const state = await attemptWrite(true);
    return { state, record: createdRecord, closedNow, ...(closeSkippedReason ? { closeSkippedReason } : {}) };
  } catch (err) {
    if (!(err instanceof MangosteenError) || err.code !== "payload_too_large") throw err;
  }

  // Fallback when task.json is near the 2 MiB ceiling: omit optional system notice first;
  // if even promotedTo + close still exceeds MAX_TASK_BYTES, keep the original record readable intact.
  try {
    const state = await attemptWrite(false);
    return { state, record: createdRecord, closedNow, ...(closeSkippedReason ? { closeSkippedReason } : {}) };
  } catch (err) {
    if (!(err instanceof MangosteenError) || err.code !== "payload_too_large") throw err;
    const current = readTaskState(root, taskId);
    const now = Date.now();
    return {
      state: current,
      record: createdRecord ?? { projectId, projectName, taskId: input.targetTaskId, taskTitle, promotedAt: now },
      closedNow: false,
      closeSkippedReason: "size_limit",
    };
  }
}

export async function recordTaskHandoffLink(
  root: string,
  sourceTaskId: string,
  target: {
    taskId: string;
    taskTitle: string;
    handedOffAt?: number;
    closeSource?: boolean;
  },
): Promise<{
  state: TaskState;
  record: TaskHandoffTarget;
  closedNow: boolean;
  closeSkippedReason?: Exclude<TaskPromotionCloseSkippedReason, "running">;
}> {
  assertTaskId(sourceTaskId);
  assertTaskId(target.taskId);
  const taskTitle = sanitizePromotionField(target.taskTitle, "交接任务", 200);

  let createdRecord!: TaskHandoffTarget;
  let closedNow = false;
  let closeSkippedReason: Exclude<TaskPromotionCloseSkippedReason, "running"> | undefined;

  const attemptWrite = async (includeNotice: boolean): Promise<TaskState> =>
    mutateTask(root, sourceTaskId, undefined, (current, now) => {
      const existing = current.handedOffTo ?? [];
      const existingMatch = existing.find((item) => item.taskId === target.taskId);
      createdRecord = {
        taskId: target.taskId,
        taskTitle,
        handedOffAt: existingMatch?.handedOffAt ?? target.handedOffAt ?? now,
      };
      const handedOffTo = [
        ...existing.filter((item) => item.taskId !== target.taskId),
        createdRecord,
      ]
        .sort((a, b) => a.handedOffAt - b.handedOffAt)
        .slice(-50);

      const canClose = target.closeSource === true && current.status !== "closed";
      const hasQueuedTurns = canClose && current.queuedTurns.length > 0;
      const shouldClose = canClose && !hasQueuedTurns;
      closedNow = shouldClose;
      closeSkippedReason = hasQueuedTurns ? "queued_turns" : undefined;

      let nextMessages = current.messages;
      if (includeNotice) {
        const noticeText = shouldClose
          ? `已交接至新任务「${taskTitle}」，当前任务已关闭归档。`
          : hasQueuedTurns
            ? `已交接至新任务「${taskTitle}」（当前存在待执行指令，原任务保持打开）。`
            : `已交接至新任务「${taskTitle}」。`;
        const noticeMessage: TaskMessage = {
          id: `msg-${randomBytes(5).toString("hex")}`,
          at: now,
          role: "system",
          text: noticeText,
        };
        nextMessages = trimTaskMessages([...current.messages, noticeMessage]);
      }

      return {
        state: {
          ...current,
          handedOffTo,
          messages: nextMessages,
          ...(shouldClose
            ? {
                status: "closed" as const,
                closedAt: now,
                attentionReason: null,
                queuedTurns: [],
              }
            : {}),
        },
      };
    });

  const cleanupIfClosed = () => {
    if (closedNow && !isGeneralWorkspace(canonicalRoot(root))) {
      const base = canonicalRoot(root);
      deleteGitRefsWithPrefixSync(base, `refs/mangosteen/run-checkpoints/${sourceTaskId}/`);
      deleteGitRefsWithPrefixSync(base, `refs/mangosteen/reviews/${sourceTaskId}/`);
    }
  };

  try {
    const state = await attemptWrite(true);
    cleanupIfClosed();
    return { state, record: createdRecord, closedNow, ...(closeSkippedReason ? { closeSkippedReason } : {}) };
  } catch (err) {
    if (!(err instanceof MangosteenError) || err.code !== "payload_too_large") throw err;
  }

  try {
    const state = await attemptWrite(false);
    cleanupIfClosed();
    return { state, record: createdRecord, closedNow, ...(closeSkippedReason ? { closeSkippedReason } : {}) };
  } catch (err) {
    if (!(err instanceof MangosteenError) || err.code !== "payload_too_large") throw err;
    const current = readTaskState(root, sourceTaskId);
    const now = Date.now();
    return {
      state: current,
      record: createdRecord ?? { taskId: target.taskId, taskTitle, handedOffAt: target.handedOffAt ?? now },
      closedNow: false,
      closeSkippedReason: "size_limit",
    };
  }
}

export async function reopenTask(root: string, taskId: string): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (current) => ({
    state: {
      ...current,
      status: "open",
      closedAt: undefined,
    },
  }));
}

export async function deleteTask(root: string, taskId: string): Promise<void> {
  const base = canonicalRoot(root);
  const isGeneral = isGeneralWorkspace(base);
  await deleteTaskRecord(base, taskId);
  if (isGeneral) {
    removeGeneralTaskScratchDir(taskId);
  } else {
    deleteGitRefsWithPrefixSync(base, `refs/mangosteen/checkpoints/${taskId}/`);
    deleteGitRefsWithPrefixSync(base, `refs/mangosteen/run-checkpoints/${taskId}/`);
    deleteGitRefsWithPrefixSync(base, `refs/mangosteen/reviews/${taskId}/`);
    deleteGitRefsWithPrefixSync(base, `refs/mangosteen/rewind-backups/${taskId}/`);
  }
}

export async function claimTaskAttachments(
  root: string,
  taskId: string,
  stagedIds: string[],
): Promise<AttachmentMeta[]> {
  if (stagedIds.length === 0) return [];
  const base = canonicalRoot(root);
  const destDir = taskAttachmentsDir(base, taskId);
  const claimed = claimAttachments(stagedIds, destDir);
  await mutateTask(base, taskId, undefined, (current) => {
    const existingIds = new Set(current.attachments.map((a) => a.id));
    const added = claimed.filter((a) => !existingIds.has(a.id));
    return {
      state: {
        ...current,
        attachments: [...current.attachments, ...added],
      },
    };
  });
  return claimed;
}

export interface GeneratedAttachmentInput {
  name: string;
  bytes: Buffer | Uint8Array;
  caption?: string;
}

/**
 * 将 Agent 在本轮生成的受控媒体产物归档到任务附件目录：
 * - 单条消息最多附带 MAX_ATTACHMENTS_PER_ITEM，任务级累计上限 MAX_TASK_ATTACHMENTS；
 * - 按 sha256 与任务现有附件去重，确保重复扫描或重试不会膨胀磁盘与元数据。
 */
export async function ingestTaskGeneratedAttachments(
  root: string,
  taskId: string,
  inputs: GeneratedAttachmentInput[],
): Promise<AttachmentMeta[]> {
  if (inputs.length === 0) return [];
  const base = canonicalRoot(root);
  const destDir = taskAttachmentsDir(base, taskId);
  const ingested: AttachmentMeta[] = [];

  await mutateTask(base, taskId, undefined, (current) => {
    const nextAttachments = [...current.attachments];
    const seenIds = new Set(nextAttachments.map((a) => a.id));
    const batchSeenIds = new Set<string>();

    for (const item of inputs) {
      if (ingested.length >= MAX_ATTACHMENTS_PER_ITEM) break;
      try {
        const stored = storeDirectAttachment(destDir, {
          name: item.name,
          bytes: item.bytes,
          source: "assistant",
          caption: item.caption,
          existing: nextAttachments,
          requireRasterImage: true,
          allowCreate: nextAttachments.length < MAX_TASK_ATTACHMENTS,
        });
        if (!seenIds.has(stored.meta.id)) {
          seenIds.add(stored.meta.id);
          nextAttachments.push(stored.meta);
        } else if (stored.meta.caption) {
          const idx = nextAttachments.findIndex((a) => a.id === stored.meta.id);
          if (idx >= 0 && !nextAttachments[idx]!.caption) {
            nextAttachments[idx] = stored.meta;
          }
        }
        if (!batchSeenIds.has(stored.meta.id)) {
          batchSeenIds.add(stored.meta.id);
          ingested.push(stored.meta);
        }
      } catch {
        // 单个非法/超限文件跳过，避免阻断正常回复落盘。
      }
    }

    if (nextAttachments.length === current.attachments.length && ingested.every((m) => current.attachments.some((c) => c.id === m.id && c.caption === m.caption))) {
      return { state: current, preserveUpdatedAt: true };
    }
    return {
      state: {
        ...current,
        attachments: nextAttachments,
      },
    };
  });

  return ingested;
}

export function serveTaskAttachment(root: string, taskId: string, attachmentId: string): ServedAttachment {
  const base = canonicalRoot(root);
  const state = readTaskState(base, taskId);
  const allMetas = [...state.attachments, ...state.messages.flatMap((m) => m.attachments ?? [])];
  return readAttachmentForServe(taskAttachmentsDir(base, taskId), attachmentId, allMetas);
}

export async function deleteTaskAttachment(root: string, taskId: string, attachmentId: string): Promise<TaskState> {
  const base = canonicalRoot(root);
  return mutateTask(base, taskId, undefined, (current) => {
    const referencedByMessages = current.messages.some((m) =>
      (m.attachments ?? []).some((a) => a.id === attachmentId),
    );
    const remaining = removeAttachment(
      taskAttachmentsDir(base, taskId),
      attachmentId,
      current.attachments,
      { keepFile: referencedByMessages },
    );
    return {
      state: {
        ...current,
        attachments: remaining,
      },
    };
  });
}

export function listCodeRootFiles(codeRoot: string, query = "", limit = 40): string[] {
  const base = canonicalRoot(codeRoot);
  const q = query.trim().toLowerCase();
  const out: string[] = [];
  const IGNORE_DIRS = new Set([".git", "node_modules", ".mangosteen", "dist", "build", ".next", ".turbo", ".cache", "coverage"]);

  // Fast path for Git repositories: delegate traversal & .gitignore filtering to `git ls-files`.
  let listedViaGit = false;
  try {
    const buf = execFileSync("git", ["-C", base, "ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 8 * 1024 * 1024,
    });
    listedViaGit = true;
    for (const rel of buf.toString("utf8").split("\0")) {
      if (!rel) continue;
      const firstSeg = rel.split("/")[0] ?? "";
      if (IGNORE_DIRS.has(firstSeg)) continue;
      if (!q || rel.toLowerCase().includes(q)) {
        if (!fs.existsSync(path.join(base, rel))) continue;
        out.push(rel);
        if (out.length >= 2000) break;
      }
    }
  } catch {
    listedViaGit = false;
  }

  if (!listedViaGit) {
    const walk = (dir: string, relPrefix: string) => {
      if (out.length >= 2000) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (out.length >= 2000) break;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (IGNORE_DIRS.has(entry.name)) continue;
          walk(path.join(dir, entry.name), relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
        } else if (entry.isFile()) {
          const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (!q || rel.toLowerCase().includes(q)) {
            out.push(rel);
          }
        }
      }
    };
    walk(base, "");
  }

  out.sort((a, b) => {
    if (q) {
      const aBase = path.basename(a).toLowerCase();
      const bBase = path.basename(b).toLowerCase();
      const aStarts = aBase.startsWith(q) ? 0 : aBase.includes(q) ? 1 : 2;
      const bStarts = bBase.startsWith(q) ? 0 : bBase.includes(q) ? 1 : 2;
      if (aStarts !== bStarts) return aStarts - bStarts;
    }
    return a.length - b.length || a.localeCompare(b);
  });
  return out.slice(0, limit);
}

export function makeRunId(): string {
  return `run-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
}
