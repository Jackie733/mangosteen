import { MangosteenError } from "./errors.ts";
import { mutateTask } from "./task_store.ts";
import { MAX_TASK_MESSAGES, type TaskMessage, type TaskState, type ReviewReport } from "./types.ts";

export type Delegation = NonNullable<TaskMessage["delegation"]>;

export function trimTaskMessages(messages: TaskMessage[]): TaskMessage[] {
  const next = [...messages];
  while (next.length > MAX_TASK_MESSAGES) {
    const oldest = next[0]!;
    // Keep the original request across long review/fix loops, not just its generated title.
    const preserveFirst = oldest.role === "user" && (!oldest.slashCommand || oldest.slashCommand === "plan");
    const isProtectedDelegation = (m: TaskMessage) =>
      Boolean(
        m.delegation &&
        (m.delegation.status === "running" ||
          (m.delegation.status === "succeeded" && !m.delegation.deliveredToRunId)),
      );
    let index = next.findIndex((m, i) => (!preserveFirst || i > 0) && !isProtectedDelegation(m));
    if (index === -1) {
      index = next.findIndex((m, i) => (!preserveFirst || i > 0) && m.delegation?.status !== "running");
    }
    if (index === -1) {
      index = preserveFirst && next.length > 1 ? 1 : 0;
    }
    next.splice(index, 1);
  }
  return next;
}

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
          m.delegation.delegatedByRunId === parent.id ||
          m.delegation.sourceMessageId === input.sourceMessageId))) {
      throw new MangosteenError("conflict", "主运行已结束或已有只读委派");
    }
    const dispatchSeq = (state.nextDispatchSeq ?? 0) + 1;
    const message: TaskMessage = {
      id: `msg-${runId}`, runId, role: "system", at: now, text: "只读委派进行中",
      harness: target.harness, model: target.model,
      delegation: { ...input, dispatchSeq, status: "running" },
    };
    const messages = trimTaskMessages([...state.messages, message]);
    return { state: { ...state, nextDispatchSeq: dispatchSeq, messages } };
  });
}

export type ChildOutcome =
  | { status: "succeeded"; summary: string; evidence?: string; decision?: string; verdict?: ReviewReport["verdict"] }
  | { status: "cancelled" | "failed"; summary: string; needsVerification?: boolean };

export async function settleDelegation(root: string, taskId: string, runId: string, result: ChildOutcome,
  keys?: { scope: string; requirements: string }, signal?: AbortSignal): Promise<{
  state: TaskState;
  settled: boolean;
  status?: Delegation["status"];
}> {
  let settled = false;
  let finalStatus: Delegation["status"] | undefined;
  const state = await mutateTask(root, taskId, undefined, (state, now) => {
    const prior = state.messages.find(m => m.runId === runId && m.delegation);
    const d = prior?.delegation;
    if (!prior || !d) return { state };
    if (d.status !== "running") {
      finalStatus = d.status;
      return { state };
    }
    let outcome: ChildOutcome;
    if (signal?.aborted) {
      const needsVerification = result.status !== "succeeded" ? result.needsVerification : undefined;
      if (signal.reason === "timeout") {
        outcome = {
          status: "failed",
          summary: result.status === "failed" ? result.summary : "只读委派超时，未取得有效结果",
          ...(needsVerification ? { needsVerification: true } : {}),
        };
      } else {
        outcome = {
          status: "cancelled",
          summary: result.status === "cancelled" ? result.summary : "委派已取消",
          ...(needsVerification ? { needsVerification: true } : {}),
        };
      }
    } else {
      outcome = result;
    }
    const success = outcome.status === "succeeded" ? outcome : undefined;
    const needsVerification = outcome.status !== "succeeded" && outcome.needsVerification === true;
    // A file-scoped review never certifies an entire project, even on an unchanged tree.
    const report: ReviewReport | undefined = d.kind === "review" && success?.verdict && keys ? {
      id: runId, reviewerHarness: prior.harness!, reviewerModel: prior.model!,
      verdict: success.verdict, summary: success.summary, markdown: success.evidence ?? success.summary,
      reviewedAt: now, reviewedCommit: d.commit, reviewedCodeTreeHash: d.tree, reviewedBaseBranchHead: d.tip,
      evidence: { ...keys, dispatchSeq: d.dispatchSeq, baselineHead: d.baseline, coverage: "partial" },
    } : undefined;
    const nextDelegation: Delegation = {
      ...d,
      status: outcome.status,
      ...(success?.evidence !== undefined ? { evidence: success.evidence } : {}),
      ...(success?.decision !== undefined ? { decision: success.decision } : {}),
      ...(needsVerification ? { needsVerification: true } : {}),
    };
    const settledMessage: TaskMessage = {
      ...prior, text: outcome.summary, at: now,
      delegation: nextDelegation,
      ...(report ? { role: "reviewer", reviewReport: report } : {}),
    };
    settled = true;
    finalStatus = outcome.status;
    return { state: { ...state, messages: state.messages.map(m => m === prior ? settledMessage : m) } };
  });
  return { state, settled, status: finalStatus };
}

export async function reconcileDelegationDelivery(
  root: string,
  taskId: string,
  childRunId: string,
  action: { kind: "promote"; leadRunId: string } | { kind: "rollback"; leadRunId: string } | { kind: "verify" },
): Promise<TaskState> {
  return mutateTask(root, taskId, undefined, (state) => {
    let changed = false;
    const messages = state.messages.map((m) => {
      const d = m.delegation;
      if (m.runId !== childRunId || !d || d.status !== "succeeded" || d.deliveredToRunId) return m;
      if (action.kind === "promote") {
        if (d.deliveryAttemptRunId !== action.leadRunId) return m;
        changed = true;
        const { deliveryAttemptRunId: _drop, needsVerification: _dropV, ...rest } = d;
        return { ...m, delegation: { ...rest, deliveredToRunId: action.leadRunId } };
      }
      if (action.kind === "rollback") {
        if (d.deliveryAttemptRunId !== action.leadRunId) return m;
        changed = true;
        const { deliveryAttemptRunId: _drop, ...rest } = d;
        return { ...m, delegation: rest };
      }
      if (d.needsVerification) return m;
      changed = true;
      return { ...m, delegation: { ...d, needsVerification: true } };
    });
    return changed ? { state: { ...state, messages }, preserveUpdatedAt: true } : { state };
  });
}
