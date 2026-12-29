import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HubExecutor } from "../../src/hub/executor.ts";
import { createRegisteredNode, rotateRegisteredNodeToken } from "../../src/hub/nodes/node_registry.ts";
import { NodeTunnelClient } from "../../src/hub/nodes/node_tunnel_client.ts";
import type { NodeRuntimeSnapshot } from "../../src/hub/nodes/types.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const stopCallbacks: Array<() => void> = [];
let prevHubDir: string | undefined;

function setupIsolatedHubDir(): string {
  prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-tunnel-hub-"));
  tempDirs.push(dir);
  process.env.MANGOSTEEN_HUB_DIR = dir;
  return dir;
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const fn of stopCallbacks.splice(0).reverse()) {
    try {
      fn();
    } catch {
      // Ignore cleanup errors.
    }
  }
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  prevHubDir = undefined;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Multi-Node Outbound WS Tunnel & Hub Proxy", () => {
  test("authenticates remote node, proxies HTTP/multipart/events/terminal, and degrades cleanly when offline", async () => {
    const hubDir = setupIsolatedHubDir();
    const localRoot = makeTempDir("mgs-local-root-");
    const executor = new HubExecutor({ initialHarnesses: [] });
    const server: MangosteenServerHandle = await startMangosteenServer({
      root: localRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    stopCallbacks.push(() => server.stop());

    // 1. Register remote node via Hub API.
    const createRes = await fetch(`${server.url}/api/hub/nodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "wsl", name: "Windows WSL" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      token: string;
      connectCommand: string;
      node: { id: string; name: string; online: boolean };
    };
    expect(created.node.id).toBe("wsl");
    expect(created.node.online).toBe(false);
    expect(created.connectCommand).toContain("mgs node connect");

    // 2. Reject invalid token on /ws/node.
    const badRes = await fetch(`${server.url}/ws/node`, {
      headers: { Authorization: "Bearer invalid-token", "X-Mangosteen-Node-Id": "wsl" },
    });
    expect(badRes.status).toBe(401);

    // 3. Connect simulated WSL node over real outbound WS tunnel.
    const stagedUploads = new Map<string, { name: string; bytes: Uint8Array }>();
    const remoteSnapshot: NodeRuntimeSnapshot = {
      projects: [
        {
          id: "demo-app-11223344",
          name: "demo-app",
          root: "/home/win/code/demo-app",
          initialized: true,
          isGitRepo: true,
          openCount: 1,
          attentionCount: 1,
          runningCount: 0,
        },
      ],
      harnesses: [
        {
          id: "codex",
          label: "Codex",
          subscription: "OpenAI",
          installed: true,
          executable: "/usr/bin/codex",
          models: [{ id: "gpt-5.2-codex", tier: "sota", source: "builtin" }],
          defaultModel: "gpt-5.2-codex",
          detectedAt: Date.now(),
        },
      ],
      activeRuns: [],
      pendingElicitations: [],
      activeCooldowns: [],
      poolCooldowns: {},
    };

    const terminalReceived: string[] = [];
    const promotedImports: Array<Record<string, unknown>> = [];
    let previewStopped = false;
    const client = new NodeTunnelClient({
      hubUrl: server.url,
      nodeId: "wsl",
      token: created.token,
      version: "7.0.0",
      baseReconnectMs: 80,
      maxReconnectMs: 200,
      getSnapshot: () => remoteSnapshot,
      handleHttp: async (req, url) => {
        if (req.method === "GET" && url.pathname === "/api/tasks") {
          return new Response(
            JSON.stringify({
              project: url.searchParams.get("project"),
              items: [{ id: "task-wsl001", title: "WSL 远程任务", derivedStatus: "needs_attention" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (req.method === "GET" && url.pathname === "/api/hub/attention") {
          return new Response(
            JSON.stringify({
              tasks: [
                {
                  id: "task-wsl001",
                  title: "WSL 远程待处理",
                  derivedStatus: "needs_attention",
                  projectId: "demo-app-11223344",
                  projectName: "demo-app",
                  workspaceKind: "project",
                },
              ],
              elicitations: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (req.method === "POST" && url.pathname === "/api/uploads") {
          const form = await req.formData();
          const file = form.get("files") as File;
          const bytes = new Uint8Array(await file.arrayBuffer());
          stagedUploads.set("ATT-wsl001", { name: file.name, bytes });
          return new Response(
            JSON.stringify({ attachments: [{ id: "ATT-wsl001", name: file.name, size: bytes.byteLength }] }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }
        if (req.method === "GET" && url.pathname === "/api/uploads/ATT-wsl001") {
          const stored = stagedUploads.get("ATT-wsl001");
          if (!stored) return new Response("Not Found", { status: 404 });
          return new Response(new Uint8Array(stored.bytes), { status: 200, headers: { "Content-Type": "text/plain" } });
        }
        if (req.method === "POST" && url.pathname === "/api/tasks/import-promoted") {
          const body = (await req.json()) as Record<string, unknown>;
          promotedImports.push(body);
          return new Response(
            JSON.stringify({
              detail: { state: { id: "task-wslprom01", title: body.title ?? "promoted" } },
              copiedPlan: Boolean(body.planMarkdown),
              copiedAttachmentsCount: Array.isArray(body.stagedAttachmentIds) ? body.stagedAttachmentIds.length : 0,
              hasSummary: Boolean(body.compactedSummary),
              dispatch: null,
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }
        if (req.method === "POST" && url.pathname === "/api/tasks/task-wsl001/preview") {
          previewStopped = false;
          return new Response(
            JSON.stringify({
              preview: {
                projectRoot: "/home/win/code/demo-app",
                taskId: "task-wsl001",
                codeRoot: "/home/win/code/demo-app",
                command: "bun dev",
                state: "running",
                port: 5173,
                url: "http://127.0.0.1:5173",
                pid: 9999,
                startedAt: Date.now(),
                lastAccessAt: Date.now(),
                idleTimeoutMs: 60000,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (req.method === "DELETE" && url.pathname === "/api/tasks/task-wsl001/preview") {
          previewStopped = true;
          return new Response(
            JSON.stringify({ preview: { stopped: true } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (req.method === "PUT" && url.pathname === "/api/hub/preferences") {
          const body = (await req.json()) as { modelVisibility?: NodeRuntimeSnapshot["modelVisibility"] };
          remoteSnapshot.modelVisibility = body.modelVisibility ?? {};
          return new Response(JSON.stringify({ modelVisibility: remoteSnapshot.modelVisibility }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (req.method === "POST" && url.pathname === "/api/hub/projects/demo-app-11223344/activate") {
          return new Response(JSON.stringify({ activeProjectId: "demo-app-11223344" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (req.method === "POST" && url.pathname === "/api/tasks/task-wsl001/turns") {
          return new Response(JSON.stringify({ result: { kind: "dispatched", runId: "run-wsl-9" } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (req.method === "POST" && url.pathname === "/api/tasks/task-wsl001/stop") {
          return new Response(JSON.stringify({ cancelled: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: { code: "not_found", message: "not found" } }), { status: 404 });
      },
      handlePreviewHttp: async (port, req, reqPath) => {
        if (port !== 5173 || previewStopped) return new Response("Not Running", { status: 502 });
        if (reqPath === "/no-content") return new Response(null, { status: 204 });
        if (reqPath === "/not-modified") return new Response(null, { status: 304 });
        const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8" });
        headers.append("Set-Cookie", "sid=preview123; Path=/");
        headers.append("Set-Cookie", "mgs_session=spoofed; Path=/");
        return new Response(`preview-ok:${req.method}:${reqPath}:cookie=${req.headers.get("cookie") ?? ""}`, {
          status: 200,
          headers,
        });
      },
      openPreviewWs: (port, reqPath, protocols, callbacks) => {
        if (port !== 5173 || previewStopped) return null;
        const chosen = protocols?.includes("vite-hmr") ? "vite-hmr" : undefined;
        callbacks.onOpen?.(chosen);
        callbacks.onMessage(`hmr-connected:${reqPath}`);
        return {
          write: (msg) => {
            if (msg === "close-1006") {
              callbacks.onClose(1006, "abnormal");
              return;
            }
            callbacks.onMessage(msg === "" ? "" : `hmr-echo:${msg}`);
          },
          close: () => {},
        };
      },
      openTerminal: (termId, _cursor, callbacks) => {
        if (termId !== "term-wsl-1") return null;
        callbacks.onMessage(JSON.stringify({ type: "replay", data: "wsl-prompt$ ", cursor: 12, status: "running" }));
        return {
          write: (msg) => {
            terminalReceived.push(msg);
            callbacks.onMessage(JSON.stringify({ type: "output", data: `echo:${msg}` }));
          },
          close: () => {},
        };
      },
    });
    stopCallbacks.push(() => client.stop());
    client.start();
    await client.waitUntilConnected(5_000);

    // 4. Verify aggregated /api/hub/state includes local + online wsl node and scoped project ID.
    const stateRes = await fetch(`${server.url}/api/hub/state`);
    const state = (await stateRes.json()) as {
      nodes: Array<{ id: string; online: boolean; harnesses: Array<{ id: string }> }>;
      projects: Array<{ id: string; name: string; nodeId: string; nodeOnline: boolean }>;
    };
    expect(state.nodes.map((n) => n.id)).toEqual(["local", "wsl"]);
    const wslNode = state.nodes.find((n) => n.id === "wsl");
    expect(wslNode?.online).toBe(true);
    expect(wslNode?.harnesses[0]?.id).toBe("codex");
    const remoteProj = state.projects.find((p) => p.id === "wsl::demo-app-11223344");
    expect(remoteProj).toBeTruthy();
    expect(remoteProj?.nodeOnline).toBe(true);

    // 5. Verify scoped project HTTP proxy rewrites `?project=wsl::demo-app-11223344` -> `?project=demo-app-11223344`.
    const tasksRes = await fetch(`${server.url}/api/tasks?project=${encodeURIComponent("wsl::demo-app-11223344")}`);
    expect(tasksRes.status).toBe(200);
    const tasksBody = (await tasksRes.json()) as { project: string; items: Array<{ id: string }> };
    expect(tasksBody.project).toBe("demo-app-11223344");
    expect(tasksBody.items[0]?.id).toBe("task-wsl001");

    // 6. Verify multipart upload & download routed to remote node.
    const form = new FormData();
    form.append("files", new Blob(["hello-from-windows"], { type: "text/plain" }), "note.txt");
    const uploadRes = await fetch(`${server.url}/api/uploads?node=wsl`, { method: "POST", body: form });
    expect(uploadRes.status).toBe(201);
    const dlRes = await fetch(`${server.url}/api/uploads/ATT-wsl001?node=wsl`);
    expect(dlRes.status).toBe(200);
    expect(await dlRes.text()).toBe("hello-from-windows");

    // 7. Verify aggregated /api/hub/attention merges remote tasks with scoped projectId.
    const attRes = await fetch(`${server.url}/api/hub/attention`);
    const att = (await attRes.json()) as { tasks: Array<{ id: string; projectId: string; nodeId: string }> };
    expect(att.tasks.some((t) => t.id === "task-wsl001" && t.projectId === "wsl::demo-app-11223344" && t.nodeId === "wsl")).toBe(true);

    // 8. Verify real-time UI WebSocket receives rewritten projectId for remote events.
    const uiEvents: Array<Record<string, unknown>> = [];
    const uiWs = new WebSocket(`${server.url.replace("http://", "ws://")}/ws`);
    await new Promise<void>((resolve) => uiWs.addEventListener("open", () => resolve(), { once: true }));
    uiWs.addEventListener("message", (evt) => {
      uiEvents.push(JSON.parse(String(evt.data)) as Record<string, unknown>);
    });
    client.sendEvent({ type: "task.updated", projectId: "demo-app-11223344", taskId: "task-wsl001" });
    await new Promise((r) => setTimeout(r, 80));
    uiWs.close();
    expect(uiEvents.some((e) => e.type === "task.updated" && e.projectId === "wsl::demo-app-11223344" && e.nodeId === "wsl")).toBe(true);

    // 9. Verify remote PTY /ws/terminal tunneling.
    const termMessages: string[] = [];
    const termWs = new WebSocket(`${server.url.replace("http://", "ws://")}/ws/terminal?termId=term-wsl-1&node=wsl`);
    await new Promise<void>((resolve) => termWs.addEventListener("open", () => resolve(), { once: true }));
    const gotEcho = new Promise<void>((resolve) => {
      termWs.addEventListener("message", (evt) => {
        const text = String(evt.data);
        termMessages.push(text);
        if (text.includes("echo:")) resolve();
      });
    });
    termWs.send(JSON.stringify({ type: "input", data: "ls\n" }));
    await gotEcho;
    termWs.close();
    expect(termMessages.some((m) => m.includes("wsl-prompt$ "))).toBe(true);
    expect(terminalReceived.some((m) => m.includes("ls\\n"))).toBe(true);

    // 9b. Reject nested /api/nodes/ prefixes to prevent terminal guard bypass.
    const nestedRes = await fetch(`${server.url}/api/nodes/local/api/nodes/local/api/tasks/task-1/terminals`);
    expect(nestedRes.status).toBe(400);

    // 9c. Remote project activation persists across subsequent /api/hub/state reads.
    const activateRes = await fetch(
      `${server.url}/api/hub/projects/${encodeURIComponent("wsl::demo-app-11223344")}/activate`,
      { method: "POST" },
    );
    expect(activateRes.status).toBe(200);
    const afterActivate = (await (await fetch(`${server.url}/api/hub/state`)).json()) as { activeProjectId: string };
    expect(afterActivate.activeProjectId).toBe("wsl::demo-app-11223344");

    // 9c-2. Per-node modelVisibility preference proxies to the remote node cleanly.
    const prefRes = await fetch(`${server.url}/api/hub/preferences?node=wsl`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modelVisibility: { harnesses: { codex: { disabled: true } } } }),
    });
    expect(prefRes.status).toBe(200);
    expect(remoteSnapshot.modelVisibility?.harnesses?.codex?.disabled).toBe(true);

    // 9d. Remote sandbox preview allocates a Hub-side reverse proxy supporting both HTTP (+ cookies) and WebSocket HMR.
    const previewRes = await fetch(
      `${server.url}/api/tasks/task-wsl001/preview?project=${encodeURIComponent("wsl::demo-app-11223344")}`,
      { method: "POST" },
    );
    expect(previewRes.status).toBe(200);
    const previewPayload = (await previewRes.json()) as { preview: { state: string; port: number; url: string } };
    expect(previewPayload.preview.state).toBe("running");
    expect(previewPayload.preview.port).not.toBe(5173);
    expect(previewPayload.preview.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const proxiedHttp = await fetch(`${previewPayload.preview.url}/hello?v=1`, {
      headers: { Cookie: "mgs_session=secret-hub-token; theme=dark" },
    });
    expect(proxiedHttp.status).toBe(200);
    // Hub mgs_session cookie MUST be stripped in both request & response while preview cookies pass through.
    expect(await proxiedHttp.text()).toBe("preview-ok:GET:/hello?v=1:cookie=theme=dark");
    const setCookies = proxiedHttp.headers.get("set-cookie") ?? "";
    expect(setCookies).toContain("sid=preview123");
    expect(setCookies).not.toContain("mgs_session");

    // 204 & 304 bodyless responses succeed cleanly over the tunnel.
    expect((await fetch(`${previewPayload.preview.url}/no-content`)).status).toBe(204);
    expect((await fetch(`${previewPayload.preview.url}/not-modified`)).status).toBe(304);

    // WebSocket subprotocol negotiation (e.g. vite-hmr), empty text frame, and abnormal 1006 close normalization.
    const previewWsUrl = `${previewPayload.preview.url.replace("http://", "ws://")}/__vite_hmr`;
    const previewWs = new WebSocket(previewWsUrl, ["vite-hmr"]);
    const previewWsMsgs: string[] = [];
    await new Promise<void>((resolve) => previewWs.addEventListener("open", () => resolve(), { once: true }));
    expect(previewWs.protocol).toBe("vite-hmr");
    const gotHmrEcho = new Promise<void>((resolve) => {
      previewWs.addEventListener("message", (evt) => {
        const text = String(evt.data);
        previewWsMsgs.push(text);
        if (text === "hmr-echo:ping") resolve();
      });
    });
    const gotEmptyMsg = new Promise<void>((resolve) => {
      previewWs.addEventListener("message", (evt) => {
        if (String(evt.data) === "") resolve();
      });
    });
    previewWs.send("");
    await gotEmptyMsg;
    previewWs.send("ping");
    await gotHmrEcho;
    const closedPromise = new Promise<number>((resolve) => {
      previewWs.addEventListener("close", (evt) => resolve(evt.code), { once: true });
    });
    previewWs.send("close-1006");
    const closeCode = await closedPromise;
    expect(closeCode).toBe(1011);
    expect(previewWsMsgs).toContain("hmr-connected:/__vite_hmr");

    // Remote preview lifecycle stop event tears down the Hub proxy listener automatically.
    client.sendEvent({
      type: "task.updated",
      reason: "preview.updated",
      root: "/home/win/code/demo-app",
      taskId: "task-wsl001",
      previewState: "stopped",
      previewPort: null,
    });
    await new Promise((r) => setTimeout(r, 80));
    await expect(fetch(`${previewPayload.preview.url}/hello`)).rejects.toThrow();

    const delPreviewRes = await fetch(
      `${server.url}/api/tasks/task-wsl001/preview?project=${encodeURIComponent("wsl::demo-app-11223344")}`,
      { method: "DELETE" },
    );
    expect(delPreviewRes.status).toBe(200);
    expect(previewStopped).toBe(true);

    // 9d-2. Cross-node promote from Primary Hub general workspace to remote node project carries plan + summary.
    const genTaskRes = await fetch(`${server.url}/api/tasks?project=__general__`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "跨设备方案讨论", useWorktree: false }),
    });
    expect(genTaskRes.status).toBe(201);
    const genTask = (await genTaskRes.json()) as { detail: { state: { id: string } } };
    const genTaskId = genTask.detail.state.id;
    await fetch(`${server.url}/api/tasks/${genTaskId}/plan?project=__general__`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: "# 跨节点实施计划\n\n- 步骤一" }),
    });
    const promoteRes = await fetch(`${server.url}/api/tasks/${genTaskId}/promote?project=__general__`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetProjectId: "wsl::demo-app-11223344",
        title: "跨设备实施任务",
        useWorktree: true,
      }),
    });
    expect(promoteRes.status).toBe(201);
    const promoteJson = (await promoteRes.json()) as {
      projectId: string;
      projectName: string;
      copiedPlan: boolean;
      sourceClosed?: boolean;
      detail: { state: { id: string } };
    };
    expect(promoteJson.projectId).toBe("wsl::demo-app-11223344");
    expect(promoteJson.projectName).toBe("[Windows WSL] demo-app");
    expect(promoteJson.copiedPlan).toBe(true);
    expect(promoteJson.sourceClosed).toBe(true);
    expect(promoteJson.detail.state.id).toBe("task-wslprom01");
    expect(promotedImports).toHaveLength(1);
    expect(String(promotedImports[0]?.planMarkdown ?? "")).toContain("跨节点实施计划");

    // Source general conversation on Primary Hub is automatically closed and records remote target link.
    const srcAfterRemotePromote = await fetch(`${server.url}/api/tasks/${genTaskId}?project=__general__`).then((r) => r.json()) as {
      detail: {
        state: {
          status: string;
          promotedTo?: Array<{ projectId: string; projectName: string; taskId: string; taskTitle: string }>;
        };
      };
    };
    expect(srcAfterRemotePromote.detail.state.status).toBe("closed");
    expect(srcAfterRemotePromote.detail.state.promotedTo).toHaveLength(1);
    expect(srcAfterRemotePromote.detail.state.promotedTo?.[0]).toMatchObject({
      projectId: "wsl::demo-app-11223344",
      projectName: "[Windows WSL] demo-app",
      taskId: "task-wslprom01",
      taskTitle: "跨设备实施任务",
    });

    // 9e. Remote elicitation.pending event updates Hub pending cache immediately before snapshot push.
    client.sendEvent({
      type: "elicitation.pending",
      projectId: "demo-app-11223344",
      item: {
        elicitationId: "el-wsl-instant-1",
        runId: "run-wsl-9",
        root: "/home/win/code/demo-app",
        taskId: "task-wsl001",
        action: "turn",
        harness: "codex",
        message: "是否继续部署？",
        fields: [],
        requestedAt: Date.now(),
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    const stateWithElicit = (await (await fetch(`${server.url}/api/hub/state`)).json()) as {
      pendingElicitations: Array<{ elicitationId: string; projectId?: string }>;
    };
    expect(
      stateWithElicit.pendingElicitations.some(
        (e) => e.elicitationId === "el-wsl-instant-1" && e.projectId === "wsl::demo-app-11223344",
      ),
    ).toBe(true);

    // 9f. Rotating token out-of-band on disk revokes the open tunnel session automatically.
    rotateRegisteredNodeToken("wsl", hubDir);
    await new Promise((r) => setTimeout(r, 200));
    const afterRotateState = (await (await fetch(`${server.url}/api/hub/state`)).json()) as {
      nodes: Array<{ id: string; online: boolean }>;
    };
    expect(afterRotateState.nodes.find((n) => n.id === "wsl")?.online).toBe(false);

    // 10. Simulate Windows shutdown -> node remains offline, cached project stays visible, proxy returns 503 node_offline.
    client.stop();
    await new Promise((r) => setTimeout(r, 120));

    const offlineStateRes = await fetch(`${server.url}/api/hub/state`);
    const offlineState = (await offlineStateRes.json()) as {
      nodes: Array<{ id: string; online: boolean }>;
      projects: Array<{ id: string; nodeOnline: boolean }>;
    };
    expect(offlineState.nodes.find((n) => n.id === "wsl")?.online).toBe(false);
    expect(offlineState.projects.find((p) => p.id === "wsl::demo-app-11223344")?.nodeOnline).toBe(false);

    const offlineProxyRes = await fetch(`${server.url}/api/tasks?project=${encodeURIComponent("wsl::demo-app-11223344")}`);
    expect(offlineProxyRes.status).toBe(503);
    const offlineErr = (await offlineProxyRes.json()) as { error: { code: string } };
    expect(offlineErr.error.code).toBe("node_offline");

    // Verify helper still validates disk registration cleanly.
    expect(createRegisteredNode({ id: "second-box" }, hubDir).node.id).toBe("second-box");
  }, 15_000);

  test("RemotePreviewProxyManager enforces authentication and importPromotedTaskIntoProject validates staged IDs & attachment integrity", async () => {
    const { RemotePreviewProxyManager } = await import("../../src/hub/nodes/remote_preview_proxy.ts");
    const { importPromotedTaskIntoProject, readVerifiedPromotedAttachmentBytes } = await import("../../src/hub/promote.ts");
    const { listTasks } = await import("../../src/core/engine.ts");
    const { stageUpload } = await import("../../src/core/attachments.ts");

    // 1. Auth gating on RemotePreviewProxyManager
    const fakeTunnel = {
      proxyPreviewHttp: async () => new Response("secret", { status: 200 }),
      openPreviewWsStream: () => ({ send() {}, close() {} }),
    } as never;
    let allowAuth = false;
    const proxyMgr = new RemotePreviewProxyManager(fakeTunnel, "127.0.0.1", {
      authenticateRequest: () => allowAuth,
    });
    try {
      const { url } = proxyMgr.ensureProxy({
        nodeId: "wsl",
        localProjectId: "p1",
        taskId: "task-auth01",
        remotePort: 5173,
      });
      const unauthed = await fetch(`${url}/`);
      expect(unauthed.status).toBe(401);
      allowAuth = true;
      const authed = await fetch(`${url}/`);
      expect(authed.status).toBe(200);
      expect(await authed.text()).toBe("secret");
    } finally {
      proxyMgr.stopAll();
    }

    // 2. Source attachment digest verification rejects tampered files
    const tmpDir = makeTempDir("mgs-promote-sec-");
    const fakeFile = path.join(tmpDir, "note.txt");
    fs.writeFileSync(fakeFile, "tampered");
    expect(() =>
      readVerifiedPromotedAttachmentBytes({
        fullPath: fakeFile,
        meta: {
          id: "ATT-1",
          name: "note.txt",
          mimeType: "text/plain",
          size: 8,
          sha256: "0".repeat(64),
          addedAt: Date.now(),
        },
      }),
    ).toThrow(/完整性校验失败/);

    // 3. Invalid staged attachment ID fails BEFORE creating any task or worktree, and valid import preserves source/caption
    const prevHub = process.env.MANGOSTEEN_HUB_DIR;
    const isolatedHub = makeTempDir("mgs-promote-hub-");
    process.env.MANGOSTEEN_HUB_DIR = isolatedHub;
    const targetRepo = makeTempDir("mgs-promote-repo-");
    try {
      await expect(
        importPromotedTaskIntoProject({
          targetRoot: targetRepo,
          title: "Should Not Persist",
          useWorktree: false,
          stagedAttachmentIds: ["ATT-nonexistent-000000"],
        }),
      ).rejects.toThrow();
      expect(fs.existsSync(path.join(targetRepo, ".mangosteen"))).toBe(false);

      const staged = stageUpload([{ name: "diagram.txt", bytes: Buffer.from("arch diagram") }]);
      const res = await importPromotedTaskIntoProject({
        targetRoot: targetRepo,
        title: "Imported With Provenance",
        useWorktree: false,
        stagedAttachmentIds: [staged[0]!.id],
        attachmentMetadata: [{ stagedId: staged[0]!.id, source: "assistant", caption: "生成的架构图" }],
      });
      expect(listTasks(targetRepo).length).toBe(1);
      expect(res.task.attachments[0]?.source).toBe("assistant");
      expect(res.task.attachments[0]?.caption).toBe("生成的架构图");
    } finally {
      if (prevHub === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHub;
    }
  });

  test("supports mixed-version node handshakes (legacy omit, unknown capabilities, incompatible protocol) and warns on duplicate runtimeId without deduplicating projects", async () => {
    const hubDir = setupIsolatedHubDir();
    const localRoot = makeTempDir("mgs-mixed-ver-local-");
    const executor = new HubExecutor({ initialHarnesses: [] });
    const server: MangosteenServerHandle = await startMangosteenServer({
      root: localRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    stopCallbacks.push(() => server.stop());

    const health = (await (await fetch(`${server.url}/api/health`)).json()) as {
      runtimeId: string;
      capabilities: string[];
    };
    expect(typeof health.runtimeId).toBe("string");
    expect(health.capabilities).toContain("runtime-id");
    expect(health.capabilities).toContain("attached-runtime");
    expect(health.capabilities).toContain("scope-local");

    const legacyReg = createRegisteredNode({ id: "legacy-node", name: "Legacy Headless" }, hubDir);
    const dupA = createRegisteredNode({ id: "wsl-a", name: "WSL Alias A" }, hubDir);
    const dupB = createRegisteredNode({ id: "wsl-b", name: "WSL Alias B" }, hubDir);
    const selfDup = createRegisteredNode({ id: "self-clone", name: "Local Clone" }, hubDir);
    const badProto = createRegisteredNode({ id: "future-v99", name: "Future v99" }, hubDir);

    const wsBase = server.url.replace("http://", "ws://");

    // 1. Legacy headless node omitting protocolVersion, runtimeId, and capabilities connects cleanly.
    const legacyWs = new WebSocket(`${wsBase}/ws/node`, {
      headers: {
        Authorization: `Bearer ${legacyReg.token}`,
        "X-Mangosteen-Node-Id": "legacy-node",
      },
    } as unknown as string[]);
    stopCallbacks.push(() => legacyWs.close());
    const legacyAck = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for legacy hello_ack")), 5_000);
      legacyWs.addEventListener("open", () => {
        legacyWs.send(
          JSON.stringify({
            type: "hello",
            nodeId: "legacy-node",
            version: "6.9.0",
            platform: "linux",
            arch: "x64",
            hostname: "legacy-host",
            snapshot: {
              projects: [
                {
                  id: "legacy-proj",
                  name: "legacy-proj",
                  root: "/srv/legacy-proj",
                  initialized: true,
                  isGitRepo: true,
                  openCount: 0,
                  attentionCount: 0,
                  runningCount: 0,
                },
              ],
              harnesses: [],
              activeRuns: [],
              pendingElicitations: [],
              activeCooldowns: [],
              poolCooldowns: {},
            },
          }),
        );
      });
      legacyWs.addEventListener("message", (evt) => {
        const msg = JSON.parse(String(evt.data)) as Record<string, unknown>;
        if (msg.type === "hello_ack") {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });
    expect(legacyAck.protocolVersion).toBe(1);
    expect(legacyAck.hubRuntimeId).toBe(health.runtimeId);

    // 2. Incompatible protocolVersion (99) is rejected with 4026.
    const badProtoCloseCode = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for 4026 close")), 5_000);
      const ws = new WebSocket(`${wsBase}/ws/node`, {
        headers: {
          Authorization: `Bearer ${badProto.token}`,
          "X-Mangosteen-Node-Id": "future-v99",
        },
      } as unknown as string[]);
      ws.addEventListener("open", () => {
        ws.send(
          JSON.stringify({
            type: "hello",
            protocolVersion: 99,
            nodeId: "future-v99",
            version: "99.0.0",
            platform: "linux",
            arch: "x64",
            hostname: "future-host",
            snapshot: {
              projects: [],
              harnesses: [],
              activeRuns: [],
              pendingElicitations: [],
              activeCooldowns: [],
              poolCooldowns: {},
            },
          }),
        );
      });
      ws.addEventListener("close", (evt) => {
        clearTimeout(timer);
        resolve(evt.code);
      });
    });
    expect(badProtoCloseCode).toBe(4026);

    // 3. Two attached nodes reporting the SAME runtimeId + unknown future capability trigger warning
    //    without deduplicating remote projects on Ubuntu.
    const sharedRuntimeId = "11111111-2222-4333-8444-555555555555";
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };

    try {
      const makeSnapshot = (projId: string): NodeRuntimeSnapshot => ({
        runtimeId: sharedRuntimeId,
        protocolVersion: 1,
        capabilities: ["runtime-id", "attached-runtime", "scope-local", "future-unknown-cap-v9"],
        projects: [
          {
            id: projId,
            name: "demo",
            root: "/home/wsl/demo",
            initialized: true,
            isGitRepo: true,
            openCount: 1,
            attentionCount: 0,
            runningCount: 0,
          },
        ],
        harnesses: [],
        activeRuns: [],
        pendingElicitations: [],
        activeCooldowns: [],
        poolCooldowns: {},
      });

      const clientA = new NodeTunnelClient({
        hubUrl: server.url,
        nodeId: "wsl-a",
        token: dupA.token,
        version: "7.5.0",
        runtimeId: sharedRuntimeId,
        capabilities: ["runtime-id", "attached-runtime", "scope-local", "future-unknown-cap-v9"],
        getSnapshot: () => makeSnapshot("demo-1111"),
        handleHttp: async () => new Response("ok"),
      });
      stopCallbacks.push(() => clientA.stop());
      clientA.start();
      await clientA.waitUntilConnected(5_000);

      const clientB = new NodeTunnelClient({
        hubUrl: server.url,
        nodeId: "wsl-b",
        token: dupB.token,
        version: "7.5.0",
        runtimeId: sharedRuntimeId,
        capabilities: ["runtime-id", "attached-runtime", "scope-local"],
        getSnapshot: () => makeSnapshot("demo-1111"),
        handleHttp: async () => new Response("ok"),
      });
      stopCallbacks.push(() => clientB.stop());
      clientB.start();
      await clientB.waitUntilConnected(5_000);

      // 4. Remote node reporting the SAME runtimeId as local Ubuntu also triggers duplicateRuntimeWarning.
      const clientSelf = new NodeTunnelClient({
        hubUrl: server.url,
        nodeId: "self-clone",
        token: selfDup.token,
        version: "7.5.0",
        runtimeId: health.runtimeId,
        capabilities: ["runtime-id", "attached-runtime"],
        getSnapshot: () => ({
          projects: [],
          harnesses: [],
          activeRuns: [],
          pendingElicitations: [],
          activeCooldowns: [],
          poolCooldowns: {},
        }),
        handleHttp: async () => new Response("ok"),
      });
      stopCallbacks.push(() => clientSelf.stop());
      clientSelf.start();
      await clientSelf.waitUntilConnected(5_000);

      expect(warnings.some((w) => w.includes(sharedRuntimeId) && w.includes("wsl-b"))).toBe(true);
      expect(warnings.some((w) => w.includes(health.runtimeId) && w.includes("self-clone"))).toBe(true);

      const state = (await (await fetch(`${server.url}/api/hub/state`)).json()) as {
        runtimeId: string;
        capabilities: string[];
        nodes: Array<{
          id: string;
          online: boolean;
          runtimeId?: string;
          capabilities?: string[];
          duplicateRuntimeWarning?: boolean;
        }>;
        projects: Array<{ id: string; nodeId: string; runtimeId?: string }>;
      };

      expect(state.runtimeId).toBe(health.runtimeId);
      expect(state.capabilities).toEqual(health.capabilities);

      const legacySummary = state.nodes.find((n) => n.id === "legacy-node");
      expect(legacySummary?.online).toBe(true);
      expect(legacySummary?.runtimeId).toBeUndefined();
      expect(legacySummary?.duplicateRuntimeWarning).toBeUndefined();

      const aSummary = state.nodes.find((n) => n.id === "wsl-a");
      const bSummary = state.nodes.find((n) => n.id === "wsl-b");
      const selfSummary = state.nodes.find((n) => n.id === "self-clone");
      const localSummary = state.nodes.find((n) => n.id === "local");
      expect(aSummary?.runtimeId).toBe(sharedRuntimeId);
      expect(aSummary?.capabilities).toContain("future-unknown-cap-v9");
      expect(aSummary?.duplicateRuntimeWarning).toBe(true);
      expect(bSummary?.runtimeId).toBe(sharedRuntimeId);
      expect(bSummary?.duplicateRuntimeWarning).toBe(true);
      expect(selfSummary?.duplicateRuntimeWarning).toBe(true);
      expect(localSummary?.duplicateRuntimeWarning).toBe(true);

      // Remote projects MUST be annotated with runtimeId and NEVER deduplicated on Ubuntu.
      const projA = state.projects.find((p) => p.id === "wsl-a::demo-1111");
      const projB = state.projects.find((p) => p.id === "wsl-b::demo-1111");
      const projLegacy = state.projects.find((p) => p.id === "legacy-node::legacy-proj");
      expect(projA?.runtimeId).toBe(sharedRuntimeId);
      expect(projB?.runtimeId).toBe(sharedRuntimeId);
      expect(projLegacy).toBeTruthy();
      expect(projLegacy?.runtimeId).toBeUndefined();

      // Even after wsl-a goes offline, its cached project keeps its persisted runtimeId annotation
      // and duplicateRuntimeWarning stays active across registered nodes.
      clientA.stop();
      await new Promise((r) => setTimeout(r, 100));
      const afterDisconnect = (await (await fetch(`${server.url}/api/hub/state`)).json()) as {
        nodes: Array<{ id: string; online: boolean; runtimeId?: string; duplicateRuntimeWarning?: boolean }>;
        projects: Array<{ id: string; nodeOnline: boolean; runtimeId?: string }>;
      };
      expect(afterDisconnect.nodes.find((n) => n.id === "wsl-a")).toMatchObject({
        online: false,
        runtimeId: sharedRuntimeId,
        duplicateRuntimeWarning: true,
      });
      expect(afterDisconnect.projects.find((p) => p.id === "wsl-a::demo-1111")).toMatchObject({
        nodeOnline: false,
        runtimeId: sharedRuntimeId,
      });
    } finally {
      console.warn = origWarn;
    }
  }, 15_000);
});
