const SLASH_COMMAND_RE = /^\/(plan|review|check|compact)(?:\s+[\s\S]*)?$/i;
const PLAN_PREFIX_RE = /^\/plan(?:[ \t]+|\r?\n|$)/i;

/**
 * Whether the text starts with a built-in Composer slash command
 * (`/plan`, `/review`, `/check`, `/compact`).
 */
export function hasCoreSlashCommand(text: string): boolean {
  return SLASH_COMMAND_RE.test(text.trim());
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
