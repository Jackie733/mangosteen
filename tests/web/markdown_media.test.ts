import { describe, expect, test } from "bun:test";
import type { ScratchFileEntry } from "../../src/web/api.ts";
import { isSameOriginDownloadUrl } from "../../src/web/components/mangosteen/AttachmentPreview.tsx";
import { matchScratchFile } from "../../src/web/components/mangosteen/MangosteenWorkspace.tsx";
import {
  extractEmbeddedAttachmentIds,
  resolveRelativeMediaPath,
} from "../../src/web/components/mangosteen/MarkdownContent.tsx";

describe("Markdown media parsing, relative paths, scratch matching, and same-origin download", () => {
  test("extractEmbeddedAttachmentIds ignores fenced code, indented code, and inline code while detecting inline & reference images", () => {
    const md = [
      "```markdown",
      "![fenced](mgs-attachment://ATT-fenced-1)",
      "```",
      "",
      "    ![indented](mgs-attachment://ATT-indented-2)",
      "",
      "Inline example: `![inline](mgs-attachment://ATT-inline-3)` and `` `![multi](mgs-attachment://ATT-multi-4)` ``.",
      "",
      "Real inline: ![real](mgs-attachment://ATT-real-5)",
      "",
      "Reference image: ![ref-img][hero]",
      "",
      "[hero]: mgs-attachment://ATT-ref-6",
    ].join("\n");

    const ids = extractEmbeddedAttachmentIds(md);
    expect(Array.from(ids).sort()).toEqual(["ATT-real-5", "ATT-ref-6"]);
  });

  test("resolveRelativeMediaPath resolves relative to document baseDir and blocks root escape", () => {
    expect(resolveRelativeMediaPath("chart.png", "reports")).toBe("reports/chart.png");
    expect(resolveRelativeMediaPath("./chart.png", "reports/q1")).toBe("reports/q1/chart.png");
    expect(resolveRelativeMediaPath("../assets/logo.svg", "reports")).toBe("assets/logo.svg");
    expect(resolveRelativeMediaPath("hero.png")).toBe("hero.png");
    expect(resolveRelativeMediaPath("../../escape.png", "reports")).toBeNull();
    expect(resolveRelativeMediaPath("/abs/path.png", "reports")).toBeNull();
    expect(resolveRelativeMediaPath("https://example.com/a.png", "reports")).toBeNull();
    expect(resolveRelativeMediaPath("note.txt", "reports")).toBeNull();
  });

  test("matchScratchFile never substitutes another directory's file for a missing path with directory segments", () => {
    const files: ScratchFileEntry[] = [
      { path: "archive/result.csv", name: "result.csv", size: 120, mtimeMs: 1, mimeType: "text/csv", isText: true, isImage: false },
      { path: "reports/summary.md", name: "summary.md", size: 80, mtimeMs: 1, mimeType: "text/markdown", isText: true, isImage: false },
    ];

    // Missing `reports/result.csv` MUST NOT silently open `archive/result.csv`.
    expect(matchScratchFile({ rawHref: "reports/result.csv", path: "reports/result.csv", isAbsolute: false }, files)).toBeNull();
    // Exact path matches.
    expect(matchScratchFile({ rawHref: "archive/result.csv", path: "archive/result.csv", isAbsolute: false }, files)).toBe("archive/result.csv");
    // Pure basename link may match a unique basename.
    expect(matchScratchFile({ rawHref: "result.csv", path: "result.csv", isAbsolute: false }, files)).toBe("archive/result.csv");
    // Absolute path to missing directory MUST NOT fall back to basename in another directory.
    expect(matchScratchFile({ rawHref: "/tmp/scratch/reports/result.csv", path: "/tmp/scratch/reports/result.csv", isAbsolute: true }, files)).toBeNull();
  });

  test("isSameOriginDownloadUrl allows local app endpoints and rejects cross-origin URLs", () => {
    expect(isSameOriginDownloadUrl("/api/tasks/task-1/attachments/ATT-1")).toBe(true);
    expect(isSameOriginDownloadUrl("/api/tasks/task-1/diff/file?path=hero.png&download=1")).toBe(true);
    expect(isSameOriginDownloadUrl("https://cdn.example.com/pic.png")).toBe(false);
    expect(isSameOriginDownloadUrl("//cdn.example.com/pic.png")).toBe(false);
    expect(isSameOriginDownloadUrl("")).toBe(false);
  });
});
