import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { appendTaskMessage, createTask, getTask } from "../../src/core/engine.ts";
import type { MangosteenServerHandle } from "../../src/server/index.ts";
import { resolveTestBrowser, type TestBrowserEnvironment } from "./browser_env.ts";

export const browserEnv: TestBrowserEnvironment | null = resolveTestBrowser();
export const runBrowserTest = browserEnv ? test : test.skip;

export interface BrowserTestHarness {
  browserEnv: TestBrowserEnvironment | null;
  runTest: typeof test;
  tempDirs: string[];
  handles: MangosteenServerHandle[];
  makeTempGitRepo: () => string;
}

export function createBrowserTestHarness(): BrowserTestHarness {
  const tempDirs: string[] = [];
  const handles: MangosteenServerHandle[] = [];
  const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

  function makeTempGitRepo(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-v7-e2e-"));
    const repoRoot = path.join(root, "repo");
    const hubDir = path.join(root, "hub");
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });
    tempDirs.push(root);
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoRoot, stdio: "ignore" });
    fs.writeFileSync(path.join(repoRoot, "hello.ts"), "export const greeting = 'v6';\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoRoot, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot, stdio: "ignore" });
    return repoRoot;
  }

  afterEach(() => {
    while (handles.length > 0) handles.pop()!.stop();
    if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
    else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
    while (tempDirs.length > 0) {
      try {
        fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
      } catch {
        // Ignore.
      }
    }
  });

  return {
    browserEnv,
    runTest: runBrowserTest,
    tempDirs,
    handles,
    makeTempGitRepo,
  };
}

export async function openPlanFromRightPanel(page: Page) {
  await page.locator('[data-testid="toggle-right-panel-btn"]').click();
  // Tabs have dimensions even while the drawer is clipped and moving.
  await page.waitForFunction(() => {
    const panel = document.getElementById("mgs-right-panel");
    return panel?.dataset.open === "true" && panel.getAnimations().length === 0;
  }, { timeout: 5000 });
  await page.locator('[data-testid="right-tab-plan"]').setTimeout(10_000).click();
  await page.waitForSelector('[data-testid="plan-document-preview"]', { visible: true, timeout: 5000 });
}

export async function samplePanelMotion(page: Page, id: string, activate: () => Promise<unknown>) {
  const pending = await page.evaluateHandle((panelId) => {
    const panel = document.getElementById(panelId)!;
    const center = document.querySelector('[data-testid="mgs-center-stage"]')!;
    const result: { frame?: { width: number; contentWidth: number; gap: number } } = {};
    const onTransition = (event: TransitionEvent) => {
      if (event.target !== panel) return;
      panel.removeEventListener("transitionrun", onTransition);
      // Seek the running CSS transition so the sample does not depend on Chromium's frame rate.
      const reveal = panel.getAnimations().find((animation) => animation instanceof CSSTransition);
      if (!reveal?.effect) return;
      reveal.currentTime = Number(reveal.effect.getTiming().duration) / 2;
      const bounds = panel.getBoundingClientRect();
      const adjacent =
        panelId === "mgs-sidebar"
          ? (document.querySelector(".mangosteen-workspace-desktop") ?? center)
          : center;
      const adjacentBounds = adjacent.getBoundingClientRect();
      result.frame = {
        width: bounds.width,
        contentWidth: panel.firstElementChild!.getBoundingClientRect().width,
        gap: panelId === "mgs-sidebar" ? adjacentBounds.left - bounds.right : bounds.left - adjacentBounds.right,
      };
    };
    panel.addEventListener("transitionrun", onTransition);
    return result;
  }, id);
  try {
    await activate();
    await page.waitForFunction((sample) => sample.frame !== undefined, { timeout: 2000 }, pending);
    return await pending.evaluate(({ frame }) => frame!);
  } finally {
    await pending.dispose();
  }
}

export function waitForComposerSettled(page: Page) {
  return page.waitForFunction(() => {
    const anchor = document.querySelector('[data-testid="composer-anchor"]');
    return anchor && getComputedStyle(anchor).transform === "none";
  });
}

export async function sampleComposerMotion(page: Page, activate: () => Promise<unknown>) {
  await waitForComposerSettled(page);
  const pending = await page.evaluateHandle(() => {
    const anchor = document.querySelector<HTMLDivElement>('[data-testid="composer-anchor"]')!;
    const result: {
      frame?: { before: number; start: number; middle: number; end: number; running: boolean; duration: number };
    } = {};
    const before = anchor.getBoundingClientRect().top;
    const onTransition = (event: TransitionEvent) => {
      if (event.target !== anchor || event.propertyName !== "transform") return;
      anchor.removeEventListener("transitionrun", onTransition);
      const motion = anchor.getAnimations().find(
        (animation) => animation instanceof CSSTransition && animation.transitionProperty === "transform",
      );
      if (!motion?.effect) return;
      const running = motion.playState === "running";
      const duration = Number(motion.effect.getTiming().duration);
      // Seek the actual transition to verify intermediate geometry without relying on frame rate.
      motion.pause();
      motion.currentTime = 0;
      const start = anchor.getBoundingClientRect().top;
      motion.currentTime = duration / 2;
      const middle = anchor.getBoundingClientRect().top;
      motion.currentTime = duration;
      const end = anchor.getBoundingClientRect().top;
      result.frame = { before, start, middle, end, running, duration };
      motion.finish();
    };
    anchor.addEventListener("transitionrun", onTransition);
    return result;
  });
  try {
    await activate();
    await page.waitForFunction((sample) => sample.frame !== undefined, { timeout: 2000 }, pending);
    const frame = await pending.evaluate(({ frame }) => frame!);
    expect(frame.running).toBe(true);
    expect(frame.duration).toBe(320);
    expect(Math.abs(frame.start - frame.before)).toBeLessThan(4);
    expect(Math.abs(frame.end - frame.start)).toBeGreaterThan(100);
    expect(frame.middle).toBeGreaterThan(Math.min(frame.start, frame.end) + 20);
    expect(frame.middle).toBeLessThan(Math.max(frame.start, frame.end) - 20);
    return frame;
  } finally {
    await pending.dispose();
  }
}

export function waitForPanelWidth(page: Page, id: string, width: number) {
  return page.waitForFunction(
    (panelId, expected) => document.getElementById(panelId)?.getBoundingClientRect().width === expected,
    { timeout: 2000 },
    id,
    width,
  );
}

export async function waitForRunCount(repoRoot: string, taskId: string, count: number) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const runs = getTask(repoRoot, taskId).state.runs;
    if (runs.length >= count && runs.at(-1)?.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${count} run(s)`);
}

export function makeSiblingGitRepo(repoRoot: string, dirName: string): string {
  const sibling = path.join(path.dirname(repoRoot), dirName);
  fs.mkdirSync(sibling, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: sibling, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: sibling, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: sibling, stdio: "ignore" });
  fs.writeFileSync(path.join(sibling, "hello.ts"), "export const greeting = 'sibling';\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: sibling, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: sibling, stdio: "ignore" });
  return sibling;
}

export async function waitForCompletedTaskRuns(repoRoot: string, count: number) {
  const tasksDir = path.join(repoRoot, ".mangosteen", "tasks");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const dirs = fs.existsSync(tasksDir)
      ? fs.readdirSync(tasksDir).filter((name) => name.startsWith("task-"))
      : [];
    if (dirs.length >= count) {
      const states = dirs.map(
        (name) =>
          JSON.parse(fs.readFileSync(path.join(tasksDir, name, "task.json"), "utf8")) as {
            runs?: Array<Record<string, unknown>>;
          },
      );
      if (states.every((state) => (state.runs?.length ?? 0) > 0 && state.runs?.at(-1)?.status !== "running")) {
        return states.map((state) => state.runs!);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${count} task(s) with completed runs`);
}

export async function waitForCondition(check: () => boolean, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition");
}

export const FEED_VIEWPORT = '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]';

export function readFeedDistance(page: Page) {
  return page.$eval(FEED_VIEWPORT, (el) => {
    const viewport = el as HTMLElement;
    return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
  });
}

export function readFeedScrollTop(page: Page) {
  return page.$eval(FEED_VIEWPORT, (el) => el.scrollTop);
}

export function waitForFeedBottom(page: Page, timeout = 5000) {
  return page.waitForFunction(
    () => {
      const viewport = document.querySelector<HTMLElement>(
        '[data-testid="message-feed"] [data-slot="scroll-area-viewport"]',
      );
      return Boolean(viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2);
    },
    { timeout },
  );
}

export async function seedLongConversation(repoRoot: string, title: string, marker: string, count = 24) {
  const task = await createTask(repoRoot, { title });
  for (let i = 0; i < count; i++) {
    await appendTaskMessage(repoRoot, task.id, {
      role: "assistant",
      text: `${marker} · 第 ${i + 1} 段\n\n${"用于撑高会话的可滚动正文。".repeat(4)}`,
    });
  }
  return task;
}
