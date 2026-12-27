import { expect } from "bun:test";
import { mkdirSync } from "node:fs";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, createTaskWorktree, initProject, saveTaskPlan } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();
const capture = process.env.MANGOSTEEN_CAPTURE_UI === "1";
const feed = '[data-testid="message-feed"] .console-msg-rich';
const plan = '[data-testid="plan-document-preview"] .console-msg-rich';
const mixed = "Agent返回第3批结果时，先检查当前视口，再决定是否跟随新消息。";
const file = `src/web/${"conversation".repeat(10)}.ts`;

async function checkLayout(page: Page, name: string, selectors: string[]) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  for (const selector of selectors) {
    await page.waitForSelector(selector, { visible: true });
    const layout = await page.$eval(selector, (root) => {
      const intro = root.querySelector("p")!;
      const heading = root.querySelector('[role="heading"]')!;
      const next = heading.nextElementSibling!;
      const box = root.getBoundingClientRect();
      const pane = root.closest('[data-slot="scroll-area-viewport"]')!;
      // Inline decoration can extend into padding. Check the actual scroll port separately.
      return {
        fontSize: getComputedStyle(intro).fontSize,
        lineHeight: getComputedStyle(intro).lineHeight,
        measure: intro.clientWidth,
        contentOverflow: root.scrollWidth - root.clientWidth,
        inViewport: box.left >= -1 && box.right <= window.innerWidth + 1,
        paneOverflow: pane.scrollWidth - pane.clientWidth,
        before: heading.getBoundingClientRect().top - intro.getBoundingClientRect().bottom,
        after: next.getBoundingClientRect().top - heading.getBoundingClientRect().bottom,
        text: intro.textContent,
      };
    });
    if (capture) console.info(name, selector, layout);
    expect(layout.inViewport).toBe(true);
    expect(layout.paneOverflow).toBeLessThanOrEqual(1);
    expect(layout.before).toBeGreaterThan(layout.after);
    expect(layout.after).toBeGreaterThanOrEqual(0);
    expect(layout.text).toBe(mixed);
  }
  if (capture) {
    mkdirSync(".build/design", { recursive: true });
    await page.mouse.move(1, 1);
    await page.screenshot({ path: `.build/design/${name}.png` });
  }
}

runTest("keeps reading groups and technical content intact across workspace layouts", async () => {
  const root = makeTempGitRepo();
  await initProject(root, { name: "Mangosteen", automation: { autoCheck: false, autoHeal: false } });
  const task = await createTask(root, { title: "优化长对话的滚动体验" });
  await saveTaskPlan(root, task.id, [
    mixed,
    "## 恢复阅读位置",
    "按任务保存可见消息的 ID 和顶部偏移量。",
    "### 验收",
    "- [ ] 用户上滚时暂停跟随\n- [ ] 切换任务后回到原段落",
  ].join("\n\n"));
  await createTaskWorktree(root, task.id);
  await appendTaskMessage(root, task.id, { role: "user", text: "如何在回复过程中保留阅读位置？" });
  await appendTaskMessage(root, task.id, {
    role: "assistant",
    text: [
      mixed,
      "## 跟随策略",
      "- 停在底部时跟随。\n- 主动上滚后保留原位。",
      "#### 示例",
      "```ts\nconst gap = el.scrollHeight - el.clientHeight - el.scrollTop;\n```",
      "| 状态 | 距离 |\n| --- | ---: |\n| 跟随 | 2 px |\n| 暂停 | 128 px |",
      `测试路径 \`${file}\``,
    ].join("\n\n"),
  });
  const server = await startMangosteenServer({
    root,
    port: 0,
    writeDiscovery: false,
    hubMode: false,
    executor: new HubExecutor({ initialHarnesses: [] }),
  });
  handles.push(server);
  const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
  const browser = await puppeteer.launch({
    executablePath: browserEnv!.chromePath,
    headless: browserEnv!.headless,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
  try {
    const page: Page = await browser.newPage();
    const theme = async (value: "light" | "dark") => {
      await page.emulateMediaFeatures([
        { name: "prefers-color-scheme", value },
        { name: "prefers-reduced-motion", value: "reduce" },
      ]);
      await page.waitForSelector(`html[data-theme="${value}"]`);
    };
    await page.setViewport({ width: 1360, height: 984 });
    await page.goto(server.url, { waitUntil: "networkidle0" });
    await theme("light");
    const taskButton = `[data-testid="sidebar-task-${task.id}"]`;
    await page.waitForSelector(taskButton);
    await page.click(taskButton);
    await page.waitForSelector(`${feed} table`);
    await page.waitForSelector(`${feed} code.hljs`);
    await checkLayout(page, "desktop", [feed]);

    await page.setViewport({ width: 1540, height: 1000 });
    await theme("dark");
    await page.click('[data-testid="toggle-right-panel-btn"]');
    await page.waitForSelector('[data-testid="right-tab-plan"]', { visible: true });
    await page.click('[data-testid="right-tab-plan"]');
    await page.waitForSelector(plan, { visible: true });
    await checkLayout(page, "plan-dark", [feed, plan]);

    await page.click('[data-testid="toggle-right-panel-btn"]');
    await page.click('[data-testid="sidebar-collapse-btn"]');
    await page.waitForSelector('[data-testid="sidebar-expand-btn"]', { visible: true });
    await theme("light");
    await page.setViewport({ width: 390, height: 1060 });
    await page.click(`${feed} [aria-label="自动换行"]`);
    const wrapped = `${feed} .console-msg-code.is-wrapped`;
    await page.waitForSelector(wrapped);
    await checkLayout(page, "mobile", [feed]);
    expect(await page.$eval(wrapped, (el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await page.$eval(`${feed} p > code`, (el) => el.textContent)).toBe(file);
  } finally {
    await browser.close();
  }
}, 45_000);
