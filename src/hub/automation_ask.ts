import { generalWorkspaceRoot, isGeneralWorkspace, readTaskState } from "../core/engine.ts";
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import { GENERAL_WORKSPACE_ID } from "../core/types.ts";
import { assertTaskId } from "../core/validate.ts";
import type { AutomationAction, AutomationReport } from "./automation_types.ts";
import type { HubExecutor } from "./executor.ts";
import { parseScopedProjectId } from "./nodes/types.ts";
import { readHubConfig } from "./registry.ts";

function resolveLocalRoot(projectId: string): string {
  if (projectId === GENERAL_WORKSPACE_ID) {
    const root = generalWorkspaceRoot();
    if (!isGeneralWorkspace(root)) throw new MangosteenError("not_found", "未找到通用对话工作区");
    return canonicalRoot(root);
  }
  if (parseScopedProjectId(projectId).isRemote) {
    throw new MangosteenError("forbidden", "自动化只能查询当前设备上的任务");
  }
  const project = readHubConfig().projects.find((entry) => entry.id === projectId);
  if (!project) throw new MangosteenError("not_found", "未找到自动化关联的本地项目");
  return project.root;
}

export async function queryAutomationTask(
  executor: HubExecutor,
  action: Extract<AutomationAction, { kind: "ask" }>,
  signal: AbortSignal,
): Promise<AutomationReport> {
  signal.throwIfAborted();
  const taskId = assertTaskId(action.taskId);
  const root = resolveLocalRoot(action.projectId);
  const { runId } = await executor.consultTask(root, taskId, { question: action.question, automation: true });

  // A fast driver may already have finished. A concurrent lead must not delay this answer.
  if (!signal.aborted && executor.isRunActive(runId)) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const onAbort = () => resolve();
    const unsubscribe = executor.subscribe((event) => {
      // Pipeline errors can emit only task.updated, without run.ended.
      if (event.type !== "run.ended" && event.type !== "task.updated") return;
      if (event.root === root && event.taskId === taskId && !executor.isRunActive(runId)) resolve();
    });
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await promise;
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
    }
  }
  if (signal.aborted) {
    await executor.cancelTaskRun(root, taskId, runId, { exact: true });
    signal.throwIfAborted();
  }

  const state = readTaskState(root, taskId);
  const run = state.runs.find((entry) => entry.id === runId);
  if (run?.status !== "succeeded") {
    const reason = run?.status === "cancelled" ? "只读会诊已取消" : "只读会诊执行失败";
    throw new MangosteenError("execution_failed", run?.errorSummary || reason);
  }
  const report = state.messages.find((message) => message.runId === runId && message.consultation)?.consultation;
  if (!report) throw new MangosteenError("execution_failed", "只读会诊未返回结果");
  return { summary: report.summary, text: report.markdown };
}
