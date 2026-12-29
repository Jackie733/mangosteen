import { afterEach, describe, expect, it } from "bun:test";
import {
  api,
  reqJson,
  scratchFileUrl,
  stagedAttachmentUrl,
  taskAttachmentUrl,
  taskDiffImageUrl,
} from "../../src/web/api.ts";
import { isSameOriginDownloadUrl } from "../../src/web/components/mangosteen/AttachmentPreview.tsx";
import {
  getRuntimeFetchCredentials,
  getRuntimeRequestHeaders,
  getRuntimeTransport,
  isTrustedApiUrl,
  resolveApiUrl,
  resolvePreviewUrl,
  resolveWsUrl,
  setRuntimeTransport,
  subscribeRuntimeTransport,
} from "../../src/web/lib/runtimeTransport.ts";
import {
  connectMangosteenWs,
  qk,
  queryClient,
  sendGatewayKeepalivePing,
  switchActiveRuntimeTransport,
} from "../../src/web/queries.ts";
import { useStreamStore } from "../../src/web/stores/streamStore.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
const originalWebSocket = globalThis.WebSocket;
const originalDocument = globalThis.document;

function setFakeWindow(location: Partial<Location>) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      location: {
        protocol: "http:",
        host: "127.0.0.1:4318",
        origin: "http://127.0.0.1:4318",
        href: "http://127.0.0.1:4318/",
        pathname: "/",
        search: "",
        ...location,
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
}

afterEach(() => {
  setRuntimeTransport(null);
  queryClient.clear();
  useStreamStore.getState().resetAll();
  useUiStore.getState().setRuntimeId(null);
  useUiStore.getState().selectTask(null, null, { history: "none" });
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: originalWindow,
  });
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: originalWebSocket,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: originalDocument,
  });
});

describe("runtimeTransport core primitives", () => {
  it("defaults to relative-path browser/mobile parity", () => {
    setFakeWindow({
      protocol: "https:",
      host: "mgs.example.com",
      origin: "https://mgs.example.com",
    });

    expect(getRuntimeTransport()).toEqual({
      apiBaseUrl: "",
      profileId: null,
      runtimeId: null,
      generation: null,
      scopeLocal: false,
    });
    expect(resolveApiUrl("/api/hub/state")).toBe("/api/hub/state");
    expect(resolveApiUrl("api/hub/state")).toBe("api/hub/state");
    expect(resolveApiUrl("https://other.example.com/a")).toBe("https://other.example.com/a");
    expect(resolvePreviewUrl("/preview/task-1/")).toBe("/preview/task-1/");
    expect(resolveWsUrl("/ws")).toBe("wss://mgs.example.com/ws");
    expect(resolveWsUrl("/ws/terminal?termId=term-1")).toBe("wss://mgs.example.com/ws/terminal?termId=term-1");
    expect(getRuntimeRequestHeaders()).toEqual({});
    expect(getRuntimeFetchCredentials()).toBe("same-origin");
  });

  it("normalizes trailing slashes, notifies subscribers on change, and resets on null", () => {
    const events: Array<string> = [];
    const unsub = subscribeRuntimeTransport((cfg) => {
      events.push(`${cfg.apiBaseUrl}|${cfg.profileId}|${cfg.generation}|${cfg.scopeLocal}`);
    });

    const cfg1 = setRuntimeTransport({
      apiBaseUrl: "  http://127.0.0.1:43180/p/prof-1///  ",
      profileId: "prof-1",
      runtimeId: "rt-1",
      generation: 3,
      scopeLocal: true,
    });
    expect(cfg1).toEqual({
      apiBaseUrl: "http://127.0.0.1:43180/p/prof-1",
      profileId: "prof-1",
      runtimeId: "rt-1",
      generation: 3,
      scopeLocal: true,
    });
    expect(events).toEqual(["http://127.0.0.1:43180/p/prof-1|prof-1|3|true"]);

    // Identical update does not re-fire subscribers.
    setRuntimeTransport({ apiBaseUrl: "http://127.0.0.1:43180/p/prof-1/" });
    expect(events).toHaveLength(1);

    // Partial update merges and fires subscribers.
    setRuntimeTransport({ generation: 4 });
    expect(events).toEqual([
      "http://127.0.0.1:43180/p/prof-1|prof-1|3|true",
      "http://127.0.0.1:43180/p/prof-1|prof-1|4|true",
    ]);

    // Null resets back to default browser parity.
    setRuntimeTransport(null);
    expect(getRuntimeTransport()).toEqual({
      apiBaseUrl: "",
      profileId: null,
      runtimeId: null,
      generation: null,
      scopeLocal: false,
    });
    expect(events).toHaveLength(3);

    unsub();
    setRuntimeTransport({ apiBaseUrl: "http://127.0.0.1:43180/p/prof-2" });
    expect(events).toHaveLength(3);
  });

  it("resolves API, WS (with scopeLocal), and Preview URLs against active bridge base", () => {
    setRuntimeTransport({
      apiBaseUrl: "http://127.0.0.1:43180/p/prof-1/",
      profileId: "prof-1",
      generation: 7,
      scopeLocal: true,
    });

    expect(resolveApiUrl("/api/hub/state")).toBe("http://127.0.0.1:43180/p/prof-1/api/hub/state");
    expect(resolveApiUrl("api/health")).toBe("http://127.0.0.1:43180/p/prof-1/api/health");
    expect(resolveApiUrl("https://already.absolute/x")).toBe("https://already.absolute/x");

    expect(resolveWsUrl("/ws")).toBe("ws://127.0.0.1:43180/p/prof-1/ws?scope=local");
    expect(resolveWsUrl("/ws?token=abc")).toBe("ws://127.0.0.1:43180/p/prof-1/ws?token=abc&scope=local");
    expect(resolveWsUrl("/ws?scope=all")).toBe("ws://127.0.0.1:43180/p/prof-1/ws?scope=all");
    expect(resolveWsUrl("/ws/terminal?termId=t-1&node=wsl")).toBe(
      "ws://127.0.0.1:43180/p/prof-1/ws/terminal?termId=t-1&node=wsl",
    );

    expect(resolvePreviewUrl("/preview/task-9/index.html")).toBe(
      "http://127.0.0.1:43180/p/prof-1/preview/task-9/index.html",
    );
    expect(resolvePreviewUrl("http://localhost:5173/")).toBe("http://localhost:5173/");

    setRuntimeTransport({ apiBaseUrl: "https://bridge.internal/p/prof-2", scopeLocal: false });
    expect(resolveWsUrl("/ws")).toBe("wss://bridge.internal/p/prof-2/ws");
    expect(resolveWsUrl("/ws/terminal?termId=t-2")).toBe("wss://bridge.internal/p/prof-2/ws/terminal?termId=t-2");
  });

  it("validates trusted API URLs for same-origin and active bridge origin while rejecting unsafe URLs", () => {
    setFakeWindow({
      protocol: "http:",
      host: "tauri.localhost",
      origin: "http://tauri.localhost",
    });

    setRuntimeTransport({
      apiBaseUrl: "http://127.0.0.1:43180/p/prof-1",
      profileId: "prof-1",
    });

    // Relative paths & same-origin & active bridge origin are trusted.
    expect(isTrustedApiUrl("/api/tasks/t1/attachments/a1")).toBe(true);
    expect(isTrustedApiUrl("http://tauri.localhost/api/tasks/t1/attachments/a1")).toBe(true);
    expect(isTrustedApiUrl("http://127.0.0.1:43180/p/prof-1/api/tasks/t1/attachments/a1")).toBe(true);
    expect(isTrustedApiUrl("http://127.0.0.1:43180/p/prof-1/api/tasks/t1/diff/file?path=hero.png")).toBe(true);

    // External origins, protocol-relative, javascript:, data:, file: are rejected.
    expect(isTrustedApiUrl("javascript:alert(1)")).toBe(false);
    expect(isTrustedApiUrl("JAVASCRIPT:alert(1)")).toBe(false);
    expect(isTrustedApiUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isTrustedApiUrl("file:///etc/passwd")).toBe(false);
    expect(isTrustedApiUrl("//evil.example.com/a.png")).toBe(false);
    expect(isTrustedApiUrl("/\\evil.example.com/a.png")).toBe(false);
    expect(isTrustedApiUrl("https://evil.example.com/a.png")).toBe(false);
    expect(isTrustedApiUrl("http://127.0.0.1:43181/p/prof-1/api/tasks/t1/attachments/a1")).toBe(false);
    expect(isTrustedApiUrl("")).toBe(false);

    // AttachmentPreview download helper trusts bridge URLs and blob/data while rejecting external/javascript.
    expect(isSameOriginDownloadUrl("http://127.0.0.1:43180/p/prof-1/api/tasks/t1/attachments/a1")).toBe(true);
    expect(isSameOriginDownloadUrl("blob:http://tauri.localhost/123")).toBe(true);
    expect(isSameOriginDownloadUrl("data:image/png;base64,AAA")).toBe(true);
    expect(isSameOriginDownloadUrl("https://evil.example.com/pic.png")).toBe(false);
    expect(isSameOriginDownloadUrl("javascript:alert(1)")).toBe(false);
  });
});

describe("api.ts and gateway keepalive transport wiring", () => {
  it("injects X-Mangosteen-Generation, switches credentials to omit on bridge, and preserves caller headers", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    // Default browser/mobile mode -> relative URL, same-origin credentials, no generation header.
    await reqJson("/api/hub/version");
    expect(calls[0]!.url).toBe("/api/hub/version");
    expect(calls[0]!.init?.credentials).toBe("same-origin");
    expect(calls[0]!.init?.headers).toEqual({});

    // Bridge mode -> resolved URL, omit credentials, X-Mangosteen-Generation injected.
    setRuntimeTransport({
      apiBaseUrl: "http://127.0.0.1:43180/p/prof-1",
      profileId: "prof-1",
      generation: 42,
      scopeLocal: true,
    });

    await reqJson("/api/tasks", {
      method: "POST",
      body: JSON.stringify({ title: "hello" }),
      headers: { "X-Custom": "1" },
    });
    expect(calls[1]!.url).toBe("http://127.0.0.1:43180/p/prof-1/api/tasks");
    expect(calls[1]!.init?.credentials).toBe("omit");
    expect(calls[1]!.init?.headers).toEqual({
      "X-Mangosteen-Generation": "42",
      "Content-Type": "application/json",
      "X-Custom": "1",
    });

    // Caller headers are not clobbered even when overriding generation header case-insensitively.
    await reqJson("/api/health", {
      headers: { "x-mangosteen-generation": "99" },
    });
    expect(calls[2]!.init?.headers).toEqual({ "x-mangosteen-generation": "99" });

    // Attachment / scratch / diff / upload URL builders resolve through active apiBaseUrl.
    expect(taskAttachmentUrl("t-1", "att-1", "proj-a")).toBe(
      "http://127.0.0.1:43180/p/prof-1/api/tasks/t-1/attachments/att-1?project=proj-a",
    );
    expect(stagedAttachmentUrl("att-2")).toBe("http://127.0.0.1:43180/p/prof-1/api/uploads/att-2");
    expect(scratchFileUrl("t-1", "out.png", { raw: true }, "proj-a")).toBe(
      "http://127.0.0.1:43180/p/prof-1/api/tasks/t-1/scratch-files/content?path=out.png&raw=1&project=proj-a",
    );
    expect(taskDiffImageUrl("t-1", "hero.png", { download: true }, "proj-a")).toBe(
      "http://127.0.0.1:43180/p/prof-1/api/tasks/t-1/diff/file?path=hero.png&download=1&project=proj-a",
    );

    // hubState & hubAttention automatically add scope=local when scopeLocal=true unless overridden.
    await api.hubState(false);
    await api.hubState(true, "all");
    await api.hubAttention();
    await api.hubAttention("all");
    expect(calls[3]!.url).toBe("http://127.0.0.1:43180/p/prof-1/api/hub/state?scope=local");
    expect(calls[4]!.url).toBe("http://127.0.0.1:43180/p/prof-1/api/hub/state?stats=1&scope=all");
    expect(calls[5]!.url).toBe("http://127.0.0.1:43180/p/prof-1/api/hub/attention?scope=local");
    expect(calls[6]!.url).toBe("http://127.0.0.1:43180/p/prof-1/api/hub/attention?scope=all");

    // sendGatewayKeepalivePing also resolves URL + generation header + credentials: "omit".
    const keepaliveCalls: Array<{ url: string; init?: RequestInit }> = [];
    const pingRes = await sendGatewayKeepalivePing((async (input: RequestInfo | URL, init?: RequestInit) => {
      keepaliveCalls.push({ url: String(input), init });
      return new Response(JSON.stringify({ authenticated: true }), { status: 200 });
    }) as unknown as typeof fetch);
    expect(pingRes).toBe("ok");
    expect(keepaliveCalls[0]!.url).toBe("http://127.0.0.1:43180/p/prof-1/api/auth/status");
    expect(keepaliveCalls[0]!.init).toEqual({
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      headers: { "X-Mangosteen-Generation": "42" },
    });
  });
});

describe("switchActiveRuntimeTransport and connectMangosteenWs isolation", () => {
  it("clears query cache, resets streamStore, syncs runtime storage scope, and updates uiStore selection on switch", () => {
    // Seed Device A state in queryClient, streamStore, and uiStore.
    switchActiveRuntimeTransport(
      {
        apiBaseUrl: "http://127.0.0.1:43180/p/dev-a",
        profileId: "dev-a",
        runtimeId: "rt-dev-a",
        generation: 1,
        scopeLocal: true,
      },
      { projectId: "proj-a", taskId: "task-a1" },
    );

    queryClient.setQueryData(qk.hub, { hubMode: true, projects: [{ id: "proj-a" }] });
    queryClient.setQueryData(qk.task("proj-a", "task-a1"), { detail: { state: { id: "task-a1" } } });
    useStreamStore.getState().handleRunStarted(
      {
        id: "run-a1",
        taskId: "task-a1",
        root: "/repo-a",
        projectId: "proj-a",
        action: "turn",
        harness: "codex",
        model: "gpt-5.4",
        status: "running",
        startedAt: 1000,
        endedAt: null,
        exitCode: null,
        durationMs: 0,
        waitingElicitationCount: 0,
      },
      1000,
    );
    useStreamStore.getState().handleRunDelta("run-a1", "text", "device A streaming output", 1005);
    useStreamStore.getState().handleElicitationPending(
      {
        elicitationId: "el-a1",
        runId: "run-a1",
        root: "/repo-a",
        taskId: "task-a1",
        projectId: "proj-a",
        action: "turn",
        harness: "codex",
        message: "Run tests?",
        fields: [],
        requestedAt: 1010,
      },
      1010,
    );

    expect(queryClient.getQueryData(qk.hub)).toBeDefined();
    expect(Object.keys(useStreamStore.getState().activeRuns)).toEqual(["run-a1"]);
    expect(useStreamStore.getState().deltasByRun["run-a1"]?.text).toBe("device A streaming output");
    expect(useStreamStore.getState().pendingElicitations).toHaveLength(1);
    expect(useUiStore.getState().activeProjectId).toBe("proj-a");
    expect(useUiStore.getState().selectedTaskId).toBe("task-a1");
    expect(useUiStore.getState().runtimeId).toBe("rt-dev-a");

    // Repeating the exact same transport target does NOT wipe cache or stream state.
    switchActiveRuntimeTransport({
      apiBaseUrl: "http://127.0.0.1:43180/p/dev-a/",
      profileId: "dev-a",
      runtimeId: "rt-dev-a",
      generation: 1,
      scopeLocal: true,
    });
    expect(queryClient.getQueryData(qk.hub)).toBeDefined();
    expect(Object.keys(useStreamStore.getState().activeRuns)).toEqual(["run-a1"]);

    // Switching to Device B wipes all Device A queries & live stream buffers cleanly!
    switchActiveRuntimeTransport(
      {
        apiBaseUrl: "http://127.0.0.1:43180/p/dev-b",
        profileId: "dev-b",
        runtimeId: "rt-dev-b",
        generation: 2,
        scopeLocal: true,
      },
      { projectId: "proj-b", taskId: null },
    );

    expect(queryClient.getQueryData(qk.hub)).toBeUndefined();
    expect(queryClient.getQueryData(qk.task("proj-a", "task-a1"))).toBeUndefined();
    expect(useStreamStore.getState().activeRuns).toEqual({});
    expect(useStreamStore.getState().deltasByRun).toEqual({});
    expect(useStreamStore.getState().tracesByRun).toEqual({});
    expect(useStreamStore.getState().pendingElicitations).toEqual([]);
    expect(useStreamStore.getState().wsConnected).toBe(false);
    expect(useUiStore.getState().runtimeId).toBe("rt-dev-b");
    expect(useUiStore.getState().activeProjectId).toBe("proj-b");
    expect(useUiStore.getState().selectedTaskId).toBeNull();
    expect(getRuntimeTransport()).toEqual({
      apiBaseUrl: "http://127.0.0.1:43180/p/dev-b",
      profileId: "dev-b",
      runtimeId: "rt-dev-b",
      generation: 2,
      scopeLocal: true,
    });
  });

  it("defers WS connection when waitForBaseUrl is true and reconnects cleanly across device switches", () => {
    setFakeWindow({
      protocol: "http:",
      host: "tauri.localhost",
      origin: "http://tauri.localhost",
    });

    interface FakeWsInstance {
      url: string;
      readyState: number;
      closed: boolean;
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      close: () => void;
      send: (data: string) => void;
    }

    const openedSockets: FakeWsInstance[] = [];
    class FakeWebSocket implements FakeWsInstance {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      url: string;
      readyState = FakeWebSocket.OPEN;
      closed = false;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;

      constructor(url: string) {
        this.url = url;
        openedSockets.push(this);
      }

      close() {
        this.closed = true;
        this.readyState = FakeWebSocket.CLOSED;
      }

      send(_data: string) {}
    }

    Object.defineProperty(globalThis, "WebSocket", {
      configurable: true,
      writable: true,
      value: FakeWebSocket,
    });

    const disconnect = connectMangosteenWs({ waitForBaseUrl: true });

    // Never tries to open ws://tauri.localhost/ws while apiBaseUrl is empty.
    expect(openedSockets).toHaveLength(0);

    // Selecting Device A opens Device A's scoped WS.
    switchActiveRuntimeTransport({
      apiBaseUrl: "http://127.0.0.1:43180/p/dev-a",
      profileId: "dev-a",
      runtimeId: "rt-dev-a",
      generation: 1,
      scopeLocal: true,
    });
    expect(openedSockets).toHaveLength(1);
    expect(openedSockets[0]!.url).toBe("ws://127.0.0.1:43180/p/dev-a/ws?scope=local");
    expect(openedSockets[0]!.closed).toBe(false);

    // Switching to Device B cleanly closes Device A's socket and opens Device B's socket.
    switchActiveRuntimeTransport({
      apiBaseUrl: "http://127.0.0.1:43180/p/dev-b",
      profileId: "dev-b",
      runtimeId: "rt-dev-b",
      generation: 2,
      scopeLocal: true,
    });
    expect(openedSockets[0]!.closed).toBe(true);
    expect(openedSockets[0]!.onmessage).toBeNull();
    expect(openedSockets).toHaveLength(2);
    expect(openedSockets[1]!.url).toBe("ws://127.0.0.1:43180/p/dev-b/ws?scope=local");
    expect(openedSockets[1]!.closed).toBe(false);

    // Generation bump on the same device also reconnects cleanly.
    switchActiveRuntimeTransport({ generation: 3 });
    expect(openedSockets[1]!.closed).toBe(true);
    expect(openedSockets).toHaveLength(3);
    expect(openedSockets[2]!.url).toBe("ws://127.0.0.1:43180/p/dev-b/ws?scope=local");

    // Resetting to null closes active socket and stays disconnected under waitForBaseUrl.
    switchActiveRuntimeTransport(null);
    expect(openedSockets[2]!.closed).toBe(true);
    expect(openedSockets).toHaveLength(3);

    disconnect();
  });
});
