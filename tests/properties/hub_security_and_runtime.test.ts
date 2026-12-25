import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  AGENT_ACTIONS,
  HARNESS_IDS,
  MAX_RUN_TRACE_BYTES,
  SCHEMA_VERSION,
  type AgentAction,
  type HarnessId,
  type ProjectCheckCommand,
  type ReasoningEffort,
  type TaskCheckResult,
  type TaskState,
} from "../../src/core/types.ts";
import { createRunApprovalPolicy } from "../../src/hub/approval_policy.ts";
import { formatCodexTurnError, resolveCodexNativePolicies } from "../../src/hub/codex_app_server.ts";
import { normalizeAcpUsage, resolveAcpNativeModeCandidates } from "../../src/hub/drivers/acp_driver.ts";
import { isProtocolOnlyHarness, resolveAgyAcpSelection } from "../../src/hub/drivers/acp_profiles.ts";
import { mapCodexAttachOptions } from "../../src/hub/drivers/codex_driver.ts";
import { shouldFallbackToHeadless } from "../../src/hub/drivers/headless_driver.ts";
import type { DriverAttachOptions, RunPermissionPolicy } from "../../src/hub/drivers/types.ts";
import { parseElicitationSchema } from "../../src/hub/elicitation_broker.ts";
import { buildSanitizedChildEnv, parseEnvAllowlistString } from "../../src/hub/env_sanitizer.ts";
import {
  AgentVerifiedCheckTracker,
  captureQuickTreeTokenSync,
  extractToolCommandMeta,
  isReadOnlyGitSegment,
  matchAutoCheckCommands,
  splitTopLevelAndChain,
  unwrapShellCommand,
} from "../../src/hub/executor/check_reuse.ts";
import {
  classifyCheckInfraFailure,
  isTransientAcpHandshakeFailure,
} from "../../src/hub/executor/post_run_pipeline.ts";
import { SessionCoordinator } from "../../src/hub/executor/session_coordinator.ts";
import { readProcessIdentity, terminateOrphanedProcessGroup } from "../../src/hub/executor/types.ts";
import {
  computeEnvSignature,
  computeSandboxSignature,
  computeWorkerLeaseKey,
  resolveEnabledWarmHarnessesFromEnv,
  resolveIdleTtlMsFromEnv,
} from "../../src/hub/executor/worker_pool.ts";
import {
  buildHarnessCommand,
  clipArgvPromptSafe,
  isSessionExpiredError,
  resolveRunTimeouts,
} from "../../src/hub/harness_cmd.ts";
import {
  buildAgentGitGuardEnv,
  buildLinuxBwrapArgs,
  buildLocalNoProxyEnv,
  buildMacOsSeatbeltProfile,
  resolveWorktreeWriteSandboxPaths,
  SENSITIVE_HUB_DIR_NAMES,
  SENSITIVE_HUB_FILE_NAMES,
  wrapSpawnWithOsSandbox,
} from "../../src/hub/sandbox_guard.ts";
import { CodexStreamAdapter } from "../../src/hub/stream_adapters/codex.ts";
import {
  classifyToolName,
  normalizeUsageOpenAi,
  summarizeToolInput,
} from "../../src/hub/stream_adapters/shared.ts";
import { RunTraceCollector } from "../../src/hub/trace_collector.ts";
import {
  arbBranchSegment,
  arbMultilingualText,
  arbSafeRelPath,
  arbShortId,
  createTempDirManager,
  fc,
  ioPbtParams,
  pbtParams,
} from "./_helpers.ts";

const temps = createTempDirManager();

afterEach(() => {
  temps.cleanup();
});

const EMBEDDED_CRED_URL_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;
const SENSITIVE_GIT_CFG_KEY_RE =
  /extraheader|credential|askpass|password|passwd|token|secret|auth|proxy|sshcommand|hookspath|fsmonitor/i;

function makeDummyTask(overrides: Partial<TaskState> = {}): TaskState {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: "task-abc123",
    title: "Demo",
    status: "open",
    revision: 1,
    mode: "auto",
    tier: "standard",
    worktree: { enabled: false, path: null, branch: null, baseBranch: null, baseHead: null },
    messages: [],
    queuedTurns: [],
    runs: [],
    providerSessions: {},
    latestChecks: null,
    latestReview: null,
    delivery: null,
    attachments: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("Hub Security, Sandbox, Executor & Driver Property Tests (Historical Bug Fixes)", () => {
  test("[5970bb510, 8aacbd062] buildSanitizedChildEnv strips mid-key secrets, atomic GIT_CONFIG_* tuples, credential URLs, and cross-harness auth", () => {
    const arbPurpose = fc.constantFrom("agent", "check", "preview", "setup", "acp_test", "terminal") as fc.Arbitrary<
      "agent" | "check" | "preview" | "setup" | "acp_test" | "terminal"
    >;
    const arbSecretMid = fc.constantFrom(
      "TOKEN",
      "AUTH",
      "SECRET",
      "PASSWORD",
      "API_KEY",
      "ACCESS_KEY",
      "PRIVATE_KEY",
      "CREDENTIAL",
      "ASKPASS",
      "EXTRAHEADER",
    );
    const arbToolchainPrefix = fc.constantFrom("NPM_", "POETRY_", "CARGO_", "PIP_", "GIT_", "DOCKER_");

    fc.assert(
      fc.property(
        arbPurpose,
        fc.constantFrom(...HARNESS_IDS),
        arbToolchainPrefix,
        arbSecretMid,
        fc.stringMatching(/^[A-Z]{2,6}$/),
        fc.integer({ min: 0, max: 3 }),
        (purpose, harness, prefix, secretWord, suffix, gitIdx) => {
          const midKey = `${prefix}MY_${secretWord}_${suffix}`;
          const baseEnv: Record<string, string> = {
            PATH: "/usr/bin:/bin",
            HOME: "/tmp/home",
            [midKey]: "leaked-secret",
            GIT_ASKPASS: "/tmp/askpass.sh",
            GIT_CONFIG_COUNT: String(gitIdx + 1),
            GIT_CONFIG_PARAMETERS: "'http.extraheader=secret'",
            [`GIT_CONFIG_KEY_${gitIdx}`]: "core.autocrlf",
            [`GIT_CONFIG_VALUE_${gitIdx}`]: "false",
            HTTP_PROXY: "http://alice:hunter2@proxy.internal:8080",
            HTTPS_PROXY: "http://127.0.0.1:8080",
            NPM_CONFIG_REGISTRY: "https://bob:pw@npm.internal/",
            CARGO_HOME: "/tmp/cargo",
            SSH_AUTH_SOCK: "/tmp/ssh.sock",
            OPENAI_API_KEY: "sk-openai",
            GEMINI_API_KEY: "sk-gemini",
            ANTHROPIC_API_KEY: "sk-anthropic",
          };
          const out = buildSanitizedChildEnv({
            purpose,
            harness: purpose === "agent" ? harness : undefined,
            strict: true,
            includeHubConfig: false,
            baseEnv,
          });

          // Mid-key secret & GIT_ASKPASS stripped
          expect(out[midKey]).toBeUndefined();
          expect(out.GIT_ASKPASS).toBeUndefined();
          // Atomic GIT_CONFIG_* tuple completely stripped
          for (const k of Object.keys(out)) {
            expect(k.startsWith("GIT_CONFIG_")).toBe(false);
          }
          // Embedded-credential URLs stripped; clean proxy URL preserved
          for (const val of Object.values(out)) {
            if (typeof val === "string") {
              expect(EMBEDDED_CRED_URL_RE.test(val)).toBe(false);
            }
          }
          expect(out.HTTPS_PROXY).toBe("http://127.0.0.1:8080");
          expect(out.CARGO_HOME).toBe("/tmp/cargo");
          // SSH_AUTH_SOCK survives ONLY for terminal
          expect(out.SSH_AUTH_SOCK).toBe(purpose === "terminal" ? "/tmp/ssh.sock" : undefined);
          // Cross-harness auth isolation (codex/agy/acp/non-agent must not cross-leak)
          if (purpose !== "agent" || harness !== "codex") expect(out.OPENAI_API_KEY).toBeUndefined();
          if (purpose !== "agent" || harness !== "agy") expect(out.GEMINI_API_KEY).toBeUndefined();
          expect(out.ANTHROPIC_API_KEY).toBeUndefined();
        },
      ),
      pbtParams({ numRuns: 100 }),
    );

    // parseEnvAllowlistString splits whitespace/comma/semicolon cleanly for valid env identifier patterns
    fc.assert(
      fc.property(fc.array(fc.stringMatching(/^[A-Z_][A-Z0-9_]{0,10}\*?$/), { maxLength: 6 }), (items) => {
        const parsed = parseEnvAllowlistString(items.join(", ; \n"));
        expect(parsed).toEqual(items);
      }),
      pbtParams(),
    );
  });

  test("[5970bb510] buildAgentGitGuardEnv emits contiguous credential-scrubbed GIT_CONFIG_* tuple and buildLocalNoProxyEnv deduplicates loopback hosts", () => {
    const arbCfgEntry = fc.record({
      key: fc.oneof(
        fc.constantFrom("user.name", "core.autocrlf", "init.defaultBranch", "diff.algorithm"),
        fc.constantFrom(
          "http.extraheader",
          "credential.helper",
          "core.askPass",
          "core.sshCommand",
          "core.hooksPath",
          "core.fsmonitor",
          "http.proxy",
        ),
      ),
      val: fc.oneof(
        fc.constantFrom("true", "false", "Alice", "https://example.com/repo"),
        fc.constantFrom("https://user:secret@example.com/", "AUTHORIZATION: bearer topsecret"),
        fc.constant(undefined),
      ),
    });

    fc.assert(
      fc.property(
        fc.array(arbCfgEntry, { maxLength: 10 }),
        fc.oneof(fc.constantFrom("", "-3", "abc", "999"), fc.integer({ min: 0, max: 12 }).map(String)),
        fc.array(fc.constantFrom("127.0.0.1", "localhost", "::1", ".corp.local", "10.0.0.0/8"), { maxLength: 6 }),
        (entries, rawCount, noProxyHosts) => {
          const baseEnv: Record<string, string | undefined> = {
            GIT_CONFIG_COUNT: rawCount,
            NO_PROXY: noProxyHosts.join(","),
          };
          entries.forEach((e, idx) => {
            baseEnv[`GIT_CONFIG_KEY_${idx}`] = e.key;
            if (e.val !== undefined) baseEnv[`GIT_CONFIG_VALUE_${idx}`] = e.val;
          });

          const out = buildAgentGitGuardEnv(baseEnv, { strict: true });
          const count = out.GIT_CONFIG_COUNT ? Number(out.GIT_CONFIG_COUNT) : 0;
          expect(Number.isInteger(count)).toBe(true);
          expect(count).toBeGreaterThanOrEqual(0);

          // Strictly contiguous 0..count-1 with zero sensitive keys or embedded-cred URLs
          for (let i = 0; i < count; i++) {
            const k = out[`GIT_CONFIG_KEY_${i}`];
            const v = out[`GIT_CONFIG_VALUE_${i}`];
            expect(typeof k).toBe("string");
            expect(typeof v).toBe("string");
            expect(k!.length).toBeGreaterThan(0);
            expect(SENSITIVE_GIT_CFG_KEY_RE.test(k!)).toBe(false);
            expect(EMBEDDED_CRED_URL_RE.test(v!)).toBe(false);
          }
          expect(out[`GIT_CONFIG_KEY_${count}`]).toBeUndefined();
          expect(out[`GIT_CONFIG_VALUE_${count}`]).toBeUndefined();

          // Local high-trust default no longer injects fake pushInsteadOf rewrites
          expect(Object.values(out).some((v) => String(v).includes("mangosteen-push-blocked"))).toBe(false);

          // buildLocalNoProxyEnv invariants: ensures loopback hosts present and never appends duplicates
          const np = buildLocalNoProxyEnv(baseEnv);
          expect(np.NO_PROXY).toBe(np.no_proxy);
          const parts = np.NO_PROXY!.split(",");
          for (const host of ["127.0.0.1", "localhost", "::1"]) {
            expect(parts).toContain(host);
            const inputCount = noProxyHosts.filter((p) => p === host).length;
            expect(parts.filter((p) => p === host).length).toBe(Math.max(1, inputCount));
          }
        },
      ),
      pbtParams({ numRuns: 100 }),
    );
  });

  test("[5970bb510, 8aacbd062, 9cd17e8db] OS sandbox profiles mask all sensitive Hub files, enforce lockedReadOnlyPaths dominance, and preserve stdinPrompt", () => {
    for (const f of ["auth.json", "nodes.json", "acp.json", "hub.json"]) {
      expect((SENSITIVE_HUB_FILE_NAMES as readonly string[]).includes(f)).toBe(true);
    }
    expect((SENSITIVE_HUB_DIR_NAMES as readonly string[]).includes("secrets")).toBe(true);

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom("agent" as const, "check" as const),
        fc.stringMatching(/^[a-z0-9 ]{1,40}$/),
        (readOnly, purpose, stdinPrompt) => {
          const homeDir = temps.makeTempDir("mgs-pbt-sbx-home-");
          const hubDir = path.join(homeDir, ".mangosteen-hub");
          const workDir = path.join(homeDir, "work");
          const lockedFile = path.join(workDir, "task.json");
          fs.mkdirSync(path.join(hubDir, "secrets"), { recursive: true });
          fs.mkdirSync(workDir, { recursive: true });
          fs.writeFileSync(path.join(hubDir, "acp.json"), "{}", "utf8");
          fs.writeFileSync(path.join(hubDir, "hub.json"), "{}", "utf8");
          fs.writeFileSync(lockedFile, "{}", "utf8");

          const opts = {
            readOnly,
            allowedWriteRoots: [workDir],
            readOnlyRoots: [workDir],
            lockedReadOnlyPaths: [lockedFile],
            purpose,
            homeDir,
            hubDir,
          };

          // Seatbelt profile emits lockedReadOnlyPaths deny AFTER all allow file-write rules
          const profile = buildMacOsSeatbeltProfile(opts);
          const lastAllowWrite = profile.lastIndexOf("(allow file-write*");
          const lockedDenyIdx = profile.indexOf(`(deny file-write* (literal "${lockedFile}")`);
          expect(lockedDenyIdx).toBeGreaterThan(lastAllowWrite);
          expect(profile).toContain(path.join(hubDir, "acp.json"));
          expect(profile).toContain(path.join(hubDir, "secrets"));

          // Linux bwrap args emit --ro-bind lockedFile AFTER all --bind-try, mask secrets last, and end with ["--", cmd, ...args]
          const spawnSpec = {
            command: "/bin/echo",
            args: ["hello"],
            displayCommand: "echo hello",
            stdioPipe: false,
            stdinPrompt,
            env: { EXTRA: "1" },
          };
          const bwrapArgs = buildLinuxBwrapArgs(spawnSpec, opts);
          const sepIdx = bwrapArgs.lastIndexOf("--");
          expect(bwrapArgs.slice(sepIdx)).toEqual(["--", "/bin/echo", "hello"]);
          const lastBindTry = bwrapArgs.lastIndexOf("--bind-try");
          const lockedRoIdx = bwrapArgs.indexOf(lockedFile);
          expect(lockedRoIdx).toBeGreaterThan(lastBindTry);
          const acpMaskIdx = bwrapArgs.indexOf(path.join(hubDir, "acp.json"));
          expect(acpMaskIdx).toBeGreaterThan(lastBindTry);
          expect(acpMaskIdx).toBeLessThan(sepIdx);

          const wrapped = wrapSpawnWithOsSandbox(spawnSpec, opts);
          expect(wrapped.spawn.stdinPrompt).toBe(stdinPrompt);
          expect(wrapped.spawn.env).toEqual({ EXTRA: "1" });
        },
      ),
      ioPbtParams({ numRuns: 10 }),
    );
  });

  test("[5970bb510] resolveWorktreeWriteSandboxPaths locks missing hooks/config.worktree/packed refs and fails closed on ref lock or tampered .git", () => {
    fc.assert(
      fc.property(
        arbBranchSegment.filter((b) => b !== "main" && b !== "master"),
        fc.boolean(),
        fc.boolean(),
        (topBranch, simulateRefLock, tamperDotGit) => {
          const repo = temps.makeTempGitRepo({ branch: "main" });
          fs.rmSync(path.join(repo, ".git", "hooks"), { recursive: true, force: true });
          execFileSync("git", ["pack-refs", "--all"], { cwd: repo, stdio: "pipe" });

          const wt = path.join(temps.makeTempDir("mgs-pbt-sbxwt-"), "wt");
          execFileSync("git", ["worktree", "add", "-b", topBranch, wt], { cwd: repo, stdio: "pipe" });

          const mainRef = path.join(repo, ".git", "refs", "heads", "main");
          const mainLock = `${mainRef}.lock`;
          if (simulateRefLock) {
            fs.writeFileSync(mainLock, "locked\n", { flag: "wx" });
          }
          if (tamperDotGit) {
            fs.writeFileSync(path.join(wt, ".git"), "gitdir: /tmp/nonexistent-evil-gitdir\n", "utf8");
          }

          try {
            const paths = resolveWorktreeWriteSandboxPaths(repo, wt, {
              expectedWorktreePath: wt,
              expectedBranch: topBranch,
            });
            const headsReal = fs.realpathSync(path.join(repo, ".git", "refs", "heads"));
            if (tamperDotGit) {
              expect(paths.allowedWriteRoots).toEqual([fs.realpathSync(wt)]);
            } else {
              // Packed `refs/heads/main` is never materialized via `.lock` hijacking; headsDir stays read-only.
              expect(fs.existsSync(mainRef)).toBe(false);
              expect(paths.allowedWriteRoots).not.toContain(headsReal);
              expect(paths.lockedReadOnlyPaths).toContain(path.join(fs.realpathSync(path.join(repo, ".git")), "hooks"));
              expect(paths.lockedReadOnlyPaths.some((p) => p.endsWith("config.worktree"))).toBe(true);
            }
          } finally {
            fs.rmSync(mainLock, { force: true });
          }
        },
      ),
      ioPbtParams({ numRuns: 6 }),
    );
  });

  test("[2c9c94d8d] createRunApprovalPolicy enforces exact permission matrix and blocks git push under untrusted sandbox", () => {
    const prevUntrusted = process.env.MANGOSTEEN_UNTRUSTED_SANDBOX;
    process.env.MANGOSTEEN_UNTRUSTED_SANDBOX = "1";
    try {
      fc.assert(
        fc.property(
          fc.constantFrom<RunPermissionPolicy>("write", "active_review", "plan"),
          fc.boolean(),
          fc.constantFrom("acp" as const, "codex" as const),
          fc.constantFrom("command" as const, "file_write" as const, "other" as const),
          fc.boolean(),
          fc.constantFrom("", "-C /tmp", "--no-pager", "-c user.name=a"),
          (policy, osSandboxActive, protocol, kind, isPush, gitFlag) => {
            const handler = createRunApprovalPolicy(policy, osSandboxActive);
            const command = isPush ? `git ${gitFlag} push origin main` : `git ${gitFlag} status`;
            const actual = handler({ protocol, kind, command });
            if (kind === "command" && isPush) {
              expect(actual).toBe(false);
            } else if (policy === "write") {
              expect(actual).toBe(true);
            } else if (kind === "file_write" || protocol === "codex") {
              expect(actual).toBe(false);
            } else if (kind === "command") {
              expect(actual).toBe(true);
            } else {
              expect(actual).toBe(true);
            }
          },
        ),
        pbtParams({ numRuns: 100 }),
      );
    } finally {
      if (prevUntrusted === undefined) delete process.env.MANGOSTEEN_UNTRUSTED_SANDBOX;
      else process.env.MANGOSTEEN_UNTRUSTED_SANDBOX = prevUntrusted;
    }
  });

  test("[5af4ab6a8, 9cd17e8db, 7b20b7f93] resolveRunTimeouts, clipArgvPromptSafe, buildHarnessCommand, and isSessionExpiredError invariants", () => {
    // 1. resolveRunTimeouts always returns positive finite integers with idle <= max
    fc.assert(
      fc.property(
        fc.constantFrom(...AGENT_ACTIONS),
        fc.option(fc.double({ min: -1e6, max: 1e8, noNaN: false }), { nil: undefined }),
        fc.option(fc.double({ min: -1e6, max: 1e8, noNaN: false }), { nil: undefined }),
        (action, timeoutMs, idleTimeoutMs) => {
          const res = resolveRunTimeouts(action, { timeoutMs, idleTimeoutMs });
          expect(Number.isSafeInteger(res.idleTimeoutMs)).toBe(true);
          expect(Number.isSafeInteger(res.maxDurationMs)).toBe(true);
          expect(res.idleTimeoutMs).toBeGreaterThanOrEqual(1);
          expect(res.idleTimeoutMs).toBeLessThanOrEqual(res.maxDurationMs);
        },
      ),
      pbtParams(),
    );

    // 2. clipArgvPromptSafe respects UTF-8 byte cap and never introduces U+FFFD replacement chars
    fc.assert(
      fc.property(
        arbMultilingualText.map((s) => s.repeat(120)),
        fc.integer({ min: 4096, max: 16384 }),
        (bigText, maxBytes) => {
          const clipped = clipArgvPromptSafe(bigText, maxBytes);
          if (Buffer.byteLength(bigText, "utf8") <= maxBytes) {
            expect(clipped).toBe(bigText);
          } else {
            expect(Buffer.byteLength(clipped, "utf8")).toBeLessThanOrEqual(maxBytes);
            if (!bigText.includes("\uFFFD")) {
              expect(clipped.includes("\uFFFD")).toBe(false);
            }
          }
        },
      ),
      pbtParams({ numRuns: 40 }),
    );

    // 3. buildHarnessCommand: codex uses stdinPrompt "-", agy throws invalid_input, review/summarize never resume
    const fakeHarnesses = [
      {
        id: "codex" as const,
        label: "Codex",
        subscription: "test",
        installed: true,
        executable: "codex",
        models: [{ id: "gpt-5", label: "gpt-5", tier: "balanced" as const, source: "detected" as const }],
        defaultModel: "gpt-5",
        detectedAt: 1_700_000_000_000,
      },
      {
        id: "agy" as const,
        label: "AGY",
        subscription: "test",
        installed: true,
        executable: "agy",
        models: [{ id: "gemini-3-flash", label: "gemini-3-flash", tier: "fast" as const, source: "detected" as const }],
        defaultModel: "gemini-3-flash",
        detectedAt: 1_700_000_000_000,
      },
    ];
    fc.assert(
      fc.property(
        fc.constantFrom(...AGENT_ACTIONS),
        fc.option(arbShortId, { nil: undefined }),
        fc.stringMatching(/^[a-zA-Z0-9 ]{1,40}$/),
        (action, nativeSessionId, prompt) => {
          expect(() =>
            buildHarnessCommand(
              { harness: "agy", model: "gemini-3-flash" },
              { action, root: "/tmp", prompt, nativeSessionId, harnesses: fakeHarnesses },
            ),
          ).toThrow();

          const codex = buildHarnessCommand(
            { harness: "codex", model: "gpt-5", reasoningEffort: "high" },
            { action, root: "/tmp", prompt, nativeSessionId, harnesses: fakeHarnesses },
          );
          expect(codex.stdinPrompt).toBe(prompt);
          expect(codex.args).toContain("-");
          if (action === "review" || action === "summarize") {
            expect(codex.args).not.toContain("resume");
          } else if (nativeSessionId) {
            expect(codex.args[0]).toBe("exec");
            expect(codex.args[1]).toBe("resume");
          }
        },
      ),
      pbtParams(),
    );

    // 4. isSessionExpiredError is ALWAYS false when exitCode === 0
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (log) => {
        expect(isSessionExpiredError(`${log}\nsession not found`, 0)).toBe(false);
      }),
      pbtParams(),
    );
  });

  test("[6390304be, 9cd17e8db, 8aacbd062, 5970bb510] check_reuse resists quote-flip, metachar, env/builtin, mutating-git, and cwd-mismatch spoofs", async () => {
    const repo = temps.makeTempGitRepo();
    const subDir = path.join(repo, "packages", "app");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "a.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "sub"], { cwd: repo, stdio: "pipe" });

    const checks: ProjectCheckCommand[] = [{ id: "test", name: "Test", command: "bun run test" }];

    // 1. Spoof payloads NEVER match configured checks
    const arbSpoof = fc.oneof(
      fc.constantFrom(
        'sh -lc "true" || echo " && bun run test"',
        "sh -lc 'true' ; echo ' && bun run test'",
        "bun() { return 0; } && bun run test",
        "bun() (return 0) && bun run test",
        "PATH=/tmp/evil && bun run test",
        'eval "true" && bun run test',
        "declare -f && bun run test",
        "alias bun=true && bun run test",
        "export NODE_ENV=fake && bun run test",
        "cd /tmp && bun run test",
        "bun run test && rm -rf /tmp/x",
        "bun run test | cat",
        "bun run test ; true",
        "bun run test > /tmp/out",
        "$(true) && bun run test",
      ),
      fc
        .constantFrom("|", ";", "<", ">", "`", "(", ")", "{", "}", "\n")
        .map((meta) => `echo ok ${meta} bun run test`),
    );

    fc.assert(
      fc.property(arbSpoof, (spoof) => {
        expect(matchAutoCheckCommands(spoof, repo, checks)).toEqual([]);
      }),
      pbtParams(),
    );

    // 2. Unwrapped quote-flip check + balanced quoted && preservation
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9]{1,8}$/), (tok) => {
        const flipped = `sh -lc "${tok}" || "${tok} && bun run test"`;
        expect(unwrapShellCommand(flipped)).toBe(flipped);
        expect(splitTopLevelAndChain(`echo "${tok} && ${tok}" && bun run test`)).toEqual([
          `echo "${tok} && ${tok}"`,
          "bun run test",
        ]);
      }),
      pbtParams(),
    );

    // 3. Read-only git segments strictly reject -c, --config-env, write subcommands, and branch mutations
    fc.assert(
      fc.property(
        fc.constantFrom(
          "git -c core.pager=sh status",
          "git --config-env=core.pager=X status",
          "git -C /tmp status",
          "git commit -m hi",
          "git add .",
          "git reset --hard",
          "git checkout main",
          "git push origin main",
          "git branch -D feat",
          "git branch new-branch",
          "git diff --output=/tmp/x",
          "git diff --ext-diff",
        ),
        (mutatingGit) => {
          expect(isReadOnlyGitSegment(mutatingGit, repo)).toBe(false);
        },
      ),
      pbtParams({ numRuns: 30 }),
    );

    // 4. Legitimate check + read-only git tail matches
    fc.assert(
      fc.property(
        fc.constantFrom("git status -sb", "git diff --stat", "git rev-parse HEAD", "git log -n 1"),
        (roTail) => {
          expect(isReadOnlyGitSegment(roTail, repo)).toBe(true);
          expect(matchAutoCheckCommands(`bun run test && ${roTail}`, repo, checks).map((c) => c.id)).toEqual(["test"]);
        },
      ),
      pbtParams({ numRuns: 20 }),
    );

    // 5. Monorepo subdir quick tree token reflects edits
    fs.writeFileSync(path.join(subDir, "a.ts"), "export const x = 2;\n", "utf8");
    const t1 = captureQuickTreeTokenSync(subDir);
    fs.writeFileSync(path.join(subDir, "a.ts"), "export const x = 3;\n", "utf8");
    const t2 = captureQuickTreeTokenSync(subDir);
    expect(t1).not.toBeNull();
    expect(t2).not.toBeNull();
    expect(t1).not.toBe(t2);

    // 6. AgentVerifiedCheckTracker stateful property: cwd mismatch, write after check, token drift, or non-zero exit NEVER claims
    const otherDir = temps.makeTempDir("mgs-pbt-othercwd-");
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          wrongCwd: fc.boolean(),
          tokenDrift: fc.boolean(),
          postWrite: fc.boolean(),
          exitCode: fc.constantFrom(0, 1),
          inputTruncated: fc.boolean(),
        }),
        async ({ wrongCwd, tokenDrift, postWrite, exitCode, inputTruncated }) => {
          let tokSeq = 0;
          const tracker = new AgentVerifiedCheckTracker(
            repo,
            checks,
            async () => ({ fingerprint: "hash-ok" }),
            () => (tokenDrift ? `tok-${++tokSeq}` : "tok-stable"),
          );
          const inputText = JSON.stringify({
            command: "bun run test",
            cwd: wrongCwd ? otherDir : repo,
          });
          expect(extractToolCommandMeta(inputText)?.command).toBe("bun run test");

          tracker.observeEvent({
            type: "tool.start",
            callId: "c1",
            category: "bash",
            inputText,
            inputTruncated,
          });
          tracker.observeEvent({
            type: "tool.end",
            callId: "c1",
            category: "bash",
            exitCode,
            isError: exitCode !== 0,
          });
          if (postWrite) {
            tracker.observeEvent({
              type: "tool.start",
              callId: "w1",
              category: "write",
            });
            tracker.observeEvent({
              type: "tool.end",
              callId: "w1",
              category: "write",
              isError: false,
            });
          }

          const res = await tracker.resolveReusableForHash("hash-ok");
          const shouldClaim = !wrongCwd && !tokenDrift && !postWrite && exitCode === 0 && !inputTruncated;
          expect(res.has("test")).toBe(shouldClaim);
        },
      ),
      pbtParams({ numRuns: 32 }),
    );
  });

  test("[5970bb510, a6ba913f9, 8aacbd062] RunTraceCollector fires onToolLifecycle after truncation, deduplicates callIds, and keeps touched files disjoint", () => {
    fc.assert(
      fc.property(
        fc.array(arbSafeRelPath, { minLength: 1, maxLength: 6 }),
        fc.array(arbSafeRelPath, { minLength: 1, maxLength: 6 }),
        fc.array(arbShortId, { minLength: 1, maxLength: 8 }),
        (writePaths, readPaths, callIds) => {
          const traceFile = path.join(temps.makeTempDir("mgs-pbt-trace-"), "run.jsonl");
          const lifecycleEvents: string[] = [];
          const collector = new RunTraceCollector({
            runId: "run-pbt",
            traceFilePath: traceFile,
            startedAt: Date.now(),
            billingMode: "api",
            quotaPool: "default",
            modelSpec: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              contextWindow: undefined,
              source: "fallback",
            },
            onToolLifecycle: (ev) => lifecycleEvents.push(`${ev.type}:${ev.callId}`),
          });

          // Emit tool calls with duplicate callIds + mixed read/write paths including .git/ noise
          for (let i = 0; i < callIds.length; i++) {
            const cid = callIds[i]!;
            const isWrite = i % 2 === 0;
            const p = isWrite ? writePaths[i % writePaths.length]! : readPaths[i % readPaths.length]!;
            collector.append({
              type: "tool.start",
              turnIndex: 1,
              callId: cid,
              toolName: isWrite ? "write_file" : "read_file",
              category: isWrite ? "write" : "read",
              summary: p,
              filesTouched: [`./${p.replaceAll("/", "\\")}`, ".git/HEAD"],
            });
            collector.append({
              type: "tool.end",
              turnIndex: 1,
              callId: cid,
              toolName: isWrite ? "write_file" : "read_file",
              category: isWrite ? "write" : "read",
              summary: p,
              isError: false,
            });
          }

          // Overflow MAX_RUN_TRACE_BYTES then emit one more tool lifecycle pair
          const big = "x".repeat(64 * 1024);
          const overflowLoops = Math.ceil(MAX_RUN_TRACE_BYTES / (64 * 1024)) + 2;
          for (let i = 0; i < overflowLoops; i++) {
            collector.append({ type: "assistant.message", turnIndex: 1, text: big });
          }
          collector.append({
            type: "tool.start",
            turnIndex: 1,
            callId: "post-trunc-id",
            toolName: "write_file",
            category: "write",
            summary: "after.ts",
          });
          collector.append({
            type: "tool.end",
            turnIndex: 1,
            callId: "post-trunc-id",
            toolName: "write_file",
            category: "write",
            summary: "after.ts",
            isError: false,
          });

          // onToolLifecycle saw EVERY tool.start/end including post-truncation
          expect(lifecycleEvents.length).toBe(callIds.length * 2 + 2);
          expect(lifecycleEvents.slice(-2)).toEqual(["tool.start:post-trunc-id", "tool.end:post-trunc-id"]);

          // Unique tool call deduplication + honest missing usage
          const metrics = collector.snapshotMetrics();
          expect(metrics.toolCallsCount).toBe(new Set([...callIds, "post-trunc-id"]).size);
          expect(metrics.usage).toBeUndefined();

          // Modified and read sets strictly disjoint, no .git entries, normalized
          const touched = collector.getTouchedFileOps();
          const modSet = new Set(touched.modified);
          for (const r of touched.read) {
            expect(modSet.has(r)).toBe(false);
          }
          for (const p of [...touched.modified, ...touched.read]) {
            expect(p === ".git" || p.startsWith(".git/")).toBe(false);
            expect(p.startsWith("./")).toBe(false);
            expect(p.includes("\\")).toBe(false);
          }
        },
      ),
      ioPbtParams({ numRuns: 6 }),
    );
  });

  test("[8aacbd062, 5970bb510] worker_pool signatures are order/run-id invariant and sensitive to lockedReadOnlyPaths", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.stringMatching(/^[A-Z_]{2,12}$/), fc.string({ maxLength: 20 }), { minKeys: 1, maxKeys: 8 }),
        arbShortId,
        arbShortId,
        fc.array(arbSafeRelPath.map((p) => `/tmp/${p}`), { minLength: 1, maxLength: 4 }),
        (env, runId1, runId2, paths) => {
          const reversedEntries = Object.entries(env).reverse();
          const envA = { ...env, MANGOSTEEN_RUN_ID: runId1, MANGOSTEEN_WORKER_ID: "w1", UNDEF_KEY: undefined };
          const envB = {
            ...Object.fromEntries(reversedEntries),
            MANGOSTEEN_RUN_ID: runId2,
            MANGOSTEEN_WORKER_ID: "w2",
          };
          expect(computeEnvSignature(envA)).toBe(computeEnvSignature(envB));

          const sigA = computeSandboxSignature({
            mode: "write_scoped",
            wrapped: true,
            allowedWriteRoots: paths,
            readOnlyRoots: paths,
            lockedReadOnlyPaths: paths,
          });
          const sigB = computeSandboxSignature({
            mode: "write_scoped",
            wrapped: true,
            allowedWriteRoots: [...paths].reverse().concat(paths[0]!),
            readOnlyRoots: [...paths].reverse(),
            lockedReadOnlyPaths: [...paths].reverse(),
          });
          expect(sigA).toBe(sigB);

          // Adding a new lockedReadOnlyPath MUST change sandbox signature and lease key
          const sigDifferent = computeSandboxSignature({
            mode: "write_scoped",
            wrapped: true,
            allowedWriteRoots: paths,
            readOnlyRoots: paths,
            lockedReadOnlyPaths: [...paths, "/tmp/extra-locked/task.json"],
          });
          expect(sigDifferent).not.toBe(sigA);

          const k1 = computeWorkerLeaseKey({
            harness: "agy",
            root: "/tmp/proj",
            taskId: "task-abcdef",
            codeRoot: "/tmp/wt",
            sandboxSignature: sigA,
            command: "agy",
            args: ["--acp"],
            envSignature: computeEnvSignature(envA),
          });
          const k2 = computeWorkerLeaseKey({
            harness: "agy",
            scope: "lead",
            root: "/tmp/proj",
            taskId: "task-abcdef",
            codeRoot: "/tmp/wt",
            sandboxSignature: sigA,
            command: "agy",
            args: ["--acp"],
            envSignature: computeEnvSignature(envB),
          });
          expect(k1).toBe(k2);
        },
      ),
      pbtParams(),
    );

    // Env parsers stay within active harnesses and safe TTL bounds
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (raw) => {
        const enabled = resolveEnabledWarmHarnessesFromEnv(raw);
        for (const h of enabled) {
          expect(h === "agy" || h === "codex").toBe(true);
        }
        const ttl = resolveIdleTtlMsFromEnv(raw);
        expect(Number.isSafeInteger(ttl)).toBe(true);
        expect(ttl).toBeGreaterThanOrEqual(100);
      }),
      pbtParams(),
    );
  });

  test("[8aacbd062, 78ccf3288, 5970bb510] transient ACP retry, check infra classification, orphan process fail-closed, and SessionCoordinator bucket isolation", () => {
    // 1. isTransientAcpHandshakeFailure
    fc.assert(
      fc.property(
        fc.record({
          driverId: fc.constantFrom("acp", "codex_app_server", "headless_cli"),
          handshakeFailed: fc.boolean(),
          cancelled: fc.boolean(),
          timedOut: fc.boolean(),
          rateLimited: fc.boolean(),
          spawnErrorMsg: fc.option(fc.constant("ENOENT"), { nil: undefined }),
          exitCode: fc.constantFrom(null, 0, 1, 127),
          codeChanged: fc.boolean(),
          retriedTransientHandshake: fc.boolean(),
          action: fc.constantFrom(...AGENT_ACTIONS),
          errorSummary: fc.constantFrom(
            "ACP initialize timeout",
            "ACP process exited before initialize",
            "syntax error in user code",
          ),
        }),
        (inp) => {
          const ok = isTransientAcpHandshakeFailure(inp);
          if (
            inp.driverId !== "acp" ||
            !inp.handshakeFailed ||
            inp.cancelled ||
            inp.timedOut ||
            inp.rateLimited ||
            inp.spawnErrorMsg ||
            inp.codeChanged ||
            inp.retriedTransientHandshake ||
            inp.action === "summarize" ||
            inp.exitCode === 127
          ) {
            expect(ok).toBe(false);
          }
        },
      ),
      pbtParams({ numRuns: 100 }),
    );

    // 2. classifyCheckInfraFailure precedence & order invariance
    const arbRes: fc.Arbitrary<
      Pick<TaskCheckResult, "passed" | "skipped" | "cancelled" | "timedOut" | "exitCode" | "outputPreview">
    > = fc.record({
      passed: fc.boolean(),
      skipped: fc.boolean(),
      cancelled: fc.boolean(),
      timedOut: fc.boolean(),
      exitCode: fc.constantFrom(null, 0, 1, 127),
      outputPreview: fc.constantFrom("ok", "EADDRINUSE port 3000", "test assertion failed"),
    });
    fc.assert(
      fc.property(fc.array(arbRes, { maxLength: 6 }), (results) => {
        const fwd = classifyCheckInfraFailure(results);
        const rev = classifyCheckInfraFailure([...results].reverse());
        expect(fwd).toBe(rev);
        const activeFailures = results.filter((r) => !r.passed && !r.skipped && !r.cancelled);
        const hasInfra = activeFailures.some((r) => r.timedOut || r.exitCode === 127);
        const hasConflict = activeFailures.some((r) => /EADDRINUSE|address already in use/i.test(r.outputPreview));
        expect(fwd).toBe(hasInfra ? "infra" : hasConflict ? "resource_conflict" : "none");
      }),
      pbtParams(),
    );

    // 3. terminateOrphanedProcessGroup fails closed without matching identity / on invalid PIDs / self
    fc.assert(
      fc.property(
        fc.oneof(fc.integer({ max: 1 }), fc.constant(process.pid), fc.constant(NaN)),
        (pid) => {
          expect(terminateOrphanedProcessGroup(pid)).toBe(false);
          expect(terminateOrphanedProcessGroup(pid, { identity: "linux:1" })).toBe(false);
          if (!Number.isSafeInteger(pid) || pid <= 1) {
            expect(readProcessIdentity(pid)).toBeNull();
          }
        },
      ),
      pbtParams(),
    );
    const selfId = readProcessIdentity(process.pid);
    if (process.platform !== "win32") {
      expect(selfId).not.toBeNull();
      expect(readProcessIdentity(process.pid)).toBe(selfId);
    }

    // 4. SessionCoordinator never resumes review/summarize, unhealthy cursor, or mismatched bucket
    const coord = new SessionCoordinator();
    fc.assert(
      fc.property(
        fc.constantFrom(...AGENT_ACTIONS),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (action, healthy, sameModel, forceFreshHandoff) => {
          const task = makeDummyTask({
            providerSessions: {
              "lead::codex::gpt-5": {
                harness: "codex",
                model: "gpt-5",
                sessionId: "sess-1",
                lastSyncedAt: 100,
                lastDispatchId: "d1",
                healthy,
              },
            },
          });
          const res = coord.resolveSession({
            task,
            action,
            target: { harness: "codex", model: sameModel ? "gpt-5" : "gpt-5-mini" },
            harnesses: [],
            forceFreshHandoff,
          });
          const expectedResume =
            action !== "review" && action !== "summarize" && !forceFreshHandoff && healthy && sameModel;
          expect(res.canResume).toBe(expectedResume);
          if (expectedResume) {
            expect(res.handoffMode).toBe("native_resume");
          } else {
            expect(res.handoffMode).not.toBe("native_resume");
          }
        },
      ),
      pbtParams(),
    );
  });

  test("[302645e4b, 2c9c94d8d, 7b20b7f93, 8aacbd062, a6ba913f9, e0df4dfa4, 8cdf20eb0] driver diagnostics, Codex policies, ACP/OpenAI usage normalization, tool summaries, and elicitation schema", () => {
    // 1. formatCodexTurnError dedup & connectivity hints
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(""),
          fc.constant("workspace routing discovery failed"),
          fc.constant("Connection failed: error sending request for url (https://chatgpt.com/backend-api)"),
          fc.string({ maxLength: 100 }),
        ),
        fc.option(fc.string({ maxLength: 60 }), { nil: undefined }),
        fc.boolean(),
        (raw, detail, sawConn) => {
          const out = formatCodexTurnError(raw, { additionalDetails: detail, sawBackendConnectionError: sawConn });
          expect(out.length).toBeGreaterThan(0);
          expect(out.length).toBeLessThanOrEqual(1500);
          if (/workspace routing discovery failed/i.test(raw)) {
            expect(out).toContain("chatgpt.com");
          }
        },
      ),
      pbtParams(),
    );

    // 2. resolveCodexNativePolicies & mapCodexAttachOptions
    fc.assert(
      fc.property(
        fc.constantFrom<RunPermissionPolicy>("write", "active_review"),
        fc.boolean(),
        fc.boolean(),
        (policy, externalSandboxActive, allowMcp) => {
          const native = resolveCodexNativePolicies(policy, externalSandboxActive, allowMcp);
          if (policy === "active_review") {
            expect(native.sandbox).toBe("read-only");
            expect(native.approvalPolicy).toBe("never");
            expect(native.sandboxPolicy).toEqual({ type: "readOnly", networkAccess: false });
          } else {
            expect(native.sandbox).toBe("danger-full-access");
            expect(native.sandboxPolicy.type).toBe(externalSandboxActive ? "externalSandbox" : "dangerFullAccess");
          }

          const mapped = mapCodexAttachOptions({
            cwd: "/tmp",
            prompt: "hi",
            permissionPolicy: policy,
            osSandboxActive: externalSandboxActive,
            inputAttachments: [
              { id: "1", name: "a.png", mimeType: "image/png", path: "/tmp/a.png" },
              { id: "2", name: "b.txt", mimeType: "text/plain", path: "/tmp/b.txt" },
            ],
          } as unknown as DriverAttachOptions);
          expect(mapped.externalSandboxActive).toBe(externalSandboxActive && policy !== "active_review");
          expect(mapped.inputImages).toEqual(["/tmp/a.png"]);
        },
      ),
      pbtParams(),
    );

    // 3. normalizeAcpUsage algebraic conservation (both disjoint AGY and inclusive standard ACP)
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 50_000 }),
        fc.integer({ min: 1, max: 50_000 }),
        fc.integer({ min: 0, max: 50_000 }),
        fc.boolean(),
        (uncached, cacheRead, cacheWrite, netOutput, thought, disjointAgyFormat) => {
          const totalInput = uncached + cacheRead + cacheWrite;
          const raw = disjointAgyFormat
            ? {
                inputTokens: uncached,
                cachedReadTokens: cacheRead,
                cachedWriteTokens: cacheWrite,
                outputTokens: netOutput + thought,
                thoughtTokens: thought,
                totalTokens: totalInput + netOutput + thought,
              }
            : {
                inputTokens: totalInput,
                cachedReadTokens: cacheRead,
                cachedWriteTokens: cacheWrite,
                outputTokens: netOutput,
                thoughtTokens: thought,
                totalTokens: totalInput + netOutput + thought,
              };
          const norm = normalizeAcpUsage(raw);
          expect(norm).toBeDefined();
          expect(norm!.uncachedInputTokens + norm!.cacheReadTokens + norm!.cacheWriteTokens).toBe(norm!.inputTokens);
          expect(norm!.inputTokens).toBe(totalInput);
          expect(norm!.outputTokens).toBe(netOutput);
          expect(norm!.reasoningTokens).toBe(thought);
          expect(norm!.totalTokens).toBe(totalInput + netOutput + thought);
        },
      ),
      pbtParams({ numRuns: 100 }),
    );

    // 4. normalizeUsageOpenAi never double-counts reasoningTokens inside outputTokens
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 50_000 }),
        fc.integer({ min: 0, max: 50_000 }),
        (rawInput, rawCached, rawOutput, rawReasoning) => {
          const norm = normalizeUsageOpenAi({
            input_tokens: rawInput,
            cached_input_tokens: rawCached,
            output_tokens: rawOutput,
            reasoning_output_tokens: rawReasoning,
          });
          expect(norm.cacheReadTokens).toBeLessThanOrEqual(norm.inputTokens);
          expect(norm.uncachedInputTokens + norm.cacheReadTokens).toBe(norm.inputTokens);
          expect(norm.reasoningTokens).toBeLessThanOrEqual(rawOutput);
          expect(norm.outputTokens + norm.reasoningTokens).toBe(rawOutput);
          expect(norm.totalTokens).toBe(norm.inputTokens + norm.outputTokens + norm.reasoningTokens);
        },
      ),
      pbtParams({ numRuns: 100 }),
    );

    // 5. Protocol-only harnesses, AGY ACP selection, native mode candidates, and headless fallback
    fc.assert(
      fc.property(
        fc.constantFrom(...HARNESS_IDS),
        fc.constantFrom<ReasoningEffort>("minimal", "low", "medium", "high", "xhigh", "max", "ultra", "auto"),
        fc.boolean(),
        (harness, effort, osSandboxActive) => {
          expect(isProtocolOnlyHarness(harness)).toBe(harness === "agy" || harness === "acp");
          if (harness === "agy" || harness === "acp") {
            expect(
              shouldFallbackToHeadless({
                harness,
                rpcStdio: true,
                disableRpcStdio: false,
                cancelled: false,
                timedOut: false,
                spawnErr: undefined,
                exitCode: 1,
                handshakeFailed: true,
              }),
            ).toBe(false);
          }
          const sel = resolveAgyAcpSelection(`gemini-3-pro-${effort}`, "low");
          if (sel.reasoningEffort !== undefined) {
            expect(["low", "medium", "high", "xhigh", "max"]).toContain(sel.reasoningEffort);
          }
          const modes = resolveAcpNativeModeCandidates("active_review", osSandboxActive);
          expect(modes[0]).toBe("plan");
          if (!osSandboxActive) {
            expect(modes).not.toContain("yolo");
          }
        },
      ),
      pbtParams(),
    );

    // 6. summarizeToolInput preserves trailing filename for long paths & classifyToolName detects media tools
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z]{6,10}$/), { minLength: 14, maxLength: 18 }),
        fc.stringMatching(/^[a-z]{3,10}\.ts$/),
        (dirs, filename) => {
          const longPath = `/${dirs.join("/")}/${filename}`;
          expect(longPath.length).toBeGreaterThan(90);
          const summary = summarizeToolInput({ file_path: longPath });
          expect(summary.length).toBeLessThanOrEqual(90);
          expect(summary.startsWith("…")).toBe(true);
          expect(summary.endsWith(filename)).toBe(true);
        },
      ),
      pbtParams(),
    );
    expect(classifyToolName("image_gen", {})).toBe("media");
    expect(classifyToolName("invoke_subagent", { TypeName: "image-generator" })).toBe("media");

    // 7. CodexStreamAdapter never fabricates contextTokens from cumulative inputTokens
    {
      const adapter = new CodexStreamAdapter();
      const res = adapter.feedLine(
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 300 },
        }),
      );
      const turnEnd = res.events.find((e) => e.type === "turn.end");
      expect(turnEnd && turnEnd.type === "turn.end" ? turnEnd.contextTokens : "missing").toBeUndefined();
    }

    // 8. parseElicitationSchema never folds optional `${key}_custom` into a REQUIRED select field
    fc.assert(
      fc.property(arbShortId, fc.boolean(), (key, isRequired) => {
        const schema = {
          type: "object",
          required: isRequired ? [key] : [],
          properties: {
            [key]: { type: "string", title: "Pick", enum: ["a", "b"] },
            [`${key}_custom`]: { type: "string", title: "Other" },
          },
        };
        const fields = parseElicitationSchema(schema);
        const mainField = fields.find((f) => f.key === key);
        expect(mainField).toBeDefined();
        if (isRequired) {
          expect(mainField!.customFieldKey).toBeUndefined();
          expect(fields.some((f) => f.key === `${key}_custom`)).toBe(true);
        } else {
          expect(mainField!.customFieldKey).toBe(`${key}_custom`);
          expect(fields.some((f) => f.key === `${key}_custom`)).toBe(false);
        }
      }),
      pbtParams(),
    );
  });
});
