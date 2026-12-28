import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import {
  createTask,
  createTaskWorktree,
  initProject,
  recordTaskDelivery,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { mockCodexHarness } from "../mock_harness.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Phase 2 Track 2 — 48px Quiet Header, TaskControlPopover, Conditional Bar & BlankTaskCanvas", () => {
  runTest("renders BlankTaskCanvas branch pill & up to 3 repo SKILL.md capsules that insert and focus Composer", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "StageCanvasDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    // Create 4 repo SKILL.md definitions; BlankTaskCanvas must cap display to 3 capsules.
    for (const [name, desc] of [
      ["alpha-check", "验证核心逻辑"],
      ["beta-ui", "按规范构建界面"],
      ["gamma-doc", "同步更新文档"],
      ["delta-extra", "第四个技能应被折叠"],
    ] as const) {
      const dir = path.join(repoRoot, ".agents", "skills", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n`,
        "utf8",
      );
    }

    const executor = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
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
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="new-task-canvas"]', { visible: true, timeout: 10_000 });
      await page.waitForSelector('[data-testid="blank-canvas-branch-pill"]', { visible: true, timeout: 10_000 });
      await page.waitForSelector('[data-testid="blank-canvas-skills"]', { visible: true, timeout: 10_000 });

      const branchPillText = await page.$eval(
        '[data-testid="blank-canvas-branch-pill"]',
        (el) => el.textContent ?? "",
      );
      expect(branchPillText).toContain("main");
      expect(branchPillText).toContain("Worktree");

      const capsuleCount = await page.$$eval('[data-testid^="blank-skill-capsule-"]', (els) => els.length);
      expect(capsuleCount).toBe(3);

      // Click first repo skill capsule -> inserts `/alpha-check ` into Composer and focuses textarea.
      await page.click('[data-testid="blank-skill-capsule-alpha-check"]');
      await page.waitForFunction(
        () => {
          const input = document.getElementById("mgs-composer-input") as HTMLTextAreaElement | null;
          return Boolean(input && input.value === "/alpha-check " && document.activeElement === input);
        },
        { timeout: 5_000 },
      );

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  runTest("de-stacks TaskDeliveryBar into 48px Quiet Header + TaskControlPopover and exposes push-failed bar mutually exclusively", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "StageHeaderDemo",
      automation: { autoCheck: false, autoHeal: false },
    });

    // Task 1: dirty worktree ready to deliver (no stacked bar above MessageFeed)
    const readyTask = await createTask(repoRoot, { title: "Ready Task" });
    const wt = await createTaskWorktree(repoRoot, readyTask.id);
    fs.writeFileSync(path.join(wt.path!, "hello.ts"), "export const greeting = 'popover-merge';\n", "utf8");

    // Task 2: local merge succeeded but remote push failed + also has attentionReason -> ONLY push-failed bar renders!
    const pushFailedTask = await createTask(repoRoot, { title: "Push Failed Task" });
    await recordTaskDelivery(repoRoot, pushFailedTask.id, {
      mode: "local_merge",
      deliveredAt: Date.now(),
      targetBranch: "main",
      commitHash: "abcdef1234567890",
      shortHash: "abcdef12",
      pushedToRemote: false,
      pushRemote: "origin",
      pushError: "remote rejected non-fast-forward",
    }, { closeTask: false, clearWorktree: false });
    await updateTaskMeta(repoRoot, pushFailedTask.id, { attentionReason: "次级告警不应同时堆叠" });

    const executor = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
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
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      // 1. Open Ready Task: 48px header, zero stacked TaskDeliveryBar, controls live in TaskControlPopover.
      await page.goto(`${server.url}/?task=${encodeURIComponent(readyTask.id)}`, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="stage-header"]', { visible: true, timeout: 10_000 });
      await page.waitForSelector('[data-testid="header-delivery-trigger"]', { visible: true, timeout: 10_000 });

      const headerHeight = await page.$eval('[data-testid="stage-header"]', (el) => el.getBoundingClientRect().height);
      expect(headerHeight).toBeCloseTo(48, 1);
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();

      // Overflow menu exposes Handoff without cluttering the quiet header.
      await page.click('[data-testid="header-overflow-menu-btn"]');
      await page.waitForSelector('[data-testid="header-handoff-btn"]', { visible: true, timeout: 5_000 });
      await page.keyboard.press("Escape");

      // Open TaskControlPopover and complete local merge; focus restores to receiptRef in Header.
      await page.click('[data-testid="header-delivery-trigger"]');
      await page.waitForSelector('[data-testid="task-control-popover"]', { visible: true, timeout: 5_000 });
      await page.waitForSelector('[data-testid="delivery-bar-merge-btn"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="delivery-bar-merge-btn"]');
      await page.waitForSelector('[data-testid="deliver-confirm-btn"]', { visible: true, timeout: 5_000 });
      await page.click('[data-testid="deliver-confirm-btn"]');

      await page.waitForSelector('[data-testid="delivery-bar-receipt"][data-delivery-kind="delivered_local"]', {
        visible: true,
        timeout: 10_000,
      });
      expect(await page.$('[data-testid="task-delivery-bar"]')).toBeNull();
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "delivery-bar-receipt",
        { timeout: 5_000 },
      );

      // 2. Open Push Failed Task: exposed push-failed bar renders OUTSIDE popover with retry CTA,
      // and mutually excludes TaskRecoveryBanner (strictly max 1 conditional bar).
      await page.goto(`${server.url}/?task=${encodeURIComponent(pushFailedTask.id)}`, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="task-delivery-bar"][data-push-failed="true"]', {
        visible: true,
        timeout: 10_000,
      });
      await page.waitForSelector('[data-testid="delivery-receipt-push-failed"]', { visible: true, timeout: 5_000 });
      const pushBtnText = await page.$eval('[data-testid="delivery-bar-push-btn"]', (el) => el.textContent ?? "");
      expect(pushBtnText).toContain("重试推送");
      expect(await page.$('[data-testid="task-recovery-banner"]')).toBeNull();

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 40_000);
});
