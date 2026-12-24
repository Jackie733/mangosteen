import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  GENERAL_WORKSPACE_ID,
  REASONING_EFFORTS,
  SCHEMA_VERSION,
  type AgentRunRecord,
  type OutputLanguage,
  type ReasoningEffort,
  type RunTraceEvent,
  type TaskMessage,
  type TaskState,
} from "../../src/core/types.ts";
import {
  createChannelStore,
  parseChannelState,
  sameTaskRef,
  taskKey,
} from "../../src/hub/channels/channel_store.ts";
import { createChannelController } from "../../src/hub/channels/controller.ts";
import { enableCardFrameDispatch, formatFeishuApiError } from "../../src/hub/channels/feishu.ts";
import { renderFeishuCard } from "../../src/hub/channels/feishu_cards.ts";
import type { ChannelCardPayload } from "../../src/hub/channels/cards.ts";
import {
  detectNaturalDeliveryIntent,
  sanitizeMarkdownForFeishu,
  splitMarkdownChunks,
} from "../../src/hub/channels/format.ts";
import { parseChannelText } from "../../src/hub/channels/router.ts";
import {
  digestMessagesFairlyWithMetrics,
  foldNoisyInfraFailuresForDigest,
  formatWorkspaceStatusSection,
  maxMinFairAllocations,
  mergeCompactedFileOps,
  recencyWeightedAllocations,
} from "../../src/hub/context_brief.ts";
import { mergeModels } from "../../src/hub/discovery/capabilities.ts";
import { normalizeWsCloseCode } from "../../src/hub/nodes/remote_preview_proxy.ts";
import {
  formatScopedProjectId,
  isValidRemoteNodeId,
  parseScopedProjectId,
} from "../../src/hub/nodes/types.ts";
import {
  computeRunCost,
  enrichAgentRunRecord,
  inferRunMetricsFromRawLog,
  resolveModelSpec,
  resolveQuotaPool,
} from "../../src/hub/pricing.ts";
import {
  buildDeliverySummaryPromptWithMetrics,
  buildReviewPromptWithMetrics,
  buildTieredDiffForPrompt,
  buildTurnPromptWithMetrics,
  parseDeliverySuggestionFromReply,
  parseReviewReportFromReply,
  summarizeTraceSteps,
} from "../../src/hub/prompt.ts";
import { isAutoRegistrableProjectRoot } from "../../src/hub/registry.ts";
import {
  clampEffortToModel,
  classifyRateLimitOrQuotaError,
  detectRateLimitOrQuotaError,
  pickRecommendedFailoverTarget,
  resolveAgyVariant,
  resolveTargetVariant,
} from "../../src/hub/routing.ts";
import {
  clearModelCooldown,
  isModelCoolingDown,
  isQuotaPoolCoolingDown,
  recordModelRunOutcome,
  summarizeTelemetry,
} from "../../src/hub/telemetry.ts";
import type { DiscoveredModel, HarnessInfo } from "../../src/hub/types.ts";
import {
  arbHexSha,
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

function makeTask(overrides: Partial<TaskState> = {}): TaskState {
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

function walkJsonNodes(node: unknown, visit: (obj: Record<string, unknown>) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkJsonNodes(item, visit);
    return;
  }
  const rec = node as Record<string, unknown>;
  visit(rec);
  for (const val of Object.values(rec)) walkJsonNodes(val, visit);
}

describe("Hub Context, Prompt, Pricing, Routing, Channels & Multi-Node Property Tests", () => {
  test("[6390304be, 9cd17e8db] maxMinFairAllocations & recencyWeightedAllocations obey budget bounds, exact no-loss fit, and recency protection", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 30_000 }), { minLength: 0, maxLength: 14 }),
        fc.integer({ min: 240, max: 40_000 }),
        (sizes, budget) => {
          const total = sizes.reduce((a, b) => a + b, 0);
          const fair = maxMinFairAllocations(sizes, budget);
          const recent = recencyWeightedAllocations(sizes, budget);

          for (const alloc of [fair, recent]) {
            expect(alloc.length).toBe(sizes.length);
            for (let i = 0; i < sizes.length; i++) {
              expect(alloc[i]!).toBeGreaterThanOrEqual(0);
              expect(alloc[i]!).toBeLessThanOrEqual(sizes[i]!);
            }
            const sum = alloc.reduce((a, b) => a + b, 0);
            expect(sum).toBeLessThanOrEqual(budget);
            if (total <= budget) {
              expect(alloc).toEqual(sizes);
            }
          }

          // Recency protection: huge earlier messages cannot starve the penultimate user message
          if (sizes.length >= 2 && budget >= 1000) {
            const hugeEarly = [100_000, 100_000, Math.max(500, sizes[sizes.length - 2]!), Math.max(500, sizes[sizes.length - 1]!)];
            const rec = recencyWeightedAllocations(hugeEarly, budget);
            const priorityCap = Math.min(budget, Math.max(240, Math.floor(budget * 0.78)));
            expect(rec[rec.length - 2]!).toBeGreaterThanOrEqual(
              Math.min(hugeEarly[hugeEarly.length - 2]!, Math.max(120, Math.floor(priorityCap * 0.3))),
            );
          }
        },
      ),
      pbtParams({ numRuns: 100 }),
    );

    // digestMessagesFairlyWithMetrics honors editedFilesCount > editedFiles.length
    fc.assert(
      fc.property(fc.integer({ min: 9, max: 60 }), (totalEdited) => {
        const msgs: TaskMessage[] = [
          {
            id: "m1",
            role: "assistant",
            at: 1_700_000_000_000,
            text: "Done editing.",
            stepsSummary: {
              readFiles: 2,
              editedFiles: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts", "h.ts"],
              editedFilesCount: totalEdited,
              commandsRun: 0,
              commandsFailed: 0,
              totalTools: totalEdited,
            },
          },
        ];
        const digested = digestMessagesFairlyWithMetrics(msgs, 5000);
        expect(digested.text).toContain(`+${totalEdited - 8} more`);
      }),
      pbtParams({ numRuns: 30 }),
    );
  });

  test("[6b677ae9e, 6390304be, e0df4dfa4, 8aacbd062] mergeCompactedFileOps, formatWorkspaceStatusSection & foldNoisyInfraFailuresForDigest invariants", () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(arbSafeRelPath, fc.constantFrom(".git/HEAD", ".git", "./src\\a.ts")), { maxLength: 90 }),
        fc.array(fc.oneof(arbSafeRelPath, fc.constantFrom(".git/config", "./src\\b.ts")), { maxLength: 60 }),
        (modPaths, readPaths) => {
          const merged = mergeCompactedFileOps(null, { modified: modPaths, read: readPaths });
          expect(merged.modified.length).toBeLessThanOrEqual(80);
          expect(merged.read.length).toBeLessThanOrEqual(40);
          const modSet = new Set(merged.modified);
          for (const r of merged.read) {
            expect(modSet.has(r)).toBe(false);
          }
          for (const p of [...merged.modified, ...merged.read]) {
            expect(p === ".git" || p.startsWith(".git/")).toBe(false);
            expect(p.startsWith("./")).toBe(false);
            expect(p.includes("\\")).toBe(false);
          }
          // Idempotent on empty delta
          expect(mergeCompactedFileOps(merged, {})).toEqual(merged);
        },
      ),
      pbtParams(),
    );

    // formatWorkspaceStatusSection stale checks (including null hash), base drift, stale review filtering, setupScript failure
    fc.assert(
      fc.property(
        fc.constantFrom(null, "hash-a", "hash-b"),
        fc.constantFrom("base-1", "base-2"),
        fc.boolean(),
        (checkHash, checkBase, setupFailed) => {
          const task = makeTask({
            worktree: {
              enabled: true,
              path: "/tmp/wt",
              branch: "task/abc",
              baseBranch: "main",
              baseHead: "base-1",
              setupStatus: setupFailed ? "failed" : "ok",
              setupError: setupFailed ? "npm ci failed" : undefined,
            },
            latestChecks: {
              id: "chk-1",
              ranAt: 100,
              codeTreeHash: checkHash,
              baseBranchHead: checkBase,
              allPassed: true,
              results: [
                {
                  id: "r1",
                  checkId: "test",
                  name: "test",
                  command: "bun test",
                  passed: true,
                  outcome: "passed",
                  exitCode: 0,
                  timedOut: false,
                  durationMs: 10,
                  outputPreview: "ok",
                  logPath: "checks/r1.log",
                  ranAt: 100,
                },
              ],
            },
            latestReview: {
              id: "rev-1",
              reviewerHarness: "codex",
              reviewerModel: "gpt-5",
              verdict: "block",
              summary: "old review",
              markdown: "old",
              reviewedCodeTreeHash: "hash-stale",
              reviewedAt: 100,
              findings: [{ id: "F1", severity: "high", title: "Stale finding" }],
            },
          });
          const text = formatWorkspaceStatusSection("/tmp/proj", task, {
            codeTreeHash: "hash-a",
            currentBaseBranchHead: "base-1",
            diffStats: { filesChanged: 1, additions: 2, deletions: 0 },
          });
          if (checkHash !== "hash-a") {
            expect(text).toContain("(stale)");
          } else if (checkBase !== "base-1") {
            expect(text).toContain("(stale: base branch advanced)");
          }
          expect(text).not.toContain("Stale finding");
          if (setupFailed) {
            expect(text).toContain("Worktree setupScript failed");
          }
        },
      ),
      pbtParams(),
    );

    // foldNoisyInfraFailuresForDigest preserves conservation and never folds codeChanged runs
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            codeChanged: fc.boolean(),
            isInfra: fc.boolean(),
            failed: fc.boolean(),
          }),
          { maxLength: 8 },
        ),
        (specs) => {
          const runs: AgentRunRecord[] = specs.map((s, i) => ({
            id: `run-${i}`,
            taskId: "task-abc123",
            action: "turn",
            harness: "codex",
            model: "gpt-5",
            status: s.failed ? "failed" : "succeeded",
            failureCategory: s.failed && s.isInfra ? "infra_error" : undefined,
            codeChanged: s.codeChanged,
            startedAt: i * 10,
            endedAt: i * 10 + 5,
            exitCode: s.failed ? 1 : 0,
            durationMs: 5,
            logPath: `runs/run-${i}.log`,
          }));
          const messages: TaskMessage[] = specs.map((_, i) => ({
            id: `msg-${i}`,
            role: "system",
            at: i * 10 + 5,
            text: `Run ${i} failed`,
            runId: `run-${i}`,
          }));
          const res = foldNoisyInfraFailuresForDigest(messages, runs);
          expect(res.filtered.length + res.foldedCount).toBe(messages.length);
          for (let i = 0; i < specs.length; i++) {
            if (specs[i]!.codeChanged || !specs[i]!.failed) {
              expect(res.filtered.some((m) => m.id === `msg-${i}`)).toBe(true);
            }
          }
        },
      ),
      pbtParams(),
    );
  });

  test("[9cd17e8db, e0df4dfa4, f84afec42, 6390304be, 0637d7884] buildTieredDiffForPrompt strict UTF-8 byte ceiling, summarizeTraceSteps normalization, and prompt/parser contracts", () => {
    // 1. buildTieredDiffForPrompt NEVER exceeds maxBytes even on multi-hunk + lockfile + CJK diffs
    const arbDiffSection = fc
      .record({
        kind: fc.constantFrom("src", "test", "lock"),
        name: arbShortId,
        hunkCount: fc.integer({ min: 1, max: 8 }),
        lineBody: fc.oneof(fc.stringMatching(/^[a-z0-9 ]{10,50}$/), fc.constant("中文改动内容🚀测试行".repeat(4))),
      })
      .map(({ kind, name, hunkCount, lineBody }) => {
        const filePath =
          kind === "lock" ? `${name}.min.js` : kind === "test" ? `tests/${name}.test.ts` : `src/${name}.ts`;
        const hunks = Array.from(
          { length: hunkCount },
          (_, h) => `@@ -${h * 10 + 1},2 +${h * 10 + 1},2 @@\n-${lineBody}\n+${lineBody} ${h}`,
        ).join("\n");
        return `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n${hunks}`;
      });

    fc.assert(
      fc.property(
        fc.array(arbDiffSection, { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 300, max: 4000 }),
        fc.boolean(),
        (sections, maxBytes, collapseLockfiles) => {
          const diffText = sections.join("\n");
          const res = buildTieredDiffForPrompt(diffText, maxBytes, { collapseLockfiles });
          expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(maxBytes);
          if (Buffer.byteLength(diffText, "utf8") <= maxBytes) {
            expect(res.text).toBe(diffText);
            expect(res.truncated).toBe(false);
          } else if (res.omittedFilesCount > 0 || res.collapsedLockfilesCount > 0) {
            expect(res.truncated).toBe(true);
          }
          expect(res.text.includes("\uFFFD")).toBe(false);
        },
      ),
      pbtParams({ numRuns: 80 }),
    );

    // 2. summarizeTraceSteps deduplicates absolute/relative/backslash paths and reports true editedFilesCount
    fc.assert(
      fc.property(fc.uniqueArray(arbSafeRelPath, { minLength: 1, maxLength: 10 }), (relPaths) => {
        const codeRoot = "/tmp/fake-wt";
        const events: RunTraceEvent[] = relPaths.flatMap((rel, i) => [
          {
            seq: i * 2 + 1,
            ts: i * 10,
            type: "tool.end" as const,
            turnIndex: 1,
            callId: `w-${i}-a`,
            toolName: "write_file",
            category: "write" as const,
            summary: rel,
            filesTouched: [`${codeRoot}/${rel}`, `./${rel.replaceAll("/", "\\")}`, rel, codeRoot],
          },
        ]);
        const summary = summarizeTraceSteps(events, codeRoot);
        expect(summary).toBeDefined();
        expect(summary!.editedFilesCount).toBe(relPaths.length);
        expect(summary!.editedFiles.length).toBe(relPaths.length);
        for (const f of summary!.editedFiles) {
          expect(f.startsWith("./")).toBe(false);
          expect(f.startsWith(codeRoot)).toBe(false);
          expect(f.includes("\\")).toBe(false);
        }
      }),
      pbtParams(),
    );

    // 3. buildTurnPromptWithMetrics language watermark, buildReviewPromptWithMetrics first-review/checks guard, buildDeliverySummaryPromptWithMetrics outcomes
    const promptProjDir = temps.makeTempDir("mgs-pbt-prompt-");
    fc.assert(
      fc.property(
        fc.constantFrom<OutputLanguage>("zh-CN", "en", "auto"),
        fc.option(fc.constantFrom<OutputLanguage>("zh-CN", "en", "auto"), { nil: undefined }),
        fc.boolean(),
        (outLang, syncedLang, checksMatch) => {
          const task = makeTask({
            latestChecks: {
              id: "chk-1",
              ranAt: 100,
              codeTreeHash: checksMatch ? "tree-cur" : "tree-old",
              allPassed: false,
              results: [
                {
                  id: "r1",
                  checkId: "c1",
                  name: "lint",
                  command: "bun lint",
                  passed: true,
                  outcome: "skipped",
                  skipped: true,
                  exitCode: null,
                  timedOut: false,
                  durationMs: 0,
                  outputPreview: "",
                  logPath: "checks/r1.log",
                  ranAt: 100,
                },
                {
                  id: "r2",
                  checkId: "c2",
                  name: "test",
                  command: "bun test",
                  passed: false,
                  outcome: "timed_out",
                  exitCode: null,
                  timedOut: true,
                  durationMs: 5000,
                  outputPreview: "timeout",
                  logPath: "checks/r2.log",
                  ranAt: 100,
                },
              ],
            },
          });

          const turnPrompt = buildTurnPromptWithMetrics({
            projectRoot: promptProjDir,
            codeRoot: promptProjDir,
            task,
            userText: "continue",
            mode: "auto",
            handoffMode: "native_resume",
            outputLanguage: outLang,
            cursor: {
              harness: "codex",
              model: "gpt-5",
              sessionId: "s1",
              lastSyncedAt: 10,
              lastDispatchId: "d1",
              healthy: true,
              lastSyncedMode: "auto",
              lastSyncedOutputLanguage: syncedLang,
            },
          });
          const sectionKeys = turnPrompt.sections.map((s) => s.key);
          if (syncedLang !== outLang) {
            expect(sectionKeys.includes("language_reminder") || sectionKeys.includes("mode_switch")).toBe(true);
          }

          const reviewPrompt = buildReviewPromptWithMetrics({
            projectRoot: promptProjDir,
            codeRoot: promptProjDir,
            task,
            diffText: "diff --git a/a.ts b/a.ts\n+1\n",
            changedFiles: ["a.ts"],
            baselineHead: "a".repeat(40),
            codeTreeHash: "tree-cur",
            outputLanguage: outLang,
          });
          expect(reviewPrompt.prompt).not.toContain("Recheck previous findings");
          const hasChecksSection = reviewPrompt.sections.some((s) => s.key === "checks_snapshot");
          expect(hasChecksSection).toBe(checksMatch);

          const delivPrompt = buildDeliverySummaryPromptWithMetrics({
            projectRoot: promptProjDir,
            codeRoot: promptProjDir,
            task,
            diffText: "diff --git a/a.ts b/a.ts\n+1\n",
            changedFiles: ["a.ts"],
            baselineHead: "a".repeat(40),
            codeTreeHash: "tree-cur",
            outputLanguage: outLang,
          });
          if (checksMatch) {
            expect(delivPrompt.prompt).toContain("skipped");
            expect(delivPrompt.prompt).toContain("timed_out");
          }
          expect(delivPrompt.truncatedSections).toEqual(
            delivPrompt.sections.filter((s) => s.truncated).map((s) => s.key),
          );
        },
      ),
      pbtParams(),
    );

    // 4. parseReviewReportFromReply never guesses pass/block from unstructured prose; parseDeliverySuggestionFromReply bounds output
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9 .,!?-]{5,80}$/).filter((s) => !/^verdict:/im.test(s)),
        (prose) => {
          const rep = parseReviewReportFromReply({
            replyText: `Looks great, PASS or BLOCK maybe? ${prose}`,
            reviewerHarness: "codex",
            reviewerModel: "gpt-5",
            reviewedCodeTreeHash: "a".repeat(40),
          });
          expect(rep.verdict).toBe("concern");
          expect((rep.findings ?? []).length).toBeLessThanOrEqual(32);

          const sug = parseDeliverySuggestionFromReply({
            replyText: `feat: ${prose}.\n- item one\n- item one\n- item two`,
          });
          if (sug) {
            expect(Array.from(sug.subject).length).toBeLessThanOrEqual(120);
            expect(/[\r\n]/.test(sug.subject)).toBe(false);
            expect(/[。\.]$/.test(sug.subject)).toBe(false);
          }
        },
      ),
      pbtParams(),
    );
  });

  test("[a6ba913f9, ee00eb02e, 9cd17e8db, 8aacbd062, 41b159192, 0637d7884] pricing honesty, acp quota delegation, log inference, and telemetry cacheHitRatio/cooldowns", () => {
    // 1. Pricing honesty & acp quota delegation
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{3,10}$/),
        fc.stringMatching(/^unknown-[a-z0-9]{4,12}$/),
        fc.integer({ min: 1, max: 50_000 }),
        fc.integer({ min: 1, max: 20_000 }),
        fc.option(fc.double({ min: 0, max: 10, noNaN: true }), { nil: undefined }),
        (provider, unknownModel, inTok, outTok, reportedCost) => {
          const qp = resolveQuotaPool("acp", `${provider}/${unknownModel}`);
          expect(qp.quotaPool).not.toBe("acp");
          expect(qp.quotaPool.length).toBeGreaterThan(0);

          const spec = resolveModelSpec("codex", unknownModel);
          expect(spec.source).toBe("fallback");
          expect(spec.input).toBe(0);
          expect(spec.output).toBe(0);
          expect(spec.contextWindow).toBeUndefined();

          const usage = {
            inputTokens: inTok,
            uncachedInputTokens: inTok,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: outTok,
            reasoningTokens: 0,
            totalTokens: inTok + outTok,
          };
          const cost = computeRunCost(usage, spec, "api", "openai", reportedCost);
          if (reportedCost !== undefined) {
            expect(cost.costSource).toBe("reported");
            expect(cost.equivalentCostUsd).toBe(Number(reportedCost.toFixed(6)));
          } else {
            expect(cost.costSource).toBe("unknown");
            expect(cost.apiCostUsd).toBe(0);
            expect(cost.equivalentCostUsd).toBe(0);
          }

          const subCost = computeRunCost(usage, resolveModelSpec("agy", "gemini-4-carbon"), "subscription", "google");
          expect(subCost.apiCostUsd).toBe(0);
          expect(subCost.equivalentCostUsd).toBeGreaterThan(0);
        },
      ),
      pbtParams(),
    );

    const carbonSpec = resolveModelSpec("agy", "gemini-4-carbon");
    expect(carbonSpec.source).toBe("builtin");
    expect(carbonSpec.input).toBe(2.0);
    expect(carbonSpec.output).toBe(12.0);
    expect(carbonSpec.contextWindow).toBe(1_000_000);

    // 2. inferRunMetricsFromRawLog never fabricates usage from plain text; parses ANSI-stripped "tokens used"
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9 \n]{0,120}$/).filter((s) => !/tokens used/i.test(s)),
        fc.integer({ min: 10, max: 500_000 }),
        (plainLog, tokCount) => {
          expect(inferRunMetricsFromRawLog(plainLog).usage).toBeUndefined();
          const withMarker = `${plainLog}\n\x1b[32mtokens used\x1b[0m\n${tokCount.toLocaleString("en-US")}\n`;
          const inferred = inferRunMetricsFromRawLog(withMarker);
          expect(inferred.usage?.totalTokens).toBe(tokCount);
          expect((inferred.usage?.inputTokens ?? 0) + (inferred.usage?.outputTokens ?? 0)).toBe(tokCount);
          expect(inferred.usageSource).toBe("estimated");
        },
      ),
      pbtParams(),
    );

    // 3. enrichAgentRunRecord uses effectiveModel over requested model
    const enriched = enrichAgentRunRecord({
      id: "r1",
      taskId: "task-abc123",
      action: "turn",
      harness: "agy",
      model: "unknown-requested-model",
      effectiveModel: "gemini-4-carbon",
      status: "succeeded",
      startedAt: 100,
      endedAt: 200,
      exitCode: 0,
      durationMs: 100,
      logPath: "runs/r1.log",
      usage: {
        inputTokens: 1000,
        uncachedInputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500,
        reasoningTokens: 0,
        totalTokens: 1500,
      },
    });
    expect(enriched.contextWindow).toBe(1_000_000);

    // 4. Telemetry paired cacheHitRatio in [0, 1] and modelFallback/rateLimited cooldown isolation
    const prevHub = process.env.MANGOSTEEN_HUB_DIR;
    const tempHub = temps.makeTempDir("mgs-pbt-telem-");
    process.env.MANGOSTEEN_HUB_DIR = tempHub;
    try {
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              status: fc.constantFrom("succeeded" as const, "failed" as const),
              rateLimited: fc.boolean(),
              modelFallback: fc.boolean(),
              modelUnavailable: fc.boolean(),
              inputTokens: fc.option(fc.integer({ min: 0, max: 10_000 }), { nil: undefined }),
              cacheReadTokens: fc.option(fc.integer({ min: 0, max: 20_000 }), { nil: undefined }),
            }),
            { minLength: 1, maxLength: 8 },
          ),
          (outcomes) => {
            clearModelCooldown();
            const now = Date.now();
            for (const o of outcomes) {
              recordModelRunOutcome({
                harness: "codex",
                model: "gpt-5",
                action: "turn",
                status: o.status,
                durationMs: 100,
                rateLimited: o.rateLimited,
                modelFallback: o.modelFallback,
                modelUnavailable: o.modelUnavailable,
                quotaPool: "openai",
                inputTokens: o.inputTokens,
                cacheReadTokens: o.cacheReadTokens,
                now,
              });
            }
            const summary = summarizeTelemetry(now);
            for (const entry of summary.entries) {
              if (entry.cacheHitRatio !== undefined) {
                expect(entry.cacheHitRatio).toBeGreaterThanOrEqual(0);
                expect(entry.cacheHitRatio).toBeLessThanOrEqual(1);
              }
            }
            // Isolated modelUnavailable cools model ONLY, not pool
            clearModelCooldown();
            recordModelRunOutcome({
              harness: "codex",
              model: "gpt-5",
              action: "turn",
              status: "failed",
              durationMs: 50,
              modelUnavailable: true,
              quotaPool: "openai",
              now,
            });
            expect(isModelCoolingDown("codex", "gpt-5", now)).toBe(true);
            expect(isQuotaPoolCoolingDown("openai", now)).toBe(false);
          },
        ),
        ioPbtParams({ numRuns: 10 }),
      );
    } finally {
      if (prevHub === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHub;
    }
  });

  test("[ca199031b, 41b159192, f83dabfba, 0637d7884, ec57898d5] routing effort/variant idempotence, rate-limit tail-scoping, discovery mergeModels, and HOME auto-register guard", () => {
    const agyModelInfo: DiscoveredModel = {
      id: "gemini-3-pro",
      label: "Gemini 3 Pro",
      tier: "sota",
      source: "detected",
      supportedEfforts: ["low", "medium", "high"],
      effortVariants: {
        low: "gemini-3-pro-low",
        medium: "gemini-3-pro-medium",
        high: "gemini-3-pro-high",
      },
    };
    const catalog: HarnessInfo[] = [
      {
        id: "agy",
        label: "AGY",
        subscription: "sub",
        installed: true,
        executable: "agy",
        models: [agyModelInfo],
        defaultModel: "gemini-3-pro",
        detectedAt: 1_700_000_000_000,
      },
      {
        id: "codex",
        label: "Codex",
        subscription: "sub",
        installed: true,
        executable: "codex",
        models: [{ id: "gpt-5", label: "GPT-5", tier: "sota", source: "detected" }],
        defaultModel: "gpt-5",
        detectedAt: 1_700_000_000_000,
      },
    ];

    fc.assert(
      fc.property(
        fc.constantFrom<ReasoningEffort>(...REASONING_EFFORTS),
        fc.constantFrom("low" as const, "medium" as const, "high" as const),
        (reqEffort, suffixEffort) => {
          // 1. resolveTargetVariant idempotence and suffix alignment
          const suffixed = resolveTargetVariant(
            { harness: "agy", model: `custom-model-${suffixEffort}`, reasoningEffort: reqEffort },
            [],
          );
          expect(suffixed.reasoningEffort).toBe(suffixEffort);
          expect(resolveTargetVariant(suffixed, [])).toEqual(suffixed);

          const mapped = resolveTargetVariant(
            { harness: "agy", model: `gemini-3-pro-${suffixEffort}`, reasoningEffort: reqEffort },
            catalog,
          );
          expect(mapped.model).toBe("gemini-3-pro");
          expect(resolveTargetVariant(mapped, catalog)).toEqual(mapped);

          // 2. resolveAgyVariant stays inside effortVariants
          const variant = resolveAgyVariant("gemini-3-pro", reqEffort, agyModelInfo);
          expect(Object.values(agyModelInfo.effortVariants!)).toContain(variant.model);

          // 3. clampEffortToModel returns member of supportedEfforts
          const clamped = clampEffortToModel(reqEffort, agyModelInfo);
          expect(agyModelInfo.supportedEfforts).toContain(clamped!);
        },
      ),
      pbtParams(),
    );

    // 4. classifyRateLimitOrQuotaError returns null on exitCode 0 and ignores > 4096 chars before tail
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), (noise) => {
        expect(classifyRateLimitOrQuotaError(`${noise} 429 rate limit quota exceeded`, 0)).toBeNull();
        const buried = `429 quota exceeded ${"a".repeat(4200)}`;
        expect(classifyRateLimitOrQuotaError(buried, 1)).toBeNull();
        expect(detectRateLimitOrQuotaError(buried, 1)).toBe(false);
        expect(classifyRateLimitOrQuotaError(`${"a".repeat(100)} 429 Too Many Requests`, 1)).not.toBeNull();
      }),
      pbtParams(),
    );

    // 5. pickRecommendedFailoverTarget never picks current target and prefers different quotaPool
    const failover = pickRecommendedFailoverTarget({
      current: { harness: "agy", model: "gemini-3-pro" },
      harnesses: catalog,
    });
    expect(failover).not.toBeNull();
    expect(failover!.harness).toBe("codex");

    // 6. mergeModels deduplicates and stamps exact source
    fc.assert(
      fc.property(
        fc.array(fc.oneof(arbShortId, fc.constant(""), fc.constant("   ")), { maxLength: 10 }),
        fc.constantFrom("detected" as const, "builtin" as const),
        (rawIds, source) => {
          const merged = mergeModels(rawIds, source);
          const ids = merged.map((m) => m.id);
          expect(new Set(ids).size).toBe(ids.length);
          for (const m of merged) {
            expect(m.source).toBe(source);
            expect(m.id).toBe(m.id.trim());
            expect(m.id.length).toBeGreaterThan(0);
          }
        },
      ),
      pbtParams(),
    );

    // 7. isAutoRegistrableProjectRoot rejects $HOME even with .git and .mangosteen/project.json
    const prevHome = process.env.HOME;
    const fakeHome = temps.makeTempDir("mgs-pbt-home-");
    fs.mkdirSync(path.join(fakeHome, ".git"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".mangosteen"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".mangosteen", "project.json"), "{}", "utf8");
    const subProj = path.join(fakeHome, "proj");
    fs.mkdirSync(path.join(subProj, ".git"), { recursive: true });
    process.env.HOME = fakeHome;
    try {
      expect(isAutoRegistrableProjectRoot(fakeHome)).toBe(false);
      expect(isAutoRegistrableProjectRoot(os.homedir())).toBe(false);
      expect(isAutoRegistrableProjectRoot(subProj)).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  test("[e54926f1e, 554ad36bc, 23291587f, 1e08c0bac, 2a3553c9e, 8aab52d4a, e0df4dfa4] Feishu Card 2.0 AST, WS card-frame dispatch, format/router/store & focusEpoch controller", async () => {
    // 1. Feishu Card 2.0 universal AST invariants
    fc.assert(
      fc.property(
        fc.constantFrom("confirm" as const, "submitting" as const, "succeeded" as const, "failed" as const),
        fc.boolean(),
        fc.boolean(),
        fc.stringMatching(/^[A-Za-z0-9 \n]{1,600}$/),
        fc.array(fc.stringMatching(/^[a-z]{5,12}$/), { minLength: 5, maxLength: 9 }),
        fc.stringMatching(/^[a-z]{3,10}\.ts$/),
        arbShortId,
        arbShortId,
        (phase, hasOriginRemote, mainDirty, commitMsg, pathParts, fileName, nodeName, repoName) => {
          const deliverCard: ChannelCardPayload = {
            type: "deliver",
            projectId: "proj-1",
            phase,
            mode: "merge",
            workspaceName: `[${nodeName}] ${repoName}`,
            taskId: "task-abc123",
            title: "Deliver",
            branch: "task/abc123",
            targetBranch: "main",
            commitMessage: commitMsg,
            filesChanged: 0,
            additions: 0,
            deletions: 0,
            mainDirty,
            mainDirtyFilesCount: mainDirty ? 2 : 0,
            hasOriginRemote,
            remoteProvider: "github",
            submittingTitle: phase === "submitting" ? "正在同步基线..." : undefined,
          };
          const renderedDeliver = renderFeishuCard(deliverCard);
          walkJsonNodes(renderedDeliver, (obj) => {
            // Card 2.0 NEVER uses legacy action_type on buttons
            if (obj.tag === "button") {
              expect("action_type" in obj).toBe(false);
            }
            if (obj.tag === "input" && obj.name === "commitMessage" && typeof obj.default_value === "string") {
              expect(/[\r\n]/.test(obj.default_value)).toBe(false);
              expect(obj.default_value.length).toBeLessThanOrEqual(500);
            }
            if (obj.tag === "column_set" && Array.isArray(obj.columns) && obj.columns.length > 1) {
              const allButtons = obj.columns.every(
                (col) =>
                  col &&
                  typeof col === "object" &&
                  Array.isArray((col as Record<string, unknown>).elements) &&
                  ((col as Record<string, unknown>).elements as Array<Record<string, unknown>>).every(
                    (el) => el.tag === "button",
                  ),
              );
              if (allButtons) {
                expect(obj.flex_mode).toBe("flow");
                expect(obj.columns.length).toBeLessThanOrEqual(3);
              }
            }
          });
          const deliverStr = JSON.stringify(renderedDeliver);
          if (!hasOriginRemote) {
            expect(deliverStr).not.toContain("改为推送并创建 PR");
            expect(deliverStr).not.toContain("建议改走「推送并创建 PR」");
          }
          if (phase === "submitting") {
            expect(renderedDeliver.header?.title.content).toBe("正在同步基线...");
          }
          if (phase !== "confirm") {
            expect(deliverStr).not.toContain("**变更**：");
          }

          // TasksCard never emits double brackets `[[` for `[node] repo` workspaceName
          const tasksCard = renderFeishuCard({
            type: "tasks",
            items: [
              {
                index: 1,
                projectId: "proj-1",
                taskId: "task-abc123",
                title: "Task",
                workspaceName: `[${nodeName}] ${repoName}`,
                status: "idle",
                isFocus: true,
                isRunning: false,
              },
            ],
          });
          expect(JSON.stringify(tasksCard)).not.toContain("[[");

          // DiffCard middle-shortens long paths <= 48 chars while preserving filename tail
          const deepPath = `${pathParts.join("\\")}\\${fileName}`;
          const diffCard = renderFeishuCard({
            type: "diff",
            projectId: "proj-1",
            workspaceName: repoName,
            taskId: "task-abc123",
            title: "Diff",
            branch: "task/abc123",
            filesChanged: 1,
            additions: 5,
            deletions: 1,
            files: [{ path: deepPath, status: "M", additions: 5, deletions: 1 }],
          });
          const diffJson = JSON.stringify(diffCard);
          expect(diffJson).toContain(fileName);
          expect(diffJson).not.toContain("\\\\");

          // Single-field ElicitationCard renders distinct field.title
          const elicitCard = renderFeishuCard({
            type: "elicitation",
            projectId: "proj-1",
            workspaceName: repoName,
            taskId: "task-abc123",
            title: "Ask",
            item: {
              elicitationId: "el-1",
              runId: "run-1",
              root: "/tmp/p",
              taskId: "task-abc123",
              action: "turn",
              harness: "codex",
              message: "Please choose an approach",
              requestedAt: 100,
              fields: [
                {
                  key: "choice",
                  kind: "single_select",
                  title: "Deployment Strategy",
                  required: true,
                  options: [
                    { value: "a", label: "Option A" },
                    { value: "b", label: "Option B" },
                  ],
                },
              ],
            },
          });
          expect(JSON.stringify(elicitCard)).toContain("**Deployment Strategy**");
        },
      ),
      pbtParams({ numRuns: 50 }),
    );

    // 2. enableCardFrameDispatch rewrites card->event in and event->card out, and cleans up on throw
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            msgId: fc.constantFrom("m1", "m2", "m3"),
            isCard: fc.boolean(),
            throws: fc.boolean(),
          }),
          { minLength: 1, maxLength: 10 },
        ),
        async (frames) => {
          const sentTypes: Array<{ id: string; type: string }> = [];
          const mockWs = {
            async handleEventData(data: { headers: Array<{ key: string; value: string }> }) {
              const id = data.headers.find((h) => h.key === "message_id")?.value ?? "";
              const type = data.headers.find((h) => h.key === "type")?.value ?? "";
              expect(type).toBe("event");
              const frame = frames.find((f) => f.msgId === id && f.throws);
              await mockWs.sendMessage({
                headers: [
                  { key: "message_id", value: id },
                  { key: "type", value: "event" },
                ],
              });
              if (frame?.throws) throw new Error("handler error");
            },
            async sendMessage(data: { headers: Array<{ key: string; value: string }> }) {
              const id = data.headers.find((h) => h.key === "message_id")?.value ?? "";
              const type = data.headers.find((h) => h.key === "type")?.value ?? "";
              sentTypes.push({ id, type });
            },
          };
          enableCardFrameDispatch(mockWs);

          for (const f of frames) {
            const origHeaders = [
              { key: "message_id", value: f.msgId },
              { key: "type", value: f.isCard ? "card" : "event" },
            ];
            try {
              await mockWs.handleEventData({ headers: origHeaders });
            } catch {
              // expected when throws=true
            }
            // Original input headers must NOT be mutated
            expect(origHeaders[1]!.value).toBe(f.isCard ? "card" : "event");
            const last = sentTypes.at(-1)!;
            expect(last.type).toBe(f.isCard ? "card" : "event");
          }

          // After all handlers settle (including throws), a plain sendMessage is never corrupted to "card"
          for (const id of ["m1", "m2", "m3"]) {
            await mockWs.sendMessage({
              headers: [
                { key: "message_id", value: id },
                { key: "type", value: "event" },
              ],
            });
            expect(sentTypes.at(-1)!.type).toBe("event");
          }
        },
      ),
      pbtParams({ numRuns: 30 }),
    );

    // 3. formatFeishuApiError never throws on arbitrary unknown inputs
    fc.assert(
      fc.property(fc.anything(), (err) => {
        const s = formatFeishuApiError(err);
        expect(typeof s).toBe("string");
      }),
      pbtParams(),
    );

    // 4. Channel markdown sanitization, chunking, natural delivery intent, slash router, store
    fc.assert(
      fc.property(
        arbSafeRelPath,
        arbMultilingualText,
        fc.integer({ min: 40, max: 300 }),
        (rel, body, maxChunk) => {
          const md = `[docs](https://example.com/a) and [code](file:///tmp/wt/${rel}:12) ${body}`;
          const sanitized = sanitizeMarkdownForFeishu(md, "/tmp/wt");
          expect(sanitized).toContain("[docs](https://example.com/a)");
          expect(sanitized).not.toContain("file:///tmp/wt");

          const chunks = splitMarkdownChunks(md, maxChunk);
          for (const c of chunks) {
            expect(c.length).toBeGreaterThan(0);
            expect(c.length).toBeLessThanOrEqual(maxChunk);
          }

          // Slash commands or >36 char prompts NEVER trigger natural delivery intent
          expect(detectNaturalDeliveryIntent(`/merge ${rel}`)).toBeNull();
          expect(detectNaturalDeliveryIntent("合并主干\n第二行")).toBeNull();
          expect(detectNaturalDeliveryIntent("a".repeat(37))).toBeNull();
        },
      ),
      pbtParams(),
    );

    fc.assert(
      fc.property(fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9 ]{0,22}[a-zA-Z0-9]$/), (arg) => {
        const rev = parseChannelText(`/review ${arg}`);
        expect(rev).toEqual({ type: "agent_slash", command: "review", text: `/review ${arg}` });
        const modRev = parseChannelText(`/model review ${arg}`);
        expect(modRev.type).toBe("model");
        if (modRev.type === "model") {
          expect(modRev.scope).toBe("review");
        }
        const closeFront = parseChannelText(`/close --force 2`);
        const closeBack = parseChannelText(`/close 2 --force`);
        expect(closeFront).toEqual(closeBack);
      }),
      pbtParams(),
    );

    fc.assert(
      fc.property(fc.anything(), arbShortId, (corruptJson, nodeId) => {
        expect(() => parseChannelState(corruptJson)).not.toThrow();
        const a = { root: "/tmp/p", taskId: "task-abc123" };
        const b = { root: "/tmp/p", taskId: "task-abc123", nodeId: "local" };
        expect(sameTaskRef(a, b)).toBe(true);
        expect(taskKey(a)).toBe(taskKey(b));
        if (nodeId !== "local") {
          const c = { root: "/tmp/p", taskId: "task-abc123", nodeId };
          expect(sameTaskRef(a, c)).toBe(false);
          expect(taskKey(a)).not.toBe(taskKey(c));
        }
      }),
      pbtParams(),
    );

    // 5. Controller stale unfocus card never clears a newer focused task
    {
      const stateFile = path.join(temps.makeTempDir("mgs-pbt-chan-"), "feishu.json");
      const store = createChannelStore(stateFile);
      const taskB = { root: "/tmp/p", taskId: "task-bbbbbb" };
      store.setFocus(taskB);
      const sent: unknown[] = [];
      const controller = createChannelController({
        store,
        send: async (msg) => {
          sent.push(msg);
          return "om_1";
        },
        general: { id: GENERAL_WORKSPACE_ID, name: "通用会话", root: "/tmp/p" },
        projects: () => [{ id: GENERAL_WORKSPACE_ID, name: "通用会话", root: "/tmp/p" }],
        defaultWorkspace: () => ({ id: GENERAL_WORKSPACE_ID, name: "通用会话", root: "/tmp/p" }),
        executor: { subscribe: () => () => {} } as never,
        onTaskUpdated: () => {},
        backend: { subscribe: () => () => {} } as never,
      });
      await controller.handleCardAction({
        chatId: "chat-1",
        messageId: "msg-old",
        action: { op: "unfocus", taskId: "task-aaaaaa" },
      });
      expect(store.state.focus?.taskId).toBe("task-bbbbbb");
      expect(sent.length).toBeGreaterThanOrEqual(0);
    }
  });

  test("[5970bb510] multi-node scoped projectId round-trip and normalizeWsCloseCode RFC6455 safety", () => {
    const arbRemoteNodeId = fc
      .stringMatching(/^[a-z0-9][a-z0-9-]{0,15}$/)
      .filter((s) => isValidRemoteNodeId(s));

    fc.assert(
      fc.property(
        arbRemoteNodeId,
        fc.stringMatching(/^[a-z0-9_-]{1,20}$/),
        (nodeId, localProjectId) => {
          const scoped = formatScopedProjectId(nodeId, localProjectId);
          expect(parseScopedProjectId(scoped)).toEqual({
            nodeId,
            localProjectId,
            isRemote: true,
          });
          expect(parseScopedProjectId(formatScopedProjectId("local", localProjectId))).toEqual({
            nodeId: "local",
            localProjectId,
            isRemote: false,
          });
        },
      ),
      pbtParams(),
    );

    fc.assert(
      fc.property(
        fc.oneof(fc.integer({ min: -100, max: 10_000 }), fc.double(), fc.constant(undefined)),
        (code) => {
          const out = normalizeWsCloseCode(code);
          expect(Number.isInteger(out)).toBe(true);
          expect([1004, 1005, 1006, 1015]).not.toContain(out);
          const inValidRange = out === 1000 || (out >= 1001 && out <= 1014) || (out >= 3000 && out <= 4999);
          expect(inValidRange).toBe(true);
        },
      ),
      pbtParams({ numRuns: 150 }),
    );
  });
});
