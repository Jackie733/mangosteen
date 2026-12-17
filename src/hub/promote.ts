import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  attachmentFileName,
  copyAttachments,
  normalizeAttachmentCaption,
  taskAttachmentsDir,
  validateStagedAttachmentIds,
} from "../core/attachments.ts";
import {
  appendTaskMessage,
  claimTaskAttachments,
  cleanupTaskWorktree,
  createTask,
  createTaskWorktree,
  deleteTask,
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
  type AttachmentSource,
  type BranchRefSource,
  type TaskBranchMode,
  type TaskState,
} from "../core/types.ts";
import { checkoutMainWorkspaceBranch, readCurrentGitBranch } from "../core/git.ts";
import { revParseCommit } from "../core/git/commands.ts";
import { buildDeterministicCompaction, buildLivingHandoffMarkdown } from "./context_brief.ts";

export interface PromoteGeneralTaskInput {
  sourceRoot: string;
  sourceTaskId: string;
  targetRoot: string;
  title?: string;
  useWorktree?: boolean;
  branchMode?: TaskBranchMode;
  branch?: string;
  branchSource?: BranchRefSource;
  baseBranch?: string;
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

export interface PromotedAttachmentPayload {
  meta: AttachmentMeta;
  fullPath: string;
}

export interface GeneralTaskPromoteBundle {
  sourceTask: TaskState;
  title: string;
  planMarkdown: string | null;
  compactedSummary: string | null;
  handoffMarkdown: string | null;
  attachments: PromotedAttachmentPayload[];
  skippedAttachmentsCount: number;
  systemNotice: string;
}

export interface PromotedAttachmentMetadataOverride {
  stagedId: string;
  source?: AttachmentSource;
  caption?: string;
}

export interface ImportPromotedTaskInput {
  targetRoot: string;
  title: string;
  useWorktree?: boolean;
  branchMode?: TaskBranchMode;
  branch?: string;
  branchSource?: BranchRefSource;
  baseBranch?: string;
  planMarkdown?: string | null;
  compactedSummary?: string | null;
  handoffMarkdown?: string | null;
  stagedAttachmentIds?: string[];
  attachmentMetadata?: PromotedAttachmentMetadataOverride[];
  systemNotice?: string;
}

/**
 * Reads a source attachment file for cross-node promotion after verifying it is a
 * regular non-symlink file whose size and SHA-256 digest match the recorded metadata.
 */
export function readVerifiedPromotedAttachmentBytes(item: PromotedAttachmentPayload): Buffer {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(item.fullPath);
  } catch {
    throw new MangosteenError("not_found", `源附件文件缺失: ${item.meta.name}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new MangosteenError("invalid_input", `源附件不是普通文件: ${item.meta.name}`);
  }
  const bytes = fs.readFileSync(item.fullPath);
  if (bytes.length !== item.meta.size) {
    throw new MangosteenError("corrupt_record", `源附件大小校验失败: ${item.meta.name}`);
  }
  const actualSha = createHash("sha256").update(bytes).digest("hex");
  if (actualSha !== item.meta.sha256) {
    throw new MangosteenError("corrupt_record", `源附件完整性校验失败: ${item.meta.name}`);
  }
  return bytes;
}

/**
 * Extracts plan, compacted summary, handoff archive, and verified attachment paths
 * from a general conversation so it can be promoted either locally or over a node tunnel.
 */
export function prepareGeneralTaskPromoteBundle(input: {
  sourceRoot: string;
  sourceTaskId: string;
  title?: string;
}): GeneralTaskPromoteBundle {
  const sourceBase = canonicalRoot(input.sourceRoot);
  if (!isGeneralWorkspace(sourceBase)) {
    throw new MangosteenError("invalid_input", "仅支持从通用会话转入项目");
  }
  const sourceTask = readTaskState(sourceBase, input.sourceTaskId);
  const sourcePlan = readTaskPlanMarkdown(sourceBase, input.sourceTaskId);
  const { selected: sourceAttachments, skippedCount: skippedAttachmentsCount } =
    collectExistingSourceAttachments(sourceBase, sourceTask);
  const sourceDir = taskAttachmentsDir(sourceBase, sourceTask.id);
  const attachments: PromotedAttachmentPayload[] = sourceAttachments.map((meta) => ({
    meta,
    fullPath: path.join(sourceDir, attachmentFileName(meta)),
  }));

  const hasDiscussion = sourceTask.messages.length > 0 || Boolean(sourceTask.compactedSummary?.trim());
  let compactedSummary: string | null = null;
  let handoffMarkdown: string | null = null;
  if (hasDiscussion) {
    const compacted = buildDeterministicCompaction({
      projectRoot: sourceBase,
      task: sourceTask,
    });
    compactedSummary = `Inherited from general conversation "${sourceTask.title}" (${sourceTask.id}):\n\n${compacted.summary}`;
    try {
      handoffMarkdown = buildLivingHandoffMarkdown({
        projectRoot: sourceBase,
        task: sourceTask,
      });
    } catch {
      handoffMarkdown = null;
    }
  }

  const copiedPlan = Boolean(sourcePlan && sourcePlan.trim().length > 0);
  const carryParts: string[] = [];
  if (copiedPlan) carryParts.push("含方案文档 plan.md");
  if (attachments.length > 0) carryParts.push(`${attachments.length} 个附件`);
  if (skippedAttachmentsCount > 0) carryParts.push(`跳过 ${skippedAttachmentsCount} 个超出大小预算的较早附件`);
  if (compactedSummary) carryParts.push("讨论交接摘要");
  const detailNote = carryParts.length > 0 ? `（${carryParts.join(" · ")}）` : "";
  const systemNotice = `已从通用会话「${sourceTask.title}」转入本项目${detailNote}。继续发送消息即可基于前序讨论开始工作。`;

  return {
    sourceTask,
    title: input.title?.trim() || sourceTask.title,
    planMarkdown: copiedPlan ? sourcePlan : null,
    compactedSummary,
    handoffMarkdown,
    attachments,
    skippedAttachmentsCount,
    systemNotice,
  };
}

/**
 * Materializes a promoted general-conversation bundle inside a target project root.
 * Used on remote execution nodes (receiving uploaded stagedAttachmentIds over tunnel).
 */
export async function importPromotedTaskIntoProject(
  input: ImportPromotedTaskInput,
): Promise<PromoteGeneralTaskResult> {
  const targetBase = canonicalRoot(input.targetRoot);
  if (isGeneralWorkspace(targetBase)) {
    throw new MangosteenError("invalid_input", "目标项目不能是内置通用会话空间");
  }
  const stagedIds = input.stagedAttachmentIds ?? [];
  if (stagedIds.length > 0) {
    // Validate staged attachments BEFORE initializing or creating any task/worktree.
    validateStagedAttachmentIds(stagedIds);
  }
  if (!isProjectInitialized(targetBase)) {
    await initProject(targetBase, { privacyMode: "local" });
  }
  const resolvedBranchMode: TaskBranchMode =
    input.branchMode === "spawn" || input.branchMode === "attach" || input.branchMode === "main_dir"
      ? input.branchMode
      : input.useWorktree === false
        ? "main_dir"
        : "spawn";
  const useWorktree = resolvedBranchMode !== "main_dir";
  let mainDirBranch: string | null = null;
  let mainDirHead: string | null = null;
  if (resolvedBranchMode === "main_dir") {
    if (input.branch?.trim()) {
      const switched = await checkoutMainWorkspaceBranch(targetBase, {
        branch: input.branch.trim(),
        source: input.branchSource ?? "local",
      });
      mainDirBranch = switched.branch;
      mainDirHead = switched.head;
    } else {
      mainDirBranch = await readCurrentGitBranch(targetBase);
      mainDirHead = await revParseCommit(targetBase, "HEAD");
    }
  }
  const created = await createTask(targetBase, {
    title: input.title.trim() || "转入任务",
    mode: "auto",
    worktree: useWorktree
      ? { enabled: true, branchMode: resolvedBranchMode, branchOwned: resolvedBranchMode === "spawn" }
      : { enabled: false, branchMode: "main_dir", branchOwned: false, branch: mainDirBranch, baseHead: mainDirHead },
  });

  try {
    if (useWorktree) {
      const strictError = Boolean(input.branch || input.baseBranch || resolvedBranchMode === "attach");
      try {
        await createTaskWorktree(targetBase, created.id, {
          branchMode: resolvedBranchMode === "attach" ? "attach" : "spawn",
          branch: input.branch,
          branchSource: input.branchSource,
          baseBranch: input.baseBranch,
        });
      } catch (err) {
        if (strictError) throw err;
      }
    }

    let copiedPlan = false;
    if (input.planMarkdown && input.planMarkdown.trim().length > 0) {
      await saveTaskPlan(targetBase, created.id, input.planMarkdown);
      copiedPlan = true;
    }

    let claimedAttachments: AttachmentMeta[] = [];
    if (stagedIds.length > 0) {
      const rawClaimed = await claimTaskAttachments(targetBase, created.id, stagedIds);
      const overrideById = new Map<string, PromotedAttachmentMetadataOverride>();
      for (const meta of input.attachmentMetadata ?? []) {
        if (meta && typeof meta.stagedId === "string") {
          overrideById.set(meta.stagedId, meta);
        }
      }
      claimedAttachments = rawClaimed.map((att) => {
        const override = overrideById.get(att.id);
        if (!override) return att;
        const caption = normalizeAttachmentCaption(override.caption);
        return {
          ...att,
          ...(override.source === "user" || override.source === "assistant" ? { source: override.source } : {}),
          ...(caption ? { caption } : {}),
        };
      });
    }

    if (input.handoffMarkdown && input.handoffMarkdown.trim().length > 0) {
      try {
        atomicWriteFile(taskHandoffPath(targetBase, created.id), input.handoffMarkdown);
      } catch {
        // Best-effort handoff write.
      }
    }

    const seededSummary = input.compactedSummary?.trim() || null;
    if (seededSummary || claimedAttachments.length > 0) {
      await mutateTask(targetBase, created.id, undefined, (current) => ({
        state: {
          ...current,
          ...(seededSummary ? { compactedSummary: seededSummary } : {}),
          ...(claimedAttachments.length > 0 ? { attachments: claimedAttachments } : {}),
        },
      }));
    }

    if (input.systemNotice?.trim()) {
      await appendTaskMessage(targetBase, created.id, {
        role: "system",
        text: input.systemNotice.trim(),
      });
    }

    const finalTask = readTaskState(targetBase, created.id);
    return {
      task: finalTask,
      copiedPlan,
      copiedAttachmentsCount: claimedAttachments.length,
      hasSummary: Boolean(seededSummary),
    };
  } catch (err) {
    await cleanupTaskWorktree(targetBase, created.id, { force: true, deleteBranch: true }).catch(() => {});
    await deleteTask(targetBase, created.id).catch(() => {});
    throw err;
  }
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

  const bundle = prepareGeneralTaskPromoteBundle({
    sourceRoot: sourceBase,
    sourceTaskId: input.sourceTaskId,
    title: input.title,
  });

  if (!isProjectInitialized(targetBase)) {
    await initProject(targetBase, { privacyMode: "local" });
  }

  const resolvedBranchMode: TaskBranchMode =
    input.branchMode === "spawn" || input.branchMode === "attach" || input.branchMode === "main_dir"
      ? input.branchMode
      : input.useWorktree === false
        ? "main_dir"
        : "spawn";
  const useWorktree = resolvedBranchMode !== "main_dir";
  let mainDirBranch: string | null = null;
  let mainDirHead: string | null = null;
  if (resolvedBranchMode === "main_dir") {
    if (input.branch?.trim()) {
      const switched = await checkoutMainWorkspaceBranch(targetBase, {
        branch: input.branch.trim(),
        source: input.branchSource ?? "local",
      });
      mainDirBranch = switched.branch;
      mainDirHead = switched.head;
    } else {
      mainDirBranch = await readCurrentGitBranch(targetBase);
      mainDirHead = await revParseCommit(targetBase, "HEAD");
    }
  }
  const created = await createTask(targetBase, {
    title: bundle.title,
    mode: "auto",
    worktree: useWorktree
      ? { enabled: true, branchMode: resolvedBranchMode, branchOwned: resolvedBranchMode === "spawn" }
      : { enabled: false, branchMode: "main_dir", branchOwned: false, branch: mainDirBranch, baseHead: mainDirHead },
  });

  if (useWorktree) {
    const strictError = Boolean(input.branch || input.baseBranch || resolvedBranchMode === "attach");
    try {
      await createTaskWorktree(targetBase, created.id, {
        branchMode: resolvedBranchMode === "attach" ? "attach" : "spawn",
        branch: input.branch,
        branchSource: input.branchSource,
        baseBranch: input.baseBranch,
      });
    } catch (err) {
      if (strictError) {
        await deleteTask(targetBase, created.id).catch(() => {});
        throw err;
      }
    }
  }

  let copiedPlan = false;
  if (bundle.planMarkdown) {
    await saveTaskPlan(targetBase, created.id, bundle.planMarkdown);
    copiedPlan = true;
  }

  let copiedAttachments: AttachmentMeta[] = [];
  if (bundle.attachments.length > 0) {
    copiedAttachments = copyAttachments(
      taskAttachmentsDir(sourceBase, bundle.sourceTask.id),
      bundle.attachments.map((item) => item.meta),
      taskAttachmentsDir(targetBase, created.id),
    );
  }

  if (bundle.handoffMarkdown) {
    try {
      atomicWriteFile(taskHandoffPath(targetBase, created.id), bundle.handoffMarkdown);
    } catch {
      // Handoff write is best-effort.
    }
  }

  if (bundle.compactedSummary || copiedAttachments.length > 0) {
    await mutateTask(targetBase, created.id, undefined, (current) => ({
      state: {
        ...current,
        ...(bundle.compactedSummary ? { compactedSummary: bundle.compactedSummary } : {}),
        ...(copiedAttachments.length > 0 ? { attachments: copiedAttachments } : {}),
      },
    }));
  }

  await appendTaskMessage(targetBase, created.id, {
    role: "system",
    text: bundle.systemNotice,
  });

  const finalTask = readTaskState(targetBase, created.id);
  return {
    task: finalTask,
    copiedPlan,
    copiedAttachmentsCount: copiedAttachments.length,
    hasSummary: Boolean(bundle.compactedSummary),
  };
}
