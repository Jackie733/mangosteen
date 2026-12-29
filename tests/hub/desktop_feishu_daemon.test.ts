import { describe, expect, test } from "bun:test";
import {
  buildDesktopTaskDeepLink,
  createDesktopBridgeChannelBackend,
} from "../../src/hub/channels/desktop_feishu_daemon.ts";

describe("buildDesktopTaskDeepLink", () => {
  test("preserves originating runtimeId to avoid cross-device ambiguity", () => {
    expect(
      buildDesktopTaskDeepLink("mangosteen://open", "11111111-1111-4111-8111-111111111111", "__general__", "task-42"),
    ).toBe(
      "mangosteen://open?project=__general__&task=task-42&runtime=11111111-1111-4111-8111-111111111111",
    );
    expect(buildDesktopTaskDeepLink("http://192.168.1.10:4318", null, "demo", "task-1")).toBe(
      "http://192.168.1.10:4318/?project=demo&task=task-1",
    );
  });
});

describe("createDesktopBridgeChannelBackend", () => {
  test("routes HTTP requests across multiple desktop-connected devices via bridge baseUrl", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
        calls.push({ url: u.pathname + u.search, method: req.method, body });
        if (u.pathname === "/api/tasks" && req.method === "GET") {
          return Response.json({
            items: [{ id: "task-1", title: "Demo Task", status: "open", derivedStatus: "idle", updatedAt: 100 }],
          });
        }
        if (u.pathname === "/api/tasks/task-1/turns" && req.method === "POST") {
          return Response.json({ result: { kind: "dispatched", runId: "run-99" } });
        }
        if (u.pathname === "/api/tasks/task-1/stop" && req.method === "POST") {
          return Response.json({ cancelled: true });
        }
        return Response.json({ ok: true });
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const backend = createDesktopBridgeChannelBackend({
        getDevices: () => [
          {
            profileId: "wsl-ubuntu",
            profileName: "WSL Ubuntu",
            apiBaseUrl: baseUrl,
            online: true,
            projects: [{ id: "workbench", name: "Workbench", root: "/home/dev/wb" }],
          },
          {
            profileId: "mac-offline",
            profileName: "Mac Mini",
            apiBaseUrl: "http://127.0.0.1:1",
            online: false,
            projects: [{ id: "app", name: "App", root: "/Users/dev/app" }],
          },
        ],
        getModelsForDevice: (pid) =>
          pid === "wsl-ubuntu"
            ? [{ harness: "codex", harnessLabel: "Codex", model: "gpt-5", label: "GPT-5" }]
            : [],
        subscribeEvents: () => () => {},
      });

      const wsOnline = {
        id: "wsl-ubuntu::workbench",
        name: "Workbench",
        root: "/home/dev/wb",
        nodeId: "wsl-ubuntu",
        nodeName: "WSL Ubuntu",
        online: true,
      };
      const wsOffline = {
        id: "mac-offline::app",
        name: "App",
        root: "/Users/dev/app",
        nodeId: "mac-offline",
        nodeName: "Mac Mini",
        online: false,
      };

      const listed = await backend.listTasks(wsOnline, { scope: "open" });
      expect(listed).toHaveLength(1);
      expect(listed[0]!.id).toBe("task-1");

      // Offline device gracefully returns empty list on listTasks and throws node_offline on mutations
      expect(await backend.listTasks(wsOffline)).toEqual([]);
      await expect(backend.cancelTaskRun(wsOffline, "task-x")).rejects.toThrow("当前离线");

      const dispatched = await backend.dispatchTaskTurn(wsOnline, "task-1", { text: "hello" });
      expect(dispatched.kind).toBe("dispatched");
      expect(dispatched.runId).toBe("run-99");

      expect(await backend.cancelTaskRun(wsOnline, "task-1")).toBe(true);
      expect(backend.getNodeDisplayName?.("wsl-ubuntu")).toBe("WSL Ubuntu");
      expect(backend.listModelsForNode?.("wsl-ubuntu")).toHaveLength(1);
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        "GET /api/tasks?project=workbench&scope=open",
        "POST /api/tasks/task-1/turns?project=workbench",
        "POST /api/tasks/task-1/stop?project=workbench",
      ]);
    } finally {
      server.stop(true);
    }
  });
});
