import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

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

export interface UnclosedFenceInfo {
  lang: string;
  lineCount: number;
  body: string;
}

export interface MarkdownBlockSlice {
  content: string;
  /** Set on the trailing slice when the markdown ends inside an unclosed fenced code block. */
  unclosedFence?: UnclosedFenceInfo;
}

interface GenericMdastNode {
  type: string;
  lang?: string | null;
  value?: string;
  children?: GenericMdastNode[];
  position?: {
    start?: { offset?: number; column?: number };
    end?: { offset?: number };
  };
}

function stripContainerPrefixFromLine(
  line: string,
  bqCount: number,
  indentWidth: number,
): string | null {
  let rest = line;
  for (let i = 0; i < bqCount; i += 1) {
    const m = /^[ ]{0,3}>[ ]?/.exec(rest);
    if (!m) return null;
    rest = rest.slice(m[0].length);
  }
  let consumedCols = 0;
  let idx = 0;
  while (idx < rest.length && consumedCols < indentWidth) {
    const ch = rest[idx]!;
    if (ch === " ") {
      consumedCols += 1;
      idx += 1;
    } else if (ch === "\t") {
      const step = 4 - (consumedCols % 4);
      if (consumedCols + step > indentWidth) break;
      consumedCols += step;
      idx += 1;
    } else {
      break;
    }
  }
  return rest.slice(idx);
}

function measureVisualWidth(raw: string): number {
  let cols = 0;
  for (const ch of raw) {
    if (ch === "\t") cols += 4 - (cols % 4);
    else cols += 1;
  }
  return cols;
}

function detectUnclosedFenceFromTree(
  normalized: string,
  tree: GenericMdastNode,
): UnclosedFenceInfo | null {
  if (!tree.children || tree.children.length === 0) return null;
  let node: GenericMdastNode = tree.children[tree.children.length - 1]!;
  while (node.children && node.children.length > 0) {
    node = node.children[node.children.length - 1]!;
  }
  if (node.type !== "code") return null;

  const startOffset = node.position?.start?.offset;
  const endOffset = node.position?.end?.offset;
  if (typeof startOffset !== "number" || typeof endOffset !== "number" || endOffset <= startOffset) {
    return null;
  }
  // If non-whitespace content follows this code node, it cannot be the trailing unclosed fence.
  if (normalized.slice(endOffset).trim().length > 0) return null;

  const openLineStart = normalized.lastIndexOf("\n", startOffset - 1) + 1;
  const openLineEndRaw = normalized.indexOf("\n", startOffset);
  const openLineEnd = openLineEndRaw === -1 ? normalized.length : openLineEndRaw;

  const openerAtStart = normalized.slice(startOffset, openLineEnd);
  const openMatch = /^([ ]{0,3})(`{3,}|~{3,})([^\n]*)$/.exec(openerAtStart);
  if (!openMatch) return null;
  const marker = openMatch[2]!;
  const info = (openMatch[3] ?? "").trim();
  if (marker[0] === "`" && info.includes("`")) return null;

  const fenceChar = marker[0] as "`" | "~";
  const fenceLen = marker.length;
  const lang = (typeof node.lang === "string" ? node.lang : info.split(/\s+/)[0] ?? "").trim().toLowerCase();

  // Analyze the CommonMark container prefix before startOffset (blockquotes + list indentation).
  let containerPrefix = normalized.slice(openLineStart, startOffset);
  let bqCount = 0;
  while (true) {
    const m = /^[ ]{0,3}>[ ]?/.exec(containerPrefix);
    if (!m) break;
    bqCount += 1;
    containerPrefix = containerPrefix.slice(m[0].length);
  }
  const indentWidth = measureVisualWidth(containerPrefix);

  const nodeLines = normalized.slice(openLineStart, endOffset).split("\n");
  const body = typeof node.value === "string" ? node.value : "";
  const lineCount = body ? body.split("\n").length : Math.max(0, nodeLines.length - 1);

  if (nodeLines.length <= 1) {
    return { lang, lineCount, body };
  }

  const lastLine = nodeLines[nodeLines.length - 1]!;
  const strippedLast = stripContainerPrefixFromLine(lastLine, bqCount, indentWidth);
  if (strippedLast !== null) {
    const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
    if (closeRe.test(strippedLast)) {
      return null;
    }
  }

  return { lang, lineCount, body };
}

/**
 * Detects whether a markdown document ends inside an unclosed fenced code block,
 * respecting CommonMark container nesting (blockquotes, lists) and 0–3 space closing indentation.
 */
export function detectTrailingUnclosedFence(markdown: string): UnclosedFenceInfo | null {
  if (!markdown) return null;
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const tree = fromMarkdown(normalized, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as unknown as GenericMdastNode;
  return detectUnclosedFenceFromTree(normalized, tree);
}

/**
 * Splits a Markdown document into top-level blocks along with streaming metadata
 * (such as whether the trailing slice is an unclosed fenced code block).
 */
export function splitMarkdownBlocksWithMeta(markdown: string): MarkdownBlockSlice[] {
  if (!markdown) return [];
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const tree = fromMarkdown(normalized, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as unknown as GenericMdastNode;

  const blocks = sliceTopLevelBlocks(normalized, tree);
  if (blocks.length === 0) return [];
  const unclosed = detectUnclosedFenceFromTree(normalized, tree);
  const lastIdx = blocks.length - 1;
  return blocks.map((content, idx) =>
    idx === lastIdx && unclosed ? { content, unclosedFence: unclosed } : { content },
  );
}

function sliceTopLevelBlocks(normalized: string, tree: GenericMdastNode): string[] {
  const blocks: string[] = [];
  let prevEnd = 0;

  for (const child of tree.children ?? []) {
    const startOffset = child.position?.start?.offset;
    const endOffset = child.position?.end?.offset;
    if (typeof startOffset !== "number" || typeof endOffset !== "number" || endOffset <= startOffset) {
      continue;
    }
    let sliceStart = startOffset;
    const col = child.position?.start?.column;
    if (typeof col === "number" && col > 1) {
      const candidateLineStart = startOffset - (col - 1);
      if (candidateLineStart >= prevEnd && /^[ \t]+$/.test(normalized.slice(candidateLineStart, startOffset))) {
        sliceStart = candidateLineStart;
      }
    }
    const block = normalized.slice(sliceStart, endOffset);
    if (block.trim().length > 0) {
      blocks.push(block);
    }
    prevEnd = endOffset;
  }

  return blocks;
}

/**
 * Splits a Markdown document into top-level renderable blocks using CommonMark + GFM AST node
 * boundaries (`mdast-util-from-markdown`). Because each slice aligns with an exact top-level AST
 * node (preserving leading line indentation for indented lists/blocks), per-block rendering stays
 * structurally identical to full-document parsing both during streaming and after completion.
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  if (!markdown) return [];
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const tree = fromMarkdown(normalized, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as unknown as GenericMdastNode;
  return sliceTopLevelBlocks(normalized, tree);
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
