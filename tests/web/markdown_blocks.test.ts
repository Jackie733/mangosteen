import { describe, expect, test } from "bun:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { highlightCode, normalizeHighlightLang } from "../../src/web/lib/codeHighlight.ts";
import {
  hasMarkdownReferenceContext,
  isMermaidMindmapSyntax,
  parseMindMapTree,
  splitMarkdownBlocks,
} from "../../src/web/lib/markdownBlocks.ts";

describe("markdownBlocks & mindmap helpers", () => {
  test("splits top-level markdown blocks without breaking fenced code blocks", () => {
    const md = [
      "# Title",
      "",
      "Intro paragraph.",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "Final summary.",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toEqual([
      "# Title",
      "Intro paragraph.",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
      "Final summary.",
    ]);
  });

  test("parses heading + list markdown outline into rooted mind map tree", () => {
    const src = [
      "# Mangosteen 优化",
      "## 消息交互",
      "- 一键复制",
      "- Rewind 回退",
      "  - 对话与代码",
      "  - 仅对话",
      "## 正文增强",
      "- **代码高亮**",
      "- `思维导图`",
    ].join("\n");

    const root = parseMindMapTree(src);
    expect(root).not.toBeNull();
    expect(root!.label).toBe("Mangosteen 优化");
    expect(root!.children.map((c) => c.label)).toEqual(["消息交互", "正文增强"]);
    expect(root!.children[0]!.children[1]!.children.map((c) => c.label)).toEqual(["对话与代码", "仅对话"]);
    expect(root!.children[1]!.children.map((c) => c.label)).toEqual(["代码高亮", "思维导图"]);
  });

  test("detects Mermaid mindmap syntax vs Markdown outline syntax", () => {
    expect(isMermaidMindmapSyntax("mindmap\n  root((Arch))\n    Core")).toBe(true);
    expect(isMermaidMindmapSyntax("%% comment\nmindmap\n  root((A))")).toBe(true);
    expect(isMermaidMindmapSyntax("# Architecture\n## Core\n- Engine")).toBe(false);
  });

  test("highlights known code languages and maps aliases cleanly", () => {
    expect(normalizeHighlightLang("tsx")).toBe("typescript");
    expect(normalizeHighlightLang("sh")).toBe("bash");
    const res = highlightCode("export const answer: number = 42;", "ts");
    expect(res).not.toBeNull();
    expect(res!.language).toBe("typescript");
    expect(res!.html).toContain("hljs-keyword");
    expect(highlightCode("plain", "plaintext")).toBeNull();
    expect(highlightCode("unknown", "not-a-lang")).toBeNull();
  });

  test("preserves 4-space indented code blocks without stripping leading indentation", () => {
    const md = [
      "Example:",
      "",
      "    const a = 1;",
      "    const b = 2;",
      "",
      "    console.log(a + b);",
      "",
      "Afterwards.",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toEqual([
      "Example:",
      "    const a = 1;\n    const b = 2;\n\n    console.log(a + b);",
      "Afterwards.",
    ]);
  });

  test("keeps indented fenced code blocks nested inside list items intact", () => {
    const md = [
      "- Step 1: run snippet",
      "",
      "  ```ts",
      "  const x = 1;",
      "  ```",
      "",
      "- Step 2: verify output",
      "",
      "Closing paragraph.",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toEqual([
      "- Step 1: run snippet\n\n  ```ts\n  const x = 1;\n  ```\n\n- Step 2: verify output",
      "Closing paragraph.",
    ]);
  });

  test("keeps parenthesis-delimited ordered lists and indented lists structurally identical to full-document parsing", () => {
    const stripPositions = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(stripPositions);
      if (node && typeof node === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (k === "position") continue;
          out[k] = stripPositions(v);
        }
        return out;
      }
      return node;
    };
    const parseNodes = (src: string) =>
      fromMarkdown(src, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children;

    const samples = [
      "3) 第一项\n\n4) 第二项",
      "  - 缩进第一项\n\n  - 缩进第二项\n\n结束段。",
      "> 引用第一段\n>\n> 引用第二段\n\n正文段落。",
    ];
    for (const sample of samples) {
      const blocks = splitMarkdownBlocks(sample);
      const fullAst = stripPositions(parseNodes(sample));
      const chunkedAst = stripPositions(blocks.flatMap((b) => parseNodes(b)));
      expect(chunkedAst).toEqual(fullAst);
    }
    expect(splitMarkdownBlocks("3) 第一项\n\n4) 第二项")).toEqual(["3) 第一项\n\n4) 第二项"]);
  });

  test("detects cross-block markdown reference definitions, reference links, and footnotes", () => {
    expect(hasMarkdownReferenceContext("See [docs][ref]\n\n[ref]: https://example.com")).toBe(true);
    expect(hasMarkdownReferenceContext("Image ![alt][logo]")).toBe(true);
    expect(hasMarkdownReferenceContext("Footnote[^1]\n\n[^1]: note")).toBe(true);
    expect(hasMarkdownReferenceContext("Inline [docs](https://example.com) and `code[0][1]`")).toBe(false);
  });
});
