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
import type { NodeTunnelServer } from "../../src/hub/nodes/node_tunnel_server.ts";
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

  test("preserves per-node model overrides independently when switching between local and remote nodes", async () => {
    const dispatchedOverrides: Array<{ nodeId: string; override?: unknown }> = [];
    const store = createChannelStore(null);
    const localWs: ChannelWorkspace = { id: "__general__", name: "通用会话", root: "/tmp/general", nodeId: "local", online: true };
    const remoteWs: ChannelWorkspace = { id: "wsl::app-1", name: "app", root: "/home/wsl/app", nodeId: "wsl", nodeName: "WSL", online: true };

    const controller = createChannelController({
      general: localWs,
      projects: () => [remoteWs],
      store,
      executor: {
        subscribe: () => () => {},
        dispatchTaskTurn: async () => ({ kind: "dispatched" }) as never,
        getRuntimeSignalsForRoot: () => new Map(),
        cancelTaskRun: async () => false,
        listPendingElicitations: () => [],
        resolveElicitation: () => ({}) as never,
      },
      backend: {
        async listTasks(ws) {
          return [{
            id: ws.nodeId === "wsl" ? "task-wslm1001" : "task-localm01",
            title: ws.nodeId === "wsl" ? "WSL 远端任务标题" : "本机任务标题",
            status: "open",
            derivedStatus: "idle",
            isRunning: false,
            updatedAt: Date.now(),
          } as never];
        },
        async readTask(ws, taskId) {
          return {
            id: taskId,
            title: ws.nodeId === "wsl" ? "WSL 远端任务标题" : "本机任务标题",
            status: "open",
            mode: "auto",
            messages: [],
            queuedTurns: [],
          } as never;
        },
        async createTask(ws) {
          return { id: ws.nodeId === "wsl" ? "task-wslm1001" : "task-localm01" };
        },
        async dispatchTaskTurn(ws, _taskId, input) {
          dispatchedOverrides.push({ nodeId: ws.nodeId ?? "local", override: input.runnerOverride });
          return { kind: "dispatched" };
        },
        async cancelTaskRun() {
          return false;
        },
        async listPendingElicitations() {
          return [];
        },
        async resolveElicitation() {},
        listModelsForNode(nodeId) {
          if (nodeId === "wsl") {
            return [{ harness: "agy", harnessLabel: "Antigravity (agy)", model: "wsl-only-model", label: "WSL Model" }];
          }
          return [{ harness: "codex", harnessLabel: "Codex", model: "local-only-model", label: "Local Model" }];
        },
        getNodeDisplayName: (nodeId) => (nodeId === "wsl" ? "WSL" : "本机"),
        subscribe: () => () => {},
      },
      async send() {
        return `m-${Date.now()}`;
      },
      onTaskUpdated() {},
    });

    // Select local model on local focus
    await controller.accept({ messageId: "n1", text: "/model local-only-model" });
    await controller.accept({ messageId: "n2", text: "本机测试" });
    expect(dispatchedOverrides[0]).toEqual({
      nodeId: "local",
      override: { harness: "codex", model: "local-only-model" },
    });

    // Switch to remote WSL project & select WSL model
    await controller.accept({ messageId: "n3", text: "/new wsl::app-1 WSL 测试" });
    expect(store.state.focusTitle).toBe("WSL 远端任务标题");
    await controller.accept({ messageId: "n4", text: "/model wsl-only-model" });
    await controller.accept({ messageId: "n5", text: "继续 WSL" });
    expect(dispatchedOverrides.at(-1)).toEqual({
      nodeId: "wsl",
      override: { harness: "agy", model: "wsl-only-model" },
    });

    // Switch back to local task — local model override MUST still be preserved!
    await controller.handleCardAction({ action: "use_task", projectId: "__general__", taskId: "task-localm01", origin: "status" });
    await controller.accept({ messageId: "n6", text: "回到本机继续" });
    expect(dispatchedOverrides.at(-1)).toEqual({
      nodeId: "local",
      override: { harness: "codex", model: "local-only-model" },
    });

    // Clicking an old WSL model card while focused on local must only modify WSL, NOT local!
    const oldWslReset = await controller.handleCardAction({ action: "reset_model", nodeId: "wsl" });
    expect(oldWslReset.toast.type).toBe("success");
    expect(store.getRunnerOverride("wsl")).toBeNull();
    expect(store.getRunnerOverride("local")).toEqual({ harness: "codex", model: "local-only-model" });

    controller.stop();
  });

  test("migrates legacy runnerOverride to persisted remote focus node and drops retired harnesses", async () => {
    const { parseChannelState } = await import("../../src/hub/channels/channel_store.ts");
    const migrated = parseChannelState({
      version: 1,
      focus: { root: "/home/wsl/app", taskId: "task-wslm01", nodeId: "wsl" },
      focusAt: Date.now(),
      pendingProjectId: null,
      runnerOverride: { harness: "agy", model: "wsl-only-model" },
      taskList: [],
      projectList: [],
      messages: {},
      seen: {},
      tracked: {},
    });
    expect(migrated.runnerOverridesByNode?.wsl).toEqual({ harness: "agy", model: "wsl-only-model" });
    expect(migrated.runnerOverridesByNode?.local).toBeUndefined();
    expect(migrated.runnerOverride).toBeNull();

    const retired = parseChannelState({
      version: 1,
      focus: { root: "/home/wsl/app", taskId: "task-wslm01", nodeId: "wsl" },
      focusAt: Date.now(),
      pendingProjectId: null,
      runnerOverride: { harness: "retired-cli", model: "legacy-model" },
      runnerOverridesByNode: { wsl: { harness: "retired-cli", model: "legacy-model" } },
      taskList: [],
      projectList: [],
      messages: {},
      seen: {},
      tracked: {},
    });
    expect(retired.runnerOverridesByNode).toEqual({});
    expect(retired.runnerOverride).toBeNull();
  });

  test("createHubChannelBackend forwards remote plan, mode, delivery merge+push, and strips /plan from remote task title", async () => {
    const calls: Array<{ nodeId: string; method: string; path: string; body: unknown }> = [];
    const mockTunnel = {
      isNodeOnline: (nodeId: string) => nodeId === "wsl",
      requestJson: async (nodeId: string, method: string, reqPath: string, body?: unknown) => {
        calls.push({ nodeId, method, path: reqPath, body });
        if (method === "POST" && reqPath.startsWith("/api/tasks?")) {
          return { detail: { state: { id: "task-remplan1" } } };
        }
        if (method === "GET" && reqPath.includes("/plan?")) {
          return { planMarkdown: "# Remote Plan\n- Step 1" };
        }
        if (method === "POST" && reqPath.includes("/deliver/merge?")) {
          return {
            delivery: { deliveredAt: 1, mode: "local_merge", targetBranch: "main", pushedToRemote: true, pushRemote: "origin" },
            cascadeResults: [],
          };
        }
        if (method === "POST" && reqPath.includes("/deliver/push?")) {
          return {
            delivery: { deliveredAt: 1, mode: "local_merge", targetBranch: "main", pushedToRemote: true, pushRemote: "origin" },
          };
        }
        return {};
      },
    } as unknown as NodeTunnelServer;

    const backend = createHubChannelBackend({
      executor: {
        subscribe: () => () => {},
        dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "r-1" }),
        getRuntimeSignalsForRoot: () => new Map(),
        cancelTaskRun: async () => true,
        listPendingElicitations: () => [],
        resolveElicitation: () => ({}) as never,
        getHarnessesSnapshot: () => [],
      },
      nodeTunnel: mockTunnel,
    });

    const remoteWs = { id: "wsl::app-1", name: "app", root: "/home/wsl/app", nodeId: "wsl", nodeName: "WSL", online: true };
    const created = await backend.createTask(remoteWs, {
      initialPrompt: "/plan 规划远端交付流程",
      useWorktree: true,
      mode: "plan",
    });
    expect(created.id).toBe("task-remplan1");
    // Omit `title` so the remote node derives the title from the first message and keeps `titleSource` auto-upgradeable.
    expect(calls[0]!.body).toEqual({
      mode: "plan",
      useWorktree: true,
    });

    const planMd = await backend.readTaskPlan!(remoteWs, "task-remplan1");
    expect(planMd).toBe("# Remote Plan\n- Step 1");

    await backend.setTaskMode!(remoteWs, "task-remplan1", "auto");
    expect(calls.some((c) => c.method === "PATCH" && c.path.includes("/api/tasks/task-remplan1?") && (c.body as { mode?: string }).mode === "auto")).toBe(true);

    const merged = await backend.mergeTaskToMain!(remoteWs, "task-remplan1", { commitMessage: "feat: remote", push: true });
    expect(merged.delivery.pushedToRemote).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.path.includes("/deliver/merge?") && (c.body as { push?: boolean }).push === true)).toBe(true);

    const pushed = await backend.pushTaskDelivery!(remoteWs, "task-remplan1");
    expect(pushed.delivery.pushedToRemote).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.path.includes("/deliver/push?"))).toBe(true);
  });

  test("createHubChannelBackend holds executor.withExclusiveTaskLock across local delivery actions", async () => {
    const lockCalls: Array<{ root: string; taskId: string; busyMessage: string }> = [];
    const backend = createHubChannelBackend({
      executor: {
        subscribe: () => () => {},
        dispatchTaskTurn: async () => ({ kind: "dispatched", runId: "r-1" }),
        getRuntimeSignalsForRoot: () => new Map(),
        cancelTaskRun: async () => true,
        listPendingElicitations: () => [],
        resolveElicitation: () => ({}) as never,
        getHarnessesSnapshot: () => [],
        withExclusiveTaskLock: async <T>(root: string, taskId: string, busyMessage: string, fn: () => Promise<T>) => {
          lockCalls.push({ root, taskId, busyMessage });
          // Throw sentinel error to prove lock wrapper is entered before touching git/worktree
          throw new Error(`LOCK_ENTERED:${taskId}`);
        },
      },
    });

    const localWs: ChannelWorkspace = {
      id: "local-proj",
      name: "local-proj",
      root: "/tmp/local-proj",
      nodeId: "local",
      online: true,
    };

    await expect(backend.commitTaskAttachedBranch!(localWs, "task-lock-1", { push: true })).rejects.toThrow("LOCK_ENTERED:task-lock-1");
    await expect(backend.mergeTaskToMain!(localWs, "task-lock-2")).rejects.toThrow("LOCK_ENTERED:task-lock-2");
    await expect(backend.createTaskPr!(localWs, "task-lock-3")).rejects.toThrow("LOCK_ENTERED:task-lock-3");
    await expect(backend.syncWorktreeWithMain!(localWs, "task-lock-4")).rejects.toThrow("LOCK_ENTERED:task-lock-4");
    expect(lockCalls.map((c) => c.taskId)).toEqual(["task-lock-1", "task-lock-2", "task-lock-3", "task-lock-4"]);
  });
});
