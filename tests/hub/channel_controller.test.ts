import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendTaskMessage, ensureGeneralWorkspaceInitializedSync, initProject, listTasks, readTaskState } from "../../src/core/engine.ts";
import type { ElicitationResponsePayload, PendingElicitationItem } from "../../src/core/types.ts";
import { createChannelStore } from "../../src/hub/channels/channel_store.ts";
import { createChannelController } from "../../src/hub/channels/controller.ts";
import { toInboundMessage, type FeishuReceiveEvent } from "../../src/hub/channels/feishu.ts";
import { parseElicitationAnswer } from "../../src/hub/channels/format.ts";
import { parseChannelText } from "../../src/hub/channels/router.ts";

const originalHubDir = process.env.MANGOSTEEN_HUB_DIR;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  if (originalHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = originalHubDir;
});

function fixture(options: { directory?: string } = {}) {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), "mgs-channel-"));
  process.env.MANGOSTEEN_HUB_DIR = directory;
  const { root } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = join(directory, "project");
  mkdirSync(projectRoot, { recursive: true });
  const statePath = join(directory, "channels", "feishu.json");
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const replies: Array<{ id: string; text: string }> = [];
  const dispatches: Array<{ taskId: string; text: string }> = [];
  const cancellations: string[] = [];
  const pending: PendingElicitationItem[] = [];
  const resolved: Array<{ elicitationId: string; response: ElicitationResponsePayload }> = [];
  const emit = (event: Record<string, unknown>) => listeners.forEach((listener) => listener(event));
  let queueNext = false;
  let focusChanges = 0;
  const controller = createChannelController({
    general: { id: "__general__", name: "通用", root },
    projects: () => [{ id: "project-1", name: "项目一", root: projectRoot }],
    store: createChannelStore(statePath),
    executor: {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async dispatchTaskTurn(base, taskId, { text }) {
        dispatches.push({ taskId, text });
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
    async send(text) {
      const id = `bot-${replies.length + 1}`;
      replies.push({ id, text });
      return id;
    },
    onTaskUpdated() {},
    onFocusChange: () => focusChanges++,
  });
  cleanups.push(() => controller.stop());
  if (!options.directory) cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

  let seq = 0;
  async function send(text: string, extra: { parentId?: string; messageId?: string } = {}) {
    await controller.accept({ messageId: extra.messageId ?? `in-${++seq}`, text, ...(extra.parentId ? { parentId: extra.parentId } : {}) });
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
  expect(parseChannelText("/bogus x")).toEqual({ type: "unknown_command", command: "bogus" });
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

test("feishu adapter only accepts the owner's private text", () => {
  const event = (overrides: { openId?: string; chatType?: string; type?: string; text?: string }) => ({
    sender: { sender_type: "user", sender_id: { open_id: overrides.openId ?? "ou_owner" } },
    message: {
      message_id: "m", chat_id: "c", chat_type: overrides.chatType ?? "p2p", message_type: overrides.type ?? "text",
      create_time: "0", content: JSON.stringify({ text: overrides.text ?? "hi" }), parent_id: "p",
    },
  }) as unknown as FeishuReceiveEvent;
  expect(toInboundMessage(event({}), "ou_owner")).toEqual({ messageId: "m", text: "hi", parentId: "p" });
  expect(toInboundMessage(event({ openId: "ou_other" }), "ou_owner")).toBeUndefined();
  expect(toInboundMessage(event({ chatType: "group" }), "ou_owner")).toBeUndefined();
  expect(toInboundMessage(event({ type: "image" }), "ou_owner")).toBeUndefined();
  expect(toInboundMessage(event({ text: "  " }), "ou_owner")).toBeUndefined();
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
