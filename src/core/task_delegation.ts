import { MangosteenError } from "./errors.ts";
import { mutateTask } from "./task_store.ts";
import { MAX_TASK_MESSAGES, type TaskMessage, type ReviewReport } from "./types.ts";

export type Delegation = NonNullable<TaskMessage["delegation"]>;

export function delegationVersions(messages: TaskMessage[], tree?: string | null, tip?: string | null, baseline?: string | null) {
  const versions: Record<string, "unknown" | "matching" | "stale"> = {};
  for (const m of messages) {
    const d = m.delegation;
    if (!d || !m.runId) continue;
    versions[m.runId] = !tree || !tip || !baseline ? "unknown"
      : d.tree === tree && d.tip === tip && d.baseline === baseline ? "matching" : "stale";
  }
  return versions;
}

// Reserve and archive in the same message. Child IDs never occupy the lead run list.
export async function reserveDelegation(root: string, taskId: string, runId: string,
  target: { harness: string; model: string }, input: Omit<Delegation, "status" | "dispatchSeq">, check: () => void) {
  await mutateTask(root, taskId, undefined, (state, now) => {
    check();
    const parent = state.runs.find(run => run.id === input.delegatedByRunId);
    if (state.status !== "open" || !parent || parent.status !== "running" || parent.action !== "turn" || parent.rewound ||
        !state.messages.some(m => m.role === "user" && m.id === input.sourceMessageId && m.checkpoint?.gitCommit === input.commit) ||
        state.messages.some(m => m.delegation && (m.delegation.status === "running" ||
          m.delegation.delegatedByRunId === parent.id))) {
      throw new MangosteenError("conflict", "主运行已结束或已有只读委派");
    }
    const dispatchSeq = (state.nextDispatchSeq ?? 0) + 1;
    const message: TaskMessage = {
      id: `msg-${runId}`, runId, role: "system", at: now, text: "只读委派进行中",
      harness: target.harness, model: target.model,
      delegation: { ...input, dispatchSeq, status: "running" },
    };
    const messages = [...state.messages, message];
    if (messages.length > MAX_TASK_MESSAGES) messages.splice(1, 1);
    return { state: { ...state, nextDispatchSeq: dispatchSeq, messages } };
  });
}

export type ChildOutcome =
  | { status: "succeeded"; summary: string; evidence?: string; decision?: string; verdict?: ReviewReport["verdict"] }
  | { status: "cancelled" | "failed"; summary: string };

export async function settleDelegation(root: string, taskId: string, runId: string, result: ChildOutcome,
  keys?: { scope: string; requirements: string }, signal?: AbortSignal) {
  return mutateTask(root, taskId, undefined, (state, now) => {
    const prior = state.messages.find(m => m.runId === runId && m.delegation);
    const d = prior?.delegation;
    if (!prior || !d || d.status !== "running") return { state };
    const outcome: ChildOutcome = signal?.aborted ? { status: "cancelled", summary: "委派已取消" } : result;
    const success = outcome.status === "succeeded" ? outcome : undefined;
    // A file-scoped review never certifies an entire project, even on an unchanged tree.
    const report: ReviewReport | undefined = d.kind === "review" && success?.verdict && keys ? {
      id: runId, reviewerHarness: prior.harness!, reviewerModel: prior.model!,
      verdict: success.verdict, summary: success.summary, markdown: success.evidence ?? success.summary,
      reviewedAt: now, reviewedCommit: d.commit, reviewedCodeTreeHash: d.tree, reviewedBaseBranchHead: d.tip,
      evidence: { ...keys, dispatchSeq: d.dispatchSeq, baselineHead: d.baseline, coverage: "partial" },
    } : undefined;
    const settled: TaskMessage = {
      ...prior, text: outcome.summary, at: now,
      delegation: { ...d, status: outcome.status, evidence: success?.evidence, decision: success?.decision },
      ...(report ? { role: "reviewer", reviewReport: report } : {}),
    };
    return { state: { ...state, messages: state.messages.map(m => m === prior ? settled : m) } };
  });
}
