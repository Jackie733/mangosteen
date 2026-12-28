import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { EXCLUDE_PATHSPECS, execGit } from "../core/git/commands.ts";
import { captureWorkingTreeTreeOid } from "../core/git/snapshot.ts";
import { readTaskPlanMarkdown, taskChecksDir, taskHandoffPath, taskPlanPath, taskRunsDir } from "../core/task_store.ts";
import type { TaskWorktreeInspection } from "../core/task_worktree.ts";
import {
  LIVING_HANDOFF_MAX_BYTES,
  type AgentRunRecord,
  type ProviderSessionCursor,
  type RunTraceEvent,
  type TaskCompactedFileSet,
  type TaskDiffStats,
  type TaskMessage,
  type TaskState,
} from "../core/types.ts";
import { isGeneratedCheckFixPrompt } from "../core/check_fix_prompt.ts";
import { isGeneratedReviewFixPrompt } from "../core/review_fix_prompt.ts";
import { clipHeadTailUtf8, sanitizeOutput } from "../core/validate.ts";
import type { RecentCommandOutcome } from "./trace_collector.ts";

/** Industry dual-threshold for plan.md inline vs outline+pointer (~1,000 tokens). */
export const PLAN_INLINE_MAX_LINES = 120;
export const PLAN_INLINE_MAX_CHARS = 4_000;
export const PLAN_OUTLINE_MAX_CHARS = 600;

export { LIVING_HANDOFF_MAX_BYTES };
export const LIVING_HANDOFF_TARGET_BYTES = 12 * 1024;
export const LIVING_HANDOFF_CAP_BYTES = 16 * 1024;
export const LIVING_HANDOFF_DIGEST_BUDGET_CHARS = 7_500;
export const HOT_BRIEF_RECENT_MESSAGES = 4;
export const HOT_BRIEF_RECENT_BUDGET_CHARS = 16_000;
export const COMPACT_SUMMARY_BUDGET_CHARS = 4_000;
export const MAX_MODIFIED_FILES_LISTED = 25;
const MAX_COMPACTED_MODIFIED_FILES = 80;
const MAX_COMPACTED_READ_FILES = 40;
const MIN_FAIR_MSG_CHARS = 120;
const WORKING_SET_MAX_BYTES = 600;
const WORKING_SET_MAX_MODIFIED = 20;
const WORKING_SET_MAX_READ = 15;
const NOISY_INFRA_FAILURE_CATEGORIES = new Set(["infra_error", "rate_limit", "quota_exhausted"]);

function isNoisyInfraFailedMessage(msg: TaskMessage, runsById: ReadonlyMap<string, AgentRunRecord>): boolean {
  if (msg.role !== "assistant" || !msg.runId) return false;
  const run = runsById.get(msg.runId);
  if (!run || run.status !== "failed" || run.codeChanged) return false;
  return Boolean(run.failureCategory && NOISY_INFRA_FAILURE_CATEGORIES.has(run.failureCategory));
}

export function foldNoisyInfraFailuresForDigest(
  messages: readonly TaskMessage[],
  runs: readonly AgentRunRecord[],
): { filtered: TaskMessage[]; foldedCount: number } {
  if (messages.length === 0 || runs.length === 0) return { filtered: [...messages], foldedCount: 0 };
  const runsById = new Map<string, AgentRunRecord>();
  for (const r of runs) runsById.set(r.id, r);
  const filtered: TaskMessage[] = [];
  let foldedCount = 0;
  for (const msg of messages) {
    if (isNoisyInfraFailedMessage(msg, runsById)) {
      foldedCount += 1;
      continue;
    }
    filtered.push(msg);
  }
  return { filtered, foldedCount };
}

/**
 * Formats a compact deterministic working-set file map (<= 600B) for `fresh_handoff`
 * so a newly handed-off model immediately sees files already explored or edited without blind repo search.
 */
export function formatWorkingSetSection(fileOps: TaskCompactedFileSet): string {
  const modified = fileOps.modified.slice(-WORKING_SET_MAX_MODIFIED);
  const read = fileOps.read.slice(-WORKING_SET_MAX_READ);
  if (modified.length === 0 && read.length === 0) return "";

  const header = "### Explored & Modified Working Set";
  const lines: string[] = [header];
  const formatList = (label: string, items: readonly string[], budgetBytes: number): string => {
    const chosen: string[] = [];
    let bytes = Buffer.byteLength(`- ${label}: `, "utf8");
    for (let i = 0; i < items.length; i++) {
      const token = `${i > 0 ? ", " : ""}\`${items[i]}\``;
      const tokenBytes = Buffer.byteLength(token, "utf8");
      const remaining = items.length - i;
      const overflowReserve = remaining > 1 ? 16 : 0;
      if (bytes + tokenBytes + overflowReserve > budgetBytes && chosen.length > 0) {
        return `- ${label}: ${chosen.join(", ")} (+${remaining} more)`;
      }
      chosen.push(`\`${items[i]}\``);
      bytes += tokenBytes;
    }
    return `- ${label}: ${chosen.join(", ")}`;
  };

  const remainingForLists = WORKING_SET_MAX_BYTES - Buffer.byteLength(header, "utf8") - 8;
  if (modified.length > 0 && read.length > 0) {
    const modBudget = Math.floor(remainingForLists * 0.55);
    const readBudget = remainingForLists - modBudget;
    lines.push(formatList("Modified", modified, modBudget));
    lines.push(formatList("Explored", read, readBudget));
  } else if (modified.length > 0) {
    lines.push(formatList("Modified", modified, remainingForLists));
  } else {
    lines.push(formatList("Explored", read, remainingForLists));
  }

  return lines.join("\n");
}

export function computePlanHash(planContent: string | null | undefined): string | null {
  if (!planContent || !planContent.trim()) return null;
  return createHash("sha256").update(planContent, "utf8").digest("hex");
}

export function shouldInlinePlan(planContent: string): boolean {
  const trimmed = planContent.trim();
  if (!trimmed) return false;
  const lineCount = trimmed.split(/\r?\n/).length;
  return lineCount <= PLAN_INLINE_MAX_LINES && trimmed.length <= PLAN_INLINE_MAX_CHARS;
}

export function extractPlanOutline(planContent: string, maxChars = PLAN_OUTLINE_MAX_CHARS): string {
  const lines = planContent.replace(/\r\n?/g, "\n").split("\n");
  const headings: string[] = [];
  const introLines: string[] = [];
  let inFence = false;
  let sawHeading = false;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      sawHeading = true;
      headings.push(`${"  ".repeat(hMatch[1]!.length - 1)}- ${hMatch[2]!.trim()}`);
      continue;
    }
    if (introLines.length < 3 && trimmed.length > 0 && !trimmed.startsWith("<!--") && (sawHeading || headings.length === 0)) {
      introLines.push(trimmed);
    }
  }

  const parts: string[] = [];
  if (introLines.length > 0) {
    parts.push(introLines.join(" ").slice(0, 220));
  }
  if (headings.length > 0) {
    parts.push(headings.join("\n"));
  }
  const combined = parts.join("\n").trim() || planContent.trim().slice(0, maxChars);
  return combined.length <= maxChars ? combined : `${combined.slice(0, maxChars - 1)}…`;
}

export function formatPlanBriefSection(planPath: string, planContent: string | null): string {
  if (!planContent || !planContent.trim()) return "";
  const trimmed = planContent.trim();
  if (shouldInlinePlan(trimmed)) {
    return `### Task Plan (\`${planPath}\`)\n${trimmed}`;
  }
  const lineCount = trimmed.split(/\r?\n/).length;
  const outline = extractPlanOutline(trimmed);
  return [
    `### Task Plan (\`${planPath}\`, ${lineCount} lines / ${trimmed.length} chars)`,
    outline,
    `> Consult \`${planPath}\` for details only where consistent with the latest user instructions.`,
  ].join("\n");
}

/**
 * Max-min-fair character budget allocator: short messages keep their full length,
 * and unused budget redistributes evenly to longer messages so one huge log never
 * starves short user clarifications.
 */
export function maxMinFairAllocations(sizes: readonly number[], budget: number): number[] {
  const n = sizes.length;
  if (n === 0 || budget <= 0) return Array.from<number>({ length: n }).fill(0);
  const allocations = Array.from<number>({ length: n }).fill(0);
  const indices = Array.from({ length: n }, (_, i) => i).sort((a, b) => sizes[a]! - sizes[b]!);
  let remaining = budget;
  let count = n;
  for (const idx of indices) {
    const fair = Math.floor(remaining / count);
    const take = Math.min(fair, sizes[idx]!);
    allocations[idx] = take;
    remaining -= take;
    count -= 1;
  }
  return allocations;
}

export function speakerLabelForMessage(m: TaskMessage): string {
  if (m.role === "user") return "User";
  if (m.role === "reviewer") return `Reviewer (${m.harness ?? "reviewer"}/${m.model ?? ""})`;
  if (m.role === "system") return "System";
  return `Assistant (${m.harness ?? "lead"}/${m.model ?? ""})`;
}

export function isOriginalUserRequest(message: TaskMessage): boolean {
  return message.role === "user" && (!message.slashCommand || message.slashCommand === "plan");
}

/** Keep human decisions independent of the volume of assistant/tool output. */
export function recentRequirements(messages: readonly TaskMessage[], compactedUpToMessageId?: string | null, limit = 4, bytes = 1600): string {
  const boundary = compactedUpToMessageId ? messages.findIndex(m => m.id === compactedUpToMessageId) : -1;
  const requests = messages.filter(m => isOriginalUserRequest(m) &&
    !isGeneratedReviewFixPrompt(m.text) && !isGeneratedCheckFixPrompt(m.text)).slice(1);
  // Keep the decisions at the compaction boundary even after short follow-ups fill the recent window.
  const before = new Set(messages.slice(0, boundary + 1));
  const anchors = boundary < 0 ? [] : requests.filter(m => before.has(m)).slice(-2);
  const recent = [...new Set([...anchors, ...requests.slice(-limit)])];
  if (!recent.length) return "";
  const parts = recent.map(m => {
    const clipped = clipHeadTailUtf8(sanitizeOutput(m.text.trim(), Number.MAX_SAFE_INTEGER).text, Math.floor(bytes / 2), Math.ceil(bytes / 2));
    return `[${m.id}] ${clipped.text}`;
  });
  return [
    "### Recent User Clarifications and Fix Requests",
    "Later user instructions supersede earlier requests and draft plans. The current request takes precedence.",
    ...parts,
  ].join("\n");
}

/**
 * Returns messages strictly after `compactedUpToMessageId` (when found).
 * If `compactedUpToMessageId` is absent or no longer in the array (rotated out), returns all messages.
 */
export function sliceMessagesAfterCompaction(
  messages: readonly TaskMessage[],
  compactedUpToMessageId?: string | null,
): TaskMessage[] {
  if (!compactedUpToMessageId) return [...messages];
  const idx = messages.findIndex((m) => m.id === compactedUpToMessageId);
  if (idx === -1) return [...messages];
  return messages.slice(idx + 1);
}

/**
 * Recency-weighted budget allocator: protects the newest 1-2 turns from being
 * gutted by older long replies while still reserving a minimum slice for earlier turns.
 */
export function recencyWeightedAllocations(sizes: readonly number[], budget: number): number[] {
  const n = sizes.length;
  if (n === 0 || budget <= 0) return Array.from<number>({ length: n }).fill(0);
  const totalRaw = sizes.reduce((a, b) => a + b, 0);
  if (totalRaw <= budget) return [...sizes];
  if (n === 1) return [Math.min(sizes[0]!, budget)];

  const allocations = Array.from<number>({ length: n }).fill(0);
  const priorityCount = Math.min(2, n);
  const earlierCount = n - priorityCount;
  const priorityCap = Math.min(budget, Math.max(priorityCount * MIN_FAIR_MSG_CHARS, Math.floor(budget * 0.78)));

  // Reserve a guaranteed slice for the second-to-last message (typically the user request
  // corresponding to the final assistant reply) BEFORE letting the newest reply consume the
  // remainder of priorityCap, so a huge final reply can never starve its preceding turn.
  const secondLastIdx = n - 2;
  const lastIdx = n - 1;
  const secondLastShare = Math.min(
    sizes[secondLastIdx]!,
    Math.min(priorityCap, Math.max(MIN_FAIR_MSG_CHARS, Math.floor(priorityCap * 0.3))),
  );
  const lastShare = Math.min(sizes[lastIdx]!, Math.max(0, priorityCap - secondLastShare));
  const unusedPriority = Math.max(0, priorityCap - secondLastShare - lastShare);
  const secondLastFinal = Math.min(sizes[secondLastIdx]!, secondLastShare + unusedPriority);

  allocations[secondLastIdx] = secondLastFinal;
  allocations[lastIdx] = lastShare;

  const usedByPriority = secondLastFinal + lastShare;
  const remainingForEarlier = Math.max(0, budget - usedByPriority);
  if (earlierCount > 0) {
    const earlierAlloc = maxMinFairAllocations(sizes.slice(0, earlierCount), remainingForEarlier);
    for (let i = 0; i < earlierCount; i++) {
      allocations[i] = earlierAlloc[i]!;
    }
  }

  // Redistribute any unused earlier budget back to still-truncated newest turns.
  let leftover = budget - allocations.reduce((a, b) => a + b, 0);
  for (let i = n - 1; i >= 0 && leftover > 0; i--) {
    const deficit = sizes[i]! - allocations[i]!;
    if (deficit > 0) {
      const add = Math.min(deficit, leftover);
      allocations[i] = allocations[i]! + add;
      leftover -= add;
    }
  }
  return allocations;
}

/**
 * Formats a sequence of messages under a strict total character budget, reporting
 * exact truncation status. Supports optional recency priority so the latest turns
 * are preserved intact during cross-model handoffs.
 */
export function digestMessagesFairlyWithMetrics(
  messages: readonly TaskMessage[],
  budgetChars: number,
  opts: { recencyPriority?: boolean } = {},
): { text: string; truncated: boolean } {
  if (messages.length === 0 || budgetChars <= 0) return { text: "", truncated: false };
  const formatted = messages.map((m) => {
    const body = sanitizeOutput(m.text.trim(), Number.MAX_SAFE_INTEGER).text;
    const stepHint =
      m.stepsSummary && (m.stepsSummary.editedFiles.length > 0 || m.stepsSummary.commandsRun > 0)
        ? (() => {
            const totalEdited = m.stepsSummary.editedFilesCount ?? m.stepsSummary.editedFiles.length;
            const shown = m.stepsSummary.editedFiles.slice(0, 8);
            const extra = totalEdited > shown.length ? ` (+${totalEdited - shown.length} more)` : "";
            const editedLabel = shown.length > 0 ? `${shown.join(", ")}${extra}` : "none";
            return `\n_[steps: edited=${editedLabel}, cmds=${m.stepsSummary.commandsRun}]_`;
          })()
        : "";
    return `**${speakerLabelForMessage(m)}**:\n${body}${stepHint}`;
  });
  const sizes = formatted.map((s) => s.length);
  const totalRaw = sizes.reduce((a, b) => a + b, 0);
  const separatorReserve = Math.max(0, (messages.length - 1) * 7);
  if (totalRaw + separatorReserve <= budgetChars) {
    return { text: formatted.join("\n\n---\n\n"), truncated: false };
  }

  const bodyBudget = Math.max(MIN_FAIR_MSG_CHARS, budgetChars - separatorReserve);
  const allocations = opts.recencyPriority
    ? recencyWeightedAllocations(sizes, bodyBudget)
    : maxMinFairAllocations(sizes, bodyBudget);
  const parts: string[] = [];
  let truncated = false;

  for (let i = 0; i < formatted.length; i++) {
    const raw = formatted[i]!;
    const alloc = allocations[i]!;
    if (alloc >= raw.length) {
      parts.push(raw);
    } else if (alloc < MIN_FAIR_MSG_CHARS) {
      truncated = true;
      parts.push(`**${speakerLabelForMessage(messages[i]!)}**: [omitted, ${raw.length} chars]`);
    } else {
      truncated = true;
      const head = Math.floor(alloc * 0.65);
      const tail = Math.max(24, alloc - head - 20);
      parts.push(`${raw.slice(0, head)}\n…[truncated]…\n${raw.slice(-tail)}`);
    }
  }
  return { text: parts.join("\n\n---\n\n"), truncated };
}

/**
 * Formats a sequence of messages under a strict total character budget using max-min-fair allocation.
 */
export function digestMessagesFairly(messages: readonly TaskMessage[], budgetChars: number): string {
  return digestMessagesFairlyWithMetrics(messages, budgetChars).text;
}

function normalizeTrackedPath(rawPath: string): string | null {
  const cleaned = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned || cleaned.startsWith(".git/") || cleaned === ".git" || cleaned.length > 512) return null;
  return cleaned;
}

/**
 * O(1) incremental merge of newly observed file operations into the persisted task working set.
 */
export function mergeCompactedFileOps(
  previous: TaskCompactedFileSet | null | undefined,
  delta: { modified?: readonly string[]; read?: readonly string[] },
): TaskCompactedFileSet {
  const modified = new Set<string>();
  const read = new Set<string>();
  for (const p of previous?.modified ?? []) {
    const n = normalizeTrackedPath(p);
    if (n) modified.add(n);
  }
  for (const p of previous?.read ?? []) {
    const n = normalizeTrackedPath(p);
    if (n) read.add(n);
  }
  for (const p of delta.modified ?? []) {
    const n = normalizeTrackedPath(p);
    if (n) {
      modified.delete(n);
      modified.add(n);
    }
  }
  for (const p of delta.read ?? []) {
    const n = normalizeTrackedPath(p);
    if (n && !modified.has(n)) {
      read.delete(n);
      read.add(n);
    }
  }
  for (const m of modified) read.delete(m);
  return {
    modified: Array.from(modified).slice(-MAX_COMPACTED_MODIFIED_FILES),
    read: Array.from(read).slice(-MAX_COMPACTED_READ_FILES),
  };
}

/**
 * Returns the task working-set file map in O(1) whenever `task.compactedFiles` is already
 * incrementally maintained on `task.json`; falls back to a bounded trace scan only for legacy
 * tasks whose `compactedFiles` was never populated.
 */
export function resolveWorkingSetFileOps(
  projectRoot: string,
  taskId: string,
  persisted?: TaskCompactedFileSet | null,
): TaskCompactedFileSet {
  if (persisted !== undefined && persisted !== null) {
    return mergeCompactedFileOps(persisted, {});
  }
  return extractTraceFileOps(projectRoot, taskId, null);
}

/**
 * Deterministically extracts modified and read file paths from recent task trace JSONL files
 * (bounded legacy fallback when incremental `task.compactedFiles` is absent).
 */
export function extractTraceFileOps(
  projectRoot: string,
  taskId: string,
  previous?: TaskCompactedFileSet | null,
): TaskCompactedFileSet {
  const modified = new Set<string>();
  const read = new Set<string>();
  for (const p of previous?.modified ?? []) {
    const n = normalizeTrackedPath(p);
    if (n) modified.add(n);
  }
  for (const p of previous?.read ?? []) {
    const n = normalizeTrackedPath(p);
    if (n) read.add(n);
  }

  const runsDir = taskRunsDir(projectRoot, taskId);
  if (fs.existsSync(runsDir)) {
    try {
      const files = fs
        .readdirSync(runsDir)
        .filter((name) => name.endsWith(".events.jsonl"))
        .sort()
        .slice(-4);
      for (const name of files) {
        const full = path.join(runsDir, name);
        let content: string;
        try {
          const stat = fs.statSync(full);
          if (stat.size > 512 * 1024) continue;
          content = fs.readFileSync(full, "utf8");
        } catch {
          continue;
        }
        for (const line of content.split("\n")) {
          if (!line.trim()) continue;
          let ev: RunTraceEvent;
          try {
            ev = JSON.parse(line) as RunTraceEvent;
          } catch {
            continue;
          }
          if (ev.type !== "tool.start" && ev.type !== "tool.end") continue;
          if (!Array.isArray(ev.filesTouched) || ev.filesTouched.length === 0) continue;
          for (const raw of ev.filesTouched) {
            if (typeof raw !== "string") continue;
            const norm = normalizeTrackedPath(raw);
            if (!norm) continue;
            if (ev.category === "write") {
              modified.add(norm);
            } else if (ev.category === "read") {
              read.add(norm);
            }
          }
        }
      }
    } catch {
      // Best-effort trace extraction.
    }
  }

  // Modified files take precedence over read-only list.
  for (const m of modified) read.delete(m);

  return {
    modified: Array.from(modified).slice(-MAX_COMPACTED_MODIFIED_FILES),
    read: Array.from(read).slice(-MAX_COMPACTED_READ_FILES),
  };
}

export interface ExternalCodeChangeReport {
  changed: boolean;
  files: string[];
}

/**
 * Detects whether the worktree changed outside the resumed session since its last synced turn
 * (e.g. another model edited files, user made manual edits, WIP rollback, or main sync).
 */
export async function detectExternalCodeChanges(
  codeRoot: string,
  cursor: ProviderSessionCursor | undefined,
  insp: Pick<TaskWorktreeInspection, "codeTreeHash" | "changedFiles" | "isGitRepo">,
): Promise<ExternalCodeChangeReport> {
  if (!cursor?.lastSyncedCodeTreeHash || !insp.codeTreeHash) {
    return { changed: false, files: [] };
  }
  if (cursor.lastSyncedCodeTreeHash === insp.codeTreeHash) {
    return { changed: false, files: [] };
  }

  const fallbackFiles = (insp.changedFiles ?? []).slice(0, MAX_MODIFIED_FILES_LISTED);
  if (!insp.isGitRepo || !cursor.lastSyncedHead) {
    return { changed: true, files: fallbackFiles };
  }

  try {
    const validCommit = await execGit(codeRoot, ["cat-file", "-e", `${cursor.lastSyncedHead}^{commit}`]);
    if (validCommit.code !== 0) {
      return { changed: true, files: fallbackFiles };
    }
    // Compare last synced snapshot commit against current ephemeral working-tree snapshot so
    // a single manual edit in a dirty worktree reports ONLY that file rather than every file
    // modified in prior turns.
    const currentSnapshot = await captureWorkingTreeTreeOid(codeRoot, "HEAD").catch(() => null);
    const useSnapshotDiff = Boolean(currentSnapshot && /^[0-9a-f]{7,64}$/i.test(currentSnapshot));
    const excludes = [...EXCLUDE_PATHSPECS, ":(exclude)node_modules"];
    const diffRes = useSnapshotDiff
      ? await execGit(codeRoot, ["diff", "--name-status", cursor.lastSyncedHead, currentSnapshot!, "--", ".", ...excludes])
      : await execGit(codeRoot, ["diff", "--name-status", cursor.lastSyncedHead, "--", ".", ...excludes]);
    const untrackedRes = useSnapshotDiff
      ? null
      : await execGit(codeRoot, ["ls-files", "--others", "--exclude-standard"]);
    const items: string[] = [];
    const seen = new Set<string>();
    if (diffRes.code === 0) {
      for (const rawLine of diffRes.stdout.toString("utf8").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const parts = line.split("\t");
        const status = parts[0]?.trim() || "M";
        const filePath = parts.length >= 3 ? `${parts[1]} -> ${parts[2]}` : (parts[1] ?? "");
        if (!filePath || seen.has(filePath)) continue;
        seen.add(filePath);
        items.push(`${status} ${filePath}`);
        if (items.length >= MAX_MODIFIED_FILES_LISTED) break;
      }
    }
    if (untrackedRes && untrackedRes.code === 0 && items.length < MAX_MODIFIED_FILES_LISTED) {
      for (const rawLine of untrackedRes.stdout.toString("utf8").split(/\r?\n/)) {
        const filePath = rawLine.trim();
        if (!filePath || seen.has(filePath)) continue;
        seen.add(filePath);
        items.push(`? ${filePath}`);
        if (items.length >= MAX_MODIFIED_FILES_LISTED) break;
      }
    }
    return { changed: true, files: items.length > 0 ? items : fallbackFiles };
  } catch {
    return { changed: true, files: fallbackFiles };
  }
}

export function buildPromotionBrief(input: {
  projectRoot: string;
  task: TaskState;
}): string {
  const { task } = input;
  const nonCompact = task.messages.filter((m) => !m.delegation && !m.consultation && m.slashCommand !== "compact");
  const { filtered } = foldNoisyInfraFailuresForDigest(nonCompact, task.runs);
  const sections: string[] = [];
  if (task.compactedSummary?.trim()) {
    sections.push(`#### Prior Summary\n${clipHeadTailUtf8(task.compactedSummary.trim(), 2400, 600).text}`);
  }
  const orig = filtered.find(isOriginalUserRequest);
  if (orig) {
    sections.push(`#### Original Discussion Topic\n${clipHeadTailUtf8(orig.text.trim(), 1200, 400).text}`);
  }
  const recent = (orig ? filtered.filter((m) => m.id !== orig.id) : filtered).slice(-8);
  if (recent.length > 0) {
    const digested = digestMessagesFairlyWithMetrics(recent, 4800, { recencyPriority: true });
    if (digested.text.trim()) {
      sections.push(`#### Key Discussion Highlights\n${digested.text}`);
    }
  }
  const combined = sections.join("\n\n").trim();
  return clipHeadTailUtf8(combined || "（前期讨论已归档至 handoff.md）", 5200, 800).text;
}

export const TASK_HANDOFF_BRIEF_MAX_BYTES = 5_800;

/**
 * Deterministic, zero-LLM 1-page task handoff brief (~4-6KB cap) used to seed a
 * forked 0%-context task with 4 crisp sections:
 * 1. Goal & Next Step
 * 2. Current State & Modified Files
 * 3. Key Decisions & Recent Turns
 * 4. Source Provenance & Pointers
 */
export function buildTaskHandoffBrief(input: {
  projectRoot: string;
  task: TaskState;
  goal?: string;
  workspace?: WorkspaceSignalSummary & { dirty?: boolean };
}): string {
  const { projectRoot, task } = input;
  const nonCompact = task.messages.filter((m) => !m.delegation && !m.consultation && m.slashCommand !== "compact");
  const { filtered, foldedCount } = foldNoisyInfraFailuresForDigest(nonCompact, task.runs);
  const original = filtered.find(isOriginalUserRequest);

  // 1. Goal & Next Step
  const goalLines: string[] = [];
  const trimmedGoal = input.goal?.trim();
  if (trimmedGoal) {
    goalLines.push(`- **Next Step / Handoff Goal**: ${clipHeadTailUtf8(sanitizeOutput(trimmedGoal, Number.MAX_SAFE_INTEGER).text, 700, 150).text}`);
  }
  if (original) {
    goalLines.push(`- **Original Task Request**: ${clipHeadTailUtf8(sanitizeOutput(original.text.trim(), Number.MAX_SAFE_INTEGER).text, 650, 150).text}`);
  }
  const clarifications = filtered
    .filter(
      (m) =>
        isOriginalUserRequest(m) &&
        m.id !== original?.id &&
        !isGeneratedReviewFixPrompt(m.text) &&
        !isGeneratedCheckFixPrompt(m.text),
    )
    .slice(-2);
  if (clarifications.length > 0) {
    for (const c of clarifications) {
      goalLines.push(`- **Recent Clarification**: ${clipHeadTailUtf8(sanitizeOutput(c.text.trim(), Number.MAX_SAFE_INTEGER).text, 320, 80).text}`);
    }
  }
  if (goalLines.length === 0) {
    goalLines.push(`- Continue work handed off from \`${task.title}\` (\`${task.id}\`).`);
  }

  // 2. Current State & Modified Files
  const stateLines: string[] = [];
  const branch = input.workspace?.branch ?? task.worktree.branch;
  const baseBranch = input.workspace?.baseBranch ?? task.worktree.baseBranch;
  const diffStats = input.workspace?.diffStats;
  const statStr =
    diffStats && (diffStats.filesChanged > 0 || diffStats.additions > 0 || diffStats.deletions > 0)
      ? `${diffStats.filesChanged} file(s), +${diffStats.additions} -${diffStats.deletions}`
      : "no diff against base";
  if (branch) {
    stateLines.push(
      `- **Source Branch**: \`${branch}\`${baseBranch ? ` -> \`${baseBranch}\`` : ""} (${statStr}${input.workspace?.dirty ? ", uncommitted edits present" : ""})`,
    );
  } else {
    stateLines.push(`- **Workspace**: ${task.worktree.enabled ? "worktree" : "non-worktree / general"} (${statStr})`);
  }

  const workingSet = resolveWorkingSetFileOps(projectRoot, task.id, task.compactedFiles);
  const modifiedSet = new Set<string>();
  for (const f of input.workspace?.changedFiles ?? []) {
    const norm = normalizeTrackedPath(f);
    if (norm) modifiedSet.add(norm);
  }
  for (const f of workingSet.modified) modifiedSet.add(f);
  const modifiedFiles = Array.from(modifiedSet);
  if (modifiedFiles.length > 0) {
    const shown = modifiedFiles.slice(0, MAX_MODIFIED_FILES_LISTED);
    const suffix = modifiedFiles.length > shown.length ? ` (+${modifiedFiles.length - shown.length} more)` : "";
    stateLines.push(`- **Modified Files**: ${shown.map((f) => `\`${f}\``).join(", ")}${suffix}`);
  }
  const exploredFiles = workingSet.read.filter((f) => !modifiedSet.has(f)).slice(0, 12);
  if (exploredFiles.length > 0) {
    stateLines.push(`- **Explored Files**: ${exploredFiles.map((f) => `\`${f}\``).join(", ")}`);
  }

  if (task.latestChecks && task.latestChecks.results.length > 0) {
    const failed = task.latestChecks.results.filter((r) => !r.passed && !r.skipped);
    if (failed.length > 0) {
      stateLines.push(`- **Checks**: FAILED (${failed.slice(0, 4).map((r) => r.name).join(", ")})`);
    } else if (task.latestChecks.allPassed) {
      stateLines.push(`- **Checks**: passed (${task.latestChecks.results.length} command(s))`);
    }
  }
  if (task.latestReview) {
    const openFindings = (task.latestReview.findings ?? []).filter((f) => f.disposition !== "waived");
    const findingSummary =
      openFindings.length > 0
        ? ` — ${openFindings.slice(0, 4).map((f) => `[${f.severity}] ${f.title}`).join("; ")}`
        : ` — ${task.latestReview.summary.slice(0, 160)}`;
    stateLines.push(`- **Latest Review**: ${task.latestReview.verdict}${findingSummary}`);
  }

  // 3. Key Decisions & Recent Turns
  const decisionParts: string[] = [];
  if (task.compactedSummary?.trim()) {
    decisionParts.push(
      `### Prior Summary\n${clipHeadTailUtf8(sanitizeOutput(task.compactedSummary.trim(), Number.MAX_SAFE_INTEGER).text, 850, 200).text}`,
    );
  }
  const postCompaction = sliceMessagesAfterCompaction(filtered, task.compactedUpToMessageId);
  const recentCandidates = (original ? postCompaction.filter((m) => m.id !== original.id) : postCompaction).slice(-6);
  if (recentCandidates.length > 0) {
    const digested = digestMessagesFairlyWithMetrics(recentCandidates, 1_800, { recencyPriority: true });
    if (digested.text.trim()) {
      decisionParts.push(digested.text.trim());
    }
  }
  if (foldedCount > 0) {
    decisionParts.push(`_${foldedCount} transient infra/rate-limit failure turn(s) omitted._`);
  }
  if (decisionParts.length === 0) {
    decisionParts.push("_No prior conversation turns recorded yet._");
  }

  // 4. Source Provenance & Pointers
  const sourcePlanPath = taskPlanPath(projectRoot, task.id);
  const sourcePlan = readTaskPlanMarkdown(projectRoot, task.id);
  const sourceHandoffPath = taskHandoffPath(projectRoot, task.id);
  const provenanceLines: string[] = [
    `- **Source Task**: \`${task.title}\` (\`${task.id}\`)`,
    ...(branch ? [`- **Source Branch**: \`${branch}\``] : []),
    `- **Source Handoff Archive**: \`${sourceHandoffPath}\``,
  ];
  if (sourcePlan?.trim()) {
    provenanceLines.push(`- **Source Plan**: \`${sourcePlanPath}\``);
    const outline = extractPlanOutline(sourcePlan, 320);
    if (outline) {
      provenanceLines.push(`  - Outline: ${outline.replace(/\n+/g, " / ")}`);
    }
  }

  const rawMarkdown = [
    `## 1. Goal & Next Step\n${goalLines.join("\n")}`,
    `## 2. Current State & Modified Files\n${stateLines.join("\n")}`,
    `## 3. Key Decisions & Recent Turns\n${decisionParts.join("\n\n")}`,
    `## 4. Source Provenance & Pointers\n${provenanceLines.join("\n")}`,
  ].join("\n\n");

  const sanitized = sanitizeOutput(rawMarkdown, Number.MAX_SAFE_INTEGER).text;
  if (Buffer.byteLength(sanitized, "utf8") <= TASK_HANDOFF_BRIEF_MAX_BYTES) {
    return sanitized;
  }
  return clipHeadTailUtf8(sanitized, TASK_HANDOFF_BRIEF_MAX_BYTES - 900, 820).text;
}

export interface CompactBuildResult {
  summary: string;
  compactedUpToMessageId: string | null;
  compactedFiles: TaskCompactedFileSet;
}

/**
 * Deterministic, zero-LLM `/compact [focus]` generator:
 * - Preserves original request anchor & user focus
 * - Carries forward modified/read file lists across compactions
 * - Uses max-min-fair allocation over post-previous-compaction messages
 */
export function buildDeterministicCompaction(input: {
  projectRoot: string;
  task: TaskState;
  focus?: string;
  changedFiles?: readonly string[];
}): CompactBuildResult {
  const { projectRoot, task } = input;
  const extracted = resolveWorkingSetFileOps(projectRoot, task.id, task.compactedFiles);
  const modifiedSet = new Set(extracted.modified);
  for (const f of input.changedFiles ?? []) {
    const n = normalizeTrackedPath(f);
    if (n) modifiedSet.add(n);
  }
  const compactedFiles: TaskCompactedFileSet = {
    modified: Array.from(modifiedSet).slice(-MAX_COMPACTED_MODIFIED_FILES),
    read: extracted.read.filter((p) => !modifiedSet.has(p)).slice(-MAX_COMPACTED_READ_FILES),
  };

  // Messages eligible to be folded (exclude the trailing /compact command message itself if already appended).
  const nonCompactMessages = task.messages.filter((m) => !m.delegation && !m.consultation && m.slashCommand !== "compact");
  const latestMsg = nonCompactMessages.at(-1) ?? task.messages.at(-1) ?? null;
  const newSincePrev = sliceMessagesAfterCompaction(nonCompactMessages, task.compactedUpToMessageId);

  const sections: string[] = [];
  if (input.focus?.trim()) {
    sections.push(`### Focus\n${input.focus.trim().slice(0, 600)}`);
  }

  const requirements = recentRequirements(nonCompactMessages, undefined, 2, 750);
  if (requirements) sections.push(requirements);
  const original = nonCompactMessages.find(isOriginalUserRequest);
  if (original) {
    sections.push(`### Goal Anchor\n${clipHeadTailUtf8(original.text.trim(), 900, 400).text}`);
  }

  if (compactedFiles.modified.length > 0) {
    sections.push(
      `### Modified Files (${compactedFiles.modified.length})\n${compactedFiles.modified
        .slice(0, 40)
        .map((f) => `- \`${f}\``)
        .join("\n")}`,
    );
  }
  if (compactedFiles.read.length > 0) {
    sections.push(
      `### Key Read Files (${compactedFiles.read.length})\n${compactedFiles.read
        .slice(0, 20)
        .map((f) => `- \`${f}\``)
        .join("\n")}`,
    );
  }

  if (task.latestChecks) {
    const checkSummary = task.latestChecks.results
      .map((r) => `- ${r.name}: ${r.skipped ? "skipped" : r.passed ? "passed" : `failed (exit ${r.exitCode ?? "?"})`}`)
      .join("\n");
    if (checkSummary) sections.push(`### Latest Checks\n${checkSummary}`);
  }

  if (task.latestReview) {
    const revLines = [`- Verdict: ${task.latestReview.verdict} — ${task.latestReview.summary}`];
    for (const f of (task.latestReview.findings ?? []).filter((item) => item.disposition !== "waived").slice(0, 8)) {
      revLines.push(`  - [${f.severity}] ${f.title}`);
    }
    sections.push(`### Latest Review\n${revLines.join("\n")}`);
  }

  const fixedLen = sections.join("\n\n").length;
  const prevSummaryBudget = task.compactedSummary ? Math.min(1_200, Math.max(400, COMPACT_SUMMARY_BUDGET_CHARS - fixedLen)) : 0;
  if (task.compactedSummary && prevSummaryBudget > 200) {
    sections.push(`### Earlier Compacted Notes\n${clipHeadTailUtf8(task.compactedSummary, Math.floor(prevSummaryBudget * 0.7), Math.floor(prevSummaryBudget * 0.3)).text}`);
  }

  const digestBudget = Math.max(600, COMPACT_SUMMARY_BUDGET_CHARS - sections.join("\n\n").length);
  const messagesToDigest = original ? newSincePrev.filter((m) => m.id !== original.id) : newSincePrev;
  if (messagesToDigest.length > 0) {
    sections.push(`### Digested Turns (${messagesToDigest.length})\n${digestMessagesFairly(messagesToDigest, digestBudget)}`);
  }

  sections.push(`_Compacted ${task.messages.length} messages at ${new Date().toISOString()}._`);
  const summary = clipHeadTailUtf8(sanitizeOutput(sections.join("\n\n"), Number.MAX_SAFE_INTEGER).text, COMPACT_SUMMARY_BUDGET_CHARS, 800).text;
  return {
    summary,
    compactedUpToMessageId: latestMsg?.id ?? task.compactedUpToMessageId ?? null,
    compactedFiles,
  };
}

export interface UpstreamBaseDriftReport {
  baseBranch: string;
  behindCommits: number;
  changedFiles: string[];
  /** Current base branch tip commit hash for fifth-watermark deduplication on native_resume. */
  currentBaseBranchHead?: string | null;
}

export interface WorkspaceSignalSummary {
  branch?: string | null;
  baseBranch?: string | null;
  diffStats?: TaskDiffStats;
  changedFiles?: readonly string[];
  codeTreeHash?: string | null;
  behindCommits?: number;
  currentBaseBranchHead?: string | null;
  upstreamChangedFiles?: readonly string[];
}

export function formatWorkspaceStatusSection(
  projectRoot: string,
  task: TaskState,
  workspace?: WorkspaceSignalSummary,
): string {
  const lines: string[] = [];
  const branch = workspace?.branch ?? task.worktree.branch;
  const baseBranch = workspace?.baseBranch ?? task.worktree.baseBranch;
  const changedFiles = workspace?.changedFiles ?? [];
  const diffStats = workspace?.diffStats;

  const branchMode = task.worktree.branchMode ?? (task.worktree.enabled ? "spawn" : "main_dir");
  const statPart =
    diffStats && (diffStats.filesChanged > 0 || diffStats.additions > 0 || diffStats.deletions > 0)
      ? ` (${diffStats.filesChanged} files, +${diffStats.additions} -${diffStats.deletions})`
      : "";
  if (branchMode === "attach" && branch) {
    lines.push(
      `- Branch: \`${branch}\` (continuing existing branch in isolated worktree${baseBranch ? `; upstream target: \`${baseBranch}\`` : ""})${statPart} — preserve existing commit history prior to session start`,
    );
  } else if (branchMode === "main_dir") {
    lines.push(
      `- Workspace: main project directory${branch ? ` on branch \`${branch}\`` : ""} (shared working tree)${statPart}`,
    );
  } else if (branch) {
    lines.push(`- Branch: \`${branch}\`${baseBranch ? ` -> \`${baseBranch}\`` : ""} (isolated worktree)${statPart}`);
  }

  if (workspace?.behindCommits && workspace.behindCommits > 0) {
    const upstreamFiles = (workspace.upstreamChangedFiles ?? []).slice(0, 12);
    const filePart =
      upstreamFiles.length > 0
        ? ` — changed files: ${upstreamFiles.map((f) => `\`${f}\``).join(", ")}${
            (workspace.upstreamChangedFiles?.length ?? 0) > upstreamFiles.length
              ? ` (+${(workspace.upstreamChangedFiles?.length ?? 0) - upstreamFiles.length} more)`
              : ""
          }`
        : "";
    lines.push(
      `- Upstream base \`${baseBranch || "main"}\` advanced by ${workspace.behindCommits} commit(s) (not yet synced into this worktree)${filePart}`,
    );
  }

  if (changedFiles.length > 0) {
    const listed = changedFiles.slice(0, MAX_MODIFIED_FILES_LISTED);
    const suffix = changedFiles.length > listed.length ? ` (+${changedFiles.length - listed.length} more)` : "";
    lines.push(`- Modified files: ${listed.map((f) => `\`${f}\``).join(", ")}${suffix}`);
  }

  if (task.worktree.enabled && task.worktree.setupStatus === "failed") {
    const errPreview = task.worktree.setupError?.replace(/\s+/g, " ").trim().slice(0, 200);
    lines.push(
      `- Worktree setupScript failed${errPreview ? `: ${errPreview}` : ""} (project dependencies may need manual installation)`,
    );
  }

  const checks = task.latestChecks;
  if (checks && checks.results.length > 0) {
    const checksTreeStale = Boolean(
      workspace?.codeTreeHash && checks.codeTreeHash !== workspace.codeTreeHash,
    );
    const checksBaseDrifted = Boolean(
      workspace?.currentBaseBranchHead &&
        checks.baseBranchHead &&
        workspace.currentBaseBranchHead !== checks.baseBranchHead,
    );
    const staleTag = checksTreeStale
      ? " (stale)"
      : checksBaseDrifted
        ? " (stale: base branch advanced)"
        : "";
    const failed = checks.results.filter((r) => !r.passed && !r.skipped);
    if (failed.length > 0) {
      const checksDir = taskChecksDir(projectRoot, task.id);
      const failDesc = failed
        .slice(0, 6)
        .map((r) => `\`${r.name}\` (log: \`${path.join(checksDir, path.basename(r.logPath))}\`)`)
        .join(", ");
      lines.push(`- Latest checks${staleTag}: FAILED — ${failDesc}`);
    } else if (checks.allPassed && checks.partial) {
      const verifiedCount = checks.results.filter((r) => r.passed && !r.skipped).length;
      const totalApplicable = checks.applicableCount ?? verifiedCount;
      lines.push(`- Latest checks${staleTag}: partially verified (${verifiedCount}/${totalApplicable} applicable commands)`);
    } else if (checks.allPassed) {
      lines.push(`- Latest checks${staleTag}: all passed (${checks.results.length} commands)`);
    }
  }

  const review = task.latestReview;
  if (review && (review.verdict === "block" || review.verdict === "concern")) {
    const stale = Boolean(
      (workspace?.codeTreeHash && review.reviewedCodeTreeHash && workspace.codeTreeHash !== review.reviewedCodeTreeHash) ||
        (workspace?.currentBaseBranchHead &&
          review.reviewedBaseBranchHead &&
          workspace.currentBaseBranchHead !== review.reviewedBaseBranchHead),
    );
    if (!stale) {
      const openFindings = (review.findings ?? []).filter((f) => f.disposition !== "waived");
      const titles = openFindings.slice(0, 6).map((f) => `[${f.severity}] ${f.title}`);
      lines.push(
        `- Latest review: **${review.verdict}**${titles.length > 0 ? ` — ${titles.join("; ")}` : ` — ${review.summary}`}`,
      );
    }
  }

  if (lines.length === 0) return "";
  return `### Workspace & Verification Status\n${lines.join("\n")}`;
}

function extractCompactionFocus(compactedSummary: string | null | undefined): string | null {
  if (!compactedSummary?.trim()) return null;
  const match = /(?:^|\n)### Focus\s*\n([\s\S]*?)(?=\n\n### |\n\n_Compacted |$)/.exec(compactedSummary);
  const focus = match?.[1]?.trim();
  return focus ? focus.slice(0, 600) : null;
}

/**
 * Deterministically builds the living `.mangosteen/tasks/<id>/handoff.md` archive
 * in 4 concise, human-readable sections (target <= 12KB, hard cap <= 16KB),
 * readable on demand by any newly launched agent session.
 * Note: `LIVING_HANDOFF_MAX_BYTES` (48KB) and `MAX_HANDOFF_BYTES` (128KB) remain unchanged
 * so legacy oversized `handoff.md` files on disk continue loading without validation errors.
 */
export function buildLivingHandoffMarkdown(input: {
  projectRoot: string;
  task: TaskState;
  workspace?: WorkspaceSignalSummary;
  recentCommitSubjects?: readonly string[];
  recentCommands?: readonly RecentCommandOutcome[];
}): string {
  const { projectRoot, task } = input;
  const planFile = taskPlanPath(projectRoot, task.id);
  const planContent = readTaskPlanMarkdown(projectRoot, task.id);
  const nonCompactMessages = task.messages.filter(
    (m) => !m.delegation && !m.consultation && m.slashCommand !== "compact",
  );
  const original = nonCompactMessages.find(isOriginalUserRequest);

  // 1. 目标与关键决策 (original request + latest user clarifications/constraints + plan.md outline/pointer)
  const goalParts: string[] = [];
  if (original) {
    goalParts.push(`### 原始需求\n${clipHeadTailUtf8(original.text.trim(), 1_600, 600).text}`);
  }
  const requirements = recentRequirements(nonCompactMessages, task.compactedUpToMessageId, 4, 900);
  if (requirements) {
    const reqBody = requirements.replace(/^### [^\n]+\n/, "").trim();
    if (reqBody) {
      goalParts.push(`### 近期澄清与约束\n${reqBody}`);
    }
  }
  if (planContent?.trim()) {
    goalParts.push(`### 技术方案指针\n- File: \`${planFile}\`\n${extractPlanOutline(planContent, 600)}`);
  }
  const section1 = `## 1. 目标与关键决策\n${goalParts.length > 0 ? goalParts.join("\n\n") : "_暂无任务目标记录。_"}`;

  // 2. 工作区状态 (branch, diff stats, modified files, recent commits, check/review summary)
  const workspaceParts: string[] = [];
  const wsSection = formatWorkspaceStatusSection(projectRoot, task, input.workspace);
  if (wsSection) {
    const wsBody = wsSection.replace(/^### [^\n]+\n/, "").trim();
    if (wsBody) workspaceParts.push(wsBody);
  }
  if (input.recentCommitSubjects && input.recentCommitSubjects.length > 0) {
    workspaceParts.push(
      `### 近期提交\n${input.recentCommitSubjects
        .slice(0, 8)
        .map((s) => `- ${s}`)
        .join("\n")}`,
    );
  }
  const section2 = `## 2. 工作区状态\n${workspaceParts.length > 0 ? workspaceParts.join("\n\n") : "_当前无工作区变更记录。_"}`;

  // 4. 待处理事项与下一步 (failing checks with log paths, open review findings, compaction focus)
  // Computed before Section 3 so the dynamic digest budget respects the 12KB target accurately.
  const openItems: string[] = [];
  const checks = task.latestChecks;
  if (checks && checks.results.length > 0) {
    const failed = checks.results.filter((r) => !r.passed && !r.skipped);
    if (failed.length > 0) {
      const checksTreeStale = Boolean(
        input.workspace?.codeTreeHash && checks.codeTreeHash !== input.workspace.codeTreeHash,
      );
      const checksBaseDrifted = Boolean(
        input.workspace?.currentBaseBranchHead &&
          checks.baseBranchHead &&
          input.workspace.currentBaseBranchHead !== checks.baseBranchHead,
      );
      const staleTag = checksTreeStale
        ? " (stale)"
        : checksBaseDrifted
          ? " (stale: base branch advanced)"
          : "";
      const checksDir = taskChecksDir(projectRoot, task.id);
      for (const r of failed.slice(0, 6)) {
        openItems.push(
          `- 失败检查${staleTag}：\`${r.name}\`（日志：\`${path.join(checksDir, path.basename(r.logPath))}\`）`,
        );
      }
    }
  }

  const review = task.latestReview;
  const reviewStale = Boolean(
    review &&
      ((input.workspace?.codeTreeHash &&
        review.reviewedCodeTreeHash &&
        input.workspace.codeTreeHash !== review.reviewedCodeTreeHash) ||
        (input.workspace?.currentBaseBranchHead &&
          review.reviewedBaseBranchHead &&
          input.workspace.currentBaseBranchHead !== review.reviewedBaseBranchHead)),
  );
  const activeReviewFindings = (review?.findings ?? []).filter((f) => f.disposition !== "waived");
  if (review && !reviewStale && activeReviewFindings.length > 0) {
    openItems.push(`- 审查待处理（${review.verdict}）：`);
    for (const f of activeReviewFindings.slice(0, 10)) {
      openItems.push(
        `  - **[${f.severity}] ${f.title}**${f.files?.length ? ` (${f.files.join(", ")})` : ""}${f.detail ? `: ${f.detail.slice(0, 240)}` : ""}`,
      );
    }
  }

  const compactionFocus = extractCompactionFocus(task.compactedSummary);
  if (compactionFocus) {
    openItems.push(`- 压缩聚焦重点：${compactionFocus}`);
  }
  if (task.attentionReason?.trim()) {
    openItems.push(`- 当前待关注：${task.attentionReason.trim().slice(0, 240)}`);
  }
  const section4 = `## 4. 待处理事项与下一步\n${openItems.length > 0 ? openItems.join("\n") : "_当前无阻塞或待处理事项。_"}`;

  // 3. 近期进展 (concise post-compaction digest, infra failures folded, notable command outcomes)
  const progressParts: string[] = [];
  if (task.compactedSummary?.trim()) {
    progressParts.push(
      `### 已压缩阶段摘要\n${clipHeadTailUtf8(task.compactedSummary.trim(), 1_400, 400).text}`,
    );
  }
  if (input.recentCommands && input.recentCommands.length > 0) {
    const cmdLines = input.recentCommands.slice(-6).map((c) => {
      const badge = c.failed ? `FAIL exit=${c.exitCode ?? "?"}` : "OK";
      const tail = c.failed && c.errorTail ? ` — ${c.errorTail}` : "";
      return `- [${badge}] \`${c.command}\`${tail}`;
    });
    progressParts.push(`### 近期命令结果\n${cmdLines.join("\n")}`);
  }

  const header = `# Task Handoff Archive: ${task.title} (\`${task.id}\`)`;
  const footer = `---\n_Updated: ${new Date().toISOString()} · Mode: ${task.mode} · Messages: ${task.messages.length}_`;
  const fixedBytes = Buffer.byteLength(
    [header, section1, section2, `## 3. 近期进展\n${progressParts.join("\n\n")}`, section4, footer].join("\n\n"),
    "utf8",
  );
  const digestBudget = Math.max(
    1_600,
    Math.min(LIVING_HANDOFF_DIGEST_BUDGET_CHARS, LIVING_HANDOFF_TARGET_BYTES - fixedBytes),
  );

  const postCompaction = sliceMessagesAfterCompaction(nonCompactMessages, task.compactedUpToMessageId);
  const rawDigestList = original ? postCompaction.filter((m) => m.id !== original.id) : postCompaction;
  const { filtered: digestList, foldedCount: foldedInfraCount } = foldNoisyInfraFailuresForDigest(
    rawDigestList,
    task.runs,
  );
  if (digestList.length > 0 || foldedInfraCount > 0) {
    const digest = digestMessagesFairlyWithMetrics(digestList, digestBudget, {
      recencyPriority: true,
    });
    const note =
      foldedInfraCount > 0
        ? `\n\n_Note: ${foldedInfraCount} transient infra/rate-limit failure turn(s) omitted._`
        : "";
    progressParts.push(`### 近期对话摘要\n${digest.text}${note}`);
  }
  const section3 = `## 3. 近期进展\n${progressParts.length > 0 ? progressParts.join("\n\n") : "_暂无近期进展记录。_"}`;

  const assembled = [header, section1, section2, section3, section4, footer].join("\n\n");
  const sanitized = sanitizeOutput(assembled, Number.MAX_SAFE_INTEGER).text;
  if (Buffer.byteLength(sanitized, "utf8") <= LIVING_HANDOFF_CAP_BYTES) {
    return sanitized;
  }
  const clipped = clipHeadTailUtf8(sanitized, LIVING_HANDOFF_CAP_BYTES - 1_200, 1_000, {
    alreadySanitized: true,
  }).text;
  return Buffer.byteLength(clipped, "utf8") <= LIVING_HANDOFF_CAP_BYTES
    ? clipped
    : sanitizeOutput(clipped, LIVING_HANDOFF_CAP_BYTES).text;
}

export interface BuiltPromptSectionEntry {
  key: string;
  label: string;
  priority: number;
  text: string;
  rawBytes: number;
  truncated: boolean;
}

/**
 * Builds the thin ~1.5KB-3KB Hot Brief entries with exact byte/truncation metadata
 * injected on `first_run` / `fresh_handoff` / `heal#2`.
 */
export function buildHotBriefEntries(input: {
  projectRoot: string;
  task: TaskState;
  handoffMode: "first_run" | "fresh_handoff";
  excludeMessageId?: string;
  workspace?: WorkspaceSignalSummary;
}): BuiltPromptSectionEntry[] {
  const { projectRoot, task } = input;
  const entries: BuiltPromptSectionEntry[] = [];
  const planFile = taskPlanPath(projectRoot, task.id);
  const planContent = readTaskPlanMarkdown(projectRoot, task.id);
  const handoffFile = taskHandoffPath(projectRoot, task.id);

  const priorMessages = input.excludeMessageId
    ? task.messages.filter((m) => m.id !== input.excludeMessageId)
    : task.messages;
  const nonCompactPrior = priorMessages.filter((m) => m.slashCommand !== "compact");

  // KV-Cache friendly monotonic prefix ordering:
  // [Static] 1. original_request -> [Quasi-static] 2. plan -> 3. compacted_and_working_set
  // -> [Volatile] 4. workspace_status -> 5. prior_context (recent turns)

  // 1. Original task request anchor (only if prior messages exist; on first_run the userMessage IS the request).
  const originalRequest = nonCompactPrior.find(isOriginalUserRequest);
  if (originalRequest) {
    const trimmed = originalRequest.text.trim();
    const truncated = trimmed.length > 1_500;
    const text = truncated
      ? `### Original Task Request\n${trimmed.slice(0, 1_200)}…\n> Full original request archived in \`${handoffFile}\`.`
      : `### Original Task Request\n${trimmed}`;
    entries.push({
      key: "original_request",
      label: "原始需求锚点",
      priority: 1,
      text,
      rawBytes: Buffer.byteLength(`### Original Task Request\n${trimmed}`, "utf8"),
      truncated,
    });
  }

  // 2. Plan.md smart split (<=120 lines && <=4,000 chars inline, else H1-H3 outline + pointer).
  const planSection = formatPlanBriefSection(planFile, planContent);
  if (planSection && planContent) {
    const inlined = shouldInlinePlan(planContent);
    entries.push({
      key: "plan",
      label: inlined ? "技术方案 (plan.md 全文)" : "技术方案 (plan.md 大纲)",
      priority: 2,
      text: planSection,
      rawBytes: Buffer.byteLength(planContent.trim(), "utf8"),
      truncated: !inlined,
    });
  }

  // 3. Quasi-static compacted summary + deterministic explored/modified working-set map (fresh_handoff only).
  if (input.handoffMode === "fresh_handoff") {
    const quasiParts: string[] = [];
    let rawQuasiBytes = 0;
    let quasiTruncated = false;

    if (task.compactedSummary?.trim()) {
      const rawCompact = task.compactedSummary.trim();
      rawQuasiBytes += Buffer.byteLength(rawCompact, "utf8");
      const clipped = clipHeadTailUtf8(rawCompact, 4800, 1200);
      if (clipped.truncated) quasiTruncated = true;
      quasiParts.push(`#### Compacted Context\n${clipped.text}`);
    }

    const workingSetOps = resolveWorkingSetFileOps(projectRoot, task.id, task.compactedFiles);
    const workingSetText = formatWorkingSetSection(workingSetOps);
    if (workingSetText) {
      rawQuasiBytes += Buffer.byteLength(workingSetText, "utf8");
      quasiParts.push(workingSetText);
    }

    if (quasiParts.length > 0) {
      const text = quasiParts.join("\n\n");
      entries.push({
        key: "compacted_and_working_set",
        label: "压缩摘要与工作集文件地图",
        priority: 3,
        text,
        rawBytes: Math.max(rawQuasiBytes, Buffer.byteLength(text, "utf8")),
        truncated: quasiTruncated,
      });
    }
  }

  // 4. Volatile Worktree & Verification Status (modified files + failing check logs + open review verdicts).
  const wsSection = formatWorkspaceStatusSection(projectRoot, task, input.workspace);
  if (wsSection) {
    const changedLen = input.workspace?.changedFiles?.length ?? 0;
    entries.push({
      key: "workspace_status",
      label: "工作区与验证信号",
      priority: 4,
      text: wsSection,
      rawBytes: Buffer.byteLength(wsSection, "utf8"),
      truncated: changedLen > MAX_MODIFIED_FILES_LISTED,
    });
  }

  // 5. Volatile prior context pointer + recent post-compaction turns with noisy infra failures folded (fresh_handoff only).
  if (input.handoffMode === "fresh_handoff") {
    const postCompaction = sliceMessagesAfterCompaction(nonCompactPrior, task.compactedUpToMessageId);
    const rawRecentCandidates = originalRequest
      ? postCompaction.filter((m) => m.id !== originalRequest.id)
      : postCompaction;
    const { filtered: cleanCandidates, foldedCount: foldedInfraCount } = foldNoisyInfraFailuresForDigest(
      rawRecentCandidates,
      task.runs,
    );
    const recentSlice = cleanCandidates.slice(-HOT_BRIEF_RECENT_MESSAGES);
    const hasOlderHistory =
      Boolean(task.compactedSummary) || cleanCandidates.length > recentSlice.length || fs.existsSync(handoffFile);

    const priorLines: string[] = [];
    let rawPriorBytes = 0;
    let truncated = cleanCandidates.length > recentSlice.length;

    if (hasOlderHistory) {
      priorLines.push(
        `Detailed prior history, earlier decisions, and check/review context are archived at \`${handoffFile}\` (read it if you need deeper background).`,
      );
    }
    if (recentSlice.length > 0) {
      const rawRecent = recentSlice.map((m) => m.text).join("\n");
      rawPriorBytes += Buffer.byteLength(rawRecent, "utf8");
      const digested = digestMessagesFairlyWithMetrics(recentSlice, HOT_BRIEF_RECENT_BUDGET_CHARS, {
        recencyPriority: true,
      });
      if (digested.truncated) truncated = true;
      priorLines.push(`#### Recent Turns\n${digested.text}`);
    }
    if (foldedInfraCount > 0) {
      priorLines.push(`> Note: ${foldedInfraCount} transient infra/rate-limit failure(s) omitted from recent turns.`);
    }
    if (priorLines.length > 0) {
      const text = `### Prior Context\n${priorLines.join("\n\n")}`;
      entries.push({
        key: "prior_context",
        label: "交接摘要与近期对话",
        priority: 5,
        text,
        rawBytes: Math.max(rawPriorBytes, Buffer.byteLength(text, "utf8")),
        truncated,
      });
    }
  }

  return entries;
}

/**
 * Builds the thin ~1.5KB-3KB Hot Brief sections injected on `first_run` / `fresh_handoff` / `heal#2`.
 */
export function buildHotBriefSections(input: {
  projectRoot: string;
  task: TaskState;
  handoffMode: "first_run" | "fresh_handoff";
  excludeMessageId?: string;
  workspace?: WorkspaceSignalSummary;
}): string[] {
  return buildHotBriefEntries(input).map((entry) => entry.text);
}
