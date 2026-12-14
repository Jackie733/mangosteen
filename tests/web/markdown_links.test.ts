import { describe, expect, test } from "bun:test";
import type { ChangedFile } from "../../src/core/types.ts";
import { classifyMarkdownHref, resolveFileLinkTarget } from "../../src/web/lib/markdownLinks.ts";
import { findPatchTargetRows, readPatchRows } from "../../src/web/lib/taskDiff.ts";

describe("classifyMarkdownHref", () => {
  test("classifies external URLs and anchors", () => {
    expect(classifyMarkdownHref("https://github.com/org/repo/pull/12")).toEqual({
      kind: "external",
      href: "https://github.com/org/repo/pull/12",
    });
    expect(classifyMarkdownHref("http://127.0.0.1:4318/")).toEqual({
      kind: "external",
      href: "http://127.0.0.1:4318/",
    });
    expect(classifyMarkdownHref("mailto:dev@example.com")).toEqual({
      kind: "external",
      href: "mailto:dev@example.com",
    });
    expect(classifyMarkdownHref("#section-1")).toEqual({
      kind: "anchor",
      href: "#section-1",
    });
  });

  test("blocks dangerous or unsupported schemes and empty hrefs", () => {
    expect(classifyMarkdownHref("")).toEqual({ kind: "blocked" });
    expect(classifyMarkdownHref("   ")).toEqual({ kind: "blocked" });
    expect(classifyMarkdownHref(undefined)).toEqual({ kind: "blocked" });
    expect(classifyMarkdownHref("javascript:alert(1)")).toEqual({ kind: "blocked" });
    expect(classifyMarkdownHref("JAVASCRIPT:1")).toEqual({ kind: "blocked" });
    expect(classifyMarkdownHref("data:text/html,<script>alert(1)</script>")).toEqual({ kind: "blocked" });
    expect(classifyMarkdownHref("vbscript:msgbox(1)")).toEqual({ kind: "blocked" });
    expect(classifyMarkdownHref("sidecar://abc")).toEqual({ kind: "blocked" });
    expect(classifyMarkdownHref("conversation://123")).toEqual({ kind: "blocked" });
    expect(classifyMarkdownHref("//example.com/foo")).toEqual({ kind: "blocked" });
    expect(classifyMarkdownHref("tel:123456")).toEqual({ kind: "blocked" });
  });

  test("parses file:// URIs including line fragments and encoded paths", () => {
    expect(
      classifyMarkdownHref("file:///home/tsien/.mangosteen-hub/worktrees/mgs/t1/src/web/app.tsx#L10-L25"),
    ).toEqual({
      kind: "file",
      rawHref: "file:///home/tsien/.mangosteen-hub/worktrees/mgs/t1/src/web/app.tsx#L10-L25",
      path: "/home/tsien/.mangosteen-hub/worktrees/mgs/t1/src/web/app.tsx",
      isAbsolute: true,
      line: 10,
      endLine: 25,
    });

    expect(classifyMarkdownHref("file://localhost/home/tsien/my%20repo/src/a%20b.ts#L7")).toEqual({
      kind: "file",
      rawHref: "file://localhost/home/tsien/my%20repo/src/a%20b.ts#L7",
      path: "/home/tsien/my repo/src/a b.ts",
      isAbsolute: true,
      line: 7,
    });

    expect(classifyMarkdownHref("file:///C:/Users/dev/repo/src/app.tsx#L42")).toEqual({
      kind: "file",
      rawHref: "file:///C:/Users/dev/repo/src/app.tsx#L42",
      path: "C:/Users/dev/repo/src/app.tsx",
      isAbsolute: true,
      line: 42,
    });
  });

  test("parses relative paths, plan.md, absolute paths, and :line suffixes", () => {
    expect(classifyMarkdownHref("plan.md")).toEqual({
      kind: "file",
      rawHref: "plan.md",
      path: "plan.md",
      isAbsolute: false,
    });
    expect(classifyMarkdownHref("./plan.md#overview")).toEqual({
      kind: "file",
      rawHref: "./plan.md#overview",
      path: "plan.md",
      isAbsolute: false,
    });
    expect(classifyMarkdownHref("src/web/app.tsx:42:5")).toEqual({
      kind: "file",
      rawHref: "src/web/app.tsx:42:5",
      path: "src/web/app.tsx",
      isAbsolute: false,
      line: 42,
    });
    expect(classifyMarkdownHref("Makefile:15")).toEqual({
      kind: "file",
      rawHref: "Makefile:15",
      path: "Makefile",
      isAbsolute: false,
      line: 15,
    });
    expect(classifyMarkdownHref("C:\\Users\\dev\\repo\\src\\index.ts:8-12")).toEqual({
      kind: "file",
      rawHref: "C:\\Users\\dev\\repo\\src\\index.ts:8-12",
      path: "C:/Users/dev/repo/src/index.ts",
      isAbsolute: true,
      line: 8,
      endLine: 12,
    });
  });
});

describe("resolveFileLinkTarget", () => {
  const diffFiles: ChangedFile[] = [
    { path: "src/web/app.tsx", status: "M", staged: false, unstaged: true },
    { path: "src/web/components/mangosteen/RightPanel.tsx", status: "M", staged: false, unstaged: true },
    { path: "src/core/index.ts", status: "M", staged: false, unstaged: true },
    { path: "src/cli/index.ts", status: "M", staged: false, unstaged: true },
  ];
  const roots = ["/hub/worktrees/mgs/task-1", "/repo/mangosteen"];

  test("resolves explicit task plan.md and bare plan.md to the Plan tab", () => {
    const barePlan = classifyMarkdownHref("plan.md");
    expect(barePlan.kind).toBe("file");
    if (barePlan.kind !== "file") return;

    expect(
      resolveFileLinkTarget(barePlan, {
        taskId: "task-1",
        hasPlan: true,
        roots,
        diffFiles,
      }),
    ).toEqual({ kind: "plan" });

    expect(
      resolveFileLinkTarget(barePlan, {
        taskId: "task-1",
        hasPlan: false,
        roots,
        diffFiles,
      }),
    ).toEqual({ kind: "plan-missing" });

    const absPlan = classifyMarkdownHref("file:///repo/mangosteen/.mangosteen/tasks/task-1/plan.md#L5");
    expect(absPlan.kind).toBe("file");
    if (absPlan.kind !== "file") return;
    expect(
      resolveFileLinkTarget(absPlan, {
        taskId: "task-1",
        hasPlan: true,
        roots,
        diffFiles,
      }),
    ).toEqual({ kind: "plan" });
  });

  test("resolves file:// worktree links, repo links, symlinked absolute links, and unique basenames", () => {
    const wtLink = classifyMarkdownHref("file:///hub/worktrees/mgs/task-1/src/web/app.tsx#L12-L18");
    expect(wtLink.kind).toBe("file");
    if (wtLink.kind !== "file") return;
    expect(
      resolveFileLinkTarget(wtLink, { taskId: "task-1", hasPlan: true, roots, diffFiles }),
    ).toEqual({ kind: "diff", path: "src/web/app.tsx", line: 12, endLine: 18 });

    // Symlinked / uncached root still matches by path-boundary suffix
    const symlinkLink = classifyMarkdownHref("file:///private/tmp/other-root/src/web/components/mangosteen/RightPanel.tsx");
    expect(symlinkLink.kind).toBe("file");
    if (symlinkLink.kind !== "file") return;
    expect(
      resolveFileLinkTarget(symlinkLink, { taskId: "task-1", hasPlan: true, roots, diffFiles }),
    ).toEqual({ kind: "diff", path: "src/web/components/mangosteen/RightPanel.tsx" });

    // Unique basename resolves cleanly
    const basenameLink = classifyMarkdownHref("RightPanel.tsx");
    expect(basenameLink.kind).toBe("file");
    if (basenameLink.kind !== "file") return;
    expect(
      resolveFileLinkTarget(basenameLink, { taskId: "task-1", hasPlan: true, roots, diffFiles }),
    ).toEqual({ kind: "diff", path: "src/web/components/mangosteen/RightPanel.tsx" });
  });

  test("reports ambiguous basenames and files absent from diff", () => {
    const ambiguous = classifyMarkdownHref("index.ts");
    expect(ambiguous.kind).toBe("file");
    if (ambiguous.kind !== "file") return;
    expect(
      resolveFileLinkTarget(ambiguous, { taskId: "task-1", hasPlan: true, roots, diffFiles }),
    ).toEqual({
      kind: "diff-ambiguous",
      displayPath: "index.ts",
      matches: ["src/core/index.ts", "src/cli/index.ts"],
    });

    const unchanged = classifyMarkdownHref("file:///hub/worktrees/mgs/task-1/README.md");
    expect(unchanged.kind).toBe("file");
    if (unchanged.kind !== "file") return;
    expect(
      resolveFileLinkTarget(unchanged, { taskId: "task-1", hasPlan: true, roots, diffFiles }),
    ).toEqual({ kind: "diff-not-found", displayPath: "README.md" });
  });
});

describe("findPatchTargetRows", () => {
  test("targets new line numbers first and falls back to deleted old line numbers", () => {
    const body = [
      "@@ -10,4 +10,5 @@",
      " line10",
      "-removed11",
      "+added11",
      "+added12",
      " line13",
    ].join("\n");
    const rows = readPatchRows(body);

    const addedRange = findPatchTargetRows(rows, 11, 12);
    expect(addedRange.anchorIndex).toBe(3);
    expect([...addedRange.targetedIndices]).toEqual([3, 4]);

    // Line 11 in old only when searching a pure deletion hunk
    const deletedOnlyBody = [
      "@@ -20,3 +20,2 @@",
      " keep20",
      "-gone21",
      " keep22",
    ].join("\n");
    const deletedRows = readPatchRows(deletedOnlyBody);
    // Line 21 does not exist in new (keep20=20, keep22=21? Wait: keep22 is next=21!)
    // Use pure deletion at end of file where next=21 does not exist:
    const tailDeleteRows = readPatchRows(["@@ -20,2 +20,1 @@", " keep20", "-gone21"].join("\n"));
    const deletedHit = findPatchTargetRows(tailDeleteRows, 21);
    expect(deletedHit.anchorIndex).toBe(2);
    expect([...deletedHit.targetedIndices]).toEqual([2]);
  });
});
