import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  degradeRichFencesForFeishu,
  sanitizeMarkdownForFeishu,
} from "../../src/hub/channels/format.ts";
import { buildTurnPromptWithMetrics } from "../../src/hub/prompt.ts";
import { SCHEMA_VERSION, type TaskState } from "../../src/core/types.ts";

describe("Feishu rich widget fence degradation", () => {
  test("collapses complete HTML prototypes while preserving surrounding text and short HTML snippets", () => {
    const largeHtml = [
      "<!DOCTYPE html>",
      "<html><head><title>SaaS 定价原型</title><style>body{margin:0;}</style></head>",
      "<body>",
      ...Array.from({ length: 40 }, (_, i) => `  <div class="row">Item ${i + 1}</div>`),
      "</body></html>",
    ].join("\n");

    const reply = [
      "已为你设计交互原型：",
      "",
      "```html",
      largeHtml,
      "```",
      "",
      "下面是一段简短教学标签：",
      "",
      "```html",
      "<button>点我</button>",
      "```",
      "",
      "支持月付/年付切换。",
    ].join("\n");

    const degraded = sanitizeMarkdownForFeishu(reply);
    expect(degraded).toContain("交互原型已生成");
    expect(degraded).toContain("「SaaS 定价原型」");
    expect(degraded).toContain("支持月付/年付切换。");
    expect(degraded).not.toContain('class="row"');
    // Short snippet remains untouched
    expect(degraded).toContain("<button>点我</button>");
    expect(degraded.length).toBeLessThan(600);
  });

  test("respects empty fences and longer closing fences when degrading rich blocks", () => {
    const reply = [
      "空代码块不应吞掉后面的原型：",
      "",
      "```",
      "```",
      "",
      "```html",
      "<!DOCTYPE html>",
      "<html><head><title>更长围栏原型</title></head><body><div>Hello prototype</div></body></html>",
      "````",
      "",
      "结尾正文保留。",
    ].join("\n");

    const degraded = degradeRichFencesForFeishu(reply);
    expect(degraded).toContain("「更长围栏原型」");
    expect(degraded).toContain("结尾正文保留。");
    expect(degraded).not.toContain("<div>Hello prototype</div>");
  });

  test("leaves malformed or non-scalar chart/options JSON untouched without throwing", () => {
    const broken = "```chart\n{not-valid-json\n```";
    expect(degradeRichFencesForFeishu(broken)).toBe(broken);

    const objectLabelChart = [
      "```chart",
      JSON.stringify({
        type: "bar",
        labels: [{ nested: true }],
        datasets: [{ label: "S", data: [1] }],
      }),
      "```",
    ].join("\n");
    expect(degradeRichFencesForFeishu(objectLabelChart)).toBe(objectLabelChart);

    const badScatterChart = [
      "```chart",
      JSON.stringify({
        type: "scatter",
        datasets: [{ label: "S", data: [{ x: { bad: 1 }, y: 2 }] }],
      }),
      "```",
    ].join("\n");
    expect(degradeRichFencesForFeishu(badScatterChart)).toBe(badScatterChart);
  });
});

describe("Prompt HTML prototype capability guidance", () => {
  const baseTask: TaskState = {
    schemaVersion: SCHEMA_VERSION,
    id: "task-abc123",
    title: "Test task",
    status: "open",
    revision: 1,
    mode: "auto",
    tier: "standard",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    worktree: {
      enabled: true,
      branch: "task/task-abc123",
      baseBranch: "main",
      baseHead: "0000000",
      path: "/tmp/wt",
    },
    messages: [],
    runs: [],
    queuedTurns: [],
    providerSessions: {},
    latestChecks: null,
    latestReview: null,
    delivery: null,
    attachments: [],
  };

  test("includes self-contained single-file HTML sandbox guidance in general and project prompts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-prompt-html-"));
    try {
      const generalPrompt = buildTurnPromptWithMetrics({
        projectRoot: tmpDir,
        codeRoot: tmpDir,
        task: baseTask,
        userText: "画一个交互原型",
        mode: "auto",
        workspaceKind: "general",
        handoffMode: "first_run",
      }).prompt;
      expect(generalPrompt).toContain("self-contained single-file HTML");
      expect(generalPrompt).toContain("no external CDN");

      const projectPrompt = buildTurnPromptWithMetrics({
        projectRoot: tmpDir,
        codeRoot: tmpDir,
        task: baseTask,
        userText: "临时画个原型",
        mode: "auto",
        workspaceKind: "project",
        handoffMode: "first_run",
      }).prompt;
      expect(projectPrompt).toContain("self-contained single-file `html` code block");
      expect(projectPrompt).toContain("untracked HTML files");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
