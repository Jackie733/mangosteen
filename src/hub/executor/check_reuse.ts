import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalRoot } from "../../core/fs.ts";
import { observeGitSnapshot } from "../../core/git.ts";
import { EXCLUDE_PATHSPECS, parsePorcelainZ } from "../../core/git/commands.ts";
import type { ReusableCheckResult } from "../../core/task_delivery.ts";
import type { ProjectCheckCommand, RunTraceEvent } from "../../core/types.ts";

const SHELL_WRAPPER_RE = /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh)\s+-(?:l?c|cl)\s+([\s\S]+)$/;
const READ_ONLY_TOOL_CATEGORIES = new Set(["read", "search"]);

function normalizeSpaces(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function unquoteOuter(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))) {
    const quote = s[0]!;
    const inner = s.slice(1, -1);
    if (quote === "'") {
      // Only unwrap if no unescaped inner single quotes split the string.
      if (!inner.includes("'")) return inner;
    } else {
      // Unwrap double-quoted shell wrapper payload (e.g. codex `/usr/bin/zsh -lc "..."`).
      return inner.replace(/\\(["\\$`])/g, "$1");
    }
  }
  return s;
}

/**
 * Quote-aware splitter for top-level `&&` chains.
 * Returns `null` if quotes are unclosed or any unsafe shell metacharacter appears
 * outside quotes (`|`, `||`, `;`, `<`, `>`, `` ` ``, `$(`, `\n`, single `&`) or
 * command substitution (`` ` ``, `$(`) appears inside double quotes.
 * Quoted `&&` (e.g. `echo "a && bun run typecheck && b"`) is NEVER treated as a separator.
 */
export function splitTopLevelAndChain(body: string): string[] | null {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    const next = body[i + 1];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      current += ch;
      continue;
    }

    if (inDouble) {
      if (ch === "\\" && next !== undefined) {
        current += ch + next;
        i += 1;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) {
        return null;
      }
      if (ch === '"') {
        inDouble = false;
      }
      current += ch;
      continue;
    }

    // Outside quotes:
    if (ch === "\\" && next !== undefined) {
      current += ch + next;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "<" || ch === ">" || ch === "`" || ch === "\n" || ch === "\r") {
      return null;
    }
    if (ch === "$" && next === "(") {
      return null;
    }
    if (ch === "&") {
      if (next === "&") {
        const trimmed = current.trim();
        if (!trimmed) return null;
        segments.push(trimmed);
        current = "";
        i += 1;
        continue;
      }
      // Single `&` (backgrounding) is unsafe.
      return null;
    }
    current += ch;
  }

  if (inSingle || inDouble) return null;
  const tail = current.trim();
  if (!tail) return null;
  segments.push(tail);
  return segments;
}

/**
 * Extracts the raw shell command string from a structured `tool.start` `inputText` payload.
 * Never falls back to truncated 90-char summaries so partial commands can never false-match.
 */
export function extractCommandFromToolInput(inputText?: string): string | null {
  if (!inputText || !inputText.trim()) return null;
  const trimmed = inputText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of ["command", "CommandLine", "cmd"]) {
        if (typeof parsed[key] === "string" && parsed[key]!.trim()) {
          return parsed[key]!.trim();
        }
      }
      return null;
    } catch {
      return null;
    }
  }
  return trimmed;
}

/** Strips outer `sh -lc '...'` / `/usr/bin/zsh -lc "..."` wrappers emitted by harnesses like Codex. */
export function unwrapShellCommand(raw: string): string {
  const trimmed = raw.trim();
  const match = SHELL_WRAPPER_RE.exec(trimmed);
  if (!match?.[1]) return trimmed;
  return unquoteOuter(match[1]).trim();
}

function isSameDirAsCodeRoot(rawTarget: string, codeRoot: string): boolean {
  const unquoted = unquoteOuter(rawTarget).trim();
  if (!unquoted) return false;
  if (unquoted === "." || unquoted === "./") return true;
  try {
    const resolved = path.isAbsolute(unquoted) ? canonicalRoot(unquoted) : canonicalRoot(path.resolve(codeRoot, unquoted));
    return resolved === canonicalRoot(codeRoot);
  } catch {
    return path.resolve(codeRoot, unquoted) === path.resolve(codeRoot);
  }
}

const UNSAFE_CHAIN_STATE_CMD_RE = /^(?:pushd|popd|export|unset|alias|unalias|source|\.)(?:\s|$)/;
const BENIGN_POST_CHECK_SENTINEL_RE = /^(?:echo|printf|true|pwd|:)(?:\s|$)/;

/**
 * Matches an executed agent shell command against configured `runOnAutoCheck` commands.
 * Conservative by design:
 * - Supports exact full match (after optional `cd <codeRoot> &&`)
 * - Supports quote-aware top-level `&&` chains with no pipes/redirects/subshells/semicolons
 * - Rejects `cd <otherDir>`, `pushd`/`popd`, and shell env-mutation builtins (`export`/`unset`)
 * - Rejects any unknown/potentially mutating command running AFTER a matched check segment
 *   so a check can never be reused for a tree mutated later inside the same `&&` chain
 */
export function matchAutoCheckCommands(
  rawCommand: string,
  codeRoot: string,
  autoCheckCommands: readonly ProjectCheckCommand[],
): ProjectCheckCommand[] {
  if (!rawCommand.trim() || autoCheckCommands.length === 0) return [];
  const unwrapped = unwrapShellCommand(rawCommand);
  if (!unwrapped) return [];

  // Strip optional leading `cd <codeRoot> && ` prefix if present.
  let body = unwrapped;
  const leadingCd = /^cd\s+([^\s&;|]+)\s*&&\s*([\s\S]+)$/.exec(body);
  if (leadingCd) {
    if (!isSameDirAsCodeRoot(leadingCd[1]!, codeRoot)) return [];
    body = leadingCd[2]!.trim();
  }

  const normalizedFull = normalizeSpaces(body);
  const matched = new Map<string, ProjectCheckCommand>();

  // 1. Exact full-command match (supports configured checks that themselves use pipes/&&).
  for (const cmd of autoCheckCommands) {
    if (normalizeSpaces(cmd.command) === normalizedFull) {
      matched.set(cmd.id, cmd);
    }
  }
  if (matched.size > 0) {
    return Array.from(matched.values());
  }

  // 2. Quote-aware top-level `&&` chain match (e.g. `bun run typecheck && bun run test:fast`).
  const rawSegments = splitTopLevelAndChain(body);
  if (!rawSegments || rawSegments.length < 2) {
    return [];
  }

  const normalizedSegments: string[] = [];
  for (const seg of rawSegments) {
    const trimmed = seg.trim();
    if (UNSAFE_CHAIN_STATE_CMD_RE.test(trimmed)) return [];
    const cdMatch = /^cd\s+(.+)$/.exec(trimmed);
    if (cdMatch) {
      if (!isSameDirAsCodeRoot(cdMatch[1]!, codeRoot)) return [];
      continue;
    }
    normalizedSegments.push(normalizeSpaces(trimmed));
  }
  if (normalizedSegments.length === 0) return [];

  const cmdsByNormalized = new Map<string, ProjectCheckCommand[]>();
  for (const cmd of autoCheckCommands) {
    const key = normalizeSpaces(cmd.command);
    const list = cmdsByNormalized.get(key) ?? [];
    list.push(cmd);
    cmdsByNormalized.set(key, list);
  }

  // Only allow reusing a matched check segment when every SUBSEQUENT segment in the `&&` chain
  // is provably non-mutating (another configured auto-check command or a benign stdout sentinel
  // like `echo "ok"` / `true`, which cannot redirect or run subshells due to splitTopLevelAndChain).
  for (let i = 0; i < normalizedSegments.length; i++) {
    const seg = normalizedSegments[i]!;
    const matchedCmds = cmdsByNormalized.get(seg);
    if (!matchedCmds) continue;
    let safeTail = true;
    for (let j = i + 1; j < normalizedSegments.length; j++) {
      const after = normalizedSegments[j]!;
      if (!cmdsByNormalized.has(after) && !BENIGN_POST_CHECK_SENTINEL_RE.test(after)) {
        safeTail = false;
        break;
      }
    }
    if (!safeTail) continue;
    for (const cmd of matchedCmds) {
      matched.set(cmd.id, cmd);
    }
  }
  return Array.from(matched.values());
}

/**
 * Fast synchronous working-tree content token captured immediately inside `tool.end`
 * (and re-verified after async `observeGitSnapshot` settles) to eliminate the TOCTOU window
 * where a post-check edit lands on disk before async snapshot hashing completes.
 */
export function captureQuickTreeTokenSync(codeRoot: string): string | null {
  try {
    const base = canonicalRoot(codeRoot);
    const head = execFileSync("git", ["-C", base, "rev-parse", "HEAD"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    })
      .toString("utf8")
      .trim();
    const statusBuf = execFileSync(
      "git",
      ["-C", base, "status", "--porcelain=v1", "-z", "-uall", "--", ".", ...EXCLUDE_PATHSPECS],
      { stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
    );
    const entries = parsePorcelainZ(statusBuf);
    entries.sort((a, b) => a.path.localeCompare(b.path));
    const hash = createHash("sha256");
    hash.update(`head:${head}\0`);
    for (const entry of entries) {
      if (
        !entry.path ||
        entry.path === "node_modules" ||
        entry.path.startsWith("node_modules/") ||
        entry.path === ".mangosteen" ||
        entry.path.startsWith(".mangosteen/") ||
        entry.path === ".omp/mangosteen" ||
        entry.path.startsWith(".omp/mangosteen/")
      ) {
        continue;
      }
      const full = path.join(base, entry.path);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) {
          hash.update(`L:${entry.xy}:${entry.path}:${fs.readlinkSync(full)}\0`);
        } else if (st.isFile() && st.size <= 512 * 1024) {
          const contentHash = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
          hash.update(`F:${entry.xy}:${entry.path}:${st.mode & 0o111}:${contentHash}\0`);
        } else {
          hash.update(`M:${entry.xy}:${entry.path}:${st.size}:${st.mtimeMs}:${st.ino}\0`);
        }
      } catch {
        hash.update(`D:${entry.xy}:${entry.path}\0`);
      }
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

interface PendingTrackedCheck {
  commands: ProjectCheckCommand[];
  startEpoch: number;
}

/**
 * Tracks configured `runOnAutoCheck` commands that pass (exit code 0) during a coding run
 * and anchors each passing result to the exact `codeTreeHash` captured right when the tool ended.
 *
 * Race-free guarantees:
 * 1. Rejects any check that overlapped with another non-read-only tool call (`activeMutatingCalls` / `mutationEpoch`).
 * 2. Synchronously captures a working-tree content token inside `tool.end`, then re-verifies that
 *    the token AND `mutationEpoch` are unchanged after async `observeGitSnapshot` resolves —
 *    so a post-check edit landing before async hashing finishes can never taint the recorded hash.
 * 3. Any subsequent `write` tool immediately clears previously verified entries.
 */
export class AgentVerifiedCheckTracker {
  private readonly pendingCalls = new Map<string, PendingTrackedCheck>();
  private readonly activeMutatingCalls = new Set<string>();
  private readonly verifiedByCheckId = new Map<string, ReusableCheckResult>();
  private readonly inFlightCaptures = new Set<Promise<void>>();
  private mutationEpoch = 0;

  constructor(
    private readonly codeRoot: string,
    private readonly autoCheckCommands: readonly ProjectCheckCommand[],
    private readonly observeSnapshot: (dir: string) => Promise<{ fingerprint: string } | null> = observeGitSnapshot,
    private readonly captureSyncToken: (dir: string) => string | null = captureQuickTreeTokenSync,
    private readonly resolveBaseBranchHead?: () => Promise<string | null>,
  ) {}

  observeEvent(ev: Pick<RunTraceEvent, "type"> & Record<string, unknown>): void {
    if (this.autoCheckCommands.length === 0) return;

    const category = typeof ev.category === "string" ? ev.category : "other";
    const callId = typeof ev.callId === "string" ? ev.callId : "";
    const isReadOnlyTool = READ_ONLY_TOOL_CATEGORIES.has(category);

    if (ev.type === "tool.start") {
      if (!isReadOnlyTool) {
        if (category === "write") {
          this.mutationEpoch += 1;
          this.verifiedByCheckId.clear();
          if (callId) this.activeMutatingCalls.add(callId);
          return;
        }
        // Check if this bash call itself is a matched auto-check command.
        const matched =
          category === "bash" && ev.inputTruncated !== true && callId
            ? (() => {
                const cmdStr = extractCommandFromToolInput(typeof ev.inputText === "string" ? ev.inputText : undefined);
                return cmdStr ? matchAutoCheckCommands(cmdStr, this.codeRoot, this.autoCheckCommands) : [];
              })()
            : [];

        if (matched.length > 0 && this.activeMutatingCalls.size === 0) {
          // Bump epoch before recording so any older in-flight capture from a previous tool is invalidated,
          // while allowing this isolated check command to track cleanly.
          this.mutationEpoch += 1;
          this.pendingCalls.set(callId, { commands: matched, startEpoch: this.mutationEpoch });
          this.activeMutatingCalls.add(callId);
        } else {
          // Any non-read-only concurrent or unmatched tool bumps epoch, invalidating overlapping checks
          // and any in-flight snapshot captures.
          this.mutationEpoch += 1;
          if (callId) this.activeMutatingCalls.add(callId);
        }
      }
      return;
    }

    if (ev.type === "tool.end") {
      if (callId) this.activeMutatingCalls.delete(callId);
      if (category === "write") {
        this.mutationEpoch += 1;
        this.verifiedByCheckId.clear();
        return;
      }
      if (!callId) return;
      const pending = this.pendingCalls.get(callId);
      if (!pending) return;
      this.pendingCalls.delete(callId);

      // Require authoritative exitCode === 0, non-error status, and zero concurrent mutating tools.
      if (ev.isError === true || ev.exitCode !== 0) return;
      if (pending.startEpoch !== this.mutationEpoch || this.activeMutatingCalls.size > 0) return;

      // Capture a synchronous working-tree content token right now (zero async gap before next edit).
      const syncTokenBefore = this.captureSyncToken(this.codeRoot);
      if (!syncTokenBefore) return;

      const epochAtEnd = this.mutationEpoch;
      const durationMs =
        typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs >= 0
          ? Math.round(ev.durationMs)
          : 0;
      const output = typeof ev.output === "string" ? ev.output : "";
      const ranAt = Date.now();

      const capture = Promise.all([
        this.observeSnapshot(this.codeRoot),
        this.resolveBaseBranchHead ? this.resolveBaseBranchHead().catch(() => null) : Promise.resolve(null),
      ])
        .then(([snap, baseBranchHead]) => {
          const hash = snap?.fingerprint;
          if (!hash) return;
          if (this.mutationEpoch !== epochAtEnd || this.activeMutatingCalls.size > 0) return;
          const syncTokenAfter = this.captureSyncToken(this.codeRoot);
          if (!syncTokenAfter || syncTokenAfter !== syncTokenBefore) return;
          for (const cmd of pending.commands) {
            this.verifiedByCheckId.set(cmd.id, {
              codeTreeHash: hash,
              ...(baseBranchHead ? { baseBranchHead } : {}),
              command: cmd.command.trim(),
              durationMs,
              output,
              ranAt,
            });
          }
        })
        .catch(() => {})
        .finally(() => {
          this.inFlightCaptures.delete(capture);
        });
      this.inFlightCaptures.add(capture);
    }
  }

  async resolveReusableForHash(finalCodeTreeHash: string | null): Promise<Map<string, ReusableCheckResult>> {
    if (this.inFlightCaptures.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightCaptures));
    }
    const out = new Map<string, ReusableCheckResult>();
    if (!finalCodeTreeHash) return out;
    for (const [checkId, entry] of this.verifiedByCheckId.entries()) {
      if (entry.codeTreeHash === finalCodeTreeHash) {
        out.set(checkId, entry);
      }
    }
    return out;
  }
}
