import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTask, createTaskWorktree, initProject, readTaskState } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { DriverAttachOptions, HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { ordinaryQuestion } from "../../src/hub/remote_actions.ts";
import { listenRemote } from "../../src/server/remote_access.ts";
import { readRemoteConfig, setRemotePassword } from "../../src/server/remote_config.ts";

test("mobile requests bind project, run, question and revision, survive restart and never replay", async () => {
  const prev = process.env.MANGOSTEEN_HUB_DIR;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-actions-"));
  const root = path.join(tmp, "repo");
  const dir = path.join(tmp, "hub");
  process.env.MANGOSTEEN_HUB_DIR = dir;
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.org");
  git("commit", "--allow-empty", "-m", "base");
  const launches: DriverAttachOptions[] = [];
  let cancellations = 0;
  let finish: () => void = () => {};
  const harness: HarnessInfo = {
    id: "codex", installed: true, label: "Codex", executable: "/bin/true", subscription: "none",
    models: [{ id: "test-model", tier: "fast", source: "detected" }], defaultModel: "test-model", detectedAt: Date.now(),
  };
  const driver: HarnessRunDriver = {
    id: "codex_app_server", canHandle: () => true,
    resolveSpawn: () => ({ command: "/bin/true", args: [], displayCommand: "test", stdioPipe: false }),
    capabilities: () => ({ nativeResume: true, steerMode: "none", tokenStreaming: true, osSandbox: "native" }),
    attach(_, options) {
      launches.push(options);
      const done = new Promise<{ exitCode: number }>(resolve => { finish = () => resolve({ exitCode: 0 }); });
      return {
        driverId: "codex_app_server", done, capabilities: { nativeResume: true, steerMode: "none", tokenStreaming: true },
        cancel() { cancellations++; finish(); }, readReplyTail: () => "", flush() {},
      };
    },
  };
  const executor = new HubExecutor({ initialHarnesses: [harness], harnessProbe: async () => [harness], driverRegistry: new RunDriverRegistry([driver]) });
  const webAssets = { hasRemoteAsset: () => false, fetch: async () => new Response(), reloadWebBundle: async () => ({ reloaded: false }) };
  let listener: ReturnType<typeof listenRemote> | undefined;
  try {
    await initProject(root, { name: "Example" });
    const project = registerHubProject(root).project;
    const task = await createTask(root, { title: "Test" });
    await createTaskWorktree(root, task.id);
    const other = await createTask(root, { title: "Main", worktree: { enabled: false } });
    const host = "127.0.0.1";
    const probe = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    const base = "http://" + host + ":" + port;
    const origin = base.replace("http:", "https:");
    const password = setRemotePassword(dir, { bind: host, peer: host, port, origin, projects: [project.id], roots: [root] });
    const headers = { origin, "x-forwarded-proto": "https", "content-type": "application/json", cookie: "" };
    let now = Date.now();
    const boot = async () => {
      listener?.stop();
      listener = listenRemote(readRemoteConfig(dir)!, () => now, { executor, webAssets }, dir);
      const res = await fetch(base + "/api/auth/login", { method: "POST", headers, body: JSON.stringify({ password }) });
      expect(res.status).toBe(200);
      headers.cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    };
    const endpoint = "/api/tasks/" + task.id;
    const scope = "?project=" + project.id;
    const post = (url: string, input: object, query = scope) => fetch(base + url + query, {
      headers, method: "POST", body: JSON.stringify({ taskId: task.id, requestId: crypto.randomUUID(), ...input }),
    });
    const lookup = (id: string, tid = task.id) => fetch(base + "/api/remote/requests/" + id + scope + "&task=" + tid, { headers });
    const payload = { text: "private test message", revision: readTaskState(root, task.id).revision, requestId: crypto.randomUUID() };
    const send = (input: object) => post(endpoint + "/turns", input);
    const cli = (...args: string[]) => Bun.spawnSync([process.execPath, "src/cli/index.ts", "remote", ...args], { env: process.env });
    expect(cli("allow", "--project", project.id, "--actions", "turn").exitCode).not.toBe(0);
    expect(cli("allow", "--project", project.id, "--actions", "answer,stop").exitCode).toBe(0);
    await boot();
    expect((await send(payload)).status).toBe(403);
    expect((await post(endpoint + "/stop", { runId: "run-stale" })).status).toBe(409);
    expect(cli("allow", "--project", project.id, "--actions", "stop,answer,turn", "--model", "test-model", "--confirm-isolated").exitCode).toBe(0);
    await boot();
    for (const extra of [{ mode: "auto" }, { text: "/check" }, { text: " /review" }, { text: "a".repeat(1001) },
      { runnerOverride: {} }, { mentions: [] }, { stagedAttachmentIds: ["a"] }, { dispatch: "queue" }]) {
      expect((await send({ ...payload, ...extra })).status).toBe(403);
    }
    expect((await post(endpoint + "/turns", payload, "?project=other")).status).toBe(403);
    expect((await post(endpoint + "/turns", payload, scope + "&node=remote")).status).toBe(403);
    expect((await post("/api/tasks/" + other.id + "/turns", { ...payload, taskId: other.id, requestId: crypto.randomUUID() })).status).toBe(409);
    const pair = await Promise.all([send(payload), send(payload)]);
    expect(pair.map(r => r.status).sort()).toContain(200);
    expect(launches.length).toBe(1);
    expect(readTaskState(root, task.id).messages.filter(m => m.text === payload.text)).toHaveLength(1);
    const options = launches[0]!;
    expect(options.permissionPolicy).toBe("active_review");
    expect(options.model).toBe("test-model");
    expect(options.resumedSessionId).toBeUndefined();
    expect(options.mcpServers).toBeUndefined();
    expect(options.onApprovalRequest({ protocol: "codex", kind: "file_write" })).toBe(false);
    expect((await send({ ...payload, text: "changed" })).status).toBe(409);
    expect((await lookup(payload.requestId, other.id)).status).toBe(404);
    expect((await lookup(crypto.randomUUID())).status).toBe(404);
    expect((await post("/api/tasks/" + other.id + "/turns", { ...payload, taskId: other.id })).status).toBe(409);
    const runId = executor.listActiveRuns(root)[0]!.id;
    const answer = options.onElicitationRequest!({
      source: "codex_user_input", message: "Which target?",
      fields: [{ kind: "text", key: "target", title: "Target", required: true }],
    });
    const item = executor.listPendingElicitations(root)[0]!;
    expect(ordinaryQuestion({ ...item, source: "codex_mcp_elicitation" })).toBeNull();
    expect(ordinaryQuestion({ ...item, fields: [] })).toBeNull();
    expect(ordinaryQuestion({ ...item, fields: [{ ...item.fields[0]!, secret: true }] })).toBeNull();
    const question = "/api/runs/" + runId + "/elicitations/" + item.elicitationId;
    const submission = { requestId: crypto.randomUUID(), runId, elicitationId: item.elicitationId, action: "accept", content: { target: "docs" } };
    expect((await post(question, { ...submission, content: { unexpected: "x" }, requestId: crypto.randomUUID() })).status).toBe(409);
    expect((await post(question, submission)).status).toBe(200);
    expect((await post(question, submission)).status).toBe(200);
    expect(await answer).toEqual({ action: "accept", content: { target: "docs" } });
    expect((await post(question, { ...submission, requestId: crypto.randomUUID() })).status).toBe(409);
    await boot();
    expect((await lookup(payload.requestId)).status).toBe(200);
    expect((await send(payload)).status).toBe(200);
    expect(launches.length).toBe(1);
    // Simulate loss of the final receipt between process start and the outcome commit.
    const ledger = new Database(path.join(dir, "remote-requests.sqlite"));
    ledger.run("UPDATE requests SET result=? WHERE id=?", [JSON.stringify({ status: "pending", runId }), payload.requestId]);
    expect((await lookup(payload.requestId)).status).toBe(200);
    expect((await send(payload)).status).toBe(200);
    ledger.run("UPDATE requests SET result=? WHERE id=?", [JSON.stringify({ status: "pending" }), payload.requestId]);
    ledger.close();
    expect((await lookup(payload.requestId)).status).toBe(202);
    expect((await send(payload)).status).toBe(202);
    expect(launches.length).toBe(1);
    const stop = { runId, requestId: crypto.randomUUID() };
    expect((await post(endpoint + "/stop", stop)).status).toBe(200);
    expect((await post(endpoint + "/stop", stop)).status).toBe(200);
    expect(cancellations).toBe(1);
    expect(await executor.waitForTaskSettled(root, task.id)).toBe(true);
    expect((await send({ ...payload, requestId: crypto.randomUUID() })).status).toBe(409);
    expect((await send({ ...payload, requestId: crypto.randomUUID() })).status).toBe(429);
    now += 61_000;
    expect((await send({ ...payload, requestId: crypto.randomUUID(), revision: readTaskState(root, task.id).revision })).status).toBe(200);
    expect((await post(endpoint + "/stop", { runId })).status).toBe(409);
    expect(cancellations).toBe(1);
    // Reproduce a foreground phone reconnecting and refetching every five minutes.
    await boot();
    for (let i = 1; i <= 5; i++) {
      now += 5 * 60_000;
      listener!.sweep();
      expect((await lookup(payload.requestId)).status).toBe(202);
      for (const route of ["/api/auth/status", "/api/hub/state", "/api/hub/attention", endpoint + scope]) {
        expect((await fetch(base + route, { headers })).status).toBe(200);
      }
    }
    now += 5 * 60_000;
    listener!.sweep();
    expect((await fetch(base + endpoint + scope, { headers })).status).toBe(401);
    await boot();
    expect(cli("readonly").exitCode).toBe(0);
    expect((await post(endpoint + "/stop", { runId: executor.listActiveRuns(root)[0]!.id })).status).toBe(403);
    expect(cancellations).toBe(1);
    expect(readRemoteConfig(dir)?.mode).toBe("read-only");
    finish();
    await executor.waitForTaskSettled(root, task.id);
    const db = new Database(path.join(dir, "remote-requests.sqlite"), { readonly: true });
    expect(JSON.stringify(db.query("SELECT * FROM requests").all())).not.toContain(payload.text);
    expect(JSON.stringify(db.query("SELECT * FROM audit").all())).not.toContain("docs");
    db.close();
  } finally {
    listener?.stop();
    finish();
    await executor.shutdownAll();
    if (prev === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
    else process.env.MANGOSTEEN_HUB_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 30_000);
