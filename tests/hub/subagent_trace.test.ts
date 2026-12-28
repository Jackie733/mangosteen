import { describe, expect, test } from "bun:test";
import type { RunTraceEvent } from "../../src/core/types.ts";
import { classifyToolName, summarizeToolInput } from "../../src/hub/stream_adapters.ts";
import { inferToolShape } from "../../src/web/lib/toolShape.ts";
import {
  buildProcessTimeline,
  flattenTimelineSteps,
  summarizeTimelineNodes,
} from "../../src/web/components/mangosteen/ExecutionSteps.tsx";

describe("Stage 2.3 — Native Subagent Trace & Compact Folding", () => {
  test("stream_adapters classifies native subagent lifecycle tools and extracts prompt/objective summaries", () => {
    for (const name of [
      "collab_agent",
      "wait_agent",
      "send_input",
      "close_agent",
      "spawn_agent",
      "invoke_subagent",
      "agent_task",
      "subagent",
    ]) {
      expect(classifyToolName(name), name).toBe("subagent");
    }

    expect(summarizeToolInput({ prompt: "Inspect auth middleware for race conditions" })).toBe(
      "Inspect auth middleware for race conditions",
    );
    expect(summarizeToolInput({ objective: "Trace lock lifecycle" })).toBe("Trace lock lifecycle");
    expect(summarizeToolInput({ description: "Scan router routes" })).toBe("Scan router routes");
  });

  test("inferToolShape parses structured subagent input and agentStatuses output", () => {
    const shape = inferToolShape({
      kind: "tool",
      category: "subagent",
      toolName: "spawn_agent",
      title: "explorer: Inspect lock lifecycle",
      status: "done",
      detail: JSON.stringify({
        tool: "spawn_agent",
        nickname: "explorer",
        agentType: "researcher",
        prompt: "Inspect lock lifecycle in run_supervisor.ts",
      }),
      output: JSON.stringify({
        "thread-abc123456789": {
          status: "completed",
          message: "Found read/write lock separation in run_supervisor.ts",
        },
      }),
    });

    expect(shape.kind).toBe("subagent");
    if (shape.kind === "subagent") {
      expect(shape.action).toBe("spawn");
      expect(shape.agentLabel).toBe("explorer");
      expect(shape.prompt).toBe("Inspect lock lifecycle in run_supervisor.ts");
      expect(shape.agentStatuses).toEqual([{ id: "thread-abc123456789", status: "completed" }]);
      expect(shape.resultPreview).toContain("Found read/write lock separation");
    }

    const waitShape = inferToolShape({
      kind: "tool",
      category: "subagent",
      toolName: "wait",
      title: "等待 2 个子代理",
      status: "done",
      detail: JSON.stringify({ tool: "wait", receiverThreadIds: ["t1", "t2"] }),
    });
    expect(waitShape.kind).toBe("subagent");
    if (waitShape.kind === "subagent") {
      expect(waitShape.action).toBe("wait");
    }
  });

  test("buildProcessTimeline nests child tools under parentCallId and groups consecutive subagent lifecycle calls with deduplicated counts", () => {
    const events: RunTraceEvent[] = [
      {
        seq: 1,
        ts: 1000,
        type: "tool.start",
        turnIndex: 1,
        callId: "sub-1",
        toolName: "spawn_agent",
        category: "subagent",
        summary: "explorer-1: Check auth",
        inputText: JSON.stringify({ tool: "spawn_agent", nickname: "explorer-1", prompt: "Check auth" }),
      },
      {
        seq: 2,
        ts: 1100,
        type: "tool.start",
        turnIndex: 1,
        callId: "child-1",
        parentCallId: "sub-1",
        toolName: "read_file",
        category: "read",
        summary: "src/auth.ts",
      },
      {
        seq: 3,
        ts: 1200,
        type: "tool.end",
        turnIndex: 1,
        callId: "child-1",
        parentCallId: "sub-1",
        toolName: "read_file",
        category: "read",
        summary: "src/auth.ts",
        durationMs: 100,
      },
      {
        seq: 4,
        ts: 1250,
        type: "tool.start",
        turnIndex: 1,
        callId: "child-2",
        parentCallId: "sub-1",
        toolName: "grep",
        category: "search",
        summary: "verifyToken",
      },
      {
        seq: 5,
        ts: 1350,
        type: "tool.end",
        turnIndex: 1,
        callId: "child-2",
        parentCallId: "sub-1",
        toolName: "grep",
        category: "search",
        summary: "verifyToken",
        durationMs: 100,
      },
      {
        seq: 6,
        ts: 1500,
        type: "tool.end",
        turnIndex: 1,
        callId: "sub-1",
        toolName: "spawn_agent",
        category: "subagent",
        summary: "explorer-1: Check auth",
        output: "Auth verified",
        durationMs: 500,
      },
      {
        seq: 7,
        ts: 1510,
        type: "tool.start",
        turnIndex: 1,
        callId: "sub-2",
        toolName: "spawn_agent",
        category: "subagent",
        summary: "explorer-2: Check routes",
        inputText: JSON.stringify({ tool: "spawn_agent", nickname: "explorer-2", prompt: "Check routes" }),
      },
      {
        seq: 8,
        ts: 1910,
        type: "tool.end",
        turnIndex: 1,
        callId: "sub-2",
        toolName: "spawn_agent",
        category: "subagent",
        summary: "explorer-2: Check routes",
        output: "Routes verified",
        durationMs: 400,
      },
      {
        seq: 9,
        ts: 1920,
        type: "tool.start",
        turnIndex: 1,
        callId: "wait-1",
        toolName: "wait",
        category: "subagent",
        summary: "等待 2 个子代理",
        inputText: JSON.stringify({ tool: "wait", receiverThreadIds: ["sub-1", "sub-2"] }),
      },
      {
        seq: 10,
        ts: 2020,
        type: "tool.end",
        turnIndex: 1,
        callId: "wait-1",
        toolName: "wait",
        category: "subagent",
        summary: "等待 2 个子代理",
        durationMs: 100,
      },
      {
        seq: 11,
        ts: 2030,
        type: "tool.start",
        turnIndex: 1,
        callId: "close-1",
        toolName: "close_agent",
        category: "subagent",
        summary: "关闭 2 个子代理",
        inputText: JSON.stringify({ tool: "close_agent", receiverThreadIds: ["sub-1", "sub-2"] }),
      },
      {
        seq: 12,
        ts: 2080,
        type: "tool.end",
        turnIndex: 1,
        callId: "close-1",
        toolName: "close_agent",
        category: "subagent",
        summary: "关闭 2 个子代理",
        durationMs: 50,
      },
    ];

    const nodes = buildProcessTimeline(events);
    expect(nodes).toHaveLength(1);
    const group = nodes[0]!;
    expect(group.kind).toBe("subagent_group");
    if (group.kind === "subagent_group") {
      expect(group.entries).toHaveLength(4);
      expect(group.entries[0]!.children).toHaveLength(2);
      // Deduplicates wait & close_agent from spawned count!
      expect(group.spawnedCount).toBe(2);
      expect(group.completedCount).toBe(2);
      expect(group.runningCount).toBe(0);
      expect(group.errorCount).toBe(0);
      expect(group.durationMs).toBe(1050);
    }

    const flat = flattenTimelineSteps(nodes);
    expect(flat.map((s) => s.id)).toEqual(["sub-1", "child-1", "child-2", "sub-2", "wait-1", "close-1"]);

    const summary = summarizeTimelineNodes(nodes);
    expect(summary?.readFiles).toBe(2);
    expect(summary?.totalTools).toBe(6);
  });
});
