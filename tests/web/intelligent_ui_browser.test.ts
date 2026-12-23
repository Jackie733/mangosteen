import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Frame, Page } from "puppeteer-core";
import {
  appendTaskMessage,
  createTask,
  ensureGeneralTaskScratchDir,
  ensureGeneralWorkspaceInitializedSync,
  initProject,
} from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

async function resolveSandboxInnerFrame(page: Page, outerSelector: string): Promise<Frame> {
  await page.waitForSelector(outerSelector, { timeout: 10_000 });
  const outerHandle = await page.$(outerSelector);
  expect(outerHandle).not.toBeNull();
  const outerFrame = await outerHandle!.contentFrame();
  expect(outerFrame).not.toBeNull();
  await outerFrame!.waitForSelector('[data-testid="html-sandbox-inner-iframe"]', { timeout: 10_000 });
  const innerHandle = await outerFrame!.$('[data-testid="html-sandbox-inner-iframe"]');
  expect(innerHandle).not.toBeNull();
  const innerFrame = await innerHandle!.contentFrame();
  expect(innerFrame).not.toBeNull();
  return innerFrame!;
}

describe("Mangosteen v7 Browser E2E — Intelligent UI Sandboxed HTML, Chart.js & DecisionCard", () => {
  runTest("enforces pre-parse CSP & navigation blocking, renders Chart.js & DecisionCard, preserves widget state across task switches, and keeps fullscreen resize isolated", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "IntelligentUiDemo",
      automation: { autoCheck: false, autoHeal: false },
    });
    const task1 = await createTask(repoRoot, { title: "Interactive UI Widgets" });
    const task2 = await createTask(repoRoot, { title: "Other Task" });
    await appendTaskMessage(repoRoot, task2.id, {
      id: "msg-t2-u1",
      role: "user",
      text: "另一个任务",
    });

    await appendTaskMessage(repoRoot, task1.id, {
      id: "msg-u1",
      role: "user",
      text: "请输出交互原型、性能图表和方案对比卡",
    });

    const interactiveHtml = [
      "<!-- <head> -->",
      "<!DOCTYPE html>",
      "<html>",
      "<head>",
      "  <title>定价交互原型</title>",
      '  <meta http-equiv="Content-Security-Policy" content="default-src *">',
      '  <base href="https://evil.example/">',
      "  <style>",
      "    body { font-family: system-ui, sans-serif; padding: 16px; margin: 0; }",
      "    button { padding: 8px 12px; border-radius: 6px; border: 1px solid #999; cursor: pointer; }",
      "  </style>",
      "</head>",
      "<body>",
      '  <h1 id="title">SaaS 定价试算</h1>',
      '  <p>当前席位：<strong id="count">1</strong></p>',
      '  <button id="inc-btn" type="button">增加席位</button>',
      '  <button id="suggest-btn" type="button">反馈给助手</button>',
      '  <button id="nav-attack-btn" type="button">尝试跳转外链</button>',
      '  <div id="sec-status">pending</div>',
      '  <div id="theme-status">unset</div>',
      "  <script>",
      "    var seats = 1;",
      '    document.getElementById("inc-btn").addEventListener("click", function () {',
      "      seats += 1;",
      '      document.getElementById("count").textContent = String(seats);',
      "    });",
      '    document.getElementById("suggest-btn").addEventListener("click", function () {',
      '      window.mgs.suggestPrompt("将默认席位调整为 " + seats + " 人", "原型参数");',
      "    });",
      '    document.getElementById("nav-attack-btn").addEventListener("click", function () {',
      '      location.href = "http://127.0.0.1:4318/nav-exfil-blocked";',
      "    });",
      '    document.getElementById("theme-status").textContent = document.documentElement.dataset.theme || "none";',
      '    window.addEventListener("mgs:themechange", function (e) {',
      '      document.getElementById("theme-status").textContent = e.detail.theme;',
      "    });",
      "    try {",
      "      void window.parent.document.title;",
      '      document.getElementById("sec-status").textContent = "BREACHED";',
      "    } catch (err) {",
      '      document.getElementById("sec-status").textContent = "ISOLATED";',
      "    }",
      "  </script>",
      "</body>",
      "</html>",
    ].join("\n");

    const assistantReply = [
      "以下先给一段简短 HTML 片段（不应自动变 iframe），并附带快捷引用 [guide] 与脚注[^1]：",
      "",
      "```html",
      '<div class="tag"><span>Simple HTML snippet sample</span></div>',
      "```",
      "",
      "下面是完整的交互原型：",
      "",
      "```html",
      interactiveHtml,
      "```",
      "",
      "性能对比图表：",
      "",
      "```chart",
      JSON.stringify({
        type: "bar",
        title: "首屏渲染耗时",
        unit: "ms",
        labels: ["冷启动", "增量更新"],
        datasets: [
          { label: "旧版", data: [640, 180] },
          { label: "新版", data: [210, 45] },
        ],
      }),
      "```",
      "",
      "方案对比（含重复 ID 测试去重与第二脚注[^2]）：",
      "",
      "```options",
      JSON.stringify({
        title: "原型预览策略",
        items: [
          {
            id: "sandbox",
            title: "零信任沙箱 iframe",
            recommended: true,
            summary: "安全隔离且模型开箱即用",
            pros: ["无同源权限", "支持交互状态"],
            cons: ["禁止外网 CDN"],
            actionPrompt: "采纳零信任沙箱方案并继续补充暗色主题适配。",
          },
          {
            id: "sandbox",
            title: "纯源码展示",
            summary: "零风险但无法直接操作原型",
            pros: ["实现简单"],
            cons: ["体验割裂"],
          },
        ],
      }),
      "```",
      "",
      "[guide]: https://example.com/guide",
      "[^1]: 第一条脚注说明",
      "[^2]: 第二条脚注说明",
    ].join("\n");

    await appendTaskMessage(repoRoot, task1.id, {
      id: "msg-a1",
      role: "assistant",
      text: assistantReply,
      harness: "codex",
      model: "gpt-5",
    });

    const executor = new HubExecutor({ initialHarnesses: [] });
    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      writeDiscovery: false,
      hubMode: false,
      executor,
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const pageErrors: string[] = [];
    const unexpectedConsoleErrors: string[] = [];
    const leakedUrls: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          const txt = msg.text();
          // Expected CSP frame-src block when we actively click #nav-attack-btn below
          if (!txt.includes("nav-exfil-blocked") && !txt.includes('frame-src \'none\'')) {
            unexpectedConsoleErrors.push(txt);
          }
        }
      });
      page.on("request", (req) => {
        const u = req.url();
        if (u.includes("nav-exfil-blocked") || u.includes("evil.example")) {
          leakedUrls.push(u);
        }
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector(`[data-testid="sidebar-task-${task1.id}"]`);
      await page.click(`[data-testid="sidebar-task-${task1.id}"]`);

      // 1. Short HTML snippet stays a normal code block with manual preview button
      await page.waitForSelector('[data-testid="codeblock-preview-html-btn"]', { timeout: 10_000 });

      // 2. Document-wide shortcut reference [guide] & footnotes render cleanly once
      const refLinkHref = await page.$eval(
        'a[href="https://example.com/guide"]',
        (el) => el.getAttribute("href"),
      );
      expect(refLinkHref).toBe("https://example.com/guide");
      const footnoteSections = await page.$$eval("section.footnotes, [data-footnotes]", (els) => els.length);
      expect(footnoteSections).toBe(1);

      // 3. Full HTML prototype activates when scrolled into view and renders inside two-layer strictly sandboxed iframe
      await page.waitForSelector('[data-testid="markdown-html-sandbox"]', { timeout: 10_000 });
      await page.$eval('[data-testid="markdown-html-sandbox"]', (el) => {
        el.scrollIntoView({ block: "center", inline: "center" });
      });
      await page.waitForSelector('[data-testid="html-sandbox-iframe"]', { timeout: 10_000 });
      const outerAttrs = await page.$eval('[data-testid="html-sandbox-iframe"]', (el) => ({
        sandbox: el.getAttribute("sandbox"),
        referrerPolicy: el.getAttribute("referrerpolicy"),
        hasFrameSrcNone: (el.getAttribute("srcdoc") ?? "").includes("frame-src 'none'"),
      }));
      expect(outerAttrs.sandbox).toBe("allow-scripts");
      expect(outerAttrs.referrerPolicy).toBe("no-referrer");
      expect(outerAttrs.hasFrameSrcNone).toBe(true);

      const innerFrame = await resolveSandboxInnerFrame(page, '[data-testid="html-sandbox-iframe"]');
      await innerFrame.waitForSelector("#sec-status", { timeout: 10_000 });
      expect(await innerFrame.$eval("#sec-status", (el) => el.textContent)).toBe("ISOLATED");

      // Verify DOMParser installed our CSP before untrusted head content & stripped <base> / attacker CSP
      const headSafety = await innerFrame.evaluate(() => {
        const metas = Array.from(document.head.querySelectorAll('meta[http-equiv="Content-Security-Policy"]'));
        const bases = document.querySelectorAll("base");
        return {
          cspCount: metas.length,
          firstCspContent: metas[0]?.getAttribute("content") ?? "",
          baseCount: bases.length,
        };
      });
      expect(headSafety.cspCount).toBe(1);
      expect(headSafety.firstCspContent).toContain("connect-src 'none'");
      expect(headSafety.baseCount).toBe(0);

      // Normal interaction + host draft confirmation bar (must NOT auto-send)
      await innerFrame.click("#inc-btn");
      expect(await innerFrame.$eval("#count", (el) => el.textContent)).toBe("2");

      await innerFrame.click("#suggest-btn");
      await page.waitForSelector('[data-testid="html-sandbox-draft-bar"]', { timeout: 5_000 });
      expect(await page.$eval("#mgs-composer-input", (el) => (el as HTMLTextAreaElement).value)).toBe("");

      await page.click('[data-testid="html-sandbox-apply-draft-btn"]');
      expect(await page.$eval("#mgs-composer-input", (el) => (el as HTMLTextAreaElement).value)).toContain(
        "将默认席位调整为 2 人",
      );

      // Fullscreen open/close must NOT inflate inline iframe height
      const heightBeforeFs = await page.$eval('[data-testid="html-sandbox-iframe"]', (el) =>
        el.getBoundingClientRect().height,
      );
      await page.click('[data-testid="html-sandbox-fullscreen-btn"]');
      await page.waitForSelector('[data-testid="html-sandbox-fullscreen-iframe"]', { timeout: 5_000 });
      await new Promise((r) => setTimeout(r, 250));
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="html-sandbox-fullscreen-iframe"]') === null,
        { timeout: 5_000 },
      );
      const heightAfterFs = await page.$eval('[data-testid="html-sandbox-iframe"]', (el) =>
        el.getBoundingClientRect().height,
      );
      expect(Math.abs(heightAfterFs - heightBeforeFs)).toBeLessThanOrEqual(4);

      // Actively trigger self-navigation attack inside sandbox -> outer frame-src 'none' must block it with 0 network requests
      await innerFrame.click("#nav-attack-btn");
      await new Promise((r) => setTimeout(r, 250));
      expect(leakedUrls).toEqual([]);
      expect(innerFrame.url()).not.toContain("nav-exfil-blocked");

      // Toggle HTML source view and back to preview (recovers cleanly from blocked navigation)
      await page.click('[data-testid="html-sandbox-tab-source"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="html-sandbox-iframe"]') === null,
        { timeout: 5_000 },
      );
      await page.click('[data-testid="html-sandbox-tab-preview"]');
      const recoveredInner = await resolveSandboxInnerFrame(page, '[data-testid="html-sandbox-iframe"]');
      await recoveredInner.waitForSelector("#title", { timeout: 10_000 });
      expect(await recoveredInner.$eval("#title", (el) => el.textContent)).toBe("SaaS 定价试算");

      // 4. Chart.js renders canvas, switches to table view, AND preserves table view after switching tasks
      await page.waitForSelector('[data-testid="markdown-chart"]', { timeout: 10_000 });
      await page.$eval('[data-testid="markdown-chart"]', (el) => {
        el.scrollIntoView({ block: "center", inline: "center" });
      });
      await page.waitForSelector('[data-testid="chart-block-canvas"]', { timeout: 10_000 });
      await page.click('[data-testid="chart-tab-table"]');
      const tableText = await page.$eval('[data-testid="markdown-chart"]', (el) => el.textContent ?? "");
      expect(tableText).toContain("冷启动");
      expect(tableText).toContain("640 ms");

      // Switch to task2 and back to task1: unified widget identity keeps ChartBlock in table view
      await page.click(`[data-testid="sidebar-task-${task2.id}"]`);
      await page.waitForSelector('[data-testid="msg-user-msg-t2-u1"]', { timeout: 10_000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 150));
      await page.click(`[data-testid="sidebar-task-${task1.id}"]`);
      await page.waitForSelector('[data-testid="markdown-chart"]', { timeout: 10_000 });
      const tableTabChecked = await page.$eval('[data-testid="chart-tab-table"]', (el) =>
        el.hasAttribute("data-checked"),
      );
      expect(tableTabChecked).toBe(true);

      // 5. DecisionCard deduplicates colliding IDs ("sandbox" & "sandbox-2") and fills Composer
      await page.waitForSelector('[data-testid="decision-option-sandbox"]', { timeout: 10_000 });
      await page.waitForSelector('[data-testid="decision-option-sandbox-2"]', { timeout: 10_000 });
      await page.$eval('[data-testid="decision-choose-sandbox"]', (el) => {
        el.scrollIntoView({ block: "center", inline: "center" });
      });
      await page.click('[data-testid="decision-choose-sandbox"]');
      const composerValue = await page.$eval("#mgs-composer-input", (el) => (el as HTMLTextAreaElement).value);
      expect(composerValue).toContain("采纳零信任沙箱方案并继续补充暗色主题适配。");

      expect(pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("auto-renders scratch .html prototype inline in general workspace and opens preview in ScratchFilesTab", async () => {
    const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-browser-gen-html-"));
    const plainDir = path.join(tempRoot, "plain");
    const hubDir = path.join(tempRoot, "hub");
    fs.mkdirSync(plainDir, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    try {
      const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
      const task = await createTask(generalRoot, { title: "General HTML Prototype" });
      const scratchDir = ensureGeneralTaskScratchDir(task.id);
      fs.writeFileSync(
        path.join(scratchDir, "landing-prototype.html"),
        [
          "<!DOCTYPE html>",
          "<html><head><title>落地页原型</title></head>",
          '<body><main><h1 id="hero">Mangosteen 原型</h1><button id="go" type="button" onclick="this.textContent=\'已点击\'">立即体验</button></main></body>',
          "</html>",
        ].join("\n"),
        "utf8",
      );

      await appendTaskMessage(generalRoot, task.id, {
        id: "msg-u1",
        role: "user",
        text: "帮我生成一个落地页交互原型",
      });
      await appendTaskMessage(generalRoot, task.id, {
        id: "msg-a1",
        role: "assistant",
        text: "已将落地页原型保存为 [landing-prototype.html](landing-prototype.html)，你可以直接交互体验。",
        harness: "codex",
        model: "gpt-5",
      });

      const executor = new HubExecutor({ initialHarnesses: [] });
      const server = await startMangosteenServer({
        root: plainDir,
        port: 0,
        writeDiscovery: false,
        hubMode: true,
        executor,
      });
      handles.push(server);

      const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
      const browser = await puppeteer.launch({
        executablePath: browserEnv!.chromePath,
        headless: browserEnv!.headless,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });

      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      try {
        const page: Page = await browser.newPage();
        await page.setViewport({ width: 1440, height: 900 });
        page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });

        await page.goto(server.url, { waitUntil: "networkidle0" });
        await page.waitForSelector(`[data-testid="sidebar-task-${task.id}"]`);
        await page.click(`[data-testid="sidebar-task-${task.id}"]`);

        // Inline scratch HTML preview card renders automatically under the assistant message
        const inlineFrame = await resolveSandboxInnerFrame(
          page,
          '[data-testid="scratch-html-inline-list"] [data-testid="html-sandbox-iframe"]',
        );
        await inlineFrame.waitForSelector("#go", { timeout: 10_000 });
        await inlineFrame.click("#go");
        expect(await inlineFrame.$eval("#go", (el) => el.textContent)).toBe("已点击");

        // Clicking "右栏查看" opens RightPanel ScratchFilesTab with sandboxed HTML preview + source toggle
        await page.click('[data-testid="html-sandbox-open-right-btn"]');
        await page.waitForSelector('[data-testid="scratch-files-tab"] [data-testid="html-sandbox-iframe"]', {
          timeout: 10_000,
        });
        // Wait for RightPanel's 220ms reveal transition to finish so the button is stationary and unclipped
        await page.waitForFunction(
          () => {
            const panel = document.getElementById("mgs-right-panel");
            const inner = panel?.querySelector(".mangosteen-panel-inner");
            if (!panel || !inner) return false;
            return Math.abs(panel.getBoundingClientRect().width - inner.getBoundingClientRect().width) < 2;
          },
          { timeout: 10_000 },
        );
        await page.$eval('[data-testid="scratch-html-tab-source"]', (el) => {
          el.scrollIntoView({ block: "center", inline: "center" });
        });
        await page.click('[data-testid="scratch-html-tab-source"]');
        await page.waitForSelector('[data-testid="scratch-file-preview"] pre', { timeout: 5_000 });
        const rightText = await page.$eval('[data-testid="scratch-file-preview"]', (el) => el.textContent ?? "");
        expect(rightText).toContain("Mangosteen 原型");

        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    } finally {
      if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 60_000);
});
