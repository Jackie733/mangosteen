import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  detectRasterImageFormat,
  discardStagedAttachments,
  stageUpload,
  type StageUploadInput,
} from "../../core/attachments.ts";
import {
  buildFallbackDeliveryText,
  claimTaskAttachments,
  cleanupTaskWorktree,
  closeTask as closeTaskCore,
  commitTaskAttachedBranch as commitTaskAttachedBranchCore,
  createTask,
  createTaskPr as createTaskPrCore,
  createTaskWorktree,
  discoverProjectSkills,
  formatReviewFixPrompt,
  getTaskDiff as getTaskDiffCore,
  listTasks,
  mergeTaskToMain as mergeTaskToMainCore,
  pushTaskDeliveryToRemote as pushTaskDeliveryToRemoteCore,
  readTaskPlanMarkdown,
  readTaskStateOrNull,
  serveTaskAttachment,
  syncTaskPrStatus as syncTaskPrStatusCore,
  syncTaskWorktreeWithMain as syncTaskWorktreeWithMainCore,
  updateTaskMeta,
  type TaskDiffResponse,
} from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import { formatReviewReportMarkdown } from "../../core/review_report.ts";
import type {
  AgentRunRecord,
  AttachmentMeta,
  ElicitationResponsePayload,
  HarnessId,
  ModelTarget,
  PendingElicitationItem,
  ReasoningEffort,
  RunTraceEvent,
  TaskDerivedStatus,
  TaskInteractionMode,
  TaskMessage,
  TaskState,
} from "../../core/types.ts";
import type { HubExecutor } from "../executor.ts";
import { orchestratePromoteGeneralTask } from "../promote.ts";
import type {
  ChannelCardActionResult,
  ChannelCardPayload,
  ChannelOutboundMessage,
  CloseConfirmCardPayload,
  DeliverCardPayload,
  DiffCardPayload,
  ModelsCardPayload,
  PlanCardPayload,
  ProgressCardPayload,
  ProjectsCardPayload,
  PromoteCardPayload,
  ResultCardImage,
  StatusCardPayload,
  TasksCardPayload,
} from "./cards.ts";
import {
  normalizeTaskRefNodeId,
  sameTaskRef,
  taskKey,
  type ChannelStore,
  type MessageRef,
  type OutboundKind,
  type TaskRef,
} from "./channel_store.ts";
import {
  detectNaturalDeliveryIntent,
  extractMarkdownOutline,
  formatElicitation,
  formatToolProgressLabel,
  parseElicitationAnswer,
  parseElicitationFormValues,
  sanitizeMarkdownForFeishu,
  splitMarkdownChunks,
  statusLabel,
  taskHeader,
  truncateBody,
} from "./format.ts";
import {
  CHANNEL_HELP,
  dropFirstToken,
  parseChannelText,
  type ChannelIntent,
  type ModelSlotScope,
} from "./router.ts";
import type { ChannelWorkspaceBackend } from "./workspace_backend.ts";

export interface ChannelWorkspace {
  id: string;
  name: string;
  root: string;
  nodeId?: string;
  nodeName?: string;
  online?: boolean;
}

export interface ChannelModelOption {
  harness: HarnessId;
  harnessLabel: string;
  model: string;
  label: string;
  supportedEfforts?: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  effortLocked?: boolean;
}

export interface InboundResource {
  type: "image" | "file";
  key: string;
  name?: string;
}

/** Already-authorized inbound message from the channel owner. */
export interface InboundMessage {
  messageId: string;
  text: string;
  /** Optional images or files attached to the message (e.g. Feishu image/file/post). */
  resources?: InboundResource[];
  /** Id of the quoted message, if the owner replied to one. */
  parentId?: string;
  rootId?: string;
}

export interface ChannelAttentionEvent {
  root: string;
  taskId: string;
  nodeId?: string;
  kind: string;
  title: string;
  body?: string;
  at?: number;
}

export interface ChannelCardActionContext {
  formValue?: Record<string, unknown>;
  messageId?: string;
}

export interface ChannelControllerDeps {
  general: ChannelWorkspace;
  projects(): ChannelWorkspace[];
  /** Default workspace when starting a fresh conversation without an explicit project. Defaults to `general`. */
  defaultWorkspace?(): ChannelWorkspace;
  /** Visible, installed CLI/models the owner may select from the channel. */
  listModels?(): ChannelModelOption[];
  /** Optional async multi-node workspace backend; defaults to local core/engine + executor. */
  backend?: ChannelWorkspaceBackend;
  executor: Pick<
    HubExecutor,
    "subscribe" | "dispatchTaskTurn" | "getRuntimeSignalsForRoot" | "cancelTaskRun" | "listPendingElicitations" | "resolveElicitation"
  > &
    Partial<Pick<HubExecutor, "summarizeDelivery" | "getActiveTaskIdsForRoot" | "isTaskBusy" | "withExclusiveTaskLock">>;
  store: ChannelStore;
  /** Sends a message (plain text + optional interactive card) to the owner; resolves with platform message id. */
  send(message: ChannelOutboundMessage, uuid: string): Promise<string | undefined>;
  /** Updates a previously sent interactive card in place (best-effort; returns false if unsupported). */
  updateMessage?(messageId: string, message: ChannelOutboundMessage): Promise<boolean>;
  /** Uploads an image attachment to the platform and returns its image key (best-effort). */
  uploadImage?(bytes: Buffer, name: string): Promise<string | undefined>;
  /** Builds an optional deep link to open a task in MGS Web/Desktop UI. */
  buildTaskUrl?(projectId: string, taskId: string): string | null;
  /** Minimum interval between live progress card patches (ms). Defaults to 2500. */
  progressThrottleMs?: number;
  /** Downloads an image or file attached to an inbound message. */
  downloadResource?(messageId: string, resource: InboundResource): Promise<Buffer>;
  /** Injectable for tests; defaults to `core/engine.ts` `createTask`. */
  createTask?: typeof createTask;
  onTaskUpdated(task: { root: string; id: string; projectUpdated?: boolean }): void;
  /** Called after the focus task changes, so settings views can refresh. */
  onFocusChange?(): void;
}

const LIST_LIMIT = 10;
const MODEL_LIST_LIMIT = 25;
const DIFF_FILES_LIMIT = 15;
const RESULT_IMAGES_LIMIT = 4;
const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;
const PREVIEW_CHARS = 500;
const PLAN_INLINE_LIMIT = 5000;
const PLAN_PREVIEW_LIMIT = 4200;
const DEFAULT_PROGRESS_THROTTLE_MS = 2500;
const MAX_ESCAPE_CACHE = 40;

function lastMessage(state: TaskState | null, match: (msg: TaskMessage) => boolean): TaskMessage | undefined {
  const messages = state?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) if (match(messages[i]!)) return messages[i];
}

/**
 * Channel-agnostic remote console. Maintains a persistent "focus task": plain
 * text (and images/files) continues the focus, quoting a bot message targets
 * (and focuses) that message's task, and only `/new` or a missing focus creates
 * a new task. All task state changes go through core/engine and HubExecutor.
 */
export function createChannelController(deps: ChannelControllerDeps) {
  const { store, executor } = deps;
  const createTaskImpl = deps.createTask ?? createTask;
  const runExclusiveLocal = async <T>(
    root: string,
    taskId: string,
    busyMessage: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    if (executor.withExclusiveTaskLock) {
      return executor.withExclusiveTaskLock(root, taskId, busyMessage, fn);
    }
    if (executor.isTaskBusy?.(root, taskId)) {
      throw new MangosteenError("conflict", busyMessage);
    }
    return fn();
  };
  const backend: ChannelWorkspaceBackend = deps.backend ?? {
    async listTasks(ws, opts = {}) {
      return listTasks(ws.root, {
        scope: opts.scope,
        query: opts.query,
        runtimeByTaskId: executor.getRuntimeSignalsForRoot(ws.root),
      });
    },
    async readTask(ws, taskId) {
      try {
        return readTaskStateOrNull(ws.root, taskId);
      } catch {
        return null;
      }
    },
    async createTask(ws, input) {
      const created = await createTaskImpl(ws.root, {
        initialPrompt: input.initialPrompt,
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.useWorktree ? { worktree: { enabled: true } } : {}),
      });
      if (input.useWorktree && !deps.createTask && fs.existsSync(path.join(ws.root, ".git"))) {
        await createTaskWorktree(ws.root, created.id).catch(() => {});
      }
      return { id: created.id };
    },
    async dispatchTaskTurn(ws, taskId, input) {
      let stagedIds: string[] = [];
      try {
        let attachments: AttachmentMeta[] | undefined;
        if (input.files?.length) {
          const staged = stageUpload(input.files);
          stagedIds = staged.map((item) => item.id);
          attachments = await claimTaskAttachments(ws.root, taskId, stagedIds);
          stagedIds = [];
        }
        const result = await executor.dispatchTaskTurn(ws.root, taskId, {
          text: input.text,
          ...(input.mode ? { mode: input.mode } : {}),
          ...(attachments?.length ? { attachments } : {}),
          ...(input.runnerOverride ? { runnerOverride: input.runnerOverride } : {}),
          ...(input.skillName ? { skillName: input.skillName } : {}),
          dispatch: "send",
        });
        return {
          kind: result.kind,
          ...("runId" in result && typeof result.runId === "string" ? { runId: result.runId } : {}),
          checksAllPassed: "checksAllPassed" in result ? result.checksAllPassed : undefined,
          attachmentCount: attachments?.length ?? 0,
        };
      } catch (error) {
        if (stagedIds.length) discardStagedAttachments(stagedIds);
        throw error;
      }
    },
    async cancelTaskRun(ws, taskId) {
      return executor.cancelTaskRun(ws.root, taskId);
    },
    async listPendingElicitations(ws) {
      return executor.listPendingElicitations(ws.root);
    },
    async resolveElicitation(_ws, runId, elicitationId, response) {
      executor.resolveElicitation(runId, elicitationId, response);
    },
    async listSkills(ws) {
      try {
        return discoverProjectSkills(ws.root);
      } catch {
        return [];
      }
    },
    async getTaskDiff(ws, taskId) {
      return getTaskDiffCore(ws.root, taskId);
    },
    async readTaskPlan(ws, taskId) {
      try {
        return readTaskPlanMarkdown(ws.root, taskId);
      } catch {
        return null;
      }
    },
    async setTaskMode(ws, taskId, mode) {
      await updateTaskMeta(ws.root, taskId, { mode });
    },
    async suggestDelivery(ws, taskId, opts = {}) {
      if (!executor.summarizeDelivery) {
        throw new MangosteenError("capability_unsupported", "当前后端不支持 AI 生成提交文本");
      }
      return executor.summarizeDelivery(ws.root, taskId, opts);
    },
    async mergeTaskToMain(ws, taskId, opts = {}) {
      return runExclusiveLocal(
        ws.root,
        taskId,
        "任务正在运行中，请等待当前运行完成或停止后再合入主干",
        () => {
          const activeIds = executor.getActiveTaskIdsForRoot
            ? new Set(executor.getActiveTaskIdsForRoot(ws.root))
            : undefined;
          activeIds?.delete(taskId);
          return mergeTaskToMainCore(ws.root, taskId, {
            commitMessage: opts.commitMessage,
            push: opts.push === true,
            remote: opts.remote,
            activeTaskIds: activeIds,
          });
        },
      );
    },
    async commitTaskAttachedBranch(ws, taskId, opts = {}) {
      return runExclusiveLocal(
        ws.root,
        taskId,
        "任务正在运行中，请等待当前运行完成或停止后再提交分支",
        () =>
          commitTaskAttachedBranchCore(ws.root, taskId, {
            commitMessage: opts.commitMessage,
            push: opts.push === true,
            remote: opts.remote,
            releaseLocalWorktree: opts.releaseLocalWorktree,
          }),
      );
    },
    async pushTaskDelivery(ws, taskId, opts = {}) {
      return pushTaskDeliveryToRemoteCore(ws.root, taskId, opts);
    },
    async createTaskPr(ws, taskId, opts = {}) {
      return runExclusiveLocal(
        ws.root,
        taskId,
        "任务正在运行中，请等待当前运行完成或停止后再创建或更新 PR",
        () => createTaskPrCore(ws.root, taskId, opts),
      );
    },
    async syncTaskPr(ws, taskId) {
      return syncTaskPrStatusCore(ws.root, taskId, {
        isTaskBusy: executor.isTaskBusy?.(ws.root, taskId),
      });
    },
    async syncWorktreeWithMain(ws, taskId) {
      return runExclusiveLocal(
        ws.root,
        taskId,
        "任务正在运行中，请等待当前运行完成或停止后再同步主干",
        () => syncTaskWorktreeWithMainCore(ws.root, taskId),
      );
    },
    async closeTask(ws, taskId, opts = {}) {
      if (opts.discardWorktree === undefined) {
        const check = await cleanupTaskWorktree(ws.root, taskId, { dryRun: true });
        if (check.hadUnsavedWork) {
          return {
            closed: false,
            needsWorktreeDecision: true,
            message: "此任务沙箱中存在未合并代码改动，请选择保留 Worktree 仅关闭，或丢弃改动并清理磁盘。",
          };
        }
      }
      await executor.cancelTaskRun(ws.root, taskId);
      const cleanup = await cleanupTaskWorktree(ws.root, taskId, {
        force: opts.discardWorktree === true,
        deleteBranch: true,
      });
      if (cleanup.hadUnsavedWork && opts.discardWorktree === undefined) {
        return {
          closed: false,
          needsWorktreeDecision: true,
          message: "此任务沙箱中存在未合并代码改动，请选择保留 Worktree 仅关闭，或丢弃改动并清理磁盘。",
        };
      }
      await closeTaskCore(ws.root, taskId);
      return { closed: true, worktreeCleaned: cleanup.cleaned };
    },
    async promoteGeneralTask(sourceWs, sourceTaskId, targetWs, opts = {}) {
      const result = await orchestratePromoteGeneralTask(
        {
          sourceRoot: sourceWs.root,
          sourceTaskId,
          targetProjectId: targetWs.id,
          title: opts.title,
          closeSource: opts.closeSource,
        },
        {
          executor,
          resolveLocalProject: (projectId) => {
            if (projectId === targetWs.id) {
              return { id: targetWs.id, name: targetWs.name, root: targetWs.root };
            }
            const found = deps.projects().find((p) => p.id === projectId);
            return found ? { id: found.id, name: found.name, root: found.root } : undefined;
          },
        },
      );
      return {
        projectId: result.projectId,
        projectName: result.projectName,
        targetRoot: result.targetRoot,
        ...(result.nodeId ? { nodeId: result.nodeId } : {}),
        taskId: result.taskId,
        taskTitle: result.taskTitle,
        copiedPlan: result.copiedPlan,
        copiedAttachmentsCount: result.copiedAttachmentsCount,
        hasSummary: result.hasSummary,
        sourceClosed: result.sourceClosed,
        ...(result.sourceCloseSkippedReason ? { sourceCloseSkippedReason: result.sourceCloseSkippedReason } : {}),
        ...(result.sourceUpdateError ? { sourceUpdateError: result.sourceUpdateError } : {}),
      };
    },
    async readAttachment(ws, taskId, attachment) {
      try {
        return serveTaskAttachment(ws.root, taskId, attachment.id).bytes;
      } catch {
        return null;
      }
    },
  };
  let stopped = false;
  let focusEpoch = 0;
  let inbound: Promise<void> = Promise.resolve();
  const progressThrottleMs = deps.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;
  /** Acks in flight per task, so a fast run result never overtakes its acknowledgement. */
  const pendingAcks = new Map<string, Promise<unknown>>();
  /** Remember original text intercepted by natural-language delivery guardrail so user can escape to AI chat. */
  const deliveryEscapeTexts = new Map<string, { ref: TaskRef; text: string }>();
  /** Latest AI-generated delivery draft per task so new PRs retain structured PR descriptions. */
  const latestSuggestedDelivery = new Map<string, { subject: string; prBody: string }>();
  /** Latest submitted commit message per task when local merge fails so switching to PR preserves user edits. */
  const failedDeliverCommitMessages = new Map<string, string>();
  /** In-flight promotion guard keyed by source general task id to prevent duplicate project tasks on rapid clicks. */
  const inFlightPromotes = new Set<string>();

  function resolveHasOriginRemote(diff: { hasOriginRemote?: boolean; remoteProvider?: string | null } | null | undefined): boolean {
    if (!diff) return false;
    return diff.hasOriginRemote !== undefined ? Boolean(diff.hasOriginRemote) : Boolean(diff.remoteProvider);
  }

  interface ActiveProgressCard {
    messageId: string;
    ref: TaskRef;
    projectId: string;
    workspaceName: string;
    title: string;
    kind: "run" | "checks";
    mode?: TaskInteractionMode;
    codeRoot?: string | null;
    note?: string;
    modelLabel?: string;
    startedAt: number;
    stageText: string;
    toolCount: number;
    lastPatchedAt: number;
    dirty: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    patching: boolean;
    inFlightPatch: Promise<void> | null;
    finalized: boolean;
  }
  const activeProgress = new Map<string, ActiveProgressCard>();
  const activeChecksProgress = new Map<string, ActiveProgressCard>();
  const creatingChecksProgress = new Map<string, Promise<void>>();
  /** Early stage updates captured while ack message is still being sent over the network. */
  const preAckStages = new Map<string, { stageText?: string; modelLabel?: string; toolCount: number }>();

  const workspaces = () => [deps.general, ...deps.projects()];
  const workspaceOf = (root: string, nodeId?: string) => {
    const targetNode = normalizeTaskRefNodeId(nodeId);
    return workspaces().find((ws) => normalizeTaskRefNodeId(ws.nodeId) === targetNode && ws.root === root);
  };
  const workspaceOfRef = (ref: TaskRef) => workspaceOf(ref.root, ref.nodeId);
  const workspaceById = (id: string) => workspaces().find((ws) => ws.id === id);
  const isGeneralWorkspace = (ws: ChannelWorkspace | undefined): boolean =>
    Boolean(ws && ws.id === deps.general.id && normalizeTaskRefNodeId(ws.nodeId) === "local");
  const workspaceLabel = (ws: ChannelWorkspace): string => {
    const node = normalizeTaskRefNodeId(ws.nodeId);
    const base = node !== "local" ? `[${ws.nodeName || node}] ${ws.name}` : ws.name;
    return ws.online === false ? `${base} (离线)` : base;
  };
  const makeRef = (ws: ChannelWorkspace, taskId: string): TaskRef => {
    const node = normalizeTaskRefNodeId(ws.nodeId);
    return node === "local" ? { root: ws.root, taskId } : { root: ws.root, taskId, nodeId: node };
  };
  const offlineMessage = (ws: ChannelWorkspace) =>
    `设备「${ws.nodeName || ws.nodeId || "远端节点"}」当前离线，开机重连后可继续操作。`;
  const resolveDefaultWorkspace = () => {
    const candidate = deps.defaultWorkspace?.();
    if (candidate && workspaceOf(candidate.root, candidate.nodeId)) return candidate;
    return deps.general;
  };

  function rememberEscapeText(ref: TaskRef, text: string): string {
    const token = randomBytes(6).toString("hex");
    deliveryEscapeTexts.set(token, { ref, text });
    if (deliveryEscapeTexts.size > MAX_ESCAPE_CACHE) {
      const oldest = deliveryEscapeTexts.keys().next().value;
      if (oldest) deliveryEscapeTexts.delete(oldest);
    }
    return token;
  }

  async function readTaskStrict(ref: TaskRef): Promise<TaskState | null> {
    const ws = workspaceOfRef(ref);
    if (!ws) return null;
    if (ws.online === false) {
      throw new MangosteenError("node_offline", offlineMessage(ws));
    }
    const state = await backend.readTask(ws, ref.taskId);
    if (state && sameTaskRef(store.state.focus, ref) && store.state.focusTitle !== state.title) {
      store.setFocusTitle(ref, state.title);
      store.save();
    }
    return state;
  }

  async function readTask(ref: TaskRef): Promise<TaskState | null> {
    try {
      return await readTaskStrict(ref);
    } catch {
      return null;
    }
  }

  function taskIndexOf(ref: TaskRef): number | undefined {
    const index = store.state.taskList.findIndex((item) => taskKey(item) === taskKey(ref));
    return index >= 0 ? index + 1 : undefined;
  }

  function taskOpenUrl(ws: ChannelWorkspace | undefined, taskId: string): string | undefined {
    if (!ws || !deps.buildTaskUrl) return undefined;
    const url = deps.buildTaskUrl(ws.id, taskId);
    return url || undefined;
  }

  function header(ref: TaskRef, state?: TaskState | null): string {
    const ws = workspaceOfRef(ref);
    const title = state?.title ?? ref.taskId;
    return taskHeader({ workspaceName: ws ? workspaceLabel(ws) : "?", title, index: taskIndexOf(ref) });
  }

  async function summaryOf(ref: TaskRef) {
    const ws = workspaceOfRef(ref);
    if (!ws || ws.online === false) return undefined;
    const list = await backend.listTasks(ws, { scope: "all", query: ref.taskId });
    return list.find((task) => task.id === ref.taskId);
  }

  async function send(
    message: string | ChannelOutboundMessage,
    seed: string,
    ref?: TaskRef,
    kind: OutboundKind = "info",
    extra: Partial<MessageRef> = {},
  ): Promise<string | undefined> {
    if (stopped) return undefined;
    const payload: ChannelOutboundMessage = typeof message === "string" ? { text: message } : message;
    const uuid = createHash("sha256").update(seed).digest("hex").slice(0, 36);
    const id = await deps.send(payload, uuid);
    if (!id || !ref || stopped) return id;
    store.recordMessage(id, {
      root: ref.root,
      taskId: ref.taskId,
      ...(ref.nodeId && ref.nodeId !== "local" ? { nodeId: ref.nodeId } : {}),
      kind,
      ...extra,
    });
    store.save();
    return id;
  }

  async function patchOrSend(
    messageId: string | undefined,
    message: ChannelOutboundMessage,
    fallbackSeed: string,
    ref: TaskRef,
    kind: OutboundKind = "info",
  ): Promise<void> {
    if (stopped) return;
    if (messageId && deps.updateMessage) {
      const ok = await deps.updateMessage(messageId, message).catch(() => false);
      if (ok) return;
    }
    await send(message, fallbackSeed, ref, kind).catch(() => {});
  }

  function focus(ref: TaskRef | null, title?: string | null) {
    focusEpoch++;
    const before = store.state.focus;
    const beforeTitle = store.state.focusTitle;
    store.setFocus(ref, undefined, title);
    if (!ref) store.setPendingProject(null);
    store.save();
    const changed = !sameTaskRef(before, ref) || (title !== undefined && beforeTitle !== store.state.focusTitle);
    if (changed) deps.onFocusChange?.();
  }

  function pickPendingProject(projectId: string | null) {
    focusEpoch++;
    const before = store.state.focus;
    store.setPendingProject(projectId);
    store.save();
    if (before) deps.onFocusChange?.();
  }

  async function resolveTask(target: string, projectId?: string): Promise<TaskRef | undefined> {
    if (/^\d+$/.test(target)) return store.state.taskList[Number(target) - 1];
    if (!/^task-[a-z0-9]{6,24}$/.test(target)) return;
    if (projectId) {
      const ws = workspaceById(projectId);
      if (!ws || ws.online === false) return undefined;
      try {
        return (await backend.readTask(ws, target)) ? makeRef(ws, target) : undefined;
      } catch {
        return undefined;
      }
    }
    for (const ws of workspaces()) {
      if (ws.online === false) continue;
      const items = await backend.listTasks(ws, { scope: "all", query: target });
      if (items.some((task) => task.id === target)) return makeRef(ws, target);
    }
  }

  function resolveProject(token: string): ChannelWorkspace | undefined {
    const all = workspaces();
    if (/^\d+$/.test(token)) {
      const id = store.state.projectList[Number(token) - 1];
      return id ? all.find((ws) => ws.id === id) : undefined;
    }
    const lower = token.toLowerCase();
    return all.find(
      (ws) =>
        ws.id.toLowerCase() === lower ||
        ws.name.toLowerCase() === lower ||
        workspaceLabel(ws).toLowerCase() === lower,
    );
  }

  function resolveTargetProjectForPromote(token: string): ChannelWorkspace | undefined {
    const matched = resolveProject(token);
    if (matched) return matched;
    if (/^\d+$/.test(token) && store.state.projectList.length === 0) {
      return deps.projects()[Number(token) - 1];
    }
    return undefined;
  }

  function countUniqueTaskAttachments(state: TaskState): number {
    const ids = new Set<string>();
    for (const att of state.attachments) ids.add(att.id);
    for (const msg of state.messages) {
      for (const att of msg.attachments ?? []) ids.add(att.id);
    }
    return ids.size;
  }

  async function buildPromoteView(
    ref: TaskRef,
    opts: { closeSource?: boolean } = {},
  ): Promise<{ text: string; card: PromoteCardPayload }> {
    const ws = workspaceOfRef(ref);
    if (!ws || !isGeneralWorkspace(ws)) {
      throw new MangosteenError("invalid_input", "仅支持将通用会话转入项目");
    }
    const state = await readTaskStrict(ref);
    if (!state) throw new MangosteenError("not_found", "找不到该通用会话");

    const planMd = await backend.readTaskPlan?.(ws, ref.taskId).catch(() => null);
    const hasPlan = Boolean(planMd?.trim());
    const hasDiscussion = state.messages.length > 0 || Boolean(state.compactedSummary?.trim());
    const attachmentCount = countUniqueTaskAttachments(state);
    const carrySummary = [
      hasPlan ? "方案文档 plan.md" : null,
      hasDiscussion ? "讨论交接摘要" : null,
      attachmentCount > 0 ? `${attachmentCount} 个附件` : null,
    ].filter((item): item is string => Boolean(item));

    let sourceCloseNote: string | undefined;
    let closeSource = opts.closeSource !== false;
    const isRunning =
      Boolean(deps.executor.isTaskBusy?.(ref.root, ref.taskId)) || Boolean((await summaryOf(ref))?.isRunning);
    if (state.status === "closed") {
      sourceCloseNote = "原通用会话已关闭，本次转入不会修改其状态。";
      closeSource = false;
    } else if (isRunning) {
      sourceCloseNote = "原通用会话正在运行，转入后将保持打开。";
      closeSource = false;
    } else if (state.queuedTurns.length > 0) {
      sourceCloseNote = "原通用会话有排队中的消息，转入后将保持打开。";
      closeSource = false;
    }

    const projects = deps.projects().map((p, i) => ({
      index: i + 1,
      id: p.id,
      name: workspaceLabel(p),
      online: p.online !== false,
    }));
    const previousPromotions = (state.promotedTo ?? []).map((item) => ({
      projectId: item.projectId,
      projectName: item.projectName,
      taskId: item.taskId,
      taskTitle: item.taskTitle,
    }));
    const openUrl = taskOpenUrl(ws, ref.taskId);
    const card: PromoteCardPayload = {
      type: "promote",
      sourceProjectId: ws.id,
      sourceTaskId: ref.taskId,
      workspaceName: workspaceLabel(ws),
      title: state.title,
      index: taskIndexOf(ref),
      phase: "select",
      closeSource,
      ...(sourceCloseNote ? { sourceCloseNote } : {}),
      ...(carrySummary.length > 0 ? { carrySummary } : {}),
      ...(previousPromotions.length > 0 ? { previousPromotions } : {}),
      projects,
      ...(openUrl ? { openUrl } : {}),
    };
    const projectLines =
      projects.length === 0
        ? "当前没有可转入的项目，请先在 MGS 中添加项目。"
        : projects.map((p) => `- ${p.name}（${p.id}）${p.online ? "" : " [离线]"}`).join("\n");
    const text = [
      `${header(ref, state)} · 转入项目`,
      carrySummary.length > 0 ? `将携带：${carrySummary.join(" · ")}` : null,
      projectLines,
      projects.length > 0 ? "\n用法：/promote 项目名称 [首条指令]" : null,
    ]
      .filter(Boolean)
      .join("\n");
    return { text, card };
  }

  async function runPromoteToTarget(
    sourceRef: TaskRef,
    sourceWs: ChannelWorkspace,
    sourceState: TaskState,
    targetWs: ChannelWorkspace,
    opts: { closeSource: boolean; dispatchedPrompt?: boolean },
  ): Promise<{
    targetRef: TaskRef;
    message: ChannelOutboundMessage;
    targetTitle: string;
    projectName: string;
  }> {
    if (!backend.promoteGeneralTask) {
      throw new MangosteenError("invalid_input", "当前后端不支持将通用会话转入项目");
    }
    const wasAlreadyClosed = sourceState.status === "closed";
    const res = await backend.promoteGeneralTask(sourceWs, sourceRef.taskId, targetWs, {
      closeSource: opts.closeSource,
    });
    const targetRef = makeRef(targetWs, res.taskId);
    focus(targetRef, res.taskTitle);
    if (normalizeTaskRefNodeId(sourceWs.nodeId) === "local") {
      deps.onTaskUpdated({ root: sourceRef.root, id: sourceRef.taskId });
    }
    if (normalizeTaskRefNodeId(targetWs.nodeId) === "local") {
      deps.onTaskUpdated({ root: res.targetRoot, id: res.taskId, projectUpdated: true });
    }

    const carryParts = [
      res.copiedPlan ? "方案文档 `plan.md`" : null,
      res.hasSummary ? "讨论交接摘要" : null,
      res.copiedAttachmentsCount > 0 ? `${res.copiedAttachmentsCount} 个附件` : null,
    ].filter(Boolean);
    const sourceLine = res.sourceUpdateError
      ? `⚠️ 原通用会话未能自动更新/关闭（${res.sourceUpdateError}），可稍后手动关闭。`
      : res.sourceCloseSkippedReason === "running"
        ? "原通用会话仍在运行，已保持打开。"
        : res.sourceCloseSkippedReason === "queued_turns"
          ? "原通用会话存在排队中的消息，已保持打开。"
          : res.sourceCloseSkippedReason === "size_limit"
            ? "原通用会话记录接近容量上限，已保留原样。"
            : res.sourceClosed && !wasAlreadyClosed
              ? "原通用会话已自动归档关闭。"
              : wasAlreadyClosed
                ? "原通用会话保持已关闭状态。"
                : "原通用会话已保持打开。";
    const nextLine = opts.dispatchedPrompt
      ? "已自动切换为当前任务，并开始执行你附带的指令。"
      : "已自动切换为当前任务，直接发送消息即可基于前序讨论开始工作。";
    const statusLines = [
      `✅ 已转入项目 **${res.projectName}** 的新任务「${res.taskTitle}」。`,
      carryParts.length > 0 ? `**已携带内容**：${carryParts.join(" · ")}` : null,
      `<font color='grey'>${sourceLine}</font>`,
      `<font color='grey'>${nextLine}</font>`,
    ].filter(Boolean);
    const openUrl = taskOpenUrl(targetWs, res.taskId);
    const card: PromoteCardPayload = {
      type: "promote",
      sourceProjectId: sourceWs.id,
      sourceTaskId: sourceRef.taskId,
      workspaceName: workspaceLabel(sourceWs),
      title: sourceState.title,
      index: taskIndexOf(sourceRef),
      phase: "succeeded",
      closeSource: opts.closeSource,
      projects: [],
      targetProjectId: targetWs.id,
      targetProjectName: res.projectName,
      targetTaskId: res.taskId,
      targetTaskTitle: res.taskTitle,
      targetHasPlan: res.copiedPlan,
      statusMessage: statusLines.join("\n"),
      ...(openUrl ? { openUrl } : {}),
    };
    const plainLines = [
      `[${res.projectName}] ${res.taskTitle}`,
      `已从通用会话「${sourceState.title}」转入项目${carryParts.length > 0 ? `（${carryParts.join(" · ").replace(/`/g, "")}）` : ""}。`,
      sourceLine,
      nextLine,
    ];
    return {
      targetRef,
      message: { text: plainLines.join("\n"), card },
      targetTitle: res.taskTitle,
      projectName: res.projectName,
    };
  }

  async function pendingElicitationsForTask(ref: TaskRef): Promise<PendingElicitationItem[]> {
    const ws = workspaceOfRef(ref);
    if (!ws || ws.online === false) return [];
    const list = await backend.listPendingElicitations(ws);
    return list.filter((item) => item.taskId === ref.taskId);
  }

  function lastAssistantPreview(state: TaskState | null): string | undefined {
    const message = lastMessage(
      state,
      (msg) => (msg.role === "assistant" || msg.role === "reviewer") && Boolean(msg.text.trim()),
    );
    if (!message) return;
    const text = sanitizeMarkdownForFeishu(message.text.trim(), state?.worktree.path);
    return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
  }

  async function buildTasksView(): Promise<{ text: string; card: TasksCardPayload }> {
    const current = store.state.focus;
    const allWs = workspaces().filter((ws) => ws.online !== false);
    const results = await Promise.all(
      allWs.map(async (ws) => {
        const items = await backend.listTasks(ws, {});
        return items.map((task) => ({ task, ws }));
      }),
    );
    const tasks = results
      .flat()
      .sort((a, b) => b.task.updatedAt - a.task.updatedAt)
      .slice(0, LIST_LIMIT);
    store.state.taskList = tasks.map(({ task, ws }) => makeRef(ws, task.id));
    store.save();
    const items = tasks.map(({ task, ws }, i) => ({
      index: i + 1,
      projectId: ws.id,
      taskId: task.id,
      workspaceName: workspaceLabel(ws),
      title: task.title,
      status: task.derivedStatus,
      ...(task.mode ? { mode: task.mode } : {}),
      isRunning: task.isRunning,
      isFocus: sameTaskRef(current, makeRef(ws, task.id)),
    }));
    const text = items.length === 0
      ? "没有开放任务。直接发消息即可新建对话。"
      : `${items.map((item) => `${item.isFocus ? "★ " : ""}${item.index}. [${item.workspaceName}] ${item.title} · ${statusLabel(item.status)}${item.mode === "plan" ? " · Plan" : ""}`).join("\n")}\n\n用法：/use 编号 切换当前任务`;
    return { text, card: { type: "tasks", items } };
  }

  function buildProjectsView(): { text: string; card: ProjectsCardPayload } {
    const all = workspaces();
    const def = resolveDefaultWorkspace();
    store.state.projectList = all.map((ws) => ws.id);
    store.save();
    const items = all.map((ws, i) => ({
      index: i + 1,
      id: ws.id,
      name: workspaceLabel(ws),
      isGeneral: isGeneralWorkspace(ws),
      isDefault: ws.id === def.id && normalizeTaskRefNodeId(ws.nodeId) === normalizeTaskRefNodeId(def.nodeId),
    }));
    const text = `${items.map((ws) => `${ws.index}. ${ws.name}（${ws.id}）${ws.isDefault ? " [默认]" : ""}`).join("\n")}\n\n用法：/new 编号 需求`;
    return { text, card: { type: "projects", pendingProjectId: store.state.pendingProjectId, items } };
  }

  function formatModelTarget(target: ModelTarget | null, scope: ModelSlotScope = "lead"): string {
    if (!target) return scope === "review" ? "自动异构推荐" : "自动路由";
    return `${target.harness} / ${target.model}${target.reasoningEffort ? ` (${target.reasoningEffort})` : ""}`;
  }

  function activeModelNodeId(): string {
    if (store.state.focus) return normalizeTaskRefNodeId(store.state.focus.nodeId);
    if (store.state.pendingProjectId) {
      const ws = workspaceById(store.state.pendingProjectId);
      if (ws) return normalizeTaskRefNodeId(ws.nodeId);
    }
    return normalizeTaskRefNodeId(resolveDefaultWorkspace().nodeId);
  }

  function nodeDisplayName(nodeId: string): string | undefined {
    const norm = normalizeTaskRefNodeId(nodeId);
    const hasRemoteNodes = workspaces().some((ws) => normalizeTaskRefNodeId(ws.nodeId) !== "local");
    if (!hasRemoteNodes && norm === "local") return undefined;
    const fromBackend = backend.getNodeDisplayName?.(norm);
    if (fromBackend) return fromBackend;
    const wsWithNode = workspaces().find((ws) => normalizeTaskRefNodeId(ws.nodeId) === norm);
    return wsWithNode?.nodeName || (norm === "local" ? "本机" : norm);
  }

  function availableModels(nodeId?: string): ChannelModelOption[] {
    const targetNode = nodeId ?? activeModelNodeId();
    if (backend.listModelsForNode) {
      return backend.listModelsForNode(targetNode).slice(0, MODEL_LIST_LIMIT);
    }
    return (deps.listModels?.() ?? []).slice(0, MODEL_LIST_LIMIT);
  }

  function getModel(nodeId?: string, scope: ModelSlotScope = "lead"): ModelTarget | null {
    const targetNode = nodeId ?? activeModelNodeId();
    return scope === "review" ? store.getReviewOverride(targetNode) : store.getRunnerOverride(targetNode);
  }

  function setModel(target: ModelTarget | null, nodeId?: string, scope: ModelSlotScope = "lead") {
    const targetNode = nodeId ?? activeModelNodeId();
    if (scope === "review") {
      store.setReviewOverride(target, targetNode);
    } else {
      store.setRunnerOverride(target, targetNode);
    }
    store.save();
  }

  /**
   * Resolves the model target for a dispatch slot:
   * - `lead`: uses explicit lead override if still visible; otherwise lets executor auto-route.
   * - `review`: uses explicit review override if set; otherwise auto-picks a visible model from a
   *   different harness than the lead model for true heterogeneous review.
   */
  function resolveDispatchModel(
    wsNodeId: string,
    slot: ModelSlotScope,
    taskState?: TaskState | null,
  ): ModelTarget | undefined {
    const models = availableModels(wsNodeId);
    const hasModelCatalog = Boolean(deps.listModels || backend.listModelsForNode);
    const validateSlot = (scope: ModelSlotScope): ModelTarget | undefined => {
      let target = getModel(wsNodeId, scope) ?? undefined;
      if (target && hasModelCatalog && models.length > 0) {
        if (!models.some((m) => m.harness === target!.harness && m.model === target!.model)) {
          setModel(null, wsNodeId, scope);
          target = undefined;
        }
      }
      return target;
    };

    if (slot === "lead") {
      return validateSlot("lead");
    }

    const explicitReview = validateSlot("review");
    if (explicitReview) return explicitReview;

    const leadOverride = validateSlot("lead");
    const lastLeadRun = [...(taskState?.runs ?? [])].reverse().find((r) => r.action === "turn" || r.action === "plan");
    const leadHarness = leadOverride?.harness ?? lastLeadRun?.harness;
    if (leadHarness && models.length > 0) {
      const heterogeneous = models.find((m) => m.harness !== leadHarness);
      if (heterogeneous) {
        return {
          harness: heterogeneous.harness,
          model: heterogeneous.model,
          ...(heterogeneous.defaultEffort && !heterogeneous.effortLocked
            ? { reasoningEffort: heterogeneous.defaultEffort }
            : {}),
        };
      }
    }
    return leadOverride;
  }

  function buildModelsView(nodeId?: string, scope: ModelSlotScope = "lead"): { text: string; card: ModelsCardPayload } {
    const targetNode = nodeId ?? activeModelNodeId();
    const models = availableModels(targetNode);
    const leadCurrent = getModel(targetNode, "lead");
    const reviewCurrent = getModel(targetNode, "review");
    const current = scope === "review" ? reviewCurrent : leadCurrent;
    const nodeName = nodeDisplayName(targetNode);
    const items = models.map((item, i) => ({ index: i + 1, ...item }));
    const scopeTitle = scope === "review" ? "审查模型" : "主程模型";
    const lines = [
      ...(nodeName ? [`目标节点：${nodeName}`] : []),
      `当前${scopeTitle}：${formatModelTarget(current, scope)}`,
      `（主程：${formatModelTarget(leadCurrent, "lead")} ｜ 审查：${formatModelTarget(reviewCurrent, "review")}）`,
      ...(items.length === 0
        ? ["当前没有可用模型，请在 MGS 设置页检查 CLI 与模型配置。"]
        : items.map((item) => {
            const mark = current && current.harness === item.harness && current.model === item.model ? "★ " : "";
            return `${mark}${item.index}. [${item.harnessLabel}] ${item.model}`;
          })),
      "",
      scope === "review"
        ? "用法：/model review 编号 或 /model review auto 恢复自动异构"
        : "用法：/model 编号（设主程）｜ /model review 编号（设审查）｜ /model auto",
    ];
    return {
      text: lines.join("\n"),
      card: {
        type: "models",
        nodeId: targetNode,
        ...(nodeName ? { nodeName } : {}),
        scope,
        current,
        leadCurrent,
        reviewCurrent,
        items,
      },
    };
  }

  function resolveModelQuery(query: string, nodeId?: string): ChannelModelOption | undefined {
    const models = availableModels(nodeId);
    const trimmed = query.trim();
    if (/^\d+$/.test(trimmed)) return models[Number(trimmed) - 1];
    const lower = trimmed.toLowerCase();
    return models.find((m) => `${m.harness}/${m.model}`.toLowerCase() === lower || m.model.toLowerCase() === lower)
      ?? models.find((m) => m.label.toLowerCase() === lower)
      ?? models.find((m) => m.model.toLowerCase().includes(lower) || m.label.toLowerCase().includes(lower));
  }

  async function buildStatusView(ref: TaskRef, opts: { heading?: string; includePreview?: boolean } = {}): Promise<{ text: string; card: StatusCardPayload }> {
    const ws = workspaceOfRef(ref);
    const state = await readTask(ref);
    const summary = await summaryOf(ref);
    const pending = ws && ws.online !== false
      ? (await backend.listPendingElicitations(ws)).filter((item) => item.taskId === ref.taskId).length
      : 0;
    const planMd = ws && ws.online !== false && backend.readTaskPlan
      ? await backend.readTaskPlan(ws, ref.taskId).catch(() => null)
      : null;
    const status: TaskDerivedStatus = summary?.derivedStatus ?? (state?.status === "closed" ? "closed" : "idle");
    const isRunning = Boolean(summary?.isRunning);
    const isFocus = sameTaskRef(store.state.focus, ref);
    const preview = opts.includePreview ? lastAssistantPreview(state) : undefined;
    const nodeId = normalizeTaskRefNodeId(ref.nodeId);
    const modelLabel = formatModelTarget(getModel(nodeId, "lead"), "lead");
    const reviewModelLabel = formatModelTarget(getModel(nodeId, "review"), "review");
    const openUrl = taskOpenUrl(ws, ref.taskId);
    const mode = state?.mode ?? "auto";
    const isGeneral = isGeneralWorkspace(ws);
    const text = [
      opts.heading,
      header(ref, state),
      `状态：${statusLabel(status)}${mode === "plan" ? " · Plan 只读模式" : ""}`,
      `主程模型：${modelLabel}`,
      ...(!isGeneral ? [`审查模型：${reviewModelLabel}`] : []),
      state?.queuedTurns.length ? `排队：${state.queuedTurns.length} 条` : undefined,
      pending ? `等待你回答：${pending} 个问题` : undefined,
      preview ? `最近回复：${preview}` : undefined,
    ].filter(Boolean).join("\n");
    return {
      text,
      card: {
        type: "status",
        projectId: ws?.id ?? deps.general.id,
        workspaceName: ws ? workspaceLabel(ws) : "?",
        taskId: ref.taskId,
        title: state?.title ?? ref.taskId,
        index: taskIndexOf(ref),
        status,
        mode,
        isGeneral,
        hasPlan: Boolean(planMd?.trim()),
        isRunning,
        queuedCount: state?.queuedTurns.length ?? 0,
        pendingElicitations: pending,
        isFocus,
        modelLabel,
        ...(!isGeneral ? { reviewModelLabel } : {}),
        ...(preview ? { preview } : {}),
        ...(opts.heading ? { heading: opts.heading } : {}),
        ...(openUrl ? { openUrl } : {}),
      },
    };
  }

  async function buildDiffView(ref: TaskRef): Promise<{ text: string; card: DiffCardPayload }> {
    const ws = workspaceOfRef(ref);
    if (!ws) throw new MangosteenError("not_found", "找不到目标项目");
    if (ws.online === false) throw new MangosteenError("node_offline", offlineMessage(ws));
    if (!backend.getTaskDiff) throw new MangosteenError("capability_unsupported", "当前后端不支持查看 Diff");
    const state = await readTask(ref);
    const diff = await backend.getTaskDiff(ws, ref.taskId);
    const allFiles = diff.observation.files ?? [];
    const shown = allFiles.slice(0, DIFF_FILES_LIMIT).map((f) => ({
      path: f.path,
      status: f.status,
      additions: f.additions ?? 0,
      deletions: f.deletions ?? 0,
    }));
    const truncatedCount = Math.max(0, allFiles.length - shown.length);
    const openUrl = taskOpenUrl(ws, ref.taskId);
    const lines = [
      header(ref, state),
      diff.branch ? `分支：${diff.branch}${diff.baseBranch ? ` ← ${diff.baseBranch}` : ""}` : null,
      `变更统计：${diff.diffStats.filesChanged} 个文件 · +${diff.diffStats.additions} -${diff.diffStats.deletions}`,
      ...(shown.length === 0
        ? ["当前工作区暂无代码变更。"]
        : shown.map((f) => `- [${f.status || "M"}] ${f.path} (+${f.additions} -${f.deletions})`)),
      truncatedCount > 0 ? `… 另有 ${truncatedCount} 个变更文件，请在 MGS 查看完整 Diff` : null,
    ].filter(Boolean);
    return {
      text: lines.join("\n"),
      card: {
        type: "diff",
        projectId: ws.id,
        workspaceName: workspaceLabel(ws),
        taskId: ref.taskId,
        title: state?.title ?? ref.taskId,
        index: taskIndexOf(ref),
        branch: diff.branch,
        baseBranch: diff.baseBranch,
        filesChanged: diff.diffStats.filesChanged,
        additions: diff.diffStats.additions,
        deletions: diff.diffStats.deletions,
        files: shown,
        ...(truncatedCount > 0 ? { truncatedCount } : {}),
        ...(openUrl ? { openUrl } : {}),
      },
    };
  }

  async function buildPlanView(
    ref: TaskRef,
    opts: { heading?: string; note?: string; modelLabel?: string; planMarkdownOverride?: string | null } = {},
  ): Promise<{ text: string; card: PlanCardPayload }> {
    const ws = workspaceOfRef(ref);
    const state = await readTask(ref);
    const rawPlan =
      opts.planMarkdownOverride !== undefined
        ? opts.planMarkdownOverride
        : ws && ws.online !== false && backend.readTaskPlan
          ? await backend.readTaskPlan(ws, ref.taskId).catch(() => null)
          : null;
    const sanitized = rawPlan ? sanitizeMarkdownForFeishu(rawPlan.trim(), state?.worktree.path) : "";
    const hasPlan = Boolean(sanitized);
    const truncated = sanitized.length > PLAN_INLINE_LIMIT;
    const body = truncated ? `${sanitized.slice(0, PLAN_PREVIEW_LIMIT).trimEnd()}\n…` : sanitized;
    const outline = truncated ? extractMarkdownOutline(sanitized) : undefined;
    const mode = state?.mode ?? "auto";
    const openUrl = taskOpenUrl(ws, ref.taskId);
    const isGeneral = isGeneralWorkspace(ws);
    const text = [
      header(ref, state),
      opts.heading ?? (mode === "plan" ? "技术方案 · Plan 只读模式" : "当前技术方案"),
      opts.note,
      hasPlan ? truncateBody(sanitized) : "当前暂无 plan.md 方案文档。",
    ].filter(Boolean).join("\n");
    return {
      text,
      card: {
        type: "plan",
        projectId: ws?.id ?? deps.general.id,
        workspaceName: ws ? workspaceLabel(ws) : "?",
        taskId: ref.taskId,
        title: state?.title ?? ref.taskId,
        index: taskIndexOf(ref),
        ...(opts.heading ? { heading: opts.heading } : {}),
        mode,
        isGeneral,
        hasPlan,
        ...(opts.modelLabel ? { modelLabel: opts.modelLabel } : {}),
        ...(opts.note ? { note: opts.note } : {}),
        body,
        ...(outline?.length ? { outline } : {}),
        ...(truncated ? { truncated: true, totalChars: sanitized.length } : {}),
        ...(openUrl ? { openUrl } : {}),
      },
    };
  }

  function formatDeliverSignals(state: TaskState | null, diff: TaskDiffResponse): {
    checksSummary?: string;
    reviewSummary?: string;
  } {
    const fingerprint = diff.observation.fingerprint;
    let checksSummary: string | undefined;
    if (state?.latestChecks) {
      const stale = Boolean(fingerprint && state.latestChecks.codeTreeHash !== fingerprint);
      const passedOrSkipped = state.latestChecks.results.filter((r) => r.passed || r.skipped).length;
      const verified = state.latestChecks.results.filter((r) => r.passed && !r.skipped && !r.cancelled).length;
      const total = state.latestChecks.results.length;
      checksSummary = state.latestChecks.allPassed
        ? state.latestChecks.partial
          ? `◐ 已验证 ${verified}/${state.latestChecks.applicableCount ?? total}${stale ? "（已过期）" : ""}`
          : `✓ ${passedOrSkipped}/${total} 通过${stale ? "（已过期）" : ""}`
        : `✗ 存在失败项（${passedOrSkipped}/${total} 通过）${stale ? "（已过期）" : ""}`;
    }
    let reviewSummary: string | undefined;
    if (state?.latestReview) {
      const stale = Boolean(fingerprint && state.latestReview.reviewedCodeTreeHash !== fingerprint);
      const v = state.latestReview.verdict;
      const label = v === "pass" ? "✓ 通过" : v === "block" ? "⛔ 阻塞项" : "⚠️ 关注项";
      reviewSummary = `${label}${stale ? "（已过期）" : ""}`;
    }
    return { checksSummary, reviewSummary };
  }

  async function buildDeliverView(
    ref: TaskRef,
    opts: {
      mode?: "merge" | "commit" | "pr";
      commitMessage?: string;
      suggestedByAi?: boolean;
      naturalIntentHint?: string;
      escapeToken?: string;
    } = {},
  ): Promise<{ text: string; card: DeliverCardPayload }> {
    const ws = workspaceOfRef(ref);
    if (!ws) throw new MangosteenError("not_found", "找不到目标项目");
    if (ws.online === false) throw new MangosteenError("node_offline", offlineMessage(ws));
    if (isGeneralWorkspace(ws)) throw new MangosteenError("invalid_input", "通用会话未绑定代码仓库，不支持交付操作");
    if (!backend.getTaskDiff) throw new MangosteenError("capability_unsupported", "当前后端不支持查看交付信息");

    const state = await readTask(ref);
    if (!state) throw new MangosteenError("not_found", "找不到该任务");
    const openUrl = taskOpenUrl(ws, ref.taskId);

    const isOpenStagedBranchCommit =
      state.delivery?.mode === "branch_commit" &&
      state.status !== "closed" &&
      Boolean(state.worktree.enabled && state.worktree.path);
    let prefetchedDiff: Awaited<ReturnType<NonNullable<typeof backend.getTaskDiff>>> | null = null;
    let hasNewWorktreeChanges = false;
    if (isOpenStagedBranchCommit) {
      prefetchedDiff = await backend.getTaskDiff(ws, ref.taskId).catch(() => null);
      hasNewWorktreeChanges = Boolean(
        prefetchedDiff &&
          prefetchedDiff.isWorktree &&
          (prefetchedDiff.diffStats.filesChanged > 0 ||
            prefetchedDiff.diffStats.additions > 0 ||
            prefetchedDiff.diffStats.deletions > 0),
      );
    }

    // Already locally merged, OR attached-branch committed with no newer un-delivered edits
    // (whether closed/released or still open with a clean kept worktree): show receipt directly.
    if (
      state.delivery?.mode === "local_merge" ||
      (state.delivery?.mode === "branch_commit" &&
        (state.status === "closed" || !state.worktree.path || !hasNewWorktreeChanges))
    ) {
      const d = state.delivery;
      const isBranchCommit = d.mode === "branch_commit";
      const targetBranch = d.targetBranch ?? (isBranchCommit ? state.worktree.branch : state.worktree.baseBranch) ?? "main";
      const cardMode: "merge" | "commit" = isBranchCommit ? "commit" : "merge";
      const remoteName = d.pushRemote || "origin";
      const diff = prefetchedDiff ?? (await backend.getTaskDiff(ws, ref.taskId).catch(() => null));
      const hasOrigin = resolveHasOriginRemote(diff);
      const worktreeKept = Boolean(state.worktree.enabled && state.worktree.path);
      if (d.pushedToRemote === true) {
        const msg = isBranchCommit
          ? `✅ 已提交到分支 \`${targetBranch}\`（\`${d.shortHash ?? ""}\`）并推送至 \`${remoteName}\`${worktreeKept ? "，Worktree 已保留" : ""}。`
          : `✅ 已合入 \`${targetBranch}\`（\`${d.shortHash ?? ""}\`）并推送至 \`${remoteName}\`。`;
        return {
          text: `${header(ref, state)}\n${msg}`,
          card: {
            type: "deliver",
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            taskId: ref.taskId,
            title: state.title,
            index: taskIndexOf(ref),
            phase: "succeeded",
            mode: cardMode,
            branchMode: state.worktree.branchMode,
            branch: state.worktree.branch,
            baseBranch: d.targetBranch ?? state.worktree.baseBranch,
            targetBranch,
            filesChanged: d.filesCount ?? 0,
            additions: diff?.diffStats.additions ?? 0,
            deletions: diff?.diffStats.deletions ?? 0,
            commitMessage: d.commitMessage ?? state.title,
            ...(d.commitHash ? { commitHash: d.commitHash } : {}),
            statusMessage: msg,
            ...(openUrl ? { openUrl } : {}),
          },
        };
      }
      if (d.pushedToRemote === false && d.pushError) {
        const msg = isBranchCommit
          ? `⚠️ 已提交到本地分支 \`${targetBranch}\`（\`${d.shortHash ?? ""}\`），但推送到 \`${remoteName}\` 失败：${d.pushError}`
          : `⚠️ 已合入本地 \`${targetBranch}\`（\`${d.shortHash ?? ""}\`），但推送到 \`${remoteName}\` 失败：${d.pushError}`;
        return {
          text: `${header(ref, state)}\n${msg}`,
          card: {
            type: "deliver",
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            taskId: ref.taskId,
            title: state.title,
            index: taskIndexOf(ref),
            phase: "partial_push_failed",
            mode: cardMode,
            branchMode: state.worktree.branchMode,
            branch: state.worktree.branch,
            baseBranch: d.targetBranch ?? state.worktree.baseBranch,
            targetBranch,
            filesChanged: d.filesCount ?? 0,
            additions: diff?.diffStats.additions ?? 0,
            deletions: diff?.diffStats.deletions ?? 0,
            hasOriginRemote: true,
            commitMessage: d.commitMessage ?? state.title,
            ...(d.commitHash ? { commitHash: d.commitHash } : {}),
            statusMessage: msg,
            ...(openUrl ? { openUrl } : {}),
          },
        };
      }
      const msg = isBranchCommit
        ? `✅ 已提交到本地分支 \`${targetBranch}\`（\`${d.shortHash ?? ""}\`），${worktreeKept ? "Worktree 已保留" : "Worktree 已释放"}。`
        : `✅ 已合入本地 \`${targetBranch}\`（\`${d.shortHash ?? ""}\`），Worktree 已清理。`;
      return {
        text: `${header(ref, state)}\n${msg}`,
        card: {
          type: "deliver",
          projectId: ws.id,
          workspaceName: workspaceLabel(ws),
          taskId: ref.taskId,
          title: state.title,
          index: taskIndexOf(ref),
          phase: "succeeded",
          mode: cardMode,
          branchMode: state.worktree.branchMode,
          branch: state.worktree.branch,
          baseBranch: d.targetBranch ?? state.worktree.baseBranch,
          targetBranch,
          filesChanged: d.filesCount ?? 0,
          additions: diff?.diffStats.additions ?? 0,
          deletions: diff?.diffStats.deletions ?? 0,
          hasOriginRemote: hasOrigin,
          canPushAfterMerge: hasOrigin,
          commitMessage: d.commitMessage ?? state.title,
          ...(d.commitHash ? { commitHash: d.commitHash } : {}),
          statusMessage: msg,
          ...(openUrl ? { openUrl } : {}),
        },
      };
    }

    // Already delivered via merged PR: show read-only merged PR receipt directly.
    if (state.delivery?.pr?.state === "merged") {
      const pr = state.delivery.pr;
      const diff = await backend.getTaskDiff(ws, ref.taskId).catch(() => null);
      const msg = `✅ PR #${pr.number} 已合并：${pr.title}\n${pr.url}`;
      return {
        text: `${header(ref, state)}\n${msg}`,
        card: {
          type: "deliver",
          projectId: ws.id,
          workspaceName: workspaceLabel(ws),
          taskId: ref.taskId,
          title: state.title,
          index: taskIndexOf(ref),
          phase: "succeeded",
          mode: "pr",
          branch: pr.headBranch ?? state.worktree.branch,
          baseBranch: pr.baseBranch ?? state.worktree.baseBranch,
          filesChanged: state.delivery.filesCount ?? diff?.diffStats.filesChanged ?? 0,
          additions: diff?.diffStats.additions ?? 0,
          deletions: diff?.diffStats.deletions ?? 0,
          remoteProvider: pr.provider,
          remoteRepo: pr.repo,
          commitMessage: state.delivery.commitMessage ?? pr.title ?? state.title,
          prUrl: pr.url,
          canSyncPr: false,
          statusMessage: msg,
          ...(openUrl ? { openUrl } : {}),
        },
      };
    }

    const diff = prefetchedDiff ?? (await backend.getTaskDiff(ws, ref.taskId));
    const hasChanges =
      diff.diffStats.filesChanged > 0 || diff.diffStats.additions > 0 || diff.diffStats.deletions > 0;
    const existingPr = state.delivery?.pr
      ? {
          number: state.delivery.pr.number,
          url: state.delivery.pr.url,
          state: state.delivery.pr.state,
          title: state.delivery.pr.title,
        }
      : null;
    const hasActiveWorktree = Boolean(state.worktree.enabled && diff.isWorktree);

    if (!hasActiveWorktree || state.status === "closed") {
      if (existingPr) {
        const msg =
          existingPr.state === "open"
            ? `📌 PR #${existingPr.number} 正在评审中（本地 Worktree 已释放）：${existingPr.title ?? state.title}\n${existingPr.url}`
            : `⚪ PR #${existingPr.number} 已关闭（本地 Worktree 已释放）：${existingPr.title ?? state.title}\n${existingPr.url}`;
        return {
          text: `${header(ref, state)}\n${msg}`,
          card: {
            type: "deliver",
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            taskId: ref.taskId,
            title: state.title,
            index: taskIndexOf(ref),
            phase: "succeeded",
            mode: "pr",
            branch: state.delivery?.pr?.headBranch ?? state.worktree.branch,
            baseBranch: state.delivery?.pr?.baseBranch ?? state.worktree.baseBranch,
            filesChanged: state.delivery?.filesCount ?? diff.diffStats.filesChanged,
            additions: diff.diffStats.additions,
            deletions: diff.diffStats.deletions,
            remoteProvider: state.delivery?.pr?.provider ?? diff.remoteProvider,
            remoteRepo: state.delivery?.pr?.repo ?? diff.remoteRepo,
            commitMessage: state.delivery?.commitMessage ?? existingPr.title ?? state.title,
            prUrl: existingPr.url,
            canSyncPr: existingPr.state === "open",
            statusMessage: msg,
            ...(openUrl ? { openUrl } : {}),
          },
        };
      }
      if (state.status === "closed") {
        throw new MangosteenError("invalid_transition", "该任务已关闭，无法执行交付操作");
      }
      throw new MangosteenError("invalid_input", "当前任务没有活跃的 Worktree 沙箱可交付");
    }

    const runningNow =
      (normalizeTaskRefNodeId(ws.nodeId) === "local" && Boolean(deps.executor.isTaskBusy?.(ref.root, ref.taskId))) ||
      Boolean((await summaryOf(ref))?.isRunning);
    if (runningNow) {
      throw new MangosteenError("conflict", "任务正在运行中，请等待当前轮完成后再交付");
    }

    if (!hasChanges && !existingPr) {
      throw new MangosteenError("invalid_input", "当前沙箱相对主干暂无代码改动可交付");
    }

    const fallback = buildFallbackDeliveryText({
      subject: diff.suggestedCommitMessage || state.title,
      files: diff.observation.files,
      diffStats: diff.diffStats,
    });
    const commitMessage = opts.commitMessage?.trim() || fallback.subject || state.title;
    const branchMode = diff.branchMode ?? state.worktree.branchMode ?? "spawn";
    const isAttach = branchMode === "attach";
    const targetBranch = diff.baseBranch ?? state.worktree.baseBranch ?? "main";
    const targetWorktreeDirty = isAttach
      ? false
      : diff.targetWorktreeDirty !== undefined
        ? Boolean(diff.targetWorktreeDirty)
        : Boolean(diff.mainDirty);
    const targetWorktreeDirtyFilesCount = isAttach
      ? 0
      : diff.targetWorktreeDirtyFilesCount ?? diff.mainDirtyFilesCount ?? 0;
    const { checksSummary, reviewSummary } = formatDeliverSignals(state, diff);
    const hasOriginRemote = resolveHasOriginRemote(diff);
    const canGuidePr = Boolean(diff.remoteProvider && hasOriginRemote);
    const defaultMode: "merge" | "commit" | "pr" = isAttach
      ? canGuidePr && existingPr?.state === "open"
        ? "pr"
        : "commit"
      : canGuidePr && (existingPr?.state === "open" || targetWorktreeDirty)
        ? "pr"
        : "merge";
    const mode: "merge" | "commit" | "pr" =
      opts.mode === "pr"
        ? "pr"
        : opts.mode === "commit"
          ? "commit"
          : opts.mode === "merge"
            ? isAttach
              ? "commit"
              : "merge"
            : defaultMode;
    const targetLabelText =
      targetBranch === "main" || targetBranch === "master" ? "本地主干" : `分支 \`${targetBranch}\``;
    const dirtyWhereText =
      diff.targetBranchCheckedOutIn === "other_worktree"
        ? `分支 \`${targetBranch}\` 所在工作区`
        : "主仓库工作区";

    const textLines = [
      header(ref, state),
      opts.naturalIntentHint ?? "确认交付当前任务：",
      isAttach
        ? diff.branch
          ? `附着分支：${diff.branch}`
          : null
        : diff.branch
          ? `分支：${diff.branch} → ${targetBranch}`
          : null,
      `变更：${diff.diffStats.filesChanged} 个文件 (+${diff.diffStats.additions} -${diff.diffStats.deletions})`,
      checksSummary ? `检查：${checksSummary}` : null,
      reviewSummary ? `审查：${reviewSummary}` : null,
      targetWorktreeDirty
        ? `提示：${dirtyWhereText}存在${targetWorktreeDirtyFilesCount > 0 ? ` ${targetWorktreeDirtyFilesCount} 个` : ""}未提交改动，暂无法直接合入${targetLabelText}${canGuidePr ? "，建议改为推送并创建 PR" : "，请先提交或暂存后再合入"}`
        : null,
      `提交信息：${commitMessage}`,
    ].filter(Boolean);

    return {
      text: textLines.join("\n"),
      card: {
        type: "deliver",
        projectId: ws.id,
        workspaceName: workspaceLabel(ws),
        taskId: ref.taskId,
        title: state.title,
        index: taskIndexOf(ref),
        phase: "confirm",
        mode,
        branchMode,
        branch: diff.branch,
        baseBranch: diff.baseBranch,
        targetBranch,
        ...(diff.targetBranchCheckedOutIn ? { targetBranchCheckedOutIn: diff.targetBranchCheckedOutIn } : {}),
        filesChanged: diff.diffStats.filesChanged,
        additions: diff.diffStats.additions,
        deletions: diff.diffStats.deletions,
        behindCommits: diff.behindCommits ?? 0,
        ...(targetWorktreeDirty
          ? {
              mainDirty: true,
              mainDirtyFilesCount: targetWorktreeDirtyFilesCount,
              targetWorktreeDirty: true,
              targetWorktreeDirtyFilesCount,
            }
          : {}),
        hasOriginRemote,
        remoteProvider: diff.remoteProvider,
        remoteRepo: diff.remoteRepo,
        ...(checksSummary ? { checksSummary } : {}),
        ...(reviewSummary ? { reviewSummary } : {}),
        commitMessage,
        ...(opts.suggestedByAi ? { suggestedByAi: true } : {}),
        ...(existingPr ? { existingPr } : {}),
        ...(opts.naturalIntentHint ? { naturalIntentHint: opts.naturalIntentHint } : {}),
        ...(opts.escapeToken ? { escapeToken: opts.escapeToken } : {}),
        ...(openUrl ? { openUrl } : {}),
      },
    };
  }

  function buildProgressMessage(entry: ActiveProgressCard, phase: ProgressCardPayload["phase"], stageText?: string): ChannelOutboundMessage {
    const ws = workspaceOfRef(entry.ref);
    const openUrl = taskOpenUrl(ws, entry.ref.taskId);
    const elapsedSec = Math.max(1, Math.round((Date.now() - entry.startedAt) / 1000));
    const currentStage = stageText ?? entry.stageText;
    const text = [header(entry.ref, { title: entry.title } as TaskState), entry.note, currentStage].filter(Boolean).join("\n");
    return {
      text,
      card: {
        type: "progress",
        projectId: entry.projectId,
        workspaceName: entry.workspaceName,
        taskId: entry.ref.taskId,
        title: entry.title,
        index: taskIndexOf(entry.ref),
        kind: entry.kind,
        ...(entry.mode ? { mode: entry.mode } : {}),
        phase,
        stageText: currentStage,
        ...(entry.note ? { note: entry.note } : {}),
        ...(entry.modelLabel ? { modelLabel: entry.modelLabel } : {}),
        ...(entry.toolCount > 0 ? { toolCount: entry.toolCount } : {}),
        ...(phase !== "running" ? { elapsedSec } : {}),
        ...(openUrl ? { openUrl } : {}),
      },
    };
  }

  function flushProgressPatch(map: Map<string, ActiveProgressCard>, key: string): void {
    const entry = map.get(key);
    if (!entry || !deps.updateMessage || stopped || entry.patching || entry.finalized) return;
    entry.dirty = false;
    entry.patching = true;
    entry.lastPatchedAt = Date.now();
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const ok = await deps.updateMessage!(entry.messageId, buildProgressMessage(entry, "running"));
        if (!ok && map.get(key) === entry) {
          if (entry.timer) clearTimeout(entry.timer);
          map.delete(key);
          return;
        }
      } catch {
        // Best-effort live progress update.
      } finally {
        entry.patching = false;
        if (entry.inFlightPatch === run) entry.inFlightPatch = null;
      }
      if (!entry.finalized && entry.dirty && map.get(key) === entry && !stopped) {
        scheduleProgressPatch(map, key);
      }
    })();
    entry.inFlightPatch = run;
  }

  function scheduleProgressPatch(map: Map<string, ActiveProgressCard>, key: string) {
    const entry = map.get(key);
    if (!entry || !deps.updateMessage || stopped || entry.finalized) return;
    entry.dirty = true;
    if (entry.timer || entry.patching) return;
    const wait = Math.max(0, progressThrottleMs - (Date.now() - entry.lastPatchedAt));
    if (wait === 0) {
      flushProgressPatch(map, key);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      flushProgressPatch(map, key);
    }, wait);
  }

  function updateProgressStage(
    ref: TaskRef,
    stageText: string,
    opts: { incrementTool?: boolean; modelLabel?: string; silent?: boolean } = {},
  ) {
    const key = taskKey(ref);
    const entry = activeProgress.get(key);
    if (!entry) {
      const pre = preAckStages.get(key);
      if (pre) {
        if (opts.incrementTool) pre.toolCount += 1;
        if (opts.modelLabel) pre.modelLabel = opts.modelLabel;
        if (stageText && !opts.silent) pre.stageText = stageText;
      }
      return;
    }
    if (stopped || entry.finalized) return;
    let changed = false;
    if (opts.incrementTool) {
      entry.toolCount += 1;
      changed = true;
    }
    if (opts.modelLabel && entry.modelLabel !== opts.modelLabel) {
      entry.modelLabel = opts.modelLabel;
      changed = true;
    }
    if (stageText && !opts.silent && entry.stageText !== stageText) {
      entry.stageText = stageText;
      changed = true;
    }
    if (changed) scheduleProgressPatch(activeProgress, key);
  }

  async function finalizeProgressCard(
    map: Map<string, ActiveProgressCard>,
    ref: TaskRef,
    status: "succeeded" | "failed" | "cancelled",
    customStage?: string,
  ) {
    const key = taskKey(ref);
    const entry = map.get(key);
    if (!entry) return;
    entry.finalized = true;
    entry.dirty = false;
    map.delete(key);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.inFlightPatch) {
      await entry.inFlightPatch.catch(() => {});
    }
    if (!deps.updateMessage || stopped) return;
    const finalStage =
      customStage ??
      (status === "succeeded" ? "已完成，结果已发送到下方"
        : status === "cancelled" ? "已停止运行"
          : "运行失败，详情见下方");
    await deps.updateMessage(entry.messageId, buildProgressMessage(entry, status, finalStage)).catch(() => {});
  }

  async function handlePipelinePhaseEvent(
    ref: TaskRef,
    phase: string | null,
    checkName?: string,
  ): Promise<void> {
    if (stopped || !store.isTracked(ref)) return;
    const ws = workspaceOfRef(ref);
    if (!ws) return;
    const key = taskKey(ref);

    if (phase === "checks" || phase === "heal_prepare") {
      const stageText =
        phase === "heal_prepare"
          ? "检查未通过，正在启动自动修复…"
          : checkName
            ? `正在自动检查：${checkName}…`
            : "正在运行项目自动检查…";
      const existing = activeChecksProgress.get(key);
      if (existing && !existing.finalized) {
        if (existing.stageText !== stageText) {
          existing.stageText = stageText;
          scheduleProgressPatch(activeChecksProgress, key);
        }
        return;
      }
      if (creatingChecksProgress.has(key)) {
        await creatingChecksProgress.get(key);
        const created = activeChecksProgress.get(key);
        if (created && !created.finalized && created.stageText !== stageText) {
          created.stageText = stageText;
          scheduleProgressPatch(activeChecksProgress, key);
        }
        return;
      }
      const createPromise = (async () => {
        const state = await readTask(ref);
        const title = state?.title ?? ref.taskId;
        const openUrl = taskOpenUrl(ws, ref.taskId);
        const msg: ChannelOutboundMessage = {
          text: `${header(ref, state)}\n${stageText}`,
          card: {
            type: "progress",
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            taskId: ref.taskId,
            title,
            index: taskIndexOf(ref),
            kind: "checks",
            phase: "running",
            stageText,
            ...(openUrl ? { openUrl } : {}),
          },
        };
        const messageId = await send(msg, `${ref.taskId}:checks:${Date.now()}`, ref, "ack").catch(() => undefined);
        if (messageId && deps.updateMessage && !stopped) {
          activeChecksProgress.set(key, {
            messageId,
            ref,
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            title,
            kind: "checks",
            startedAt: Date.now(),
            stageText,
            toolCount: 0,
            lastPatchedAt: Date.now(),
            dirty: false,
            timer: null,
            patching: false,
            inFlightPatch: null,
            finalized: false,
          });
        }
      })().finally(() => {
        creatingChecksProgress.delete(key);
      });
      creatingChecksProgress.set(key, createPromise);
      await createPromise;
      return;
    }

    if (phase === null) {
      if (creatingChecksProgress.has(key)) {
        await creatingChecksProgress.get(key);
      }
      if (!activeChecksProgress.has(key)) return;
      const state = await readTask(ref);
      const snap = state?.latestChecks;
      if (snap) {
        const lines = snap.results.map((r) => {
          const icon = r.skipped ? "⊘" : r.passed ? "✓" : "✗";
          const dur = r.skipped ? "跳过" : `${(r.durationMs / 1000).toFixed(1)}s`;
          return `${icon} ${r.name} (${dur})`;
        });
        const stage = lines.length > 0 ? lines.join(" · ") : snap.allPassed ? "全部检查通过" : "存在失败检查项";
        await finalizeProgressCard(
          activeChecksProgress,
          ref,
          snap.allPassed ? "succeeded" : "failed",
          stage,
        );
      } else {
        await finalizeProgressCard(activeChecksProgress, ref, "succeeded", "自动检查已结束");
      }
    }
  }

  async function downloadInboundResources(messageId: string, resources: InboundResource[]): Promise<StageUploadInput[]> {
    if (!resources.length) return [];
    if (!deps.downloadResource) {
      throw new MangosteenError("capability_unsupported", "当前渠道未启用附件下载");
    }
    const files: StageUploadInput[] = [];
    for (const [index, resource] of resources.entries()) {
      const bytes = await deps.downloadResource(messageId, resource);
      let name = resource.name?.trim() || "";
      if (resource.type === "image") {
        const detected = detectRasterImageFormat(bytes);
        if (!detected) {
          throw new MangosteenError("invalid_input", "无法识别图片格式，仅支持 PNG/JPEG/GIF/WebP");
        }
        const base = name.replace(/\.[^.]+$/, "") || `feishu-image-${index + 1}`;
        name = `${base}.${detected.ext}`;
      } else if (!name) {
        name = `feishu-file-${index + 1}`;
      }
      files.push({ name, bytes });
    }
    return files;
  }

  async function dispatch(
    ref: TaskRef,
    text: string,
    sourceId: string,
    opts: {
      note?: string;
      resources?: InboundResource[];
      expectedFocusEpoch?: number;
      skillName?: string;
      mode?: TaskInteractionMode;
      slot?: ModelSlotScope;
    } = {},
  ) {
    const ws = workspaceOfRef(ref);
    if (!ws) {
      await send("找不到目标项目。", `${sourceId}:ack`, ref, "info");
      return;
    }
    if (ws.online === false) {
      await send(`${header(ref)}\n${offlineMessage(ws)}`, `${sourceId}:ack`, ref, "info");
      return;
    }
    if (opts.expectedFocusEpoch === undefined || opts.expectedFocusEpoch === focusEpoch) {
      focus(ref);
    } else {
      store.track(ref);
      store.save();
    }
    const key = taskKey(ref);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    pendingAcks.set(key, gate);
    preAckStages.set(key, { toolCount: 0 });
    try {
      let status: string;
      let dispatchedKind: string | undefined;
      let latestState: TaskState | null = null;
      let chosenModelLabel: string | undefined;
      let effectiveMode: TaskInteractionMode | undefined = opts.mode;
      try {
        const files = opts.resources?.length ? await downloadInboundResources(sourceId, opts.resources) : undefined;
        const prompt = text.trim() || (opts.resources?.every((r) => r.type === "image") ? "请查看图片附件并回复" : "请查看附件并回复");
        const wsNodeId = normalizeTaskRefNodeId(ws.nodeId);
        const preState = await readTask(ref);
        effectiveMode = opts.mode ?? preState?.mode;
        const slot: ModelSlotScope = opts.slot ?? (/^\/review(?:\s|$)/i.test(prompt) ? "review" : "lead");
        const runnerOverride = resolveDispatchModel(wsNodeId, slot, preState);
        if (runnerOverride) {
          chosenModelLabel = formatModelTarget(runnerOverride, slot);
        }
        const result = await backend.dispatchTaskTurn(ws, ref.taskId, {
          text: prompt,
          ...(opts.mode ? { mode: opts.mode } : {}),
          ...(files?.length ? { files } : {}),
          ...(runnerOverride ? { runnerOverride } : {}),
          ...(opts.skillName ? { skillName: opts.skillName } : {}),
        });
        dispatchedKind = result.kind;
        latestState = await readTask(ref);
        effectiveMode = opts.mode ?? latestState?.mode ?? effectiveMode;
        const queued = latestState?.queuedTurns.length ?? 0;
        const attCount = result.attachmentCount ?? files?.length ?? 0;
        const attNote = attCount > 0 ? `（已附带 ${attCount} 个附件）` : "";
        status = result.kind === "queued" ? `已排队（第 ${Math.max(queued, 1)} 条）${attNote}，当前运行结束后处理`
          : result.kind === "steered" ? `已插入当前运行${attNote}`
          : result.kind === "checks" ? (result.checksAllPassed ? "检查全部通过" : "检查未全部通过")
          : result.kind === "compacted" ? "上下文已压缩"
          : `已发送${attNote}，正在处理…`;
      } catch (error) {
        status = `启动失败${error instanceof MangosteenError ? `：${error.message}` : "，请在 MGS 查看详情"}`;
      }
      const early = preAckStages.get(key);
      preAckStages.delete(key);
      const initialStage = early?.stageText || status;
      const initialModel = early?.modelLabel || chosenModelLabel;
      const initialToolCount = early?.toolCount ?? 0;
      const ackText = [header(ref, latestState), opts.note, initialStage].filter(Boolean).join("\n");
      const openUrl = taskOpenUrl(ws, ref.taskId);
      const ackMessage: ChannelOutboundMessage = dispatchedKind === "dispatched"
        ? {
            text: ackText,
            card: {
              type: "progress",
              projectId: ws.id,
              workspaceName: workspaceLabel(ws),
              taskId: ref.taskId,
              title: latestState?.title ?? ref.taskId,
              index: taskIndexOf(ref),
              kind: "run",
              ...(effectiveMode ? { mode: effectiveMode } : {}),
              phase: "running",
              stageText: initialStage,
              ...(opts.note ? { note: opts.note } : {}),
              ...(initialModel ? { modelLabel: initialModel } : {}),
              ...(initialToolCount > 0 ? { toolCount: initialToolCount } : {}),
              ...(openUrl ? { openUrl } : {}),
            },
          }
        : { text: ackText };
      const messageId = await send(ackMessage, `${sourceId}:ack`, ref, "ack")
        .catch(() => {
          console.warn("[mangosteen] 渠道确认消息发送失败");
          return undefined;
        });
      if (dispatchedKind === "dispatched" && messageId && deps.updateMessage) {
        const prev = activeProgress.get(key);
        if (prev?.timer) clearTimeout(prev.timer);
        activeProgress.set(key, {
          messageId,
          ref,
          projectId: ws.id,
          workspaceName: workspaceLabel(ws),
          title: latestState?.title ?? ref.taskId,
          kind: "run",
          mode: effectiveMode,
          codeRoot: latestState?.worktree.path ?? ws.root,
          ...(opts.note ? { note: opts.note } : {}),
          ...(initialModel ? { modelLabel: initialModel } : {}),
          startedAt: Date.now(),
          stageText: initialStage,
          toolCount: initialToolCount,
          lastPatchedAt: Date.now(),
          dirty: false,
          timer: null,
          patching: false,
          inFlightPatch: null,
          finalized: false,
        });
      }
    } finally {
      preAckStages.delete(key);
      release();
      if (pendingAcks.get(key) === gate) pendingAcks.delete(key);
    }
  }

  async function createAndDispatch(
    ws: ChannelWorkspace,
    text: string,
    sourceId: string,
    opts: { note?: string; resources?: InboundResource[]; skillName?: string; mode?: TaskInteractionMode } = {},
  ) {
    if (ws.online === false) {
      await send(offlineMessage(ws), `${sourceId}:offline`);
      return;
    }
    const expectedFocusEpoch = focusEpoch;
    const initialPrompt = text.trim() || (opts.resources?.every((r) => r.type === "image") ? "图片附件" : "文件附件");
    const isGeneral = isGeneralWorkspace(ws);
    const created = await backend.createTask(ws, {
      initialPrompt,
      useWorktree: !isGeneral,
      ...(opts.mode ? { mode: opts.mode } : {}),
    });
    const ref = makeRef(ws, created.id);
    if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
      deps.onTaskUpdated({ root: ws.root, id: created.id });
    }
    await dispatch(ref, text, sourceId, { ...opts, expectedFocusEpoch });
  }

  async function submitElicitationItem(
    ref: TaskRef,
    item: PendingElicitationItem,
    text: string,
    sourceId: string,
    opts: { directReply?: boolean } = {},
  ) {
    const ws = workspaceOfRef(ref);
    if (!ws) return send("找不到引用对应的项目。", `${sourceId}:answer`);
    if (ws.online === false) return send(`${header(ref)}\n${offlineMessage(ws)}`, `${sourceId}:answer`, ref, "info");
    const state = await readTask(ref);
    const parsed =
      item.mode === "url"
        ? /^(取消|\/cancel|cancel|放弃)$/i.test(text.trim())
          ? { ok: true as const, response: { action: "cancel" as const } }
          : /^(拒绝|\/decline|decline)$/i.test(text.trim())
            ? { ok: true as const, response: { action: "decline" as const } }
            : /^(确认|完成|已完成|继续|ok|yes|done)$/i.test(text.trim())
              ? { ok: true as const, response: { action: "accept" as const } }
              : { ok: false as const, error: "请先完成页面授权，再点击「已完成授权并继续」或回复「已完成」" }
        : parseElicitationAnswer(item.fields, text);
    if (!parsed.ok) {
      if (opts.directReply) {
        return send(
          `${header(ref, state)}\n任务正在等待你回答问题：${parsed.error}。请点击提问卡片按钮、直接回复有效答案，或「引用提问消息」回复，也可以发送 /stop 停止。`,
          `${sourceId}:answer`,
          ref,
          "info",
        );
      }
      return send(`${header(ref, state)}\n${parsed.error}。请重新回复或「引用提问消息」回复。`, `${sourceId}:answer`, ref, "info");
    }
    try {
      await backend.resolveElicitation(ws, item.runId, item.elicitationId, parsed.response);
    } catch (error) {
      const reason = error instanceof MangosteenError ? error.message : "提交失败，请在 MGS 处理";
      return send(`${header(ref, state)}\n${reason}`, `${sourceId}:answer`, ref, "info");
    }
    focus(ref);
    const done = parsed.response.action === "accept" ? "已提交回答，任务继续运行" : "已放弃回答";
    return send(`${header(ref, state)}\n${done}`, `${sourceId}:answer`, ref, "ack");
  }

  async function answer(quoted: MessageRef, text: string, sourceId: string) {
    const ws = workspaceOfRef(quoted);
    if (!ws) return send("找不到引用对应的项目。", `${sourceId}:answer`);
    if (ws.online === false) return send(`${header(quoted)}\n${offlineMessage(ws)}`, `${sourceId}:answer`, quoted, "info");
    const item = (await backend.listPendingElicitations(ws)).find((i) => i.elicitationId === quoted.elicitationId);
    const state = await readTask(quoted);
    if (!item) return send(`${header(quoted, state)}\n该提问已处理或已失效。`, `${sourceId}:answer`, quoted, "info");
    return submitElicitationItem(quoted, item, text, sourceId);
  }

  async function setModeOnTask(ws: ChannelWorkspace, ref: TaskRef, mode: TaskInteractionMode): Promise<void> {
    if (backend.setTaskMode) {
      await backend.setTaskMode(ws, ref.taskId, mode);
    }
    if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
      deps.onTaskUpdated({ root: ref.root, id: ref.taskId });
    }
  }

  async function command(
    intent: Exclude<ChannelIntent, { type: "text" }>,
    msg: InboundMessage,
    quoted?: MessageRef,
    hasUnresolvedQuote = false,
  ) {
    const id = msg.messageId;
    const reply = (message: string | ChannelOutboundMessage, ref?: TaskRef) => send(message, `${id}:reply`, ref, "info");
    const unresolvedQuoteMsg = "找不到引用对应的任务，未执行操作。请取消引用直接发送，或附带任务编号。";
    const current = store.state.focus;
    switch (intent.type) {
      case "ping":
        return reply("pong · MGS 已连接");
      case "help": {
        const curState = current ? await readTask(current) : null;
        return reply(`${CHANNEL_HELP}\n\n${current ? `当前任务：${header(current, curState)}` : "当前没有任务"}`);
      }
      case "unknown_command": {
        if (hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const targetRef = quoted ?? current ?? undefined;
        const targetWs = targetRef
          ? workspaceOfRef(targetRef)
          : store.state.pendingProjectId
            ? workspaceById(store.state.pendingProjectId) ?? resolveDefaultWorkspace()
            : resolveDefaultWorkspace();
        if (targetWs && targetWs.online !== false && backend.listSkills) {
          const skills = await backend.listSkills(targetWs).catch(() => []);
          const matched = skills.find((s) => s.name.toLowerCase() === intent.command.toLowerCase());
          if (matched) {
            const promptText = intent.args || `/${matched.name}`;
            if (targetRef) {
              let state: TaskState | null;
              try {
                state = await readTaskStrict(targetRef);
              } catch (err) {
                const reason = err instanceof MangosteenError ? err.message : "读取当前任务状态失败（节点暂时不可达）";
                return reply(`${header(targetRef)}\n${reason}，已保留当前任务焦点，请稍后重试。`, targetRef);
              }
              if (state && state.status !== "closed") {
                return dispatch(targetRef, promptText, id, { resources: msg.resources, skillName: matched.name });
              }
              if (quoted) {
                return reply(`${header(targetRef, state)}\n该任务已关闭或不存在。`);
              }
              focus(null);
            }
            return createAndDispatch(resolveNewTargetWorkspace(), promptText, id, {
              resources: msg.resources,
              skillName: matched.name,
            });
          }
        }
        return reply(`未知命令 /${intent.command}\n\n${CHANNEL_HELP}`);
      }
      case "plan": {
        if (hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const targetRef = quoted ?? current ?? undefined;
        if (!targetRef) {
          if (intent.subcommand === "show") {
            return reply("当前没有任务，无法查看方案。发送 /plan 需求 可直接新建规划任务。");
          }
          if (!intent.args && !msg.resources?.length) {
            return reply("当前没有任务。用法：/plan 你的需求（将以 Plan 只读模式开启新任务并生成 plan.md）。");
          }
          return createAndDispatch(resolveNewTargetWorkspace(), intent.rawText, id, {
            resources: msg.resources,
            mode: "plan",
          });
        }
        const ws = workspaceOfRef(targetRef);
        if (!ws) return reply("找不到目标项目。");
        if (ws.online === false) return reply(offlineMessage(ws), targetRef);
        let state: TaskState | null;
        try {
          state = await readTaskStrict(targetRef);
        } catch (err) {
          const reason = err instanceof MangosteenError ? err.message : "读取目标任务状态失败（节点暂时不可达）";
          return reply(`${header(targetRef)}\n${reason}，已保留当前任务焦点，请稍后重试。`, targetRef);
        }
        if (!state || state.status === "closed") {
          if (!quoted && intent.subcommand === "prompt" && (intent.args || msg.resources?.length)) {
            focus(null);
            return createAndDispatch(resolveNewTargetWorkspace(), intent.rawText, id, {
              note: "原任务已关闭，已开启新规划任务",
              resources: msg.resources,
              mode: "plan",
            });
          }
          return reply(`${header(targetRef, state)}\n该任务已关闭或不存在。`);
        }

        const existingPlan = backend.readTaskPlan
          ? await backend.readTaskPlan(ws, targetRef.taskId).catch(() => null)
          : null;

        // `/plan show` or bare `/plan` when plan.md already exists -> zero-LLM PlanCard preview!
        if (intent.subcommand === "show" || (!intent.args && !msg.resources?.length && existingPlan?.trim())) {
          return reply(await buildPlanView(targetRef, { planMarkdownOverride: existingPlan }), targetRef);
        }

        // Enter sticky Plan mode on task.mode and dispatch planning turn.
        if (state.mode !== "plan") {
          await setModeOnTask(ws, targetRef, "plan");
        }
        return dispatch(targetRef, intent.rawText, id, {
          resources: msg.resources,
          mode: "plan",
          slot: "lead",
        });
      }
      case "go": {
        if (hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const targetRef = quoted ?? current ?? undefined;
        if (!targetRef) return reply("当前没有任务。请先发送 /use 编号 选择任务。");
        const ws = workspaceOfRef(targetRef);
        if (!ws) return reply("找不到目标项目。");
        if (ws.online === false) return reply(offlineMessage(ws), targetRef);
        const state = await readTask(targetRef);
        if (!state || state.status === "closed") return reply(`${header(targetRef, state)}\n该任务已关闭或不存在。`);
        if (state.mode !== "auto") {
          await setModeOnTask(ws, targetRef, "auto");
        }
        const prompt = intent.text
          ? `方案已确认，请按照 plan.md 开始实施。补充要求：${intent.text}`
          : "方案已确认，请严格按照 plan.md 开始实施。";
        return dispatch(targetRef, prompt, id, {
          mode: "auto",
          slot: "lead",
          note: "已退出 Plan 只读模式，开始编码实施",
        });
      }
      case "auto": {
        if (hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const targetRef = quoted ?? current ?? undefined;
        if (!targetRef) return reply("当前没有任务。");
        const ws = workspaceOfRef(targetRef);
        if (!ws) return reply("找不到目标项目。");
        if (ws.online === false) return reply(offlineMessage(ws), targetRef);
        const state = await readTask(targetRef);
        if (!state || state.status === "closed") return reply(`${header(targetRef, state)}\n该任务已关闭或不存在。`);
        await setModeOnTask(ws, targetRef, "auto");
        return reply(`${header(targetRef, state)}\n已切换回 Auto 编码模式，接下来直接发消息即可修改代码。`, targetRef);
      }
      case "agent_slash": {
        if (hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const targetRef = quoted ?? current ?? undefined;
        if (!targetRef) {
          return reply(`当前没有任务，请先发送 /use 编号 选择任务后再使用 /${intent.command}。`);
        }
        const ws = workspaceOfRef(targetRef);
        if (!ws) return reply("找不到目标项目。");
        if (ws.online === false) return reply(offlineMessage(ws), targetRef);
        let state: TaskState | null;
        try {
          state = await readTaskStrict(targetRef);
        } catch (err) {
          const reason = err instanceof MangosteenError ? err.message : "读取目标任务状态失败（节点暂时不可达）";
          return reply(`${header(targetRef)}\n${reason}，已保留当前任务焦点，请稍后重试。`, targetRef);
        }
        if (!state || state.status === "closed") {
          return reply(`${header(targetRef, state)}\n该任务已关闭或不存在。`);
        }
        return dispatch(targetRef, intent.text, id, {
          resources: msg.resources,
          slot: intent.command === "review" ? "review" : "lead",
        });
      }
      case "diff": {
        if (!intent.target && hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const ref = intent.target ? await resolveTask(intent.target) : quoted ?? current ?? undefined;
        const ws = ref ? workspaceOfRef(ref) : undefined;
        if (ws && ws.online === false) return reply(offlineMessage(ws), ref);
        if (!ref || !ws || !(await readTask(ref))) {
          return reply(intent.target ? "找不到该任务。发送 /tasks 查看编号。" : "当前没有任务。");
        }
        return reply(await buildDiffView(ref), ref);
      }
      case "deliver": {
        if (!intent.target && hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const ref = intent.target ? await resolveTask(intent.target) : quoted ?? current ?? undefined;
        const ws = ref ? workspaceOfRef(ref) : undefined;
        if (ws && ws.online === false) return reply(offlineMessage(ws), ref);
        if (!ref || !ws || !(await readTask(ref))) {
          return reply(intent.target ? "找不到该任务。发送 /tasks 查看编号。" : "当前没有任务。");
        }
        return reply(await buildDeliverView(ref, { mode: intent.mode }), ref);
      }
      case "sync": {
        if (!intent.target && hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const ref = intent.target ? await resolveTask(intent.target) : quoted ?? current ?? undefined;
        const ws = ref ? workspaceOfRef(ref) : undefined;
        if (ws && ws.online === false) return reply(offlineMessage(ws), ref);
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) {
          return reply(intent.target ? "找不到该任务。发送 /tasks 查看编号。" : "当前没有任务。");
        }
        if (state.status === "closed") {
          return reply(`${header(ref, state)}\n该任务已关闭，无法同步主干。`, ref);
        }
        const runningSync =
          (normalizeTaskRefNodeId(ws.nodeId) === "local" && Boolean(deps.executor.isTaskBusy?.(ref.root, ref.taskId))) ||
          Boolean((await summaryOf(ref))?.isRunning);
        if (runningSync) {
          return reply(`${header(ref, state)}\n任务正在运行中，请等待当前轮结束后再同步主干。`, ref);
        }
        if (!backend.syncWorktreeWithMain) {
          return reply("当前后端不支持同步主干。", ref);
        }
        const res = await backend.syncWorktreeWithMain(ws, ref.taskId);
        if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
          deps.onTaskUpdated({ root: ref.root, id: ref.taskId });
        }
        return reply(`${header(ref, state)}\n${res.conflict ? "⚠️ " : "✅ "}${res.message}`, ref);
      }
      case "push": {
        if (!intent.target && hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const ref = intent.target ? await resolveTask(intent.target) : quoted ?? current ?? undefined;
        const ws = ref ? workspaceOfRef(ref) : undefined;
        if (ws && ws.online === false) return reply(offlineMessage(ws), ref);
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) {
          return reply(intent.target ? "找不到该任务。发送 /tasks 查看编号。" : "当前没有任务。");
        }
        if (!backend.pushTaskDelivery) {
          return reply("当前后端不支持推送主干。", ref);
        }
        const res = await backend.pushTaskDelivery(ws, ref.taskId);
        if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
          deps.onTaskUpdated({ root: ref.root, id: ref.taskId, projectUpdated: true });
        }
        return reply(
          `${header(ref, state)}\n✅ 已推送 \`${res.delivery.targetBranch ?? "main"}\` 到 \`${res.delivery.pushRemote ?? "origin"}\`。`,
          ref,
        );
      }
      case "close": {
        if (!intent.target && hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const ref = intent.target ? await resolveTask(intent.target) : quoted ?? current ?? undefined;
        const ws = ref ? workspaceOfRef(ref) : undefined;
        if (ws && ws.online === false) return reply(offlineMessage(ws), ref);
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) {
          return reply(intent.target ? "找不到该任务。发送 /tasks 查看编号。" : "当前没有任务。");
        }
        if (state.status === "closed") {
          return reply(`${header(ref, state)}\n该任务已经关闭。`, ref);
        }
        if (!backend.closeTask) {
          return reply("当前后端不支持关闭任务。", ref);
        }
        const closeRes = await backend.closeTask(ws, ref.taskId, intent.force ? { discardWorktree: true } : {});
        if (closeRes.needsWorktreeDecision) {
          const openUrl = taskOpenUrl(ws, ref.taskId);
          const msgText = closeRes.message || "此任务沙箱中存在未合并代码改动，请确认关闭方式。";
          const confirmCard: CloseConfirmCardPayload = {
            type: "close_confirm",
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            taskId: ref.taskId,
            title: state.title,
            index: taskIndexOf(ref),
            message: msgText,
            ...(openUrl ? { openUrl } : {}),
          };
          return reply({ text: `${header(ref, state)}\n⚠️ ${msgText}`, card: confirmCard }, ref);
        }
        if (sameTaskRef(store.state.focus, ref)) focus(null);
        if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
          deps.onTaskUpdated({ root: ref.root, id: ref.taskId });
        }
        const cleanNote = closeRes.worktreeCleaned ? "（已清理 Worktree）" : "";
        return reply(`${header(ref, state)}\n已关闭任务${cleanNote}。`, ref);
      }
      case "projects":
        return reply(buildProjectsView());
      case "promote": {
        if (hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const ref = quoted ?? current;
        if (!ref) {
          return reply("当前没有进行中的任务。请先在通用会话中发消息，或引用某条通用会话消息再发送 /promote。");
        }
        const ws = workspaceOfRef(ref);
        if (!ws || !isGeneralWorkspace(ws)) {
          return reply(`当前任务已属于项目「${ws ? workspaceLabel(ws) : ref.root}」，无需转入。`, ref);
        }
        const state = await readTask(ref);
        if (!state) return reply("找不到该通用会话。");
        if (!intent.target) {
          return reply(await buildPromoteView(ref), ref);
        }
        const targetWs = resolveTargetProjectForPromote(intent.target);
        if (!targetWs) {
          return reply(`找不到项目「${intent.target}」。发送 /promote 打开项目选择卡片，或发送 /projects 查看项目列表。`, ref);
        }
        if (isGeneralWorkspace(targetWs)) {
          return reply("不能转入通用会话，请选择具体的代码项目。", ref);
        }
        if (targetWs.online === false) return reply(offlineMessage(targetWs), ref);
        if (inFlightPromotes.has(ref.taskId)) {
          return reply("该通用会话正在转入项目中，请稍候。", ref);
        }
        const hasInitialTurn = Boolean(intent.prompt || msg.resources?.length);
        inFlightPromotes.add(ref.taskId);
        let promoted: Awaited<ReturnType<typeof runPromoteToTarget>>;
        try {
          promoted = await runPromoteToTarget(ref, ws, state, targetWs, {
            closeSource: true,
            dispatchedPrompt: hasInitialTurn,
          });
        } catch (err) {
          const msgText = err instanceof MangosteenError ? err.message : "转入项目失败，请在 MGS 查看详情";
          return reply(`${header(ref, state)}\n❌ ${msgText}`, ref);
        } finally {
          inFlightPromotes.delete(ref.taskId);
        }
        await reply(promoted.message, promoted.targetRef).catch(() => {
          console.warn("[mangosteen] 转入项目结果卡片发送失败");
        });
        if (hasInitialTurn) {
          await dispatch(promoted.targetRef, intent.prompt, id, {
            mode: "auto",
            slot: "lead",
            ...(msg.resources?.length ? { resources: msg.resources } : {}),
          });
        }
        return;
      }
      case "tasks":
        return reply(await buildTasksView());
      case "model": {
        const scope = intent.scope;
        if (!intent.target) return reply(buildModelsView(undefined, scope));
        if (/^(auto|default|默认|自动|reset)$/i.test(intent.target)) {
          setModel(null, undefined, scope);
          return reply(buildModelsView(undefined, scope));
        }
        const matched = resolveModelQuery(intent.target);
        if (!matched) return reply(`找不到匹配的可用模型「${intent.target}」。发送 /model 查看可用列表。`);
        setModel(
          {
            harness: matched.harness,
            model: matched.model,
            ...(matched.defaultEffort && !matched.effortLocked ? { reasoningEffort: matched.defaultEffort } : {}),
          },
          undefined,
          scope,
        );
        return reply(buildModelsView(undefined, scope));
      }
      case "where": {
        const curState = current ? await readTask(current) : null;
        return current && curState
          ? reply(await buildStatusView(current, { heading: "当前任务" }), current)
          : reply("当前没有任务。直接发消息会新建对话。");
      }
      case "end":
        focus(null);
        return reply("已结束当前任务（任务未关闭，可用 /tasks 找回）。下一条消息将开启新对话。");
      case "use": {
        const ref = await resolveTask(intent.target);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        if (ws && ws.online === false) return reply(offlineMessage(ws));
        const state = ref ? await readTask(ref) : null;
        if (!ref || !state) return reply("找不到该任务。发送 /tasks 查看编号。");
        if (state.status === "closed") return reply(`${header(ref, state)}\n该任务已关闭，无法继续。`);
        focus(ref);
        return reply(await buildStatusView(ref, { heading: "已切换当前任务", includePreview: true }), ref);
      }
      case "status":
      case "stop": {
        if (!intent.target && hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const ref = intent.target ? await resolveTask(intent.target) : quoted ?? current ?? undefined;
        const ws = ref ? workspaceOfRef(ref) : undefined;
        if (ws && ws.online === false) return reply(offlineMessage(ws));
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return reply(intent.target ? "找不到该任务。发送 /tasks 查看编号。" : "当前没有任务。");
        if (intent.type === "status") return reply(await buildStatusView(ref), ref);
        const cancelled = await backend.cancelTaskRun(ws, ref.taskId);
        if (cancelled && normalizeTaskRefNodeId(ws.nodeId) === "local") {
          deps.onTaskUpdated({ root: ref.root, id: ref.taskId });
        }
        return reply(`${header(ref, state)}\n${cancelled ? "已请求停止" : "没有正在运行的任务"}`, ref);
      }
      case "new": {
        if (!intent.target) {
          if (msg.resources?.length) {
            return createAndDispatch(resolveDefaultWorkspace(), "", id, { resources: msg.resources });
          }
          focus(null);
          const def = resolveDefaultWorkspace();
          return reply(`好的，下一条消息将在「${workspaceLabel(def)}」开启新对话。`);
        }
        const project = resolveProject(intent.target);
        if (project && project.online === false) {
          return reply(offlineMessage(project));
        }
        const text = project ? dropFirstToken(intent.text) : intent.text;
        if (project && !text) {
          if (msg.resources?.length) {
            return createAndDispatch(project, "", id, { resources: msg.resources });
          }
          pickPendingProject(project.id);
          return reply(`已选定「${workspaceLabel(project)}」，直接发送下一条消息即可在此新建任务。`);
        }
        if (!text && !msg.resources?.length) return reply("用法：/new [项目] 需求。发送 /projects 查看项目编号。");
        const startsWithPlan = /^\/plan(?:\s|$)/i.test(text);
        return createAndDispatch(project ?? resolveDefaultWorkspace(), text, id, {
          resources: msg.resources,
          ...(startsWithPlan ? { mode: "plan" as const } : {}),
        });
      }
    }
  }

  function resolveNewTargetWorkspace(): ChannelWorkspace {
    const pendingId = store.state.pendingProjectId;
    if (pendingId) {
      const target = workspaceById(pendingId);
      store.setPendingProject(null);
      store.save();
      if (target) return target;
    }
    return resolveDefaultWorkspace();
  }

  async function maybeInterceptNaturalDelivery(
    ref: TaskRef,
    ws: ChannelWorkspace,
    state: TaskState,
    text: string,
    sourceId: string,
  ): Promise<boolean> {
    if (isGeneralWorkspace(ws) || state.mode === "plan" || !backend.getTaskDiff) return false;
    const deliveryIntent = detectNaturalDeliveryIntent(text);
    if (!deliveryIntent) return false;
    try {
      const escapeToken = rememberEscapeText(ref, text);
      const view = await buildDeliverView(ref, {
        mode: deliveryIntent,
        naturalIntentHint: "检测到你想交付当前任务，已为你打开交付确认卡片（不会静默执行合并或推送）；如需让 AI 修改代码，可点下方「仍作为对话发给 AI」。",
        escapeToken,
      });
      await send(view, `${sourceId}:deliver`, ref, "info");
      return true;
    } catch {
      // No changes or diff error -> fall through cleanly to normal dispatch.
      return false;
    }
  }

  async function handle(msg: InboundMessage) {
    if (!store.markSeen(msg.messageId)) return;
    store.save();
    const quotedId = msg.parentId || msg.rootId;
    const quoted = (msg.parentId && store.lookupMessage(msg.parentId)) || (msg.rootId && store.lookupMessage(msg.rootId)) || undefined;
    const validQuoted = quoted && workspaceOfRef(quoted) ? quoted : undefined;
    const hasUnresolvedQuote = Boolean(quotedId && !validQuoted);
    const intent = msg.text ? parseChannelText(msg.text) : ({ type: "text", text: "" } as const);
    if (intent.type !== "text") return command(intent, msg, validQuoted, hasUnresolvedQuote);

    if (quotedId) {
      if (!validQuoted) {
        return send("找不到引用对应的任务。直接发消息会继续当前任务，或发送 /tasks 选择任务。", `${msg.messageId}:reply`);
      }
      const quotedWs = workspaceOfRef(validQuoted);
      if (quotedWs && quotedWs.online === false) {
        return send(`${header(validQuoted)}\n${offlineMessage(quotedWs)}`, `${msg.messageId}:reply`, validQuoted, "info");
      }
      if (validQuoted.kind === "elicitation") {
        if (!intent.text) {
          return send(`${header(validQuoted)}\n请使用文字或点击卡片按钮回答该问题。`, `${msg.messageId}:reply`, validQuoted, "info");
        }
        return answer(validQuoted, intent.text, msg.messageId);
      }
      let state: TaskState | null;
      try {
        state = await readTaskStrict(validQuoted);
      } catch (err) {
        const reason = err instanceof MangosteenError ? err.message : "读取目标任务状态失败，请稍后重试";
        return send(`${header(validQuoted)}\n${reason}`, `${msg.messageId}:reply`, validQuoted, "info");
      }
      if (!state || state.status === "closed") {
        return send(`${header(validQuoted, state)}\n该任务已关闭或不存在。`, `${msg.messageId}:reply`);
      }
      if (quotedWs && !msg.resources?.length && await maybeInterceptNaturalDelivery(validQuoted, quotedWs, state, intent.text, msg.messageId)) {
        return;
      }
      return dispatch(validQuoted, intent.text, msg.messageId, { resources: msg.resources });
    }

    const current = store.state.focus;
    if (current) {
      const currentWs = workspaceOfRef(current);
      if (currentWs && currentWs.online === false) {
        return send(`${header(current)}\n${offlineMessage(currentWs)}可发送 /end 切换回其他在线项目。`, `${msg.messageId}:reply`, current, "info");
      }
      let state: TaskState | null;
      try {
        state = await readTaskStrict(current);
      } catch (err) {
        const reason = err instanceof MangosteenError ? err.message : "读取当前任务状态失败（节点暂时不可达）";
        return send(
          `${header(current)}\n${reason}，已保留当前任务焦点，请稍后重试或发送 /end 切换。`,
          `${msg.messageId}:reply`,
          current,
          "info",
        );
      }
      if (state && state.status !== "closed") {
        const pendingItems = await pendingElicitationsForTask(current);
        if (pendingItems.length === 1 && intent.text && !msg.resources?.length) {
          return submitElicitationItem(current, pendingItems[0]!, intent.text, msg.messageId, { directReply: true });
        }
        if (pendingItems.length > 0) {
          return send(`${header(current, state)}\n任务正在等待你回答问题，请点击提问卡片按钮或「引用提问消息」回复，也可以发送 /stop 停止。`,
            `${msg.messageId}:reply`, current, "info");
        }
        if (currentWs && !msg.resources?.length && await maybeInterceptNaturalDelivery(current, currentWs, state, intent.text, msg.messageId)) {
          return;
        }
        return dispatch(current, intent.text, msg.messageId, { resources: msg.resources });
      }
      focus(null);
      return createAndDispatch(resolveNewTargetWorkspace(), intent.text, msg.messageId, {
        note: "原任务已关闭，已开启新对话",
        resources: msg.resources,
      });
    }
    return createAndDispatch(resolveNewTargetWorkspace(), intent.text, msg.messageId, { resources: msg.resources });
  }

  async function handleCardAction(
    value: Record<string, unknown>,
    ctx: ChannelCardActionContext = {},
  ): Promise<ChannelCardActionResult> {
    if (stopped) return { toast: { type: "warning", content: "机器人已停止" } };
    const action = typeof value.action === "string" ? value.action : "";
    const str = (key: string) => (typeof value[key] === "string" ? value[key] as string : "");
    const formStr = (key: string) => {
      const v = ctx.formValue?.[key];
      return typeof v === "string" ? v.trim() : "";
    };
    const resolveScope = (): ModelSlotScope => (str("scope") === "review" ? "review" : "lead");
    const resolveNodeForCard = (): string => {
      const explicitNode = str("nodeId");
      if (explicitNode) return explicitNode;
      const projectId = str("projectId");
      if (projectId) {
        const ws = workspaceById(projectId);
        if (ws) return normalizeTaskRefNodeId(ws.nodeId);
      }
      return activeModelNodeId();
    };

    switch (action) {
      case "noop":
        return { toast: { type: "info", content: "已是当前任务" } };
      case "new_chat": {
        focus(null);
        const def = resolveDefaultWorkspace();
        return { toast: { type: "success", content: `已解除当前任务，下一条消息将在「${def.name}」开新对话` } };
      }
      case "refresh_tasks":
        return { toast: { type: "info", content: "任务列表已刷新" }, card: (await buildTasksView()).card };
      case "open_models": {
        const targetNode = resolveNodeForCard();
        const scope = resolveScope();
        if (str("spawn") === "1") {
          void send(buildModelsView(targetNode, scope), `models:${targetNode}:${scope}:${Date.now()}`).catch(() => {});
          return { toast: { type: "info", content: "已发送模型切换卡片" } };
        }
        return { toast: { type: "info", content: "请选择要使用的模型" }, card: buildModelsView(targetNode, scope).card };
      }
      case "switch_model_scope": {
        const targetNode = resolveNodeForCard();
        const scope = resolveScope();
        return {
          toast: { type: "info", content: scope === "review" ? "已切换至审查模型设置" : "已切换至主程模型设置" },
          card: buildModelsView(targetNode, scope).card,
        };
      }
      case "reset_model": {
        const targetNode = resolveNodeForCard();
        const scope = resolveScope();
        setModel(null, targetNode, scope);
        return {
          toast: { type: "success", content: scope === "review" ? "审查模型已恢复自动异构" : "已恢复自动路由" },
          card: buildModelsView(targetNode, scope).card,
        };
      }
      case "select_model": {
        const targetNode = resolveNodeForCard();
        const scope = resolveScope();
        const harness = str("harness");
        const model = str("model");
        const matched = availableModels(targetNode).find((m) => m.harness === harness && m.model === model);
        if (!matched) {
          return { toast: { type: "error", content: "该模型当前不可用，请刷新列表" }, card: buildModelsView(targetNode, scope).card };
        }
        setModel(
          {
            harness: matched.harness,
            model: matched.model,
            ...(matched.defaultEffort && !matched.effortLocked ? { reasoningEffort: matched.defaultEffort } : {}),
          },
          targetNode,
          scope,
        );
        const slotLabel = scope === "review" ? "审查模型" : "主程模型";
        return { toast: { type: "success", content: `已切换${slotLabel}：${matched.model}` }, card: buildModelsView(targetNode, scope).card };
      }
      case "select_effort": {
        const targetNode = resolveNodeForCard();
        const scope = resolveScope();
        const effort = str("effort") as ReasoningEffort;
        const current = getModel(targetNode, scope);
        if (!current) return { toast: { type: "warning", content: "请先选择一个模型" }, card: buildModelsView(targetNode, scope).card };
        const matched = availableModels(targetNode).find((m) => m.harness === current.harness && m.model === current.model);
        if (!matched || matched.effortLocked || !matched.supportedEfforts?.includes(effort)) {
          return { toast: { type: "warning", content: "当前模型不支持该思考深度" }, card: buildModelsView(targetNode, scope).card };
        }
        setModel({ ...current, reasoningEffort: effort }, targetNode, scope);
        return { toast: { type: "success", content: `思考深度已设为：${effort}` }, card: buildModelsView(targetNode, scope).card };
      }
      case "pick_project": {
        const ws = workspaceById(str("projectId"));
        if (!ws) return { toast: { type: "error", content: "项目不存在或已移除" }, card: buildProjectsView().card };
        if (ws.online === false) {
          return { toast: { type: "warning", content: offlineMessage(ws) }, card: buildProjectsView().card };
        }
        pickPendingProject(ws.id);
        return {
          toast: { type: "success", content: `已选定「${workspaceLabel(ws)}」，直接发下一条消息即可新建任务` },
          card: buildProjectsView().card,
        };
      }
      case "use_task": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const state = ref ? await readTask(ref) : null;
        if (!ref || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (state.status === "closed") return { toast: { type: "warning", content: "该任务已关闭，无法继续" } };
        focus(ref);
        const origin = str("origin");
        if (origin === "attention") {
          void buildStatusView(ref, { heading: "已切换当前任务", includePreview: true })
            .then((view) => send(view, `use:${ref.taskId}:${Date.now()}`, ref, "info"))
            .catch(() => {});
          return { toast: { type: "success", content: `已切换到：${state.title}` } };
        }
        const card: ChannelCardPayload = origin === "tasks"
          ? (await buildTasksView()).card
          : (await buildStatusView(ref, { heading: "已切换当前任务", includePreview: true })).card;
        return { toast: { type: "success", content: `已切换到：${state.title}` }, card };
      }
      case "end_focus": {
        const taskId = str("taskId");
        const current = store.state.focus;
        const ref = taskId ? await resolveTask(taskId) : current ?? undefined;
        if (taskId && current?.taskId !== taskId) {
          return {
            toast: { type: "info", content: "当前任务已切换，无需解除" },
            ...(ref && (await readTask(ref)) ? { card: (await buildStatusView(ref, { heading: "任务状态" })).card } : {}),
          };
        }
        focus(null);
        return {
          toast: { type: "info", content: "已解除当前任务" },
          ...(ref && (await readTask(ref)) ? { card: (await buildStatusView(ref, { heading: "任务状态" })).card } : {}),
        };
      }
      case "open_status": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        if (!ref || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        void buildStatusView(ref)
          .then((view) => send(view, `status:${ref.taskId}:${Date.now()}`, ref, "info"))
          .catch(() => {});
        return { toast: { type: "info", content: "已发送任务状态卡片" } };
      }
      case "refresh_status": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        if (!ref || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        return { toast: { type: "info", content: "状态已刷新" }, card: (await buildStatusView(ref)).card };
      }
      case "open_diff": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        if (!ref || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        void buildDiffView(ref)
          .then((view) => send(view, `diff:${ref.taskId}:${Date.now()}`, ref, "info"))
          .catch((err) => {
            const msg = err instanceof MangosteenError ? err.message : "查看 Diff 失败";
            void send(`${header(ref)}\n${msg}`, `diff-err:${ref.taskId}:${Date.now()}`, ref, "info").catch(() => {});
          });
        return { toast: { type: "info", content: "已发送代码变更摘要" } };
      }
      case "refresh_diff": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        if (!ref || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        return { toast: { type: "info", content: "Diff 已刷新" }, card: (await buildDiffView(ref)).card };
      }
      case "open_plan": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        if (!ref || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        void buildPlanView(ref)
          .then((view) => send(view, `plan:${ref.taskId}:${Date.now()}`, ref, "info"))
          .catch(() => {});
        return { toast: { type: "info", content: "已发送技术方案卡片" } };
      }
      case "read_full_plan": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        void (async () => {
          const rawPlan = backend.readTaskPlan ? await backend.readTaskPlan(ws, ref.taskId).catch(() => null) : null;
          if (!rawPlan?.trim()) {
            await send(`${header(ref, state)}\n当前暂无 plan.md 方案内容。`, `plan-full:${ref.taskId}:${Date.now()}`, ref, "info");
            return;
          }
          const sanitized = sanitizeMarkdownForFeishu(rawPlan, state.worktree.path);
          const chunks = splitMarkdownChunks(sanitized, 4800);
          for (const [i, chunk] of chunks.entries()) {
            const partTag = chunks.length > 1 ? `（第 ${i + 1}/${chunks.length} 段）` : "";
            await send(
              `${header(ref, state)}\n📄 完整技术方案${partTag}\n\n${chunk}`,
              `plan-full:${ref.taskId}:${Date.now()}:${i}`,
              ref,
              "info",
            );
          }
        })().catch(() => {});
        return { toast: { type: "info", content: "正在分段发送完整方案…" } };
      }
      case "enter_plan_mode":
      case "exit_plan_mode": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (state.status === "closed") return { toast: { type: "warning", content: "该任务已关闭" } };
        const nextMode: TaskInteractionMode = action === "enter_plan_mode" ? "plan" : "auto";
        await setModeOnTask(ws, ref, nextMode);
        const card = str("origin") === "plan" ? (await buildPlanView(ref)).card : undefined;
        return {
          toast: {
            type: "success",
            content: nextMode === "plan" ? "已进入 Plan 只读模式" : "已退出 Plan，切回编码模式",
          },
          ...(card ? { card } : {}),
        };
      }
      case "approve_plan": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (state.status === "closed") return { toast: { type: "warning", content: "该任务已关闭" } };
        const summary = await summaryOf(ref);
        if (summary?.isRunning) return { toast: { type: "warning", content: "任务正在运行中，请等待当前轮结束" } };
        await setModeOnTask(ws, ref, "auto");
        void dispatch(ref, "方案已确认，请严格按照 plan.md 开始实施。", `approve-plan:${ref.taskId}:${Date.now()}`, {
          mode: "auto",
          slot: "lead",
          note: "已批准方案，开始编码实施",
        }).catch(() => {});
        return { toast: { type: "success", content: "已批准方案，开始实施" } };
      }
      case "trigger_review": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (state.status === "closed") return { toast: { type: "warning", content: "该任务已关闭" } };
        void dispatch(ref, "/review 审查改动", `review:${ref.taskId}:${Date.now()}`, {
          slot: "review",
          note: "发起异构代码审查",
        }).catch(() => {});
        return { toast: { type: "info", content: "已发起代码审查" } };
      }
      case "fix_review": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (state.status === "closed") return { toast: { type: "warning", content: "该任务已关闭" } };
        const allFindings = state.latestReview?.findings ?? [];
        const findings = allFindings.filter((f) => f.disposition !== "waived");
        if (allFindings.length > 0 && findings.length === 0) {
          return { toast: { type: "info", content: "当前审查问题均已忽略，无需修复" } };
        }
        if (state.mode !== "auto") {
          await setModeOnTask(ws, ref, "auto");
        }
        const prompt = formatReviewFixPrompt(findings) || "请修复最新代码审查中指出的问题。";
        void dispatch(ref, prompt, `fix-review:${ref.taskId}:${Date.now()}`, {
          mode: "auto",
          slot: "lead",
          note: "已交由主程模型修复审查发现",
        }).catch(() => {});
        return { toast: { type: "info", content: "已交由主程模型修复审查问题" } };
      }
      case "open_deliver": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        if (!ref || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        const rawMode = str("mode");
        const mode = rawMode === "pr" ? "pr" : rawMode === "commit" ? "commit" : rawMode === "merge" ? "merge" : undefined;
        const preservedCommit =
          str("preserveCommit") === "true" ? failedDeliverCommitMessages.get(taskKey(ref)) : undefined;
        void buildDeliverView(ref, {
          ...(mode ? { mode } : {}),
          ...(preservedCommit ? { commitMessage: preservedCommit } : {}),
        })
          .then((view) => send(view, `deliver:${ref.taskId}:${Date.now()}`, ref, "info"))
          .catch((err) => {
            const msg = err instanceof MangosteenError ? err.message : "打开交付卡片失败";
            void send(`${header(ref)}\n${msg}`, `deliver-err:${ref.taskId}:${Date.now()}`, ref, "info").catch(() => {});
          });
        return { toast: { type: "info", content: "正在打开交付确认卡片…" } };
      }
      case "deliver_suggest": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (!backend.suggestDelivery) return { toast: { type: "warning", content: "当前后端不支持 AI 生成提交信息" } };
        const runningSuggest =
          (normalizeTaskRefNodeId(ws.nodeId) === "local" && Boolean(deps.executor.isTaskBusy?.(ref.root, ref.taskId))) ||
          Boolean((await summaryOf(ref))?.isRunning);
        if (runningSuggest) return { toast: { type: "warning", content: "任务正在运行中，请等待当前轮结束后再操作" } };
        const mode: "merge" | "commit" | "pr" =
          str("mode") === "pr" ? "pr" : str("mode") === "commit" ? "commit" : "merge";
        const openUrl = taskOpenUrl(ws, ref.taskId);
        const loadingCard: DeliverCardPayload = {
          type: "deliver",
          projectId: ws.id,
          workspaceName: workspaceLabel(ws),
          taskId: ref.taskId,
          title: state.title,
          index: taskIndexOf(ref),
          phase: "submitting",
          mode,
          branch: state.worktree.branch,
          baseBranch: state.worktree.baseBranch,
          filesChanged: 0,
          additions: 0,
          deletions: 0,
          commitMessage: state.title,
          submittingTitle: "正在生成提交信息…",
          statusMessage: "⏳ 正在分析当前改动并让 AI 生成提交信息，完成后将自动更新此卡片…",
          ...(openUrl ? { openUrl } : {}),
        };
        void (async () => {
          try {
            const suggested = await backend.suggestDelivery!(ws, ref.taskId, { force: true });
            if (latestSuggestedDelivery.size >= 64) {
              const firstKey = latestSuggestedDelivery.keys().next().value;
              if (firstKey) latestSuggestedDelivery.delete(firstKey);
            }
            latestSuggestedDelivery.set(taskKey(ref), {
              subject: suggested.subject,
              prBody: suggested.prBody,
            });
            const view = await buildDeliverView(ref, {
              mode,
              commitMessage: suggested.subject,
              suggestedByAi: suggested.source === "model",
            });
            await patchOrSend(ctx.messageId, view, `deliver-suggest:${ref.taskId}:${Date.now()}`, ref);
          } catch (err) {
            const msg = err instanceof MangosteenError ? err.message : "AI 生成提交信息失败";
            console.warn(`[mangosteen] 飞书 AI 生成提交信息失败（task=${ref.taskId}）：${err instanceof Error ? err.message : String(err)}`);
            try {
              const restored = await buildDeliverView(ref, { mode, naturalIntentHint: `⚠️ ${msg}` });
              await patchOrSend(ctx.messageId, restored, `deliver-suggest-err:${ref.taskId}:${Date.now()}`, ref);
            } catch {
              const failCard: DeliverCardPayload = {
                ...loadingCard,
                phase: "failed",
                statusMessage: `❌ ${msg}`,
              };
              await patchOrSend(
                ctx.messageId,
                { text: `${header(ref, state)}\n❌ ${msg}`, card: failCard },
                `deliver-suggest-err:${ref.taskId}:${Date.now()}`,
                ref,
              );
            }
          }
        })();
        return {
          toast: { type: "info", content: "正在生成提交信息，完成后自动更新卡片…" },
          card: loadingCard,
        };
      }
      case "deliver_sync_main": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (state.status === "closed") return { toast: { type: "warning", content: "该任务已关闭" } };
        if (!backend.syncWorktreeWithMain) return { toast: { type: "warning", content: "当前后端不支持同步主干" } };
        const runningSyncMain =
          (normalizeTaskRefNodeId(ws.nodeId) === "local" && Boolean(deps.executor.isTaskBusy?.(ref.root, ref.taskId))) ||
          Boolean((await summaryOf(ref))?.isRunning);
        if (runningSyncMain) return { toast: { type: "warning", content: "任务正在运行中，请等待当前轮结束后再操作" } };
        const mode: "merge" | "commit" | "pr" =
          str("mode") === "pr" ? "pr" : str("mode") === "commit" ? "commit" : "merge";
        const openUrl = taskOpenUrl(ws, ref.taskId);
        const syncingCard: DeliverCardPayload = {
          type: "deliver",
          projectId: ws.id,
          workspaceName: workspaceLabel(ws),
          taskId: ref.taskId,
          title: state.title,
          index: taskIndexOf(ref),
          phase: "submitting",
          mode,
          branch: state.worktree.branch,
          baseBranch: state.worktree.baseBranch,
          filesChanged: 0,
          additions: 0,
          deletions: 0,
          commitMessage: state.title,
          submittingTitle: "正在同步最新主干…",
          statusMessage: "⏳ 正在将最新主干变更合入当前沙箱，完成后将自动刷新此卡片…",
          ...(openUrl ? { openUrl } : {}),
        };
        void (async () => {
          try {
            const res = await backend.syncWorktreeWithMain!(ws, ref.taskId);
            if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
              deps.onTaskUpdated({ root: ref.root, id: ref.taskId });
            }
            if (res.conflict) {
              const failCard: DeliverCardPayload = {
                ...syncingCard,
                phase: "failed",
                statusMessage: `⚠️ ${res.message}`,
                conflictDetected: true,
              };
              await patchOrSend(
                ctx.messageId,
                { text: `${header(ref, state)}\n⚠️ ${res.message}`, card: failCard },
                `deliver-sync-conflict:${ref.taskId}:${Date.now()}`,
                ref,
              );
              return;
            }
            const refreshed = await buildDeliverView(ref, { mode });
            await patchOrSend(ctx.messageId, refreshed, `deliver-sync-ok:${ref.taskId}:${Date.now()}`, ref);
          } catch (err) {
            const msg = err instanceof MangosteenError ? err.message : "同步主干失败";
            console.warn(`[mangosteen] 飞书同步主干失败（task=${ref.taskId}）：${err instanceof Error ? err.message : String(err)}`);
            const failCard: DeliverCardPayload = {
              ...syncingCard,
              phase: "failed",
              statusMessage: `❌ ${msg}`,
            };
            await patchOrSend(
              ctx.messageId,
              { text: `${header(ref, state)}\n❌ ${msg}`, card: failCard },
              `deliver-sync-err:${ref.taskId}:${Date.now()}`,
              ref,
            );
          }
        })();
        return {
          toast: { type: "info", content: "正在同步最新主干…" },
          card: syncingCard,
        };
      }
      case "deliver_merge": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (state.status === "closed") return { toast: { type: "warning", content: "该任务已关闭" } };
        if (!state.worktree.enabled || (state.delivery?.pr && !state.worktree.path)) {
          return { toast: { type: "warning", content: "当前任务本地 Worktree 已释放，无法合入主干" } };
        }
        const runningMerge =
          (normalizeTaskRefNodeId(ws.nodeId) === "local" && Boolean(deps.executor.isTaskBusy?.(ref.root, ref.taskId))) ||
          Boolean((await summaryOf(ref))?.isRunning);
        if (runningMerge) return { toast: { type: "warning", content: "任务正在运行中，请等待当前轮结束后再合入" } };
        if (!backend.mergeTaskToMain) return { toast: { type: "error", content: "当前后端不支持合入主干" } };
        const push = str("push") === "true";
        const commitMessage = formStr("commitMessage") || state.title;
        const openUrl = taskOpenUrl(ws, ref.taskId);
        const submittingCard: DeliverCardPayload = {
          type: "deliver",
          projectId: ws.id,
          workspaceName: workspaceLabel(ws),
          taskId: ref.taskId,
          title: state.title,
          index: taskIndexOf(ref),
          phase: "submitting",
          mode: "merge",
          branch: state.worktree.branch,
          baseBranch: state.worktree.baseBranch,
          filesChanged: 0,
          additions: 0,
          deletions: 0,
          commitMessage,
          statusMessage: push ? "⏳ 正在 Squash 合入主干并推送至 origin…" : "⏳ 正在 Squash 合入本地主干…",
          ...(openUrl ? { openUrl } : {}),
        };

        void (async () => {
          try {
            const res = await backend.mergeTaskToMain!(ws, ref.taskId, { commitMessage, push });
            failedDeliverCommitMessages.delete(taskKey(ref));
            if (sameTaskRef(store.state.focus, ref)) focus(null);
            if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
              deps.onTaskUpdated({ root: ref.root, id: ref.taskId, projectUpdated: true });
              const siblingIds = new Set<string>();
              for (const item of res.cascadeResults ?? []) {
                if (item.taskId !== ref.taskId) siblingIds.add(item.taskId);
              }
              for (const activeId of deps.executor.getActiveTaskIdsForRoot?.(ref.root) ?? []) {
                if (activeId !== ref.taskId) siblingIds.add(activeId);
              }
              for (const siblingId of siblingIds) {
                deps.onTaskUpdated({ root: ref.root, id: siblingId });
              }
            }
            const d = res.delivery;
            const branch = d.targetBranch || "main";
            const hash = d.shortHash || d.commitHash?.slice(0, 8) || "";
            const remoteName = d.pushRemote || "origin";
            if (push && d.pushedToRemote === false) {
              const statusMsg = `⚠️ 已合入本地 \`${branch}\`（\`${hash}\`）并清理 Worktree，但推送至 \`${remoteName}\` 失败：${d.pushError || "未知错误"}`;
              const partialCard: DeliverCardPayload = {
                ...submittingCard,
                phase: "partial_push_failed",
                baseBranch: branch,
                filesChanged: d.filesCount ?? 0,
                hasOriginRemote: true,
                ...(d.commitHash ? { commitHash: d.commitHash } : {}),
                statusMessage: statusMsg,
              };
              await patchOrSend(
                ctx.messageId,
                { text: `${header(ref, state)}\n${statusMsg}`, card: partialCard },
                `deliver-merge-partial:${ref.taskId}:${Date.now()}`,
                ref,
              );
              return;
            }
            const statusMsg =
              push && d.pushedToRemote === true
                ? `✅ 已合入 \`${branch}\`（\`${hash}\`）并推送至 \`${remoteName}/${branch}\`，Worktree 已清理，任务已关闭。`
                : `✅ 已合入本地 \`${branch}\`（\`${hash}\`），Worktree 已清理，任务已关闭。`;
            const diffAfter = !push && backend.getTaskDiff ? await backend.getTaskDiff(ws, ref.taskId).catch(() => null) : null;
            const canPushAfterMerge = !push && resolveHasOriginRemote(diffAfter);
            const doneCard: DeliverCardPayload = {
              ...submittingCard,
              phase: "succeeded",
              baseBranch: branch,
              filesChanged: d.filesCount ?? 0,
              canPushAfterMerge,
              ...(d.commitHash ? { commitHash: d.commitHash } : {}),
              statusMessage: statusMsg,
            };
            await patchOrSend(
              ctx.messageId,
              { text: `${header(ref, state)}\n${statusMsg}`, card: doneCard },
              `deliver-merge-ok:${ref.taskId}:${Date.now()}`,
              ref,
            );
          } catch (err) {
            const reason = err instanceof MangosteenError ? err.message : "合入目标分支失败，请在 MGS 查看详情";
            const conflictDetected = /冲突|conflict/i.test(reason);
            const mainDirtyDetected = /主仓库工作区存在未提交改动|主仓库.*未提交|目标分支.*未提交|工作区存在.*未提交/.test(reason);
            if (commitMessage.trim()) {
              if (failedDeliverCommitMessages.size >= 64) {
                const firstKey = failedDeliverCommitMessages.keys().next().value;
                if (firstKey) failedDeliverCommitMessages.delete(firstKey);
              }
              failedDeliverCommitMessages.set(taskKey(ref), commitMessage.trim());
            }
            const latestDiff = mainDirtyDetected && backend.getTaskDiff
              ? await backend.getTaskDiff(ws, ref.taskId).catch(() => null)
              : null;
            const failRemoteProvider = latestDiff?.remoteProvider ?? state.delivery?.pr?.provider ?? null;
            const failRemoteRepo = latestDiff?.remoteRepo ?? state.delivery?.pr?.repo ?? null;
            const failHasOriginRemote = resolveHasOriginRemote(latestDiff);
            const canGuidePr = Boolean(failRemoteProvider && failHasOriginRemote);
            const failStatusMessage = mainDirtyDetected && canGuidePr
              ? `❌ ${reason}\n\n可改为「推送并创建 PR」（在独立 Worktree 执行，不受主仓库未提交改动影响）。`
              : `❌ ${reason}`;
            const failCard: DeliverCardPayload = {
              ...submittingCard,
              phase: "failed",
              statusMessage: failStatusMessage,
              conflictDetected,
              mainDirtyDetected,
              hasOriginRemote: failHasOriginRemote,
              ...(failRemoteProvider ? { remoteProvider: failRemoteProvider } : {}),
              ...(failRemoteRepo ? { remoteRepo: failRemoteRepo } : {}),
              ...(state.delivery?.pr ? { existingPr: state.delivery.pr } : {}),
            };
            await patchOrSend(
              ctx.messageId,
              { text: `${header(ref, state)}\n${failStatusMessage}`, card: failCard },
              `deliver-merge-fail:${ref.taskId}:${Date.now()}`,
              ref,
            );
          }
        })();

        return {
          toast: { type: "info", content: push ? "正在合入并推送…" : "正在合入目标分支…" },
          card: submittingCard,
        };
      }
      case "deliver_commit": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (state.status === "closed") return { toast: { type: "warning", content: "该任务已关闭" } };
        if (!state.worktree.enabled || !state.worktree.path) {
          return { toast: { type: "warning", content: "当前任务本地 Worktree 已释放，无法提交到分支" } };
        }
        const runningCommit =
          (normalizeTaskRefNodeId(ws.nodeId) === "local" && Boolean(deps.executor.isTaskBusy?.(ref.root, ref.taskId))) ||
          Boolean((await summaryOf(ref))?.isRunning);
        if (runningCommit) return { toast: { type: "warning", content: "任务正在运行中，请等待当前轮结束后再提交" } };
        if (!backend.commitTaskAttachedBranch) {
          return { toast: { type: "error", content: "当前后端不支持直接提交附着分支" } };
        }
        const push = str("push") === "true";
        const releaseLocalWorktree = str("release") !== "false";
        const commitMessage = formStr("commitMessage") || state.title;
        const openUrl = taskOpenUrl(ws, ref.taskId);
        const branchName = state.worktree.branch || state.worktree.baseBranch || "branch";
        const submittingCard: DeliverCardPayload = {
          type: "deliver",
          projectId: ws.id,
          workspaceName: workspaceLabel(ws),
          taskId: ref.taskId,
          title: state.title,
          index: taskIndexOf(ref),
          phase: "submitting",
          mode: "commit",
          branchMode: "attach",
          branch: state.worktree.branch,
          baseBranch: state.worktree.baseBranch,
          targetBranch: branchName,
          filesChanged: 0,
          additions: 0,
          deletions: 0,
          commitMessage,
          statusMessage: push
            ? `⏳ 正在提交到分支 \`${branchName}\` 并推送至 origin…`
            : `⏳ 正在提交到本地分支 \`${branchName}\`…`,
          ...(openUrl ? { openUrl } : {}),
        };

        void (async () => {
          try {
            const res = await backend.commitTaskAttachedBranch!(ws, ref.taskId, {
              commitMessage,
              push,
              releaseLocalWorktree,
            });
            failedDeliverCommitMessages.delete(taskKey(ref));
            if (releaseLocalWorktree && sameTaskRef(store.state.focus, ref)) focus(null);
            if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
              deps.onTaskUpdated({ root: ref.root, id: ref.taskId, projectUpdated: true });
            }
            const d = res.delivery;
            const branch = d.targetBranch || branchName;
            const hash = d.shortHash || d.commitHash?.slice(0, 8) || "";
            const remoteName = d.pushRemote || "origin";
            if (push && d.pushedToRemote === false) {
              const statusMsg = `⚠️ 已提交到本地分支 \`${branch}\`（\`${hash}\`），但推送至 \`${remoteName}\` 失败：${d.pushError || "未知错误"}`;
              await patchOrSend(
                ctx.messageId,
                {
                  text: `${header(ref, state)}\n${statusMsg}`,
                  card: {
                    ...submittingCard,
                    phase: "partial_push_failed",
                    targetBranch: branch,
                    filesChanged: d.filesCount ?? 0,
                    hasOriginRemote: true,
                    ...(d.commitHash ? { commitHash: d.commitHash } : {}),
                    statusMessage: statusMsg,
                  },
                },
                `deliver-commit-partial:${ref.taskId}:${Date.now()}`,
                ref,
              );
              return;
            }
            const statusMsg =
              push && d.pushedToRemote === true
                ? `✅ 已提交到分支 \`${branch}\`（\`${hash}\`）并推送至 \`${remoteName}/${branch}\`${releaseLocalWorktree ? "，Worktree 已释放，任务已关闭" : ""}。`
                : `✅ 已提交到本地分支 \`${branch}\`（\`${hash}\`）${releaseLocalWorktree ? "，Worktree 已释放，任务已关闭" : ""}。`;
            const diffAfter = !push && backend.getTaskDiff ? await backend.getTaskDiff(ws, ref.taskId).catch(() => null) : null;
            const canPushAfterMerge = !push && resolveHasOriginRemote(diffAfter);
            await patchOrSend(
              ctx.messageId,
              {
                text: `${header(ref, state)}\n${statusMsg}`,
                card: {
                  ...submittingCard,
                  phase: "succeeded",
                  targetBranch: branch,
                  filesChanged: d.filesCount ?? 0,
                  canPushAfterMerge,
                  ...(d.commitHash ? { commitHash: d.commitHash } : {}),
                  statusMessage: statusMsg,
                },
              },
              `deliver-commit-ok:${ref.taskId}:${Date.now()}`,
              ref,
            );
          } catch (err) {
            const reason = err instanceof MangosteenError ? err.message : "提交到分支失败，请在 MGS 查看详情";
            await patchOrSend(
              ctx.messageId,
              {
                text: `${header(ref, state)}\n❌ ${reason}`,
                card: { ...submittingCard, phase: "failed", statusMessage: `❌ ${reason}` },
              },
              `deliver-commit-fail:${ref.taskId}:${Date.now()}`,
              ref,
            );
          }
        })();

        return {
          toast: { type: "info", content: push ? `正在提交并推送 ${branchName}…` : `正在提交到 ${branchName}…` },
          card: submittingCard,
        };
      }
      case "deliver_push_retry": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (!backend.pushTaskDelivery) return { toast: { type: "error", content: "当前后端不支持推送主干" } };
        const expectedCommitHash = str("commitHash") || state.delivery?.commitHash || undefined;
        if (str("commitHash") && state.delivery?.commitHash && state.delivery.commitHash !== str("commitHash")) {
          return { toast: { type: "warning", content: "该卡片对应的交付提交已过期，请重新发送 /deliver 查看最新状态" } };
        }
        const openUrl = taskOpenUrl(ws, ref.taskId);
        const branch = state.delivery?.targetBranch || state.worktree.baseBranch || "main";
        const cardMode: "merge" | "commit" = state.delivery?.mode === "branch_commit" ? "commit" : "merge";
        const submittingCard: DeliverCardPayload = {
          type: "deliver",
          projectId: ws.id,
          workspaceName: workspaceLabel(ws),
          taskId: ref.taskId,
          title: state.title,
          index: taskIndexOf(ref),
          phase: "submitting",
          mode: cardMode,
          branchMode: state.worktree.branchMode,
          branch: state.worktree.branch,
          baseBranch: branch,
          targetBranch: branch,
          filesChanged: state.delivery?.filesCount ?? 0,
          additions: 0,
          deletions: 0,
          commitMessage: state.delivery?.commitMessage ?? state.title,
          ...(expectedCommitHash ? { commitHash: expectedCommitHash } : {}),
          statusMessage: `⏳ 正在推送 \`${branch}\` 到 origin…`,
          ...(openUrl ? { openUrl } : {}),
        };

        void (async () => {
          try {
            const res = await backend.pushTaskDelivery!(ws, ref.taskId, {
              ...(expectedCommitHash ? { expectedCommitHash } : {}),
            });
            if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
              deps.onTaskUpdated({ root: ref.root, id: ref.taskId, projectUpdated: true });
            }
            const d = res.delivery;
            const statusMsg = `✅ 已推送 \`${d.targetBranch ?? branch}\`（\`${d.shortHash ?? ""}\`）至 \`${d.pushRemote ?? "origin"}\`。`;
            await patchOrSend(
              ctx.messageId,
              {
                text: `${header(ref, state)}\n${statusMsg}`,
                card: {
                  ...submittingCard,
                  phase: "succeeded",
                  ...(d.commitHash ? { commitHash: d.commitHash } : {}),
                  statusMessage: statusMsg,
                },
              },
              `deliver-push-ok:${ref.taskId}:${Date.now()}`,
              ref,
            );
          } catch (err) {
            const isStale = err instanceof MangosteenError && err.code === "revision_conflict";
            const reason = err instanceof MangosteenError ? err.message : "推送远端失败";
            const statusMsg = isStale ? `❌ ${reason}` : `⚠️ 推送 \`${branch}\` 失败：${reason}`;
            await patchOrSend(
              ctx.messageId,
              {
                text: `${header(ref, state)}\n${statusMsg}`,
                card: {
                  ...submittingCard,
                  phase: isStale ? "failed" : "partial_push_failed",
                  hasOriginRemote: !isStale,
                  statusMessage: statusMsg,
                },
              },
              `deliver-push-fail:${ref.taskId}:${Date.now()}`,
              ref,
            );
          }
        })();

        return { toast: { type: "info", content: "正在推送至 origin…" }, card: submittingCard };
      }
      case "deliver_pr": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (state.status === "closed") return { toast: { type: "warning", content: "该任务已关闭" } };
        if (!state.worktree.enabled || (state.delivery?.pr && !state.worktree.path)) {
          return { toast: { type: "warning", content: "当前任务本地 Worktree 已释放，无法推送或更新 PR" } };
        }
        const runningPr =
          (normalizeTaskRefNodeId(ws.nodeId) === "local" && Boolean(deps.executor.isTaskBusy?.(ref.root, ref.taskId))) ||
          Boolean((await summaryOf(ref))?.isRunning);
        if (runningPr) return { toast: { type: "warning", content: "任务正在运行中，请等待当前轮结束后再操作" } };
        if (!backend.createTaskPr) return { toast: { type: "error", content: "当前后端不支持创建 PR" } };
        const commitMessage = formStr("commitMessage") || state.title;
        const openUrl = taskOpenUrl(ws, ref.taskId);
        const submittingCard: DeliverCardPayload = {
          type: "deliver",
          projectId: ws.id,
          workspaceName: workspaceLabel(ws),
          taskId: ref.taskId,
          title: state.title,
          index: taskIndexOf(ref),
          phase: "submitting",
          mode: "pr",
          branch: state.worktree.branch,
          baseBranch: state.worktree.baseBranch,
          filesChanged: 0,
          additions: 0,
          deletions: 0,
          commitMessage,
          statusMessage: "⏳ 正在推送分支并创建 / 更新 PR…",
          ...(openUrl ? { openUrl } : {}),
        };

        void (async () => {
          try {
            const isExistingOpenPr = state.delivery?.pr?.state === "open";
            let newPrBody: string | undefined;
            if (!isExistingOpenPr) {
              const cached = latestSuggestedDelivery.get(taskKey(ref));
              if (cached?.prBody?.trim()) {
                newPrBody = cached.prBody.trim();
              } else if (backend.getTaskDiff) {
                const diff = await backend.getTaskDiff(ws, ref.taskId).catch(() => null);
                if (diff) {
                  const fp = diff.observation.fingerprint;
                  const checksMatch = Boolean(fp && state.latestChecks?.codeTreeHash === fp);
                  const reviewMatch = Boolean(fp && state.latestReview?.reviewedCodeTreeHash === fp);
                  const fallback = buildFallbackDeliveryText({
                    subject: commitMessage,
                    files: diff.observation.files,
                    diffStats: diff.diffStats,
                    verification: {
                      ...(checksMatch && state.latestChecks
                        ? {
                            checks: state.latestChecks.results.map((r) => ({
                              name: r.name,
                              passed: r.passed,
                              ...(r.skipped ? { skipped: true, ...(r.skipReason ? { skipReason: r.skipReason } : {}) } : {}),
                              ...(r.cancelled ? { cancelled: true } : {}),
                              ...(r.timedOut ? { timedOut: true } : {}),
                            })),
                          }
                        : {}),
                      ...(reviewMatch && state.latestReview
                        ? {
                            review: {
                              verdict: state.latestReview.verdict,
                              ...(state.latestReview.summary ? { summary: state.latestReview.summary } : {}),
                            },
                          }
                        : {}),
                    },
                  });
                  if (fallback.prBody.trim()) newPrBody = fallback.prBody.trim();
                }
              }
            }
            const res = await backend.createTaskPr!(ws, ref.taskId, {
              commitMessage,
              prTitle: commitMessage,
              ...(newPrBody !== undefined ? { prBody: newPrBody } : {}),
            });
            failedDeliverCommitMessages.delete(taskKey(ref));
            if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
              deps.onTaskUpdated({ root: ref.root, id: ref.taskId });
            }
            const statusMsg = `✅ PR #${res.pr.number} 已就绪：${res.pr.title}\n${res.pr.url}`;
            await patchOrSend(
              ctx.messageId,
              {
                text: `${header(ref, state)}\n${statusMsg}`,
                card: {
                  ...submittingCard,
                  phase: "succeeded",
                  filesChanged: res.delivery.filesCount ?? 0,
                  prUrl: res.pr.url,
                  statusMessage: statusMsg,
                },
              },
              `deliver-pr-ok:${ref.taskId}:${Date.now()}`,
              ref,
            );
          } catch (err) {
            const reason = err instanceof MangosteenError ? err.message : "创建 PR 失败";
            await patchOrSend(
              ctx.messageId,
              {
                text: `${header(ref, state)}\n❌ ${reason}`,
                card: { ...submittingCard, phase: "failed", statusMessage: `❌ ${reason}` },
              },
              `deliver-pr-fail:${ref.taskId}:${Date.now()}`,
              ref,
            );
          }
        })();

        return { toast: { type: "info", content: "正在推送分支并创建 PR…" }, card: submittingCard };
      }
      case "deliver_sync_pr": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (!backend.syncTaskPr) return { toast: { type: "warning", content: "当前后端不支持同步 PR 状态" } };
        void (async () => {
          try {
            const res = await backend.syncTaskPr!(ws, ref.taskId);
            if (res.merged && sameTaskRef(store.state.focus, ref)) focus(null);
            if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
              deps.onTaskUpdated({ root: ref.root, id: ref.taskId });
            }
            const summary = res.merged
              ? res.cleanedWorktree
                ? `✅ PR #${res.pr.number} 已合并，本地 Worktree 已自动清理，任务已关闭。`
                : res.retainedWorktree
                  ? `✅ PR #${res.pr.number} 已合并（本地 Worktree 仍有未提交或新提交改动，已保留）。`
                  : `✅ PR #${res.pr.number} 已合并。`
              : `PR #${res.pr.number} 当前状态：${res.pr.state}${res.pr.ciStatus ? ` · CI: ${res.pr.ciStatus}` : ""}`;
            await send(`${header(ref, state)}\n${summary}`, `sync-pr:${ref.taskId}:${Date.now()}`, ref, "info");
          } catch (err) {
            const reason = err instanceof MangosteenError ? err.message : "同步 PR 状态失败";
            await send(`${header(ref, state)}\n❌ ${reason}`, `sync-pr-err:${ref.taskId}:${Date.now()}`, ref, "info").catch(() => {});
          }
        })();
        return { toast: { type: "info", content: "正在同步 PR 状态…" } };
      }
      case "deliver_resolve_conflict": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (state.mode !== "auto") {
          await setModeOnTask(ws, ref, "auto");
        }
        void dispatch(
          ref,
          "合入主干时检测到冲突，请将最新主干同步/合并到当前分支，解决全部冲突并运行相关测试验证。",
          `resolve-conflict:${ref.taskId}:${Date.now()}`,
          { mode: "auto", slot: "lead", note: "交由主程解决合并冲突" },
        ).catch(() => {});
        return { toast: { type: "info", content: "已交由主程解决冲突" } };
      }
      case "deliver_escape_chat": {
        const token = str("token");
        const entry = token ? deliveryEscapeTexts.get(token) : undefined;
        if (token) deliveryEscapeTexts.delete(token);
        const ref = entry?.ref ?? (await resolveTask(str("taskId"), str("projectId") || undefined));
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state || !entry) {
          return { toast: { type: "info", content: "该逃生请求已过期，请重新发送消息" } };
        }
        void dispatch(ref, entry.text, `escape:${ref.taskId}:${Date.now()}`, { slot: "lead" }).catch(() => {});
        return {
          toast: { type: "info", content: "已作为普通对话发送给 AI" },
          card: {
            type: "deliver",
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            taskId: ref.taskId,
            title: state.title,
            index: taskIndexOf(ref),
            phase: "cancelled",
            mode: "merge",
            filesChanged: 0,
            additions: 0,
            deletions: 0,
            commitMessage: state.title,
            statusMessage: "已转作普通对话发送给 AI。",
          },
        };
      }
      case "deliver_cancel": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "info", content: "已取消交付" } };
        failedDeliverCommitMessages.delete(taskKey(ref));
        return {
          toast: { type: "info", content: "已取消交付" },
          card: {
            type: "deliver",
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            taskId: ref.taskId,
            title: state.title,
            index: taskIndexOf(ref),
            phase: "cancelled",
            mode: "merge",
            filesChanged: 0,
            additions: 0,
            deletions: 0,
            commitMessage: state.title,
            statusMessage: "⏹ 已取消交付，任务与 Worktree 保持原状。",
          },
        };
      }
      case "open_promote": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        if (!ref || !ws || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        if (!isGeneralWorkspace(ws)) return { toast: { type: "warning", content: "仅支持将通用会话转入项目" } };
        if (str("inplace") === "1") {
          const view = await buildPromoteView(ref);
          return { toast: { type: "info", content: "请选择目标项目" }, card: view.card };
        }
        void buildPromoteView(ref)
          .then((view) => send(view, `promote:${ref.taskId}:${Date.now()}`, ref, "info"))
          .catch((err) => {
            const msg = err instanceof MangosteenError ? err.message : "打开转入项目卡片失败";
            void send(`${header(ref)}\n${msg}`, `promote-err:${ref.taskId}:${Date.now()}`, ref, "info").catch(() => {});
          });
        return { toast: { type: "info", content: "正在打开转入项目卡片…" } };
      }
      case "toggle_promote_close": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        if (!ref || !ws || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        if (!isGeneralWorkspace(ws)) return { toast: { type: "warning", content: "仅支持将通用会话转入项目" } };
        const closeSource = str("closeSource") === "true";
        const view = await buildPromoteView(ref, { closeSource });
        return {
          toast: {
            type: "info",
            content: view.card.closeSource ? "已设为转入后归档原会话" : "已设为保持原会话打开",
          },
          card: view.card,
        };
      }
      case "promote_to_project":
      case "promote_to_project_form": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const sourceWs = ref ? workspaceOfRef(ref) : undefined;
        const sourceState = ref ? await readTask(ref) : null;
        if (!ref || !sourceWs || !sourceState) return { toast: { type: "error", content: "找不到该通用会话" } };
        if (!isGeneralWorkspace(sourceWs)) return { toast: { type: "warning", content: "仅支持将通用会话转入项目" } };
        const targetProjectId = action === "promote_to_project_form" ? formStr("targetProjectId") : str("targetProjectId");
        if (!targetProjectId) {
          return { toast: { type: "warning", content: "请先选择要转入的目标项目" } };
        }
        const targetWs = workspaceById(targetProjectId);
        if (!targetWs || isGeneralWorkspace(targetWs)) {
          return {
            toast: { type: "error", content: "目标项目不存在或已移除" },
            card: (await buildPromoteView(ref, { closeSource: str("closeSource") !== "false" })).card,
          };
        }
        if (targetWs.online === false) {
          return {
            toast: { type: "warning", content: offlineMessage(targetWs) },
            card: (await buildPromoteView(ref, { closeSource: str("closeSource") !== "false" })).card,
          };
        }
        if (!backend.promoteGeneralTask) {
          return { toast: { type: "error", content: "当前后端不支持将通用会话转入项目" } };
        }
        if (inFlightPromotes.has(ref.taskId)) {
          return { toast: { type: "info", content: "正在转入项目中，请稍候…" } };
        }
        const closeSource = str("closeSource") !== "false";
        const targetLabel = workspaceLabel(targetWs);
        inFlightPromotes.add(ref.taskId);
        const submittingCard: PromoteCardPayload = {
          type: "promote",
          sourceProjectId: sourceWs.id,
          sourceTaskId: ref.taskId,
          workspaceName: workspaceLabel(sourceWs),
          title: sourceState.title,
          index: taskIndexOf(ref),
          phase: "submitting",
          closeSource,
          projects: [],
          targetProjectId: targetWs.id,
          targetProjectName: targetLabel,
          statusMessage: `⏳ 正在转入项目 **${targetLabel}** 并迁移方案、讨论摘要与附件…`,
        };

        void (async () => {
          try {
            const { targetRef, message } = await runPromoteToTarget(ref, sourceWs, sourceState, targetWs, {
              closeSource,
            });
            await patchOrSend(
              ctx.messageId,
              message,
              `promote-ok:${ref.taskId}:${Date.now()}`,
              targetRef,
              "info",
            );
            if (ctx.messageId && !stopped) {
              store.recordMessage(ctx.messageId, {
                root: targetRef.root,
                taskId: targetRef.taskId,
                ...(targetRef.nodeId && targetRef.nodeId !== "local" ? { nodeId: targetRef.nodeId } : {}),
                kind: "info",
              });
              store.save();
            }
          } catch (err) {
            const errMsg = err instanceof MangosteenError ? err.message : "转入项目失败，请在 MGS 查看详情";
            const openUrl = taskOpenUrl(sourceWs, ref.taskId);
            const failedCard: PromoteCardPayload = {
              type: "promote",
              sourceProjectId: sourceWs.id,
              sourceTaskId: ref.taskId,
              workspaceName: workspaceLabel(sourceWs),
              title: sourceState.title,
              index: taskIndexOf(ref),
              phase: "failed",
              closeSource,
              projects: [],
              targetProjectId: targetWs.id,
              targetProjectName: targetLabel,
              statusMessage: `❌ 转入项目「${targetLabel}」失败：${errMsg}`,
              ...(openUrl ? { openUrl } : {}),
            };
            await patchOrSend(
              ctx.messageId,
              { text: `${header(ref, sourceState)}\n❌ 转入项目「${targetLabel}」失败：${errMsg}`, card: failedCard },
              `promote-fail:${ref.taskId}:${Date.now()}`,
              ref,
              "info",
            );
          } finally {
            inFlightPromotes.delete(ref.taskId);
          }
        })();

        return {
          toast: { type: "info", content: `正在转入「${targetLabel}」…` },
          card: submittingCard,
        };
      }
      case "promote_cancel": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "info", content: "已取消转入" } };
        return {
          toast: { type: "info", content: "已取消转入" },
          card: {
            type: "promote",
            sourceProjectId: ws.id,
            sourceTaskId: ref.taskId,
            workspaceName: workspaceLabel(ws),
            title: state.title,
            index: taskIndexOf(ref),
            phase: "cancelled",
            closeSource: true,
            projects: [],
            statusMessage: "⏹ 已取消转入，通用会话保持不变。",
          },
        };
      }
      case "close_task": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "error", content: "找不到该任务" } };
        if (ws.online === false) return { toast: { type: "warning", content: offlineMessage(ws) } };
        if (!backend.closeTask) return { toast: { type: "error", content: "当前后端不支持关闭任务" } };
        const discardWorktree = str("discardWorktree") === "true";
        const res = await backend.closeTask(ws, ref.taskId, { discardWorktree });
        if (sameTaskRef(store.state.focus, ref)) focus(null);
        if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
          deps.onTaskUpdated({ root: ref.root, id: ref.taskId });
        }
        const summary = res.worktreeCleaned
          ? "✅ 任务已关闭，并已清理 Worktree。"
          : "✅ 任务已关闭（保留了 Worktree 中的未合并改动）。";
        const openUrl = taskOpenUrl(ws, ref.taskId);
        return {
          toast: { type: "success", content: "任务已关闭" },
          card: {
            type: "close_confirm",
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            taskId: ref.taskId,
            title: state.title,
            index: taskIndexOf(ref),
            message: "关闭操作已完成。",
            resolvedSummary: summary,
            ...(openUrl ? { openUrl } : {}),
          },
        };
      }
      case "cancel_close": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        const state = ref ? await readTask(ref) : null;
        if (!ref || !ws || !state) return { toast: { type: "info", content: "已取消关闭" } };
        const openUrl = taskOpenUrl(ws, ref.taskId);
        return {
          toast: { type: "info", content: "已取消关闭" },
          card: {
            type: "close_confirm",
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            taskId: ref.taskId,
            title: state.title,
            index: taskIndexOf(ref),
            message: "已取消关闭，任务保持开放。",
            resolvedSummary: "⏹ 已取消关闭",
            ...(openUrl ? { openUrl } : {}),
          },
        };
      }
      case "stop_task": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        const ws = ref ? workspaceOfRef(ref) : undefined;
        if (!ref || !ws || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        const cancelled = await backend.cancelTaskRun(ws, ref.taskId);
        if (cancelled && normalizeTaskRefNodeId(ws.nodeId) === "local") {
          deps.onTaskUpdated({ root: ref.root, id: ref.taskId });
        }
        const origin = str("origin");
        const card: ChannelCardPayload = origin === "tasks" ? (await buildTasksView()).card : (await buildStatusView(ref)).card;
        return {
          toast: { type: cancelled ? "success" : "info", content: cancelled ? "已请求停止运行" : "当前没有正在运行的任务" },
          card,
        };
      }
      case "answer_elicitation":
      case "accept_url_elicitation":
      case "accept_empty_elicitation":
      case "decline_elicitation":
      case "submit_elicitation_form":
      case "cancel_elicitation": {
        const elicitationId = str("elicitationId");
        const runId = str("runId");
        const taskId = str("taskId");
        const projectId = str("projectId");
        const ref = await resolveTask(taskId, projectId || undefined);
        const ws = (ref && workspaceOfRef(ref)) || workspaceById(projectId) || deps.general;
        if (ws.online === false) {
          return { toast: { type: "warning", content: offlineMessage(ws) } };
        }
        const state = ref ? await readTask(ref) : null;
        const item = (await backend.listPendingElicitations(ws)).find((i) => i.elicitationId === elicitationId);
        if (!item) {
          const fallbackItem: PendingElicitationItem = {
            elicitationId,
            runId,
            root: ref?.root ?? ws.root,
            taskId,
            action: "turn",
            harness: "",
            message: "该提问已处理或已失效",
            fields: [],
            requestedAt: Date.now(),
          };
          return {
            toast: { type: "info", content: "该提问已处理或已失效" },
            card: {
              type: "elicitation",
              projectId: ws.id,
              workspaceName: workspaceLabel(ws),
              taskId,
              title: state?.title ?? taskId,
              item: fallbackItem,
              resolvedStatus: "cancelled",
              resolvedSummary: "该提问已处理或已失效",
            },
          };
        }

        let response: ElicitationResponsePayload;
        let summary: string;
        let resolvedStatus: "accepted" | "cancelled";
        if (action === "cancel_elicitation") {
          response = { action: "cancel" };
          summary = "已放弃回答";
          resolvedStatus = "cancelled";
        } else if (action === "decline_elicitation") {
          response = { action: "decline" };
          summary = "已拒绝确认";
          resolvedStatus = "cancelled";
        } else if (action === "accept_url_elicitation") {
          response = { action: "accept" };
          summary = "已确认授权，任务继续运行";
          resolvedStatus = "accepted";
        } else if (action === "accept_empty_elicitation") {
          response = { action: "accept", content: {} };
          summary = "已确认，任务继续运行";
          resolvedStatus = "accepted";
        } else if (action === "submit_elicitation_form") {
          const parsed = parseElicitationFormValues(item.fields, ctx.formValue ?? {});
          if (!parsed.ok) {
            return { toast: { type: "warning", content: parsed.error } };
          }
          response = parsed.response;
          const hasSecret = item.fields.some((f) => f.secret);
          summary = hasSecret ? "已提交全部回答（敏感内容已隐藏，任务继续运行）" : "已提交全部回答（任务继续运行）";
          resolvedStatus = "accepted";
        } else {
          const fieldKey = str("fieldKey");
          const rawValue = str("value");
          const valueType = str("valueType");
          const label = str("label") || rawValue;
          if (!fieldKey) return { toast: { type: "error", content: "缺少字段标识" } };
          const targetField = item.fields.find((f) => f.key === fieldKey);
          const typedValue = valueType === "boolean" ? rawValue === "true" : rawValue;
          response = { action: "accept", content: { [fieldKey]: typedValue } };
          summary = targetField?.secret
            ? "已提交回答（敏感内容已隐藏，任务继续运行）"
            : `已选择：${label}（任务继续运行）`;
          resolvedStatus = "accepted";
        }

        try {
          await backend.resolveElicitation(ws, item.runId, item.elicitationId, response);
        } catch (error) {
          const reason = error instanceof MangosteenError ? error.message : "提交失败，请在 MGS 处理";
          return { toast: { type: "error", content: reason } };
        }
        const taskRef = makeRef(ws, item.taskId);
        focus(taskRef);
        const latestState = await readTask(taskRef);
        return {
          toast: { type: "success", content: resolvedStatus === "accepted" ? "已提交回答" : "已放弃回答" },
          card: {
            type: "elicitation",
            projectId: ws.id,
            workspaceName: workspaceLabel(ws),
            taskId: item.taskId,
            title: latestState?.title ?? item.taskId,
            index: taskIndexOf(taskRef),
            item,
            resolvedStatus,
            resolvedSummary: summary,
          },
        };
      }
      default:
        return { toast: { type: "warning", content: "不支持的卡片操作" } };
    }
  }

  async function uploadResultImages(
    ws: ChannelWorkspace | undefined,
    taskId: string,
    message: TaskMessage | undefined,
  ): Promise<ResultCardImage[]> {
    if (!ws || !message?.attachments?.length || !deps.uploadImage || !backend.readAttachment) return [];
    const candidates = message.attachments
      .filter((att) => att.mimeType.startsWith("image/") && att.size > 0 && att.size <= MAX_UPLOAD_IMAGE_BYTES)
      .slice(0, RESULT_IMAGES_LIMIT);
    const uploaded: ResultCardImage[] = [];
    for (const att of candidates) {
      try {
        const bytes = await backend.readAttachment(ws, taskId, att);
        if (!bytes || bytes.byteLength === 0) continue;
        const imageKey = await deps.uploadImage(bytes, att.name || `${att.id}.png`);
        if (imageKey) {
          uploaded.push({
            imageKey,
            ...(att.caption ? { caption: att.caption } : att.name ? { caption: att.name } : {}),
          });
        }
      } catch {
        // Best-effort image upload; never block text/card delivery.
      }
    }
    return uploaded;
  }

  async function pushResult(root: string, taskId: string, run: AgentRunRecord, nodeId?: string) {
    const normNode = normalizeTaskRefNodeId(nodeId);
    const ref: TaskRef = normNode === "local" ? { root, taskId } : { root, taskId, nodeId: normNode };
    await pendingAcks.get(taskKey(ref));
    const status = run.status === "cancelled" ? "cancelled" : run.status === "failed" ? "failed" : "succeeded";
    await finalizeProgressCard(activeProgress, ref, status);
    const state = await readTask(ref);
    if (!state) return;
    const ws = workspaceOfRef(ref);
    const codeRoot = state.worktree.path ?? ws?.root ?? root;
    const isReview = run.action === "review";
    const isPlan = run.action === "plan";
    const message = isReview
      ? lastMessage(state, (msg) => msg.runId === run.id && (msg.role === "reviewer" || msg.role === "assistant"))
      : lastMessage(state, (msg) => msg.runId === run.id && msg.role === "assistant");
    const modelLabel = run.model ? `${run.harness ? `${run.harness} / ` : ""}${run.model}` : undefined;
    const openUrl = taskOpenUrl(ws, taskId);

    // Plan run succeeded and plan.md exists -> surface PlanCard directly with plan.md content!
    if (isPlan && status === "succeeded" && ws && backend.readTaskPlan) {
      const planMd = await backend.readTaskPlan(ws, taskId).catch(() => null);
      if (planMd?.trim()) {
        const rawNote = message?.text.trim() ?? "";
        const cleanNote = rawNote && rawNote !== "已完成本轮处理。" && rawNote.length < 360
          ? sanitizeMarkdownForFeishu(rawNote, codeRoot)
          : undefined;
        const planView = await buildPlanView(ref, {
          heading: state.mode === "plan" ? "方案已更新 · Plan 只读模式" : "技术方案已生成",
          ...(cleanNote ? { note: cleanNote } : {}),
          ...(modelLabel ? { modelLabel } : {}),
          planMarkdownOverride: planMd,
        });
        await send(planView, `${run.id}:result`, ref, "result", { runId: run.id });
        return;
      }
    }

    const reviewReport = isReview ? (message?.reviewReport ?? state.latestReview) : undefined;
    const rawBody = status === "cancelled" ? "⏹ 运行已停止"
      : status === "failed" ? `❌ 运行失败${run.errorSummary ? `：${run.errorSummary.slice(0, 300)}` : ""}\n请在 MGS 查看详情`
      : message?.text.trim() || (isReview && reviewReport ? formatReviewReportMarkdown(reviewReport) : "本轮运行已完成");
    const body = status === "succeeded" ? sanitizeMarkdownForFeishu(rawBody, codeRoot) : rawBody;
    const images = status === "succeeded" ? await uploadResultImages(ws, taskId, message) : [];
    const isGeneral = isGeneralWorkspace(ws);
    const hasChanges = Boolean(!isGeneral && (run.codeChanged || state.worktree.enabled && state.latestChecks));

    await send(
      {
        text: `${header(ref, state)}\n${truncateBody(body)}`,
        card: {
          type: "result",
          projectId: ws?.id ?? deps.general.id,
          workspaceName: ws ? workspaceLabel(ws) : "?",
          taskId,
          title: state.title,
          index: taskIndexOf(ref),
          status,
          action: isReview ? "review" : isPlan ? "plan" : "turn",
          mode: state.mode,
          isGeneral,
          hasChanges,
          ...(isReview && reviewReport
            ? {
                reviewVerdict: reviewReport.verdict,
                reviewFindingsCount: reviewReport.findings?.length ?? 0,
              }
            : {}),
          ...(modelLabel ? { modelLabel } : {}),
          body,
          ...(images.length > 0 ? { images } : {}),
          ...(openUrl ? { openUrl } : {}),
        },
      },
      `${run.id}:result`,
      ref,
      "result",
      { runId: run.id },
    );
  }

  async function pushElicitation(item: PendingElicitationItem, nodeId?: string) {
    const normNode = normalizeTaskRefNodeId(nodeId);
    const ref: TaskRef = normNode === "local" ? { root: item.root, taskId: item.taskId } : { root: item.root, taskId: item.taskId, nodeId: normNode };
    await pendingAcks.get(taskKey(ref));
    const state = await readTask(ref);
    const ws = workspaceOfRef(ref);
    const openUrl = taskOpenUrl(ws, item.taskId);
    await send(
      {
        text: `${header(ref, state)}\n${formatElicitation(item)}`,
        card: {
          type: "elicitation",
          projectId: ws?.id ?? deps.general.id,
          workspaceName: ws ? workspaceLabel(ws) : "?",
          taskId: item.taskId,
          title: state?.title ?? item.taskId,
          index: taskIndexOf(ref),
          item,
          ...(openUrl ? { openUrl } : {}),
        },
      },
      `${item.elicitationId}:ask`,
      ref,
      "elicitation",
      { runId: item.runId, elicitationId: item.elicitationId },
    );
  }

  async function pushAttention(event: ChannelAttentionEvent) {
    const normNode = normalizeTaskRefNodeId(event.nodeId);
    const ref: TaskRef = normNode === "local" ? { root: event.root, taskId: event.taskId } : { root: event.root, taskId: event.taskId, nodeId: normNode };
    const ws = workspaceOfRef(ref);
    if (!ws) return;
    // Deduplicate alerts that are already presented by pushResult for tracked Feishu tasks.
    if (
      store.isTracked(ref) &&
      (event.kind === "review_block" ||
        (event.kind === "attention" && event.title.includes("任务运行失败")))
    ) {
      return;
    }
    const state = await readTask(ref);
    const title = (event.title || "需要你处理").replace(/^Mangosteen\s*·\s*/, "");
    const trimmedBody = typeof event.body === "string" && event.body.trim() ? event.body.trim() : undefined;
    const bodyText = trimmedBody ? `\n${truncateBody(trimmedBody, 1800)}` : "";
    const isFocus = sameTaskRef(store.state.focus, ref);
    const openUrl = taskOpenUrl(ws, ref.taskId);
    await send(
      {
        text: `${header(ref, state)}\n🔔 ${title}${bodyText}\n\n引用本消息回复可继续该任务。`,
        card: {
          type: "attention",
          projectId: ws.id,
          workspaceName: workspaceLabel(ws),
          taskId: ref.taskId,
          title: state?.title ?? ref.taskId,
          index: taskIndexOf(ref),
          kind: event.kind,
          alertTitle: title,
          ...(trimmedBody ? { body: trimmedBody } : {}),
          isFocus,
          isGeneral: isGeneralWorkspace(ws),
          ...(openUrl ? { openUrl } : {}),
        },
      },
      `${ref.taskId}:${event.kind}:${event.at ?? ""}`,
      ref,
      "attention",
    );
  }

  const subscribeEvents = backend.subscribe ?? ((listener) => executor.subscribe(listener));
  const unsubscribe = subscribeEvents((event) => {
    if (stopped) return;
    const eventNodeId = typeof event.nodeId === "string" ? event.nodeId : undefined;
    const warn = () => console.warn("[mangosteen] 渠道推送发送失败");

    if (event.type === "elicitation.pending") {
      const item = event.item as PendingElicitationItem | undefined;
      if (item && typeof item.root === "string" && workspaceOf(item.root, eventNodeId)) {
        void pushElicitation(item, eventNodeId).catch(warn);
      }
      return;
    }

    if (typeof event.root !== "string") return;
    const makeEventRef = (root: string, taskId: string): TaskRef =>
      normalizeTaskRefNodeId(eventNodeId) === "local"
        ? { root, taskId }
        : { root, taskId, nodeId: eventNodeId };

    if (event.type === "run.started" && typeof event.taskId === "string") {
      const ref = makeEventRef(event.root, event.taskId);
      const runObj = event.run as { harness?: string; model?: string; action?: string } | undefined;
      const modelLabel = runObj?.model ? `${runObj.harness ? `${runObj.harness} / ` : ""}${runObj.model}` : undefined;
      const stage = runObj?.action === "review"
        ? "正在独立审查代码改动…"
        : runObj?.action === "plan"
          ? "正在分析需求并规划方案…"
          : "正在分析上下文与思考…";
      updateProgressStage(ref, stage, { ...(modelLabel ? { modelLabel } : {}) });
    } else if (event.type === "run.trace" && typeof event.taskId === "string") {
      const ref = makeEventRef(event.root, event.taskId);
      const trace = event.event as RunTraceEvent | undefined;
      if (trace?.type === "tool.start") {
        const key = taskKey(ref);
        const codeRoot = activeProgress.get(key)?.codeRoot ?? event.root;
        const formatted = formatToolProgressLabel(trace, codeRoot);
        updateProgressStage(ref, formatted.label, {
          incrementTool: !formatted.silent,
          silent: formatted.silent,
        });
      } else if (trace?.type === "thinking") {
        updateProgressStage(ref, "正在思考中…");
      }
    } else if (event.type === "run.delta" && typeof event.taskId === "string") {
      const ref = makeEventRef(event.root, event.taskId);
      if (event.kind === "thinking") {
        updateProgressStage(ref, "正在深度思考…");
      } else if (typeof event.text === "string" && event.text.trim()) {
        updateProgressStage(ref, "正在生成回复…");
      }
    } else if (event.type === "pipeline.phase" && typeof event.taskId === "string") {
      const ref = makeEventRef(event.root, event.taskId);
      const phase = typeof event.phase === "string" ? event.phase : null;
      const checkName = typeof event.checkName === "string" ? event.checkName : undefined;
      void handlePipelinePhaseEvent(ref, phase, checkName).catch(warn);
    } else if (event.type === "run.ended" && typeof event.taskId === "string" && !event.ephemeral) {
      const run = event.run as AgentRunRecord | undefined;
      if (!run?.id || (run.action && run.action !== "turn" && run.action !== "plan" && run.action !== "review")) return;
      const ref = makeEventRef(event.root, event.taskId);
      if (!store.isTracked(ref)) return;
      void pushResult(event.root, event.taskId, run, eventNodeId).catch(warn);
    } else if (event.type === "task.attention" && typeof event.taskId === "string" && event.kind !== "elicitation") {
      void pushAttention({
        nodeId: eventNodeId,
        root: event.root,
        taskId: event.taskId,
        kind: String(event.kind ?? "attention"),
        title: typeof event.title === "string" ? event.title : "",
        ...(typeof event.body === "string" ? { body: event.body } : {}),
        ...(typeof event.at === "number" ? { at: event.at } : {}),
      }).catch(warn);
    }
  });

  return {
    notifyAttention(event: ChannelAttentionEvent) {
      if (stopped) return;
      void pushAttention(event).catch(() => console.warn("[mangosteen] 渠道推送发送失败"));
    },
    handleCardAction,
    accept(msg: InboundMessage) {
      const trimmed = msg.text.trim();
      const hasResources = Boolean(msg.resources?.length);
      if (stopped || (!trimmed && !hasResources)) return;
      // Serialize inbound handling so rapid messages share one focus instead of racing to create tasks.
      inbound = inbound
        .then(async () => {
          await handle({ ...msg, text: trimmed });
        })
        .catch(async (error: unknown) => {
          await send(error instanceof MangosteenError ? error.message : "请求处理失败，请在 MGS 查看详情", `${msg.messageId}:error`)
            .catch(() => console.warn("[mangosteen] 渠道请求回复失败"));
        });
      return inbound;
    },
    stop() {
      stopped = true;
      for (const entry of activeProgress.values()) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      for (const entry of activeChecksProgress.values()) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      activeProgress.clear();
      activeChecksProgress.clear();
      preAckStages.clear();
      unsubscribe();
    },
  };
}
