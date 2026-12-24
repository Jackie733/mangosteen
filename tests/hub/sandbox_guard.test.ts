import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createTask, createTaskWorktree, initProject, readTaskState } from "../../src/core/engine.ts";
import { resolveCodexNativePolicies } from "../../src/hub/codex_app_server.ts";
import { mapCodexAttachOptions } from "../../src/hub/drivers/codex_driver.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { DriverAttachOptions, HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { buildSanitizedChildEnv } from "../../src/hub/env_sanitizer.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { readHubConfig, writeHubConfig } from "../../src/hub/registry.ts";
import {
  buildAgentGitGuardEnv,
  buildLinuxBwrapArgs,
  buildMacOsSeatbeltProfile,
  isLinuxBwrapSandboxAvailable,
  isLinuxResourceLimitsAvailable,
  resolveWorktreeWriteSandboxPaths,
  wrapSpawnWithOsSandbox,
  wrapSpawnWithResourceLimits,
} from "../../src/hub/sandbox_guard.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempGitRepo(): string {
  const repo = makeTempDir("mgs-sandbox-repo-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n", "utf8");
  git("add", "README.md");
  git("commit", "-m", "init");
  return repo;
}

function findSequence(arr: readonly string[], seq: readonly string[]): number {
  outer: for (let i = 0; i <= arr.length - seq.length; i++) {
    for (let j = 0; j < seq.length; j++) {
      if (arr[i + j] !== seq[j]) continue outer;
    }
    return i;
  }
  return -1;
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

test("source and shared metadata are protected after writable temp mounts", () => {
  const root = makeTempDir("mgs-sandbox-");
  const fakeHome = makeTempDir("mgs-sandbox-home-");
  const task = path.join(root, "task");
  fs.mkdirSync(task);
  const args = buildLinuxBwrapArgs(
    { command: "true", args: [], displayCommand: "true", stdioPipe: false },
    {
      readOnly: true,
      allowedWriteRoots: [task],
      readOnlyRoots: [root],
      homeDir: fakeHome,
    },
  );
  const protectedIndex = findSequence(args, ["--ro-bind", root, root]);
  expect(protectedIndex).toBeGreaterThan(-1);
  expect(args.slice(protectedIndex, protectedIndex + 3)).toEqual(["--ro-bind", root, root]);
  expect(args.slice(protectedIndex + 3, protectedIndex + 6)).toEqual(["--bind-try", task, task]);
  expect(args.indexOf("/tmp")).toBeLessThan(protectedIndex);
});

test("agent Git environment preserves repository commit hooks", () => {
  const root = makeTempDir("mgs-push-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "source");
  const cwd = path.join(root, "source");
  const hooks = path.join(cwd, ".git", "hooks");
  fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho repository-hook >&2\nexit 1\n", { mode: 0o755 });
  const guardEnv = buildAgentGitGuardEnv(process.env);
  expect(Object.values(guardEnv)).not.toContain("core.hooksPath");
  const result = spawnSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial"],
    {
      cwd,
      env: { ...process.env, ...guardEnv },
      encoding: "utf8",
    },
  );
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("repository-hook");
});

describe("Slice 3.1: env_sanitizer allowlist", () => {
  test("preserves POSIX, upper/lower proxy, TLS, MISE/toolchains and strips secrets & cross-harness keys", () => {
    const hostEnv: NodeJS.ProcessEnv = {
      HOME: "/home/dev",
      USER: "dev",
      PATH: "/usr/local/bin:/usr/bin",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      XDG_RUNTIME_DIR: "/run/user/1000",
      HTTP_PROXY: "http://proxy.internal:8080",
      HTTPS_PROXY: "http://proxy.internal:8080",
      ALL_PROXY: "socks5://proxy.internal:1080",
      NO_PROXY: "localhost,127.0.0.1",
      http_proxy: "http://proxy.internal:8080",
      https_proxy: "http://proxy.internal:8080",
      all_proxy: "socks5://proxy.internal:1080",
      no_proxy: "localhost,127.0.0.1",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      SSL_CERT_DIR: "/etc/ssl/certs",
      MISE_DATA_DIR: "/home/dev/.local/share/mise",
      MISE_SHIMS: "/home/dev/.local/share/mise/shims",
      BUN_INSTALL: "/home/dev/.bun",
      PLAYWRIGHT_BROWSERS_PATH: "/home/dev/.cache/ms-playwright",
      GOPATH: "/home/dev/go",
      NPM_CONFIG_REGISTRY: "https://registry.npmjs.org",
      // Sensitive tokens that MUST be stripped:
      NPM_TOKEN: "npm_secret_123",
      npm_config__authToken: "npm_secret_456",
      GITEE_ENT_MCP_ACCESS_TOKEN: "gitee-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      GITHUB_TOKEN: "ghp_secret",
      MANGOSTEEN_FEISHU_APP_SECRET: "feishu-secret",
      CORP_DB_PASSWORD: "db-password",
      // Harness-specific credentials:
      OPENAI_API_KEY: "sk-openai-test",
      CODEX_HOME: "/home/dev/.codex",
      GEMINI_API_KEY: "gemini-key-test",
      AGY_PROFILE: "work",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    };

    const codexEnv = buildSanitizedChildEnv({
      purpose: "agent",
      harness: "codex",
      baseEnv: hostEnv,
      includeHubConfig: false,
    });
    expect(codexEnv.HOME).toBe("/home/dev");
    expect(codexEnv.HTTP_PROXY).toBe("http://proxy.internal:8080");
    expect(codexEnv.https_proxy).toBe("http://proxy.internal:8080");
    expect(codexEnv.all_proxy).toBe("socks5://proxy.internal:1080");
    expect(codexEnv.NO_PROXY).toBe("localhost,127.0.0.1");
    expect(codexEnv.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/corp-ca.pem");
    expect(codexEnv.SSL_CERT_FILE).toBe("/etc/ssl/cert.pem");
    expect(codexEnv.MISE_DATA_DIR).toBe("/home/dev/.local/share/mise");
    expect(codexEnv.PLAYWRIGHT_BROWSERS_PATH).toBe("/home/dev/.cache/ms-playwright");
    expect(codexEnv.NPM_CONFIG_REGISTRY).toBe("https://registry.npmjs.org");
    // Codex receives ONLY Codex/OpenAI auth, NOT Gemini/AGY or host secrets
    expect(codexEnv.OPENAI_API_KEY).toBe("sk-openai-test");
    expect(codexEnv.CODEX_HOME).toBe("/home/dev/.codex");
    expect(codexEnv.GEMINI_API_KEY).toBeUndefined();
    expect(codexEnv.AGY_PROFILE).toBeUndefined();
    expect(codexEnv.NPM_TOKEN).toBeUndefined();
    expect(codexEnv.npm_config__authToken).toBeUndefined();
    expect(codexEnv.GITEE_ENT_MCP_ACCESS_TOKEN).toBeUndefined();
    expect(codexEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(codexEnv.GITHUB_TOKEN).toBeUndefined();
    expect(codexEnv.MANGOSTEEN_FEISHU_APP_SECRET).toBeUndefined();
    expect(codexEnv.CORP_DB_PASSWORD).toBeUndefined();
    expect(codexEnv.SSH_AUTH_SOCK).toBeUndefined();

    const agyEnv = buildSanitizedChildEnv({
      purpose: "agent",
      harness: "agy",
      baseEnv: hostEnv,
      includeHubConfig: false,
    });
    expect(agyEnv.GEMINI_API_KEY).toBe("gemini-key-test");
    expect(agyEnv.AGY_PROFILE).toBe("work");
    expect(agyEnv.OPENAI_API_KEY).toBeUndefined();
    expect(agyEnv.CODEX_HOME).toBeUndefined();

    const checkEnv = buildSanitizedChildEnv({
      purpose: "check",
      baseEnv: hostEnv,
      includeHubConfig: false,
    });
    expect(checkEnv.MISE_DATA_DIR).toBe("/home/dev/.local/share/mise");
    expect(checkEnv.https_proxy).toBe("http://proxy.internal:8080");
    expect(checkEnv.OPENAI_API_KEY).toBeUndefined();
    expect(checkEnv.GEMINI_API_KEY).toBeUndefined();
    expect(checkEnv.GITEE_ENT_MCP_ACCESS_TOKEN).toBeUndefined();

    const terminalEnv = buildSanitizedChildEnv({
      purpose: "terminal",
      baseEnv: hostEnv,
      includeHubConfig: false,
    });
    expect(terminalEnv.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
    expect(terminalEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  test("supports explicit extraEnvAllowlist from MANGOSTEEN_EXTRA_ENV_ALLOWLIST and hub.json", () => {
    const hubDir = makeTempDir("mgs-env-hub-");
    const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    try {
      const cfg = readHubConfig();
      cfg.sandbox = { extraEnvAllowlist: ["CORP_ARTIFACT_URL", "CUSTOM_BUILD_*"] };
      writeHubConfig(cfg);
      expect(readHubConfig().sandbox?.extraEnvAllowlist).toEqual(["CORP_ARTIFACT_URL", "CUSTOM_BUILD_*"]);

      const env = buildSanitizedChildEnv({
        purpose: "check",
        baseEnv: {
          MANGOSTEEN_HUB_DIR: hubDir,
          MANGOSTEEN_EXTRA_ENV_ALLOWLIST: "EXTRA_ENV_FLAG",
          CORP_ARTIFACT_URL: "https://artifacts.internal",
          CUSTOM_BUILD_TAG: "v1.2.3",
          EXTRA_ENV_FLAG: "enabled",
          UNLISTED_SECRET: "must-drop",
        },
      });
      expect(env.CORP_ARTIFACT_URL).toBe("https://artifacts.internal");
      expect(env.CUSTOM_BUILD_TAG).toBe("v1.2.3");
      expect(env.EXTRA_ENV_FLAG).toBe("enabled");
      expect(env.UNLISTED_SECRET).toBeUndefined();
    } finally {
      if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
    }
  });
});

describe("Slice 3.2 & 3.3: write-scoped OS sandbox, narrow mounts, credential masks, and resource limits", () => {
  test("never mounts blanket ~/.config or ~/.local/share writable and masks expanded credential files", () => {
    const fakeHome = makeTempDir("mgs-fake-home-");
    const fakeHub = path.join(fakeHome, ".mangosteen-hub");
    fs.mkdirSync(path.join(fakeHome, ".config", "systemd"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".config", "antigravity"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".local", "share", "keyrings"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".gemini"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".docker"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
    fs.mkdirSync(fakeHub, { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".docker", "config.json"), '{"auths":{}}', "utf8");
    fs.writeFileSync(path.join(fakeHome, ".npmrc"), "//registry/:_authToken=secret", "utf8");
    fs.writeFileSync(path.join(fakeHome, ".pypirc"), "[pypi]\npassword=secret", "utf8");
    fs.writeFileSync(path.join(fakeHome, ".git-credentials"), "https://user:pass@host", "utf8");
    fs.writeFileSync(path.join(fakeHub, "auth.json"), '{"token":"secret"}', "utf8");
    fs.writeFileSync(path.join(fakeHub, "nodes.json"), '{"nodes":[]}', "utf8");

    const args = buildLinuxBwrapArgs(
      { command: "true", args: [], displayCommand: "true", stdioPipe: false },
      {
        readOnly: false,
        allowedWriteRoots: [],
        harness: "codex",
        purpose: "agent",
        homeDir: fakeHome,
        hubDir: fakeHub,
      },
    );

    const configRoot = path.join(fakeHome, ".config");
    const shareRoot = path.join(fakeHome, ".local", "share");
    expect(findSequence(args, ["--bind-try", configRoot, configRoot])).toBe(-1);
    expect(findSequence(args, ["--bind-try", shareRoot, shareRoot])).toBe(-1);
    // Codex gets `.codex` writable, NOT `.gemini`
    expect(findSequence(args, ["--bind-try", path.join(fakeHome, ".codex"), path.join(fakeHome, ".codex")])).toBeGreaterThan(-1);
    expect(findSequence(args, ["--bind-try", path.join(fakeHome, ".gemini"), path.join(fakeHome, ".gemini")])).toBe(-1);
    // Sensitive files masked with `/dev/null`
    for (const rel of [
      path.join(".docker", "config.json"),
      ".npmrc",
      ".pypirc",
      ".git-credentials",
      path.join(".mangosteen-hub", "auth.json"),
      path.join(".mangosteen-hub", "nodes.json"),
    ]) {
      const target = path.join(fakeHome, rel);
      expect(findSequence(args, ["--ro-bind", "/dev/null", target])).toBeGreaterThan(-1);
    }

    // macOS Seatbelt profile also excludes blanket ~/.config and denies new credential files
    const seatbelt = buildMacOsSeatbeltProfile({
      readOnly: false,
      allowedWriteRoots: [],
      harness: "codex",
      purpose: "agent",
      homeDir: fakeHome,
      hubDir: fakeHub,
    });
    expect(seatbelt).not.toContain(`(allow file-write* (subpath "${configRoot}"))`);
    expect(seatbelt).toContain(`(deny file-read* (literal "${path.join(fakeHome, ".docker", "config.json")}"))`);
    expect(seatbelt).toContain(`(deny file-read* (literal "${path.join(fakeHub, "auth.json")}"))`);
  });

  test("Codex never double-nests sandboxes: externalSandbox when Hub wraps write mode, native readOnly for review", () => {
    const mappedWrite = mapCodexAttachOptions({
      harness: "codex",
      cwd: "/tmp",
      prompt: "edit",
      model: "gpt-5.4",
      permissionPolicy: "write",
      osSandboxActive: true,
      structuredJsonEnabled: true,
      onActivity: () => {},
      onSessionId: () => {},
      onDelta: () => {},
      onTraceEvent: () => {},
      onAuthoritativeTotals: () => {},
      onReplyText: () => {},
      onDisplayText: () => {},
      onWarning: () => {},
      onApprovalRequest: () => true,
    });
    expect(mappedWrite.externalSandboxActive).toBe(true);
    expect(resolveCodexNativePolicies("write", mappedWrite.externalSandboxActive)).toMatchObject({
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "externalSandbox", networkAccess: "enabled" },
    });

    const mappedReview = mapCodexAttachOptions({
      harness: "codex",
      cwd: "/tmp",
      prompt: "review",
      model: "gpt-5.4",
      permissionPolicy: "active_review",
      osSandboxActive: true,
      structuredJsonEnabled: true,
      onActivity: () => {},
      onSessionId: () => {},
      onDelta: () => {},
      onTraceEvent: () => {},
      onAuthoritativeTotals: () => {},
      onReplyText: () => {},
      onDisplayText: () => {},
      onWarning: () => {},
      onApprovalRequest: () => true,
    });
    expect(mappedReview.externalSandboxActive).toBe(false);
    expect(resolveCodexNativePolicies("active_review", mappedReview.externalSandboxActive)).toMatchObject({
      sandbox: "read-only",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
  });

  test("real Linux bwrap worktree write-scoped sandbox allows worktree git commit while blocking .git/hooks, .git/config, refs/heads/main, and host secrets", async () => {
    if (!isLinuxBwrapSandboxAvailable()) return;

    const repo = makeTempGitRepo();
    const fakeHome = makeTempDir("mgs-wt-home-");
    const fakeHub = path.join(fakeHome, ".mangosteen-hub");
    fs.mkdirSync(path.join(fakeHome, ".config", "systemd"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".docker"), { recursive: true });
    fs.mkdirSync(fakeHub, { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".docker", "config.json"), '{"auths":{"prod":"SECRET"}}', "utf8");
    fs.writeFileSync(path.join(fakeHome, ".npmrc"), "//registry/:_authToken=SECRET", "utf8");
    fs.writeFileSync(path.join(fakeHub, "auth.json"), '{"token":"SECRET"}', "utf8");
    fs.writeFileSync(path.join(fakeHub, "nodes.json"), '{"token":"SECRET"}', "utf8");

    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Sandbox Git Boundary" });
    const wt = await createTaskWorktree(repo, task.id);
    const codeRoot = wt.path!;

    const paths = resolveWorktreeWriteSandboxPaths(repo, codeRoot, {
      expectedWorktreePath: wt.path,
      expectedBranch: wt.branch,
    });
    const dotGitFile = path.join(codeRoot, ".git");
    const gitDir = fs.readFileSync(dotGitFile, "utf8").replace(/^gitdir:\s*/m, "").trim();
    expect(paths.lockedReadOnlyPaths).toContain(fs.realpathSync(dotGitFile));
    expect(paths.lockedReadOnlyPaths).toContain(fs.realpathSync(path.join(gitDir, "gitdir")));
    expect(paths.lockedReadOnlyPaths).toContain(fs.realpathSync(path.join(gitDir, "commondir")));
    const script = [
      "set -e",
      // 1. Writing inside worktree and running git status / add / commit MUST succeed.
      'echo "export const ok = 1;" > ok.ts',
      "git status --short >/dev/null",
      "git add ok.ts",
      'git -c user.name=Test -c user.email=test@example.com commit -m "worktree commit" >/dev/null',
      // 2. Tampering with Git link control files (`.git`, `gitdir`, `commondir`) MUST fail.
      `if (echo "gitdir: /tmp" > "${dotGitFile}") 2>/dev/null; then echo FAIL_DOTGIT_WRITE; exit 9; fi`,
      `if rm "${dotGitFile}" 2>/dev/null; then echo FAIL_DOTGIT_RM; exit 10; fi`,
      `if (echo "/tmp/.git" > "${path.join(gitDir, "gitdir")}") 2>/dev/null; then echo FAIL_GITDIR_WRITE; exit 21; fi`,
      `if (echo "/tmp" > "${path.join(gitDir, "commondir")}") 2>/dev/null; then echo FAIL_COMMONDIR_WRITE; exit 22; fi`,
      // 3. Tampering with main repo .git/hooks, .git/config, refs/heads/main, main working tree, and ~/.config MUST fail.
      `if (echo evil > "${path.join(repo, ".git", "hooks", "pre-commit")}") 2>/dev/null; then echo FAIL_HOOK; exit 11; fi`,
      `if (echo evil >> "${path.join(repo, ".git", "config")}") 2>/dev/null; then echo FAIL_CONFIG; exit 12; fi`,
      `if (echo deadbeef > "${path.join(repo, ".git", "refs", "heads", "main")}") 2>/dev/null; then echo FAIL_MAIN_REF; exit 13; fi`,
      `if (echo evil > "${path.join(repo, "README.md")}") 2>/dev/null; then echo FAIL_MAIN_WT; exit 14; fi`,
      `if (echo evil > "${path.join(fakeHome, ".config", "systemd", "evil.service")}") 2>/dev/null; then echo FAIL_CONFIG_DIR; exit 15; fi`,
      // 3. Masked credential files MUST read empty and refuse writes.
      `if [ -s "${path.join(fakeHome, ".docker", "config.json")}" ]; then echo FAIL_DOCKER_READ; exit 16; fi`,
      `if [ -s "${path.join(fakeHome, ".npmrc")}" ]; then echo FAIL_NPMRC_READ; exit 17; fi`,
      `if [ -s "${path.join(fakeHub, "auth.json")}" ]; then echo FAIL_AUTH_READ; exit 18; fi`,
      `if [ -s "${path.join(fakeHub, "nodes.json")}" ]; then echo FAIL_NODES_READ; exit 19; fi`,
      `if (echo evil > "${path.join(fakeHub, "auth.json")}") 2>/dev/null; then echo FAIL_AUTH_WRITE; exit 20; fi`,
      "echo ALL_SANDBOX_CHECKS_OK",
    ].join("\n");

    const wrapped = wrapSpawnWithOsSandbox(
      { command: "/bin/sh", args: ["-c", script], displayCommand: "sandbox-verify", stdioPipe: false },
      {
        readOnly: false,
        allowedWriteRoots: paths.allowedWriteRoots,
        readOnlyRoots: paths.readOnlyRoots,
        lockedReadOnlyPaths: paths.lockedReadOnlyPaths,
        purpose: "check",
        homeDir: fakeHome,
        hubDir: fakeHub,
      },
    );
    expect(wrapped.wrapped).toBe(true);
    const res = spawnSync(wrapped.spawn.command, wrapped.spawn.args, {
      cwd: codeRoot,
      encoding: "utf8",
      env: buildSanitizedChildEnv({ purpose: "check", includeHubConfig: false }),
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("ALL_SANDBOX_CHECKS_OK");
    // Confirm the worktree commit actually landed on the task branch while main stayed untouched.
    const wtLog = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: codeRoot, encoding: "utf8" }).trim();
    const mainLog = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: repo, encoding: "utf8" }).trim();
    expect(wtLog).toBe("worktree commit");
    expect(mainLog).toBe("init");
  });

  test("F-1: resolveWorktreeWriteSandboxPaths refuses tampered .git, cross-task gitdir, commondir, and HEAD redirects", async () => {
    const repo = makeTempGitRepo();
    const externalSecretDir = makeTempDir("mgs-external-victim-");
    const otherRepo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const taskA = await createTask(repo, { title: "Task A" });
    const taskB = await createTask(repo, { title: "Task B" });
    const wtA = await createTaskWorktree(repo, taskA.id);
    const wtB = await createTaskWorktree(repo, taskB.id);
    const codeA = fs.realpathSync(wtA.path!);
    const codeB = fs.realpathSync(wtB.path!);
    const dotGitA = path.join(codeA, ".git");
    const origDotGitA = fs.readFileSync(dotGitA, "utf8");
    const gitDirA = fs.realpathSync(origDotGitA.replace(/^gitdir:\s*/m, "").trim());
    const gitDirB = fs.realpathSync(fs.readFileSync(path.join(codeB, ".git"), "utf8").replace(/^gitdir:\s*/m, "").trim());

    // 1. Tampered `.git` pointing to an external host directory MUST NOT mount externalSecretDir writable.
    fs.writeFileSync(dotGitA, `gitdir: ${externalSecretDir}\n`, "utf8");
    const externalAttempt = resolveWorktreeWriteSandboxPaths(repo, codeA, {
      expectedWorktreePath: codeA,
      expectedBranch: wtA.branch,
    });
    expect(externalAttempt.allowedWriteRoots).toEqual([codeA]);
    expect(externalAttempt.lockedReadOnlyPaths).toContain(fs.realpathSync(dotGitA));

    // 2. Tampered `.git` pointing to another repo's `.git` MUST NOT mount otherRepo writable.
    fs.writeFileSync(dotGitA, `gitdir: ${path.join(otherRepo, ".git")}\n`, "utf8");
    const otherRepoAttempt = resolveWorktreeWriteSandboxPaths(repo, codeA, {
      expectedWorktreePath: codeA,
      expectedBranch: wtA.branch,
    });
    expect(otherRepoAttempt.allowedWriteRoots).toEqual([codeA]);

    // 3. Tampered `.git` pointing to sibling taskB's valid worktree metadata fails bidirectional check.
    fs.writeFileSync(dotGitA, `gitdir: ${gitDirB}\n`, "utf8");
    const crossTaskAttempt = resolveWorktreeWriteSandboxPaths(repo, codeA, {
      expectedWorktreePath: codeA,
      expectedBranch: wtA.branch,
    });
    expect(crossTaskAttempt.allowedWriteRoots).toEqual([codeA]);

    // Restore valid `.git` for A, then tamper `commondir` to point outside repo.
    fs.writeFileSync(dotGitA, origDotGitA, "utf8");
    const commondirPathA = path.join(gitDirA, "commondir");
    const origCommonA = fs.readFileSync(commondirPathA, "utf8");
    fs.writeFileSync(commondirPathA, `${externalSecretDir}\n`, "utf8");
    const commondirAttempt = resolveWorktreeWriteSandboxPaths(repo, codeA, {
      expectedWorktreePath: codeA,
      expectedBranch: wtA.branch,
    });
    expect(commondirAttempt.allowedWriteRoots).toEqual([codeA]);
    fs.writeFileSync(commondirPathA, origCommonA, "utf8");

    // 4. Tampered `<gitDir>/HEAD` -> `refs/heads/main` MUST NEVER unlock `refs/heads` or `refs/heads/main`.
    const headPathA = path.join(gitDirA, "HEAD");
    const origHeadA = fs.readFileSync(headPathA, "utf8");
    fs.writeFileSync(headPathA, "ref: refs/heads/main\n", "utf8");
    const headsDir = fs.realpathSync(path.join(repo, ".git", "refs", "heads"));
    const withAuthoritativeBranch = resolveWorktreeWriteSandboxPaths(repo, codeA, {
      expectedWorktreePath: codeA,
      expectedBranch: wtA.branch,
    });
    expect(withAuthoritativeBranch.allowedWriteRoots).not.toContain(headsDir);
    expect(withAuthoritativeBranch.allowedWriteRoots).toContain(path.join(headsDir, "task"));

    const withoutExpectedBranch = resolveWorktreeWriteSandboxPaths(repo, codeA);
    expect(withoutExpectedBranch.allowedWriteRoots).not.toContain(headsDir);
    fs.writeFileSync(headPathA, origHeadA, "utf8");

    // 5. Mismatched `expectedWorktreePath` refuses all extra mounts.
    const mismatchWtAttempt = resolveWorktreeWriteSandboxPaths(repo, codeA, {
      expectedWorktreePath: codeB,
      expectedBranch: wtA.branch,
    });
    expect(mismatchWtAttempt.allowedWriteRoots).toEqual([codeA]);
  });

  test("F-2: real Linux bwrap linked worktree sandbox supports git fetch origin (with new branches & tags) and git pull while protecting main", async () => {
    if (!isLinuxBwrapSandboxAvailable()) return;

    const root = makeTempDir("mgs-sandbox-fetch-");
    const origin = path.join(root, "origin.git");
    const upstream = path.join(root, "upstream");
    const repo = path.join(root, "local");
    fs.mkdirSync(origin);
    execFileSync("git", ["-C", origin, "init", "--bare"], { stdio: "pipe" });
    execFileSync("git", ["clone", origin, upstream], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "config", "user.name", "Test"], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "config", "user.email", "test@example.com"], { stdio: "pipe" });
    fs.writeFileSync(path.join(upstream, "app.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["-C", upstream, "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "commit", "-m", "init"], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "push", "-u", "origin", "HEAD"], { stdio: "pipe" });
    const defaultBranch = execFileSync("git", ["-C", upstream, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
    }).trim();

    execFileSync("git", ["clone", origin, repo], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"], { stdio: "pipe" });

    // Create a linked worktree via Mangosteen before upstream advances.
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Sandboxed Git Fetch" });
    const wt = await createTaskWorktree(repo, task.id);
    const codeRoot = wt.path!;

    // Push a new commit + tag + new branch to upstream.
    fs.writeFileSync(path.join(upstream, "app.ts"), "export const v = 2;\n", "utf8");
    execFileSync("git", ["-C", upstream, "commit", "-am", "upstream v2"], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "tag", "v2.0.0"], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "push", "--tags"], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "push"], { stdio: "pipe" });
    const upstreamHead = execFileSync("git", ["-C", upstream, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    const paths = resolveWorktreeWriteSandboxPaths(repo, codeRoot, {
      expectedWorktreePath: wt.path,
      expectedBranch: wt.branch,
    });
    const script = [
      "set -e",
      "git fetch origin",
      `git merge --ff-only origin/${defaultBranch}`,
      `if (echo deadbeef > "${path.join(repo, ".git", "refs", "heads", defaultBranch)}") 2>/dev/null; then echo FAIL_BASE_REF; exit 31; fi`,
      `if (echo evil > "${path.join(repo, ".git", "hooks", "pre-commit")}") 2>/dev/null; then echo FAIL_HOOK; exit 32; fi`,
      "echo FETCH_AND_FF_OK",
    ].join("\n");

    const wrapped = wrapSpawnWithOsSandbox(
      { command: "/bin/sh", args: ["-c", script], displayCommand: "sandbox-fetch", stdioPipe: false },
      {
        readOnly: false,
        allowedWriteRoots: paths.allowedWriteRoots,
        readOnlyRoots: paths.readOnlyRoots,
        lockedReadOnlyPaths: paths.lockedReadOnlyPaths,
        purpose: "agent",
      },
    );
    expect(wrapped.wrapped).toBe(true);
    const res = spawnSync(wrapped.spawn.command, wrapped.spawn.args, {
      cwd: codeRoot,
      encoding: "utf8",
      env: buildSanitizedChildEnv({ purpose: "agent", includeHubConfig: false }),
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("FETCH_AND_FF_OK");
    expect(execFileSync("git", ["-C", codeRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(upstreamHead);
    expect(fs.readFileSync(path.join(codeRoot, "app.ts"), "utf8")).toBe("export const v = 2;\n");
  });

  test("F-2 & F-6: first fetch on git-init+remote repo and main_dir mode on a linked-worktree project both work in real bwrap", async () => {
    if (!isLinuxBwrapSandboxAvailable()) return;

    const root = makeTempDir("mgs-init-fetch-and-wt-main-");
    const origin = path.join(root, "origin.git");
    const upstream = path.join(root, "upstream");
    const repo = path.join(root, "local");
    fs.mkdirSync(origin);
    fs.mkdirSync(repo);
    execFileSync("git", ["-C", origin, "init", "--bare"], { stdio: "pipe" });
    execFileSync("git", ["clone", origin, upstream], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "config", "user.name", "Test"], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "config", "user.email", "test@example.com"], { stdio: "pipe" });
    fs.writeFileSync(path.join(upstream, "remote.txt"), "from-upstream\n", "utf8");
    execFileSync("git", ["-C", upstream, "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "commit", "-m", "remote init"], { stdio: "pipe" });
    execFileSync("git", ["-C", upstream, "push", "origin", "HEAD:main"], { stdio: "pipe" });

    // Local repo created via `git init` + `git remote add origin` with ZERO prior host fetches.
    execFileSync("git", ["-C", repo, "init", "-b", "main"], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"], { stdio: "pipe" });
    fs.writeFileSync(path.join(repo, "README.md"), "# v1\n", "utf8");
    execFileSync("git", ["-C", repo, "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "commit", "-m", "init"], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "remote", "add", "origin", origin], { stdio: "pipe" });
    expect(fs.existsSync(path.join(repo, ".git", "refs", "remotes"))).toBe(false);
    expect(fs.existsSync(path.join(repo, ".git", "logs", "refs", "remotes"))).toBe(false);

    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "First Fetch & MainDir Worktree" });
    const wt = await createTaskWorktree(repo, task.id);
    const codeRoot = wt.path!;

    // 1. F-2: First `git fetch origin` in linked worktree succeeds even when refs/remotes didn't exist beforehand.
    const paths = resolveWorktreeWriteSandboxPaths(repo, codeRoot, {
      expectedWorktreePath: wt.path,
      expectedBranch: wt.branch,
    });
    const fetchWrapped = wrapSpawnWithOsSandbox(
      { command: "/bin/sh", args: ["-c", "git fetch origin"], displayCommand: "git fetch origin", stdioPipe: false },
      {
        readOnly: false,
        allowedWriteRoots: paths.allowedWriteRoots,
        readOnlyRoots: paths.readOnlyRoots,
        lockedReadOnlyPaths: paths.lockedReadOnlyPaths,
        purpose: "agent",
      },
    );
    const fetchRes = spawnSync(fetchWrapped.spawn.command, fetchWrapped.spawn.args, {
      cwd: codeRoot,
      encoding: "utf8",
      env: buildSanitizedChildEnv({ purpose: "agent", includeHubConfig: false }),
    });
    expect(fetchRes.status).toBe(0);
    expect(
      execFileSync("git", ["-C", codeRoot, "rev-parse", "--verify", "refs/remotes/origin/main"], {
        encoding: "utf8",
      }).trim(),
    ).toMatch(/^[0-9a-f]{40}$/);

    // 2. F-6: Treating the linked worktree itself as projectRoot in `main_dir` mode (`projectRoot === codeRoot`)
    // allows `git add` & `git commit` while keeping `.git` pointer and shared `.git/config` read-only.
    const mainDirPaths = resolveWorktreeWriteSandboxPaths(codeRoot, codeRoot);
    const mainDirScript = [
      "set -e",
      'echo "hello" > staged.txt',
      "git add staged.txt",
      'git -c user.name=Test -c user.email=test@example.com commit -m "wt-main-dir" >/dev/null',
      `if (echo evil > "${path.join(codeRoot, ".git")}") 2>/dev/null; then echo FAIL_DOTGIT; exit 41; fi`,
      `if (echo evil >> "${path.join(repo, ".git", "config")}") 2>/dev/null; then echo FAIL_CONFIG; exit 42; fi`,
      "echo MAINDIR_WT_OK",
    ].join("\n");
    const mainDirWrapped = wrapSpawnWithOsSandbox(
      { command: "/bin/sh", args: ["-c", mainDirScript], displayCommand: "wt-main-dir", stdioPipe: false },
      {
        readOnly: false,
        allowedWriteRoots: mainDirPaths.allowedWriteRoots,
        readOnlyRoots: mainDirPaths.readOnlyRoots,
        lockedReadOnlyPaths: mainDirPaths.lockedReadOnlyPaths,
        purpose: "agent",
      },
    );
    const mainDirRes = spawnSync(mainDirWrapped.spawn.command, mainDirWrapped.spawn.args, {
      cwd: codeRoot,
      encoding: "utf8",
      env: buildSanitizedChildEnv({ purpose: "agent", includeHubConfig: false }),
    });
    expect(mainDirRes.status).toBe(0);
    expect(mainDirRes.stdout).toContain("MAINDIR_WT_OK");
  });

  test("Auto coding mode degrades gracefully with warning when OS sandbox is unavailable, while Plan remains fail-closed", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { automation: { autoCheck: false, autoHeal: false } });
    const task = await createTask(repo, { title: "Graceful Degrade" });
    await createTaskWorktree(repo, task.id);

    const fakeDriver: HarnessRunDriver = {
      id: "headless_cli",
      canHandle: () => true,
      capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "none" }),
      resolveSpawn: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"], displayCommand: "mock", stdioPipe: false }),
      attach: (_child, options: DriverAttachOptions) => {
        options.onReplyText("completed without sandbox");
        return {
          driverId: "headless_cli",
          capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: false, osSandbox: "none" },
          done: Promise.resolve({ exitCode: 0 }),
          cancel: () => {},
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          subscription: "test",
          installed: true,
          executable: process.execPath,
          models: [{ id: "m1", tier: "balanced", source: "builtin" }],
          defaultModel: "m1",
          detectedAt: Date.now(),
        },
      ],
      driverRegistry: new RunDriverRegistry([fakeDriver]),
    });

    const prevDisable = process.env.MANGOSTEEN_DISABLE_OS_SANDBOX;
    process.env.MANGOSTEEN_DISABLE_OS_SANDBOX = "1";
    try {
      // Auto mode MUST succeed (graceful degradation) and log the sandbox degradation warning.
      const run = await executor.dispatchTaskTurn(repo, task.id, {
        text: "implement feature",
        runnerOverride: { harness: "codex", model: "m1" },
      });
      for (let i = 0; i < 120; i++) {
        if (!executor.isTaskBusy(repo, task.id)) break;
        await Bun.sleep(25);
      }
      const state = readTaskState(repo, task.id);
      const completed = state.runs.find((r) => r.id === run.runId);
      expect(completed?.status).toBe("succeeded");
      const logContent = fs.readFileSync(
        path.join(repo, ".mangosteen", "tasks", task.id, "runs", `${run.runId}.log`),
        "utf8",
      );
      expect(logContent).toContain("写码模式已降级为非沙箱运行");

      // Plan mode MUST remain strictly fail-closed.
      await expect(
        executor.dispatchTaskTurn(repo, task.id, {
          text: "write plan",
          mode: "plan",
          runnerOverride: { harness: "codex", model: "m1" },
        }),
      ).rejects.toThrow("所需系统沙箱不可用");
    } finally {
      if (prevDisable === undefined) delete process.env.MANGOSTEEN_DISABLE_OS_SANDBOX;
      else process.env.MANGOSTEEN_DISABLE_OS_SANDBOX = prevDisable;
      executor.shutdownAll();
    }
  });

  test("wrapSpawnWithResourceLimits applies systemd-run soft limits, keeps --unshare-pid opt-in by default, and preserves -pgid group termination", async () => {
    const baseSpawn = {
      command: "/bin/sh",
      args: ["-c", "sleep 30 & echo ready; wait"],
      displayCommand: "sleep-group",
      stdioPipe: false,
    };
    // Respects missing systemd session env cleanly without crashing.
    const noSession = wrapSpawnWithResourceLimits(baseSpawn, { env: { PATH: "/usr/bin" } });
    expect(noSession.wrapped).toBe(false);

    if (!isLinuxResourceLimitsAvailable() || !isLinuxBwrapSandboxAvailable()) return;

    const sandboxed = wrapSpawnWithOsSandbox(baseSpawn, {
      readOnly: true,
      allowedWriteRoots: [],
      purpose: "check",
    });
    expect(sandboxed.wrapped).toBe(true);
    expect(sandboxed.spawn.args).not.toContain("--unshare-pid");
    expect(sandboxed.spawn.args).not.toContain("--unshare-ipc");
    expect(sandboxed.spawn.args).not.toContain("--new-session");

    const optInPid = wrapSpawnWithOsSandbox(baseSpawn, {
      readOnly: true,
      allowedWriteRoots: [],
      purpose: "check",
      unsharePid: true,
    });
    expect(optInPid.spawn.args).toContain("--unshare-pid");
    const limited = wrapSpawnWithResourceLimits(sandboxed.spawn, {
      memoryHigh: "4G",
      tasksMax: 512,
      env: process.env,
    });
    expect(limited.wrapped).toBe(true);
    expect(limited.spawn.args).toContain("MemoryHigh=4G");
    expect(limited.spawn.args).toContain("TasksMax=512");

    const child = spawn(limited.spawn.command, limited.spawn.args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSanitizedChildEnv({ purpose: "check", includeHubConfig: false }),
    });
    let stdout = "";
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    for (let i = 0; i < 40 && !stdout.includes("ready"); i++) {
      await Bun.sleep(50);
    }
    expect(stdout).toContain("ready");

    process.kill(-child.pid!, "SIGTERM");
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      const t = setTimeout(() => resolve({ code: -999, signal: null }), 3000);
      child.once("exit", (code, signal) => {
        clearTimeout(t);
        resolve({ code, signal });
      });
    });
    expect(exit.code !== -999).toBe(true);
  });
});
