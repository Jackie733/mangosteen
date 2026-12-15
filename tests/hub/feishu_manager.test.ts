import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTask, ensureGeneralWorkspaceInitializedSync } from "../../src/core/engine.ts";
import { createChannelStore } from "../../src/hub/channels/channel_store.ts";
import { feishuSecretPath, type FeishuConnectionCallbacks } from "../../src/hub/channels/feishu.ts";
import { createFeishuChannelManager } from "../../src/hub/channels/feishu_manager.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { readHubConfig } from "../../src/hub/registry.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

const FEISHU_ENV = ["MANGOSTEEN_FEISHU_APP_ID", "MANGOSTEEN_FEISHU_APP_SECRET_FILE", "MANGOSTEEN_FEISHU_OPEN_ID"] as const;
const saved = Object.fromEntries([...FEISHU_ENV, "MANGOSTEEN_HUB_DIR"].map((key) => [key, process.env[key]]));
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function hubDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-feishu-mgr-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.MANGOSTEEN_HUB_DIR = dir;
  for (const key of FEISHU_ENV) delete process.env[key];
  return dir;
}

function managerFixture() {
  const dir = hubDir();
  const { root } = ensureGeneralWorkspaceInitializedSync();
  const projectRoot = path.join(dir, "proj-a");
  fs.mkdirSync(projectRoot, { recursive: true });
  const starts: Array<{
    appId: string;
    appSecret: string;
    openId: string;
    callbacks: FeishuConnectionCallbacks;
    onFocusChange?: () => void;
    defaultWorkspace?: () => { id: string; name: string; root: string };
  }> = [];
  const attentions: unknown[] = [];
  const sent: string[] = [];
  let stops = 0;
  let statusChanges = 0;
  const store = createChannelStore(path.join(dir, "channels", "feishu.json"));
  let projects = [{ id: "proj-a", name: "项目A", root: projectRoot }];
  const manager = createFeishuChannelManager({
    channel: {
      general: { id: "__general__", name: "通用", root },
      projects: () => projects,
      executor: {} as never,
      onTaskUpdated() {},
    },
    store,
    onStatusChange: () => statusChanges++,
    async startChannel(config, deps, callbacks = {}) {
      starts.push({ ...config, callbacks, onFocusChange: deps.onFocusChange, defaultWorkspace: deps.defaultWorkspace });
      return {
        async sendText(text) {
          sent.push(text);
        },
        notifyAttention: (event) => attentions.push(event),
        stop: () => stops++,
      };
    },
  });
  cleanups.push(() => manager.stop());
  return {
    dir, root, projectRoot, store, attentions, manager, starts, sent,
    setProjects: (next: typeof projects) => (projects = next),
    stops: () => stops,
    statusChanges: () => statusChanges,
  };
}

test("saving settings stores the secret in a 0600 file, never in hub.json or the view, and connects", async () => {
  const f = managerFixture();
  await f.manager.start();
  expect(f.manager.getSettings()).toMatchObject({ source: "settings", enabled: false, state: "disabled", secretSet: false });

  await expect(f.manager.update({ enabled: true, appId: "cli_abcdef123", openId: "ou_owner123" })).rejects.toThrow("App Secret");
  await expect(f.manager.update({ appId: "bad" })).rejects.toThrow("App ID");
  expect(fs.existsSync(feishuSecretPath())).toBe(false);

  const view = await f.manager.update({ enabled: true, appId: "cli_abcdef123", openId: "ou_owner123", appSecret: "s3cret-value" });
  expect(view).toMatchObject({ enabled: true, appId: "cli_abcdef123", openId: "ou_owner123", secretSet: true, state: "connecting" });
  expect(JSON.stringify(view)).not.toContain("s3cret-value");
  expect(JSON.stringify(readHubConfig())).not.toContain("s3cret-value");
  expect(fs.statSync(feishuSecretPath()).mode & 0o777).toBe(0o600);
  expect(f.starts).toHaveLength(1);
  expect(f.starts[0]).toMatchObject({ appId: "cli_abcdef123", appSecret: "s3cret-value", openId: "ou_owner123" });

  f.starts[0]!.callbacks.onReady?.();
  expect(f.manager.getSettings().state).toBe("connected");
  expect(f.manager.getSettings().defaultProjectId).toBe("__general__");
  await expect(f.manager.update({ defaultProjectId: "missing-proj" })).rejects.toThrow("默认工作空间");
  // Updating only defaultProjectId takes effect immediately without reconnecting the WebSocket.
  await f.manager.update({ defaultProjectId: "proj-a" });
  expect(f.stops()).toBe(0);
  expect(f.starts).toHaveLength(1);
  expect(f.manager.getSettings().defaultProjectId).toBe("proj-a");
  expect(f.starts[0]!.defaultWorkspace?.().id).toBe("proj-a");
  await f.manager.sendTest();
  expect(f.sent).toHaveLength(1);

  // Changing settings restarts the connection; stale callbacks from the old one are ignored.
  await f.manager.update({ openId: "ou_other456" });
  expect(f.stops()).toBe(1);
  expect(f.starts).toHaveLength(2);
  expect(f.starts[1]!.appSecret).toBe("s3cret-value");
  f.starts[0]!.callbacks.onError?.();
  expect(f.manager.getSettings().state).toBe("connecting");
  f.starts[1]!.callbacks.onError?.();
  expect(f.manager.getSettings()).toMatchObject({ state: "failed" });

  // Re-saving unchanged valid credentials retries a failed connection.
  await f.manager.update({ enabled: true });
  expect(f.starts).toHaveLength(3);
  expect(f.manager.getSettings().state).toBe("connecting");
  f.starts[2]!.callbacks.onReady?.();

  // Removing a previously saved default project does not block disabling the bot.
  f.setProjects([]);
  await f.manager.update({ enabled: false });
  expect(f.manager.getSettings().state).toBe("disabled");
  expect(f.manager.getSettings().defaultProjectId).toBe("__general__");
  expect(f.stops()).toBe(3);
  await expect(f.manager.sendTest()).rejects.toThrow("未启用");
});

test("environment variables take precedence, make settings read-only, and do not inherit saved defaultProjectId", async () => {
  const f = managerFixture();
  await f.manager.update({ enabled: false, appId: "cli_saved12345", openId: "ou_saved12345", defaultProjectId: "proj-a" });
  const secretFile = path.join(f.dir, "env-secret");
  fs.writeFileSync(secretFile, "env-secret\n");
  process.env.MANGOSTEEN_FEISHU_APP_ID = "cli_envapp123";
  process.env.MANGOSTEEN_FEISHU_APP_SECRET_FILE = secretFile;
  process.env.MANGOSTEEN_FEISHU_OPEN_ID = "ou_envowner";
  await f.manager.start();
  expect(f.manager.getSettings()).toMatchObject({
    source: "env",
    enabled: true,
    appId: "cli_envapp123",
    defaultProjectId: "__general__",
    state: "connecting",
  });
  expect(f.starts[0]!.appSecret).toBe("env-secret");
  expect(f.starts[0]!.defaultWorkspace?.().id).toBe("__general__");
  await expect(f.manager.update({ enabled: false })).rejects.toThrow("环境变量");
});

test("invalid environment config fails closed instead of reviving saved settings", async () => {
  const f = managerFixture();
  await f.manager.update({ enabled: true, appId: "cli_saved12345", openId: "ou_saved12345", appSecret: "saved-secret" });
  expect(f.starts).toHaveLength(1);
  process.env.MANGOSTEEN_FEISHU_APP_ID = "cli_envapp123";
  process.env.MANGOSTEEN_FEISHU_APP_SECRET_FILE = path.join(f.dir, "missing-secret");
  process.env.MANGOSTEEN_FEISHU_OPEN_ID = "ou_envowner";
  await f.manager.start();
  expect(f.starts).toHaveLength(1);
  expect(f.stops()).toBe(1);
  expect(f.manager.getSettings()).toMatchObject({ source: "env", state: "failed", secretSet: false, appId: "cli_envapp123" });
  expect(f.manager.getSettings().error).toContain("Secret");
  await expect(f.manager.update({ enabled: false })).rejects.toThrow("环境变量");

  // A partially set environment is also treated as env-managed and invalid.
  delete process.env.MANGOSTEEN_FEISHU_APP_SECRET_FILE;
  await f.manager.start();
  expect(f.starts).toHaveLength(1);
  expect(f.manager.getSettings()).toMatchObject({ source: "env", state: "failed" });
});

test("forwards PR watcher alerts and focus changes from the running channel", async () => {
  const f = managerFixture();
  const alert = { root: f.root, taskId: "task-abc123", kind: "pr_failed", title: "CI 失败" };
  f.manager.notifyAttention(alert);
  expect(f.attentions).toHaveLength(0);
  await f.manager.update({ enabled: true, appId: "cli_abcdef123", openId: "ou_owner123", appSecret: "secret" });
  f.manager.notifyAttention(alert);
  expect(f.attentions).toEqual([alert]);
  const before = f.statusChanges();
  f.starts[0]!.onFocusChange?.();
  expect(f.statusChanges()).toBe(before + 1);
});

test("shows and clears the phone-side focus task", async () => {
  const f = managerFixture();
  const created = await createTask(f.root, { initialPrompt: "手机话题" });
  f.store.setFocus({ root: f.root, taskId: created.id });
  await f.manager.start();
  expect(f.manager.getSettings().focus).toEqual({ projectId: "__general__", taskId: created.id, title: "手机话题" });
  expect(() => f.manager.clearFocus("task-other123")).toThrow("已变化");
  expect(f.manager.getSettings().focus?.taskId).toBe(created.id);
  const before = f.statusChanges();
  f.manager.clearFocus(created.id);
  expect(f.manager.getSettings().focus).toBeNull();
  expect(f.statusChanges()).toBe(before + 1);
});

test("hub API validates input and never returns the secret", async () => {
  const dir = hubDir();
  const plain = path.join(dir, "plain");
  fs.mkdirSync(plain);
  const server: MangosteenServerHandle = await startMangosteenServer({
    root: plain,
    port: 0,
    writeDiscovery: false,
    hubMode: true,
    executor: new HubExecutor({ initialHarnesses: [] }),
  });
  cleanups.push(() => server.stop());
  const call = (method: string, pathname: string, body?: unknown) =>
    fetch(`${server.url}${pathname}`, {
      method,
      headers: { "content-type": "application/json", origin: server.url },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  const initial = await call("GET", "/api/hub/feishu").then((r) => r.json());
  expect(initial).toMatchObject({ source: "settings", enabled: false, state: "disabled", secretSet: false, focus: null });

  const bad = await call("PUT", "/api/hub/feishu", { enabled: true, appId: "cli_abcdef123", openId: "ou_owner123" });
  expect(bad.status).toBe(400);

  const savedRes = await call("PUT", "/api/hub/feishu", { enabled: false, appId: "cli_abcdef123", openId: "ou_owner123", appSecret: "top-secret" });
  expect(savedRes.status).toBe(200);
  const text = await savedRes.text();
  expect(text).not.toContain("top-secret");
  expect(JSON.parse(text)).toMatchObject({ enabled: false, appId: "cli_abcdef123", secretSet: true, state: "disabled" });

  for (const payload of ["null", "[]", "42", "\"x\""]) {
    const res = await fetch(`${server.url}/api/hub/feishu`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin: server.url },
      body: payload,
    });
    expect(res.status).toBe(400);
  }
  expect((await call("PUT", "/api/hub/feishu", { clearSecret: "yes" })).status).toBe(400);

  const test = await call("POST", "/api/hub/feishu/test");
  expect(test.status).toBe(400);
  const state = await call("GET", "/api/hub/state").then((r) => r.text());
  expect(state).not.toContain("top-secret");
});
