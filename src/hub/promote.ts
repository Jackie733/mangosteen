import * as fs from "node:fs";
import * as path from "node:path";
import { attachmentFileName, copyAttachments, taskAttachmentsDir } from "../core/attachments.ts";
import {
  appendTaskMessage,
  createTask,
  createTaskWorktree,
  initProject,
  isGeneralWorkspace,
  isProjectInitialized,
  mutateTask,
  readTaskPlanMarkdown,
  readTaskState,
  saveTaskPlan,
  taskHandoffPath,
} from "../core/engine.ts";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteFile, canonicalRoot } from "../core/fs.ts";
import {
  MAX_ATTACHMENTS_PER_ITEM,
  MAX_ATTACHMENT_TOTAL_BYTES,
  type AttachmentMeta,
  type TaskState,
} from "../core/types.ts";
import { buildDeterministicCompaction, buildLivingHandoffMarkdown } from "./context_brief.ts";

export interface PromoteGeneralTaskInput {
  sourceRoot: string;
  sourceTaskId: string;
  targetRoot: string;
  title?: string;
  useWorktree?: boolean;
}

export interface PromoteGeneralTaskResult {
  task: TaskState;
  copiedPlan: boolean;
  copiedAttachmentsCount: number;
  hasSummary: boolean;
}

function collectExistingSourceAttachments(
  sourceRoot: string,
  sourceTask: TaskState,
): { selected: AttachmentMeta[]; skippedCount: number } {
  const dir = taskAttachmentsDir(sourceRoot, sourceTask.id);
  if (!fs.existsSync(dir)) return { selected: [], skippedCount: 0 };
  const byId = new Map<string, AttachmentMeta>();
  for (const att of sourceTask.attachments) {
    if (!byId.has(att.id)) byId.set(att.id, att);
  }
  for (const msg of sourceTask.messages) {
    for (const att of msg.attachments ?? []) {
      if (!byId.has(att.id)) byId.set(att.id, att);
    }
  }
  const available: AttachmentMeta[] = [];
  for (const att of byId.values()) {
    const fullPath = path.join(dir, attachmentFileName(att));
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      available.push(att);
    } catch {
      continue;
    }
  }
  if (available.length === 0) return { selected: [], skippedCount: 0 };

  // Prefer the most recent attachments within both count and total-byte budgets
  // so image-heavy general conversations stay promotable without failing mid-promotion.
  const newestFirst = [...available].sort((a, b) => b.addedAt - a.addedAt);
  const picked: AttachmentMeta[] = [];
  let totalBytes = 0;
  for (const att of newestFirst) {
    if (picked.length >= MAX_ATTACHMENTS_PER_ITEM) break;
    if (totalBytes + att.size > MAX_ATTACHMENT_TOTAL_BYTES) continue;
    picked.push(att);
    totalBytes += att.size;
  }
  const pickedIds = new Set(picked.map((a) => a.id));
  const selected = available.filter((a) => pickedIds.has(a.id));
  return { selected, skippedCount: available.length - selected.length };
}

/**
 * Promotes a general (non-project) conversation into a new task inside a target
 * project, carrying over plan.md, verified attachments, and a compacted handoff
 * archive so the very first engineering turn inherits prior discussion context.
 */
export async function promoteGeneralTaskToProject(
  input: PromoteGeneralTaskInput,
): Promise<PromoteGeneralTaskResult> {
  const sourceBase = canonicalRoot(input.sourceRoot);
  const targetBase = canonicalRoot(input.targetRoot);
  if (!isGeneralWorkspace(sourceBase)) {
    throw new MangosteenError("invalid_input", "仅支持从通用会话转入本地项目");
  }
  if (isGeneralWorkspace(targetBase)) {
    throw new MangosteenError("invalid_input", "目标项目不能是内置通用会话空间");
  }

  const sourceTask = readTaskState(sourceBase, input.sourceTaskId);
  const sourcePlan = readTaskPlanMarkdown(sourceBase, input.sourceTaskId);
  const { selected: sourceAttachments, skippedCount: skippedAttachmentsCount } =
    collectExistingSourceAttachments(sourceBase, sourceTask);

  if (!isProjectInitialized(targetBase)) {
    await initProject(targetBase, { privacyMode: "local" });
  }

  const useWorktree = input.useWorktree !== false;
  const created = await createTask(targetBase, {
    title: input.title?.trim() || sourceTask.title,
    mode: "auto",
    worktree: { enabled: useWorktree },
  });

  if (useWorktree) {
    await createTaskWorktree(targetBase, created.id).catch(() => {});
  }

  let copiedPlan = false;
  if (sourcePlan && sourcePlan.trim().length > 0) {
    await saveTaskPlan(targetBase, created.id, sourcePlan);
    copiedPlan = true;
  }

  let copiedAttachments: AttachmentMeta[] = [];
  if (sourceAttachments.length > 0) {
    copiedAttachments = copyAttachments(
      taskAttachmentsDir(sourceBase, sourceTask.id),
      sourceAttachments,
      taskAttachmentsDir(targetBase, created.id),
    );
  }

  const hasDiscussion = sourceTask.messages.length > 0 || Boolean(sourceTask.compactedSummary?.trim());
  let seededSummary: string | null = null;
  if (hasDiscussion) {
    const compacted = buildDeterministicCompaction({
      projectRoot: sourceBase,
      task: sourceTask,
    });
    seededSummary = `Inherited from general conversation "${sourceTask.title}" (${sourceTask.id}):\n\n${compacted.summary}`;
    try {
      const handoffMd = buildLivingHandoffMarkdown({
        projectRoot: sourceBase,
        task: sourceTask,
      });
      atomicWriteFile(taskHandoffPath(targetBase, created.id), handoffMd);
    } catch {
      // Handoff write is best-effort.
    }
  }

  if (seededSummary || copiedAttachments.length > 0) {
    await mutateTask(targetBase, created.id, undefined, (current) => ({
      state: {
        ...current,
        ...(seededSummary ? { compactedSummary: seededSummary } : {}),
        ...(copiedAttachments.length > 0 ? { attachments: copiedAttachments } : {}),
      },
    }));
  }

  const carryParts: string[] = [];
  if (copiedPlan) carryParts.push("含方案文档 plan.md");
  if (copiedAttachments.length > 0) carryParts.push(`${copiedAttachments.length} 个附件`);
  if (skippedAttachmentsCount > 0) carryParts.push(`跳过 ${skippedAttachmentsCount} 个超出大小预算的较早附件`);
  if (seededSummary) carryParts.push("讨论交接摘要");
  const detailNote = carryParts.length > 0 ? `（${carryParts.join(" · ")}）` : "";
  await appendTaskMessage(targetBase, created.id, {
    role: "system",
    text: `已从通用会话「${sourceTask.title}」转入本项目${detailNote}。继续发送消息即可基于前序讨论开始工作。`,
  });

  const finalTask = readTaskState(targetBase, created.id);
  return {
    task: finalTask,
    copiedPlan,
    copiedAttachmentsCount: copiedAttachments.length,
    hasSummary: Boolean(seededSummary),
  };
}
