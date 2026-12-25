import { describe, expect, test } from "bun:test";
import type { ElicitationField } from "../../src/core/types.ts";
import { resolveElicitationInstructions, splitOptionLabel } from "../../src/web/lib/elicitationDisplay.ts";

const singleField: ElicitationField[] = [
  { key: "q1", kind: "single_select", title: "选择部署方案", required: true },
];

const multiFields: ElicitationField[] = [
  { key: "q1", kind: "text", title: "连接名称", required: true },
  { key: "q2", kind: "number", title: "服务端口", required: true },
];

describe("elicitationDisplay", () => {
  test("suppresses synthesized message for tool-native and async sources using structured metadata", () => {
    expect(
      resolveElicitationInstructions({
        message: "模型有 2 个问题需要你确认",
        source: "acp_tool_question",
        fields: multiFields,
      }),
    ).toBeNull();
    expect(
      resolveElicitationInstructions({
        message: "模型有 2 个问题需要你确认",
        source: "codex_user_input",
        fields: multiFields,
      }),
    ).toBeNull();
    expect(
      resolveElicitationInstructions({
        message: "模型有 2 个问题等待你回复",
        isAsync: true,
        fields: multiFields,
      }),
    ).toBeNull();
  });

  test("preserves genuine ACP/MCP server instructions while skipping empty, duplicate, and ACP bridge placeholder", () => {
    expect(
      resolveElicitationInstructions({
        message: "服务器说明：请先填写连接名与端口再继续迁移。",
        source: "codex_mcp_elicitation",
        fields: multiFields,
      }),
    ).toBe("服务器说明：请先填写连接名与端口再继续迁移。");

    expect(
      resolveElicitationInstructions({
        message: "The agent has a question.",
        source: "acp_elicitation",
        fields: multiFields,
      }),
    ).toBeNull();

    expect(
      resolveElicitationInstructions({
        message: "选择部署方案",
        source: "acp_elicitation",
        fields: singleField,
      }),
    ).toBeNull();

    expect(
      resolveElicitationInstructions({
        message: "",
        source: "acp_elicitation",
        fields: multiFields,
      }),
    ).toBeNull();
  });

  test("splits Chinese and ASCII colon option labels into title + description", () => {
    expect(
      splitOptionLabel(
        "行内轻量加载态 + 后端 hub/state 预带活跃任务：侧边栏不再撑开骨架块，本地/新版节点刷新一次到位零跳动",
      ),
    ).toEqual({
      title: "行内轻量加载态 + 后端 hub/state 预带活跃任务",
      description: "侧边栏不再撑开骨架块，本地/新版节点刷新一次到位零跳动",
    });

    expect(
      splitOptionLabel("Inline spinner: removes sidebar skeletons and shows a tiny delayed spinner"),
    ).toEqual({
      title: "Inline spinner",
      description: "removes sidebar skeletons and shows a tiny delayed spinner",
    });
  });

  test("keeps explicit description, short pairs, URLs, and parenthesized colons intact", () => {
    expect(splitOptionLabel("方案 A：细节", "已有说明")).toEqual({
      title: "方案 A：细节",
      description: "已有说明",
    });
    expect(splitOptionLabel("仅当前活跃项目显示骨架屏")).toEqual({
      title: "仅当前活跃项目显示骨架屏",
    });
    expect(splitOptionLabel("端口：8080")).toEqual({
      title: "端口：8080",
    });
    expect(splitOptionLabel("方案（注意：仅测试用）")).toEqual({
      title: "方案（注意：仅测试用）",
    });
    expect(splitOptionLabel("https://example.com/oauth")).toEqual({
      title: "https://example.com/oauth",
    });
  });
});
