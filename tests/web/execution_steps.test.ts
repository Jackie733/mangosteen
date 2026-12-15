import { describe, expect, test } from "bun:test";
import type { RunTraceEvent } from "../../src/core/types.ts";
import {
  buildProcessTimeline,
  buildStepSummaryLine,
  extractExecutionSteps,
  getStepCategoryLabel,
} from "../../src/web/components/mangosteen/ExecutionSteps.tsx";

describe("ExecutionSteps helpers", () => {
  test("extracts thinking and paired tool steps with durations, error state, and cleaned titles", () => {
    const events: RunTraceEvent[] = [
      {
        seq: 1,
        ts: 1000,
        type: "thinking",
        turnIndex: 1,
        text: "先查看侧边栏状态定义\n再检查测试断言",
      },
      {
        seq: 2,
        ts: 1100,
        type: "tool.start",
        turnIndex: 1,
        callId: "c1",
        toolName: "read_file",
        category: "read",
        summary: "读取 src/web/stores/uiStore.ts",
        inputText: '{"path":"src/web/stores/uiStore.ts"}',
        filesTouched: ["src/web/stores/uiStore.ts"],
      },
      {
        seq: 3,
        ts: 1350,
        type: "tool.end",
        turnIndex: 1,
        callId: "c1",
        toolName: "read_file",
        category: "read",
        summary: "读取 src/web/stores/uiStore.ts",
        output: "export const useUiStore = ...",
        isError: false,
      },
      {
        seq: 4,
        ts: 1400,
        type: "tool.start",
        turnIndex: 1,
        callId: "c2",
        toolName: "bash",
        category: "bash",
        summary: "bun run typecheck",
        inputText: "bun run typecheck",
      },
      {
        seq: 5,
        ts: 1900,
        type: "tool.end",
        turnIndex: 1,
        callId: "c2",
        toolName: "bash",
        category: "bash",
        summary: "bun run typecheck",
        output: "error TS2322",
        isError: true,
        exitCode: 2,
        durationMs: 500,
      },
      {
        seq: 6,
        ts: 2000,
        type: "tool.start",
        turnIndex: 2,
        callId: "c3",
        toolName: "edit_file",
        category: "write",
        summary: "编辑 hello.ts",
        filesTouched: ["hello.ts"],
      },
    ];

    const steps = extractExecutionSteps(events);
    expect(steps).toHaveLength(4);

    expect(steps[0]).toMatchObject({
      id: "thinking-1",
      kind: "thinking",
      title: "先查看侧边栏状态定义",
      status: "done",
      detail: "先查看侧边栏状态定义\n再检查测试断言",
    });
    expect(getStepCategoryLabel(steps[0]!)).toBe("思考");

    expect(steps[1]).toMatchObject({
      id: "c1",
      kind: "tool",
      category: "read",
      title: "src/web/stores/uiStore.ts",
      status: "done",
      durationMs: 250,
      output: "export const useUiStore = ...",
    });
    expect(getStepCategoryLabel(steps[1]!)).toBe("读取");

    expect(steps[2]).toMatchObject({
      id: "c2",
      kind: "tool",
      category: "bash",
      title: "bun run typecheck",
      status: "error",
      exitCode: 2,
      durationMs: 500,
    });
    expect(getStepCategoryLabel(steps[2]!)).toBe("命令");

    expect(steps[3]).toMatchObject({
      id: "c3",
      kind: "tool",
      category: "write",
      title: "hello.ts",
      status: "running",
    });
  });

  test("appends only unflushed live thinking without duplicating flushed thinking trace events", () => {
    const flushed: RunTraceEvent[] = [
      {
        seq: 1,
        ts: 1000,
        type: "thinking",
        turnIndex: 1,
        text: "第一段思考完成",
      },
    ];

    // Exact match -> no duplicate live-thinking row
    const noDup = extractExecutionSteps(flushed, "第一段思考完成");
    expect(noDup.map((s) => s.id)).toEqual(["thinking-1"]);

    // Trailing new live thinking -> appends only the new trailing segment
    const withTrailing = extractExecutionSteps(flushed, "第一段思考完成\n第二段正在思考中");
    expect(withTrailing).toHaveLength(2);
    expect(withTrailing[1]).toMatchObject({
      id: "live-thinking",
      kind: "thinking",
      status: "running",
      title: "第二段正在思考中",
      detail: "第二段正在思考中",
    });

    // No flushed thinking yet -> shows live thinking row
    const onlyLive = extractExecutionSteps([], "正在分析代码结构");
    expect(onlyLive).toHaveLength(1);
    expect(onlyLive[0]).toMatchObject({
      id: "live-thinking",
      kind: "thinking",
      status: "running",
      title: "正在分析代码结构",
    });
  });

  test("builds concise step summary line", () => {
    expect(
      buildStepSummaryLine({
        thinkingMs: 2600,
        readFiles: 3,
        editedFiles: ["a.ts", "b.ts"],
        commandsRun: 2,
        commandsFailed: 0,
        totalTools: 6,
      }),
    ).toBe("思考 3s · 读取 3 个文件 · 编辑 a.ts、b.ts · 运行 2 条命令 ✓");
  });

  test("builds Route A process timeline with commentary, consecutive read grouping, and subagent nesting", () => {
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "thinking", turnIndex: 1, text: "先分析模块边界", durationMs: 2200 },
      { seq: 2, ts: 1100, type: "assistant.message", turnIndex: 1, text: "我先核对两个核心文件。" },
      { seq: 3, ts: 1200, type: "tool.start", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 a.ts" },
      { seq: 4, ts: 1300, type: "tool.end", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 a.ts", durationMs: 100 },
      { seq: 5, ts: 1350, type: "tool.start", turnIndex: 1, callId: "r2", toolName: "grep", category: "search", summary: "搜索 rewind" },
      { seq: 6, ts: 1450, type: "tool.end", turnIndex: 1, callId: "r2", toolName: "grep", category: "search", summary: "搜索 rewind", durationMs: 100 },
      { seq: 7, ts: 1500, type: "tool.start", turnIndex: 1, callId: "sub1", toolName: "invoke_subagent", category: "subagent", summary: "代码调研子代理" },
      { seq: 8, ts: 1550, type: "tool.start", turnIndex: 1, callId: "child1", parentCallId: "sub1", toolName: "read_file", category: "read", summary: "读取 nested.ts" },
      { seq: 9, ts: 1600, type: "tool.end", turnIndex: 1, callId: "child1", parentCallId: "sub1", toolName: "read_file", category: "read", summary: "读取 nested.ts", durationMs: 50 },
      { seq: 10, ts: 1700, type: "tool.end", turnIndex: 1, callId: "sub1", toolName: "invoke_subagent", category: "subagent", summary: "代码调研子代理", durationMs: 200 },
      { seq: 11, ts: 1800, type: "tool.start", turnIndex: 1, callId: "w1", toolName: "edit_file", category: "write", summary: "编辑 a.ts", filesTouched: ["a.ts"] },
      { seq: 12, ts: 1900, type: "tool.end", turnIndex: 1, callId: "w1", toolName: "edit_file", category: "write", summary: "编辑 a.ts", filesTouched: ["a.ts"], durationMs: 100 },
    ];

    const timeline = buildProcessTimeline(events);
    expect(timeline.map((n) => n.kind)).toEqual([
      "thinking",
      "commentary",
      "explore_group",
      "tool",
      "tool",
    ]);
    const explore = timeline[2]!;
    expect(explore.kind).toBe("explore_group");
    if (explore.kind === "explore_group") {
      expect(explore.steps.map((s) => s.id)).toEqual(["r1", "r2"]);
      expect(explore.durationMs).toBe(200);
    }
    const subNode = timeline[3]!;
    expect(subNode.kind).toBe("tool");
    if (subNode.kind === "tool") {
      expect(subNode.step.id).toBe("sub1");
      expect(subNode.children.map((c) => c.id)).toEqual(["child1"]);
    }
  });

  test("preserves chronological seq order when commentary precedes subsequent thinking", () => {
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "assistant.message", turnIndex: 1, text: "先说明第一步思路。" },
      { seq: 2, ts: 1100, type: "thinking", turnIndex: 1, text: "进一步思考边界条件", durationMs: 900 },
      { seq: 3, ts: 1200, type: "tool.start", turnIndex: 1, callId: "t1", toolName: "edit_file", category: "write", summary: "编辑 app.ts" },
      { seq: 4, ts: 1300, type: "tool.end", turnIndex: 1, callId: "t1", toolName: "edit_file", category: "write", summary: "编辑 app.ts", durationMs: 100 },
    ];

    const timeline = buildProcessTimeline(events);
    expect(timeline.map((n) => n.kind)).toEqual(["commentary", "thinking", "tool"]);
  });
});
