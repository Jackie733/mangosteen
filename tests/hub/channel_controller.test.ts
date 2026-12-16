import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendTaskMessage, ensureGeneralWorkspaceInitializedSync, initProject, listTasks, readTaskState } from "../../src/core/engine.ts";
import type { AttachmentMeta, ElicitationResponsePayload, ModelTarget, PendingElicitationItem } from "../../src/core/types.ts";
import type { ChannelCardPayload } from "../../src/hub/channels/cards.ts";
import { createChannelStore } from "../../src/hub/channels/channel_store.ts";
import { createChannelController, type ChannelModelOption, type InboundResource } from "../../src/hub/channels/controller.ts";
import {
  enableCardFrameDispatch,
  extractCardActionValue,
  toInboundMessage,
  toMenuInboundMessage,
  type FeishuBotMenuEvent,
  type FeishuCardActionEvent,
  type FeishuReceiveEvent,
  type FeishuWsDataFrame,
} from "../../src/hub/channels/feishu.ts";
import { renderFeishuCard } from "../../src/hub/channels/feishu_cards.ts";
import { parseElicitationAnswer } from "../../src/hub/channels/format.ts";
import { parseChannelText } from "../../src/hub/channels/router.ts";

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
  const controller = createChannelController({
    general,
    projects: () => [project],
    defaultWorkspace: () => (options.defaultToProject ? project : general),
    ...(options.models ? { listModels: () => options.models! } : {}),
    store: createChannelStore(statePath),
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
    directory, root, projectRoot, statePath, replies, dispatches, cancellations, pending, resolved, emit, listeners, send, settle,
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
