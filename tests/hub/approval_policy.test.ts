import { expect, test } from "bun:test";
import { createRunApprovalPolicy } from "../../src/hub/approval_policy.ts";
import { resolveCodexNativePolicies } from "../../src/hub/codex_app_server.ts";
import { createAcpDriver, resolveAcpNativeModeCandidates } from "../../src/hub/drivers/acp_driver.ts";
import { AGY_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";

test("ordinary tool requests are permitted in local high-trust mode", () => {
  const allows = createRunApprovalPolicy("write", false);
  expect(allows({ protocol: "acp", kind: "command", command: 'cd "$PWD" && bun test > /tmp/mgs.log' })).toBe(true);
  expect(allows({ protocol: "acp", kind: "file_write" })).toBe(true);
  expect(allows({ protocol: "acp", kind: "command", command: "git push origin feature/ci" })).toBe(true);
});

test("Review and Plan reject writes and Codex escalation, and permit safe read-only ACP commands even without OS sandbox", () => {
  const allows = createRunApprovalPolicy("active_review", true);
  expect(allows({ protocol: "acp", kind: "file_write" })).toBe(false);
  expect(allows({ protocol: "codex", kind: "command", command: "touch src/a.ts" })).toBe(false);
  expect(allows({ protocol: "acp", kind: "command", command: "git diff" })).toBe(true);
  const unsandboxed = createRunApprovalPolicy("active_review", false);
  expect(unsandboxed({ protocol: "acp", kind: "command", command: "git diff" })).toBe(true);
  expect(unsandboxed({ protocol: "acp", kind: "command", command: "rm -rf src" })).toBe(false);
  expect(unsandboxed({ protocol: "acp", kind: "file_write" })).toBe(false);

  const planPolicy = createRunApprovalPolicy("plan", false, { allowedWritePaths: ["/repo/.mangosteen/tasks/t1/plan.md"] });
  expect(planPolicy({ protocol: "acp", kind: "file_write", targetPaths: ["/repo/src/app.ts"] })).toBe(false);
  expect(planPolicy({ protocol: "acp", kind: "file_write", targetPaths: ["/repo/.mangosteen/tasks/t1/plan.md"] })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "git status" })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: 'rg "foo|bar" src/' })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: 'rg "=>" src/' })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: 'rg "<Button" src/' })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "git diff 2>&1" })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "find . -name '*.ts' 2>/dev/null" })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "bun test tests/core/task_engine.test.ts" })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "bun run typecheck" })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "bun run typecheck:fix" })).toBe(false);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "bun test:mutate" })).toBe(false);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "git -C 'repo' status" })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: 'git -C "my repo" diff --stat' })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "git -c 'core.fsmonitor=evil' status" })).toBe(false);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "tsc --noEmit" })).toBe(true);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "sed -i 's/a/b/' src/app.ts" })).toBe(false);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "env rm -rf /tmp/x" })).toBe(false);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "git -c core.fsmonitor=evil status" })).toBe(false);
  expect(planPolicy({ protocol: "acp", kind: "command", command: "git diff --output=leak.patch" })).toBe(false);
});

test("Codex uses per-turn readOnly for Plan on a danger-full-access thread (enabling hot Plan <-> Auto switching)", () => {
  expect(resolveCodexNativePolicies("write")).toMatchObject({ sandbox: "danger-full-access", approvalPolicy: "never" });
  expect(resolveCodexNativePolicies("write", true)).toMatchObject({
    approvalPolicy: "never",
    sandboxPolicy: { type: "externalSandbox", networkAccess: "enabled" },
  });
  expect(resolveCodexNativePolicies("plan")).toMatchObject({
    sandbox: "danger-full-access",
    sandboxPolicy: { type: "readOnly", networkAccess: true },
  });
  expect(resolveCodexNativePolicies("active_review")).toMatchObject({ sandbox: "read-only", approvalPolicy: "never" });
});

test("ACP selects full-access equivalents for writes and native plan/safe modes for Plan & Review", () => {
  expect(resolveAcpNativeModeCandidates("write", false)).toEqual(["yolo", "bypassPermissions", "build", "acceptEdits", "accept-edits"]);
  expect(resolveAcpNativeModeCandidates("plan", false)).toEqual(["plan", "readOnly", "read-only", "ask", "default"]);
  expect(resolveAcpNativeModeCandidates("active_review", false)).toEqual(["plan", "readOnly", "read-only", "ask", "default"]);
});

test("AGY uses ACP exclusively without --dangerously-skip-permissions", () => {
  const agyDriver = createAcpDriver(AGY_ACP_PROFILE);
  const spawn = agyDriver.resolveSpawn({
    target: { harness: "agy", model: "gemini-4-neon" },
    action: "turn",
  });
  expect(spawn.args).toEqual(["acp"]);
  expect(spawn.args).not.toContain("--dangerously-skip-permissions");
  expect(spawn.args).not.toContain("--disable-slash-commands");
});
