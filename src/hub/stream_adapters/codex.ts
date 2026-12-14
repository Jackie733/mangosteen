import {
  buildTextEvent,
  buildToolEndEvent,
  buildToolStartEvent,
  emptyResult,
  errorLineResult,
  extractTouchedFiles,
  extractMgsCommand,
  normalizeUsageOpenAi,
  parseJsonEventLine,
  rawLineResult,
  summarizeToolInput,
  type AdapterLineResult,
  type HarnessStreamAdapter,
  type PartialTraceEvent,
} from "./shared.ts";

export class CodexStreamAdapter implements HarnessStreamAdapter {
  private turnIndex = 0;
  private itemStarts = new Map<string, number>();

  feedLine(rawLine: string): AdapterLineResult {
    const parsed = parseJsonEventLine(rawLine);
    if ("result" in parsed) return parsed.result;
    const { evt, trimmed } = parsed;
    if (typeof evt.type !== "string") return rawLineResult(trimmed);

    const type = evt.type;
    if (type === "thread.started") {
      const sessionId = typeof evt.thread_id === "string" ? evt.thread_id : undefined;
      return { events: [], displayText: sessionId ? `session id: ${sessionId}\n` : "", replyText: null, sessionId };
    }

    if (type === "turn.started") {
      this.turnIndex++;
      return { events: [{ type: "turn.start", turnIndex: this.turnIndex }], displayText: "", replyText: null };
    }

    if (type === "item.started" && evt.item && typeof evt.item === "object") {
      const item = evt.item as Record<string, unknown>;
      const callId = typeof item.id === "string" ? item.id : `item-${this.turnIndex}-${Date.now()}`;
      this.itemStarts.set(callId, Date.now());
      const itemType = String(item.type ?? "");
      const turn = Math.max(1, this.turnIndex);
      if (itemType === "command_execution") {
        const command = typeof item.command === "string" ? item.command : "";
        const mgsCommand = extractMgsCommand("bash", { command });
        return {
          events: [
            buildToolStartEvent({
              turnIndex: turn,
              callId,
              toolName: "exec",
              category: mgsCommand ? "mgs_cli" : "bash",
              summary: command.replace(/\s+/g, " ").trim().slice(0, 90),
              rawInput: { command },
              mgsCommand,
            }),
          ],
          displayText: "",
          replyText: null,
        };
      }
      if (itemType === "mcp_tool_call") {
        const toolName = typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : "mcp_tool";
        const rawInput = item.arguments ?? item.input;
        const mgsCommand = extractMgsCommand(toolName, rawInput);
        return {
          events: [
            buildToolStartEvent({
              turnIndex: turn,
              callId,
              toolName,
              category: mgsCommand ? "mgs_cli" : "mcp",
              summary: summarizeToolInput(rawInput),
              rawInput,
              files: extractTouchedFiles(toolName, rawInput).all,
              mgsCommand,
            }),
          ],
          displayText: "",
          replyText: null,
        };
      }
      if (itemType === "image_generation" || itemType === "image_generation_call" || itemType === "imageGeneration") {
        const prompt =
          typeof item.revised_prompt === "string"
            ? item.revised_prompt
            : typeof item.revisedPrompt === "string"
              ? item.revisedPrompt
              : "";
        return {
          events: [
            {
              type: "tool.start",
              turnIndex: turn,
              callId,
              toolName: "image_gen",
              category: "media",
              summary: prompt.replace(/\s+/g, " ").trim().slice(0, 90) || "生成图片",
            },
          ],
          displayText: "",
          replyText: null,
        };
      }
      return emptyResult();
    }

    if (type === "item.completed" && evt.item && typeof evt.item === "object") {
      const item = evt.item as Record<string, unknown>;
      const callId = typeof item.id === "string" ? item.id : `item-${this.turnIndex}`;
      const startedAt = this.itemStarts.get(callId);
      if (startedAt !== undefined) this.itemStarts.delete(callId);
      const rawDur = item.duration_ms ?? item.durationMs;
      const durationMs =
        typeof rawDur === "number" && Number.isFinite(rawDur) && rawDur >= 0
          ? Math.round(rawDur)
          : startedAt !== undefined
            ? Math.max(0, Date.now() - startedAt)
            : undefined;
      const itemType = String(item.type ?? "");
      const turn = Math.max(1, this.turnIndex);

      if (itemType === "reasoning" && typeof item.text === "string" && item.text.trim()) {
        const clean = item.text.trim();
        return { events: [buildTextEvent("thinking", turn, clean)], displayText: `thinking\n${clean}\n`, replyText: null };
      }

      if (itemType === "command_execution") {
        const command = typeof item.command === "string" ? item.command : "";
        const rawOut = typeof item.aggregated_output === "string" ? item.aggregated_output : typeof item.output === "string" ? item.output : "";
        const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
        const mgsCommand = extractMgsCommand("bash", { command });
        const category = mgsCommand ? "mgs_cli" : "bash";
        const summary = command.replace(/\s+/g, " ").trim().slice(0, 90);
        const events: PartialTraceEvent[] = [];
        if (startedAt === undefined) {
          events.push(buildToolStartEvent({ turnIndex: turn, callId, toolName: "exec", category, summary, rawInput: { command }, mgsCommand }));
        }
        events.push(
          buildToolEndEvent({
            turnIndex: turn,
            callId,
            toolName: "exec",
            category,
            summary,
            rawOutput: rawOut,
            isError: exitCode !== null && exitCode !== 0,
            exitCode,
            durationMs,
            mgsCommand,
          }),
        );
        const statusTxt = exitCode === 0 || exitCode === null ? "succeeded" : `exited ${exitCode}`;
        const durTxt = durationMs !== undefined ? ` in ${durationMs}ms` : "";
        return {
          events,
          displayText: `exec\n${command} ${statusTxt}${durTxt}:\n${rawOut ? `${rawOut.slice(0, 2000)}\n` : ""}`,
          replyText: null,
        };
      }

      if (itemType === "file_change") {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const files = changes.map((c) => (c && typeof c === "object" ? String((c as Record<string, unknown>).path ?? "") : "")).filter(Boolean);
        const summary = files.slice(0, 3).join(", ") + (files.length > 3 ? ` (+${files.length - 3})` : "");
        return {
          events: [
            buildToolStartEvent({ turnIndex: turn, callId, toolName: "file_change", category: "write", summary, rawInput: { changes }, files }),
            { type: "tool.end", turnIndex: turn, callId, toolName: "file_change", category: "write", summary, output: summary, ...(files.length > 0 ? { filesTouched: files } : {}) },
          ],
          displayText: summary ? `🔧 file_change (${summary})\n` : "",
          replyText: null,
        };
      }

      if (itemType === "mcp_tool_call") {
        const toolName = typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : "mcp_tool";
        const rawInput = item.arguments ?? item.input;
        const mgsCommand = extractMgsCommand(toolName, rawInput);
        return {
          events: [
            buildToolEndEvent({
              turnIndex: turn,
              callId,
              toolName,
              category: mgsCommand ? "mgs_cli" : "mcp",
              summary: summarizeToolInput(rawInput),
              rawOutput: item.result ?? item.output ?? item.error,
              isError: Boolean(item.error) || item.status === "failed",
              durationMs,
              files: extractTouchedFiles(toolName, rawInput).all,
              mgsCommand,
            }),
          ],
          displayText: `🔧 调用工具: ${toolName}\n`,
          replyText: null,
        };
      }

      if (itemType === "web_search") {
        const summary = (typeof item.query === "string" ? item.query : "").slice(0, 90);
        return {
          events: [
            { type: "tool.start", turnIndex: turn, callId, toolName: "web_search", category: "web", summary },
            { type: "tool.end", turnIndex: turn, callId, toolName: "web_search", category: "web", summary },
          ],
          displayText: `🔧 web_search (${summary})\n`,
          replyText: null,
        };
      }

      if (itemType === "image_generation" || itemType === "image_generation_call" || itemType === "imageGeneration") {
        const revisedPrompt =
          typeof item.revised_prompt === "string"
            ? item.revised_prompt.trim()
            : typeof item.revisedPrompt === "string"
              ? item.revisedPrompt.trim()
              : "";
        const savedPath =
          typeof item.saved_path === "string" && item.saved_path.trim()
            ? item.saved_path.trim()
            : typeof item.savedPath === "string" && item.savedPath.trim()
              ? item.savedPath.trim()
              : undefined;
        const base64Data =
          typeof item.result === "string" && item.result.trim().length > 64 ? item.result.trim() : undefined;
        const statusStr = typeof item.status === "string" ? item.status.toLowerCase() : "";
        const isError = Boolean(item.failure) || statusStr === "failed" || statusStr === "error";
        const summary = revisedPrompt.replace(/\s+/g, " ").trim().slice(0, 90) || "生成图片";
        const events: PartialTraceEvent[] = [];
        if (startedAt === undefined) {
          events.push({ type: "tool.start", turnIndex: turn, callId, toolName: "image_gen", category: "media", summary });
        }
        events.push({
          type: "tool.end",
          turnIndex: turn,
          callId,
          toolName: "image_gen",
          category: "media",
          summary,
          output: isError ? "图片生成失败" : savedPath || "图片已生成",
          ...(isError ? { isError: true } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(savedPath ? { filesTouched: [savedPath] } : {}),
        });
        return {
          events,
          displayText: isError ? "❌ image_gen 失败\n" : `🖼️ 生成图片: ${savedPath ?? summary}\n`,
          replyText: null,
          ...(!isError && (savedPath || base64Data)
            ? {
                generatedMedia: [
                  {
                    ...(savedPath ? { savedPath } : {}),
                    ...(base64Data ? { base64Data } : {}),
                    ...(revisedPrompt ? { caption: revisedPrompt } : {}),
                    origin: "codex_image_gen" as const,
                  },
                ],
              }
            : {}),
        };
      }

      if (itemType === "agent_message" && typeof item.text === "string" && item.text.trim()) {
        const clean = item.text.trim();
        return { events: [buildTextEvent("assistant.message", turn, clean)], displayText: `codex\n${clean}\n`, replyText: clean };
      }
    }

    if (
      (type === "item.updated" ||
        type === "agent_message.delta" ||
        type === "response.output_text.delta" ||
        type === "reasoning.delta") &&
      typeof (evt.delta ?? (evt.item as Record<string, unknown> | undefined)?.delta) === "string"
    ) {
      const itemObj = evt.item && typeof evt.item === "object" ? (evt.item as Record<string, unknown>) : undefined;
      const delta = String(evt.delta ?? itemObj?.delta ?? "");
      if (delta) {
        const isReasoning = type === "reasoning.delta" || itemObj?.type === "reasoning";
        return { ...emptyResult(), ...(isReasoning ? { thinkingDelta: delta } : { textDelta: delta }) };
      }
    }

    if (type === "turn.completed") {
      const usage = evt.usage && typeof evt.usage === "object" ? normalizeUsageOpenAi(evt.usage as Record<string, unknown>) : undefined;
      return {
        events: [{ type: "turn.end", turnIndex: Math.max(1, this.turnIndex), usage }],
        displayText: usage ? `tokens used\n${usage.totalTokens}\n` : "",
        replyText: null,
      };
    }

    if (type === "turn.failed" || type === "error") {
      const errMsg =
        typeof evt.message === "string"
          ? evt.message
          : evt.error && typeof evt.error === "object" && typeof (evt.error as { message?: unknown }).message === "string"
            ? (evt.error as { message: string }).message
            : trimmed;
      return errorLineResult(errMsg);
    }

    return rawLineResult(trimmed, { maxLen: 4096, displayText: "" });
  }

  flush(): AdapterLineResult | null {
    return null;
  }
}
