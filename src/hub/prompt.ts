import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { taskAttachmentsDir, attachmentFileName } from "../core/attachments.ts";
import { isGeneratedCheckFixPrompt } from "../core/check_fix_prompt.ts";
import { isGeneratedReviewFixPrompt } from "../core/review_fix_prompt.ts";
import { stripReviewVerdictPrefix } from "../core/review_report.ts";
import { loadSkillPromptContent } from "../core/skills.ts";
import { readTaskPlanMarkdown, taskChecksDir, taskPlanPath } from "../core/task_store.ts";
import {
  type AttachmentMeta,
  type ChangedFile,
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
  type TaskChecksSnapshot,
  type TaskFileMention,
  type TaskMessage,
  type TaskMessageStepSummary,
  type TaskState,
  type TaskDiffStats,
  type WorkspaceKind,
} from "../core/types.ts";
import { clipHeadTailUtf8, sanitizeOutput } from "../core/validate.ts";
import { estimateTokens } from "./pricing.ts";
import {
  buildHotBriefEntries,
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
  sections: HandoffSectionMetric[];
  truncatedSections: string[];
}

function finalizePromptSections(entries: BuiltPromptSectionEntry[]): BuiltPromptWithMetrics {
  const sections: HandoffSectionMetric[] = [];
  const truncatedSections: string[] = [];
  const contextParts: string[] = [];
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
  }
  return {
    prompt: entries.map((e) => e.text).join("\n\n"),
    contextPrefix: contextParts.join("\n\n"),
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
  if (lang === "auto") return "Respond in the same language as the user's message.";
  return "请使用简体中文回复（代码与标识符保持原样）。";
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
  taskId: string;
  text: string;
  mentions?: TaskFileMention[];
  attachments?: AttachmentMeta[];
  skillName?: string;
}): string {
  const parts: string[] = [input.text.trim()];
  if (input.skillName) {
    const skillBody = loadSkillPromptContent(input.projectRoot, input.skillName);
    if (skillBody?.content.trim()) {
      parts.push(`### Skill: /${input.skillName}\n${skillBody.content.trim()}`);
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
  let slice: TaskMessage[];
  let rotatedFallback = false;
  if (afterMessageId) {
    const idx = messages.findIndex((m) => m.id === afterMessageId);
    // Safe fallback if afterMessageId rotated out of MAX_TASK_MESSAGES: only take the last 6 messages.
    if (idx !== -1) {
      slice = messages.slice(idx + 1);
    } else {
      slice = messages.slice(-6);
      rotatedFallback = true;
    }
  } else {
    slice = messages.slice(-(opts.maxMessages ?? 14));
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

function isUserRequest(message: TaskMessage): boolean {
  return message.role === "user" && (!message.slashCommand || message.slashCommand === "plan");
}

function formatOriginalRequest(request: TaskMessage): string {
  return `### Original Task Request\n${clipHeadTailUtf8(request.text, 6000, 4000).text}`;
}

/**
 * Builds the task-invariant static role prefix (Token 0) so KV caches can be shared across
 * tasks of the same project. Per-task paths/IDs are emitted separately in `buildTaskWorkspaceSection`.
 */
function buildRolePrefix(input: {
  mode: "auto" | "plan";
  workspaceKind?: WorkspaceKind;
  outputLanguage?: OutputLanguage;
  checks?: ProjectChecksConfig;
}): string {
  if (input.workspaceKind === "general") {
    if (input.mode === "plan") {
      return [
        `You are collaborating in a Mangosteen general conversation in **Plan / Document Mode** (not attached to a code repository).`,
        `- Focus on structured analysis, architecture, or specification drafting. Write or update the optional document at the task's Plan file path when producing a concrete plan or spec.`,
        `- Do not modify files outside the task's Plan file.`,
        `- ${languageDirective(input.outputLanguage)}`,
      ].join("\n");
    }
    return [
      `You are an AI assistant in a Mangosteen general conversation (not attached to any code repository).`,
      `- Help the user discuss, research, analyze, write, or brainstorm naturally. Do not assume there is a codebase to inspect unless the user provides files, attachments, or explicit paths.`,
      `- A clean scratch directory is available if you need to run calculations, test snippets, or save temporary files.`,
      `- When generating images, charts, reports, or downloadable deliverables, save them in the task's scratch directory (or use built-in image generation tools); Mangosteen automatically surfaces generated images inline and lists scratch files in the Files panel.`,
      `- For interactive UI prototypes, mockups, or custom visual demos, produce a self-contained single-file HTML document using inline CSS/JS/SVG (no external CDN scripts, stylesheets, or network fetches); either save it as a \`.html\` file in the scratch directory (preferred for iterative edits) or emit a complete \`html\` code block—Mangosteen renders it inline in a secure sandbox preview.`,
      `- ${languageDirective(input.outputLanguage)}`,
    ].join("\n");
  }
  if (input.mode === "plan") {
    return [
      `You are working inside Mangosteen in **Plan Mode**.`,
      `- Project source and Git metadata are read-only. Do not modify source, run destructive commands, or run \`git push\`.`,
      `- Inspect the codebase as needed, align on requirements/architecture with the user, and write or update the optional plan document at the task's Plan file path when producing a concrete plan.`,
      `- If the user asks to preview a quick throwaway interactive UI prototype without editing repository source, emit a self-contained single-file \`html\` code block (inline CSS/JS/SVG, no external CDNs) for Mangosteen's sandbox preview.`,
      `- ${languageDirective(input.outputLanguage)}`,
    ].join("\n");
  }
  const configuredChecks = input.checks?.commands ?? [];
  const verificationLine =
    configuredChecks.length > 0
      ? [
          `- Follow the user's intent naturally: if they ask to discuss or analyze without editing, do not edit files; if they ask to implement, refactor, or fix, make the code changes cleanly.`,
          `- Verification is agent-driven (Mangosteen does not force heavy post-turn auto-checks). Available project check commands: ${configuredChecks
            .map((c) => `\`${c.command}\`${c.matchPaths?.length ? ` (when matching ${c.matchPaths.join(", ")})` : ""}`)
            .join(", ")}. Scale verification proportionally to the risk and blast radius of your edits (following repository guidance such as \`AGENTS.md\`): skip heavy suites for trivial copy/style/comment tweaks, and run fast targeted tests or relevant checks for logic/state/UI behavior changes. Any configured check command that passes on your final working tree is automatically claimed by Mangosteen without re-running.`,
        ].join("\n")
      : `- Follow the user's intent naturally: if they ask to discuss or analyze without editing, do not edit files; if they ask to implement, refactor, or fix, make the code changes cleanly and run relevant checks/tests proportional to the change.`;
  return [
    `You are working inside Mangosteen in an isolated workspace.`,
    verificationLine,
    `- Prefer the simplest, minimal, reversible implementation that solves the task cleanly; avoid introducing new persistent stores, endpoints, or cross-lock coordination unless genuinely required. If a fix suggestion would disproportionately expand complexity, propose a simpler fallback or trade-off rather than piling patches on patches.`,
    `- Never run \`git push\`, never modify branches outside this worktree, and never touch \`.git/\` metadata directly.`,
    `- If the user only asks to preview a quick throwaway interactive UI prototype without modifying repository code, emit a self-contained single-file \`html\` code block (inline CSS/JS/SVG, no external CDNs) instead of leaving untracked HTML files in the worktree.`,
    `- ${languageDirective(input.outputLanguage)}`,
  ].join("\n");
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
            ? `[Mode Switched -> Plan] Repository source and Git metadata are now read-only; write any plan updates to \`${planFile}\`. ${languageDirective(input.outputLanguage)}`
            : `[Mode Switched -> Auto] Full worktree write access is now enabled in \`${input.codeRoot}\`; implement cleanly and never run \`git push\`. ${languageDirective(input.outputLanguage)}`;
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
    // first_run / fresh_handoff: static role prefix -> Hot Brief -> dynamic per-task workspace paths.
    entries.push(
      makeSectionEntry(
        "role_prefix",
        "角色与工作区指令",
        0,
        buildRolePrefix({
          mode: input.mode,
          workspaceKind: input.workspaceKind,
          outputLanguage: input.outputLanguage,
          checks: input.checks,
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
  }

  // Active Skill injection (explicitly invoked for this turn).
  if (input.skillName) {
    const loaded = loadSkillPromptContent(input.projectRoot, input.skillName);
    if (loaded) {
      const clipped = clipHeadTailUtf8(loaded.content, 8000, 4000);
      entries.push(
        makeSectionEntry("active_skill", `Skill (${loaded.skill.name})`, 5, `### Active Skill: ${loaded.skill.name}\n${clipped.text}`, {
          rawBytes: Buffer.byteLength(loaded.content, "utf8"),
          truncated: clipped.truncated,
        }),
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
  const effectiveOutputLanguage: OutputLanguage = input.outputLanguage ?? "zh-CN";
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

  // Dynamic user message at the tail (0-byte wrapper on unchanged native_resume).
  if (entries.length === 0) {
    return finalizePromptSections([makeSectionEntry("user_message", "当前用户消息", 8, input.userText)]);
  }
  entries.push(makeSectionEntry("user_message", "当前用户消息", 8, `### User Message\n${input.userText}`));

  return finalizePromptSections(entries);
}

export function buildTurnPrompt(input: Parameters<typeof buildTurnPromptWithMetrics>[0]): string {
  return buildTurnPromptWithMetrics(input).prompt;
}

export function buildHealPromptWithMetrics(input: {
  projectRoot: string;
  codeRoot: string;
  task: TaskState;
  checks: TaskChecksSnapshot;
  attempt: number;
  handoffMode: RunHandoffMode;
  workspace?: WorkspaceSignalSummary;
  outputLanguage?: OutputLanguage;
}): BuiltPromptWithMetrics {
  const failed = input.checks.results.filter((r) => !r.passed && !r.skipped);
  const checksDir = taskChecksDir(input.projectRoot, input.task.id);
  let clippedAny = false;
  let rawFailBytes = 0;
  const failureBlocks = failed
    .map((r) => {
      rawFailBytes += Buffer.byteLength(r.outputPreview, "utf8");
      const clipped = clipHeadTailUtf8(r.outputPreview, 1500, 2500);
      if (clipped.truncated) clippedAny = true;
      const fullLogPath = r.logPath ? path.join(checksDir, path.basename(r.logPath)) : null;
      return [
        `#### Failed Check: ${r.name} (\`${r.command}\`)`,
        `- Exit code: ${r.timedOut ? "TIMEOUT" : String(r.exitCode ?? "unknown")}${fullLogPath ? ` · Full log: \`${fullLogPath}\`` : ""}`,
        "```text",
        clipped.text || "(no output)",
        "```",
      ].join("\n");
    })
    .join("\n\n");

  const strategyNote =
    input.attempt >= 2
      ? "This is retry attempt #2 in a fresh session. Step back, re-examine root causes from scratch, and avoid repeating the previous fix."
      : "Fix the root cause cleanly without weakening or skipping assertions, then re-verify.";

  const entries: BuiltPromptSectionEntry[] = [
    makeSectionEntry(
      "heal_directive",
      "自动修复指令",
      0,
      [
        `Automatic project checks failed after recent edits in task \`${input.task.id}\` (\`${input.codeRoot}\`).`,
        strategyNote,
        languageDirective(input.outputLanguage),
      ].join("\n\n"),
    ),
  ];

  // Attempt #2 (or any fresh_handoff heal) gets the thin Hot Brief so it never flies blind.
  if (input.handoffMode !== "native_resume") {
    entries.push(
      ...buildHotBriefEntries({
        projectRoot: input.projectRoot,
        task: input.task,
        handoffMode: "fresh_handoff",
        workspace: input.workspace,
      }),
    );
  }

  if (failureBlocks) {
    entries.push(
      makeSectionEntry("failed_checks", "失败 Checks 日志", 5, failureBlocks, {
        rawBytes: Math.max(rawFailBytes, Buffer.byteLength(failureBlocks, "utf8")),
        truncated: clippedAny,
      }),
    );
  }
  return finalizePromptSections(entries);
}

export function buildHealPrompt(input: Parameters<typeof buildHealPromptWithMetrics>[0]): string {
  return buildHealPromptWithMetrics(input).prompt;
}

const LOCK_OR_GENERATED_BASENAMES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "cargo.lock",
  "poetry.lock",
  "gemfile.lock",
  "go.sum",
  "composer.lock",
  "podfile.lock",
]);

function isNoisyDiffFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/").toLowerCase();
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  if (LOCK_OR_GENERATED_BASENAMES.has(base)) return true;
  return base.endsWith(".min.js") || base.endsWith(".min.css") || base.endsWith(".map") || base.endsWith(".snap");
}

function isSecondaryDiffFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/").toLowerCase();
  return (
    norm.startsWith("tests/") ||
    norm.startsWith("test/") ||
    norm.startsWith("__tests__/") ||
    norm.startsWith("docs/") ||
    norm.startsWith("doc/") ||
    norm.endsWith(".md") ||
    /(?:^|\/)[^/]+\.(?:test|spec)\.[a-z0-9]+$/i.test(norm)
  );
}

interface ParsedDiffSection {
  index: number;
  path: string;
  raw: string;
  bytes: number;
  adds: number;
  dels: number;
  tier: 0 | 1 | 2;
}

function parseUnifiedDiffSections(diffText: string): ParsedDiffSection[] | null {
  const lines = diffText.split("\n");
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.startsWith("diff --git ")) {
      starts.push(i);
    }
  }
  if (starts.length === 0) return null;

  const sections: ParsedDiffSection[] = [];
  for (let s = 0; s < starts.length; s++) {
    const startLine = starts[s]!;
    const endLine = s + 1 < starts.length ? starts[s + 1]! : lines.length;
    const slice = lines.slice(startLine, endLine);
    while (slice.length > 1 && slice[slice.length - 1] === "") {
      slice.pop();
    }
    const raw = slice.join("\n");
    const first = slice[0] ?? "";
    const match = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(first);
    const filePath = (match?.[2] ?? match?.[1] ?? `file-${s + 1}`).replace(/^"|"$/g, "");
    let adds = 0;
    let dels = 0;
    for (const line of slice) {
      if (line.startsWith("+") && !line.startsWith("+++")) adds += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) dels += 1;
    }
    const tier: 0 | 1 | 2 = isNoisyDiffFile(filePath) ? 0 : isSecondaryDiffFile(filePath) ? 2 : 1;
    sections.push({
      index: s,
      path: filePath,
      raw,
      bytes: Buffer.byteLength(raw, "utf8"),
      adds,
      dels,
      tier,
    });
  }
  return sections;
}

function clipUtf8PrefixBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function renderDiffSectionToBudget(sec: ParsedDiffSection, budgetBytes: number): { text: string; truncated: boolean } {
  if (sec.bytes <= budgetBytes) {
    return { text: sec.raw, truncated: false };
  }
  const safeBudget = Math.max(0, Math.floor(budgetBytes));
  if (safeBudget === 0) {
    return { text: "", truncated: true };
  }
  const lines = sec.raw.split("\n");
  const firstHunkIdx = lines.findIndex((l) => l.startsWith("@@ "));
  if (firstHunkIdx === -1) {
    // No standard hunks (e.g. giant single-line change or binary patch): preserve header + head/tail slice.
    const header = lines[0] ?? `diff --git a/${sec.path} b/${sec.path}`;
    const rest = lines.slice(1).join("\n");
    const headerBytes = Buffer.byteLength(header, "utf8");
    if (headerBytes + 32 >= safeBudget) {
      return { text: clipUtf8PrefixBytes(header, safeBudget), truncated: true };
    }
    const avail = Math.max(0, safeBudget - headerBytes - 1);
    const clipped = clipHeadTailUtf8(rest, Math.floor(avail * 0.6), Math.floor(avail * 0.25));
    const combined = `${header}\n${clipped.text}`;
    return {
      text: Buffer.byteLength(combined, "utf8") <= safeBudget ? combined : clipUtf8PrefixBytes(combined, safeBudget),
      truncated: true,
    };
  }

  const headerLines = lines.slice(0, Math.min(firstHunkIdx, 12));
  interface DiffHunk {
    header: string;
    body: string[];
    adds: number;
    dels: number;
  }
  const hunks: DiffHunk[] = [];
  for (let i = firstHunkIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("@@ ")) {
      hunks.push({ header: line, body: [], adds: 0, dels: 0 });
    } else if (hunks.length > 0) {
      const cur = hunks[hunks.length - 1]!;
      cur.body.push(line);
      if (line.startsWith("+") && !line.startsWith("+++")) cur.adds += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) cur.dels += 1;
    }
  }

  // Precompute per-hunk summaries and suffix totals so moderate multi-hunk files keep `@@` anchors
  // while huge multi-thousand-hunk files roll up remaining hunks cleanly within `safeBudget`.
  const summaryLines = hunks.map(
    (h) => `${h.header}\n# [... hunk omitted: +${h.adds}/-${h.dels} lines; inspect ${sec.path} directly ...]`,
  );
  const summaryBytes = summaryLines.map((s) => Buffer.byteLength(s, "utf8") + 1);
  const suffixSummaryCost = Array.from<number>({ length: hunks.length + 1 }).fill(0);
  const suffixAdds = Array.from<number>({ length: hunks.length + 1 }).fill(0);
  const suffixDels = Array.from<number>({ length: hunks.length + 1 }).fill(0);
  for (let i = hunks.length - 1; i >= 0; i--) {
    suffixSummaryCost[i] = suffixSummaryCost[i + 1]! + summaryBytes[i]!;
    suffixAdds[i] = suffixAdds[i + 1]! + hunks[i]!.adds;
    suffixDels[i] = suffixDels[i + 1]! + hunks[i]!.dels;
  }

  const buildRollupMarker = (startIdx: number): string => {
    const remCount = hunks.length - startIdx;
    return `# [... ${remCount} more hunk(s) omitted (+${suffixAdds[startIdx]!}/-${suffixDels[startIdx]!} lines); inspect ${sec.path} directly ...]`;
  };

  let out: string[] = [...headerLines];
  let used = Buffer.byteLength(out.join("\n"), "utf8");
  if (used > safeBudget) {
    const minimalHeader = headerLines[0] ?? `diff --git a/${sec.path} b/${sec.path}`;
    out = [clipUtf8PrefixBytes(minimalHeader, safeBudget)];
    used = Buffer.byteLength(out[0]!, "utf8");
  }

  const hunkAreaBudget = Math.max(0, safeBudget - used);
  const maxAnchorReserve = Math.min(Math.floor(hunkAreaBudget * 0.25), 4096);

  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i]!;
    const hasMore = i + 1 < hunks.length;
    const rollupAfter = hasMore ? buildRollupMarker(i + 1) : "";
    const rollupAfterBytes = hasMore ? Buffer.byteLength(rollupAfter, "utf8") + 1 : 0;
    const allRemainingSummaries = suffixSummaryCost[i + 1]!;
    const reserveAfter =
      allRemainingSummaries <= maxAnchorReserve && used + allRemainingSummaries <= safeBudget
        ? allRemainingSummaries
        : Math.max(rollupAfterBytes, Math.min(allRemainingSummaries, maxAnchorReserve));

    const fullHunkText = `${hunk.header}\n${hunk.body.join("\n")}`;
    const fullBytes = Buffer.byteLength(fullHunkText, "utf8") + 1;
    if (used + fullBytes + reserveAfter <= safeBudget) {
      out.push(fullHunkText);
      used += fullBytes;
      continue;
    }

    const remainingForThis = safeBudget - used - reserveAfter;
    const hunkHeaderBytes = Buffer.byteLength(hunk.header, "utf8") + 1;
    const marker = `# [... remaining lines in hunk omitted (+${hunk.adds}/-${hunk.dels} total); inspect ${sec.path} if needed ...]`;
    const markerBytes = Buffer.byteLength(marker, "utf8") + 1;
    if (remainingForThis > hunkHeaderBytes + markerBytes + 120) {
      out.push(hunk.header);
      used += hunkHeaderBytes;
      let lineBudget = remainingForThis - hunkHeaderBytes - markerBytes;
      let emittedLines = 0;
      for (const bodyLine of hunk.body) {
        const b = Buffer.byteLength(bodyLine, "utf8") + 1;
        if (b <= lineBudget) {
          out.push(bodyLine);
          used += b;
          lineBudget -= b;
          emittedLines += 1;
        } else if (emittedLines === 0 && lineBudget > 160) {
          const clippedLine = clipHeadTailUtf8(bodyLine, Math.floor(lineBudget * 0.55), Math.floor(lineBudget * 0.25)).text;
          const clippedBytes = Buffer.byteLength(clippedLine, "utf8") + 1;
          if (clippedBytes <= lineBudget) {
            out.push(clippedLine);
            used += clippedBytes;
            emittedLines += 1;
          }
          break;
        } else {
          break;
        }
      }
      out.push(marker);
      used += markerBytes;
      continue;
    }

    if (used + summaryBytes[i]! + rollupAfterBytes <= safeBudget) {
      out.push(summaryLines[i]!);
      used += summaryBytes[i]!;
      continue;
    }

    const rollupNow = buildRollupMarker(i);
    const rollupNowBytes = Buffer.byteLength(rollupNow, "utf8") + 1;
    if (used + rollupNowBytes <= safeBudget) {
      out.push(rollupNow);
      used += rollupNowBytes;
    } else {
      const shortRollup = `# [... ${hunks.length - i} hunk(s) omitted ...]`;
      if (used + Buffer.byteLength(shortRollup, "utf8") + 1 <= safeBudget) {
        out.push(shortRollup);
      }
    }
    break;
  }

  const joined = out.join("\n");
  return {
    text: Buffer.byteLength(joined, "utf8") <= safeBudget ? joined : clipUtf8PrefixBytes(joined, safeBudget),
    truncated: true,
  };
}

export interface TieredDiffResult {
  text: string;
  truncated: boolean;
  totalFilesCount: number;
  omittedFilesCount: number;
  collapsedLockfilesCount: number;
}

/**
 * Tiered fair per-file structural diff compactor:
 * - Returns full diff untouched when within `maxBytes`.
 * - Collapses noisy lockfiles / minified / snapshot diffs first.
 * - Prioritizes source code over tests/docs and distributes per-file budgets via max-min fairness
 *   so every changed file retains headers and `@@` hunk anchors instead of blind head/tail blackout.
 */
export function buildTieredDiffForPrompt(
  diffText: string,
  maxBytes: number,
  opts: { collapseLockfiles?: boolean; primaryWeight?: number } = {},
): TieredDiffResult {
  const raw = diffText ?? "";
  if (!raw.trim()) {
    return { text: "(no diff)", truncated: false, totalFilesCount: 0, omittedFilesCount: 0, collapsedLockfilesCount: 0 };
  }
  const sections = parseUnifiedDiffSections(raw);
  if (!sections || sections.length === 0) {
    const totalBytes = Buffer.byteLength(raw, "utf8");
    if (totalBytes <= maxBytes) {
      return { text: raw, truncated: false, totalFilesCount: 0, omittedFilesCount: 0, collapsedLockfilesCount: 0 };
    }
    const clipped = clipHeadTailUtf8(raw, Math.floor(maxBytes * 0.68), Math.floor(maxBytes * 0.28));
    return { text: clipped.text, truncated: clipped.truncated, totalFilesCount: 0, omittedFilesCount: 0, collapsedLockfilesCount: 0 };
  }

  if (Buffer.byteLength(raw, "utf8") <= maxBytes) {
    return { text: raw, truncated: false, totalFilesCount: sections.length, omittedFilesCount: 0, collapsedLockfilesCount: 0 };
  }

  const collapseLockfiles = opts.collapseLockfiles !== false;
  const rendered: string[] = Array.from<string>({ length: sections.length }).fill("");
  let collapsedLockfilesCount = 0;
  let fixedBytes = sections.length; // joining newlines
  const primary: ParsedDiffSection[] = [];
  const secondary: ParsedDiffSection[] = [];

  for (const sec of sections) {
    if (collapseLockfiles && sec.tier === 0) {
      const summary = `diff --git a/${sec.path} b/${sec.path}\n# [collapsed lock/generated file: +${sec.adds}/-${sec.dels} lines, ${sec.bytes} bytes]`;
      rendered[sec.index] = summary;
      fixedBytes += Buffer.byteLength(summary, "utf8");
      collapsedLockfilesCount += 1;
    } else if (sec.tier === 2) {
      secondary.push(sec);
    } else {
      primary.push(sec);
    }
  }

  const primaryNeed = primary.reduce((sum, s) => sum + s.bytes, 0);
  const secondaryNeed = secondary.reduce((sum, s) => sum + s.bytes, 0);
  const avail = Math.max(0, maxBytes - fixedBytes);
  let anyTruncated = collapsedLockfilesCount > 0;

  if (fixedBytes <= maxBytes && primaryNeed + secondaryNeed <= avail) {
    for (const sec of [...primary, ...secondary]) {
      rendered[sec.index] = sec.raw;
    }
  } else {
    const primaryWeight =
      typeof opts.primaryWeight === "number" && opts.primaryWeight > 0 && opts.primaryWeight <= 1
        ? opts.primaryWeight
        : 0.72;
    let primaryBudget = 0;
    let secondaryBudget = 0;
    if (primary.length > 0 && secondary.length > 0) {
      primaryBudget = Math.min(primaryNeed, Math.max(Math.floor(avail * primaryWeight), avail - secondaryNeed));
      secondaryBudget = Math.max(0, avail - primaryBudget);
    } else if (primary.length > 0) {
      primaryBudget = avail;
    } else {
      secondaryBudget = avail;
    }

    const primaryAlloc = maxMinFairAllocations(
      primary.map((s) => s.bytes),
      primaryBudget,
    );
    const secondaryAlloc = maxMinFairAllocations(
      secondary.map((s) => s.bytes),
      secondaryBudget,
    );

    for (let i = 0; i < primary.length; i++) {
      const sec = primary[i]!;
      const res = renderDiffSectionToBudget(sec, Math.max(240, primaryAlloc[i]!));
      rendered[sec.index] = res.text;
      if (res.truncated) anyTruncated = true;
    }
    for (let i = 0; i < secondary.length; i++) {
      const sec = secondary[i]!;
      const res = renderDiffSectionToBudget(sec, Math.max(200, secondaryAlloc[i]!));
      rendered[sec.index] = res.text;
      if (res.truncated) anyTruncated = true;
    }
  }

  // Hard ceiling guard for extremely high file counts where even per-file headers exceed maxBytes.
  let joined = rendered.join("\n");
  let omittedFilesCount = 0;
  if (Buffer.byteLength(joined, "utf8") > maxBytes) {
    const order = [
      ...primary.map((s) => s.index),
      ...secondary.map((s) => s.index),
      ...sections.filter((s) => collapseLockfiles && s.tier === 0).map((s) => s.index),
    ];
    const keptParts = new Map<number, string>();
    let used = 0;
    const noticeReserve = Math.min(200, Math.floor(maxBytes * 0.25));
    const hardCap = Math.max(0, maxBytes - noticeReserve);
    for (const idx of order) {
      const piece = rendered[idx]!;
      const sepBytes = keptParts.size > 0 ? 1 : 0;
      const b = Buffer.byteLength(piece, "utf8") + sepBytes;
      if (used + b <= hardCap) {
        keptParts.set(idx, piece);
        used += b;
      } else if (keptParts.size === 0 && hardCap > 0) {
        const clippedPiece = clipUtf8PrefixBytes(piece, hardCap);
        keptParts.set(idx, clippedPiece);
        used += Buffer.byteLength(clippedPiece, "utf8");
      } else {
        omittedFilesCount += 1;
      }
    }
    const finalParts: string[] = [];
    for (let i = 0; i < rendered.length; i++) {
      const kept = keptParts.get(i);
      if (kept !== undefined) finalParts.push(kept);
    }
    if (omittedFilesCount > 0) {
      const omittedNotice = `# [... ${omittedFilesCount} additional changed file(s) omitted to stay within diff budget; see Changed Files above and inspect files directly ...]`;
      const candidate = finalParts.length > 0 ? `${finalParts.join("\n")}\n${omittedNotice}` : omittedNotice;
      if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
        finalParts.push(omittedNotice);
      }
    }
    joined = finalParts.join("\n");
    if (Buffer.byteLength(joined, "utf8") > maxBytes) {
      joined = clipUtf8PrefixBytes(joined, maxBytes);
    }
    anyTruncated = true;
  }

  return {
    text: joined,
    truncated: anyTruncated,
    totalFilesCount: sections.length,
    omittedFilesCount,
    collapsedLockfilesCount,
  };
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
  projectRoot: string;
  codeRoot: string;
  task: TaskState;
  diffText: string;
  changedFiles: string[];
  changedFileDetails?: ChangedFile[];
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
  const hasIncrementalDiff = Boolean(isReReview && input.incrementalDiffText?.trim());
  const incrementalDiffResult = hasIncrementalDiff
    ? buildTieredDiffForPrompt(input.incrementalDiffText ?? "", 28_000)
    : null;
  // On re-reviews with incremental diff, keep cumulative diff compact (14KB) so the reviewer focuses on
  // the incremental delta and reads files on demand instead of ingesting 60KB of duplicated patches.
  const diffResult = buildTieredDiffForPrompt(input.diffText || "", hasIncrementalDiff ? 14_000 : 52_000);

  const userRequests = input.task.messages.filter(isUserRequest);
  const originalRequest = userRequests[0];
  // Exclude auto-generated review-fix batch prompts so re-reviews don't snowball old findings as scope creep.
  const recentClarifications = userRequests
    .slice(1)
    .filter((m) => !isGeneratedReviewFixPrompt(m.text) && !isGeneratedCheckFixPrompt(m.text));
  const recentRequests = recentClarifications
    .slice(-4)
    .map((m) => clipHeadTailUtf8(m.text, 3000, 2000).text);
  const checks = input.task.latestChecks;
  const previousOpenFindings = (input.task.latestReview?.findings ?? []).filter((f) => f.disposition !== "waived");
  const waivedFindings = collectWaivedReviewFindings(input.task);

  const entries: BuiltPromptSectionEntry[] = [
    makeSectionEntry(
      "review_role",
      "审查角色指令",
      0,
      [
        `You are an independent heterogeneous **Code Reviewer** inspecting Mangosteen task \`${input.task.id}\` ("${input.task.title}")${isReReview ? ` — **Re-review Round #${reviewRound}**` : ""}.`,
        `- Workspace: \`${input.codeRoot}\` (read-only: DO NOT modify repository files or leave background processes running).`,
        `- Focus on real bugs, regressions, security issues, and test validity with a concrete failure path. Avoid nitpicks and speculative micro-edge-cases.`,
        `- Severity & verdict calibration: \`block\` ONLY for \`high\` issues (data loss/corruption, security vulnerability, broken core flow, or definite regression); \`concern\` for actionable \`medium\` defects; \`pass\` when no \`high\` or material \`medium\` defect remains.`,
        `- Engineering proportionality: judge risks against the project's actual scope and threat model (do not escalate local single-user/reversible UX edge cases into distributed-transaction or adversarial threat models unless the task explicitly targets them). Prefer minimal, practical fixes over complex new subsystems.`,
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
  if (recentRequests.length) {
    entries.push(
      makeSectionEntry(
        "recent_requests",
        "近期澄清与修改要求",
        2,
        `### Recent User Clarifications and Fix Requests\n${recentRequests.join("\n\n---\n\n")}`,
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
  entries.push(formatChangedFilesSection(input.changedFiles, input.changedFileDetails, undefined, 7));
  if (incrementalDiffResult) {
    const sinceLabel = input.previousReviewedCommit ? ` (since \`${input.previousReviewedCommit.slice(0, 9)}\`)` : "";
    const incFiles = input.incrementalFiles ?? [];
    const incFilesHeader = incFiles.length > 0 ? `\nChanged since last review (${incFiles.length}): ${incFiles.slice(0, 30).map((f) => `\`${f}\``).join(", ")}${incFiles.length > 30 ? ` (+${incFiles.length - 30} more)` : ""}\n` : "";
    const incTruncated = Boolean(input.incrementalDiffTruncated || incrementalDiffResult.truncated);
    const inspectIncCmd = input.previousReviewedCommit
      ? `git diff ${input.previousReviewedCommit} -- <path>`
      : "git diff HEAD -- <path>";
    const incTruncationNote = incTruncated
      ? `\n> Note: Incremental diff was truncated; inspect omitted changes directly in \`${input.codeRoot}\` (e.g. \`${inspectIncCmd}\`).\n`
      : "";
    entries.push(
      makeSectionEntry(
        "incremental_diff",
        "自上次审查后的增量 Diff",
        7,
        `### Incremental Diff Since Last Review${sinceLabel}${incFilesHeader}${incTruncationNote}\n\`\`\`diff\n${incrementalDiffResult.text}\n\`\`\``,
        {
          rawBytes: Buffer.byteLength(input.incrementalDiffText || "", "utf8"),
          truncated: incTruncated,
        },
      ),
    );
  }
  const baseline = input.baselineHead ? ` (relative to \`${input.baselineHead}\`)` : "";
  const inspectDiffCmd = input.baselineHead ? `git diff ${input.baselineHead} -- <path>` : "git diff HEAD -- <path>";
  const reviewTruncationNote = diffResult.truncated
    ? `\n> Note: Large diff was compacted using tiered per-file budgets (${diffResult.totalFilesCount} file(s); headers and \`@@\` hunk signatures preserved). Inspect any omitted hunks directly in \`${input.codeRoot}\` (e.g. \`${inspectDiffCmd}\` or file reads) before finalizing your verdict.\n`
    : "";
  entries.push(
    makeSectionEntry(
      "worktree_diff",
      hasIncrementalDiff ? "累计 Worktree Diff（背景参考）" : "Worktree Diff",
      8,
      `### ${hasIncrementalDiff ? "Cumulative Worktree Diff (Background Context)" : "Worktree Diff"}${baseline}${reviewTruncationNote}\n\`\`\`diff\n${diffResult.text}\n\`\`\``,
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
  return finalizePromptSections(entries);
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

export function buildDeliverySummaryPromptWithMetrics(input: {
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
  const diffResult = buildTieredDiffForPrompt(input.diffText || "", 20_000, { primaryWeight: 0.85 });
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

  return finalizePromptSections(entries);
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
