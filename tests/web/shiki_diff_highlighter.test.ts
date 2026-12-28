import { describe, expect, test } from "bun:test";
import {
  buildSplitDiffRows,
  clearShikiDiffCache,
  getShikiDiffCacheSize,
  getShikiThemeName,
  highlightCodeLines,
  highlightPatchRowSlice,
  resolveDiffLanguage,
} from "../../src/web/lib/shikiDiffHighlighter.ts";
import { readPatchRows } from "../../src/web/lib/taskDiff.ts";

describe("shikiDiffHighlighter (zero-WASM JS engine)", () => {
  test("resolves curated languages from file paths and aliases", () => {
    expect(resolveDiffLanguage("src/web/app.tsx")).toBe("tsx");
    expect(resolveDiffLanguage("src/core/engine.ts")).toBe("typescript");
    expect(resolveDiffLanguage("package.json")).toBe("json");
    expect(resolveDiffLanguage("src/web/styles/diff.css")).toBe("css");
    expect(resolveDiffLanguage("scripts/build.py")).toBe("python");
    expect(resolveDiffLanguage("src-tauri/src/main.rs")).toBe("rust");
    expect(resolveDiffLanguage("scripts/deploy.sh")).toBe("bash");
    expect(resolveDiffLanguage("Makefile")).toBe("bash");
    expect(resolveDiffLanguage("Cargo.toml")).toBe("toml");
    expect(resolveDiffLanguage("docker-compose.yml")).toBe("yaml");
    expect(resolveDiffLanguage("migrations/001.sql")).toBe("sql");
    expect(resolveDiffLanguage("README.md")).toBe("markdown");
    expect(resolveDiffLanguage("changes.patch")).toBe("diff");
    expect(resolveDiffLanguage("unknown.binaryext")).toBeNull();
  });

  test("highlights TS, JSON, CSS, Python, Rust and Bash without WASM", async () => {
    clearShikiDiffCache();

    const samples: Array<{ file: string; lines: string[]; expectedText: string }> = [
      { file: "hello.ts", lines: ["export const greeting: string = 'plum';"], expectedText: "export const greeting: string = 'plum';" },
      { file: "data.json", lines: ['{"enabled": true, "count": 42}'], expectedText: '{"enabled": true, "count": 42}' },
      { file: "style.css", lines: [".task-diff { color: var(--brand); }"], expectedText: ".task-diff { color: var(--brand); }" },
      { file: "script.py", lines: ["def greet(name: str) -> str:"], expectedText: "def greet(name: str) -> str:" },
      { file: "main.rs", lines: ["pub fn compute(x: usize) -> usize { x + 1 }"], expectedText: "pub fn compute(x: usize) -> usize { x + 1 }" },
      { file: "run.sh", lines: ['if [ "$NODE_ENV" = "production" ]; then echo ok; fi'], expectedText: 'if [ "$NODE_ENV" = "production" ]; then echo ok; fi' },
    ];

    for (const sample of samples) {
      const tokens = await highlightCodeLines(sample.lines, sample.file, "light");
      expect(tokens).not.toBeNull();
      expect(tokens!.length).toBe(1);
      const lineTokens = tokens![0]!;
      expect(lineTokens.length).toBeGreaterThan(1);
      expect(lineTokens.map((t) => t.content).join("")).toBe(sample.expectedText);
      const colors = new Set(lineTokens.map((t) => t.color).filter(Boolean));
      expect(colors.size).toBeGreaterThanOrEqual(2);
    }

    expect(getShikiDiffCacheSize()).toBe(samples.length);
  });

  test("switches between github-light and github-dark-dimmed themes with distinct colors", async () => {
    expect(getShikiThemeName("light")).toBe("github-light");
    expect(getShikiThemeName("dark")).toBe("github-dark-dimmed");

    clearShikiDiffCache();
    const lines = ["export const answer = 42;"];
    const light = await highlightCodeLines(lines, "example.ts", "light");
    const dark = await highlightCodeLines(lines, "example.ts", "dark");

    expect(light).not.toBeNull();
    expect(dark).not.toBeNull();

    const lightKeywordColor = light![0]!.find((t) => t.content === "export")?.color;
    const darkKeywordColor = dark![0]!.find((t) => t.content === "export")?.color;
    expect(lightKeywordColor).toBeTruthy();
    expect(darkKeywordColor).toBeTruthy();
    expect(lightKeywordColor).not.toBe(darkKeywordColor);

    // Cache hit returns identical tokens without increasing cache entry count.
    const sizeBefore = getShikiDiffCacheSize();
    const lightAgain = await highlightCodeLines(lines, "example.ts", "light");
    expect(getShikiDiffCacheSize()).toBe(sizeBefore);
    expect(lightAgain).toEqual(light);
  });

  test("highlights a bounded slice of PatchRows and pairs SplitDiffRows cleanly", async () => {
    const patchBody = [
      "@@ -1,4 +1,5 @@",
      " const keep = true;",
      "-const oldVal = 1;",
      "-const removed = 2;",
      "+const newVal = 10;",
      "+const addedA = 20;",
      "+const addedB = 30;",
      " export { keep };",
    ].join("\n");
    const rows = readPatchRows(patchBody);

    const split = buildSplitDiffRows(rows);
    expect(split[0]?.kind).toBe("marker");
    expect(split[1]).toMatchObject({
      kind: "pair",
      left: { rowIndex: 1, row: { kind: "context", text: "const keep = true;" } },
      right: { rowIndex: 1, row: { kind: "context", text: "const keep = true;" } },
    });
    expect(split[2]).toMatchObject({
      kind: "pair",
      left: { rowIndex: 2, row: { kind: "delete", text: "const oldVal = 1;" } },
      right: { rowIndex: 4, row: { kind: "add", text: "const newVal = 10;" } },
    });
    expect(split[3]).toMatchObject({
      kind: "pair",
      left: { rowIndex: 3, row: { kind: "delete", text: "const removed = 2;" } },
      right: { rowIndex: 5, row: { kind: "add", text: "const addedA = 20;" } },
    });
    expect(split[4]).toMatchObject({
      kind: "pair",
      left: null,
      right: { rowIndex: 6, row: { kind: "add", text: "const addedB = 30;" } },
    });
    expect(split[5]).toMatchObject({
      kind: "pair",
      left: { rowIndex: 7, row: { kind: "context", text: "export { keep };" } },
      right: { rowIndex: 7, row: { kind: "context", text: "export { keep };" } },
    });

    const sliceMap = await highlightPatchRowSlice(rows, "demo.ts", "dark", { start: 0, end: 5 });
    expect(sliceMap.has(0)).toBe(false); // hunk header skipped
    expect(sliceMap.has(1)).toBe(true);
    expect(sliceMap.has(2)).toBe(true);
    expect(sliceMap.has(4)).toBe(true);
    expect(sliceMap.has(5)).toBe(false); // outside slice
    expect(sliceMap.get(4)!.map((t) => t.content).join("")).toBe("const newVal = 10;");
  });
});
