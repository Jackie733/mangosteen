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
  getTask,
  initProject,
  isGeneralWorkspace,
  isProjectInitialized,
  mutateTask,
  readTaskPlanMarkdown,
  readTaskState,
  recordTaskPromotion,
  saveTaskPlan,
  taskHandoffPath,
  type TaskPromotionCloseSkippedReason,
} from "../core/engine.ts";
import { MangosteenError } from "../core/errors.ts";
import { atomicWriteFile, canonicalRoot } from "../core/fs.ts";
import {
  GENERAL_WORKSPACE_ID,
  MAX_ATTACHMENTS_PER_ITEM,
  MAX_ATTACHMENT_TOTAL_BYTES,
  type AttachmentMeta,
  type AttachmentSource,
  type BranchRefSource,
  type ModelTarget,
  type TaskBranchMode,
  type TaskDetail,
  type TaskState,
} from "../core/types.ts";
import { checkoutMainWorkspaceBranch, readCurrentGitBranch } from "../core/git.ts";
import { revParseCommit } from "../core/git/commands.ts";
import { buildLivingHandoffMarkdown, buildPromotionBrief } from "./context_brief.ts";
import { parseScopedProjectId } from "./nodes/types.ts";
import type { HubExecutor } from "./executor.ts";
import type { NodeTunnelServer } from "./nodes/node_tunnel_server.ts";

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

export interface ExportedPromoteAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  source?: AttachmentSource;
  caption?: string;
}

export interface ExportedPromoteBundle {
  title: string;
  sourceRevision: number;
  planMarkdown: string | null;
  compactedSummary: string | null;
  handoffMarkdown: string | null;
  systemNotice: string;
  skippedAttachmentsCount: number;
  attachments: ExportedPromoteAttachment[];
}

/**
 * Exports a JSON-serializable promotion bundle (without raw attachment bytes; callers
 * download each verified attachment via `/api/tasks/:id/attachments/:attId`).
 */
export function exportGeneralTaskPromoteBundle(input: {
  sourceRoot: string;
  sourceTaskId: string;
  title?: string;
}): ExportedPromoteBundle {
  const bundle = prepareGeneralTaskPromoteBundle(input);
  return {
    title: bundle.title,
    sourceRevision: bundle.sourceTask.revision,
    planMarkdown: bundle.planMarkdown,
    compactedSummary: bundle.compactedSummary,
    handoffMarkdown: bundle.handoffMarkdown,
    systemNotice: bundle.systemNotice,
    skippedAttachmentsCount: bundle.skippedAttachmentsCount,
    attachments: bundle.attachments.map(({ meta }) => ({
      id: meta.id,
      name: meta.name,
      mimeType: meta.mimeType,
      size: meta.size,
      sha256: meta.sha256,
      ...(meta.source ? { source: meta.source } : {}),
      ...(meta.caption ? { caption: meta.caption } : {}),
    })),
  };
}

export interface FinalizeSourceTaskPromotionResult {
  sourceClosed: boolean;
  sourceCloseSkippedReason?: TaskPromotionCloseSkippedReason;
  sourceUpdateError?: string;
}

/**
 * Records a completed promotion on the source general conversation and closes it
 * if requested and not busy, degrading cleanly to `sourceUpdateError` on failure.
 */
export async function finalizeSourceTaskPromotion(
  input: {
    sourceRoot: string;
    sourceTaskId: string;
    projectId: string;
    projectName: string;
    targetTaskId: string;
    targetTaskTitle: string;
    closeSource?: boolean;
    profileId?: string;
    expectedSourceRevision?: number;
  },
  deps: {
    executor: Partial<Pick<HubExecutor, "withExclusiveTaskLock" | "isTaskBusy">>;
    onSourceUpdated?(info: { sourceRoot: string; sourceTaskId: string }): void;
  },
): Promise<FinalizeSourceTaskPromotionResult> {
  const sourceRoot = canonicalRoot(input.sourceRoot);
  if (!isGeneralWorkspace(sourceRoot)) {
    throw new MangosteenError("invalid_input", "仅支持在通用会话上记录转入结果");
  }
  const wantCloseSource = input.closeSource !== false;
  const expectedRevisionOpt =
    typeof input.expectedSourceRevision === "number" && Number.isInteger(input.expectedSourceRevision)
      ? { expectedSourceRevision: input.expectedSourceRevision }
      : {};
  try {
    let recorded: Awaited<ReturnType<typeof recordTaskPromotion>>;
    let closeSkippedReason: TaskPromotionCloseSkippedReason | undefined;
    if (wantCloseSource) {
      try {
        if (deps.executor.withExclusiveTaskLock) {
          recorded = await deps.executor.withExclusiveTaskLock(
            sourceRoot,
            input.sourceTaskId,
            "源通用会话正在运行，转入后将保持打开",
            async () =>
              recordTaskPromotion(sourceRoot, input.sourceTaskId, {
                projectId: input.projectId,
                projectName: input.projectName,
                targetTaskId: input.targetTaskId,
                targetTaskTitle: input.targetTaskTitle,
                closeSource: true,
                ...(input.profileId ? { profileId: input.profileId } : {}),
                ...expectedRevisionOpt,
              }),
          );
        } else if (deps.executor.isTaskBusy?.(sourceRoot, input.sourceTaskId)) {
          throw new MangosteenError("already_running", "源通用会话正在运行，转入后将保持打开");
        } else {
          recorded = await recordTaskPromotion(sourceRoot, input.sourceTaskId, {
            projectId: input.projectId,
            projectName: input.projectName,
            targetTaskId: input.targetTaskId,
            targetTaskTitle: input.targetTaskTitle,
            closeSource: true,
            ...(input.profileId ? { profileId: input.profileId } : {}),
            ...expectedRevisionOpt,
          });
        }
        closeSkippedReason = recorded.closeSkippedReason;
      } catch (err) {
        if (err instanceof MangosteenError && err.code === "already_running") {
          closeSkippedReason = "running";
          recorded = await recordTaskPromotion(sourceRoot, input.sourceTaskId, {
            projectId: input.projectId,
            projectName: input.projectName,
            targetTaskId: input.targetTaskId,
            targetTaskTitle: input.targetTaskTitle,
            closeSource: false,
            ...(input.profileId ? { profileId: input.profileId } : {}),
          });
        } else {
          throw err;
        }
      }
    } else {
      recorded = await recordTaskPromotion(sourceRoot, input.sourceTaskId, {
        projectId: input.projectId,
        projectName: input.projectName,
        targetTaskId: input.targetTaskId,
        targetTaskTitle: input.targetTaskTitle,
        closeSource: false,
        ...(input.profileId ? { profileId: input.profileId } : {}),
      });
      closeSkippedReason = recorded.closeSkippedReason;
    }
    deps.onSourceUpdated?.({ sourceRoot, sourceTaskId: input.sourceTaskId });
    return {
      sourceClosed: recorded.state.status === "closed",
      ...(closeSkippedReason ? { sourceCloseSkippedReason: closeSkippedReason } : {}),
    };
  } catch (err) {
    // Target task is already persisted; degrade cleanly instead of dropping targetTaskId.
    return {
      sourceClosed: false,
      sourceUpdateError: err instanceof Error ? err.message : String(err),
    };
  }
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
    const promoBrief = buildPromotionBrief({
      projectRoot: sourceBase,
      task: sourceTask,
    });
    compactedSummary = `Inherited from general conversation "${sourceTask.title}" (${sourceTask.id}):\n\n${promoBrief}`;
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

async function materializePromotedTask(input: {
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
  systemNotice?: string | null;
  attachToTask: (targetBase: string, taskId: string) => Promise<AttachmentMeta[]>;
}): Promise<PromoteGeneralTaskResult> {
  const targetBase = canonicalRoot(input.targetRoot);
  if (isGeneralWorkspace(targetBase)) {
    throw new MangosteenError("invalid_input", "目标项目不能是内置通用会话空间");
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

    const attachments = await input.attachToTask(targetBase, created.id);

    if (input.handoffMarkdown && input.handoffMarkdown.trim().length > 0) {
      try {
        atomicWriteFile(taskHandoffPath(targetBase, created.id), input.handoffMarkdown);
      } catch {
        // Best-effort handoff write.
      }
    }

    const seededSummary = input.compactedSummary?.trim() || null;
    if (seededSummary || attachments.length > 0) {
      await mutateTask(targetBase, created.id, undefined, (current) => ({
        state: {
          ...current,
          ...(seededSummary ? { compactedSummary: seededSummary } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      }));
    }

    if (input.systemNotice?.trim()) {
      await appendTaskMessage(targetBase, created.id, {
        role: "system",
        text: input.systemNotice.trim(),
      });
    }

    return {
      task: readTaskState(targetBase, created.id),
      copiedPlan,
      copiedAttachmentsCount: attachments.length,
      hasSummary: Boolean(seededSummary),
    };
  } catch (err) {
    await cleanupTaskWorktree(targetBase, created.id, { force: true, deleteBranch: true }).catch(() => {});
    await deleteTask(targetBase, created.id).catch(() => {});
    throw err;
  }
}

/**
 * Materializes a promoted general-conversation bundle inside a target project root.
 * Used on remote execution nodes (receiving uploaded stagedAttachmentIds over tunnel).
 */
export async function importPromotedTaskIntoProject(
  input: ImportPromotedTaskInput,
): Promise<PromoteGeneralTaskResult> {
  const stagedIds = input.stagedAttachmentIds ?? [];
  if (stagedIds.length > 0) {
    validateStagedAttachmentIds(stagedIds);
  }
  return materializePromotedTask({
    ...input,
    attachToTask: async (targetBase, taskId) => {
      if (stagedIds.length === 0) return [];
      const rawClaimed = await claimTaskAttachments(targetBase, taskId, stagedIds);
      const overrideById = new Map<string, PromotedAttachmentMetadataOverride>();
      for (const meta of input.attachmentMetadata ?? []) {
        if (meta && typeof meta.stagedId === "string") overrideById.set(meta.stagedId, meta);
      }
      return rawClaimed.map((att) => {
        const override = overrideById.get(att.id);
        if (!override) return att;
        const caption = normalizeAttachmentCaption(override.caption);
        return {
          ...att,
          ...(override.source === "user" || override.source === "assistant" ? { source: override.source } : {}),
          ...(caption ? { caption } : {}),
        };
      });
    },
  });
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
  if (!isGeneralWorkspace(sourceBase)) {
    throw new MangosteenError("invalid_input", "仅支持从通用会话转入本地项目");
  }
  const bundle = prepareGeneralTaskPromoteBundle({
    sourceRoot: sourceBase,
    sourceTaskId: input.sourceTaskId,
    title: input.title,
  });
  return materializePromotedTask({
    targetRoot: input.targetRoot,
    title: bundle.title,
    useWorktree: input.useWorktree,
    branchMode: input.branchMode,
    branch: input.branch,
    branchSource: input.branchSource,
    baseBranch: input.baseBranch,
    planMarkdown: bundle.planMarkdown,
    compactedSummary: bundle.compactedSummary,
    handoffMarkdown: bundle.handoffMarkdown,
    systemNotice: bundle.systemNotice,
    attachToTask: async (targetBase, taskId) =>
      bundle.attachments.length > 0
        ? copyAttachments(
            taskAttachmentsDir(sourceBase, bundle.sourceTask.id),
            bundle.attachments.map((item) => item.meta),
            taskAttachmentsDir(targetBase, taskId),
          )
        : [],
  });
}

export interface PromoteLocalProjectTarget {
  id: string;
  name: string;
  root: string;
}

export interface OrchestratePromoteGeneralTaskInput {
  sourceRoot: string;
  sourceTaskId: string;
  targetProjectId: string;
  title?: string;
  useWorktree?: boolean;
  branchMode?: TaskBranchMode;
  branch?: string;
  branchSource?: BranchRefSource;
  baseBranch?: string;
  closeSource?: boolean;
  initialPrompt?: string;
  runnerOverride?: ModelTarget;
}

export interface OrchestratePromoteGeneralTaskDeps {
  executor: Pick<HubExecutor, "dispatchTaskTurn" | "getRuntimeSignalsForRoot"> &
    Partial<Pick<HubExecutor, "withExclusiveTaskLock" | "isTaskBusy">>;
  nodeTunnel?: Pick<NodeTunnelServer, "isNodeOnline" | "listRemoteProjects" | "proxyHttp" | "requestJson">;
  resolveLocalProject(projectId: string): PromoteLocalProjectTarget | undefined;
  onSourceUpdated?(info: { sourceRoot: string; sourceTaskId: string }): void;
  onTargetCreated?(info: {
    targetProjectId: string;
    targetRoot: string;
    nodeId?: string;
    taskId: string;
    isRemote: boolean;
  }): void;
}

export interface OrchestratePromoteGeneralTaskResult {
  projectId: string;
  projectName: string;
  targetRoot: string;
  nodeId?: string;
  taskId: string;
  taskTitle: string;
  detail: TaskDetail | { state: { id: string; title?: string } };
  copiedPlan: boolean;
  copiedAttachmentsCount: number;
  hasSummary: boolean;
  sourceClosed: boolean;
  sourceCloseSkippedReason?: TaskPromotionCloseSkippedReason;
  sourceUpdateError?: string;
  dispatch: unknown;
  dispatchError?: string;
}

/**
 * End-to-end promotion orchestrator shared by the Hub HTTP API and channel
 * controllers (e.g. Feishu): promotes a general conversation into either a local
 * or remote-node project, records/archives the source conversation best-effort,
 * optionally dispatches an initial turn, and triggers UI/watcher callbacks.
 */
export async function orchestratePromoteGeneralTask(
  input: OrchestratePromoteGeneralTaskInput,
  deps: OrchestratePromoteGeneralTaskDeps,
): Promise<OrchestratePromoteGeneralTaskResult> {
  const sourceRoot = canonicalRoot(input.sourceRoot);
  if (!isGeneralWorkspace(sourceRoot)) {
    throw new MangosteenError("invalid_input", "仅支持从通用会话转入项目");
  }
  const targetProjectId = input.targetProjectId.trim();
  if (!targetProjectId || targetProjectId === GENERAL_WORKSPACE_ID) {
    throw new MangosteenError("invalid_input", "请选择有效的目标项目");
  }
  const wantCloseSource = input.closeSource !== false;
  const trimmedPrompt = typeof input.initialPrompt === "string" ? input.initialPrompt.trim() : "";

  const finalizeSourcePromotionBestEffort = async (opts: {
    projectId: string;
    projectName: string;
    targetTaskId: string;
    targetTaskTitle: string;
  }): Promise<FinalizeSourceTaskPromotionResult> =>
    finalizeSourceTaskPromotion(
      {
        sourceRoot,
        sourceTaskId: input.sourceTaskId,
        projectId: opts.projectId,
        projectName: opts.projectName,
        targetTaskId: opts.targetTaskId,
        targetTaskTitle: opts.targetTaskTitle,
        closeSource: wantCloseSource,
      },
      {
        executor: deps.executor,
        onSourceUpdated: deps.onSourceUpdated,
      },
    );

  const scopedTarget = parseScopedProjectId(targetProjectId);
  if (scopedTarget.isRemote) {
    if (!deps.nodeTunnel || !deps.nodeTunnel.isNodeOnline(scopedTarget.nodeId)) {
      throw new MangosteenError("node_offline", "目标远端节点当前离线，请待节点上线后再转入");
    }
    const remoteProj = deps.nodeTunnel.listRemoteProjects().find((p) => p.id === targetProjectId);
    if (!remoteProj) {
      throw new MangosteenError("not_found", `未找到目标远端项目: ${targetProjectId}`);
    }
    const bundle = prepareGeneralTaskPromoteBundle({
      sourceRoot,
      sourceTaskId: input.sourceTaskId,
      title: input.title,
    });

    let stagedAttachmentIds: string[] = [];
    let attachmentMetadata: Array<{ stagedId: string; source?: "user" | "assistant"; caption?: string }> = [];
    if (bundle.attachments.length > 0) {
      const form = new FormData();
      for (const item of bundle.attachments) {
        const bytes = readVerifiedPromotedAttachmentBytes(item);
        form.append("files", new Blob([new Uint8Array(bytes)], { type: item.meta.mimeType }), item.meta.name);
      }
      const uploadReq = new Request("http://hub.internal/api/uploads", { method: "POST", body: form });
      const uploadRes = await deps.nodeTunnel.proxyHttp(scopedTarget.nodeId, uploadReq, "/api/uploads");
      const uploadJson = (await uploadRes.json().catch(() => null)) as {
        attachments?: Array<{ id: string }>;
        error?: { message?: string };
      } | null;
      if (!uploadRes.ok || !uploadJson?.attachments) {
        throw new MangosteenError("execution_failed", uploadJson?.error?.message || "跨设备转入时附件上传失败");
      }
      stagedAttachmentIds = uploadJson.attachments.map((att) => att.id);
      attachmentMetadata = uploadJson.attachments.flatMap((att, index) => {
        const srcMeta = bundle.attachments[index]?.meta;
        if (!srcMeta || (!srcMeta.source && !srcMeta.caption)) return [];
        return [{
          stagedId: att.id,
          ...(srcMeta.source ? { source: srcMeta.source } : {}),
          ...(srcMeta.caption ? { caption: srcMeta.caption } : {}),
        }];
      });
    }

    const effectiveUseWorktree = input.useWorktree ?? remoteProj.isGitRepo;
    const remoteRes = await deps.nodeTunnel.requestJson<{
      detail: { state: { id: string; title?: string } };
      copiedPlan: boolean;
      copiedAttachmentsCount: number;
      hasSummary: boolean;
      dispatch?: unknown;
      dispatchError?: string;
    }>(
      scopedTarget.nodeId,
      "POST",
      `/api/tasks/import-promoted?project=${encodeURIComponent(scopedTarget.localProjectId)}`,
      {
        title: bundle.title,
        useWorktree: effectiveUseWorktree,
        ...(input.branchMode ? { branchMode: input.branchMode } : {}),
        ...(input.branch ? { branch: input.branch } : {}),
        ...(input.branchSource ? { branchSource: input.branchSource } : {}),
        ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
        planMarkdown: bundle.planMarkdown,
        compactedSummary: bundle.compactedSummary,
        handoffMarkdown: bundle.handoffMarkdown,
        stagedAttachmentIds,
        ...(attachmentMetadata.length > 0 ? { attachmentMetadata } : {}),
        systemNotice: bundle.systemNotice,
        ...(trimmedPrompt ? { initialPrompt: trimmedPrompt } : {}),
        ...(input.runnerOverride ? { runnerOverride: input.runnerOverride } : {}),
      },
    );

    const createdTaskId = remoteRes.detail?.state?.id ?? "";
    const createdTaskTitle = remoteRes.detail?.state?.title || bundle.title;
    const remoteProjectName = `[${remoteProj.nodeName}] ${remoteProj.name}`;
    let sourceStatus: {
      sourceClosed: boolean;
      sourceCloseSkippedReason?: TaskPromotionCloseSkippedReason;
      sourceUpdateError?: string;
    } = { sourceClosed: false };
    if (createdTaskId) {
      sourceStatus = await finalizeSourcePromotionBestEffort({
        projectId: targetProjectId,
        projectName: remoteProjectName,
        targetTaskId: createdTaskId,
        targetTaskTitle: createdTaskTitle,
      });
      deps.onTargetCreated?.({
        targetProjectId,
        targetRoot: remoteProj.root,
        nodeId: scopedTarget.nodeId,
        taskId: createdTaskId,
        isRemote: true,
      });
    }

    return {
      projectId: targetProjectId,
      projectName: remoteProjectName,
      targetRoot: remoteProj.root,
      nodeId: scopedTarget.nodeId,
      taskId: createdTaskId,
      taskTitle: createdTaskTitle,
      detail: remoteRes.detail,
      copiedPlan: remoteRes.copiedPlan,
      copiedAttachmentsCount: remoteRes.copiedAttachmentsCount,
      hasSummary: remoteRes.hasSummary,
      sourceClosed: sourceStatus.sourceClosed,
      ...(sourceStatus.sourceCloseSkippedReason
        ? { sourceCloseSkippedReason: sourceStatus.sourceCloseSkippedReason }
        : {}),
      ...(sourceStatus.sourceUpdateError ? { sourceUpdateError: sourceStatus.sourceUpdateError } : {}),
      dispatch: remoteRes.dispatch ?? null,
      ...(remoteRes.dispatchError ? { dispatchError: remoteRes.dispatchError } : {}),
    };
  }

  const targetProject = deps.resolveLocalProject(targetProjectId);
  if (!targetProject) {
    throw new MangosteenError("not_found", `未找到目标项目: ${targetProjectId}`);
  }
  const effectiveUseWorktree = input.useWorktree ?? fs.existsSync(path.join(targetProject.root, ".git"));
  const promoted = await promoteGeneralTaskToProject({
    sourceRoot,
    sourceTaskId: input.sourceTaskId,
    targetRoot: targetProject.root,
    title: input.title,
    useWorktree: effectiveUseWorktree,
    ...(input.branchMode ? { branchMode: input.branchMode } : {}),
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.branchSource ? { branchSource: input.branchSource } : {}),
    ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
  });

  const sourceStatus = await finalizeSourcePromotionBestEffort({
    projectId: targetProject.id,
    projectName: targetProject.name,
    targetTaskId: promoted.task.id,
    targetTaskTitle: promoted.task.title,
  });

  deps.onTargetCreated?.({
    targetProjectId: targetProject.id,
    targetRoot: targetProject.root,
    taskId: promoted.task.id,
    isRemote: false,
  });

  let dispatchResult: unknown = null;
  let dispatchError: string | undefined;
  if (trimmedPrompt) {
    try {
      dispatchResult = await deps.executor.dispatchTaskTurn(targetProject.root, promoted.task.id, {
        text: trimmedPrompt,
        mode: "auto",
        runnerOverride: input.runnerOverride,
        dispatch: "send",
      });
    } catch (err) {
      dispatchError = err instanceof Error ? err.message : String(err);
    }
  }

  const runtime = deps.executor.getRuntimeSignalsForRoot(targetProject.root).get(promoted.task.id);
  const detail = getTask(targetProject.root, promoted.task.id, { runtime });

  return {
    projectId: targetProject.id,
    projectName: targetProject.name,
    targetRoot: targetProject.root,
    taskId: promoted.task.id,
    taskTitle: promoted.task.title,
    detail,
    copiedPlan: promoted.copiedPlan,
    copiedAttachmentsCount: promoted.copiedAttachmentsCount,
    hasSummary: promoted.hasSummary,
    sourceClosed: sourceStatus.sourceClosed,
    ...(sourceStatus.sourceCloseSkippedReason
      ? { sourceCloseSkippedReason: sourceStatus.sourceCloseSkippedReason }
      : {}),
    ...(sourceStatus.sourceUpdateError ? { sourceUpdateError: sourceStatus.sourceUpdateError } : {}),
    dispatch: dispatchResult,
    ...(dispatchError ? { dispatchError } : {}),
  };
}
