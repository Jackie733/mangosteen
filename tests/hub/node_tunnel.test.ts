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

    // 9d. Remote sandbox preview is explicitly rejected rather than returning a broken 127.0.0.1 URL.
    const previewRes = await fetch(
      `${server.url}/api/tasks/task-wsl001/preview?project=${encodeURIComponent("wsl::demo-app-11223344")}`,
      { method: "POST" },
    );
    expect(previewRes.status).toBe(500);
    const previewErr = (await previewRes.json()) as { error: { code: string } };
    expect(previewErr.error.code).toBe("capability_unsupported");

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
});
