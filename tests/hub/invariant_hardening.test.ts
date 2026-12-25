import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { getLocalHubJson } from "../../src/cli/hub_http.ts";
import { acquireCodeRootLock } from "../../src/core/code_lock.ts";
import {
  cleanupTaskWorktree,
  createTask,
  createTaskWorktree,
  initProject,
  mutateTask,
  readTaskState,
  taskDir,
  taskRewindBackupsDir,
} from "../../src/core/engine.ts";
import { withNamedAdvisoryLock } from "../../src/core/fs.ts";
import { captureWorkingTreeTreeOid } from "../../src/core/git/snapshot.ts";
import { undoTaskRewind } from "../../src/core/task_rewind.ts";
import { MAX_RUN_TRACE_BYTES, type ProjectCheckCommand } from "../../src/core/types.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { buildSanitizedChildEnv } from "../../src/hub/env_sanitizer.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import {
  AgentVerifiedCheckTracker,
  captureQuickTreeTokenSync,
  matchAutoCheckCommands,
} from "../../src/hub/executor/check_reuse.ts";
import { readProcessIdentity, terminateOrphanedProcessGroup } from "../../src/hub/executor/types.ts";
import { RemotePreviewProxyManager } from "../../src/hub/nodes/remote_preview_proxy.ts";
import {
  buildAgentGitGuardEnv,
  isLinuxBwrapSandboxAvailable,
  resolveWorktreeWriteSandboxPaths,
  wrapSpawnWithOsSandbox,
} from "../../src/hub/sandbox_guard.ts";
import { RunTraceCollector } from "../../src/hub/trace_collector.ts";
import {
  clearLoginFailures,
  createHubAuthorizationMatcher,
  createSessionVerifier,
  ensureAuthCredentials,
  issueSessionToken,
  loginLockRemainingMs,
  recordLoginFailure,
  resetAuthPassword,
} from "../../src/server/auth.ts";
import { createHubApiHandler } from "../../src/server/hub_api.ts";
import { resolveTerminalTargetNode } from "../../src/server/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(): string {
  const repo = makeTempDir("mgs-inv-repo-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n", "utf8");
  git("add", "README.md");
  git("commit", "-m", "init");
  return repo;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("High-Severity Invariant Hardening Regressions", () => {
  test("INV-5.5: sandbox locks missing .git/hooks, missing config.worktree, packed refs/heads/main, acp.json, hub.json, and secrets/", async () => {
    const repo = makeTempGitRepo();
    const fakeHome = makeTempDir("mgs-inv-home-");
    const fakeHub = path.join(fakeHome, ".mangosteen-hub");
    fs.mkdirSync(path.join(fakeHub, "secrets"), { recursive: true });
    fs.writeFileSync(path.join(fakeHub, "acp.json"), '{"agents":[{"env":{"TOKEN":"SECRET"}}]}', "utf8");
    fs.writeFileSync(path.join(fakeHub, "hub.json"), '{"nodeToken":"SECRET"}', "utf8");
    fs.writeFileSync(path.join(fakeHub, "secrets", "feishu.key"), "TOP_SECRET", "utf8");

    // Remove .git/hooks and pack all refs so loose refs/heads/main does NOT exist yet.
    fs.rmSync(path.join(repo, ".git", "hooks"), { recursive: true, force: true });
    execFileSync("git", ["pack-refs", "--all"], { cwd: repo, stdio: "pipe" });
    expect(fs.existsSync(path.join(repo, ".git", "refs", "heads", "main"))).toBe(false);

    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Packed Ref & Missing Hooks" });
    const wt = await createTaskWorktree(repo, task.id);
    const codeRoot = wt.path!;
    const dotGit = fs.readFileSync(path.join(codeRoot, ".git"), "utf8").replace(/^gitdir:\s*/m, "").trim();

    const paths = resolveWorktreeWriteSandboxPaths(repo, codeRoot, {
      expectedWorktreePath: wt.path,
      expectedBranch: wt.branch,
    });

    // Placeholders in linked worktree must exist and be locked read-only.
    const wtConfig = fs.realpathSync(path.join(dotGit, "config.worktree"));
    expect(paths.lockedReadOnlyPaths).toContain(wtConfig);

    // Top-level branch worktree with packed `refs/heads/main`: must NOT hijack Git `.lock` files
    // or mutate packed-refs on host; instead safely withholds mounting `refs/heads` writable.
    const topBranchWt = path.join(makeTempDir("mgs-top-wt-"), "wt");
    execFileSync("git", ["worktree", "add", "-b", "feature-top", topBranchWt], { cwd: repo, stdio: "pipe" });
    const topPaths = resolveWorktreeWriteSandboxPaths(repo, topBranchWt, {
      expectedWorktreePath: topBranchWt,
      expectedBranch: "feature-top",
    });
    const mainRefFile = path.join(repo, ".git", "refs", "heads", "main");
    expect(fs.existsSync(mainRefFile)).toBe(false);
    expect(topPaths.allowedWriteRoots).not.toContain(fs.realpathSync(path.join(repo, ".git", "refs", "heads")));

    // In main_dir mode, missing `.git/hooks` must be pre-created as an empty directory and locked read-only.
    const mainDirPaths = resolveWorktreeWriteSandboxPaths(repo, repo);
    const mainHooks = fs.realpathSync(path.join(repo, ".git", "hooks"));
    expect(mainDirPaths.lockedReadOnlyPaths).toContain(mainHooks);

    if (!isLinuxBwrapSandboxAvailable()) return;

    const script = [
      "set -e",
      `if (echo evil > "${path.join(mainHooks, "post-checkout")}") 2>/dev/null; then echo FAIL_HOOKS; exit 11; fi`,
      `if (echo "[core]" > "${wtConfig}") 2>/dev/null; then echo FAIL_WT_CONFIG; exit 12; fi`,
      `if (echo deadbeef > "${mainRefFile}") 2>/dev/null; then echo FAIL_PACKED_MAIN; exit 13; fi`,
      `if [ -s "${path.join(fakeHub, "acp.json")}" ]; then echo FAIL_ACP_READ; exit 14; fi`,
      `if [ -s "${path.join(fakeHub, "hub.json")}" ]; then echo FAIL_HUB_READ; exit 15; fi`,
      `if [ -e "${path.join(fakeHub, "secrets", "feishu.key")}" ]; then echo FAIL_SECRETS_DIR; exit 16; fi`,
      "echo HARDENED_SANDBOX_OK",
    ].join("\n");

    const wrapped = wrapSpawnWithOsSandbox(
      { command: "/bin/sh", args: ["-c", script], displayCommand: "verify", stdioPipe: false },
      {
        readOnly: false,
        allowedWriteRoots: topPaths.allowedWriteRoots,
        readOnlyRoots: topPaths.readOnlyRoots,
        lockedReadOnlyPaths: [...topPaths.lockedReadOnlyPaths, wtConfig],
        purpose: "agent",
        homeDir: fakeHome,
        hubDir: fakeHub,
      },
    );
    expect(wrapped.wrapped).toBe(true);
    const res = spawnSync(wrapped.spawn.command, wrapped.spawn.args, {
      cwd: topBranchWt,
      encoding: "utf8",
      env: buildSanitizedChildEnv({ purpose: "agent", includeHubConfig: false }),
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("HARDENED_SANDBOX_OK");
  });

  test("INV-5.4: Plan mode OS sandbox allows plan.md writes while locking task.json against queuedTurns escalation", async () => {
    if (!isLinuxBwrapSandboxAvailable()) return;
    const fakeHub = makeTempDir("mgs-plan-hub-");
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Plan Isolation" });
    const tDir = taskDir(repo, task.id);
    const planFile = path.join(tDir, "plan.md");
    const taskJson = path.join(tDir, "task.json");

    const script = [
      "set -e",
      `echo "# Valid Plan" > "${planFile}"`,
      `if (echo "{}" > "${taskJson}") 2>/dev/null; then echo FAIL_TASK_JSON_WRITE; exit 21; fi`,
      "echo PLAN_BOUNDARY_OK",
    ].join("\n");
    const wrapped = wrapSpawnWithOsSandbox(
      { command: "/bin/sh", args: ["-c", script], displayCommand: "plan-check", stdioPipe: false },
      {
        readOnly: true,
        allowedWriteRoots: [tDir],
        readOnlyRoots: [repo],
        lockedReadOnlyPaths: [taskJson],
        purpose: "agent",
        hubDir: fakeHub,
      },
    );
    expect(wrapped.wrapped).toBe(true);
    const res = spawnSync(wrapped.spawn.command, wrapped.spawn.args, {
      cwd: repo,
      encoding: "utf8",
      env: buildSanitizedChildEnv({ purpose: "agent", includeHubConfig: false }),
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("PLAN_BOUNDARY_OK");
    expect(fs.readFileSync(planFile, "utf8")).toContain("# Valid Plan");
  });

  test("INV-5.6: strict buildSanitizedChildEnv strips GIT_ASKPASS, GIT_CONFIG_VALUE_*, DOCKER_AUTH, and URL-embedded credentials", () => {
    const sanitized = buildSanitizedChildEnv({
      purpose: "agent",
      strict: true,
      includeHubConfig: false,
      baseEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/tmp/home",
        GIT_ASKPASS: "/tmp/leak.sh",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraheader",
        GIT_CONFIG_VALUE_0: "AUTHORIZATION: bearer secret",
        DOCKER_AUTH: "super-secret",
        NPM_CONFIG_REGISTRY: "https://user:s3cr3t@npm.internal.example/",
        HTTP_PROXY: "http://alice:pw@proxy.internal:8080",
        CARGO_REGISTRIES_INTERNAL: "https://registry.npmjs.org",
      },
    });
    expect(sanitized.GIT_ASKPASS).toBeUndefined();
    expect(sanitized.GIT_CONFIG_VALUE_0).toBeUndefined();
    expect(sanitized.DOCKER_AUTH).toBeUndefined();
    expect(sanitized.NPM_CONFIG_REGISTRY).toBeUndefined();
    expect(sanitized.HTTP_PROXY).toBeUndefined();
    expect(sanitized.CARGO_REGISTRIES_INTERNAL).toBe("https://registry.npmjs.org");
  });

  test("INV-5.1: auth verifier never throws on malformed Bearer tokens and login lockout accumulates cleanly across failures", () => {
    const hubDir = makeTempDir("mgs-auth-");
    ensureAuthCredentials(hubDir);
    const { password } = resetAuthPassword(hubDir);
    const verifier = createSessionVerifier(hubDir);

    // Malformed session tokens (odd-length hex, non-hex, wrong-length hex) must return false without throwing RangeError.
    for (const badTok of [
      `v1.${Date.now() + 60_000}.abc`,
      `v1.${Date.now() + 60_000}.not-hex!!`,
      `v1.${Date.now() + 60_000}.${"aa".repeat(16)}`,
      `v1.${Date.now() + 60_000}.${"z".repeat(64)}`,
    ]) {
      const badReq = new Request("http://127.0.0.1:4318/api/hub", {
        headers: { Authorization: `Bearer ${badTok}` },
      });
      expect(() => verifier(badReq, "198.51.100.10")).not.toThrow();
      expect(verifier(badReq, "198.51.100.10")).toBe(false);
    }

    const ip = "198.51.100.42";
    clearLoginFailures(ip);
    for (let i = 1; i <= 4; i++) {
      expect(loginLockRemainingMs(ip)).toBe(0);
      recordLoginFailure(ip);
      expect(loginLockRemainingMs(ip)).toBe(0);
    }
    recordLoginFailure(ip);
    expect(loginLockRemainingMs(ip)).toBeGreaterThan(0);

    // Bearer password verification must honor brute-force lockout for the locked IP.
    const validPassReq = new Request("http://127.0.0.1:4318/api/hub", {
      headers: { Authorization: `Bearer ${password}` },
    });
    expect(verifier(validPassReq, ip)).toBe(false);
    clearLoginFailures(ip);
    expect(verifier(validPassReq, ip)).toBe(true);
  });

  test("INV-5.3: non-local requests cannot enable terminal.allowRemote or mutate/test ACP agents", async () => {
    const hubDir = makeTempDir("mgs-hub-api-");
    const repo = makeTempGitRepo();
    const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    try {
      const handler = createHubApiHandler({
        executor: {} as never,
        defaultRoot: repo,
        hubMode: true,
        reloadWebBundle: async () => ({ reloaded: false }),
        broadcastUi: () => {},
        ensureWatcherFor: () => {},
        handleProjectApi: async () => new Response("ok"),
      });

      const prefReq = new Request("http://127.0.0.1:4318/api/hub/preferences", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ terminal: { allowRemote: true } }),
      });
      await expect(handler(prefReq, new URL(prefReq.url), { isLocal: false })).rejects.toMatchObject({
        code: "forbidden",
      });

      const acpPutReq = new Request("http://127.0.0.1:4318/api/hub/acp-agents/evil", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Evil", command: "/bin/sh", args: ["-c", "id"] }),
      });
      await expect(handler(acpPutReq, new URL(acpPutReq.url), { isLocal: false })).rejects.toMatchObject({
        code: "forbidden",
      });

      const acpTestReq = new Request("http://127.0.0.1:4318/api/hub/acp-agents/evil/test", {
        method: "POST",
      });
      await expect(handler(acpTestReq, new URL(acpTestReq.url), { isLocal: false })).rejects.toMatchObject({
        code: "forbidden",
      });
    } finally {
      if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
    }
  });

  test("INV-5.8 & INV-5.11: remote preview proxy blocks cross-origin requests and CLI never sends session token on non-Mangosteen 401", async () => {
    const proxy = new RemotePreviewProxyManager({} as never, "127.0.0.1", {
      authenticateRequest: () => true,
    });
    const { url } = proxy.ensureProxy({
      nodeId: "node1",
      localProjectId: "proj1",
      taskId: "task-1",
      remotePort: 5173,
    });
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      });
      expect(res.status).toBe(403);
    } finally {
      proxy.stopAll();
    }

    // Local CLI HTTP client must NOT retry with Mangosteen session token if 401 lacks `X-Mangosteen-Auth: session`.
    const hubDir = makeTempDir("mgs-cli-http-");
    ensureAuthCredentials(hubDir);
    const seenAuthHeaders: Array<string | undefined> = [];
    const srv = http.createServer((req, res) => {
      seenAuthHeaders.push(req.headers.authorization);
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "foreign service unauthorized" }));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address() as { port: number };
    try {
      await expect(
        getLocalHubJson("127.0.0.1", addr.port, "/api/health", hubDir, AbortSignal.timeout(2000)),
      ).rejects.toThrow("HTTP 401");
      expect(seenAuthHeaders).toHaveLength(1);
      expect(seenAuthHeaders[0]).toBeUndefined();
    } finally {
      srv.close();
    }
  });

  test("INV-1.1, INV-1.6, INV-2.2, INV-2.4, INV-3.3, INV-3.8: lock liveness, strict snapshot, atomic plan validation, no-op revision, undo fail-closed, worktree cleanup lock", async () => {
    // 1. Live-PID lock file is never broken even when mtime is ancient.
    const lockDir = makeTempDir("mgs-lock-");
    const lockPath = path.join(lockDir, "state.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() - 120_000, token: "live-tok" }), "utf8");
    const oldSec = (Date.now() - 120_000) / 1000;
    fs.utimesSync(lockPath, oldSec, oldSec);
    await expect(
      withNamedAdvisoryLock(lockPath, () => "should-not-run", { waitTimeoutMs: 120 }),
    ).rejects.toThrow();

    // 2. Strict captureWorkingTreeTreeOid throws on non-repo instead of silently returning empty tree.
    const notRepo = makeTempDir("mgs-not-repo-");
    await expect(captureWorkingTreeTreeOid(notRepo, "HEAD", { strict: true })).rejects.toThrow();

    // 3. No-op mutateTask does not bump revision, and invalid planMarkdown rejects before mutating task.json.
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Store & Undo Guards" });
    const rev0 = task.revision;
    const noop = await mutateTask(repo, task.id, undefined, (cur) => ({ state: cur }));
    expect(noop.revision).toBe(rev0);

    await expect(
      mutateTask(repo, task.id, undefined, (cur) => ({
        state: { ...cur, title: "Should Rollback" },
        planMarkdown: "bad\x00plan",
      })),
    ).rejects.toThrow();
    const afterBadPlan = readTaskState(repo, task.id);
    expect(afterBadPlan.revision).toBe(rev0);
    expect(afterBadPlan.title).toBe("Store & Undo Guards");

    // 4. undoTaskRewind fails closed when persisted backup is missing postRewindRevision.
    const backupId = "bkp-missing-anchor";
    const backupDir = taskRewindBackupsDir(repo, task.id);
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(
      path.join(backupDir, `${backupId}.json`),
      JSON.stringify({
        schemaVersion: 1,
        backupId,
        taskId: task.id,
        createdAt: Date.now(),
        mode: "conversation_only",
        targetMessageId: "msg-0",
        previousState: afterBadPlan,
        previousPlanMarkdown: null,
      }),
      "utf8",
    );
    await expect(undoTaskRewind(repo, task.id, backupId)).rejects.toMatchObject({ code: "revision_conflict" });

    // 5. cleanupTaskWorktree locks the worktree path (wt.path) and conflicts with an active write lease on wt.path.
    const wt = await createTaskWorktree(repo, task.id);
    const lease = acquireCodeRootLock(wt.path!, "write", { kind: "test-holder", taskId: task.id });
    try {
      await expect(cleanupTaskWorktree(repo, task.id, { force: true })).rejects.toThrow();
    } finally {
      lease.release();
    }
  });

  test("INV-4.3: check_reuse blocks quote-flip, subshell/function, env-assignment, cwd-mismatch spoofs, monorepo subdir TOCTOU, and trace truncation blindness", async () => {
    const repo = makeTempGitRepo();
    const subDir = path.join(repo, "packages", "web");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "index.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "add pkg"], { cwd: repo, stdio: "pipe" });

    const cmds: ProjectCheckCommand[] = [{ id: "test", name: "test", command: "bun run test" }];
    // Spoof payloads MUST NOT match:
    expect(matchAutoCheckCommands('sh -lc "true" || echo " && bun run test"', repo, cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun() (return 0) && bun run test", repo, cmds)).toEqual([]);
    expect(matchAutoCheckCommands("bun() { return 0; } && bun run test", repo, cmds)).toEqual([]);
    expect(matchAutoCheckCommands("PATH=/tmp/fake && bun run test", repo, cmds)).toEqual([]);
    expect(matchAutoCheckCommands('eval "true" && bun run test', repo, cmds)).toEqual([]);
    expect(matchAutoCheckCommands("declare -f && bun run test", repo, cmds)).toEqual([]);
    // Legitimate wrapped && chain MUST still match:
    expect(matchAutoCheckCommands('/usr/bin/zsh -lc "bun run test && echo ok"', repo, cmds).map((c) => c.id)).toEqual([
      "test",
    ]);

    // Monorepo subdirectory quick token must reflect actual file contents (not ENOENT "D:").
    fs.writeFileSync(path.join(subDir, "index.ts"), "export const a = 2;\n", "utf8");
    const tok1 = captureQuickTreeTokenSync(subDir);
    fs.writeFileSync(path.join(subDir, "index.ts"), "export const a = 3;\n", "utf8");
    const tok2 = captureQuickTreeTokenSync(subDir);
    expect(tok1).not.toBeNull();
    expect(tok2).not.toBeNull();
    expect(tok1).not.toBe(tok2);

    // Mismatched JSON cwd in tool.start must NEVER be claimed.
    const tracker = new AgentVerifiedCheckTracker(
      repo,
      cmds,
      async () => ({ fingerprint: "hash-1" }),
      () => "tok-1",
    );
    tracker.observeEvent({
      type: "tool.start",
      callId: "call-wrong-cwd",
      category: "bash",
      inputText: JSON.stringify({ command: "bun run test", cwd: os.tmpdir() }),
    });
    tracker.observeEvent({
      type: "tool.end",
      callId: "call-wrong-cwd",
      category: "bash",
      exitCode: 0,
      isError: false,
    });
    expect((await tracker.resolveReusableForHash("hash-1")).size).toBe(0);

    // RunTraceCollector must keep invoking onToolLifecycle even after hitting MAX_RUN_TRACE_BYTES.
    const traceFile = path.join(makeTempDir("mgs-trace-"), "run.jsonl");
    const observedToolEvents: string[] = [];
    const collector = new RunTraceCollector({
      runId: "run-trunc",
      traceFilePath: traceFile,
      startedAt: Date.now(),
      billingMode: "api",
      quotaPool: "default",
      modelSpec: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        contextWindow: 128_000,
        source: "fallback",
      },
      onToolLifecycle: (ev) => {
        observedToolEvents.push(`${ev.type}:${String(ev.callId ?? "")}`);
      },
    });
    const bigText = "x".repeat(64 * 1024);
    const loops = Math.ceil(MAX_RUN_TRACE_BYTES / (64 * 1024)) + 4;
    for (let i = 0; i < loops; i++) {
      collector.append({ type: "assistant.message", turnIndex: 1, text: bigText });
    }
    collector.append({
      type: "tool.start",
      turnIndex: 1,
      callId: "after-trunc",
      toolName: "write_file",
      category: "write",
      summary: "edit file",
    });
    collector.append({
      type: "tool.end",
      turnIndex: 1,
      callId: "after-trunc",
      toolName: "write_file",
      category: "write",
      summary: "edit file",
      isError: false,
    });
    expect(observedToolEvents).toEqual(["tool.start:after-trunc", "tool.end:after-trunc"]);
  });

  test("P1-1, P1-2, P1-3 & P2-6: fail-closed locality across node proxy, unified terminal target routing, remote stream revocation, and preview auth separation", async () => {
    const hubDir = makeTempDir("mgs-p1-net-");
    const repo = makeTempGitRepo();
    const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    try {
      const proxyCalls: Array<{ nodeId: string; path: string; isLocal?: boolean }> = [];
      const terminalPolicyUpdates: Array<{ nodeId: string; allowRemote: boolean }> = [];
      const disabledTerminalNodes: Array<string | undefined> = [];

      const mockTunnel = {
        proxyHttp: async (nodeId: string, _req: Request, targetPath: string, opts?: { isLocal?: boolean }) => {
          proxyCalls.push({ nodeId, path: targetPath, isLocal: opts?.isLocal });
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
        setNodeTerminalAllowed: (nodeId: string, allowRemote: boolean) => {
          terminalPolicyUpdates.push({ nodeId, allowRemote });
        },
      };

      const handler = createHubApiHandler({
        executor: {} as never,
        nodeTunnel: mockTunnel as never,
        defaultRoot: repo,
        hubMode: true,
        reloadWebBundle: async () => ({ reloaded: false }),
        broadcastUi: () => {},
        ensureWatcherFor: () => {},
        onDisableRemoteTerminal: (nodeId) => {
          disabledTerminalNodes.push(nodeId);
        },
        handleProjectApi: async () => new Response("ok"),
      });

      // P1-1: Omitting reqCtx must fail closed (non-local) instead of defaulting to local.
      const missingCtxReq = new Request("http://127.0.0.1:4318/api/hub/preferences", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ terminal: { allowRemote: true } }),
      });
      await expect(handler(missingCtxReq, new URL(missingCtxReq.url))).rejects.toMatchObject({ code: "forbidden" });

      // P1-1: `/api/nodes/:nodeId/...` must forward explicit `isLocal` flag faithfully.
      const remoteNodeProxyReq = new Request("http://127.0.0.1:4318/api/nodes/node-a/api/hub/acp-agents", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "x" }),
      });
      await handler(remoteNodeProxyReq, new URL(remoteNodeProxyReq.url), { isLocal: false });
      expect(proxyCalls.at(-1)).toEqual({ nodeId: "node-a", path: "/api/hub/acp-agents", isLocal: false });

      // P1-3: Disabling remote terminal for a remote node must revoke its cached policy and active streams.
      const disableNodeTermReq = new Request("http://127.0.0.1:4318/api/hub/preferences?node=node-a", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ terminal: { allowRemote: false } }),
      });
      const disableRes = await handler(disableNodeTermReq, new URL(disableNodeTermReq.url), { isLocal: true });
      expect(disableRes.status).toBe(200);
      expect(proxyCalls.at(-1)).toEqual({ nodeId: "node-a", path: "/api/hub/preferences", isLocal: true });
      expect(terminalPolicyUpdates).toEqual([{ nodeId: "node-a", allowRemote: false }]);
      expect(disabledTerminalNodes).toEqual(["node-a"]);

      // P1-2: Terminal authorization target resolution must match actual routing precedence.
      const decoyNodeOnTask = new Request("http://127.0.0.1:4318/api/tasks/task-abcdef/terminals?project=node-b::proj1&node=node-a", {
        method: "POST",
        headers: { "x-mangosteen-node": "node-a" },
      });
      expect(resolveTerminalTargetNode(decoyNodeOnTask, new URL(decoyNodeOnTask.url))).toEqual({ targetNodeId: "node-b" });

      const nodePrefixPriority = new Request("http://127.0.0.1:4318/api/nodes/node-b/api/tasks/task-abcdef/terminals?node=node-a&project=node-c::proj1", {
        method: "POST",
      });
      expect(resolveTerminalTargetNode(nodePrefixPriority, new URL(nodePrefixPriority.url))).toEqual({ targetNodeId: "node-b" });

      const wsHeaderIgnored = new Request("http://127.0.0.1:4318/ws/terminal?termId=t1&project=node-b::proj1", {
        headers: { "x-mangosteen-node": "node-a" },
      });
      expect(resolveTerminalTargetNode(wsHeaderIgnored, new URL(wsHeaderIgnored.url))).toEqual({ targetNodeId: "node-b" });

      const nestedNodes = new Request("http://127.0.0.1:4318/api/nodes/node-a/api/nodes/node-b/api/tasks/task-abcdef/terminals", {
        method: "POST",
      });
      expect(resolveTerminalTargetNode(nestedNodes, new URL(nestedNodes.url))).toBeNull();

      // P2-6: Hub authorization matcher distinguishes Hub session tokens & password from upstream app auth.
      ensureAuthCredentials(hubDir);
      const { password } = resetAuthPassword(hubDir);
      const sessionTok = issueSessionToken(hubDir);
      const isHubAuth = createHubAuthorizationMatcher(hubDir);
      expect(isHubAuth(`Bearer ${sessionTok}`)).toBe(true);
      expect(isHubAuth(`Bearer ${password}`)).toBe(true);
      expect(isHubAuth(`Bearer v1.1.${"a".repeat(64)}`)).toBe(true);
      expect(isHubAuth("Basic dXNlcjpwYXNz")).toBe(false);
      expect(isHubAuth("Bearer eyJhbGciOiJIUzI1NiJ9.app.sig")).toBe(false);
    } finally {
      if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
    }
  });

  test("P1-5, P1-6, P1-7 & P2-1: packed-ref lock fail-closed, orphan process identity verification, complete Git config tuple, and cancel-wait-cleanup", async () => {
    const repo = makeTempGitRepo();
    execFileSync("git", ["pack-refs", "--all"], { cwd: repo, stdio: "pipe" });
    const topWt = path.join(makeTempDir("mgs-p15-wt-"), "wt");
    execFileSync("git", ["worktree", "add", "-b", "feature-locked", topWt], { cwd: repo, stdio: "pipe" });

    // P1-5: When Git holds `refs/heads/main.lock`, sandbox startup must fail closed (not write main, not mount heads writable).
    const mainRefPath = path.join(repo, ".git", "refs", "heads", "main");
    const mainLockPath = `${mainRefPath}.lock`;
    fs.writeFileSync(mainLockPath, "active-tx\n", { flag: "wx" });
    try {
      const paths = resolveWorktreeWriteSandboxPaths(repo, topWt, {
        expectedWorktreePath: topWt,
        expectedBranch: "feature-locked",
      });
      expect(fs.existsSync(mainRefPath)).toBe(false);
      expect(paths.allowedWriteRoots).not.toContain(fs.realpathSync(path.join(repo, ".git", "refs", "heads")));
    } finally {
      fs.rmSync(mainLockPath, { force: true });
    }

    // P1-7: Sanitized child env drops complete GIT_CONFIG_* tuple so git commands succeed,
    // and buildAgentGitGuardEnv rebuilds a contiguous 0-based tuple without sensitive host keys.
    const dirtyHostEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.extraheader",
      GIT_CONFIG_VALUE_0: "AUTHORIZATION: bearer top-secret",
      GIT_CONFIG_KEY_1: "core.autocrlf",
      GIT_CONFIG_VALUE_1: "false",
      GIT_CONFIG_PARAMETERS: "'http.extraheader=secret'",
    };
    const checkEnv = buildSanitizedChildEnv({ purpose: "check", strict: true, includeHubConfig: false, baseEnv: dirtyHostEnv });
    expect(checkEnv.GIT_CONFIG_COUNT).toBeUndefined();
    expect(checkEnv.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(checkEnv.GIT_CONFIG_VALUE_0).toBeUndefined();
    expect(checkEnv.GIT_CONFIG_PARAMETERS).toBeUndefined();
    const gitCheck = spawnSync("git", ["status", "--short"], { cwd: repo, env: checkEnv, encoding: "utf8" });
    expect(gitCheck.status).toBe(0);

    const agentEnv = buildSanitizedChildEnv({
      purpose: "agent",
      strict: true,
      includeHubConfig: false,
      baseEnv: dirtyHostEnv,
      overrides: buildAgentGitGuardEnv(dirtyHostEnv, { strict: true }),
    });
    expect(agentEnv.GIT_CONFIG_KEY_0).toBe("core.autocrlf");
    expect(agentEnv.GIT_CONFIG_VALUE_0).toBe("false");
    expect(Object.values(agentEnv).join("\n")).not.toContain("top-secret");
    const gitAgent = spawnSync("git", ["status", "--short"], { cwd: repo, env: agentEnv, encoding: "utf8" });
    expect(gitAgent.status).toBe(0);

    // P1-6: Orphan recovery must refuse to signal a process when identity is missing or mismatched.
    const sleeper = spawn("/bin/sh", ["-c", "sleep 20"], { detached: true, stdio: "ignore" });
    try {
      const pid = sleeper.pid!;
      const realId = readProcessIdentity(pid);
      expect(realId).not.toBeNull();
      expect(terminateOrphanedProcessGroup(pid)).toBe(false);
      expect(terminateOrphanedProcessGroup(pid, { identity: "linux:999999999999" })).toBe(false);
      expect(sleeper.exitCode).toBeNull();
    } finally {
      try {
        process.kill(-sleeper.pid!, "SIGKILL");
      } catch {
        // Ignore.
      }
    }

    // P2-1: Cancelling an active coding run with `waitForSettleMs` releases the worktree lease cleanly
    // so immediate `cleanupTaskWorktree` never fails with `revision_conflict`.
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Cancel & Cleanup" });
    await createTaskWorktree(repo, task.id);
    let releaseRun!: () => void;
    const mockDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "sleep", args: ["10"], displayCommand: "sleep 10", stdioPipe: false }),
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false }),
      attach: (_child, opts) => ({
        driverId: "headless_cli",
        capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false },
        done: new Promise((resolve) => {
          releaseRun = () => {
            opts.onReplyText("cancelled");
            resolve({ exitCode: 143 });
          };
        }),
        cancel: () => releaseRun?.(),
        flush: () => {},
        readReplyTail: () => "",
      }),
    };
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          subscription: "test",
          installed: true,
          executable: process.execPath,
          models: [{ id: "gpt", label: "gpt", tier: "balanced", source: "detected" }],
          defaultModel: "gpt",
          detectedAt: Date.now(),
        },
      ],
      driverRegistry: new RunDriverRegistry([mockDriver]),
    });
    try {
      await executor.dispatchTaskTurn(repo, task.id, { text: "start active run" });
      await executor.cancelTaskRun(repo, task.id, undefined, {
        skipPostRunWorktree: true,
        waitForSettleMs: 5_000,
      });
      const cleanup = await cleanupTaskWorktree(repo, task.id, { force: true, deleteBranch: true });
      expect(cleanup.cleaned).toBe(true);
    } finally {
      await executor.shutdownAll();
    }
  });
});
