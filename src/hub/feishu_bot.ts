import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { EventDispatcher } from "@larksuiteoapi/node-sdk";
import { createTask, listTasks, readTaskState } from "../core/engine.ts";
import { MangosteenError } from "../core/errors.ts";
import type { AgentRunRecord } from "../core/types.ts";
import type { HubExecutor } from "./executor.ts";

type ReceiveMessage = Parameters<NonNullable<Parameters<EventDispatcher["register"]>[0]["im.message.receive_v1"]>>[0];
type Workspace = { id: string; name: string; root: string };
type Task = { root: string; id: string };
type Reply = (text: string, task?: Task, kind?: "result") => Promise<void>;

const HELP = [
  "发送普通文本开启一个通用对话。引用我的任务回复可继续对话。",
  "/projects · 查看项目 ID",
  "/tasks [项目ID] · 查看最近的开放任务",
  "/new 项目ID 需求 · 创建工作树任务",
  "/status 任务ID · 查看状态",
  "/reply 任务ID 消息 · 继续对话",
  "/stop 任务ID · 停止当前运行",
].join("\n");

export function createFeishuMessageHandler(deps: {
  openId: string;
  general: Workspace;
  projects(): Workspace[];
  executor: Pick<HubExecutor, "subscribe" | "dispatchTaskTurn" | "getRuntimeSignalsForRoot" | "cancelTaskRun">;
  send(chatId: string, text: string, uuid: string): Promise<string | undefined>;
  onTaskUpdated(task: Task): void;
}) {
  const seen = new Map<string, number>();
  const quotes = new Map<string, { chatId: string; task: Task }>();
  const subscriptions = new Set<() => void>();
  let stopped = false;

  async function dispatch(task: Task, text: string, reply: Reply) {
    // Start listening before dispatch, since a short run can finish before dispatch returns.
    let runId: string | undefined;
    let queuedId: string | undefined;
    let acknowledged = false;
    const early: Record<string, unknown>[] = [];
    const onEvent = (event: Record<string, unknown>) => {
      if (event.root !== task.root || event.taskId !== task.id) return;
      if (event.type !== "run.started" && event.type !== "run.ended") return;
      if (!acknowledged) {
        early.push(event);
        return;
      }
      const run = event.run as AgentRunRecord | undefined;
      if (!run) return;
      if (event.type === "run.started" && queuedId && event.queuedTurnId === queuedId) {
        runId = run.id;
      }
      if (event.type === "run.started" && runId && run.parentRunId === runId) {
        runId = run.id;
      }
      if (event.type !== "run.ended" || !runId || run.id !== runId || event.ephemeral) return;
      release();
      void (async () => {
        const message = readTaskState(task.root, task.id).messages.find((msg) => msg.runId === run.id);
        const result = run.status === "cancelled" ? "运行已停止"
          : run.status === "failed" ? "运行失败，请在 MGS 查看详情"
          : message?.text.trim() || "本轮运行已完成";
        const preview = result.length > 6000 ? result.slice(0, 6000) + "\n… 完整内容请在 MGS 查看。" : result;
        await reply(`${task.id}\n${preview}`, task, "result");
      })().catch(() => console.warn("[mangosteen] 飞书运行结果发送失败"));
    };
    const unsubscribe = deps.executor.subscribe(onEvent);
    // Queued turns can be removed in MGS, so a subscription must have a finite lifetime.
    const expiry = setTimeout(() => release(), 24 * 60 * 60 * 1000);
    expiry.unref();
    const release = () => {
      clearTimeout(expiry);
      unsubscribe();
      subscriptions.delete(release);
    };
    subscriptions.add(release);

    try {
      const result = await deps.executor.dispatchTaskTurn(task.root, task.id, { text, dispatch: "send" });
      runId = result.runId;
      queuedId = result.queuedId;
      const status = result.kind === "queued" ? "已排队"
        : result.kind === "checks" ? (result.checksAllPassed ? "检查全部通过" : "检查未全部通过")
        : result.kind === "compacted" ? "上下文已压缩"
        : "已启动";
      // Keep completion delivery active even if the acknowledgement fails.
      await reply(`${status} · ${task.id}`, task).catch(() => console.warn("[mangosteen] 飞书确认消息发送失败"));
      acknowledged = true;
      for (const event of early) onEvent(event);
      early.length = 0;
      if (!runId && !queuedId) release();
    } catch (error) {
      release();
      await reply(`任务 ${task.id} 启动失败${error instanceof MangosteenError ? `：${error.message}` : "，请在 MGS 查看详情"}`, task);
    }
  }

  async function handle(event: ReceiveMessage, text: string, reply: Reply) {
    const workspaces = [deps.general, ...deps.projects()];
    const [command, args = ""] = /^\s*(\/\S+)\s*([\s\S]*)$/.exec(text)?.slice(1) ?? [];
    const [id, rest = ""] = /^(\S+)\s*([\s\S]*)$/.exec(args)?.slice(1) ?? [];
    const findTask = (taskId: string | undefined): Task | undefined => {
      if (!taskId || !/^task-[a-z0-9]{6,24}$/.test(taskId)) return;
      for (const { root } of workspaces) {
        if (listTasks(root, { scope: "all", query: taskId }).some((task) => task.id === taskId)) {
          return { root, id: taskId };
        }
      }
    };
    switch (command) {
      case "/ping": return reply("pong · MGS 已连接");
      case "/help": return reply(HELP);
      case "/projects":
        return reply(workspaces.map(({ id, name }) => `${id} · ${name}`).join("\n"));
      case "/tasks": {
        const scope = id ? workspaces.filter((workspace) => workspace.id === id) : workspaces;
        if (!scope.length) return reply("找不到该项目。发送 /projects 查看项目 ID。");
        const tasks = scope.flatMap(({ root, name }) => listTasks(root, {
          runtimeByTaskId: deps.executor.getRuntimeSignalsForRoot(root),
        }).map((task) => ({ ...task, name })));
        return reply(tasks.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10)
          .map((task) => `${task.id} · ${task.name} · ${task.title} · ${task.derivedStatus}`).join("\n") || "没有开放任务");
      }
      case "/status":
      case "/stop":
      case "/reply": {
        const task = findTask(id);
        if (!task) return reply("找不到任务。发送 /tasks 查看任务 ID。");
        if (command === "/stop") {
          const stopped = await deps.executor.cancelTaskRun(task.root, task.id);
          if (stopped) deps.onTaskUpdated(task);
          return reply(stopped ? `已请求停止 · ${task.id}` : `没有正在运行的任务 · ${task.id}`, task);
        }
        if (command === "/reply") return rest ? dispatch(task, rest, reply) : reply("用法：/reply 任务ID 消息");
        const state = readTaskState(task.root, task.id);
        const signals = deps.executor.getRuntimeSignalsForRoot(task.root).get(task.id);
        const status = signals?.isRunning ? "运行中" : state.status === "closed" ? "已关闭" : "空闲";
        return reply(`${task.id} · ${state.title}\n${status} · 排队 ${state.queuedTurns.length} 条`, task);
      }
      case "/new": {
        const project = workspaces.slice(1).find((workspace) => workspace.id === id);
        if (!project || !rest) return reply("用法：/new 项目ID 需求。发送 /projects 查看项目 ID。");
        const created = await createTask(project.root, { initialPrompt: rest, worktree: { enabled: true } });
        const task = { root: project.root, id: created.id };
        deps.onTaskUpdated(task);
        return dispatch(task, rest, reply);
      }
      default:
        if (command) return reply(HELP);
    }

    const { parent_id, root_id, chat_id } = event.message;
    if (parent_id || root_id) {
      const quoted = (parent_id && quotes.get(parent_id)) || (root_id && quotes.get(root_id));
      if (quoted && quoted.chatId === chat_id && workspaces.some(({ root }) => root === quoted.task.root)) {
        return dispatch(quoted.task, text, reply);
      }
      return reply("找不到引用对应的任务。可发送 /reply 任务ID 消息 继续。");
    }
    const { root } = deps.general;
    const created = await createTask(root, { initialPrompt: text });
    const task = { root, id: created.id };
    deps.onTaskUpdated(task);
    return dispatch(task, text, reply);
  }

  return {
    accept(event: ReceiveMessage) {
      const { sender, message } = event;
      if (stopped || sender?.sender_type !== "user" || sender.sender_id?.open_id !== deps.openId ||
          message?.chat_type !== "p2p" || message.message_type !== "text" ||
          !message.message_id || !message.chat_id) return;
      let text: string;
      try {
        const content = JSON.parse(message.content)?.text;
        if (typeof content !== "string" || !content.trim()) return;
        text = content.trim();
      } catch {
        return;
      }
      const { message_id, chat_id } = message;
      const now = Date.now();
      for (const [id, at] of seen) {
        if (now - at < 24 * 60 * 60 * 1000 && seen.size < 5000) break;
        seen.delete(id);
      }
      if (seen.has(message_id)) return;
      seen.set(message_id, now);
      const reply: Reply = async (response, task, kind) => {
        if (stopped) return;
        const uuid = createHash("sha256").update(`${message_id}:${kind ?? "ack"}`).digest("hex").slice(0, 36);
        const id = await deps.send(chat_id, response, uuid);
        if (!task || !id || stopped) return;
        quotes.set(id, { chatId: chat_id, task });
        if (quotes.size > 5000) quotes.delete(quotes.keys().next().value!);
      };
      // Acknowledge the Feishu event without waiting on MGS or an outbound request.
      void handle(event, text, reply).catch((error: unknown) =>
        reply(error instanceof MangosteenError ? error.message : "请求处理失败，请在 MGS 查看详情")
          .catch(() => console.warn("[mangosteen] 飞书请求回复失败")));
    },
    stop() {
      stopped = true;
      for (const release of subscriptions) release();
      seen.clear();
      quotes.clear();
    },
  };
}

export function readFeishuConfig() {
  const appId = process.env.MANGOSTEEN_FEISHU_APP_ID?.trim();
  const secretFile = process.env.MANGOSTEEN_FEISHU_APP_SECRET_FILE?.trim();
  const openId = process.env.MANGOSTEEN_FEISHU_OPEN_ID?.trim();
  if (!appId && !secretFile && !openId) return;
  if (!appId || !secretFile || !openId?.startsWith("ou_")) {
    console.warn("[mangosteen] 飞书机器人需要 APP_ID、APP_SECRET_FILE 和有效的 OPEN_ID");
    return;
  }
  // Pass a file path in the environment so agent and check subprocesses never inherit the secret value.
  try {
    const appSecret = readFileSync(secretFile, "utf8").trim();
    if (appSecret) return { appId, appSecret, openId };
  } catch {
    // Keep filesystem paths and error details out of logs.
  }
  console.warn("[mangosteen] 飞书 App Secret 文件为空或无法读取");
}

export async function startFeishuBot(
  { appId, appSecret, openId }: NonNullable<ReturnType<typeof readFeishuConfig>>,
  deps: Omit<Parameters<typeof createFeishuMessageHandler>[0], "openId" | "send">,
) {
  const { Client, EventDispatcher, WSClient } = await import("@larksuiteoapi/node-sdk");
  // SDK logs can include signed WebSocket URLs and HTTP request credentials.
  const ignoreSdkLog = () => {};
  const logger = { error: ignoreSdkLog, warn: ignoreSdkLog, info: ignoreSdkLog, debug: ignoreSdkLog, trace: ignoreSdkLog };
  const options = { appId, appSecret, logger };
  const client = new Client(options);
  const handler = createFeishuMessageHandler({
    ...deps,
    openId,
    async send(chatId, text, uuid) {
      const result = await client.im.v1.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }), uuid },
      });
      if (result.code !== 0) {
        console.warn(`[mangosteen] 飞书发送消息失败，错误码 ${result.code}`);
        throw new Error("Feishu message rejected");
      }
      return result.data?.message_id;
    },
  });
  const ws = new WSClient({
    ...options,
    handshakeTimeoutMs: 10_000,
    onReady: () => console.info("[mangosteen] 飞书机器人已连接"),
    onError: () => console.warn("[mangosteen] 飞书长连接失败，请检查应用凭证和网络"),
  });
  const dispatcher = new EventDispatcher({ logger })
    .register({ "im.message.receive_v1": (event) => handler.accept(event) });
  void ws.start({ eventDispatcher: dispatcher }).catch(() => console.warn("[mangosteen] 飞书机器人启动失败"));
  return () => {
    handler.stop();
    ws.close({ force: true });
  };
}
