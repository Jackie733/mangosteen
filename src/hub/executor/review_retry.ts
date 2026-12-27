import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { computeCommitContentTreeFingerprint, observeGitSnapshot } from "../../core/git.ts";
import { revParseCommit } from "../../core/git/commands.ts";
import { resolveBaseBranchTipAsync } from "../../core/task_worktree.ts";
import { MangosteenError } from "../../core/errors.ts";
import type { ModelTarget, TaskState } from "../../core/types.ts";
import { isRecord, isSafeInt, TOKEN_ID_RE, validateModelTarget } from "../../core/validate.ts";
import { parseSlashCommand, type StartRunOptions } from "./types.ts";

function invalid(): never {
  throw new MangosteenError("invalid_input", "审查重试参数无效");
}

export function parseReviewRetry(raw: unknown) {
  if (!isRecord(raw) || Object.keys(raw).some(k => !["runId", "revision", "idempotencyKey", "target"].includes(k))) {
    return invalid();
  }
  const { runId, revision, idempotencyKey } = raw;
  if (typeof runId !== "string" || !TOKEN_ID_RE.test(runId) || !isSafeInt(revision, 1) ||
      typeof idempotencyKey !== "string" || !TOKEN_ID_RE.test(idempotencyKey)) return invalid();
  let target: ModelTarget | undefined;
  if (raw.target !== undefined) {
    if (!isRecord(raw.target) || Object.keys(raw.target).some(k => !["harness", "model", "reasoningEffort"].includes(k))) {
      return invalid();
    }
    try {
      target = validateModelTarget(raw.target, "target");
    } catch {
      return invalid();
    }
  }
  const requestHash = createHash("sha256").update(JSON.stringify([runId, revision, target])).digest("hex");
  return { receipt: { retryOfRunId: runId, idempotencyKey, requestHash }, revision, target };
}

export function unavailableReview(): never {
  throw new MangosteenError("conflict", "原审查版本不可用，请使用 /review 重新审查当前版本");
}

// Check again under the code-root read lock, after prompt construction and before durable acceptance.
export async function verifyReviewVersion(
  root: string,
  codeRoot: string,
  taskId: string,
  retry: NonNullable<StartRunOptions["retry"]>,
  baseBranch?: string | null,
  baseRef?: string | null,
): Promise<void> {
  const ref = `refs/mangosteen/reviews/${taskId}/${retry.receipt.retryOfRunId}`;
  const [snapshot, tip, original] = await Promise.all([
    observeGitSnapshot(codeRoot, { bypassCoalesce: true }),
    resolveBaseBranchTipAsync(root, baseBranch, baseRef),
    revParseCommit(codeRoot, ref).then(oid => oid && computeCommitContentTreeFingerprint(codeRoot, oid)),
  ]);
  if (snapshot?.fingerprint !== retry.input.codeTreeHash || original !== retry.input.codeTreeHash ||
      tip !== retry.input.baseBranchHead) unavailableReview();
}

// A retry never appends a user turn or interprets client text as a command.
export function resolveReviewRetry(root: string, task: TaskState, request: ReturnType<typeof parseReviewRetry>):
  { runId: string } | { options: StartRunOptions } {
  const { receipt, revision, target } = request;
  const source = task.runs.find(run => run.id === receipt.retryOfRunId);
  if (task.status !== "open" || !source || source.taskId !== task.id || source.rewound ||
      source.action !== "review" || source.status !== "failed" || source.dispatchReason !== "slash_review" ||
      !source.reviewInput) return unavailableReview();

  // Look up a lost response before comparing revisions. Acceptance itself advances the task.
  const accepted = task.runs.find(run => run.reviewRetry?.idempotencyKey === receipt.idempotencyKey);
  if (accepted) {
    if (accepted.rewound || accepted.reviewRetry?.requestHash !== receipt.requestHash) {
      throw new MangosteenError("conflict", "重试请求已失效或参数不同");
    }
    return { runId: accepted.id };
  }
  if (task.revision !== revision || task.runs.filter(run => run.action !== "summarize").at(-1) !== source ||
      task.runs.some(run => run.reviewRetry?.retryOfRunId === source.id)) {
    throw new MangosteenError("revision_conflict", "任务已更新，请刷新后重试");
  }
  const input = source.reviewInput;
  const message = task.messages.find(m => m.id === input.sourceMessageId);
  if (!message || message.role !== "user" || message.slashCommand !== "review" ||
      !task.worktree.enabled || !task.worktree.path || !existsSync(task.worktree.path)) return unavailableReview();
  const { command, rest } = parseSlashCommand(message.text);
  if (command !== "review") return unavailableReview();
  const runnerOverride = target ?? validateModelTarget({
    harness: source.harness, model: source.model, reasoningEffort: source.reasoningEffort,
  }, "原审查模型");
  return {
    options: {
      root,
      taskId: task.id,
      action: "review",
      dispatchReason: "slash_review",
      userText: rest,
      userMessageId: message.id,
      runnerOverride,
      retry: { input, receipt, revision },
      // An explicit retry owns exactly one attempt. Do not silently add an ACP retry.
      retriedTransientHandshake: true,
    },
  };
}
