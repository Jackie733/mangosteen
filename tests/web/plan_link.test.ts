import { describe, expect, test } from "bun:test";
import type { AgentRunRecord, TaskMessage } from "../../src/core/types.ts";
import { resolvePlanLinkMessageId } from "../../src/web/lib/planLink.ts";

type RunInput = Pick<AgentRunRecord, "id" | "action" | "status" | "rewound">;
type MsgInput = Pick<TaskMessage, "id" | "role" | "runId" | "text" | "questions">;

function planRun(id: string, overrides: Partial<RunInput> = {}): RunInput {
  return {
    id,
    action: "plan",
    status: "succeeded",
    ...overrides,
  };
}

function assistantMsg(id: string, runId: string, text: string, overrides: Partial<MsgInput> = {}): MsgInput {
  return {
    id,
    role: "assistant",
    runId,
    text,
    ...overrides,
  };
}

describe("resolvePlanLinkMessageId", () => {
  test("returns null when planMarkdown is absent or whitespace-only", () => {
    const runs = [planRun("run-1")];
    const messages = [assistantMsg("msg-1", "run-1", "已更新方案摘要。")];

    expect(resolvePlanLinkMessageId({ messages, runs, planMarkdown: null })).toBeNull();
    expect(resolvePlanLinkMessageId({ messages, runs, planMarkdown: undefined })).toBeNull();
    expect(resolvePlanLinkMessageId({ messages, runs, planMarkdown: "  \r\n\t  " })).toBeNull();
  });

  test("normalizes CRLF and LF before checking inline document containment", () => {
    const runs = [planRun("run-1")];

    // plan.md uses CRLF, assistant reply uses LF -> already inline, suppress redundant link.
    expect(
      resolvePlanLinkMessageId({
        runs,
        messages: [assistantMsg("msg-1", "run-1", "方案如下：\n\n# 实施计划\n\n- 第一步\n- 第二步\n")],
        planMarkdown: "# 实施计划\r\n\r\n- 第一步\r\n- 第二步\r\n",
      }),
    ).toBeNull();

    // plan.md uses LF, assistant reply uses CRLF -> already inline, suppress redundant link.
    expect(
      resolvePlanLinkMessageId({
        runs,
        messages: [assistantMsg("msg-1", "run-1", "# 实施计划\r\n\r\n- 第一步\r\n- 第二步")],
        planMarkdown: "\n# 实施计划\n\n- 第一步\n- 第二步\n",
      }),
    ).toBeNull();

    // Reply is only a summary that does not contain the document -> return link target.
    expect(
      resolvePlanLinkMessageId({
        runs,
        messages: [assistantMsg("msg-1", "run-1", "已完成方案并写入 plan.md。")],
        planMarkdown: "# 实施计划\r\n\r\n- 第一步\r\n- 第二步\r\n",
      }),
    ).toBe("msg-1");
  });

  test("falls back to earlier non-rewound plan run when the latest plan run is rewound", () => {
    const planMarkdown = "# 方案 v1\n\n- 步骤一";
    const runs = [
      planRun("run-1"),
      planRun("run-2", { rewound: true }),
    ];
    const messages = [
      assistantMsg("msg-1", "run-1", "已写入第一版方案摘要。"),
      assistantMsg("msg-2", "run-2", "已写入第二版方案摘要。"),
    ];

    expect(resolvePlanLinkMessageId({ messages, runs, planMarkdown })).toBe("msg-1");
  });

  test("suppresses link when the latest non-rewound plan run failed, is running, cancelled, or asked questions", () => {
    const planMarkdown = "# 方案\n\n- 细节";
    const earlierRun = planRun("run-1");
    const earlierMsg = assistantMsg("msg-1", "run-1", "旧版方案摘要。");

    for (const status of ["running", "failed", "cancelled"] as const) {
      expect(
        resolvePlanLinkMessageId({
          runs: [earlierRun, planRun("run-2", { status })],
          messages: [earlierMsg, assistantMsg("msg-2", "run-2", "最新回复")],
          planMarkdown,
        }),
      ).toBeNull();
    }

    // Latest succeeded plan run returned clarification questions -> suppress link (do not fall back to run-1).
    expect(
      resolvePlanLinkMessageId({
        runs: [earlierRun, planRun("run-2")],
        messages: [
          earlierMsg,
          assistantMsg("msg-2", "run-2", "请先确认以下问题：", {
            questions: [
              {
                key: "scope",
                kind: "single_select",
                header: "范围",
                title: "是否保留兼容层？",
                required: true,
                options: [
                  { label: "保留", value: "keep" },
                  { label: "移除", value: "remove" },
                ],
              },
            ],
          }),
        ],
        planMarkdown,
      }),
    ).toBeNull();
  });

  test("scopes the link to only the latest plan turn across multiple plan and non-plan turns", () => {
    const planMarkdown = "# 方案 v2\n\n- 新步骤";
    const runs: RunInput[] = [
      planRun("run-1"),
      planRun("run-2"),
      { id: "run-3", action: "turn", status: "succeeded" },
      { id: "run-4", action: "review", status: "succeeded" },
    ];
    const messages: MsgInput[] = [
      assistantMsg("msg-1", "run-1", "第一版方案摘要。"),
      { id: "msg-user-2", role: "user", runId: "run-2", text: "/plan 更新方案" },
      assistantMsg("msg-2", "run-2", "第二版方案摘要。"),
      assistantMsg("msg-3", "run-3", "已开始实现。"),
      assistantMsg("msg-4", "run-4", "审查通过。"),
    ];

    // Only the latest plan reply receives the link, unaffected by later non-plan runs.
    expect(resolvePlanLinkMessageId({ messages, runs, planMarkdown })).toBe("msg-2");

    // If the latest plan reply already includes the full document inline, do NOT fall back to the earlier plan reply.
    expect(
      resolvePlanLinkMessageId({
        runs,
        messages: [
          assistantMsg("msg-1", "run-1", "第一版方案摘要。"),
          assistantMsg("msg-2", "run-2", `完整方案如下：\n\n${planMarkdown}`),
          assistantMsg("msg-3", "run-3", "已开始实现。"),
        ],
        planMarkdown,
      }),
    ).toBeNull();
  });
});
