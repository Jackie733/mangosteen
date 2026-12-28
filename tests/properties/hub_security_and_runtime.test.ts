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
import type { DriverAttachOptions, RunPermissionPolicy } from "../../src/hub/drivers/types.ts";
import { parseElicitationSchema } from "../../src/hub/elicitation_broker.ts";
import { buildLocalNoProxyEnv, buildSanitizedChildEnv } from "../../src/hub/env_sanitizer.ts";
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
  isTransientAcpHandshakeFailure,
} from "../../src/hub/executor/post_run_pipeline.ts";
import { SessionCoordinator } from "../../src/hub/executor/session_coordinator.ts";
import { readProcessIdentity, terminateOrphanedProcessGroup } from "../../src/hub/executor/types.ts";
import {
  computeEnvSignature,
  computeWorkerLeaseKey,
  resolveEnabledWarmHarnessesFromEnv,
  resolveIdleTtlMsFromEnv,
} from "../../src/hub/executor/worker_pool.ts";
import {
  isSessionExpiredRpcError,
  resolveRunTimeouts,
} from "../../src/hub/harness_cmd.ts";
import {
  classifyToolName,
  summarizeToolInput,
} from "../../src/hub/stream_adapters.ts";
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

describe("Hub Security, Executor & Driver Property Tests (Historical Bug Fixes)", () => {
  test("[5970bb510, 8aacbd062] buildSanitizedChildEnv strips Hub internal secrets and buildLocalNoProxyEnv deduplicates loopback hosts", () => {
    const arbPurpose = fc.constantFrom("agent", "check", "preview", "setup", "acp_test", "terminal") as fc.Arbitrary<
      "agent" | "check" | "preview" | "setup" | "acp_test" | "terminal"
    >;
    fc.assert(
      fc.property(
        arbPurpose,
        fc.constantFrom(...HARNESS_IDS),
        fc.array(fc.constantFrom("127.0.0.1", "localhost", "::1", ".corp.local", "10.0.0.0/8"), { maxLength: 6 }),
        (purpose, harness, noProxyHosts) => {
          const baseEnv: Record<string, string> = {
            PATH: "/usr/bin:/bin",
            HOME: "/tmp/home",
            MANGOSTEEN_AUTH_PASSWORD: "secret",
            MANGOSTEEN_NODE_TOKEN: "node-secret",
            MANGOSTEEN_FEISHU_APP_SECRET: "feishu-secret",
            CARGO_HOME: "/tmp/cargo",
            SSH_AUTH_SOCK: "/tmp/ssh.sock",
            NO_PROXY: noProxyHosts.join(","),
          };
          const out = buildSanitizedChildEnv({
            purpose,
            harness: purpose === "agent" ? harness : undefined,
            baseEnv,
          });
          expect(out.MANGOSTEEN_AUTH_PASSWORD).toBeUndefined();
          expect(out.MANGOSTEEN_NODE_TOKEN).toBeUndefined();
          expect(out.MANGOSTEEN_FEISHU_APP_SECRET).toBeUndefined();
          expect(out.CARGO_HOME).toBe("/tmp/cargo");
          expect(out.SSH_AUTH_SOCK).toBe("/tmp/ssh.sock");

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

  test("[2c9c94d8d] createRunApprovalPolicy enforces exact permission matrix", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<RunPermissionPolicy>("write", "active_review", "plan"),
        fc.constantFrom("acp" as const, "codex" as const),
        fc.constantFrom("command" as const, "file_write" as const, "other" as const),
        fc.boolean(),
        fc.constantFrom("", "-C /tmp", "--no-pager"),
        (policy, protocol, kind, isPush, gitFlag) => {
          const handler = createRunApprovalPolicy(policy, false);
          const command = isPush ? `git ${gitFlag} push origin main` : `git ${gitFlag} status`;
          const actual = handler({ protocol, kind, command });
          if (policy === "write") {
            expect(actual).toBe(true);
          } else if (kind === "file_write" || protocol === "codex") {
            expect(actual).toBe(false);
          } else if (kind === "command") {
            expect(actual).toBe(!isPush);
          } else {
            expect(actual).toBe(true);
          }
        },
      ),
      pbtParams({ numRuns: 100 }),
    );
  });

  test("[5af4ab6a8, 9cd17e8db, 7b20b7f93] resolveRunTimeouts and isSessionExpiredRpcError invariants", () => {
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

    // 2. isSessionExpiredRpcError matches known session expiry phrases
    expect(isSessionExpiredRpcError("session not found")).toBe(true);
    expect(isSessionExpiredRpcError("normal output")).toBe(false);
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

          const k1 = computeWorkerLeaseKey({
            harness: "agy",
            root: "/tmp/proj",
            taskId: "task-abcdef",
            codeRoot: "/tmp/wt",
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
          driverId: fc.constantFrom("acp", "codex_app_server", "mock"),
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

    // 2. terminateOrphanedProcessGroup fails closed without matching identity / on invalid PIDs / self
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
                reuseKey: "a".repeat(64),
                lastSyncedAt: 100,
                lastDispatchId: "d1",
                healthy,
              },
            },
          });
          const res = coord.resolveSession({
            reuseKey: "a".repeat(64),
            task,
            action,
            target: { harness: "codex", model: sameModel ? "gpt-5" : "gpt-5-mini" },
            harnesses: [],
            forceFreshHandoff,
          });
          const expectedResume =
            action !== "review" && action !== "summarize" && action !== "ask" && !forceFreshHandoff && healthy && sameModel;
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

    // 4. Protocol-only harnesses, AGY ACP selection, and native mode candidates
    fc.assert(
      fc.property(
        fc.constantFrom(...HARNESS_IDS),
        fc.constantFrom<ReasoningEffort>("minimal", "low", "medium", "high", "xhigh", "max", "ultra", "auto"),
        (harness, effort) => {
          expect(isProtocolOnlyHarness(harness)).toBe(harness === "agy" || harness === "acp");
          const sel = resolveAgyAcpSelection(`gemini-3-pro-${effort}`, "low");
          if (sel.reasoningEffort !== undefined) {
            expect(["low", "medium", "high", "xhigh", "max"]).toContain(sel.reasoningEffort);
          }
          const modes = resolveAcpNativeModeCandidates("active_review", false);
          expect(modes[0]).toBe("plan");
          expect(modes).not.toContain("yolo");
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

    // 7. parseElicitationSchema never folds optional `${key}_custom` into a REQUIRED select field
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
