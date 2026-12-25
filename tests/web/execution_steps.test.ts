import { describe, expect, test } from "bun:test";
import {
  createReplySegmentTracker,
  isFallbackCommentaryReply,
  matchRenderedProsePrefix,
  partitionTraceAssistantMessages,
} from "../../src/core/reply_segments.ts";
import { validateMessageBlocks } from "../../src/core/validate.ts";
import type { RunTraceEvent } from "../../src/core/types.ts";
import { buildMessageTimelineBlocks, summarizeTraceSteps } from "../../src/hub/prompt.ts";
import {
  buildExecutionBlocks,
  buildProcessTimeline,
  buildStepSummaryLine,
  computeTraceSeqGapSignature,
  deriveLiveStepLabel,
  deriveLiveTimelineActivity,
  extractExecutionSteps,
  extractRenderedProseTexts,
  extractSubstantialProseTexts,
  flattenTimelineSteps,
  formatShortFileLabels,
  getStepCategoryLabel,
  selectVisibleTimelineEntries,
  summarizeTimelineNodes,
} from "../../src/web/components/mangosteen/ExecutionSteps.tsx";
import { resolveTrailingLiveText, stripRenderedProsePrefix } from "../../src/web/lib/toolShape.ts";
import {
  computeRepoFileWindow,
  REPO_FILE_LINE_WINDOW,
  REPO_FILE_MAX_RENDERED_LINES,
} from "../../src/web/components/mangosteen/RepoFilePreview.tsx";
import { MAX_STREAM_TRACE_EVENTS, useStreamStore } from "../../src/web/stores/streamStore.ts";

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

  test("merges alternating thinking + read exploration cycles into one explore_group while keeping live thinking visible", () => {
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "thinking", turnIndex: 1, text: "分析模块 A", durationMs: 2000 },
      { seq: 2, ts: 1100, type: "tool.start", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 a.ts" },
      { seq: 3, ts: 1200, type: "tool.end", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 a.ts", durationMs: 100 },
      { seq: 4, ts: 1300, type: "thinking", turnIndex: 1, text: "继续分析模块 B", durationMs: 3000 },
      { seq: 5, ts: 1400, type: "tool.start", turnIndex: 1, callId: "r2", toolName: "read_file", category: "read", summary: "读取 b.ts" },
      { seq: 6, ts: 1500, type: "tool.end", turnIndex: 1, callId: "r2", toolName: "read_file", category: "read", summary: "读取 b.ts", durationMs: 150 },
    ];

    const timeline = buildProcessTimeline(events, "分析模块 A\n继续分析模块 B\n正在综合设计方案");
    expect(timeline.map((n) => n.kind)).toEqual(["explore_group", "thinking"]);
    const group = timeline[0]!;
    if (group.kind === "explore_group") {
      expect(group.steps.map((s) => s.id)).toEqual(["r1", "r2"]);
      expect(group.thinkingCount).toBe(2);
      expect(group.thinkingMs).toBe(5000);
      expect(group.items.map((it) => it.kind)).toEqual(["thinking", "tool", "thinking", "tool"]);
    }
    const liveNode = timeline[1]!;
    if (liveNode.kind === "thinking") {
      expect(liveNode.status).toBe("running");
      expect(liveNode.text).toBe("正在综合设计方案");
    }
    expect(deriveLiveTimelineActivity(timeline, false)).toBe("正在综合设计方案");
    expect(deriveLiveStepLabel(timeline, extractExecutionSteps(events, "分析模块 A\n继续分析模块 B\n正在综合设计方案"), false)).toBe(
      "正在综合设计方案",
    );
  });

  test("derives live collapsed header step label for running tools, parallel tools, thinking, and streaming reply", () => {
    const editEvents: RunTraceEvent[] = [
      {
        seq: 1,
        ts: 1000,
        type: "tool.start",
        turnIndex: 1,
        callId: "w1",
        toolName: "edit_file",
        category: "write",
        summary: "编辑 src/router.ts",
      },
    ];
    expect(
      deriveLiveStepLabel(buildProcessTimeline(editEvents), extractExecutionSteps(editEvents), false),
    ).toBe("编辑 src/router.ts");

    const parallelEvents: RunTraceEvent[] = [
      ...editEvents,
      {
        seq: 2,
        ts: 1100,
        type: "tool.start",
        turnIndex: 1,
        callId: "r1",
        toolName: "read_file",
        category: "read",
        summary: "读取 src/web/App.tsx",
      },
    ];
    expect(
      deriveLiveStepLabel(buildProcessTimeline(parallelEvents), extractExecutionSteps(parallelEvents), false),
    ).toBe("读取 src/web/App.tsx (+1)");

    const askEvents: RunTraceEvent[] = [
      {
        seq: 1,
        ts: 1000,
        type: "tool.start",
        turnIndex: 1,
        callId: "ask1",
        toolName: "ask_user_question",
        category: "other",
        summary: "确认部署目标",
      },
    ];
    expect(
      deriveLiveStepLabel(buildProcessTimeline(askEvents), extractExecutionSteps(askEvents), false),
    ).toBe("等待回答 · 确认部署目标");

    const thinkingText = "第一步分析\n**检查路由隔离**\n---";
    expect(
      deriveLiveStepLabel(
        buildProcessTimeline([], thinkingText),
        extractExecutionSteps([], thinkingText),
        false,
      ),
    ).toBe("检查路由隔离");

    const doneEvents: RunTraceEvent[] = [
      ...editEvents,
      {
        seq: 2,
        ts: 1200,
        type: "tool.end",
        turnIndex: 1,
        callId: "w1",
        toolName: "edit_file",
        category: "write",
        summary: "编辑 src/router.ts",
        durationMs: 200,
      },
    ];
    expect(
      deriveLiveStepLabel(buildProcessTimeline(doneEvents), extractExecutionSteps(doneEvents), true),
    ).toBe("生成回复…");
    expect(
      deriveLiveStepLabel(buildProcessTimeline(doneEvents), extractExecutionSteps(doneEvents), false),
    ).toBe("编辑 src/router.ts");
    expect(deriveLiveStepLabel([], [], false)).toBeNull();

    // F-2: Pre-tool prose before a completed tool must NOT trick live phase into "生成回复…"
    // and keeps the last completed tool step in the header during post-tool gaps.
    const preToolProseEvents: RunTraceEvent[] = [
      { seq: 1, ts: 900, type: "assistant.message", turnIndex: 1, text: "先分析一下核心路由。" },
      ...doneEvents.map((ev, idx) => ({ ...ev, seq: idx + 2 })),
    ];
    expect(
      deriveLiveStepLabel(
        buildProcessTimeline(preToolProseEvents),
        extractExecutionSteps(preToolProseEvents),
        Boolean(resolveTrailingLiveText(preToolProseEvents)),
      ),
    ).toBe("编辑 src/router.ts");

    // F-2: Parallel tools finishing out of start order (A starts -> B starts -> B ends -> A ends)
    // must keep showing A while A runs, and retain A (latest tool.end seq) once A finishes instead of jumping back to B.
    const parallelOutOfOrderBase: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "tool.start", turnIndex: 1, callId: "a1", toolName: "read_file", category: "read", summary: "读取 src/alpha.ts" },
      { seq: 2, ts: 1050, type: "tool.start", turnIndex: 1, callId: "b1", toolName: "read_file", category: "read", summary: "读取 src/beta.ts" },
      { seq: 3, ts: 1100, type: "tool.end", turnIndex: 1, callId: "b1", toolName: "read_file", category: "read", summary: "读取 src/beta.ts", durationMs: 50 },
    ];
    expect(
      deriveLiveStepLabel(
        buildProcessTimeline(parallelOutOfOrderBase),
        flattenTimelineSteps(buildProcessTimeline(parallelOutOfOrderBase)),
        false,
      ),
    ).toBe("读取 src/alpha.ts");

    const parallelOutOfOrderDone: RunTraceEvent[] = [
      ...parallelOutOfOrderBase,
      { seq: 4, ts: 1200, type: "tool.end", turnIndex: 1, callId: "a1", toolName: "read_file", category: "read", summary: "读取 src/alpha.ts", durationMs: 200 },
    ];
    const doneParallelTimeline = buildProcessTimeline(parallelOutOfOrderDone);
    expect(
      deriveLiveStepLabel(doneParallelTimeline, flattenTimelineSteps(doneParallelTimeline), false),
    ).toBe("读取 src/alpha.ts");
    expect(deriveLiveTimelineActivity(doneParallelTimeline, false)).toBe("读取 src/alpha.ts");

    // F-2: Parallel tools split across commentary (A starts -> commentary -> B starts -> B ends while A runs -> A ends)
    const splitParallelRunning: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "tool.start", turnIndex: 1, callId: "a1", toolName: "bash", category: "bash", summary: "git remote -v" },
      { seq: 2, ts: 1050, type: "assistant.message", turnIndex: 1, text: "同时检查第二个命令。", phase: "commentary" },
      { seq: 3, ts: 1100, type: "tool.start", turnIndex: 1, callId: "b1", toolName: "bash", category: "bash", summary: "git status" },
      { seq: 4, ts: 1150, type: "tool.end", turnIndex: 1, callId: "b1", toolName: "bash", category: "bash", summary: "git status", durationMs: 50 },
    ];
    const splitRunningTimeline = buildProcessTimeline(splitParallelRunning);
    expect(buildExecutionBlocks(splitRunningTimeline).map((b) => b.kind)).toEqual(["steps", "prose", "steps"]);
    expect(
      deriveLiveStepLabel(splitRunningTimeline, flattenTimelineSteps(splitRunningTimeline), false),
    ).toBe("命令 git remote -v");

    const splitParallelDone: RunTraceEvent[] = [
      ...splitParallelRunning,
      { seq: 5, ts: 1250, type: "tool.end", turnIndex: 1, callId: "a1", toolName: "bash", category: "bash", summary: "git remote -v", durationMs: 250 },
    ];
    const splitDoneTimeline = buildProcessTimeline(splitParallelDone);
    expect(
      deriveLiveStepLabel(splitDoneTimeline, flattenTimelineSteps(splitDoneTimeline), false),
    ).toBe("命令 git remote -v");

    // F-1: Orphan tool.end (e.g. MCP / Codex fileChange without tool.start) still produces stepsSummary
    const orphanMcpOnly: RunTraceEvent[] = [
      {
        seq: 1,
        ts: 1000,
        type: "tool.end",
        turnIndex: 1,
        callId: "mcp-1",
        toolName: "mcp.ticket.lookup",
        category: "mcp",
        summary: "查询工单状态",
        durationMs: 120,
      },
    ];
    expect(summarizeTraceSteps(orphanMcpOnly)).toEqual({
      readFiles: 0,
      editedFiles: [],
      editedFilesCount: 0,
      commandsRun: 0,
      commandsFailed: 0,
      totalTools: 1,
    });
  });

  test("keeps substantial pre-tool markdown prose strictly chronological without duplicating persisted msg.text", () => {
    const substantial = "## 根因定位\n\n- 路由未隔离\n- 缺少鉴权检查";
    const finalSummary = "已修复路由隔离并通过全部测试。";
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "assistant.message", turnIndex: 1, text: substantial },
      { seq: 2, ts: 1100, type: "tool.start", turnIndex: 1, callId: "w1", toolName: "edit_file", category: "write", summary: "编辑 router.ts" },
      { seq: 3, ts: 1200, type: "tool.end", turnIndex: 1, callId: "w1", toolName: "edit_file", category: "write", summary: "编辑 router.ts", durationMs: 80 },
      { seq: 4, ts: 1300, type: "assistant.message", turnIndex: 1, text: finalSummary },
    ];

    const timeline = buildProcessTimeline(events);
    expect(timeline.map((n) => n.kind)).toEqual(["commentary", "tool"]);
    expect(extractRenderedProseTexts(timeline)).toEqual([substantial]);

    // Live trailing text contains ONLY post-tool text (zero chronological inversion!)
    expect(resolveTrailingLiveText(events)).toBe(finalSummary);

    // Persisted msg.text (which retained both substantial + finalSummary) strips already-rendered prefix when expanded
    const persisted = `${substantial}\n\n${finalSummary}`;
    expect(stripRenderedProsePrefix(persisted, extractRenderedProseTexts(timeline))).toBe(finalSummary);
  });

  test("respects explicit protocol phase (commentary vs final_answer) in reply segment tracking", () => {
    const tracker = createReplySegmentTracker();
    // Long markdown explicitly tagged as commentary before a tool should NOT pollute final msg.text
    tracker.pushAssistantMessage("## 中途分析\n\n- 正在核对 3 个文件", "commentary");
    tracker.onToolCall("read_file");
    tracker.pushAssistantMessage("最终简短结论。", "final_answer");
    expect(tracker.buildReply()).toBe("最终简短结论。");

    const partitioned = partitionTraceAssistantMessages([
      { seq: 1, ts: 100, type: "assistant.message", turnIndex: 1, text: "## 中途分析\n\n- 正在核对", phase: "commentary" },
      { seq: 2, ts: 110, type: "tool.start", turnIndex: 1, callId: "c1", toolName: "read_file", category: "read", summary: "read" },
      { seq: 3, ts: 120, type: "assistant.message", turnIndex: 1, text: "最终结论", phase: "final_answer" },
    ]);
    expect(partitioned.commentaryNotes).toEqual(["## 中途分析\n\n- 正在核对"]);
    expect(partitioned.answerSegments).toEqual(["最终结论"]);
  });

  test("preserves prose between tool.start and tool.end, and flushes prose before orphan tool.end (Codex fileChange)", () => {
    // 1. assistant.message emitted between tool.start and matching tool.end stays in trailing live text (never dropped!)
    const pairedEvents: RunTraceEvent[] = [
      { seq: 1, ts: 100, type: "tool.start", turnIndex: 1, callId: "t1", toolName: "bash", category: "bash", summary: "run test" },
      { seq: 2, ts: 110, type: "assistant.message", turnIndex: 1, text: "命令执行中，先给出初步说明。" },
      { seq: 3, ts: 120, type: "tool.end", turnIndex: 1, callId: "t1", toolName: "bash", category: "bash", summary: "run test", durationMs: 20 },
    ];
    expect(buildProcessTimeline(pairedEvents).map((n) => n.kind)).toEqual(["tool"]);
    expect(resolveTrailingLiveText(pairedEvents)).toBe("命令执行中，先给出初步说明。");

    // 2. Orphan tool.end (no prior tool.start, e.g. Codex fileChange) flushes preceding prose into timeline cleanly
    const orphanEndEvents: RunTraceEvent[] = [
      { seq: 1, ts: 100, type: "assistant.message", turnIndex: 1, text: "正在应用补丁修改。" },
      { seq: 2, ts: 120, type: "tool.end", turnIndex: 1, callId: "fc-1", toolName: "apply_patch", category: "write", summary: "编辑 a.ts", filesTouched: ["a.ts"] },
    ];
    const orphanTimeline = buildProcessTimeline(orphanEndEvents);
    expect(orphanTimeline.map((n) => n.kind)).toEqual(["commentary", "tool"]);
    expect(extractRenderedProseTexts(orphanTimeline)).toEqual(["正在应用补丁修改。"]);
    expect(resolveTrailingLiveText(orphanEndEvents)).toBe("");
  });

  test("renders distinct preToolText alongside pending assistant.message and reconstructs evicted prose after 400-event rollover", () => {
    // 1. Completed assistant.message + extra streamed delta before tool.start -> both rendered without losing either
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 100, type: "assistant.message", turnIndex: 1, text: "第一句已完成消息。" },
      { seq: 2, ts: 120, type: "tool.start", turnIndex: 1, callId: "w1", toolName: "edit_file", category: "write", summary: "编辑 a.ts" },
    ];
    const timelineWithExtraDelta = buildProcessTimeline(events, undefined, {
      text: "第一句已完成消息。\n\n紧接着的额外流式补充。",
      trackedBoundaries: [
        { seq: 1, kind: "assistant.message", text: "第一句已完成消息。" },
        { seq: 2, kind: "tool.start", toolName: "edit_file", preToolText: "紧接着的额外流式补充。" },
      ],
    });
    expect(extractRenderedProseTexts(timelineWithExtraDelta)).toEqual([
      "第一句已完成消息。",
      "紧接着的额外流式补充。",
    ]);

    // 2. After 400-event trace ring rollover evicts seq=1, buildProcessTimeline reconstructs it from trackedBoundaries
    const rolledOverEvents: RunTraceEvent[] = [
      { seq: 405, ts: 500, type: "tool.start", turnIndex: 2, callId: "w405", toolName: "edit_file", category: "write", summary: "编辑 b.ts" },
    ];
    const rolledTimeline = buildProcessTimeline(rolledOverEvents, undefined, {
      text: "早期正文已被环形缓冲淘汰。",
      trackedBoundaries: [
        { seq: 1, kind: "assistant.message", text: "早期正文已被环形缓冲淘汰。" },
        { seq: 2, kind: "tool.start", toolName: "read_file" },
        { seq: 405, kind: "tool.start", toolName: "edit_file" },
      ],
    });
    expect(rolledTimeline.map((n) => n.kind)).toEqual(["commentary", "tool"]);
    expect(extractRenderedProseTexts(rolledTimeline)).toEqual(["早期正文已被环形缓冲淘汰。"]);
  });

  test("exempts prose nodes from timeline compaction while folding older non-prose steps", () => {
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 100, type: "assistant.message", turnIndex: 1, text: "## 第一阶段结论\n\n- 根因 A" },
    ];
    // Append 20 write tools so total timeline nodes = 21 > COMPACT_NODE_THRESHOLD (18)
    let seq = 2;
    for (let i = 1; i <= 20; i++) {
      events.push({
        seq: seq++,
        ts: 100 + seq,
        type: "tool.start",
        turnIndex: 1,
        callId: `w-${i}`,
        toolName: "edit_file",
        category: "write",
        summary: `编辑 f${i}.ts`,
      });
      events.push({
        seq: seq++,
        ts: 100 + seq,
        type: "tool.end",
        turnIndex: 1,
        callId: `w-${i}`,
        toolName: "edit_file",
        category: "write",
        summary: `编辑 f${i}.ts`,
        durationMs: 10,
      });
    }

    const timeline = buildProcessTimeline(events);
    expect(timeline.length).toBe(21);
    const compacted = selectVisibleTimelineEntries(timeline, false);
    expect(compacted.totalHidden).toBe(6);
    // The early prose at index 0 MUST stay visible right at the top, followed by the compacted steps marker
    expect(compacted.entries[0]?.kind).toBe("node");
    if (compacted.entries[0]?.kind === "node") {
      expect(compacted.entries[0].node.kind).toBe("commentary");
    }
    expect(compacted.entries[1]).toMatchObject({ kind: "compacted", hiddenCount: 6 });
  });

  test("formats short edited file basenames, disambiguates duplicates, and uses real editedFilesCount", () => {
    expect(formatShortFileLabels(["src/core/index.ts", "src/cli/index.ts", "src/web/App.tsx"])).toEqual([
      "core/index.ts",
      "cli/index.ts",
      "App.tsx",
    ]);
    expect(
      buildStepSummaryLine({
        readFiles: 2,
        editedFiles: ["src/web/App.tsx", "src/core/types.ts", "src/hub/prompt.ts"],
        editedFilesCount: 38,
        commandsRun: 1,
        commandsFailed: 0,
        totalTools: 41,
      }),
    ).toBe("读取 2 个文件 · 编辑 App.tsx、types.ts 等 38 个文件 · 运行 1 条命令 ✓");
  });

  test("streamStore project-scoped syncSnapshot preserves background project runs and tracks cumulative step counts past 400 events", () => {
    useStreamStore.setState({
      lastEventAt: 0,
      lastGlobalSnapshotAt: 0,
      lastProjectSnapshotAt: {},
      activeRuns: {},
      runStartedAtById: {},
      runEndedAtById: {},
      elicitationSeenAtById: {},
      runPhaseByRun: {},
      deltasByRun: {},
      tracesByRun: {},
      stepCountByRun: {},
      seenStepKeysByRun: {},
      recentCompletedTraceRunIds: [],
      pendingElicitations: [],
      resolvedElicitationIds: {},
      phasesByTask: {},
      endedRunsByTask: {},
      settledRunsByTask: {},
    });

    const store = useStreamStore.getState();
    store.handleRunStarted(
      {
        id: "run-bg-proj",
        root: "/repo-a",
        taskId: "task-bg",
        projectId: "proj-A",
        action: "turn",
        harness: "agy",
        model: "gemini-4-carbon",
        status: "running",
        startedAt: 1000,
        endedAt: null,
        exitCode: null,
        durationMs: 0,
        waitingElicitationCount: 0,
      },
      1000,
    );

    // Syncing snapshot for proj-B must NOT wipe proj-A's active run!
    store.syncSnapshot({
      runs: [
        {
          id: "run-other",
          root: "/repo-b",
          taskId: "task-b",
          projectId: "proj-B",
          action: "turn",
          harness: "codex",
          model: "gpt-6.2-sol",
          status: "running",
          startedAt: 2000,
          endedAt: null,
          exitCode: null,
          durationMs: 0,
          waitingElicitationCount: 0,
        },
      ],
      elicitations: [],
      snapshotAt: 2500,
      scopeProjectId: "proj-B",
    });
    expect(Object.keys(useStreamStore.getState().activeRuns).sort()).toEqual(["run-bg-proj", "run-other"]);

    // Feed 250 tool calls (500 trace events > 400-event ring window) -> cumulative stepCountByRun MUST stay 250!
    let seq = 1;
    for (let i = 1; i <= 250; i++) {
      useStreamStore.getState().handleRunTrace(
        "run-bg-proj",
        {
          seq: seq++,
          ts: 2000 + seq,
          type: "tool.start",
          turnIndex: 1,
          callId: `call-${i}`,
          toolName: "read_file",
          category: "read",
          summary: `read f${i}`,
        },
        2000 + seq,
      );
      useStreamStore.getState().handleRunTrace(
        "run-bg-proj",
        {
          seq: seq++,
          ts: 2000 + seq,
          type: "tool.end",
          turnIndex: 1,
          callId: `call-${i}`,
          toolName: "read_file",
          category: "read",
          summary: `read f${i}`,
          isError: false,
        },
        2000 + seq,
      );
    }
    expect(useStreamStore.getState().tracesByRun["run-bg-proj"]!.length).toBe(500);
    expect(useStreamStore.getState().stepCountByRun["run-bg-proj"]).toBe(250);
  });

  test("computeRepoFileWindow bounds rendered DOM rows for dense files while centering deep #L targets", () => {
    // Small file renders completely
    expect(computeRepoFileWindow(120)).toEqual({ start: 0, end: 120 });

    // Dense 200,000-line file without target renders only the first window
    const topWindow = computeRepoFileWindow(200_000);
    expect(topWindow).toEqual({ start: 0, end: REPO_FILE_LINE_WINDOW });

    // Deep target #L50000 centers cleanly inside a bounded window containing line 50000 (0-based 49999)
    const deepWindow = computeRepoFileWindow(200_000, 50_000);
    expect(deepWindow.end - deepWindow.start).toBe(REPO_FILE_LINE_WINDOW);
    expect(deepWindow.start).toBeLessThanOrEqual(49_999);
    expect(deepWindow.end).toBeGreaterThan(49_999);

    // Huge highlighted range #L100-L150000 still caps rendered rows at REPO_FILE_MAX_RENDERED_LINES
    const hugeRange = computeRepoFileWindow(200_000, 100, 150_000);
    expect(hugeRange.end - hugeRange.start).toBeLessThanOrEqual(REPO_FILE_MAX_RENDERED_LINES);
    expect(hugeRange.start).toBeLessThanOrEqual(99);
    expect(hugeRange.end).toBeGreaterThan(99);
  });

  test("INV-6.1 & INV-6.2: streamStore clears zombie runs despite concurrent deltas, blocks late events after run.ended, and detects interior trace gaps", () => {
    useStreamStore.setState({
      lastEventAt: 0,
      lastGlobalSnapshotAt: 0,
      lastProjectSnapshotAt: {},
      activeRuns: {},
      runStartedAtById: {},
      runEndedAtById: {},
      elicitationSeenAtById: {},
      runPhaseByRun: {},
      deltasByRun: {},
      tracesByRun: {},
      stepCountByRun: {},
      seenStepKeysByRun: {},
      recentCompletedTraceRunIds: [],
      pendingElicitations: [],
      resolvedElicitationIds: {},
      phasesByTask: {},
      endedRunsByTask: {},
      settledRunsByTask: {},
    });

    const mkRun = (id: string, taskId: string) => ({
      id,
      root: "/repo",
      taskId,
      projectId: "proj-1",
      action: "turn" as const,
      harness: "agy" as const,
      model: "gemini-4-carbon",
      status: "running" as const,
      startedAt: 1000,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      waitingElicitationCount: 0,
    });

    const store = useStreamStore.getState();
    store.handleRunStarted(mkRun("run-zombie", "task-1"), 1000);
    store.handleRunDelta("run-zombie", "text", "stale text", 1010);
    store.handleRunStarted(mkRun("run-active", "task-2"), 1020);
    // Simulate HTTP snapshot started at T=2000 while run-active streams a delta at T=2005
    // and run-new starts at T=2010 and run-just-ended ends at T=2012.
    store.handleRunStarted(mkRun("run-just-ended", "task-4"), 1030);
    store.handleRunDelta("run-active", "text", "live token", 2005);
    store.handleRunStarted(mkRun("run-new", "task-3"), 2010);
    store.handleRunEnded("run-just-ended", 2012, { projectId: "proj-1", taskId: "task-4", status: "succeeded" });

    // Late delta/phase for run-just-ended must NOT resurrect cleared buffers.
    store.handleRunDelta("run-just-ended", "text", "late ghost", 2015);
    store.handleRunPhase("run-just-ended", "initializing", undefined, 2016);
    expect(useStreamStore.getState().deltasByRun["run-just-ended"]).toBeUndefined();
    expect(useStreamStore.getState().runPhaseByRun["run-just-ended"]).toBeUndefined();

    // Snapshot captured at T=2000 still includes run-just-ended (ended locally at 2012)
    // and does not include run-new (started locally at 2010) or run-zombie (already ended on server).
    store.syncSnapshot({
      runs: [mkRun("run-active", "task-2"), mkRun("run-just-ended", "task-4")],
      elicitations: [],
      snapshotAt: 2000,
    });

    const after = useStreamStore.getState();
    expect(Object.keys(after.activeRuns).sort()).toEqual(["run-active", "run-new"]);
    // Zombie run's orphaned delta buffer must be pruned as well.
    expect(after.deltasByRun["run-zombie"]).toBeUndefined();
    expect(after.deltasByRun["run-active"]?.text).toBe("live token");

    // Trace sequence gap detector catches leading, interior, and multiple gaps while ignoring contiguous and full 400-event ring windows.
    const mkEvt = (seq: number): RunTraceEvent => ({
      seq,
      ts: 1000 + seq,
      type: "thinking",
      turnIndex: 1,
      text: `s${seq}`,
    });
    expect(computeTraceSeqGapSignature([mkEvt(1), mkEvt(2), mkEvt(3)])).toBeNull();
    expect(computeTraceSeqGapSignature([mkEvt(2), mkEvt(3)])).toBe("0->2");
    expect(computeTraceSeqGapSignature([mkEvt(1), mkEvt(2), mkEvt(5), mkEvt(6)])).toBe("2->5");
    expect(computeTraceSeqGapSignature([mkEvt(2), mkEvt(5), mkEvt(9)])).toBe("0->2,2->5,5->9");
    // Missing leading events below MAX_STREAM_TRACE_EVENTS (2000) must still trigger hydration.
    const partialWindow = Array.from({ length: 500 }, (_, i) => mkEvt(51 + i));
    expect(computeTraceSeqGapSignature(partialWindow)).toBe("0->51");
    const fullWindow = Array.from({ length: MAX_STREAM_TRACE_EVENTS }, (_, i) => mkEvt(51 + i));
    expect(computeTraceSeqGapSignature(fullWindow)).toBeNull();
  });

  test("notice events that flush assistant prose advance the shared trailing-text boundary without duplication", () => {
    const events: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "assistant.message", turnIndex: 1, text: "First phase summary" },
      { seq: 2, ts: 1100, type: "user.steer", turnIndex: 1, steerId: "s-1", mode: "native_mid_turn", text: "Switch to approach B" },
      { seq: 3, ts: 1200, type: "assistant.message", turnIndex: 1, text: "Updated plan after steer" },
      { seq: 4, ts: 1300, type: "context.compaction", turnIndex: 1, mode: "explicit" },
      { seq: 5, ts: 1400, type: "assistant.message", turnIndex: 1, text: "Final trailing response" },
    ];
    const timeline = buildProcessTimeline(events);
    expect(extractRenderedProseTexts(timeline)).toEqual([
      "First phase summary",
      "Updated plan after steer",
    ]);
    expect(resolveTrailingLiveText(events)).toBe("Final trailing response");
  });

  test("P2-2 & P2-3: older global snapshot cannot resurrect runs removed by newer project snapshot, and removed runs bridge reply state through settlement", () => {
    useStreamStore.setState({
      lastEventAt: 0,
      lastGlobalSnapshotAt: 0,
      lastProjectSnapshotAt: {},
      activeRuns: {},
      runStartedAtById: {},
      runEndedAtById: {},
      elicitationSeenAtById: {},
      runPhaseByRun: {},
      deltasByRun: {},
      tracesByRun: {},
      stepCountByRun: {},
      seenStepKeysByRun: {},
      recentCompletedTraceRunIds: [],
      pendingElicitations: [],
      resolvedElicitationIds: {},
      phasesByTask: {},
      endedRunsByTask: {},
      settledRunsByTask: {},
    });

    const mkRun = (id: string, projectId: string, taskId: string) => ({
      id,
      root: `/repo-${projectId}`,
      taskId,
      projectId,
      action: "turn" as const,
      harness: "agy" as const,
      model: "gemini-4-carbon",
      status: "running" as const,
      startedAt: 900,
      endedAt: null,
      exitCode: null,
      durationMs: 0,
      waitingElicitationCount: 0,
    });

    const store = useStreamStore.getState();
    store.handleRunStarted(mkRun("run-p1", "proj-1", "task-1"), 900);
    store.handleRunDelta("run-p1", "text", "即将结算的回复文本", 950);
    store.handleRunTrace(
      "run-p1",
      { seq: 1, ts: 940, type: "thinking", turnIndex: 1, text: "thinking step" },
      940,
    );

    // Project snapshot at T=1100 observes run-p1 absent (server flipped status before emitting run.ended).
    store.syncSnapshot({ runs: [], elicitations: [], snapshotAt: 1100, scopeProjectId: "proj-1" });
    const bridgedState = useStreamStore.getState();
    expect(bridgedState.activeRuns["run-p1"]).toBeUndefined();
    // P2-3: presentation delta & trace are bridged into settledRunsByTask instead of being erased.
    const taskKey = "proj-1::task-1";
    expect(bridgedState.settledRunsByTask[taskKey]?.[0]?.delta?.text).toBe("即将结算的回复文本");
    expect(bridgedState.tracesByRun["run-p1"]?.length).toBe(1);

    // P2-2: slower global snapshot started earlier at T=1000 still listing run-p1 MUST NOT resurrect it!
    store.syncSnapshot({
      runs: [mkRun("run-p1", "proj-1", "task-1"), mkRun("run-p2", "proj-2", "task-2")],
      elicitations: [],
      snapshotAt: 1000,
    });
    const afterStaleGlobal = useStreamStore.getState();
    expect(afterStaleGlobal.activeRuns["run-p1"]).toBeUndefined();
    expect(afterStaleGlobal.activeRuns["run-p2"]?.id).toBe("run-p2");

    // Subsequent run.ended preserves bridged delta and updates status cleanly.
    store.handleRunEnded("run-p1", 1150, { projectId: "proj-1", taskId: "task-1", status: "succeeded" });
    const afterEnded = useStreamStore.getState();
    expect(afterEnded.settledRunsByTask[taskKey]?.[0]?.delta?.text).toBe("即将结算的回复文本");
    expect(afterEnded.settledRunsByTask[taskKey]?.[0]?.run.status).toBe("succeeded");
  });

  test("buildExecutionBlocks and buildMessageTimelineBlocks keep pre-tool commentary, substantial prose, and completed questions outside step groups", () => {
    const midExplanation =
      "你说得对，多项目同时加载时每项下方撑开占位块会造成明显跳动。\n\n后端 /api/hub/state 已经查过 openCount，我们可以直接预填充缓存。你更倾向哪种方案？";
    const briefNote = "先搜一下缓存定义。";
    const finalReply = "已完成优化，侧边栏不再出现高度跳动。";

    const events: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "thinking", turnIndex: 1, text: "先检查 Sidebar 和 hub state", durationMs: 2200 },
      { seq: 2, ts: 1100, type: "assistant.message", turnIndex: 1, text: briefNote },
      { seq: 3, ts: 1200, type: "tool.start", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 shared.ts" },
      { seq: 4, ts: 1300, type: "tool.end", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 shared.ts", durationMs: 80 },
      { seq: 5, ts: 1400, type: "assistant.message", turnIndex: 1, text: midExplanation },
      { seq: 6, ts: 1500, type: "tool.start", turnIndex: 1, callId: "q1", toolName: "ask_question", category: "other", summary: "你希望如何优化加载展示？" },
      { seq: 7, ts: 5000, type: "tool.end", turnIndex: 1, callId: "q1", toolName: "ask_question", category: "other", summary: "你希望如何优化加载展示？", output: "方案 A：预填充缓存", durationMs: 3500 },
      { seq: 8, ts: 5100, type: "thinking", turnIndex: 1, text: "按方案 A 修改前后端代码", durationMs: 1800 },
      { seq: 9, ts: 5200, type: "tool.start", turnIndex: 1, callId: "w1", toolName: "edit_file", category: "write", summary: "编辑 src/web/queries.ts", filesTouched: ["src/web/queries.ts"] },
      { seq: 10, ts: 5300, type: "tool.end", turnIndex: 1, callId: "w1", toolName: "edit_file", category: "write", summary: "编辑 src/web/queries.ts", filesTouched: ["src/web/queries.ts"], durationMs: 60 },
      { seq: 11, ts: 5400, type: "assistant.message", turnIndex: 1, text: finalReply },
    ];

    const timeline = buildProcessTimeline(events);
    const blocks = buildExecutionBlocks(timeline);
    expect(blocks.map((b) => b.kind)).toEqual(["steps", "prose", "steps", "prose", "question", "steps"]);

    // Brief commentary surfaces as a top-level commentary prose block instead of collapsing inside steps
    const briefBlock = blocks[1]!;
    expect(briefBlock.kind).toBe("prose");
    if (briefBlock.kind === "prose") {
      expect(briefBlock.text).toBe(briefNote);
      expect(briefBlock.commentary).toBe(true);
    }
    const readStepGroup = blocks[2]!;
    expect(readStepGroup.kind).toBe("steps");
    if (readStepGroup.kind === "steps") {
      const summary1 = summarizeTimelineNodes(readStepGroup.nodes);
      expect(summary1?.readFiles).toBe(1);
      expect(summary1?.editedFiles).toEqual([]);
    }

    // extractSubstantialProseTexts only includes substantial prose (commentary is excluded from msg.text)
    expect(extractSubstantialProseTexts(blocks)).toEqual([midExplanation]);
    if (blocks[4]?.kind === "question") {
      expect(blocks[4].step.id).toBe("q1");
      expect(blocks[4].step.output).toBe("方案 A：预填充缓存");
    }

    // Post-question step group only summarizes post-question edits
    const editStepGroup = blocks[5]!;
    if (editStepGroup.kind === "steps") {
      const summary2 = summarizeTimelineNodes(editStepGroup.nodes);
      expect(summary2?.editedFiles).toEqual(["src/web/queries.ts"]);
      expect(summary2?.readFiles).toBe(0);
    }

    // Running ask_question stays inside its live step group (only completed questions split out)
    const runningEvents = events.slice(0, 6);
    const runningBlocks = buildExecutionBlocks(buildProcessTimeline(runningEvents));
    expect(runningBlocks.map((b) => b.kind)).toEqual(["steps", "prose", "steps", "prose", "steps"]);

    // Backend persistence produces matching lightweight blocks and strips substantial prefix cleanly
    const persistedReply = `${midExplanation}\n\n${finalReply}`;
    const persistedBlocks = buildMessageTimelineBlocks(events, persistedReply);
    expect(persistedBlocks).toBeDefined();
    expect(persistedBlocks?.map((b) => b.kind)).toEqual([
      "steps",
      "prose",
      "steps",
      "prose",
      "question",
      "steps",
      "prose",
    ]);
    if (persistedBlocks?.[1]?.kind === "prose") {
      expect(persistedBlocks[1].text).toBe(briefNote);
      expect(persistedBlocks[1].commentary).toBe(true);
    }
    if (persistedBlocks?.[3]?.kind === "prose") {
      expect(persistedBlocks[3].text).toBe(midExplanation);
      expect(persistedBlocks[3].commentary).toBeUndefined();
    }
    if (persistedBlocks?.[4]?.kind === "question") {
      expect(persistedBlocks[4].title).toBe("你希望如何优化加载展示？");
      expect(persistedBlocks[4].answerSummary).toBe("方案 A：预填充缓存");
    }
    if (persistedBlocks?.[6]?.kind === "prose") {
      expect(persistedBlocks[6].text).toBe(finalReply);
      expect(persistedBlocks[6].commentary).toBeUndefined();
    }

    // Codex-style pre-tool commentary persists as a leading commentary block above steps, keeping final reply clean
    const codexCommentaryEvents: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "assistant.message", turnIndex: 1, text: "我先看一下文件。", phase: "commentary" },
      { seq: 2, ts: 1100, type: "tool.start", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 a.ts" },
      { seq: 3, ts: 1200, type: "tool.end", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 a.ts", durationMs: 50 },
      { seq: 4, ts: 1300, type: "assistant.message", turnIndex: 1, text: "已看完。", phase: "final_answer" },
    ];
    const codexBlocks = buildMessageTimelineBlocks(codexCommentaryEvents, "已看完。");
    expect(codexBlocks).toBeDefined();
    expect(codexBlocks?.map((b) => b.kind)).toEqual(["prose", "steps", "prose"]);
    expect(codexBlocks?.[0]).toEqual({ kind: "prose", text: "我先看一下文件。", commentary: true });
    expect(codexBlocks?.[2]).toEqual({ kind: "prose", text: "已看完。" });

    // Pure tool turn with no mid-turn prose/commentary/questions returns undefined (zero extra persistence overhead)
    const pureToolEvents: RunTraceEvent[] = [
      { seq: 1, ts: 1100, type: "tool.start", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 a.ts" },
      { seq: 2, ts: 1200, type: "tool.end", turnIndex: 1, callId: "r1", toolName: "read_file", category: "read", summary: "读取 a.ts", durationMs: 50 },
      { seq: 3, ts: 1300, type: "assistant.message", turnIndex: 1, text: "已看完。" },
    ];
    expect(buildMessageTimelineBlocks(pureToolEvents, "已看完。")).toBeUndefined();

    // F-1: Interrupted Codex turn (commentary + tool.start, cancelled/failed before final_answer)
    // Reply tracker falls back to the opening commentary; buildMessageTimelineBlocks must NOT duplicate it at the end.
    const interruptedTracker = createReplySegmentTracker();
    const openingCommentary = "我先确认当前仓库关联的 Gitee 项目，以及能否读取它的需求列表。";
    interruptedTracker.pushAssistantMessage(openingCommentary, "commentary");
    interruptedTracker.onToolCall("exec");
    const fallbackReply = interruptedTracker.buildReply();
    expect(fallbackReply).toBe(openingCommentary);

    const interruptedEvents: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "assistant.message", turnIndex: 1, text: openingCommentary, phase: "commentary" },
      { seq: 2, ts: 1100, type: "tool.start", turnIndex: 1, callId: "c1", toolName: "exec", category: "bash", summary: "git remote -v" },
    ];
    const interruptedBlocks = buildMessageTimelineBlocks(interruptedEvents, fallbackReply);
    expect(interruptedBlocks).toBeDefined();
    expect(interruptedBlocks?.map((b) => b.kind)).toEqual(["prose", "steps"]);
    expect(interruptedBlocks?.[0]).toEqual({ kind: "prose", text: openingCommentary, commentary: true });
    expect(
      isFallbackCommentaryReply({
        replyText: fallbackReply,
        hasSubstantialInlineProse: false,
        hasPostStepAssistantMessage: false,
        emittedCommentaryTexts: [openingCommentary],
      }),
    ).toBe(true);

    // If a real post-step assistant.message legitimately repeats the same text, keep both blocks.
    const repeatedRealAnswerEvents: RunTraceEvent[] = [
      ...interruptedEvents,
      { seq: 3, ts: 1200, type: "tool.end", turnIndex: 1, callId: "c1", toolName: "exec", category: "bash", summary: "git remote -v", durationMs: 80 },
      { seq: 4, ts: 1300, type: "assistant.message", turnIndex: 1, text: openingCommentary, phase: "final_answer" },
    ];
    const repeatedRealBlocks = buildMessageTimelineBlocks(repeatedRealAnswerEvents, openingCommentary);
    expect(repeatedRealBlocks?.map((b) => b.kind)).toEqual(["prose", "steps", "prose"]);
  });

  test("F-1: buildMessageTimelineBlocks safely truncates emoji surrogate boundaries and omits blocks when exceeding 128 blocks", () => {
    // 1. Long emoji-filled question title + answerSummary that previously split UTF-16 surrogate pairs at .slice(0, 400)
    const emojiTitle = `${"A".repeat(399)}🚀🎉✅ 后续说明`;
    const emojiAnswer = `${"B".repeat(1999)}🧪🎯 已确认选择方案 A`;
    const emojiEvents: RunTraceEvent[] = [
      { seq: 1, ts: 1000, type: "thinking", turnIndex: 1, text: "先分析问题", durationMs: 1200 },
      { seq: 2, ts: 1100, type: "tool.start", turnIndex: 1, callId: "q-emoji", toolName: "ask_question", category: "other", summary: emojiTitle },
      { seq: 3, ts: 2100, type: "tool.end", turnIndex: 1, callId: "q-emoji", toolName: "ask_question", category: "other", summary: emojiTitle, output: emojiAnswer, durationMs: 1000 },
      { seq: 4, ts: 2200, type: "assistant.message", turnIndex: 1, text: "已按选择完成处理。" },
    ];
    const emojiBlocks = buildMessageTimelineBlocks(emojiEvents, "已按选择完成处理。");
    expect(emojiBlocks).toBeDefined();
    expect(() => validateMessageBlocks(emojiBlocks, "taskMessage.blocks")).not.toThrow();

    // 2. 65 alternating substantial prose + thinking cycles -> > 128 blocks; must omit optional blocks cleanly
    const manyEvents: RunTraceEvent[] = [];
    const proseParts: string[] = [];
    let seq = 1;
    for (let i = 1; i <= 65; i++) {
      const prose = `## 第 ${i} 阶段\n\n完成了第 ${i} 步分析。`;
      proseParts.push(prose);
      manyEvents.push({ seq: seq++, ts: 1000 + seq, type: "assistant.message", turnIndex: 1, text: prose });
      manyEvents.push({ seq: seq++, ts: 1000 + seq, type: "thinking", turnIndex: 1, text: `思考第 ${i} 步`, durationMs: 500 });
    }
    const finalText = "全部阶段汇总完成。";
    manyEvents.push({ seq: seq++, ts: 1000 + seq, type: "assistant.message", turnIndex: 1, text: finalText });
    const fullReply = [...proseParts, finalText].join("\n\n");
    expect(buildMessageTimelineBlocks(manyEvents, fullReply)).toBeUndefined();
  });

  test("F-2: rewrites inline prose attachments consistently and fails closed without duplicating prose on partial mismatch", () => {
    const prose1 = "## 第一阶段\n\n确认了基础配置。";
    const prose2Raw = "## 第二阶段\n\n预览图：![chart](/tmp/chart.png)";
    const prose2Rewritten = "## 第二阶段\n\n预览图：![chart](mgs-attachment://ATT-chart1)";
    const finalReply = "全部修改已完成。";

    const events: RunTraceEvent[] = [
      { seq: 1, ts: 100, type: "thinking", turnIndex: 1, text: "检查 1", durationMs: 800 },
      { seq: 2, ts: 110, type: "assistant.message", turnIndex: 1, text: prose1 },
      { seq: 3, ts: 120, type: "thinking", turnIndex: 1, text: "检查 2", durationMs: 800 },
      { seq: 4, ts: 130, type: "assistant.message", turnIndex: 1, text: prose2Raw },
      { seq: 5, ts: 140, type: "thinking", turnIndex: 1, text: "检查 3", durationMs: 800 },
      { seq: 6, ts: 150, type: "assistant.message", turnIndex: 1, text: finalReply },
    ];
    const persistedReply = [prose1, prose2Rewritten, finalReply].join("\n\n");

    // 1. matchRenderedProsePrefix fails closed when 2nd segment mismatches instead of silently stripping only 1st
    const partialMismatch = matchRenderedProsePrefix(persistedReply, [prose1, prose2Raw]);
    expect(partialMismatch.matchedAll).toBe(false);
    expect(partialMismatch.remaining).toBe(persistedReply);

    // 2. Without rewriteProse, buildMessageTimelineBlocks detects the 2nd segment mismatch and omits blocks (no duplication!)
    expect(buildMessageTimelineBlocks(events, persistedReply)).toBeUndefined();

    // 3. With the same rewriteProse function used by media ingestion, 2nd prose block carries mgs-attachment:// and matches cleanly
    const blocks = buildMessageTimelineBlocks(events, persistedReply, undefined, (md) =>
      md.replace("/tmp/chart.png", "mgs-attachment://ATT-chart1"),
    );
    expect(blocks).toBeDefined();
    expect(blocks?.filter((b) => b.kind === "prose").map((b) => b.text)).toEqual([
      prose1,
      prose2Rewritten,
      finalReply,
    ]);
  });
});
