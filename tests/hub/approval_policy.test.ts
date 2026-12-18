import { expect, test } from "bun:test";
import { createRunApprovalPolicy } from "../../src/hub/approval_policy.ts";
import { resolveCodexNativePolicies } from "../../src/hub/codex_app_server.ts";
import { createAcpDriver, resolveAcpNativeModeCandidates } from "../../src/hub/drivers/acp_driver.ts";
import { AGY_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";
import { buildHarnessCommand } from "../../src/hub/harness_cmd.ts";
import type { HarnessId } from "../../src/core/types.ts";

test("ordinary tool requests are immediately permitted, but native Git push prompts are declined", () => {
  const allows = createRunApprovalPolicy("write", false);
  expect(allows({ protocol: "acp", kind: "command", command: 'cd "$PWD" && bun test > /tmp/mgs.log' })).toBe(true);
  expect(allows({ protocol: "acp", kind: "file_write" })).toBe(true);
  expect(allows({ protocol: "acp", kind: "command", command: "git push --no-verify origin HEAD" })).toBe(false);
});

test("Review rejects writes and Codex escalation, but allows commands inside the ACP sandbox", () => {
  const allows = createRunApprovalPolicy("active_review", true);
  expect(allows({ protocol: "acp", kind: "file_write" })).toBe(false);
  expect(allows({ protocol: "codex", kind: "command", command: "touch src/a.ts" })).toBe(false);
  expect(allows({ protocol: "acp", kind: "command", command: "git diff" })).toBe(true);
  const unsandboxed = createRunApprovalPolicy("active_review", false);
  expect(unsandboxed({ protocol: "acp", kind: "command", command: "git diff" })).toBe(false);
});

test("Codex delegates Plan isolation to Mangosteen without changing Auto or Review", () => {
  expect(resolveCodexNativePolicies("write")).toMatchObject({ sandbox: "danger-full-access", approvalPolicy: "never" });
  expect(resolveCodexNativePolicies("write", true)).toMatchObject({
    approvalPolicy: "never",
    sandboxPolicy: { type: "externalSandbox", networkAccess: "enabled" },
  });
  expect(resolveCodexNativePolicies("active_review")).toMatchObject({ sandbox: "read-only", approvalPolicy: "never" });
});

test("ACP selects full-access equivalents for writes without bypassing an unsandboxed Review", () => {
  expect(resolveAcpNativeModeCandidates("write", false)).toEqual(["yolo", "build", "accept-edits"]);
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
  ["qodercn", "--dangerously-skip-permissions"],
  ["opencode", "--auto"],
  ["omp", "--yolo"],
])("%s headless Auto and Hub-sandboxed Plan avoid native restrictions that would block plan.md", (harness, flag) => {
  const target = { harness, model: "default" };
  const ctx = { root: "/repo", prompt: "task", harnesses: [] };
  expect(buildHarnessCommand(target, { ...ctx, action: "turn" }).args).toContain(flag);
  expect(buildHarnessCommand(target, { ...ctx, action: "plan" }).args).toContain(flag);
  expect(buildHarnessCommand(target, { ...ctx, action: "review" }).args).not.toContain(flag);
});
