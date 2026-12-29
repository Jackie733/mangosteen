import { mockCodexHarness } from "../mock_harness.ts";
import { describe, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HTTPResponse, Page } from "puppeteer-core";
import {
  appendTaskMessage,
  createTask,
  createTaskWorktree,
  getTaskDiff,
  initProject,
  recordTaskChecks,
  recordTaskDelivery,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import type { HarnessInfo } from "../../src/hub/types.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness, makeSiblingGitRepo, sampleComposerMotion, samplePanelMotion, waitForPanelWidth } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen v7 Browser E2E — Workspace Core & Settings", () => {
  runTest("loads minimal v7 UI, runs conversational turn, opens collapsed right Diff panel, and merges to main", async () => {
    let editedWorktree = "";
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "V7Demo",
      automation: { autoCheck: false, autoHeal: false },
    });

    const mockDriver: HarnessRunDriver = {
      id: "mock",
      canHandle: () => true,
      resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
      capabilities: () => ({ steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true }),
      attach: (_child, options) => {
        const done = (async () => {
          options.onTraceEvent({
            type: "tool.start",
            turnIndex: 1,
            callId: "c1",
            toolName: "edit_file",
            category: "write",
            summary: "编辑 hello.ts",
            filesTouched: ["hello.ts"],
          });
          if (!options.onApprovalRequest({ protocol: "acp", kind: "file_write" })) {
            options.onReplyText("无法写入 hello.ts。");
            return { exitCode: 1 };
          }
          fs.writeFileSync(path.join(options.cwd, "hello.ts"), "export const greeting = 'v7';\n", "utf8");
          editedWorktree = options.cwd;
          options.onTraceEvent({
            type: "tool.end",
            turnIndex: 1,
            callId: "c1",
            toolName: "edit_file",
            category: "write",
            summary: "编辑 hello.ts",
            filesTouched: ["hello.ts"],
          });
          options.onReplyText("已把 `greeting` 升级为 `v7` 啦。");
          return { exitCode: 0 };
        })();
        return {
          driverId: "mock",
          capabilities: { steerMode: "native_mid_turn", tokenStreaming: true, nativeResume: true },
          done,
          cancel: () => {},
          steer: async () => ({ accepted: true, mode: "native_mid_turn" as const }),
          flush: () => {},
          readReplyTail: () => "",
        };
      },
    };

    const executor = new HubExecutor({ initialHarnesses: [mockCodexHarness()], driverRegistry: new RunDriverRegistry([mockDriver]) });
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
    try {
      const page: Page = await browser.newPage();
      await page.evaluateOnNewDocument(() => {
        window.localStorage.setItem("mgs.shellPreference.v1", "desktop");
      });
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => { pageErrors.push(err instanceof Error ? err.message : String(err)); });

      await page.goto(server.url, { waitUntil: "networkidle0" });

      // 1. Minimal v7 shell mounts cleanly, right panel is CLOSED by default!
      await page.waitForSelector('[data-testid="mgs-sidebar"]');
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await page.waitForSelector('[data-testid="composer-input"]');
      // 新建会话：直接以当前项目名锚定，无欢迎语，composer 在舞台中央（不是贴底）。
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="new-task-canvas"]')?.textContent ?? "").includes("V7Demo"),
        { timeout: 5_000 },
      );
      const canvasText = await page.$eval('[data-testid="new-task-canvas"]', (el: Element) => el.textContent ?? "");
      expect(canvasText).toContain("V7Demo");
      expect(canvasText).not.toContain("开始一个新任务");
      expect(canvasText).not.toContain("沙箱");
      const composerCentered = await page.evaluate(() => {
        const stage = document.querySelector('[data-testid="mgs-center-stage"]');
        const composer = document.querySelector('[data-testid="mgs-composer"]');
        if (!stage || !composer) return false;
        const stageRect = stage.getBoundingClientRect();
        const composerRect = composer.getBoundingClientRect();
        const stageCenter = stageRect.top + 48 + (stageRect.height - 48) / 2;
        return Math.abs(composerRect.top + composerRect.height / 2 - stageCenter) < 16;
      });
      expect(composerCentered).toBe(true);
      expect(await page.$('[data-testid="composer-perm-btn"]')).toBeNull();
      expect(await page.$eval("#mgs-right-panel", (panel) => [panel.hasAttribute("inert"), panel.getBoundingClientRect().width]))
        .toEqual([true, 0]);

      // Composer shows current project/directory and toggles worktree between "Worktree" and the main branch name.
      await page.waitForSelector('[data-testid="composer-project-indicator"]');
      const projectIndicator = await page.$eval('[data-testid="composer-project-indicator"]', (el: Element) => ({
        text: el.textContent?.trim() ?? "",
        title: el.getAttribute("title") ?? "",
      }));
      expect(projectIndicator.text).toBe("V7Demo");
      expect(projectIndicator.title).toContain(repoRoot);

      const worktreeToggleSelector = '[data-testid="composer-worktree-toggle"]';
      await page.waitForSelector(worktreeToggleSelector);
      expect(await page.$eval(worktreeToggleSelector, (el: Element) => el.textContent?.trim() ?? "")).toContain("工作区");
      expect(await page.$eval(worktreeToggleSelector, (el: Element) => el.getAttribute("data-branch-mode"))).toBe("spawn");

      // Open Branch & Workspace Mode Picker Popover and test switching between main_dir and spawn modes.
      await page.click(worktreeToggleSelector);
      await page.waitForSelector('[data-testid="branch-workspace-popover"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="branch-mode-main_dir"]');
      await page.waitForFunction(
        (sel: string) => document.querySelector(sel)?.getAttribute("data-branch-mode") === "main_dir",
        {},
        worktreeToggleSelector,
      );
      expect(await page.$eval(worktreeToggleSelector, (el: Element) => el.textContent?.trim() ?? "")).toContain("main");

      // Switch back to spawn (Worktree) mode and close popover.
      await page.click('[data-testid="branch-mode-spawn"]');
      await page.waitForFunction(
        (sel: string) => document.querySelector(sel)?.getAttribute("data-branch-mode") === "spawn",
        {},
        worktreeToggleSelector,
      );
      await page.keyboard.press("Escape");

      // 2. Test slash command autocomplete menu
      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "/rev");
      await page.waitForSelector('[data-testid="composer-slash-menu"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");

      // 3. Send real conversational prompt -> creates task + worktree + executes mock driver
      await page.type('[data-testid="composer-input"]', "把 greeting 改成 v7");
      const sendMotion = await sampleComposerMotion(page, () => page.click('[data-testid="composer-send-btn"]'));
      expect(sendMotion.end).toBeGreaterThan(sendMotion.start);

      // Wait for assistant message to appear in borderless document feed
      await page.waitForSelector('[data-testid="message-feed"]', { timeout: 10_000 });
      // 发送首条消息后 composer 已从中央平滑落到底部（FLIP 过渡结束后贴底于舞台纸面卡片）。
      await page.waitForFunction(
        () => {
          const stage = document.querySelector('[data-testid="mgs-center-stage"]');
          const composer = document.querySelector('[data-testid="mgs-composer"]');
          if (!stage || !composer) return false;
          return Math.abs(stage.getBoundingClientRect().bottom - composer.getBoundingClientRect().bottom) < 32;
        },
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("升级为"),
        { timeout: 10_000 },
      );

      // Compact folded step summary line should appear!
      const feedText = await page.$eval('[data-testid="message-feed"]', (el: Element) => el.textContent ?? "");
      expect(feedText).toContain("编辑 hello.ts");
      const taskProjectIndicator = await page.$eval('[data-testid="composer-project-indicator"]', (el: Element) => ({
        text: el.textContent?.trim() ?? "",
        title: el.getAttribute("title") ?? "",
      }));
      expect(taskProjectIndicator.text).toBe("V7Demo");
      expect(taskProjectIndicator.title).toContain(repoRoot);
      expect(taskProjectIndicator.title).toContain(editedWorktree);

      // Existing tasks can still reference Worktree files from the keyboard, without a toolbar button.
      expect(await page.$('[data-testid="mgs-composer"] button[title="引用 Worktree 文件 (@)"]')).toBeNull();
      await page.type('[data-testid="composer-input"]', "@hello");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-mention-menu"] button')?.textContent === "hello.ts",
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector('[data-testid="composer-dock"]')?.textContent?.includes("hello.ts"));

      // The first toolbar button still opens the local file chooser and uploads the selected file.
      const uploadButton = '[data-slot="composer-action-group"][data-align="start"] > button:first-of-type[aria-label="添加附件"]';
      const localFile = path.join(path.dirname(repoRoot), "attachment.txt");
      fs.writeFileSync(localFile, "Local attachment\n");
      const [chooser] = await Promise.all([page.waitForFileChooser(), page.click(uploadButton)]);
      await chooser.accept([localFile]);
      await page.waitForFunction(() => document.querySelector('[data-testid="composer-dock"]')?.textContent?.includes("attachment.txt"));

      // Image attachments render a real thumbnail in the dock and open an in-page lightbox.
      const localImage = path.join(path.dirname(repoRoot), "preview.png");
      fs.writeFileSync(
        localImage,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      const [imageChooser] = await Promise.all([page.waitForFileChooser(), page.click(uploadButton)]);
      await imageChooser.accept([localImage]);
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="composer-dock"] [data-testid="attachment-image"] img');
        return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
      });
      await page.click('[data-testid="composer-dock"] [data-testid="attachment-image"]');
      await page.waitForSelector('[data-testid="attachment-lightbox"] img', { visible: true });
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="attachment-lightbox"] img');
        return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
      });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="attachment-lightbox"]', { hidden: true });

      // Sent messages keep the image preview above the user message bubble in the conversation feed.
      await page.type('[data-testid="composer-input"]', "看一下这张预览图");
      await page.click('[data-testid="composer-send-btn"]');
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="message-feed"] [data-testid="attachment-image"] img');
        return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
      });
      const imageAboveMessage = await page.evaluate(() => {
        const imgBtn = document.querySelector('[data-testid="message-feed"] [data-testid="attachment-image"]');
        const msgRow = imgBtn?.closest('[data-testid^="msg-user-"]');
        const bubble = msgRow?.querySelector(".rounded-2xl");
        if (!imgBtn || !bubble) return false;
        return imgBtn.getBoundingClientRect().bottom <= bubble.getBoundingClientRect().top;
      });
      expect(imageAboveMessage).toBe(true);
      // Wait for Turn 2 (triggered by the optimistic image message above) to finish its WIP checkpoint
      // before seeding untracked files into the worktree for Diff inspection.
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid^="msg-assistant-msg-"]').length >= 2 &&
          !document.querySelector('[data-testid="live-run-stream"]'),
        { timeout: 10_000 },
      );
      const worktreePath = { cwd: editedWorktree };
      const longFile = path.join(editedWorktree, "zz docs", "中文 file.md");
      fs.writeFileSync(path.join(editedWorktree, "a-binary.dat"), Buffer.from([0, 1, 2]));
      fs.writeFileSync(path.join(editedWorktree, "b-omitted.txt"), "x".repeat(65 * 1024));
      fs.mkdirSync(path.join(editedWorktree, "notes"));
      for (let i = 0; i < 32; i++) {
        fs.writeFileSync(path.join(editedWorktree, "notes", `change-${String(i).padStart(2, "0")}.txt`), `Change ${i}\n`);
      }
      fs.mkdirSync(path.dirname(longFile));
      fs.writeFileSync(longFile, `${"long line ".repeat(100)}\n${"more lines\n".repeat(80)}`);

      // Open the right panel and track its moving boundary with the conversation.
      await page.setViewport({ width: 2000, height: 900 });
      const center = '[data-testid="mgs-center-stage"]';
      const half = (await page.$eval(center, (main) => main.getBoundingClientRect().width)) / 2;
      const rightToggle = '[data-testid="toggle-right-panel-btn"]';
      const opening = await samplePanelMotion(page, "mgs-right-panel", () => page.click('[data-testid="header-diff-pill"]'));
      expect(opening.width).toBeGreaterThan(0);
      expect(opening.width).toBeLessThan(half);
      expect(opening.contentWidth).toBe(half);
      expect(opening.gap).toBeCloseTo(0, 1);
      await waitForPanelWidth(page, "mgs-right-panel", half);
      expect(await page.$eval(center, (main) => main.getBoundingClientRect().width)).toBe(half);
      const nav = '[data-testid="task-diff-nav"]';
      const picker = '[data-testid="task-diff-picker"]';
      const patch = '[data-testid="task-diff-patch"]';
      const selected = '[data-testid="task-diff-selected"]';
      const refresh = '#mgs-right-panel button[aria-label="刷新 Diff"]';
      await page.waitForSelector(`${nav} button[aria-label="hello.ts"][aria-current="true"]`, { visible: true });
      expect(await page.$eval('[data-testid="task-diff"]', (view) => {
        const list = view.querySelector("nav")!.getBoundingClientRect();
        const detail = view.querySelector("section")!.getBoundingClientRect();
        return [list.right === detail.left, list.top === detail.top, list.height === detail.height];
      })).toEqual([true, true, true]);
      expect(await page.$eval(`${patch} [data-kind="add"]`, (row) => Array.from(row.children, (el) => el.textContent)))
        .toEqual(["", "1", "+", "export const greeting = 'v7';"]);
      const patchContains = (text: string) =>
        page.waitForFunction((selector, value) => document.querySelector(selector)?.textContent?.includes(value), {}, patch, text);
      await page.waitForSelector(`${nav} button[aria-label="a-binary.dat"]`, { visible: true, timeout: 10_000 });
      await page.click(`${nav} button[aria-label="a-binary.dat"]`);
      await patchContains("二进制文件");
      await page.click(`${nav} button[aria-label="b-omitted.txt"]`);
      await patchContains("文件内容已省略");
      const fileListScroll = `${nav} ul`;
      await page.$eval(fileListScroll, (list) => { list.scrollTop = 100; });
      await page.click(`${nav} button[aria-label="notes/change-06.txt"]`);
      await patchContains("Change 6");
      expect(await page.$eval(fileListScroll, (list) => list.scrollTop)).toBe(100);

      const separator = "#mgs-right-panel [role=separator]";
      const grip = await page.waitForSelector(separator, { visible: true });
      const workspaceWidth2000 = half * 2;
      const maxCap2000 = Math.floor(Math.min(workspaceWidth2000 * 0.68, workspaceWidth2000 - 420));
      const shrink = half - 720;
      const bounds = (await grip!.boundingBox())!;
      const x = bounds.x + bounds.width / 2;
      const y = bounds.y + bounds.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      // Pointer capture keeps resizing after the pointer leaves the handle and reaches either limit (360px–68cqw).
      await page.mouse.move(x + shrink, y);
      await waitForPanelWidth(page, "mgs-right-panel", 720);
      await page.mouse.move(x - 600, y);
      await waitForPanelWidth(page, "mgs-right-panel", maxCap2000);
      expect(await page.$eval(center, (main) => main.getBoundingClientRect().width)).toBeGreaterThanOrEqual(420);
      await page.mouse.move(x + half - 320, y);
      await waitForPanelWidth(page, "mgs-right-panel", 360);
      await page.waitForSelector(picker, { visible: true });
      await page.waitForSelector(nav, { hidden: true });
      await page.mouse.move(x + shrink, y);
      await page.mouse.up();
      await waitForPanelWidth(page, "mgs-right-panel", 720);
      await page.keyboard.press("ArrowLeft");
      await waitForPanelWidth(page, "mgs-right-panel", 736);
      await page.keyboard.press("ArrowRight");
      await waitForPanelWidth(page, "mgs-right-panel", 720);

      const closing = await samplePanelMotion(page, "mgs-right-panel", () =>
        page.click(rightToggle),
      );
      expect(closing.width).toBeGreaterThan(0);
      expect(closing.width).toBeLessThan(720);
      expect(closing.contentWidth).toBe(720);
      expect(closing.gap).toBeCloseTo(0, 1);
      await waitForPanelWidth(page, "mgs-right-panel", 0);
      expect(await page.$eval(rightToggle, (button: Element) => document.activeElement === button)).toBe(true);
      await page.keyboard.press("Enter");
      await waitForPanelWidth(page, "mgs-right-panel", 720);

      // The compact layout overlays the conversation and leaves it at its available width.
      await page.setViewport({ width: 640, height: 900 });
      await waitForPanelWidth(page, "mgs-right-panel", 592);
      expect(await page.$eval(center, (main) => main.getBoundingClientRect().right))
        .toBe(640);
      await page.click(picker);
      const popup = '[data-slot="popover-popup"]';
      const search = `${popup} input[aria-label="搜索变更文件"]`;
      await page.waitForFunction((selector) => document.activeElement?.matches(selector), {}, search);
      await page.type(search, "中文");
      await page.keyboard.press("Enter");
      await page.waitForSelector(search, { hidden: true });
      await patchContains("long line");
      expect(await page.$eval(patch, (pane) => pane.scrollWidth > pane.clientWidth && pane.scrollHeight > pane.clientHeight))
        .toBe(true);
      await page.click('#mgs-right-panel button[aria-label="自动换行"]');
      expect(await page.$eval(patch, (pane) => pane.scrollWidth === pane.clientWidth)).toBe(true);
      await page.$eval(patch, (pane) => { pane.scrollTop = 220; });
      await page.click('#mgs-right-panel button[aria-label="上一个文件"]');
      await patchContains("Change 31");
      expect(await page.$eval(patch, (pane) => pane.scrollTop)).toBe(0);
      await page.click('#mgs-right-panel button[aria-label="下一个文件"]');
      fs.appendFileSync(longFile, "after refresh\n");
      await page.click(refresh);
      await patchContains("after refresh");
      expect(await page.$eval(`${selected} [title]`, (name) => name.getAttribute("title"))).toBe("zz docs/中文 file.md");
      await page.click('#mgs-right-panel button[aria-label="引用该文件到输入框"]');
      await page.waitForFunction(() => document.querySelector('[data-testid="composer-dock"]')?.textContent?.includes("中文 file.md"));
      fs.unlinkSync(longFile);
      await page.click(refresh);
      await patchContains("greeting = 'v7'");
      const overLimit = "y-over-limit.txt";
      fs.writeFileSync(path.join(editedWorktree, overLimit), `${"x".repeat(180)}\n`.repeat(3000));
      execFileSync("git", ["add", "--", overLimit], worktreePath);
      await page.click(refresh);
      await page.waitForFunction(() => document.querySelector('[data-testid="task-diff"]')?.textContent?.includes("Diff 已截断"));
      await page.click(picker);
      await page.waitForSelector(search, { visible: true });
      await page.type(search, "change-00");
      await page.keyboard.press("Enter");
      await patchContains("补丁因截断未包含");
      execFileSync("git", ["restore", "--staged", "--", overLimit], worktreePath);
      fs.unlinkSync(path.join(editedWorktree, overLimit));
      await page.click(refresh);
      await patchContains("Change 0");
      await page.setViewport({ width: 1441, height: 900 });
      const wsWidth1441 = await page.$eval(".mangosteen-workspace", (el) => el.clientWidth);
      const maxCap1441 = Math.max(360, Math.floor(Math.min(wsWidth1441 * 0.68, wsWidth1441 - 420)));
      await waitForPanelWidth(page, "mgs-right-panel", 720);
      expect(await page.$eval(center, (main) => main.getBoundingClientRect().width)).toBeGreaterThanOrEqual(420);
      await page.focus(separator);
      await page.keyboard.press("Home");
      await waitForPanelWidth(page, "mgs-right-panel", 360);
      await page.keyboard.press("End");
      await waitForPanelWidth(page, "mgs-right-panel", maxCap1441);
      expect(Number(await page.$eval(separator, (grip) => grip.getAttribute("aria-valuenow")))).toBeCloseTo(maxCap1441, 0);
      // Double-click resize handle resets panel width to 48% of workspace.
      const sepBox1441 = (await (await page.$(separator))!.boundingBox())!;
      await page.mouse.click(sepBox1441.x + sepBox1441.width / 2, sepBox1441.y + sepBox1441.height / 2, { count: 2 });
      const target48 = Math.round(wsWidth1441 * 0.48);
      await waitForPanelWidth(page, "mgs-right-panel", target48);
      await page.click('[data-testid="sidebar-collapse-btn"]');
      const wsWidthCollapsed = await page.$eval(".mangosteen-workspace", (el) => el.clientWidth);
      await page.focus(separator);
      await page.keyboard.press("End");
      const maxCapCollapsed = Math.max(360, Math.floor(Math.min(wsWidthCollapsed * 0.68, wsWidthCollapsed - 420)));
      await waitForPanelWidth(page, "mgs-right-panel", maxCapCollapsed);
      expect(await page.$eval(center, (main) => main.getBoundingClientRect().width)).toBeGreaterThanOrEqual(420);

      // Merge to main via the reopened panel.
      await page.click('[data-testid="task-diff-delivery"]');
      const checkpointTrigger = '[data-slot="menu-sub-trigger"]';
      await page.waitForSelector(checkpointTrigger, { visible: true });
      await page.hover(checkpointTrigger);
      const checkpoint = '[data-slot="menu-sub-content"] [role="menuitem"]';
      await page.waitForSelector(checkpoint, { visible: true });
      await page.click(checkpoint);
      await page.waitForFunction(() => document.querySelector('[role="alertdialog"]')?.textContent?.includes("确认回滚"));
      await page.keyboard.press("Escape");
      await page.waitForSelector('[role="alertdialog"]', { hidden: true });
      await page.click('[data-testid="task-diff-delivery"]');
      await page.waitForSelector('[data-testid="deliver-merge-open-btn"]');
      await page.click('[data-testid="deliver-merge-open-btn"]');
      await page.waitForSelector('[data-testid="deliver-confirm-btn"]');
      // Opening the dialog must not call the model: fields hold the deterministic
      // fallback and generation stays behind the manual button.
      await page.waitForSelector('[data-testid="delivery-generate-btn"]', { visible: true });
      await page.waitForSelector('[data-testid="delivery-summarizer-select-trigger"]', { visible: true });
      expect(await page.$eval('[data-testid="delivery-subject-input"]', (el) => (el as HTMLInputElement).value.length)).toBeGreaterThan(0);
      expect(await page.$eval('[data-testid="delivery-body-input"]', (el) => (el as HTMLTextAreaElement).value)).toContain("hello.ts");
      expect(await page.$eval('[data-testid="delivery-generate-btn"]', (el) => el.textContent)).toContain("生成提交文本");
      await page.click('[data-testid="delivery-generate-btn"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="delivery-generate-btn"]')?.textContent?.includes("重新生成"),
        { timeout: 10_000 },
      );
      await page.click('[data-testid="deliver-confirm-btn"]');

      // Verify code actually landed on main!
      await page.waitForFunction(
        () => document.body.innerText.includes("已合入本地 main 并清理 Worktree"),
        { timeout: 10_000 },
      );
      expect(fs.readFileSync(path.join(repoRoot, "hello.ts"), "utf8")).toContain("greeting = 'v7'");
      // Persisted local delivery receipt appears in the quiet 48px Header (no stacked TaskDeliveryBar when push did not fail)
      // and expands with full branch + short hash inside TaskControlPopover.
      const landedShortHash = execFileSync("git", ["-C", repoRoot, "rev-parse", "--short=8", "HEAD"], {
        encoding: "utf8",
      }).trim();
      await page.waitForSelector('[data-testid="delivery-bar-receipt"][data-delivery-kind="delivered_local"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();
      const receiptText = await page.$eval('[data-testid="delivery-bar-receipt"]', (el) => el.textContent ?? "");
      expect(receiptText).toContain("已合入本地主干");
      expect(receiptText).toContain("main");
      expect(receiptText).toContain(landedShortHash);
      await page.click('[data-testid="header-delivery-trigger"]');
      await page.waitForSelector('[data-testid="popover-delivery-receipt"]', { visible: true, timeout: 5_000 });
      const popoverReceiptText = await page.$eval('[data-testid="popover-delivery-receipt"]', (el) => el.textContent ?? "");
      expect(popoverReceiptText).toContain("已合入本地主干");
      expect(popoverReceiptText).toContain("main");
      expect(popoverReceiptText).toContain(landedShortHash);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("opens coss AddProject and Settings dialogs in Hub mode without crashing", async () => {
    const repoRoot = makeTempGitRepo();
    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex",
          executable: "codex",
          defaultModel: "gpt-6.2-sol",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          models: [
            {
              id: "gpt-6.2-sol",
              label: "GPT-6.2-Sol",
              tier: "sota",
              source: "detected",
              supportedEfforts: ["low", "medium", "high", "xhigh"],
              defaultEffort: "medium",
            },
            {
              id: "gpt-6.1-terra",
              label: "GPT-6.1 Terra",
              tier: "balanced",
              source: "detected",
              supportedEfforts: ["low", "medium", "high"],
            },
          ],
        },
        {
          id: "agy",
          label: "Antigravity",
          executable: "agy",
          defaultModel: "gemini-4-neon",
          detectedAt: Date.now(),
          installed: true,
          subscription: "CLI",
          models: [
            {
              id: "gemini-4-neon",
              label: "Gemini 4 Neon",
              tier: "sota",
              source: "detected",
              supportedEfforts: ["low", "medium", "high", "xhigh"],
              defaultEffort: "high",
            },
          ],
        },
      ],
    });
    const server = await startMangosteenServer({
      root: repoRoot,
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
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="mgs-sidebar"]');
      // Verify minimal sidebar (no top segmented filter, bottom closed archive toggle + Composer mounted)
      expect(await page.$('[data-testid="mgs-sidebar"] [data-slot="segmented-control"]')).toBeNull();
      expect(await page.$('[data-testid="sidebar-filter-closed"]')).not.toBeNull();
      expect(await page.$('[data-slot="composer"]')).not.toBeNull();

      // 1. Click Add Local Project button -> opens coss Dialog & loads /api/fs/browse cleanly
      await page.click('[data-testid="sidebar-add-project-btn"]');
      await page.waitForSelector('[data-testid="add-project-modal"]');
      await page.waitForSelector('[data-testid="fs-browse-list"]');
      await page.waitForFunction(
        () => {
          const input = document.querySelector<HTMLInputElement>('[data-testid="add-project-path"]');
          return Boolean(input && input.value.trim().length > 0);
        },
        { timeout: 10_000 },
      );

      // Navigate to temp repoRoot and add it
      await page.$eval('[data-testid="add-project-path"]', (el: Element) => {
        const input = el as HTMLInputElement;
        input.focus();
        input.select();
      });
      await page.keyboard.press("Backspace");
      await page.type('[data-testid="add-project-path"]', repoRoot);
      await page.click('[data-testid="add-project-submit-btn"]');
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="add-project-modal"]'),
        { timeout: 10_000 },
      );

      // Bottom-left settings opens Global Settings with left-right sidebar nav (not project settings).
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]');
      expect(await page.$('[data-testid="global-settings-modal"] [data-testid="settings-sidebar-nav"]')).not.toBeNull();
      expect(await page.$('[data-testid="global-settings-modal"] [data-slot="tabs-list"]')).toBeNull();
      await page.click('[data-testid="global-settings-modal"] [data-testid="settings-nav-cli"]');
      await page.waitForSelector('[data-testid="global-pane-cli"]');
      // Feishu channel pane: saving a disabled config stores the secret without echoing it back.
      await page.click('[data-testid="global-settings-modal"] [data-testid="settings-nav-channels"]');
      await page.waitForSelector('[data-testid="feishu-settings"]');
      expect(await page.$eval('[data-testid="feishu-state"]', (el: Element) => el.textContent)).toBe("未启用");
      await page.type('[data-testid="feishu-app-id"]', "cli_browsertest1");
      await page.type('[data-testid="feishu-open-id"]', "ou_browserowner1");
      await page.type('[data-testid="feishu-app-secret"]', "browser-secret");
      // Switching sections keeps the unsaved draft, including the secret.
      await page.click('[data-testid="global-settings-modal"] [data-testid="settings-nav-cli"]');
      await page.waitForSelector('[data-testid="global-pane-cli"]');
      await page.click('[data-testid="global-settings-modal"] [data-testid="settings-nav-channels"]');
      expect(await page.$eval('[data-testid="feishu-app-secret"]', (el: Element) => (el as HTMLInputElement).value)).toBe("browser-secret");
      await page.click('[data-testid="feishu-save"]');
      await page.waitForFunction(
        () => document.querySelector<HTMLInputElement>('[data-testid="feishu-app-secret"]')?.value === ""
          && Boolean(document.querySelector<HTMLInputElement>('[data-testid="feishu-app-secret"]')?.placeholder.includes("•")),
        { timeout: 5_000 },
      );
      await page.click('[data-testid="global-settings-modal"] [data-testid="settings-nav-mcp"]');
      await page.waitForSelector('[data-testid="global-pane-mcp"]');
      await page.click('[data-testid="global-settings-modal"] [data-testid="settings-nav-workspace"]');
      await page.waitForSelector('[data-testid="global-pane-workspace"]');
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true });

      // Per-project settings opens via the project menu and uses left-right sidebar nav without legacy routing pickers.
      await page.click('[data-testid^="project-menu-btn-"]');
      await page.waitForSelector('[data-testid^="project-menu-settings-"]', { visible: true });
      await page.click('[data-testid^="project-menu-settings-"]');
      await page.waitForSelector('[data-testid="project-settings-modal"]');
      expect(await page.$('[data-testid="project-settings-modal"] [data-testid="settings-sidebar-nav"]')).not.toBeNull();
      expect(await page.$('[data-testid="project-settings-modal"] [data-testid="settings-nav-automation"]')).toBeNull();
      expect(await page.$('[data-testid="project-settings-modal"] [data-slot="tabs-list"]')).toBeNull();
      expect(await page.$('[data-testid="route-select-reviewer-trigger"]')).toBeNull();
      expect(await page.$('[data-testid="route-select-summarizer-trigger"]')).toBeNull();
      expect(await page.$$('[data-field="route-model-select"]')).toHaveLength(0);

      // Project Settings -> MCP pane: configure a vendor-neutral project MCP server (stored outside repo).
      await page.click('[data-testid="project-settings-modal"] [data-testid="settings-nav-mcp"]');
      await page.waitForSelector('[data-testid="project-pane-mcp"]');
      await page.click('[data-testid="mcp-add-btn"]');
      await page.waitForSelector('[data-testid="mcp-editor-form"]');
      await page.type('[data-testid="mcp-input-id"]', "demo-mcp");
      await page.type('[data-testid="mcp-input-name"]', "Demo MCP");
      await page.type('[data-testid="mcp-input-command"]', "npx");
      await page.type('[data-testid="mcp-input-args"]', "-y\n@example/mcp@latest");
      await page.click('[data-testid="mcp-editor-save-btn"]');
      await page.waitForSelector('[data-testid="mcp-item-demo-mcp"]');

      const [saved] = await Promise.all([
        page.waitForResponse(
          (res: HTTPResponse) => res.request().method() === "PATCH" && res.url().includes("/api/project"),
          { timeout: 5_000 },
        ),
        page.click('[data-testid="project-settings-save"]'),
      ]);
      expect(saved.status(), await saved.text()).toBe(200);
      await page.waitForSelector('[data-testid="project-settings-modal"]', { hidden: true });
      const savedDiskRaw = fs.readFileSync(path.join(repoRoot, ".mangosteen/project.json"), "utf8");
      const savedDisk = JSON.parse(savedDiskRaw);
      expect(savedDisk.routing).toBeUndefined();
      expect(savedDisk.automation).toBeUndefined();

      // The Composer lists concrete models directly.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-search"]');
      expect(await page.$('[data-testid="composer-model-shortcuts"]')).toBeNull();
      await page.type('[data-testid="composer-model-search"]', "gemini-4");
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      expect(
        await page.$eval(
          '[data-testid="composer-model-option-agy::gemini-4-neon"]',
          (element: Element) => element.querySelector("[data-vendor]")?.getAttribute("data-vendor"),
        ),
      ).toBe("google");
      await page.click('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-model-btn"]')?.textContent?.includes("agy/gemini-4-neon"),
        { timeout: 5_000 },
      );
      expect(
        await page.$eval(
          '[data-testid="composer-model-btn"]',
          (element: Element) => element.querySelector("[data-vendor]")?.getAttribute("data-vendor"),
        ),
      ).toBe("google");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("renders compact single-line task rows with tooltip diff stats, PR icon with stable hover height, and dismisses non-run attention banner", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot);
    const clean = await createTask(repoRoot, { title: "Clean task" });
    const changed = await createTask(repoRoot, { title: "Changed task" });
    const worktree = await createTaskWorktree(repoRoot, changed.id);
    fs.appendFileSync(path.join(worktree.path!, "hello.ts"), "export const anotherGreeting = 'hello';\n");
    await getTaskDiff(repoRoot, changed.id);

    const prTask = await createTask(repoRoot, { title: "PR linked task" });
    const prWt = await createTaskWorktree(repoRoot, prTask.id);
    fs.appendFileSync(path.join(prWt.path!, "hello.ts"), "export const prGreeting = 'pr';\n");
    const prDiff = await getTaskDiff(repoRoot, prTask.id);
    await recordTaskChecks(
      repoRoot,
      prTask.id,
      {
        id: "chk-pre-pr",
        ranAt: Date.now() - 2_000,
        codeTreeHash: prDiff.observation.fingerprint,
        allPassed: false,
        results: [],
      },
      prDiff.diffStats,
    );
    await recordTaskDelivery(
      repoRoot,
      prTask.id,
      {
        deliveredAt: Date.now(),
        mode: "pr",
        codeTreeHash: prDiff.observation.fingerprint,
        pr: {
          provider: "github",
          repo: "acme/demo",
          number: 88,
          url: "https://github.com/acme/demo/pull/88",
          title: "PR linked task",
          headBranch: prWt.branch!,
          baseBranch: "main",
          state: "open",
          lastSyncedAt: Date.now(),
        },
      },
      { closeTask: false, clearAttention: true },
    );

    const attentionPrTask = await createTask(repoRoot, { title: "Retained worktree PR" });
    await recordTaskDelivery(
      repoRoot,
      attentionPrTask.id,
      {
        deliveredAt: Date.now(),
        mode: "pr",
        pr: {
          provider: "github",
          repo: "acme/demo",
          number: 99,
          url: "https://github.com/acme/demo/pull/99",
          title: "Retained worktree PR",
          headBranch: "task/demo",
          baseBranch: "main",
          state: "merged",
          lastSyncedAt: Date.now(),
        },
      },
      { closeTask: false },
    );
    await updateTaskMeta(repoRoot, attentionPrTask.id, {
      attentionReason: "远端 PR #99 已合并，但本地 Worktree 仍有未提交改动，已保留工作区",
    });

    const server = await startMangosteenServer({
      root: repoRoot,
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
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        // Headless Chromium otherwise reports no hover-capable pointer.
        "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
      ],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      await page.goto(server.url, { waitUntil: "networkidle0" });

      for (const task of [clean, changed, prTask]) {
        const selector = `[data-testid="sidebar-task-${task.id}"]`;
        const row = (await page.waitForSelector(selector))!;
        const readRow = () =>
          row.evaluate((el: HTMLElement, tid: string) => {
            const prEl = el.querySelector<HTMLElement>(`[data-testid="sidebar-task-pr-${tid}"]`);
            const prVisible = Boolean(prEl && window.getComputedStyle(prEl).visibility !== "hidden");
            return {
              height: Math.round(el.getBoundingClientRect().height),
              showsInlineDiff: /\+\d+/.test(el.innerText),
              tooltip: el.getAttribute("title") ?? "",
              prVisible,
            };
          }, task.id);
        const idle = await readRow();
        expect(idle.height).toBeLessThanOrEqual(34);
        expect(idle.showsInlineDiff).toBe(false);
        expect(idle.prVisible).toBe(task === prTask);
        if (task === changed) {
          expect(idle.tooltip).toContain("待交付");
          expect(idle.tooltip).toContain("+1");
        }

        await row.hover();
        await page.waitForFunction((sel: string) => document.querySelector(sel)?.matches(":hover"), {}, selector);
        expect(await readRow()).toEqual({
          height: idle.height,
          showsInlineDiff: false,
          tooltip: idle.tooltip,
          prVisible: false,
        });
        await page.mouse.move(0, 0);
        await page.waitForFunction((sel: string) => !document.querySelector(sel)?.matches(":hover"), {}, selector);
        expect(await readRow()).toEqual(idle);
      }

      const changedTone = await page.$eval(
        `[data-testid="task-status-indicator-${changed.id}"]`,
        (el: Element) => el.getAttribute("data-status-tone"),
      );
      expect(changedTone).toBe("ready");

      // Pre-delivery failed checks on prTask must not light a red dot in the sidebar
      const prTone = await page.$eval(
        `[data-testid="task-status-indicator-${prTask.id}"]`,
        (el: Element) => el.getAttribute("data-status-tone"),
      );
      expect(prTone).toBe("idle");

      // Non-failedRun attentionReason shows dismissible banner and clears sidebar red dot on dismiss
      await page.waitForSelector(`[data-testid="task-status-indicator-${attentionPrTask.id}"][data-status-tone="error"]`);
      await page.click(`[data-testid="sidebar-task-${attentionPrTask.id}"]`);
      await page.waitForSelector('[data-testid="task-recovery-banner"][data-failure-category="attention"]');
      await page.waitForSelector('[data-testid="recovery-pr-link-btn"]');
      await page.click('[data-testid="recovery-dismiss-btn"]');
      await page.waitForSelector('[data-testid="task-recovery-banner"]', { hidden: true });
      await page.waitForSelector(`[data-testid="task-status-indicator-${attentionPrTask.id}"][data-status-tone="idle"]`);

      const changedRow = `[data-testid="sidebar-task-${changed.id}"]`;
      await page.hover(changedRow);
      await page.click(`${changedRow} button[aria-label="任务操作"]`);
      await page.waitForSelector('[role="menu"]', { visible: true });
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("keeps keyboard focus on the sidebar toggle button through collapse and re-expand", async () => {
    const repoRoot = makeTempGitRepo();
    const executor = new HubExecutor({ initialHarnesses: [] });
    const server = await startMangosteenServer({
      root: repoRoot,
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
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      page.on("pageerror", (err: Error) => pageErrors.push(err.message));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="mgs-sidebar"]');

      // Collapse via keyboard: focus stays locked on the same persistent button in AppTopBar with zero coordinate shift.
      await page.focus('[data-testid="sidebar-collapse-btn"]');
      const beforeRect = await page.$eval('[data-testid="sidebar-collapse-btn"]', (el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y };
      });
      const closing = await samplePanelMotion(page, "mgs-sidebar", () => page.keyboard.press("Enter"));
      expect(closing.width).toBeGreaterThan(0);
      expect(closing.width).toBeLessThan(closing.contentWidth);
      expect(closing.gap).toBeGreaterThanOrEqual(-1);
      expect(closing.gap).toBeLessThanOrEqual(8.5);
      await waitForPanelWidth(page, "mgs-sidebar", 0);
      await page.waitForFunction(
        () =>
          document.activeElement?.getAttribute("data-testid") === "sidebar-expand-btn" &&
          Boolean(document.activeElement?.closest('[data-testid="app-topbar"]')),
      );
      const afterRect = await page.$eval('[data-testid="sidebar-expand-btn"]', (el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y };
      });
      expect(Math.abs(afterRect.x - beforeRect.x)).toBeLessThan(1);
      expect(Math.abs(afterRect.y - beforeRect.y)).toBeLessThan(1);

      // Re-expand via keyboard: focus stays locked on the same persistent toggle inside AppTopBar.
      const opening = await samplePanelMotion(page, "mgs-sidebar", () => page.keyboard.press("Enter"));
      expect(opening.width).toBeGreaterThan(0);
      expect(opening.width).toBeLessThan(opening.contentWidth);
      expect(opening.contentWidth).toBe(closing.contentWidth);
      expect(opening.gap).toBeGreaterThanOrEqual(-1);
      expect(opening.gap).toBeLessThanOrEqual(8.5);
      await waitForPanelWidth(page, "mgs-sidebar", opening.contentWidth);
      await page.waitForFunction(
        () =>
          document.activeElement?.getAttribute("data-testid") === "sidebar-collapse-btn" &&
          Boolean(document.activeElement?.closest('[data-testid="app-topbar"]')),
      );

      await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      await page.keyboard.press("Enter");
      expect(await page.$eval("#mgs-sidebar", (panel: Element) => panel.getBoundingClientRect().width)).toBe(0);
      await page.keyboard.press("Enter");
      expect(await page.$eval("#mgs-sidebar", (panel: Element) => panel.getBoundingClientRect().width)).toBe(opening.contentWidth);

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("renders both projects before background model discovery finishes", async () => {
    const mangosteen = makeTempGitRepo();
    const reader = makeSiblingGitRepo(mangosteen, "reader");
    await initProject(mangosteen, { name: "Mangosteen" });
    await initProject(reader, { name: "Reader" });
    registerHubProject(mangosteen);
    registerHubProject(reader, { activate: false });

    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<HarnessInfo[]>();
    const executor = new HubExecutor({
      harnessProbe: () => {
        started.resolve();
        return pending.promise;
      },
    });
    const server = await startMangosteenServer({
      root: mangosteen,
      port: 0,
      writeDiscovery: false,
      hubMode: true,
      executor,
    });
    handles.push(server);
    try {
      await started.promise;
      const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
      const browser = await puppeteer.launch({
        executablePath: browserEnv!.chromePath,
        headless: browserEnv!.headless,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });
      try {
        const page = await browser.newPage();
        await page.goto(server.url, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(() => {
          const sidebar = document.getElementById("mgs-sidebar")?.innerText.toLowerCase() ?? "";
          return sidebar.includes("mangosteen") && sidebar.includes("reader");
        }, { timeout: 5000 });
      } finally {
        await browser.close();
      }
    } finally {
      pending.resolve([]);
    }
  }, 15_000);

  runTest("reloading on a task detail page preserves the current task, Hub project, and history navigation", async () => {
    const repoA = makeTempGitRepo();
    const repoB = makeSiblingGitRepo(repoA, "repo-b");
    await initProject(repoA, { name: "Reload Alpha" });
    await initProject(repoB, { name: "Reload Beta" });

    const taskA = await createTask(repoA, { title: "Alpha 刷新保留测试" });
    await appendTaskMessage(repoA, taskA.id, { role: "user", text: "Alpha 用户消息内容" });
    await appendTaskMessage(repoA, taskA.id, { role: "assistant", text: "Alpha 助手回复内容" });

    const taskB = await createTask(repoB, { title: "Beta 跨项目刷新测试" });
    await appendTaskMessage(repoB, taskB.id, { role: "user", text: "Beta 用户消息内容" });
    await appendTaskMessage(repoB, taskB.id, { role: "assistant", text: "Beta 助手回复内容" });

    const projectA = registerHubProject(repoA, { name: "Reload Alpha", activate: true }).project;
    const projectB = registerHubProject(repoB, { name: "Reload Beta", activate: false }).project;

    const executor = new HubExecutor({
      initialHarnesses: [],
    });
    const server = await startMangosteenServer({
      root: repoA,
      hubMode: true,
      port: 0,
      writeDiscovery: false,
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
    const page: Page = await browser.newPage();
    try {
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      // 1. Open root URL -> blank canvas on default project A; Composer exposes multi-project switcher.
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]');
      await page.waitForSelector('[data-testid="composer-project-btn"]');
      expect(await page.$eval('[data-testid="composer-project-btn"]', (el: Element) => el.textContent?.trim() ?? "")).toContain("Reload Alpha");
      await page.click('[data-testid="composer-project-btn"]');
      await page.waitForSelector(`[data-testid="composer-project-option-${projectB.id}"]`);
      expect(
        await page.$eval(`[data-testid="composer-project-option-${projectB.id}"]`, (el: Element) => el.textContent ?? ""),
      ).toContain(repoB);
      await page.click(`[data-testid="composer-project-option-${projectB.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="composer-project-btn"]')?.textContent ?? "").includes("Reload Beta"),
        { timeout: 10_000 },
      );
      expect(new URL(page.url()).searchParams.get("project")).toBe(projectB.id);
      await page.click('[data-testid="composer-project-btn"]');
      await page.waitForSelector(`[data-testid="composer-project-option-${projectA.id}"]`);
      await page.click(`[data-testid="composer-project-option-${projectA.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="composer-project-btn"]')?.textContent ?? "").includes("Reload Alpha"),
        { timeout: 10_000 },
      );

      // 2. Select task in non-default project B -> URL tracks both project and task.
      await page.waitForSelector(`[data-testid="sidebar-task-${taskB.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskB.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Beta 助手回复内容"),
        { timeout: 10_000 },
      );
      expect(await page.$eval('[data-testid="composer-project-indicator"]', (el: Element) => el.textContent?.trim() ?? "")).toBe("Reload Beta");
      const urlBeforeReload = new URL(page.url());
      expect(urlBeforeReload.searchParams.get("project")).toBe(projectB.id);
      expect(urlBeforeReload.searchParams.get("task")).toBe(taskB.id);

      // 3. Reloading on task detail must keep task B content instead of resetting to new-task-canvas.
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Beta 助手回复内容"),
        { timeout: 10_000 },
      );
      expect(await page.$('[data-testid="new-task-canvas"]')).toBeNull();
      expect(await page.$eval("header", (el) => el.textContent ?? "")).toContain("Beta 跨项目刷新测试");

      // 4. Switch to task A, reload, then use browser Back/Forward to navigate between tasks.
      await page.waitForSelector(`[data-testid="sidebar-task-${taskA.id}"]`, { timeout: 10_000 });
      await page.click(`[data-testid="sidebar-task-${taskA.id}"]`);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Alpha 助手回复内容"),
        { timeout: 10_000 },
      );
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Alpha 助手回复内容"),
        { timeout: 10_000 },
      );

      await page.goBack();
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Beta 助手回复内容"),
        { timeout: 10_000 },
      );
      await page.goForward();
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="message-feed"]')?.textContent ?? "").includes("Alpha 助手回复内容"),
        { timeout: 10_000 },
      );

      // 5. Missing task id shows error state with a button to return to new task canvas; stale project id auto-recovers.
      await page.goto(`${server.url}/?project=${encodeURIComponent(projectA.id)}&task=task-nonexistent`, {
        waitUntil: "networkidle0",
      });
      await page.waitForSelector('[data-testid="task-detail-error"]', { timeout: 10_000 });
      await page.click('[data-testid="task-detail-reset-btn"]');
      await page.waitForSelector('[data-testid="new-task-canvas"]', { timeout: 10_000 });
      expect(new URL(page.url()).searchParams.get("task")).toBeNull();

      await page.goto(`${server.url}/?project=proj-removed&task=${encodeURIComponent(taskB.id)}`, {
        waitUntil: "networkidle0",
      });
      await page.waitForSelector('[data-testid="new-task-canvas"]', { timeout: 10_000 });
      const recoveredUrl = new URL(page.url());
      expect(recoveredUrl.searchParams.get("project")).toBe(projectA.id);
      expect(recoveredUrl.searchParams.get("task")).toBeNull();

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("manages visible models and disabled CLI/sub-providers from Global Settings and filters model pickers", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      automation: { autoCheck: false, autoHeal: false },
      checks: { commands: [] },
    });

    const mockHarnesses: HarnessInfo[] = [
      {
        id: "codex",
        label: "Codex CLI",
        subscription: "ChatGPT Plus",
        installed: true,
        executable: "/usr/local/bin/codex",
        defaultModel: "gpt-6.2-sol",
        detectedAt: Date.now(),
        models: [
          { id: "gpt-6.2-sol", provider: "openai-codex", tier: "sota", source: "detected" },
          { id: "gpt-6.1-terra", provider: "openai-codex", tier: "balanced", source: "detected", isLegacy: true },
        ],
      },
      {
        id: "agy",
        label: "Antigravity (agy)",
        subscription: "Google AI Pro",
        installed: true,
        executable: "/usr/local/bin/agy",
        defaultModel: "gemini-4-argon",
        detectedAt: Date.now(),
        models: [
          { id: "gemini-4-argon", provider: "google-antigravity", tier: "sota", source: "detected" },
        ],
      },
      {
        id: "acp",
        label: "Custom ACP",
        subscription: "Custom ACP",
        installed: true,
        executable: "/usr/local/bin/custom-acp",
        defaultModel: "anthropic/claude-opus-5-5",
        detectedAt: Date.now(),
        models: [
          { id: "anthropic/claude-opus-5-5", provider: "anthropic", tier: "sota", source: "detected" },
          { id: "deepseek/deepseek-v4-pro", provider: "deepseek", tier: "sota", source: "detected" },
        ],
      },
    ];

    const server = await startMangosteenServer({
      root: repoRoot,
      port: 0,
      hubMode: false,
      writeDiscovery: false,
      executor: new HubExecutor({
        initialHarnesses: mockHarnesses,
      }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();

    try {
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="composer-model-btn"]', { timeout: 10_000 });

      // 1. Open Composer model picker and jump directly into Global Settings -> CLI & Models via footer link.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-argon"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="composer-model-option-codex::gpt-6.1-terra"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="composer-model-option-acp::deepseek/deepseek-v4-pro"]', { timeout: 5_000 });
      await page.click('[data-testid="composer-model-manage-models"]');

      await page.waitForSelector('[data-testid="global-pane-cli"]', { timeout: 5_000 });

      // 2. Disable the entire agy CLI via its switch.
      await page.click('[data-testid="cli-toggle-agy"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="cli-summary-agy"]')?.textContent?.includes("已关闭"),
        { timeout: 5_000 },
      );

      // 3. Expand codex and uncheck gpt-6.1-terra (switches codex into allowlist mode automatically).
      await page.click('[data-testid="cli-expand-codex"]');
      await page.waitForSelector('[data-testid="cli-model-check-codex::gpt-6.1-terra"]', { timeout: 5_000 });
      await page.click('[data-testid="cli-model-check-codex::gpt-6.1-terra"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="cli-summary-codex"]')?.textContent?.includes("仅显示 1 / 2"),
        { timeout: 5_000 },
      );

      // 4. Expand multi-provider acp and disable its deepseek sub-provider.
      await page.click('[data-testid="cli-expand-acp"]');
      await page.waitForSelector('[data-testid="cli-provider-toggle-acp-deepseek"]', { timeout: 5_000 });
      await page.click('[data-testid="cli-provider-toggle-acp-deepseek"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="cli-summary-acp"]')?.textContent?.includes("1/2 Provider"),
        { timeout: 5_000 },
      );

      // 5. Save global preferences and verify persistence + immediate Composer filtering.
      const [saveRes] = await Promise.all([
        page.waitForResponse(
          (res: HTTPResponse) => res.request().method() === "PUT" && res.url().includes("/api/hub/preferences"),
          { timeout: 5_000 },
        ),
        page.click('[data-testid="global-settings-save"]'),
      ]);
      expect(saveRes.status()).toBe(200);
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true });

      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-option-codex::gpt-6.2-sol"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="composer-model-option-acp::anthropic/claude-opus-5-5"]', {
        timeout: 5_000,
      });
      expect(await page.$('[data-testid="composer-model-option-agy::gemini-4-argon"]')).toBeNull();
      expect(await page.$('[data-testid="composer-model-option-codex::gpt-6.1-terra"]')).toBeNull();
      expect(await page.$('[data-testid="composer-model-option-acp::deepseek/deepseek-v4-pro"]')).toBeNull();

      // 6. Re-open Global Settings via footer link, reset all, save, and verify models are restored.
      await page.click('[data-testid="composer-model-manage-models"]');
      await page.waitForSelector('[data-testid="cli-visibility-reset-all"]', { timeout: 5_000 });
      await page.click('[data-testid="cli-visibility-reset-all"]');
      await Promise.all([
        page.waitForResponse(
          (res: HTTPResponse) => res.request().method() === "PUT" && res.url().includes("/api/hub/preferences"),
          { timeout: 5_000 },
        ),
        page.click('[data-testid="global-settings-save"]'),
      ]);
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true });

      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-argon"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="composer-model-option-codex::gpt-6.1-terra"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="composer-model-option-acp::deepseek/deepseek-v4-pro"]', { timeout: 5_000 });

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("quick new task button in sidebar, collapsed header, and Mod+Shift+O default to the last selected project", async () => {
    const alphaRepo = makeTempGitRepo();
    const betaRepo = makeSiblingGitRepo(alphaRepo, "beta");
    await initProject(alphaRepo, { name: "Alpha" });
    await initProject(betaRepo, { name: "Beta" });
    registerHubProject(alphaRepo);
    registerHubProject(betaRepo, { activate: false });

    const taskAlpha = await createTask(alphaRepo, { title: "Alpha Existing Task" });
    await appendTaskMessage(alphaRepo, taskAlpha.id, { role: "user", text: "alpha message" });
    const taskBeta = await createTask(betaRepo, { title: "Beta Existing Task" });
    await appendTaskMessage(betaRepo, taskBeta.id, { role: "user", text: "beta message" });

    const server = await startMangosteenServer({
      root: alphaRepo,
      port: 0,
      hubMode: true,
      writeDiscovery: false,
      executor: new HubExecutor({ initialHarnesses: [] }),
    });
    handles.push(server);

    const puppeteer = (await import(browserEnv!.puppeteerPath)).default;
    const browser = await puppeteer.launch({
      executablePath: browserEnv!.chromePath,
      headless: browserEnv!.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const pageErrors: string[] = [];
    const page: Page = await browser.newPage();

    try {
      await page.setViewport({ width: 1360, height: 860 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="sidebar-new-task-btn"]', { timeout: 10_000 });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskAlpha.id}"]`, { timeout: 10_000 });
      await page.waitForSelector(`[data-testid="sidebar-task-${taskBeta.id}"]`, { timeout: 10_000 });

      // Initially targets the active Hub project (Alpha), without inline project badge, and header quick button is hidden while sidebar is open.
      expect(await page.$('[data-testid="header-new-task-btn"]')).toBeNull();
      expect(await page.$('[data-testid="sidebar-new-task-project"]')).toBeNull();
      expect(
        await page.$eval('[data-testid="sidebar-new-task-btn"]', (el) => el.getAttribute("title")),
      ).toContain("Alpha");

      // Select Beta's task, then use sidebar quick button -> creates blank canvas targeting Beta and focuses composer.
      await page.click(`[data-testid="sidebar-task-${taskBeta.id}"]`);
      await page.waitForFunction(
        () => document.querySelector('[data-testid="sidebar-new-task-btn"]')?.getAttribute("title")?.includes("Beta"),
        { timeout: 5_000 },
      );
      await page.click('[data-testid="sidebar-new-task-btn"]');
      await page.waitForSelector('[data-testid="new-task-canvas"]', { timeout: 5_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-project-btn"]')?.textContent?.includes("Beta"),
        { timeout: 5_000 },
      );
      await page.waitForFunction(() => document.activeElement?.id === "mgs-composer-input", { timeout: 5_000 });

      // Bottom-bar search button opens global search dialog; typing filters across projects and Enter navigates.
      await page.click('[data-testid="sidebar-search-btn"]');
      await page.waitForSelector('[data-testid="global-search-input"]', { visible: true, timeout: 5_000 });
      await page.type('[data-testid="global-search-input"]', "Alpha task");
      await page.waitForSelector(`[data-testid="global-search-task-${taskAlpha.id}"]`, { timeout: 5_000 });
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="global-search-dialog"]') === null,
        { timeout: 5_000 },
      );
      await page.waitForFunction(
        () => document.querySelector('[data-testid="new-task-canvas"]') === null,
        { timeout: 5_000 },
      );

      // Ctrl+K toggles global search dialog from anywhere.
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyK");
      await page.keyboard.up("Control");
      await page.waitForSelector('[data-testid="global-search-input"]', { visible: true, timeout: 5_000 });
      await page.keyboard.press("Escape");
      await page.waitForFunction(
        () => document.querySelector('[data-testid="global-search-dialog"]') === null,
        { timeout: 5_000 },
      );

      // Select Alpha's task, collapse sidebar -> header quick button appears with Alpha tooltip and launches Alpha canvas.
      await page.click(`[data-testid="sidebar-task-${taskAlpha.id}"]`);
      await page.waitForFunction(
        () => document.querySelector('[data-testid="new-task-canvas"]') === null,
        { timeout: 5_000 },
      );
      await page.click('[data-testid="sidebar-collapse-btn"]');
      await waitForPanelWidth(page, "mgs-sidebar", 0);
      await page.waitForSelector('[data-testid="header-new-task-btn"]', { visible: true, timeout: 5_000 });
      const headerTooltip = await page.$eval('[data-testid="header-new-task-btn"]', (el) => el.getAttribute("title"));
      expect(headerTooltip).toContain("Alpha");

      await page.click('[data-testid="header-new-task-btn"]');
      await page.waitForSelector('[data-testid="new-task-canvas"]', { timeout: 5_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-project-btn"]')?.textContent?.includes("Alpha"),
        { timeout: 5_000 },
      );
      await page.waitForFunction(() => document.activeElement?.id === "mgs-composer-input", { timeout: 5_000 });
      // Stays visible on the blank canvas so the header never shifts; clicking again keeps composer focused.
      expect(await page.$('[data-testid="header-new-task-btn"]')).not.toBeNull();
      await page.click('[data-testid="header-new-task-btn"]');
      await page.waitForFunction(() => document.activeElement?.id === "mgs-composer-input", { timeout: 5_000 });

      // Reopen sidebar, select Beta's task, collapse sidebar, and trigger Ctrl+Shift+O shortcut.
      await page.click('[data-testid="sidebar-expand-btn"]');
      await page.waitForFunction(
        () => (document.getElementById("mgs-sidebar")?.getBoundingClientRect().width ?? 0) > 200,
        { timeout: 5_000 },
      );
      await page.click(`[data-testid="sidebar-task-${taskBeta.id}"]`);
      await page.waitForFunction(
        () => document.querySelector('[data-testid="new-task-canvas"]') === null,
        { timeout: 5_000 },
      );
      await page.click('[data-testid="sidebar-collapse-btn"]');
      await waitForPanelWidth(page, "mgs-sidebar", 0);

      await page.keyboard.down("Control");
      await page.keyboard.down("Shift");
      await page.keyboard.press("KeyO");
      await page.keyboard.up("Shift");
      await page.keyboard.up("Control");

      await page.waitForSelector('[data-testid="new-task-canvas"]', { timeout: 5_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-project-btn"]')?.textContent?.includes("Beta"),
        { timeout: 5_000 },
      );
      await page.waitForFunction(() => document.activeElement?.id === "mgs-composer-input", { timeout: 5_000 });

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  runTest("updates Composer slash command menu dynamically when switching between Codex and AGY", async () => {
    const repoRoot = makeTempGitRepo();
    initProject(repoRoot, { name: "SlashMenuHarnessDemo" });

    const executor = new HubExecutor({
      initialHarnesses: [
        {
          id: "codex",
          label: "Codex CLI",
          subscription: "ChatGPT Plus",
          installed: true,
          executable: "/usr/bin/codex",
          models: [{ id: "gpt-5.4", tier: "sota", source: "detected" }],
          defaultModel: "gpt-5.4",
          detectedAt: Date.now(),
        },
        {
          id: "agy",
          label: "Antigravity (agy)",
          subscription: "Google AI Pro / AGY",
          installed: true,
          executable: "/usr/bin/agy",
          models: [{ id: "gemini-4-neon", tier: "sota", source: "detected" }],
          defaultModel: "gemini-4-neon",
          detectedAt: Date.now(),
          slashCommands: [
            { name: "goal", description: "持续执行直到目标完成", source: "runtime" },
            { name: "usage", description: "查看当前会话用量与账号配额", source: "runtime" },
            { name: "swarm", description: "多代理协作编排", source: "runtime" },
            { name: "schedule", description: "定时或周期执行任务", source: "runtime" },
          ],
        },
      ],
    });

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
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="composer-input"]');
      await page.waitForSelector('[data-testid="composer-model-btn"]');

      // Default harness is Codex: slash menu shows core commands without AGY-native commands.
      await page.click('[data-testid="composer-input"]');
      await page.type('[data-testid="composer-input"]', "/");
      await page.waitForSelector('[data-testid="composer-slash-menu"]');
      const codexSlashText = await page.$eval('[data-testid="composer-slash-menu"]', (el) => el.textContent ?? "");
      expect(codexSlashText).toContain("/plan");
      expect(codexSlashText).toContain("/compact");
      expect(codexSlashText).not.toContain("/goal");
      expect(codexSlashText).not.toContain("/usage");

      // Switch active model to AGY: menu immediately reflects AGY native commands including /swarm & /schedule.
      await page.click('[data-testid="composer-model-btn"]');
      await page.waitForSelector('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.click('[data-testid="composer-model-option-agy::gemini-4-neon"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="composer-model-btn"]')?.textContent?.includes("agy/gemini-4-neon"),
        { timeout: 5_000 },
      );

      await page.waitForFunction(
        () => (document.querySelector('[data-testid="composer-slash-menu"]')?.textContent ?? "").includes("/goal"),
        { timeout: 5_000 },
      );
      const agySlashText = await page.$eval('[data-testid="composer-slash-menu"]', (el) => el.textContent ?? "");
      expect(agySlashText).toContain("/goal");
      expect(agySlashText).toContain("/usage");
      expect(agySlashText).toContain("/swarm");
      expect(agySlashText).toContain("/schedule");
      expect(agySlashText).toContain("AGY");

      // Clicking /goal inserts "/goal " ready for argument entry.
      await page.evaluate(() => {
        const opts = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="composer-slash-menu"] button'));
        const goalBtn = opts.find((b) => b.textContent?.includes("/goal"));
        goalBtn?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      });
      const inputVal = await page.$eval('[data-testid="composer-input"]', (el) => (el as HTMLTextAreaElement).value);
      expect(inputVal).toBe("/goal ");

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
