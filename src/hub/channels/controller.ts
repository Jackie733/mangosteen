import { createHash } from "node:crypto";
import {
  detectRasterImageFormat,
  discardStagedAttachments,
  stageUpload,
  type StageUploadInput,
} from "../../core/attachments.ts";
import {
  claimTaskAttachments,
  cleanupTaskWorktree,
  closeTask as closeTaskCore,
  createTask,
  discoverProjectSkills,
  getTaskDiff as getTaskDiffCore,
  listTasks,
  readTaskStateOrNull,
  serveTaskAttachment,
} from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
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
  TaskMessage,
  TaskState,
} from "../../core/types.ts";
import type { HubExecutor } from "../executor.ts";
import type {
  ChannelCardActionResult,
  ChannelCardPayload,
  ChannelOutboundMessage,
  CloseConfirmCardPayload,
  DiffCardPayload,
  ModelsCardPayload,
  ProgressCardPayload,
  ProjectsCardPayload,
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
import { formatElicitation, parseElicitationAnswer, statusLabel, taskHeader, truncateBody } from "./format.ts";
import { CHANNEL_HELP, dropFirstToken, parseChannelText, type ChannelIntent } from "./router.ts";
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
  >;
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
  onTaskUpdated(task: { root: string; id: string }): void;
  /** Called after the focus task changes, so settings views can refresh. */
  onFocusChange?(): void;
}

const LIST_LIMIT = 10;
const MODEL_LIST_LIMIT = 25;
const DIFF_FILES_LIMIT = 15;
const RESULT_IMAGES_LIMIT = 4;
const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;
const PREVIEW_CHARS = 500;
const DEFAULT_PROGRESS_THROTTLE_MS = 2500;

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
        ...(input.useWorktree ? { worktree: { enabled: true } } : {}),
      });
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
  interface ActiveProgressCard {
    messageId: string;
    ref: TaskRef;
    projectId: string;
    workspaceName: string;
    title: string;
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

  const workspaces = () => [deps.general, ...deps.projects()];
  const workspaceOf = (root: string, nodeId?: string) => {
    const targetNode = normalizeTaskRefNodeId(nodeId);
    return workspaces().find((ws) => normalizeTaskRefNodeId(ws.nodeId) === targetNode && ws.root === root);
  };
  const workspaceOfRef = (ref: TaskRef) => workspaceOf(ref.root, ref.nodeId);
  const workspaceById = (id: string) => workspaces().find((ws) => ws.id === id);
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

  async function pendingElicitation(ref: TaskRef): Promise<PendingElicitationItem | undefined> {
    const ws = workspaceOfRef(ref);
    if (!ws || ws.online === false) return undefined;
    const list = await backend.listPendingElicitations(ws);
    return list.find((item) => item.taskId === ref.taskId);
  }

  function lastAssistantPreview(state: TaskState | null): string | undefined {
    const message = lastMessage(state, (msg) => msg.role === "assistant" && Boolean(msg.text.trim()));
    if (!message) return;
    const text = message.text.trim();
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
      isRunning: task.isRunning,
      isFocus: sameTaskRef(current, makeRef(ws, task.id)),
    }));
    const text = items.length === 0
      ? "没有开放任务。直接发消息即可新建对话。"
      : `${items.map((item) => `${item.isFocus ? "★ " : ""}${item.index}. [${item.workspaceName}] ${item.title} · ${statusLabel(item.status)}`).join("\n")}\n\n用法：/use 编号 切换当前任务`;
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
      isGeneral: ws.id === deps.general.id && normalizeTaskRefNodeId(ws.nodeId) === "local",
      isDefault: ws.id === def.id && normalizeTaskRefNodeId(ws.nodeId) === normalizeTaskRefNodeId(def.nodeId),
    }));
    const text = `${items.map((ws) => `${ws.index}. ${ws.name}（${ws.id}）${ws.isDefault ? " [默认]" : ""}`).join("\n")}\n\n用法：/new 编号 需求`;
    return { text, card: { type: "projects", pendingProjectId: store.state.pendingProjectId, items } };
  }

  function formatModelTarget(target: ModelTarget | null): string {
    if (!target) return "自动路由";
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

  function getModel(nodeId?: string): ModelTarget | null {
    return store.getRunnerOverride(nodeId ?? activeModelNodeId());
  }

  function setModel(target: ModelTarget | null, nodeId?: string) {
    store.setRunnerOverride(target, nodeId ?? activeModelNodeId());
    store.save();
  }

  function buildModelsView(nodeId?: string): { text: string; card: ModelsCardPayload } {
    const targetNode = nodeId ?? activeModelNodeId();
    const models = availableModels(targetNode);
    const current = getModel(targetNode);
    const nodeName = nodeDisplayName(targetNode);
    const items = models.map((item, i) => ({ index: i + 1, ...item }));
    const lines = [
      ...(nodeName ? [`目标节点：${nodeName}`] : []),
      `当前模型：${formatModelTarget(current)}`,
      ...(items.length === 0
        ? ["当前没有可用模型，请在 MGS 设置页检查 CLI 与模型配置。"]
        : items.map((item) => {
            const mark = current && current.harness === item.harness && current.model === item.model ? "★ " : "";
            return `${mark}${item.index}. [${item.harnessLabel}] ${item.model}`;
          })),
      "",
      "用法：/model 编号 或 /model auto 恢复自动路由",
    ];
    return { text: lines.join("\n"), card: { type: "models", nodeId: targetNode, ...(nodeName ? { nodeName } : {}), current, items } };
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
    const status: TaskDerivedStatus = summary?.derivedStatus ?? (state?.status === "closed" ? "closed" : "idle");
    const isRunning = Boolean(summary?.isRunning);
    const isFocus = sameTaskRef(store.state.focus, ref);
    const preview = opts.includePreview ? lastAssistantPreview(state) : undefined;
    const modelLabel = formatModelTarget(getModel(normalizeTaskRefNodeId(ref.nodeId)));
    const openUrl = taskOpenUrl(ws, ref.taskId);
    const text = [
      opts.heading,
      header(ref, state),
      `状态：${statusLabel(status)}`,
      `模型：${modelLabel}`,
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
        isRunning,
        queuedCount: state?.queuedTurns.length ?? 0,
        pendingElicitations: pending,
        isFocus,
        modelLabel,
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

  function flushProgressPatch(key: string): void {
    const entry = activeProgress.get(key);
    if (!entry || !deps.updateMessage || stopped || entry.patching || entry.finalized) return;
    entry.dirty = false;
    entry.patching = true;
    entry.lastPatchedAt = Date.now();
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const ok = await deps.updateMessage!(entry.messageId, buildProgressMessage(entry, "running"));
        if (!ok && activeProgress.get(key) === entry) {
          if (entry.timer) clearTimeout(entry.timer);
          activeProgress.delete(key);
          return;
        }
      } catch {
        // Best-effort live progress update.
      } finally {
        entry.patching = false;
        if (entry.inFlightPatch === run) entry.inFlightPatch = null;
      }
      if (!entry.finalized && entry.dirty && activeProgress.get(key) === entry && !stopped) {
        scheduleProgressPatch(key);
      }
    })();
    entry.inFlightPatch = run;
  }

  function scheduleProgressPatch(key: string) {
    const entry = activeProgress.get(key);
    if (!entry || !deps.updateMessage || stopped || entry.finalized) return;
    entry.dirty = true;
    if (entry.timer || entry.patching) return;
    const wait = Math.max(0, progressThrottleMs - (Date.now() - entry.lastPatchedAt));
    if (wait === 0) {
      flushProgressPatch(key);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      flushProgressPatch(key);
    }, wait);
  }

  function updateProgressStage(ref: TaskRef, stageText: string, opts: { incrementTool?: boolean; modelLabel?: string } = {}) {
    const key = taskKey(ref);
    const entry = activeProgress.get(key);
    if (!entry || stopped || entry.finalized) return;
    let changed = false;
    if (opts.incrementTool) {
      entry.toolCount += 1;
      changed = true;
    }
    if (opts.modelLabel && entry.modelLabel !== opts.modelLabel) {
      entry.modelLabel = opts.modelLabel;
      changed = true;
    }
    if (stageText && entry.stageText !== stageText) {
      entry.stageText = stageText;
      changed = true;
    }
    if (changed) scheduleProgressPatch(key);
  }

  async function finalizeProgressCard(ref: TaskRef, status: "succeeded" | "failed" | "cancelled") {
    const key = taskKey(ref);
    const entry = activeProgress.get(key);
    if (!entry) return;
    entry.finalized = true;
    entry.dirty = false;
    activeProgress.delete(key);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.inFlightPatch) {
      await entry.inFlightPatch.catch(() => {});
    }
    if (!deps.updateMessage || stopped) return;
    const finalStage =
      status === "succeeded" ? "已完成，结果已发送到下方"
        : status === "cancelled" ? "已停止运行"
          : "运行失败，详情见下方";
    await deps.updateMessage(entry.messageId, buildProgressMessage(entry, status, finalStage)).catch(() => {});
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
    opts: { note?: string; resources?: InboundResource[]; expectedFocusEpoch?: number; skillName?: string } = {},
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
      // A newer user action (e.g. a card click) changed focus while this task was being created;
      // keep tracking the task for result delivery without clobbering the newer selection.
      store.track(ref);
      store.save();
    }
    const key = taskKey(ref);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    pendingAcks.set(key, gate);
    try {
      let status: string;
      let dispatchedKind: string | undefined;
      let latestState: TaskState | null = null;
      let chosenModelLabel: string | undefined;
      try {
        const files = opts.resources?.length ? await downloadInboundResources(sourceId, opts.resources) : undefined;
        const prompt = text.trim() || (opts.resources?.every((r) => r.type === "image") ? "请查看图片附件并回复" : "请查看附件并回复");
        const wsNodeId = normalizeTaskRefNodeId(ws.nodeId);
        let runnerOverride = getModel(wsNodeId) ?? undefined;
        if (runnerOverride && (deps.listModels || backend.listModelsForNode)) {
          const models = availableModels(wsNodeId);
          if (models.length > 0 && !models.some((m) => m.harness === runnerOverride!.harness && m.model === runnerOverride!.model)) {
            setModel(null, wsNodeId);
            runnerOverride = undefined;
          }
        }
        if (runnerOverride) {
          chosenModelLabel = formatModelTarget(runnerOverride);
        }
        const result = await backend.dispatchTaskTurn(ws, ref.taskId, {
          text: prompt,
          ...(files?.length ? { files } : {}),
          ...(runnerOverride ? { runnerOverride } : {}),
          ...(opts.skillName ? { skillName: opts.skillName } : {}),
        });
        dispatchedKind = result.kind;
        latestState = await readTask(ref);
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
      const ackText = [header(ref, latestState), opts.note, status].filter(Boolean).join("\n");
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
              phase: "running",
              stageText: status,
              ...(opts.note ? { note: opts.note } : {}),
              ...(chosenModelLabel ? { modelLabel: chosenModelLabel } : {}),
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
          ...(opts.note ? { note: opts.note } : {}),
          ...(chosenModelLabel ? { modelLabel: chosenModelLabel } : {}),
          startedAt: Date.now(),
          stageText: status,
          toolCount: 0,
          lastPatchedAt: Date.now(),
          dirty: false,
          timer: null,
          patching: false,
          inFlightPatch: null,
          finalized: false,
        });
      }
    } finally {
      release();
      if (pendingAcks.get(key) === gate) pendingAcks.delete(key);
    }
  }

  async function createAndDispatch(
    ws: ChannelWorkspace,
    text: string,
    sourceId: string,
    opts: { note?: string; resources?: InboundResource[]; skillName?: string } = {},
  ) {
    if (ws.online === false) {
      await send(offlineMessage(ws), `${sourceId}:offline`);
      return;
    }
    const expectedFocusEpoch = focusEpoch;
    const initialPrompt = text.trim() || (opts.resources?.every((r) => r.type === "image") ? "图片附件" : "文件附件");
    const isGeneral = ws.id === deps.general.id && normalizeTaskRefNodeId(ws.nodeId) === "local";
    const created = await backend.createTask(ws, {
      initialPrompt,
      useWorktree: !isGeneral,
    });
    const ref = makeRef(ws, created.id);
    if (normalizeTaskRefNodeId(ws.nodeId) === "local") {
      deps.onTaskUpdated({ root: ws.root, id: created.id });
    }
    await dispatch(ref, text, sourceId, { ...opts, expectedFocusEpoch });
  }

  async function answer(quoted: MessageRef, text: string, sourceId: string) {
    const ws = workspaceOfRef(quoted);
    if (!ws) return send("找不到引用对应的项目。", `${sourceId}:answer`);
    if (ws.online === false) return send(`${header(quoted)}\n${offlineMessage(ws)}`, `${sourceId}:answer`, quoted, "info");
    const item = (await backend.listPendingElicitations(ws)).find((i) => i.elicitationId === quoted.elicitationId);
    const state = await readTask(quoted);
    if (!item) return send(`${header(quoted, state)}\n该提问已处理或已失效。`, `${sourceId}:answer`, quoted, "info");
    const parsed = parseElicitationAnswer(item.fields, text);
    if (!parsed.ok) {
      return send(`${header(quoted, state)}\n${parsed.error}。请重新「引用提问消息」回复。`, `${sourceId}:answer`, quoted, "info");
    }
    try {
      await backend.resolveElicitation(ws, item.runId, item.elicitationId, parsed.response);
    } catch (error) {
      const reason = error instanceof MangosteenError ? error.message : "提交失败，请在 MGS 处理";
      return send(`${header(quoted, state)}\n${reason}`, `${sourceId}:answer`, quoted, "info");
    }
    focus(quoted);
    const done = parsed.response.action === "accept" ? "已提交回答，任务继续运行" : "已放弃回答";
    return send(`${header(quoted, state)}\n${done}`, `${sourceId}:answer`, quoted, "ack");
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
      case "agent_slash": {
        if (hasUnresolvedQuote) return reply(unresolvedQuoteMsg);
        const targetRef = quoted ?? current ?? undefined;
        if (!targetRef) {
          if (intent.command === "plan") {
            return createAndDispatch(resolveNewTargetWorkspace(), intent.text, id, { resources: msg.resources });
          }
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
          if (intent.command === "plan" && !quoted) {
            focus(null);
            return createAndDispatch(resolveNewTargetWorkspace(), intent.text, id, {
              note: "原任务已关闭，已开启新对话",
              resources: msg.resources,
            });
          }
          return reply(`${header(targetRef, state)}\n该任务已关闭或不存在。`);
        }
        return dispatch(targetRef, intent.text, id, { resources: msg.resources });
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
      case "tasks":
        return reply(await buildTasksView());
      case "model": {
        if (!intent.target) return reply(buildModelsView());
        if (/^(auto|default|默认|自动|reset)$/i.test(intent.target)) {
          setModel(null);
          return reply(buildModelsView());
        }
        const matched = resolveModelQuery(intent.target);
        if (!matched) return reply(`找不到匹配的可用模型「${intent.target}」。发送 /model 查看可用列表。`);
        setModel({
          harness: matched.harness,
          model: matched.model,
          ...(matched.defaultEffort && !matched.effortLocked ? { reasoningEffort: matched.defaultEffort } : {}),
        });
        return reply(buildModelsView());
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
        return createAndDispatch(project ?? resolveDefaultWorkspace(), text, id, { resources: msg.resources });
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
        if (await pendingElicitation(current)) {
          return send(`${header(current, state)}\n任务正在等待你回答问题，请点击提问卡片按钮或「引用提问消息」回复，也可以发送 /stop 停止。`,
            `${msg.messageId}:reply`, current, "info");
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

  async function handleCardAction(value: Record<string, unknown>): Promise<ChannelCardActionResult> {
    if (stopped) return { toast: { type: "warning", content: "机器人已停止" } };
    const action = typeof value.action === "string" ? value.action : "";
    const str = (key: string) => (typeof value[key] === "string" ? value[key] as string : "");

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
      case "open_models":
        return { toast: { type: "info", content: "请选择要使用的模型" }, card: buildModelsView().card };
      case "reset_model": {
        const targetNode = str("nodeId") || activeModelNodeId();
        setModel(null, targetNode);
        return { toast: { type: "success", content: "已恢复自动路由" }, card: buildModelsView(targetNode).card };
      }
      case "select_model": {
        const targetNode = str("nodeId") || activeModelNodeId();
        const harness = str("harness");
        const model = str("model");
        const matched = availableModels(targetNode).find((m) => m.harness === harness && m.model === model);
        if (!matched) {
          return { toast: { type: "error", content: "该模型当前不可用，请刷新列表" }, card: buildModelsView(targetNode).card };
        }
        setModel({
          harness: matched.harness,
          model: matched.model,
          ...(matched.defaultEffort && !matched.effortLocked ? { reasoningEffort: matched.defaultEffort } : {}),
        }, targetNode);
        return { toast: { type: "success", content: `已切换模型：${matched.model}` }, card: buildModelsView(targetNode).card };
      }
      case "select_effort": {
        const targetNode = str("nodeId") || activeModelNodeId();
        const effort = str("effort") as ReasoningEffort;
        const current = getModel(targetNode);
        if (!current) return { toast: { type: "warning", content: "请先选择一个模型" }, card: buildModelsView(targetNode).card };
        const matched = availableModels(targetNode).find((m) => m.harness === current.harness && m.model === current.model);
        if (!matched || matched.effortLocked || !matched.supportedEfforts?.includes(effort)) {
          return { toast: { type: "warning", content: "当前模型不支持该思考深度" }, card: buildModelsView(targetNode).card };
        }
        setModel({ ...current, reasoningEffort: effort }, targetNode);
        return { toast: { type: "success", content: `思考深度已设为：${effort}` }, card: buildModelsView(targetNode).card };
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
      case "refresh_status": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        if (!ref || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        return { toast: { type: "info", content: "状态已刷新" }, card: (await buildStatusView(ref)).card };
      }
      case "refresh_diff": {
        const ref = await resolveTask(str("taskId"), str("projectId") || undefined);
        if (!ref || !(await readTask(ref))) return { toast: { type: "error", content: "找不到该任务" } };
        return { toast: { type: "info", content: "Diff 已刷新" }, card: (await buildDiffView(ref)).card };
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
        } else {
          const fieldKey = str("fieldKey");
          const rawValue = str("value");
          const valueType = str("valueType");
          const label = str("label") || rawValue;
          if (!fieldKey) return { toast: { type: "error", content: "缺少字段标识" } };
          const typedValue = valueType === "boolean" ? rawValue === "true" : rawValue;
          response = { action: "accept", content: { [fieldKey]: typedValue } };
          summary = `已选择：${label}（任务继续运行）`;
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
    await finalizeProgressCard(ref, status);
    const state = await readTask(ref);
    if (!state) return;
    const ws = workspaceOfRef(ref);
    const message = lastMessage(state, (msg) => msg.runId === run.id && msg.role === "assistant");
    const body = status === "cancelled" ? "⏹ 运行已停止"
      : status === "failed" ? `❌ 运行失败${run.errorSummary ? `：${run.errorSummary.slice(0, 300)}` : ""}\n请在 MGS 查看详情`
      : message?.text.trim() || "本轮运行已完成";
    const modelLabel = run.model ? `${run.harness ? `${run.harness} / ` : ""}${run.model}` : undefined;
    const images = status === "succeeded" ? await uploadResultImages(ws, taskId, message) : [];
    const openUrl = taskOpenUrl(ws, taskId);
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
    const state = await readTask(ref);
    const title = (event.title || "需要你处理").replace(/^Mangosteen\s*·\s*/, "");
    const trimmedBody = typeof event.body === "string" && event.body.trim() ? event.body.trim() : undefined;
    const bodyText = trimmedBody ? `\n${truncateBody(trimmedBody, 1500)}` : "";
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
      const runObj = event.run as { harness?: string; model?: string } | undefined;
      const modelLabel = runObj?.model ? `${runObj.harness ? `${runObj.harness} / ` : ""}${runObj.model}` : undefined;
      updateProgressStage(ref, "正在分析上下文与思考…", { ...(modelLabel ? { modelLabel } : {}) });
    } else if (event.type === "run.trace" && typeof event.taskId === "string") {
      const ref = makeEventRef(event.root, event.taskId);
      const trace = event.event as RunTraceEvent | undefined;
      if (trace?.type === "tool.start") {
        const label = trace.summary?.trim() || trace.toolName;
        updateProgressStage(ref, `正在执行：${label.slice(0, 60)}`, { incrementTool: true });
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
      activeProgress.clear();
      unsubscribe();
    },
  };
}
