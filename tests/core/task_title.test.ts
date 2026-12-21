import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  applyHarnessTaskTitle,
  createTask,
  getTask,
  initProject,
  isTaskAutoTitleEligible,
  taskJsonPath,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { deriveTitleFromPrompt, sanitizeHarnessSessionTitle } from "../../src/core/validate.ts";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-title-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("deriveTitleFromPrompt (unified baseline)", () => {
  test("strips conversational filler while keeping short prompts intact", () => {
    expect(deriveTitleFromPrompt("你好，帮我看看为什么登录态刷新会死循环。")).toBe("为什么登录态刷新会死循环");
    expect(deriveTitleFromPrompt("Hi, could you please fix the OAuth token refresh loop?")).toBe(
      "fix the OAuth token refresh loop?",
    );
    expect(deriveTitleFromPrompt("hi")).toBe("hi");
    expect(deriveTitleFromPrompt("帮我修")).toBe("帮我修");
    expect(
      deriveTitleFromPrompt("Import these dependencies into the project\nnpm ERR! ERESOLVE unable to resolve"),
    ).toBe("Import these dependencies into the...");
  });

  test("skips pasted blocks, fenced code, and stack traces to pick the actual user intent", () => {
    const rawStack = [
      "Traceback (most recent call last):",
      '  File "app/server.py", line 42, in handle',
      "    raise TimeoutError('db pool exhausted')",
      "怎么解决这个连接池超时问题？",
    ].join("\n");
    expect(deriveTitleFromPrompt(rawStack)).toBe("怎么解决这个连接池超时问题？");

    const withCodeFence = [
      "```ts",
      "const foo = bar();",
      "export function baz() {}",
      "```",
      "请问上面的函数为什么在 Safari 下报错？",
    ].join("\n");
    expect(deriveTitleFromPrompt(withCodeFence)).toBe("上面的函数为什么在 Safari 下报错？");

    const pasted = "ERROR line 1\nERROR line 2\n\n帮我排查上面的构建报错";
    expect(
      deriveTitleFromPrompt(pasted, {
        pasteBlocks: [{ start: 0, end: "ERROR line 1\nERROR line 2".length, kind: "text" }],
      }),
    ).toBe("排查上面的构建报错");
  });

  test("falls back to error summary line when prompt is only a stack trace", () => {
    const onlyTrace = [
      "Traceback (most recent call last):",
      '  File "src/auth.py", line 18, in verify',
      "ValueError: invalid JWT signature",
    ].join("\n");
    expect(deriveTitleFromPrompt(onlyTrace)).toBe("ValueError: invalid JWT signature");
  });

  test("collapses @file mentions and truncates long prompts at natural punctuation or word boundaries", () => {
    expect(deriveTitleFromPrompt("优化 @src/hub/drivers/acp_driver.ts:120-180 的会话标题解析")).toBe(
      "优化 acp_driver.ts 的会话标题解析",
    );

    const longZh = "现在发起一个新的会话会把用户的第一个消息当作会话标题，那么主流产品是怎么设定这个会话标题的呢？";
    expect(deriveTitleFromPrompt(longZh)).toBe("现在发起一个新的会话会把用户的第一个消息当作会话标题");

    const longEn =
      "Refactor the sidebar conversation list rendering pipeline so keyboard navigation stays responsive";
    const derivedEn = deriveTitleFromPrompt(longEn);
    expect(derivedEn.length).toBeLessThanOrEqual(40);
    expect(derivedEn.endsWith("...")).toBe(true);
    expect(derivedEn).not.toMatch(/\s\.\.\.$/);
  });

  test("uses mention or attachment names when prompt text is empty", () => {
    expect(
      deriveTitleFromPrompt("   ", {
        mentions: [{ path: "src/core/task_engine.ts" }],
      }),
    ).toBe("处理 task_engine.ts");
    expect(
      deriveTitleFromPrompt("", {
        attachments: [{ name: "error-screenshot.png" }],
      }),
    ).toBe("查看 error-screenshot.png");
    expect(deriveTitleFromPrompt("", { fallback: "新对话" })).toBe("新对话");
  });
});

describe("sanitizeHarnessSessionTitle", () => {
  test("accepts concise semantic titles and strips decorative quotes", () => {
    expect(sanitizeHarnessSessionTitle("「主流 AI 会话标题生成策略。」")).toBe("主流 AI 会话标题生成策略");
    expect(sanitizeHarnessSessionTitle('"Fix OAuth token refresh"')).toBe("Fix OAuth token refresh");
  });

  test("rejects placeholders, multiline/overlong raw prompts, and Mangosteen system wrappers", () => {
    expect(sanitizeHarnessSessionTitle("New session - 2026-12-09T10:07:29.444Z")).toBeNull();
    expect(sanitizeHarnessSessionTitle("Empty conversation")).toBeNull();
    expect(sanitizeHarnessSessionTitle("Untitled")).toBeNull();
    expect(sanitizeHarnessSessionTitle("新对话")).toBeNull();
    expect(sanitizeHarnessSessionTitle("You are working inside Mangosteen task task-123")).toBeNull();
    expect(sanitizeHarnessSessionTitle("第一行\n第二行")).toBeNull();
    expect(sanitizeHarnessSessionTitle("a".repeat(85))).toBeNull();
  });
});

describe("task titleSource lifecycle and anti-overwrite protection", () => {
  test("upgrades default/derived titles once from harness, preserves updatedAt, and never overwrites user titles", async () => {
    const repo = makeTempRepo();
    await initProject(repo);

    // 1. Empty default task -> first user message derives title -> harness upgrades once.
    const created = await createTask(repo, { worktree: { enabled: false } });
    expect(created.title).toBe("新任务");
    expect(created.titleSource).toBe("default");
    expect(isTaskAutoTitleEligible(created)).toBe(true);

    const { state: afterMsg } = await appendTaskMessage(repo, created.id, {
      role: "user",
      text: "你好，帮我看看为什么构建变慢了",
    });
    expect(afterMsg.title).toBe("为什么构建变慢了");
    expect(afterMsg.titleSource).toBe("derived");
    const updatedAtBeforeHarness = afterMsg.updatedAt;

    const firstApply = await applyHarnessTaskTitle(repo, created.id, "排查项目构建变慢原因");
    expect(firstApply.updated).toBe(true);
    expect(firstApply.state?.title).toBe("排查项目构建变慢原因");
    expect(firstApply.state?.titleSource).toBe("harness");
    expect(firstApply.state?.updatedAt).toBe(updatedAtBeforeHarness);

    // Second harness title must not jitter/overwrite an already applied harness title.
    const secondApply = await applyHarnessTaskTitle(repo, created.id, "另一个候选标题");
    expect(secondApply.updated).toBe(false);
    expect((await getTask(repo, created.id)).state.title).toBe("排查项目构建变慢原因");

    // 2. User-renamed task is permanently locked against harness auto-title.
    const userTask = await createTask(repo, { initialPrompt: "修复缓存雪崩", worktree: { enabled: false } });
    expect(userTask.titleSource).toBe("derived");
    await updateTaskMeta(repo, userTask.id, { title: "我的手动标题" });
    const afterManual = (await getTask(repo, userTask.id)).state;
    expect(afterManual.titleSource).toBe("user");
    expect(isTaskAutoTitleEligible(afterManual)).toBe(false);

    const blockedApply = await applyHarnessTaskTitle(repo, userTask.id, "上游自动标题");
    expect(blockedApply.updated).toBe(false);
    expect((await getTask(repo, userTask.id)).state.title).toBe("我的手动标题");

    // 3. Legacy task.json without titleSource keeps backward compatibility.
    const legacyTask = await createTask(repo, { title: "Legacy fixed title", worktree: { enabled: false } });
    const jsonPath = taskJsonPath(repo, legacyTask.id);
    const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as Record<string, unknown>;
    delete raw.titleSource;
    fs.writeFileSync(jsonPath, JSON.stringify(raw, null, 2), "utf8");
    const legacyLoaded = (await getTask(repo, legacyTask.id)).state;
    expect(legacyLoaded.titleSource).toBeUndefined();
    expect(isTaskAutoTitleEligible(legacyLoaded)).toBe(false);
    const legacyApply = await applyHarnessTaskTitle(repo, legacyTask.id, "不应该覆盖");
    expect(legacyApply.updated).toBe(false);
  });
});
