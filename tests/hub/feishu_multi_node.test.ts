import { describe, expect, test } from "bun:test";
import { MangosteenError } from "../../src/core/errors.ts";
import { createChannelStore } from "../../src/hub/channels/channel_store.ts";
import {
  createChannelController,
  type ChannelWorkspace,
} from "../../src/hub/channels/controller.ts";
import {
  createHubChannelBackend,
  type ChannelWorkspaceBackend,
} from "../../src/hub/channels/workspace_backend.ts";
import type { AgentRunRecord, TaskState, TaskSummary } from "../../src/core/types.ts";

describe("Feishu ChannelController multi-node dispatch", () => {
  test("lists remote projects with [node] prefix, dispatches to online remote node, and reports offline nodes cleanly", async () => {
    const store = createChannelStore(null);
    const sent: Array<{ text: string; card?: unknown }> = [];
    const eventListeners = new Set<(ev: Record<string, unknown>) => void>();

    const remoteTasks = new Map<string, TaskState>();
    let remoteDispatched: Array<{ taskId: string; text: string }> = [];
    let simulateTransientReadError = false;

    const workspaces: ChannelWorkspace[] = [
      { id: "wsl::app-11223344", name: "app", root: "/home/wsl/app", nodeId: "wsl", nodeName: "WSL", online: true },
      { id: "off::sleep-99887766", name: "sleep", root: "/home/off/sleep", nodeId: "off", nodeName: "WinOff", online: false },
    ];

    const backend: ChannelWorkspaceBackend = {
      async listTasks(ws) {
        if (ws.nodeId !== "wsl") return [];
        const items: TaskSummary[] = [];
        for (const state of remoteTasks.values()) {
          items.push({
            id: state.id,
            title: state.title,
            status: state.status,
            tier: "standard",
            branch: null,
            worktreePath: null,
            hasPlan: false,
            messageCount: state.messages.length,
            queuedCount: 0,
            checksAllPassed: null,
            reviewVerdict: null,
            hasDelivery: false,
            attentionReason: null,
            derivedStatus: "idle",
            isRunning: false,
            waitingElicitationCount: 0,
            updatedAt: state.updatedAt,
            createdAt: state.createdAt,
            diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
          });
        }
        return items;
      },
      async readTask(_ws, taskId) {
        if (simulateTransientReadError) {
          throw new MangosteenError("node_unreachable", "远端节点请求超时");
        }
        return remoteTasks.get(taskId) ?? null;
      },
      async createTask(_ws, input) {
        const id = "task-wsl101";
        const now = Date.now();
        remoteTasks.set(id, {
          schemaVersion: 7,
          id,
          title: input.initialPrompt,
          status: "open",
          mode: "auto",
          createdAt: now,
          updatedAt: now,
          messages: [],
          runs: [],
          queuedTurns: [],
          worktree: { enabled: input.useWorktree, branch: null, path: null, baseBranch: null, baseHead: null, cleaned: false },
        } as unknown as TaskState);
        return { id };
      },
      async dispatchTaskTurn(_ws, taskId, input) {
        remoteDispatched.push({ taskId, text: input.text });
        const state = remoteTasks.get(taskId);
        if (state) {
          state.messages.push({
            id: "msg-a1",
            role: "assistant",
            text: "WSL 远程执行完成！",
            at: Date.now(),
            runId: "run-wsl-1",
          } as TaskState["messages"][number]);
        }
        return { kind: "started" };
      },
      async cancelTaskRun() {
        return false;
      },
      async listPendingElicitations() {
        return [];
      },
      async resolveElicitation() {},
      subscribe(listener) {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
    };

    const controller = createChannelController({
      general: { id: "__general__", name: "通用会话", root: "/tmp/general", nodeId: "local", online: true },
      projects: () => workspaces,
      backend,
      executor: {
        subscribe: () => () => {},
        dispatchTaskTurn: async () => ({ kind: "dispatched" }) as never,
        getRuntimeSignalsForRoot: () => new Map(),
        cancelTaskRun: async () => false,
        listPendingElicitations: () => [],
        resolveElicitation: () => ({}) as never,
      },
      store,
      send: async (payload) => {
        sent.push(payload);
        return `om_${sent.length}`;
      },
      onTaskUpdated: () => {},
    });

    // 1. /projects displays [WSL] app and [WinOff] sleep (离线)
    await controller.accept({ messageId: "m1", text: "/projects" });
    expect(sent[0]?.text).toContain("[WSL] app");
    expect(sent[0]?.text).toContain("[WinOff] sleep (离线)");

    // 2. Selecting offline project returns clear offline message
    await controller.accept({ messageId: "m2", text: "/new 3 测试离线" });
    expect(sent[1]?.text).toContain("当前离线");

    // 3. Creating task on online WSL project dispatches via backend and tracks remote focus
    await controller.accept({ messageId: "m3", text: "/new 2 修复 WSL 构建" });
    expect(remoteDispatched).toEqual([{ taskId: "task-wsl101", text: "修复 WSL 构建" }]);
    expect(store.state.focus).toEqual({ root: "/home/wsl/app", taskId: "task-wsl101", nodeId: "wsl" });

    // 4. Remote run.ended event pushes result back to Feishu with [WSL] label
    const fakeRun: AgentRunRecord = {
      id: "run-wsl-1",
      action: "turn",
      harness: "codex",
      model: "gpt-5.2-codex",
      status: "succeeded",
      startedAt: Date.now(),
      endedAt: Date.now(),
    } as unknown as AgentRunRecord;
    for (const listener of eventListeners) {
      listener({
        type: "run.ended",
        nodeId: "wsl",
        root: "/home/wsl/app",
        taskId: "task-wsl101",
        run: fakeRun,
      });
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(sent.some((m) => m.text.includes("[WSL] app") && m.text.includes("WSL 远程执行完成"))).toBe(true);

    // 5. Project-scoped card action for offline workspace must NOT fall back to matching taskId on another node.
    const scopedOfflineCard = await controller.handleCardAction({
      action: "use_task",
      projectId: "off::sleep-99887766",
      taskId: "task-wsl101",
    });
    expect(scopedOfflineCard.toast?.type).toBe("error");
    expect(store.state.focus).toEqual({ root: "/home/wsl/app", taskId: "task-wsl101", nodeId: "wsl" });

    // 6. Transient remote read failure preserves focus instead of discarding it and creating a new conversation.
    simulateTransientReadError = true;
    const prevDispatchedLen = remoteDispatched.length;
    await controller.accept({ messageId: "m4", text: "继续刚才那个任务" });
    expect(store.state.focus).toEqual({ root: "/home/wsl/app", taskId: "task-wsl101", nodeId: "wsl" });
    expect(remoteDispatched.length).toBe(prevDispatchedLen);
    expect(sent[sent.length - 1]?.text).toContain("已保留当前任务焦点");
    simulateTransientReadError = false;

    controller.stop();
  });

  test("createHubChannelBackend routes remote turns to /turns (reading result) and stops to /stop", async () => {
    const calls: Array<{ nodeId: string; method: string; path: string; body?: unknown }> = [];
    const fakeTunnel = {
      isNodeOnline: () => true,
      requestJson: async (nodeId: string, method: string, path: string, body?: unknown) => {
        calls.push({ nodeId, method, path, body });
        if (path.includes("/turns")) return { result: { kind: "queued" } };
        if (path.includes("/stop")) return { cancelled: true };
        return {};
      },
      listRemotePendingElicitations: () => [],
      listNodeSummaries: () => [],
    } as never;

    const backend = createHubChannelBackend({
      executor: {
        subscribe: () => () => {},
        dispatchTaskTurn: async () => ({ kind: "dispatched" }) as never,
        getRuntimeSignalsForRoot: () => new Map(),
        cancelTaskRun: async () => false,
        listPendingElicitations: () => [],
        resolveElicitation: () => ({}) as never,
        getHarnessesSnapshot: () => [],
      },
      nodeTunnel: fakeTunnel,
    });

    const remoteWs: ChannelWorkspace = {
      id: "wsl::demo-11223344",
      name: "demo",
      root: "/home/wsl/demo",
      nodeId: "wsl",
      nodeName: "WSL",
      online: true,
    };

    const turnRes = await backend.dispatchTaskTurn(remoteWs, "task-abc123", { text: "hello" });
    expect(turnRes.kind).toBe("queued");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.path).toBe("/api/tasks/task-abc123/turns?project=demo-11223344");

    const stopped = await backend.cancelTaskRun(remoteWs, "task-abc123");
    expect(stopped).toBe(true);
    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.path).toBe("/api/tasks/task-abc123/stop?project=demo-11223344");
  });
});
