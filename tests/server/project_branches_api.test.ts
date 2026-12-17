import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureTaskWorktreeMounted, initProject, listTasks } from "../../src/core/engine.ts";
import { startMangosteenServer, type MangosteenServerHandle } from "../../src/server/index.ts";

const tempDirs: string[] = [];
const handles: MangosteenServerHandle[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    },
  })
    .toString("utf8")
    .trim();
}

function makeTempGitRepoWithRemote(): { repoRoot: string; remoteRoot: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-branch-api-"));
  const repoRoot = path.join(root, "repo");
  const remoteRoot = path.join(root, "remote.git");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(remoteRoot, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  tempDirs.push(root);
  process.env.MANGOSTEEN_HUB_DIR = hubDir;

  git(remoteRoot, ["init", "--bare"]);
  git(repoRoot, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repoRoot, "index.ts"), "export const v = 1;\n", "utf8");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init main"]);
  git(repoRoot, ["remote", "add", "origin", remoteRoot]);
  git(repoRoot, ["push", "-u", "origin", "main"]);

  git(repoRoot, ["checkout", "-b", "release/2.x"]);
  fs.writeFileSync(path.join(repoRoot, "rel2.ts"), "export const rel = 2;\n", "utf8");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init release 2.x"]);
  git(repoRoot, ["push", "-u", "origin", "release/2.x"]);

  git(repoRoot, ["checkout", "-b", "feat/cart", "main"]);
  fs.writeFileSync(path.join(repoRoot, "cart.ts"), "export const cart = 1;\n", "utf8");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "cart history"]);
  git(repoRoot, ["push", "-u", "origin", "feat/cart"]);

  git(repoRoot, ["checkout", "main"]);
  return { repoRoot, remoteRoot };
}

afterEach(() => {
  while (handles.length > 0) handles.pop()!.stop();
  if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
  else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  }
});

describe("Project Branches & Multi-branch Task Delivery API", () => {
  test("lists, creates, fetches, and safely checks out project branches", async () => {
    const { repoRoot } = makeTempGitRepoWithRemote();
    await initProject(repoRoot);
    const srv = await startMangosteenServer({ root: repoRoot, port: 0, hostname: "127.0.0.1", writeDiscovery: false, hubMode: false });
    handles.push(srv);

    const listRes = await fetch(`${srv.url}/api/project/branches`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      isGitRepo: boolean;
      currentBranch: string;
      local: Array<{ name: string }>;
    };
    expect(listBody.isGitRepo).toBe(true);
    expect(listBody.currentBranch).toBe("main");
    expect(listBody.local.map((b) => b.name)).toContain("release/2.x");
    expect(listBody.local.map((b) => b.name)).toContain("feat/cart");

    // Create a new local branch from release/2.x without switching main checkout.
    const createRes = await fetch(`${srv.url}/api/project/branches/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ newBranch: "release/2.1", fromBranch: "release/2.x", fromSource: "local" }),
    });
    expect(createRes.status).toBe(201);
    const createBody = (await createRes.json()) as { branch: { name: string } };
    expect(createBody.branch.name).toBe("release/2.1");
    expect(git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");

    // Fetch remote branches succeeds.
    const fetchRes = await fetch(`${srv.url}/api/project/branches/fetch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(fetchRes.status).toBe(200);

    // Checkout blocks when main is dirty.
    fs.writeFileSync(path.join(repoRoot, "index.ts"), "dirty\n", "utf8");
    const dirtyCheckoutRes = await fetch(`${srv.url}/api/project/branches/checkout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branch: "release/2.x", source: "local" }),
    });
    expect(dirtyCheckoutRes.status).toBe(409);

    // Clean main and checkout succeeds.
    git(repoRoot, ["checkout", "--", "index.ts"]);
    const okCheckoutRes = await fetch(`${srv.url}/api/project/branches/checkout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ branch: "release/2.x", source: "local" }),
    });
    expect(okCheckoutRes.status).toBe(200);
    expect(git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("release/2.x");
  });

  test("POST /api/tasks supports spawn/attach/main_dir, rolls back on attach conflict, and delivers via commit & merge", async () => {
    const { repoRoot } = makeTempGitRepoWithRemote();
    await initProject(repoRoot);
    const srv = await startMangosteenServer({ root: repoRoot, port: 0, hostname: "127.0.0.1", writeDiscovery: false, hubMode: false });
    handles.push(srv);

    // 1. Spawn task from release/2.x.
    const spawnRes = await fetch(`${srv.url}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Spawn release 2 fix",
        branchMode: "spawn",
        branch: "release/2.x",
        branchSource: "local",
      }),
    });
    expect(spawnRes.status).toBe(201);
    const spawnData = (await spawnRes.json()) as { detail: { state: { id: string; worktree: { path: string; baseBranch: string; branchMode: string } } } };
    expect(spawnData.detail.state.worktree.branchMode).toBe("spawn");
    expect(spawnData.detail.state.worktree.baseBranch).toBe("release/2.x");

    // 2. Attach existing feat/cart branch.
    const attachRes = await fetch(`${srv.url}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Continue cart",
        branchMode: "attach",
        branch: "feat/cart",
        branchSource: "local",
      }),
    });
    expect(attachRes.status).toBe(201);
    const attachData = (await attachRes.json()) as {
      detail: { state: { id: string; worktree: { path: string; branch: string; branchMode: string; branchOwned: boolean } } };
    };
    expect(attachData.detail.state.worktree.branchMode).toBe("attach");
    expect(attachData.detail.state.worktree.branch).toBe("feat/cart");
    expect(attachData.detail.state.worktree.branchOwned).toBe(false);

    // 3. Duplicate attach fails with 409 and does NOT leave an orphan task behind.
    const beforeCount = listTasks(repoRoot, { scope: "all" }).length;
    const dupAttachRes = await fetch(`${srv.url}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Dup cart",
        branchMode: "attach",
        branch: "feat/cart",
        branchSource: "local",
      }),
    });
    expect(dupAttachRes.status).toBe(409);
    expect(listTasks(repoRoot, { scope: "all" }).length).toBe(beforeCount);

    // 4. Edit in attached worktree and deliver via POST /api/tasks/:id/deliver/commit.
    fs.writeFileSync(path.join(attachData.detail.state.worktree.path, "cart.ts"), "export const cart = 2;\n", "utf8");
    const commitRes = await fetch(`${srv.url}/api/tasks/${attachData.detail.state.id}/deliver/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        commitMessage: "feat(cart): update cart to v2",
        push: true,
        releaseLocalWorktree: true,
      }),
    });
    expect(commitRes.status).toBe(200);
    const commitBody = (await commitRes.json()) as { delivery: { mode: string; targetBranch: string; pushedToRemote: boolean } };
    expect(commitBody.delivery.mode).toBe("branch_commit");
    expect(commitBody.delivery.targetBranch).toBe("feat/cart");
    expect(commitBody.delivery.pushedToRemote).toBe(true);
    // Branch ref still exists after release.
    expect(git(repoRoot, ["rev-parse", "--verify", "refs/heads/feat/cart"])).toMatch(/^[0-9a-f]{40}$/);

    // 5. Dirty main checkout, then merge release/2.x spawn task non-intrusively.
    fs.writeFileSync(path.join(repoRoot, "index.ts"), "main dirty\n", "utf8");
    fs.writeFileSync(path.join(spawnData.detail.state.worktree.path, "rel2-fix.ts"), "export const ok = true;\n", "utf8");
    const mergeRes = await fetch(`${srv.url}/api/tasks/${spawnData.detail.state.id}/deliver/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commitMessage: "fix: release 2.x" }),
    });
    expect(mergeRes.status).toBe(200);
    const mergeBody = (await mergeRes.json()) as { delivery: { targetBranch: string } };
    expect(mergeBody.delivery.targetBranch).toBe("release/2.x");
    expect(git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
  });

  test("F-2: main_dir task restores its recorded branch on resume and blocks when main is dirty on another branch", async () => {
    const { repoRoot } = makeTempGitRepoWithRemote();
    await initProject(repoRoot);
    const srv = await startMangosteenServer({ root: repoRoot, port: 0, hostname: "127.0.0.1", writeDiscovery: false, hubMode: false });
    handles.push(srv);

    // 1. Create a main_dir task targeting release/2.x -> switches main checkout to release/2.x.
    const createRes = await fetch(`${srv.url}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Main dir on release 2.x",
        branchMode: "main_dir",
        branch: "release/2.x",
        branchSource: "local",
      }),
    });
    expect(createRes.status).toBe(201);
    const createBody = (await createRes.json()) as {
      detail: { state: { id: string; worktree: { enabled: boolean; branchMode: string; branch: string } } };
    };
    expect(createBody.detail.state.worktree.enabled).toBe(false);
    expect(createBody.detail.state.worktree.branchMode).toBe("main_dir");
    expect(createBody.detail.state.worktree.branch).toBe("release/2.x");
    expect(git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("release/2.x");

    // 2. While task A is idle, switch main checkout to main via another main_dir task.
    const switchRes = await fetch(`${srv.url}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Main dir on main",
        branchMode: "main_dir",
        branch: "main",
        branchSource: "local",
      }),
    });
    expect(switchRes.status).toBe(201);
    expect(git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");

    // 3. Make main dirty -> resuming task A MUST fail with conflict rather than executing on main!
    fs.writeFileSync(path.join(repoRoot, "index.ts"), "dirty on main\n", "utf8");
    await expect(ensureTaskWorktreeMounted(repoRoot, createBody.detail.state.id)).rejects.toThrow("未提交改动");
    expect(git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");

    // 4. Clean main -> resuming task A safely restores checkout back to release/2.x.
    git(repoRoot, ["checkout", "--", "index.ts"]);
    const mounted = await ensureTaskWorktreeMounted(repoRoot, createBody.detail.state.id);
    expect(mounted.codeRoot).toBe(fs.realpathSync(repoRoot));
    expect(git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("release/2.x");
  });
});
