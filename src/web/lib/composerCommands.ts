const SLASH_COMMAND_RE = /^\/(plan|review|check|compact|ask)(?:\s+[\s\S]*)?$/i;
const PLAN_PREFIX_RE = /^\/plan(?:[ \t]+|\r?\n|$)/i;
const ASK_PREFIX_RE = /^\/ask(?:[ \t]+([\s\S]*)|\r?\n([\s\S]*)|$)/i;

/**
 * Whether the text starts with a built-in Composer slash command
 * (`/plan`, `/review`, `/check`, `/compact`, `/ask`).
 */
export function hasCoreSlashCommand(text: string): boolean {
  return SLASH_COMMAND_RE.test(text.trim());
}

/**
 * Parses a leading `/ask` consultation command from Composer draft text.
 */
export function parseAskCommand(text: string): { isAsk: boolean; question: string } {
  const trimmedStart = text.trimStart();
  const match = ASK_PREFIX_RE.exec(trimmedStart);
  if (!match) return { isAsk: false, question: "" };
  const question = (match[1] ?? match[2] ?? "").trim();
  return { isAsk: true, question };
}

/**
 * Toggles a leading `/plan ` prefix on the Composer draft text (bound to Shift+Tab).
 */
export function togglePlanCommandPrefix(text: string): string {
  const trimmedStart = text.trimStart();
  if (PLAN_PREFIX_RE.test(trimmedStart)) {
    return trimmedStart.replace(/^\/plan(?:[ \t]+|\r?\n)?/i, "");
  }
  return trimmedStart ? `/plan ${trimmedStart}` : "/plan ";
}
