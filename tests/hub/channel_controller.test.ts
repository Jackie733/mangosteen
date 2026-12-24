import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendTaskMessage,
  ensureGeneralWorkspaceInitializedSync,
  initProject,
  listTasks,
  readTaskPlanMarkdown,
  readTaskState,
  recordTaskChecks,
  recordTaskDelivery,
  recordTaskReview,
  saveTaskPlan,
  updateReviewFindingDisposition,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { MangosteenError } from "../../src/core/errors.ts";
import type { AttachmentMeta, ElicitationResponsePayload, ModelTarget, PendingElicitationItem } from "../../src/core/types.ts";
import type { ChannelCardPayload, ChannelOutboundMessage } from "../../src/hub/channels/cards.ts";
import { createChannelStore } from "../../src/hub/channels/channel_store.ts";
import { createChannelController, type ChannelModelOption, type InboundResource } from "../../src/hub/channels/controller.ts";
import {
  createFeishuSdkLogger,
  enableCardFrameDispatch,
  extractCardActionContext,
  extractCardActionValue,
  FEISHU_WS_PING_TIMEOUT_SEC,
  FeishuSendError,
  formatFeishuApiError,
  toInboundMessage,
  toMenuInboundMessage,
  type FeishuBotMenuEvent,
  type FeishuCardActionEvent,
  type FeishuReceiveEvent,
  type FeishuWsDataFrame,
} from "../../src/hub/channels/feishu.ts";
import { renderFeishuCard } from "../../src/hub/channels/feishu_cards.ts";
import {
  detectNaturalDeliveryIntent,
  formatToolProgressLabel,
  parseElicitationAnswer,
  parseElicitationFormValues,
  sanitizeMarkdownForFeishu,
} from "../../src/hub/channels/format.ts";
import { parseChannelText } from "../../src/hub/channels/router.ts";
import { summarizeToolInput } from "../../src/hub/stream_adapters/shared.ts";

// Minimal valid 1x1 PNG header + chunks for raster image verification.
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

const originalHubDir = process.env.MANGOSTEEN_HUB_DIR;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  if (originalHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = originalHubDir;
});

function fixture(options: {
  directory?: string;
  defaultToProject?: boolean;
  downloadMap?: Record<string, Buffer>;
  models?: ChannelModelOption[];
  createTask?: typeof import("../../src/core/engine.ts").createTask;
} = {}) {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), "mgs-channel-"));
  process.env.MANGOSTEEN_HUB_DIR = directory;
  const { root } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = join(directory, "project");
  mkdirSync(projectRoot, { recursive: true });
  const statePath = join(directory, "channels", "feishu.json");
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const replies: Array<{ id: string; text: string; card?: ChannelCardPayload }> = [];
  const dispatches: Array<{ taskId: string; text: string; attachments?: AttachmentMeta[]; runnerOverride?: ModelTarget }> = [];
  const cancellations: string[] = [];
  const pending: PendingElicitationItem[] = [];
  const resolved: Array<{ elicitationId: string; response: ElicitationResponsePayload }> = [];
  const emit = (event: Record<string, unknown>) => listeners.forEach((listener) => listener(event));
  let queueNext = false;
  let focusChanges = 0;
  const general = { id: "__general__", name: "通用", root };
  const project = { id: "project-1", name: "项目一", root: projectRoot };
  const store = createChannelStore(statePath);
  const controller = createChannelController({
    general,
    projects: () => [project],
    defaultWorkspace: () => (options.defaultToProject ? project : general),
    ...(options.models ? { listModels: () => options.models! } : {}),
    store,
    executor: {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async dispatchTaskTurn(base, taskId, { text, attachments, runnerOverride }) {
        dispatches.push({
          taskId,
          text,
          ...(attachments ? { attachments } : {}),
          ...(runnerOverride ? { runnerOverride } : {}),
        });
        if (queueNext) {
          queueNext = false;
          return { kind: "queued", queuedId: "queued-1" };
        }
        const runId = `run-${dispatches.length}`;
        await appendTaskMessage(base, taskId, { role: "assistant", text: `回复：${text}`, runId });
        emit({ type: "run.ended", root: base, taskId, run: { id: runId, status: "succeeded", action: "turn" } });
        return { kind: "dispatched", runId };
      },
      getRuntimeSignalsForRoot: () => new Map(),
      async cancelTaskRun(_base, taskId) {
        cancellations.push(taskId);
        return true;
      },
      listPendingElicitations: (base) => pending.filter((item) => !base || item.root === base),
      resolveElicitation(runId, elicitationId, response) {
        const index = pending.findIndex((item) => item.elicitationId === elicitationId && item.runId === runId);
        if (index < 0) throw new Error("gone");
        pending.splice(index, 1);
        resolved.push({ elicitationId, response });
        return {} as never;
      },
    },
    async send(message) {
      const id = `bot-${replies.length + 1}`;
      replies.push({ id, text: message.text, ...(message.card ? { card: message.card } : {}) });
      return id;
    },
    async downloadResource(_messageId, resource) {
      const bytes = options.downloadMap?.[resource.key];
      if (!bytes) throw new Error(`missing resource ${resource.key}`);
      return bytes;
    },
    ...(options.createTask ? { createTask: options.createTask } : {}),
    onTaskUpdated() {},
    onFocusChange: () => focusChanges++,
  });
  cleanups.push(() => controller.stop());
  if (!options.directory) cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

  let seq = 0;
  async function send(text: string, extra: { parentId?: string; messageId?: string; resources?: InboundResource[] } = {}) {
    await controller.accept({
      messageId: extra.messageId ?? `in-${++seq}`,
      text,
      ...(extra.resources ? { resources: extra.resources } : {}),
      ...(extra.parentId ? { parentId: extra.parentId } : {}),
    });
  }
  async function settle(count: number) {
    const deadline = Date.now() + 2000;
    while (replies.length < count && Date.now() < deadline) await Bun.sleep(5);
    await Bun.sleep(10);
    expect(replies).toHaveLength(count);
  }
  return {
    directory, root, projectRoot, statePath, store, replies, dispatches, cancellations, pending, resolved, emit, listeners, send, settle,
    queueNextDispatch: () => (queueNext = true),
    focusChanges: () => focusChanges,
    controller,
    stop: () => controller.stop(),
  };
}

test("parses commands, aliases and plain text", () => {
  expect(parseChannelText("你好")).toEqual({ type: "text", text: "你好" });
  expect(parseChannelText("/use 2")).toEqual({ type: "use", target: "2" });
  expect(parseChannelText("/USE")).toEqual({ type: "help" });
  expect(parseChannelText("/new 2 修复登录")).toEqual({ type: "new", target: "2", text: "2 修复登录" });
  expect(parseChannelText("/new")).toEqual({ type: "new", target: null, text: "" });
  expect(parseChannelText("/stop")).toEqual({ type: "stop", target: null });
  expect(parseChannelText("/bogus x")).toEqual({ type: "unknown_command", command: "bogus", args: "x", rawText: "/bogus x" });
});

test("consecutive plain messages continue one focused task, and result follows its ack", async () => {
  const f = fixture();
  await f.send("第一条");
  await f.send("第二条");
  await f.send("第三条");
  await f.settle(6);
  const tasks = listTasks(f.root);
  expect(tasks).toHaveLength(1);
  expect(f.dispatches.map((d) => d.text)).toEqual(["第一条", "第二条", "第三条"]);
  expect(f.replies[0]!.text).toContain("已发送");
  expect(f.replies[1]!.text).toContain("回复：第一条");
  expect(f.replies[1]!.text).toMatch(/^【通用 · /);
});

test("/new without text starts a fresh conversation; /end clears focus; /use switches back", async () => {
  const f = fixture();
  await f.send("话题一");
  await f.send("/new");
  await f.send("话题二");
  await f.settle(5);
  expect(listTasks(f.root)).toHaveLength(2);

  await f.send("/tasks");
  await f.settle(6);
  const listing = f.replies[5]!.text;
  expect(listing).toContain("★ 1. [通用] 话题二");
  expect(listing).toContain("2. [通用] 话题一");

  await f.send("/use 2");
  await f.send("继续话题一");
  await f.settle(9);
  const first = listTasks(f.root).find((t) => t.title === "话题一")!;
  expect(f.dispatches.at(-1)).toEqual({ taskId: first.id, text: "继续话题一" });

  await f.send("/end");
  await f.send("话题三");
  await f.settle(12);
  expect(listTasks(f.root)).toHaveLength(3);
});

test("quoting a bot message targets and focuses that task; unknown quotes are rejected", async () => {
  const f = fixture();
  await f.send("话题一");
  await f.send("/new 话题二");
  await f.settle(4);
  const ackOfFirst = f.replies[0]!.id;
  await f.send("引用续聊", { parentId: ackOfFirst });
  await f.send("然后直接发");
  await f.settle(8);
  const first = listTasks(f.root).find((t) => t.title === "话题一")!;
  expect(f.dispatches.slice(-2).map((d) => d.taskId)).toEqual([first.id, first.id]);

  await f.send("乱引用", { parentId: "unknown-message" });
  await f.settle(9);
  expect(f.replies[8]!.text).toContain("找不到引用");
});

test("focus, quotes and dedup survive a restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mgs-channel-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const a = fixture({ directory });
  await a.send("持久话题", { messageId: "m1" });
  await a.settle(2);
  const quoteTarget = a.replies[1]!.id;
  a.stop();

  const b = fixture({ directory });
  await b.send("重复投递", { messageId: "m1" });
  await b.send("重启后继续");
  await b.send("引用旧消息", { parentId: quoteTarget });
  await b.settle(4);
  const [task] = listTasks(b.root);
  expect(listTasks(b.root)).toHaveLength(1);
  expect(b.dispatches.map((d) => [d.taskId, d.text])).toEqual([[task!.id, "重启后继续"], [task!.id, "引用旧消息"]]);
});

test("queued result is pushed for tracked tasks only, and non-turn runs are ignored", async () => {
  const f = fixture();
  f.queueNextDispatch();
  await f.send("排队");
  await f.settle(1);
  expect(f.replies[0]!.text).toContain("已排队");
  const taskId = listTasks(f.root)[0]!.id;
  f.emit({ type: "run.ended", root: f.root, taskId, run: { id: "r-ephemeral", status: "failed", action: "turn" }, ephemeral: true });
  f.emit({ type: "run.ended", root: f.root, taskId, run: { id: "r-sum", status: "succeeded", action: "summarize" } });
  await appendTaskMessage(f.root, taskId, { role: "assistant", text: "排队回复", runId: "r-final" });
  f.emit({ type: "run.ended", root: f.root, taskId, run: { id: "r-final", status: "succeeded", action: "turn" } });
  await f.settle(2);
  expect(f.replies[1]!.text).toContain("排队回复");

  await initProject(f.projectRoot, { privacyMode: "tracked" });
  f.emit({ type: "run.ended", root: f.projectRoot, taskId: "task-untracked1", run: { id: "x", status: "succeeded", action: "turn" } });
  await Bun.sleep(30);
  expect(f.replies).toHaveLength(2);
});

test("/new with a project number creates a worktree task there; /stop defaults to focus", async () => {
  const f = fixture();
  await initProject(f.projectRoot, { privacyMode: "tracked" });
  await f.send("/projects");
  await f.settle(1);
  expect(f.replies[0]!.text).toContain("2. 项目一（project-1）");
  await f.send("/new 2 实现需求");
  await f.settle(3);
  const [task] = listTasks(f.projectRoot);
  expect(readTaskState(f.projectRoot, task!.id).worktree.enabled).toBe(true);
  expect(listTasks(f.root)).toHaveLength(0);
  await f.send("/stop");
  await f.settle(4);
  expect(f.cancellations).toEqual([task!.id]);
});

test("elicitations are pushed for any task and answered by quoting", async () => {
  const f = fixture();
  await f.send("开始");
  await f.settle(2);
  const taskId = listTasks(f.root)[0]!.id;
  const item: PendingElicitationItem = {
    elicitationId: "ELI-1",
    runId: "run-x",
    root: f.root,
    taskId,
    action: "turn",
    harness: "codex",
    message: "选择接入方式",
    fields: [{
      key: "mode",
      kind: "single_select",
      title: "接入方式",
      required: true,
      options: [{ value: "ws", label: "长连接" }, { value: "http", label: "HTTP 回调" }],
    }],
    requestedAt: Date.now(),
  };
  f.pending.push(item);
  f.emit({ type: "elicitation.pending", root: f.root, item });
  f.emit({ type: "task.attention", kind: "elicitation", root: f.root, taskId, title: "dup", at: 1 });
  await f.settle(3);
  const ask = f.replies[2]!;
  expect(ask.text).toContain("1. 长连接");

  await f.send("还有别的吗");
  await f.settle(4);
  expect(f.replies[3]!.text).toContain("等待你回答问题");
  expect(f.dispatches).toHaveLength(1);

  await f.send("9", { parentId: ask.id });
  await f.settle(5);
  expect(f.replies[4]!.text).toContain("编号");
  await f.send("1", { parentId: ask.id });
  await f.settle(6);
  expect(f.resolved).toEqual([{ elicitationId: "ELI-1", response: { action: "accept", content: { mode: "ws" } } }]);
  await f.send("1", { parentId: ask.id });
  await f.settle(7);
  expect(f.replies[6]!.text).toContain("已处理或已失效");
});

test("attention events push for all tasks and quoting them focuses the task", async () => {
  const f = fixture();
  await f.send("开始");
  await f.settle(2);
  const taskId = listTasks(f.root)[0]!.id;
  await f.send("/end");
  await f.settle(3);
  f.emit({ type: "task.attention", kind: "ready_to_deliver", root: f.root, taskId, title: "Mangosteen · 任务待交付", body: "可以合并了", at: 2 });
  await f.settle(4);
  expect(f.replies[3]!.text).toContain("🔔 任务待交付");
  await f.send("再检查一下", { parentId: f.replies[3]!.id });
  await f.settle(6);
  expect(f.dispatches.at(-1)).toEqual({ taskId, text: "再检查一下" });
});

test("parses elicitation answers for each field kind", () => {
  const fields = [
    { key: "a", kind: "multi_select" as const, title: "A", required: true, options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] },
    { key: "b", kind: "boolean" as const, title: "B", required: true },
    { key: "c", kind: "number" as const, title: "C", required: false, integer: true },
  ];
  expect(parseElicitationAnswer(fields, "1、2\n是\n3")).toEqual({ ok: true, response: { action: "accept", content: { a: ["x", "y"], b: true, c: 3 } } });
  expect(parseElicitationAnswer(fields, "1\n否")).toEqual({ ok: true, response: { action: "accept", content: { a: ["x"], b: false } } });
  expect(parseElicitationAnswer(fields, "取消")).toEqual({ ok: true, response: { action: "cancel" } });
  expect(parseElicitationAnswer(fields, "1\n也许").ok).toBe(false);
  const custom = [{ key: "m", kind: "single_select" as const, title: "M", required: true, options: [{ value: "a", label: "A" }], customFieldKey: "m_custom" }];
  expect(parseElicitationAnswer(custom, "自定义")).toEqual({ ok: true, response: { action: "accept", content: { m_custom: "自定义" } } });
});

test("feishu adapter accepts owner private text, image, file, post, menu clicks and card callbacks", () => {
  const event = (overrides: { openId?: string; chatType?: string; type?: string; content?: unknown }) => ({
    sender: { sender_type: "user", sender_id: { open_id: overrides.openId ?? "ou_owner" } },
    message: {
      message_id: "m", chat_id: "c", chat_type: overrides.chatType ?? "p2p", message_type: overrides.type ?? "text",
      create_time: "0", content: JSON.stringify(overrides.content ?? { text: "hi" }), parent_id: "p",
    },
  }) as unknown as FeishuReceiveEvent;
  expect(toInboundMessage(event({}), "ou_owner")).toEqual({ messageId: "m", text: "hi", parentId: "p" });
  expect(toInboundMessage(event({ openId: "ou_other" }), "ou_owner")).toBeUndefined();
  expect(toInboundMessage(event({ chatType: "group" }), "ou_owner")).toBeUndefined();
  expect(toInboundMessage(event({ content: { text: "  " } }), "ou_owner")).toBeUndefined();
  expect(toInboundMessage(event({ type: "image", content: { image_key: "img_1" } }), "ou_owner")).toEqual({
    messageId: "m", text: "", resources: [{ type: "image", key: "img_1" }], parentId: "p",
  });
  expect(toInboundMessage(event({ type: "file", content: { file_key: "file_1", file_name: "notes.md" } }), "ou_owner")).toEqual({
    messageId: "m", text: "", resources: [{ type: "file", key: "file_1", name: "notes.md" }], parentId: "p",
  });
  expect(toInboundMessage(event({
    type: "post",
    content: {
      zh_cn: {
        title: "报错截图",
        content: [[{ tag: "text", text: "帮忙看看" }, { tag: "img", image_key: "img_2" }]],
      },
    },
  }), "ou_owner")).toEqual({
    messageId: "m", text: "报错截图\n帮忙看看", resources: [{ type: "image", key: "img_2" }], parentId: "p",
  });

  const menu = (overrides: { openId?: string; key?: string; eventId?: string } = {}) => ({
    event_id: overrides.eventId ?? "evt_1",
    operator: { operator_id: { open_id: overrides.openId ?? "ou_owner" } },
    event_key: overrides.key ?? "tasks",
    timestamp: 123,
  }) as unknown as FeishuBotMenuEvent;
  expect(toMenuInboundMessage(menu(), "ou_owner")).toEqual({ messageId: "menu:evt_1", text: "/tasks" });
  expect(toMenuInboundMessage(menu({ key: "/new" }), "ou_owner")).toEqual({ messageId: "menu:evt_1", text: "/new" });
  expect(toMenuInboundMessage(menu({ openId: "ou_other" }), "ou_owner")).toBeUndefined();
  expect(toMenuInboundMessage(menu({ key: "bad key!" }), "ou_owner")).toBeUndefined();

  expect(extractCardActionValue({ operator: { open_id: "ou_owner" }, action: { value: { action: "new_chat" } } }, "ou_owner"))
    .toEqual({ action: "new_chat" });
  expect(extractCardActionValue({ operator: { open_id: "ou_other" }, action: { value: { action: "new_chat" } } }, "ou_owner"))
    .toBeUndefined();
});

test("card actions switch tasks, pick target project, stop runs and resolve elicitations in place", async () => {
  const f = fixture();
  await initProject(f.projectRoot, { privacyMode: "tracked" });
  await f.send("话题一");
  await f.send("/new 话题二");
  await f.settle(4);
  const first = listTasks(f.root).find((t) => t.title === "话题一")!;

  await f.send("/tasks");
  await f.settle(5);
  expect(f.replies[4]!.card?.type).toBe("tasks");
  const tasksCard = renderFeishuCard(f.replies[4]!.card!);
  expect(tasksCard.schema).toBe("2.0");
  expect(JSON.stringify(tasksCard)).not.toContain(f.root);
  expect(JSON.stringify(tasksCard)).not.toContain('"tag":"action"');

  // Switch task via card button.
  const switched = await f.controller.handleCardAction({ action: "use_task", taskId: first.id, projectId: "__general__", origin: "tasks" });
  expect(switched.toast.type).toBe("success");
  expect(switched.card?.type).toBe("tasks");
  await f.send("卡片切完后直接聊");
  await f.settle(7);
  expect(f.dispatches.at(-1)?.taskId).toBe(first.id);

  // Pick a project via /projects card, then next plain message creates a worktree task there.
  await f.send("/projects");
  await f.settle(8);
  expect(f.replies[7]!.card?.type).toBe("projects");
  const picked = await f.controller.handleCardAction({ action: "pick_project", projectId: "project-1" });
  expect(picked.toast.type).toBe("success");
  expect(picked.card?.type).toBe("projects");
  await f.send("在项目一实现功能");
  await f.settle(10);
  const projectTasks = listTasks(f.projectRoot);
  expect(projectTasks).toHaveLength(1);
  expect(readTaskState(f.projectRoot, projectTasks[0]!.id).worktree.enabled).toBe(true);

  // Resolve a single-select elicitation via card button and verify the card updates in place.
  const eliItem: PendingElicitationItem = {
    elicitationId: "ELI-CARD",
    runId: "run-card",
    root: f.projectRoot,
    taskId: projectTasks[0]!.id,
    action: "turn",
    harness: "codex",
    message: "选择发布方式",
    fields: [{
      key: "mode",
      kind: "single_select",
      title: "发布方式",
      required: true,
      options: [{ value: "canary", label: "灰度" }, { value: "full", label: "全量" }],
    }],
    requestedAt: Date.now(),
  };
  f.pending.push(eliItem);
  f.emit({ type: "elicitation.pending", root: f.projectRoot, item: eliItem });
  await f.settle(11);
  expect(f.replies[10]!.card?.type).toBe("elicitation");
  const renderedEli = renderFeishuCard(f.replies[10]!.card!);
  expect(JSON.stringify(renderedEli)).toContain("answer_elicitation");

  const answered = await f.controller.handleCardAction({
    action: "answer_elicitation",
    projectId: "project-1",
    taskId: projectTasks[0]!.id,
    runId: "run-card",
    elicitationId: "ELI-CARD",
    fieldKey: "mode",
    valueType: "string",
    value: "canary",
    label: "灰度",
  });
  expect(answered.toast.type).toBe("success");
  expect(answered.card?.type).toBe("elicitation");
  expect(f.resolved).toEqual([{ elicitationId: "ELI-CARD", response: { action: "accept", content: { mode: "canary" } } }]);
  const updatedCard = renderFeishuCard(answered.card!);
  expect(JSON.stringify(updatedCard)).not.toContain("answer_elicitation");
  expect(JSON.stringify(updatedCard)).toContain("已选择：灰度");

  // Clicking a second time handles the already-resolved elicitation gracefully.
  const stale = await f.controller.handleCardAction({
    action: "answer_elicitation",
    projectId: "project-1",
    taskId: projectTasks[0]!.id,
    runId: "run-card",
    elicitationId: "ELI-CARD",
    fieldKey: "mode",
    value: "full",
  });
  expect(stale.toast.content).toContain("已处理");
});

test("downloads image and file attachments into task storage and respects defaultWorkspace", async () => {
  const f = fixture({
    defaultToProject: true,
    downloadMap: {
      img_png: TINY_PNG,
      file_md: Buffer.from("# hello\n", "utf8"),
      file_bad: Buffer.from("binary", "utf8"),
    },
  });
  await initProject(f.projectRoot, { privacyMode: "tracked" });
  await f.send("看看这张图", { resources: [{ type: "image", key: "img_png" }] });
  await f.settle(2);
  const [task] = listTasks(f.projectRoot);
  expect(task).toBeDefined();
  expect(listTasks(f.root)).toHaveLength(0);
  expect(f.dispatches[0]!.attachments).toHaveLength(1);
  expect(f.dispatches[0]!.attachments![0]!.mimeType).toBe("image/png");
  expect(readTaskState(f.projectRoot, task!.id).attachments).toHaveLength(1);

  // File-only message with no text still dispatches with a sensible prompt.
  await f.send("", { resources: [{ type: "file", key: "file_md", name: "spec.md" }] });
  await f.settle(4);
  expect(f.dispatches[1]!.text).toContain("附件");
  expect(f.dispatches[1]!.attachments![0]!.name).toBe("spec.md");

  // Unsupported extension reports a friendly error without crashing.
  await f.send("附带 exe", { resources: [{ type: "file", key: "file_bad", name: "evil.exe" }] });
  await f.settle(5);
  expect(f.replies[4]!.text).toContain("启动失败");
});

test("/new and /new project with attachments create and dispatch without dropping the attachment", async () => {
  const f = fixture({ downloadMap: { img_a: TINY_PNG, img_b: TINY_PNG } });
  await initProject(f.projectRoot, { privacyMode: "tracked" });
  await f.send("/projects");
  await f.settle(1);

  await f.send("/new", { resources: [{ type: "image", key: "img_a" }] });
  await f.settle(3);
  expect(listTasks(f.root)).toHaveLength(1);
  expect(f.dispatches[0]!.attachments).toHaveLength(1);

  await f.send("/new 2", { resources: [{ type: "image", key: "img_b" }] });
  await f.settle(5);
  expect(listTasks(f.projectRoot)).toHaveLength(1);
  expect(f.dispatches[1]!.attachments).toHaveLength(1);
});

test("card focus selection is not overwritten by an earlier message awaiting createTask, and stale end_focus cannot clear another task", async () => {
  const { createTask } = await import("../../src/core/engine.ts");
  let releaseCreate!: () => void;
  let createStarted!: () => void;
  const startedPromise = new Promise<void>((r) => (createStarted = r));
  let delayNextCreate = false;
  const f = fixture({
    async createTask(root, input) {
      if (delayNextCreate) {
        delayNextCreate = false;
        createStarted();
        await new Promise<void>((r) => (releaseCreate = r));
      }
      return createTask(root, input);
    },
  });
  await f.send("任务 A");
  await f.send("/new 任务 B");
  await f.settle(4);
  const taskA = listTasks(f.root).find((t) => t.title === "任务 A")!;
  const taskB = listTasks(f.root).find((t) => t.title === "任务 B")!;

  // Clicking task A's old end_focus button while task B is focused must NOT clear task B.
  const staleEnd = await f.controller.handleCardAction({ action: "end_focus", taskId: taskA.id });
  expect(staleEnd.toast.content).toContain("已切换");
  await f.send("仍在任务 B");
  await f.settle(6);
  expect(f.dispatches.at(-1)?.taskId).toBe(taskB.id);

  // Start a slow /new creation, switch focus to task A via card mid-flight, then finish createTask.
  await f.send("/end");
  await f.settle(7);
  delayNextCreate = true;
  const slowSend = f.send("慢创建任务");
  await startedPromise;
  await f.controller.handleCardAction({ action: "use_task", taskId: taskA.id, projectId: "__general__", origin: "status" });
  releaseCreate();
  await slowSend;
  await f.settle(9);

  // Subsequent plain message must go to task A (the newer card selection), not the slow-created task.
  await f.send("继续任务 A");
  await f.settle(11);
  expect(f.dispatches.at(-1)?.taskId).toBe(taskA.id);
});

test("single-field boolean confirmation card renders field.title when distinct from message", () => {
  const card = renderFeishuCard({
    type: "elicitation",
    projectId: "proj-1",
    workspaceName: "项目一",
    taskId: "task-abc123",
    title: "发布",
    item: {
      elicitationId: "ELI-BOOL",
      runId: "run-1",
      root: "/tmp/proj",
      taskId: "task-abc123",
      action: "turn",
      harness: "codex",
      message: "请确认是否继续",
      fields: [{ key: "confirm", kind: "boolean", title: "Deploy to production?", required: true }],
      requestedAt: Date.now(),
    },
  });
  const json = JSON.stringify(card);
  expect(json).toContain("Deploy to production?");
  expect(json).toContain("answer_elicitation");
});

test("WSClient card frame patch dispatches card.action.trigger and ACKs with type=card", async () => {
  const { EventDispatcher, WSClient } = await import("@larksuiteoapi/node-sdk");
  const noop = () => {};
  const logger = { error: noop, warn: noop, info: noop, debug: noop, trace: noop };
  const ws = new WSClient({ appId: "cli_0123456789abcdef", appSecret: "secret", logger });
  const dispatcher = new EventDispatcher({ logger }).register({
    "card.action.trigger": async (raw: FeishuCardActionEvent) => {
      const value = extractCardActionValue(raw, "ou_owner");
      return {
        toast: { type: "success", content: `ok:${String(value?.action ?? "")}` },
        card: { type: "raw", data: { schema: "2.0", body: { elements: [] } } },
      };
    },
  });
  (ws as unknown as { eventDispatcher: unknown }).eventDispatcher = dispatcher;
  const sentFrames: FeishuWsDataFrame[] = [];
  (ws as unknown as { sendMessage: (frame: FeishuWsDataFrame) => void }).sendMessage = (frame) => {
    sentFrames.push(frame);
  };
  enableCardFrameDispatch(ws);

  const payload = new TextEncoder().encode(JSON.stringify({
    schema: "2.0",
    header: { event_id: "evt-card-1", event_type: "card.action.trigger" },
    event: {
      operator: { open_id: "ou_owner" },
      context: { open_message_id: "om_1", open_chat_id: "oc_1" },
      action: { tag: "button", value: { action: "use_task", taskId: "task-abc123" } },
    },
  }));
  const frame: FeishuWsDataFrame = {
    headers: [
      { key: "type", value: "card" },
      { key: "message_id", value: "ws-msg-card-1" },
      { key: "sum", value: "1" },
      { key: "seq", value: "0" },
      { key: "trace_id", value: "trace-card-1" },
    ],
    payload,
  };
  await (ws as unknown as { handleEventData(f: FeishuWsDataFrame): Promise<void> }).handleEventData(frame);

  expect(sentFrames).toHaveLength(1);
  const ack = sentFrames[0]!;
  expect(ack.headers.find((h) => h.key === "type")?.value).toBe("card");
  const resp = JSON.parse(new TextDecoder().decode(ack.payload)) as { code: number; data?: string };
  expect(resp.code).toBe(200);
  const decoded = JSON.parse(Buffer.from(resp.data!, "base64").toString("utf8"));
  expect(decoded).toEqual({
    toast: { type: "success", content: "ok:use_task" },
    card: { type: "raw", data: { schema: "2.0", body: { elements: [] } } },
  });
});

test("WSClient liveness watchdog terminates silent zombie sockets and sanitized SDK logger never leaks credentials", async () => {
  const { WSClient } = await import("@larksuiteoapi/node-sdk");
  const warnings: string[] = [];
  const logger = createFeishuSdkLogger((msg) => warnings.push(msg));

  // Raw URLs, tickets, and arbitrary errors must never be forwarded.
  logger.debug(["[ws]", "get connect config success, ws url: wss://msg-frontier.feishu.cn/ws/v2?ticket=secret-ticket"]);
  logger.info(["[ws]", "ws client ready"]);
  logger.error(["[ws]", "pullConnectConfig failed: appSecret=top-secret"]);
  expect(warnings).toEqual([]);

  // Configured pingTimeout must arm the SDK's liveness watchdog and terminate a silent socket.
  expect(FEISHU_WS_PING_TIMEOUT_SEC).toBeGreaterThan(0);
  const ws = new WSClient({
    appId: "cli_0123456789abcdef",
    appSecret: "secret",
    logger,
    wsConfig: { pingTimeout: 0.03 },
  });
  let terminated = 0;
  const wsInternal = ws as unknown as {
    wsConfig: { setWSInstance(inst: unknown): void };
    armLiveness(): void;
    clearLiveness(): void;
  };
  wsInternal.wsConfig.setWSInstance({
    terminate() {
      terminated++;
    },
    removeAllListeners() {},
    on() {},
  });

  // Receiving an inbound frame cancels the armed watchdog without terminating.
  wsInternal.armLiveness();
  wsInternal.clearLiveness();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(terminated).toBe(0);
  expect(warnings).toEqual([]);

  // When no pong/inbound arrives before pingTimeout, the socket is terminated and a safe warning is logged.
  wsInternal.armLiveness();
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(terminated).toBe(1);
  expect(warnings).toEqual(["[mangosteen] 飞书长连接心跳超时，正在主动断开重连"]);
  ws.close({ force: true });
});

test("/model command and card actions switch model and reasoning effort and persist across restarts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mgs-channel-model-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const models: ChannelModelOption[] = [
    {
      harness: "codex",
      harnessLabel: "Codex",
      model: "gpt-6.3-astra",
      label: "GPT-6.3 Astra",
      supportedEfforts: ["low", "medium", "high"],
      defaultEffort: "medium",
    },
    {
      harness: "agy",
      harnessLabel: "Antigravity",
      model: "claude-opus-5-5",
      label: "Claude Opus 5.5",
      supportedEfforts: ["medium", "high"],
      defaultEffort: "high",
    },
  ];
  const a = fixture({ directory, models });
  await a.send("/model");
  await a.settle(1);
  expect(a.replies[0]!.card?.type).toBe("models");
  const rendered = renderFeishuCard(a.replies[0]!.card!);
  expect(rendered.schema).toBe("2.0");
  expect(JSON.stringify(rendered)).toContain("select_model");

  const picked = await a.controller.handleCardAction({ action: "select_model", harness: "codex", model: "gpt-6.3-astra" });
  expect(picked.toast.type).toBe("success");
  expect(picked.card?.type).toBe("models");
  const withEffort = renderFeishuCard(picked.card!);
  expect(JSON.stringify(withEffort)).toContain("select_effort");

  const effortRes = await a.controller.handleCardAction({ action: "select_effort", effort: "high" });
  expect(effortRes.toast.content).toContain("high");

  await a.send("用高思考深度回答");
  await a.settle(3);
  expect(a.dispatches[0]!.runnerOverride).toEqual({ harness: "codex", model: "gpt-6.3-astra", reasoningEffort: "high" });
  a.stop();

  // Persisted across restart, and can switch via /model <query> or reset via /model auto.
  const b = fixture({ directory, models });
  await b.send("重启后仍用同一模型", { messageId: "b-1" });
  await b.settle(2);
  expect(b.dispatches[0]!.runnerOverride).toEqual({ harness: "codex", model: "gpt-6.3-astra", reasoningEffort: "high" });

  await b.send("/model opus", { messageId: "b-2" });
  await b.settle(3);
  await b.send("切到 opus", { messageId: "b-3" });
  await b.settle(5);
  expect(b.dispatches[1]!.runnerOverride).toEqual({ harness: "agy", model: "claude-opus-5-5", reasoningEffort: "high" });

  const reset = await b.controller.handleCardAction({ action: "reset_model" });
  expect(reset.toast.type).toBe("success");
  await b.send("回到自动路由", { messageId: "b-4" });
  await b.settle(7);
  expect(b.dispatches[2]!.runnerOverride).toBeUndefined();
});

test("reports focus changes and pushes externally sourced attention alerts", async () => {
  const f = fixture();
  await f.send("开始");
  await f.settle(2);
  expect(f.focusChanges()).toBe(1);
  await f.send("继续");
  await f.settle(4);
  expect(f.focusChanges()).toBe(1);
  await f.send("/end");
  await f.settle(5);
  expect(f.focusChanges()).toBe(2);
  const taskId = listTasks(f.root)[0]!.id;
  f.controller.notifyAttention({ root: f.root, taskId, kind: "pr_failed", title: "Mangosteen · PR #3 CI 失败", body: "lint 未通过", at: 9 });
  await f.settle(6);
  expect(f.replies[5]!.text).toContain("🔔 PR #3 CI 失败");
  expect(f.replies[5]!.text).toContain("lint 未通过");
});

test("forwards core slash commands (/plan /review /check /compact) and matching skills, and supports /diff /close /progress /images /openUrl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-ch-enh-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "general");
  const prevHub = process.env.MANGOSTEEN_HUB_DIR;
  process.env.MANGOSTEEN_HUB_DIR = dir;
  ensureGeneralWorkspaceInitializedSync();
  if (prevHub === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHub;

  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const sent: Array<{ id: string; text: string; card?: ChannelCardPayload }> = [];
  const patched: Array<{ id: string; card?: ChannelCardPayload }> = [];
  const dispatched: Array<{ taskId: string; text: string; skillName?: string }> = [];
  let closeCalls = 0;
  let forceDirtyClose = true;

  const controller = createChannelController({
    general: { id: "__general__", name: "通用会话", root },
    projects: () => [],
    store: createChannelStore(join(dir, "feishu.json")),
    progressThrottleMs: 0,
    buildTaskUrl: (projectId, taskId) => `https://mgs.example.com/?project=${encodeURIComponent(projectId)}&task=${taskId}`,
    async send(message) {
      const id = `msg-${sent.length + 1}`;
      sent.push({ id, text: message.text, ...(message.card ? { card: message.card } : {}) });
      return id;
    },
    async updateMessage(messageId, message) {
      patched.push({ id: messageId, card: message.card });
      return true;
    },
    async uploadImage(_bytes, name) {
      return `img_key_${name}`;
    },
    backend: {
      async listTasks(ws, opts = {}) {
        return listTasks(ws.root, opts);
      },
      async readTask(ws, taskId) {
        try {
          return readTaskState(ws.root, taskId);
        } catch {
          return null;
        }
      },
      async createTask(ws, input) {
        const { createTask } = await import("../../src/core/engine.ts");
        const t = await createTask(ws.root, { initialPrompt: input.initialPrompt, worktree: { enabled: false } });
        return { id: t.id };
      },
      async dispatchTaskTurn(_ws, taskId, input) {
        dispatched.push({ taskId, text: input.text, ...(input.skillName ? { skillName: input.skillName } : {}) });
        return { kind: "dispatched", runId: `run-${dispatched.length}` };
      },
      async cancelTaskRun() {
        return true;
      },
      async listPendingElicitations() {
        return [];
      },
      async resolveElicitation() {},
      async listSkills() {
        return [{ name: "deploy-check", description: "部署检查", path: "/tmp/SKILL.md", source: "project" }];
      },
      async getTaskDiff(_ws, taskId) {
        return {
          taskId,
          codeRoot: root,
          isWorktree: true,
          branch: "task/demo",
          baseBranch: "main",
          baseHead: "abc",
          diffStats: { filesChanged: 2, additions: 15, deletions: 3 },
          observation: {
            isGitRepo: true,
            branch: "task/demo",
            head: "def",
            diffStatus: "ready",
            clean: false,
            stagedCount: 0,
            unstagedCount: 2,
            untrackedCount: 0,
            files: [
              { path: "src/a.ts", status: "M", additions: 10, deletions: 2 },
              { path: "src/b.ts", status: "A", additions: 5, deletions: 1 },
            ],
            patch: "",
            truncated: false,
            stats: { filesChanged: 2, additions: 15, deletions: 3 },
          } as never,
          wipCheckpoints: [],
          remoteProvider: null,
          remoteRepo: null,
          suggestedCommitMessage: "",
          suggestedPrTitle: "",
        };
      },
      async closeTask(_ws, _taskId, opts) {
        closeCalls++;
        if (forceDirtyClose && opts?.discardWorktree === undefined) {
          return { closed: false, needsWorktreeDecision: true, message: "存在未合并代码改动" };
        }
        return { closed: true, worktreeCleaned: opts?.discardWorktree === true };
      },
      async readAttachment() {
        return Buffer.from([137, 80, 78, 71]);
      },
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
    executor: {
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      dispatchTaskTurn: async () => ({ kind: "dispatched" }),
      getRuntimeSignalsForRoot: () => new Map(),
      cancelTaskRun: async () => false,
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    onTaskUpdated() {},
  });

  // 1. /plan without focus creates a task and dispatches /plan directly + emits progress card with openUrl
  await controller.accept({ messageId: "e-1", text: "/plan 设计桌面端方案" });
  expect(dispatched[0]?.text).toBe("/plan 设计桌面端方案");
  const taskId = dispatched[0]!.taskId;
  expect(sent[0]?.card?.type).toBe("progress");
  if (sent[0]?.card?.type === "progress") {
    expect(sent[0].card.openUrl).toContain(`task=${taskId}`);
  }
  const progressRendered = JSON.stringify(renderFeishuCard(sent[0]!.card!));
  expect(progressRendered).toContain("open_url");

  // 2. Live progress updates on tool.start and finalized on run.ended + result image upload
  for (const fn of listeners) {
    fn({
      type: "run.trace",
      root,
      taskId,
      runId: "run-1",
      event: { seq: 1, ts: Date.now(), type: "tool.start", turnIndex: 0, callId: "c1", toolName: "read_file", category: "read", summary: "读取 README.md" },
    });
  }
  await new Promise((r) => setTimeout(r, 30));
  expect(patched.some((p) => p.card?.type === "progress" && p.card.stageText.includes("读取 README.md"))).toBe(true);

  await appendTaskMessage(root, taskId, {
    role: "assistant",
    runId: "run-1",
    text: "已生成架构图",
    attachments: [{ id: "ATT-1", name: "arch.png", mimeType: "image/png", size: 4, sha256: "a".repeat(64), addedAt: Date.now(), source: "assistant", caption: "架构图" }],
  });
  for (const fn of listeners) {
    fn({
      type: "run.ended",
      root,
      taskId,
      run: { id: "run-1", action: "plan", harness: "codex", model: "gpt-5", status: "succeeded", startedAt: Date.now(), endedAt: Date.now() },
    });
  }
  await new Promise((r) => setTimeout(r, 50));
  const resultMsg = sent.find((m) => m.card?.type === "result");
  expect(resultMsg).toBeDefined();
  if (resultMsg?.card?.type === "result") {
    expect(resultMsg.card.images).toEqual([{ imageKey: "img_key_arch.png", caption: "架构图" }]);
    expect(resultMsg.card.openUrl).toContain(`task=${taskId}`);
    const rendered = JSON.stringify(renderFeishuCard(resultMsg.card));
    expect(rendered).toContain("img_key_arch.png");
    expect(rendered).toContain("open_url");
  }
  expect(patched.some((p) => p.card?.type === "progress" && p.card.phase === "succeeded")).toBe(true);

  // 3. Skill command passthrough (/deploy-check)
  await controller.accept({ messageId: "e-2", text: "/deploy-check 生产环境" });
  expect(dispatched.at(-1)).toEqual({ taskId, text: "生产环境", skillName: "deploy-check" });

  // 4. /review passthrough
  await controller.accept({ messageId: "e-3", text: "/review 检查边界" });
  expect(dispatched.at(-1)?.text).toBe("/review 检查边界");

  // 5. /diff renders diff card
  await controller.accept({ messageId: "e-4", text: "/diff" });
  const diffMsg = sent.at(-1);
  expect(diffMsg?.card?.type).toBe("diff");
  const diffJson = JSON.stringify(renderFeishuCard(diffMsg!.card!));
  expect(diffJson).toContain("src/a.ts");
  expect(diffJson).toContain("+15");

  // 6. /close with dirty worktree returns confirm card, then card action closes cleanly
  await controller.accept({ messageId: "e-5", text: "/close" });
  expect(sent.at(-1)?.card?.type).toBe("close_confirm");
  const confirmRes = await controller.handleCardAction({ action: "close_task", taskId, projectId: "__general__", discardWorktree: "true" });
  expect(confirmRes.toast.type).toBe("success");
  expect(closeCalls).toBe(2);

  controller.stop();
});

test("guards unresolved quotes on /close, delivers elicitation.pending without top-level root, and serializes progress finalization", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-ch-guard-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "general");
  const prevHub = process.env.MANGOSTEEN_HUB_DIR;
  process.env.MANGOSTEEN_HUB_DIR = dir;
  ensureGeneralWorkspaceInitializedSync();
  if (prevHub === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHub;

  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const sent: Array<{ id: string; text: string; card?: ChannelCardPayload }> = [];
  const patchOrder: string[] = [];
  let releaseFirstPatch!: () => void;
  let firstPatchStarted!: () => void;
  const firstPatchReady = new Promise<void>((r) => (firstPatchStarted = r));
  let patchCount = 0;
  let closeCalled = false;

  const controller = createChannelController({
    general: { id: "__general__", name: "通用会话", root },
    projects: () => [],
    store: createChannelStore(join(dir, "feishu.json")),
    progressThrottleMs: 0,
    async send(message) {
      const id = `m-${sent.length + 1}`;
      sent.push({ id, text: message.text, ...(message.card ? { card: message.card } : {}) });
      return id;
    },
    async updateMessage(_id, message) {
      patchCount++;
      const phase = message.card?.type === "progress" ? message.card.phase : "other";
      if (patchCount === 1) {
        firstPatchStarted();
        await new Promise<void>((r) => (releaseFirstPatch = r));
      }
      patchOrder.push(phase);
      return true;
    },
    backend: {
      async listTasks(ws, opts = {}) {
        return listTasks(ws.root, opts);
      },
      async readTask(ws, taskId) {
        try {
          return readTaskState(ws.root, taskId);
        } catch {
          return null;
        }
      },
      async createTask(ws, input) {
        const { createTask } = await import("../../src/core/engine.ts");
        const t = await createTask(ws.root, { initialPrompt: input.initialPrompt, worktree: { enabled: false } });
        return { id: t.id };
      },
      async dispatchTaskTurn() {
        return { kind: "dispatched", runId: "run-ser-1" };
      },
      async cancelTaskRun() {
        return false;
      },
      async listPendingElicitations() {
        return [];
      },
      async resolveElicitation() {},
      async closeTask() {
        closeCalled = true;
        return { closed: true, worktreeCleaned: false };
      },
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
    executor: {
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      dispatchTaskTurn: async () => ({ kind: "dispatched" }),
      getRuntimeSignalsForRoot: () => new Map(),
      cancelTaskRun: async () => false,
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    onTaskUpdated() {},
  });

  await controller.accept({ messageId: "g-1", text: "启动长任务" });
  const taskId = listTasks(root)[0]!.id;

  // 1. Replying /close --force to an unknown quote must NOT close the focused task
  await controller.accept({ messageId: "g-2", text: "/close --force", parentId: "unknown-msg-id" });
  expect(closeCalled).toBe(false);
  expect(sent.at(-1)?.text).toContain("找不到引用对应的任务");

  // 2. elicitation.pending without top-level event.root (real HubExecutor shape) must still push
  for (const fn of listeners) {
    fn({
      type: "elicitation.pending",
      item: {
        elicitationId: "ELI-NOROOT",
        runId: "run-ser-1",
        root,
        taskId,
        action: "turn",
        harness: "codex",
        message: "确认继续吗？",
        fields: [{ key: "ok", kind: "boolean", title: "确认", required: true }],
        requestedAt: Date.now(),
      },
    });
  }
  await new Promise((r) => setTimeout(r, 30));
  expect(sent.some((m) => m.card?.type === "elicitation" && m.card.item.elicitationId === "ELI-NOROOT")).toBe(true);

  // 3. Serialize progress finalization behind an in-flight running patch
  for (const fn of listeners) {
    fn({ type: "run.delta", root, taskId, runId: "run-ser-1", text: "思考中" });
  }
  await firstPatchReady;
  for (const fn of listeners) {
    fn({
      type: "run.ended",
      root,
      taskId,
      run: { id: "run-ser-1", action: "turn", harness: "codex", model: "gpt-5", status: "succeeded", startedAt: Date.now(), endedAt: Date.now() },
    });
  }
  await new Promise((r) => setTimeout(r, 20));
  releaseFirstPatch();
  await new Promise((r) => setTimeout(r, 40));
  expect(patchOrder).toEqual(["running", "succeeded"]);

  controller.stop();
});

test("review results render full sanitized reviewer markdown, support dual model slots, deduplicate review_block alerts, and fix with lead model", async () => {
  const models: ChannelModelOption[] = [
    { harness: "agy", harnessLabel: "AGY", model: "gemini-4-neon", label: "Gemini 4 Neon", supportedEfforts: ["medium", "high"], defaultEffort: "high" },
    { harness: "codex", harnessLabel: "Codex", model: "gpt-6.2-sol", label: "GPT-6.2 Sol", supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium" },
  ];
  const f = fixture({ defaultToProject: true, models });

  // Configure lead model = agy, review model = codex independently.
  await f.send("/model 1");
  await f.settle(1);
  await f.send("/model review 2");
  await f.settle(2);
  expect(f.store.getRunnerOverride("local")?.harness).toBe("agy");
  expect(f.store.getReviewOverride("local")?.harness).toBe("codex");

  // Switching scope on models card updates in place without touching lead slot.
  const reviewScopeCard = await f.controller.handleCardAction({ action: "switch_model_scope", scope: "review" });
  expect(reviewScopeCard.card?.type).toBe("models");
  if (reviewScopeCard.card?.type === "models") {
    expect(reviewScopeCard.card.scope).toBe("review");
    expect(reviewScopeCard.card.current?.model).toBe("gpt-6.2-sol");
  }

  // Create task with lead model (ack + auto-emitted result = +2 replies).
  await f.send("新增跟随设备主题");
  await f.settle(4);
  const taskId = listTasks(f.projectRoot)[0]!.id;
  expect(f.dispatches.at(-1)?.runnerOverride).toEqual({
    harness: "agy",
    model: "gemini-4-neon",
    reasoningEffort: "high",
  });

  // Trigger /review -> dispatches using independent review model (codex), leaving lead model untouched!
  await f.send("/review 审查改动");
  await f.settle(6);
  expect(f.dispatches.at(-1)?.runnerOverride).toEqual({
    harness: "codex",
    model: "gpt-6.2-sol",
    reasoningEffort: "medium",
  });

  // Persist a role="reviewer" message with local file links and reviewReport (concern).
  const reviewReport = {
    id: "rev-1",
    reviewerHarness: "codex",
    reviewerModel: "gpt-6.2-sol",
    verdict: "concern" as const,
    summary: "发现 1 项跨标签页同步问题",
    markdown: "**审查结论：concern。**\n- **F-1 · 中** [uiStore.ts](file:///home/u/.mangosteen-hub/worktrees/abcdef123456/task-123456/src/web/stores/uiStore.ts#L266) 同步延迟",
    findings: [
      {
        id: "F-1",
        severity: "medium" as const,
        title: "跨标签页同步延迟",
        detail: "延迟事件覆盖新值",
        files: ["src/web/stores/uiStore.ts"],
        suggestion: "从 localStorage 重新读取最新值",
      },
    ],
    reviewedCodeTreeHash: "hash-1",
    reviewedAt: Date.now(),
  };
  await recordTaskReview(f.projectRoot, taskId, reviewReport);
  await appendTaskMessage(f.projectRoot, taskId, {
    role: "reviewer",
    text: reviewReport.markdown,
    runId: "run-rev-1",
    harness: "codex",
    model: "gpt-6.2-sol",
    reviewReport,
  });

  // Tracked task must suppress duplicate review_block attention when run.ended delivers full review card.
  f.emit({ type: "task.attention", kind: "review_block", root: f.projectRoot, taskId, title: "Mangosteen · 阻塞项", body: "dup", at: 1 });
  f.emit({
    type: "run.ended",
    root: f.projectRoot,
    taskId,
    run: {
      id: "run-rev-1",
      action: "review",
      harness: "codex",
      model: "gpt-6.2-sol",
      status: "succeeded",
      startedAt: Date.now(),
      endedAt: Date.now(),
    },
  });
  await f.settle(7);

  const reviewReply = f.replies.at(-1)!;
  expect(reviewReply.card?.type).toBe("result");
  expect(reviewReply.text).toContain("审查结论：concern");
  expect(reviewReply.text).not.toContain("本轮运行已完成");
  expect(reviewReply.text).toContain("`src/web/stores/uiStore.ts:266`");
  expect(reviewReply.text).not.toContain("file:///");
  if (reviewReply.card?.type === "result") {
    expect(reviewReply.card.action).toBe("review");
    expect(reviewReply.card.reviewVerdict).toBe("concern");
    const rendered = renderFeishuCard(reviewReply.card);
    expect(rendered.header.template).toBe("orange");
    expect(JSON.stringify(rendered)).toContain("fix_review");
  }

  // Clicking non-destructive spawn buttons on ResultCard must NOT return a replacement card!
  const beforeSpawnCount = f.replies.length;
  const openModelsRes = await f.controller.handleCardAction({
    action: "open_models",
    scope: "review",
    taskId,
    projectId: "project-1",
    spawn: "1",
  });
  expect(openModelsRes.card).toBeUndefined();
  await f.settle(beforeSpawnCount + 1);
  expect(f.replies.at(-1)?.card?.type).toBe("models");

  // Clicking "让主程修复" dispatches structured review fix prompt using LEAD model (agy)!
  const countBeforeFix = f.replies.length;
  const fixRes = await f.controller.handleCardAction({ action: "fix_review", taskId, projectId: "project-1" });
  expect(fixRes.card).toBeUndefined();
  await f.settle(countBeforeFix + 2);
  expect(f.dispatches.at(-1)?.runnerOverride?.harness).toBe("agy");
  expect(f.dispatches.at(-1)?.text).toContain("[F-1]");
  expect(f.dispatches.at(-1)?.text).toContain("跨标签页同步延迟");

  // When all structured findings are waived, fix_review returns early without switching mode or dispatching.
  await updateTaskMeta(f.projectRoot, taskId, { mode: "plan" });
  await updateReviewFindingDisposition(f.projectRoot, taskId, {
    findingId: "F-1",
    disposition: "waived",
  });
  const dispatchCountBeforeWaivedFix = f.dispatches.length;
  const waivedFixRes = await f.controller.handleCardAction({ action: "fix_review", taskId, projectId: "project-1" });
  expect(waivedFixRes.toast?.content).toContain("均已忽略");
  expect(readTaskState(f.projectRoot, taskId).mode).toBe("plan");
  expect(f.dispatches.length).toBe(dispatchCountBeforeWaivedFix);
});

test("sticky /plan mode preserves read-only plan turns, renders PlanCard with chunked reading, and transitions to auto via approve_plan / /go / /auto", async () => {
  const f = fixture({ defaultToProject: true });

  // 1. /plan <request> creates a task in mode="plan" and dispatches in plan mode.
  await f.send("/plan 设计跟随设备主题方案");
  await f.settle(2);
  const taskId = listTasks(f.projectRoot)[0]!.id;
  expect(readTaskState(f.projectRoot, taskId).mode).toBe("plan");
  expect(readTaskState(f.projectRoot, taskId).title).toBe("设计跟随设备主题方案");

  // 2. When plan run succeeds and plan.md exists (long doc), Feishu pushes purple PlanCard with outline + chunk button.
  const longPlan = `# 技术方案\n\n## 背景\n${"细节说明内容。".repeat(420)}\n\n## 实施步骤\n${"步骤说明内容。".repeat(420)}`;
  await saveTaskPlan(f.projectRoot, taskId, longPlan);
  await appendTaskMessage(f.projectRoot, taskId, {
    role: "assistant",
    text: "已写入详细方案到 plan.md。",
    runId: "run-plan-1",
  });
  f.emit({
    type: "run.ended",
    root: f.projectRoot,
    taskId,
    run: {
      id: "run-plan-1",
      action: "plan",
      harness: "agy",
      model: "gemini-4-neon",
      status: "succeeded",
      startedAt: Date.now(),
      endedAt: Date.now(),
    },
  });
  await f.settle(3);
  const planReply = f.replies.at(-1)!;
  expect(planReply.card?.type).toBe("plan");
  if (planReply.card?.type === "plan") {
    expect(planReply.card.mode).toBe("plan");
    expect(planReply.card.truncated).toBe(true);
    expect(planReply.card.outline?.length).toBeGreaterThanOrEqual(2);
    const rendered = renderFeishuCard(planReply.card);
    expect(rendered.header.template).toBe("purple");
    expect(JSON.stringify(rendered)).toContain("approve_plan");
    expect(JSON.stringify(rendered)).toContain("read_full_plan");
  }

  // 3. Bare /plan when plan.md already exists returns PlanCard with ZERO new LLM dispatch!
  const dispatchesBefore = f.dispatches.length;
  await f.send("/plan");
  await f.settle(4);
  expect(f.dispatches.length).toBe(dispatchesBefore);
  expect(f.replies.at(-1)?.card?.type).toBe("plan");

  // 4. Plain follow-up message keeps sticky task.mode === "plan".
  await f.send("第 2 步补充一下跨标签页同步");
  await f.settle(6);
  expect(readTaskState(f.projectRoot, taskId).mode).toBe("plan");
  expect(f.dispatches.length).toBe(dispatchesBefore + 1);

  // 5. Clicking read_full_plan sends chunked full plan messages without overwriting PlanCard.
  const countBeforeChunks = f.replies.length;
  const fullRes = await f.controller.handleCardAction({ action: "read_full_plan", taskId, projectId: "project-1" });
  expect(fullRes.card).toBeUndefined();
  await f.settle(countBeforeChunks + 2);
  expect(f.replies.slice(countBeforeChunks).some((r) => r.text.includes("完整技术方案（第 1/"))).toBe(true);

  // 6. Clicking approve_plan switches mode -> "auto" and starts implementation.
  const countBeforeApprove = f.replies.length;
  const approveRes = await f.controller.handleCardAction({ action: "approve_plan", taskId, projectId: "project-1" });
  expect(approveRes.toast.type).toBe("success");
  expect(readTaskState(f.projectRoot, taskId).mode).toBe("auto");
  await f.settle(countBeforeApprove + 2);
  expect(f.dispatches.at(-1)?.text).toContain("plan.md");

  // 7. Re-enter plan via button, then exit cleanly with /auto (zero LLM call), then /go with extra note.
  await f.controller.handleCardAction({ action: "enter_plan_mode", taskId, projectId: "project-1" });
  expect(readTaskState(f.projectRoot, taskId).mode).toBe("plan");
  const dBeforeAuto = f.dispatches.length;
  const countBeforeAuto = f.replies.length;
  await f.send("/auto");
  await f.settle(countBeforeAuto + 1);
  expect(readTaskState(f.projectRoot, taskId).mode).toBe("auto");
  expect(f.dispatches.length).toBe(dBeforeAuto);

  const countBeforeGo = f.replies.length;
  await f.send("/go 先做第一阶段");
  await f.settle(countBeforeGo + 2);
  expect(f.dispatches.at(-1)?.text).toContain("先做第一阶段");
});

test("elicitation supports direct unquoted reply for single pending item and Card 2.0 form submission for multi-field questions", async () => {
  const f = fixture({ defaultToProject: true });
  await f.send("/plan 规划多选功能");
  await f.settle(2);
  const taskId = listTasks(f.projectRoot)[0]!.id;

  // 1. Direct text reply without quoting resolves single pending elicitation!
  const singleItem: PendingElicitationItem = {
    elicitationId: "ELI-DIRECT",
    runId: "run-1",
    root: f.projectRoot,
    taskId,
    action: "plan",
    harness: "agy",
    message: "选择默认主题模式",
    fields: [{
      key: "defaultMode",
      kind: "single_select",
      title: "默认模式",
      required: true,
      options: [{ value: "system", label: "跟随设备" }, { value: "light", label: "浅色" }],
    }],
    requestedAt: Date.now(),
  };
  f.pending.push(singleItem);
  f.emit({ type: "elicitation.pending", root: f.projectRoot, item: singleItem });
  await f.settle(3);

  await f.send("1");
  await f.settle(4);
  expect(f.resolved.at(-1)).toEqual({
    elicitationId: "ELI-DIRECT",
    response: { action: "accept", content: { defaultMode: "system" } },
  });

  // 2. Multi-field + multi_select renders Feishu Card 2.0 form and resolves via submit_elicitation_form.
  const multiItem: PendingElicitationItem = {
    elicitationId: "ELI-FORM",
    runId: "run-2",
    root: f.projectRoot,
    taskId,
    action: "plan",
    harness: "agy",
    message: "请确认两项设计细节",
    fields: [
      {
        key: "targets",
        kind: "multi_select",
        title: "支持端",
        required: true,
        options: [{ value: "web", label: "Web" }, { value: "feishu", label: "飞书" }],
      },
      {
        key: "autoPush",
        kind: "boolean",
        title: "合入后推送",
        required: true,
      },
    ],
    requestedAt: Date.now(),
  };
  f.pending.push(multiItem);
  f.emit({ type: "elicitation.pending", root: f.projectRoot, item: multiItem });
  await f.settle(5);
  const formCardPayload = f.replies.at(-1)!.card!;
  expect(formCardPayload.type).toBe("elicitation");
  const renderedForm = renderFeishuCard(formCardPayload);
  const formJson = JSON.stringify(renderedForm);
  expect(formJson).toContain('"tag":"form"');
  expect(formJson).toContain('"tag":"multi_select_static"');
  expect(formJson).toContain("submit_elicitation_form");
  expect(formJson).toContain('"form_action_type":"submit"');
  expect(formJson).not.toContain('"action_type"');

  // Missing required field returns warning toast and does NOT resolve yet.
  const incomplete = await f.controller.handleCardAction(
    { action: "submit_elicitation_form", projectId: "project-1", taskId, runId: "run-2", elicitationId: "ELI-FORM" },
    { formValue: { f_0: ["web"] } },
  );
  expect(incomplete.toast.type).toBe("warning");
  expect(f.resolved.some((r) => r.elicitationId === "ELI-FORM")).toBe(false);

  // Complete form submission resolves cleanly and updates card in place.
  const ctx = extractCardActionContext({
    context: { open_message_id: "om_form_1" },
    action: { value: {}, form_value: { f_0: ["web", "feishu"], f_1: "true" } },
  });
  const submitted = await f.controller.handleCardAction(
    { action: "submit_elicitation_form", projectId: "project-1", taskId, runId: "run-2", elicitationId: "ELI-FORM" },
    ctx,
  );
  expect(submitted.toast.type).toBe("success");
  expect(submitted.card?.type).toBe("elicitation");
  expect(f.resolved.at(-1)).toEqual({
    elicitationId: "ELI-FORM",
    response: { action: "accept", content: { targets: ["web", "feishu"], autoPush: true } },
  });

  // 3. URL mode elicitation renders link + accept_url_elicitation button and resolves with { action: "accept" }.
  const urlItem: PendingElicitationItem = {
    elicitationId: "ELI-URL",
    runId: "run-3",
    root: f.projectRoot,
    taskId,
    action: "turn",
    harness: "codex",
    mode: "url",
    url: "https://dash.cloudflare.com/oauth",
    serverName: "cloudflare",
    message: "请在浏览器中完成授权",
    fields: [],
    requestedAt: Date.now(),
  };
  f.pending.push(urlItem);
  f.emit({ type: "elicitation.pending", root: f.projectRoot, item: urlItem });
  await f.settle(6);
  const urlCard = renderFeishuCard(f.replies.at(-1)!.card!);
  const urlJson = JSON.stringify(urlCard);
  expect(urlJson).toContain("dash.cloudflare.com");
  expect(urlJson).toContain("accept_url_elicitation");
  const urlAccepted = await f.controller.handleCardAction({
    action: "accept_url_elicitation",
    projectId: "project-1",
    taskId,
    runId: "run-3",
    elicitationId: "ELI-URL",
  });
  expect(urlAccepted.toast.type).toBe("success");
  expect(f.resolved.at(-1)).toEqual({
    elicitationId: "ELI-URL",
    response: { action: "accept" },
  });

  // 4. Secret field submission redacts value in card summary.
  const secretItem: PendingElicitationItem = {
    elicitationId: "ELI-SECRET",
    runId: "run-4",
    root: f.projectRoot,
    taskId,
    action: "turn",
    harness: "codex",
    message: "输入部署密钥",
    fields: [{ key: "token", kind: "text", title: "API Token", required: true, secret: true }],
    requestedAt: Date.now(),
  };
  f.pending.push(secretItem);
  const secretRes = await f.controller.handleCardAction(
    { action: "submit_elicitation_form", projectId: "project-1", taskId, runId: "run-4", elicitationId: "ELI-SECRET" },
    { formValue: { f_0: "my-top-secret-token" } },
  );
  expect(secretRes.toast.type).toBe("success");
  expect(JSON.stringify(secretRes.card)).not.toContain("my-top-secret-token");
});

test("natural delivery guardrail opens DeliverConfirmCard without calling LLM, supports escape, async merge+push, and partial push retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-deliver-channel-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  process.env.MANGOSTEEN_HUB_DIR = dir;
  const { root } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = join(dir, "project");
  mkdirSync(projectRoot, { recursive: true });
  await initProject(projectRoot, { name: "DeliverProj" });

  const sent: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const patches: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const dispatches: string[] = [];
  const mergeCalls: Array<{ commitMessage?: string; push?: boolean }> = [];
  let pushRetryCalls = 0;
  let failPushOnce = true;

  const store = createChannelStore(null);
  const controller = createChannelController({
    general: { id: "__general__", name: "通用", root },
    projects: () => [{ id: "proj-1", name: "DeliverProj", root: projectRoot }],
    defaultWorkspace: () => ({ id: "proj-1", name: "DeliverProj", root: projectRoot }),
    store,
    send: async (msg) => {
      const id = `m-${sent.length + 1}`;
      sent.push({ id, msg });
      return id;
    },
    updateMessage: async (id, msg) => {
      patches.push({ id, msg });
      return true;
    },
    executor: {
      subscribe: () => () => {},
      dispatchTaskTurn: async (_r, _t, input) => {
        dispatches.push(input.text);
        return { kind: "dispatched", runId: `run-${dispatches.length}` };
      },
      getRuntimeSignalsForRoot: () => new Map(),
      cancelTaskRun: async () => false,
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    backend: {
      listTasks: async (ws, opts) => listTasks(ws.root, opts),
      readTask: async (ws, taskId) => readTaskState(ws.root, taskId),
      createTask: async (ws, input) => {
        const created = await (await import("../../src/core/engine.ts")).createTask(ws.root, {
          initialPrompt: input.initialPrompt,
          worktree: { enabled: input.useWorktree },
        });
        return { id: created.id };
      },
      dispatchTaskTurn: async (_ws, _taskId, input) => {
        dispatches.push(input.text);
        return { kind: "dispatched", runId: `run-${dispatches.length}` };
      },
      cancelTaskRun: async () => false,
      listPendingElicitations: async () => [],
      resolveElicitation: async () => {},
      getTaskDiff: async (_ws, taskId) => ({
        taskId,
        codeRoot: projectRoot,
        isWorktree: true,
        branch: "task/demo",
        baseBranch: "main",
        baseHead: "abc123",
        behindCommits: 0,
        hasOriginRemote: true,
        observation: {
          isGitRepo: true,
          head: "def456",
          fingerprint: "fp-1",
          dirty: false,
          files: [{ path: "src/a.ts", status: "M", staged: false, unstaged: false, additions: 10, deletions: 2 }],
          filesScope: "baseline-relative",
          diff: "+const x = 1;",
          diffBytes: 12,
          diffTruncated: false,
          diffStatus: "captured",
          diffReason: null,
          binaryFiles: [],
          omittedFiles: [],
          baselineRequested: "abc123",
          baselineHead: "abc123",
          baselineAvailable: true,
          commits: [],
          capturedAt: Date.now(),
        },
        diffStats: { additions: 10, deletions: 2, filesChanged: 1 },
        wipCheckpoints: [],
        remoteProvider: "github",
        remoteRepo: "acme/demo",
        suggestedCommitMessage: "feat: follow device theme",
        suggestedPrTitle: "feat: follow device theme",
      }),
      mergeTaskToMain: async (_ws, _taskId, opts = {}) => {
        mergeCalls.push({ commitMessage: opts.commitMessage, push: opts.push });
        const pushFailed = Boolean(opts.push && failPushOnce);
        failPushOnce = false;
        return {
          delivery: {
            deliveredAt: Date.now(),
            mode: "local_merge",
            commitHash: "deadbeef1234",
            shortHash: "deadbeef",
            commitMessage: opts.commitMessage,
            targetBranch: "main",
            filesCount: 1,
            pushedToRemote: !pushFailed,
            pushRemote: "origin",
            pushError: pushFailed ? "network timeout" : null,
          },
          cascadeResults: [],
        };
      },
      pushTaskDelivery: async () => {
        pushRetryCalls += 1;
        return {
          delivery: {
            deliveredAt: Date.now(),
            mode: "local_merge",
            commitHash: "deadbeef1234",
            shortHash: "deadbeef",
            targetBranch: "main",
            pushedToRemote: true,
            pushRemote: "origin",
            pushError: null,
          },
        };
      },
    },
    onTaskUpdated() {},
  });

  await controller.accept({ messageId: "d-1", text: "实现主题切换" });
  const taskId = listTasks(projectRoot)[0]!.id;
  expect(dispatches).toEqual(["实现主题切换"]);

  // Natural language "合并入主分支并提交推送" must NOT call LLM; it opens DeliverConfirmCard!
  await controller.accept({ messageId: "d-2", text: "合并入主分支并提交推送" });
  expect(dispatches).toEqual(["实现主题切换"]);
  const deliverMsg = sent.at(-1)!;
  expect(deliverMsg.msg.card?.type).toBe("deliver");
  if (deliverMsg.msg.card?.type === "deliver") {
    expect(deliverMsg.msg.card.phase).toBe("confirm");
    expect(deliverMsg.msg.card.hasOriginRemote).toBe(true);
    const rendered = renderFeishuCard(deliverMsg.msg.card);
    const renderedJson = JSON.stringify(rendered);
    expect(renderedJson).toContain("deliver_merge");
    expect(renderedJson).toContain("deliver_escape_chat");
    expect(renderedJson).toContain('"form_action_type":"submit"');
    expect(renderedJson).not.toContain('"action_type"');
    expect(
      formatFeishuApiError({ response: { status: 400, data: { code: 230099, msg: "Failed to create card content" } } }),
    ).toBe("HTTP 400 / 错误码 230099 / Failed to create card content");
    expect(formatFeishuApiError(new FeishuSendError(200621, "parse card json err"))).toBe(
      "错误码 200621 / parse card json err",
    );
  }

  // Click deliver_merge (push=true) with edited commitMessage -> immediate submitting card, async partial_push_failed patch.
  const mergeAction = await controller.handleCardAction(
    { action: "deliver_merge", taskId, projectId: "proj-1", push: "true" },
    { formValue: { commitMessage: "feat(theme): follow device" }, messageId: deliverMsg.id },
  );
  expect(mergeAction.card?.type).toBe("deliver");
  if (mergeAction.card?.type === "deliver") {
    expect(mergeAction.card.phase).toBe("submitting");
  }
  await new Promise((r) => setTimeout(r, 30));
  expect(mergeCalls).toEqual([{ commitMessage: "feat(theme): follow device", push: true }]);
  expect(store.state.focus).toBeNull();
  const partialPatch = patches.at(-1)!;
  expect(partialPatch.id).toBe(deliverMsg.id);
  expect(partialPatch.msg.card?.type).toBe("deliver");
  if (partialPatch.msg.card?.type === "deliver") {
    expect(partialPatch.msg.card.phase).toBe("partial_push_failed");
  }

  // Click deliver_push_retry -> retries push and patches card to succeeded!
  await controller.handleCardAction(
    { action: "deliver_push_retry", taskId, projectId: "proj-1" },
    { messageId: deliverMsg.id },
  );
  await new Promise((r) => setTimeout(r, 30));
  expect(pushRetryCalls).toBe(1);
  const retryCard = patches.at(-1)?.msg.card;
  expect(retryCard?.type).toBe("deliver");
  if (retryCard?.type === "deliver") {
    expect(retryCard.phase).toBe("succeeded");
  }

  controller.stop();
});

test("formats worktree paths, shell wrappers, Feishu links, pipeline.phase AutoCheck progress, and natural delivery intents cleanly", async () => {
  // 1. formatToolProgressLabel strips worktree prefix & shell wrapper, silences update_steps.
  const wtRoot = "/home/tsien/.mangosteen-hub/worktrees/7c60ef609507/task-b8b494391f";
  expect(
    formatToolProgressLabel({
      toolName: "read_file",
      category: "read",
      summary: `${wtRoot}/src/web/components/mangosteen/GlobalSettingsModal.tsx`,
    }, wtRoot).label,
  ).toBe("读取 src/…/mangosteen/GlobalSettingsModal.tsx");
  expect(
    formatToolProgressLabel({
      toolName: "exec",
      category: "bash",
      summary: "/usr/bin/zsh -lc 'bun test tests/web/theme.test.ts'",
    }).label,
  ).toBe("执行：bun test tests/web/theme.test.ts");
  expect(formatToolProgressLabel({ toolName: "update_steps" }).silent).toBe(true);

  // 2. summarizeToolInput preserves filename tail for >90-char absolute paths.
  const longPath = "/home/tsien/.mangosteen-hub/worktrees/7c60ef609507/task-b8b494391f/src/web/components/mangosteen/GlobalSettingsModal.tsx";
  const summarized = summarizeToolInput({ Path: longPath });
  expect(summarized.endsWith("GlobalSettingsModal.tsx")).toBe(true);
  expect(summarized.length).toBeLessThanOrEqual(90);

  // 3. sanitizeMarkdownForFeishu cleans local links while preserving https links.
  const cleaned = sanitizeMarkdownForFeishu(
    "见 [uiStore.ts](file:///home/tsien/.mangosteen-hub/worktrees/7c60ef609507/task-b8b494391f/src/web/stores/uiStore.ts#L266) 与 [文档](https://example.com/docs)",
    wtRoot,
  );
  expect(cleaned).toBe("见 `src/web/stores/uiStore.ts:266` 与 [文档](https://example.com/docs)");

  // 4. detectNaturalDeliveryIntent matches concise delivery requests without false positives.
  expect(detectNaturalDeliveryIntent("合并入主分支并提交推送")).toBe("merge");
  expect(detectNaturalDeliveryIntent("帮我提 PR")).toBe("pr");
  expect(detectNaturalDeliveryIntent("合并这两个组件并重构样式逻辑")).toBeNull();

  // 5. parseElicitationFormValues handles customFieldKey fallback cleanly and preserves multi-select selections + custom text.
  const customParsed = parseElicitationFormValues(
    [{
      key: "choice",
      kind: "single_select",
      title: "方案",
      required: true,
      options: [{ value: "a", label: "A" }],
      customFieldKey: "choice_custom",
    }],
    { f_0: "a", f_0_custom: "自定义方案" },
  );
  expect(customParsed).toEqual({ ok: true, response: { action: "accept", content: { choice_custom: "自定义方案" } } });

  const multiCustomParsed = parseElicitationFormValues(
    [{
      key: "opts",
      kind: "multi_select",
      title: "优化项",
      required: true,
      options: [{ value: "a", label: "A" }, { value: "b", label: "B" }],
      customFieldKey: "opts_custom",
      customReplacesSelection: true,
    }],
    { f_0: ["a", "b"], f_0_custom: "顺便加快捷键" },
  );
  expect(multiCustomParsed).toEqual({
    ok: true,
    response: { action: "accept", content: { opts: ["a", "b"], opts_custom: "顺便加快捷键" } },
  });

  // Empty MCP confirmation form supports text accept/decline cleanly.
  expect(parseElicitationAnswer([], "确认")).toEqual({ ok: true, response: { action: "accept", content: {} } });
  expect(parseElicitationAnswer([], "否")).toEqual({ ok: true, response: { action: "decline" } });

  // 6. pipeline.phase events drive a dedicated AutoCheck progress card and finalize with check details.
  const dir = mkdtempSync(join(tmpdir(), "mgs-checks-phase-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  process.env.MANGOSTEEN_HUB_DIR = dir;
  const { root } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = join(dir, "project");
  mkdirSync(projectRoot, { recursive: true });
  await initProject(projectRoot, { name: "PhaseProj" });

  const sent: ChannelOutboundMessage[] = [];
  const patches: ChannelOutboundMessage[] = [];
  const listeners = new Set<(ev: Record<string, unknown>) => void>();
  const controller = createChannelController({
    general: { id: "__general__", name: "通用", root },
    projects: () => [{ id: "p1", name: "PhaseProj", root: projectRoot }],
    defaultWorkspace: () => ({ id: "p1", name: "PhaseProj", root: projectRoot }),
    store: createChannelStore(null),
    progressThrottleMs: 1,
    send: async (m) => {
      sent.push(m);
      return `m-${sent.length}`;
    },
    updateMessage: async (_id, m) => {
      patches.push(m);
      return true;
    },
    executor: {
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "run-1" }),
      getRuntimeSignalsForRoot: () => new Map(),
      cancelTaskRun: async () => false,
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    onTaskUpdated() {},
  });

  await controller.accept({ messageId: "p-1", text: "改点代码" });
  const taskId = listTasks(projectRoot)[0]!.id;
  for (const fn of listeners) {
    fn({ type: "pipeline.phase", root: projectRoot, taskId, sourceRunId: "run-1", phase: "checks", checkName: "Typecheck" });
  }
  await new Promise((r) => setTimeout(r, 25));
  expect(sent.some((m) => m.card?.type === "progress" && m.card.kind === "checks" && m.card.stageText.includes("Typecheck"))).toBe(true);

  await recordTaskChecks(projectRoot, taskId, {
    id: "chk-1",
    ranAt: Date.now(),
    codeTreeHash: "h1",
    allPassed: true,
    results: [
      { id: "r1", checkId: "typecheck", name: "Typecheck", command: "bun run typecheck", passed: true, exitCode: 0, timedOut: false, durationMs: 2100, outputPreview: "", logPath: "checks/r1.log", ranAt: Date.now() },
    ],
  });
  for (const fn of listeners) {
    fn({ type: "pipeline.phase", root: projectRoot, taskId, sourceRunId: "run-1", phase: null });
  }
  await new Promise((r) => setTimeout(r, 30));
  expect(patches.some((m) => m.card?.type === "progress" && m.card.kind === "checks" && m.card.phase === "succeeded" && m.card.stageText.includes("Typecheck"))).toBe(true);

  controller.stop();
});

test("hardens Feishu delivery receipts, busy guards, explicit false hasOriginRemote, PR body preservation, sibling cascade updates, and Plan card polish", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-review-fixes-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  process.env.MANGOSTEEN_HUB_DIR = dir;
  const { root } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = join(dir, "project");
  mkdirSync(projectRoot, { recursive: true });
  await initProject(projectRoot, { name: "HardenedFeishuProj" });

  const sent: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const patches: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const updatedEvents: Array<{ root: string; id: string; projectUpdated?: boolean }> = [];
  const prCalls: Array<{ commitMessage?: string; prTitle?: string; prBody?: string }> = [];
  const busyIds = new Set<string>();
  let diffHasOriginRemote: boolean | undefined = false;
  let diffIsWorktree = true;

  const store = createChannelStore(null);
  const controller = createChannelController({
    general: { id: "__general__", name: "通用", root },
    projects: () => [{ id: "proj-1", name: "HardenedFeishuProj", root: projectRoot }],
    defaultWorkspace: () => ({ id: "proj-1", name: "HardenedFeishuProj", root: projectRoot }),
    store,
    send: async (msg) => {
      const id = `m-${sent.length + 1}`;
      sent.push({ id, msg });
      return id;
    },
    updateMessage: async (id, msg) => {
      patches.push({ id, msg });
      return true;
    },
    executor: {
      subscribe: () => () => {},
      dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "r-1" }),
      getRuntimeSignalsForRoot: () => {
        const map = new Map<string, { isRunning: boolean; waitingElicitationCount: number }>();
        for (const id of busyIds) map.set(id, { isRunning: true, waitingElicitationCount: 0 });
        return map;
      },
      isTaskBusy: (_r, id) => busyIds.has(id),
      getActiveTaskIdsForRoot: () => new Set(["task-active-sib"]),
      cancelTaskRun: async () => false,
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    backend: {
      listTasks: async (ws) =>
        listTasks(ws.root).map((t) =>
          busyIds.has(t.id) ? { ...t, isRunning: true, derivedStatus: "running" as const } : t,
        ),
      readTask: async (ws, id) => readTaskState(ws.root, id),
      readTaskPlan: async () => "# 方案\n\n## 步骤一\n内容",
      setTaskMode: async (ws, id, mode) => {
        await updateTaskMeta(ws.root, id, { mode });
      },
      createTask: async (ws, input) => {
        const { createTask: createCore } = await import("../../src/core/engine.ts");
        const created = await createCore(ws.root, {
          initialPrompt: input.initialPrompt,
          ...(input.mode ? { mode: input.mode } : {}),
          worktree: { enabled: true, path: join(dir, "wt", String(Date.now())), branch: "mgs/t1", baseBranch: "main" },
        });
        return { id: created.id };
      },
      dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "r-1" }),
      cancelTaskRun: async () => false,
      listPendingElicitations: async () => [],
      resolveElicitation: async () => {},
      listSkills: async () => [],
      getTaskDiff: async (_ws, taskId) => ({
        taskId,
        codeRoot: projectRoot,
        isWorktree: diffIsWorktree,
        branch: "mgs/t1",
        baseBranch: "main",
        baseHead: "11111111",
        behindCommits: 0,
        hasOriginRemote: diffHasOriginRemote,
        observation: {
          isGitRepo: true,
          head: "22222222",
          fingerprint: "fp-1",
          dirty: false,
          files: [{ path: "src/theme.ts", status: "M", staged: false, unstaged: false, additions: 10, deletions: 2 }],
          filesScope: "baseline-relative",
          diff: "+theme",
          diffBytes: 6,
          diffTruncated: false,
          diffStatus: "captured",
          diffReason: null,
          binaryFiles: [],
          omittedFiles: [],
          baselineRequested: "11111111",
          baselineHead: "11111111",
          baselineAvailable: true,
          commits: [],
          capturedAt: Date.now(),
        },
        diffStats: { additions: 10, deletions: 2, filesChanged: 1 },
        wipCheckpoints: [],
        remoteProvider: "github",
        remoteRepo: "acme/mangosteen",
        suggestedCommitMessage: "feat: follow device",
        suggestedPrTitle: "feat: follow device",
      }),
      mergeTaskToMain: async (_ws, _taskId, opts) => ({
        delivery: {
          deliveredAt: Date.now(),
          mode: "local_merge",
          commitHash: "1234567890abcdef",
          shortHash: "12345678",
          commitMessage: opts?.commitMessage ?? "feat: follow device",
          targetBranch: "main",
          filesCount: 1,
        },
        cascadeResults: [
          { taskId: "task-cascaded-sib", status: "synced", behindCount: 0 },
        ],
      }),
      createTaskPr: async (_ws, _taskId, opts) => {
        prCalls.push({ commitMessage: opts?.commitMessage, prTitle: opts?.prTitle, prBody: opts?.prBody });
        return {
          delivery: { deliveredAt: Date.now(), mode: "pr", filesCount: 1 },
          pr: {
            provider: "github",
            repo: "acme/mangosteen",
            number: 88,
            url: "https://github.com/acme/mangosteen/pull/88",
            title: opts?.prTitle ?? "feat",
            headBranch: "mgs/t1",
            baseBranch: "main",
            state: "open",
            lastSyncedAt: Date.now(),
          },
        };
      },
      syncWorktreeWithMain: async () => ({ synced: true, conflict: false, message: "ok" }),
    },
    onTaskUpdated: (ev) => updatedEvents.push(ev),
  });

  // 1. /plan task shows " · Plan" in /tasks list & PlanCard exit/enter refreshes card in place!
  await controller.accept({ messageId: "rf-1", text: "/plan 设计新方案" });
  const planTaskId = listTasks(projectRoot)[0]!.id;
  await controller.accept({ messageId: "rf-2", text: "/tasks" });
  const tasksReply = sent.at(-1)!.msg;
  expect(tasksReply.text).toContain(" · Plan");
  expect(JSON.stringify(renderFeishuCard(tasksReply.card!))).toContain(" · Plan");

  const exitPlanRes = await controller.handleCardAction({
    action: "exit_plan_mode",
    taskId: planTaskId,
    projectId: "proj-1",
    origin: "plan",
  });
  expect(exitPlanRes.card?.type).toBe("plan");
  if (exitPlanRes.card?.type === "plan") {
    expect(exitPlanRes.card.mode).toBe("auto");
    expect(renderFeishuCard(exitPlanRes.card).header.template).toBe("blue");
  }

  // 2. Running task rejects /deliver, /sync, deliver_merge, and deliver_pr cleanly.
  busyIds.add(planTaskId);
  await controller.accept({ messageId: "rf-3", text: "/deliver" });
  expect(sent.at(-1)!.msg.text).toContain("正在运行中");
  await controller.accept({ messageId: "rf-4", text: "/sync" });
  expect(sent.at(-1)!.msg.text).toContain("正在运行中");
  const busyMergeToast = await controller.handleCardAction({
    action: "deliver_merge",
    taskId: planTaskId,
    projectId: "proj-1",
  });
  expect(busyMergeToast.toast.type).toBe("warning");
  expect(busyMergeToast.card).toBeUndefined();
  busyIds.delete(planTaskId);

  // 3. Explicit hasOriginRemote: false is NOT overridden by remoteProvider: "github".
  await controller.accept({ messageId: "rf-5", text: "/deliver" });
  const confirmCard = sent.at(-1)!.msg.card!;
  expect(confirmCard.type).toBe("deliver");
  if (confirmCard.type === "deliver") {
    expect(confirmCard.phase).toBe("confirm");
    expect(confirmCard.hasOriginRemote).toBe(false);
    const renderedJson = JSON.stringify(renderFeishuCard(confirmCard));
    expect(renderedJson).not.toContain("合入并推送 origin");
    expect(renderedJson).toContain("确认合入主干");
  }

  // 4. deliver_pr passes structured prBody on new PR, then omits prBody when updating an existing open PR!
  await controller.handleCardAction(
    { action: "deliver_pr", taskId: planTaskId, projectId: "proj-1" },
    { messageId: sent.at(-1)!.id, formValue: { commitMessage: "feat: create new pr" } },
  );
  await new Promise((r) => setTimeout(r, 30));
  expect(prCalls).toHaveLength(1);
  expect(prCalls[0]!.prBody).toContain("## 变更");
  expect(prCalls[0]!.prBody).toContain("src/theme.ts");

  await recordTaskDelivery(projectRoot, planTaskId, {
    deliveredAt: Date.now(),
    mode: "pr",
    filesCount: 1,
    pr: {
      provider: "github",
      repo: "acme/mangosteen",
      number: 88,
      url: "https://github.com/acme/mangosteen/pull/88",
      title: "feat: create new pr",
      headBranch: "mgs/t1",
      baseBranch: "main",
      state: "open",
      lastSyncedAt: Date.now(),
    },
  });
  await controller.handleCardAction(
    { action: "deliver_pr", taskId: planTaskId, projectId: "proj-1" },
    { messageId: sent.at(-1)!.id, formValue: { commitMessage: "feat: update open pr title" } },
  );
  await new Promise((r) => setTimeout(r, 30));
  expect(prCalls).toHaveLength(2);
  expect(prCalls[1]!.prBody).toBeUndefined();

  // 5. Local deliver_merge broadcasts projectUpdated: true + cascaded & active sibling task updates!
  updatedEvents.length = 0;
  await controller.handleCardAction(
    { action: "deliver_merge", taskId: planTaskId, projectId: "proj-1", push: "false" },
    { messageId: sent.at(-1)!.id, formValue: { commitMessage: "feat: merge locally" } },
  );
  await new Promise((r) => setTimeout(r, 30));
  expect(updatedEvents.some((e) => e.id === planTaskId && e.projectUpdated === true)).toBe(true);
  expect(updatedEvents.some((e) => e.id === "task-cascaded-sib")).toBe(true);
  expect(updatedEvents.some((e) => e.id === "task-active-sib")).toBe(true);
  // And since hasOriginRemote === false, done card does NOT offer canPushAfterMerge!
  const doneMergeCard = patches.at(-1)?.msg.card;
  if (doneMergeCard?.type === "deliver") {
    expect(doneMergeCard.canPushAfterMerge).toBe(false);
  }

  // 6. Released worktree with open PR & closed merged PR render read-only succeeded PR receipts, NOT confirm forms!
  const lastBotMsgId = sent.at(-1)!.id;
  diffIsWorktree = false;
  await updateTaskMeta(projectRoot, planTaskId, { worktree: { enabled: true, path: null, branch: "mgs/t1", baseBranch: "main" } });
  await controller.accept({ messageId: "rf-6", parentId: lastBotMsgId, text: "/deliver" });
  const releasedPrCard = sent.at(-1)!.msg.card!;
  expect(releasedPrCard?.type).toBe("deliver");
  if (releasedPrCard.type === "deliver") {
    expect(releasedPrCard.phase).toBe("succeeded");
    expect(releasedPrCard.canSyncPr).toBe(true);
    expect(releasedPrCard.statusMessage).toContain("Worktree 已释放");
  }

  await recordTaskDelivery(
    projectRoot,
    planTaskId,
    {
      deliveredAt: Date.now(),
      mode: "pr",
      filesCount: 1,
      pr: {
        provider: "github",
        repo: "acme/mangosteen",
        number: 88,
        url: "https://github.com/acme/mangosteen/pull/88",
        title: "feat: merged pr",
        headBranch: "mgs/t1",
        baseBranch: "main",
        state: "merged",
        lastSyncedAt: Date.now(),
      },
    },
    { closeTask: true, clearWorktree: true },
  );
  await controller.accept({ messageId: "rf-7", parentId: lastBotMsgId, text: "/deliver" });
  const mergedPrCard = sent.at(-1)!.msg.card!;
  if (mergedPrCard.type === "deliver") {
    expect(mergedPrCard.phase).toBe("succeeded");
    expect(mergedPrCard.canSyncPr).toBe(false);
    expect(mergedPrCard.statusMessage).toContain("PR #88 已合并");
    expect(JSON.stringify(renderFeishuCard(mergedPrCard))).not.toContain("deliver_sync_pr");
  }

  // 7. Mobile button rows use flex_mode="flow", budget max width per row (never 4 buttons jammed on 1 non-wrapping line),
  //    and remote workspace tags avoid ugly double brackets "[[wsl] ...]".
  const statusRendered = renderFeishuCard({
    type: "status",
    projectId: "proj-1",
    workspaceName: "workbench",
    taskId: planTaskId,
    title: "跟随设备选项",
    status: "review_concern",
    isRunning: false,
    isFocus: true,
    isGeneral: false,
    queuedCount: 0,
    pendingElicitations: 0,
    modelLabel: "agy / gemini-4-neon (high)",
    reviewModelLabel: "自动异构推荐",
  });
  const statusColumnSets = statusRendered.body.elements.filter((el) => el.tag === "column_set");
  expect(statusColumnSets.length).toBeGreaterThanOrEqual(3);
  for (const row of statusColumnSets) {
    expect(row.flex_mode).toBe("flow");
    expect((row.columns as unknown[]).length).toBeLessThanOrEqual(3);
  }

  const tasksRendered = renderFeishuCard({
    type: "tasks",
    items: [
      {
        index: 4,
        projectId: "wsl::deepmarketing",
        taskId: "task-remote-1",
        workspaceName: "[wsl] deepmarketing",
        title: "拉取最新代码",
        status: "checks_failed",
        isRunning: false,
        isFocus: false,
      },
    ],
  });
  const tasksJson = JSON.stringify(tasksRendered);
  expect(tasksJson).toContain("[wsl · deepmarke…]");
  expect(tasksJson).not.toContain("[[wsl]");

  controller.stop();
});

test("warns when main repo is dirty and guides Feishu delivery toward PR on confirm and failed merge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-ch-dirty-main-"));
  const generalRoot = join(dir, "general");
  const projectRoot = join(dir, "repo");
  mkdirSync(generalRoot, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  await initProject(projectRoot);
  const store = createChannelStore(null);
  const sent: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const patches: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  let seq = 0;

  const controller = createChannelController({
    general: { id: "__general__", name: "通用", root: generalRoot },
    projects: () => [{ id: "proj-1", name: "demo", root: projectRoot }],
    defaultWorkspace: () => ({ id: "proj-1", name: "demo", root: projectRoot }),
    store,
    send: async (msg) => {
      const id = `om_dm_${++seq}`;
      sent.push({ id, msg });
      return id;
    },
    updateMessage: async (id, msg) => {
      patches.push({ id, msg });
      return true;
    },
    executor: {
      subscribe: () => () => {},
      dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "run-1" }),
      getRuntimeSignalsForRoot: () => new Map(),
      cancelTaskRun: async () => false,
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    backend: {
      listTasks: async (ws, opts) => listTasks(ws.root, opts),
      readTask: async (ws, taskId) => readTaskState(ws.root, taskId),
      createTask: async (ws, input) => {
        const created = await (await import("../../src/core/engine.ts")).createTask(ws.root, {
          initialPrompt: input.initialPrompt,
          worktree: { enabled: input.useWorktree },
        });
        return { id: created.id };
      },
      dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "run-1" }),
      cancelTaskRun: async () => false,
      listPendingElicitations: async () => [],
      resolveElicitation: async () => {},
      getTaskDiff: async (_ws, taskId) => ({
        taskId,
        codeRoot: projectRoot,
        isWorktree: true,
        branch: "task/dirty-main",
        baseBranch: "main",
        baseHead: "abc123",
        behindCommits: 0,
        mainDirty: true,
        mainDirtyFilesCount: 3,
        hasOriginRemote: true,
        observation: {
          isGitRepo: true,
          head: "def456",
          fingerprint: "fp-dirty",
          dirty: false,
          files: [{ path: "src/a.ts", status: "M", staged: false, unstaged: false, additions: 5, deletions: 1 }],
          filesScope: "baseline-relative",
          diff: "+const a = 1;",
          diffBytes: 13,
          diffTruncated: false,
          diffStatus: "captured",
          diffReason: null,
          binaryFiles: [],
          omittedFiles: [],
          baselineRequested: "abc123",
          baselineHead: "abc123",
          baselineAvailable: true,
          commits: [],
          capturedAt: Date.now(),
        },
        diffStats: { additions: 5, deletions: 1, filesChanged: 1 },
        wipCheckpoints: [],
        remoteProvider: "github",
        remoteRepo: "acme/demo",
        suggestedCommitMessage: "feat: dirty main guidance",
        suggestedPrTitle: "feat: dirty main guidance",
      }),
      mergeTaskToMain: async () => {
        throw new MangosteenError("conflict", "主仓库工作区存在未提交改动，请先清理或暂存主仓库后再合入");
      },
    },
    onTaskUpdated() {},
  });

  await controller.accept({ messageId: "dm-1", text: "实现功能" });
  const taskId = listTasks(projectRoot)[0]!.id;

  // 1. Clicking "去交付" (open_deliver without explicit mode) auto-promotes PR and shows dirty-main warning.
  await controller.handleCardAction({ action: "open_deliver", taskId, projectId: "proj-1" });
  await new Promise((r) => setTimeout(r, 30));
  const confirmMsg = sent.at(-1)!;
  expect(confirmMsg.msg.card?.type).toBe("deliver");
  if (confirmMsg.msg.card?.type === "deliver") {
    expect(confirmMsg.msg.card.mode).toBe("pr");
    expect(confirmMsg.msg.card.mainDirty).toBe(true);
    expect(confirmMsg.msg.card.mainDirtyFilesCount).toBe(3);
    const rendered = renderFeishuCard(confirmMsg.msg.card);
    const json = JSON.stringify(rendered);
    expect(json).toContain("主仓库工作区存在 3 个未提交改动");
    expect(json).toContain("推送并创建 PR");
    expect(json.indexOf("推送并创建 PR")).toBeLessThan(json.indexOf("合入并推送 origin"));
  }

  // 2. If user still clicks local merge with an edited commit message and it fails due to dirty main,
  //    failed card guides directly to PR and reopening PR preserves the edited commit message.
  await controller.handleCardAction(
    { action: "deliver_merge", taskId, projectId: "proj-1", push: "false" },
    { messageId: confirmMsg.id, formValue: { commitMessage: "feat: custom edited commit" } },
  );
  await new Promise((r) => setTimeout(r, 30));
  const failPatch = patches.at(-1)!;
  expect(failPatch.msg.card?.type).toBe("deliver");
  if (failPatch.msg.card?.type === "deliver") {
    expect(failPatch.msg.card.phase).toBe("failed");
    expect(failPatch.msg.card.mainDirtyDetected).toBe(true);
    expect(failPatch.msg.card.remoteProvider).toBe("github");
    expect(failPatch.msg.card.hasOriginRemote).toBe(true);
    const failJson = JSON.stringify(renderFeishuCard(failPatch.msg.card));
    expect(failJson).toContain("改为推送并创建 PR");
    expect(failJson).toContain('"mode":"pr"');
    expect(failJson).toContain('"preserveCommit":"true"');
  }

  await controller.handleCardAction({
    action: "open_deliver",
    taskId,
    projectId: "proj-1",
    mode: "pr",
    preserveCommit: "true",
  });
  await new Promise((r) => setTimeout(r, 30));
  const reopenedPrMsg = sent.at(-1)!;
  expect(reopenedPrMsg.msg.card?.type).toBe("deliver");
  if (reopenedPrMsg.msg.card?.type === "deliver") {
    expect(reopenedPrMsg.msg.card.mode).toBe("pr");
    expect(reopenedPrMsg.msg.card.commitMessage).toBe("feat: custom edited commit");
  }

  // 3. When origin remote is absent (hasOriginRemote=false), dirty main must NOT recommend PR even if remoteProvider is set.
  const noOriginConfirm = renderFeishuCard({
    type: "deliver",
    projectId: "proj-1",
    workspaceName: "demo",
    taskId,
    title: "实现功能",
    phase: "confirm",
    mode: "merge",
    filesChanged: 1,
    additions: 5,
    deletions: 1,
    mainDirty: true,
    mainDirtyFilesCount: 2,
    hasOriginRemote: false,
    remoteProvider: "github",
    remoteRepo: "acme/demo",
    commitMessage: "feat: no origin",
  });
  const noOriginConfirmJson = JSON.stringify(noOriginConfirm);
  expect(noOriginConfirmJson).toContain("请先提交或暂存主仓库后再合入");
  expect(noOriginConfirmJson).not.toContain("建议改走「推送并创建 PR」");
  expect(noOriginConfirmJson.indexOf("确认合入主干")).toBeLessThan(noOriginConfirmJson.indexOf("推送并创建 PR"));

  const noOriginFailed = renderFeishuCard({
    type: "deliver",
    projectId: "proj-1",
    workspaceName: "demo",
    taskId,
    title: "实现功能",
    phase: "failed",
    mode: "merge",
    filesChanged: 1,
    additions: 5,
    deletions: 1,
    mainDirtyDetected: true,
    hasOriginRemote: false,
    remoteProvider: "github",
    remoteRepo: "acme/demo",
    commitMessage: "feat: no origin",
    statusMessage: "❌ 主仓库工作区存在未提交改动",
  });
  expect(JSON.stringify(noOriginFailed)).not.toContain("改为推送并创建 PR");

  controller.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("returns immediate loading cards for deliver_suggest and deliver_sync_main and recovers cleanly on error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-ch-deliver-loading-"));
  const generalRoot = join(dir, "general");
  const projectRoot = join(dir, "repo");
  mkdirSync(generalRoot, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  await initProject(projectRoot);
  const store = createChannelStore(null);
  const sent: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const patches: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  let seq = 0;
  let failSuggest = false;

  const controller = createChannelController({
    general: { id: "__general__", name: "通用", root: generalRoot },
    projects: () => [{ id: "proj-1", name: "demo", root: projectRoot }],
    defaultWorkspace: () => ({ id: "proj-1", name: "demo", root: projectRoot }),
    store,
    send: async (msg) => {
      const id = `om_dl_${++seq}`;
      sent.push({ id, msg });
      return id;
    },
    updateMessage: async (id, msg) => {
      patches.push({ id, msg });
      return true;
    },
    executor: {
      subscribe: () => () => {},
      dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "run-1" }),
      getRuntimeSignalsForRoot: () => new Map(),
      cancelTaskRun: async () => false,
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    backend: {
      listTasks: async (ws, opts) => listTasks(ws.root, opts),
      readTask: async (ws, taskId) => readTaskState(ws.root, taskId),
      createTask: async (ws, input) => {
        const created = await (await import("../../src/core/engine.ts")).createTask(ws.root, {
          initialPrompt: input.initialPrompt,
          worktree: { enabled: input.useWorktree },
        });
        return { id: created.id };
      },
      dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "run-1" }),
      cancelTaskRun: async () => false,
      listPendingElicitations: async () => [],
      resolveElicitation: async () => {},
      getTaskDiff: async (_ws, taskId) => ({
        taskId,
        codeRoot: projectRoot,
        isWorktree: true,
        branch: "task/loading",
        baseBranch: "main",
        baseHead: "abc123",
        behindCommits: 2,
        mainDirty: false,
        mainDirtyFilesCount: 0,
        hasOriginRemote: true,
        observation: {
          isGitRepo: true,
          head: "def456",
          fingerprint: "fp-loading",
          dirty: false,
          files: [{ path: "src/a.ts", status: "M", staged: false, unstaged: false, additions: 3, deletions: 1 }],
          filesScope: "baseline-relative",
          diff: "+const a = 1;",
          diffBytes: 13,
          diffTruncated: false,
          diffStatus: "captured",
          diffReason: null,
          binaryFiles: [],
          omittedFiles: [],
          baselineRequested: "abc123",
          baselineHead: "abc123",
          baselineAvailable: true,
          commits: [],
          capturedAt: Date.now(),
        },
        diffStats: { additions: 3, deletions: 1, filesChanged: 1 },
        wipCheckpoints: [],
        remoteProvider: "github",
        remoteRepo: "acme/demo",
        suggestedCommitMessage: "feat: fallback title",
        suggestedPrTitle: "feat: fallback title",
      }),
      suggestDelivery: async () => {
        if (failSuggest) throw new MangosteenError("execution_failed", "模型超时");
        return {
          subject: "feat: ai generated title",
          body: "",
          prBody: "## 变更\n- src/a.ts",
          source: "model",
          fingerprint: "fp-loading",
        };
      },
      syncWorktreeWithMain: async () => {
        throw new MangosteenError("execution_failed", "同步主干失败：模拟 git 错误");
      },
    },
    onTaskUpdated() {},
  });

  await controller.accept({ messageId: "dl-1", text: "测试 loading" });
  const taskId = listTasks(projectRoot)[0]!.id;

  // 1. deliver_suggest immediately returns a loading card with submittingTitle and no misleading "0 个文件".
  const suggestRes = await controller.handleCardAction(
    { action: "deliver_suggest", taskId, projectId: "proj-1", mode: "pr" },
    { messageId: "om_card_1" },
  );
  expect(suggestRes.card?.type).toBe("deliver");
  if (suggestRes.card?.type === "deliver") {
    expect(suggestRes.card.phase).toBe("submitting");
    expect(suggestRes.card.submittingTitle).toBe("正在生成提交信息…");
    const loadingJson = JSON.stringify(renderFeishuCard(suggestRes.card));
    expect(loadingJson).toContain("正在生成提交信息…");
    expect(loadingJson).not.toContain("0 个文件");
  }
  await new Promise((r) => setTimeout(r, 30));
  const suggestDonePatch = patches.at(-1)!;
  expect(suggestDonePatch.id).toBe("om_card_1");
  expect(suggestDonePatch.msg.card?.type).toBe("deliver");
  if (suggestDonePatch.msg.card?.type === "deliver") {
    expect(suggestDonePatch.msg.card.phase).toBe("confirm");
    expect(suggestDonePatch.msg.card.commitMessage).toBe("feat: ai generated title");
    expect(suggestDonePatch.msg.card.suggestedByAi).toBe(true);
  }

  // 2. deliver_suggest failure restores the confirm card with warning hint instead of staying stuck.
  failSuggest = true;
  await controller.handleCardAction(
    { action: "deliver_suggest", taskId, projectId: "proj-1", mode: "pr" },
    { messageId: "om_card_1" },
  );
  await new Promise((r) => setTimeout(r, 30));
  const suggestErrPatch = patches.at(-1)!;
  expect(suggestErrPatch.msg.card?.type).toBe("deliver");
  if (suggestErrPatch.msg.card?.type === "deliver") {
    expect(suggestErrPatch.msg.card.phase).toBe("confirm");
    expect(suggestErrPatch.msg.card.naturalIntentHint).toContain("模型超时");
  }

  // 3. deliver_sync_main immediately returns a syncing loading card and patches to failed on error.
  const syncRes = await controller.handleCardAction(
    { action: "deliver_sync_main", taskId, projectId: "proj-1", mode: "merge" },
    { messageId: "om_card_2" },
  );
  expect(syncRes.card?.type).toBe("deliver");
  if (syncRes.card?.type === "deliver") {
    expect(syncRes.card.phase).toBe("submitting");
    expect(syncRes.card.submittingTitle).toBe("正在同步最新主干…");
  }
  await new Promise((r) => setTimeout(r, 30));
  const syncErrPatch = patches.at(-1)!;
  expect(syncErrPatch.id).toBe("om_card_2");
  expect(syncErrPatch.msg.card?.type).toBe("deliver");
  if (syncErrPatch.msg.card?.type === "deliver") {
    expect(syncErrPatch.msg.card.phase).toBe("failed");
    expect(syncErrPatch.msg.card.statusMessage).toContain("模拟 git 错误");
  }

  controller.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("Feishu delivery supports attach branch commit and uses targetWorktreeDirty instead of raw mainDirty for cross-branch tasks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-ch-multibranch-"));
  const generalRoot = join(dir, "general");
  const projectRoot = join(dir, "repo");
  mkdirSync(generalRoot, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  await initProject(projectRoot, { name: "MultiBranchRepo" });
  const store = createChannelStore(null);
  const sent: Array<{ msg: ChannelOutboundMessage; id: string }> = [];
  const patches: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const commitCalls: Array<{ taskId: string; commitMessage?: string; push?: boolean }> = [];
  const pushCalls: Array<{ taskId: string; expectedCommitHash?: string }> = [];
  let diffBranchMode: "attach" | "spawn" = "attach";
  let diffHasChanges = true;

  const controller = createChannelController({
    general: { id: "__general__", name: "通用", root: generalRoot },
    projects: () => [{ id: "proj-1", name: "MultiBranchRepo", root: projectRoot }],
    defaultWorkspace: () => ({ id: "proj-1", name: "MultiBranchRepo", root: projectRoot }),
    store,
    send: async (msg) => {
      const id = `om_mb_${sent.length + 1}`;
      sent.push({ msg, id });
      return id;
    },
    updateMessage: async (id, msg) => {
      patches.push({ id, msg });
      return true;
    },
    executor: {
      subscribe: () => () => {},
      dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "r-1" }),
      getRuntimeSignalsForRoot: () => new Map(),
      cancelTaskRun: async () => false,
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    backend: {
      listTasks: async (ws, opts) => listTasks(ws.root, opts),
      readTask: async (ws, taskId) => {
        const st = readTaskState(ws.root, taskId);
        return {
          ...st,
          worktree: {
            ...st.worktree,
            enabled: true,
            branchMode: diffBranchMode,
            branch: diffBranchMode === "attach" ? "feat/existing" : "task/release-fix",
            baseBranch: diffBranchMode === "attach" ? "main" : "release",
            path: join(dir, "wt"),
          },
        };
      },
      createTask: async (ws, input) => {
        const created = await (await import("../../src/core/engine.ts")).createTask(ws.root, {
          initialPrompt: input.initialPrompt,
          worktree: { enabled: true },
        });
        return { id: created.id };
      },
      dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "r-1" }),
      cancelTaskRun: async () => false,
      listPendingElicitations: async () => [],
      resolveElicitation: async () => {},
      getTaskDiff: async (_ws, taskId) => ({
        taskId,
        codeRoot: projectRoot,
        isWorktree: true,
        branchMode: diffBranchMode,
        branch: diffBranchMode === "attach" ? "feat/existing" : "task/release-fix",
        baseBranch: diffBranchMode === "attach" ? "main" : "release",
        baseHead: "abc123",
        behindCommits: 0,
        mainDirty: true,
        mainDirtyFilesCount: 5,
        targetBranchCheckedOutIn: "none",
        targetWorktreeDirty: false,
        targetWorktreeDirtyFilesCount: 0,
        hasOriginRemote: true,
        observation: {
          isGitRepo: true,
          head: "def456",
          fingerprint: "fp-mb",
          dirty: false,
          files: [{ path: "src/x.ts", status: "M", staged: false, unstaged: false, additions: 2, deletions: 0 }],
          filesScope: "baseline-relative",
          diff: "+export const x = 1;",
          diffBytes: 20,
          diffTruncated: false,
          diffStatus: "captured",
          diffReason: null,
          binaryFiles: [],
          omittedFiles: [],
          baselineRequested: "abc123",
          baselineHead: "abc123",
          baselineAvailable: true,
          commits: [],
          capturedAt: Date.now(),
        },
        diffStats: diffHasChanges ? { additions: 2, deletions: 0, filesChanged: 1 } : { additions: 0, deletions: 0, filesChanged: 0 },
        wipCheckpoints: [],
        remoteProvider: "github",
        remoteRepo: "acme/demo",
        suggestedCommitMessage: "feat: attach work",
        suggestedPrTitle: "feat: attach work",
      }),
      commitTaskAttachedBranch: async (_ws, taskId, opts) => {
        commitCalls.push({ taskId, commitMessage: opts?.commitMessage, push: opts?.push });
        return {
          delivery: {
            mode: "branch_commit",
            deliveredAt: Date.now(),
            targetBranch: "feat/existing",
            commitHash: "abcdef123456",
            shortHash: "abcdef12",
            commitMessage: opts?.commitMessage,
            filesCount: 1,
            pushedToRemote: opts?.push === true,
          },
        };
      },
      pushTaskDelivery: async (_ws, taskId, opts) => {
        pushCalls.push({ taskId, expectedCommitHash: opts?.expectedCommitHash });
        return {
          delivery: {
            mode: "branch_commit",
            deliveredAt: Date.now(),
            targetBranch: "feat/existing",
            commitHash: opts?.expectedCommitHash ?? "abcdef123456",
            shortHash: (opts?.expectedCommitHash ?? "abcdef123456").slice(0, 8),
            pushedToRemote: true,
            pushRemote: "origin",
          },
        };
      },
    },
    onTaskUpdated() {},
  });

  await controller.accept({ messageId: "mb-1", text: "续写分支任务" });
  const taskId = listTasks(projectRoot)[0]!.id;

  // 1. Attach task opens deliver card in "commit" mode with deliver_commit action and NO false mainDirty warning
  await controller.accept({ messageId: "mb-2", text: "/deliver" });
  const attachMsg = sent.at(-1)!;
  expect(attachMsg.msg.card?.type).toBe("deliver");
  if (attachMsg.msg.card?.type === "deliver") {
    expect(attachMsg.msg.card.mode).toBe("commit");
    expect(attachMsg.msg.card.mainDirty).toBeUndefined();
    const cardJson = JSON.stringify(renderFeishuCard(attachMsg.msg.card));
    expect(cardJson).toContain("deliver_commit");
    expect(cardJson).toContain("提交并推送 origin");
  }

  // Click deliver_commit -> invokes commitTaskAttachedBranch
  await controller.handleCardAction(
    { action: "deliver_commit", taskId, projectId: "proj-1", push: "false" },
    { messageId: attachMsg.id, formValue: { commitMessage: "feat: commit attach" } },
  );
  await new Promise((r) => setTimeout(r, 30));
  expect(commitCalls).toEqual([{ taskId, commitMessage: "feat: commit attach", push: false }]);

  // 2. Cross-branch spawn task targeting `release` (targetWorktreeDirty=false despite mainDirty=true)
  diffBranchMode = "spawn";
  await controller.accept({ messageId: "mb-2b", text: `/use ${taskId}` });
  await controller.accept({ messageId: "mb-3", text: "/deliver" });
  const crossMsg = sent.at(-1)!;
  expect(crossMsg.msg.card?.type).toBe("deliver");
  if (crossMsg.msg.card?.type === "deliver") {
    expect(crossMsg.msg.card.mode).toBe("merge");
    expect(crossMsg.msg.card.targetWorktreeDirty).toBeUndefined();
    const cardJson = JSON.stringify(renderFeishuCard(crossMsg.msg.card));
    expect(cardJson).toContain("仅合入release");
    expect(cardJson).not.toContain("未提交改动");
  }

  // 3. Staged attach commit with failed push: shows retry receipt when clean, but opens fresh delivery card when new edits exist
  await recordTaskDelivery(projectRoot, taskId, {
    deliveredAt: Date.now(),
    mode: "branch_commit",
    commitHash: "abcdef123456",
    shortHash: "abcdef12",
    commitMessage: "feat: milestone 1",
    targetBranch: "feat/existing",
    filesCount: 1,
    pushedToRemote: false,
    pushRemote: "origin",
    pushError: "remote rejected",
  });
  await updateTaskMeta(projectRoot, taskId, {
    worktree: {
      enabled: true,
      branchMode: "attach",
      branch: "feat/existing",
      baseBranch: "main",
      baseHead: "abcdef123456",
      path: projectRoot,
    },
  });
  diffBranchMode = "attach";
  // When no new edits exist after failed push -> shows partial_push_failed receipt with commitHash bound on retry button
  diffHasChanges = false;
  await controller.accept({ messageId: "mb-4a", text: "/deliver" });
  const retryReceipt = sent.at(-1)!;
  expect(retryReceipt.msg.card?.type).toBe("deliver");
  if (retryReceipt.msg.card?.type === "deliver") {
    expect(retryReceipt.msg.card.phase).toBe("partial_push_failed");
    expect(retryReceipt.msg.card.mode).toBe("commit");
    expect(retryReceipt.msg.card.commitHash).toBe("abcdef123456");
    const retryCardJson = JSON.stringify(renderFeishuCard(retryReceipt.msg.card));
    expect(retryCardJson).toContain('"commitHash":"abcdef123456"');
  }
  // Clicking stale retry button with an outdated commitHash is rejected immediately without calling pushTaskDelivery!
  const staleRetry = await controller.handleCardAction({
    action: "deliver_push_retry",
    taskId,
    projectId: "proj-1",
    commitHash: "000000000000",
  });
  expect(staleRetry.toast?.content).toContain("交付提交已过期");
  expect(pushCalls).toEqual([]);

  // Clean local-only staged branch commit (no pushError, worktree kept, 0 new changes) -> shows receipt with push button!
  await recordTaskDelivery(projectRoot, taskId, {
    deliveredAt: Date.now(),
    mode: "branch_commit",
    commitHash: "abcdef123456",
    shortHash: "abcdef12",
    commitMessage: "feat: local staged milestone",
    targetBranch: "feat/existing",
    filesCount: 1,
  });
  await controller.accept({ messageId: "mb-4b", text: "/deliver" });
  const localStagedReceipt = sent.at(-1)!;
  expect(localStagedReceipt.msg.card?.type).toBe("deliver");
  if (localStagedReceipt.msg.card?.type === "deliver") {
    expect(localStagedReceipt.msg.card.phase).toBe("succeeded");
    expect(localStagedReceipt.msg.card.mode).toBe("commit");
    expect(localStagedReceipt.msg.card.canPushAfterMerge).toBe(true);
    expect(localStagedReceipt.msg.card.commitHash).toBe("abcdef123456");
    expect(localStagedReceipt.msg.card.statusMessage).toContain("Worktree 已保留");
  }
  // Clicking with matching commitHash forwards expectedCommitHash to backend.pushTaskDelivery
  await controller.handleCardAction(
    { action: "deliver_push_retry", taskId, projectId: "proj-1", commitHash: "abcdef123456" },
    { messageId: localStagedReceipt.id },
  );
  await new Promise((r) => setTimeout(r, 30));
  expect(pushCalls).toEqual([{ taskId, expectedCommitHash: "abcdef123456" }]);

  // Once new edits land in the open worktree -> opens fresh confirm card instead of stuck retry-only receipt
  diffHasChanges = true;
  await controller.accept({ messageId: "mb-4", text: "/deliver" });
  const freshAfterFail = sent.at(-1)!;
  expect(freshAfterFail.msg.card?.type).toBe("deliver");
  if (freshAfterFail.msg.card?.type === "deliver") {
    expect(freshAfterFail.msg.card.phase).toBe("confirm");
    expect(freshAfterFail.msg.card.mode).toBe("commit");
  }

  controller.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("router parses /promote and /to commands", () => {
  expect(parseChannelText("/promote")).toEqual({ type: "promote", target: null, prompt: "" });
  expect(parseChannelText("/promote project-1")).toEqual({ type: "promote", target: "project-1", prompt: "" });
  expect(parseChannelText("/promote project-1 按这个方案开始实现")).toEqual({
    type: "promote",
    target: "project-1",
    prompt: "按这个方案开始实现",
  });
  expect(parseChannelText("/to 2 先写单测")).toEqual({
    type: "promote",
    target: "2",
    prompt: "先写单测",
  });
});

test("general conversation cards expose promote button and Scheme A promote flow works end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-channel-promote-"));
  process.env.MANGOSTEEN_HUB_DIR = dir;
  const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = join(dir, "repo-a");
  mkdirSync(projectRoot, { recursive: true });
  await initProject(projectRoot);

  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const sent: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const patched: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const dispatches: Array<{ root: string; taskId: string; text: string }> = [];
  const store = createChannelStore(join(dir, "feishu.json"));
  const general = { id: "__general__", name: "通用会话", root: generalRoot };
  const project = { id: "proj-a", name: "工作台", root: projectRoot };

  const controller = createChannelController({
    general,
    projects: () => [project],
    store,
    executor: {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async dispatchTaskTurn(base, taskId, { text }) {
        dispatches.push({ root: base, taskId, text });
        const runId = `run-${dispatches.length}`;
        await appendTaskMessage(base, taskId, { role: "assistant", text: `完成：${text}`, runId });
        listeners.forEach((l) => l({ type: "run.ended", root: base, taskId, run: { id: runId, status: "succeeded", action: "turn" } }));
        return { kind: "dispatched", runId };
      },
      getRuntimeSignalsForRoot: () => new Map(),
      async cancelTaskRun() {
        return true;
      },
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    async send(msg) {
      const id = `msg-${sent.length + 1}`;
      sent.push({ id, msg });
      return id;
    },
    async updateMessage(messageId, msg) {
      patched.push({ id: messageId, msg });
      return true;
    },
    onTaskUpdated() {},
  });

  try {
    // 1. Start a general conversation -> result card exposes 「转入项目」 button
    await controller.accept({ messageId: "p-1", text: "帮我设计缓存淘汰方案" });
    await Bun.sleep(25);
    const generalTaskId = store.state.focus!.taskId;
    const resultEntry = sent.find((item) => item.msg.card?.type === "result");
    expect(resultEntry?.msg.card?.type).toBe("result");
    if (resultEntry?.msg.card?.type === "result") {
      expect(resultEntry.msg.card.isGeneral).toBe(true);
      const resultJson = JSON.stringify(renderFeishuCard(resultEntry.msg.card));
      expect(resultJson).toContain('"action":"open_promote"');
      expect(resultJson).toContain("转入项目");
    }

    // Save a plan.md on the general task -> /status and /plan show 「转入项目」
    await saveTaskPlan(generalRoot, generalTaskId, "# 缓存方案\n\n使用 LRU 缓存。");
    await controller.accept({ messageId: "p-2", text: "/status" });
    const statusCard = sent.at(-1)!.msg.card;
    expect(statusCard?.type).toBe("status");
    if (statusCard?.type === "status") {
      const statusJson = JSON.stringify(renderFeishuCard(statusCard));
      expect(statusJson).toContain('"action":"open_promote"');
      expect(statusJson).not.toContain('"action":"open_deliver"');
    }

    await controller.accept({ messageId: "p-3", text: "/plan show" });
    const planCard = sent.at(-1)!.msg.card;
    expect(planCard?.type).toBe("plan");
    if (planCard?.type === "plan") {
      const planJson = JSON.stringify(renderFeishuCard(planCard));
      expect(planJson).toContain('"action":"open_promote"');
      expect(planJson).not.toContain('"action":"approve_plan"');
    }

    // 2. Click 「转入项目」 button -> opens Scheme A selection card with project rows & carryover summary
    const openRes = await controller.handleCardAction({
      action: "open_promote",
      taskId: generalTaskId,
      projectId: "__general__",
    });
    expect(openRes.toast.type).toBe("info");
    await Bun.sleep(25);
    const promoteEntry = sent.at(-1)!;
    expect(promoteEntry.msg.card?.type).toBe("promote");
    if (promoteEntry.msg.card?.type === "promote") {
      expect(promoteEntry.msg.card.phase).toBe("select");
      expect(promoteEntry.msg.card.closeSource).toBe(true);
      expect(promoteEntry.msg.card.carrySummary).toContain("方案文档 plan.md");
      expect(promoteEntry.msg.card.carrySummary).toContain("讨论交接摘要");
      const selectJson = JSON.stringify(renderFeishuCard(promoteEntry.msg.card));
      expect(selectJson).toContain('"action":"promote_to_project"');
      expect(selectJson).toContain('"targetProjectId":"proj-a"');
      expect(selectJson).toContain("原会话：转入后归档");
    }

    // 3. Toggle archive preference in place
    const toggledOff = await controller.handleCardAction({
      action: "toggle_promote_close",
      taskId: generalTaskId,
      projectId: "__general__",
      closeSource: "false",
    });
    expect(toggledOff.card?.type).toBe("promote");
    if (toggledOff.card?.type === "promote") {
      expect(toggledOff.card.closeSource).toBe(false);
    }

    // 4. Click 「转入」 button -> immediately shows submitting card, then patches to succeeded & switches focus
    const submitRes = await controller.handleCardAction(
      {
        action: "promote_to_project",
        taskId: generalTaskId,
        projectId: "__general__",
        targetProjectId: "proj-a",
        closeSource: "true",
      },
      { messageId: promoteEntry.id },
    );
    expect(submitRes.card?.type).toBe("promote");
    if (submitRes.card?.type === "promote") {
      expect(submitRes.card.phase).toBe("submitting");
    }

    // Wait for async promote + in-place patch of the promote card
    const deadline = Date.now() + 3000;
    while (
      !patched.some((item) => item.id === promoteEntry.id && item.msg.card?.type === "promote") &&
      Date.now() < deadline
    ) {
      await Bun.sleep(10);
    }
    const promotePatch = patched.find((item) => item.id === promoteEntry.id && item.msg.card?.type === "promote");
    expect(promotePatch).toBeDefined();

    const patchedCard = promotePatch!.msg.card;
    expect(patchedCard?.type).toBe("promote");
    if (patchedCard?.type === "promote") {
      expect(patchedCard.phase).toBe("succeeded");
      expect(patchedCard.targetProjectId).toBe("proj-a");
      expect(patchedCard.targetHasPlan).toBe(true);
      const okJson = JSON.stringify(renderFeishuCard(patchedCard));
      expect(okJson).toContain('"action":"approve_plan"');
      expect(okJson).toContain('"action":"open_plan"');
    }

    // Focus switched to new project task & card message id re-bound to target task
    const newFocus = store.state.focus!;
    expect(newFocus.root).toBe(projectRoot);
    expect(newFocus.taskId).not.toBe(generalTaskId);
    expect(store.lookupMessage(promoteEntry.id)?.taskId).toBe(newFocus.taskId);
    expect(store.lookupMessage(promoteEntry.id)?.root).toBe(projectRoot);

    // Target task inherited plan.md and compactedSummary; source general task is closed with promotedTo
    expect(readTaskPlanMarkdown(projectRoot, newFocus.taskId)).toContain("使用 LRU 缓存");
    const targetState = readTaskState(projectRoot, newFocus.taskId);
    expect(targetState.compactedSummary).toContain("Inherited from general conversation");
    const sourceState = readTaskState(generalRoot, generalTaskId);
    expect(sourceState.status).toBe("closed");
    expect(sourceState.promotedTo?.[0]?.projectId).toBe("proj-a");
    expect(sourceState.promotedTo?.[0]?.taskId).toBe(newFocus.taskId);

    // Subsequent plain message continues in the new project task seamlessly
    await controller.accept({ messageId: "p-4", text: "开始写代码" });
    await Bun.sleep(25);
    expect(dispatches.at(-1)).toEqual({ root: projectRoot, taskId: newFocus.taskId, text: "开始写代码" });

    // Running /promote on a project task explains it already belongs to a project
    await controller.accept({ messageId: "p-5", text: "/promote" });
    expect(sent.at(-1)!.msg.text).toContain("已属于项目");
  } finally {
    controller.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/promote <project> <prompt> promotes directly and dispatches initial prompt, and >8 projects falls back to select_static form", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-channel-promote-cmd-"));
  process.env.MANGOSTEEN_HUB_DIR = dir;
  const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = join(dir, "repo-b");
  mkdirSync(projectRoot, { recursive: true });
  await initProject(projectRoot);

  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const sent: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const dispatches: Array<{ root: string; taskId: string; text: string }> = [];
  const store = createChannelStore(join(dir, "feishu.json"));
  const general = { id: "__general__", name: "通用会话", root: generalRoot };
  const project = { id: "proj-b", name: "后端服务", root: projectRoot };

  const controller = createChannelController({
    general,
    projects: () => [project],
    store,
    executor: {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async dispatchTaskTurn(base, taskId, { text }) {
        dispatches.push({ root: base, taskId, text });
        const runId = `run-${dispatches.length}`;
        await appendTaskMessage(base, taskId, { role: "assistant", text: `完成：${text}`, runId });
        listeners.forEach((l) => l({ type: "run.ended", root: base, taskId, run: { id: runId, status: "succeeded", action: "turn" } }));
        return { kind: "dispatched", runId };
      },
      getRuntimeSignalsForRoot: () => new Map(),
      async cancelTaskRun() {
        return true;
      },
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    async send(msg) {
      const id = `msg-${sent.length + 1}`;
      sent.push({ id, msg });
      return id;
    },
    onTaskUpdated() {},
  });

  try {
    await controller.accept({ messageId: "pc-1", text: "先讨论一下限流策略" });
    await Bun.sleep(25);
    const generalTaskId = store.state.focus!.taskId;

    // Direct slash command with target name and initial prompt
    await controller.accept({ messageId: "pc-2", text: "/promote 后端服务 按讨论结果实现令牌桶" });
    await Bun.sleep(30);

    const newFocus = store.state.focus!;
    expect(newFocus.root).toBe(projectRoot);
    expect(newFocus.taskId).not.toBe(generalTaskId);
    const okCard = sent.find((s) => s.msg.card?.type === "promote" && s.msg.card.phase === "succeeded");
    expect(okCard).toBeDefined();
    expect(dispatches.at(-1)).toEqual({
      root: projectRoot,
      taskId: newFocus.taskId,
      text: "按讨论结果实现令牌桶",
    });

    // Render >8 projects fallback card (select_static form)
    const manyProjectsCard = renderFeishuCard({
      type: "promote",
      sourceProjectId: "__general__",
      sourceTaskId: generalTaskId,
      workspaceName: "通用会话",
      title: "限流讨论",
      phase: "select",
      closeSource: true,
      projects: Array.from({ length: 10 }, (_, idx) => ({
        index: idx + 1,
        id: `p-${idx + 1}`,
        name: `项目 ${idx + 1}`,
        online: idx !== 9,
      })),
    });
    const manyJson = JSON.stringify(manyProjectsCard);
    expect(manyJson).toContain('"tag":"select_static"');
    expect(manyJson).toContain('"action":"promote_to_project_form"');
    expect(manyJson).toContain("已隐藏 1 个离线节点项目");
    expect(manyJson).not.toContain('"value":"p-10"');

    // Submitting form without selecting a project warns instead of failing
    const missingSelection = await controller.handleCardAction(
      { action: "promote_to_project_form", taskId: generalTaskId, projectId: "__general__" },
      { formValue: {} },
    );
    expect(missingSelection.toast.type).toBe("warning");

    // Cancel action updates card to cancelled phase
    const cancelled = await controller.handleCardAction({
      action: "promote_cancel",
      taskId: generalTaskId,
      projectId: "__general__",
    });
    expect(cancelled.card?.type).toBe("promote");
    if (cancelled.card?.type === "promote") {
      expect(cancelled.card.phase).toBe("cancelled");
    }
  } finally {
    controller.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/promote forwards inbound image resources using original Feishu messageId for both text+image and image-only turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-channel-promote-img-"));
  process.env.MANGOSTEEN_HUB_DIR = dir;
  const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = join(dir, "repo-ui");
  mkdirSync(projectRoot, { recursive: true });
  await initProject(projectRoot);

  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const sent: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const downloads: Array<{ messageId: string; key: string; type: string }> = [];
  const dispatches: Array<{ root: string; taskId: string; text: string; attachmentCount: number }> = [];
  const store = createChannelStore(join(dir, "feishu.json"));
  const general = { id: "__general__", name: "通用会话", root: generalRoot };
  const project = { id: "proj-ui", name: "前端界面", root: projectRoot };

  const controller = createChannelController({
    general,
    projects: () => [project],
    store,
    executor: {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async dispatchTaskTurn(base, taskId, { text, attachments }) {
        dispatches.push({ root: base, taskId, text, attachmentCount: attachments?.length ?? 0 });
        const runId = `run-${dispatches.length}`;
        await appendTaskMessage(base, taskId, { role: "assistant", text: `完成：${text}`, runId });
        listeners.forEach((l) => l({ type: "run.ended", root: base, taskId, run: { id: runId, status: "succeeded", action: "turn" } }));
        return { kind: "dispatched", runId };
      },
      getRuntimeSignalsForRoot: () => new Map(),
      async cancelTaskRun() {
        return true;
      },
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    async send(msg) {
      const id = `msg-${sent.length + 1}`;
      sent.push({ id, msg });
      return id;
    },
    async downloadResource(messageId, resource) {
      downloads.push({ messageId, key: resource.key, type: resource.type });
      return TINY_PNG;
    },
    onTaskUpdated() {},
  });

  try {
    // Case 1: /promote <project> <text> + image attachment
    await controller.accept({ messageId: "om_gen_1", text: "聊聊登录页样式" });
    await Bun.sleep(25);
    await controller.accept({
      messageId: "om_promote_text_img",
      text: "/promote proj-ui 按图修改界面",
      resources: [{ type: "image", key: "img_ref_1" }],
    });
    await Bun.sleep(30);

    const focus1 = store.state.focus!;
    expect(focus1.root).toBe(projectRoot);
    expect(downloads).toEqual([{ messageId: "om_promote_text_img", key: "img_ref_1", type: "image" }]);
    expect(dispatches.at(-1)).toEqual({
      root: projectRoot,
      taskId: focus1.taskId,
      text: "按图修改界面",
      attachmentCount: 1,
    });

    // Case 2: /promote <project> with image only (no extra prompt text)
    await controller.accept({ messageId: "om_new_gen", text: "/new" });
    await controller.accept({ messageId: "om_gen_2", text: "再讨论一个图标改版" });
    await Bun.sleep(25);
    await controller.accept({
      messageId: "om_promote_img_only",
      text: "/promote proj-ui",
      resources: [{ type: "image", key: "img_ref_2" }],
    });
    await Bun.sleep(30);

    const focus2 = store.state.focus!;
    expect(focus2.root).toBe(projectRoot);
    expect(focus2.taskId).not.toBe(focus1.taskId);
    expect(downloads.at(-1)).toEqual({ messageId: "om_promote_img_only", key: "img_ref_2", type: "image" });
    expect(dispatches.at(-1)).toEqual({
      root: projectRoot,
      taskId: focus2.taskId,
      text: "请查看图片附件并回复",
      attachmentCount: 1,
    });
  } finally {
    controller.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/promote does not report promotion failure if reply fails after promotion succeeds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgs-channel-promote-reply-err-"));
  process.env.MANGOSTEEN_HUB_DIR = dir;
  const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = join(dir, "repo-reply-err");
  mkdirSync(projectRoot, { recursive: true });
  await initProject(projectRoot);

  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const sent: Array<{ id: string; msg: ChannelOutboundMessage }> = [];
  const dispatches: Array<{ root: string; taskId: string; text: string }> = [];
  const store = createChannelStore(join(dir, "feishu.json"));
  const general = { id: "__general__", name: "通用会话", root: generalRoot };
  const project = { id: "proj-reply-err", name: "后端", root: projectRoot };
  let failedPromoteCardOnce = false;

  const controller = createChannelController({
    general,
    projects: () => [project],
    store,
    executor: {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async dispatchTaskTurn(base, taskId, { text }) {
        dispatches.push({ root: base, taskId, text });
        const runId = `run-${dispatches.length}`;
        await appendTaskMessage(base, taskId, { role: "assistant", text: `完成：${text}`, runId });
        listeners.forEach((l) => l({ type: "run.ended", root: base, taskId, run: { id: runId, status: "succeeded", action: "turn" } }));
        return { kind: "dispatched", runId };
      },
      getRuntimeSignalsForRoot: () => new Map(),
      async cancelTaskRun() {
        return true;
      },
      listPendingElicitations: () => [],
      resolveElicitation: () => ({}) as never,
    },
    async send(msg) {
      if (!failedPromoteCardOnce && msg.card?.type === "promote" && msg.card.phase === "succeeded") {
        failedPromoteCardOnce = true;
        throw new Error("transient send failure");
      }
      const id = `msg-${sent.length + 1}`;
      sent.push({ id, msg });
      return id;
    },
    onTaskUpdated() {},
  });

  try {
    await controller.accept({ messageId: "pe-1", text: "先聊一下重试机制" });
    await Bun.sleep(25);
    const generalTaskId = store.state.focus!.taskId;

    await controller.accept({ messageId: "pe-2", text: "/promote proj-reply-err 补上退避重试" });
    await Bun.sleep(30);

    expect(failedPromoteCardOnce).toBe(true);
    expect(store.state.focus?.root).toBe(projectRoot);
    expect(store.state.focus?.taskId).not.toBe(generalTaskId);
    expect(dispatches.at(-1)).toEqual({
      root: projectRoot,
      taskId: store.state.focus!.taskId,
      text: "补上退避重试",
    });
    expect(sent.some((item) => item.msg.text.includes("转入项目失败"))).toBe(false);
  } finally {
    controller.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
