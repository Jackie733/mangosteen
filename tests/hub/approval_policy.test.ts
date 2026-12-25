import { expect, test } from "bun:test";
import { createRunApprovalPolicy } from "../../src/hub/approval_policy.ts";
import { resolveCodexNativePolicies } from "../../src/hub/codex_app_server.ts";
import { createAcpDriver, resolveAcpNativeModeCandidates } from "../../src/hub/drivers/acp_driver.ts";
import { AGY_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";
import { buildHarnessCommand } from "../../src/hub/harness_cmd.ts";
import type { HarnessId } from "../../src/core/types.ts";

test("ordinary tool requests are permitted in local high-trust mode; untrusted mode declines git push prompts", () => {
  const allows = createRunApprovalPolicy("write", false);
  expect(allows({ protocol: "acp", kind: "command", command: 'cd "$PWD" && bun test > /tmp/mgs.log' })).toBe(true);
  expect(allows({ protocol: "acp", kind: "file_write" })).toBe(true);
  expect(allows({ protocol: "acp", kind: "command", command: "git push origin feature/ci" })).toBe(true);

  const prev = process.env.MANGOSTEEN_UNTRUSTED_SANDBOX;
  process.env.MANGOSTEEN_UNTRUSTED_SANDBOX = "1";
  try {
    expect(allows({ protocol: "acp", kind: "command", command: "git push --no-verify origin HEAD" })).toBe(false);
  } finally {
    if (prev === undefined) delete process.env.MANGOSTEEN_UNTRUSTED_SANDBOX;
    else process.env.MANGOSTEEN_UNTRUSTED_SANDBOX = prev;
  }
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
  expect(planPolicy({ protocol: "acp", kind: "command", command: "sed -i 's/a/b/' src/app.ts" })).toBe(false);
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

test("ACP selects full-access equivalents for writes and native plan mode for Plan & unsandboxed Review", () => {
  expect(resolveAcpNativeModeCandidates("write", false)).toEqual(["yolo", "build", "accept-edits"]);
  expect(resolveAcpNativeModeCandidates("plan", false)).toEqual(["plan", "dontAsk"]);
  expect(resolveAcpNativeModeCandidates("active_review", false)).not.toContain("yolo");
  expect(resolveAcpNativeModeCandidates("active_review", false)).not.toContain("accept-edits");
});

test("AGY uses ACP exclusively without --dangerously-skip-permissions and rejects headless buildHarnessCommand", () => {
  const agyDriver = createAcpDriver(AGY_ACP_PROFILE);
  const spawn = agyDriver.resolveSpawn({
    target: { harness: "agy", model: "gemini-4-neon" },
    action: "turn",
    structuredJsonEnabled: true,
    rpcFallbackHarnesses: new Set(),
    commandBuilderAvailable: false,
  });
  expect(spawn.args).toEqual(["acp"]);
  expect(spawn.args).not.toContain("--dangerously-skip-permissions");
  expect(spawn.args).not.toContain("--disable-slash-commands");
  expect(() =>
    buildHarnessCommand({ harness: "agy", model: "default" }, { root: "/repo", action: "turn", prompt: "task", harnesses: [] }),
  ).toThrow("ACP");
});

test.each<[HarnessId, string]>([
  ["codex", "--dangerously-bypass-approvals-and-sandbox"],
])("%s headless Auto uses full access while Plan and Review use native read-only", (harness, flag) => {
  const target = { harness, model: "default" };
  const ctx = { root: "/repo", prompt: "task", harnesses: [] };
  expect(buildHarnessCommand(target, { ...ctx, action: "turn" }).args).toContain(flag);
  expect(buildHarnessCommand(target, { ...ctx, action: "plan" }).args).not.toContain(flag);
  expect(buildHarnessCommand(target, { ...ctx, action: "plan" }).args).toContain("read-only");
  expect(buildHarnessCommand(target, { ...ctx, action: "review" }).args).not.toContain(flag);
});
