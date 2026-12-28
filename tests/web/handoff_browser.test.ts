import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import {
  appendTaskMessage,
  createTask,
  createTaskWorktree,
  initProject,
  readTaskPlanMarkdown,
  readTaskState,
  saveTaskPlan,
} from "../../src/core/engine.ts";
import { RunDriverRegistry } from "../../src/hub/drivers/registry.ts";
import type { HarnessRunDriver } from "../../src/hub/drivers/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { mockCodexHarness } from "../mock_harness.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

function makeMockDriver(): HarnessRunDriver {
  return {
    id: "mock",
    canHandle: () => true,
    resolveSpawn: () => ({ command: "true", args: [], displayCommand: "mock", stdioPipe: false }),
    capabilities: () => ({ steerMode: "none", tokenStreaming: false, nativeResume: true }),
    attach: (_child, options) => {
      const done = (async () => {
        options.onReplyText("Mock reply");
        return { exitCode: 0 };
      })();
      return {
        driverId: "mock",
        capabilities: { steerMode: "none", tokenStreaming: false, nativeResume: true },
        done,
        cancel: () => {},
        steer: async () => ({ accepted: false, mode: "none" as const }),
        flush: () => {},
        readReplyTail: () => "",
      };
    },
  };
}

async function openHandoffDialog(page: Page) {
  await page.waitForSelector('[data-testid="header-overflow-menu-btn"]', { visible: true, timeout: 10_000 });
  await page.click('[data-testid="header-overflow-menu-btn"]');
  await page.waitForSelector('[data-testid="header-handoff-btn"]', { visible: true, timeout: 10_000 });
  await page.click('[data-testid="header-handoff-btn"]');
}

async function openTaskControlPopover(page: Page) {
  await page.waitForSelector('[data-testid="header-delivery-trigger"]', { visible: true, timeout: 10_000 });
  await page.click('[data-testid="header-delivery-trigger"]');
  await page.waitForSelector('[data-testid="task-control-popover"]', { visible: true, timeout: 10_000 });
}

describe("Mangosteen v7 Browser E2E — Stage 2.1 One-Click Task Handoff", () => {
  runTest("opens handoff dialog, edits goal/brief, forks dirty current_state task, and navigates via provenance chips", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { privacyMode: "local" });

    // Create a clean task first to verify `current_state` is disabled when clean.
    const cleanTask = await createTask(repoRoot, { title: "Clean Source Task" });
    await createTaskWorktree(repoRoot, cleanTask.id, { branchMode: "spawn", baseBranch: "main" });

    // Create a dirty task with messages, plan.md, modified file, and untracked file.
    const dirtyTask = await createTask(repoRoot, { title: "Dirty Source Task" });
    const wt = await createTaskWorktree(repoRoot, dirtyTask.id, { branchMode: "spawn", baseBranch: "main" });
    await saveTaskPlan(repoRoot, dirtyTask.id, "# Handoff E2E Plan\n\n- Step 1 done\n- Step 2 in new task\n");
    await appendTaskMessage(repoRoot, dirtyTask.id, { role: "user", text: "搭建基础模块并验证" });
    await appendTaskMessage(repoRoot, dirtyTask.id, { role: "assistant", text: "已完成基础代码，有未提交草稿。" });
    fs.writeFileSync(path.join(wt.path!, "hello.ts"), "export const greeting = 'dirty-handoff';\n", "utf8");
    fs.writeFileSync(path.join(wt.path!, "draft-notes.txt"), "carry me over\n", "utf8");

    const executor = new HubExecutor({
      initialHarnesses: [mockCodexHarness()],
      driverRegistry: new RunDriverRegistry([makeMockDriver()]),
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
    const failedApiStatuses: string[] = [];
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });
      page.on("response", (res) => {
        if (res.url().includes("/api/") && res.status() >= 400) {
          failedApiStatuses.push(`${res.status()} ${res.url()}`);
        }
      });

      // 1. Open clean task -> open Handoff from overflow menu -> verify `包含未提交改动` option is disabled.
      await page.goto(`${server.url}/?task=${cleanTask.id}`, { waitUntil: "networkidle0" });
      await openHandoffDialog(page);
      await page.waitForSelector('[data-testid="handoff-task-dialog"]');
      await page.waitForSelector('[data-testid="handoff-origin-current_state"]');
      const cleanCurrentStateDisabled = await page.$eval(
        '[data-testid="handoff-origin-current_state"]',
        (el) => (el as HTMLButtonElement).disabled,
      );
      expect(cleanCurrentStateDisabled).toBe(true);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="handoff-task-dialog"]'), {
        timeout: 5_000,
      });

      // 2. Open dirty task -> open handoff dialog from overflow menu, edit title/goal/brief, choose current_state, submit.
      await page.goto(`${server.url}/?task=${dirtyTask.id}`, { waitUntil: "networkidle0" });
      await openHandoffDialog(page);
      await page.waitForSelector('[data-testid="handoff-task-dialog"]');
      await page.waitForSelector('[data-testid="handoff-brief-textarea"]');

      const dirtyCurrentStateDisabled = await page.$eval(
        '[data-testid="handoff-origin-current_state"]',
        (el) => (el as HTMLButtonElement).disabled,
      );
      expect(dirtyCurrentStateDisabled).toBe(false);

      // Select current_state origin mode.
      await page.click('[data-testid="handoff-origin-current_state"]');
      const currentStateChecked = await page.$eval(
        '[data-testid="handoff-origin-current_state"]',
        (el) => el.getAttribute("aria-checked"),
      );
      expect(currentStateChecked).toBe("true");

      // Edit title, goal, and brief textarea.
      await page.click('[data-testid="handoff-title-input"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");
      await page.type('[data-testid="handoff-title-input"]', "Forked E2E Task");

      await page.click('[data-testid="handoff-goal-input"]');
      await page.type('[data-testid="handoff-goal-input"]', "完成交接后的验证步骤");

      await page.click('[data-testid="handoff-brief-textarea"]');
      await page.keyboard.down("Control");
      await page.keyboard.press("KeyA");
      await page.keyboard.up("Control");
      await page.keyboard.press("Backspace");
      await page.type(
        '[data-testid="handoff-brief-textarea"]',
        "## 1. Goal & Next Step\nCustom E2E edited brief for fresh context.",
      );

      // Plan toggle should be present and checked by default.
      await page.waitForSelector('[data-testid="handoff-copy-plan-toggle"]');

      // Submit handoff.
      await page.click('[data-testid="handoff-submit-btn"]');

      // 3. Verify dialog closes, URL navigates to new task, and provenance chip `交接自 Dirty Source Task` renders.
      await page.waitForFunction(
        (srcId) => {
          const id = new URL(window.location.href).searchParams.get("task");
          return Boolean(id && id !== srcId);
        },
        { timeout: 10_000 },
        dirtyTask.id,
      );
      const newTaskId = new URL(page.url()).searchParams.get("task")!;
      expect(newTaskId).not.toBe(dirtyTask.id);

      await openTaskControlPopover(page);
      await page.waitForSelector('[data-testid="provenance-handed-off-from"]', { visible: true, timeout: 10_000 });
      const fromChipText = await page.$eval(
        '[data-testid="provenance-handed-off-from"]',
        (el) => el.textContent?.trim() ?? "",
      );
      expect(fromChipText).toContain("交接自 Dirty Source Task");

      // Verify persisted state on disk: 0% context, custom brief, plan.md copied, dirty + untracked carried.
      const newState = readTaskState(repoRoot, newTaskId);
      expect(newState.title).toBe("Forked E2E Task");
      expect(newState.providerSessions).toEqual({});
      expect(newState.compactedSummary).toContain("Custom E2E edited brief");
      expect(readTaskPlanMarkdown(repoRoot, newTaskId)).toContain("Handoff E2E Plan");
      expect(fs.readFileSync(path.join(newState.worktree.path!, "hello.ts"), "utf8")).toContain("dirty-handoff");
      expect(fs.readFileSync(path.join(newState.worktree.path!, "draft-notes.txt"), "utf8")).toContain("carry me over");

      // 4. Click `交接自` provenance chip -> navigates back to source task and shows `已交接至 Forked E2E Task` in TaskControlPopover.
      await page.click('[data-testid="provenance-handed-off-from"]');
      await page.waitForFunction(
        (srcId) => new URL(window.location.href).searchParams.get("task") === srcId,
        { timeout: 10_000 },
        dirtyTask.id,
      );
      await openTaskControlPopover(page);
      await page.waitForSelector(`[data-testid="provenance-handed-off-to-${newTaskId}"]`, { visible: true, timeout: 10_000 });
      const toChipText = await page.$eval(
        `[data-testid="provenance-handed-off-to-${newTaskId}"]`,
        (el) => el.textContent?.trim() ?? "",
      );
      expect(toChipText).toContain("已交接至 Forked E2E Task");

      // 5. Click `已交接至` provenance chip -> navigates forward to forked task.
      await page.click(`[data-testid="provenance-handed-off-to-${newTaskId}"]`);
      await page.waitForFunction(
        (targetId) => new URL(window.location.href).searchParams.get("task") === targetId,
        { timeout: 10_000 },
        newTaskId,
      );

      expect(pageErrors).toEqual([]);
      expect(failedApiStatuses).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
