import { describe, expect, test } from "bun:test";
import { formatChartAsTsv, isChartLanguage, parseChartSpec } from "../../src/web/lib/chartSpec.ts";
import { isDecisionLanguage, parseDecisionSpec } from "../../src/web/lib/decisionSpec.ts";
import {
  buildSandboxedHtmlDoc,
  buildSandboxedShellDoc,
  canManuallyPreviewHtml,
  extractHtmlDocumentTitle,
  findMessageScratchHtmlFiles,
  hasInlinePreviewableHtmlBlock,
  isHtmlFilePath,
  isHtmlLanguage,
  isPreviewableHtmlDocument,
  parseSandboxBridgeMessage,
  SANDBOX_HTML_CSP,
  SANDBOX_MAX_HEIGHT,
  SANDBOX_MIN_HEIGHT,
  SANDBOX_OUTER_SHELL_CSP,
  stripUnsafeDocumentDirectives,
} from "../../src/web/lib/htmlSandbox.ts";
import {
  detectTrailingUnclosedFence,
  splitMarkdownBlocksWithMeta,
} from "../../src/web/lib/markdownBlocks.ts";
import {
  clearMarkdownBlockStateCache,
  getMarkdownBlockState,
  setMarkdownBlockState,
} from "../../src/web/lib/markdownBlockState.ts";

describe("htmlSandbox security & detection helpers", () => {
  test("distinguishes full previewable HTML documents from short HTML snippets", () => {
    expect(isHtmlLanguage("html")).toBe(true);
    expect(isHtmlLanguage("HTM")).toBe(true);
    expect(isHtmlLanguage("ts")).toBe(false);
    expect(isHtmlFilePath("demo/prototype.html")).toBe(true);
    expect(isHtmlFilePath("index.HTM")).toBe(true);
    expect(isHtmlFilePath("notes.md")).toBe(false);

    expect(isPreviewableHtmlDocument("<button>Click</button>")).toBe(false);
    expect(isPreviewableHtmlDocument('<div class="card"><span>Hello world</span></div>')).toBe(false);
    expect(canManuallyPreviewHtml('<div class="card"><span>Hello world</span></div>')).toBe(true);

    const fullDoc = `<!DOCTYPE html>
<html>
<head><title>Pricing Prototype</title><style>body{font-family:sans-serif;}</style></head>
<body><button id="b">Toggle</button></body>
</html>`;
    expect(isPreviewableHtmlDocument(fullDoc)).toBe(true);
    expect(extractHtmlDocumentTitle(fullDoc)).toBe("Pricing Prototype");

    const widgetSnippet = `<style>.box{padding:16px;border:1px solid #ddd;border-radius:8px;display:flex;gap:8px;}</style>
<div class="box"><button onclick="this.textContent='Clicked!'">Run interactive demo</button><span>Status: ready</span></div>`;
    expect(isPreviewableHtmlDocument(widgetSnippet)).toBe(true);
  });

  test("installs CSP BEFORE any untrusted HTML (even fake <head> comments or pre-head tags) and wraps in frame-src none outer shell", () => {
    const hostile = `<!-- <head> --><img src="https://evil.example/early.png"><script>fetch("https://evil.example")</script>
<html>
<head>
  <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
  <meta http-equiv="refresh" content="0;url=https://evil.example">
  <base href="https://evil.example/">
  <title>Test</title>
</head>
<body><h1>Hi</h1></body>
</html>`;

    const stripped = stripUnsafeDocumentDirectives(hostile);
    expect(stripped).not.toContain("unsafe-eval");
    expect(stripped).not.toMatch(/<base\b/i);

    const wrapped = buildSandboxedHtmlDoc(hostile, { token: "tok-123", theme: "dark" });
    const cspPos = wrapped.indexOf(SANDBOX_HTML_CSP);
    const commentPos = wrapped.indexOf("<!-- <head> -->");
    const earlyImgPos = wrapped.indexOf("early.png");
    expect(cspPos).toBeGreaterThan(0);
    expect(cspPos).toBeLessThan(earlyImgPos);
    if (commentPos >= 0) {
      expect(cspPos).toBeLessThan(commentPos);
    }
    expect(wrapped).toContain('var TOKEN="tok-123"');
    expect(wrapped).toContain('var curTheme="dark"');
    expect(wrapped).toContain("<h1>Hi</h1>");

    // Outer trusted shell enforces frame-src 'none' and safely escapes </script> breakout attempts
    const breakoutHtml = "<!doctype html><html><body><script>var s='</script><img src=x>';</script></body></html>";
    const shell = buildSandboxedShellDoc(breakoutHtml, { token: "tok-shell", theme: "light" });
    expect(shell).toContain(SANDBOX_OUTER_SHELL_CSP);
    expect(shell).toContain("frame-src 'none'");
    expect(shell).toContain('sandbox="allow-scripts"');
    // Only the outer shell's single closing </script> tag should exist verbatim
    expect(shell.match(/<\/script>/gi)?.length).toBe(1);
  });

  test("authenticates, validates, and clamps sandbox bridge postMessage payloads", () => {
    expect(parseSandboxBridgeMessage({ type: "mgs:resize", token: "wrong", height: 400 }, "ok")).toBeNull();
    expect(parseSandboxBridgeMessage(null, "ok")).toBeNull();

    expect(parseSandboxBridgeMessage({ type: "mgs:resize", token: "ok", height: 20 }, "ok")).toEqual({
      type: "mgs:resize",
      height: SANDBOX_MIN_HEIGHT,
    });
    expect(parseSandboxBridgeMessage({ type: "mgs:resize", token: "ok", height: 99999 }, "ok")).toEqual({
      type: "mgs:resize",
      height: SANDBOX_MAX_HEIGHT,
    });
    expect(parseSandboxBridgeMessage({ type: "mgs:resize", token: "ok", height: Number.NaN }, "ok")).toBeNull();

    expect(
      parseSandboxBridgeMessage(
        { type: "mgs:error", token: "ok", message: "ReferenceError:\x00 foo is not defined", line: 12 },
        "ok",
      ),
    ).toEqual({
      type: "mgs:error",
      message: "ReferenceError: foo is not defined",
      line: 12,
    });

    const draft = parseSandboxBridgeMessage(
      { type: "mgs:suggest_draft", token: "ok", label: "选择方案", text: "  更新配色为暗紫\x07 " },
      "ok",
    );
    expect(draft).toEqual({
      type: "mgs:suggest_draft",
      label: "选择方案",
      text: "更新配色为暗紫",
    });
  });

  test("matches exact scratch HTML paths and only uses basename fallback when unambiguous", () => {
    const files = [
      { path: "draft/index.html", name: "index.html", mtimeMs: 4_000 },
      { path: "final/index.html", name: "index.html", mtimeMs: 5_000 },
      { path: "sub/pricing.html", name: "pricing.html", mtimeMs: 10_500 },
      { path: "notes.md", name: "notes.md", mtimeMs: 10_600 },
    ];

    // Linking final/index.html must NOT also match draft/index.html
    const exactMatch = findMessageScratchHtmlFiles({
      markdown: "请查看最终版本 [final/index.html](final/index.html)。",
      scratchFiles: files,
      isLatestAssistant: false,
    });
    expect(exactMatch.map((f) => f.path)).toEqual(["final/index.html"]);

    // Ambiguous bare basename `index.html` must NOT guess
    const ambiguous = findMessageScratchHtmlFiles({
      markdown: "请查看 `index.html`。",
      scratchFiles: files,
      isLatestAssistant: false,
    });
    expect(ambiguous).toEqual([]);

    // Unambiguous bare basename `pricing.html` resolves cleanly
    const unambiguous = findMessageScratchHtmlFiles({
      markdown: "定价原型见 `pricing.html`。",
      scratchFiles: files,
      isLatestAssistant: false,
    });
    expect(unambiguous.map((f) => f.path)).toEqual(["sub/pricing.html"]);

    // Latest assistant run time window picks up newly written file
    const byRunWindow = findMessageScratchHtmlFiles({
      markdown: "我已经做好原型了，请查看。",
      scratchFiles: files,
      isLatestAssistant: true,
      runStartedAt: 10_000,
      runEndedAt: 11_000,
    });
    expect(byRunWindow.map((f) => f.path)).toEqual(["sub/pricing.html"]);

    expect(
      hasInlinePreviewableHtmlBlock(
        "预览如下：\n\n```html\n<!DOCTYPE html><html><body><div>Full prototype content here</div></body></html>\n```",
      ),
    ).toBe(true);
    expect(hasInlinePreviewableHtmlBlock("示例：\n\n```html\n<div>short</div>\n```")).toBe(false);
  });
});

describe("chartSpec declarative chart parser", () => {
  test("parses standard Chart.js & compact shorthand, preserves numeric precision, and escapes TSV formulas", () => {
    expect(isChartLanguage("chart")).toBe(true);
    expect(isChartLanguage("ChartJS")).toBe(true);
    expect(isChartLanguage("json")).toBe(false);

    const compact = parseChartSpec(
      JSON.stringify({
        type: "bar",
        title: "构建耗时对比",
        unit: "ms",
        labels: ["=SUM(A1:A2)", "热更新\t(新)\n行", "-偏移项"],
        datasets: [
          { label: "+优化前", data: [0.00123, -42.5678, null], color: "#1d4ed8" },
          { label: "@优化后", data: [420, 95, 0] },
        ],
      }),
    );
    expect(compact).not.toBeNull();
    expect(compact!.title).toBe("构建耗时对比");
    expect(compact!.datasets).toHaveLength(2);
    expect(compact!.datasets[0]!.color).toBe("#1d4ed8");
    expect(compact!.showLegend).toBe(true);

    const tsv = formatChartAsTsv(compact!);
    expect(tsv).toBe(
      [
        "类目\t'+优化前\t'@优化后",
        "'=SUM(A1:A2)\t0.00123\t420",
        "热更新 (新) 行\t-42.5678\t95",
        "'-偏移项\t\t0",
      ].join("\n"),
    );

    const scatter = parseChartSpec(
      JSON.stringify({
        type: "scatter",
        datasets: [{ label: "=Series\t1", data: [{ x: 0.0005, y: -3.14159 }] }],
      }),
    );
    expect(scatter).not.toBeNull();
    expect(formatChartAsTsv(scatter!)).toBe("系列\tX\tY\n'=Series 1\t0.0005\t-3.14159");
  });

  test("handles object scatter coordinates without throwing and strips prototype pollution keys", () => {
    expect(parseChartSpec("not json")).toBeNull();
    expect(parseChartSpec(JSON.stringify({ type: "script", labels: ["a"], datasets: [{ data: [1] }] }))).toBeNull();
    expect(parseChartSpec(JSON.stringify({ type: "bar", labels: ["a"], datasets: [] }))).toBeNull();

    // Object-valued scatter coordinate must return null cleanly, never throw TypeError on Object.create(null)
    expect(
      parseChartSpec(
        JSON.stringify({
          type: "scatter",
          datasets: [{ label: "Bad", data: [{ x: { nested: true }, y: 1 }] }],
        }),
      ),
    ).toBeNull();
    expect(
      parseChartSpec(
        JSON.stringify({
          type: "scatter",
          datasets: [{ label: "BadArr", data: [{ x: [1], y: 2 }] }],
        }),
      ),
    ).toBeNull();

    const polluted =
      '{"type":"bar","__proto__":{"polluted":true},"labels":["A"],"datasets":[{"label":"S","data":[10],"color":"javascript:alert(1)"}]}';
    const spec = parseChartSpec(polluted);
    expect(spec).not.toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(spec!.datasets[0]!.color).toBeUndefined();
  });
});

describe("decisionSpec option comparison parser", () => {
  test("parses valid cards, deduplicates colliding IDs, and rejects malformed payloads", () => {
    expect(isDecisionLanguage("options")).toBe(true);
    expect(isDecisionLanguage("compare")).toBe(true);
    expect(isDecisionLanguage("decision")).toBe(true);

    const spec = parseDecisionSpec(
      JSON.stringify({
        title: "缓存方案选型",
        items: [
          {
            id: "opt-2",
            title: "内存 LRU",
            recommended: true,
            summary: "零依赖、响应快",
            pros: ["无磁盘 IO"],
            cons: ["重启清空"],
            metrics: { 复杂度: "低", 延迟: "<1ms" },
            actionPrompt: "采纳内存 LRU 方案",
          },
          {
            // No explicit id -> default would collide with "opt-2" above
            title: "SQLite 持久化",
            summary: "跨重启保留",
          },
          {
            id: "opt-2",
            title: "Redis",
            summary: "外部缓存",
          },
        ],
      }),
    );
    expect(spec).not.toBeNull();
    expect(spec!.items).toHaveLength(3);
    expect(new Set(spec!.items.map((i) => i.id)).size).toBe(3);
    expect(spec!.items.map((i) => i.id)).toEqual(["opt-2", "opt-2-2", "opt-2-3"]);

    expect(parseDecisionSpec(JSON.stringify({ items: [{ title: "Only one" }] }))).toBeNull();
    expect(parseDecisionSpec("{broken")).toBeNull();
  });
});

describe("container-aware unclosed fence detection and block state LRU", () => {
  test("detects unclosed fences top-level, inside blockquotes/lists, and ignores 4-space indented fake closers", () => {
    const partial = [
      "前面先给一个已完成的图表：",
      "",
      "```chart",
      '{"type":"bar","labels":["A"],"datasets":[{"label":"X","data":[1]}]}',
      "```",
      "",
      "下面正在生成交互原型：",
      "",
      "```html",
      "<!doctype html>",
      "<html><body><div>streaming...",
    ].join("\n");

    const info = detectTrailingUnclosedFence(partial);
    expect(info?.lang).toBe("html");
    expect(info?.lineCount).toBe(2);
    const slices = splitMarkdownBlocksWithMeta(partial);
    expect(slices).toHaveLength(4);
    expect(slices[1]!.unclosedFence).toBeUndefined();
    expect(slices[3]!.unclosedFence?.lang).toBe("html");

    // 4-space indented ``` inside a fence is code content, NOT a closing fence
    const indentedFakeCloser = "```html\n<div>hi</div>\n    ```";
    expect(detectTrailingUnclosedFence(indentedFakeCloser)?.lang).toBe("html");

    // Properly closed top-level fence
    const closed = `${partial}\n</div></body></html>\n\`\`\``;
    expect(detectTrailingUnclosedFence(closed)).toBeNull();

    // Blockquoted unclosed vs closed fence
    const bqUnclosed = "> 演示：\n>\n> ```html\n> <div>hello";
    expect(detectTrailingUnclosedFence(bqUnclosed)?.lang).toBe("html");
    const bqClosed = "> 演示：\n>\n> ```html\n> <div>hello\n> ```";
    expect(detectTrailingUnclosedFence(bqClosed)).toBeNull();

    // List-nested unclosed vs closed fence (plus 4-extra-space fake closer)
    const listUnclosed = "- Step 1\n\n  ```html\n  <div>hello";
    expect(detectTrailingUnclosedFence(listUnclosed)?.lang).toBe("html");
    const listFakeCloser = "- Step 1\n\n  ```html\n  <div>hello\n      ```";
    expect(detectTrailingUnclosedFence(listFakeCloser)?.lang).toBe("html");
    const listClosed = "- Step 1\n\n  ```html\n  <div>hello\n  ```";
    expect(detectTrailingUnclosedFence(listClosed)).toBeNull();

    // 4-space indented code block is NOT a fenced block
    expect(detectTrailingUnclosedFence("    const x = 1;\n    const y = 2;")).toBeNull();
  });

  test("preserves and evicts block UI state in memory LRU", () => {
    clearMarkdownBlockStateCache();
    setMarkdownBlockState("run-1:html:abc", "source");
    expect(getMarkdownBlockState<string>("run-1:html:abc")).toBe("source");
    for (let i = 0; i < 260; i += 1) {
      setMarkdownBlockState(`k-${i}`, i);
    }
    expect(getMarkdownBlockState("run-1:html:abc")).toBeUndefined();
    expect(getMarkdownBlockState<number>("k-259")).toBe(259);
    clearMarkdownBlockStateCache();
  });
});
