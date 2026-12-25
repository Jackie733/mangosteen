import { describe, expect, test } from "bun:test";
import type { RunTraceEvent } from "../../src/core/types.ts";
import { inferToolShape, resolveLiveReplyText } from "../../src/web/lib/toolShape.ts";
import { MAX_STREAM_TRACE_EVENTS, pipelinePhaseKey, SETTLED_RUN_TTL_MS, useStreamStore } from "../../src/web/stores/streamStore.ts";

describe("inferToolShape", () => {
  test("parses command tool with exitCode and last 5 lines truncation", () => {
    const output = Array.from({ length: 9 }, (_, i) => `line-${i + 1}`).join("\n") + "\n";
    const shape = inferToolShape({
      kind: "tool",
      category: "bash",
      toolName: "bash",
      title: "bun run typecheck",
      status: "error",
      detail: JSON.stringify({ command: "bun run typecheck" }),
      output,
      exitCode: 2,
    });
    expect(shape).toEqual({
      kind: "command",
      command: "bun run typecheck",
      exitCode: 2,
      tailLines: ["line-5", "line-6", "line-7", "line-8", "line-9"],
      totalOutputLines: 9,
      truncated: true,
    });
  });

  test("parses patch tool from JSON Target/Replacement or old_string/new_string", () => {
    const shape = inferToolShape({
      kind: "tool",
      category: "write",
      toolName: "edit_file",
      title: "src/foo.ts",
      status: "done",
      detail: JSON.stringify({
        Path: "src/foo.ts",
        Target: "const a = 1;\nconst b = 2;",
        Replacement: "const a = 10;\nconst b = 20;\nconst c = 30;",
      }),
      filesTouched: ["src/foo.ts"],
    });
    expect(shape.kind).toBe("patch");
    if (shape.kind === "patch") {
      expect(shape.filePath).toBe("src/foo.ts");
      expect(shape.additions).toBe(3);
      expect(shape.deletions).toBe(2);
      expect(shape.diffLines[0]).toEqual({ kind: "del", text: "-const a = 1;" });
      expect(shape.diffLines[2]).toEqual({ kind: "add", text: "+const a = 10;" });
    }
  });

  test("parses unified diff patch from tool detail/output", () => {
    const diff = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      " export const x = 1;",
      "-export const y = 2;",
      "+export const y = 3;",
      "+export const z = 4;",
    ].join("\n");
    const shape = inferToolShape({
      kind: "tool",
      category: "write",
      toolName: "apply_patch",
      title: "apply_patch",
      status: "done",
      detail: diff,
    });
    expect(shape.kind).toBe("patch");
    if (shape.kind === "patch") {
      expect(shape.filePath).toBe("src/a.ts");
      expect(shape.additions).toBe(2);
      expect(shape.deletions).toBe(1);
      expect(shape.diffLines.some((l) => l.kind === "hunk")).toBe(true);
    }
  });

  test("parses write tool with filePath and lineCount", () => {
    const shape = inferToolShape({
      kind: "tool",
      category: "write",
      toolName: "write_file",
      title: "src/new.ts",
      status: "done",
      detail: JSON.stringify({ path: "src/new.ts", content: "line1\nline2\nline3" }),
      filesTouched: ["src/new.ts"],
    });
    expect(shape).toEqual({
      kind: "write",
      filePath: "src/new.ts",
      lineCount: 3,
      preview: "line1\nline2\nline3",
    });
  });

  test("parses plan checklist tool", () => {
    const shape = inferToolShape({
      kind: "tool",
      category: "other",
      toolName: "update_steps",
      title: "update_steps",
      status: "done",
      detail: JSON.stringify({
        steps: [
          { title: "Read code", status: "done" },
          { title: "Patch bug", status: "in_progress" },
          { title: "Run tests", status: "pending" },
        ],
      }),
    });
    expect(shape).toEqual({
      kind: "plan",
      items: [
        { label: "Read code", status: "done" },
        { label: "Patch bug", status: "in_progress" },
        { label: "Run tests", status: "pending" },
      ],
    });
  });

  test("parses interactive question tools (AGY ask_question & Codex request_user_input)", () => {
    const agyShape = inferToolShape({
      kind: "tool",
      category: "other",
      toolName: "Run ask_question",
      title: "Run ask_question",
      status: "done",
      detail: JSON.stringify({
        questions: [
          {
            is_multi_select: false,
            question: "归档按钮放在哪里？",
            options: ["(Recommended) 顶部按钮旁", "底部工具栏"],
          },
          {
            is_multi_select: true,
            question: "顺手做哪些清理？",
            options: ["隐藏空项目", "保留快捷键"],
          },
        ],
      }),
      output: "1. 归档按钮放在哪里？：顶部按钮旁",
    });
    expect(agyShape).toEqual({
      kind: "question",
      questions: [
        {
          question: "归档按钮放在哪里？",
          options: [
            { label: "顶部按钮旁", recommended: true },
            { label: "底部工具栏" },
          ],
        },
        {
          question: "顺手做哪些清理？",
          multiSelect: true,
          options: [{ label: "隐藏空项目" }, { label: "保留快捷键" }],
        },
      ],
      answerSummary: "1. 归档按钮放在哪里？：顶部按钮旁",
    });

    const codexShape = inferToolShape({
      kind: "tool",
      category: "other",
      toolName: "request_user_input",
      title: "request_user_input",
      status: "running",
      detail: JSON.stringify({
        questions: [
          {
            id: "db",
            header: "数据库",
            question: "选择存储引擎",
            options: [{ label: "(Recommended) SQLite", description: "零配置本地文件" }],
          },
        ],
      }),
    });
    expect(codexShape).toEqual({
      kind: "question",
      questions: [
        {
          header: "数据库",
          question: "选择存储引擎",
          options: [{ label: "SQLite", description: "零配置本地文件", recommended: true }],
        },
      ],
    });
  });

  test("falls back to other for read/search/thinking steps", () => {
    expect(
      inferToolShape({
        kind: "tool",
        category: "read",
        toolName: "read_file",
        title: "README.md",
        status: "done",
      }),
    ).toEqual({ kind: "other" });
    expect(
      inferToolShape({
        kind: "thinking",
        title: "Analyzing",
        status: "done",
      }),
    ).toEqual({ kind: "other" });
  });
});

describe("resolveLiveReplyText", () => {
  test("hides brief pre-tool commentary once tool starts so live reply matches persisted reply", () => {
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 100, type: "assistant.message", turnIndex: 1, text: "我先看看配置文件。" },
      {
        seq: 2,
        ts: 110,
        type: "tool.start",
        turnIndex: 1,
        callId: "c1",
        toolName: "read_file",
        category: "read",
        summary: "read_file",
      },
    ];

    expect(
      resolveLiveReplyText(events, {
        text: "我先看看配置文件。\n\n已完成修改，测试全部通过。",
        segmentText: "已完成修改，测试全部通过。",
      }),
    ).toBe("已完成修改，测试全部通过。");
  });

  test("streams raw delta.text smoothly before any tool or assistant.message arrives", () => {
    expect(
      resolveLiveReplyText([], {
        text: "正在流式输出正文…",
        segmentText: "正在流式输出正文…",
      }),
    ).toBe("正在流式输出正文…");
  });

  test("retains substantial structured pre-tool answer and appends post-tool segment", () => {
    const substantial = "## 分析结果\n\n- 第 1 点问题\n- 第 2 点问题";
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 100, type: "assistant.message", turnIndex: 1, text: substantial },
      {
        seq: 2,
        ts: 110,
        type: "tool.start",
        turnIndex: 1,
        callId: "c1",
        toolName: "edit_file",
        category: "write",
        summary: "edit_file",
      },
    ];

    expect(
      resolveLiveReplyText(events, {
        text: `${substantial}\n\n已修复完毕。`,
        segmentText: "已修复完毕。",
      }),
    ).toBe(`${substantial}\n\n已修复完毕。`);
  });

  test("prefers untruncated tracked delta segments over bounded trace events and survives 400-event eviction", () => {
    const store = useStreamStore.getState();
    const runId = "run-untruncated-1";
    const taskId = "task-untruncated-1";
    const key = pipelinePhaseKey("proj-1", taskId);

    store.handleRunStarted(
      {
        id: runId,
        taskId,
        projectId: "proj-1",
        root: "/tmp/repo",
        action: "turn",
        harness: "codex",
        model: "gpt-6.2-sol",
        status: "running",
        startedAt: 1000,
        endedAt: null,
        exitCode: null,
        durationMs: 0,
        waitingElicitationCount: 0,
      },
      1000,
    );

    const longUntruncated = `## Section A\n\n${"A".repeat(400)}\n\nTAIL-UNTRUNCATED`;
    store.handleRunDelta(runId, "text", longUntruncated, 1010);
    // Simulate a truncated assistant.message trace event
    store.handleRunTrace(
      runId,
      { seq: 1, ts: 1020, type: "assistant.message", turnIndex: 1, text: "## Section A\n\nAAA...[truncated]", truncated: true },
      1020,
    );
    store.handleRunTrace(
      runId,
      { seq: 2, ts: 1030, type: "tool.start", turnIndex: 1, callId: "c1", toolName: "read_file", category: "read", summary: "read" },
      1030,
    );
    // Push enough subsequent trace events to force eviction of seq=1 past MAX_STREAM_TRACE_EVENTS.
    const totalPushed = MAX_STREAM_TRACE_EVENTS + 12;
    for (let seq = 3; seq <= totalPushed; seq++) {
      store.handleRunTrace(
        runId,
        { seq, ts: 1030 + seq, type: "raw.line", stream: "stdout", text: `log-${seq}` },
        1030 + seq,
      );
    }
    store.handleRunDelta(runId, "text", "Final summary after tool.", 5000);

    const delta = useStreamStore.getState().deltasByRun[runId];
    const traces = useStreamStore.getState().tracesByRun[runId] ?? [];
    // Confirm the original assistant.message (seq=1) was actually evicted from tracesByRun.
    expect(traces.length).toBe(MAX_STREAM_TRACE_EVENTS);
    expect(traces.some((ev) => ev.seq === 1)).toBe(false);
    expect(resolveLiveReplyText(traces, delta)).toBe(`${longUntruncated}\n\nFinal summary after tool.`);

    // Settled snapshot preserves full untruncated reply even after eviction and run.ended.
    store.handleRunEnded(runId, 2100, { projectId: "proj-1", taskId, status: "succeeded" });
    const settled = useStreamStore.getState().settledRunsByTask[key];
    expect(settled).toHaveLength(1);
    expect(settled![0]!.run.id).toBe(runId);
    expect(resolveLiveReplyText(useStreamStore.getState().tracesByRun[runId] ?? [], settled![0]!.delta)).toBe(
      `${longUntruncated}\n\nFinal summary after tool.`,
    );

    store.clearSettledRuns(key, [runId]);
    expect(useStreamStore.getState().settledRunsByTask[key]).toBeUndefined();
  });

  test("preserves hydrated paragraphs after mid-run reload when subsequent live boundary events arrive (deduped by seq)", () => {
    const store = useStreamStore.getState();
    const runId = "run-reload-1";

    // Simulate page reload mid-run: no prior deltasByRun entry; mergeRunTraces hydrates seq 1..3.
    const firstBlock = "## 调研结论\n\n- 已定位根因 A\n- 已定位根因 B";
    const secondBlock = "第二段补充说明，内容足够完整。";
    store.mergeRunTraces(runId, [
      { seq: 1, ts: 100, type: "assistant.message", turnIndex: 1, text: firstBlock },
      { seq: 2, ts: 110, type: "tool.start", turnIndex: 1, callId: "t1", toolName: "read_file", category: "read", summary: "read" },
      { seq: 3, ts: 120, type: "assistant.message", turnIndex: 1, text: secondBlock },
    ]);

    expect(
      resolveLiveReplyText(
        useStreamStore.getState().tracesByRun[runId] ?? [],
        useStreamStore.getState().deltasByRun[runId],
      ),
    ).toBe(`${firstBlock}\n\n${secondBlock}`);

    // Now a live delta + next assistant.message (seq=4) arrives after reload.
    const thirdBlock = "第三段最终总结。";
    store.handleRunDelta(runId, "text", thirdBlock, 130);
    store.handleRunTrace(runId, { seq: 4, ts: 140, type: "assistant.message", turnIndex: 1, text: thirdBlock }, 140);

    expect(
      resolveLiveReplyText(
        useStreamStore.getState().tracesByRun[runId] ?? [],
        useStreamStore.getState().deltasByRun[runId],
      ),
    ).toBe(`${firstBlock}\n\n${secondBlock}\n\n${thirdBlock}`);

    // Re-hydrating overlapping seq 1..4 must deduplicate cleanly without duplicating paragraphs.
    store.mergeRunTraces(runId, [
      { seq: 1, ts: 100, type: "assistant.message", turnIndex: 1, text: firstBlock },
      { seq: 2, ts: 110, type: "tool.start", turnIndex: 1, callId: "t1", toolName: "read_file", category: "read", summary: "read" },
      { seq: 3, ts: 120, type: "assistant.message", turnIndex: 1, text: secondBlock },
      { seq: 4, ts: 140, type: "assistant.message", turnIndex: 1, text: "第三段...[truncated]", truncated: true },
    ]);

    expect(
      resolveLiveReplyText(
        useStreamStore.getState().tracesByRun[runId] ?? [],
        useStreamStore.getState().deltasByRun[runId],
      ),
    ).toBe(`${firstBlock}\n\n${secondBlock}\n\n${thirdBlock}`);
  });

  test("keeps parent main-run settled snapshot when auto-heal starts, while skipping ephemeral retry snapshots", () => {
    const store = useStreamStore.getState();
    const taskId = "task-heal-parent";
    const key = pipelinePhaseKey("proj-heal", taskId);

    // 1. Ephemeral handshake retry run ends with ephemeral=true -> must NOT create a settled snapshot.
    store.handleRunStarted(
      {
        id: "run-handshake-fail",
        taskId,
        projectId: "proj-heal",
        root: "/tmp/repo",
        action: "turn",
        harness: "codex",
        model: "gpt-6.2-sol",
        status: "running",
        startedAt: 100,
        endedAt: null,
        exitCode: null,
        durationMs: 0,
        waitingElicitationCount: 0,
      },
      100,
    );
    store.handleRunEnded("run-handshake-fail", 120, {
      projectId: "proj-heal",
      taskId,
      status: "failed",
      ephemeral: true,
    });
    expect(useStreamStore.getState().settledRunsByTask[key]).toBeUndefined();

    // 2. Main turn succeeds and persists a reply -> creates a settled snapshot.
    store.handleRunStarted(
      {
        id: "run-main-1",
        taskId,
        projectId: "proj-heal",
        root: "/tmp/repo",
        action: "turn",
        harness: "codex",
        model: "gpt-6.2-sol",
        status: "running",
        startedAt: 200,
        endedAt: null,
        exitCode: null,
        durationMs: 0,
        waitingElicitationCount: 0,
      },
      200,
    );
    store.handleRunDelta("run-main-1", "text", "主程已完成代码改动，等待检查。", 210);
    store.handleRunEnded("run-main-1", 250, { projectId: "proj-heal", taskId, status: "succeeded" });
    expect(useStreamStore.getState().settledRunsByTask[key]?.map((s) => s.run.id)).toEqual(["run-main-1"]);

    // 3. Auto-heal child run starts with parentRunId="run-main-1" before task detail returns -> parent snapshot MUST stay!
    store.handleRunStarted(
      {
        id: "run-heal-1",
        taskId,
        projectId: "proj-heal",
        root: "/tmp/repo",
        action: "heal",
        harness: "codex",
        model: "gpt-6.2-sol",
        status: "running",
        startedAt: 300,
        endedAt: null,
        exitCode: null,
        durationMs: 0,
        waitingElicitationCount: 0,
        parentRunId: "run-main-1",
      } as Parameters<typeof store.handleRunStarted>[0],
      300,
    );

    const remaining = useStreamStore.getState().settledRunsByTask[key];
    expect(remaining).toHaveLength(1);
    expect(remaining![0]!.run.id).toBe("run-main-1");
    expect(resolveLiveReplyText([], remaining![0]!.delta)).toBe("主程已完成代码改动，等待检查。");

    store.handleRunEnded("run-heal-1", 350, { projectId: "proj-heal", taskId, status: "succeeded" });
    store.clearSettledRuns(key);
  });

  test("expires settled snapshots and releases traces globally across unselected background tasks", () => {
    const store = useStreamStore.getState();
    const bgKeys: string[] = [];

    for (let i = 1; i <= 10; i++) {
      const taskId = `bg-task-${i}`;
      const runId = `bg-run-${i}`;
      bgKeys.push(pipelinePhaseKey("proj-bg", taskId));
      store.handleRunStarted(
        {
          id: runId,
          taskId,
          projectId: "proj-bg",
          root: "/tmp/repo",
          action: "turn",
          harness: "codex",
          model: "gpt-6.2-sol",
          status: "running",
          startedAt: i * 100,
          endedAt: null,
          exitCode: null,
          durationMs: 0,
          waitingElicitationCount: 0,
        },
        i * 100,
      );
      store.handleRunDelta(runId, "text", `Background reply ${i}`, i * 100 + 5);
      store.handleRunTrace(runId, { seq: 1, ts: i * 100 + 10, type: "thinking", turnIndex: 1, text: `bg-${i}` }, i * 100 + 10);
      store.handleRunEnded(runId, i * 100 + 20, { projectId: "proj-bg", taskId, status: "succeeded" });
    }

    // All 10 background snapshots exist initially (none selected in UI).
    for (const k of bgKeys) {
      expect(useStreamStore.getState().settledRunsByTask[k]).toHaveLength(1);
    }

    // Advance past global SETTLED_RUN_TTL_MS -> all background snapshots expire and traces prune to 8.
    store.pruneExpiredSettledRuns(Date.now() + SETTLED_RUN_TTL_MS + 100);
    for (const k of bgKeys) {
      expect(useStreamStore.getState().settledRunsByTask[k]).toBeUndefined();
    }
    const traces = useStreamStore.getState().tracesByRun;
    expect(traces["bg-run-1"]).toBeUndefined();
    expect(traces["bg-run-2"]).toBeUndefined();
    expect(traces["bg-run-3"]).toBeDefined();
    expect(traces["bg-run-10"]).toBeDefined();
  });

  test("prunes completed tracesByRun to the latest 8 runs while preserving active and settled runs", () => {
    const store = useStreamStore.getState();
    const taskId = "task-prune-1";
    const key = pipelinePhaseKey("proj-prune", taskId);

    for (let i = 1; i <= 10; i++) {
      const id = `run-prune-${i}`;
      store.handleRunStarted(
        {
          id,
          taskId,
          projectId: "proj-prune",
          root: "/tmp/repo",
          action: "summarize",
          harness: "codex",
          model: "gpt-6.2-sol",
          status: "running",
          startedAt: i * 100,
          endedAt: null,
          exitCode: null,
          durationMs: 0,
          waitingElicitationCount: 0,
        },
        i * 100,
      );
      store.handleRunTrace(id, { seq: 1, ts: i * 100 + 10, type: "thinking", turnIndex: 1, text: `t-${i}` }, i * 100 + 10);
      store.handleRunEnded(id, i * 100 + 20, { projectId: "proj-prune", taskId });
    }

    const traces = useStreamStore.getState().tracesByRun;
    // Summarize runs never create settled snapshots
    expect(useStreamStore.getState().settledRunsByTask[key]).toBeUndefined();
    // Oldest two completed runs were pruned; newest 8 remain
    expect(traces["run-prune-1"]).toBeUndefined();
    expect(traces["run-prune-2"]).toBeUndefined();
    expect(traces["run-prune-3"]).toBeDefined();
    expect(traces["run-prune-10"]).toBeDefined();
  });
});
