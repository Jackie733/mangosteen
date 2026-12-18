import { createReplySegmentTracker } from "../../core/reply_segments.ts";
import type { RunTokenUsage, RunToolCategory } from "../../core/types.ts";
import { sanitizeOutput } from "../../core/validate.ts";
import {
  CLI_NOISE_RE,
  PendingToolTracker,
  buildTextEvent,
  buildToolEndEvent,
  buildToolStartEvent,
  classifyToolName,
  emptyResult,
  errorLineResult,
  extractTouchedFiles,
  extractMgsCommand,
  formatToolDisplay,
  formatToolOutputBounded,
  normalizeUsageAgy,
  normalizeUsageAnthropic,
  parseJsonEventLine,
  rawLineResult,
  summarizeToolInput,
  type AdapterLineResult,
  type HarnessStreamAdapter,
  type PartialTraceEvent,
} from "./shared.ts";

function addRunUsage(acc: RunTokenUsage | undefined, next: RunTokenUsage): RunTokenUsage {
  if (!acc) return { ...next };
  const inputTokens = acc.inputTokens + next.inputTokens;
  const uncachedInputTokens = acc.uncachedInputTokens + next.uncachedInputTokens;
  const cacheReadTokens = acc.cacheReadTokens + next.cacheReadTokens;
  const cacheWriteTokens = acc.cacheWriteTokens + next.cacheWriteTokens;
  const outputTokens = acc.outputTokens + next.outputTokens;
  const reasoningTokens = acc.reasoningTokens + next.reasoningTokens;
  const totalTokens = Math.max(acc.totalTokens + next.totalTokens, inputTokens + outputTokens + reasoningTokens);
  return {
    inputTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

function parseAgyCommandExitCode(rawOutput: unknown): number | undefined {
  let text = "";
  if (typeof rawOutput === "string") {
    text = rawOutput;
  } else if (rawOutput && typeof rawOutput === "object") {
    const rec = rawOutput as Record<string, unknown>;
    if (typeof rec.exitCode === "number" && Number.isFinite(rec.exitCode)) return Math.floor(rec.exitCode);
    if (typeof rec.exit_code === "number" && Number.isFinite(rec.exit_code)) return Math.floor(rec.exit_code);
    if (typeof rec.output === "string") text = rec.output;
    else if (typeof rec.content === "string") text = rec.content;
  }
  if (!text) return undefined;
  // Inspect only the leading header lines where AGY prints `Duration: ...` / `Command exited with code N.`
  const head = text.slice(0, 320);
  const match = /(?:^|\r?\n)Command exited with code (\d+)\.(?:\r?\n|$)/.exec(head);
  if (!match?.[1]) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function classifyAgyStepCategory(stepType: string, toolName: string, rawIn: unknown): RunToolCategory {
  const inputTypeName =
    rawIn && typeof rawIn === "object" && !Array.isArray(rawIn)
      ? String((rawIn as Record<string, unknown>).TypeName ?? (rawIn as Record<string, unknown>).typeName ?? "")
      : "";
  const combined = `${stepType} ${toolName} ${inputTypeName}`.toLowerCase();
  if (/image[_-]?gen|generate_image|image-generator/.test(combined)) return "media";
  if (stepType === "subagent" || stepType === "generic" || /invoke_subagent|subagent/.test(combined)) {
    return "subagent";
  }
  return classifyToolName(toolName, rawIn);
}

function isRecognizedAgyToolBoundarySystemMessage(
  su: Record<string, unknown>,
  hasPendingSubagentOrTool: boolean,
): boolean {
  if (
    typeof su.tool_name === "string" && su.tool_name.trim() ||
    (su.tool_info && typeof su.tool_info === "object") ||
    typeof su.subagent_id === "string" ||
    typeof su.task_id === "string" ||
    typeof su.sender === "string"
  ) {
    return true;
  }
  const textParts = [su.content, su.text, su.description, su.message]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join("\n");
  if (
    textParts &&
    /\[Message\][\s\S]*sender=|subagent|background\s+(?:task|command|process)|tool_result|image-generator|(?:task|command)\s+(?:completed|finished|exited)/i.test(
      textParts,
    )
  ) {
    return true;
  }
  // 只有当确有刚启动的子代理/工具在等待回执且系统消息本身未提供内容时，才作为工具完成边界。
  if (!textParts && hasPendingSubagentOrTool) {
    return true;
  }
  return false;
}

export class AgyStreamAdapter implements HarnessStreamAdapter {
  private turnIndex = 0;
  private hasReply = false;
  private rawReplySegmentsCount = 0;
  private replyTracker = createReplySegmentTracker();
  private readonly isResumed: boolean;
  private completedAgentStepCount = 0;
  private agentStepsWithUsageCount = 0;
  private stepUsageAcc: RunTokenUsage | undefined;
  private tools = new PendingToolTracker();
  private toolCategories = new Map<string, RunToolCategory>();
  private hasObservedSubagentOrTool = false;
  private pendingResponseByStep = new Map<number, string>();
  private pendingThinkingByStep = new Map<number, string>();
  private stepTurnMap = new Map<number, number>();
  private completedAgentSteps = new Set<number>();
  private completedToolSteps = new Set<string>();
  private lastErrorMessage = "";

  constructor(private readonly requestedModel: string, opts: { isResumed?: boolean } = {}) {
    this.isResumed = opts.isResumed === true;
  }

  private ensureStepTurn(stepIndex: number, events: PartialTraceEvent[]): number {
    const existing = this.stepTurnMap.get(stepIndex);
    if (existing !== undefined) return existing;
    this.turnIndex += 1;
    this.stepTurnMap.set(stepIndex, this.turnIndex);
    events.push({ type: "turn.start", turnIndex: this.turnIndex });
    return this.turnIndex;
  }

  private formatAgyToolError(errObj: unknown): string {
    if (typeof errObj === "string") return errObj;
    if (errObj && typeof errObj === "object") {
      const rec = errObj as Record<string, unknown>;
      const msg = typeof rec.message === "string" ? rec.message : "";
      const errType = typeof rec.type === "string" ? rec.type : "";
      if (errType && msg) return `${errType}: ${msg}`;
      if (msg) return msg;
    }
    return formatToolOutputBounded(errObj).output ?? "Tool execution failed";
  }

  private handleAgyEventEnvelope(evt: Record<string, unknown>): AdapterLineResult {
    const eventName = String(evt.event);
    const sessionId =
      typeof evt.conversation_id === "string"
        ? evt.conversation_id
        : typeof evt.session_id === "string"
          ? evt.session_id
          : undefined;

    if (eventName === "init") {
      const initObj = (evt.init && typeof evt.init === "object" ? evt.init : {}) as Record<string, unknown>;
      const convId = sessionId ?? (typeof initObj.conversation_id === "string" ? initObj.conversation_id : undefined);
      const model = typeof initObj.model === "string" && initObj.model.trim() ? initObj.model.trim() : "";
      return {
        events: [],
        displayText: `⚡ AGY 引擎已就绪 (model: ${model || this.requestedModel})\n`,
        replyText: null,
        sessionId: convId,
        ...(model ? { effectiveModel: model } : {}),
      };
    }

    if (eventName === "step_update") {
      const su = (evt.step_update && typeof evt.step_update === "object" ? evt.step_update : {}) as Record<string, unknown>;
      const stepConvId = typeof su.conversation_id === "string" ? su.conversation_id : sessionId;
      const stepIndex = typeof su.step_index === "number" && Number.isFinite(su.step_index) ? su.step_index : 0;
      const state = typeof su.state === "string" ? su.state.toUpperCase() : "";
      const stepType = typeof su.step_type === "string" ? su.step_type : "";
      const events: PartialTraceEvent[] = [];
      const displayParts: string[] = [];
      const replyParts: string[] = [];

      if (stepType === "user_input" || stepType === "error_message") {
        return emptyResult(stepConvId);
      }
      if (stepType === "system_message") {
        // 仅对明确属于工具/子代理/后台命令回执的 system_message 触发等待态分段边界，
        // 过滤单段无结构的等待过渡旁白，同时保留正式 Markdown 回复与无回执系统通知。
        if (isRecognizedAgyToolBoundarySystemMessage(su, this.hasObservedSubagentOrTool)) {
          this.replyTracker.onBackgroundTaskBoundary();
        }
        return emptyResult(stepConvId);
      }

      if (stepType === "agent_response") {
        const thinkChunk =
          typeof su.thinking_delta === "string"
            ? su.thinking_delta
            : typeof su.thinking === "string"
              ? su.thinking
              : typeof su.thought === "string"
                ? su.thought
                : "";
        if (thinkChunk) this.pendingThinkingByStep.set(stepIndex, (this.pendingThinkingByStep.get(stepIndex) ?? "") + thinkChunk);
        const delta = typeof su.text_delta === "string" ? su.text_delta : typeof su.text === "string" ? su.text : "";
        if (delta) this.pendingResponseByStep.set(stepIndex, (this.pendingResponseByStep.get(stepIndex) ?? "") + delta);

        if (state !== "DONE" && state !== "ERROR") {
          return {
            ...emptyResult(stepConvId),
            ...(delta ? { textDelta: delta } : {}),
            ...(thinkChunk ? { thinkingDelta: thinkChunk } : {}),
          };
        }

        const turn = this.ensureStepTurn(stepIndex, events);
        const fullThink = (this.pendingThinkingByStep.get(stepIndex) ?? "").trim();
        this.pendingThinkingByStep.delete(stepIndex);
        if (fullThink) {
          events.push(buildTextEvent("thinking", turn, fullThink));
          displayParts.push(`💭 ${fullThink}`);
        }

        const fullText = (this.pendingResponseByStep.get(stepIndex) ?? "").trim();
        this.pendingResponseByStep.delete(stepIndex);
        if (fullText) {
          events.push(buildTextEvent("assistant.message", turn, fullText));
          displayParts.push(fullText);
          replyParts.push(fullText);
          this.replyTracker.pushAssistantMessage(fullText);
          this.rawReplySegmentsCount += 1;
          this.hasReply = true;
        }

        const durationMs =
          typeof su.duration_seconds === "number" && Number.isFinite(su.duration_seconds) && su.duration_seconds >= 0
            ? Math.round(su.duration_seconds * 1000)
            : undefined;
        const usage = su.usage && typeof su.usage === "object" ? normalizeUsageAgy(su.usage as Record<string, unknown>) : undefined;
        if (!this.completedAgentSteps.has(stepIndex)) {
          this.completedAgentSteps.add(stepIndex);
          this.completedAgentStepCount += 1;
          if (usage && usage.totalTokens > 0) {
            this.agentStepsWithUsageCount += 1;
            this.stepUsageAcc = addRunUsage(this.stepUsageAcc, usage);
          }
          events.push({
            type: "turn.end",
            turnIndex: turn,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(usage && usage.inputTokens > 0 ? { contextTokens: usage.inputTokens } : {}),
            ...(usage ? { usage } : {}),
          });
        }

        return {
          events,
          displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
          replyText: replyParts.length > 0 ? replyParts.join("\n\n") : null,
          sessionId: stepConvId,
        };
      }

      const isActionStep =
        stepType === "tool" ||
        stepType === "subagent" ||
        stepType === "generic" ||
        stepType === "image_generation" ||
        Boolean(typeof su.tool_name === "string" && su.tool_name.trim());

      if (isActionStep) {
        const callId = `agy-step-${stepIndex}`;
        const toolInfo = (su.tool_info && typeof su.tool_info === "object" ? su.tool_info : {}) as Record<string, unknown>;
        const toolName =
          typeof su.tool_name === "string" && su.tool_name.trim()
            ? su.tool_name.trim()
            : typeof toolInfo.name === "string" && toolInfo.name.trim()
              ? toolInfo.name.trim()
              : stepType === "image_generation"
                ? "image_gen"
                : stepType === "subagent" || stepType === "generic"
                  ? "invoke_subagent"
                  : "tool";
        const rawIn = toolInfo.parameters ?? toolInfo.input ?? toolInfo.arguments ?? su.description ?? su.content;
        const turn = this.turnIndex > 0 ? this.turnIndex : this.ensureStepTurn(stepIndex, events);

        if (state === "ACTIVE") {
          this.hasObservedSubagentOrTool = true;
          this.replyTracker.onToolCall(toolName);
          if (!this.tools.has(callId)) {
            const { event, display } = this.tools.start(turn, callId, toolName, rawIn);
            const refinedCategory = classifyAgyStepCategory(stepType, toolName, rawIn);
            this.toolCategories.set(callId, refinedCategory);
            events.push(event.type === "tool.start" ? { ...event, category: refinedCategory } : event);
            displayParts.push(display);
          }
          return {
            events,
            displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
            replyText: null,
            sessionId: stepConvId,
          };
        }

        if (state === "DONE" || state === "ERROR") {
          if (this.completedToolSteps.has(callId)) return emptyResult(stepConvId);
          this.completedToolSteps.add(callId);
          this.hasObservedSubagentOrTool = true;
          this.replyTracker.onToolCall(toolName);
          const pending = this.tools.take(callId);
          const startedCategory = this.toolCategories.get(callId);
          this.toolCategories.delete(callId);
          const summary = pending?.summary ?? (summarizeToolInput(rawIn) || toolName);
          const computedCategory = classifyAgyStepCategory(stepType, toolName, rawIn);
          const category =
            startedCategory &&
            (startedCategory === "media" || computedCategory === "subagent" || computedCategory === "other")
              ? startedCategory
              : computedCategory;
          const files = pending?.files ?? extractTouchedFiles(toolName, rawIn).all;
          const mgsCommand = pending?.mgsCommand ?? extractMgsCommand(toolName, rawIn);
          const effectiveTurn = pending?.turnIndex ?? turn;

          if (!pending) {
            events.push(buildToolStartEvent({ turnIndex: effectiveTurn, callId, toolName, category, summary, rawInput: rawIn, files, mgsCommand }));
            displayParts.push(formatToolDisplay(toolName, summary));
          }

          const rawErr = state === "ERROR" || Boolean(toolInfo.error);
          const rawOutput = rawErr ? this.formatAgyToolError(toolInfo.error ?? toolInfo.output) : (toolInfo.output ?? su.content);
          const parsedExitCode = category === "bash" ? parseAgyCommandExitCode(rawOutput) : undefined;
          const isError = rawErr || (parsedExitCode !== undefined && parsedExitCode !== 0);
          const durationMs =
            typeof su.duration_seconds === "number" && Number.isFinite(su.duration_seconds) && su.duration_seconds >= 0
              ? Math.round(su.duration_seconds * 1000)
              : pending
                ? Math.max(0, Date.now() - pending.startedAt)
                : undefined;

          events.push(
            buildToolEndEvent({
              turnIndex: effectiveTurn,
              callId,
              toolName,
              category,
              summary,
              rawOutput,
              isError,
              ...(parsedExitCode !== undefined ? { exitCode: parsedExitCode } : {}),
              durationMs,
              files,
              mgsCommand,
            }),
          );

          return {
            events,
            displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
            replyText: null,
            sessionId: stepConvId,
          };
        }
      }

      return emptyResult(stepConvId);
    }

    if (eventName === "result") {
      const resObj = (evt.result && typeof evt.result === "object" ? evt.result : {}) as Record<string, unknown>;
      const resConvId = typeof resObj.conversation_id === "string" ? resObj.conversation_id : sessionId;
      const isError = (typeof resObj.status === "string" ? resObj.status.toUpperCase() : "") === "ERROR" || resObj.is_error === true;
      const responseText = typeof resObj.response === "string" && resObj.response.trim() ? resObj.response.trim() : null;
      const errorText = typeof resObj.error === "string" && resObj.error.trim() ? resObj.error.trim() : null;
      const rawTurns =
        typeof resObj.num_turns === "number" && Number.isFinite(resObj.num_turns) && resObj.num_turns > 0
          ? Math.floor(resObj.num_turns)
          : undefined;
      const authTurns = this.turnIndex > 0 ? Math.max(this.turnIndex, rawTurns ?? 0) : rawTurns;
      // AGY `--conversation` 续聊时 result.usage 是整个会话的历史累计值；
      // 新会话优先使用完整的 result.usage（含子代理开销）；
      // 续聊会话仅在所有已完成的 agent_response step 均完整上报了 usage 时才以分步累加覆盖，避免用残缺的局部和替代完整账单。
      const resultUsage =
        resObj.usage && typeof resObj.usage === "object"
          ? normalizeUsageAgy(resObj.usage as Record<string, unknown>)
          : undefined;
      const hasCompleteStepCoverage =
        this.completedAgentStepCount > 0 &&
        this.agentStepsWithUsageCount === this.completedAgentStepCount &&
        Boolean(this.stepUsageAcc);
      const authoritativeUsage =
        this.isResumed && hasCompleteStepCoverage
          ? this.stepUsageAcc
          : (resultUsage ?? (hasCompleteStepCoverage ? this.stepUsageAcc : undefined));
      const authMeta = {
        ...(authoritativeUsage ? { authoritativeUsage } : {}),
        ...(typeof resObj.total_cost_usd === "number" && Number.isFinite(resObj.total_cost_usd) ? { authoritativeCostUsd: resObj.total_cost_usd } : {}),
        ...(authTurns !== undefined ? { authoritativeTurnsCount: authTurns } : {}),
      };
      const sec =
        typeof resObj.duration_seconds === "number" && Number.isFinite(resObj.duration_seconds)
          ? resObj.duration_seconds.toFixed(1)
          : undefined;

      const events: PartialTraceEvent[] = [];
      if (isError) {
        const errMsg = errorText ?? responseText ?? "AGY 执行失败";
        const cleanErr = sanitizeOutput(errMsg, 2000).text;
        const isDup = Boolean(this.lastErrorMessage) && (this.lastErrorMessage === cleanErr || this.lastErrorMessage.includes(cleanErr));
        if (!isDup) {
          this.lastErrorMessage = cleanErr;
          events.push({ type: "run.error", message: cleanErr });
        }
        return { events, displayText: isDup ? "" : `❌ ${errMsg}\n`, replyText: null, sessionId: resConvId, ...authMeta };
      }

      const reply = !this.hasReply ? responseText : null;
      if (reply) {
        this.hasReply = true;
        this.replyTracker.pushAssistantMessage(reply);
        this.rawReplySegmentsCount += 1;
        events.push(buildTextEvent("assistant.message", Math.max(1, this.turnIndex), reply));
      }
      const cleanedMultiReply =
        this.rawReplySegmentsCount > 1 ? this.replyTracker.buildReply() : undefined;
      // AGY `--conversation` resume reports cumulative conversation wall-clock seconds rather than
      // per-run duration; omit the misleading cumulative number on resumed runs.
      const doneLine = !this.isResumed && sec ? `✓ 执行完成 (耗时 ${sec}s)\n` : "✓ 执行完成\n";
      return {
        events,
        displayText: reply ? `${reply}\n${doneLine}` : doneLine,
        replyText: reply,
        ...(cleanedMultiReply ? { authoritativeReplyText: cleanedMultiReply } : {}),
        sessionId: resConvId,
        ...authMeta,
      };
    }

    return emptyResult(sessionId);
  }

  feedLine(rawLine: string): AdapterLineResult {
    const trimmed = rawLine.trim();
    if (!trimmed || CLI_NOISE_RE.test(trimmed)) return emptyResult();
    if (trimmed.startsWith("AGY_ERROR:")) {
      try {
        const errObj = JSON.parse(trimmed.slice("AGY_ERROR:".length).trim()) as Record<string, unknown>;
        const msg =
          typeof errObj.short_error === "string" && errObj.short_error.trim()
            ? errObj.short_error.trim()
            : typeof errObj.message === "string" && errObj.message.trim()
              ? errObj.message.trim()
              : trimmed;
        const cleanErr = sanitizeOutput(msg, 2000).text;
        this.lastErrorMessage = cleanErr;
        return { events: [{ type: "run.error", message: cleanErr }], displayText: `❌ ${msg}\n`, replyText: null };
      } catch {
        // Fall through to plain line handling
      }
    }

    const parsed = parseJsonEventLine(rawLine, { nonJsonReply: true });
    if ("result" in parsed) return parsed.result;
    const { evt } = parsed;
    if (typeof evt.event === "string") return this.handleAgyEventEnvelope(evt);
    if (typeof evt.type !== "string") return rawLineResult(trimmed);

    const sessionId =
      typeof evt.conversation_id === "string"
        ? evt.conversation_id
        : typeof evt.session_id === "string"
          ? evt.session_id
          : typeof evt.sessionId === "string"
            ? evt.sessionId
            : undefined;
    const type = evt.type;
    const events: PartialTraceEvent[] = [];
    const displayParts: string[] = [];
    const replyParts: string[] = [];

    if (type === "system" && evt.subtype === "init") {
      const model = typeof evt.model === "string" && evt.model.trim() ? evt.model.trim() : "";
      return {
        events: [],
        displayText: `⚡ AGY 引擎已就绪 (model: ${model || this.requestedModel})\n`,
        replyText: null,
        sessionId,
        ...(model ? { effectiveModel: model } : {}),
      };
    }

    if (type === "assistant" || type === "message") {
      const msg = (evt.message && typeof evt.message === "object" ? evt.message : evt) as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? msg.content : null;
      this.turnIndex++;
      events.push({ type: "turn.start", turnIndex: this.turnIndex });
      if (content) {
        for (const rawBlock of content) {
          if (!rawBlock || typeof rawBlock !== "object") continue;
          const b = rawBlock as Record<string, unknown>;
          if ((b.type === "thinking" || b.type === "thought") && typeof (b.thinking ?? b.text) === "string") {
            const txt = String(b.thinking ?? b.text).trim();
            if (txt) {
              events.push(buildTextEvent("thinking", this.turnIndex, txt));
              displayParts.push(`💭 ${txt}`);
            }
          } else if ((b.type === "tool_use" || b.type === "tool_call" || b.type === "function_call") && typeof (b.name ?? b.tool) === "string") {
            const callId = typeof b.id === "string" ? b.id : `agy-${this.turnIndex}-${events.length}`;
            const { event, display } = this.tools.start(this.turnIndex, callId, String(b.name ?? b.tool), b.input ?? b.arguments ?? b.args);
            events.push(event);
            displayParts.push(display);
          } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            const txt = b.text.trim();
            events.push(buildTextEvent("assistant.message", this.turnIndex, txt));
            displayParts.push(txt);
            replyParts.push(txt);
            this.hasReply = true;
          }
        }
      } else if (typeof msg.text === "string" && msg.text.trim()) {
        const txt = msg.text.trim();
        events.push(buildTextEvent("assistant.message", this.turnIndex, txt));
        displayParts.push(txt);
        replyParts.push(txt);
        this.hasReply = true;
      }
      if (msg.usage && typeof msg.usage === "object") {
        const u = normalizeUsageAnthropic(msg.usage as Record<string, unknown>);
        events.push({ type: "turn.end", turnIndex: this.turnIndex, contextTokens: u.inputTokens || undefined, usage: u });
      }
      return {
        events,
        displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
        replyText: replyParts.length > 0 ? replyParts.join("\n\n") : null,
        sessionId,
      };
    }

    if (type === "user" && evt.message && typeof evt.message === "object") {
      const content = Array.isArray((evt.message as { content?: unknown }).content) ? (evt.message as { content: unknown[] }).content : [];
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const b = rawBlock as Record<string, unknown>;
        if (b.type !== "tool_result" && b.type !== "function_response") continue;
        const callId = typeof b.tool_use_id === "string" ? b.tool_use_id : `agy-${this.turnIndex}`;
        events.push(this.tools.end({ turnIndex: Math.max(1, this.turnIndex), callId, rawOutput: b.content ?? b.response ?? b.output, isError: b.is_error === true }));
      }
      return { events, displayText: "", replyText: null, sessionId };
    }

    if (type === "thinking" || type === "thought") {
      const txt = typeof (evt.text ?? evt.thinking) === "string" ? String(evt.text ?? evt.thinking).trim() : "";
      if (!txt) return emptyResult(sessionId);
      return { events: [buildTextEvent("thinking", Math.max(1, this.turnIndex), txt)], displayText: `💭 ${txt}\n`, replyText: null, sessionId };
    }

    if (type === "tool_use" || type === "tool_call") {
      const turn = Math.max(1, this.turnIndex || 1);
      const callId = typeof evt.id === "string" ? evt.id : `agy-${turn}-${Date.now()}`;
      const { event, display } = this.tools.start(turn, callId, String(evt.name ?? evt.tool ?? "tool"), evt.input ?? evt.arguments);
      return { events: [event], displayText: `${display}\n`, replyText: null, sessionId };
    }

    if (type === "tool_result") {
      const turn = Math.max(1, this.turnIndex || 1);
      const callId = typeof (evt.tool_use_id ?? evt.callId ?? evt.id) === "string" ? String(evt.tool_use_id ?? evt.callId ?? evt.id) : `agy-${turn}`;
      return {
        events: [
          this.tools.end({
            turnIndex: turn,
            callId,
            fallbackName: String(evt.name ?? evt.tool ?? "tool"),
            rawOutput: evt.output ?? evt.content ?? evt.result,
            isError: evt.is_error === true,
          }),
        ],
        displayText: "",
        replyText: null,
        sessionId,
      };
    }

    if (type === "result") {
      const resultText = typeof evt.result === "string" && evt.result.trim() ? evt.result.trim() : null;
      const authUsage = evt.usage && typeof evt.usage === "object" ? normalizeUsageAnthropic(evt.usage as Record<string, unknown>) : undefined;
      const authCost = typeof evt.total_cost_usd === "number" && Number.isFinite(evt.total_cost_usd) ? evt.total_cost_usd : undefined;
      const reply = !this.hasReply ? resultText : null;
      if (reply) events.push(buildTextEvent("assistant.message", Math.max(1, this.turnIndex), reply));
      if (evt.is_error) events.push({ type: "run.error", message: resultText ? sanitizeOutput(resultText, 2000).text : "AGY 执行失败" });
      return {
        events,
        displayText: evt.is_error ? `❌ ${resultText ?? "执行失败"}\n` : reply ? `${reply}\n` : "",
        replyText: evt.is_error ? null : reply,
        sessionId,
        ...(authUsage ? { authoritativeUsage: authUsage } : {}),
        ...(authCost !== undefined ? { authoritativeCostUsd: authCost } : {}),
      };
    }

    if (type === "error") {
      return errorLineResult(typeof evt.message === "string" ? evt.message : trimmed, sessionId);
    }

    return rawLineResult(trimmed, { maxLen: 4096, displayText: "", sessionId });
  }

  flush(): AdapterLineResult | null {
    const events: PartialTraceEvent[] = [];
    const displayParts: string[] = [];
    const replyParts: string[] = [];

    for (const [stepIndex, rawThink] of this.pendingThinkingByStep.entries()) {
      const clean = rawThink.trim();
      if (!clean) continue;
      events.push(buildTextEvent("thinking", this.ensureStepTurn(stepIndex, events), clean));
      displayParts.push(`💭 ${clean}`);
    }
    this.pendingThinkingByStep.clear();

    for (const [stepIndex, rawResp] of this.pendingResponseByStep.entries()) {
      const clean = rawResp.trim();
      if (!clean) continue;
      events.push(buildTextEvent("assistant.message", this.ensureStepTurn(stepIndex, events), clean));
      displayParts.push(clean);
      replyParts.push(clean);
      this.hasReply = true;
    }
    this.pendingResponseByStep.clear();

    if (events.length === 0) return null;
    return {
      events,
      displayText: displayParts.length > 0 ? `${displayParts.join("\n")}\n` : "",
      replyText: replyParts.length > 0 ? replyParts.join("\n\n") : null,
    };
  }
}
