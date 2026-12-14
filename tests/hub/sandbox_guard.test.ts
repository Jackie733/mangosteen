import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildAgentGitGuardEnv, buildLinuxBwrapArgs } from "../../src/hub/sandbox_guard.ts";

test("source and shared metadata are protected after writable temp mounts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-sandbox-"));
  try {
    const task = path.join(root, "task");
    fs.mkdirSync(task);
    const args = buildLinuxBwrapArgs({ command: "true", args: [], displayCommand: "true", stdioPipe: false }, {
      readOnly: true, allowedWriteRoots: [task], readOnlyRoots: [root],
    });
    const protectedIndex = args.lastIndexOf("--ro-bind");
    expect(args.slice(protectedIndex, protectedIndex + 3)).toEqual(["--ro-bind", root, root]);
    expect(args.slice(protectedIndex + 3, protectedIndex + 6)).toEqual(["--bind-try", task, task]);
    expect(args.indexOf("/tmp")).toBeLessThan(protectedIndex);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("agent Git environment preserves repository commit hooks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-push-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  try {
    git("init", "source");
    const cwd = path.join(root, "source");
    const hooks = path.join(cwd, ".git", "hooks");
    fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho repository-hook >&2\nexit 1\n", { mode: 0o755 });
    const guardEnv = buildAgentGitGuardEnv(process.env);
    expect(Object.values(guardEnv)).not.toContain("core.hooksPath");
    const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial"], {
      cwd, env: { ...process.env, ...guardEnv }, encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("repository-hook");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
