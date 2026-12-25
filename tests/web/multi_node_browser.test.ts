import { describe, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "puppeteer-core";
import { initProject } from "../../src/core/engine.ts";
import { HubExecutor } from "../../src/hub/executor.ts";
import { NodeTunnelClient } from "../../src/hub/nodes/node_tunnel_client.ts";
import type { NodeRuntimeSnapshot } from "../../src/hub/nodes/types.ts";
import { registerHubProject } from "../../src/hub/registry.ts";
import { startMangosteenServer } from "../../src/server/index.ts";
import { createBrowserTestHarness } from "./browser_helpers.ts";

const { browserEnv, runTest, handles, makeTempGitRepo } = createBrowserTestHarness();

describe("Mangosteen Multi-Node Browser E2E", () => {
  runTest("stays zero-noise in single-node mode and transitions smoothly to multi-node online/offline views", async () => {
    const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-web-multinode-"));
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { name: "UbuntuLocal", automation: { autoCheck: false, autoHeal: false } });
    registerHubProject(repoRoot, { name: "UbuntuLocal", activate: true });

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
    const consoleErrors: string[] = [];
    let tunnelClient: NodeTunnelClient | null = null;
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="mgs-sidebar"]');

      // 1. Single-node standalone mode: zero multi-node grouping noise.
      const singleNodeGroups = await page.$$('[data-testid^="sidebar-node-group-"]');
      expect(singleNodeGroups.length).toBe(0);

      // 2. Open Global Settings -> Nodes section -> create a remote WSL node via UI.
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]');
      await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('[data-testid="global-settings-modal"] button'));
        const nodesBtn = buttons.find((b) => b.textContent?.includes("设备节点"));
        if (nodesBtn) (nodesBtn as HTMLButtonElement).click();
      });
      await page.waitForSelector('[data-testid="nodes-settings-section"]');

      await page.type('[data-testid="new-node-id-input"]', "wsl");
      await page.type('[data-testid="new-node-name-input"]', "Windows WSL");
      await page.click('[data-testid="add-node-submit-btn"]');
      await page.waitForSelector('[data-testid="node-connect-command-text"]');
      const cmdText = await page.$eval('[data-testid="node-connect-command-text"]', (el) => el.textContent ?? "");
      const tokenMatch = /--token\s+(\S+)/.exec(cmdText);
      expect(tokenMatch?.[1]).toBeTruthy();

      // Close modal to inspect sidebar.
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="global-settings-modal"]', { hidden: true });

      // 3. Connect simulated WSL node over real WS tunnel.
      const remoteSnapshot: NodeRuntimeSnapshot = {
        projects: [
          {
            id: "wsl-repo-a1b2c3d4",
            name: "WslRepo",
            root: "/home/win/code/wsl-repo",
            initialized: true,
            isGitRepo: true,
            openCount: 1,
            attentionCount: 0,
            runningCount: 0,
          },
        ],
        harnesses: [],
        activeRuns: [],
        pendingElicitations: [],
        activeCooldowns: [],
        poolCooldowns: {},
      };
      tunnelClient = new NodeTunnelClient({
        hubUrl: server.url,
        nodeId: "wsl",
        token: tokenMatch![1]!,
        version: "7.0.0",
        baseReconnectMs: 100,
        maxReconnectMs: 300,
        getSnapshot: () => remoteSnapshot,
        handleHttp: async (_req, url) => {
          if (url.pathname === "/api/tasks") {
            const isClosedScope = url.searchParams.get("scope") === "closed";
            return new Response(
              JSON.stringify({
                items: [
                  isClosedScope
                    ? {
                        id: "task-wslclosed1",
                        title: "WSL 历史归档任务",
                        status: "closed",
                        tier: "standard",
                        branch: null,
                        worktreePath: null,
                        hasPlan: false,
                        messageCount: 2,
                        queuedCount: 0,
                        checksAllPassed: null,
                        reviewVerdict: null,
                        hasDelivery: false,
                        attentionReason: null,
                        derivedStatus: "closed",
                        isRunning: false,
                        waitingElicitationCount: 0,
                        createdAt: Date.now() - 10_000,
                        updatedAt: Date.now() - 5_000,
                        closedAt: Date.now() - 5_000,
                        diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
                      }
                    : {
                        id: "task-wslui1",
                        title: "WSL 前端联调任务",
                        status: "open",
                        tier: "standard",
                        branch: null,
                        worktreePath: null,
                        hasPlan: false,
                        messageCount: 1,
                        queuedCount: 0,
                        checksAllPassed: null,
                        reviewVerdict: null,
                        hasDelivery: false,
                        attentionReason: null,
                        derivedStatus: "idle",
                        isRunning: false,
                        waitingElicitationCount: 0,
                        createdAt: Date.now(),
                        updatedAt: Date.now(),
                        diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
                      },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
        },
      });
      tunnelClient.start();
      await tunnelClient.waitUntilConnected(5_000);

      // Sidebar should now render both local and wsl device groups, showing WslRepo and its remote task.
      await page.waitForSelector('[data-testid="sidebar-node-group-local"]');
      await page.waitForSelector('[data-testid="sidebar-node-group-wsl"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="sidebar-node-group-wsl"]')?.textContent ?? "").includes("WslRepo"),
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="sidebar-node-group-wsl"]')?.textContent ?? "").includes("WSL 前端联调任务"),
        { timeout: 10_000 },
      );

      // Wait for local empty project to render and finish loading before asserting absence of placeholder text.
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="sidebar-node-group-local"]')?.textContent ?? "").includes("UbuntuLocal") &&
          Boolean(document.querySelector('[data-testid="sidebar-node-group-local"] [data-empty-state="empty"]')),
        { timeout: 10_000 },
      );

      // Online nodes omit redundant "在线" label, and empty projects omit "暂无" placeholder rows.
      const onlineSidebarCheck = await page.evaluate(() => {
        const localText = document.querySelector('[data-testid="sidebar-node-group-local"]')?.textContent ?? "";
        const wslText = document.querySelector('[data-testid="sidebar-node-group-wsl"]')?.textContent ?? "";
        return {
          localHasProject: localText.includes("UbuntuLocal"),
          localHasEmptyPlaceholder: localText.includes("暂无"),
          wslHasRedundantOnline: wslText.includes("在线"),
        };
      });
      expect(onlineSidebarCheck).toEqual({
        localHasProject: true,
        localHasEmptyPlaceholder: false,
        wslHasRedundantOnline: false,
      });

      // Collapse WSL device node -> hides its projects and persists across reload.
      await page.click('[data-testid="sidebar-node-toggle-wsl"]');
      await page.waitForFunction(
        () => !(document.querySelector('[data-testid="sidebar-node-group-wsl"]')?.textContent ?? "").includes("WslRepo"),
        { timeout: 5_000 },
      );
      await page.reload({ waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="sidebar-node-group-wsl"]');
      const stillCollapsedAfterReload = await page.$eval(
        '[data-testid="sidebar-node-group-wsl"]',
        (el) => !(el.textContent ?? "").includes("WslRepo"),
      );
      expect(stillCollapsedAfterReload).toBe(true);

      // Entering closed archive while WSL node is collapsed keeps the node visible and expandable,
      // while hiding the local node that has zero closed tasks.
      await page.click('[data-testid="sidebar-filter-closed"]');
      await page.waitForSelector('[data-testid="sidebar-closed-banner"]', { visible: true });
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="sidebar-node-group-local"]') === null &&
          document.querySelector('[data-testid="sidebar-node-group-wsl"]') !== null,
        { timeout: 10_000 },
      );
      await page.click('[data-testid="sidebar-node-toggle-wsl"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="sidebar-node-group-wsl"]')?.textContent ?? "").includes("WSL 历史归档任务"),
        { timeout: 10_000 },
      );
      await page.click('[data-testid="sidebar-filter-open"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="sidebar-node-group-wsl"]')?.textContent ?? "").includes("WSL 前端联调任务"),
        { timeout: 10_000 },
      );

      // 4. Disconnect WSL node -> sidebar shows offline state without console/page errors.
      tunnelClient.stop();
      tunnelClient = null;
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="sidebar-node-group-wsl"]')?.textContent ?? "").includes("离线"),
        { timeout: 10_000 },
      );

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      tunnelClient?.stop();
      await browser.close();
      if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
      fs.rmSync(hubDir, { recursive: true, force: true });
    }
  }, 45_000);

  runTest("tracks remote node restart and upgrade until new PID reconnects with inline feedback", async () => {
    const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;
    const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-web-node-lifecycle-"));
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    const repoRoot = makeTempGitRepo();
    await initProject(repoRoot, { name: "UbuntuLocal", automation: { autoCheck: false, autoHeal: false } });
    registerHubProject(repoRoot, { name: "UbuntuLocal", activate: true });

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
    const consoleErrors: string[] = [];
    let tunnelClient: NodeTunnelClient | null = null;
    try {
      const page: Page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      await page.goto(server.url, { waitUntil: "networkidle0" });
      await page.waitForSelector('[data-testid="mgs-sidebar"]');

      // Create node via Settings -> Nodes
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="global-settings-modal"]');
      await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('[data-testid="global-settings-modal"] button'));
        const nodesBtn = buttons.find((b) => b.textContent?.includes("设备节点"));
        if (nodesBtn) (nodesBtn as HTMLButtonElement).click();
      });
      await page.waitForSelector('[data-testid="nodes-settings-section"]');

      await page.type('[data-testid="new-node-id-input"]', "wsl");
      await page.type('[data-testid="new-node-name-input"]', "Windows WSL");
      await page.click('[data-testid="add-node-submit-btn"]');
      await page.waitForSelector('[data-testid="node-connect-command-text"]');
      const cmdText = await page.$eval('[data-testid="node-connect-command-text"]', (el) => el.textContent ?? "");
      const token = /--token\s+(\S+)/.exec(cmdText)?.[1] ?? "";
      expect(token).toBeTruthy();

      let currentPid = 1001;
      let currentCommit = "aaa1111deadbeef";
      const emptySnap: NodeRuntimeSnapshot = {
        projects: [],
        harnesses: [],
        activeRuns: [],
        pendingElicitations: [],
        activeCooldowns: [],
        poolCooldowns: {},
      };

      const startSimulatedNode = async (pid: number, commit: string) => {
        currentPid = pid;
        currentCommit = commit;
        const client = new NodeTunnelClient({
          hubUrl: server.url,
          nodeId: "wsl",
          token,
          version: "1.0.0",
          commit,
          baseReconnectMs: 100,
          maxReconnectMs: 300,
          getSnapshot: () => emptySnap,
          handleHttp: async (req, url) => {
            if (req.method === "GET" && url.pathname === "/api/health") {
              return new Response(
                JSON.stringify({
                  ok: true,
                  serverPid: currentPid,
                  version: "1.0.0",
                  commit: currentCommit,
                  installMode: "source",
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              );
            }
            if (req.method === "POST" && url.pathname === "/api/hub/restart") {
              const prev = currentPid;
              setTimeout(() => {
                client.stop();
                setTimeout(() => {
                  void startSimulatedNode(prev + 1001, currentCommit).then((next) => {
                    tunnelClient = next;
                  });
                }, 400);
              }, 200);
              return new Response(
                JSON.stringify({ ok: true, scheduled: true, strategy: "service", previousPid: prev }),
                { status: 202, headers: { "Content-Type": "application/json" } },
              );
            }
            if (req.method === "POST" && url.pathname === "/api/hub/upgrade") {
              const prev = currentPid;
              await new Promise((r) => setTimeout(r, 350));
              setTimeout(() => {
                client.stop();
                setTimeout(() => {
                  void startSimulatedNode(prev + 1001, "bbb2222cafebabe").then((next) => {
                    tunnelClient = next;
                  });
                }, 400);
              }, 200);
              return new Response(
                JSON.stringify({
                  ok: true,
                  mode: "source",
                  previousVersion: "1.0.0",
                  targetVersion: null,
                  previousPid: prev,
                  restarting: true,
                  message: "已拉取最新源码并刷新依赖，正在重启节点服务…",
                }),
                { status: 202, headers: { "Content-Type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
          },
        });
        client.start();
        await client.waitUntilConnected(5_000);
        return client;
      };

      tunnelClient = await startSimulatedNode(1001, "aaa1111deadbeef");

      // Node row should display version + short commit + connected timestamp.
      await page.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="node-row-wsl"]')?.textContent ?? "";
          return text.includes("v1.0.0 (aaa1111)") && text.includes("连接于");
        },
        { timeout: 10_000 },
      );

      // 1. Trigger Restart -> shows inline in-progress state, then confirms new PID reconnected.
      await page.click('[data-testid="node-restart-btn-wsl"]');
      await page.waitForSelector('[data-testid="node-op-status-wsl"]', { timeout: 5_000 });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="node-op-notice-wsl"]')?.textContent ?? "").includes("已重启上线"),
        { timeout: 15_000 },
      );
      expect(currentPid).toBe(2002);

      // 2. Trigger Upgrade -> switch away to another settings tab and back ->
      //    in-progress state and disabled buttons persist, then new commit notice appears.
      await page.click('[data-testid="node-upgrade-btn-wsl"]');
      await page.waitForSelector('[data-testid="node-op-status-wsl"]', { timeout: 5_000 });
      await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('[data-testid="global-settings-modal"] button'));
        const generalBtn = buttons.find((b) => b.textContent?.includes("常规"));
        if (generalBtn) (generalBtn as HTMLButtonElement).click();
      });
      await page.waitForSelector('[data-testid="nodes-settings-section"]', { hidden: true, timeout: 5_000 });
      await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('[data-testid="global-settings-modal"] button'));
        const nodesBtn = buttons.find((b) => b.textContent?.includes("设备节点"));
        if (nodesBtn) (nodesBtn as HTMLButtonElement).click();
      });
      await page.waitForSelector('[data-testid="nodes-settings-section"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="node-op-status-wsl"]', { timeout: 5_000 });
      const stillDisabledAfterTabSwitch = await page.$eval(
        '[data-testid="node-upgrade-btn-wsl"]',
        (el) => (el as HTMLButtonElement).disabled,
      );
      expect(stillDisabledAfterTabSwitch).toBe(true);
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="node-op-notice-wsl"]')?.textContent ?? "").includes("更新并重启完成"),
        { timeout: 15_000 },
      );
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="node-row-wsl"]')?.textContent ?? "").includes("v1.0.0 (bbb2222)"),
        { timeout: 10_000 },
      );
      expect(currentPid).toBe(3003);

      expect(pageErrors).toEqual([]);
      // Ignore expected transient 502/503 network logs while node intentionally disconnects during simulated restart.
      const unexpectedConsoleErrors = consoleErrors.filter((m) => !/\b(502|503)\b/.test(m));
      expect(unexpectedConsoleErrors).toEqual([]);
    } finally {
      tunnelClient?.stop();
      await browser.close();
      if (prevHubDir === undefined) delete process.env.MANGOSTEEN_HUB_DIR;
      else process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
      fs.rmSync(hubDir, { recursive: true, force: true });
    }
  }, 45_000);
});
