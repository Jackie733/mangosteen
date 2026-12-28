import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { taskAttachmentsDir, attachmentFileName } from "../core/attachments.ts";
import { MangosteenError } from "../core/errors.ts";
import {
  findNextToolNameAfter,
  isBriefPreToolCommentary,
  isFallbackCommentaryReply,
  isUserInteractionTool,
  matchRenderedProsePrefix,
} from "../core/reply_segments.ts";
import { stripReviewVerdictPrefix } from "../core/review_report.ts";
import { discoverProjectSkills, loadSkillPromptContent } from "../core/skills.ts";
import { readTaskPlanMarkdown, taskPlanPath } from "../core/task_store.ts";
import {
  type AttachmentMeta,
  type ChangedFile,
  type ConsultationRecommendation,
  type HandoffSectionMetric,
  type OutputLanguage,
  type ProjectChecksConfig,
  type ProviderSessionCursor,
  type ReviewFinding,
  type ReviewReport,
  type ReviewVerdict,
  type ReviewVerifiedCheck,
  type RunHandoffMode,
  type RunTraceEvent,
  type TaskConsultationReport,
  type TaskFileMention,
  type TaskMessage,
  type TaskMessageBlock,
  type TaskMessageStepSummary,
  type TaskState,
  type TaskDiffStats,
  type WorkspaceKind,
} from "../core/types.ts";
import {
  clipHeadTailUtf8,
  isSafeText,
  MAX_MESSAGE_BLOCKS,
  sanitizeOutput,
  validateMessageBlocks,
} from "../core/validate.ts";
import { estimateTokens } from "./pricing.ts";
import {
  buildHotBriefEntries,
  recentRequirements,
  isOriginalUserRequest,
  computePlanHash,
  digestMessagesFairlyWithMetrics,
  maxMinFairAllocations,
  shouldInlinePlan,
  sliceMessagesAfterCompaction,
  type BuiltPromptSectionEntry,
  type ExternalCodeChangeReport,
  type UpstreamBaseDriftReport,
  type WorkspaceSignalSummary,
} from "./context_brief.ts";

export interface BuiltPromptWithMetrics {
  prompt: string;
  /** Prompt sections preceding `user_message`, used when passing native slash commands cleanly to protocol drivers. */
  contextPrefix: string;
  /** Task-invariant role prefix suitable for native developer/system instruction channels (Codex `developerInstructions` / ACP `systemPrompt.append`). */
  rolePrefix?: string;
  /** Prompt body with `role_prefix` omitted when delivered via native system/developer instructions. */
  promptWithoutRolePrefix?: string;
  sections: HandoffSectionMetric[];
  truncatedSections: string[];
}

/** The existing handoff ceiling also applies to small model windows. Reserve response
 * space before packing input, using a conservative three UTF-8 bytes per estimated token. */
export function promptBudgetBytes(windowTokens?: number, request = ""): number {
  const envelope = 64 * 1024 + Buffer.byteLength(request);
  if (!windowTokens || windowTokens < 0) return envelope;
  const output = Math.min(4096, Math.ceil(windowTokens / 4));
  return Math.min(envelope, Math.floor((windowTokens - output) * 3));
}

const REQUIRED = new Set([
  "role_prefix", "review_role", "oracle_role", "delivery_role", "mode_switch", "mode_directive", "task_workspace",
  "user_message", "user_focus", "output_format", "delegated_results",
]);
const RETENTION_RANK: Readonly<Record<string, number>> = {
  mentions: 95,
  attachments: 95,
  recent_requests: 90,
  previous_findings: 80,
  waived_findings: 80,
  workspace_status: 80,
  external_code_changes: 80,
  upstream_base_drift: 80,
  language_reminder: 80,
  mcp_servers: 80,
  active_skill: 75,
  incremental_diff: 70,
  worktree_diff: 65,
  changed_files: 60,
  original_request: 55,
  checks_snapshot: 50,
  review_snapshot: 50,
  compacted_and_working_set: 45,
  conversation_delta: 30,
  prior_context: 25,
  plan_delta: 20,
  plan: 15,
  available_skills: 12,
  task_title: 5,
  commit_style_samples: 4,
  background_conversation: 3,
};
function retention(key: string): number {
  if (REQUIRED.has(key)) return 100;
  return RETENTION_RANK[key] ?? 40;
}

// Allocate by importance, preserving prefix cache order and the current message at the tail.
function fitContext(entries: BuiltPromptSectionEntry[], budget: number): void {
  const available = budget - Math.max(0, entries.length - 1) * 2;
  const omission = "\n[部分背景已截断。按需查阅本任务的 handoff.md、plan.md 或工作区。]";
  const omissionBytes = Buffer.byteLength(omission, "utf8");
  const ordered = [...entries].sort((a, b) => retention(b.key) - retention(a.key));
  for (const entry of ordered) {
    if (entry.key !== "user_message") entry.text = sanitizeOutput(entry.text, Number.MAX_SAFE_INTEGER).text;
    if (entry.key === "plan" || entry.key === "plan_delta") {
      entry.text = "Draft only. Newer user instructions supersede this plan.\n" + entry.text;
    }
  }
  const totalBytes = ordered.reduce((n, entry) => n + Buffer.byteLength(entry.text, "utf8"), 0);
  const overflow = totalBytes > available;
  let requiredBytes = 0;
  for (const entry of ordered) {
    if (REQUIRED.has(entry.key)) {
      requiredBytes += Buffer.byteLength(entry.text, "utf8");
    }
  }
  if (requiredBytes > available) {
    throw new MangosteenError("invalid_input", "本轮请求与必要指令超过上下文预算，请缩短请求或将长文改为附件");
  }
  let remaining = available - requiredBytes;
  // Reserve omission notice bytes strictly from non-required budget so REQUIRED entries that fit
  // in `budget` are never falsely rejected when droppable background causes overflow.
  const canAppendOmission = overflow && remaining >= omissionBytes;
  if (canAppendOmission) {
    remaining -= omissionBytes;
  }
  for (const entry of ordered) {
    if (REQUIRED.has(entry.key)) continue;
    const entryBytes = Buffer.byteLength(entry.text, "utf8");
    if (entryBytes > remaining) {
      const allowed = Math.max(0, remaining);
      if (allowed === 0) {
        entry.text = "";
      } else if (entry.key === "recent_requests" && allowed >= 256) {
        const clipped = clipHeadTailUtf8(entry.text, 100, allowed - 240, { alreadySanitized: true });
        entry.text = Buffer.byteLength(clipped.text, "utf8") > allowed
          ? sanitizeOutput(clipped.text, allowed).text
          : clipped.text;
      } else {
        entry.text = sanitizeOutput(entry.text, allowed).text;
      }
      entry.truncated = true;
    }
    remaining = Math.max(0, remaining - Buffer.byteLength(entry.text, "utf8"));
  }
  if (canAppendOmission) {
    const truncated = entries.find(e => e.truncated && e.text && !REQUIRED.has(e.key)) ??
      entries.find(e => e.truncated && !REQUIRED.has(e.key));
    if (truncated) truncated.text += omission;
  }
}

function finalizePromptSections(entries: BuiltPromptSectionEntry[], budget = 64 * 1024): BuiltPromptWithMetrics {
  fitContext(entries, budget);
  const sections: HandoffSectionMetric[] = [];
  const truncatedSections: string[] = [];
  const contextParts: string[] = [];
  let rolePrefix: string | undefined;
  const nonRoleEntries: BuiltPromptSectionEntry[] = [];
  for (const entry of entries) {
    const finalBytes = Buffer.byteLength(entry.text, "utf8");
    sections.push({
      key: entry.key,
      label: entry.label,
      priority: entry.priority,
      rawBytes: Math.max(entry.rawBytes, finalBytes),
      finalBytes,
      estTokens: estimateTokens(entry.text),
      truncated: entry.truncated,
    });
    if (entry.truncated) truncatedSections.push(entry.key);
    if (entry.key !== "user_message" && entry.text) {
      contextParts.push(entry.text);
    }
    if (entry.key === "role_prefix" && entry.text) {
      rolePrefix = entry.text;
    } else {
      nonRoleEntries.push(entry);
    }
  }
  return {
    prompt: entries.map((e) => e.text).join("\n\n"),
    contextPrefix: contextParts.join("\n\n"),
    ...(rolePrefix
      ? {
          rolePrefix,
          promptWithoutRolePrefix: nonRoleEntries.map((e) => e.text).join("\n\n"),
        }
      : {}),
    sections,
    truncatedSections,
  };
}

function makeSectionEntry(
  key: string,
  label: string,
  priority: number,
  text: string,
  opts: { rawBytes?: number; truncated?: boolean } = {},
): BuiltPromptSectionEntry {
  const finalBytes = Buffer.byteLength(text, "utf8");
  return {
    key,
    label,
    priority,
    text,
    rawBytes: opts.rawBytes ?? finalBytes,
    truncated: opts.truncated ?? false,
  };
}

function languageDirective(lang?: OutputLanguage): string {
  if (lang === "en") return "Respond in English.";
  if (lang === "zh-CN") return "请使用简体中文回复（代码与标识符保持原样）。";
  return "Respond in the same language as the user's message.";
}

function formatMentions(mentions?: TaskFileMention[]): string {
  if (!mentions || mentions.length === 0) return "";
  const lines = mentions.map((m) =>
    m.startLine
      ? `- \`${m.path}:${m.startLine}${m.endLine && m.endLine !== m.startLine ? `-${m.endLine}` : ""}\``
      : `- \`${m.path}\``,
  );
  return `### Referenced Files\n${lines.join("\n")}`;
}

function formatAttachments(projectRoot: string, taskId: string, attachments?: AttachmentMeta[]): string {
  if (!attachments || attachments.length === 0) return "";
  const dir = taskAttachmentsDir(projectRoot, taskId);
  const lines = attachments.map((a) => `- \`${path.join(dir, attachmentFileName(a))}\` (${a.name}, ${a.mimeType})`);
  return `### Attached Files\n${lines.join("\n")}`;
}

/**
 * Formats mid-turn steer text so file mentions, attachments, and optional skill instructions
 * are preserved instead of silently dropped when sent to an active session.
 */
export function buildSteerPromptText(input: {
  projectRoot: string;
  codeRoot?: string;
  taskId: string;
  text: string;
  mentions?: TaskFileMention[];
  attachments?: AttachmentMeta[];
  skillName?: string;
}): string {
  const parts: string[] = [input.text.trim()];
  if (input.skillName) {
    const skillBody = loadSkillPromptContent(input.projectRoot, input.skillName, input.codeRoot);
    if (skillBody?.content.trim()) {
      const clipped = clipHeadTailUtf8(skillBody.content.trim(), 48_000, 16_000);
      const skillDir = path.dirname(skillBody.skill.path);
      parts.push(
        `### Skill: /${input.skillName}\n_Skill file: \`${skillBody.skill.path}\` (directory: \`${skillDir}\`)_\n\n${clipped.text}`,
      );
    }
  }
  const mentionsSection = formatMentions(input.mentions);
  if (mentionsSection) parts.push(mentionsSection);
  const attachmentsSection = formatAttachments(input.projectRoot, input.taskId, input.attachments);
  if (attachmentsSection) parts.push(attachmentsSection);
  return parts.filter(Boolean).join("\n\n");
}

function formatRecentHistoryWithMetrics(
  messages: TaskMessage[],
  afterMessageId?: string,
  maxChars = 12_000,
  opts: { maxMessages?: number; recencyPriority?: boolean } = {},
): { text: string; truncated: boolean; rawBytes: number } {
  const eligible = messages.filter((m) => !m.consultation && !m.delegation);
  let slice: TaskMessage[];
  let rotatedFallback = false;
  if (afterMessageId) {
    const idx = eligible.findIndex((m) => m.id === afterMessageId);
    // Safe fallback if afterMessageId rotated out of MAX_TASK_MESSAGES: only take the last 6 messages.
    if (idx !== -1) {
      slice = eligible.slice(idx + 1);
    } else {
      slice = eligible.slice(-6);
      rotatedFallback = true;
    }
  } else {
    slice = eligible.slice(-(opts.maxMessages ?? 14));
  }
  if (slice.length === 0) return { text: "", truncated: false, rawBytes: 0 };
  const budget = rotatedFallback ? Math.min(maxChars, 4_000) : maxChars;
  const rawBytes = Buffer.byteLength(slice.map((m) => m.text).join("\n"), "utf8");
  const digested = digestMessagesFairlyWithMetrics(slice, budget, {
    recencyPriority: opts.recencyPriority ?? true,
  });
  return {
    text: digested.text,
    truncated: digested.truncated || rotatedFallback,
    rawBytes,
  };
}

function formatOriginalRequest(request: TaskMessage): string {
  return `### Original Task Request\n${clipHeadTailUtf8(request.text, 6000, 4000).text}`;
}

/**
 * Builds the task- and mode-invariant static role prefix (Token 0) so KV caches can be shared
 * across tasks and mode transitions (Plan <-> Auto) without leaving conflicting persistent
 * developer/system instructions on resumed native sessions.
 */
function buildRolePrefix(input: {
  workspaceKind?: WorkspaceKind;
  outputLanguage?: OutputLanguage;
  checks?: ProjectChecksConfig;
}): string {
  if (input.workspaceKind === "general") {
    return [
      `You are an AI assistant in a Mangosteen general conversation (not attached to any code repository).`,
      `- Help the user discuss, research, analyze, write, or brainstorm naturally. Do not assume there is a codebase to inspect unless the user provides files, attachments, or explicit paths.`,
      `- A clean scratch directory is available when running in Auto mode if you need to run calculations, test snippets, or save temporary files.`,
      `- When generating images, charts, reports, or downloadable deliverables, save them in the task's scratch directory (or use built-in image generation tools); Mangosteen automatically surfaces generated images inline and lists scratch files in the Files panel.`,
      `- For interactive UI prototypes, mockups, or custom visual demos, produce a self-contained single-file HTML document using inline CSS/JS/SVG (no external CDN; Mangosteen's offline sandbox also provides local Chart.js and utility CSS classes without external network fetches); either save it as a \`.html\` file in the scratch directory (preferred for iterative edits) or emit a complete \`html\` code block—Mangosteen renders it inline in a secure sandbox preview.`,
      `- ${languageDirective(input.outputLanguage)}`,
    ].join("\n");
  }
  const configuredChecks = input.checks?.commands ?? [];
  const verificationLine =
    configuredChecks.length > 0
      ? `- Verification is agent-driven when implementing changes (Mangosteen does not force heavy post-turn auto-checks). Available project check commands: ${configuredChecks
          .map((c) => `\`${c.command}\`${c.matchPaths?.length ? ` (when matching ${c.matchPaths.join(", ")})` : ""}`)
          .join(", ")}. Scale verification proportionally to the risk and blast radius of your edits (following repository guidance such as \`AGENTS.md\`): skip heavy suites for trivial copy/style/comment tweaks, and run fast targeted tests or relevant checks for logic/state/UI behavior changes. Any configured check command that passes on your final working tree is automatically claimed by Mangosteen without re-running.`
      : `- Verification is agent-driven when implementing changes: run relevant checks/tests proportional to the change.`;
  return [
    `You are working inside Mangosteen in an isolated workspace.`,
    verificationLine,
    `- Do not modify branches outside this worktree without the user's request, and avoid corrupting \`.git/\` metadata directly.`,
    `- If the user only asks to preview a quick throwaway interactive UI prototype without modifying repository code, emit a self-contained single-file \`html\` code block (inline CSS/JS/SVG; local Chart.js and utility classes are available offline in Mangosteen's sandbox preview) instead of leaving untracked HTML files in the worktree.`,
    `- ${languageDirective(input.outputLanguage)}`,
  ].join("\n");
}

function buildModeDirective(input: {
  mode: "auto" | "plan";
  workspaceKind?: WorkspaceKind;
  planFile: string;
}): string {
  if (input.workspaceKind === "general") {
    if (input.mode === "plan") {
      return [
        `### Active Mode: Plan / Document Mode`,
        `- Focus on structured analysis, architecture, or specification drafting. Write or update the optional document at \`${input.planFile}\` when producing a concrete plan or spec.`,
        `- Do not modify files outside the task's Plan file.`,
      ].join("\n");
    }
    return `### Active Mode: Auto\n- General conversation mode is active.`;
  }
  if (input.mode === "plan") {
    return [
      `### Active Mode: Plan Mode`,
      `- Project source and Git metadata are read-only. Do not modify repository source or run destructive commands.`,
      `- Inspect the codebase as needed, align on requirements/architecture with the user, and present your structured Markdown plan directly in your reply (or update \`${input.planFile}\` when writable; Mangosteen automatically saves structured plan replies to \`plan.md\`).`,
    ].join("\n");
  }
  return `### Active Mode: Auto\n- Follow the user's intent naturally: if they ask to discuss or analyze without editing, do not edit files; if they ask to implement, refactor, or fix, make the code changes cleanly.`;
}

function buildTaskWorkspaceSection(input: {
  taskId: string;
  codeRoot: string;
  planFile: string;
  mode: "auto" | "plan";
  workspaceKind?: WorkspaceKind;
}): string {
  const lines = [`### Task Workspace`, `- Task ID: \`${input.taskId}\``];
  if (input.workspaceKind === "general") {
    if (input.mode === "plan") {
      lines.push(`- Plan file: \`${input.planFile}\``);
    } else {
      lines.push(`- Scratch directory: \`${input.codeRoot}\``);
    }
  } else {
    lines.push(`- Working directory: \`${input.codeRoot}\``);
    if (input.mode === "plan") {
      lines.push(`- Plan file: \`${input.planFile}\``);
    }
  }
  return lines.join("\n");
}

export function buildTurnPromptWithMetrics(input: {
  delegatedResults?: string;
  budgetBytes?: number;
  projectRoot: string;
  codeRoot: string;
  task: TaskState;
  userText: string;
  mode: "auto" | "plan";
  workspaceKind?: WorkspaceKind;
  handoffMode: RunHandoffMode;
  lastSyncedMessageId?: string;
  /** Resumed provider session cursor for 4-watermark delta calculation. */
  cursor?: ProviderSessionCursor;
  /** Current worktree & verification snapshot for fresh handoff / external diff detection. */
  workspace?: WorkspaceSignalSummary;
  /** External workspace file changes detected since cursor's last synced codeTreeHash. */
  externalCodeChanges?: ExternalCodeChangeReport;
  /** Upstream base branch drift summary (Tier 1: behindCommits + changed file list). */
  upstreamDrift?: UpstreamBaseDriftReport;
  mentions?: TaskFileMention[];
  attachments?: AttachmentMeta[];
  skillName?: string;
  outputLanguage?: OutputLanguage;
  checks?: ProjectChecksConfig;
  /** Effective MCP servers mounted for this turn (ids + names only, never secrets). */
  mcpServers?: ReadonlyArray<{ id: string; name: string }>;
  /** Stable fingerprint of mounted MCP servers for delta notices on native_resume. */
  mcpSignature?: string;
  /** Exclude the just-appended user message from history delta when building prompt. */
  excludeMessageId?: string;
}): BuiltPromptWithMetrics {
  const entries: BuiltPromptSectionEntry[] = [];
  const planFile = taskPlanPath(input.projectRoot, input.task.id);
  const planContent = readTaskPlanMarkdown(input.projectRoot, input.task.id);

  const priorMessages = input.excludeMessageId
    ? input.task.messages.filter((m) => m.id !== input.excludeMessageId)
    : input.task.messages;

  if (input.handoffMode === "native_resume") {
    const cursor = input.cursor;
    // 1. Mode transition delta (0 bytes when unchanged).
    if (!cursor?.lastSyncedMode || cursor.lastSyncedMode !== input.mode) {
      const modeSwitchText =
        input.workspaceKind === "general"
          ? input.mode === "plan"
            ? `[Mode Switched -> Plan] Focus on discussion and structured document output; write any updates to \`${planFile}\` without modifying other files. ${languageDirective(input.outputLanguage)}`
            : `[Mode Switched -> Auto] General conversation mode is active (scratch directory: \`${input.codeRoot}\`). ${languageDirective(input.outputLanguage)}`
          : input.mode === "plan"
            ? `[Mode Switched -> Plan] Repository source and Git metadata are now read-only; present your structured Markdown plan directly in your reply (or update \`${planFile}\` when writable; Mangosteen automatically saves structured plan replies to \`plan.md\`). ${languageDirective(input.outputLanguage)}`
            : `[Mode Switched -> Auto] Full worktree write access is now enabled in \`${input.codeRoot}\`; implement cleanly. ${languageDirective(input.outputLanguage)}`;
      entries.push(
        makeSectionEntry(
          "mode_switch",
          "模式切换提示",
          1,
          modeSwitchText,
        ),
      );
    }

    // 2. Plan delta (0 bytes when planHash matches lastSyncedPlanHash).
    const currentPlanHash = computePlanHash(planContent);
    const hasTrackedPlanHash = cursor !== undefined && cursor.lastSyncedPlanHash !== undefined;
    if (hasTrackedPlanHash && currentPlanHash !== cursor.lastSyncedPlanHash) {
      if (currentPlanHash === null) {
        entries.push(
          makeSectionEntry("plan_delta", "技术方案变更（已移除）", 2, `[Plan Removed] \`${planFile}\` was removed since your last turn.`),
        );
      } else if (planContent && shouldInlinePlan(planContent)) {
        entries.push(
          makeSectionEntry(
            "plan_delta",
            "技术方案变更（内联）",
            2,
            `[Plan Updated] \`${planFile}\` changed since your last turn:\n\n${planContent.trim()}`,
          ),
        );
      } else {
        entries.push(
          makeSectionEntry(
            "plan_delta",
            "技术方案变更（指针）",
            2,
            `[Plan Updated] \`${planFile}\` changed since your last turn. Re-read it before editing.`,
            { rawBytes: planContent ? Buffer.byteLength(planContent, "utf8") : undefined, truncated: true },
          ),
        );
      }
    }

    // 3. External workspace code change delta (protects A -> B(edit) -> A against stale file memory).
    if (input.externalCodeChanges?.changed) {
      const fileList = input.externalCodeChanges.files;
      entries.push(
        makeSectionEntry(
          "external_code_changes",
          "外部工作区改动提醒",
          3,
          fileList.length > 0
            ? `[Workspace Modified Externally] Files changed outside your session since your last turn (re-read before editing): ${fileList.join(", ")}`
            : `[Workspace Modified Externally] Files in \`${input.codeRoot}\` changed outside your session since your last turn; re-check modified files before editing.`,
        ),
      );
    }

    // 3b. Upstream base branch drift notice (fifth-watermark deduplicated; injects once per base tip advance).
    const baseTipAlreadySynced = Boolean(
      input.upstreamDrift?.currentBaseBranchHead &&
        cursor?.lastSyncedBaseBranchHead === input.upstreamDrift.currentBaseBranchHead,
    );
    if (input.upstreamDrift && input.upstreamDrift.behindCommits > 0 && !baseTipAlreadySynced) {
      const listed = input.upstreamDrift.changedFiles.slice(0, 12);
      const filePart =
        listed.length > 0
          ? ` Modified upstream files: ${listed.map((f) => `\`${f}\``).join(", ")}${
              input.upstreamDrift.changedFiles.length > listed.length
                ? ` (+${input.upstreamDrift.changedFiles.length - listed.length} more)`
                : ""
            }.`
          : "";
      entries.push(
        makeSectionEntry(
          "upstream_base_drift",
          "上游主干推进提醒",
          3,
          `[Upstream Base Advanced] Base branch \`${input.upstreamDrift.baseBranch}\` has ${input.upstreamDrift.behindCommits} new commit(s) not yet synced into this worktree.${filePart}`,
        ),
      );
    }

    // 4. External conversation delta strictly after lastSyncedMessageId & compactedUpToMessageId.
    const postCompact = sliceMessagesAfterCompaction(priorMessages, input.task.compactedUpToMessageId);
    const afterId = input.lastSyncedMessageId ?? cursor?.lastSyncedMessageId;
    const delta = formatRecentHistoryWithMetrics(postCompact, afterId, 12_000, { recencyPriority: true });
    if (delta.text) {
      entries.push(
        makeSectionEntry("conversation_delta", "新增对话增量", 4, `### New Conversation Context Since Your Last Turn\n${delta.text}`, {
          rawBytes: delta.rawBytes,
          truncated: delta.truncated,
        }),
      );
    }
  } else {
    // first_run / fresh_handoff: mode-independent static role prefix -> per-turn mode directive -> Hot Brief -> dynamic workspace paths.
    entries.push(
      makeSectionEntry(
        "role_prefix",
        "角色与工作区指令",
        0,
        buildRolePrefix({
          workspaceKind: input.workspaceKind,
          outputLanguage: input.outputLanguage,
          checks: input.checks,
        }),
      ),
    );
    entries.push(
      makeSectionEntry(
        "mode_directive",
        "当前模式指令",
        1,
        buildModeDirective({
          mode: input.mode,
          workspaceKind: input.workspaceKind,
          planFile,
        }),
      ),
    );

    entries.push(
      ...buildHotBriefEntries({
        projectRoot: input.projectRoot,
        task: input.task,
        handoffMode: input.handoffMode,
        excludeMessageId: input.excludeMessageId,
        workspace: input.workspace,
      }),
    );

    entries.push(
      makeSectionEntry(
        "task_workspace",
        "任务工作区路径",
        4,
        buildTaskWorkspaceSection({
          taskId: input.task.id,
          codeRoot: input.codeRoot,
          planFile,
          mode: input.mode,
          workspaceKind: input.workspaceKind,
        }),
      ),
    );

    // Compact Available Skills catalog on first_run/fresh_handoff so agents can autonomously discover & read SKILL.md files.
    if (!input.skillName) {
      try {
        const availableSkills = discoverProjectSkills(input.projectRoot, input.codeRoot);
        if (availableSkills.length > 0) {
          const listed = availableSkills
            .slice(0, 25)
            .map((s) => `- \`${s.name}\` (\`${s.path}\`)${s.description ? `: ${s.description}` : ""}`);
          entries.push(
            makeSectionEntry(
              "available_skills",
              "可用 Skills 目录",
              4,
              `### Available Skills\nRead the corresponding \`SKILL.md\` when a task matches a skill:\n${listed.join("\n")}`,
            ),
          );
        }
      } catch {
        // Ignore skill discovery errors during prompt construction.
      }
    }
  }

  // Active Skill injection (explicitly invoked for this turn, including source path for relative scripts/references).
  if (input.skillName) {
    const loaded = loadSkillPromptContent(input.projectRoot, input.skillName, input.codeRoot);
    if (loaded) {
      const clipped = clipHeadTailUtf8(loaded.content, 48_000, 16_000);
      const skillDir = path.dirname(loaded.skill.path);
      entries.push(
        makeSectionEntry(
          "active_skill",
          `Skill (${loaded.skill.name})`,
          5,
          `### Active Skill: ${loaded.skill.name}\n_Skill file: \`${loaded.skill.path}\` (directory: \`${skillDir}\`)_\n\n${clipped.text}`,
          {
            rawBytes: Buffer.byteLength(loaded.content, "utf8"),
            truncated: clipped.truncated,
          },
        ),
      );
    }
  }

  // References & Attachments.
  const mentionBlock = formatMentions(input.mentions);
  if (mentionBlock) entries.push(makeSectionEntry("mentions", "引用文件 (@)", 6, mentionBlock));
  const mergedAttachments: AttachmentMeta[] = [];
  const seenAttachmentIds = new Set<string>();
  // On first_run / fresh_handoff (including promoted general tasks and cross-model handoffs),
  // expose task-level attachments so the model sees inherited specs/images on turn 1.
  if (input.handoffMode !== "native_resume") {
    for (const att of input.task.attachments) {
      if (seenAttachmentIds.has(att.id)) continue;
      seenAttachmentIds.add(att.id);
      mergedAttachments.push(att);
    }
  }
  for (const att of input.attachments ?? []) {
    if (seenAttachmentIds.has(att.id)) continue;
    seenAttachmentIds.add(att.id);
    mergedAttachments.push(att);
  }
  const attachBlock = formatAttachments(input.projectRoot, input.task.id, mergedAttachments);
  if (attachBlock) entries.push(makeSectionEntry("attachments", "附件列表", 7, attachBlock));

  // Emit an explicit language reminder even on empty-context native_resume when the user
  // changed project/Hub outputLanguage OR when resuming a pre-upgrade session whose cursor
  // predates `lastSyncedOutputLanguage` (missing field = not yet synced).
  const effectiveOutputLanguage: OutputLanguage = input.outputLanguage ?? "auto";
  if (
    input.handoffMode === "native_resume" &&
    !entries.some((e) => e.key === "mode_switch") &&
    input.cursor?.lastSyncedOutputLanguage !== effectiveOutputLanguage
  ) {
    const label = input.cursor?.lastSyncedOutputLanguage ? "[Language Updated]" : "[Language]";
    entries.push(
      makeSectionEntry(
        "language_reminder",
        "语言偏好提醒",
        7,
        `${label} ${languageDirective(effectiveOutputLanguage)}`,
      ),
    );
  }

  // Generic mounted MCP notice: emitted on fresh turns when MCP servers are active,
  // or on native_resume whenever the mounted MCP signature changed since the last synced turn.
  const mountedMcp = input.mcpServers ?? [];
  const currentMcpSig = input.mcpSignature ?? "";
  const prevMcpSig = input.cursor?.lastSyncedMcpSignature ?? "";
  const formatMcpList = () =>
    mountedMcp.map((s) => (s.name && s.name !== s.id ? `\`${s.id}\` (${s.name})` : `\`${s.id}\``)).join(", ");
  if (input.handoffMode !== "native_resume") {
    if (mountedMcp.length > 0) {
      entries.push(
        makeSectionEntry(
          "mcp_servers",
          "已挂载 MCP",
          7,
          `[MCP] Available MCP servers in this session: ${formatMcpList()}. Use their MCP tools directly when relevant.`,
        ),
      );
    }
  } else if (currentMcpSig !== prevMcpSig) {
    if (mountedMcp.length > 0) {
      entries.push(
        makeSectionEntry(
          "mcp_servers",
          "MCP 配置更新",
          7,
          `[MCP Updated] Available MCP servers in this session: ${formatMcpList()}. Use their MCP tools directly when relevant.`,
        ),
      );
    } else if (prevMcpSig) {
      entries.push(
        makeSectionEntry(
          "mcp_servers",
          "MCP 配置更新",
          7,
          "[MCP Updated] No custom MCP servers are mounted in this session.",
        ),
      );
    }
  }

  // An unchanged native session already has its own history.
  if (input.handoffMode !== "native_resume" ||
      entries.some(e => e.key === "conversation_delta" || e.key === "plan_delta")) {
    const requirements = recentRequirements(priorMessages, input.task.compactedUpToMessageId);
    if (requirements) entries.push(makeSectionEntry("recent_requests", "近期澄清与修改要求", 2, requirements));
  }

  if (input.delegatedResults) {
    entries.push(makeSectionEntry("delegated_results", "只读委派结果", 7, input.delegatedResults));
  }
  // Dynamic user message at the tail (0-byte wrapper on unchanged native_resume).
  if (entries.length === 0) {
    return finalizePromptSections([makeSectionEntry("user_message", "当前用户消息", 8, input.userText)], input.budgetBytes ?? promptBudgetBytes(undefined, input.userText));
  }
  entries.push(makeSectionEntry("user_message", "当前用户消息", 8, `### User Message\n${input.userText}`));

  return finalizePromptSections(entries, input.budgetBytes ?? promptBudgetBytes(undefined, input.userText));
}

export function buildTurnPrompt(input: Parameters<typeof buildTurnPromptWithMetrics>[0]): string {
  return buildTurnPromptWithMetrics(input).prompt;
}

function formatChangedFilesSection(
  changedFiles: readonly string[],
  changedFileDetails?: readonly ChangedFile[],
  diffStats?: TaskDiffStats,
  priority = 7,
): BuiltPromptSectionEntry {
  const MAX_LISTED = 150;
  const totalCount = changedFileDetails ? changedFileDetails.length : changedFiles.length;
  const statsLine = diffStats
    ? `\n\nDiff stats: ${diffStats.filesChanged} file(s), +${diffStats.additions}/-${diffStats.deletions}`
    : "";
  const lines = changedFileDetails
    ? changedFileDetails.slice(0, MAX_LISTED).map((f) => {
        const hasCounts = typeof f.additions === "number" || typeof f.deletions === "number";
        const meta = hasCounts ? `${f.status}, +${f.additions ?? 0}/-${f.deletions ?? 0}` : f.status;
        return `- \`${f.path}\` (${meta})`;
      })
    : changedFiles.slice(0, MAX_LISTED).map((f) => `- \`${f}\``);
  if (totalCount > MAX_LISTED) {
    lines.push(`- … (+${totalCount - MAX_LISTED} more file(s))`);
  }
  return makeSectionEntry(
    "changed_files",
    `变更文件清单 (${totalCount})`,
    priority,
    `### Changed Files (${totalCount})${statsLine}\n${lines.join("\n") || "(none)"}`,
    { truncated: totalCount > MAX_LISTED },
  );
}

function collectWaivedReviewFindings(task: TaskState): ReviewFinding[] {
  const effective = new Map<string, ReviewFinding | null>();
  const applyFindings = (findings: readonly ReviewFinding[] | undefined) => {
    if (!findings) return;
    for (const f of findings) {
      const key = `${f.id}::${f.title}`;
      effective.delete(key);
      effective.set(key, f.disposition === "waived" ? f : null);
    }
  };
  for (const msg of task.messages) {
    if (msg.role !== "reviewer" || !msg.reviewReport?.findings) continue;
    applyFindings(msg.reviewReport.findings);
  }
  applyFindings(task.latestReview?.findings);
  const waived: ReviewFinding[] = [];
  for (const item of effective.values()) {
    if (item) waived.push(item);
  }
  return waived.slice(-24);
}

export function buildReviewPromptWithMetrics(input: {
  pinnedCoverage?: "full" | "partial";
  budgetBytes?: number;
  projectRoot: string;
  codeRoot: string;
  task: TaskState;
  diffText: string;
  changedFiles: string[];
  changedFileDetails?: ChangedFile[];
  diffStats?: TaskDiffStats;
  previousReview?: ReviewReport | null;
  baselineHead: string | null;
  codeTreeHash: string | null;
  incrementalDiffText?: string;
  incrementalFiles?: string[];
  incrementalDiffTruncated?: boolean;
  previousReviewedCommit?: string | null;
  userFocus?: string;
  outputLanguage?: OutputLanguage;
}): BuiltPromptWithMetrics {
  const planContent = readTaskPlanMarkdown(input.projectRoot, input.task.id);
  const priorReviewCount = input.task.messages.filter((m) => m.role === "reviewer").length;
  const reviewRound = Math.max(priorReviewCount, input.task.latestReview ? 1 : 0) + 1;
  const isReReview = reviewRound > 1;
  const REVIEW_INLINE_DIFF_MAX_BYTES = 16_000;
  const hasIncrementalDiff = Boolean(isReReview && input.incrementalDiffText?.trim());
  const rawIncrementalBytes = Buffer.byteLength(input.incrementalDiffText || "", "utf8");
  const rawDiffBytes = Buffer.byteLength(input.diffText || "", "utf8");
  const inlineIncrementalDiff = hasIncrementalDiff && rawIncrementalBytes <= REVIEW_INLINE_DIFF_MAX_BYTES;
  const inlineFullDiff = rawDiffBytes > 0 && rawDiffBytes <= REVIEW_INLINE_DIFF_MAX_BYTES;
  const incrementalDiffResult = hasIncrementalDiff
    ? inlineIncrementalDiff
      ? { text: input.incrementalDiffText ?? "", truncated: false, totalFilesCount: (input.incrementalFiles ?? []).length }
      : null
    : null;
  const diffResult = inlineFullDiff
    ? { text: input.diffText || "", truncated: false, totalFilesCount: input.changedFiles.length }
    : null;

  const originalRequest = input.task.messages.find(isOriginalUserRequest);
  const requirements = recentRequirements(input.task.messages, input.task.compactedUpToMessageId);
  const checks = input.task.latestChecks;
  const previousOpenFindings = ((input.previousReview ?? input.task.latestReview)?.findings ?? []).filter((f) => f.disposition !== "waived");
  const waivedFindings = collectWaivedReviewFindings(input.task);

  const entries: BuiltPromptSectionEntry[] = [
    makeSectionEntry(
      "review_role",
      "审查角色指令",
      0,
      [
        `You are an independent heterogeneous **Code Reviewer** inspecting Mangosteen task \`${input.task.id}\` ("${input.task.title}")${isReReview ? ` — **Re-review Round #${reviewRound}**` : ""}.`,
        `- Workspace: \`${input.codeRoot}\` (read-only: DO NOT modify repository files or leave background processes running).`,
        ...(input.pinnedCoverage ? [
          "- This is a pinned file-only copy. Read only relative paths here. No project scripts, external tools, network, delegation or live checkout. Git metadata is not mounted.",
          input.pinnedCoverage === "partial" ? "- Partial coverage: some changed inputs were withheld. Explicitly report limitations. Do not claim a full pass." : "- The cumulative diff is in .mgs-review/changes.patch.",
        ] : []),
        `- Focus on real bugs, regressions, security issues, and test validity with a concrete failure path. Avoid nitpicks and speculative micro-edge-cases.`,
        `- Severity & verdict calibration: \`block\` ONLY for \`high\` issues (data loss/corruption, security vulnerability, broken core flow, or definite regression); \`concern\` for actionable \`medium\` defects; \`pass\` when no \`high\` or material \`medium\` defect remains.`,
        `- Engineering proportionality: judge risks against the project's actual scope and threat model (do not escalate local single-user/reversible UX edge cases into distributed-transaction or adversarial threat models unless the task explicitly targets them).`,
        `- A pre-existing issue that this task does not make worse must not affect the verdict.`,
        ...(isReReview
          ? [
              `- Re-review convergence rule: Recheck previous findings against the current code and verify whether the incremental changes introduced any new \`high\` or concrete \`medium\` regressions. Do NOT expand scope into new low-probability edge cases on already-reviewed logic, and do NOT re-raise explicitly waived findings. If all previous \`high\` issues are fixed and no concrete regression was introduced, prefer \`pass\`.`,
            ]
          : []),
        `- ${languageDirective(input.outputLanguage)}`,
      ].join("\n"),
    ),
  ];

  if (originalRequest) {
    entries.push(makeSectionEntry("original_request", "原始需求", 1, formatOriginalRequest(originalRequest)));
  }
  if (requirements) {
    entries.push(makeSectionEntry("recent_requests", "近期澄清与修改要求", 2, requirements));
  }
  if (planContent?.trim()) {
    const planClipped = clipHeadTailUtf8(planContent.trim(), 4000, 1500);
    entries.push(
      makeSectionEntry("plan", "技术方案 (plan.md)", 3, `### Task Plan\n${planClipped.text}`, {
        rawBytes: Buffer.byteLength(planContent.trim(), "utf8"),
        truncated: planClipped.truncated,
      }),
    );
  }
  if (input.userFocus?.trim()) {
    entries.push(makeSectionEntry("user_focus", "指定审查重点", 4, `### Specific Review Request\n${input.userFocus.trim()}`));
  }
  if (previousOpenFindings.length > 0) {
    entries.push(
      makeSectionEntry(
        "previous_findings",
        "上一轮待复核项",
        5,
        `### Previous Open Findings to Recheck\n${previousOpenFindings
          .map((f) => `- [${f.severity}] [${f.id}] ${f.title}${f.files?.length ? ` (${f.files.join(", ")})` : ""}`)
          .join("\n")}`,
      ),
    );
  }
  if (waivedFindings.length > 0) {
    entries.push(
      makeSectionEntry(
        "waived_findings",
        "已人工豁免项（不再重提）",
        5,
        `### Explicitly Waived Findings (Accepted Risk — Do NOT Re-raise)\n${waivedFindings
          .map((f) => `- [${f.severity}] [${f.id}] ${f.title}${f.waivedReason ? ` — ${f.waivedReason}` : ""}`)
          .join("\n")}`,
      ),
    );
  }
  if (input.codeTreeHash && checks?.codeTreeHash === input.codeTreeHash) {
    const partialNote = checks.partial
      ? ` — PARTIALLY VERIFIED (${checks.results.filter((r) => r.passed && !r.skipped).length}/${checks.applicableCount ?? checks.results.length} applicable checks run)`
      : "";
    entries.push(
      makeSectionEntry(
        "checks_snapshot",
        "当前快照 Checks 结果",
        6,
        `### Checks on This Code Snapshot (not proof of coverage${partialNote})\n${checks.results
          .map((r) => `- ${r.name}: ${r.skipped ? "skipped" : r.cancelled ? "cancelled" : r.timedOut ? "timed_out" : r.passed ? "passed" : "failed"}`)
          .join("\n")}`,
      ),
    );
  }
  entries.push(formatChangedFilesSection(input.changedFiles, input.changedFileDetails, input.diffStats, 7));
  if (hasIncrementalDiff) {
    const sinceLabel = input.previousReviewedCommit ? ` (since \`${input.previousReviewedCommit.slice(0, 9)}\`)` : "";
    const incFiles = input.incrementalFiles ?? [];
    const incFilesHeader =
      incFiles.length > 0
        ? `\nChanged since last review (${incFiles.length}): ${incFiles.slice(0, 30).map((f) => `\`${f}\``).join(", ")}${incFiles.length > 30 ? ` (+${incFiles.length - 30} more)` : ""}\n`
        : "";
    const inspectIncCmd = input.pinnedCoverage ? ".mgs-review/incremental.patch" : input.previousReviewedCommit
      ? `git diff ${input.previousReviewedCommit} -- <path>`
      : "git diff HEAD -- <path>";
    if (incrementalDiffResult) {
      const incTruncNote = input.incrementalDiffTruncated
        ? `\n> Note: Incremental diff was truncated; inspect full per-file changes via \`${inspectIncCmd}\`.\n`
        : "";
      entries.push(
        makeSectionEntry(
          "incremental_diff",
          "自上次审查后的增量 Diff",
          7,
          `### Incremental Diff Since Last Review${sinceLabel}${incFilesHeader}${incTruncNote}\n\`\`\`diff\n${incrementalDiffResult.text}\n\`\`\``,
          {
            rawBytes: rawIncrementalBytes,
            truncated: Boolean(input.incrementalDiffTruncated),
          },
        ),
      );
    } else {
      entries.push(
        makeSectionEntry(
          "incremental_diff",
          "自上次审查后的增量 Diff（按需检查）",
          7,
          `### Incremental Changes Since Last Review${sinceLabel}${incFilesHeader}\n> Incremental diff is ${Math.ceil(rawIncrementalBytes / 1024)}KB (>16KB). Inspect changes on demand in \`${input.codeRoot}\` via \`${inspectIncCmd}\` and direct file reads to trace full call chains.`,
          {
            rawBytes: rawIncrementalBytes,
            truncated: true,
          },
        ),
      );
    }
  }
  const baseline = input.baselineHead ? ` (relative to \`${input.baselineHead}\`)` : "";
  const inspectDiffCmd = input.baselineHead ? `git diff ${input.baselineHead} -- <path>` : "git diff HEAD -- <path>";
  const diffHeading = hasIncrementalDiff
    ? `### Cumulative Worktree Diff (Background Context)${baseline}`
    : `### Worktree Diff${baseline}`;
  if (diffResult) {
    entries.push(
      makeSectionEntry(
        "worktree_diff",
        hasIncrementalDiff ? "累计 Worktree Diff（背景参考）" : "Worktree Diff",
        8,
        `${diffHeading}\n\`\`\`diff\n${diffResult.text}\n\`\`\``,
        {
          rawBytes: rawDiffBytes,
          truncated: false,
        },
      ),
    );
  } else if (rawDiffBytes > 0) {
    entries.push(
      makeSectionEntry(
        "worktree_diff",
        hasIncrementalDiff ? "累计 Worktree Diff（按需检查）" : "Worktree Diff（按需检查）",
        8,
        input.pinnedCoverage
          ? `${diffHeading}\n> Read the available patch in .mgs-review/changes.patch and inspect files in this copy.`
          : `### ${hasIncrementalDiff ? "Cumulative Worktree Changes (On-Demand Inspection)" : "Worktree Diff Inspection Guide"}${baseline}\n> Full diff is ${Math.ceil(rawDiffBytes / 1024)}KB (>16KB). Rather than reading fragmented diff snippets, inspect relevant files directly in \`${input.codeRoot}\` via \`git status --short\` (including untracked files), \`${inspectDiffCmd}\`, and file reads before finalizing your verdict.`,
        {
          rawBytes: rawDiffBytes,
          truncated: true,
        },
      ),
    );
  }
  entries.push(
    makeSectionEntry(
      "output_format",
      "输出格式约束",
      9,
      [
        "### Output Format",
        "The UI renders `summary`, `findings`, and `verificationNote` directly from the `mangosteen-review` JSON block as an interactive checklist.",
        "- Do NOT repeat individual findings (titles, explanations, suggestions, or file lists) in Markdown prose.",
        "- Output a single fenced `mangosteen-review` JSON block (add brief Markdown before it ONLY if there is cross-cutting context not captured in the JSON fields):",
        "```mangosteen-review",
        JSON.stringify(
          {
            verdict: "pass | concern | block",
            summary: "One concise sentence summarizing the conclusion (do not prefix with 'Verdict:' or '结论 block')",
            verificationNote: "Optional 1-line note on commands and checks verified, unverified scope, and workspace cleanliness",
            findings: [
              {
                id: "F-1",
                severity: "high | medium | low",
                title: "Short issue title",
                detail: "Concrete failure path and why it matters",
                files: ["path/to/file.ts"],
                suggestion: "Minimal, practical fix",
              },
            ],
          },
          null,
          2,
        ),
        "```",
      ].join("\n"),
    ),
  );
  return finalizePromptSections(entries, input.budgetBytes);
}

export function buildReviewPrompt(input: Parameters<typeof buildReviewPromptWithMetrics>[0]): string {
  return buildReviewPromptWithMetrics(input).prompt;
}

export function parseReviewReportFromReply(input: {
  replyText: string;
  reviewerHarness: string;
  reviewerModel: string;
  reviewedCodeTreeHash: string | null;
  reviewedBaseBranchHead?: string | null;
  reviewedCommit?: string;
  reviewerSessionId?: string;
}): ReviewReport {
  const raw = input.replyText.trim();
  const blockRe = /```mangosteen-review\s*\n([\s\S]*?)```/i;
  const match = blockRe.exec(raw);

  let verdict: ReviewVerdict = "concern";
  let parsedStructuredVerdict = false;
  let summary = "";
  let verificationNote: string | undefined;
  let findings: ReviewFinding[] | undefined;
  let verifiedChecks: ReviewVerifiedCheck[] | undefined;

  if (match?.[1]) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>;
      if (parsed.verdict === "pass" || parsed.verdict === "concern" || parsed.verdict === "block") {
        verdict = parsed.verdict;
        parsedStructuredVerdict = true;
      }
      if (typeof parsed.summary === "string" && parsed.summary.trim()) {
        summary = sanitizeOutput(stripReviewVerdictPrefix(parsed.summary.trim()), 2000).text;
      }
      if (typeof parsed.verificationNote === "string" && parsed.verificationNote.trim()) {
        verificationNote = sanitizeOutput(parsed.verificationNote.trim(), 1500).text;
      }
      if (Array.isArray(parsed.findings)) {
        findings = parsed.findings
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .slice(0, 32)
          .map((item, idx) => {
            const rawId =
              typeof item.id === "string" ? sanitizeOutput(item.id.trim(), 32).text.trim() : "";
            const sanitizedFiles = Array.isArray(item.files)
              ? item.files
                  .filter((f): f is string => typeof f === "string")
                  .map((f) => sanitizeOutput(f.trim(), 300).text.trim())
                  .filter(Boolean)
                  .slice(0, 12)
              : [];
            return {
              id: rawId || `F-${idx + 1}`,
              severity:
                item.severity === "high" || item.severity === "medium" || item.severity === "low"
                  ? item.severity
                  : "medium",
              title: sanitizeOutput(String(item.title ?? "Review finding"), 300).text,
              ...(typeof item.detail === "string" && item.detail.trim()
                ? { detail: sanitizeOutput(item.detail.trim(), 2000).text }
                : {}),
              ...(sanitizedFiles.length > 0 ? { files: sanitizedFiles } : {}),
              ...(typeof item.suggestion === "string" && item.suggestion.trim()
                ? { suggestion: sanitizeOutput(item.suggestion.trim(), 1500).text }
                : {}),
            };
          });
      }
      if (Array.isArray(parsed.verifiedChecks)) {
        verifiedChecks = parsed.verifiedChecks
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .slice(0, 32)
          .map((item) => ({
            name: sanitizeOutput(String(item.name ?? item.criterionId ?? "check"), 160).text,
            status:
              item.status === "passed" || item.status === "failed" || item.status === "skipped"
                ? item.status
                : "skipped",
            ...(typeof item.method === "string" ? { method: sanitizeOutput(item.method, 300).text } : {}),
            ...(typeof item.evidence === "string" ? { evidence: sanitizeOutput(item.evidence, 600).text } : {}),
          }));
      }
    } catch {
      // Malformed JSON falls through to explicit verdict-line extraction or conservative concern fallback.
    }
  }

  const strippedMarkdown = raw.replace(blockRe, "").trim();
  const rawMarkdown = parsedStructuredVerdict
    ? strippedMarkdown
    : strippedMarkdown || raw || "已完成代码审查。";
  const markdown = sanitizeOutput(rawMarkdown, 240 * 1024).text;
  if (!parsedStructuredVerdict) {
    const explicitVerdictMatch = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:verdict|结论)(?:\*\*)?\s*[:：]\s*(?:\*\*)?(pass|concern|block)(?:\*\*)?\b/im.exec(
      markdown,
    );
    if (explicitVerdictMatch?.[1]) {
      verdict = explicitVerdictMatch[1].toLowerCase() as ReviewVerdict;
      parsedStructuredVerdict = true;
    } else {
      verdict = "concern";
    }
  }
  if (!summary) {
    const firstLine = markdown.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "已完成代码审查";
    const cleanedFirstLine = sanitizeOutput(stripReviewVerdictPrefix(firstLine.replace(/^#+\s*/, "").trim()), 400).text;
    summary = parsedStructuredVerdict
      ? cleanedFirstLine
      : sanitizeOutput(`审查结果未按结构化格式返回，请人工查看正文：${cleanedFirstLine}`, 400).text;
  } else if (!parsedStructuredVerdict) {
    summary = sanitizeOutput(`审查结果未按结构化格式返回，请人工查看正文：${summary}`, 2000).text;
  }

  return {
    id: `rev-${randomBytes(4).toString("hex")}`,
    reviewerHarness: input.reviewerHarness,
    reviewerModel: input.reviewerModel,
    verdict,
    summary,
    markdown,
    ...(verificationNote ? { verificationNote } : {}),
    ...(findings && findings.length > 0 ? { findings } : {}),
    ...(verifiedChecks && verifiedChecks.length > 0 ? { verifiedChecks } : {}),
    reviewedCodeTreeHash: input.reviewedCodeTreeHash,
    ...(input.reviewedBaseBranchHead ? { reviewedBaseBranchHead: input.reviewedBaseBranchHead } : {}),
    ...(input.reviewedCommit ? { reviewedCommit: input.reviewedCommit } : {}),
    ...(input.reviewerSessionId ? { reviewerSessionId: input.reviewerSessionId } : {}),
    reviewedAt: Date.now(),
  };
}

export function buildOraclePromptWithMetrics(input: {
  budgetBytes?: number;
  projectRoot: string;
  codeRoot: string;
  task: TaskState;
  question: string;
  workspaceKind?: WorkspaceKind;
  workspace?: WorkspaceSignalSummary;
  changedFiles?: string[];
  changedFileDetails?: ChangedFile[];
  diffStats?: TaskDiffStats;
  baselineHead?: string | null;
  mentions?: TaskFileMention[];
  attachments?: AttachmentMeta[];
  outputLanguage?: OutputLanguage;
}): BuiltPromptWithMetrics {
  const isGeneral = input.workspaceKind === "general";
  const planContent = readTaskPlanMarkdown(input.projectRoot, input.task.id);
  const eligibleMessages = input.task.messages.filter((m) => !m.consultation && !m.delegation);
  const originalRequest = eligibleMessages.find(isOriginalUserRequest);
  const requirements = recentRequirements(eligibleMessages, input.task.compactedUpToMessageId);

  const entries: BuiltPromptSectionEntry[] = [
    makeSectionEntry(
      "oracle_role",
      "跨模型会诊角色指令",
      0,
      [
        `You are an independent heterogeneous **Read-Only Technical Consultant (Oracle)** assisting on Mangosteen task \`${input.task.id}\` ("${input.task.title}").`,
        isGeneral
          ? `- Workspace: general conversation scratch directory (\`${input.codeRoot}\`, read-only: DO NOT modify files or run destructive commands).`
          : `- Workspace: \`${input.codeRoot}\` (STRICTLY READ-ONLY: DO NOT edit, write, or create files, DO NOT run mutating git/package commands, and DO NOT leave background processes running).`,
        ...(!isGeneral
          ? [
              `- You have full read-only exploration access to the live worktree: inspect files directly, search with \`rg\`, and inspect changes with \`git status --short\` / \`git diff ${input.baselineHead || "HEAD"} -- <path>\` as needed to ground your answer in concrete evidence.`,
            ]
          : []),
        `- Answer the user's consultation question directly, concisely, and objectively with concrete file/symbol references where applicable. Avoid speculative over-engineering.`,
        `- ${languageDirective(input.outputLanguage)}`,
      ].join("\n"),
    ),
  ];

  if (originalRequest) {
    entries.push(makeSectionEntry("original_request", "原始需求", 1, formatOriginalRequest(originalRequest)));
  }
  if (requirements) {
    entries.push(makeSectionEntry("recent_requests", "近期澄清与修改要求", 2, requirements));
  }
  if (planContent?.trim()) {
    const planClipped = clipHeadTailUtf8(planContent.trim(), 3200, 1200);
    entries.push(
      makeSectionEntry("plan", "技术方案 (plan.md)", 3, `### Task Plan\n${planClipped.text}`, {
        rawBytes: Buffer.byteLength(planContent.trim(), "utf8"),
        truncated: planClipped.truncated,
      }),
    );
  }
  if (!isGeneral && input.workspace) {
    const wsLines: string[] = [
      `### Workspace State`,
      `- Branch: \`${input.workspace.branch ?? "HEAD"}\`${input.workspace.baseBranch ? ` (base \`${input.workspace.baseBranch}\`)` : ""}`,
      ...(input.baselineHead ? [`- Compare baseline: \`${input.baselineHead.slice(0, 12)}\` (inspect changes on demand via \`git diff ${input.baselineHead} -- <path>\`)`] : []),
    ];
    entries.push(makeSectionEntry("workspace_status", "工作区状态", 4, wsLines.join("\n")));
  }
  if (!isGeneral && (input.changedFileDetails?.length || input.changedFiles?.length)) {
    entries.push(
      formatChangedFilesSection(
        input.changedFiles ?? [],
        input.changedFileDetails,
        input.diffStats ?? input.workspace?.diffStats,
        5,
      ),
    );
  }

  const recentHist = formatRecentHistoryWithMetrics(eligibleMessages, undefined, 8_000, {
    maxMessages: 10,
    recencyPriority: true,
  });
  if (recentHist.text.trim()) {
    entries.push(
      makeSectionEntry("prior_context", "近期对话摘要", 6, `### Recent Task Context\n${recentHist.text}`, {
        rawBytes: recentHist.rawBytes,
        truncated: recentHist.truncated,
      }),
    );
  }

  const mentionsText = formatMentions(input.mentions);
  if (mentionsText) {
    entries.push(makeSectionEntry("mentions", "引用文件", 7, mentionsText));
  }
  const attachmentsText = formatAttachments(input.projectRoot, input.task.id, input.attachments);
  if (attachmentsText) {
    entries.push(makeSectionEntry("attachments", "附件", 7, attachmentsText));
  }

  entries.push(
    makeSectionEntry(
      "output_format",
      "会诊输出格式",
      8,
      [
        "### Output Format",
        "Write your analysis and answer in clear Markdown.",
        "If you have concrete, actionable recommendations that the user may adopt in one click for the lead model to implement, optionally append a fenced `mangosteen-consultation` JSON block at the end:",
        "```mangosteen-consultation",
        JSON.stringify(
          {
            summary: "One concise sentence summarizing the key answer/takeaway",
            recommendations: [
              {
                id: "C-1",
                title: "Short actionable recommendation",
                detail: "Concrete rationale or minimal implementation step",
                files: ["path/to/file.ts"],
              },
            ],
          },
          null,
          2,
        ),
        "```",
        "If no code action is needed (pure Q&A / explanation), plain Markdown without the JSON fence is completely fine.",
      ].join("\n"),
    ),
  );

  entries.push(
    makeSectionEntry(
      "user_message",
      "会诊问题",
      9,
      `### Consultation Question\n${input.question.trim()}`,
    ),
  );

  return finalizePromptSections(entries, input.budgetBytes);
}

export function parseConsultationFromReply(input: {
  replyText: string;
  oracleHarness: string;
  oracleModel: string;
  question: string;
  consultedCodeTreeHash?: string | null;
}): TaskConsultationReport {
  const raw = input.replyText.trim();
  const blockRe = /```mangosteen-consultation\s*\n([\s\S]*?)```/i;
  const match = blockRe.exec(raw);

  let summary = "";
  let recommendations: ConsultationRecommendation[] | undefined;

  if (match?.[1]) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>;
      if (typeof parsed.summary === "string" && parsed.summary.trim()) {
        summary = sanitizeOutput(parsed.summary.trim(), 2000).text;
      }
      if (Array.isArray(parsed.recommendations)) {
        const items = parsed.recommendations
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .slice(0, 32)
          .map((item, idx) => {
            const rawId =
              typeof item.id === "string" ? sanitizeOutput(item.id.trim(), 32).text.trim() : "";
            const title = sanitizeOutput(String(item.title ?? "").trim(), 360).text.trim();
            if (!title) return null;
            const detail =
              typeof item.detail === "string" && item.detail.trim()
                ? sanitizeOutput(item.detail.trim(), 3000).text
                : undefined;
            const files = Array.isArray(item.files)
              ? item.files
                  .filter((f): f is string => typeof f === "string")
                  .map((f) => sanitizeOutput(f.trim(), 400).text.trim())
                  .filter(Boolean)
                  .slice(0, 16)
              : [];
            return {
              id: rawId || `C-${idx + 1}`,
              title,
              ...(detail ? { detail } : {}),
              ...(files.length > 0 ? { files } : {}),
            };
          })
          .filter((item): item is ConsultationRecommendation => item !== null);
        if (items.length > 0) {
          recommendations = items;
        }
      }
    } catch {
      // Malformed optional fence degrades gracefully to pure Markdown.
    }
  }

  const strippedMarkdown = raw.replace(blockRe, "").trim();
  const markdown = sanitizeOutput(strippedMarkdown || summary || raw || "已完成跨模型会诊。", 240 * 1024).text;
  if (!summary) {
    const firstLine =
      markdown
        .split(/\r?\n/)
        .map((l) => l.replace(/^#+\s*/, "").trim())
        .find((l) => l.length > 0) ?? "已完成跨模型会诊";
    summary = sanitizeOutput(firstLine, 400).text;
  }

  return {
    id: `ask-${randomBytes(4).toString("hex")}`,
    oracleHarness: input.oracleHarness,
    oracleModel: input.oracleModel,
    question: sanitizeOutput(input.question.trim(), 32 * 1024).text,
    summary,
    markdown,
    ...(recommendations && recommendations.length > 0 ? { recommendations } : {}),
    ...(input.consultedCodeTreeHash !== undefined ? { consultedCodeTreeHash: input.consultedCodeTreeHash } : {}),
    consultedAt: Date.now(),
  };
}

export function buildDeliverySummaryPromptWithMetrics(input: {
  budgetBytes?: number;
  projectRoot: string;
  codeRoot: string;
  task: TaskState;
  diffText: string;
  changedFiles: string[];
  changedFileDetails?: ChangedFile[];
  diffStats?: TaskDiffStats;
  baselineHead: string | null;
  codeTreeHash: string | null;
  recentCommitSubjects?: string[];
  outputLanguage?: OutputLanguage;
}): BuiltPromptWithMetrics {
  const planContent = readTaskPlanMarkdown(input.projectRoot, input.task.id);
  const diffRaw = input.diffText || "";
  const diffClipped = clipHeadTailUtf8(diffRaw, 15_000, 5_000);
  const diffResult = { text: diffClipped.text, truncated: diffClipped.truncated };
  const entries: BuiltPromptSectionEntry[] = [
    makeSectionEntry(
      "delivery_role",
      "交付摘要指令",
      0,
      [
        `You are drafting the final **delivery commit text** for Mangosteen task \`${input.task.id}\`.`,
        `- Workspace: \`${input.codeRoot}\` (read-only: DO NOT modify repository files).`,
        `- The Diff below is the sole source of truth: describe only changes actually present in it. Never claim changes that are not in the Diff.`,
        `- The task title and conversation are weak background hints only. NEVER copy the first user message (it is the original request, often phrased as an instruction) as the subject.`,
        `- ${languageDirective(input.outputLanguage)}`,
      ].join("\n"),
    ),
    makeSectionEntry(
      "task_title",
      "任务标题（弱参考）",
      1,
      `### Task Title (weak hint only, do not copy verbatim)\n${input.task.title}`,
    ),
  ];

  const history = formatRecentHistoryWithMetrics(input.task.messages, undefined, 2_400, {
    maxMessages: 4,
    recencyPriority: true,
  });
  if (history.text) {
    entries.push(
      makeSectionEntry(
        "background_conversation",
        "近期对话背景（弱参考）",
        2,
        `### Background Conversation (weak hint)\n${history.text}`,
        { rawBytes: history.rawBytes, truncated: history.truncated },
      ),
    );
  }
  if (planContent?.trim()) {
    const planClipped = clipHeadTailUtf8(planContent.trim(), 4000, 1500);
    entries.push(
      makeSectionEntry("plan", "技术方案 (plan.md)", 3, `### Task Plan\n${planClipped.text}`, {
        rawBytes: Buffer.byteLength(planContent.trim(), "utf8"),
        truncated: planClipped.truncated,
      }),
    );
  }

  const checks = input.task.latestChecks;
  if (input.codeTreeHash && checks?.codeTreeHash === input.codeTreeHash) {
    const partialNote = checks.partial
      ? `; partially verified (${checks.results.filter((r) => r.passed && !r.skipped).length}/${checks.applicableCount ?? checks.results.length} applicable)`
      : "";
    entries.push(
      makeSectionEntry(
        "checks_snapshot",
        "当前快照 Checks 结果",
        4,
        `### Checks on This Code Snapshot (name/pass-fail only; do not invent commands${partialNote})\n${checks.results
          .map((r) => `- ${r.name}: ${r.skipped ? "skipped" : r.cancelled ? "cancelled" : r.timedOut ? "timed_out" : r.passed ? "passed" : "failed"}`)
          .join("\n")}`,
      ),
    );
  }
  const review = input.task.latestReview;
  if (input.codeTreeHash && review?.reviewedCodeTreeHash === input.codeTreeHash) {
    entries.push(
      makeSectionEntry(
        "review_snapshot",
        "当前快照审查结论",
        5,
        `### Review on This Code Snapshot\n- verdict: ${review.verdict}${review.summary ? ` — ${review.summary}` : ""}`,
      ),
    );
  }

  entries.push(formatChangedFilesSection(input.changedFiles, input.changedFileDetails, input.diffStats, 6));

  const samples = (input.recentCommitSubjects ?? []).filter((s) => s.trim()).slice(0, 20);
  if (samples.length > 0) {
    entries.push(
      makeSectionEntry(
        "commit_style_samples",
        "目标分支提交风格参考",
        7,
        `### Recent Commit Subjects on the Target Branch (style samples)\n${samples.map((s) => `- ${s}`).join("\n")}\n\nIdentify the dominant style (e.g. Conventional Commits vs plain sentences). If the samples are mixed or too few, default to a concise Conventional Commits subject.`,
      ),
    );
  }

  const baseline = input.baselineHead ? ` (relative to \`${input.baselineHead}\`)` : "";
  const truncationNote = diffResult.truncated
    ? "\n> Note: some diff hunks were omitted due to prompt size budget (tiered per-file compaction preserved file headers and `@@` hunk signatures); use Changed Files and visible hunks accurately without inventing unseen details.\n"
    : "";
  entries.push(
    makeSectionEntry(
      "worktree_diff",
      "Worktree Diff",
      8,
      `### Worktree Diff${baseline}${truncationNote}\n\`\`\`diff\n${diffResult.text}\n\`\`\``,
      {
        rawBytes: Buffer.byteLength(input.diffText || "", "utf8"),
        truncated: diffResult.truncated,
      },
    ),
  );
  entries.push(
    makeSectionEntry(
      "output_format",
      "输出格式约束",
      9,
      [
        "### Output Format",
        "Reply with ONLY a fenced `mangosteen-delivery` JSON block (no prose outside the fence):",
        "```mangosteen-delivery",
        JSON.stringify(
          {
            subject: "One-line commit subject describing the delivered result (not the original request)",
            body: "- One bullet per notable change (max 8)\n- …",
          },
          null,
          2,
        ),
        "```",
      ].join("\n"),
    ),
  );

  return finalizePromptSections(entries, input.budgetBytes);
}

export function buildDeliverySummaryPrompt(input: Parameters<typeof buildDeliverySummaryPromptWithMetrics>[0]): string {
  return buildDeliverySummaryPromptWithMetrics(input).prompt;
}

function normalizeDeliverySubject(raw: string): string {
  let subject = sanitizeOutput(raw.replace(/\s+/g, " "), 2000).text.trim();
  subject = subject.replace(/^[-#>*\s]+/, "").trim();
  subject = subject.replace(/[\s。.]+$/, "").trim();
  const chars = Array.from(subject);
  if (chars.length > 120) {
    const cut = chars.slice(0, 120).join("");
    const lastSpace = cut.lastIndexOf(" ");
    subject = (lastSpace > 60 ? cut.slice(0, lastSpace) : cut).trim().replace(/[。.]+$/, "").trim();
  }
  return subject;
}

function normalizeDeliveryBody(raw: string, subject: string): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const cleaned = sanitizeOutput(rawLine.replace(/^\s*[-*•]\s*/, "").trim(), 600).text.trim();
    if (!cleaned || cleaned === subject) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`- ${cleaned}`);
    if (lines.length >= 8) break;
  }
  return lines.join("\n");
}

export function parseDeliverySuggestionFromReply(input: {
  replyText: string;
  fallbackSubject?: string;
}): { subject: string; body: string } | null {
  const raw = input.replyText.trim();
  if (!raw) return null;

  const fenceRe = /```mangosteen-delivery\s*\n([\s\S]*?)```/i;
  const fence = fenceRe.exec(raw)?.[1];
  const candidates = [
    ...(fence ? [fence.trim()] : []),
    raw,
    ...(() => {
      const start = raw.indexOf("{");
      const end = raw.lastIndexOf("}");
      return start >= 0 && end > start ? [raw.slice(start, end + 1)] : [];
    })(),
  ];

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") continue;
      const subject = typeof parsed.subject === "string" ? normalizeDeliverySubject(parsed.subject) : "";
      const body = normalizeDeliveryBody(typeof parsed.body === "string" ? parsed.body : "", subject);
      if (!subject && !body) continue;
      return { subject: subject || normalizeDeliverySubject(input.fallbackSubject ?? ""), body };
    } catch {
      // Try the next candidate / plain-text fallback.
    }
  }

  // Plain-text fallback: first non-empty line is the subject, the rest is the body.
  const plain = raw.replace(/```[a-z-]*|```/gi, "").trim();
  const lines = plain.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const first = lines[0];
  if (!first) return null;
  const subject = normalizeDeliverySubject(first);
  if (!subject) return null;
  return { subject, body: normalizeDeliveryBody(lines.slice(1).join("\n"), subject) };
}

function normalizeEditedStepFilePath(rawPath: string, normalizedCodeRoot?: string): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return null;
  let candidate = trimmed;
  if (normalizedCodeRoot) {
    const prefix = normalizedCodeRoot.endsWith("/") ? normalizedCodeRoot : `${normalizedCodeRoot}/`;
    if (candidate === normalizedCodeRoot) return null;
    if (candidate.startsWith(prefix)) {
      candidate = candidate.slice(prefix.length);
    } else if (path.isAbsolute(rawPath)) {
      const rel = path.relative(normalizedCodeRoot, rawPath).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        candidate = rel;
      }
    }
  }
  candidate = candidate.replace(/^\.\//, "");
  return candidate || null;
}

export function summarizeTraceSteps(
  events: readonly RunTraceEvent[],
  codeRoot?: string,
): TaskMessageStepSummary | undefined {
  let readFiles = 0;
  const editedSet = new Set<string>();
  const startedCallIds = new Set<string>();
  let commandsRun = 0;
  let commandsFailed = 0;
  let totalTools = 0;
  let thinkingCount = 0;
  let thinkingMsTotal = 0;
  const normalizedCodeRoot = codeRoot ? path.resolve(codeRoot).replace(/\\/g, "/") : undefined;

  for (const ev of events) {
    if (ev.type === "thinking") {
      thinkingCount += 1;
      if (typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs > 0) {
        thinkingMsTotal += ev.durationMs;
      } else {
        thinkingMsTotal += 1500;
      }
    } else if (ev.type === "tool.start") {
      startedCallIds.add(ev.callId);
      totalTools += 1;
      if (ev.category === "read" || ev.category === "search") {
        readFiles += 1;
      } else if (ev.category === "write") {
        for (const f of ev.filesTouched ?? []) {
          const norm = normalizeEditedStepFilePath(f, normalizedCodeRoot);
          if (norm) editedSet.add(norm);
        }
      } else if (ev.category === "bash") {
        commandsRun += 1;
      }
    } else if (ev.type === "tool.end") {
      if (!startedCallIds.has(ev.callId)) {
        startedCallIds.add(ev.callId);
        totalTools += 1;
        if (ev.category === "read" || ev.category === "search") {
          readFiles += 1;
        } else if (ev.category === "bash") {
          commandsRun += 1;
        }
      }
      if (ev.category === "write") {
        for (const f of ev.filesTouched ?? []) {
          const norm = normalizeEditedStepFilePath(f, normalizedCodeRoot);
          if (norm) editedSet.add(norm);
        }
      }
      if (ev.category === "bash" && ev.isError) {
        commandsFailed += 1;
      }
    }
  }

  if (totalTools === 0 && thinkingCount === 0 && editedSet.size === 0) return undefined;
  return {
    ...(thinkingCount > 0 ? { thinkingMs: Math.round(thinkingMsTotal) } : {}),
    readFiles,
    editedFiles: Array.from(editedSet).slice(0, 500),
    editedFilesCount: editedSet.size,
    commandsRun,
    commandsFailed,
    totalTools,
  };
}

/**
 * Partition a completed run's trace events + final persisted reply into chronological
 * semantic blocks (`steps` | `prose` | `question`) for cold-load rendering without fetching trace JSONL.
 *
 * Returns `undefined` for ordinary single-stage turns (no substantial mid-turn prose and no
 * completed interactive question) so `task.json` incurs zero extra overhead in the common case.
 */
export function buildMessageTimelineBlocks(
  events: readonly RunTraceEvent[],
  replyText: string,
  codeRoot?: string,
  rewriteProse?: (markdown: string) => string,
): TaskMessageBlock[] | undefined {
  if (events.length === 0) return undefined;

  // Map completed user-interaction tools (`ask_question` / `elicitation`) by callId
  const completedQuestionEndByCallId = new Map<
    string,
    Extract<RunTraceEvent, { type: "tool.end" }>
  >();
  const startedCallIds = new Set<string>();
  let lastStepIndex = -1;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type === "thinking") {
      if (ev.text.trim()) lastStepIndex = i;
    } else if (ev.type === "tool.start") {
      startedCallIds.add(ev.callId);
      lastStepIndex = i;
    } else if (ev.type === "tool.end") {
      if (!startedCallIds.has(ev.callId)) {
        startedCallIds.add(ev.callId);
        lastStepIndex = i;
      }
      if (isUserInteractionTool(ev.toolName) && !ev.isError) {
        completedQuestionEndByCallId.set(ev.callId, ev);
      }
    } else if (
      ev.type === "context.compaction" ||
      ev.type === "user.steer" ||
      ev.type === "approval.requested" ||
      (ev.type === "approval.resolved" &&
        (ev.resolution === "denied" || ev.resolution === "auto_denied" || ev.resolution === "cancelled"))
    ) {
      lastStepIndex = i;
    }
  }

  const blocks: TaskMessageBlock[] = [];
  let stepBuffer: RunTraceEvent[] = [];
  const emittedProseTexts: string[] = [];
  const emittedCommentaryTexts: string[] = [];
  const handledQuestionCallIds = new Set<string>();
  let hasNonTrivialSplit = false;
  let hasPostStepAssistantMessage = false;

  const flushStepBuffer = () => {
    if (stepBuffer.length === 0) return;
    const rawSummary = summarizeTraceSteps(stepBuffer, codeRoot);
    if (rawSummary) {
      const safeEditedFiles = rawSummary.editedFiles
        .map((f) => sanitizeOutput(f, 1024).text.trim())
        .filter((f) => isSafeText(f, 1024));
      blocks.push({
        kind: "steps",
        summary: {
          ...rawSummary,
          editedFiles: safeEditedFiles.slice(0, 500),
          ...(rawSummary.editedFilesCount !== undefined
            ? { editedFilesCount: Math.max(rawSummary.editedFilesCount, safeEditedFiles.length) }
            : {}),
        },
      });
    }
    stepBuffer = [];
  };

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type === "assistant.message") {
      const clean = ev.text.trim();
      if (!clean) continue;
      if (i < lastStepIndex) {
        const nextToolName = findNextToolNameAfter(events, i);
        const isCommentary = isBriefPreToolCommentary(clean, nextToolName, ev.phase);
        flushStepBuffer();
        const rewrittenClean = (rewriteProse ? rewriteProse(clean) : clean).trim();
        if (!rewrittenClean) continue;
        blocks.push(
          isCommentary
            ? { kind: "prose", text: rewrittenClean, commentary: true }
            : { kind: "prose", text: rewrittenClean },
        );
        if (isCommentary) {
          emittedCommentaryTexts.push(rewrittenClean);
        } else {
          emittedProseTexts.push(rewrittenClean);
        }
        hasNonTrivialSplit = true;
      } else {
        hasPostStepAssistantMessage = true;
      }
      continue;
    }

    if (
      ev.type === "tool.start" &&
      isUserInteractionTool(ev.toolName) &&
      completedQuestionEndByCallId.has(ev.callId)
    ) {
      flushStepBuffer();
      const endEv = completedQuestionEndByCallId.get(ev.callId)!;
      handledQuestionCallIds.add(ev.callId);
      const safeCallId = sanitizeOutput(ev.callId.trim(), 256).text.trim();
      const rawTitle = (endEv.summary?.trim() || ev.summary?.trim() || ev.toolName).replace(/\s+/g, " ").trim();
      const safeTitle =
        sanitizeOutput(rawTitle, 400).text.trim() ||
        sanitizeOutput(ev.toolName, 200).text.trim() ||
        "提问";
      const safeAnswerSummary = endEv.output?.trim()
        ? sanitizeOutput(endEv.output.trim(), 2000).text.trim() || undefined
        : undefined;
      const durationMs =
        typeof endEv.durationMs === "number" && Number.isFinite(endEv.durationMs) && endEv.durationMs >= 0
          ? Math.round(endEv.durationMs)
          : Math.max(0, Math.round(endEv.ts - ev.ts));
      if (!safeCallId) continue;
      blocks.push({
        kind: "question",
        callId: safeCallId,
        title: safeTitle,
        ...(safeAnswerSummary ? { answerSummary: safeAnswerSummary } : {}),
        ...(durationMs > 0 ? { durationMs } : {}),
      });
      hasNonTrivialSplit = true;
      continue;
    }

    if (ev.type === "tool.end" && handledQuestionCallIds.has(ev.callId)) {
      continue;
    }

    stepBuffer.push(ev);
  }
  flushStepBuffer();

  if (!hasNonTrivialSplit || blocks.length === 0) return undefined;

  const trimmedReply = replyText.trim();
  if (trimmedReply) {
    if (emittedProseTexts.length > 0) {
      const match = matchRenderedProsePrefix(trimmedReply, emittedProseTexts);
      // Fail-closed guard: EVERY emitted inline prose segment must match the persisted reply
      // prefix cleanly, otherwise omit optional blocks so no segment can ever render twice.
      if (!match.matchedAll) {
        return undefined;
      }
      if (match.remaining) {
        blocks.push({ kind: "prose", text: match.remaining });
      }
    } else if (
      !isFallbackCommentaryReply({
        replyText: trimmedReply,
        hasSubstantialInlineProse: false,
        hasPostStepAssistantMessage,
        emittedCommentaryTexts,
      })
    ) {
      blocks.push({ kind: "prose", text: trimmedReply });
    }
  }

  if (blocks.length === 0 || blocks.length > MAX_MESSAGE_BLOCKS) {
    return undefined;
  }

  try {
    validateMessageBlocks(blocks, "taskMessage.blocks");
  } catch {
    return undefined;
  }

  return blocks;
}
