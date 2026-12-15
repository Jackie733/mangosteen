import { describe, expect, test } from "bun:test";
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

  test("detects cross-block markdown reference definitions, reference links, and footnotes", () => {
    expect(hasMarkdownReferenceContext("See [docs][ref]\n\n[ref]: https://example.com")).toBe(true);
    expect(hasMarkdownReferenceContext("Image ![alt][logo]")).toBe(true);
    expect(hasMarkdownReferenceContext("Footnote[^1]\n\n[^1]: note")).toBe(true);
    expect(hasMarkdownReferenceContext("Inline [docs](https://example.com) and `code[0][1]`")).toBe(false);
  });
});
