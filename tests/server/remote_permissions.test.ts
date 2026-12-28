import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendTaskMessage, createTask, initProject, tasksIndexPath } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import { readHubConfig, registerHubProject, removeHubProject, updateHubProject } from "../../src/hub/registry.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";
import { readRemoteConfig } from "../../src/server/remote_config.ts";
import { remoteEvent } from "../../src/server/remote_reader.ts";

const prev = process.env.MANGOSTEEN_HUB_DIR;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-permissions-"));
const dir = path.join(temp, "hub");
const host = "127.0.0.1";
let primary: MangosteenServerHandle;
let base: string;
let a: Awaited<ReturnType<typeof fixture>>;
let b: typeof a;
let token = "";
let password = "";
const headers = () => ({ origin: base.replace("http:", "https:"), "x-forwarded-proto": "https", cookie: token });

async function fixture(name: string) {
  const root = path.join(temp, name);
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  git("init", "-b", "main");
  fs.writeFileSync(path.join(root, "example.txt"), "original\n");
  git("add", ".");
  git("-c", "user.name=MGS", "-c", "user.email=mgs@example.test", "commit", "-m", "base");
  await initProject(root, { name });
  const task = await createTask(root, { title: name, worktree: { enabled: false } });
  await appendTaskMessage(root, task.id, { role: "assistant", runId: "run-" + name, text: name + " response" });
  fs.writeFileSync(path.join(root, "example.txt"), name + " change\n");
  return { ...registerHubProject(root).project, task: task.id };
}

async function get(route: string, extra: Record<string, string> = {}) {
  return fetch(base + route, { headers: { ...headers(), ...extra } });
}

async function login() {
  const response = await fetch(base + "/api/auth/login", {
    method: "POST", headers: { ...headers(), "content-type": "application/json" }, body: JSON.stringify({ password }),
  });
  expect(response.status).toBe(200);
  token = response.headers.get("set-cookie")!.split(";")[0]!;
}

beforeAll(async () => {
  process.env.MANGOSTEEN_HUB_DIR = dir;
  a = await fixture("VISIBLE");
  b = await fixture("PRIVATE");
  const probe = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  base = `http://${host}:${port}`;
  const cli = Bun.spawnSync([process.execPath, "src/cli/index.ts", "remote", "enable", "--bind", host,
    "--peer", host, "--port", String(port), "--projects", a.id, "--origin", headers().origin, "--json"],
    { env: { ...process.env, MANGOSTEEN_HUB_DIR: dir } });
  expect(cli.exitCode, cli.stderr.toString()).toBe(0);
  password = JSON.parse(cli.stdout.toString()).password;
  const executor = new HubExecutor({ harnessProbe: async () => [], driverRegistry: new RunDriverRegistry([]) });
  executor.getRuntimeSignalsForRoot = () => new Map([
    [a.task, { isRunning: true, waitingElicitationCount: 0 }],
    [b.task, { isRunning: true, waitingElicitationCount: 0 }],
  ]);
  primary = await startMangosteenServer({
    hubMode: true, root: a.root, port: 0,
    executor,
  });
  await login();
}, 30_000);

afterAll(async () => {
  primary?.stop();
  await primary?.waitForShutdown?.();
  if (prev === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prev;
  fs.rmSync(temp, { recursive: true, force: true });
});

test("remote API returns only the granted project and bounded views without changing active project or index", async () => {
  const active = readHubConfig().activeProjectId;
  const before = fs.readFileSync(tasksIndexPath(a.root), "utf8");
  const task = "/api/tasks/" + a.task;
  for (const [route, expected] of [
    ["/api/hub/state", a.id],
    ["/api/hub/attention", "tasks"],
    ["/api/tasks?project=" + a.id, a.task],
    [task + "?project=" + a.id, "VISIBLE response"],
    [task + "/diff?project=" + a.id, "example.txt"],
    [task + "/diff?text=1&project=" + a.id, "VISIBLE change"],
  ]) {
    const res = await get(route);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const data = await res.text();
    expect(data).toContain(expected);
    expect(data).not.toContain("PRIVATE");
    expect(data).not.toContain(temp);
    expect(data).not.toContain("providerSessions");
    if (!route.includes("text=1")) expect(data).not.toContain("VISIBLE change");
  }
  const inbox = await (await get("/api/hub/attention")).json() as { running: { id: string }[] };
  expect(inbox.running.map(item => item.id)).toEqual([a.task]);
  expect(await (await get(task + "?project=" + a.id)).text()).toContain('"runId":"run-VISIBLE"');
  expect(readHubConfig().activeProjectId).toBe(active);
  expect(fs.readFileSync(tasksIndexPath(a.root), "utf8")).toBe(before);
  const local = await fetch(primary.url + "/api/auth/status");
  expect(await local.json()).toMatchObject({ required: false, authenticated: true });
});

test("closed route set rejects cross-project reads, ambiguous selectors, desktop operations and SPA fallbacks", async () => {
  const tasks = "/api/tasks";
  const selected = "?project=" + a.id;
  for (const route of [
    tasks, tasks + "?project=" + b.id, tasks + selected + "&project=" + b.id,
    tasks + selected + "&node=local", tasks + "?project=__general__", tasks + "/" + b.task + selected,
    tasks + "/" + a.task + "/terminals" + selected, tasks + "/" + a.task + "/diff/file" + selected,
    "/api/nodes/local/api/tasks" + selected, "/api/hub/nodes", "/api/health", "/api/hub/preferences",
    "/api/uploads", "/api/future-route", "/ws/node", "/ws/terminal", "/chunks/unknown.js", "/preview",
  ]) {
    const res = await get(route);
    expect(res.status, route).toBe(403);
    expect(await res.text()).toBe("{}");
  }
  expect((await get(tasks + selected, { "x-mangosteen-project": b.id })).status).toBe(403);
  expect((await fetch(base + tasks + "/" + a.task + "/turns" + selected, { method: "POST", headers: headers() })).status).toBe(403);
  expect((await fetch(base + tasks + "/" + a.task + "/retry" + selected, { method: "POST", headers: headers() })).status).toBe(403);
  expect((await get("/?project=" + a.id + "&task=" + a.task)).headers.get("content-type")).toContain("text/html");
  expect((await get("/app.js")).status).toBe(200);
});

test("event projection requires local provenance and does not forward traces, metadata or foreign projects", () => {
  const cfg = readRemoteConfig(dir)!;
  const delta = { type: "run.delta", runId: "run-123", taskId: a.task, kind: "text", text: "hello", root: a.root };
  for (const change of [
    { root: b.root }, { root: undefined }, { projectId: b.id }, { nodeId: "remote" },
    { kind: "thinking" }, { type: "run.log" }, { type: "run.trace" }, { type: "unknown" },
  ]) expect(remoteEvent(cfg, { ...delta, ...change })).toBeNull();
  const event = remoteEvent(cfg, { ...delta, secret: "PRIVATE" });
  expect(event).toMatchObject({ projectId: a.id, taskId: a.task, text: "hello" });
  expect(event).not.toHaveProperty("root");
  expect(event).not.toHaveProperty("secret");
});

test("an existing project ID cannot transfer a grant to a new directory", async () => {
  const moved = await fixture("UNAPPROVED");
  removeHubProject(moved.id);
  updateHubProject(a.id, { root: moved.root });
  try {
    expect((await get("/api/tasks?project=" + a.id)).status).toBe(403);
  } finally {
    updateHubProject(a.id, { root: a.root });
  }
  expect((await get("/api/hub/state")).status).toBe(401);
  await login();
});

test("a remote-only socket receives local updates and loses access when a project is removed", async () => {
  const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", { headers: headers() } as unknown as string[]);
  const events: string[] = [];
  const received = new Promise<void>(resolve => {
    ws.onmessage = ({ data }) => {
      events.push(String(data));
      if (String(data).includes(a.task)) resolve();
    };
  });
  const closed = new Promise<void>(resolve => { ws.onclose = () => resolve(); });
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("Handshake failed"));
  });
  await appendTaskMessage(b.root, b.task, { role: "user", text: "PRIVATE" });
  await appendTaskMessage(a.root, a.task, { role: "user", text: "VISIBLE" });
  await received;
  expect(events.join("")).not.toContain(b.task);
  expect(events.join("")).not.toContain("PRIVATE");
  expect(events.join("")).not.toContain(temp);
  removeHubProject(a.id);
  await closed;
  expect((await get("/api/hub/state")).status).toBe(403);
  registerHubProject(a.root);
  expect((await get("/api/hub/state")).status).toBe(401);
}, 8000);

test("P2 #10: remote_reader excludes file-scoped partial delegated reviews from recentMessages", async () => {
  await login();
  const { mutateTask } = await import("../../src/core/task_store.ts");
  const commit = execFileSync("git", ["-C", a.root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const hash = "a".repeat(64);
  await mutateTask(a.root, a.task, undefined, (cur, now) => ({
    state: {
      ...cur,
      messages: [
        ...cur.messages,
        {
          id: "msg-del-remote",
          runId: "run-del-remote",
          role: "reviewer",
          at: now,
          text: "DELEGATED_PARTIAL_ONLY_MARKER",
          harness: "codex",
          model: "reader",
          delegation: {
            kind: "review",
            status: "succeeded",
            delegatedByRunId: "run-VISIBLE",
            sourceMessageId: "msg-src",
            dispatchSeq: 1,
            commit,
            tree: hash,
            baseline: commit,
            tip: commit,
            files: ["example.txt"],
            objective: "partial check",
          },
          reviewReport: {
            id: "run-del-remote",
            reviewerHarness: "codex",
            reviewerModel: "reader",
            verdict: "pass",
            summary: "DELEGATED_PARTIAL_ONLY_MARKER",
            markdown: "DELEGATED_PARTIAL_ONLY_MARKER",
            reviewedAt: now,
            reviewedCommit: commit,
            reviewedCodeTreeHash: hash,
            reviewedBaseBranchHead: commit,
            evidence: {
              dispatchSeq: 1,
              baselineHead: commit,
              requirements: hash,
              scope: hash,
              coverage: "partial",
            },
          },
        },
      ],
    },
  }));
  const res = await get(`/api/tasks/${a.task}?project=${a.id}`);
  expect(res.status).toBe(200);
  const body = await res.text();
  expect(body).toContain("VISIBLE response");
  expect(body).not.toContain("DELEGATED_PARTIAL_ONLY_MARKER");
});
