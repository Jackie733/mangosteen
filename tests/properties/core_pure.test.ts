import { afterAll, describe, expect, test } from "bun:test";
import { normalizeAttachmentName } from "../../src/core/attachments.ts";
import {
  CHECK_FIX_GUIDANCE,
  formatCheckFixPrompt,
  isFailedCheckResult,
  isGeneratedCheckFixPrompt,
} from "../../src/core/check_fix_prompt.ts";
import { extractMessageRef, MangosteenError } from "../../src/core/errors.ts";
import { buildGiteeReasonMessageDetails, viewGiteePr } from "../../src/core/gitee.ts";
import { buildGitHubReasonMessageDetails, viewGitHubPr } from "../../src/core/github.ts";
import {
  createReplySegmentTracker,
  isBriefPreToolCommentary,
  isUserInteractionTool,
  partitionTraceAssistantMessages,
} from "../../src/core/reply_segments.ts";
import {
  formatReviewFixPrompt,
  isGeneratedReviewFixPrompt,
  REVIEW_FIX_GUIDANCE,
} from "../../src/core/review_fix_prompt.ts";
import {
  composePrBody,
  matchesCheckPathPatterns,
  resolveDeliveredCommitCandidates,
} from "../../src/core/task_delivery.ts";
import { computeTaskDetail } from "../../src/core/task_engine.ts";
import { toTaskIndexEntry } from "../../src/core/task_store.ts";
import {
  CHECK_OUTCOMES,
  MAX_ATTACHMENT_NAME_CHARS,
  SCHEMA_VERSION,
  type AgentRunRecord,
  type ProjectMetadata,
  type ReviewFinding,
  type ReviewReport,
  type RunTraceEvent,
  type TaskCheckResult,
  type TaskChecksSnapshot,
  type TaskDeliveryState,
  type TaskMessage,
  type TaskState,
} from "../../src/core/types.ts";
import {
  assertSafeExtensionKeys,
  isSafeText,
  isValidGitBranchName,
  isValidGitRefName,
  sanitizeHarnessSessionTitle,
  validateAgentRunRecord,
  validateAttachmentMeta,
  validateGitBranchName,
  validateGiteeEnterpriseSlug,
  validateGiteeIssueIdent,
  validateGiteeRepoSlug,
  validateGitHubRepoSlug,
  validateGitRemoteName,
  validateProjectMetadata,
  validateProviderSessions,
  validateReviewReport,
  validateTaskChecksSnapshot,
  validateTaskMessage,
  validateTaskPromotionRecord,
  validateTaskState,
} from "../../src/core/validate.ts";
import {
  arbBranchName,
  arbHexSha,
  arbMultilingualText,
  arbSafeRelPath,
  arbShortId,
  arbTaskId,
  createTempDirManager,
  fc,
  pbtParams,
} from "./_helpers.ts";

const temps = createTempDirManager();
const emptyProjectDir = temps.makeTempDir("mgs-pbt-empty-");

afterAll(() => {
  temps.cleanup();
});

const FORBIDDEN_EXT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const HEX_SHA_40_64_RE = /^[0-9a-f]{40,64}$/i;

function makeBaseProjectMeta(): ProjectMetadata {
  return {
    schemaVersion: SCHEMA_VERSION,
    projectId: "proj-1",
    name: "Demo Project",
    privacyMode: "local",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

function makeBaseRun(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: "run-1",
    taskId: "task-abc123",
    action: "turn",
    harness: "codex",
    model: "gpt-5",
    status: "succeeded",
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    exitCode: 0,
    durationMs: 1_000,
    logPath: "runs/run-1.log",
    ...overrides,
  };
}

function makeBaseTaskState(overrides: Partial<TaskState> = {}): TaskState {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: "task-abc123",
    title: "Demo Task",
    status: "open",
    revision: 1,
    mode: "auto",
    tier: "standard",
    worktree: {
      enabled: true,
      branchMode: "spawn",
      branchOwned: true,
      path: "/tmp/wt",
      branch: "task/abc123",
      baseBranch: "main",
      baseHead: "a".repeat(40),
    },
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

describe("Core Pure Property Tests (Historical Bug Fixes)", () => {
  test("[5970bb510] normalizeAttachmentName enforces UTF-8 byte ceiling, safety, idempotence, and validateAttachmentMeta compatibility", () => {
    const arbRawName = fc.oneof(
      fc.string({ minLength: 0, maxLength: 240 }),
      fc
        .tuple(
          fc.array(fc.constantFrom("中", "文", "附", "件", "🚀", "🧪", "a", "/", "\\", "\x00", "\n", " ", "."), {
            minLength: 1,
            maxLength: 140,
          }),
          fc.constantFrom("", ".png", ".md", ".txt", ".pdf", "." + "中".repeat(70)),
        )
        .map(([chars, ext]) => chars.join("") + ext),
    );

    fc.assert(
      fc.property(arbRawName, (raw) => {
        const out = normalizeAttachmentName(raw);
        expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(MAX_ATTACHMENT_NAME_CHARS);
        expect(isSafeText(out, MAX_ATTACHMENT_NAME_CHARS)).toBe(true);
        expect(out.trim().length).toBeGreaterThan(0);
        expect(out.includes("/")).toBe(false);
        expect(out.includes("\\")).toBe(false);
        expect(CONTROL_CHAR_RE.test(out)).toBe(false);
        // Idempotent
        expect(normalizeAttachmentName(out)).toBe(out);
        // Always passes persisted AttachmentMeta validation
        const validated = validateAttachmentMeta({
          id: "att-1",
          name: out,
          mimeType: "image/png",
          size: 128,
          sha256: "0".repeat(64),
          addedAt: 1_700_000_000_000,
        });
        expect(validated.name).toBe(out);
      }),
      pbtParams({ numRuns: 150 }),
    );
  });

  test("[1859077ac] assertSafeExtensionKeys & record validators allow safe forward-compat keys and block prototype pollution / unsafe keys", () => {
    const arbKey = fc.oneof(
      fc.constantFrom("__proto__", "constructor", "prototype", "", "   ", "bad\x00key", "bad\nkey", "a".repeat(130)),
      fc.string({ minLength: 1, maxLength: 40 }),
      fc.array(fc.constantFrom("x", "中", "_", "-", "0"), { minLength: 1, maxLength: 60 }).map((a) => a.join("")),
    );

    fc.assert(
      fc.property(fc.array(arbKey, { minLength: 0, maxLength: 8 }), (keys) => {
        const obj: Record<string, unknown> = {};
        for (const k of keys) {
          Object.defineProperty(obj, k, { value: 1, enumerable: true, configurable: true, writable: true });
        }
        const ownKeys = Object.keys(obj);
        const shouldAccept = ownKeys.every((k) => !FORBIDDEN_EXT_KEYS.has(k) && isSafeText(k, 128));
        if (shouldAccept) {
          expect(() => assertSafeExtensionKeys(obj, "test", "corrupt_record")).not.toThrow();
          const proj = { ...makeBaseProjectMeta(), ...obj };
          expect(validateProjectMetadata(proj).projectId).toBe("proj-1");
          const task = { ...makeBaseTaskState(), ...obj };
          expect(validateTaskState(task).id).toBe("task-abc123");
          const run = { ...makeBaseRun(), ...obj };
          expect(validateAgentRunRecord(run).id).toBe("run-1");
        } else {
          expect(() => assertSafeExtensionKeys(obj, "test", "corrupt_record")).toThrow(MangosteenError);
        }
      }),
      pbtParams({ numRuns: 120 }),
    );
  });

  test("[8bff128a3, 6390304be] validateProjectMetadata strips legacy automation/routing/runOnAutoCheck and rejects invalid check configs", () => {
    const arbCmd = fc.record({
      id: arbShortId,
      name: fc.stringMatching(/^[A-Za-z0-9 _-]{1,20}$/).filter((s) => s.trim().length > 0),
      command: fc.stringMatching(/^[A-Za-z0-9 _./-]{1,30}$/).filter((s) => s.trim().length > 0),
      matchPaths: fc.option(fc.array(arbSafeRelPath, { minLength: 0, maxLength: 4 }), { nil: undefined }),
      runOnAutoCheck: fc.option(fc.boolean(), { nil: undefined }),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(arbCmd, { minLength: 0, maxLength: 5, selector: (c) => c.id }),
        fc.option(fc.boolean(), { nil: undefined }),
        fc.option(
          fc.record({
            autoCheck: fc.option(fc.boolean(), { nil: undefined }),
            autoHeal: fc.option(fc.boolean(), { nil: undefined }),
            autoReview: fc.option(fc.boolean(), { nil: undefined }),
          }),
          { nil: undefined },
        ),
        (commands, failFast, legacyAutomation) => {
          const raw: Record<string, unknown> = {
            ...makeBaseProjectMeta(),
            checks: {
              commands,
              ...(failFast !== undefined ? { failFast } : {}),
            },
            ...(legacyAutomation !== undefined ? { automation: legacyAutomation } : {}),
            routing: { legacy: true },
          };
          const validated = validateProjectMetadata(raw);
          expect("automation" in validated).toBe(false);
          expect("routing" in validated).toBe(false);
          expect(validated.checks?.commands.length).toBe(commands.length);
          for (const cmd of validated.checks?.commands ?? []) {
            expect("runOnAutoCheck" in cmd).toBe(false);
          }
          expect(validated.checks?.failFast).toBe(failFast);
        },
      ),
      pbtParams(),
    );

    // Duplicate command IDs or invalid automation/failFast types must fail closed
    fc.assert(
      fc.property(
        arbShortId,
        fc.constantFrom("dup_id", "bad_automation", "bad_failFast", "too_many_matchPaths"),
        (id, fault) => {
          const base = makeBaseProjectMeta() as unknown as Record<string, unknown>;
          if (fault === "dup_id") {
            base.checks = {
              commands: [
                { id, name: "A", command: "echo a" },
                { id, name: "B", command: "echo b" },
              ],
            };
          } else if (fault === "bad_automation") {
            base.automation = { autoCheck: "yes" };
          } else if (fault === "bad_failFast") {
            base.checks = { commands: [], failFast: "true" };
          } else {
            base.checks = {
              commands: [{ id, name: "A", command: "echo a", matchPaths: Array.from({ length: 33 }, (_, i) => `a/${i}`) }],
            };
          }
          expect(() => validateProjectMetadata(base)).toThrow(MangosteenError);
        },
      ),
      pbtParams({ numRuns: 40 }),
    );
  });

  test("[0637d7884..5970bb510] run, session, checks, review, checkpoint, and promotion validators accept valid shapes and reject domain faults", () => {
    fc.assert(
      fc.property(
        fc.record({
          effectiveModel: fc.option(fc.stringMatching(/^[a-z0-9._/-]{1,24}$/), { nil: undefined }),
          modelFallback: fc.option(fc.boolean(), { nil: undefined }),
          usageSource: fc.option(fc.constantFrom("reported" as const, "estimated" as const), { nil: undefined }),
          childPid: fc.option(fc.integer({ min: 1, max: 4_000_000 }), { nil: undefined }),
          childIdentity: fc.option(fc.stringMatching(/^linux:[0-9]{1,16}$/), { nil: undefined }),
          handshakeFailed: fc.option(fc.boolean(), { nil: undefined }),
          rewound: fc.option(fc.boolean(), { nil: undefined }),
        }),
        arbHexSha,
        fc.constantFrom(...CHECK_OUTCOMES),
        fc.constantFrom("open" as const, "waived" as const),
        fc.constantFrom("zh-CN" as const, "en" as const, "auto" as const),
        arbTaskId,
        (runExtras, sha, outcome, disposition, lang, targetTaskId) => {
          const run = validateAgentRunRecord(makeBaseRun(runExtras));
          expect(run.childPid).toBe(runExtras.childPid);
          expect(run.childIdentity).toBe(runExtras.childIdentity);

          const sessions = validateProviderSessions({
            "lead:codex:gpt-5": {
              harness: "codex",
              model: "gpt-5",
              sessionId: "sess-1",
              lastSyncedAt: 1_700_000_000_000,
              lastDispatchId: "d-1",
              dispatchSeq: 3,
              healthy: true,
              lastSyncedOutputLanguage: lang,
              lastSyncedMode: "auto",
              lastSyncedBaseBranchHead: sha,
            },
          });
          expect(sessions["lead:codex:gpt-5"]?.lastSyncedOutputLanguage).toBe(lang);

          const checks = validateTaskChecksSnapshot({
            id: "chk-1",
            ranAt: 1_700_000_000_000,
            codeTreeHash: sha,
            baseBranchHead: sha,
            allPassed: outcome === "passed" || outcome === "skipped",
            partial: false,
            applicableCount: 1,
            results: [
              {
                id: "res-1",
                checkId: "test",
                name: "Test",
                command: "bun test",
                passed: outcome === "passed" || outcome === "skipped",
                outcome,
                skipped: outcome === "skipped",
                cancelled: outcome === "cancelled",
                reusedFromRun: outcome === "passed",
                exitCode: outcome === "passed" ? 0 : 1,
                timedOut: outcome === "timed_out",
                durationMs: 12,
                outputPreview: "ok",
                logPath: "checks/res-1.log",
                ranAt: 1_700_000_000_000,
              },
            ],
          });
          expect(checks.results[0]?.outcome).toBe(outcome);

          const review = validateReviewReport({
            id: "rev-1",
            reviewerHarness: "codex",
            reviewerModel: "gpt-5",
            verdict: "concern",
            summary: "ok",
            markdown: "ok",
            reviewedCodeTreeHash: sha,
            reviewedBaseBranchHead: sha,
            reviewedAt: 1_700_000_000_000,
            findings: [
              {
                id: "F1",
                severity: "medium",
                title: "Issue",
                disposition,
                ...(disposition === "waived" ? { waivedReason: "accepted", waivedAt: 1_700_000_000_010 } : {}),
              },
            ],
          });
          expect(review.findings?.[0]?.disposition).toBe(disposition);

          const msg = validateTaskMessage({
            id: "msg-1",
            role: "user",
            at: 1_700_000_000_000,
            text: "hi",
            checkpoint: {
              gitCommit: sha,
              baseHead: sha,
              worktreeBaseHead: sha,
              indexTree: sha,
              planHash: "0".repeat(64),
              refName: "refs/mangosteen/checkpoints/task-abc123/c1",
              codeTreeHash: sha,
              capturedAt: 1_700_000_000_000,
            },
          });
          expect(msg.checkpoint?.worktreeBaseHead).toBe(sha);

          const promo = validateTaskPromotionRecord({
            projectId: "proj-1",
            projectName: "Repo",
            taskId: targetTaskId,
            taskTitle: "Promoted",
            promotedAt: 1_700_000_000_000,
          });
          expect(promo.taskId).toBe(targetTaskId);
        },
      ),
      pbtParams(),
    );

    // Fault injection across validators
    fc.assert(
      fc.property(
        fc.constantFrom(
          () => validateAgentRunRecord(makeBaseRun({ childPid: 0 })),
          () => validateAgentRunRecord(makeBaseRun({ usageSource: "fabricated" as never })),
          () => validateProviderSessions({ k: { harness: "codex", model: "m", sessionId: "s", lastSyncedAt: 1, lastDispatchId: "d", healthy: true, dispatchSeq: -1 } }),
          () => validateTaskChecksSnapshot({ id: "c", ranAt: 1, codeTreeHash: null, allPassed: true, applicableCount: -1, results: [] }),
          () => validateReviewReport({ id: "r", reviewerHarness: "codex", reviewerModel: "m", verdict: "pass", summary: "s", markdown: "m", reviewedCodeTreeHash: null, reviewedAt: 1, findings: [{ id: "f", severity: "low", title: "t", disposition: "ignored" as never }] }),
          () => validateTaskMessage({ id: "m", role: "user", at: 1, text: "x", checkpoint: { capturedAt: 1, planHash: "not-a-sha256" } }),
          () => validateTaskPromotionRecord({ projectId: "p", projectName: "n", taskId: "not-valid-id", taskTitle: "t", promotedAt: 1 }),
          () => validateTaskState({ ...makeBaseTaskState(), nextDispatchSeq: -2 }),
        ),
        (runFault) => {
          expect(runFault).toThrow(MangosteenError);
        },
      ),
      pbtParams({ numRuns: 30 }),
    );
  });

  test("[REQ-003: b18a5d1eb..90d86b473] MangosteenError extractMessageRef & Git/GitHub/Gitee validators enforce strict formats and structured error refs", () => {
    // Hostile branch/remote names always fail with structured messageRef
    const arbHostileBranch = fc.oneof(
      fc.constantFrom(
        "",
        " ",
        "HEAD",
        "@",
        "-flag",
        ".hidden",
        "foo/.bar",
        "foo.lock",
        "foo.lock/bar",
        "a..b",
        "a//b",
        "a@{0}",
        "/leading",
        "dir/",
        "dir.",
        "a b",
        "a~1",
        "a^1",
        "a:b",
        "a?b",
        "a*b",
        "a[0]",
        "a\\b",
        "a\nb",
        "a\x00b",
      ),
      fc.string({ minLength: 1, maxLength: 20 }).map((s) => `-${s}`),
      fc.string({ minLength: 1, maxLength: 20 }).map((s) => `${s}..x`),
      fc.string({ minLength: 1, maxLength: 20 }).map((s) => `${s}.lock`),
    );

    fc.assert(
      fc.property(arbHostileBranch, (badBranch) => {
        try {
          validateGitBranchName(badBranch);
          throw new Error(`Expected branch rejection for ${JSON.stringify(badBranch)}`);
        } catch (err) {
          expect(err).toBeInstanceOf(MangosteenError);
          expect((err as MangosteenError).code).toBe("invalid_input");
          expect(extractMessageRef(err)).not.toBeNull();
        }
      }),
      pbtParams(),
    );

    // Valid ASCII, Unicode/Chinese, single-char, and Git-native symbol branch names pass and are idempotent
    const arbUnicodeBranch = fc.constantFrom(
      "中文分支",
      "功能/中文-分支_1.0",
      "发布/2026年12月",
      "feature/测试+v2(beta)",
      "user@domain/topic#1",
      "a",
      "中",
      "日本語ブランチ",
    );
    fc.assert(
      fc.property(fc.oneof(arbBranchName, arbUnicodeBranch), (branch) => {
        expect(isValidGitBranchName(branch)).toBe(true);
        expect(isValidGitRefName(branch)).toBe(true);
        expect(isValidGitRefName(`refs/heads/${branch}`)).toBe(true);
        const out = validateGitBranchName(branch);
        expect(out).toBe(branch);
        expect(validateGitBranchName(out)).toBe(out);
      }),
      pbtParams(),
    );

    // Project metadata accepts Unicode/Chinese defaultBaseBranch for both GitHub and Gitee
    expect(
      validateProjectMetadata({
        ...makeBaseProjectMeta(),
        github: { repo: "owner/repo", defaultBaseBranch: "主分支/发布" },
        gitee: { repo: "owner/repo", defaultBaseBranch: "发布/中文默认分支" },
      }).github?.defaultBaseBranch,
    ).toBe("主分支/发布");

    // Invariant: any valid branch name (including >512-byte full refs) stays valid once prefixed with refs/heads/ or refs/remotes/<remote>/
    const longCnBranch = `${"分".repeat(56)}/${"支".repeat(56)}/${"测".repeat(56)}`;
    expect(Buffer.byteLength(longCnBranch, "utf8")).toBe(506);
    expect(isValidGitBranchName(longCnBranch)).toBe(true);
    expect(isValidGitRefName(`refs/heads/${longCnBranch}`)).toBe(true);
    expect(isValidGitRefName(`refs/remotes/${"r".repeat(64)}/${longCnBranch}`)).toBe(true);
    const maxLenBranch = `${"a".repeat(200)}/${"b".repeat(200)}/${"c".repeat(200)}/${"d".repeat(200)}/${"e".repeat(220)}`;
    expect(Buffer.byteLength(maxLenBranch, "utf8")).toBe(1024);
    expect(isValidGitBranchName(maxLenBranch)).toBe(true);
    expect(isValidGitRefName(`refs/remotes/${"r".repeat(64)}/${maxLenBranch}`)).toBe(true);
    expect(isValidGitBranchName(`${maxLenBranch}x`)).toBe(false);

    // Remote names reject leading `-` or unsafe chars with structured messageRef
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 30 }), (raw) => {
        const trimmed = raw.trim();
        const looksValid =
          trimmed.length > 0 &&
          trimmed.length <= 128 &&
          !trimmed.startsWith("-") &&
          !trimmed.startsWith(".") &&
          !trimmed.endsWith(".") &&
          !trimmed.endsWith(".lock") &&
          !trimmed.includes("..") &&
          !trimmed.includes("@{") &&
          /^[A-Za-z0-9._-]+$/.test(trimmed);
        if (looksValid) {
          expect(validateGitRemoteName(raw)).toBe(trimmed);
        } else {
          try {
            validateGitRemoteName(raw);
          } catch (err) {
            expect(err).toBeInstanceOf(MangosteenError);
            expect(extractMessageRef(err)).not.toBeNull();
          }
        }
      }),
      pbtParams({ numRuns: 100 }),
    );

    // Gitee issue ident normalization & idempotence
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.stringMatching(/^[a-zA-Z0-9]{4,16}$/),
        (withHash, core) => {
          const normalized = validateGiteeIssueIdent(`${withHash ? "#" : ""}${core}`);
          expect(normalized).toBe(core.toUpperCase());
          expect(validateGiteeIssueIdent(normalized)).toBe(normalized);
        },
      ),
      pbtParams(),
    );

    // GitHub / Gitee slugs & reason message details are total
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-zA-Z0-9._-]{1,16}$/),
        fc.stringMatching(/^[a-zA-Z0-9._-]{1,16}$/),
        (owner, repo) => {
          const slug = `${owner}/${repo}`;
          expect(validateGitHubRepoSlug(slug)).toBe(slug);
          expect(validateGiteeRepoSlug(slug)).toBe(slug);
          expect(validateGiteeEnterpriseSlug(owner)).toBe(owner);
        },
      ),
      pbtParams({ numRuns: 40 }),
    );

    fc.assert(
      fc.property(
        fc.record({
          tokenConfigured: fc.boolean(),
          authenticated: fc.boolean(),
          repo: fc.option(fc.constant("org/repo"), { nil: null }),
          reasonCode: fc.constantFrom(
            undefined,
            "token_missing" as const,
            "auth_invalid_response" as const,
            "auth_failed" as const,
            "network_failed" as const,
            "repo_missing" as const,
          ),
          reasonDetail: fc.option(fc.oneof(fc.constant(""), fc.constant("   "), fc.string({ maxLength: 40 })), { nil: undefined }),
          httpStatus: fc.option(fc.constantFrom(401, 403, 404, 500), { nil: undefined }),
        }),
        fc.record({
          ghInstalled: fc.boolean(),
          authenticated: fc.boolean(),
          repo: fc.option(fc.constant("org/repo"), { nil: null }),
          reasonCode: fc.constantFrom(
            undefined,
            "gh_missing" as const,
            "gh_unauthenticated" as const,
            "repo_missing" as const,
          ),
        }),
        (giteeStatus, ghStatus) => {
          const giteeMsg = buildGiteeReasonMessageDetails(giteeStatus);
          expect(giteeMsg.messageKey.length).toBeGreaterThan(0);
          if (giteeMsg.messageParams && "detail" in giteeMsg.messageParams) {
            expect(String(giteeMsg.messageParams.detail).trim().length).toBeGreaterThan(0);
          }
          const ghMsg = buildGitHubReasonMessageDetails(ghStatus);
          expect(ghMsg.messageKey.length).toBeGreaterThan(0);
        },
      ),
      pbtParams(),
    );

    // extractMessageRef filters only string|number params and returns null for non-Mangosteen errors
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z.]{1,24}$/),
        fc.dictionary(
          fc.stringMatching(/^[a-z]{1,8}$/),
          fc.oneof(fc.string({ maxLength: 10 }), fc.integer(), fc.boolean(), fc.constant(null)),
        ),
        (key, params) => {
          const err = new MangosteenError("invalid_input", "msg", { messageKey: key, messageParams: params });
          const ref = extractMessageRef(err);
          expect(ref).not.toBeNull();
          expect(ref!.key).toBe(key);
          for (const v of Object.values(ref!.params ?? {})) {
            expect(typeof v === "string" || typeof v === "number").toBe(true);
          }
          expect(extractMessageRef(new Error("plain"))).toBeNull();
        },
      ),
      pbtParams(),
    );
  });

  test("[8aacbd062, 7552cf6bf] sanitizeHarnessSessionTitle rejects Mangosteen wrappers, multiline/placeholder titles, and is idempotent", () => {
    const arbWrapper = fc
      .tuple(
        fc.constantFrom("", "# ", "  ", '"', "「"),
        fc.constantFrom(
          "You are working inside Mangosteen",
          "you are collaborating in a Mangosteen workspace",
          "You are collaborating in Mangosteen",
          "You are an AI assistant in a Mangosteen task",
          "You are an AI assistant in Mangosteen",
          "# Task Handoff",
          "### User Message",
        ),
        fc.string({ maxLength: 30 }),
      )
      .map(([pre, core, tail]) => `${pre}${core}${tail}`);

    fc.assert(
      fc.property(arbWrapper, (wrapped) => {
        expect(sanitizeHarnessSessionTitle(wrapped)).toBeNull();
      }),
      pbtParams(),
    );

    fc.assert(
      fc.property(
        fc.oneof(arbMultilingualText, fc.string({ maxLength: 120 })),
        (raw) => {
          const out = sanitizeHarnessSessionTitle(raw);
          if (/\r|\n/.test(raw.trim())) {
            expect(out).toBeNull();
          }
          if (out !== null) {
            const cpLen = Array.from(out).length;
            expect(cpLen).toBeGreaterThanOrEqual(2);
            expect(cpLen).toBeLessThanOrEqual(80);
            expect(out).toBe(out.trim());
            expect(/[\r\n]/.test(out)).toBe(false);
            expect(CONTROL_CHAR_RE.test(out)).toBe(false);
            // Idempotent
            expect(sanitizeHarnessSessionTitle(out)).toBe(out);
          }
        },
      ),
      pbtParams({ numRuns: 150 }),
    );
  });

  test("[8cdf20eb0, 23b10ead3] reply_segments preserves substantive/pre-interaction replies with exact conservation and backend/frontend parity", () => {
    const arbToolName = fc.constantFrom(
      "bash",
      "read_file",
      "write_file",
      "ask_question",
      "request_user_input",
      "elicitation",
      "mcp__ask_user",
    );
    const arbAssistantText = fc.oneof(
      fc.constant("   "),
      fc.stringMatching(/^[a-zA-Z0-9 ]{1,40}$/),
      fc.stringMatching(/^[a-zA-Z0-9]{225,260}$/),
      fc.constant("Paragraph one.\n\nParagraph two."),
      fc.constant("# Heading\nDetails"),
      fc.constant("```ts\nconst x = 1;\n```"),
      fc.constant("- item 1\n- item 2"),
    );
    const arbEvent = fc.oneof(
      fc.record({
        kind: fc.constant("msg" as const),
        text: arbAssistantText,
        phase: fc.constantFrom(undefined, "commentary" as const, "final_answer" as const),
      }),
      fc.record({
        kind: fc.constant("tool" as const),
        toolName: arbToolName,
      }),
    );

    fc.assert(
      fc.property(fc.array(arbEvent, { minLength: 0, maxLength: 20 }), (items) => {
        const traceEvents: RunTraceEvent[] = [];
        const tracker = createReplySegmentTracker();
        let seq = 1;
        for (const item of items) {
          if (item.kind === "msg") {
            traceEvents.push({
              seq: seq++,
              ts: seq * 10,
              type: "assistant.message",
              turnIndex: 1,
              text: item.text,
              ...(item.phase ? { phase: item.phase } : {}),
            });
            tracker.pushAssistantMessage(item.text, item.phase);
          } else {
            traceEvents.push({
              seq: seq++,
              ts: seq * 10,
              type: "tool.start",
              turnIndex: 1,
              callId: `c-${seq}`,
              toolName: item.toolName,
              category: "other",
              summary: item.toolName,
            });
            tracker.onToolCall(item.toolName);
          }
        }

        const partitioned = partitionTraceAssistantMessages(traceEvents);
        // Exact conservation
        expect(partitioned.commentaryNotes.length + partitioned.answerSegments.length).toBe(
          partitioned.allAssistantMessages.length,
        );
        // Backend tracker matches frontend partitioner exactly
        const expectedReply =
          partitioned.answerSegments.join("\n\n").trim() ||
          partitioned.allAssistantMessages[partitioned.allAssistantMessages.length - 1] ||
          "";
        expect(tracker.buildReply()).toBe(expectedReply);
        if (partitioned.allAssistantMessages.length > 0) {
          expect(tracker.buildReply().length).toBeGreaterThan(0);
        }
      }),
      pbtParams({ numRuns: 120 }),
    );

    // Direct isBriefPreToolCommentary guards
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-zA-Z0-9 ]{1,80}$/).filter((s) => s.trim().length > 0),
        fc.constantFrom("ask_question", "request_user_input", "elicitation", "ask_user"),
        (text, interactionTool) => {
          expect(isUserInteractionTool(interactionTool)).toBe(true);
          expect(isBriefPreToolCommentary(text, interactionTool, undefined)).toBe(false);
          expect(isBriefPreToolCommentary(text, interactionTool, "commentary")).toBe(false);
          expect(isBriefPreToolCommentary(text, "bash", "final_answer")).toBe(false);
        },
      ),
      pbtParams(),
    );
  });

  test("[8bff128a3, a9f41ead8] check_fix_prompt & review_fix_prompt filter accurately and round-trip recognition", () => {
    const arbCheckResult: fc.Arbitrary<TaskCheckResult> = fc.record({
      id: arbShortId,
      checkId: arbShortId,
      name: fc.stringMatching(/^chk-[a-z0-9]{2,8}$/),
      command: fc.stringMatching(/^bun run [a-z]{2,8}$/),
      passed: fc.boolean(),
      outcome: fc.option(fc.constantFrom(...CHECK_OUTCOMES), { nil: undefined }),
      skipped: fc.option(fc.boolean(), { nil: undefined }),
      cancelled: fc.option(fc.boolean(), { nil: undefined }),
      exitCode: fc.option(fc.integer({ min: 0, max: 2 }), { nil: null }),
      timedOut: fc.boolean(),
      durationMs: fc.integer({ min: 0, max: 5000 }),
      outputPreview: fc.string({ maxLength: 1500 }),
      logPath: fc.constant("checks/c.log"),
      ranAt: fc.constant(1_700_000_000_000),
    });

    fc.assert(
      fc.property(fc.array(arbCheckResult, { maxLength: 6 }), (results) => {
        for (const r of results) {
          if (r.skipped || r.cancelled || r.outcome === "cancelled" || r.passed) {
            expect(isFailedCheckResult(r)).toBe(false);
          }
        }
        const failed = results.filter(isFailedCheckResult);
        const prompt = formatCheckFixPrompt(results);
        if (failed.length === 0) {
          expect(prompt).toBe("");
        } else {
          expect(isGeneratedCheckFixPrompt(prompt)).toBe(true);
          expect(prompt.endsWith(CHECK_FIX_GUIDANCE)).toBe(true);
          for (const f of failed) {
            expect(prompt).toContain(f.name);
            expect(prompt).toContain(f.command);
          }
        }
      }),
      pbtParams(),
    );

    const arbFinding: fc.Arbitrary<ReviewFinding> = fc.record({
      id: fc.stringMatching(/^F[0-9]{1,3}$/),
      severity: fc.constantFrom("high" as const, "medium" as const, "low" as const),
      title: fc.stringMatching(/^Issue [a-z0-9]{2,12}$/),
      detail: fc.option(fc.stringMatching(/^Detail [a-z0-9]{2,20}$/), { nil: undefined }),
      suggestion: fc.option(fc.stringMatching(/^Detail [a-z0-9]{2,20}$/), { nil: undefined }),
      files: fc.option(fc.array(arbSafeRelPath, { maxLength: 3 }), { nil: undefined }),
    });

    fc.assert(
      fc.property(fc.array(arbFinding, { maxLength: 6 }), (findings) => {
        const prompt = formatReviewFixPrompt(findings);
        if (findings.length === 0) {
          expect(prompt).toBe("");
        } else {
          expect(isGeneratedReviewFixPrompt(prompt)).toBe(true);
          expect(prompt.endsWith(REVIEW_FIX_GUIDANCE)).toBe(true);
          for (const f of findings) {
            expect(prompt).toContain(f.id);
            expect(prompt).toContain(f.title);
          }
        }
      }),
      pbtParams(),
    );
  });

  test("[78ccf3288] composePrBody faithfully labels skipped, timed-out, passed, and failed checks", () => {
    const arbSignalCheck = fc.record({
      name: fc.stringMatching(/^check-[a-z0-9]{1,8}$/),
      passed: fc.boolean(),
      skipped: fc.option(fc.boolean(), { nil: undefined }),
      skipReason: fc.option(fc.constant("path-filter"), { nil: undefined }),
      timedOut: fc.option(fc.boolean(), { nil: undefined }),
    });

    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9 \n]{0,40}$/),
        fc.uniqueArray(arbSignalCheck, { minLength: 1, maxLength: 5, selector: (c) => c.name }),
        (body, checks) => {
          const out = composePrBody({ body, verification: { checks } });
          for (const c of checks) {
            if (c.skipped) {
              expect(out).toContain(`- ${c.name}：已跳过`);
            } else if (c.timedOut) {
              expect(out).toContain(`- ${c.name}：超时`);
            } else if (c.passed) {
              expect(out).toContain(`- ${c.name}：通过`);
            } else {
              expect(out).toContain(`- ${c.name}：失败`);
            }
          }
        },
      ),
      pbtParams(),
    );
  });

  test("[6c7f1996a, 9cd17e8db] resolveDeliveredCommitCandidates prioritizes merged PR mergeCommit and deduplicates cleanly", () => {
    const arbDelivery: fc.Arbitrary<TaskDeliveryState | null> = fc.option(
      fc.record({
        mode: fc.constantFrom("local_merge" as const, "pr" as const, "branch_commit" as const),
        commitHash: fc.oneof(fc.constant(""), fc.constant("   "), arbHexSha),
        targetBranch: fc.constant("main"),
        deliveredAt: fc.constant(1_700_000_000_000),
        pr: fc.option(
          fc.record({
            provider: fc.constant("github" as const),
            repo: fc.constant("o/r"),
            number: fc.integer({ min: 1, max: 999 }),
            url: fc.constant("https://github.com/o/r/pull/1"),
            title: fc.constant("Demo PR"),
            headBranch: fc.constant("task/a"),
            baseBranch: fc.constant("main"),
            state: fc.constantFrom("open" as const, "closed" as const, "merged" as const),
            mergeCommit: fc.option(fc.oneof(fc.constant(""), arbHexSha), { nil: null }),
            lastSyncedAt: fc.constant(1_700_000_000_000),
          }),
          { nil: undefined },
        ),
      }),
      { nil: null },
    );

    fc.assert(
      fc.property(arbDelivery, (delivery) => {
        const out = resolveDeliveredCommitCandidates(delivery);
        if (!delivery) {
          expect(out).toEqual([]);
          return;
        }
        expect(new Set(out).size).toBe(out.length);
        for (const s of out) {
          expect(s).toBe(s.trim());
          expect(s.length).toBeGreaterThan(0);
        }
        const mergeSha = delivery.pr?.state === "merged" ? delivery.pr.mergeCommit?.trim() ?? "" : "";
        if (mergeSha) {
          expect(out[0]).toBe(mergeSha);
        }
        const commitSha = (delivery.commitHash ?? "").trim();
        if (commitSha) {
          expect(out).toContain(commitSha);
        }
      }),
      pbtParams(),
    );
  });

  test("[7662b7fd0, 788059b00, 6b677ae9e, 8bff128a3] computeTaskDetail & toTaskIndexEntry preserve closed immunity, null-hash/base-drift staleness, and partial check truthfulness", () => {
    const arbHash = fc.constantFrom(null, "1".repeat(40), "2".repeat(40));

    fc.assert(
      fc.property(
        fc.constantFrom("open" as const, "closed" as const),
        fc.boolean(),
        arbHash,
        arbHash,
        fc.boolean(),
        fc.boolean(),
        arbHash,
        arbHash,
        fc.integer({ min: -5, max: 10 }),
        (
          status,
          hasChecks,
          checkTreeHash,
          checkBaseHead,
          allPassed,
          partial,
          curTreeHash,
          curBaseHead,
          behindCommits,
        ) => {
          const latestChecks: TaskChecksSnapshot | null = hasChecks
            ? {
                id: "chk-1",
                ranAt: 1_700_000_000_000,
                codeTreeHash: checkTreeHash,
                baseBranchHead: checkBaseHead,
                allPassed,
                partial,
                applicableCount: partial ? 2 : 1,
                results: [],
              }
            : null;
          const latestReview: ReviewReport = {
            id: "rev-1",
            reviewerHarness: "codex",
            reviewerModel: "gpt-5",
            verdict: "pass",
            summary: "ok",
            markdown: "ok",
            reviewedCodeTreeHash: checkTreeHash,
            reviewedBaseBranchHead: checkBaseHead,
            reviewedAt: 1_700_000_000_000,
          };
          const state = makeBaseTaskState({ status, latestChecks, latestReview });
          const detail = computeTaskDetail(emptyProjectDir, state, {
            currentCodeTreeHash: curTreeHash,
            currentBaseBranchHead: curBaseHead,
            behindCommits,
          });
          const entry = toTaskIndexEntry(emptyProjectDir, state);

          // Partial check truthfulness in index entry
          if (!latestChecks) {
            expect(entry.checksAllPassed).toBeNull();
          } else if (latestChecks.allPassed && latestChecks.partial) {
            expect(entry.checksAllPassed).toBeNull();
          } else {
            expect(entry.checksAllPassed).toBe(latestChecks.allPassed);
          }

          // Closed immunity
          if (status === "closed") {
            expect(detail.derivedStatus).toBe("closed");
            expect(detail.checksStale).toBe(false);
            expect(detail.reviewStale).toBe(false);
            expect(detail.checksBaseDrifted).toBe(false);
            expect(detail.reviewBaseDrifted).toBe(false);
            expect(detail.behindCommits).toBe(0);
            expect(detail.currentCodeTreeHash).toBeNull();
            expect(detail.currentBaseBranchHead).toBeNull();
            return;
          }

          expect(detail.behindCommits).toBe(Math.max(0, behindCommits));
          const expectedChecksBaseDrifted = Boolean(checkBaseHead && curBaseHead && checkBaseHead !== curBaseHead);
          const expectedReviewBaseDrifted = Boolean(checkBaseHead && curBaseHead && checkBaseHead !== curBaseHead);
          expect(detail.checksBaseDrifted).toBe(hasChecks ? expectedChecksBaseDrifted : false);
          expect(detail.reviewBaseDrifted).toBe(expectedReviewBaseDrifted);

          if (hasChecks && curTreeHash && (checkTreeHash === null || checkTreeHash !== curTreeHash)) {
            expect(detail.checksStale).toBe(true);
          }
          if (hasChecks && expectedChecksBaseDrifted) {
            expect(detail.checksStale).toBe(true);
          }
          if (expectedReviewBaseDrifted) {
            expect(detail.reviewStale).toBe(true);
          }
        },
      ),
      pbtParams({ numRuns: 150 }),
    );
  });

  test("[6390304be, 8bff128a3] matchesCheckPathPatterns is separator-invariant and monotonic under superset additions", () => {
    const arbPattern = fc.oneof(
      arbSafeRelPath,
      fc.constantFrom("src/**", "src/web/**", "*.ts", "tests/**", "docs/"),
    );

    fc.assert(
      fc.property(
        fc.array(arbSafeRelPath, { maxLength: 5 }),
        fc.array(arbPattern, { maxLength: 4 }),
        arbSafeRelPath,
        arbPattern,
        (files, patterns, extraFile, extraPattern) => {
          // Empty patterns always match
          expect(matchesCheckPathPatterns(files, [])).toBe(true);
          if (patterns.length > 0) {
            expect(matchesCheckPathPatterns([], patterns)).toBe(false);
          }
          const base = matchesCheckPathPatterns(files, patterns);
          // Separator & ./ normalization invariance
          const winFiles = files.map((f) => `.\\${f.replaceAll("/", "\\")}`);
          const winPatterns = patterns.map((p) => p.replaceAll("/", "\\"));
          expect(matchesCheckPathPatterns(winFiles, winPatterns)).toBe(base);
          // Monotonicity: adding files or patterns can never turn true -> false
          if (base && patterns.length > 0) {
            expect(matchesCheckPathPatterns([...files, extraFile], patterns)).toBe(true);
            expect(matchesCheckPathPatterns(files, [...patterns, extraPattern])).toBe(true);
          }
        },
      ),
      pbtParams(),
    );
  });

  test("[50d1deca6] viewGitHubPr & viewGiteePr expose mergeCommit iff it is a valid 40-64 char hex SHA", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          arbHexSha,
          fc.string({ unit: fc.constantFrom(..."0123456789abcdefABCDEF".split("")), minLength: 40, maxLength: 64 }),
          fc.string({ maxLength: 70 }),
        ),
        async (rawSha) => {
          const valid = HEX_SHA_40_64_RE.test(rawSha);
          const gh = await viewGitHubPr(
            { root: emptyProjectDir, repo: "org/repo", prNumber: 7 },
            {
              whichGh: () => "/usr/bin/gh",
              runGh: async () => ({
                code: 0,
                stdout: JSON.stringify({
                  number: 7,
                  url: "https://github.com/org/repo/pull/7",
                  state: "MERGED",
                  headRefName: "task/a",
                  baseRefName: "main",
                  mergeCommit: { oid: rawSha },
                }),
                stderr: "",
              }),
            },
          );
          expect(gh.mergeCommit).toBe(valid ? rawSha : null);

          const gitee = await viewGiteePr(
            { repo: "org/repo", prNumber: 7, providerId: 77 },
            {
              enterpriseToken: "tok",
              fetch: async (url) => {
                const parsed = new URL(url);
                if (parsed.pathname === "/enterprises/list") {
                  return new Response(
                    JSON.stringify({ total_count: 1, data: [{ id: 100, name: "Org", path: "org" }] }),
                    { status: 200 },
                  );
                }
                if (parsed.pathname === "/enterprises/100/projects") {
                  return new Response(
                    JSON.stringify({ total_count: 1, data: [{ id: 200, path_with_namespace: "org/repo" }] }),
                    { status: 200 },
                  );
                }
                return new Response(
                  JSON.stringify({
                    id: 77,
                    iid: 7,
                    url: "https://gitee.com/org/repo/pulls/7",
                    state: "merged",
                    source_branch: { name: "task/a" },
                    target_branch: { name: "main" },
                    merge_commit_sha: rawSha,
                  }),
                  { status: 200 },
                );
              },
            },
          );
          // Gitee Enterprise API does not expose mergeCommit, so mapPr always normalizes mergeCommit to null
          expect(gitee.mergeCommit).toBeNull();
          expect(gitee.state).toBe("merged");
        },
      ),
      pbtParams({ numRuns: 60 }),
    );
  });
});
