import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createTask,
  createTaskWorktree,
  detectWorktreeFileOverlaps,
  initProject,
  matchesCheckPathPatterns,
  runTaskChecks,
  updateProjectConfig,
} from "../../src/core/engine.ts";

const tempDirs: string[] = [];

function makeTempGitRepo(): { repoDir: string; hubDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-check-overlap-"));
  tempDirs.push(root);
  const repoDir = path.join(root, "repo");
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });

  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  fs.mkdirSync(path.join(repoDir, "src", "core"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "web"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "core", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(repoDir, "src", "web", "app.tsx"), "export const App = () => null;\n");
  execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  return { repoDir, hubDir };
}

afterEach(() => {
  delete process.env.MANGOSTEEN_HUB_DIR;
  delete process.env.MANGOSTEEN_CHECK_CONCURRENCY;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("matchesCheckPathPatterns", () => {
  test("matches glob patterns accurately", () => {
    expect(matchesCheckPathPatterns(["src/web/app.tsx"], ["src/web/**"])).toBe(true);
    expect(matchesCheckPathPatterns(["src/web/components/A.tsx"], ["src/web/**"])).toBe(true);
    expect(matchesCheckPathPatterns(["src/core/engine.ts"], ["src/web/**", "tests/web/**"])).toBe(false);
    expect(matchesCheckPathPatterns(["src/server/web_assets.ts"], ["src/server/web_assets.ts"])).toBe(true);
    expect(matchesCheckPathPatterns([], ["src/web/**"])).toBe(false);
    expect(matchesCheckPathPatterns([], [])).toBe(true);
  });
});

describe("runTaskChecks matchPaths & global queue + worktree overlap radar", () => {
  test("skips unmatched path-scoped checks and runs when matched or forced", async () => {
    const { repoDir, hubDir } = makeTempGitRepo();
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    await initProject(repoDir, { name: "test-repo", privacyMode: "local" });
    await updateProjectConfig(repoDir, {
      checks: {
        commands: [
          { id: "fast", name: "Fast", command: "echo fast-ok", runOnAutoCheck: true },
          {
            id: "ui",
            name: "UI E2E",
            command: "echo ui-ok",
            runOnAutoCheck: true,
            matchPaths: ["src/web/**"],
          },
        ],
      },
    });

    const task = await createTask(repoDir, { title: "backend change" });
    const wt = await createTaskWorktree(repoDir, task.id);
    const wtPath = wt.path!;
    fs.writeFileSync(path.join(wtPath, "src", "core", "a.ts"), "export const a = 2;\n");

    const snap1 = await runTaskChecks(repoDir, task.id, { postSystemMessage: false });
    expect(snap1.allPassed).toBe(true);
    const fast1 = snap1.results.find((r) => r.checkId === "fast")!;
    const ui1 = snap1.results.find((r) => r.checkId === "ui")!;
    expect(fast1.passed).toBe(true);
    expect(fast1.skipped).toBeUndefined();
    expect(ui1.passed).toBe(true);
    expect(ui1.skipped).toBe(true);

    // Explicitly selecting checkIds forces execution even if paths do not match.
    const snapForced = await runTaskChecks(repoDir, task.id, { checkIds: ["ui"], postSystemMessage: false });
    expect(snapForced.results[0]?.skipped).toBeUndefined();
    expect(snapForced.results[0]?.outputPreview).toContain("ui-ok");

    // Touching src/web/ triggers the UI check automatically.
    fs.writeFileSync(path.join(wtPath, "src", "web", "app.tsx"), "export const App = () => 1;\n");
    const snap2 = await runTaskChecks(repoDir, task.id, { postSystemMessage: false });
    const ui2 = snap2.results.find((r) => r.checkId === "ui")!;
    expect(ui2.skipped).toBeUndefined();
    expect(ui2.outputPreview).toContain("ui-ok");
  });

  test("serializes concurrent runTaskChecks when MANGOSTEEN_CHECK_CONCURRENCY=1", async () => {
    const { repoDir, hubDir } = makeTempGitRepo();
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    process.env.MANGOSTEEN_CHECK_CONCURRENCY = "1";
    await initProject(repoDir, { name: "test-queue", privacyMode: "local" });
    await updateProjectConfig(repoDir, {
      checks: {
        commands: [
          {
            id: "slow",
            name: "Slow",
            command: "sleep 0.15 && echo done",
            runOnAutoCheck: true,
          },
        ],
      },
    });

    const t1 = await createTask(repoDir, { title: "task 1" });
    await createTaskWorktree(repoDir, t1.id);
    const t2 = await createTask(repoDir, { title: "task 2" });
    await createTaskWorktree(repoDir, t2.id);

    const phases: string[] = [];
    const [s1, s2] = await Promise.all([
      runTaskChecks(repoDir, t1.id, {
        postSystemMessage: false,
        onCheckStart: (info) => phases.push(`t1:${info.id}`),
      }),
      runTaskChecks(repoDir, t2.id, {
        postSystemMessage: false,
        onCheckStart: (info) => phases.push(`t2:${info.id}`),
      }),
    ]);

    expect(s1.allPassed).toBe(true);
    expect(s2.allPassed).toBe(true);
    expect(phases.some((p) => p.endsWith(":__queue__"))).toBe(true);
  });

  test("detectWorktreeFileOverlaps identifies shared edited files across parallel worktrees", async () => {
    const { repoDir, hubDir } = makeTempGitRepo();
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    await initProject(repoDir, { name: "test-overlaps", privacyMode: "local" });

    const t1 = await createTask(repoDir, { title: "Task Alpha" });
    const wt1 = await createTaskWorktree(repoDir, t1.id);
    const t2 = await createTask(repoDir, { title: "Task Beta" });
    const wt2 = await createTaskWorktree(repoDir, t2.id);

    // Initially no changes -> no overlaps
    expect(await detectWorktreeFileOverlaps(repoDir)).toEqual({});

    // Edit disjoint files -> still no overlaps
    fs.writeFileSync(path.join(wt1.path!, "src", "core", "a.ts"), "export const a = 10;\n");
    fs.writeFileSync(path.join(wt2.path!, "src", "web", "app.tsx"), "export const App = () => 2;\n");
    expect(await detectWorktreeFileOverlaps(repoDir)).toEqual({});

    // Now t2 also edits src/core/a.ts -> mutual overlap detected
    fs.writeFileSync(path.join(wt2.path!, "src", "core", "a.ts"), "export const a = 20;\n");
    const overlaps = await detectWorktreeFileOverlaps(repoDir);
    expect(overlaps[t1.id]).toEqual([
      { taskId: t2.id, taskTitle: "Task Beta", files: ["src/core/a.ts"] },
    ]);
    expect(overlaps[t2.id]).toEqual([
      { taskId: t1.id, taskTitle: "Task Alpha", files: ["src/core/a.ts"] },
    ]);
  });
});
