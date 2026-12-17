import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { taskAttachmentsDir, attachmentFileName } from "../core/attachments.ts";
import { loadSkillPromptContent } from "../core/skills.ts";
import { readTaskPlanMarkdown, taskChecksDir, taskPlanPath } from "../core/task_store.ts";
import {
  type AttachmentMeta,
  type HandoffSectionMetric,
  type OutputLanguage,
  type ProjectAutomationConfig,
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
import {
  buildHotBriefEntries,
  computePlanHash,
  digestMessagesFairlyWithMetrics,
  shouldInlinePlan,
  sliceMessagesAfterCompaction,
  type BuiltPromptSectionEntry,
  type ExternalCodeChangeReport,
  type UpstreamBaseDriftReport,
  type WorkspaceSignalSummary,
} from "./context_brief.ts";

export interface BuiltPromptWithMetrics {
  prompt: string;
  sections: HandoffSectionMetric[];
  truncatedSections: string[];
}

function finalizePromptSections(entries: BuiltPromptSectionEntry[]): BuiltPromptWithMetrics {
  const sections: HandoffSectionMetric[] = [];
  const truncatedSections: string[] = [];
  for (const entry of entries) {
    const finalBytes = Buffer.byteLength(entry.text, "utf8");
    sections.push({
      key: entry.key,
      label: entry.label,
      priority: entry.priority,
      rawBytes: Math.max(entry.rawBytes, finalBytes),
      finalBytes,
      estTokens: Math.ceil(finalBytes / 4),
      truncated: entry.truncated,
    });
    if (entry.truncated) truncatedSections.push(entry.key);
  }
  return {
    prompt: entries.map((e) => e.text).join("\n\n"),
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

function buildRolePrefix(input: {
  taskId: string;
  codeRoot: string;
  planFile: string;
  mode: "auto" | "plan";
  workspaceKind?: WorkspaceKind;
  outputLanguage?: OutputLanguage;
  automation?: ProjectAutomationConfig;
  checks?: ProjectChecksConfig;
}): string {
  if (input.workspaceKind === "general") {
    if (input.mode === "plan") {
      return [
        `You are collaborating in Mangosteen general conversation \`${input.taskId}\` in **Plan / Document Mode** (not attached to a code repository).`,
        `- Focus on structured analysis, architecture, or specification drafting. Write or update the optional document at \`${input.planFile}\` when producing a concrete plan or spec.`,
        `- Do not modify files outside \`${input.planFile}\`.`,
        `- ${languageDirective(input.outputLanguage)}`,
      ].join("\n");
    }
    return [
      `You are an AI assistant in Mangosteen general conversation \`${input.taskId}\` (not attached to any code repository).`,
      `- Help the user discuss, research, analyze, write, or brainstorm naturally. Do not assume there is a codebase to inspect unless the user provides files, attachments, or explicit paths.`,
      `- A clean scratch directory is available at \`${input.codeRoot}\` if you need to run calculations, test snippets, or save temporary files.`,
      `- When generating images, charts, reports, or downloadable deliverables, save them in \`${input.codeRoot}\` (or use built-in image generation tools); Mangosteen automatically surfaces generated images inline and lists scratch files in the Files panel.`,
      `- ${languageDirective(input.outputLanguage)}`,
    ].join("\n");
  }
  if (input.mode === "plan") {
    return [
      `You are working inside Mangosteen task \`${input.taskId}\` in **Plan Mode**.`,
      `- Working directory: \`${input.codeRoot}\``,
      `- Project source and Git metadata are read-only. Do not modify source, run destructive commands, or run \`git push\`.`,
      `- Inspect the codebase as needed, align on requirements/architecture with the user, and write or update the optional plan document at \`${input.planFile}\` when producing a concrete plan.`,
      `- ${languageDirective(input.outputLanguage)}`,
    ].join("\n");
  }
  const autoCheckEnabled = input.automation?.autoCheck === true;
  const autoCheckCmds = autoCheckEnabled
    ? (input.checks?.commands ?? []).filter((c) => c.runOnAutoCheck !== false)
    : [];
  const verificationLine =
    autoCheckCmds.length > 0
      ? [
          `- Follow the user's intent naturally: if they ask to discuss or analyze without editing, do not edit files; if they ask to implement, refactor, or fix, make the code changes cleanly.`,
          `- Platform Auto-Check is enabled: right after a code-changing turn ends, Mangosteen automatically runs ${autoCheckCmds
            .map((c) => `\`${c.command}\`${c.matchPaths?.length ? ` (when matching ${c.matchPaths.join(", ")})` : ""}`)
            .join(", ")}${
            input.automation?.autoHeal !== false
              ? " and feeds failures back automatically for repair"
              : " (auto-heal is disabled, so failing checks stop for manual review)"
          }. During iteration, run only targeted tests/checks directly affected by your edits (or checks not covered above); avoid redundantly re-running the full auto-check commands right before finishing.`,
        ].join("\n")
      : `- Follow the user's intent naturally: if they ask to discuss or analyze without editing, do not edit files; if they ask to implement, refactor, or fix, make the code changes cleanly and run relevant checks/tests.`;
  return [
    `You are working inside Mangosteen task \`${input.taskId}\` in an isolated workspace.`,
    `- Working directory: \`${input.codeRoot}\``,
    verificationLine,
    `- Never run \`git push\`, never modify branches outside this worktree, and never touch \`.git/\` metadata directly.`,
    `- ${languageDirective(input.outputLanguage)}`,
  ].join("\n");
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
  automation?: ProjectAutomationConfig;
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

    // 3b. Upstream base branch drift notice (concise State Diff; never interrupts mid-turn).
    if (input.upstreamDrift && input.upstreamDrift.behindCommits > 0) {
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
    // first_run / fresh_handoff: static role prefix + Hot Brief.
    entries.push(
      makeSectionEntry(
        "role_prefix",
        "角色与工作区指令",
        0,
        buildRolePrefix({
          taskId: input.task.id,
          codeRoot: input.codeRoot,
          planFile,
          mode: input.mode,
          workspaceKind: input.workspaceKind,
          outputLanguage: input.outputLanguage,
          automation: input.automation,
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

  // Dynamic user message at the tail.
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

export function buildReviewPromptWithMetrics(input: {
  projectRoot: string;
  codeRoot: string;
  task: TaskState;
  diffText: string;
  changedFiles: string[];
  baselineHead: string | null;
  codeTreeHash: string | null;
  userFocus?: string;
  outputLanguage?: OutputLanguage;
}): BuiltPromptWithMetrics {
  const planContent = readTaskPlanMarkdown(input.projectRoot, input.task.id);
  const diffClipped = clipHeadTailUtf8(input.diffText || "(no diff)", 36_000, 16_000);
  const userRequests = input.task.messages.filter(isUserRequest);
  const originalRequest = userRequests[0];
  const recentRequests = userRequests
    .slice(Math.max(1, userRequests.length - 4))
    .map((m) => clipHeadTailUtf8(m.text, 3000, 2000).text);
  const checks = input.task.latestChecks;
  const previousFindings = input.task.latestReview?.findings;

  const entries: BuiltPromptSectionEntry[] = [
    makeSectionEntry(
      "review_role",
      "审查角色指令",
      0,
      [
        `You are an independent heterogeneous **Code Reviewer** inspecting Mangosteen task \`${input.task.id}\` ("${input.task.title}").`,
        `- Workspace: \`${input.codeRoot}\` (read-only: DO NOT modify repository files or leave background processes running).`,
        `- Focus on real bugs, regressions, security issues, missing edge cases, and test validity. Avoid nitpicks.`,
        `- Trace confirmed issues through related callers and edge cases. A pre-existing issue that this task does not make worse must not affect the verdict.`,
        ...(previousFindings?.length
          ? [`- Recheck previous findings against the current code. For each remaining finding, give a concrete condition and observable impact.`]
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
  if (previousFindings?.length) {
    entries.push(
      makeSectionEntry(
        "previous_findings",
        "上一轮审查项",
        5,
        `### Previous Findings to Recheck\n${previousFindings.map((f) => `- ${f.title}`).join("\n")}`,
      ),
    );
  }
  if (input.codeTreeHash && checks?.codeTreeHash === input.codeTreeHash) {
    entries.push(
      makeSectionEntry(
        "checks_snapshot",
        "当前快照 Checks 结果",
        6,
        `### Checks on This Code Snapshot (not proof of coverage)\n${checks.results
          .map((r) => `- ${r.name}: ${r.skipped ? "skipped" : r.cancelled ? "cancelled" : r.timedOut ? "timed_out" : r.passed ? "passed" : "failed"}`)
          .join("\n")}`,
      ),
    );
  }
  entries.push(
    makeSectionEntry(
      "changed_files",
      `变更文件清单 (${input.changedFiles.length})`,
      7,
      `### Changed Files (${input.changedFiles.length})\n${input.changedFiles.slice(0, 60).map((f) => `- \`${f}\``).join("\n") || "(none)"}`,
      { truncated: input.changedFiles.length > 60 },
    ),
  );
  const baseline = input.baselineHead ? ` (relative to \`${input.baselineHead}\`)` : "";
  entries.push(
    makeSectionEntry(
      "worktree_diff",
      "Worktree Diff",
      8,
      `### Worktree Diff${baseline}\n\`\`\`diff\n${diffClipped.text}\n\`\`\``,
      {
        rawBytes: Buffer.byteLength(input.diffText || "", "utf8"),
        truncated: diffClipped.truncated,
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
        "Provide a concise review in Markdown, followed by a fenced `mangosteen-review` JSON block:",
        "```mangosteen-review",
        JSON.stringify(
          {
            verdict: "pass | concern | block",
            summary: "One-line conclusion",
            findings: [
              {
                id: "F-1",
                severity: "high | medium | low",
                title: "Short issue title",
                detail: "Why it matters",
                files: ["path/to/file.ts"],
                suggestion: "How to fix",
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
        summary = sanitizeOutput(parsed.summary.trim(), 2000).text;
      }
      if (Array.isArray(parsed.findings)) {
        findings = parsed.findings
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .slice(0, 32)
          .map((item, idx) => ({
            id: typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 32) : `F-${idx + 1}`,
            severity:
              item.severity === "high" || item.severity === "medium" || item.severity === "low"
                ? item.severity
                : "medium",
            title: sanitizeOutput(String(item.title ?? "Review finding"), 300).text,
            ...(typeof item.detail === "string" && item.detail.trim()
              ? { detail: sanitizeOutput(item.detail.trim(), 2000).text }
              : {}),
            ...(Array.isArray(item.files)
              ? { files: item.files.filter((f): f is string => typeof f === "string").slice(0, 12) }
              : {}),
            ...(typeof item.suggestion === "string" && item.suggestion.trim()
              ? { suggestion: sanitizeOutput(item.suggestion.trim(), 1500).text }
              : {}),
          }));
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

  const markdown = raw.replace(blockRe, "").trim() || raw || "已完成代码审查。";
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
    const cleanedFirstLine = sanitizeOutput(firstLine.replace(/^#+\s*/, "").trim(), 400).text;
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
  diffStats?: TaskDiffStats;
  baselineHead: string | null;
  codeTreeHash: string | null;
  recentCommitSubjects?: string[];
  outputLanguage?: OutputLanguage;
}): BuiltPromptWithMetrics {
  const planContent = readTaskPlanMarkdown(input.projectRoot, input.task.id);
  const diffClipped = clipHeadTailUtf8(input.diffText || "(no diff)", 36_000, 16_000);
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
    entries.push(
      makeSectionEntry(
        "checks_snapshot",
        "当前快照 Checks 结果",
        4,
        `### Checks on This Code Snapshot (name/pass-fail only; do not invent commands)\n${checks.results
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

  const statsLine = input.diffStats
    ? `\n\nDiff stats: ${input.diffStats.filesChanged} file(s), +${input.diffStats.additions}/-${input.diffStats.deletions}`
    : "";
  entries.push(
    makeSectionEntry(
      "changed_files",
      `变更文件清单 (${input.changedFiles.length})`,
      6,
      `### Changed Files (${input.changedFiles.length})${statsLine}\n${input.changedFiles.slice(0, 60).map((f) => `- \`${f}\``).join("\n") || "(none)"}`,
      { truncated: input.changedFiles.length > 60 },
    ),
  );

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
  const truncationNote = diffClipped.truncated
    ? "\n> Note: middle diff hunks were omitted due to prompt size budget; use Changed Files and visible hunks accurately without inventing unseen details.\n"
    : "";
  entries.push(
    makeSectionEntry(
      "worktree_diff",
      "Worktree Diff",
      8,
      `### Worktree Diff${baseline}${truncationNote}\n\`\`\`diff\n${diffClipped.text}\n\`\`\``,
      {
        rawBytes: Buffer.byteLength(input.diffText || "", "utf8"),
        truncated: diffClipped.truncated,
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
  subject = subject.replace(/[。.]+$/, "").trim();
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

export function summarizeTraceSteps(events: readonly RunTraceEvent[]): TaskMessageStepSummary | undefined {
  let readFiles = 0;
  const editedSet = new Set<string>();
  let commandsRun = 0;
  let commandsFailed = 0;
  let totalTools = 0;
  let thinkingCount = 0;
  let thinkingMsTotal = 0;

  for (const ev of events) {
    if (ev.type === "thinking") {
      thinkingCount += 1;
      if (typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs > 0) {
        thinkingMsTotal += ev.durationMs;
      } else {
        thinkingMsTotal += 1500;
      }
    } else if (ev.type === "tool.start") {
      totalTools += 1;
      if (ev.category === "read" || ev.category === "search") {
        readFiles += 1;
      } else if (ev.category === "write") {
        for (const f of ev.filesTouched ?? []) editedSet.add(f);
      } else if (ev.category === "bash") {
        commandsRun += 1;
      }
    } else if (ev.type === "tool.end") {
      if (ev.category === "write") {
        for (const f of ev.filesTouched ?? []) editedSet.add(f);
      }
      if (ev.category === "bash" && ev.isError) {
        commandsFailed += 1;
      }
    }
  }

  if (totalTools === 0 && thinkingCount === 0) return undefined;
  return {
    ...(thinkingCount > 0 ? { thinkingMs: Math.round(thinkingMsTotal) } : {}),
    readFiles,
    editedFiles: Array.from(editedSet).slice(0, 20),
    commandsRun,
    commandsFailed,
    totalTools,
  };
}
