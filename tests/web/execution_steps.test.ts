import { describe, expect, test } from "bun:test";
import { createReplySegmentTracker, partitionTraceAssistantMessages } from "../../src/core/reply_segments.ts";
import type { RunTraceEvent } from "../../src/core/types.ts";
import { summarizeTraceSteps } from "../../src/hub/prompt.ts";
import {
  buildProcessTimeline,
  buildStepSummaryLine,
  computeTraceSeqGapSignature,
  deriveLiveStepLabel,
  deriveLiveTimelineActivity,
  extractExecutionSteps,
  extractRenderedProseTexts,
  formatShortFileLabels,
  getStepCategoryLabel,
  selectVisibleTimelineEntries,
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
    expect(deriveLiveTimelineActivity(timeline, false)).toBe("思考中…");
    expect(deriveLiveStepLabel(timeline, extractExecutionSteps(events, "分析模块 A\n继续分析模块 B\n正在综合设计方案"), false)).toBe(
      "思考中 · 正在综合设计方案",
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
    ).toBe("思考中 · 检查路由隔离");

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
    ).toBe("思考下一步…");
    expect(deriveLiveStepLabel([], [], false)).toBeNull();

    // F-2: Pre-tool prose before a completed tool must NOT trick live phase into "生成回复…"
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
    ).toBe("思考下一步…");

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
});
