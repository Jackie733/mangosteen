import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { captureGitSyncBaseline, isPureGitSyncAfterTurn } from "../../src/core/git.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createRepoWithOrigin(): { origin: string; upstream: string; local: string } {
  const root = makeTempDir("mgs-sync-detect-");
  const origin = path.join(root, "origin.git");
  const upstream = path.join(root, "upstream");
  const local = path.join(root, "local");
  fs.mkdirSync(origin);
  git(origin, ["init", "--bare"]);
  git(root, ["clone", origin, upstream]);
  git(upstream, ["config", "user.email", "test@example.com"]);
  git(upstream, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(upstream, "app.ts"), "export const v = 1;\n");
  fs.writeFileSync(path.join(upstream, "config.js"), "export default { env: 'dev' };\n");
  git(upstream, ["add", "."]);
  git(upstream, ["commit", "-m", "init"]);
  git(upstream, ["push", "-u", "origin", "HEAD"]);

  git(root, ["clone", origin, local]);
  git(local, ["config", "user.email", "test@example.com"]);
  git(local, ["config", "user.name", "Test"]);
  return { origin, upstream, local };
}

function pushUpstreamCommit(upstream: string, file: string, content: string, message: string): string {
  fs.writeFileSync(path.join(upstream, file), content);
  git(upstream, ["add", file]);
  git(upstream, ["commit", "-m", message]);
  git(upstream, ["push"]);
  return git(upstream, ["rev-parse", "HEAD"]);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Git pure-sync turn detection", () => {
  test("detects pure git pull --ff-only on a clean working tree", async () => {
    const { upstream, local } = createRepoWithOrigin();
    pushUpstreamCommit(upstream, "app.ts", "export const v = 2;\n", "upstream update");

    const before = await captureGitSyncBaseline(local);
    expect(before?.dirtyOverlayHash).toBe("clean");

    git(local, ["pull", "--ff-only"]);
    const afterHead = git(local, ["rev-parse", "HEAD"]);

    expect(await isPureGitSyncAfterTurn(local, before, afterHead)).toBe(true);
  });

  test("detects pure fast-forward merge while preserving pre-existing dirty and untracked files", async () => {
    const { upstream, local } = createRepoWithOrigin();
    // Pre-existing local edits & untracked file (same pattern as local config override + archive).
    fs.writeFileSync(path.join(local, "config.js"), "export default { env: 'local' };\n");
    fs.writeFileSync(path.join(local, "local.zip"), "binary-ish-content");

    pushUpstreamCommit(upstream, "app.ts", "export const v = 2;\n", "upstream update");

    const before = await captureGitSyncBaseline(local);
    expect(before?.dirtyOverlayHash).not.toBeNull();
    expect(before?.dirtyOverlayHash).not.toBe("clean");

    git(local, ["fetch", "origin"]);
    git(local, ["merge", "--ff-only", "@{upstream}"]);
    const afterHead = git(local, ["rev-parse", "HEAD"]);

    expect(await isPureGitSyncAfterTurn(local, before, afterHead)).toBe(true);
  });

  test("detects stash + fast-forward pull + stash pop when dirty overlay is restored identically", async () => {
    const { upstream, local } = createRepoWithOrigin();
    fs.writeFileSync(path.join(local, "config.js"), "export default { env: 'local' };\n");
    pushUpstreamCommit(upstream, "app.ts", "export const v = 2;\n", "upstream update");

    const before = await captureGitSyncBaseline(local);
    git(local, ["stash", "push"]);
    git(local, ["pull", "--ff-only"]);
    git(local, ["stash", "pop"]);
    const afterHead = git(local, ["rev-parse", "HEAD"]);

    expect(await isPureGitSyncAfterTurn(local, before, afterHead)).toBe(true);
  });

  test("detects pure branch checkout without file edits", async () => {
    const { local } = createRepoWithOrigin();
    const defaultBranch = git(local, ["rev-parse", "--abbrev-ref", "HEAD"]);
    git(local, ["checkout", "-b", "other"]);
    fs.writeFileSync(path.join(local, "app.ts"), "export const v = 99;\n");
    git(local, ["commit", "-am", "other branch"]);
    git(local, ["checkout", defaultBranch]);

    const before = await captureGitSyncBaseline(local);
    git(local, ["checkout", "other"]);
    const afterHead = git(local, ["rev-parse", "HEAD"]);

    expect(await isPureGitSyncAfterTurn(local, before, afterHead)).toBe(true);
  });

  test("returns false when pull is combined with working-tree edits", async () => {
    const { upstream, local } = createRepoWithOrigin();
    pushUpstreamCommit(upstream, "app.ts", "export const v = 2;\n", "upstream update");

    const before = await captureGitSyncBaseline(local);
    git(local, ["pull", "--ff-only"]);
    fs.writeFileSync(path.join(local, "app.ts"), "export const v = 3;\n");
    const afterHead = git(local, ["rev-parse", "HEAD"]);

    expect(await isPureGitSyncAfterTurn(local, before, afterHead)).toBe(false);
  });

  test("returns false when the agent authors a commit and pushes it to origin", async () => {
    const { local } = createRepoWithOrigin();
    const before = await captureGitSyncBaseline(local);

    fs.writeFileSync(path.join(local, "app.ts"), "export const v = 42;\n");
    git(local, ["commit", "-am", "agent feature"]);
    git(local, ["push"]);
    const afterHead = git(local, ["rev-parse", "HEAD"]);

    expect(await isPureGitSyncAfterTurn(local, before, afterHead)).toBe(false);
  });

  test("returns false on non-fast-forward merge commits and rebases", async () => {
    const { upstream, local } = createRepoWithOrigin();
    // Diverge local and upstream.
    fs.writeFileSync(path.join(local, "local.ts"), "export const l = 1;\n");
    git(local, ["add", "local.ts"]);
    git(local, ["commit", "-m", "local commit"]);
    pushUpstreamCommit(upstream, "app.ts", "export const v = 2;\n", "upstream update");

    const beforeMerge = await captureGitSyncBaseline(local);
    git(local, ["fetch", "origin"]);
    git(local, ["merge", "--no-edit", "@{upstream}"]);
    expect(await isPureGitSyncAfterTurn(local, beforeMerge, git(local, ["rev-parse", "HEAD"]))).toBe(false);

    // Rebase case
    git(local, ["reset", "--hard", beforeMerge!.head]);
    const beforeRebase = await captureGitSyncBaseline(local);
    git(local, ["rebase", "@{upstream}"]);
    expect(await isPureGitSyncAfterTurn(local, beforeRebase, git(local, ["rev-parse", "HEAD"]))).toBe(false);
  });

  test("returns false when fast-forwarding to an unpushed local branch", async () => {
    const { local } = createRepoWithOrigin();
    const defaultBranch = git(local, ["rev-parse", "--abbrev-ref", "HEAD"]);
    git(local, ["checkout", "-b", "local-feat"]);
    fs.writeFileSync(path.join(local, "app.ts"), "export const v = 7;\n");
    git(local, ["commit", "-am", "local unpushed feature"]);
    git(local, ["checkout", defaultBranch]);

    const before = await captureGitSyncBaseline(local);
    git(local, ["merge", "--ff-only", "local-feat"]);
    const afterHead = git(local, ["rev-parse", "HEAD"]);

    expect(await isPureGitSyncAfterTurn(local, before, afterHead)).toBe(false);
  });
});
