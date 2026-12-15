import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendTaskMessage, ensureGeneralWorkspaceInitializedSync, initProject, listTasks, readTaskState } from "../../src/core/engine.ts";
import { createFeishuMessageHandler } from "../../src/hub/feishu_bot.ts";

const originalHubDir = process.env.MANGOSTEEN_HUB_DIR;
let cleanup: (() => void) | undefined;

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  if (originalHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = originalHubDir;
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "mgs-feishu-"));
  process.env.MANGOSTEEN_HUB_DIR = directory;
  const { root } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = join(directory, "project");
  mkdirSync(projectRoot);
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const replies: string[] = [];
  const dispatches: string[] = [];
  const cancellations: string[] = [];
  const emit = (event: Record<string, unknown>) => listeners.forEach((listener) => listener(event));
  const bot = createFeishuMessageHandler({
    openId: "ou_owner",
    general: { id: "__general__", name: "通用会话", root },
    projects: () => [{ id: "project-1", name: "项目一", root: projectRoot }],
    executor: {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async dispatchTaskTurn(base, taskId, { text }) {
        dispatches.push(text);
        if (text === "queued") return { kind: "queued", queuedId: "queued-1" };
        const runId = `run-${dispatches.length}`;
        await appendTaskMessage(base, taskId, { role: "assistant", text: "任务回复", runId });
        emit({ type: "run.ended", root: base, taskId, run: { id: runId, status: "succeeded" } });
        return { kind: "dispatched", runId };
      },
      getRuntimeSignalsForRoot: () => new Map(),
      async cancelTaskRun(_base, taskId) {
        cancellations.push(taskId);
        return true;
      },
    },
    async send(_chatId, text) {
      replies.push(text);
      return `reply-${replies.length}`;
    },
    onTaskUpdated() {},
  });
  cleanup = () => {
    bot.stop();
    rmSync(directory, { recursive: true, force: true });
  };

  function send(messageId: string, text: string, options: { openId?: string; chatType?: string; parent?: string } = {}) {
    bot.accept({
      sender: { sender_type: "user", sender_id: { open_id: options.openId ?? "ou_owner" } },
      message: {
        message_id: messageId,
        chat_id: "oc_chat",
        chat_type: options.chatType ?? "p2p",
        message_type: "text",
        create_time: String(Date.now()),
        content: JSON.stringify({ text }),
        parent_id: options.parent,
      },
    });
  }
  async function waitForReplies(count: number) {
    const deadline = Date.now() + 2000;
    while (replies.length < count && Date.now() < deadline) await Bun.sleep(10);
    expect(replies).toHaveLength(count);
  }

  return { root, projectRoot, replies, dispatches, cancellations, send, emit, listeners, waitForReplies };
}

test("only accepts the allowed user's private text, deduplicates events and continues a quoted task", async () => {
  const { root, replies, dispatches, send, listeners, waitForReplies } = fixture();
  send("other", "ignore", { openId: "ou_other" });
  send("group", "ignore", { chatType: "group" });
  send("accepted", "你好");
  send("accepted", "重复事件");
  await waitForReplies(2);
  expect(dispatches).toEqual(["你好"]);
  const [task] = listTasks(root);
  expect(replies).toEqual([`已启动 · ${task!.id}`, `${task!.id}\n任务回复`]);

  send("next", "继续", { parent: "reply-2" });
  await waitForReplies(4);
  expect(dispatches).toEqual(["你好", "继续"]);
  expect(listTasks(root)).toHaveLength(1);
  expect(listeners.size).toBe(0);
});

test("returns the queued turn result and stops by explicit task ID", async () => {
  const { root, replies, cancellations, send, emit, listeners, waitForReplies } = fixture();
  send("queued", "queued");
  await waitForReplies(1);
  const taskId = listTasks(root)[0]!.id;
  expect(replies[0]).toBe(`已排队 · ${taskId}`);
  emit({ type: "run.ended", root, taskId, run: { id: "unrelated", status: "succeeded" } });
  emit({ type: "run.started", root, taskId, queuedTurnId: "queued-1", run: { id: "run-queued" } });
  emit({ type: "run.ended", root, taskId, run: { id: "run-queued", status: "failed" }, ephemeral: true });
  emit({ type: "run.started", root, taskId, run: { id: "run-retry", parentRunId: "run-queued" } });
  await appendTaskMessage(root, taskId, { role: "assistant", text: "排队回复", runId: "run-retry" });
  emit({ type: "run.ended", root, taskId, run: { id: "run-retry", status: "succeeded" } });
  await waitForReplies(2);
  expect(replies[1]).toBe(`${taskId}\n排队回复`);
  expect(listeners.size).toBe(0);

  send("stop", `/stop ${taskId}`);
  await waitForReplies(3);
  expect(cancellations).toEqual([taskId]);
  expect(replies[2]).toBe(`已请求停止 · ${taskId}`);
});

test("creates a worktree-enabled task only in the named registered project", async () => {
  const { root, projectRoot, replies, dispatches, send, waitForReplies } = fixture();
  await initProject(projectRoot, { privacyMode: "tracked" });
  send("unknown-project", "/new missing 需求");
  await waitForReplies(1);
  expect(dispatches).toHaveLength(0);

  send("new-task", "/new project-1 实现需求");
  await waitForReplies(3);
  expect(listTasks(root)).toHaveLength(0);
  const [task] = listTasks(projectRoot);
  expect(readTaskState(projectRoot, task!.id).worktree.enabled).toBe(true);
  expect(dispatches).toEqual(["实现需求"]);

  send("tasks", "/tasks project-1");
  await waitForReplies(4);
  expect(replies[3]).toContain(`${task!.id} · 项目一 · 实现需求`);
});
