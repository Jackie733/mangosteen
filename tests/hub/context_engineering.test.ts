import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  createTask,
  initProject,
  readTaskState,
  saveTaskPlan,
  taskRunsDir,
  upsertTaskRun,
} from "../../src/core/engine.ts";
import type { ProviderSessionCursor, RunTraceEvent } from "../../src/core/types.ts";
import {
  buildHotBriefEntries,
  buildLivingHandoffMarkdown,
  foldNoisyInfraFailuresForDigest,
  mergeCompactedFileOps,
  resolveWorkingSetFileOps,
} from "../../src/hub/context_brief.ts";
import { buildTurnPromptWithMetrics } from "../../src/hub/prompt.ts";

const tempDirs: string[] = [];

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-ctx-eng-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "index.ts"), "export const a = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("Context Engineering Best Practices (Phase 2)", () => {
  test("5th watermark lastSyncedBaseBranchHead prevents repeated [Upstream Base Advanced] & eliminates redundant [Language] on native_resume", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { privacyMode: "local" });
    const created = await createTask(repo, { title: "Watermark test", mode: "auto" });
    const task = readTaskState(repo, created.id);

    const baseCursor: ProviderSessionCursor = {
      harness: "agy",
      model: "gemini-4-neon",
      sessionId: "sess-1",
      lastSyncedAt: Date.now(),
      lastSyncedMode: "auto",
      lastSyncedOutputLanguage: "zh-CN",
      lastDispatchId: "run-0",
      healthy: true,
    };

    // Turn 1: main advanced to sha-11111111, cursor has no lastSyncedBaseBranchHead yet -> injects drift once
    const turn1 = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task,
      userText: "继续",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: baseCursor,
      outputLanguage: "zh-CN",
      upstreamDrift: {
        baseBranch: "main",
        behindCommits: 2,
        changedFiles: ["src/core/engine.ts"],
        currentBaseBranchHead: "sha-11111111",
      },
    });
    expect(turn1.prompt).toContain("[Upstream Base Advanced]");
    expect(turn1.prompt).not.toContain("[Language]");

    // Turn 2: cursor now records lastSyncedBaseBranchHead === "sha-11111111" -> 0 bytes redundant wrapper!
    const turn2 = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task,
      userText: "继续",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: { ...baseCursor, lastSyncedBaseBranchHead: "sha-11111111" },
      outputLanguage: "zh-CN",
      upstreamDrift: {
        baseBranch: "main",
        behindCommits: 2,
        changedFiles: ["src/core/engine.ts"],
        currentBaseBranchHead: "sha-11111111",
      },
    });
    expect(turn2.prompt).toBe("继续");
    expect(turn2.prompt).not.toContain("[Upstream Base Advanced]");
    expect(turn2.prompt).not.toContain("[Language]");

    // Turn 3: main advances further to sha-22222222 -> injects again
    const turn3 = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task,
      userText: "再看下",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: { ...baseCursor, lastSyncedBaseBranchHead: "sha-11111111" },
      outputLanguage: "zh-CN",
      upstreamDrift: {
        baseBranch: "main",
        behindCommits: 3,
        changedFiles: ["src/core/engine.ts", "src/hub/executor.ts"],
        currentBaseBranchHead: "sha-22222222",
      },
    });
    expect(turn3.prompt).toContain("[Upstream Base Advanced]");

    // Turn 4: native_resume with @mentions & unchanged language -> NO redundant [Language]
    const turn4 = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task,
      userText: "检查 index.ts",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: { ...baseCursor, lastSyncedBaseBranchHead: "sha-22222222" },
      outputLanguage: "zh-CN",
      mentions: [{ path: "index.ts" }],
    });
    expect(turn4.prompt).toContain("### Referenced Files");
    expect(turn4.prompt).not.toContain("[Language]");

    // Turn 5: outputLanguage changes zh-CN -> en -> MUST inject [Language Updated]
    const turn5 = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task,
      userText: "continue",
      mode: "auto",
      handoffMode: "native_resume",
      cursor: { ...baseCursor, lastSyncedBaseBranchHead: "sha-22222222" },
      outputLanguage: "en",
    });
    expect(turn5.prompt).toContain("[Language Updated]");
  });

  test("orders hot brief sections monotonically from static to volatile for KV-Cache prefix stability and injects Explored Working Set on fresh_handoff", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { privacyMode: "local" });
    const created = await createTask(repo, { title: "KV Cache prefix test", mode: "plan" });
    await saveTaskPlan(repo, created.id, "# Plan\n- Inspect src/hub/executor.ts\n");

    await appendTaskMessage(repo, created.id, { role: "user", text: "请先调研 executor 架构" });
    const runId = "run-plan-explore";
    await upsertTaskRun(repo, created.id, {
      id: runId,
      taskId: created.id,
      action: "plan",
      harness: "agy",
      model: "gemini-4-neon",
      status: "succeeded",
      startedAt: Date.now() - 2000,
      endedAt: Date.now() - 1000,
      exitCode: 0,
      durationMs: 1000,
      logPath: `runs/${runId}.log`,
      tracePath: `runs/${runId}.events.jsonl`,
    });
    const traceEvents: RunTraceEvent[] = [
      {
        seq: 1,
        ts: Date.now() - 1500,
        type: "tool.start",
        turnIndex: 1,
        callId: "c1",
        toolName: "read_file",
        category: "read",
        summary: "src/hub/executor.ts",
        filesTouched: ["src/hub/executor.ts", "src/hub/prompt.ts"],
      },
    ];
    fs.mkdirSync(taskRunsDir(repo, created.id), { recursive: true });
    fs.writeFileSync(
      path.join(taskRunsDir(repo, created.id), `${runId}.events.jsonl`),
      traceEvents.map((e) => JSON.stringify(e)).join("\n") + "\n",
      "utf8",
    );
    await appendTaskMessage(repo, created.id, {
      role: "assistant",
      text: "已完成架构分析，关键入口在 src/hub/executor.ts。",
      runId,
    });

    const task = readTaskState(repo, created.id);
    const entries = buildHotBriefEntries({
      projectRoot: repo,
      task,
      handoffMode: "fresh_handoff",
      workspace: {
        branch: "task/test",
        baseBranch: "main",
        changedFiles: [],
      },
    });
    const keys = entries.map((e) => e.key);
    expect(keys.indexOf("original_request")).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf("plan")).toBeGreaterThan(keys.indexOf("original_request"));
    expect(keys.indexOf("compacted_and_working_set")).toBeGreaterThan(keys.indexOf("plan"));
    expect(keys.indexOf("workspace_status")).toBeGreaterThan(keys.indexOf("compacted_and_working_set"));
    expect(keys.indexOf("prior_context")).toBeGreaterThan(keys.indexOf("workspace_status"));

    const workingSetEntry = entries.find((e) => e.key === "compacted_and_working_set")!;
    expect(workingSetEntry.text).toContain("Explored & Modified Working Set");
    expect(workingSetEntry.text).toContain("src/hub/executor.ts");
    expect(workingSetEntry.text).toContain("src/hub/prompt.ts");
    expect(Buffer.byteLength(workingSetEntry.text, "utf8")).toBeLessThanOrEqual(640);
  });

  test("folds noisy rate_limit/infra_error failures so they do not displace earlier substantive turns in fresh_handoff", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { privacyMode: "local" });
    const created = await createTask(repo, { title: "Noise folding test", mode: "auto" });

    await appendTaskMessage(repo, created.id, { role: "user", text: "第一步：决定采用 LRU 策略" });
    await appendTaskMessage(repo, created.id, { role: "assistant", text: "核心结论：使用 maxIdle=2 的 LRU 池。" });

    // Append 3 consecutive rate-limit failures
    for (let i = 1; i <= 3; i++) {
      const rid = `run-fail-${i}`;
      await upsertTaskRun(repo, created.id, {
        id: rid,
        taskId: created.id,
        action: "turn",
        harness: "agy",
        model: "gemini-4-neon",
        status: "failed",
        failureCategory: i === 2 ? "infra_error" : "rate_limit",
        startedAt: Date.now() - 5000 + i * 100,
        endedAt: Date.now() - 4900 + i * 100,
        exitCode: 1,
        durationMs: 100,
        logPath: `runs/${rid}.log`,
        codeChanged: false,
      });
      await appendTaskMessage(repo, created.id, { role: "user", text: `重试 ${i}` });
      await appendTaskMessage(repo, created.id, {
        role: "assistant",
        text: "触发模型限流（429）",
        runId: rid,
      });
    }

    const task = readTaskState(repo, created.id);
    const folded = foldNoisyInfraFailuresForDigest(task.messages, task.runs);
    expect(folded.foldedCount).toBe(3);
    expect(folded.filtered.some((m) => m.text.includes("核心结论：使用 maxIdle=2 的 LRU 池"))).toBe(true);
    expect(folded.filtered.some((m) => m.text.includes("触发模型限流（429）"))).toBe(false);

    const built = buildTurnPromptWithMetrics({
      projectRoot: repo,
      codeRoot: repo,
      task,
      userText: "现在可以继续实现了",
      mode: "auto",
      handoffMode: "fresh_handoff",
    });
    expect(built.prompt).toContain("核心结论：使用 maxIdle=2 的 LRU 池");
    expect(built.prompt).toContain("3 transient infra/rate-limit failure(s) omitted");
  });

  test("Slice 2.3: resolves persisted compactedFiles in O(1) without scanning trace JSONL and appends recent command outcomes to handoff.md", async () => {
    const repo = makeTempGitRepo();
    await initProject(repo, { privacyMode: "local" });
    const created = await createTask(repo, { title: "O(1) working set test", mode: "auto" });
    const merged = mergeCompactedFileOps(null, {
      modified: ["src/hub/executor.ts"],
      read: ["src/hub/prompt.ts", "src/hub/executor.ts"],
    });
    expect(merged.modified).toEqual(["src/hub/executor.ts"]);
    expect(merged.read).toEqual(["src/hub/prompt.ts"]);

    // Even if a noisy trace file sits on disk, resolveWorkingSetFileOps uses persisted compactedFiles in O(1).
    fs.mkdirSync(taskRunsDir(repo, created.id), { recursive: true });
    fs.writeFileSync(
      path.join(taskRunsDir(repo, created.id), "run-should-not-read.events.jsonl"),
      JSON.stringify({ type: "tool.end", category: "write", filesTouched: ["src/disk_only.ts"] }) + "\n",
      "utf8",
    );
    const resolved = resolveWorkingSetFileOps(repo, created.id, merged);
    expect(resolved.modified).toEqual(["src/hub/executor.ts"]);
    expect(resolved.read).toEqual(["src/hub/prompt.ts"]);

    const task = readTaskState(repo, created.id);
    const handoffMd = buildLivingHandoffMarkdown({
      projectRoot: repo,
      task,
      recentCommands: [
        { command: "bun run typecheck", exitCode: 0, failed: false },
        { command: "bun test tests/hub/worker_pool.test.ts", exitCode: 1, failed: true, errorTail: "Expected 2, got 1" },
      ],
    });
    expect(handoffMd).toContain("## 3. 近期进展");
    expect(handoffMd).toContain("### 近期命令结果");
    expect(handoffMd).toContain("[OK] `bun run typecheck`");
    expect(handoffMd).toContain("[FAIL exit=1] `bun test tests/hub/worker_pool.test.ts` — Expected 2, got 1");
    // Timestamp footer moved to bottom for prefix stability.
    expect(handoffMd.split("\n")[1]).not.toContain("_Updated:");
    expect(handoffMd).toContain("\n_Updated:");
  });
});
