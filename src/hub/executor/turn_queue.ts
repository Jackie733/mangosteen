import { randomBytes } from "node:crypto";
import {
  appendTaskMessage,
  captureTaskMessageCheckpoint,
  clearTaskProviderSessions,
  deleteWorktreeSnapshotRef,
  enqueueTurn,
  ensureTaskWorktreeMounted,
  inspectTaskWorktree,
  isGeneralWorkspace,
  peekQueuedTurn,
  readTaskState,
  removeQueuedTurn,
  removeTaskMessage,
  runTaskChecks,
  taskHandoffPath,
  updateTaskMeta,
} from "../../core/engine.ts";
import { MangosteenError } from "../../core/errors.ts";
import { atomicWriteFile, canonicalRoot } from "../../core/fs.ts";
import { detectLanguageFromText } from "../../core/language.ts";
import type { TaskInteractionMode, TaskMessage } from "../../core/types.ts";
import { buildDeterministicCompaction, buildLivingHandoffMarkdown } from "../context_brief.ts";
import { buildSteerPromptText } from "../prompt.ts";
import type { RunSupervisor } from "./run_supervisor.ts";
import {
  makeTaskKey,
  parseSlashCommand,
  type ConsultTaskInput,
  type ConsultTaskResult,
  type DispatchTurnInput,
  type DispatchTurnResult,
  type ExecutorEventEmitter,
  type StartRunOptions,
} from "./types.ts";

function buildDefaultPlanPrompt(isGeneral: boolean, messages?: readonly TaskMessage[]): string {
  const recentUserText = (messages ?? [])
    .filter((m) => m.role === "user" && m.text.trim())
    .slice(-4)
    .map((m) => m.text)
    .join("\n");
  const useChinese = recentUserText.trim().length > 0 && detectLanguageFromText(recentUserText) === "zh-CN";
  if (useChinese) {
    return isGeneral
      ? "请梳理当前讨论并撰写或更新结构化方案文档（plan.md）。"
      : "请分析当前需求并撰写或更新技术方案（plan.md）。";
  }
  return isGeneral
    ? "Synthesize the current discussion and write or update a structured plan document (plan.md)."
    : "Analyze the current request and write or update a structured technical plan (plan.md).";
}

/**
 * Unified turn dispatcher & peek-then-ack persistent queue drainer.
 * Ensures /check and /compact hold busy reservations, never stall subsequent
 * queued turns, and never drop queued turns on startup failures.
 */
export class TurnDispatcher {
  private readonly drainingTasks = new Set<string>();
  private readonly drainAgainTasks = new Set<string>();

  constructor(
    private readonly deps: {
      supervisor: RunSupervisor;
      emit: ExecutorEventEmitter;
      startRun: (opts: StartRunOptions) => Promise<string>;
      consultTask?: (root: string, taskId: string, input: ConsultTaskInput) => Promise<ConsultTaskResult>;
      tryNativeCompact?: (
        base: string,
        taskId: string,
        opts: {
          rawText: string;
          rest: string;
          userMessageId: string;
          runnerOverride?: DispatchTurnInput["runnerOverride"];
          consumeQueuedTurnId?: string;
        },
      ) => Promise<{ handled: boolean; kind?: "compacted" | "dispatched"; runId?: string }>;
    },
  ) {}

  private async captureCheckpointSafe(
    base: string,
    taskId: string,
    msgId: string,
    opts?: { skipLock?: boolean },
  ) {
    try {
      return await captureTaskMessageCheckpoint(base, taskId, msgId, opts);
    } catch {
      return undefined;
    }
  }

  private async executeCheckCommand(base: string, taskId: string, rawText: string) {
    const msgId = `msg-${randomBytes(5).toString("hex")}`;
    const checkpoint = await this.captureCheckpointSafe(base, taskId, msgId);
    await appendTaskMessage(base, taskId, {
      id: msgId,
      role: "user",
      text: rawText.trim(),
      slashCommand: "check",
      checkpoint,
    });
    const key = makeTaskKey(base, taskId);
    const phaseRunId = `chk-${Date.now().toString(36)}`;
    const controller = this.deps.supervisor.beginPipelineCancellationScope(key);
    this.deps.supervisor.setPipelinePhase(base, taskId, phaseRunId, "checks");
    try {
      const snapshot = await runTaskChecks(base, taskId, {
        postSystemMessage: true,
        signal: controller.signal,
        onCheckStart: (info) => this.deps.supervisor.setPipelinePhase(base, taskId, phaseRunId, "checks", info.name),
      });
      try {
        const latestState = readTaskState(base, taskId);
        const insp = await inspectTaskWorktree(base, taskId, { syncIndex: false }).catch(() => null);
        atomicWriteFile(
          taskHandoffPath(base, taskId),
          buildLivingHandoffMarkdown({
            projectRoot: base,
            task: latestState,
            workspace: insp
              ? {
                  branch: insp.branch,
                  baseBranch: latestState.worktree.baseBranch,
                  diffStats: insp.diffStats,
                  changedFiles: insp.changedFiles,
                  codeTreeHash: insp.codeTreeHash,
                }
              : undefined,
          }),
          { durable: false },
        );
      } catch {
        // Best-effort handoff refresh after /check.
      }
      return { snapshot, cancelled: controller.signal.aborted || snapshot.results.some((r) => r.cancelled) };
    } finally {
      this.deps.supervisor.endPipelineCancellationScope(key, controller);
      this.deps.supervisor.clearPipelinePhase(base, taskId, phaseRunId);
    }
  }

  private async executeCompactCommand(
    base: string,
    taskId: string,
    rawText: string,
    rest: string,
    opts?: {
      runnerOverride?: DispatchTurnInput["runnerOverride"];
      consumeQueuedTurnId?: string;
    },
  ): Promise<{ kind: "compacted" | "dispatched"; runId?: string; userMessageId: string }> {
    const msgId = `msg-${randomBytes(5).toString("hex")}`;
    const checkpoint = await this.captureCheckpointSafe(base, taskId, msgId);
    await appendTaskMessage(base, taskId, {
      id: msgId,
      role: "user",
      text: rawText.trim(),
      slashCommand: "compact",
      checkpoint,
    });

    // Tier 1 (Codex `thread/compact/start`) & Tier 2 (ACP/AGY native no-arg `/compact`):
    // keep the active native session and warm worker alive when no focus argument is supplied.
    if (this.deps.tryNativeCompact) {
      try {
        const nativeRes = await this.deps.tryNativeCompact(base, taskId, {
          rawText,
          rest,
          userMessageId: msgId,
          runnerOverride: opts?.runnerOverride,
          consumeQueuedTurnId: opts?.consumeQueuedTurnId,
        });
        if (nativeRes.handled) {
          return {
            kind: nativeRes.kind ?? "compacted",
            ...(nativeRes.runId ? { runId: nativeRes.runId } : {}),
            userMessageId: msgId,
          };
        }
      } catch {
        // Fall through cleanly to Tier 3 deterministic compaction.
      }
    }

    // Tier 3: Deterministic fallback compaction (preserves 6KB Hot Brief budget & user focus).
    await this.runDeterministicCompaction(base, taskId, rest || undefined);
    return { kind: "compacted", userMessageId: msgId };
  }

  async runDeterministicCompaction(base: string, taskId: string, focus?: string): Promise<void> {
    const latestState = readTaskState(base, taskId);
    const insp = await inspectTaskWorktree(base, taskId, { syncIndex: false }).catch(() => null);
    const compacted = buildDeterministicCompaction({
      projectRoot: base,
      task: latestState,
      focus: focus || undefined,
      changedFiles: insp?.changedFiles,
    });
    const updatedTask = await clearTaskProviderSessions(base, taskId, compacted.summary, {
      compactedUpToMessageId: compacted.compactedUpToMessageId,
      compactedFiles: compacted.compactedFiles,
    });
    this.deps.supervisor.evictTaskWorkers(base, taskId, "compact");
    const modCount = compacted.compactedFiles.modified.length;
    const sysNote =
      modCount > 0
        ? `上下文已收敛压缩（保留 ${modCount} 个已改文件与关键决策），下一轮将在干净会话中继续。`
        : "上下文已收敛压缩，下一轮将在干净会话中基于紧凑摘要继续。";
    const { state: postCompactState } = await appendTaskMessage(base, taskId, {
      role: "system",
      text: sysNote,
    });
    atomicWriteFile(
      taskHandoffPath(base, taskId),
      buildLivingHandoffMarkdown({
        projectRoot: base,
        task: postCompactState ?? updatedTask,
        workspace: insp
          ? {
              branch: insp.branch,
              baseBranch: postCompactState.worktree.baseBranch,
              diffStats: insp.diffStats,
              changedFiles: insp.changedFiles,
              codeTreeHash: insp.codeTreeHash,
            }
          : undefined,
      }),
      { durable: false },
    );
  }

  /**
   * Single unified turn dispatch entry point for the Composer:
   * handles /check, /compact, /review, /plan, Steer, Queue, and normal conversational execution.
   */
  async dispatchTaskTurn(root: string, taskId: string, input: DispatchTurnInput): Promise<DispatchTurnResult> {
    const base = canonicalRoot(root);
    const state = readTaskState(base, taskId);
    if (state.status === "closed") {
      throw new MangosteenError("invalid_transition", "任务已关闭，请先重新打开后再继续对话");
    }

    const { command, rest } = parseSlashCommand(input.text);
    if (command === "ask") {
      if (!this.deps.consultTask) {
        throw new MangosteenError("forbidden", "当前节点不支持 /ask 跨模型会诊");
      }
      const res = await this.deps.consultTask(base, taskId, {
        question: rest,
        target: input.runnerOverride,
        mentions: input.mentions,
        attachments: input.attachments,
      });
      return { kind: "dispatched", runId: res.runId };
    }
    const isGeneral = isGeneralWorkspace(base);
    if (isGeneral && command === "check") {
      throw new MangosteenError("invalid_input", "通用会话未绑定代码项目，不支持 /check 命令");
    }
    if (isGeneral && command === "review") {
      throw new MangosteenError("invalid_input", "通用会话未绑定代码仓库，不支持 /review 命令");
    }
    const effectiveMode: TaskInteractionMode = command === "plan" ? "plan" : input.mode ?? state.mode;
    const key = makeTaskKey(base, taskId);
    if (this.deps.supervisor.isExclusiveOpActive(base, taskId) || this.deps.supervisor.isDraining(base, taskId)) {
      throw new MangosteenError("conflict", "任务正在执行清理、回退或恢复操作，请稍后再发送");
    }
    const activeHandle = this.deps.supervisor.getActiveHandle(base, taskId);
    const isTaskRunning = this.deps.supervisor.isLeadBusy(base, taskId);
    if (input.delegation && (isTaskRunning || command || isGeneral || !state.worktree.enabled || effectiveMode !== "auto" ||
        (input.dispatch && input.dispatch !== "send") || input.text.trimStart().startsWith("/"))) {
      throw new MangosteenError("forbidden", "只读委派仅限启用独立 Worktree 的本地项目中立即发送的普通开发回合");
    }

    // 1. Handle running task: Steer vs Queue.
    if (isTaskRunning) {
      const wantsSteer = input.dispatch === "steer" && !command;
      const steerableAction =
        activeHandle &&
        (activeHandle.action === "turn" || activeHandle.action === "heal" || activeHandle.action === "plan") &&
        (activeHandle.action === "plan") === (effectiveMode === "plan");
      if (wantsSteer && steerableAction && activeHandle?.session?.steer && activeHandle.capabilities?.steerMode !== "none") {
        const msgId = `msg-${randomBytes(5).toString("hex")}`;
        // Capture a lock-free read-only snapshot right before steering (active run holds the write lock).
        const checkpoint = await this.captureCheckpointSafe(base, taskId, msgId, { skipLock: true });
        const steerText = buildSteerPromptText({
          projectRoot: base,
          codeRoot: activeHandle.codeRoot,
          taskId,
          text: input.text.trim(),
          mentions: input.mentions,
          attachments: input.attachments,
          skillName: input.skillName,
        });
        const steerRes = await activeHandle.session.steer({
          text: steerText,
          steerId: `steer-${Date.now().toString(36)}`,
        });
        if (steerRes.accepted) {
          if (command !== "plan" && input.mode === "auto" && state.mode === "plan") {
            await updateTaskMeta(base, taskId, { mode: "auto" });
          }
          await appendTaskMessage(base, taskId, {
            id: msgId,
            role: "user",
            text: input.text.trim(),
            mode: effectiveMode,
            attachments: input.attachments,
            mentions: input.mentions,
            pasteBlocks: input.pasteBlocks,
            pasteBlockHints: input.pasteBlockHints,
            checkpoint,
          });
          this.deps.emit({ type: "task.updated", root: base, taskId });
          return { kind: "steered", runId: activeHandle.runId, steerMode: steerRes.mode };
        }
        // Release pinned snapshot refs if steering was declined.
        if (checkpoint?.refName) {
          deleteWorktreeSnapshotRef(base, checkpoint.refName);
          if (checkpoint.indexTree) deleteWorktreeSnapshotRef(base, `${checkpoint.refName}-idx`);
        }
      }
      const { queued } = await enqueueTurn(base, taskId, {
        text: input.text.trim(),
        mode: effectiveMode,
        attachments: input.attachments,
        mentions: input.mentions,
        pasteBlocks: input.pasteBlocks,
        pasteBlockHints: input.pasteBlockHints,
        runnerOverride: input.runnerOverride,
        slashCommand: command ?? undefined,
        skillName: input.skillName,
      });
      this.deps.emit({ type: "task.updated", root: base, taskId });
      // If the active run settled while enqueueTurn (or a declined steer) was in flight,
      // kick off a drain so the newly queued turn never sits stranded.
      if (!this.deps.supervisor.isLeadBusy(base, taskId)) {
        void this.drainNextQueuedTurn(base, taskId).catch(() => {});
      }
      return { kind: "queued", queuedId: queued.id };
    }

    // Reserve the task across ALL execution kinds (including synchronous /check and /compact)
    // so concurrent turns safely queue instead of racing checks or compaction.
    this.deps.supervisor.addPendingStart(key);
    let runId: string | undefined;
    let checkCancelled = false;
    try {
      // 2. Immediate non-LLM slash command: /check
      if (command === "check") {
        const { snapshot, cancelled } = await this.executeCheckCommand(base, taskId, input.text);
        checkCancelled = cancelled;
        this.deps.emit({ type: "task.updated", root: base, taskId });
        return { kind: "checks", checksAllPassed: snapshot.allPassed };
      }

      // 3. Layered context compaction: /compact [focus]
      if (command === "compact") {
        const compactRes = await this.executeCompactCommand(base, taskId, input.text, rest, {
          runnerOverride: input.runnerOverride,
        });
        this.deps.emit({ type: "task.updated", root: base, taskId });
        if (compactRes.kind === "dispatched" && compactRes.runId) {
          runId = compactRes.runId;
          return { kind: "dispatched", runId };
        }
        return { kind: "compacted" };
      }

      // 4. Explicit /review slash command (uses the caller's selected model when provided)
      if (command === "review") {
        const msgId = `msg-${randomBytes(5).toString("hex")}`;
        const checkpoint = await this.captureCheckpointSafe(base, taskId, msgId);
        const priorLastRunId = readTaskState(base, taskId).runs.at(-1)?.id;
        await appendTaskMessage(base, taskId, {
          id: msgId,
          role: "user",
          text: input.text.trim(),
          slashCommand: "review",
          checkpoint,
        });
        try {
          runId = await this.deps.startRun({
            root: base,
            taskId,
            action: "review",
            dispatchReason: "slash_review",
            userText: rest,
            userMessageId: msgId,
            runnerOverride: input.runnerOverride,
          });
        } catch (err) {
          if (readTaskState(base, taskId).runs.at(-1)?.id === priorLastRunId) {
            await removeTaskMessage(base, taskId, msgId).catch(() => {});
            if (checkpoint?.refName) {
              deleteWorktreeSnapshotRef(base, checkpoint.refName);
              if (checkpoint.indexTree) deleteWorktreeSnapshotRef(base, `${checkpoint.refName}-idx`);
            }
            this.deps.emit({ type: "task.updated", root: base, taskId });
          }
          throw err;
        }
      } else {
        // 5. Normal conversational turn or /plan turn.
        // If a caller (e.g. Web Composer) explicitly dispatches a non-/plan turn in "auto"
        // mode while persisted task.mode is "plan", sync persisted task.mode back to "auto"
        // so Web and Feishu stay aligned.
        if (command !== "plan" && input.mode === "auto" && state.mode === "plan") {
          await updateTaskMeta(base, taskId, { mode: "auto" });
        }
        // A first or recycled turn needs its actual lead worktree before the checkpoint.
        if (input.delegation) {
          await ensureTaskWorktreeMounted(base, taskId, { activeTaskIds: this.deps.supervisor.getActiveTaskIdsForRoot(base) });
        }
        const msgId = `msg-${randomBytes(5).toString("hex")}`;
        const checkpoint = await this.captureCheckpointSafe(base, taskId, msgId);
        const priorLastRunId = readTaskState(base, taskId).runs.at(-1)?.id;
        const { message: userMsg } = await appendTaskMessage(base, taskId, {
          id: msgId,
          role: "user",
          text: input.text.trim(),
          mode: effectiveMode,
          attachments: input.attachments,
          mentions: input.mentions,
          pasteBlocks: input.pasteBlocks,
          pasteBlockHints: input.pasteBlockHints,
          slashCommand: command ?? undefined,
          skillName: input.skillName,
          checkpoint,
        });
        this.deps.emit({ type: "task.updated", root: base, taskId });

        try {
          runId = await this.deps.startRun({
            root: base,
            taskId,
            action: effectiveMode === "plan" ? "plan" : "turn",
            dispatchReason: command === "plan" ? "slash_plan" : "user",
            userText:
              command === "plan"
                ? rest || buildDefaultPlanPrompt(isGeneral, state.messages)
                : input.text.trim(),
            mode: effectiveMode,
            attachments: input.attachments,
            mentions: input.mentions,
            skillName: input.skillName,
            runnerOverride: input.runnerOverride,
            userMessageId: userMsg.id,
            delegation: input.delegation,
          });
        } catch (err) {
          // Roll back orphaned user message and pinned checkpoint ref when startRun fails pre-launch.
          if (readTaskState(base, taskId).runs.at(-1)?.id === priorLastRunId) {
            await removeTaskMessage(base, taskId, userMsg.id).catch(() => {});
            if (checkpoint?.refName) {
              deleteWorktreeSnapshotRef(base, checkpoint.refName);
              if (checkpoint.indexTree) deleteWorktreeSnapshotRef(base, `${checkpoint.refName}-idx`);
            }
            this.deps.emit({ type: "task.updated", root: base, taskId });
          }
          throw err;
        }
      }
      return { kind: "dispatched", runId };
    } finally {
      this.deps.supervisor.removePendingStart(key);
      if (!runId && !checkCancelled) {
        await this.drainNextQueuedTurn(base, taskId).catch(() => {});
      }
    }
  }

  /**
   * Peek-then-ack drainer:
   * - Loops across synchronous non-LLM commands (/check, /compact) so subsequent
   *   queued turns never stall.
   * - Only removes a queued turn after its command completes or its async run has
   *   successfully launched, preserving the queued turn on startup failures.
   */
  async drainNextQueuedTurn(root: string, taskId: string): Promise<void> {
    const base = canonicalRoot(root);
    const key = makeTaskKey(base, taskId);
    if (this.drainingTasks.has(key)) {
      this.drainAgainTasks.add(key);
      return;
    }
    this.drainingTasks.add(key);
    try {
      do {
        this.drainAgainTasks.delete(key);
        await this.drainNextQueuedTurnOnce(base, taskId, key);
      } while (this.drainAgainTasks.has(key) && !this.deps.supervisor.isLeadBusy(base, taskId));
    } finally {
      this.drainAgainTasks.delete(key);
      this.drainingTasks.delete(key);
    }
  }

  private async drainNextQueuedTurnOnce(base: string, taskId: string, key: string): Promise<void> {
    while (!this.deps.supervisor.isLeadBusy(base, taskId)) {
      let peeked: Awaited<ReturnType<typeof peekQueuedTurn>>;
      try {
        // Serialize peek under the project write lock so any in-flight enqueueTurn
        // initiated before the task became idle is guaranteed to be observed.
        peeked = await peekQueuedTurn(base, taskId);
      } catch {
        return;
      }
      if (this.deps.supervisor.isLeadBusy(base, taskId)) return;
      if (peeked.status === "closed") return;
      const nextTurn = peeked.turn;
      if (!nextTurn) return;

      const { command, rest } = parseSlashCommand(nextTurn.text);
      const isGeneral = isGeneralWorkspace(base);
      const effectiveMode: TaskInteractionMode = command === "plan" ? "plan" : nextTurn.mode ?? peeked.mode;

      this.deps.supervisor.addPendingStart(key);
      let appendedUserMsgId: string | undefined;
      let capturedCheckpointRef: string | undefined;
      try {
        if (isGeneral && (command === "check" || command === "review")) {
          await removeQueuedTurn(base, taskId, nextTurn.id);
          this.deps.emit({ type: "task.updated", root: base, taskId });
          continue;
        }
        if (command === "check") {
          const { cancelled } = await this.executeCheckCommand(base, taskId, nextTurn.text);
          await removeQueuedTurn(base, taskId, nextTurn.id);
          this.deps.emit({ type: "task.updated", root: base, taskId });
          if (cancelled) return;
          continue;
        }

        if (command === "compact") {
          const compactRes = await this.executeCompactCommand(base, taskId, nextTurn.text, rest, {
            runnerOverride: nextTurn.runnerOverride,
            consumeQueuedTurnId: nextTurn.id,
          });
          if (compactRes.kind === "dispatched") {
            this.deps.emit({ type: "task.updated", root: base, taskId });
            return;
          }
          await removeQueuedTurn(base, taskId, nextTurn.id);
          this.deps.emit({ type: "task.updated", root: base, taskId });
          continue;
        }

        if (command === "review") {
          const msgId = `msg-${randomBytes(5).toString("hex")}`;
          const checkpoint = await this.captureCheckpointSafe(base, taskId, msgId);
          capturedCheckpointRef = checkpoint?.refName ?? undefined;
          const { message } = await appendTaskMessage(base, taskId, {
            id: msgId,
            role: "user",
            text: nextTurn.text.trim(),
            slashCommand: "review",
            checkpoint,
          });
          appendedUserMsgId = message.id;
          await this.deps.startRun({
            root: base,
            taskId,
            action: "review",
            dispatchReason: "slash_review",
            userText: rest,
            userMessageId: message.id,
            runnerOverride: nextTurn.runnerOverride,
            consumeQueuedTurnId: nextTurn.id,
          });
          this.deps.emit({ type: "task.updated", root: base, taskId });
          return;
        }

        if (command !== "plan" && nextTurn.mode === "auto" && peeked.mode === "plan") {
          await updateTaskMeta(base, taskId, { mode: "auto" });
        }
        const msgId = `msg-${randomBytes(5).toString("hex")}`;
        const checkpoint = await this.captureCheckpointSafe(base, taskId, msgId);
        capturedCheckpointRef = checkpoint?.refName ?? undefined;
        const { message: userMsg } = await appendTaskMessage(base, taskId, {
          id: msgId,
          role: "user",
          text: nextTurn.text.trim(),
          mode: effectiveMode,
          attachments: nextTurn.attachments,
          mentions: nextTurn.mentions,
          pasteBlocks: nextTurn.pasteBlocks,
          slashCommand: command ?? undefined,
          skillName: nextTurn.skillName,
          checkpoint,
        });
        appendedUserMsgId = userMsg.id;
        await this.deps.startRun({
          root: base,
          taskId,
          action: effectiveMode === "plan" ? "plan" : "turn",
          dispatchReason: command === "plan" ? "slash_plan" : "user",
          userText:
            command === "plan"
              ? rest || buildDefaultPlanPrompt(isGeneral, readTaskState(base, taskId).messages)
              : nextTurn.text.trim(),
          mode: effectiveMode,
          attachments: nextTurn.attachments,
          mentions: nextTurn.mentions,
          skillName: nextTurn.skillName,
          runnerOverride: nextTurn.runnerOverride,
          userMessageId: userMsg.id,
          consumeQueuedTurnId: nextTurn.id,
        });
        this.deps.emit({ type: "task.updated", root: base, taskId });
        return;
      } catch (err) {
        // Preserve the queued turn and roll back the uncommitted user message + pinned snapshot ref on startup failure.
        if (appendedUserMsgId) {
          await removeTaskMessage(base, taskId, appendedUserMsgId).catch(() => {});
        }
        if (capturedCheckpointRef) {
          deleteWorktreeSnapshotRef(base, capturedCheckpointRef);
          deleteWorktreeSnapshotRef(base, `${capturedCheckpointRef}-idx`);
        }
        const msg = err instanceof Error ? err.message : String(err);
        await updateTaskMeta(base, taskId, {
          attentionReason: `排队消息启动失败（已保留在队列中）：${msg}`,
        }).catch(() => {});
        this.deps.emit({ type: "task.updated", root: base, taskId });
        return;
      } finally {
        this.deps.supervisor.removePendingStart(key);
      }
    }
  }
}
