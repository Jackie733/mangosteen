import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  buildDesktopTaskDeepLink,
  createDesktopBridgeChannelBackend,
  resolveDesktopFeishuWorkspaces,
} from "../../src/hub/channels/desktop_feishu_daemon.ts";
import { transferPromotedAttachments } from "../../src/hub/promote_transfer.ts";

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

  test("promoteGeneralTask promotes across two devices with generation binding, integrity check, and revision guard", async () => {
    const srcCalls: string[] = [];
    const dstCalls: string[] = [];
    const srcGens: Array<string | null> = [];
    const dstGens: Array<string | null> = [];
    let recordedBody: Record<string, unknown> | null = null;
    let importedBody: Record<string, unknown> | null = null;
    const sampleBytes = new Uint8Array([1, 2, 3, 4]);
    const sampleSha = createHash("sha256").update(sampleBytes).digest("hex");

    const srcServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        srcCalls.push(`${req.method} ${u.pathname}${u.search}`);
        srcGens.push(req.headers.get("x-mangosteen-generation"));
        if (u.pathname === "/api/tasks/task-gen1/promote-bundle" && req.method === "POST") {
          return Response.json({
            title: "跨设备转入方案",
            sourceRevision: 5,
            planMarkdown: "# Plan",
            compactedSummary: "Summary",
            handoffMarkdown: "Handoff",
            systemNotice: "Notice",
            skippedAttachmentsCount: 0,
            attachments: [
              {
                id: "att-1",
                name: "diagram.png",
                mimeType: "image/png",
                size: sampleBytes.byteLength,
                sha256: sampleSha,
                source: "user",
                caption: "架构图",
              },
            ],
          });
        }
        if (u.pathname === "/api/tasks/task-gen1/attachments/att-1" && req.method === "GET") {
          return new Response(sampleBytes, {
            headers: { "Content-Type": "image/png" },
          });
        }
        if (u.pathname === "/api/tasks/task-gen1/record-promotion" && req.method === "POST") {
          recordedBody = (await req.json()) as Record<string, unknown>;
          return Response.json({ sourceClosed: true });
        }
        return Response.json({ ok: true });
      },
    });

    const dstServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        dstCalls.push(`${req.method} ${u.pathname}${u.search}`);
        dstGens.push(req.headers.get("x-mangosteen-generation"));
        if (u.pathname === "/api/uploads" && req.method === "POST") {
          const form = await req.formData();
          const files = form.getAll("files");
          expect(files).toHaveLength(1);
          return Response.json({ attachments: [{ id: "staged-99" }] });
        }
        if (u.pathname === "/api/tasks/import-promoted" && req.method === "POST") {
          importedBody = (await req.json()) as Record<string, unknown>;
          return Response.json(
            {
              detail: { state: { id: "task-remote77", title: "跨设备转入方案" } },
              copiedPlan: true,
              copiedAttachmentsCount: 1,
              hasSummary: true,
            },
            { status: 201 },
          );
        }
        return Response.json({ ok: true });
      },
    });

    try {
      const backend = createDesktopBridgeChannelBackend({
        getDevices: () => [
          {
            profileId: "local-mac",
            profileName: "本机 macOS",
            generation: 3,
            apiBaseUrl: `http://127.0.0.1:${srcServer.port}`,
            online: true,
            isLocalHost: true,
            projects: [{ id: "__general__", name: "通用对话", root: "/tmp/gen", isGeneral: true }],
          },
          {
            profileId: "wsl-ubuntu",
            profileName: "WSL Ubuntu",
            generation: 7,
            apiBaseUrl: `http://127.0.0.1:${dstServer.port}`,
            online: true,
            isLocalHost: false,
            projects: [{ id: "workbench", name: "Workbench", root: "/home/dev/wb" }],
          },
        ],
        getModelsForDevice: () => [],
        subscribeEvents: () => () => {},
      });

      const res = await backend.promoteGeneralTask!(
        {
          id: "local-mac::__general__",
          name: "通用对话",
          root: "/tmp/gen",
          nodeId: "local-mac",
          nodeName: "本机 macOS",
          online: true,
          isGeneral: true,
        },
        "task-gen1",
        {
          id: "wsl-ubuntu::workbench",
          name: "Workbench",
          root: "/home/dev/wb",
          nodeId: "wsl-ubuntu",
          nodeName: "WSL Ubuntu",
          online: true,
        },
        { title: "跨设备转入方案", closeSource: true },
      );

      expect(res).toMatchObject({
        projectId: "wsl-ubuntu::workbench",
        projectName: "[WSL Ubuntu] Workbench",
        nodeId: "wsl-ubuntu",
        taskId: "task-remote77",
        taskTitle: "跨设备转入方案",
        copiedPlan: true,
        copiedAttachmentsCount: 1,
        hasSummary: true,
        sourceClosed: true,
      });
      expect(importedBody).toMatchObject({
        title: "跨设备转入方案",
        planMarkdown: "# Plan",
        stagedAttachmentIds: ["staged-99"],
        attachmentMetadata: [{ stagedId: "staged-99", source: "user", caption: "架构图" }],
      });
      expect(recordedBody).toMatchObject({
        profileId: "wsl-ubuntu",
        projectId: "workbench",
        projectName: "[WSL Ubuntu] Workbench",
        targetTaskId: "task-remote77",
        closeSource: true,
        expectedSourceRevision: 5,
      });
      expect(srcCalls).toEqual([
        "POST /api/tasks/task-gen1/promote-bundle?project=__general__",
        "GET /api/tasks/task-gen1/attachments/att-1?project=__general__",
        "POST /api/tasks/task-gen1/record-promotion?project=__general__",
      ]);
      expect(srcGens).toEqual(["3", "3", "3"]);
      expect(dstCalls).toEqual([
        "POST /api/uploads",
        "POST /api/tasks/import-promoted?project=workbench",
      ]);
      expect(dstGens).toEqual(["7", "7"]);
    } finally {
      srcServer.stop(true);
      dstServer.stop(true);
    }
  });

  test("transferPromotedAttachments rejects tampered SHA-256 before uploading and splits large bundles into batches", async () => {
    const fileA = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const fileB = new Uint8Array([70, 80, 90, 100, 110, 120]);
    const shaA = createHash("sha256").update(fileA).digest("hex");
    const shaB = createHash("sha256").update(fileB).digest("hex");

    // 1. Mismatched SHA-256 must fail BEFORE any upload call reaches target
    let uploadCalls = 0;
    const tamperedFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/attachments/att-bad")) {
        return new Response(fileA, { headers: { "Content-Type": "application/octet-stream" } });
      }
      uploadCalls += 1;
      return Response.json({ attachments: [] });
    }) as typeof fetch;

    await expect(
      transferPromotedAttachments({
        sourceBaseUrl: "http://src.local",
        sourceTaskId: "task-1",
        targetBaseUrl: "http://dst.local",
        attachments: [
          {
            id: "att-bad",
            name: "bad.bin",
            mimeType: "application/octet-stream",
            size: fileA.byteLength,
            sha256: "0".repeat(64),
          },
        ],
        fetchImpl: tamperedFetch,
      }),
    ).rejects.toThrow("SHA-256");
    expect(uploadCalls).toBe(0);

    // 2. Multiple valid files exceeding maxBatchBytes split into separate /api/uploads calls
    const batchSizes: number[] = [];
    let stagedSeq = 0;
    const batchFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/attachments/att-a")) return new Response(fileA);
      if (u.includes("/attachments/att-b")) return new Response(fileB);
      if (u.endsWith("/api/uploads")) {
        const form = init?.body as FormData;
        const count = form.getAll("files").length;
        batchSizes.push(count);
        const ids = Array.from({ length: count }, () => ({ id: `staged-${++stagedSeq}` }));
        return Response.json({ attachments: ids });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await transferPromotedAttachments({
      sourceBaseUrl: "http://src.local",
      sourceTaskId: "task-1",
      targetBaseUrl: "http://dst.local",
      maxBatchBytes: 8,
      attachments: [
        { id: "att-a", name: "a.bin", mimeType: "application/octet-stream", size: fileA.byteLength, sha256: shaA, source: "user" },
        { id: "att-b", name: "b.bin", mimeType: "application/octet-stream", size: fileB.byteLength, sha256: shaB, caption: "second" },
      ],
      fetchImpl: batchFetch,
    });
    expect(batchSizes).toEqual([1, 1]);
    expect(result.stagedAttachmentIds).toEqual(["staged-1", "staged-2"]);
    expect(result.attachmentMetadata).toEqual([
      { stagedId: "staged-1", source: "user" },
      { stagedId: "staged-2", caption: "second" },
    ]);
  });
});

describe("resolveDesktopFeishuWorkspaces", () => {
  const devices = [
    {
      profileId: "wsl-ubuntu",
      profileName: "WSL Ubuntu",
      apiBaseUrl: "http://127.0.0.1:4318",
      online: true,
      isLocalHost: false,
      projects: [
        { id: "__general__", name: "通用对话", root: "/home/dev/.mangosteen-hub/general", isGeneral: true },
        { id: "workbench", name: "Workbench", root: "/home/dev/wb" },
      ],
    },
    {
      profileId: "local-win",
      profileName: "本机 Windows",
      apiBaseUrl: "http://127.0.0.1:4319",
      online: true,
      isLocalHost: true,
      projects: [
        { id: "__general__", name: "通用对话", root: "C:/Users/dev/.mangosteen-hub/general", isGeneral: true },
      ],
    },
    {
      profileId: "ssh-offline",
      profileName: "远端离线",
      apiBaseUrl: "http://127.0.0.1:4320",
      online: false,
      isLocalHost: false,
      projects: [
        { id: "__general__", name: "通用对话", root: "/srv/general", isGeneral: true },
      ],
    },
  ];

  test("auto mode prefers online local host, explicit defaultGeneralProfileId overrides when online, and offline preference falls back cleanly", () => {
    const auto = resolveDesktopFeishuWorkspaces({ devices });
    expect(auto.general.nodeId).toBe("local-win");
    expect(auto.defaultWorkspace.id).toBe("local-win::__general__");

    const explicit = resolveDesktopFeishuWorkspaces({
      defaultGeneralProfileId: "wsl-ubuntu",
      devices,
    });
    expect(explicit.general.nodeId).toBe("wsl-ubuntu");
    expect(explicit.defaultWorkspace.id).toBe("wsl-ubuntu::__general__");

    const offlinePref = resolveDesktopFeishuWorkspaces({
      defaultGeneralProfileId: "ssh-offline",
      devices,
    });
    expect(offlinePref.general.nodeId).toBe("local-win");

    // Legacy per-device __general__ defaultTarget follows unified general target; explicit project target is preserved.
    const legacyGeneralTarget = resolveDesktopFeishuWorkspaces({
      defaultGeneralProfileId: "local-win",
      defaultTarget: { profileId: "wsl-ubuntu", projectId: "__general__" },
      devices,
    });
    expect(legacyGeneralTarget.defaultWorkspace.id).toBe("local-win::__general__");

    const projectTarget = resolveDesktopFeishuWorkspaces({
      defaultGeneralProfileId: "local-win",
      defaultTarget: { profileId: "wsl-ubuntu", projectId: "workbench" },
      devices,
    });
    expect(projectTarget.defaultWorkspace.id).toBe("wsl-ubuntu::workbench");
  });
});
