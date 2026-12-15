/**
 * Detects whether a Markdown document uses cross-block link/image reference definitions or footnotes
 * that require full-document context during parsing.
 */
export function hasMarkdownReferenceContext(markdown: string): boolean {
  if (!markdown || !markdown.includes("[")) return false;
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (fenceChar) {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (openMatch) {
      fenceChar = openMatch[1]![0] as "`" | "~";
      fenceLen = openMatch[1]!.length;
      continue;
    }
    // Skip 4-space / tab indented code blocks
    if (/^(?: {4}|\t)/.test(line)) continue;
    // Link reference definition (`[id]: https://...`) or footnote definition (`[^1]: ...`)
    if (/^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S/.test(line)) return true;
    // Strip inline code spans so expressions like `arr[0][1]` don't trigger full-doc fallback.
    const withoutCode = line.replace(/`+[^`]*`+/g, "");
    // Reference-style link/image (`[text][id]` / `![alt][id]`) or footnote reference (`[^1]`)
    if (/\]\[[^\]]*\]|\[\^[^\]]+\]/.test(withoutCode)) return true;
  }
  return false;
}

/**
 * Splits a Markdown document into top-level renderable blocks while preserving
 * fenced code blocks (` ``` ` / `~~~`), indented code blocks, and horizontal indentation intact.
 * Used for streaming block-level memoization so completed blocks never re-parse.
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  const flush = () => {
    let start = 0;
    let end = current.length;
    while (start < end && current[start]!.trim() === "") start += 1;
    while (end > start && current[end - 1]!.trim() === "") end -= 1;
    if (end > start) {
      blocks.push(current.slice(start, end).join("\n"));
    }
    current = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (fenceChar) {
      current.push(line);
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (openMatch) {
      if (current.length > 0 && current[current.length - 1]!.trim() === "") {
        flush();
      }
      fenceChar = openMatch[1]![0] as "`" | "~";
      fenceLen = openMatch[1]!.length;
      current.push(line);
      continue;
    }

    if (trimmed === "") {
      if (current.length > 0) {
        const nextNonEmpty = lines.slice(i + 1).find((l) => l.trim().length > 0);
        const curStartsList = current.some((l) => /^\s*(?:[-*+]|\d+\.)\s+/.test(l));
        const curIsIndentedCode = current.every((l) => l.trim() === "" || /^(?: {4}|\t)/.test(l));
        const nextIsIndentedCode = nextNonEmpty !== undefined && /^(?: {4}|\t)/.test(nextNonEmpty);
        const nextIsListOrIndented =
          nextNonEmpty !== undefined &&
          (/^\s*(?:[-*+]|\d+\.)\s+/.test(nextNonEmpty) || /^\s{2,}/.test(nextNonEmpty));
        const curHasLinkDef = current.some((l) => /^\s*\[[^\]]+\]:\s+\S+/.test(l));
        if (
          (curStartsList && nextIsListOrIndented) ||
          (curIsIndentedCode && nextIsIndentedCode) ||
          curHasLinkDef
        ) {
          current.push(line);
        } else {
          flush();
        }
      }
      continue;
    }

    current.push(line);
  }
  flush();
  return blocks;
}

export interface MindMapNode {
  id: string;
  label: string;
  depth: number;
  children: MindMapNode[];
}

/**
 * Checks whether a `mindmap` / `markmap` fenced block actually uses Mermaid's
 * native `mindmap` grammar (`mindmap\n  root((...))`) rather than Markdown headings/lists.
 */
export function isMermaidMindmapSyntax(code: string): boolean {
  const firstLine = code
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("%%"));
  if (!firstLine) return false;
  return /^mindmap(?:\s|$)/i.test(firstLine);
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

/**
 * Parses a Markdown heading outline (`# Root\n## Branch\n- Leaf`) or indented bullet/text tree
 * into a rooted `MindMapNode` hierarchy for interactive SVG mind map rendering.
 */
export function parseMindMapTree(source: string): MindMapNode | null {
  const rawLines = source.replace(/\r\n?/g, "\n").split("\n");
  interface Entry {
    level: number;
    label: string;
  }
  const entries: Entry[] = [];
  let currentHeadingLevel = 0;

  for (const raw of rawLines) {
    const expanded = raw.replace(/\t/g, "  ");
    const trimmed = expanded.trim();
    if (!trimmed) continue;

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      currentHeadingLevel = level;
      const label = stripInlineMarkdown(headingMatch[2]!);
      if (label) entries.push({ level, label });
      continue;
    }

    const indent = expanded.length - expanded.trimStart().length;
    const listMatch = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(trimmed);
    const label = stripInlineMarkdown(listMatch ? listMatch[1]! : trimmed);
    if (!label) continue;

    // Indent steps of 2 spaces below current heading (or top level if no headings exist)
    const indentDepth = Math.floor(indent / 2);
    const level = currentHeadingLevel > 0 ? currentHeadingLevel + 1 + indentDepth : 1 + indentDepth;
    entries.push({ level, label });
  }

  if (entries.length === 0) return null;

  const minLevel = Math.min(...entries.map((e) => e.level));
  const topLevelCount = entries.filter((e) => e.level === minLevel).length;

  let nextId = 1;
  const makeNode = (label: string, depth: number): MindMapNode => ({
    id: `mm-${nextId++}`,
    label,
    depth,
    children: [],
  });

  const root: MindMapNode =
    topLevelCount === 1
      ? makeNode(entries[0]!.label, 0)
      : makeNode("思维导图", 0);

  const stack: Array<{ level: number; node: MindMapNode }> = [
    { level: topLevelCount === 1 ? entries[0]!.level : minLevel - 1, node: root },
  ];

  const startIndex = topLevelCount === 1 ? 1 : 0;
  for (let i = startIndex; i < entries.length; i++) {
    const entry = entries[i]!;
    while (stack.length > 1 && stack[stack.length - 1]!.level >= entry.level) {
      stack.pop();
    }
    const parent = stack[stack.length - 1]!.node;
    const child = makeNode(entry.label, parent.depth + 1);
    parent.children.push(child);
    stack.push({ level: entry.level, node: child });
  }

  return root;
}
