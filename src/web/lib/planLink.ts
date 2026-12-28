import type { AgentRunRecord, TaskMessage } from "../../core/types.ts";

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/**
 * Resolves the single assistant message ID that should render the "查看方案" link.
 * There is one mutable plan.md per task, so never attach it to historical Plan replies.
 */
export function resolvePlanLinkMessageId(input: {
  messages: ReadonlyArray<Pick<TaskMessage, "id" | "role" | "runId" | "text" | "questions">>;
  runs: ReadonlyArray<Pick<AgentRunRecord, "id" | "action" | "status" | "rewound">>;
  planMarkdown?: string | null;
}): string | null {
  const document = normalizeLineEndings(input.planMarkdown ?? "").trim();
  if (!document) return null;
  for (let i = input.runs.length - 1; i >= 0; i--) {
    const run = input.runs[i]!;
    if (run.action !== "plan" || run.rewound) continue;
    if (run.status !== "succeeded") return null;
    const reply = input.messages.find((m) => m.runId === run.id && m.role === "assistant");
    if (!reply || reply.questions?.length) return null;
    return normalizeLineEndings(reply.text).includes(document) ? null : reply.id;
  }
  return null;
}
