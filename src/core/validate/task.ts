import { MangosteenError } from "../errors.ts";
import { GIT_REMOTE_PROVIDERS, HARNESS_IDS } from "../types/project.ts";
import {
  REVIEW_CHECK_STATUSES,
  REVIEW_FINDING_DISPOSITIONS,
  REVIEW_FINDING_SEVERITIES,
  REVIEW_VERDICTS,
  type ReviewReport,
} from "../types/review.ts";
import {
  MAX_AGENT_RUNS,
  MAX_ATTACHMENTS_PER_ITEM,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_CAPTION_CHARS,
  MAX_ATTACHMENT_NAME_CHARS,
  MAX_QUEUED_TURNS,
  MAX_TASK_MESSAGES,
  SCHEMA_VERSION,
  type AttachmentMeta,
} from "../types/shared.ts";
import {
  CHECK_OUTCOMES,
  MAX_PASTE_BLOCKS,
  SLASH_COMMANDS,
  TASK_BRANCH_MODES,
  TASK_HANDOFF_ORIGIN_MODES,
  TASK_INTERACTION_MODES,
  TASK_STATUSES,
  TASK_TIERS,
  TASK_TITLE_SOURCES,
  TASK_WORKTREE_SETUP_STATUSES,
  type QueuedTurn,
  type SlashCommandKind,
  type TaskChecksSnapshot,
  type TaskConsultationReport,
  type TaskHandoffOrigin,
  type TaskHandoffTarget,
  type TaskIndexEntry,
  type TaskIndexFile,
  type TaskInteractionMode,
  type TaskMessage,
  type TaskPasteBlock,
  type TaskPromotionRecord,
  type TaskState,
  type TaskStatus,
  type TaskTier,
} from "../types/task.ts";
import { GIT_REF_RE, MAX_GIT_BRANCH_BYTES, MAX_GIT_REF_BYTES } from "./git.ts";
import { assertSafeExtensionKeys, isRecord, isSafeInt, isSafeText, SHA256_RE, TASK_ID_RE, TOKEN_ID_RE } from "./primitives.ts";
import { validateModelTarget } from "./project.ts";
import { validateAgentRunRecord, validateProviderSessions } from "./runs.ts";

export function validateAttachmentMeta(raw: unknown): AttachmentMeta {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "attachment 元数据必须是对象");
  assertSafeExtensionKeys(raw, "attachment");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !isSafeText(raw.name, MAX_ATTACHMENT_NAME_CHARS) ||
    !isSafeText(raw.mimeType, 120) ||
    !isSafeInt(raw.size, 0) ||
    raw.size > MAX_ATTACHMENT_BYTES ||
    typeof raw.sha256 !== "string" ||
    !SHA256_RE.test(raw.sha256) ||
    !isSafeInt(raw.addedAt, 0) ||
    (raw.source !== undefined && raw.source !== "user" && raw.source !== "assistant") ||
    (raw.caption !== undefined && !isSafeText(raw.caption, MAX_ATTACHMENT_CAPTION_CHARS, true))
  ) {
    throw new MangosteenError("corrupt_record", "attachment 元数据字段损坏");
  }
  return raw as unknown as AttachmentMeta;
}

export function validateReviewReport(raw: unknown): ReviewReport {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "reviewReport 必须是对象");
  assertSafeExtensionKeys(raw, "reviewReport");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !isSafeText(raw.reviewerHarness, 64) ||
    !isSafeText(raw.reviewerModel, 200) ||
    !(REVIEW_VERDICTS as readonly string[]).includes(String(raw.verdict)) ||
    !isSafeText(raw.summary, 4000) ||
    !isSafeText(raw.markdown, 256 * 1024, true) ||
    (raw.verificationNote !== undefined && !isSafeText(raw.verificationNote, 2000, true)) ||
    (raw.reviewedCodeTreeHash !== null &&
      raw.reviewedCodeTreeHash !== undefined &&
      !isSafeText(raw.reviewedCodeTreeHash, 128)) ||
    (raw.reviewedBaseBranchHead !== null &&
      raw.reviewedBaseBranchHead !== undefined &&
      !isSafeText(raw.reviewedBaseBranchHead, 128)) ||
    (raw.evidence !== undefined && (!isRecord(raw.evidence) ||
      !isSafeInt(raw.evidence.dispatchSeq, 1) ||
      typeof raw.evidence.baselineHead !== "string" || !GIT_REF_RE.test(raw.evidence.baselineHead) ||
      typeof raw.evidence.requirements !== "string" || !SHA256_RE.test(raw.evidence.requirements) ||
      typeof raw.evidence.scope !== "string" || !SHA256_RE.test(raw.evidence.scope) ||
      (raw.evidence.coverage !== "full" && raw.evidence.coverage !== "partial"))) ||
    !isSafeInt(raw.reviewedAt, 0)
  ) {
    throw new MangosteenError("corrupt_record", "reviewReport 字段损坏");
  }
  if (raw.findings !== undefined) {
    if (!Array.isArray(raw.findings) || raw.findings.length > 64) {
      throw new MangosteenError("corrupt_record", "reviewReport.findings 必须是数组");
    }
    for (const f of raw.findings) {
      if (
        !isRecord(f) ||
        !isSafeText(f.id, 64) ||
        !(REVIEW_FINDING_SEVERITIES as readonly string[]).includes(String(f.severity)) ||
        !isSafeText(f.title, 400) ||
        (f.disposition !== undefined &&
          !(REVIEW_FINDING_DISPOSITIONS as readonly string[]).includes(String(f.disposition))) ||
        (f.waivedReason !== undefined && !isSafeText(f.waivedReason, 400, true)) ||
        (f.waivedAt !== undefined && !isSafeInt(f.waivedAt, 0))
      ) {
        throw new MangosteenError("corrupt_record", "reviewReport.findings 项损坏");
      }
    }
  }
  if (raw.verifiedChecks !== undefined) {
    if (!Array.isArray(raw.verifiedChecks) || raw.verifiedChecks.length > 64) {
      throw new MangosteenError("corrupt_record", "reviewReport.verifiedChecks 必须是数组");
    }
    for (const c of raw.verifiedChecks) {
      if (
        !isRecord(c) ||
        !isSafeText(c.name, 200) ||
        !(REVIEW_CHECK_STATUSES as readonly string[]).includes(String(c.status))
      ) {
        throw new MangosteenError("corrupt_record", "reviewReport.verifiedChecks 项损坏");
      }
    }
  }
  return raw as unknown as ReviewReport;
}

export function validateConsultationReport(raw: unknown): TaskConsultationReport {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "consultation 必须是对象");
  assertSafeExtensionKeys(raw, "consultation");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !isSafeText(raw.oracleHarness, 64) ||
    !isSafeText(raw.oracleModel, 200) ||
    !isSafeText(raw.question, 32 * 1024, true) ||
    !isSafeText(raw.summary, 4000, true) ||
    !isSafeText(raw.markdown, 256 * 1024, true) ||
    (raw.consultedCodeTreeHash !== undefined &&
      raw.consultedCodeTreeHash !== null &&
      !isSafeText(raw.consultedCodeTreeHash, 128)) ||
    !isSafeInt(raw.consultedAt, 0)
  ) {
    throw new MangosteenError("corrupt_record", "consultation 字段损坏");
  }
  if (raw.recommendations !== undefined) {
    if (!Array.isArray(raw.recommendations) || raw.recommendations.length > 32) {
      throw new MangosteenError("corrupt_record", "consultation.recommendations 必须是数组");
    }
    for (const rec of raw.recommendations) {
      if (
        !isRecord(rec) ||
        !isSafeText(rec.id, 64) ||
        !isSafeText(rec.title, 400) ||
        (rec.detail !== undefined && !isSafeText(rec.detail, 4000, true)) ||
        (rec.files !== undefined &&
          (!Array.isArray(rec.files) ||
            rec.files.length > 16 ||
            !rec.files.every((f) => isSafeText(f, 512))))
      ) {
        throw new MangosteenError("corrupt_record", "consultation.recommendations 项损坏");
      }
      assertSafeExtensionKeys(rec, "consultation.recommendations");
    }
  }
  return raw as unknown as TaskConsultationReport;
}

export function validateTaskChecksSnapshot(raw: unknown): TaskChecksSnapshot {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "checksSnapshot 必须是对象");
  assertSafeExtensionKeys(raw, "checksSnapshot");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !isSafeInt(raw.ranAt, 0) ||
    (raw.codeTreeHash !== null && !isSafeText(raw.codeTreeHash, 128)) ||
    (raw.baseBranchHead !== undefined && raw.baseBranchHead !== null && !isSafeText(raw.baseBranchHead, 128)) ||
    typeof raw.allPassed !== "boolean" ||
    (raw.partial !== undefined && typeof raw.partial !== "boolean") ||
    (raw.applicableCount !== undefined && !isSafeInt(raw.applicableCount, 0)) ||
    !Array.isArray(raw.results)
  ) {
    throw new MangosteenError("corrupt_record", "checksSnapshot 字段损坏");
  }
  for (const item of raw.results) {
    if (
      !isRecord(item) ||
      (item.outcome !== undefined && !(CHECK_OUTCOMES as readonly string[]).includes(String(item.outcome))) ||
      (item.reusedFromRun !== undefined && typeof item.reusedFromRun !== "boolean")
    ) {
      throw new MangosteenError("corrupt_record", "checksSnapshot.results 项损坏");
    }
  }
  return raw as unknown as TaskChecksSnapshot;
}

function validatePasteBlocks(raw: unknown, textLength: number, label: string): TaskPasteBlock[] {
  if (!Array.isArray(raw) || raw.length > MAX_PASTE_BLOCKS) {
    throw new MangosteenError("corrupt_record", `${label}.pasteBlocks 损坏`);
  }
  let prevEnd = 0;
  for (const item of raw) {
    if (
      !isRecord(item) ||
      !isSafeInt(item.start, 0) ||
      !isSafeInt(item.end, 1) ||
      !isSafeInt(item.lineCount, 1) ||
      item.start >= item.end ||
      item.end > textLength ||
      item.start < prevEnd ||
      (item.kind !== undefined && item.kind !== "code" && item.kind !== "text")
    ) {
      throw new MangosteenError("corrupt_record", `${label}.pasteBlocks 项损坏`);
    }
    prevEnd = item.end;
  }
  return raw as unknown as TaskPasteBlock[];
}

export function validateTaskMessage(raw: unknown): TaskMessage {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "taskMessage 必须是对象");
  assertSafeExtensionKeys(raw, "taskMessage");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !["user", "assistant", "reviewer", "system"].includes(String(raw.role)) ||
    !isSafeInt(raw.at, 0) ||
    !isSafeText(raw.text, 512 * 1024, true)
  ) {
    throw new MangosteenError("corrupt_record", "taskMessage 字段损坏");
  }
  if (raw.attachments !== undefined) {
    if (!Array.isArray(raw.attachments) || raw.attachments.length > MAX_ATTACHMENTS_PER_ITEM) {
      throw new MangosteenError("corrupt_record", "taskMessage.attachments 损坏");
    }
    raw.attachments.forEach(validateAttachmentMeta);
  }
  if (raw.pasteBlocks !== undefined) {
    validatePasteBlocks(raw.pasteBlocks, String(raw.text).length, "taskMessage");
  }
  if (raw.checkpoint !== undefined) {
    if (!isRecord(raw.checkpoint)) {
      throw new MangosteenError("corrupt_record", "taskMessage.checkpoint 必须是对象");
    }
    assertSafeExtensionKeys(raw.checkpoint, "taskMessage.checkpoint");
    const cp = raw.checkpoint;
    if (
      !isSafeInt(cp.capturedAt, 0) ||
      (cp.gitCommit !== undefined && cp.gitCommit !== null && (typeof cp.gitCommit !== "string" || !GIT_REF_RE.test(cp.gitCommit))) ||
      (cp.baseHead !== undefined && cp.baseHead !== null && (typeof cp.baseHead !== "string" || !GIT_REF_RE.test(cp.baseHead))) ||
      (cp.worktreeBaseHead !== undefined &&
        cp.worktreeBaseHead !== null &&
        (typeof cp.worktreeBaseHead !== "string" || !GIT_REF_RE.test(cp.worktreeBaseHead))) ||
      (cp.indexTree !== undefined && cp.indexTree !== null && (typeof cp.indexTree !== "string" || !GIT_REF_RE.test(cp.indexTree))) ||
      (cp.refName !== undefined && cp.refName !== null && !isSafeText(cp.refName, 200)) ||
      (cp.codeTreeHash !== undefined && cp.codeTreeHash !== null && !isSafeText(cp.codeTreeHash, 128)) ||
      (cp.planHash !== undefined && cp.planHash !== null && (typeof cp.planHash !== "string" || !SHA256_RE.test(cp.planHash)))
    ) {
      throw new MangosteenError("corrupt_record", "taskMessage.checkpoint 字段损坏");
    }
  }
  if (raw.delegation !== undefined) {
    const d = raw.delegation;
    const token = (value: unknown) => typeof value === "string" && TOKEN_ID_RE.test(value);
    if (!isRecord(d) || !token(raw.runId) || !token(d.delegatedByRunId) || !token(d.sourceMessageId) ||
        (d.kind !== "review" && d.kind !== "research") ||
        (typeof d.status !== "string" || !["running", "succeeded", "failed", "cancelled"].includes(d.status)) ||
        !isSafeInt(d.dispatchSeq, 1) || typeof d.tree !== "string" || !SHA256_RE.test(d.tree) ||
        ![d.commit, d.tip, d.baseline].every(v => typeof v === "string" && GIT_REF_RE.test(v)) ||
        !Array.isArray(d.files) || !d.files.length || d.files.length > 8 || !d.files.every(f => isSafeText(f, 512)) ||
        !isSafeText(d.objective, 1000) || (d.evidence !== undefined && !isSafeText(d.evidence, 8000)) ||
        (d.decision !== undefined && !isSafeText(d.decision, 500)) ||
        (d.deliveredToRunId !== undefined && (!token(d.deliveredToRunId) || d.status !== "succeeded")) ||
        (d.deliveryAttemptRunId !== undefined && (!token(d.deliveryAttemptRunId) || d.status !== "succeeded")) ||
        (d.hubPid !== undefined && !isSafeInt(d.hubPid, 1)) ||
        (d.hubBootId !== undefined && !token(d.hubBootId)) ||
        (d.needsVerification !== undefined && typeof d.needsVerification !== "boolean") ||
        (d.kind === "review" && d.status === "succeeded"
          ? raw.role !== "reviewer" || !isRecord(raw.reviewReport) || !isRecord(raw.reviewReport.evidence) ||
            raw.reviewReport.evidence.coverage !== "partial" || raw.reviewReport.reviewedCodeTreeHash !== d.tree
          : raw.role !== "system" || raw.reviewReport !== undefined)) {
      throw new MangosteenError("corrupt_record", "只读委派记录损坏");
    }
  }
  if (raw.reviewReport !== undefined) validateReviewReport(raw.reviewReport);
  if (raw.consultation !== undefined) validateConsultationReport(raw.consultation);
  if (raw.checksSnapshot !== undefined) validateTaskChecksSnapshot(raw.checksSnapshot);
  if (raw.questions !== undefined) validateMessageQuestions(raw.questions, "taskMessage.questions");
  if (raw.blocks !== undefined) validateMessageBlocks(raw.blocks, "taskMessage.blocks");
  return raw as unknown as TaskMessage;
}

function validateMessageStepSummary(raw: unknown, label: string): void {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", `${label} 必须是对象`);
  assertSafeExtensionKeys(raw, label);
  if (
    !isSafeInt(raw.readFiles, 0) ||
    !isSafeInt(raw.commandsRun, 0) ||
    !isSafeInt(raw.commandsFailed, 0) ||
    !isSafeInt(raw.totalTools, 0) ||
    !Array.isArray(raw.editedFiles) ||
    raw.editedFiles.length > 500 ||
    (raw.thinkingMs !== undefined && !isSafeInt(raw.thinkingMs, 0)) ||
    (raw.editedFilesCount !== undefined && !isSafeInt(raw.editedFilesCount, 0))
  ) {
    throw new MangosteenError("corrupt_record", `${label} 字段损坏`);
  }
  for (const file of raw.editedFiles) {
    if (!isSafeText(file, 1024)) {
      throw new MangosteenError("corrupt_record", `${label}.editedFiles 项损坏`);
    }
  }
}

export const MAX_MESSAGE_BLOCKS = 128;

export function validateMessageBlocks(raw: unknown, label: string): void {
  if (!Array.isArray(raw) || raw.length > MAX_MESSAGE_BLOCKS) {
    throw new MangosteenError("corrupt_record", `${label} 必须是长度不超过 ${MAX_MESSAGE_BLOCKS} 的数组`);
  }
  for (const block of raw) {
    if (!isRecord(block)) {
      throw new MangosteenError("corrupt_record", `${label} 项必须是对象`);
    }
    assertSafeExtensionKeys(block, label);
    if (block.kind === "steps") {
      validateMessageStepSummary(block.summary, `${label}.summary`);
    } else if (block.kind === "prose") {
      if (
        !isSafeText(block.text, 512 * 1024, true) ||
        (block.commentary !== undefined && typeof block.commentary !== "boolean")
      ) {
        throw new MangosteenError("corrupt_record", `${label}.text 损坏`);
      }
    } else if (block.kind === "question") {
      if (
        !isSafeText(block.callId, 256) ||
        !isSafeText(block.title, 4096) ||
        (block.answerSummary !== undefined && !isSafeText(block.answerSummary, 64 * 1024, true)) ||
        (block.durationMs !== undefined && !isSafeInt(block.durationMs, 0))
      ) {
        throw new MangosteenError("corrupt_record", `${label}.question 字段损坏`);
      }
    } else {
      throw new MangosteenError("corrupt_record", `${label}.kind 非法`);
    }
  }
}

const ELICITATION_FIELD_KINDS = new Set(["single_select", "multi_select", "text", "number", "boolean"]);

function validateMessageQuestions(raw: unknown, label: string): void {
  if (!Array.isArray(raw) || raw.length > 24) {
    throw new MangosteenError("corrupt_record", `${label} 必须是长度不超过 24 的数组`);
  }
  for (const field of raw) {
    if (!isRecord(field)) {
      throw new MangosteenError("corrupt_record", `${label} 项必须是对象`);
    }
    assertSafeExtensionKeys(field, label);
    if (
      !isSafeText(field.key, 128) ||
      typeof field.kind !== "string" ||
      !ELICITATION_FIELD_KINDS.has(field.kind) ||
      !isSafeText(field.title, 4096) ||
      typeof field.required !== "boolean" ||
      (field.header !== undefined && !isSafeText(field.header, 256, true)) ||
      (field.description !== undefined && !isSafeText(field.description, 4096, true)) ||
      (field.customFieldKey !== undefined && !isSafeText(field.customFieldKey, 160)) ||
      (field.customPlaceholder !== undefined && !isSafeText(field.customPlaceholder, 512, true)) ||
      (field.customReplacesSelection !== undefined && typeof field.customReplacesSelection !== "boolean") ||
      (field.secret !== undefined && typeof field.secret !== "boolean") ||
      (field.format !== undefined && !isSafeText(field.format, 64)) ||
      (field.minLength !== undefined && !isSafeInt(field.minLength, 0)) ||
      (field.maxLength !== undefined && !isSafeInt(field.maxLength, 0)) ||
      (field.minItems !== undefined && !isSafeInt(field.minItems, 0)) ||
      (field.maxItems !== undefined && !isSafeInt(field.maxItems, 0)) ||
      (field.minimum !== undefined && (typeof field.minimum !== "number" || !Number.isFinite(field.minimum))) ||
      (field.maximum !== undefined && (typeof field.maximum !== "number" || !Number.isFinite(field.maximum))) ||
      (field.integer !== undefined && typeof field.integer !== "boolean")
    ) {
      throw new MangosteenError("corrupt_record", `${label} 字段损坏`);
    }
    if (field.options !== undefined) {
      if (!Array.isArray(field.options) || field.options.length > 64) {
        throw new MangosteenError("corrupt_record", `${label}.options 损坏`);
      }
      for (const opt of field.options) {
        if (!isRecord(opt)) {
          throw new MangosteenError("corrupt_record", `${label}.options 项必须是对象`);
        }
        assertSafeExtensionKeys(opt, `${label}.options`);
        if (
          !isSafeText(opt.value, 2048) ||
          !isSafeText(opt.label, 2048) ||
          (opt.description !== undefined && !isSafeText(opt.description, 4096, true)) ||
          (opt.recommended !== undefined && typeof opt.recommended !== "boolean")
        ) {
          throw new MangosteenError("corrupt_record", `${label}.options 项字段损坏`);
        }
      }
    }
  }
}

export function validateQueuedTurn(raw: unknown): QueuedTurn {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "queuedTurn 必须是对象");
  assertSafeExtensionKeys(raw, "queuedTurn");
  if (
    typeof raw.id !== "string" ||
    !TOKEN_ID_RE.test(raw.id) ||
    !isSafeInt(raw.createdAt, 0) ||
    !isSafeText(raw.text, 256 * 1024, true) ||
    !(TASK_INTERACTION_MODES as readonly string[]).includes(String(raw.mode))
  ) {
    throw new MangosteenError("corrupt_record", "queuedTurn 字段损坏");
  }
  let normalizedRunnerOverride: QueuedTurn["runnerOverride"] | undefined;
  let dropStaleRunnerOverride = false;
  if (raw.runnerOverride !== undefined) {
    const rawTarget = raw.runnerOverride;
    if (
      isRecord(rawTarget) &&
      typeof rawTarget.harness === "string" &&
      isSafeText(rawTarget.harness.trim(), 64) &&
      !(HARNESS_IDS as readonly string[]).includes(rawTarget.harness.trim())
    ) {
      assertSafeExtensionKeys(rawTarget, "queuedTurn.runnerOverride");
      // Drop retired harness overrides instead of failing task load.
      dropStaleRunnerOverride = true;
    } else {
      normalizedRunnerOverride = validateModelTarget(rawTarget, "queuedTurn.runnerOverride");
    }
  }
  if (raw.pasteBlocks !== undefined) {
    validatePasteBlocks(raw.pasteBlocks, String(raw.text).length, "queuedTurn");
  }
  if (raw.slashCommand !== undefined && !(SLASH_COMMANDS as readonly string[]).includes(String(raw.slashCommand))) {
    throw new MangosteenError("corrupt_record", "queuedTurn.slashCommand 无效");
  }
  if (dropStaleRunnerOverride) {
    const copy = { ...(raw as Record<string, unknown>) };
    delete copy.runnerOverride;
    return copy as unknown as QueuedTurn;
  }
  if (normalizedRunnerOverride !== undefined) {
    return { ...(raw as unknown as QueuedTurn), runnerOverride: normalizedRunnerOverride };
  }
  return raw as unknown as QueuedTurn;
}

export function validateTaskPromotionRecord(raw: unknown): TaskPromotionRecord {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "promotedTo 条目必须是对象");
  assertSafeExtensionKeys(raw, "promotedTo");
  if (
    !isSafeText(raw.projectId, 256) ||
    !isSafeText(raw.projectName, 256) ||
    typeof raw.taskId !== "string" ||
    !TASK_ID_RE.test(raw.taskId) ||
    !isSafeText(raw.taskTitle, 256) ||
    !isSafeInt(raw.promotedAt, 0) ||
    (raw.profileId !== undefined && !isSafeText(raw.profileId, 128))
  ) {
    throw new MangosteenError("corrupt_record", "task.json promotedTo 条目损坏");
  }
  return raw as unknown as TaskPromotionRecord;
}

export function validateTaskHandoffOrigin(raw: unknown): TaskHandoffOrigin {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "handedOffFrom 必须是对象");
  assertSafeExtensionKeys(raw, "handedOffFrom");
  if (
    typeof raw.taskId !== "string" ||
    !TASK_ID_RE.test(raw.taskId) ||
    !isSafeText(raw.taskTitle, 256) ||
    (raw.branch !== undefined && raw.branch !== null && !isSafeText(raw.branch, MAX_GIT_BRANCH_BYTES)) ||
    !isSafeInt(raw.handedOffAt, 0) ||
    !(TASK_HANDOFF_ORIGIN_MODES as readonly string[]).includes(String(raw.originMode))
  ) {
    throw new MangosteenError("corrupt_record", "task.json handedOffFrom 字段损坏");
  }
  return raw as unknown as TaskHandoffOrigin;
}

export function validateTaskHandoffTarget(raw: unknown): TaskHandoffTarget {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "handedOffTo 条目必须是对象");
  assertSafeExtensionKeys(raw, "handedOffTo");
  if (
    typeof raw.taskId !== "string" ||
    !TASK_ID_RE.test(raw.taskId) ||
    !isSafeText(raw.taskTitle, 256) ||
    !isSafeInt(raw.handedOffAt, 0)
  ) {
    throw new MangosteenError("corrupt_record", "task.json handedOffTo 条目损坏");
  }
  return raw as unknown as TaskHandoffTarget;
}

export function validateTaskState(raw: unknown): TaskState {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "task.json 必须是对象");
  assertSafeExtensionKeys(raw, "task.json");
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new MangosteenError(
      "schema_mismatch",
      `不支持的 task.json schemaVersion: ${String(raw.schemaVersion)}（当前需要 v${SCHEMA_VERSION}）`,
    );
  }
  if (
    typeof raw.id !== "string" ||
    !TASK_ID_RE.test(raw.id) ||
    !isSafeText(raw.title, 256) ||
    !(TASK_STATUSES as readonly string[]).includes(String(raw.status)) ||
    !isSafeInt(raw.revision, 1) ||
    !(TASK_INTERACTION_MODES as readonly string[]).includes(String(raw.mode)) ||
    !(TASK_TIERS as readonly string[]).includes(String(raw.tier)) ||
    !isRecord(raw.worktree) ||
    typeof raw.worktree.enabled !== "boolean" ||
    !Array.isArray(raw.messages) ||
    raw.messages.length > MAX_TASK_MESSAGES ||
    !Array.isArray(raw.queuedTurns) ||
    raw.queuedTurns.length > MAX_QUEUED_TURNS ||
    !Array.isArray(raw.runs) ||
    raw.runs.length > MAX_AGENT_RUNS ||
    !Array.isArray(raw.attachments) ||
    !isSafeInt(raw.createdAt, 0) ||
    !isSafeInt(raw.updatedAt, 0)
  ) {
    throw new MangosteenError("corrupt_record", "task.json 字段损坏或缺失");
  }
  if (
    raw.titleSource !== undefined &&
    !(TASK_TITLE_SOURCES as readonly string[]).includes(String(raw.titleSource))
  ) {
    throw new MangosteenError("corrupt_record", "task.json titleSource 字段损坏");
  }
  if (
    raw.worktree.branchMode !== undefined &&
    !(TASK_BRANCH_MODES as readonly string[]).includes(String(raw.worktree.branchMode))
  ) {
    throw new MangosteenError("corrupt_record", "task.json worktree.branchMode 字段损坏");
  }
  if (raw.worktree.branchOwned !== undefined && typeof raw.worktree.branchOwned !== "boolean") {
    throw new MangosteenError("corrupt_record", "task.json worktree.branchOwned 字段损坏");
  }
  if (
    raw.worktree.baseRef !== undefined &&
    raw.worktree.baseRef !== null &&
    !isSafeText(raw.worktree.baseRef, MAX_GIT_REF_BYTES)
  ) {
    throw new MangosteenError("corrupt_record", "task.json worktree.baseRef 字段损坏");
  }
  if (
    raw.worktree.setupStatus !== undefined &&
    !(TASK_WORKTREE_SETUP_STATUSES as readonly string[]).includes(String(raw.worktree.setupStatus))
  ) {
    throw new MangosteenError("corrupt_record", "task.json worktree.setupStatus 字段损坏");
  }
  raw.messages.forEach(validateTaskMessage);
  const queuedTurns = raw.queuedTurns.map(validateQueuedTurn);
  raw.runs.forEach(validateAgentRunRecord);
  raw.attachments.forEach(validateAttachmentMeta);
  validateProviderSessions(raw.providerSessions ?? {});
  if (raw.pinned !== undefined && typeof raw.pinned !== "boolean") {
    throw new MangosteenError("corrupt_record", "task.json pinned 字段损坏");
  }
  if (raw.nextDispatchSeq !== undefined && !isSafeInt(raw.nextDispatchSeq, 0)) {
    throw new MangosteenError("corrupt_record", "task.json nextDispatchSeq 字段损坏");
  }
  if (
    raw.compactedUpToMessageId !== undefined &&
    raw.compactedUpToMessageId !== null &&
    !isSafeText(raw.compactedUpToMessageId, 128)
  ) {
    throw new MangosteenError("corrupt_record", "task.json compactedUpToMessageId 字段损坏");
  }
  if (raw.compactedFiles !== undefined && raw.compactedFiles !== null) {
    if (
      !isRecord(raw.compactedFiles) ||
      !Array.isArray(raw.compactedFiles.modified) ||
      !Array.isArray(raw.compactedFiles.read) ||
      raw.compactedFiles.modified.length > 200 ||
      raw.compactedFiles.read.length > 200 ||
      !raw.compactedFiles.modified.every((p) => isSafeText(p, 512)) ||
      !raw.compactedFiles.read.every((p) => isSafeText(p, 512))
    ) {
      throw new MangosteenError("corrupt_record", "task.json compactedFiles 字段损坏");
    }
  }
  if (raw.promotedTo !== undefined) {
    if (!Array.isArray(raw.promotedTo) || raw.promotedTo.length > 100) {
      throw new MangosteenError("corrupt_record", "task.json promotedTo 字段损坏");
    }
    raw.promotedTo.forEach(validateTaskPromotionRecord);
  }
  if (raw.handedOffFrom !== undefined) {
    validateTaskHandoffOrigin(raw.handedOffFrom);
  }
  if (raw.handedOffTo !== undefined) {
    if (!Array.isArray(raw.handedOffTo) || raw.handedOffTo.length > 50) {
      throw new MangosteenError("corrupt_record", "task.json handedOffTo 字段损坏");
    }
    raw.handedOffTo.forEach(validateTaskHandoffTarget);
  }
  if (raw.latestChecks !== null && raw.latestChecks !== undefined) {
    validateTaskChecksSnapshot(raw.latestChecks);
  }
  if (raw.latestReview !== null && raw.latestReview !== undefined) {
    validateReviewReport(raw.latestReview);
  }
  const { permissionMode: _legacyPermissionMode, ...state } = raw;
  return {
    ...(state as unknown as TaskState),
    queuedTurns,
    status: raw.status as TaskStatus,
    mode: raw.mode as TaskInteractionMode,
    tier: raw.tier as TaskTier,
    providerSessions: (raw.providerSessions ?? {}) as TaskState["providerSessions"],
  };
}

const PR_SUMMARY_STATES = ["open", "merged", "closed"] as const;
const PR_CI_STATUSES = ["pending", "success", "failure", "neutral"] as const;

function isValidTaskPrSummary(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (!isRecord(raw)) return false;
  return (
    (GIT_REMOTE_PROVIDERS as readonly string[]).includes(String(raw.provider)) &&
    isSafeInt(raw.number, 1) &&
    isSafeText(raw.url, 2048) &&
    (PR_SUMMARY_STATES as readonly string[]).includes(String(raw.state)) &&
    (raw.ciStatus === undefined ||
      raw.ciStatus === null ||
      (PR_CI_STATUSES as readonly string[]).includes(String(raw.ciStatus)))
  );
}

export function validateTaskIndex(raw: unknown): TaskIndexFile {
  if (!isRecord(raw)) throw new MangosteenError("corrupt_record", "tasks/index.json 必须是对象");
  assertSafeExtensionKeys(raw, "tasks/index.json");
  if (raw.schemaVersion !== SCHEMA_VERSION || !Array.isArray(raw.tasks)) {
    throw new MangosteenError("corrupt_record", "tasks/index.json 版本或结构不合法");
  }
  const tasks: TaskIndexEntry[] = [];
  for (const item of raw.tasks) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      !TASK_ID_RE.test(item.id) ||
      !isSafeText(item.title, 256) ||
      (item.pinned !== undefined && typeof item.pinned !== "boolean") ||
      (item.mode !== undefined && item.mode !== "auto" && item.mode !== "plan") ||
      (item.baseBranch !== undefined && item.baseBranch !== null && !isSafeText(item.baseBranch, MAX_GIT_BRANCH_BYTES)) ||
      (item.branchMode !== undefined && !(TASK_BRANCH_MODES as readonly string[]).includes(String(item.branchMode))) ||
      (item.hasPendingQuestions !== undefined && typeof item.hasPendingQuestions !== "boolean") ||
      (item.hasUndeliveredChanges !== undefined && typeof item.hasUndeliveredChanges !== "boolean") ||
      (item.observedCodeTreeHash !== undefined &&
        item.observedCodeTreeHash !== null &&
        !isSafeText(item.observedCodeTreeHash, 128)) ||
      (item.observedBaselineHead != null && !isSafeText(item.observedBaselineHead, 128)) ||
      (item.observedBaseBranchHead !== undefined &&
        item.observedBaseBranchHead !== null &&
        !isSafeText(item.observedBaseBranchHead, 128)) ||
      !isValidTaskPrSummary(item.pr)
    ) {
      throw new MangosteenError("corrupt_record", "tasks/index.json 条目损坏");
    }
    tasks.push(item as unknown as TaskIndexEntry);
  }
  return { schemaVersion: SCHEMA_VERSION, tasks };
}

export function isSlashCommand(raw: string): raw is SlashCommandKind {
  return (SLASH_COMMANDS as readonly string[]).includes(raw);
}
