const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;

/** Strips ANSI CSI/OSC/ESC control sequences and normalizes line endings. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_RE, "");
}

export function isAgyJsonLine(trimmed: string): boolean {
  return trimmed.startsWith("{") && /"event"\s*:\s*"(?:init|step_update|result)"/.test(trimmed);
}

/** Shortens long worktree or absolute workspace paths for compact UI display. */
export function shortenDisplayPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const wtMatch = /\/\.mangosteen-hub\/[^/]+\/worktrees\/[^/]+\/REQ-\d+\/(.+)$/.exec(trimmed);
  if (wtMatch?.[1]) return wtMatch[1];
  const repoMarker = /\/((?:src|tests|\.mangosteen)\/.+)$/.exec(trimmed);
  if (repoMarker?.[1] && trimmed.startsWith("/")) return repoMarker[1];
  if (trimmed.length > 68 && trimmed.includes("/")) {
    const parts = trimmed.split("/").filter(Boolean);
    if (parts.length > 3) return `…/${parts.slice(-3).join("/")}`;
  }
  return trimmed;
}
