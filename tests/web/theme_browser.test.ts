import { describe, expect } from "bun:test";
import type { Page } from "puppeteer-core";
import { initProject } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen Browser Theme Mode (Light / Dark / Follow Device)", () => {
  runTest("supports light, dark, and follow-device theme switching with live prefers-color-scheme updates", async () => {
    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, {
      name: "ThemeDemo",
      automation: { autoCheck: false, autoHeal: false },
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
    const consoleErrors: string[] = [];

    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
      });
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      // Default fresh state should follow device color scheme (start with dark OS).
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="sidebar-theme-btn"]');

      const readThemeState = () =>
        page.evaluate(() => ({
          dataTheme: document.documentElement.getAttribute("data-theme"),
          dataThemeMode: document.documentElement.getAttribute("data-theme-mode"),
          stored: window.localStorage.getItem("mgs.theme"),
        }));

      expect(await readThemeState()).toEqual({
        dataTheme: "dark",
        dataThemeMode: "system",
        stored: null,
      });

      // Live OS change to light updates DOM automatically in follow-device mode.
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
      await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "light");
      expect(await readThemeState()).toEqual({
        dataTheme: "light",
        dataThemeMode: "system",
        stored: null,
      });

      // Switch to explicit dark via sidebar theme menu.
      await page.click('[data-testid="sidebar-theme-btn"]');
      await page.waitForSelector('[data-testid="sidebar-theme-dark"]');
      await page.click('[data-testid="sidebar-theme-dark"]');
      await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
      expect(await readThemeState()).toEqual({
        dataTheme: "dark",
        dataThemeMode: "dark",
        stored: "dark",
      });

      // Real OS color-scheme transitions (light -> dark -> light) while in explicit dark mode
      // must NOT override the explicit choice.
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
      await page.waitForFunction(() => !window.matchMedia("(prefers-color-scheme: dark)").matches);
      expect(await readThemeState()).toEqual({
        dataTheme: "dark",
        dataThemeMode: "dark",
        stored: "dark",
      });

      // Delayed cross-tab storage event must read authoritative localStorage rather than stale event.newValue.
      await page.evaluate(() => {
        window.localStorage.setItem("mgs.theme", "dark");
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "mgs.theme",
            oldValue: "dark",
            newValue: "light",
            storageArea: window.localStorage,
          }),
        );
      });
      expect(await readThemeState()).toEqual({
        dataTheme: "dark",
        dataThemeMode: "dark",
        stored: "dark",
      });

      // Cross-tab localStorage.clear() (key === null) restores follow-device mode immediately.
      await page.evaluate(() => {
        window.localStorage.clear();
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: null,
            storageArea: window.localStorage,
          }),
        );
      });
      await page.waitForFunction(
        () =>
          document.documentElement.getAttribute("data-theme") === "light" &&
          document.documentElement.getAttribute("data-theme-mode") === "system",
      );
      expect(await readThemeState()).toEqual({
        dataTheme: "light",
        dataThemeMode: "system",
        stored: null,
      });

      // Switch back to explicit dark so Global Search Dialog & Global Settings flow stays covered.
      await page.click('[data-testid="sidebar-theme-btn"]');
      await page.waitForSelector('[data-testid="sidebar-theme-dark"]');
      await page.click('[data-testid="sidebar-theme-dark"]');
      await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");

      // Open Global Search Dialog while in dark mode and verify "主题跟随设备" quick action is available.
      await page.click('[data-testid="sidebar-search-btn"]');
      await page.waitForSelector('[data-testid="global-search-dialog"]');
      const hasFollowDeviceAction = await page.evaluate(() =>
        (document.querySelector('[data-testid="global-search-dialog"]')?.textContent ?? "").includes("主题跟随设备"),
      );
      expect(hasFollowDeviceAction).toBe(true);
      await page.keyboard.press("Escape");

      // Open Global Settings and select "跟随设备" in SegmentedControl.
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="global-theme-system"]');
      await page.click('[data-testid="global-theme-system"]');
      await page.waitForFunction(
        () =>
          document.documentElement.getAttribute("data-theme") === "light" &&
          document.documentElement.getAttribute("data-theme-mode") === "system",
      );
      expect(await readThemeState()).toEqual({
        dataTheme: "light",
        dataThemeMode: "system",
        stored: "system",
      });

      // OS switches back to dark -> page follows automatically and persists "system" across reload.
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
      await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");

      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="sidebar-theme-btn"]');
      expect(await readThemeState()).toEqual({
        dataTheme: "dark",
        dataThemeMode: "system",
        stored: "system",
      });

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
