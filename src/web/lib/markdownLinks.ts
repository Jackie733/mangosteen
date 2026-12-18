import type { ChangedFile } from "../../core/types.ts";

export interface ParsedFileLink {
  rawHref: string;
  /** Normalized forward-slash path (may be absolute or repo-relative), without #fragment or :line suffix. */
  path: string;
  /** True when the original href was an absolute path or file:// URI. */
  isAbsolute: boolean;
  line?: number;
  endLine?: number;
}

export type ClassifiedMarkdownHref =
  | { kind: "external"; href: string }
  | { kind: "anchor"; href: string }
  | ({ kind: "file" } & ParsedFileLink)
  | { kind: "blocked" };

const EXTERNAL_SCHEME_RE = /^(?:https?:\/\/|mailto:)/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[/\\]/;
const BLOCKED_SCHEMES = new Set([
  "javascript",
  "vbscript",
  "data",
  "blob",
  "about",
  "tel",
  "sms",
  "ftp",
  "ftps",
  "ws",
  "wss",
  "urn",
  "geo",
  "chrome",
  "edge",
  "safari",
  "vscode",
  "cursor",
  "sidecar",
  "conversation",
]);

function safeDecodePath(input: string): string {
  return input
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

function normalizePathSlashes(input: string): { path: string; isAbsolute: boolean } {
  const unified = input.replace(/\\/g, "/");
  const isWindowsAbs = /^[a-zA-Z]:\//.test(unified);
  const isPosixAbs = !isWindowsAbs && unified.startsWith("/");
  const prefix = isWindowsAbs ? unified.slice(0, 3) : isPosixAbs ? "/" : "";
  const rest = unified.slice(prefix.length);

  const stack: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isWindowsAbs && !isPosixAbs) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }

  return {
    path: `${prefix}${stack.join("/")}`,
    isAbsolute: isWindowsAbs || isPosixAbs,
  };
}

function parseLineFragment(fragment: string): { line?: number; endLine?: number } {
  if (!fragment) return {};
  // Supports #L10, #L10-L20, #L10C3-L20C8, #L10-20, #10, #10-20
  const match = /^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(fragment.trim());
  if (!match) return {};
  const start = Number.parseInt(match[1]!, 10);
  const end = match[2] ? Number.parseInt(match[2], 10) : undefined;
  if (!Number.isFinite(start) || start <= 0) return {};
  if (end !== undefined && (!Number.isFinite(end) || end < start)) {
    return { line: start };
  }
  return end !== undefined && end !== start ? { line: start, endLine: end } : { line: start };
}

function stripTrailingLineSuffix(pathWithLine: string): { path: string; line?: number; endLine?: number } {
  // Match :42, :42:10, :42-50 at the end, avoiding Windows drive letter C:/
  const match = /:(\d+)(?::(\d+)|-(\d+))?$/.exec(pathWithLine);
  if (!match) return { path: pathWithLine };
  const pathPart = pathWithLine.slice(0, match.index);
  // Don't strip if this was just a single drive letter like "C:10" (not a real path)
  if (!pathPart) return { path: pathWithLine };
  const start = Number.parseInt(match[1]!, 10);
  const rangeEnd = match[3] ? Number.parseInt(match[3], 10) : undefined;
  if (!Number.isFinite(start) || start <= 0) return { path: pathPart };
  if (rangeEnd !== undefined && Number.isFinite(rangeEnd) && rangeEnd > start) {
    return { path: pathPart, line: start, endLine: rangeEnd };
  }
  return { path: pathPart, line: start };
}

function parseFileUri(rawHref: string): ParsedFileLink | null {
  let body = rawHref.slice("file:".length);
  let fragment = "";
  const hashIdx = body.indexOf("#");
  if (hashIdx >= 0) {
    fragment = body.slice(hashIdx + 1);
    body = body.slice(0, hashIdx);
  }
  const queryIdx = body.indexOf("?");
  if (queryIdx >= 0) {
    body = body.slice(0, queryIdx);
  }

  if (body.startsWith("//localhost/")) {
    body = body.slice("//localhost".length);
  } else if (body.startsWith("///")) {
    body = body.slice(2);
  } else if (body.startsWith("//")) {
    // file://host/path or malformed file://path
    const slashAfterHost = body.indexOf("/", 2);
    if (slashAfterHost < 0) return null;
    body = body.slice(slashAfterHost);
  }

  const decoded = safeDecodePath(body);
  // Strip leading slash before Windows drive letter: /C:/foo -> C:/foo
  const unwrapped = /^\/[a-zA-Z]:[/\\]/.test(decoded) ? decoded.slice(1) : decoded;
  const fromLineSuffix = stripTrailingLineSuffix(unwrapped);
  const fromFragment = parseLineFragment(fragment);
  const { path, isAbsolute } = normalizePathSlashes(fromLineSuffix.path);
  if (!path || path === "/") return null;

  const line = fromFragment.line ?? fromLineSuffix.line;
  const endLine = fromFragment.endLine ?? fromLineSuffix.endLine;
  return {
    rawHref,
    path,
    isAbsolute,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

export function classifyMarkdownHref(rawHref: string | undefined): ClassifiedMarkdownHref {
  if (!rawHref) return { kind: "blocked" };
  const trimmed = rawHref.trim();
  if (!trimmed) return { kind: "blocked" };

  if (EXTERNAL_SCHEME_RE.test(trimmed)) {
    return { kind: "external", href: trimmed };
  }
  if (trimmed.startsWith("#")) {
    return { kind: "anchor", href: trimmed };
  }
  if (/^file:/i.test(trimmed)) {
    const parsed = parseFileUri(trimmed);
    return parsed ? { kind: "file", ...parsed } : { kind: "blocked" };
  }
  if (trimmed.startsWith("//")) {
    return { kind: "blocked" };
  }

  // Distinguish URL schemes (javascript:, data:, sidecar://, etc.) from file paths with :line suffixes.
  if (!WINDOWS_DRIVE_RE.test(trimmed)) {
    const colonIdx = trimmed.indexOf(":");
    const slashIdx = trimmed.search(/[/\\]/);
    if (colonIdx > 0 && (slashIdx < 0 || colonIdx < slashIdx)) {
      const beforeColon = trimmed.slice(0, colonIdx);
      const afterColon = trimmed.slice(colonIdx + 1);
      if (BLOCKED_SCHEMES.has(beforeColon.toLowerCase())) {
        return { kind: "blocked" };
      }
      // Only treat `name:...` before any slash as a file path when the suffix is strictly a line reference.
      const isLineReference = /^\d+(?::\d+|-\d+)?(?:#.*)?$/.test(afterColon);
      if (!isLineReference) {
        return { kind: "blocked" };
      }
    }
  }

  let body = trimmed;
  let fragment = "";
  const hashIdx = body.indexOf("#");
  if (hashIdx >= 0) {
    fragment = body.slice(hashIdx + 1);
    body = body.slice(0, hashIdx);
  }
  const queryIdx = body.indexOf("?");
  if (queryIdx >= 0) {
    body = body.slice(0, queryIdx);
  }

  const decoded = safeDecodePath(body);
  const fromLineSuffix = stripTrailingLineSuffix(decoded);
  const fromFragment = parseLineFragment(fragment);
  const { path, isAbsolute } = normalizePathSlashes(fromLineSuffix.path);
  if (!path || path === "/" || path === ".") return { kind: "blocked" };

  const line = fromFragment.line ?? fromLineSuffix.line;
  const endLine = fromFragment.endLine ?? fromLineSuffix.endLine;
  return {
    kind: "file",
    rawHref: trimmed,
    path,
    isAbsolute,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

export type ResolvedFileLinkTarget =
  | { kind: "plan" }
  | { kind: "plan-missing" }
  | { kind: "diff"; path: string; line?: number; endLine?: number }
  | { kind: "diff-pending"; displayPath: string; line?: number; endLine?: number }
  | { kind: "diff-ambiguous"; displayPath: string; matches: string[] }
  | { kind: "diff-not-found"; displayPath: string };

function normalizeRoot(root: string): string {
  const { path } = normalizePathSlashes(root.trim());
  return path.endsWith("/") && path.length > 1 ? path.slice(0, -1) : path;
}

function stripMatchingRoot(filePath: string, roots: readonly string[]): string | null {
  const normalizedRoots = roots
    .filter((r): r is string => Boolean(r && r.trim()))
    .map(normalizeRoot)
    .sort((a, b) => b.length - a.length);

  const isWin = /^[a-zA-Z]:\//.test(filePath);
  const comparablePath = isWin ? filePath.toLowerCase() : filePath;

  for (const root of normalizedRoots) {
    const comparableRoot = isWin ? root.toLowerCase() : root;
    const prefix = `${comparableRoot}/`;
    if (comparablePath.startsWith(prefix)) {
      return filePath.slice(prefix.length);
    }
  }
  return null;
}

function isExplicitTaskPlanPath(path: string, relativePath: string | null, taskId: string | null): boolean {
  if (!taskId) return false;
  const suffix = `.mangosteen/tasks/${taskId}/plan.md`;
  const target = relativePath ?? path;
  const lowerTarget = target.toLowerCase();
  const lowerSuffix = suffix.toLowerCase();
  return lowerTarget === lowerSuffix || lowerTarget.endsWith(`/${lowerSuffix}`);
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function matchDiffFile(
  normalizedPath: string,
  relativePath: string | null,
  diffFiles: readonly ChangedFile[],
): { status: "matched"; path: string } | { status: "ambiguous"; matches: string[] } | { status: "none" } {
  if (diffFiles.length === 0) return { status: "none" };

  // 1. Exact match against stripped repo-relative path or direct relative path.
  if (relativePath) {
    const exactRel = diffFiles.find((f) => f.path === relativePath);
    if (exactRel) return { status: "matched", path: exactRel.path };
  }
  const exactRaw = diffFiles.find((f) => f.path === normalizedPath);
  if (exactRaw) return { status: "matched", path: exactRaw.path };

  // 2. Absolute path whose suffix matches a changed repo-relative path on a path boundary
  //    (handles symlinks, worktree vs main repo root mismatches, or uncached projectRoot).
  if (normalizedPath.startsWith("/") || /^[a-zA-Z]:\//.test(normalizedPath)) {
    const suffixMatches = diffFiles.filter(
      (f) => normalizedPath === f.path || normalizedPath.endsWith(`/${f.path}`),
    );
    if (suffixMatches.length === 1) {
      return { status: "matched", path: suffixMatches[0]!.path };
    }
    if (suffixMatches.length > 1) {
      // Pick the most specific (longest) repo-relative path if strictly longer than the rest.
      const sorted = [...suffixMatches].sort((a, b) => b.path.length - a.path.length);
      if (sorted[0]!.path.length > sorted[1]!.path.length) {
        return { status: "matched", path: sorted[0]!.path };
      }
      return { status: "ambiguous", matches: sorted.map((f) => f.path) };
    }
    return { status: "none" };
  }

  // 3. Relative/basename path matching a suffix of changed files (e.g. `RightPanel.tsx` or `mangosteen/RightPanel.tsx`).
  const candidate = relativePath ?? normalizedPath;
  const relMatches = diffFiles.filter((f) => f.path === candidate || f.path.endsWith(`/${candidate}`));
  if (relMatches.length === 1) {
    return { status: "matched", path: relMatches[0]!.path };
  }
  if (relMatches.length > 1) {
    return { status: "ambiguous", matches: relMatches.map((f) => f.path) };
  }
  return { status: "none" };
}

export function resolveFileLinkTarget(
  link: ParsedFileLink,
  context: {
    taskId: string | null;
    hasPlan: boolean;
    roots: readonly string[];
    diffFiles: readonly ChangedFile[] | null;
  },
): ResolvedFileLinkTarget {
  const { taskId, hasPlan, roots, diffFiles } = context;
  const relativePath = link.isAbsolute ? stripMatchingRoot(link.path, roots) : link.path;

  // 1. Explicit `.mangosteen/tasks/<taskId>/plan.md` always maps to the task Plan tab.
  if (isExplicitTaskPlanPath(link.path, relativePath, taskId)) {
    return hasPlan ? { kind: "plan" } : { kind: "plan-missing" };
  }

  // 2. Bare `plan.md` (e.g. `[plan.md](plan.md)` in review/plan messages):
  //    Prefer the task's Plan tab whenever the task has a plan.md; if not, fall through to diff lookup.
  const isBarePlan = !link.isAbsolute && link.path.toLowerCase() === "plan.md";
  if (isBarePlan && hasPlan) {
    return { kind: "plan" };
  }

  const displayPath = relativePath ?? (link.isAbsolute ? basenameOf(link.path) : link.path);

  if (diffFiles === null) {
    if (isBarePlan && !hasPlan) {
      // Wait for diff only if a repo-tracked plan.md could exist; caller decides whether to refetch.
      return {
        kind: "diff-pending",
        displayPath,
        ...(link.line !== undefined ? { line: link.line } : {}),
        ...(link.endLine !== undefined ? { endLine: link.endLine } : {}),
      };
    }
    return {
      kind: "diff-pending",
      displayPath,
      ...(link.line !== undefined ? { line: link.line } : {}),
      ...(link.endLine !== undefined ? { endLine: link.endLine } : {}),
    };
  }

  const matched = matchDiffFile(link.path, relativePath, diffFiles);
  if (matched.status === "matched") {
    return {
      kind: "diff",
      path: matched.path,
      ...(link.line !== undefined ? { line: link.line } : {}),
      ...(link.endLine !== undefined ? { endLine: link.endLine } : {}),
    };
  }
  if (matched.status === "ambiguous") {
    return { kind: "diff-ambiguous", displayPath, matches: matched.matches };
  }

  // If the link targeted `plan.md` (bare or `<root>/plan.md`) and no repo `plan.md` is in the diff,
  // fall back to the task's Plan tab (or report missing plan cleanly).
  const isPlanFileName = isBarePlan || (relativePath !== null && relativePath.toLowerCase() === "plan.md");
  if (isPlanFileName) {
    return hasPlan ? { kind: "plan" } : { kind: "plan-missing" };
  }
  return { kind: "diff-not-found", displayPath };
}

/**
 * Extracts a safe repo-relative candidate path from a parsed file link so non-diff links
 * (e.g. unmodified files, Turn 1 analysis, or post-cleanup worktree links) can open in
 * read-only RepoFilePreview without traversing outside the repository.
 */
export function extractRepoRelativeCandidate(
  link: ParsedFileLink,
  roots: readonly string[],
): string | null {
  if (!link.isAbsolute) {
    if (!link.path || link.path.startsWith("..")) return null;
    return link.path;
  }
  const stripped = stripMatchingRoot(link.path, roots);
  if (stripped && !stripped.startsWith("..")) {
    return stripped;
  }
  // Support historical worktree paths even after cleanup (`.../.mangosteen-hub/worktrees/<slug>/<taskId>/<rel>`)
  const wtMatch = /\/\.mangosteen-hub\/worktrees\/[^/]+\/task-[a-z0-9]+\/(.+)$/.exec(link.path);
  if (wtMatch?.[1] && !wtMatch[1].startsWith("..")) {
    return wtMatch[1];
  }
  return null;
}
