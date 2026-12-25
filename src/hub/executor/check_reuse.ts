import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalRoot } from "../../core/fs.ts";
import { observeGitSnapshot } from "../../core/git.ts";
import { EXCLUDE_PATHSPECS, execGit, parsePorcelainZ, resolveGitToplevel } from "../../core/git/commands.ts";
import type { ReusableCheckResult } from "../../core/task_delivery.ts";
import type { ProjectCheckCommand, RunTraceEvent } from "../../core/types.ts";

const SHELL_WRAPPER_RE = /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh)\s+-(?:l?c|cl)\s+([\s\S]+)$/;
const READ_ONLY_TOOL_CATEGORIES = new Set(["read", "search"]);

function normalizeSpaces(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function unquoteOuterStrict(raw: string): string | null {
  const s = raw.trim();
  if (s.length < 2) return null;
  const quote = s[0]!;
  if (quote !== "'" && quote !== '"') return null;
  if (s[s.length - 1] !== quote) return null;
  const inner = s.slice(1, -1);
  if (quote === "'") {
    // Only unwrap if no inner single quote splits the string.
    return inner.includes("'") ? null : inner;
  }
  // For double-quoted strings, verify no unescaped closing `"` appears before the final quote
  // (prevents quote-flip spoofs like `sh -lc "true" || echo " && bun run test"`).
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length) {
      i += 1;
      continue;
    }
    if (ch === '"') return null;
  }
  return inner.replace(/\\(["\\$`])/g, "$1");
}

function unquoteOuter(raw: string): string {
  return unquoteOuterStrict(raw) ?? raw.trim();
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
    if (
      ch === "|" ||
      ch === ";" ||
      ch === "<" ||
      ch === ">" ||
      ch === "`" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === "\n" ||
      ch === "\r"
    ) {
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
 * Extracts the raw shell command string and optional explicit `cwd` from a structured
 * `tool.start` `inputText` payload. Never falls back to truncated 90-char summaries.
 */
export function extractToolCommandMeta(inputText?: string): { command: string; cwd?: string } | null {
  if (!inputText || !inputText.trim()) return null;
  const trimmed = inputText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      let command: string | null = null;
      for (const key of ["command", "CommandLine", "cmd"]) {
        if (typeof parsed[key] === "string" && parsed[key]!.trim()) {
          command = parsed[key]!.trim();
          break;
        }
      }
      if (!command) return null;
      let cwd: string | undefined;
      for (const key of ["cwd", "Cwd", "workdir", "workingDirectory", "WorkingDirectory", "working_directory"]) {
        if (typeof parsed[key] === "string" && parsed[key]!.trim()) {
          cwd = parsed[key]!.trim();
          break;
        }
      }
      return cwd ? { command, cwd } : { command };
    } catch {
      return null;
    }
  }
  return { command: trimmed };
}

/**
 * Extracts the raw shell command string from a structured `tool.start` `inputText` payload.
 * Never falls back to truncated 90-char summaries so partial commands can never false-match.
 */
export function extractCommandFromToolInput(inputText?: string): string | null {
  return extractToolCommandMeta(inputText)?.command ?? null;
}

/** Strips outer `sh -lc '...'` / `/usr/bin/zsh -lc "..."` wrappers emitted by harnesses like Codex. */
export function unwrapShellCommand(raw: string): string {
  const trimmed = raw.trim();
  const match = SHELL_WRAPPER_RE.exec(trimmed);
  if (!match?.[1]) return trimmed;
  const payload = match[1].trim();
  if (payload.startsWith("'") || payload.startsWith('"')) {
    const unwrapped = unquoteOuterStrict(payload);
    return unwrapped !== null ? unwrapped.trim() : trimmed;
  }
  return payload;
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

const UNSAFE_CHAIN_STATE_CMD_RE =
  /^(?:(?:pushd|popd|export|unset|alias|unalias|source|\.|builtin|command|declare|typeset|local|readonly|set|shopt|eval|exec|env|function|hash|trap|umask|enable)(?:\s|$)|[A-Za-z_][A-Za-z0-9_]*=)/;
const BENIGN_POST_CHECK_SENTINEL_RE = /^(?:echo|printf|true|pwd|:)(?:\s|$)/;
const GIT_BIN_RE = /^(?:\/(?:usr\/(?:local\/)?)?bin\/)?git$/;
const SAFE_GIT_GLOBAL_VALUE_FLAGS = new Set(["-C"]);
const SAFE_GIT_GLOBAL_BOOL_FLAGS = new Set([
  "-P",
  "--no-pager",
  "--paginate",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);
const SAFE_GIT_READONLY_SUBCOMMANDS = new Set(["status", "diff", "rev-parse", "log", "show", "ls-files"]);
const UNSAFE_GIT_DIFF_OR_LOG_FLAGS = new Set(["--output", "--ext-diff", "--textconv"]);
const SAFE_GIT_BRANCH_READONLY_FLAGS = new Set([
  "--show-current",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "--list",
  "-l",
]);

function tokenizeShellSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    const next = segment[i + 1];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && next !== undefined) {
        cur += next;
        i += 1;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) return null;
      if (ch === '"') inDouble = false;
      else cur += ch;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      cur += next;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (inSingle || inDouble) return null;
  if (hasToken) tokens.push(cur);
  return tokens;
}

/**
 * Returns true if a single shell segment (already validated by `splitTopLevelAndChain` to contain
 * no pipes, redirects, semicolons, subshells, or backgrounding) is a strictly read-only Git
 * inspection command with no config overrides (`-c`) or file-writing flags (`--output`/`--ext-diff`).
 */
export function isReadOnlyGitSegment(segment: string, codeRoot: string): boolean {
  const tokens = tokenizeShellSegment(segment.trim());
  if (!tokens || tokens.length < 2) return false;
  if (!GIT_BIN_RE.test(tokens[0]!)) return false;

  let i = 1;
  while (i < tokens.length && tokens[i]!.startsWith("-")) {
    const flag = tokens[i]!;
    if (flag === "-c" || flag.startsWith("-c") || flag === "--config-env" || flag.startsWith("--config-env=")) {
      return false;
    }
    if (SAFE_GIT_GLOBAL_BOOL_FLAGS.has(flag)) {
      i += 1;
      continue;
    }
    if (SAFE_GIT_GLOBAL_VALUE_FLAGS.has(flag)) {
      const target = tokens[i + 1];
      if (!target || !isSameDirAsCodeRoot(target, codeRoot)) return false;
      i += 2;
      continue;
    }
    if (flag.startsWith("-C") && flag.length > 2) {
      if (!isSameDirAsCodeRoot(flag.slice(2), codeRoot)) return false;
      i += 1;
      continue;
    }
    return false;
  }

  const subcommand = tokens[i];
  if (!subcommand) return false;
  const subArgs = tokens.slice(i + 1);

  if (subcommand === "branch") {
    if (subArgs.length === 0) return true;
    return subArgs.every((arg) => SAFE_GIT_BRANCH_READONLY_FLAGS.has(arg));
  }

  if (!SAFE_GIT_READONLY_SUBCOMMANDS.has(subcommand)) {
    return false;
  }

  if (subcommand === "diff" || subcommand === "log" || subcommand === "show") {
    for (const arg of subArgs) {
      if (
        UNSAFE_GIT_DIFF_OR_LOG_FLAGS.has(arg) ||
        arg.startsWith("--output=") ||
        arg.startsWith("--ext-diff=") ||
        arg.startsWith("--textconv=")
      ) {
        return false;
      }
    }
  }
  return true;
}

function isBenignPostCheckSegment(segment: string, codeRoot: string): boolean {
  if (BENIGN_POST_CHECK_SENTINEL_RE.test(segment)) return true;
  return isReadOnlyGitSegment(segment, codeRoot);
}

/**
 * Returns true if the entire bash command consists solely of strictly read-only inspection
 * segments (e.g. `git status -sb && git diff --stat`, `git diff --check`, `pwd`), so running it
 * after a verified check will not spuriously bump `mutationEpoch` or abort in-flight snapshots.
 */
export function isReadOnlyInspectionBashCommand(rawCommand: string, codeRoot: string): boolean {
  if (!rawCommand.trim()) return false;
  const unwrapped = unwrapShellCommand(rawCommand);
  if (!unwrapped) return false;
  const rawSegments = splitTopLevelAndChain(unwrapped);
  if (!rawSegments || rawSegments.length === 0) return false;

  let sawInspection = false;
  for (const seg of rawSegments) {
    const trimmed = seg.trim();
    if (!trimmed || UNSAFE_CHAIN_STATE_CMD_RE.test(trimmed)) return false;
    const cdMatch = /^cd\s+(.+)$/.exec(trimmed);
    if (cdMatch) {
      if (!isSameDirAsCodeRoot(cdMatch[1]!, codeRoot)) return false;
      continue;
    }
    if (!isBenignPostCheckSegment(trimmed, codeRoot)) return false;
    sawInspection = true;
  }
  return sawInspection;
}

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
      if (!cmdsByNormalized.has(after) && !isBenignPostCheckSegment(after, codeRoot)) {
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

const gitToplevelCache = new Map<string, string>();

function resolveGitToplevelCachedSync(base: string): string {
  const cached = gitToplevelCache.get(base);
  if (cached) return cached;
  const toplevelRaw = execFileSync("git", ["-C", base, "--no-optional-locks", "rev-parse", "--show-toplevel"], {
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  })
    .toString("utf8")
    .trim();
  const gitRoot = toplevelRaw ? canonicalRoot(toplevelRaw) : base;
  if (gitToplevelCache.size >= 128) gitToplevelCache.clear();
  gitToplevelCache.set(base, gitRoot);
  return gitRoot;
}

function resolveGitHeadOidFastSync(base: string): string | null {
  try {
    const dotGitPath = path.join(base, ".git");
    let gitDir = dotGitPath;
    const st = fs.lstatSync(dotGitPath);
    if (st.isFile()) {
      const ptr = fs.readFileSync(dotGitPath, "utf8").trim();
      const m = /^gitdir:\s*(.+)$/i.exec(ptr);
      if (!m?.[1]) return null;
      gitDir = path.resolve(base, m[1].trim());
    }
    const headRaw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40,64}$/i.test(headRaw)) return headRaw;
    const refMatch = /^ref:\s*(\S+)$/.exec(headRaw);
    if (!refMatch?.[1]) return null;
    const refName = refMatch[1];
    const commonDirFile = path.join(gitDir, "commondir");
    const commonDir = fs.existsSync(commonDirFile)
      ? path.resolve(gitDir, fs.readFileSync(commonDirFile, "utf8").trim())
      : gitDir;
    const looseRef = path.join(commonDir, refName);
    if (fs.existsSync(looseRef)) {
      const oid = fs.readFileSync(looseRef, "utf8").trim();
      if (/^[0-9a-f]{40,64}$/i.test(oid)) return oid;
    }
    const packedRefsPath = path.join(commonDir, "packed-refs");
    if (fs.existsSync(packedRefsPath)) {
      for (const line of fs.readFileSync(packedRefsPath, "utf8").split(/\r?\n/)) {
        if (!line || line.startsWith("#") || line.startsWith("^")) continue;
        const space = line.indexOf(" ");
        if (space > 0 && line.slice(space + 1).trim() === refName) {
          const oid = line.slice(0, space).trim();
          if (/^[0-9a-f]{40,64}$/i.test(oid)) return oid;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function hashPorcelainEntriesSync(gitRoot: string, head: string, statusBuf: Buffer): string {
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
    const full = path.join(gitRoot, entry.path);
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
}

/**
 * Lightweight synchronous working-tree content token captured immediately inside `tool.end`
 * (using cached git root, pure-fs HEAD lookup, and a single `--no-optional-locks` status call)
 * to eliminate the TOCTOU window where a post-check edit lands before async hashing settles.
 */
export function captureQuickTreeTokenSync(codeRoot: string): string | null {
  try {
    const base = canonicalRoot(codeRoot);
    const gitRoot = resolveGitToplevelCachedSync(base);
    const head =
      resolveGitHeadOidFastSync(base) ??
      execFileSync("git", ["-C", base, "--no-optional-locks", "rev-parse", "HEAD"], {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      })
        .toString("utf8")
        .trim();
    const statusBuf = execFileSync(
      "git",
      ["-C", base, "--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall", "--", ".", ...EXCLUDE_PATHSPECS],
      { stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
    );
    return hashPorcelainEntriesSync(gitRoot, head, statusBuf);
  } catch {
    return null;
  }
}

/**
 * Non-blocking async working-tree content token used for post-snapshot re-verification so
 * settling checks never block the Bun event loop.
 */
export async function captureQuickTreeTokenAsync(codeRoot: string): Promise<string | null> {
  try {
    const base = canonicalRoot(codeRoot);
    const [gitRoot, headRes, statusRes] = await Promise.all([
      resolveGitToplevel(base),
      execGit(base, ["--no-optional-locks", "rev-parse", "HEAD"], 5_000),
      execGit(
        base,
        ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall", "--", ".", ...EXCLUDE_PATHSPECS],
        5_000,
      ),
    ]);
    if (headRes.code !== 0 || statusRes.code !== 0) return null;
    const head = headRes.stdout.toString("utf8").trim();
    const entries = parsePorcelainZ(statusRes.stdout);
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
      const full = path.join(gitRoot, entry.path);
      try {
        const st = await fs.promises.lstat(full);
        if (st.isSymbolicLink()) {
          const linkTarget = await fs.promises.readlink(full);
          hash.update(`L:${entry.xy}:${entry.path}:${linkTarget}\0`);
        } else if (st.isFile() && st.size <= 512 * 1024) {
          const bytes = await fs.promises.readFile(full);
          const contentHash = createHash("sha256").update(bytes).digest("hex");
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
    private readonly observeSnapshot: (dir: string) => Promise<{ fingerprint: string } | null> = (dir) =>
      observeGitSnapshot(dir, { bypassCoalesce: true }),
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
        // Match configured auto-check commands BEFORE skipping read-only inspection bash calls
        // so standalone read-only Git checks (e.g. `git diff --check`) are still passively claimed.
        const toolCmdMeta =
          category === "bash" && ev.inputTruncated !== true
            ? extractToolCommandMeta(typeof ev.inputText === "string" ? ev.inputText : undefined)
            : null;
        const cwdMatchesCodeRoot = !toolCmdMeta?.cwd || isSameDirAsCodeRoot(toolCmdMeta.cwd, this.codeRoot);
        const bashCmdStr = toolCmdMeta && cwdMatchesCodeRoot ? toolCmdMeta.command : null;
        const isReadOnlyBash = Boolean(bashCmdStr && isReadOnlyInspectionBashCommand(bashCmdStr, this.codeRoot));
        const matched =
          bashCmdStr && callId ? matchAutoCheckCommands(bashCmdStr, this.codeRoot, this.autoCheckCommands) : [];

        if (matched.length > 0 && this.activeMutatingCalls.size === 0) {
          if (isReadOnlyBash) {
            // Read-only matched check cannot mutate the tree; track it without bumping `mutationEpoch`
            // so any preceding in-flight snapshot capture stays valid.
            this.pendingCalls.set(callId, { commands: matched, startEpoch: this.mutationEpoch });
          } else {
            // Bump epoch before recording so any older in-flight capture from a previous tool is invalidated,
            // while allowing this isolated check command to track cleanly.
            this.mutationEpoch += 1;
            this.pendingCalls.set(callId, { commands: matched, startEpoch: this.mutationEpoch });
            this.activeMutatingCalls.add(callId);
          }
        } else if (isReadOnlyBash) {
          // Pure read-only inspection (unmatched or overlapping an active mutating call):
          // do not track and do not bump `mutationEpoch`.
          return;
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
        .then(async ([snap, baseBranchHead]) => {
          const hash = snap?.fingerprint;
          if (!hash) return;
          if (this.mutationEpoch !== epochAtEnd || this.activeMutatingCalls.size > 0) return;
          const syncTokenAfter =
            this.captureSyncToken === captureQuickTreeTokenSync
              ? await captureQuickTreeTokenAsync(this.codeRoot)
              : this.captureSyncToken(this.codeRoot);
          if (!syncTokenAfter || syncTokenAfter !== syncTokenBefore) return;
          // Re-verify mutation epoch after awaiting `syncTokenAfter` so an older check
          // cannot overwrite newer evidence recorded during the async gap.
          if (this.mutationEpoch !== epochAtEnd || this.activeMutatingCalls.size > 0) return;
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
