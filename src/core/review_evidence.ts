import { createHash } from "node:crypto";
import type { ReviewReport, TaskState } from "./types.ts";

export function reviewKeys(task: TaskState) {
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const requests = task.messages.filter(m => m.role === "user" && (!m.slashCommand || m.slashCommand === "plan"));
  const focus = [...task.messages].reverse().find(m => m.role === "user" && m.slashCommand === "review");
  return {
    requirements: digest(requests.map(m => [m.id, m.text, m.attachments, m.mentions])),
    scope: digest(["project-v1", task.worktree.baseHead, task.worktree.baseRef, task.worktree.baseBranch, focus?.text.trim() ?? ""]),
  };
}

// Messages are the existing archive. Never let completion order or an incomplete review
// overwrite a later applicable conclusion, including when returning to an earlier tree.
export function selectReview(task: TaskState, tree?: string | null, tip?: string | null, baseline?: string | null): ReviewReport | null {
  const previous = task.latestReview;
  if (task.status === "closed") return previous;
  const reports = task.messages.flatMap(m => !m.delegation && m.reviewReport?.evidence ? [m.reviewReport] : []);
  if (previous?.evidence) reports.push(previous);
  if (!reports.length) return previous;
  const { requirements, scope } = reviewKeys(task);
  let best: ReviewReport | null = null;
  for (const report of reports) {
    const e = report.evidence!;
    if (!tree || !tip || report.reviewedCodeTreeHash !== tree || report.reviewedBaseBranchHead !== tip ||
        e.coverage !== "full" || e.scope !== scope || e.requirements !== requirements ||
        (baseline !== undefined && e.baselineHead !== (baseline ?? tip))) continue;
    if (!best || e.dispatchSeq > best.evidence!.dispatchSeq) best = report;
  }
  return best;
}
