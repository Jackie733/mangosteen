import { createHash } from "node:crypto";
import { createTask, listTasks, readTaskStateOrNull } from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import type { AgentRunRecord, PendingElicitationItem, TaskMessage, TaskState } from "../../core/types.ts";
import type { HubExecutor } from "../executor.ts";
import { taskKey, type ChannelStore, type MessageRef, type OutboundKind, type TaskRef } from "./channel_store.ts";
import { formatElicitation, parseElicitationAnswer, statusLabel, taskHeader, truncateBody } from "./format.ts";
import { CHANNEL_HELP, dropFirstToken, parseChannelText, type ChannelIntent } from "./router.ts";

export interface ChannelWorkspace {
  id: string;
  name: string;
  root: string;
}

/** Already-authorized inbound text from the channel owner. */
export interface InboundMessage {
  messageId: string;
  text: string;
  /** Id of the quoted message, if the owner replied to one. */
  parentId?: string;
  rootId?: string;
}

export interface ChannelAttentionEvent {
  root: string;
  taskId: string;
  kind: string;
  title: string;
  body?: string;
  at?: number;
}

export interface ChannelControllerDeps {
  general: ChannelWorkspace;
  projects(): ChannelWorkspace[];
  executor: Pick<
    HubExecutor,
    "subscribe" | "dispatchTaskTurn" | "getRuntimeSignalsForRoot" | "cancelTaskRun" | "listPendingElicitations" | "resolveElicitation"
  >;
  store: ChannelStore;
  /** Sends text to the owner; resolves with the platform message id. `uuid` makes sends idempotent. */
  send(text: string, uuid: string): Promise<string | undefined>;
  onTaskUpdated(task: { root: string; id: string }): void;
  /** Called after the focus task changes, so settings views can refresh. */
  onFocusChange?(): void;
}

const LIST_LIMIT = 10;

function lastMessage(state: TaskState | null, match: (msg: TaskMessage) => boolean): TaskMessage | undefined {
  const messages = state?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) if (match(messages[i]!)) return messages[i];
}
const PREVIEW_CHARS = 500;

/**
 * Channel-agnostic remote console. Maintains a persistent "focus task": plain
 * text continues the focus, quoting a bot message targets (and focuses) that
 * message's task, and only `/new` or a missing focus creates a new task.
 * All task state changes go through core/engine and HubExecutor.
 */
export function createChannelController(deps: ChannelControllerDeps) {
  const { store, executor } = deps;
  let stopped = false;
  let inbound: Promise<void> = Promise.resolve();
  /** Acks in flight per task, so a fast run result never overtakes its acknowledgement. */
  const pendingAcks = new Map<string, Promise<unknown>>();

  const workspaces = () => [deps.general, ...deps.projects()];
  const workspaceOf = (root: string) => workspaces().find((ws) => ws.root === root);

  function readTask(ref: TaskRef): TaskState | null {
    if (!workspaceOf(ref.root)) return null;
    try {
      return readTaskStateOrNull(ref.root, ref.taskId);
    } catch {
      return null;
    }
  }

  function header(ref: TaskRef, state?: TaskState | null): string {
    const title = (state ?? readTask(ref))?.title ?? ref.taskId;
    const index = store.state.taskList.findIndex((item) => taskKey(item) === taskKey(ref));
    return taskHeader({ workspaceName: workspaceOf(ref.root)?.name ?? "?", title, index: index >= 0 ? index + 1 : undefined });
  }

  function summaryOf(ref: TaskRef) {
    return listTasks(ref.root, {
      scope: "all",
      query: ref.taskId,
      runtimeByTaskId: executor.getRuntimeSignalsForRoot(ref.root),
    }).find((task) => task.id === ref.taskId);
  }

  async function send(text: string, seed: string, ref?: TaskRef, kind: OutboundKind = "info", extra: Partial<MessageRef> = {}) {
    if (stopped) return;
    const uuid = createHash("sha256").update(seed).digest("hex").slice(0, 36);
    const id = await deps.send(text, uuid);
    if (!id || !ref || stopped) return;
    store.recordMessage(id, { root: ref.root, taskId: ref.taskId, kind, ...extra });
    store.save();
  }

  function focus(ref: TaskRef | null) {
    const before = store.state.focus;
    store.setFocus(ref);
    store.save();
    const changed = before?.root !== ref?.root || before?.taskId !== ref?.taskId;
    if (changed) deps.onFocusChange?.();
  }

  function resolveTask(target: string): TaskRef | undefined {
    if (/^\d+$/.test(target)) return store.state.taskList[Number(target) - 1];
    if (!/^task-[a-z0-9]{6,24}$/.test(target)) return;
    for (const { root } of workspaces()) {
      if (listTasks(root, { scope: "all", query: target }).some((task) => task.id === target)) return { root, taskId: target };
    }
  }

  function resolveProject(token: string): ChannelWorkspace | undefined {
    const all = workspaces();
    if (/^\d+$/.test(token)) {
      const id = store.state.projectList[Number(token) - 1];
      return id ? all.find((ws) => ws.id === id) : undefined;
    }
    const lower = token.toLowerCase();
    return all.find((ws) => ws.id.toLowerCase() === lower || ws.name.toLowerCase() === lower);
  }

  function pendingElicitation(ref: TaskRef): PendingElicitationItem | undefined {
    return executor.listPendingElicitations(ref.root).find((item) => item.taskId === ref.taskId);
  }

  async function dispatch(ref: TaskRef, text: string, sourceId: string, note?: string) {
    focus(ref);
    const key = taskKey(ref);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    pendingAcks.set(key, gate);
    try {
      let status: string;
      try {
        const result = await executor.dispatchTaskTurn(ref.root, ref.taskId, { text, dispatch: "send" });
        const queued = readTask(ref)?.queuedTurns.length ?? 0;
        status = result.kind === "queued" ? `已排队（第 ${Math.max(queued, 1)} 条），当前运行结束后处理`
          : result.kind === "steered" ? "已插入当前运行"
          : result.kind === "checks" ? (result.checksAllPassed ? "检查全部通过" : "检查未全部通过")
          : result.kind === "compacted" ? "上下文已压缩"
          : "已发送，正在处理…";
      } catch (error) {
        status = `启动失败${error instanceof MangosteenError ? `：${error.message}` : "，请在 MGS 查看详情"}`;
      }
      await send([header(ref), note, status].filter(Boolean).join("\n"), `${sourceId}:ack`, ref, "ack")
        .catch(() => console.warn("[mangosteen] 渠道确认消息发送失败"));
    } finally {
      release();
      if (pendingAcks.get(key) === gate) pendingAcks.delete(key);
    }
  }

  async function createAndDispatch(ws: ChannelWorkspace, text: string, sourceId: string, note?: string) {
    const created = await createTask(ws.root, {
      initialPrompt: text,
      ...(ws.root === deps.general.root ? {} : { worktree: { enabled: true } }),
    });
    const ref = { root: ws.root, taskId: created.id };
    deps.onTaskUpdated({ root: ws.root, id: created.id });
    await dispatch(ref, text, sourceId, note);
  }

  async function answer(quoted: MessageRef, text: string, sourceId: string) {
    const item = executor.listPendingElicitations(quoted.root).find((i) => i.elicitationId === quoted.elicitationId);
    if (!item) return send(`${header(quoted)}\n该提问已处理或已失效。`, `${sourceId}:answer`, quoted, "info");
    const parsed = parseElicitationAnswer(item.fields, text);
    if (!parsed.ok) {
      return send(`${header(quoted)}\n${parsed.error}。请重新「引用提问消息」回复。`, `${sourceId}:answer`, quoted, "info");
    }
    try {
      executor.resolveElicitation(item.runId, item.elicitationId, parsed.response);
    } catch (error) {
      const reason = error instanceof MangosteenError ? error.message : "提交失败，请在 MGS 处理";
      return send(`${header(quoted)}\n${reason}`, `${sourceId}:answer`, quoted, "info");
    }
    focus(quoted);
    const done = parsed.response.action === "accept" ? "已提交回答，任务继续运行" : "已放弃回答";
    return send(`${header(quoted)}\n${done}`, `${sourceId}:answer`, quoted, "ack");
  }

  function lastAssistantPreview(state: TaskState | null): string | undefined {
    const message = lastMessage(state, (msg) => msg.role === "assistant" && Boolean(msg.text.trim()));
    if (!message) return;
    const text = message.text.trim();
    return `最近回复：${text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text}`;
  }

  function statusText(ref: TaskRef): string {
    const state = readTask(ref);
    const summary = summaryOf(ref);
    const pending = executor.listPendingElicitations(ref.root).filter((item) => item.taskId === ref.taskId).length;
    return [
      header(ref, state),
      `状态：${summary ? statusLabel(summary.derivedStatus) : state?.status === "closed" ? "已关闭" : "未知"}`,
      state?.queuedTurns.length ? `排队：${state.queuedTurns.length} 条` : undefined,
      pending ? `等待你回答：${pending} 个问题` : undefined,
    ].filter(Boolean).join("\n");
  }

  async function command(intent: Exclude<ChannelIntent, { type: "text" }>, msg: InboundMessage, quoted?: MessageRef) {
    const id = msg.messageId;
    const reply = (text: string, ref?: TaskRef) => send(text, `${id}:reply`, ref, "info");
    const current = store.state.focus;
    switch (intent.type) {
      case "ping":
        return reply("pong · MGS 已连接");
      case "help":
        return reply(`${CHANNEL_HELP}\n\n${current ? `当前任务：${header(current)}` : "当前没有任务"}`);
      case "unknown_command":
        return reply(`未知命令 /${intent.command}\n\n${CHANNEL_HELP}`);
      case "projects": {
        const all = workspaces();
        store.state.projectList = all.map((ws) => ws.id);
        store.save();
        return reply(all.map((ws, i) => `${i + 1}. ${ws.name}（${ws.id}）`).join("\n") + "\n\n用法：/new 编号 需求");
      }
      case "tasks": {
        const tasks = workspaces().flatMap((ws) =>
          listTasks(ws.root, { runtimeByTaskId: executor.getRuntimeSignalsForRoot(ws.root) }).map((task) => ({ task, ws })))
          .sort((a, b) => b.task.updatedAt - a.task.updatedAt)
          .slice(0, LIST_LIMIT);
        store.state.taskList = tasks.map(({ task, ws }) => ({ root: ws.root, taskId: task.id }));
        store.save();
        if (!tasks.length) return reply("没有开放任务。直接发消息即可新建通用对话。");
        const lines = tasks.map(({ task, ws }, i) => {
          const mark = current && current.root === ws.root && current.taskId === task.id ? "★ " : "";
          return `${mark}${i + 1}. [${ws.name}] ${task.title} · ${statusLabel(task.derivedStatus)}`;
        });
        return reply(`${lines.join("\n")}\n\n用法：/use 编号 切换当前任务`);
      }
      case "where":
        return current && readTask(current)
          ? reply(`当前任务\n${statusText(current)}`, current)
          : reply("当前没有任务。直接发消息会新建通用对话。");
      case "end":
        focus(null);
        return reply("已结束当前任务（任务未关闭，可用 /tasks 找回）。下一条消息将开启新对话。");
      case "use": {
        const ref = resolveTask(intent.target);
        const state = ref ? readTask(ref) : null;
        if (!ref || !state) return reply("找不到该任务。发送 /tasks 查看编号。");
        if (state.status === "closed") return reply(`${header(ref, state)}\n该任务已关闭，无法继续。`);
        focus(ref);
        return reply([`已切换当前任务`, statusText(ref), lastAssistantPreview(state)].filter(Boolean).join("\n"), ref);
      }
      case "status":
      case "stop": {
        const ref = intent.target ? resolveTask(intent.target) : quoted ?? current ?? undefined;
        if (!ref || !readTask(ref)) return reply(intent.target ? "找不到该任务。发送 /tasks 查看编号。" : "当前没有任务。");
        if (intent.type === "status") return reply(statusText(ref), ref);
        const cancelled = await executor.cancelTaskRun(ref.root, ref.taskId);
        if (cancelled) deps.onTaskUpdated({ root: ref.root, id: ref.taskId });
        return reply(`${header(ref)}\n${cancelled ? "已请求停止" : "没有正在运行的任务"}`, ref);
      }
      case "new": {
        if (!intent.target) {
          focus(null);
          return reply("好的，下一条消息将开启新对话。");
        }
        const project = resolveProject(intent.target);
        const text = project ? dropFirstToken(intent.text) : intent.text;
        if (!text) return reply("用法：/new [项目] 需求。发送 /projects 查看项目编号。");
        return createAndDispatch(project ?? deps.general, text, id);
      }
    }
  }

  async function handle(msg: InboundMessage) {
    if (!store.markSeen(msg.messageId)) return;
    store.save();
    const quotedId = msg.parentId || msg.rootId;
    const quoted = (msg.parentId && store.lookupMessage(msg.parentId)) || (msg.rootId && store.lookupMessage(msg.rootId)) || undefined;
    const validQuoted = quoted && workspaceOf(quoted.root) ? quoted : undefined;
    const intent = parseChannelText(msg.text);
    if (intent.type !== "text") return command(intent, msg, validQuoted);

    if (quotedId) {
      if (!validQuoted) {
        return send("找不到引用对应的任务。直接发消息会继续当前任务，或发送 /tasks 选择任务。", `${msg.messageId}:reply`);
      }
      if (validQuoted.kind === "elicitation") return answer(validQuoted, intent.text, msg.messageId);
      const state = readTask(validQuoted);
      if (!state || state.status === "closed") {
        return send(`${header(validQuoted, state)}\n该任务已关闭或不存在。`, `${msg.messageId}:reply`);
      }
      return dispatch(validQuoted, intent.text, msg.messageId);
    }

    const current = store.state.focus;
    if (current) {
      const state = readTask(current);
      if (state && state.status !== "closed") {
        if (pendingElicitation(current)) {
          return send(`${header(current, state)}\n任务正在等待你回答问题，请「引用提问消息」回复，或发送 /stop 停止。`,
            `${msg.messageId}:reply`, current, "info");
        }
        return dispatch(current, intent.text, msg.messageId);
      }
      focus(null);
      return createAndDispatch(deps.general, intent.text, msg.messageId, "原任务已关闭，已开启新对话");
    }
    return createAndDispatch(deps.general, intent.text, msg.messageId);
  }

  async function pushResult(root: string, taskId: string, run: AgentRunRecord) {
    const ref = { root, taskId };
    await pendingAcks.get(taskKey(ref));
    const state = readTask(ref);
    if (!state) return;
    const message = lastMessage(state, (msg) => msg.runId === run.id && msg.role === "assistant");
    const body = run.status === "cancelled" ? "⏹ 运行已停止"
      : run.status === "failed" ? `❌ 运行失败${run.errorSummary ? `：${run.errorSummary.slice(0, 300)}` : ""}\n请在 MGS 查看详情`
      : message?.text.trim() || "本轮运行已完成";
    await send(`${header(ref, state)}\n${truncateBody(body)}`, `${run.id}:result`, ref, "result", { runId: run.id });
  }

  async function pushElicitation(item: PendingElicitationItem) {
    const ref = { root: item.root, taskId: item.taskId };
    await pendingAcks.get(taskKey(ref));
    await send(`${header(ref)}\n${formatElicitation(item)}`, `${item.elicitationId}:ask`, ref, "elicitation", {
      runId: item.runId,
      elicitationId: item.elicitationId,
    });
  }

  async function pushAttention(event: ChannelAttentionEvent) {
    const ref = { root: event.root, taskId: event.taskId };
    if (!workspaceOf(ref.root)) return;
    const title = (event.title || "需要你处理").replace(/^Mangosteen\s*·\s*/, "");
    const body = typeof event.body === "string" && event.body.trim() ? `\n${truncateBody(event.body.trim(), 1500)}` : "";
    await send(`${header(ref)}\n🔔 ${title}${body}\n\n引用本消息回复可继续该任务。`,
      `${ref.taskId}:${event.kind}:${event.at ?? ""}`, ref, "attention");
  }

  const unsubscribe = executor.subscribe((event) => {
    if (stopped || typeof event.root !== "string") return;
    const warn = () => console.warn("[mangosteen] 渠道推送发送失败");
    if (event.type === "run.ended" && typeof event.taskId === "string" && !event.ephemeral) {
      const run = event.run as AgentRunRecord | undefined;
      if (!run?.id || (run.action && run.action !== "turn" && run.action !== "plan")) return;
      if (!store.isTracked({ root: event.root, taskId: event.taskId })) return;
      void pushResult(event.root, event.taskId, run).catch(warn);
    } else if (event.type === "elicitation.pending") {
      const item = event.item as PendingElicitationItem | undefined;
      if (item && workspaceOf(item.root)) void pushElicitation(item).catch(warn);
    } else if (event.type === "task.attention" && typeof event.taskId === "string" && event.kind !== "elicitation") {
      void pushAttention({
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
    accept(msg: InboundMessage) {
      if (stopped || !msg.text.trim()) return;
      // Serialize inbound handling so rapid messages share one focus instead of racing to create tasks.
      inbound = inbound
        .then(() => handle({ ...msg, text: msg.text.trim() }))
        .catch((error: unknown) =>
          send(error instanceof MangosteenError ? error.message : "请求处理失败，请在 MGS 查看详情", `${msg.messageId}:error`)
            .catch(() => console.warn("[mangosteen] 渠道请求回复失败")));
      return inbound;
    },
    stop() {
      stopped = true;
      unsubscribe();
    },
  };
}
