import type { ElicitationField, ElicitationSource } from "../../core/types.ts";

/**
 * Fixed protocol placeholder sent by ACP `elicitation/create` when bridging
 * structured `ask_question` tools that have no top-level prompt of their own.
 */
const ACP_PLACEHOLDER_MESSAGES = new Set(["the agent has a question."]);

/**
 * Resolves the optional top-level instructions text to display above structured form `fields`.
 *
 * Questions themselves always live in `fields: ElicitationField[]`.
 * - Tool-native sources (`acp_tool_question`, `codex_user_input`, and `isAsync` cards)
 *   only synthesize `message` for notifications/logs and carry no separate instructions.
 * - ACP/MCP protocol elicitations (`acp_elicitation`, `codex_mcp_elicitation`) may carry
 *   genuine server instructions in `message`, unless it is empty, duplicates the sole field
 *   title, or is the fixed ACP bridge placeholder.
 */
export function resolveElicitationInstructions(input: {
  message?: string;
  source?: ElicitationSource;
  isAsync?: boolean;
  fields: readonly ElicitationField[];
}): string | null {
  if (input.isAsync) return null;
  if (input.source === "acp_tool_question" || input.source === "codex_user_input") {
    return null;
  }
  const trimmed = input.message?.trim() ?? "";
  if (!trimmed) return null;
  const normalized = trimmed.toLowerCase();
  if (ACP_PLACEHOLDER_MESSAGES.has(normalized)) return null;
  if (
    input.fields.length === 1 &&
    normalized === input.fields[0]!.title.trim().toLowerCase()
  ) {
    return null;
  }
  return trimmed;
}

function hasUnclosedDelimiter(text: string): boolean {
  let parenDepth = 0;
  let fullParenDepth = 0;
  let bracketDepth = 0;
  for (const ch of text) {
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "（") fullParenDepth++;
    else if (ch === "）" && fullParenDepth > 0) fullParenDepth--;
    else if (ch === "[" || ch === "【") bracketDepth++;
    else if ((ch === "]" || ch === "】") && bracketDepth > 0) bracketDepth--;
  }
  return parenDepth > 0 || fullParenDepth > 0 || bracketDepth > 0;
}

export interface OptionDisplayParts {
  title: string;
  description?: string;
}

export function splitOptionLabel(label: string, description?: string): OptionDisplayParts {
  const trimmedDesc = description?.trim();
  if (trimmedDesc) {
    return { title: label, description: trimmedDesc };
  }

  const trimmed = label.trim();
  if (!trimmed) return { title: label };

  // Prefer full-width Chinese colon `：`
  const fullColonIdx = trimmed.indexOf("：");
  if (fullColonIdx > 0) {
    const left = trimmed.slice(0, fullColonIdx).trim();
    const right = trimmed.slice(fullColonIdx + 1).trim();
    if (
      left.length >= 2 &&
      left.length <= 60 &&
      right.length >= 6 &&
      !hasUnclosedDelimiter(left)
    ) {
      return { title: left, description: right };
    }
  }

  // Fallback to ASCII colon followed by whitespace `:\s+` (avoids URLs, timestamps, host:port)
  const asciiMatch = /^([^:\n]{2,60}):\s+(.+)$/.exec(trimmed);
  if (asciiMatch) {
    const left = asciiMatch[1]!.trim();
    const right = asciiMatch[2]!.trim();
    if (
      left.length >= 2 &&
      right.length >= 8 &&
      !/^(?:https?|wss?|file|mailto|ssh)$/i.test(left) &&
      !hasUnclosedDelimiter(left)
    ) {
      return { title: left, description: right };
    }
  }

  return { title: label };
}
