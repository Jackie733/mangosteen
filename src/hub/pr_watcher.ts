import {
  appendTaskMessage,
  listTasks,
  readTaskState,
  syncTaskPrStatus,
  updateTaskMeta,
} from "../core/engine.ts";
import { canonicalRoot } from "../core/fs.ts";
import type { GiteeApiDeps } from "../core/gitee.ts";
import type { GitHubCommandDeps } from "../core/github.ts";

export const DEFAULT_PR_WATCH_INTERVAL_MS = 3 * 60_000;
const MAX_PR_SYNC_CONCURRENCY = 2;
const MAX_NOTIFIED_CI_FAILURES = 512;

export interface PrWatcherOptions {
  getRoots: () => string[];
  intervalMs?: number;
  githubDeps?: GitHubCommandDeps;
  giteeDeps?: GiteeApiDeps;
  isTaskBusy?: (root: string, taskId: string) => boolean;
  onTaskUpdated?: (root: string, taskId: string) => void;
  onWorktreeCleaned?: (root: string, taskId: string) => void;
  onAttention?: (event: {
    root: string;
    taskId: string;
    kind: "failed" | "ready";
    title: string;
    body: string;
  }) => void;
}

export interface PrWatchPollSummary {
  checked: number;
  merged: number;
  ciFailuresNotified: number;
  errors: number;
}

export class PrWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private readonly notifiedCiFailures = new Set<string>();

  constructor(private readonly opts: PrWatcherOptions) {}

  start(): void {
    if (this.timer) return;
    const interval = this.opts.intervalMs ?? DEFAULT_PR_WATCH_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, interval);
    if (typeof (this.timer as { unref?: () => void }).unref === "function") {
      (this.timer as { unref: () => void }).unref();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollOnce(): Promise<PrWatchPollSummary> {
    if (this.polling) {
      return { checked: 0, merged: 0, ciFailuresNotified: 0, errors: 0 };
    }
    this.polling = true;
    const summary: PrWatchPollSummary = {
      checked: 0,
      merged: 0,
      ciFailuresNotified: 0,
      errors: 0,
    };

    try {
      const targets: Array<{ root: string; taskId: string; prNumber: number }> = [];
      for (const rawRoot of this.opts.getRoots()) {
        let base: string;
        try {
          base = canonicalRoot(rawRoot);
        } catch {
          continue;
        }
        let openTasks: ReturnType<typeof listTasks>;
        try {
          openTasks = listTasks(base, { scope: "open" });
        } catch {
          continue;
        }
        for (const item of openTasks) {
          if (!item.hasDelivery) continue;
          try {
            const state = readTaskState(base, item.id);
            const pr = state.delivery?.pr;
            if (pr && pr.state === "open") {
              targets.push({ root: base, taskId: item.id, prNumber: pr.number });
            }
          } catch {
            // Skip unreadable task
          }
        }
      }

      if (targets.length === 0) return summary;

      // Bounded concurrency pool (<= 2)
      let cursor = 0;
      const worker = async () => {
        while (cursor < targets.length) {
          const target = targets[cursor++]!;
          summary.checked += 1;
          try {
            const res = await syncTaskPrStatus(target.root, target.taskId, {
              safeAutoCleanup: true,
              isTaskBusy: this.opts.isTaskBusy?.(target.root, target.taskId) ?? false,
              githubDeps: this.opts.githubDeps,
              giteeDeps: this.opts.giteeDeps,
            });
            if (res.merged) {
              summary.merged += 1;
              if (res.cleanedWorktree) {
                this.opts.onWorktreeCleaned?.(target.root, target.taskId);
              }
              if (res.retainedWorktree) {
                const reasonText =
                  res.retainReason === "task_busy" || res.retainReason === "worktree_locked"
                    ? `远端 PR #${res.pr.number} 已合并，但当前任务或 Worktree 正在执行中，已保留工作区`
                    : res.retainReason === "git_unreadable"
                      ? `远端 PR #${res.pr.number} 已合并，但未能读取本地 Git 状态，已保留工作区`
                      : `远端 PR #${res.pr.number} 已合并，但本地 Worktree 仍有未提交改动或新提交，已保留工作区`;
                await updateTaskMeta(target.root, target.taskId, {
                  attentionReason: reasonText,
                }).catch(() => {});
                this.opts.onAttention?.({
                  root: target.root,
                  taskId: target.taskId,
                  kind: "ready",
                  title: `Mangosteen · PR #${res.pr.number} 已合并（保留本地 Worktree）`,
                  body: reasonText,
                });
              }
              this.opts.onTaskUpdated?.(target.root, target.taskId);
              continue;
            }

            if (res.pr.provider === "github" && res.pr.ciStatus === "failure") {
              const dedupeKey = `${target.root}::${target.taskId}::${res.pr.number}::${res.pr.headRefOid ?? "unknown"}`;
              if (!this.notifiedCiFailures.has(dedupeKey)) {
                this.notifiedCiFailures.add(dedupeKey);
                while (this.notifiedCiFailures.size > MAX_NOTIFIED_CI_FAILURES) {
                  const oldest = this.notifiedCiFailures.values().next().value;
                  if (!oldest) break;
                  this.notifiedCiFailures.delete(oldest);
                }
                summary.ciFailuresNotified += 1;
                const failedList =
                  res.pr.ciFailedNames && res.pr.ciFailedNames.length > 0
                    ? res.pr.ciFailedNames.join(", ")
                    : "GitHub CI";
                const msg = `PR #${res.pr.number} 远端 CI 失败：${failedList}`;
                await appendTaskMessage(target.root, target.taskId, {
                  role: "system",
                  text: msg,
                }).catch(() => {});
                await updateTaskMeta(target.root, target.taskId, {
                  attentionReason: msg,
                }).catch(() => {});
                this.opts.onAttention?.({
                  root: target.root,
                  taskId: target.taskId,
                  kind: "failed",
                  title: `Mangosteen · PR #${res.pr.number} CI 失败`,
                  body: msg,
                });
                this.opts.onTaskUpdated?.(target.root, target.taskId);
              }
            }
          } catch {
            summary.errors += 1;
          }
        }
      };

      const workerCount = Math.min(MAX_PR_SYNC_CONCURRENCY, targets.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      return summary;
    } finally {
      this.polling = false;
    }
  }
}
