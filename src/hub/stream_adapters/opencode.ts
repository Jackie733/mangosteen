import { type RunTokenUsage } from "../../core/types.ts";
import {
  buildTextEvent,
  buildToolEndEvent,
  buildToolStartEvent,
  classifyToolName,
  emptyResult,
  errorLineResult,
  extractTouchedFiles,
  extractMgsCommand,
  formatToolDisplay,
  parseJsonEventLine,
  rawLineResult,
  summarizeToolInput,
  toSafeCount,
  type AdapterLineResult,
  type HarnessStreamAdapter,
} from "./shared.ts";

export class OpencodeStreamAdapter implements HarnessStreamAdapter {
  private turnIndex = 0;

  feedLine(rawLine: string): AdapterLineResult {
    const parsed = parseJsonEventLine(rawLine);
    if ("result" in parsed) return parsed.result;
    const { evt, trimmed } = parsed;
    if (typeof evt.type !== "string") return rawLineResult(trimmed);

    const sessionId =
      typeof evt.sessionID === "string"
        ? evt.sessionID
        : typeof evt.sessionId === "string"
          ? evt.sessionId
          : undefined;
    const type = evt.type;
    const part = (evt.part && typeof evt.part === "object" ? evt.part : evt) as Record<string, unknown>;

    if (type === "step_start") {
      this.turnIndex++;
      return { events: [{ type: "turn.start", turnIndex: this.turnIndex }], displayText: "", replyText: null, sessionId };
    }

    if (type === "reasoning") {
      const text = typeof part.text === "string" ? part.text.trim() : "";
      if (!text) return emptyResult(sessionId);
      return {
        events: [buildTextEvent("thinking", Math.max(1, this.turnIndex), text)],
        displayText: `💭 ${text}\n`,
        replyText: null,
        sessionId,
      };
    }

    if (type === "tool_use") {
      const turn = Math.max(1, this.turnIndex);
      const toolName = typeof part.tool === "string" ? part.tool : typeof part.name === "string" ? part.name : "tool";
      const callId = typeof part.callID === "string" ? part.callID : typeof part.id === "string" ? part.id : `oc-${turn}-${Date.now()}`;
      const state = (part.state && typeof part.state === "object" ? part.state : {}) as Record<string, unknown>;
      const inputObj = state.input ?? part.input;
      const summary = summarizeToolInput(inputObj);
      const category = classifyToolName(toolName, inputObj);
      const files = extractTouchedFiles(toolName, inputObj).all;
      const mgsCommand = extractMgsCommand(toolName, inputObj);
      const time = (state.time && typeof state.time === "object" ? state.time : null) as { start?: number; end?: number } | null;
      const durationMs =
        time && typeof time.start === "number" && typeof time.end === "number" && time.end >= time.start
          ? Math.round(time.end - time.start)
          : undefined;

      return {
        events: [
          buildToolStartEvent({ turnIndex: turn, callId, toolName, category, summary, rawInput: inputObj, files, mgsCommand }),
          buildToolEndEvent({
            turnIndex: turn,
            callId,
            toolName,
            category,
            summary,
            rawOutput: state.error ?? state.output,
            isError: state.status === "error" || Boolean(state.error),
            durationMs,
            files,
            mgsCommand,
          }),
        ],
        displayText: `${formatToolDisplay(toolName, summary)}\n`,
        replyText: null,
        sessionId,
      };
    }

    if (type === "text_delta" || type === "reasoning_delta") {
      const delta = typeof evt.delta === "string" ? evt.delta : typeof part.delta === "string" ? part.delta : typeof part.text === "string" ? part.text : "";
      if (!delta) return emptyResult(sessionId);
      return { ...emptyResult(sessionId), ...(type === "reasoning_delta" ? { thinkingDelta: delta } : { textDelta: delta }) };
    }

    if (type === "message.part.delta") {
      const props = (evt.properties && typeof evt.properties === "object" ? evt.properties : evt) as Record<string, unknown>;
      const delta = typeof props.delta === "string" ? props.delta : "";
      if (!delta) return emptyResult(sessionId);
      const isThinking = props.field === "reasoning" || props.field === "thinking";
      return { ...emptyResult(sessionId), ...(isThinking ? { thinkingDelta: delta } : { textDelta: delta }) };
    }

    if (type === "text") {
      const text = typeof part.text === "string" ? part.text.trim() : "";
      if (!text) return emptyResult(sessionId);
      return {
        events: [buildTextEvent("assistant.message", Math.max(1, this.turnIndex), text)],
        displayText: `${text}\n`,
        replyText: text,
        sessionId,
      };
    }

    if (type === "step_finish") {
      const turn = Math.max(1, this.turnIndex);
      const tok = (part.tokens && typeof part.tokens === "object" ? part.tokens : null) as Record<string, unknown> | null;
      let usage: RunTokenUsage | undefined;
      if (tok) {
        const uncached = toSafeCount(tok.input);
        const output = toSafeCount(tok.output);
        const reasoning = toSafeCount(tok.reasoning);
        const cacheObj = (tok.cache && typeof tok.cache === "object" ? tok.cache : {}) as Record<string, unknown>;
        const cacheRead = toSafeCount(cacheObj.read);
        const cacheWrite = toSafeCount(cacheObj.write);
        const inputTokens = uncached + cacheRead + cacheWrite;
        usage = {
          inputTokens,
          uncachedInputTokens: uncached,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          outputTokens: output,
          reasoningTokens: reasoning,
          totalTokens: inputTokens + output + reasoning,
        };
      }
      const costUsd = typeof part.cost === "number" && Number.isFinite(part.cost) && part.cost >= 0 ? part.cost : undefined;
      return {
        events: [{ type: "turn.end", turnIndex: turn, contextTokens: usage?.inputTokens, usage, ...(costUsd !== undefined ? { costUsd } : {}) }],
        displayText: "",
        replyText: null,
        sessionId,
      };
    }

    if (type === "error") {
      const msg = typeof evt.message === "string" ? evt.message : typeof part.message === "string" ? part.message : trimmed;
      return errorLineResult(msg, sessionId);
    }

    return emptyResult(sessionId);
  }

  flush(): AdapterLineResult | null {
    return null;
  }
}
