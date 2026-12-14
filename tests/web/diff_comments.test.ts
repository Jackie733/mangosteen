import { describe, expect, test } from "bun:test";
import { formatDiffCommentsPrompt } from "../../src/web/lib/diffComments.ts";
import { buildAttentionNotification } from "../../src/web/lib/desktopNotifications.ts";

describe("diffComments", () => {
  test("formats structured prompt with file locations and code snippets", () => {
    const prompt = formatDiffCommentsPrompt([
      {
        id: "1",
        path: "src/hub/executor.ts",
        line: 120,
        oldLine: null,
        kind: "add",
        code: "  const limit = 1;",
        comment: "建议允许通过环境变量覆盖并发上限",
      },
      {
        id: "2",
        path: "src/web/styles.css",
        line: null,
        oldLine: 45,
        kind: "delete",
        code: "  color: red;",
        comment: "保留暗色模式变量",
      },
    ]);
    expect(prompt).toContain("`src/hub/executor.ts:120`");
    expect(prompt).toContain("+const limit = 1;");
    expect(prompt).toContain("建议允许通过环境变量覆盖并发上限");
    expect(prompt).toContain("`src/web/styles.css (旧行 45)`");
  });

  test("returns empty string when no non-empty comments exist", () => {
    expect(formatDiffCommentsPrompt([])).toBe("");
  });
});

describe("buildAttentionNotification", () => {
  test("skips elicitation duplicates and builds attention notices", () => {
    expect(
      buildAttentionNotification({
        kind: "elicitation",
        projectId: "p1",
        taskId: "t1",
        title: "Need input",
        body: "?",
        at: 10_000,
      }),
    ).toBeNull();

    const notice = buildAttentionNotification({
      kind: "ready_to_deliver",
      projectId: "p1",
      taskId: "t1",
      taskTitle: "新功能",
      title: "Mangosteen · 检查已通过，待交付",
      body: "Checks 全部通过",
      at: 10_000,
    });
    expect(notice?.title).toBe("Mangosteen · 检查已通过，待交付");
    expect(notice?.body).toContain("「新功能」");
  });
});
