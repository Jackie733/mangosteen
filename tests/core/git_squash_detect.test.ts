import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  cleanupTaskWorktree,
  createTask,
  createTaskWorktree,
  initProject,
  readTaskState,
} from "../../src/core/engine.ts";
import { isBranchContentLanded } from "../../src/core/git.ts";

const tempDirs: string[] = [];

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-squash-detect-"));
  tempDirs.push(dir);
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: dir });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  Bun.spawnSync(["git", "add", "."], { cwd: dir });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M7 Squash-Merge Content Landed Detection", () => {
  test("isBranchContentLanded detects squash-merged branch even when SHAs differ, and rejects extra commits", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Squash feature" });
    await createTaskWorktree(repo, task.id);
    const state = readTaskState(repo, task.id);
    const wt = state.worktree.path!;
    const branch = state.worktree.branch!;

    // Commit change on task branch
    fs.writeFileSync(path.join(wt, "feature.ts"), "export const feat = true;\n", "utf8");
    Bun.spawnSync(["git", "add", "."], { cwd: wt });
    Bun.spawnSync(["git", "commit", "-m", "wip: add feature"], { cwd: wt });

    // Before landing on main -> false
    expect(await isBranchContentLanded(repo, "main", branch)).toBe(false);

    // Simulate squash merge onto main (completely different commit SHA)
    fs.writeFileSync(path.join(repo, "feature.ts"), "export const feat = true;\n", "utf8");
    Bun.spawnSync(["git", "add", "."], { cwd: repo });
    Bun.spawnSync(["git", "commit", "-m", "feat: squash merged feature (#42)"], { cwd: repo });

    // After squash landing -> true
    expect(await isBranchContentLanded(repo, "main", branch)).toBe(true);

    // Add a new unmerged commit on task branch -> false again
    fs.writeFileSync(path.join(wt, "extra.ts"), "export const extra = 1;\n", "utf8");
    Bun.spawnSync(["git", "add", "."], { cwd: wt });
    Bun.spawnSync(["git", "commit", "-m", "wip: extra unmerged work"], { cwd: wt });
    expect(await isBranchContentLanded(repo, "main", branch)).toBe(false);
  });

  test("cleanupTaskWorktree auto-cleans clean squash-merged branch without force, but protects dirty worktree", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo);
    const task = await createTask(repo, { title: "Squash cleanup" });
    await createTaskWorktree(repo, task.id);
    const state = readTaskState(repo, task.id);
    const wt = state.worktree.path!;

    fs.writeFileSync(path.join(wt, "landed.ts"), "export const landed = 1;\n", "utf8");
    Bun.spawnSync(["git", "add", "."], { cwd: wt });
    Bun.spawnSync(["git", "commit", "-m", "wip: landed"], { cwd: wt });

    // Squash land same change into main
    fs.writeFileSync(path.join(repo, "landed.ts"), "export const landed = 1;\n", "utf8");
    Bun.spawnSync(["git", "add", "."], { cwd: repo });
    Bun.spawnSync(["git", "commit", "-m", "squash: landed"], { cwd: repo });

    // If worktree still has dirty uncommitted edit, non-force cleanup MUST refuse
    fs.writeFileSync(path.join(wt, "dirty.txt"), "unsaved local note\n", "utf8");
    const dirtyRes = await cleanupTaskWorktree(repo, task.id, { force: false });
    expect(dirtyRes.cleaned).toBe(false);
    expect(dirtyRes.hadUnsavedWork).toBe(true);

    // Once dirty edit is removed, clean squash-merged branch cleans safely without force
    fs.rmSync(path.join(wt, "dirty.txt"));
    const cleanRes = await cleanupTaskWorktree(repo, task.id, { force: false });
    expect(cleanRes.cleaned).toBe(true);
    expect(cleanRes.contentAlreadyLanded).toBe(true);
    expect(cleanRes.hadUnsavedWork).toBe(false);
  });
});
