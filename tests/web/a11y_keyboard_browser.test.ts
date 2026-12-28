import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HTTPRequest, Page } from "puppeteer-core";
import {
  appendTaskMessage,
  createTask,
  createTaskWorktree,
  initProject,
  runTaskChecks,
  updateTaskMeta,
} from "../../src/core/engine.ts";
import { GENERAL_WORKSPACE_ID } from "../../src/core/types.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { mockCodexHarness } from "../mock_harness.ts";
import { createBrowserTestHarness, waitForPanelWidth } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

interface A11yViolation {
  kind: "unnamed-button" | "unlabeled-control" | "english-close-label";
  tag: string;
  testId: string | null;
  outerSnippet: string;
}

/**
 * Repeatable live-DOM A11y audit run inside Chromium:
 * - Zero visible unnamed buttons / icon buttons (excluding inert/hidden subtrees)
 * - Zero visible unlabeled form inputs / textareas / selects
 * - Zero untranslated English "Close" labels on visible close buttons
 */
async function auditVisibleA11y(page: Page, scopeSelector = "body"): Promise<A11yViolation[]> {
  return page.evaluate((selector: string) => {
    const root = document.querySelector(selector);
    if (!root) return [];

    const isVisibleAndActive = (el: Element): el is HTMLElement => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.closest("[inert]") || el.closest('[aria-hidden="true"]')) return false;
      if (el.getClientRects().length === 0) return false;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity) === 0) {
        return false;
      }
      return true;
    };

    const extractVisibleText = (node: Node): string => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const el = node as HTMLElement;
      if (el.getAttribute("aria-hidden") === "true") return "";
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return "";
      if (el.tagName === "IMG") return el.getAttribute("alt") ?? "";
      let out = "";
      for (const child of el.childNodes) {
        out += extractVisibleText(child);
      }
      return out;
    };

    const getAccessibleName = (el: HTMLElement): string => {
      const ariaLabel = el.getAttribute("aria-label")?.trim();
      if (ariaLabel) return ariaLabel;

      const labelledBy = el.getAttribute("aria-labelledby")?.trim();
      if (labelledBy) {
        const text = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
          .filter(Boolean)
          .join(" ");
        if (text) return text;
      }

      if (el.id) {
        const linkedLabel = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        const labelText = linkedLabel?.textContent?.trim();
        if (labelText) return labelText;
      }

      const wrappingLabel = el.closest("label");
      if (wrappingLabel) {
        const labelText = wrappingLabel.textContent?.trim();
        if (labelText) return labelText;
      }

      if (el.tagName === "BUTTON" || el.getAttribute("role") === "button" || el.tagName === "A") {
        const text = extractVisibleText(el).replace(/\s+/g, " ").trim();
        if (text) return text;
      }

      return "";
    };

    const violations: A11yViolation[] = [];

    const buttons = root.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      if (!isVisibleAndActive(btn)) continue;
      const ariaLabel = btn.getAttribute("aria-label")?.trim() ?? "";
      if (ariaLabel === "Close") {
        violations.push({
          kind: "english-close-label",
          tag: btn.tagName.toLowerCase(),
          testId: btn.getAttribute("data-testid"),
          outerSnippet: btn.outerHTML.slice(0, 180),
        });
      }
      const name = getAccessibleName(btn);
      if (!name) {
        violations.push({
          kind: "unnamed-button",
          tag: btn.tagName.toLowerCase(),
          testId: btn.getAttribute("data-testid"),
          outerSnippet: btn.outerHTML.slice(0, 180),
        });
      }
    }

    const controls = root.querySelectorAll('input:not([type="hidden"]):not([type="file"]), textarea, select');
    for (const ctrl of controls) {
      if (!isVisibleAndActive(ctrl)) continue;
      // Skip sr-only native proxy selects synced with accessible comboboxes
      if (ctrl.classList.contains("sr-only") && ctrl.getAttribute("aria-hidden") === "true") continue;
      const name = getAccessibleName(ctrl);
      if (!name) {
        violations.push({
          kind: "unlabeled-control",
          tag: ctrl.tagName.toLowerCase(),
          testId: ctrl.getAttribute("data-testid"),
          outerSnippet: ctrl.outerHTML.slice(0, 180),
        });
      }
    }

    return violations;
  }, scopeSelector);
}

describe("Issue #21 Browser E2E — Global Keyboard Loop, Mobile Drawer Focus & Automated A11y", () => {
  runTest(
    "desktop keyboard-only core path: Skip-to-content, sidebar task switch, Mod+K, Settings, Attention Inbox grouping + Escape focus return, RightPanel open/switch/Escape",
    async () => {
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot, {
        name: "A11yDesktopRepo",
        automation: { autoCheck: false, autoHeal: false },
        checks: {
          commands: [{ id: "chk-ok", name: "类型检查", command: "true" }],
        },
      });
      const { project } = registerHubProject(repoRoot, { name: "A11yDesktopRepo", activate: true });

      // Task A: needs_attention -> appears in Attention Inbox "需要处理与决策" group
      const attentionTask = await createTask(repoRoot, { title: "需要介入审批的任务" });
      await appendTaskMessage(repoRoot, attentionTask.id, { role: "user", text: "请处理这个任务" });
      await updateTaskMeta(repoRoot, attentionTask.id, {
        attentionReason: "等待人工确认生产变更方案",
      });

      // Task B: ready_to_deliver with real worktree diff + passed checks -> appears in Attention Inbox "待交付" group
      const readyTask = await createTask(repoRoot, { title: "准备合入主干的任务" });
      const wt = await createTaskWorktree(repoRoot, readyTask.id);
      fs.writeFileSync(path.join(wt.path!, "hello.ts"), "export const greeting = 'a11y-ready';\n", "utf8");
      await appendTaskMessage(repoRoot, readyTask.id, { role: "user", text: "更新 greeting" });
      await appendTaskMessage(repoRoot, readyTask.id, { role: "assistant", text: "已完成修改并通过检查。" });
      await runTaskChecks(repoRoot, readyTask.id, { postSystemMessage: false });

      const executor = new HubExecutor({ initialHarnesses: [mockCodexHarness()] });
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
        const page: Page = await browser.newPage();
        await page.setViewport({ width: 1440, height: 900 });
        page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

        await page.goto(server.url, { waitUntil: "networkidle0" });
        await page.waitForSelector(`[data-testid="task-select-btn-${readyTask.id}"]`, { timeout: 10_000 });
        await page.waitForSelector(`[data-testid="task-select-btn-${attentionTask.id}"]`, { timeout: 10_000 });

        // 1. Skip-to-content link is first Tab stop and focuses #mgs-main-content landmark
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.keyboard.press("Tab");
        const skipFocused = await page.evaluate(
          () => document.activeElement?.getAttribute("data-testid") === "skip-to-content-link",
        );
        expect(skipFocused).toBe(true);
        await page.keyboard.press("Enter");
        const mainFocused = await page.evaluate(() => document.activeElement?.id === "mgs-main-content");
        expect(mainFocused).toBe(true);

        // 2. Sidebar task rows are semantic focusable buttons reachable & activatable by keyboard
        await page.focus(`[data-testid="task-select-btn-${attentionTask.id}"]`);
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          (tid: string) =>
            document.querySelector(`[data-testid="task-select-btn-${tid}"]`)?.getAttribute("aria-current") === "page",
          { timeout: 5_000 },
          attentionTask.id,
        );
        expect(await auditVisibleA11y(page)).toEqual([]);

        // 3. Mod+K Global Search dialog: open from composer, audit, Escape restores focus to composer
        await page.focus("#mgs-composer-input");
        await page.keyboard.down("Control");
        await page.keyboard.press("KeyK");
        await page.keyboard.up("Control");
        await page.waitForSelector('[data-testid="global-search-dialog"]', { visible: true, timeout: 5_000 });
        await page.waitForFunction(
          () => document.activeElement?.getAttribute("data-testid") === "global-search-input",
          { timeout: 5_000 },
        );
        expect(await auditVisibleA11y(page, '[data-testid="global-search-dialog"]')).toEqual([]);
        await page.keyboard.press("Escape");
        await page.waitForSelector('[data-testid="global-search-dialog"]', { hidden: true, timeout: 5_000 });
        await page.waitForFunction(
          () => document.activeElement?.id === "mgs-composer-input",
          { timeout: 5_000 },
        );

        // 4. Global Settings modal: open via keyboard on sidebar-settings-btn, audit localized close label, Escape restores focus
        await page.focus('[data-testid="sidebar-settings-btn"]');
        await page.keyboard.press("Enter");
        await page.waitForSelector('[data-testid="global-settings-modal"]', { visible: true, timeout: 5_000 });
        const settingsCloseLabel = await page.$eval(
          '[data-testid="global-settings-modal"] [data-slot="dialog-popup"] > button[aria-label], [data-testid="global-settings-modal"] > button[aria-label]',
          (el) => el.getAttribute("aria-label"),
        );
        expect(settingsCloseLabel).toBe("关闭");
        expect(await auditVisibleA11y(page, '[data-testid="global-settings-modal"]')).toEqual([]);
        await page.keyboard.press("Escape");
        await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true, timeout: 5_000 });
        await page.waitForFunction(
          () => document.activeElement?.getAttribute("data-testid") === "sidebar-settings-btn",
          { timeout: 5_000 },
        );

        // 5. Mod+Shift+J Attention Inbox: verify needs-decision vs ready-to-deliver grouping, Escape focus return, then keyboard jump
        await page.focus("#mgs-composer-input");
        await page.keyboard.down("Control");
        await page.keyboard.down("Shift");
        await page.keyboard.press("KeyJ");
        await page.keyboard.up("Shift");
        await page.keyboard.up("Control");

        await page.waitForSelector('[data-testid="attention-queue-dialog"]', { visible: true, timeout: 5_000 });
        await page.waitForSelector('[data-testid="attention-group-decision"]', { timeout: 5_000 });
        await page.waitForSelector('[data-testid="attention-group-ready"]', { timeout: 5_000 });

        const groupsInfo = await page.evaluate(
          (attId: string, rdyId: string) => {
            const decision = document.querySelector('[data-testid="attention-group-decision"]');
            const ready = document.querySelector('[data-testid="attention-group-ready"]');
            return {
              decisionHeading: decision?.querySelector("h3")?.textContent?.trim() ?? "",
              readyHeading: ready?.querySelector("h3")?.textContent?.trim() ?? "",
              decisionHasAttention: Boolean(decision?.querySelector(`[data-testid="attention-item-${attId}"]`)),
              readyHasDeliverable: Boolean(ready?.querySelector(`[data-testid="attention-item-${rdyId}"]`)),
            };
          },
          attentionTask.id,
          readyTask.id,
        );
        expect(groupsInfo).toEqual({
          decisionHeading: "需要处理与决策",
          readyHeading: "待交付",
          decisionHasAttention: true,
          readyHasDeliverable: true,
        });
        expect(await auditVisibleA11y(page, '[data-testid="attention-queue-dialog"]')).toEqual([]);

        // Escape from Attention Inbox restores focus to #mgs-composer-input
        await page.keyboard.press("Escape");
        await page.waitForSelector('[data-testid="attention-queue-dialog"]', { hidden: true, timeout: 5_000 });
        await page.waitForFunction(
          () => document.activeElement?.id === "mgs-composer-input",
          { timeout: 5_000 },
        );

        // Re-open Mod+Shift+J, ArrowDown to readyTask, press Enter -> jumps to readyTask & opens Diff panel
        await page.keyboard.down("Control");
        await page.keyboard.down("Shift");
        await page.keyboard.press("KeyJ");
        await page.keyboard.up("Shift");
        await page.keyboard.up("Control");
        await page.waitForSelector(`[data-testid="attention-item-${readyTask.id}"]`, { timeout: 5_000 });
        await page.keyboard.press("ArrowDown");
        await page.waitForFunction(
          (tid: string) =>
            document.querySelector(`[data-testid="attention-item-${tid}"]`)?.getAttribute("data-active") === "true",
          { timeout: 5_000 },
          readyTask.id,
        );
        await page.keyboard.press("Enter");
        await page.waitForSelector('[data-testid="attention-queue-dialog"]', { hidden: true, timeout: 5_000 });
        await page.waitForFunction(
          (tid: string, pid: string) => {
            const params = new URLSearchParams(window.location.search);
            return params.get("task") === tid && params.get("project") === pid;
          },
          { timeout: 5_000 },
          readyTask.id,
          project.id,
        );

        // 6. Right Panel (Diff / Checks / Runs / Context) keyboard switching + A11y audit + Escape close with focus return
        await page.waitForFunction(
          () => {
            const panel = document.getElementById("mgs-right-panel");
            return panel?.dataset.open === "true" && panel.getBoundingClientRect().width > 300;
          },
          { timeout: 5_000 },
        );
        await page.waitForSelector('[data-testid="task-diff"]', { timeout: 5_000 });
        expect(await auditVisibleA11y(page)).toEqual([]);

        // Switch tabs via keyboard
        await page.focus('[data-testid="right-tab-checks"]');
        await page.keyboard.press("Enter");
        await page.waitForSelector('[data-testid="checks-tab-run-btn"]', { timeout: 5_000 });
        expect(await auditVisibleA11y(page, "#mgs-right-panel")).toEqual([]);

        await page.focus('[data-testid="right-tab-audit"]');
        await page.keyboard.press("Enter");
        await page.waitForSelector('[data-testid="right-tab-audit"][aria-selected="true"]', { timeout: 5_000 });
        await page.waitForSelector('[data-testid="right-tab-runs"]', { timeout: 5_000 });
        await page.focus('[data-testid="right-tab-runs"]');
        await page.keyboard.press("Enter");
        await page.waitForSelector('[data-testid="right-tab-runs"][aria-selected="true"]', { timeout: 5_000 });
        expect(await auditVisibleA11y(page, "#mgs-right-panel")).toEqual([]);

        // Escape while focus is inside #mgs-right-panel closes panel and returns focus to #mgs-right-panel-toggle
        await page.keyboard.press("Escape");
        await waitForPanelWidth(page, "mgs-right-panel", 0);
        await page.waitForFunction(
          () =>
            document.getElementById("mgs-right-panel")?.hasAttribute("inert") === true &&
            document.activeElement?.id === "mgs-right-panel-toggle",
          { timeout: 5_000 },
        );

        expect(pageErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    45_000,
  );

  runTest(
    "narrow-screen mobile (390x844): sidebar drawer dialog/modal semantics, focus trap, Escape focus return, overlay RightPanel Escape, and zero unnamed icon buttons",
    async () => {
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot, {
        name: "A11yMobileRepo",
        automation: { autoCheck: false, autoHeal: false },
      });
      registerHubProject(repoRoot, { name: "A11yMobileRepo", activate: true });
      const projTask = await createTask(repoRoot, { title: "移动端项目任务" });
      const wt = await createTaskWorktree(repoRoot, projTask.id);
      fs.writeFileSync(path.join(wt.path!, "hello.ts"), "export const greeting = 'mobile';\n", "utf8");

      const executor = new HubExecutor({ initialHarnesses: [mockCodexHarness()] });
      const server = await startMangosteenServer({
        root: repoRoot,
        port: 0,
        writeDiscovery: false,
        hubMode: true,
        executor,
      });
      handles.push(server);

      // Also create a general workspace task so header-promote-btn (responsive hidden text) is audited on mobile!
      const createGenRes = await fetch(
        `${server.url}/api/tasks?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "移动端通用会话", useWorktree: false }),
        },
      );
      expect(createGenRes.ok).toBe(true);
      const genCreated = (await createGenRes.json()) as { task?: { id: string }; detail?: { state: { id: string } } };
      const genTaskId = genCreated.task?.id ?? genCreated.detail?.state.id;
      expect(genTaskId).toBeTruthy();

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
        await page.setViewport({ width: 390, height: 844 });
        page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

        // Start on General task on mobile to verify header-promote-btn has an accessible name even when text span is hidden
        await page.goto(
          `${server.url}/?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}&task=${encodeURIComponent(genTaskId!)}`,
          { waitUntil: "networkidle0" },
        );
        await page.waitForSelector('[data-testid="sidebar-expand-btn"]', { visible: true, timeout: 10_000 });
        await page.waitForSelector('[data-testid="header-promote-btn"]', { visible: true, timeout: 10_000 });

        // Sidebar starts closed on mobile
        const initialSidebar = await page.$eval("#mgs-sidebar", (el) => ({
          open: el.getAttribute("data-open"),
          inert: el.hasAttribute("inert"),
          hasDialog: Boolean(el.querySelector('[role="dialog"]')),
        }));
        expect(initialSidebar).toEqual({ open: "false", inert: true, hasDialog: false });

        // Zero unnamed icon buttons on mobile main screen (including header-promote-btn!)
        expect(await auditVisibleA11y(page)).toEqual([]);

        // 1. Open mobile sidebar drawer via keyboard on sidebar-expand-btn
        await page.focus('[data-testid="sidebar-expand-btn"]');
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          () => {
            const panel = document.getElementById("mgs-sidebar");
            const dlg = panel?.querySelector('[role="dialog"][aria-modal="true"]');
            return Boolean(panel?.dataset.open === "true" && dlg && !panel.hasAttribute("inert"));
          },
          { timeout: 5_000 },
        );

        const drawerMeta = await page.$eval('#mgs-sidebar [role="dialog"]', (el) => ({
          ariaModal: el.getAttribute("aria-modal"),
          ariaLabel: el.getAttribute("aria-label"),
          focusInside: el.contains(document.activeElement),
          activeTestId: document.activeElement?.getAttribute("data-testid"),
        }));
        expect(drawerMeta.ariaModal).toBe("true");
        expect(drawerMeta.ariaLabel).toBe("项目与任务导航");
        expect(drawerMeta.focusInside).toBe(true);
        expect(drawerMeta.activeTestId).toBe("sidebar-collapse-btn");

        // Audit open mobile drawer
        expect(await auditVisibleA11y(page, "#mgs-sidebar")).toEqual([]);

        // 2. Verify Tab focus trap inside mobile sidebar drawer (wraps both directions, never escapes into <main>)
        const boundaryIds = await page.evaluate(() => {
          const panel = document.getElementById("mgs-sidebar")!;
          const selector =
            "a[href], button:not([disabled]), input:not([disabled]):not([type='hidden']), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";
          const list = Array.from(panel.querySelectorAll<HTMLElement>(selector)).filter(
            (el) => el.getClientRects().length > 0 && window.getComputedStyle(el).visibility !== "hidden",
          );
          list[0]!.focus();
          return {
            firstTag: list[0]!.tagName,
            firstLabel: list[0]!.getAttribute("aria-label") || list[0]!.textContent?.trim() || "",
            lastTestId: list[list.length - 1]!.getAttribute("data-testid"),
          };
        });
        await page.keyboard.down("Shift");
        await page.keyboard.press("Tab");
        await page.keyboard.up("Shift");
        const wrappedToLast = await page.evaluate(() => ({
          insideSidebar: Boolean(document.getElementById("mgs-sidebar")?.contains(document.activeElement)),
          activeTestId: document.activeElement?.getAttribute("data-testid"),
        }));
        expect(wrappedToLast.insideSidebar).toBe(true);
        expect(wrappedToLast.activeTestId).toBe(boundaryIds.lastTestId);

        await page.keyboard.press("Tab");
        const wrappedToFirst = await page.evaluate(() => ({
          insideSidebar: Boolean(document.getElementById("mgs-sidebar")?.contains(document.activeElement)),
          label:
            document.activeElement?.getAttribute("aria-label") ||
            document.activeElement?.textContent?.trim() ||
            "",
        }));
        expect(wrappedToFirst.insideSidebar).toBe(true);
        expect(wrappedToFirst.label).toBe(boundaryIds.firstLabel);

        // 3. Escape dismisses mobile sidebar drawer and returns focus cleanly to sidebar-expand-btn
        await page.keyboard.press("Escape");
        await waitForPanelWidth(page, "mgs-sidebar", 0);
        await page.waitForFunction(
          () =>
            document.getElementById("mgs-sidebar")?.hasAttribute("inert") === true &&
            document.activeElement?.getAttribute("data-testid") === "sidebar-expand-btn",
          { timeout: 5_000 },
        );

        // 4. Open Global Settings from mobile sidebar, verify Escape safely restores focus to sidebar-expand-btn (not inert sidebar)
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          () => document.getElementById("mgs-sidebar")?.dataset.open === "true",
          { timeout: 5_000 },
        );
        await page.focus('[data-testid="sidebar-settings-btn"]');
        await page.keyboard.press("Enter");
        await page.waitForSelector('[data-testid="global-settings-modal"]', { visible: true, timeout: 5_000 });
        await page.keyboard.press("Escape");
        await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true, timeout: 5_000 });
        await page.waitForFunction(
          () => document.activeElement?.getAttribute("data-testid") === "sidebar-expand-btn",
          { timeout: 5_000 },
        );

        // 5. Switch to project task, open overlay RightPanel on mobile -> dialog semantics, close button name, Escape focus return
        await page.keyboard.press("Enter");
        await page.waitForSelector(`[data-testid="task-select-btn-${projTask.id}"]`, { visible: true, timeout: 5_000 });
        await page.focus(`[data-testid="task-select-btn-${projTask.id}"]`);
        await page.keyboard.press("Enter");
        await waitForPanelWidth(page, "mgs-sidebar", 0);

        await page.waitForSelector("#mgs-right-panel-toggle", { visible: true, timeout: 5_000 });
        await page.focus("#mgs-right-panel-toggle");
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          () => {
            const panel = document.getElementById("mgs-right-panel");
            const dlg = panel?.querySelector('[role="dialog"][aria-modal="true"]');
            return Boolean(panel?.dataset.open === "true" && dlg && panel.getBoundingClientRect().width > 300);
          },
          { timeout: 5_000 },
        );
        const closeBtnName = await page.$eval('[data-testid="close-right-panel-btn"]', (el) =>
          el.getAttribute("aria-label"),
        );
        expect(closeBtnName).toBe("收起面板");
        expect(await auditVisibleA11y(page, "#mgs-right-panel")).toEqual([]);

        await page.keyboard.press("Escape");
        await waitForPanelWidth(page, "mgs-right-panel", 0);
        await page.waitForFunction(
          () =>
            document.getElementById("mgs-right-panel")?.hasAttribute("inert") === true &&
            document.activeElement?.id === "mgs-right-panel-toggle",
          { timeout: 5_000 },
        );

        expect(pageErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    45_000,
  );

  runTest(
    "live-region & alert semantics: Toast polite region, TaskRecoveryBanner alert, and QueryRefreshNotice alert + keyboard retry recovery",
    async () => {
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot, {
        name: "A11yLiveRegionRepo",
        automation: { autoCheck: false, autoHeal: false },
      });
      const task = await createTask(repoRoot, { title: "错误提示语义验证" });
      await updateTaskMeta(repoRoot, task.id, {
        attentionReason: "上轮执行中断，需要确认后继续",
      });

      const executor = new HubExecutor({ initialHarnesses: [mockCodexHarness()] });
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
        await page.setViewport({ width: 1360, height: 900 });
        page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

        await page.setRequestInterception(true);
        let failDiffRefresh = false;
        page.on("request", (req: HTTPRequest) => {
          const url = req.url();
          if (failDiffRefresh && req.method() === "GET" && url.includes(`/api/tasks/${encodeURIComponent(task.id)}/diff`)) {
            void req.respond({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ error: { code: "refresh_failed", message: "后端暂时不可用" } }),
            });
            return;
          }
          void req.continue();
        });

        await page.goto(`${server.url}/?task=${encodeURIComponent(task.id)}`, { waitUntil: "networkidle0" });
        await page.waitForSelector('[data-testid="task-recovery-banner"]', { timeout: 10_000 });

        // 1. Toast live region carries aria-live="polite" and localized aria-label="通知"
        const toastRegion = await page.$eval('[data-slot="toast-viewport"]', (el) => ({
          ariaLive: el.getAttribute("aria-live"),
          ariaLabel: el.getAttribute("aria-label"),
        }));
        expect(toastRegion).toEqual({ ariaLive: "polite", ariaLabel: "通知" });

        // 2. TaskRecoveryBanner renders with role="alert"
        const recoveryRole = await page.$eval('[data-testid="task-recovery-banner"]', (el) =>
          el.getAttribute("role"),
        );
        expect(recoveryRole).toBe("alert");

        // 3. Open Diff panel so cached data exists, then fail a manual refresh -> QueryRefreshNotice renders with role="alert"
        await page.click("#mgs-right-panel-toggle");
        await page.waitForFunction(
          () => {
            const panel = document.getElementById("mgs-right-panel");
            return Boolean(
              panel?.dataset.open === "true" &&
                panel.getBoundingClientRect().width > 300 &&
                panel.getAnimations().length === 0,
            );
          },
          { timeout: 10_000 },
        );
        await page.waitForSelector('#mgs-right-panel button[aria-label="刷新 Diff"]', { visible: true, timeout: 10_000 });
        await page.waitForSelector('[data-testid="task-diff"]', { timeout: 10_000 });

        failDiffRefresh = true;
        await page.click('#mgs-right-panel button[aria-label="刷新 Diff"]');
        await page.waitForSelector('[data-testid="query-refresh-error"]', { timeout: 10_000 });

        const noticeRole = await page.$eval('[data-testid="query-refresh-error"]', (el) => ({
          role: el.getAttribute("role"),
          text: el.textContent ?? "",
        }));
        expect(noticeRole.role).toBe("alert");
        expect(noticeRole.text).toContain("代码差异刷新失败");
        expect(await auditVisibleA11y(page)).toEqual([]);

        // Recover via keyboard Enter on Retry button
        failDiffRefresh = false;
        await page.focus('[data-testid="query-refresh-retry-btn"]');
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          () => document.querySelector('[data-testid="query-refresh-error"]') === null,
          { timeout: 10_000 },
        );

        expect(pageErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    45_000,
  );

  runTest(
    "ShortcutCheatSheet (?, Mod+Shift+/, Esc dismiss), composer ? input isolation, Mod+/ model picker preservation, and share_target prefill",
    async () => {
      const repoRoot = makeTempGitRepo();
      await initProject(repoRoot, {
        name: "ShortcutSheetRepo",
        automation: { autoCheck: false, autoHeal: false },
      });
      registerHubProject(repoRoot, { name: "ShortcutSheetRepo", activate: true });

      const executor = new HubExecutor({ initialHarnesses: [mockCodexHarness()] });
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
        const page: Page = await browser.newPage();
        await page.setViewport({ width: 1440, height: 900 });
        page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

        // 1. Verify PWA share_target prefills composer draft with deduplicated URL and scrubs query params
        await page.goto(
          `${server.url}/?title=${encodeURIComponent("Shared Issue")}&text=${encodeURIComponent("See https://example.com/pr/9")}&url=${encodeURIComponent("https://example.com/pr/9")}`,
          { waitUntil: "networkidle0" },
        );
        await page.waitForSelector("#mgs-composer-input", { visible: true, timeout: 10_000 });
        await page.waitForFunction(
          () => {
            const el = document.getElementById("mgs-composer-input") as HTMLTextAreaElement | null;
            return el?.value === "Shared Issue\n\nSee https://example.com/pr/9";
          },
          { timeout: 5_000 },
        );
        const scrubbedSearch = await page.evaluate(() => window.location.search);
        expect(scrubbedSearch).not.toContain("title=");
        expect(scrubbedSearch).not.toContain("text=");
        expect(scrubbedSearch).not.toContain("url=");

        // 2. Typing '?' inside #mgs-composer-input MUST insert '?' and MUST NOT open ShortcutCheatSheet
        await page.focus("#mgs-composer-input");
        await page.keyboard.type("?");
        const composerValueAfterQ = await page.$eval(
          "#mgs-composer-input",
          (el) => (el as HTMLTextAreaElement).value,
        );
        expect(composerValueAfterQ).toContain("?");
        const sheetOpenAfterComposerQ = await page.evaluate(() =>
          Boolean(document.querySelector('[data-testid="shortcut-cheat-sheet-dialog"]')),
        );
        expect(sheetOpenAfterComposerQ).toBe(false);

        // 3. Mod+/ (Ctrl+/) inside #mgs-composer-input STILL triggers ComposerModelEffortPicker (never stolen)
        await page.keyboard.down("Control");
        await page.keyboard.press("Slash");
        await page.keyboard.up("Control");
        await page.waitForSelector('[data-testid="composer-model-popover"]', { visible: true, timeout: 5_000 });
        expect(
          await page.evaluate(() =>
            Boolean(document.querySelector('[data-testid="shortcut-cheat-sheet-dialog"]')),
          ),
        ).toBe(false);
        await page.keyboard.press("Escape");
        await page.waitForSelector('[data-testid="composer-model-popover"]', { hidden: true, timeout: 5_000 });

        // 4. Single-key '?' outside inputs opens ShortcutCheatSheet, passes A11y audit, and Esc dismisses it
        await page.focus("#mgs-main-content");
        await page.keyboard.down("Shift");
        await page.keyboard.press("Slash");
        await page.keyboard.up("Shift");
        await page.waitForSelector('[data-testid="shortcut-cheat-sheet-dialog"]', { visible: true, timeout: 5_000 });
        expect(await auditVisibleA11y(page, '[data-testid="shortcut-cheat-sheet-dialog"]')).toEqual([]);

        const sheetGroups = await page.evaluate(() =>
          Array.from(
            document.querySelectorAll('[data-testid="shortcut-cheat-sheet-dialog"] section h3'),
          ).map((el) => el.textContent?.trim()),
        );
        expect(sheetGroups).toEqual(["导航与分诊", "对话与输入", "审查与帮助"]);

        await page.keyboard.press("Escape");
        await page.waitForSelector('[data-testid="shortcut-cheat-sheet-dialog"]', { hidden: true, timeout: 5_000 });

        // 5. Mod+Shift+/ opens ShortcutCheatSheet even while composer is focused, and Esc dismisses it
        await page.focus("#mgs-composer-input");
        await page.keyboard.down("Control");
        await page.keyboard.down("Shift");
        await page.keyboard.press("Slash");
        await page.keyboard.up("Shift");
        await page.keyboard.up("Control");
        await page.waitForSelector('[data-testid="shortcut-cheat-sheet-dialog"]', { visible: true, timeout: 5_000 });
        await page.keyboard.press("Escape");
        await page.waitForSelector('[data-testid="shortcut-cheat-sheet-dialog"]', { hidden: true, timeout: 5_000 });

        expect(pageErrors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    45_000,
  );
});
