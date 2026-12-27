export const DIFF_LINE_WINDOW = 600;

export interface FilePatch {
  metadata: string;
  body: string;
  kind: "text" | "metadata" | "binary" | "omitted";
  additions: number;
  deletions: number;
}

export function countPatchLineStats(body: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  if (!body) return { additions, deletions };
  for (const line of body.split("\n")) {
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

const pathDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
const pathEscapes: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

function unquotePath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (escape, char: string | undefined) => {
    if (char !== undefined) return pathEscapes[char] ?? char;
    const bytes = new Uint8Array(escape.length / 4);
    for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(escape.slice(i * 4 + 1, i * 4 + 4), 8);
    return pathDecoder.decode(bytes);
  });
}

function sidePath(value: string | undefined, prefix: string, paths: ReadonlySet<string>): string | undefined {
  if (!value) return;
  const quoted = /^"(?:[^"\\]|\\.)*"/.exec(value);
  const path = quoted ? unquotePath(quoted[0]) : value;
  if (!path.startsWith(prefix)) return;
  const relative = path.slice(prefix.length);
  if (paths.has(relative)) return relative;
  // Git appends a tab to unquoted ---/+++ paths containing spaces.
  const tab = relative.indexOf("\t");
  if (tab >= 0 && paths.has(relative.slice(0, tab))) return relative.slice(0, tab);
}

function headerPath(header: string, paths: ReadonlySet<string>): string | undefined {
  const quoted = / ("(?:[^"\\]|\\.)*")$/.exec(header);
  const quotedPath = sidePath(quoted?.[1], "b/", paths);
  if (quotedPath !== undefined) return quotedPath;
  let fallback: string | undefined;
  for (let separator = header.indexOf(" b/", 2); separator !== -1; separator = header.indexOf(" b/", separator + 3)) {
    const path = header.slice(separator + 3);
    if (!paths.has(path)) continue;
    if (header.startsWith("a/") && header.slice(2, separator) === path) return path;
    fallback ??= path;
  }
  return fallback;
}

export function indexFilePatches(observation: {
  diff?: string;
  files: Array<{ path: string }>;
  binaryFiles?: string[];
  omittedFiles?: string[];
} | undefined): Map<string, FilePatch> {
  const patches = new Map<string, FilePatch>();
  if (!observation?.diff) return patches;
  const { diff, files, binaryFiles, omittedFiles } = observation;
  const paths = new Set(files.map((file) => file.path));
  const omitted = new Set(omittedFiles);
  const binary = new Set(binaryFiles);
  const sections = /^diff --git (.*)$/gm;
  let current = sections.exec(diff);
  while (current) {
    const start = sections.lastIndex + 1;
    const next = sections.exec(diff);
    const section = diff.slice(start, next?.index);
    const hunkStart = section.search(/^@@ /m);
    const metadata = hunkStart < 0 ? section : section.slice(0, hunkStart);
    const body = hunkStart < 0 ? "" : section.slice(hunkStart);
    const moved = /^(?:rename|copy) to (.+)$/m.exec(metadata)?.[1];
    const path = (moved && unquotePath(moved)) ||
      sidePath(/^\+\+\+ (.+)$/m.exec(metadata)?.[1], "b/", paths) ||
      sidePath(/^--- (.+)$/m.exec(metadata)?.[1], "a/", paths) ||
      headerPath(current[1]!, paths);
    if (path && paths.has(path)) {
      let kind: FilePatch["kind"];
      if (binary.has(path) || /^(?:Binary files .* differ|GIT binary patch)$/m.test(metadata)) kind = "binary";
      else if (omitted.has(path) || /^new file mode 100644\n--- \/dev\/null\n\+\+\+ b\/[^\n]+\n@@ -0,0 \+1 @@\n\+\[untracked file \d+ bytes omitted\]\n*$/.test(section)) kind = "omitted";
      else kind = body ? "text" : "metadata";
      const stats = kind === "text" ? countPatchLineStats(body) : { additions: 0, deletions: 0 };
      patches.set(path, { metadata, body, kind, ...stats });
    }
    current = next;
  }
  return patches;
}

export interface PatchRow {
  kind: "hunk" | "note" | "context" | "add" | "delete";
  text: string;
  old?: number;
  next?: number;
}

export function findPatchTargetRows(
  rows: readonly PatchRow[],
  line: number | undefined,
  endLine?: number,
): { anchorIndex: number; targetedIndices: Set<number> } {
  const targetedIndices = new Set<number>();
  if (line === undefined || !Number.isFinite(line) || line <= 0) {
    return { anchorIndex: -1, targetedIndices };
  }
  const end = endLine !== undefined && Number.isFinite(endLine) && endLine >= line ? endLine : line;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.next !== undefined && row.next >= line && row.next <= end) {
      targetedIndices.add(i);
    }
  }
  if (targetedIndices.size === 0) {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.old !== undefined && row.old >= line && row.old <= end) {
        targetedIndices.add(i);
      }
    }
  }

  let anchorIndex = -1;
  for (const idx of targetedIndices) {
    if (anchorIndex < 0 || idx < anchorIndex) anchorIndex = idx;
  }
  return { anchorIndex, targetedIndices };
}

export function readPatchRows(body: string): PatchRow[] {
  const rows: PatchRow[] = [];
  let old = 0;
  let next = 0;
  for (const line of body.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      old = Number(hunk[1]);
      next = Number(hunk[2]);
      rows.push({ kind: "hunk", text: line });
    } else if (line[0] === "+") {
      rows.push({ kind: "add", text: line.slice(1), next: next++ });
    } else if (line[0] === "-") {
      rows.push({ kind: "delete", text: line.slice(1), old: old++ });
    } else if (line[0] === " ") {
      rows.push({ kind: "context", text: line.slice(1), old: old++, next: next++ });
    } else if (line) {
      rows.push({ kind: "note", text: line });
    }
  }
  return rows;
}
