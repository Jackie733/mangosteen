import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { AutomationService } from "../../src/hub/automations.ts";
import { queryGitee } from "../../src/hub/automation_gitee.ts";
import * as path from "node:path";
import type { Browser, Page } from "puppeteer-core";
import { buildDesktopUi } from "../../scripts/build-desktop-ui.ts";
import { resolveTestBrowser } from "../web/browser_env.ts";
import { startMockDeviceHub, type RunningMockDeviceHub } from "./mock_device_hub.ts";

const ROOT = path.resolve(import.meta.dir, "../..");
const DIST_DIR = path.join(ROOT, "apps", "desktop", "dist");
const CAPTURE_DIR = process.env.MANGOSTEEN_CAPTURE_DESKTOP_UI?.trim() || "";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

function buildMockFixtures() {
  const now = Date.now();
  const sources = [
    {
      profileId: "wsl-ubuntu",
      runtimeId: "11111111-1111-1111-1111-111111111111",
      observedRuntimeId: null,
      name: "本机 WSL (Ubuntu)",
      kind: "local_wsl",
      url: "http://127.0.0.1:4318",
      wslDistro: "Ubuntu",
      sshTarget: null,
      useSshTunnel: false,
      generation: 3,
      status: "online",
      stale: false,
      lastSeenAt: now - 30_000,
      error: null,
      hubVersion: "1.2.0",
      capabilities: ["scope-local", "automations"],
      bridgeUrl: "http://wsl111.localhost:4319",
      legacyAggregatedUrl: null,
      localServiceStatus: { state: "running", version: "1.2.0", pid: 4821, detail: "systemd user" },
      directStatus: { state: "online", via: "wsl_loopback", detail: null },
      mobileExportStatus: {
        state: "connected",
        enabled: true,
        connected: true,
        configured: true,
        nodeId: "wsl",
        hubUrl: "http://127.0.0.1:14318",
        error: null,
      },
      keepaliveStatus: {
        supported: true,
        enabled: true,
        active: true,
        taskName: "Mangosteen-WSL-Ubuntu",
        distro: "Ubuntu",
        detail: "登录后自动保持 WSL 运行",
      },
      projects: [
        {
          profileId: "wsl-ubuntu",
          runtimeId: "11111111-1111-1111-1111-111111111111",
          profileName: "本机 WSL (Ubuntu)",
          id: "__general__",
          name: "通用会话",
          root: "",
          isGeneral: true,
          initialized: true,
          isGitRepo: false,
          openCount: 1,
          attentionCount: 0,
          runningCount: 0,
          online: true,
          stale: false,
        },
        {
          profileId: "wsl-ubuntu",
          runtimeId: "11111111-1111-1111-1111-111111111111",
          profileName: "本机 WSL (Ubuntu)",
          id: "mangosteen",
          name: "mangosteen",
          root: "/home/dev/code/mangosteen",
          isGeneral: false,
          initialized: true,
          isGitRepo: true,
          openCount: 3,
          attentionCount: 1,
          runningCount: 1,
          online: true,
          stale: false,
        },
        {
          profileId: "wsl-ubuntu",
          runtimeId: "11111111-1111-1111-1111-111111111111",
          profileName: "本机 WSL (Ubuntu)",
          id: "demo",
          name: "demo",
          root: "/home/dev/code/demo",
          isGeneral: false,
          initialized: true,
          isGitRepo: true,
          openCount: 1,
          attentionCount: 0,
          runningCount: 0,
          online: true,
          stale: false,
        },
      ],
      inbox: {
        attention: [
          {
            profileId: "wsl-ubuntu",
            runtimeId: "11111111-1111-1111-1111-111111111111",
            profileName: "本机 WSL (Ubuntu)",
            generation: 3,
            projectId: "mangosteen",
            projectName: "mangosteen",
            isGeneral: false,
            taskId: "task-desktop01",
            title: "重构桌面端内置 UI 为 React 19 + coss UI",
            derivedStatus: "needs_attention",
            isRunning: false,
            updatedAt: now - 120_000,
            attentionReason: "等待确认执行数据库迁移命令",
            waitingElicitationCount: 1,
            task: {
              id: "task-desktop01",
              title: "重构桌面端内置 UI 为 React 19 + coss UI",
              branch: "feat/desktop-react-ui",
              diffStats: { filesChanged: 14, additions: 842, deletions: 310 },
            },
          },
        ],
        running: [
          {
            profileId: "wsl-ubuntu",
            runtimeId: "11111111-1111-1111-1111-111111111111",
            profileName: "本机 WSL (Ubuntu)",
            generation: 3,
            projectId: "mangosteen",
            projectName: "mangosteen",
            isGeneral: false,
            taskId: "task-build02",
            title: "运行全量 Chromium E2E 回归套件",
            derivedStatus: "running",
            isRunning: true,
            updatedAt: now - 45_000,
            attentionReason: null,
            waitingElicitationCount: 0,
            task: {
              id: "task-build02",
              title: "运行全量 Chromium E2E 回归套件",
              branch: "feat/desktop-react-ui",
              diffStats: { filesChanged: 4, additions: 120, deletions: 18 },
            },
          },
        ],
        allActive: [],
        attentionCount: 1,
        runningCount: 1,
      },
      tasks: [
        {
          profileId: "wsl-ubuntu",
          runtimeId: "11111111-1111-1111-1111-111111111111",
          profileName: "本机 WSL (Ubuntu)",
          generation: 3,
          projectId: "mangosteen",
          projectName: "mangosteen",
          isGeneral: false,
          taskId: "task-desktop01",
          title: "重构桌面端内置 UI 为 React 19 + coss UI",
          derivedStatus: "needs_attention",
          isRunning: false,
          updatedAt: now - 120_000,
          attentionReason: "等待确认执行数据库迁移命令",
          waitingElicitationCount: 1,
          task: {
            id: "task-desktop01",
            title: "重构桌面端内置 UI 为 React 19 + coss UI",
            branch: "feat/desktop-react-ui",
            diffStats: { filesChanged: 14, additions: 842, deletions: 310 },
          },
        },
        {
          profileId: "wsl-ubuntu",
          runtimeId: "11111111-1111-1111-1111-111111111111",
          profileName: "本机 WSL (Ubuntu)",
          generation: 3,
          projectId: "mangosteen",
          projectName: "mangosteen",
          isGeneral: false,
          taskId: "task-build02",
          title: "运行全量 Chromium E2E 回归套件",
          derivedStatus: "running",
          isRunning: true,
          updatedAt: now - 45_000,
          attentionReason: null,
          waitingElicitationCount: 0,
          task: {
            id: "task-build02",
            title: "运行全量 Chromium E2E 回归套件",
            branch: "feat/desktop-react-ui",
            diffStats: { filesChanged: 4, additions: 120, deletions: 18 },
          },
        },
        {
          profileId: "wsl-ubuntu",
          runtimeId: "11111111-1111-1111-1111-111111111111",
          profileName: "本机 WSL (Ubuntu)",
          generation: 3,
          projectId: "demo",
          projectName: "demo",
          isGeneral: false,
          taskId: "task-wsl-demo1",
          title: "优化本地 WSL 并发缓存索引",
          derivedStatus: "idle",
          isRunning: false,
          updatedAt: now - 60_000,
          attentionReason: null,
          waitingElicitationCount: 0,
          task: {
            id: "task-wsl-demo1",
            title: "优化本地 WSL 并发缓存索引",
            branch: "feat/wsl-cache-index",
            diffStats: { filesChanged: 3, additions: 96, deletions: 14 },
          },
        },
        {
          profileId: "wsl-ubuntu",
          runtimeId: "11111111-1111-1111-1111-111111111111",
          profileName: "本机 WSL (Ubuntu)",
          generation: 3,
          projectId: "__general__",
          projectName: "通用对话",
          isGeneral: true,
          taskId: "task-gen-wsl1",
          title: "整理本周桌面端发布清单",
          derivedStatus: "idle",
          isRunning: false,
          updatedAt: now - 80_000,
          attentionReason: null,
          waitingElicitationCount: 0,
          task: {
            id: "task-gen-wsl1",
            title: "整理本周桌面端发布清单",
          },
        },
      ],
      elicitations: [
        {
          profileId: "wsl-ubuntu",
          runtimeId: "11111111-1111-1111-1111-111111111111",
          profileName: "本机 WSL (Ubuntu)",
          generation: 3,
          projectId: "mangosteen",
          projectName: "mangosteen",
          taskId: "task-desktop01",
          taskTitle: "重构桌面端内置 UI 为 React 19 + coss UI",
          runId: "run-01",
          elicitationId: "elicit-01",
          message: "是否允许执行 `bun run build:ui && cargo test` 验证 Tauri 桌面打包？",
          mode: "form",
          fields: [],
          createdAt: now - 90_000,
        },
      ],
    },
    {
      profileId: "ssh-ubuntu",
      runtimeId: "22222222-2222-2222-2222-222222222222",
      observedRuntimeId: null,
      name: "Ubuntu 构建机",
      kind: "remote_ssh",
      url: "http://127.0.0.1:4318",
      wslDistro: null,
      sshTarget: "ubuntu-dev",
      useSshTunnel: true,
      generation: 2,
      status: "online",
      stale: false,
      lastSeenAt: now - 60_000,
      error: null,
      hubVersion: "1.2.0",
      capabilities: ["scope-local"],
      bridgeUrl: "http://ssh222.localhost:4319",
      legacyAggregatedUrl: null,
      localServiceStatus: { state: "running", version: "1.2.0", pid: 9102, detail: "systemd" },
      directStatus: { state: "online", via: "ssh_tunnel", detail: "ssh://ubuntu-dev" },
      mobileExportStatus: {
        state: "disabled",
        enabled: false,
        connected: false,
        configured: false,
        nodeId: null,
        hubUrl: null,
        error: null,
      },
      keepaliveStatus: {
        supported: false,
        enabled: false,
        active: false,
        taskName: null,
        distro: null,
        detail: "仅 Windows WSL 需要保活",
      },
      projects: [
        {
          profileId: "ssh-ubuntu",
          runtimeId: "22222222-2222-2222-2222-222222222222",
          profileName: "Ubuntu 构建机",
          id: "demo",
          name: "demo",
          root: "/srv/code/demo",
          isGeneral: false,
          initialized: true,
          isGitRepo: true,
          openCount: 2,
          attentionCount: 1,
          runningCount: 0,
          online: true,
          stale: false,
        },
      ],
      inbox: {
        attention: [
          {
            profileId: "ssh-ubuntu",
            runtimeId: "22222222-2222-2222-2222-222222222222",
            profileName: "Ubuntu 构建机",
            generation: 2,
            projectId: "demo",
            projectName: "demo",
            isGeneral: false,
            taskId: "task-ci09",
            title: "修复 ARM64 交叉编译缓存命中率",
            derivedStatus: "ready_to_deliver",
            isRunning: false,
            updatedAt: now - 300_000,
            attentionReason: "全部检查通过，可合并交付",
            waitingElicitationCount: 0,
            task: {
              id: "task-ci09",
              title: "修复 ARM64 交叉编译缓存命中率",
              branch: "fix/arm64-cache",
              diffStats: { filesChanged: 2, additions: 45, deletions: 12 },
            },
          },
        ],
        running: [],
        allActive: [],
        attentionCount: 1,
        runningCount: 0,
      },
      tasks: [
        {
          profileId: "ssh-ubuntu",
          runtimeId: "22222222-2222-2222-2222-222222222222",
          profileName: "Ubuntu 构建机",
          generation: 2,
          projectId: "demo",
          projectName: "demo",
          isGeneral: false,
          taskId: "task-ci09",
          title: "修复 ARM64 交叉编译缓存命中率",
          derivedStatus: "ready_to_deliver",
          isRunning: false,
          updatedAt: now - 300_000,
          attentionReason: "全部检查通过，可合并交付",
          waitingElicitationCount: 0,
          task: {
            id: "task-ci09",
            title: "修复 ARM64 交叉编译缓存命中率",
            branch: "fix/arm64-cache",
            diffStats: { filesChanged: 2, additions: 45, deletions: 12 },
          },
        },
        {
          profileId: "ssh-ubuntu",
          runtimeId: "22222222-2222-2222-2222-222222222222",
          profileName: "Ubuntu 构建机",
          generation: 2,
          projectId: "__general__",
          projectName: "通用对话",
          isGeneral: true,
          taskId: "task-gen-ssh1",
          title: "排查构建机磁盘占用",
          derivedStatus: "idle",
          isRunning: false,
          updatedAt: now - 95_000,
          attentionReason: null,
          waitingElicitationCount: 0,
          task: {
            id: "task-gen-ssh1",
            title: "排查构建机磁盘占用",
          },
        },
      ],
      elicitations: [],
    },
    {
      profileId: "ssh-legacy",
      runtimeId: "33333333-3333-3333-3333-333333333333",
      observedRuntimeId: null,
      name: "实验室 GPU 主机",
      kind: "remote_ssh",
      url: "http://127.0.0.1:4318",
      wslDistro: null,
      sshTarget: "192.168.1.116",
      useSshTunnel: true,
      generation: 1,
      status: "upgrade_required",
      stale: true,
      lastSeenAt: now - 3_600_000,
      error: "该服务未声明 scope-local 能力，请先升级 Runtime",
      hubVersion: "0.9.8",
      capabilities: [],
      bridgeUrl: null,
      legacyAggregatedUrl: "http://leg333.localhost:4319",
      localServiceStatus: { state: "running", version: "0.9.8", pid: 1200, detail: "旧版本服务" },
      directStatus: { state: "upgrade_required", via: "ssh_tunnel", detail: "缺少 scope-local" },
      mobileExportStatus: {
        state: "unsupported",
        enabled: false,
        connected: false,
        nodeId: null,
        hubUrl: null,
        error: null,
      },
      keepaliveStatus: {
        supported: false,
        enabled: false,
        active: false,
        taskName: null,
        distro: null,
        detail: null,
      },
      projects: [
        {
          profileId: "ssh-legacy",
          runtimeId: "33333333-3333-3333-3333-333333333333",
          profileName: "实验室 GPU 主机",
          id: "ml-train",
          name: "ml-train",
          root: "/data/ml-train",
          isGeneral: false,
          initialized: true,
          isGitRepo: true,
          openCount: 0,
          attentionCount: 0,
          runningCount: 0,
          online: false,
          stale: true,
        },
      ],
      inbox: { attention: [], running: [], allActive: [], attentionCount: 0, runningCount: 0 },
      elicitations: [],
    },
  ];

  const profiles = [
    {
      id: "wsl-ubuntu",
      name: "本机 WSL (Ubuntu)",
      url: "http://127.0.0.1:4318",
      kind: "local_wsl",
      wslDistro: "Ubuntu",
      sshTarget: null,
      sshRemotePort: null,
      useSshTunnel: false,
      hasPassword: false,
      isActive: true,
      runtimeId: "11111111-1111-1111-1111-111111111111",
      observedRuntimeId: null,
      includeInWorkspace: true,
      wslKeepaliveEnabled: true,
      bridgeHost: "wsl111.localhost:4319",
      connectionStatus: "online",
      lastSeenAt: now - 30_000,
      lastError: null,
      createdAt: now - 86_400_000,
      updatedAt: now - 30_000,
    },
    {
      id: "ssh-ubuntu",
      name: "Ubuntu 构建机",
      url: "http://127.0.0.1:4318",
      kind: "remote_ssh",
      wslDistro: null,
      sshTarget: "ubuntu-dev",
      sshRemotePort: 4318,
      useSshTunnel: true,
      hasPassword: false,
      isActive: false,
      runtimeId: "22222222-2222-2222-2222-222222222222",
      observedRuntimeId: null,
      includeInWorkspace: true,
      wslKeepaliveEnabled: false,
      bridgeHost: "ssh222.localhost:4319",
      connectionStatus: "online",
      lastSeenAt: now - 60_000,
      lastError: null,
      createdAt: now - 86_400_000,
      updatedAt: now - 60_000,
    },
    {
      id: "ssh-legacy",
      name: "实验室 GPU 主机",
      url: "http://127.0.0.1:4318",
      kind: "remote_ssh",
      wslDistro: null,
      sshTarget: "192.168.1.116",
      sshRemotePort: 4318,
      useSshTunnel: true,
      hasPassword: false,
      isActive: false,
      runtimeId: "33333333-3333-3333-3333-333333333333",
      observedRuntimeId: null,
      includeInWorkspace: true,
      wslKeepaliveEnabled: false,
      bridgeHost: "leg333.localhost:4319",
      connectionStatus: "upgrade_required",
      lastSeenAt: now - 3_600_000,
      lastError: "缺少 scope-local",
      createdAt: now - 86_400_000,
      updatedAt: now - 3_600_000,
    },
    {
      id: "manual-mismatch",
      name: "测试机 (身份变更)",
      url: "http://192.168.1.99:4318",
      kind: "manual_url",
      wslDistro: null,
      sshTarget: null,
      sshRemotePort: null,
      useSshTunnel: false,
      hasPassword: true,
      isActive: false,
      runtimeId: "44444444-4444-4444-4444-444444444444",
      observedRuntimeId: "99999999-9999-9999-9999-999999999999",
      includeInWorkspace: false,
      wslKeepaliveEnabled: false,
      bridgeHost: "mis444.localhost:4319",
      connectionStatus: "identity_mismatch",
      lastSeenAt: null,
      lastError: "runtimeId 不匹配",
      createdAt: now - 86_400_000,
      updatedAt: now - 10_000,
    },
    {
      id: "manual-unjoined",
      name: "本机旧 Hub",
      url: "http://127.0.0.1:4320",
      kind: "manual_url",
      wslDistro: null,
      sshTarget: null,
      sshRemotePort: null,
      useSshTunnel: false,
      hasPassword: false,
      isActive: false,
      runtimeId: null,
      observedRuntimeId: null,
      includeInWorkspace: false,
      wslKeepaliveEnabled: false,
      bridgeHost: "old555.localhost:4319",
      connectionStatus: "idle",
      lastSeenAt: null,
      lastError: null,
      createdAt: now - 86_400_000,
      updatedAt: now - 20_000,
    },
  ];

  const snapshot = {
    sources,
    mergedAttention: [sources[0]!.inbox.attention[0]!, sources[1]!.inbox.attention[0]!],
    mergedRunning: [sources[0]!.inbox.running[0]!],
    mergedTasks: [...(sources[0]!.tasks ?? []), ...(sources[1]!.tasks ?? [])],
    mergedElicitations: [sources[0]!.elicitations[0]!],
    unjoinedProfiles: [profiles[3]!, profiles[4]!],
    activeProfileId: "wsl-ubuntu",
    badgeCount: 2,
    generatedAt: now,
  };

  const quickProjects = {
    connected: true,
    onlineSourceCount: 2,
    totalSourceCount: 3,
    hubName: "工作空间",
    activeProfileId: "wsl-ubuntu",
    activeProjectId: null,
    projects: [
      {
        profileId: "wsl-ubuntu",
        runtimeId: "11111111-1111-1111-1111-111111111111",
        profileName: "本机 WSL (Ubuntu)",
        generation: 3,
        id: "__general__",
        name: "通用会话",
        root: "",
        nodeId: "local",
        nodeName: "本机 WSL (Ubuntu)",
        online: true,
        stale: false,
        isGeneral: true,
      },
      {
        profileId: "wsl-ubuntu",
        runtimeId: "11111111-1111-1111-1111-111111111111",
        profileName: "本机 WSL (Ubuntu)",
        generation: 3,
        id: "mangosteen",
        name: "mangosteen",
        root: "/home/dev/code/mangosteen",
        nodeId: "local",
        nodeName: "本机 WSL (Ubuntu)",
        online: true,
        stale: false,
        isGeneral: false,
      },
      {
        profileId: "ssh-ubuntu",
        runtimeId: "22222222-2222-2222-2222-222222222222",
        profileName: "Ubuntu 构建机",
        generation: 2,
        id: "demo",
        name: "demo",
        root: "/srv/code/demo",
        nodeId: "local",
        nodeName: "Ubuntu 构建机",
        online: true,
        stale: false,
        isGeneral: false,
      },
      {
        profileId: "ssh-legacy",
        runtimeId: "33333333-3333-3333-3333-333333333333",
        profileName: "实验室 GPU 主机",
        generation: 1,
        id: "ml-train",
        name: "ml-train",
        root: "/data/ml-train",
        nodeId: "local",
        nodeName: "实验室 GPU 主机",
        online: false,
        stale: true,
        isGeneral: false,
      },
    ],
    error: null,
  };

  const traySnapshot = {
    connected: true,
    onlineSourceCount: 2,
    totalSourceCount: 3,
    hubName: "工作空间",
    hubUrl: null,
    badgeCount: 2,
    sources,
    tasks: [
      sources[0]!.inbox.attention[0]!,
      sources[1]!.inbox.attention[0]!,
      sources[0]!.inbox.running[0]!,
    ],
    elicitations: [sources[0]!.elicitations[0]!],
    error: null,
  };

  const desktopInfo = {
    version: "1.1.0",
    platform: "windows",
    arch: "x86_64",
    bridgeBaseUrl: "http://127.0.0.1:4319",
    bridgeUrl: "http://127.0.0.1:4319",
    bridgePort: 4319,
    activeProfileId: "wsl-ubuntu",
    activeProfileName: "本机 WSL (Ubuntu)",
    activeHubUrl: "http://127.0.0.1:4318",
    activeProfileKind: "local_wsl",
    activeProfileUsesSshTunnel: false,
    activeProfileIsLocal: true,
    windowProfileId: null,
    windowRuntimeId: null,
    windowMode: "bundled",
    workspaceMode: true,
    badgeManagedByDesktop: true,
    nativeWatcherNotifications: true,
    closeToTray: true,
    preferredEditor: "cursor",
    quickBarShortcut: "CommandOrControl+Shift+M",
  };

  const envInfo = {
    platform: "windows",
    arch: "x86_64",
    localHubReachable: true,
    localHubVersion: "1.2.0",
    localMgsPath: null,
    wslDistros: ["Ubuntu", "Debian"],
    sshAvailable: true,
    sshHosts: ["ubuntu-dev", "gpu-lab", "prod-bastion"],
  };

  return { desktopInfo, envInfo, profiles, snapshot, quickProjects, traySnapshot };
}

async function injectMockTauri(
  page: Page,
  fixtures: ReturnType<typeof buildMockFixtures>,
  options?: {
    theme?: "light" | "dark";
    answerMode?: "ok" | "conflict" | "timeout";
    dispatchMode?: "ok" | "timeout";
    trayMode?: "normal" | "unreachable" | "clear";
    bridgeRoutes?: Record<
      string,
      { apiBaseUrl: string; runtimeId: string; generation: number; error?: string }
    >;
    pendingNavigation?: Record<string, unknown> | null;
  },
) {
  await page.evaluateOnNewDocument(
    (payload) => {
      try {
        window.localStorage.setItem("mgs.theme", payload.theme || "light");
      } catch {}

      const calls: Array<{ cmd: string; args: unknown }> = [];
      (window as unknown as { __TAURI_CALLS__: typeof calls }).__TAURI_CALLS__ = calls;

      const fixturesData = payload.fixtures;
      const listeners = new Map<string, Array<(ev: { payload: unknown }) => void>>();
      let pendingNav = payload.pendingNavigation ?? null;

      (
        window as unknown as {
          __EMIT_TAURI_EVENT__: (name: string, evPayload: unknown) => void;
        }
      ).__EMIT_TAURI_EVENT__ = (name: string, evPayload: unknown) => {
        const list = listeners.get(name) ?? [];
        for (const fn of list) {
          fn({ payload: evPayload });
        }
      };

      (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
        core: {
          invoke: async (cmd: string, args?: Record<string, unknown>) => {
            calls.push({ cmd, args: args ?? null });
            switch (cmd) {
              case "desktop_get_info":
                return fixturesData.desktopInfo;
              case "desktop_detect_environment":
                return fixturesData.envInfo;
              case "desktop_list_profiles":
                return fixturesData.profiles;
              case "desktop_workspace_snapshot":
              case "desktop_refresh_workspace":
                return fixturesData.snapshot;
              case "desktop_take_overview_notice":
                return null;
              case "desktop_take_pending_navigation": {
                const taken = pendingNav;
                pendingNav = null;
                return taken;
              }
              case "desktop_ensure_profile_bridge": {
                const profileId = String(args?.profileId ?? "");
                const mode = String(args?.mode ?? "local");
                const route = payload.bridgeRoutes?.[profileId];
                if (!route) {
                  throw new Error(`未找到目标 Hub 配置: ${profileId}`);
                }
                if (route.error) {
                  throw new Error(route.error);
                }
                return {
                  profileId,
                  runtimeId: route.runtimeId,
                  generation: route.generation,
                  mode,
                  apiBaseUrl: route.apiBaseUrl,
                  status: "online",
                };
              }
              case "desktop_quick_list_projects":
                return fixturesData.quickProjects;
              case "desktop_quick_dispatch_task":
                if (payload.dispatchMode === "timeout") {
                  throw new Error("request timed out");
                }
                return {
                  profileId: (args?.input as { profileId?: string })?.profileId ?? "wsl-ubuntu",
                  runtimeId: "11111111-1111-1111-1111-111111111111",
                  taskId: "task-new99",
                  projectId: (args?.input as { projectId?: string })?.projectId ?? "mangosteen",
                  title: "New Task",
                };
              case "desktop_tray_snapshot":
                if (payload.trayMode === "unreachable") {
                  return {
                    ...fixturesData.traySnapshot,
                    connected: false,
                    onlineSourceCount: 0,
                    totalSourceCount: 2,
                    sources: fixturesData.snapshot.sources
                      .slice(0, 2)
                      .map((s: Record<string, unknown>) => ({ ...s, status: "offline", stale: true })),
                    tasks: [],
                    elicitations: [],
                    error: "本机 WSL (Ubuntu)（离线）；Ubuntu 构建机（离线）",
                  };
                }
                if (payload.trayMode === "clear") {
                  return {
                    ...fixturesData.traySnapshot,
                    tasks: [],
                    elicitations: [],
                  };
                }
                return fixturesData.traySnapshot;
              case "desktop_tray_answer_elicitation":
                if (payload.answerMode === "conflict") {
                  return { ok: false, conflict: true, unknownOutcome: false, message: "该确认项已在其他端处理，已刷新状态" };
                }
                if (payload.answerMode === "timeout") {
                  return { ok: false, conflict: false, unknownOutcome: true, message: "结果未知，请刷新确认" };
                }
                return { ok: true, conflict: false, unknownOutcome: false, message: "已提交确认并刷新" };
              case "desktop_check_update":
                return {
                  currentVersion: "1.1.0",
                  latestVersion: "1.1.0",
                  updateAvailable: false,
                  releaseUrl: null,
                  downloadUrl: null,
                  error: null,
                };
              case "desktop_set_close_to_tray":
                return Boolean(args?.enabled);
              case "desktop_set_quickbar_shortcut":
                return String(args?.shortcut || "CommandOrControl+Shift+M");
              case "desktop_rebind_runtime":
                return {
                  profile: fixturesData.profiles[3],
                  profiles: fixturesData.profiles,
                  snapshot: fixturesData.snapshot,
                };
              case "desktop_save_profile":
                return fixturesData.profiles;
              case "desktop_join_workspace":
                return {
                  profile: fixturesData.profiles[4],
                  profiles: fixturesData.profiles,
                  snapshot: fixturesData.snapshot,
                };
              case "desktop_set_wsl_keepalive":
                return {
                  profile: fixturesData.profiles[0],
                  keepaliveStatus: {
                    supported: true,
                    enabled: Boolean(args?.enabled),
                    active: Boolean(args?.enabled),
                    taskName: "Mangosteen-WSL-Ubuntu",
                    distro: "Ubuntu",
                  },
                };
              case "desktop_get_app_preferences":
                return (window as unknown as { __APP_PREFS__?: unknown }).__APP_PREFS__ ?? {
                  notificationsEnabled: true,
                  outputLanguage: "auto",
                  outputLanguageConfigured: false,
                  webhookEnabled: false,
                  webhookUrl: "",
                  publicBaseUrl: "",
                  webhookConfigured: false,
                  defaultGeneralProfileId: null,
                };
              case "desktop_update_app_preferences": {
                const inp = (args?.input ?? {}) as Record<string, unknown>;
                const prev = ((window as unknown as { __APP_PREFS__?: Record<string, unknown> }).__APP_PREFS__ ?? {
                  notificationsEnabled: true,
                  outputLanguage: "auto",
                  outputLanguageConfigured: false,
                  webhookEnabled: false,
                  webhookUrl: "",
                  publicBaseUrl: "",
                  webhookConfigured: false,
                  defaultGeneralProfileId: null,
                });
                const next = {
                  ...prev,
                  ...(inp.notificationsEnabled !== undefined ? { notificationsEnabled: Boolean(inp.notificationsEnabled) } : {}),
                  ...(inp.outputLanguage !== undefined ? { outputLanguage: String(inp.outputLanguage), outputLanguageConfigured: true } : {}),
                  ...(inp.webhookEnabled !== undefined ? { webhookEnabled: Boolean(inp.webhookEnabled), webhookConfigured: true } : {}),
                  ...(inp.webhookUrl !== undefined ? { webhookUrl: String(inp.webhookUrl), webhookConfigured: true } : {}),
                  ...(inp.publicBaseUrl !== undefined ? { publicBaseUrl: String(inp.publicBaseUrl), webhookConfigured: true } : {}),
                  ...(inp.defaultGeneralProfileId !== undefined
                    ? { defaultGeneralProfileId: inp.defaultGeneralProfileId ? String(inp.defaultGeneralProfileId) : null }
                    : {}),
                };
                (window as unknown as { __APP_PREFS__?: unknown }).__APP_PREFS__ = next;
                return { preferences: next, sync: { syncedCount: 2, failedProfiles: [] } };
              }
              case "desktop_test_webhook":
                return { ok: true, status: 200 };
              case "desktop_list_mcp_servers":
                return {
                  managed: true,
                  servers: (window as unknown as { __APP_MCPS__?: unknown[] }).__APP_MCPS__ ?? [],
                };
              case "desktop_upsert_mcp_server": {
                const inp = (args?.input ?? {}) as Record<string, unknown>;
                const prev = ((window as unknown as { __APP_MCPS__?: Array<Record<string, unknown>> }).__APP_MCPS__ ?? []);
                const item = {
                  id: String(inp.id || ""),
                  name: String(inp.name || ""),
                  transport: String(inp.transport || "stdio"),
                  enabled: inp.enabled !== false,
                  command: inp.command ?? null,
                  args: Array.isArray(inp.args) ? inp.args : [],
                  cwd: inp.cwd ?? null,
                  envKeys: Object.keys((inp.env ?? {}) as Record<string, string>),
                  url: inp.url ?? null,
                  headerKeys: Object.keys((inp.headers ?? {}) as Record<string, string>),
                  targetProfileIds: Array.isArray(inp.targetProfileIds) ? inp.targetProfileIds : [],
                };
                const next = [...prev.filter((s) => s.id !== item.id), item];
                (window as unknown as { __APP_MCPS__?: unknown }).__APP_MCPS__ = next;
                return { managed: true, servers: next, sync: { syncedCount: 2, failedProfiles: [] } };
              }
              case "desktop_delete_mcp_server": {
                const prev = ((window as unknown as { __APP_MCPS__?: Array<Record<string, unknown>> }).__APP_MCPS__ ?? []);
                const next = prev.filter((s) => s.id !== String(args?.id || ""));
                (window as unknown as { __APP_MCPS__?: unknown }).__APP_MCPS__ = next;
                return { managed: true, servers: next, sync: { syncedCount: 2, failedProfiles: [] } };
              }
              case "desktop_get_feishu_settings":
                return (window as unknown as { __APP_FEISHU__?: unknown }).__APP_FEISHU__ ?? {
                  enabled: false,
                  appId: "",
                  openId: "",
                  defaultTarget: null,
                  secretSet: false,
                  state: "disabled",
                  error: null,
                  connectedAt: null,
                  focus: null,
                  conflictDevices: [],
                };
              case "desktop_update_feishu_settings": {
                const inp = (args?.input ?? {}) as Record<string, unknown>;
                const next = {
                  enabled: Boolean(inp.enabled),
                  appId: String(inp.appId || ""),
                  openId: String(inp.openId || ""),
                  defaultTarget: inp.defaultTarget ?? null,
                  secretSet: Boolean(inp.appSecret),
                  state: inp.enabled ? "connected" : "disabled",
                  error: null,
                  connectedAt: inp.enabled ? Date.now() : null,
                  focus: null,
                  conflictDevices: [],
                };
                (window as unknown as { __APP_FEISHU__?: unknown }).__APP_FEISHU__ = next;
                return next;
              }
              case "desktop_test_feishu":
                return { ok: true };
              case "desktop_upgrade_device_runtime": {
                const pid = String(args?.profileId ?? "");
                const pending = (
                  window as unknown as {
                    __PENDING_UPGRADES__?: Map<string, () => void>;
                  }
                ).__PENDING_UPGRADES__;
                if (pending) {
                  await new Promise<void>((resolve) => {
                    pending.set(pid, resolve);
                  });
                }
                const matched =
                  fixturesData.profiles.find((p: { id: string }) => p.id === pid) ??
                  fixturesData.profiles[0];
                return {
                  profile: matched,
                  profiles: fixturesData.profiles,
                  snapshot: fixturesData.snapshot,
                  provision: {
                    ok: true,
                    url: matched?.url ?? "http://127.0.0.1:4318",
                    version: "1.3.0",
                    serviceMode: "systemd",
                    logs: [`[${pid}] 升级完成`],
                    mode: "hub",
                    migratedLegacyNode: false,
                    mobileExportEnabled: false,
                    upgradedBinary: true,
                    backupDir: null,
                  },
                };
              }
              default:
                return null;
            }
          },
        },
        event: {
          listen: async (name: string, fn: (ev: { payload: unknown }) => void) => {
            const list = listeners.get(name) ?? [];
            list.push(fn);
            listeners.set(name, list);
            return () => {
              const cur = listeners.get(name) ?? [];
              listeners.set(
                name,
                cur.filter((f) => f !== fn),
              );
            };
          },
        },
        window: {
          getCurrentWindow: () => ({
            minimize: async () => {},
            toggleMaximize: async () => {},
            close: async () => {},
            isFullscreen: async () => false,
          }),
        },
      };
    },
    {
      fixtures,
      theme: options?.theme ?? "light",
      answerMode: options?.answerMode ?? "ok",
      dispatchMode: options?.dispatchMode ?? "ok",
      trayMode: options?.trayMode ?? "normal",
      bridgeRoutes: options?.bridgeRoutes ?? null,
      pendingNavigation: options?.pendingNavigation ?? null,
    },
  );
}

describe("Desktop Built-in React UI Chromium E2E", () => {
  const browserEnv = resolveTestBrowser();
  let server: ReturnType<typeof Bun.serve> | null = null;
  let browser: Browser | null = null;
  let baseUrl = "";

  beforeAll(async () => {
    await buildDesktopUi({ dev: false });
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
        const filePath = path.resolve(DIST_DIR, rel);
        if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath)) {
          return new Response("Not Found", { status: 404 });
        }
        const ext = path.extname(filePath).toLowerCase();
        return new Response(Bun.file(filePath), {
          headers: { "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream" },
        });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;

    if (CAPTURE_DIR) {
      fs.mkdirSync(CAPTURE_DIR, { recursive: true });
    }

    if (browserEnv) {
      const puppeteer = await import(browserEnv.puppeteerPath);
      browser = await puppeteer.default.launch({
        executablePath: browserEnv.chromePath,
        headless: browserEnv.headless,
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu"],
      });
    }
  });

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  });

  async function openPage(
    route: string,
    viewport: { width: number; height: number },
    options?: Parameters<typeof injectMockTauri>[2],
    customFixtures?: ReturnType<typeof buildMockFixtures>,
  ) {
    expect(browser, "Chromium must be available to run browser E2E").not.toBeNull();
    const page = await browser!.newPage();
    page.setDefaultTimeout(10_000);
    await page.setViewport(viewport);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    await injectMockTauri(page, customFixtures ?? buildMockFixtures(), options);
    await page.goto(`${baseUrl}${route}`, { waitUntil: "networkidle0" });
    return { page, consoleErrors, pageErrors };
  }

  async function waitForTransitions(page: Page) {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            setTimeout(() => requestAnimationFrame(() => resolve()), 260);
          });
        }),
    );
  }

  async function assertCleanLayout(
    page: Page,
    consoleErrors: string[],
    pageErrors: string[],
  ) {
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
  }

  test("Main window: KISS topbar (no Zap), 时间流 & 按项目 sidebar, direct workspace landing, Merged Settings (Devices + 4-status) & Dialogs (Light + Dark)", async () => {
    const mockWsl = startMockDeviceHub({
      profileId: "wsl-ubuntu",
      runtimeId: "11111111-1111-1111-1111-111111111111",
      deviceName: "本机 WSL (Ubuntu)",
      generation: 3,
      projects: [
        {
          id: "mangosteen",
          name: "mangosteen",
          root: "/home/dev/mangosteen",
          tasks: [
            {
              id: "task-desktop01",
              title: "桌面端单工作空间改造与无边框顶栏",
              branch: "feat/desktop",
              baseBranch: "main",
              userPrompt: "检查桌面端改造状态",
              assistantReply: "桌面端已接入。",
            },
          ],
        },
      ],
    });
    const { page, consoleErrors, pageErrors } = await openPage(
      "/",
      { width: 1440, height: 900 },
      {
        theme: "light",
        bridgeRoutes: {
          "wsl-ubuntu": {
            apiBaseUrl: mockWsl.url,
            runtimeId: "11111111-1111-1111-1111-111111111111",
            generation: 3,
          },
        },
      },
    );
    try {
      await page.waitForSelector("#mgs-composer-input");

      // 1. Verify ultra-calm 40px topbar with ZERO Zap QuickBar button and ZERO legacy clutter
      const topbarCheck = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="app-topbar"]')!;
        const rect = el.getBoundingClientRect();
        const text = (el.textContent || "").trim();
        return {
          height: Math.round(rect.height),
          text,
          hasQuickbarBtn: Boolean(document.querySelector('[data-testid="topbar-quickbar-btn"]')),
        };
      });
      expect(topbarCheck.height).toBe(40);
      expect(topbarCheck.text).toBe("Mangosteen");
      expect(topbarCheck.hasQuickbarBtn).toBe(false);
      expect(topbarCheck.text).not.toContain("Desktop v");
      expect(topbarCheck.text).not.toContain("连接管理");
      expect(topbarCheck.text).not.toContain("检查更新");

      // 2. Verify KISS sidebar: NO 设备 nav item, NO 全部任务 nav item, subtle status dot on bottom-left 设置 gear,
      //    default 时间流 mode showing 待处理 + 最近会话 across both online devices!
      expect(await page.$('[data-testid="sidebar-nav-devices"]')).toBeNull();
      expect(await page.$('[data-testid="sidebar-nav-inbox"]')).toBeNull();
      expect(await page.$('[data-testid="inbox-view"]')).toBeNull();
      const settingsDotTone = await page.$eval(
        '[data-testid="sidebar-settings-status-dot"]',
        (el) => el.getAttribute("data-tone"),
      );
      expect(settingsDotTone).toBe("warn");

      const sidebarInitialMode = await page.$eval(
        '[data-testid="desktop-sidebar"]',
        (el) => el.getAttribute("data-sidebar-mode"),
      );
      expect(sidebarInitialMode).toBe("timeline");
      await page.waitForSelector('[data-testid="sidebar-timeline-attention"]');
      await page.waitForSelector('[data-testid="sidebar-timeline-recent"]');
      await page.waitForSelector('[data-testid="sidebar-timeline-task-wsl-ubuntu-task-wsl-demo1"]');
      await page.waitForSelector('[data-testid="sidebar-timeline-task-wsl-ubuntu-task-gen-wsl1"]');
      await page.waitForSelector('[data-testid="sidebar-timeline-task-ssh-ubuntu-task-gen-ssh1"]');

      await assertCleanLayout(page, consoleErrors, pageErrors);
      if (CAPTURE_DIR) {
        await page.screenshot({ path: path.join(CAPTURE_DIR, "01-workspace-timeline-light.png") });
      }

      // 3. Switch to Dark Theme via Sidebar theme menu and capture Dark
      await page.click('[data-testid="sidebar-theme-btn"]');
      await page.waitForSelector('[data-testid="sidebar-theme-dark"]');
      await page.click('[data-testid="sidebar-theme-dark"]');
      const darkAttr = await page.evaluate(() => ({
        theme: document.documentElement.getAttribute("data-theme"),
        hasDarkClass: document.documentElement.classList.contains("dark"),
      }));
      expect(darkAttr).toEqual({ theme: "dark", hasDarkClass: true });
      if (CAPTURE_DIR) {
        await waitForTransitions(page);
        await page.screenshot({ path: path.join(CAPTURE_DIR, "02-workspace-timeline-dark.png") });
      }

      // Switch back to Light theme
      await page.click('[data-testid="sidebar-theme-btn"]');
      await page.waitForSelector('[data-testid="sidebar-theme-light"]');
      await page.click('[data-testid="sidebar-theme-light"]');
      await waitForTransitions(page);

      // 6. Switch Sidebar to 按项目 mode: verify merged 通用对话 + flat project list (NO device folder wrapper!) + persistence
      await page.click('[data-testid="sidebar-mode-projects"]');
      await page.waitForSelector('[data-testid="sidebar-projects-view"]');
      expect(await page.evaluate(() => window.localStorage.getItem("mgs.desktopSidebarMode"))).toBe("projects");
      expect(await page.$$('[data-testid^="sidebar-device-group-"]')).toHaveLength(0);
      await page.waitForSelector('[data-testid="sidebar-projects-general-group"]');
      await page.waitForSelector('[data-testid="sidebar-general-task-wsl-ubuntu-task-gen-wsl1"]');
      await page.waitForSelector('[data-testid="sidebar-general-task-ssh-ubuntu-task-gen-ssh1"]');

      const staleDisabled = await page.$eval(
        '[data-testid="sidebar-project-row-ssh-legacy-ml-train"]',
        (el) => (el as HTMLButtonElement).disabled && el.getAttribute("data-stale") === "true",
      );
      expect(staleDisabled).toBe(true);

      if (CAPTURE_DIR) {
        await waitForTransitions(page);
        await page.screenshot({ path: path.join(CAPTURE_DIR, "03-sidebar-projects-mode-light.png") });
      }

      // Switch back to 时间流 mode
      await page.click('[data-testid="sidebar-mode-timeline"]');
      await page.waitForSelector('[data-testid="sidebar-timeline-view"]');

      // 7. Open Unified In-Canvas Settings via bottom-left gear button -> defaults to 通用 (sidebar stays visible!)
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="settings-canvas"]');
      await page.waitForSelector('[data-testid="settings-section-general"]');
      expect(await page.$('[data-testid="settings-section-connections"]')).toBeNull();
      const sidebarStillVisible = await page.$eval(
        '[data-testid="desktop-sidebar"]',
        (el) => el.getAttribute("data-open") === "true" && el.getBoundingClientRect().width >= 240,
      );
      expect(sidebarStillVisible).toBe(true);

      // Navigate explicitly to 设备 section to inspect 4 independent statuses & switches
      await page.click('[data-testid="settings-nav-connections"]');
      await page.waitForSelector('[data-testid="settings-section-connections"]');

      // Verify clean layered device details inside Settings -> 设备 (no 1-4 pseudo-numbering!)
      await page.waitForSelector('[data-testid="device-status-grid-wsl-ubuntu"]');
      const gridText = await page.$eval(
        '[data-testid="device-status-grid-wsl-ubuntu"]',
        (el) => el.textContent || "",
      );
      expect(gridText).toContain("运行中");
      expect(gridText).toContain("WSL 回环直连");
      expect(gridText).toContain("共享到手机入口");
      expect(gridText).toContain("WSL 登录后保持在线");
      expect(gridText).not.toContain("1. 本机服务");
      expect(gridText).not.toContain("4. WSL 登录后保持在线");

      // Toggle WSL keepalive switch inline inside Settings -> 设备 -> feedback uses coss UI toast
      await page.click('[data-testid="device-keepalive-switch-wsl-ubuntu"]');
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll('[data-slot="toast-root"]')).some((el) =>
          (el.textContent || "").includes("登录后保持此 WSL 在线"),
        ),
      );
      expect(await page.$('[data-testid="settings-feedback-alert"]')).toBeNull();

      // Expand Ubuntu 构建机 (SSH): MUST NOT show "WSL 登录后保持在线" or "不适用" filler!
      await page.click('[data-testid="profile-expand-ssh-ubuntu"]');
      await page.waitForSelector('[data-testid="device-export-config-btn-ssh-ubuntu"]');
      const sshGridText = await page.$eval(
        '[data-testid="device-status-grid-ssh-ubuntu"]',
        (el) => el.textContent || "",
      );
      expect(sshGridText).not.toContain("WSL 登录后保持在线");
      expect(sshGridText).not.toContain("不适用");
      expect(await page.$('[data-testid="device-keepalive-switch-ssh-ubuntu"]')).toBeNull();
      await page.$eval('[data-testid="device-export-config-btn-ssh-ubuntu"]', (el) =>
        el.scrollIntoView({ block: "center" }),
      );
      await page.click('[data-testid="device-export-config-btn-ssh-ubuntu"]');
      await page.waitForSelector('[data-testid="mobile-export-dialog"]');
      await page.type('[data-testid="me-hub-url-input"]', "http://127.evil.com:4318");
      await page.waitForSelector('[data-testid="me-insecure-lan-gate"]');
      const submitDisabled = await page.$eval(
        '[data-testid="me-submit-btn"]',
        (el) => (el as HTMLButtonElement).disabled,
      );
      expect(submitDisabled).toBe(true);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="mobile-export-dialog"]'));
      // Collapse ssh-ubuntu back so screenshot stays crisp
      await page.click('[data-testid="profile-expand-ssh-ubuntu"]');

      // Verify live log panel is HIDDEN when idle
      const logVisible = await page.$('[data-testid="settings-live-log-panel"]');
      expect(logVisible).toBeNull();

      // Verify StatusBadge forwards data-testid cleanly
      const legacyStatusBadge = await page.$eval(
        '[data-testid="profile-status-badge-ssh-legacy"]',
        (el) => (el.textContent || "").trim(),
      );
      expect(legacyStatusBadge).toBe("需升级");

      // Verify upgrade_required profile shows "一键升级" (data-action="upgrade"), NEVER "加入工作空间"
      const legacyAction = await page.$eval('[data-testid="profile-action-ssh-legacy"]', (el) => ({
        action: el.getAttribute("data-action"),
        text: (el.textContent || "").trim(),
      }));
      expect(legacyAction).toEqual({ action: "upgrade", text: "一键升级" });

      // Verify WSL discovery quiet suggestion row shows unsaved Debian distro only
      const wslDiscoveryText = await page.$eval(
        '[data-testid="settings-wsl-discovery-row"]',
        (el) => el.textContent || "",
      );
      expect(wslDiscoveryText).toContain("Debian");
      expect(wslDiscoveryText).not.toContain("Ubuntu");

      if (CAPTURE_DIR) {
        await waitForTransitions(page);
        await page.screenshot({ path: path.join(CAPTURE_DIR, "04-settings-connections-light.png") });
      }

      // Capture Settings -> 设备与连接 in Dark theme too!
      await page.click('[data-testid="sidebar-theme-btn"]');
      await page.waitForSelector('[data-testid="sidebar-theme-dark"]');
      await page.click('[data-testid="sidebar-theme-dark"]');
      if (CAPTURE_DIR) {
        await waitForTransitions(page);
        await page.screenshot({ path: path.join(CAPTURE_DIR, "05-settings-connections-dark.png") });
      }
      await page.click('[data-testid="sidebar-theme-btn"]');
      await page.waitForSelector('[data-testid="sidebar-theme-light"]');
      await page.click('[data-testid="sidebar-theme-light"]');
      await waitForTransitions(page);

      // 8. Verify Rebind AlertDialog opens on identity_mismatch profile
      await page.$eval('[data-testid="profile-action-manual-mismatch"]', (el) => {
        el.scrollIntoView({ block: "center" });
      });
      await page.click('[data-testid="profile-action-manual-mismatch"]');
      await page.waitForSelector('[data-testid="rebind-confirm-dialog"]');
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="rebind-confirm-dialog"]'));

      // 9. Open Add / Migrate Device Dialog
      await page.click('[data-testid="settings-add-device-btn"]');
      await page.waitForSelector('[data-testid="add-device-dialog"]');
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="add-device-dialog"]'));

      // 10. Settings -> 通用（含外观、通知与版本更新）
      await page.click('[data-testid="settings-nav-general"]');
      await page.waitForSelector('[data-testid="settings-section-general"]');
      const aboutVer = await page.$eval('[data-testid="about-version"]', (el) => el.textContent);
      expect(aboutVer).toBe("v1.1.0");

      // Exercise Check Update + sidebar gear toggle-close behavior
      await page.$eval('[data-testid="about-check-update-btn"]', (el) => {
        el.scrollIntoView({ block: "center" });
      });
      await page.click('[data-testid="about-check-update-btn"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="settings-section-general"]')?.textContent || "").includes("已是最新版本"),
      );

      // Clicking bottom-left Settings gear while on "about" should toggle Settings closed
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="settings-canvas"]'));

      // Re-open Settings to test Edit unjoined profile -> never bypasses desktop_join_workspace
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="settings-canvas"]');
      await page.waitForSelector('[data-testid="settings-section-general"]');
      await page.click('[data-testid="settings-nav-connections"]');
      await page.waitForSelector('[data-testid="settings-section-connections"]');
      await page.$eval('[data-testid="profile-more-manual-unjoined"]', (el) => {
        el.scrollIntoView({ block: "center" });
        (el as HTMLElement).click();
      });
      await page.waitForSelector('[data-slot="menu-popup"]');
      await page.evaluate(() => {
        const items = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="menu-item"]'));
        items.find((el) => el.textContent?.includes("编辑"))?.click();
      });
      await page.waitForSelector('[data-testid="edit-device-dialog"]');
      await page.click('[data-testid="edit-device-dialog"] [data-slot="checkbox"]');
      await page.click('[data-testid="edit-profile-save-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="edit-device-dialog"]'));

      // 11. Escape closes Settings and returns to workspace
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="settings-canvas"]'));

      // Verify IPC invariants:
      const ipcCalls = await page.evaluate(
        () =>
          ((window as unknown as { __TAURI_CALLS__: Array<{ cmd: string; args: Record<string, unknown> | null }> })
            .__TAURI_CALLS__ || []),
      );
      const calledCmds = ipcCalls.map((c) => c.cmd);
      expect(calledCmds).not.toContain("desktop_set_badge_count");
      expect(calledCmds.filter((c) => c === "desktop_detect_environment").length).toBe(1);
      expect(calledCmds).toContain("desktop_set_wsl_keepalive");
      const saveCall = ipcCalls.find((c) => c.cmd === "desktop_save_profile");
      expect((saveCall?.args?.input as { includeInWorkspace?: boolean } | undefined)?.includeInWorkspace).toBe(false);
      expect(calledCmds).toContain("desktop_join_workspace");

      await assertCleanLayout(page, consoleErrors, pageErrors);
    } finally {
      await page.close();
      mockWsl.stop();
    }
  }, 30_000);

  test("Automations: a conversation draft stays on the source device; Gitee trial, history and paused runs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-auto-desktop-"));
    const gitee = (async (input: string) => {
      const url = new URL(input);
      const assignee = { login: "alice" };
      if (url.pathname.endsWith("/user")) return Response.json(assignee);
      return Response.json(url.searchParams.get("state") === "open"
        ? [{ number: "I123", title: "Bug: 保存草稿失败", state: "open", assignee }] : []);
    }) as unknown as typeof fetch;
    const automations = new AutomationService(dir, async ({ action, token }, previous, now, signal) => {
      if (action.kind === "ask") throw new Error("Unexpected model call");
      return queryGitee(action, token!, previous, now, signal, gitee);
    }, () => {});
    automations.start();
    const prompt = "查看 Gitee 上 team/app 的需求和 Bug";
    const device = startMockDeviceHub({
      profileId: "wsl-ubuntu", runtimeId: "11111111-1111-1111-1111-111111111111", deviceName: "WSL", generation: 3,
      automations,
      projects: [{ id: "mangosteen", name: "mangosteen", root: "/repo", tasks: [{
        id: "task-desktop01", title: "巡检", branch: "review", baseBranch: "main", userPrompt: prompt, assistantReply: "1 项",
      }] }],
    });
    const legacyDevice = startMockDeviceHub({
      profileId: "ssh-ubuntu", runtimeId: "22222222-2222-2222-2222-222222222222", deviceName: "Ubuntu 构建机", generation: 2,
      projects: [],
    });
    const { page, consoleErrors, pageErrors } = await openPage("/", { width: 1360, height: 900 }, {
      bridgeRoutes: {
        "wsl-ubuntu": { apiBaseUrl: device.url, runtimeId: "11111111-1111-1111-1111-111111111111", generation: 3 },
        "ssh-ubuntu": { apiBaseUrl: legacyDevice.url, runtimeId: "22222222-2222-2222-2222-222222222222", generation: 2 },
      },
    });
    page.setDefaultTimeout(5_000);
    const click = async (selector: string) => {
      await page.locator(selector).click();
    };
    try {
      await click('[data-testid="sidebar-timeline-task-wsl-ubuntu-task-desktop01"]');
      await click('[data-testid^="msg-automation-"]');
      await page.waitForSelector("#automation-question");
      expect(await page.$eval("#automation-question", (el) => (el as HTMLTextAreaElement).value)).toBe(prompt);
      expect(automations.list()).toEqual([]);
      await page.keyboard.press("Escape");
      await page.waitForSelector("#automation-question", { hidden: true });
      await click('[data-testid="sidebar-new-task-btn"]');
      await click('[data-testid="sidebar-nav-automations"]');
      await click('[data-testid="automation-create"]:enabled');
      await page.waitForSelector("#automation-time");
      expect(await page.$eval("#automation-time", (el) => (el as HTMLInputElement).value)).toBe("09:00");
      await page.type("#automation-repos", "team/app");
      await page.type("#automation-token", "test-secret");
      await click('[data-testid="automation-preview"]');
      const issue = 'a[href="https://gitee.com/team/app/issues/I123"]';
      await page.waitForSelector(issue);
      expect(automations.list()).toEqual([]);
      await page.keyboard.press("Escape");
      await page.waitForSelector(issue, { hidden: true });
      await click('[data-testid="automation-save"]');
      await page.waitForSelector("#automation-token", { hidden: true });
      const rule = automations.list()[0];
      expect(rule.action).toEqual({ kind: "digest", repos: ["team/app"] });
      await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
      const action = (name: string) => click(`aria/${name}[role="button"]`);
      await action("暂停");
      await page.waitForFunction(() => document.body.innerText.includes("已暂停"));
      await action("立即运行");
      await page.waitForFunction(() => document.body.innerText.includes("Bug 1 项"));
      expect(automations.list()[0].nextAt).toBeNull();
      if (CAPTURE_DIR) await page.screenshot({ path: path.join(CAPTURE_DIR, "automations.png") });
      await action("运行历史");
      await page.waitForSelector(issue);
      expect(await page.$eval(issue, (el) => el.textContent)).toContain("保存草稿失败");
      await page.keyboard.press("Escape");
      await page.waitForSelector(issue, { hidden: true });
      await action("编辑");
      await page.waitForSelector("#automation-token");
      expect(await page.$eval("#automation-token", (el) => (el as HTMLInputElement).value)).toBe("");
      await click('[data-testid="automation-template"]');
      await click('[role="option"][data-value="changes"]');
      await page.waitForSelector("#automation-hours");
      expect(await page.$eval("#automation-hours", (el) => (el as HTMLInputElement).value)).toBe("2");
      await click('[data-testid="automation-save"]');
      await page.waitForFunction(() => document.body.innerText.includes("每 2 小时"));
      await action("启用");
      await page.waitForFunction(() => document.body.innerText.includes("下次运行"));
      await action("删除");
      await action("确认删除");
      await page.waitForFunction(() => document.body.innerText.includes("还没有自动化"));
      expect(automations.list()).toEqual([]);
      // Switching to a legacy device returning 404 for /api/hub/automations shows upgrade/restart CTA instead of raw 404 error.
      await click('[data-testid="automation-device"]');
      await click('[role="option"][data-value="ssh-ubuntu"]');
      await page.waitForSelector('[data-testid="automation-unsupported"]');
      await page.waitForSelector('[data-testid="automation-upgrade-btn"]');
      await page.waitForSelector('[data-testid="automation-restart-btn"]');
      // Filter expected browser console 404 log from probing legacy Hub /api/hub/automations
      const unexpectedConsoleErrors = consoleErrors.filter((m) => !m.includes("404 (Not Found)"));
      await assertCleanLayout(page, unexpectedConsoleErrors, pageErrors);
    } finally {
      await page.close();
      device.stop();
      legacyDevice.stop();
      automations.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("Quickbar: explicit device/project selection, offline disabled, timeout draft preservation", async () => {
    const { page, consoleErrors, pageErrors } = await openPage(
      "/quickbar.html",
      { width: 640, height: 380 },
      { theme: "light", dispatchMode: "timeout" },
    );
    try {
      await page.waitForSelector('[data-testid="qb-project-select"]');
      await page.waitForSelector('[data-testid="qb-hub-badge"]');

      // Must start unselected (explicit selection enforced)
      const initialVal = await page.$eval(
        '[data-testid="qb-project-select"]',
        (el) => (el as HTMLSelectElement).value,
      );
      expect(initialVal).toBe("");

      // General conversation must be unified into a single top-level option (no duplicate per-device 通用会话)
      const generalOptionSummary = await page.evaluate(() => {
        const opts = Array.from(
          document.querySelectorAll<HTMLOptionElement>('[data-testid="qb-project-select"] option'),
        );
        return opts
          .filter((o) => Boolean(o.value) && o.textContent?.includes("通用"))
          .map((o) => ({ text: o.textContent?.trim(), parentTag: o.parentElement?.tagName }));
      });
      expect(generalOptionSummary).toEqual([{ text: "通用对话", parentTag: "SELECT" }]);

      // Offline project option must be disabled & marked 已过期
      const offlineOpt = await page.evaluate(() => {
        const opts = Array.from(
          document.querySelectorAll<HTMLOptionElement>('[data-testid="qb-project-select"] option'),
        );
        const target = opts.find((o) => o.textContent?.includes("ml-train"));
        return target ? { disabled: target.disabled, text: target.textContent } : null;
      });
      expect(offlineOpt?.disabled).toBe(true);
      expect(offlineOpt?.text).toContain("已过期");

      if (CAPTURE_DIR) {
        await page.screenshot({ path: path.join(CAPTURE_DIR, "09-quickbar-light.png") });
      }

      // Select online project, type prompt, submit -> timeout must preserve draft & show exact banner
      const firstOnlineVal = await page.evaluate(() => {
        const opts = Array.from(
          document.querySelectorAll<HTMLOptionElement>('[data-testid="qb-project-select"] option'),
        );
        return opts.find((o) => o.value && !o.disabled)?.value ?? "";
      });
      expect(firstOnlineVal).not.toBe("");
      await page.select('[data-testid="qb-project-select"]', firstOnlineVal);
      await page.type('[data-testid="qb-prompt-input"]', "检查构建日志并修复回归");
      await page.click('[data-testid="qb-send-btn"]');
      await page.waitForSelector('[data-testid="qb-status-banner"]');

      const statusText = await page.$eval(
        '[data-testid="qb-status-banner"]',
        (el) => el.textContent || "",
      );
      expect(statusText).toContain("结果未知，请刷新确认");

      const draftAfterTimeout = await page.$eval(
        '[data-testid="qb-prompt-input"]',
        (el) => (el as HTMLTextAreaElement).value,
      );
      expect(draftAfterTimeout).toBe("检查构建日志并修复回归");

      await assertCleanLayout(page, consoleErrors, pageErrors);
    } finally {
      await page.close();
    }
  }, 30_000);

  test("Tray: device badges, inline elicitation conflict, unreachable vs empty separation, zero badge override", async () => {
    const { page, consoleErrors, pageErrors } = await openPage(
      "/tray.html",
      { width: 368, height: 480 },
      { theme: "light", answerMode: "conflict", trayMode: "normal" },
    );
    try {
      await page.waitForSelector('[data-testid="tray-elicit-elicit-01"]');
      await page.waitForSelector('[data-testid="tray-online-badge"]');
      const elicitText = await page.$eval(
        '[data-testid="tray-elicit-elicit-01"]',
        (el) => el.textContent || "",
      );
      expect(elicitText).toContain("本机 WSL (Ubuntu)");

      if (CAPTURE_DIR) {
        await page.screenshot({ path: path.join(CAPTURE_DIR, "10-tray-light.png") });
      }

      await page.click('[data-testid="tray-elicit-accept-elicit-01"]');
      await page.waitForSelector('[data-testid="tray-status-banner"]');
      const bannerText = await page.$eval(
        '[data-testid="tray-status-banner"]',
        (el) => el.textContent || "",
      );
      expect(bannerText).toContain("已处理，已刷新");

      const calledCmds = await page.evaluate(() =>
        ((window as unknown as { __TAURI_CALLS__: Array<{ cmd: string }> }).__TAURI_CALLS__ || []).map(
          (c) => c.cmd,
        ),
      );
      expect(calledCmds).not.toContain("desktop_set_badge_count");

      await assertCleanLayout(page, consoleErrors, pageErrors);
    } finally {
      await page.close();
    }

    // Also verify unreachable state is strictly separated from "无待处理项"
    const unreachable = await openPage(
      "/tray.html",
      { width: 368, height: 480 },
      { theme: "light", trayMode: "unreachable" },
    );
    try {
      await unreachable.page.waitForSelector('[data-testid="tray-empty-unreachable"]');
      const txt = await unreachable.page.$eval(
        '[data-testid="tray-empty-unreachable"]',
        (el) => el.textContent || "",
      );
      expect(txt).toContain("设备不可达");
      expect(txt).not.toContain("无待处理项");
      await assertCleanLayout(unreachable.page, unreachable.consoleErrors, unreachable.pageErrors);
    } finally {
      await unreachable.page.close();
    }
  }, 30_000);

  test("Unified Single-App Desktop: 2-device real HTTP+WS live streaming, zero-jump switching, zero state bleed & screenshots", async () => {
    const devWsl: RunningMockDeviceHub = startMockDeviceHub({
      profileId: "wsl-ubuntu",
      runtimeId: "11111111-1111-1111-1111-111111111111",
      deviceName: "本机 WSL (Ubuntu)",
      generation: 3,
      projects: [
        {
          id: "mangosteen",
          name: "mangosteen",
          root: "/home/dev/code/mangosteen",
          tasks: [
            {
              id: "task-desktop01",
              title: "重构桌面端内置 UI 为 React 19 + coss UI",
              branch: "feat/desktop-react-ui",
              baseBranch: "main",
              userPrompt: "请把桌面内置 UI 重构为统一单应用壳体。",
              assistantReply: "已完成单应用壳体与 Joined Paper Card 布局迁移，并补齐了无跳转切换与脏状态守卫。",
              diffStats: { filesChanged: 14, additions: 842, deletions: 310 },
            },
          ],
        },
        {
          id: "demo",
          name: "demo",
          root: "/home/dev/code/demo",
          tasks: [
            {
              id: "task-wsl-demo1",
              title: "优化本地 WSL 并发缓存索引",
              branch: "feat/wsl-cache-index",
              baseBranch: "main",
              userPrompt: "帮我检查 `demo` 仓库在 WSL2 下扫描大目录的性能瓶颈。",
              assistantReply:
                "已定位到 `scanWorkspaceTree` 中的串行 stat 调用，改为分批并行读取后扫描耗时从 480ms 降至 62ms。",
              diffStats: { filesChanged: 3, additions: 96, deletions: 14 },
            },
          ],
        },
      ],
      generalTasks: [
        {
          id: "task-gen-wsl1",
          title: "梳理新版本发布清单",
          userPrompt: "先帮我整理一下桌面端 v1.2 发布前要核对的清单。",
          assistantReply: "已整理完发布清单，可以直接转入 workbench 仓库执行发布脚本改动。",
          planMarkdown: "# Release Checklist\n- Verify cross-device promote\n",
        },
      ],
    });

    const devUbuntu116: RunningMockDeviceHub = startMockDeviceHub({
      profileId: "ubuntu-116",
      runtimeId: "22222222-2222-2222-2222-222222222222",
      deviceName: "Ubuntu 116",
      generation: 4,
      projects: [
        {
          id: "workbench",
          name: "workbench",
          root: "/srv/code/workbench",
          tasks: [
            {
              id: "task-wb-116",
              title: "统一桌面单应用架构：零跳转工作台集成",
              branch: "feat/unified-desktop-shell",
              baseBranch: "main",
              userPrompt:
                "请在同一个 Tauri 桌面窗口内直接嵌入 `MangosteenWorkspace`，切换设备时零跳转、零白闪且实时流式同步。",
              assistantReply: [
                "### 已完成零跳转单应用桌面集成",
                "",
                "- 通过 `desktop_ensure_profile_bridge` 获取设备路径路由 `http://127.0.0.1:<port>/p/<profileId>`",
                "- 调用 `switchActiveRuntimeTransport` 原子清空旧设备缓存并切换实时 WebSocket 频道",
                "- 左侧常驻多设备 → 项目 → 任务树，右侧 Joined Paper Card 直接承载完整对话、Composer、Diff 与终端",
              ].join("\n"),
              diffStats: { filesChanged: 8, additions: 412, deletions: 64 },
            },
          ],
        },
      ],
    });

    const fixtures = buildMockFixtures();
    // Point Device B to "Ubuntu 116" with project "workbench" matching the E2E spec
    const ubuntu116Source = fixtures.snapshot.sources[1]!;
    ubuntu116Source.profileId = "ubuntu-116";
    ubuntu116Source.name = "Ubuntu 116";
    ubuntu116Source.generation = 4;
    ubuntu116Source.projects = [
      {
        profileId: "ubuntu-116",
        runtimeId: "22222222-2222-2222-2222-222222222222",
        profileName: "Ubuntu 116",
        id: "__general__",
        name: "通用会话",
        root: "",
        isGeneral: true,
        initialized: true,
        isGitRepo: false,
        openCount: 0,
        attentionCount: 0,
        runningCount: 0,
        online: true,
        stale: false,
      },
      {
        profileId: "ubuntu-116",
        runtimeId: "22222222-2222-2222-2222-222222222222",
        profileName: "Ubuntu 116",
        id: "workbench",
        name: "workbench",
        root: "/srv/code/workbench",
        isGeneral: false,
        initialized: true,
        isGitRepo: true,
        openCount: 1,
        attentionCount: 1,
        runningCount: 0,
        online: true,
        stale: false,
      },
    ];
    ubuntu116Source.inbox.attention[0]!.profileId = "ubuntu-116";
    ubuntu116Source.inbox.attention[0]!.profileName = "Ubuntu 116";
    ubuntu116Source.inbox.attention[0]!.projectId = "workbench";
    ubuntu116Source.inbox.attention[0]!.projectName = "workbench";
    ubuntu116Source.inbox.attention[0]!.taskId = "task-wb-116";
    ubuntu116Source.inbox.attention[0]!.title = "统一桌面单应用架构：零跳转工作台集成";
    ubuntu116Source.tasks = [
      ubuntu116Source.inbox.attention[0]!,
      {
        profileId: "ubuntu-116",
        runtimeId: "22222222-2222-2222-2222-222222222222",
        profileName: "Ubuntu 116",
        generation: 4,
        projectId: "__general__",
        projectName: "通用对话",
        isGeneral: true,
        taskId: "task-gen-116",
        title: "排查 Ubuntu 116 构建缓存",
        derivedStatus: "idle",
        isRunning: false,
        updatedAt: Date.now() - 95_000,
        attentionReason: null,
        waitingElicitationCount: 0,
        task: { id: "task-gen-116", title: "排查 Ubuntu 116 构建缓存" },
      },
    ];
    fixtures.snapshot.mergedTasks = [
      ...(fixtures.snapshot.sources[0]!.tasks ?? []),
      ...ubuntu116Source.tasks,
    ];
    fixtures.profiles[1]!.id = "ubuntu-116";
    fixtures.profiles[1]!.name = "Ubuntu 116";

    expect(browser, "Chromium must be available to run 2-device E2E").not.toBeNull();
    const page = await browser!.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    try {
      await injectMockTauri(page, fixtures, {
        theme: "light",
        bridgeRoutes: {
          "wsl-ubuntu": {
            apiBaseUrl: devWsl.url,
            runtimeId: "11111111-1111-1111-1111-111111111111",
            generation: 3,
          },
          "ubuntu-116": {
            apiBaseUrl: devUbuntu116.url,
            runtimeId: "22222222-2222-2222-2222-222222222222",
            generation: 4,
          },
          "ssh-legacy": {
            apiBaseUrl: "",
            runtimeId: "33333333-3333-3333-3333-333333333333",
            generation: 1,
            error: "该服务缺少 scope-local 能力，请升级或点击「打开原聚合视图」",
          },
        },
      });
      await page.goto(`${baseUrl}/`, { waitUntil: "networkidle0" });
      await page.waitForSelector("#mgs-composer-input");
      expect(await page.$('[data-testid="sidebar-nav-inbox"]')).toBeNull();
      expect(await page.$('[data-testid="inbox-view"]')).toBeNull();

      // Stamp the JS page instance to prove ZERO page reloads occur throughout the entire flow.
      const initialLocation = await page.evaluate(() => {
        (window as unknown as { __MGS_PAGE_STAMP__: string }).__MGS_PAGE_STAMP__ = "unified-single-app";
        return { origin: window.location.origin, pathname: window.location.pathname };
      });
      // First online device auto-opened; second device has zero WebSocket connections yet.
      expect(devWsl.activeWsCount()).toBe(1);
      expect(devUbuntu116.activeWsCount()).toBe(0);

      // 1. Click Ubuntu 116 task directly in the default 时间流 sidebar!
      await page.waitForSelector('[data-testid="sidebar-timeline-task-ubuntu-116-task-wb-116"]');
      await page.click('[data-testid="sidebar-timeline-task-ubuntu-116-task-wb-116"]');
      await page.waitForFunction(() =>
        (document.body.innerText || "").includes("已完成零跳转单应用桌面集成"),
      );
      await page.waitForSelector("#mgs-composer-input");

      // Verify ZERO page reload and MangosteenWorkspace mounted in-place
      const afterUbuntuClick = await page.evaluate(() => ({
        stamp: (window as unknown as { __MGS_PAGE_STAMP__?: string }).__MGS_PAGE_STAMP__,
        origin: window.location.origin,
        pathname: window.location.pathname,
        hasWorkspace: Boolean(document.querySelector(".mangosteen-workspace-desktop")),
        activeProfile: document.querySelector("[data-active-profile]")?.getAttribute("data-active-profile"),
      }));
      expect(afterUbuntuClick.stamp).toBe("unified-single-app");
      expect(afterUbuntuClick.origin).toBe(initialLocation.origin);
      expect(afterUbuntuClick.pathname).toBe(initialLocation.pathname);
      expect(afterUbuntuClick.hasWorkspace).toBe(true);
      expect(afterUbuntuClick.activeProfile).toBe("ubuntu-116");

      // Wait for real WS on Ubuntu 116 to connect with scope=local
      const waitForWs = async (hub: RunningMockDeviceHub) => {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline && hub.activeWsCount() === 0) {
          await new Promise((r) => setTimeout(r, 40));
        }
        expect(hub.activeWsCount()).toBeGreaterThan(0);
      };
      await waitForWs(devUbuntu116);
      expect(devUbuntu116.wsUrls.some((u) => u.includes("scope=local"))).toBe(true);

      // Stream live run.started + run.delta over Ubuntu 116 WebSocket
      const run116Id = "run-live-116";
      devUbuntu116.broadcast({
        type: "run.started",
        projectId: "workbench",
        taskId: "task-wb-116",
        run: {
          id: run116Id,
          taskId: "task-wb-116",
          projectId: "workbench",
          root: "/srv/code/workbench",
          action: "turn",
          harness: "codex",
          model: "gpt-5.4",
          status: "running",
          startedAt: Date.now(),
          endedAt: null,
          exitCode: null,
          durationMs: 0,
          waitingElicitationCount: 0,
        },
        at: Date.now(),
      });
      devUbuntu116.broadcast({
        type: "run.delta",
        runId: run116Id,
        kind: "text",
        text: "正在通过本地路径桥接实时流式同步 Ubuntu 116 增量输出...",
        at: Date.now(),
      });
      await page.waitForFunction(() =>
        (document.body.innerText || "").includes("正在通过本地路径桥接实时流式同步 Ubuntu 116 增量输出..."),
      );

      // Verify zero "返回工作空间" text and clean layout
      expect(await page.evaluate(() => document.body.innerText.includes("返回工作空间"))).toBe(false);
      await assertCleanLayout(page, consoleErrors, pageErrors);

      if (CAPTURE_DIR) {
        await waitForTransitions(page);
        await page.screenshot({ path: path.join(CAPTURE_DIR, "07-unified-workspace-light.png") });
        // Capture Dark theme of unified workspace with live conversation + Composer
        await page.click('[data-testid="sidebar-theme-btn"]');
        await page.waitForSelector('[data-testid="sidebar-theme-dark"]');
        await page.click('[data-testid="sidebar-theme-dark"]');
        await waitForTransitions(page);
        await page.screenshot({ path: path.join(CAPTURE_DIR, "08-unified-workspace-dark.png") });
        // Switch back to Light theme
        await page.click('[data-testid="sidebar-theme-btn"]');
        await page.waitForSelector('[data-testid="sidebar-theme-light"]');
        await page.click('[data-testid="sidebar-theme-light"]');
        await waitForTransitions(page);
      }

      // End live run on Ubuntu 116
      devUbuntu116.broadcast({
        type: "run.ended",
        projectId: "workbench",
        taskId: "task-wb-116",
        run: { id: run116Id, action: "turn", status: "succeeded" },
        at: Date.now(),
      });

      // 2. Click 新建任务 -> opens New Task Composer directly on Ubuntu 116 -> workbench (ZERO QuickBar popup!)
      await page.click('[data-testid="sidebar-new-task-btn"]');
      await page.waitForSelector('[data-testid="composer-project-btn"]');
      const draftMsg = "请分析本地 WSL demo 项目的缓存性能瓶颈";
      await page.click("#mgs-composer-input");
      await page.type("#mgs-composer-input", draftMsg);

      // Open cross-device project selector inside Composer & switch from Ubuntu 116 -> workbench to 本机 WSL -> demo
      await page.click('[data-testid="composer-project-btn"]');
      await page.waitForSelector('[data-testid="desktop-composer-project-popover"]');
      await page.waitForSelector('[data-testid="desktop-composer-target-general"]');
      expect(
        await page.$$('[data-testid^="desktop-composer-target-"][data-testid$="-__general__"]'),
      ).toHaveLength(0);
      await page.waitForSelector('[data-testid="desktop-composer-target-wsl-ubuntu-demo"]');

      if (CAPTURE_DIR) {
        await waitForTransitions(page);
        await page.screenshot({ path: path.join(CAPTURE_DIR, "06-composer-cross-device-popover-light.png") });
      }

      await page.click('[data-testid="desktop-composer-target-wsl-ubuntu-demo"]');
      await page.waitForFunction(
        () =>
          document.querySelector("[data-active-profile]")?.getAttribute("data-active-profile") ===
          "wsl-ubuntu",
      );
      await waitForWs(devWsl);
      expect(devWsl.wsUrls.some((u) => u.includes("scope=local"))).toBe(true);

      // Verify typed draft text was PRESERVED across the cross-device switch without any unsaved-draft alert!
      const preservedValue = await page.$eval(
        "#mgs-composer-input",
        (el) => (el as HTMLTextAreaElement).value,
      );
      expect(preservedValue).toBe(draftMsg);
      expect(await page.$('[data-testid="device-switch-unsaved-dialog"]')).toBeNull();

      // Verify "+ 添加项目目录…" inside Composer popover opens AddProjectModal!
      await page.click('[data-testid="composer-project-btn"]');
      await page.waitForSelector('[data-testid="desktop-composer-add-project-btn"]');
      await page.click('[data-testid="desktop-composer-add-project-btn"]');
      await page.waitForSelector('[data-testid="desktop-composer-add-project-wsl-ubuntu"]');
      await page.click('[data-testid="desktop-composer-add-project-wsl-ubuntu"]');
      await page.waitForSelector('[data-testid="add-project-modal"]');
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="add-project-modal"]'));

      // Clear draft so switching via sidebar can test live WSL task cleanly
      await page.evaluate(() => {
        const el = document.getElementById("mgs-composer-input") as HTMLTextAreaElement | null;
        if (el) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
          setter?.call(el, "");
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
      });

      // 3. Click 本机 WSL task in sidebar -> live WS streaming on WSL, old Ubuntu 116 WS closed!
      await page.click('[data-testid="sidebar-timeline-task-wsl-ubuntu-task-wsl-demo1"]');
      await page.waitForFunction(() =>
        (document.body.innerText || "").includes("scanWorkspaceTree"),
      );
      const closeDeadline = Date.now() + 3000;
      while (Date.now() < closeDeadline && devUbuntu116.activeWsCount() > 0) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(devUbuntu116.activeWsCount()).toBe(0);

      const runWslId = "run-live-wsl";
      devWsl.broadcast({
        type: "run.started",
        projectId: "demo",
        taskId: "task-wsl-demo1",
        run: {
          id: runWslId,
          taskId: "task-wsl-demo1",
          projectId: "demo",
          root: "/home/dev/code/demo",
          action: "turn",
          harness: "codex",
          model: "gpt-5.4",
          status: "running",
          startedAt: Date.now(),
          endedAt: null,
          exitCode: null,
          durationMs: 0,
          waitingElicitationCount: 0,
        },
        at: Date.now(),
      });
      devWsl.broadcast({
        type: "run.delta",
        runId: runWslId,
        kind: "text",
        text: "本机 WSL 实时增量流已成功接入单应用工作台！",
        at: Date.now(),
      });
      await page.waitForFunction(() =>
        (document.body.innerText || "").includes("本机 WSL 实时增量流已成功接入单应用工作台！"),
      );
      devWsl.broadcast({
        type: "run.ended",
        projectId: "demo",
        taskId: "task-wsl-demo1",
        run: { id: runWslId, action: "turn", status: "succeeded" },
        at: Date.now(),
      });

      // 4. Test desktop:navigate { view: "new-task" } (from global Ctrl+Shift+M shortcut!)
      await page.evaluate(() => {
        (
          window as unknown as {
            __EMIT_TAURI_EVENT__: (name: string, payload: unknown) => void;
          }
        ).__EMIT_TAURI_EVENT__("desktop:navigate", { view: "new-task" });
      });
      await page.waitForSelector('[data-testid="composer-project-btn"]');

      // 5. Verify Unified Flat 7-Section Settings (defaults to 通用; NO nested GlobalSettingsModal, NO 设备节点!)
      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="settings-canvas"]');
      await page.waitForSelector('[data-testid="settings-section-general"]');
      await page.click('[data-testid="settings-nav-connections"]');
      await page.waitForSelector('[data-testid="settings-section-connections"]');
      // Old nested "服务设置" button must be completely gone from Devices section
      expect(await page.$('[data-testid="device-service-settings-btn-wsl-ubuntu"]')).toBeNull();
      // Device operational controls (remote terminal toggle + upgrade + restart buttons) live inline in Devices
      await page.waitForSelector('[data-testid="device-ops-strip-wsl-ubuntu"]');
      await page.waitForSelector('[data-testid="device-upgrade-hub-btn-wsl-ubuntu"]');
      await page.waitForSelector('[data-testid="device-restart-hub-btn-wsl-ubuntu"]');

      // Verify all 6 top-level flat navigation items exist and legacy "设备节点" does not
      const navIds = await page.$$eval('[data-testid="settings-nav"] [data-testid^="settings-nav-"]', (els) =>
        els.map((el) => el.getAttribute("data-testid")),
      );
      expect(navIds).toEqual([
        "settings-nav-general",
        "settings-nav-connections",
        "settings-nav-channels",
        "settings-nav-models",
        "settings-nav-mcp",
        "settings-nav-projects",
      ]);

      // Verify 通用 (native notifications + app-level webhook merged into 通用)
      await page.click('[data-testid="settings-nav-general"]');
      await page.waitForSelector('[data-testid="settings-section-general"]');
      await page.waitForSelector('[data-testid="settings-notifications-switch"]');
      await page.waitForSelector('[data-testid="settings-webhook-switch"]');

      // Verify 消息渠道 (desktop-hosted cross-device Feishu)
      await page.click('[data-testid="settings-nav-channels"]');
      await page.waitForSelector('[data-testid="settings-section-channels"]');
      await page.waitForSelector('[data-testid="desktop-feishu-enabled-switch"]');

      // Verify 模型与 CLI (flat top-level with device switcher, NEVER opens nested GlobalSettingsModal!)
      await page.click('[data-testid="settings-nav-models"]');
      await page.waitForSelector('[data-testid="settings-section-models"]');
      await page.waitForSelector('[data-testid="models-device-switcher"]');
      expect(await page.$('[data-testid="global-settings-modal"]')).toBeNull();

      // Verify MCP (app-level global MCP registry)
      await page.click('[data-testid="settings-nav-mcp"]');
      await page.waitForSelector('[data-testid="settings-section-mcp"]');
      await page.click('[data-testid="desktop-mcp-add-btn"]');
      await page.waitForSelector('[data-testid="desktop-mcp-editor"]');
      await page.type('[data-testid="desktop-mcp-id-input"]', "demo-mcp");
      await page.type('[data-testid="desktop-mcp-name-input"]', "Demo MCP");
      await page.type('[data-testid="desktop-mcp-command-input"]', "npx");
      await page.click('[data-testid="desktop-mcp-save-btn"]');
      await page.waitForSelector('[data-testid="desktop-mcp-row-demo-mcp"]');

      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="settings-canvas"]'));

      // 5b. Test cross-device Promote: open WSL general conversation -> promote directly into Ubuntu 116 -> workbench!
      await page.click('[data-testid="sidebar-timeline-task-wsl-ubuntu-task-gen-wsl1"]');
      await page.waitForSelector('[data-testid="header-promote-btn"]');
      await page.click('[data-testid="header-promote-btn"]');
      await page.waitForSelector('[data-testid="promote-task-dialog"]');
      await page.waitForSelector('[data-testid="promote-project-option-wsl-ubuntu-demo"]');
      await page.waitForSelector('[data-testid="promote-project-option-ubuntu-116-workbench"]');
      await page.click('[data-testid="promote-project-option-ubuntu-116-workbench"]');
      await page.click('[data-testid="promote-submit-btn"]');
      await page.waitForFunction(() => !document.querySelector('[data-testid="promote-task-dialog"]'));
      await page.waitForFunction(
        () =>
          document.querySelector("[data-active-profile]")?.getAttribute("data-active-profile") ===
          "ubuntu-116",
      );
      await waitForWs(devUbuntu116);
      await page.waitForFunction(() =>
        (document.body.innerText || "").includes("已从通用会话「梳理新版本发布清单」转入本项目"),
      );

      // 6. Test Unsaved Draft Guard when clicking a DIFFERENT device's task in the sidebar
      await page.click('[data-testid="sidebar-timeline-task-wsl-ubuntu-task-wsl-demo1"]');
      await page.waitForSelector("#mgs-composer-input");
      await page.click("#mgs-composer-input");
      await page.type("#mgs-composer-input", "未发送的草稿内容");
      await page.click('[data-testid="sidebar-timeline-task-ubuntu-116-task-wb-116"]');
      await page.waitForSelector('[data-testid="device-switch-unsaved-dialog"]');
      await page.click('[data-testid="device-switch-confirm-btn"]');
      await page.waitForFunction(
        () =>
          document.querySelector("[data-active-profile]")?.getAttribute("data-active-profile") ===
          "ubuntu-116",
      );

      // 7. Switch cleanly across 新建任务 and 桌面设置 -> zero page jumps, zero 返回工作空间, zero openQuickbar!
      await page.click('[data-testid="sidebar-new-task-btn"]');
      await page.waitForSelector("#mgs-composer-input");
      expect(await page.evaluate(() => document.body.innerText.includes("返回工作空间"))).toBe(false);

      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="settings-canvas"]');
      expect(await page.evaluate(() => document.body.innerText.includes("返回工作空间"))).toBe(false);

      // Close settings -> verify ZERO page reload & zero desktop_open_workspace / desktop_open_quickbar jumps
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('[data-testid="settings-canvas"]'));

      const finalAudit = await page.evaluate(() => ({
        stamp: (window as unknown as { __MGS_PAGE_STAMP__?: string }).__MGS_PAGE_STAMP__,
        cmds: (
          (window as unknown as { __TAURI_CALLS__: Array<{ cmd: string }> }).__TAURI_CALLS__ || []
        ).map((c) => c.cmd),
      }));
      expect(finalAudit.stamp).toBe("unified-single-app");
      expect(finalAudit.cmds).toContain("desktop_ensure_profile_bridge");
      expect(finalAudit.cmds).toContain("desktop_take_pending_navigation");
      expect(finalAudit.cmds).not.toContain("desktop_open_workspace");
      expect(finalAudit.cmds).not.toContain("desktop_open_quickbar");
      expect(finalAudit.cmds).not.toContain("desktop_set_badge_count");

      await assertCleanLayout(page, consoleErrors, pageErrors);
    } finally {
      await page.close();
      devWsl.stop();
      devUbuntu116.stop();
    }
  }, 45_000);

  test("Workspace fallback states: offline devices, unjoined legacy devices, and hydrated OOB error never spin forever", async () => {
    const viewport = { width: 1280, height: 820 };

    // 1. Offline state: only configured remote device is powered off while backend reports oobState="ready"
    const offlineFixtures = buildMockFixtures();
    const baseRemoteSource = offlineFixtures.snapshot.sources[1]!;
    const offlineSource = {
      ...baseRemoteSource,
      status: "offline",
      stale: true,
      error: "目标服务器已关机或不可达",
    } as (typeof offlineFixtures.snapshot.sources)[number];
    offlineFixtures.desktopInfo = {
      ...offlineFixtures.desktopInfo,
      oobState: { state: "ready", message: null },
    } as typeof offlineFixtures.desktopInfo & { oobState: { state: string; message: string | null } };
    offlineFixtures.profiles = [
      {
        ...offlineFixtures.profiles[1]!,
        includeInWorkspace: true,
        connectionStatus: "offline",
      },
    ];
    offlineFixtures.snapshot = {
      ...offlineFixtures.snapshot,
      sources: [offlineSource],
      unjoinedProfiles: [],
    };

    const offlineCtx = await openPage("/", viewport, undefined, offlineFixtures);
    try {
      await offlineCtx.page.waitForSelector('[data-testid="desktop-oob-status"][data-workspace-state="offline"]');
      const offlineText = await offlineCtx.page.evaluate(() => document.body.innerText);
      expect(offlineText).toContain("工作空间设备当前离线");
      expect(offlineText).toContain("Ubuntu 构建机");
      expect(offlineText).toContain("目标服务器已关机或不可达");
      expect(offlineText).not.toContain("正在准备本机工作区");
      await assertCleanLayout(offlineCtx.page, offlineCtx.consoleErrors, offlineCtx.pageErrors);
    } finally {
      await offlineCtx.page.close();
    }

    // 2. Empty state with unjoined legacy device (includeInWorkspace: false)
    const emptyUnjoinedFixtures = buildMockFixtures();
    const legacyProfile = {
      ...emptyUnjoinedFixtures.profiles[4]!,
      id: "hub-legacy",
      name: "历史远程设备",
      includeInWorkspace: false,
      connectionStatus: "idle",
    };
    emptyUnjoinedFixtures.desktopInfo = {
      ...emptyUnjoinedFixtures.desktopInfo,
      workspaceMode: false,
      oobState: { state: "ready", message: null },
    } as typeof emptyUnjoinedFixtures.desktopInfo & { oobState: { state: string; message: string | null } };
    emptyUnjoinedFixtures.profiles = [legacyProfile];
    emptyUnjoinedFixtures.snapshot = {
      ...emptyUnjoinedFixtures.snapshot,
      sources: [],
      unjoinedProfiles: [legacyProfile],
    };

    const emptyCtx = await openPage("/", viewport, undefined, emptyUnjoinedFixtures);
    try {
      await emptyCtx.page.waitForSelector('[data-testid="desktop-oob-status"][data-workspace-state="empty"]');
      await emptyCtx.page.waitForSelector('[data-testid="workspace-empty-unjoined-hub-legacy"]');
      const emptyText = await emptyCtx.page.evaluate(() => document.body.innerText);
      expect(emptyText).toContain("暂无已加入工作空间的设备");
      expect(emptyText).toContain("历史远程设备");
      expect(emptyText).toContain("加入工作空间");
      expect(emptyText).not.toContain("正在准备本机工作区");
      await assertCleanLayout(emptyCtx.page, emptyCtx.consoleErrors, emptyCtx.pageErrors);
    } finally {
      await emptyCtx.page.close();
    }

    // 3. Hydrated OOB error via desktop_get_info().oobState (even if live event fired before webview mounted)
    const errorFixtures = buildMockFixtures();
    errorFixtures.desktopInfo = {
      ...errorFixtures.desktopInfo,
      workspaceMode: false,
      oobState: { state: "error", message: "默认端口 4318 已被占用" },
    } as typeof errorFixtures.desktopInfo & { oobState: { state: string; message: string | null } };
    errorFixtures.profiles = [];
    errorFixtures.snapshot = {
      ...errorFixtures.snapshot,
      sources: [],
      unjoinedProfiles: [],
    };

    const errorCtx = await openPage("/", viewport, undefined, errorFixtures);
    try {
      await errorCtx.page.waitForSelector('[data-testid="desktop-oob-status"][data-workspace-state="error"]');
      const errorText = await errorCtx.page.evaluate(() => document.body.innerText);
      expect(errorText).toContain("本机 Mangosteen 服务未能就绪");
      expect(errorText).toContain("默认端口 4318 已被占用");
      expect(errorText).toContain("重试启动本机服务");
      await assertCleanLayout(errorCtx.page, errorCtx.consoleErrors, errorCtx.pageErrors);
    } finally {
      await errorCtx.page.close();
    }
  }, 45_000);

  test("local Windows card hides redundant upgrade/WSL filler and isolates concurrent per-device upgrade logs", async () => {
    const viewport = { width: 1440, height: 900 };
    const fixtures = buildMockFixtures();
    const now = Date.now();
    const winProfile = {
      ...fixtures.profiles[0],
      id: "win-local",
      name: "本机 Windows",
      kind: "local_windows",
      url: "http://127.0.0.1:4319",
      wslDistro: null,
      sshTarget: null,
      sshRemotePort: null,
      useSshTunnel: false,
      hasPassword: false,
      isActive: false,
      runtimeId: "13b05714-aaaa-bbbb-cccc-000000000001",
      observedRuntimeId: null,
      includeInWorkspace: true,
      wslKeepaliveEnabled: false,
      bridgeHost: "win13b.localhost:4319",
      connectionStatus: "online",
      lastError: null,
      lastSeenAt: now - 2_000,
      createdAt: now - 86_400_000,
      updatedAt: now - 2_000,
    };
    const winSource = {
      ...fixtures.snapshot.sources[0],
      profileId: "win-local",
      name: "本机 Windows",
      kind: "local_windows",
      url: "http://127.0.0.1:4319",
      wslDistro: null,
      sshTarget: null,
      useSshTunnel: false,
      status: "online",
      stale: false,
      generation: 1,
      runtimeId: "13b05714-aaaa-bbbb-cccc-000000000001",
      observedRuntimeId: null,
      hubVersion: "1.3.0",
      capabilities: ["scope-local"],
      bridgeUrl: "http://win13b.localhost:4319",
      legacyAggregatedUrl: null,
      localServiceStatus: {
        state: "running",
        version: "1.3.0",
        pid: 38004,
        detail: null,
      },
      directStatus: {
        state: "online",
        via: "loopback",
        detail: null,
      },
      mobileExportStatus: {
        state: "disabled",
        enabled: false,
        connected: false,
        configured: false,
        hubUrl: null,
        nodeId: null,
        error: null,
      },
      keepaliveStatus: {
        supported: false,
        enabled: false,
        active: false,
        taskName: null,
        distro: null,
        detail: null,
      },
      projects: [],
      tasks: [],
      elicitations: [],
      inbox: {
        attention: [],
        running: [],
        allActive: [],
        attentionCount: 0,
        runningCount: 0,
      },
      error: null,
      lastSeenAt: now - 2_000,
    };

    fixtures.profiles = [
      ...fixtures.profiles,
      winProfile as unknown as (typeof fixtures.profiles)[number],
    ];
    fixtures.snapshot = {
      ...fixtures.snapshot,
      sources: [
        ...fixtures.snapshot.sources,
        winSource as unknown as (typeof fixtures.snapshot.sources)[number],
      ],
    };

    const { page, consoleErrors, pageErrors } = await openPage("/", viewport, undefined, fixtures);
    try {
      // Enable controllable pending upgrade promises inside page
      await page.evaluate(() => {
        (window as unknown as { __PENDING_UPGRADES__?: Map<string, () => void> }).__PENDING_UPGRADES__ =
          new Map();
      });

      await page.click('[data-testid="sidebar-settings-btn"]');
      await page.waitForSelector('[data-testid="settings-canvas"]');
      await page.click('[data-testid="settings-nav-connections"]');
      await page.waitForSelector('[data-testid="profile-row-win-local"]');

      // 1. Local Windows card shows bundled sync cue and does NOT render redundant upgrade button or WSL filler
      const bundledText = await page.$eval(
        '[data-testid="profile-bundled-badge-win-local"]',
        (el) => el.textContent || "",
      );
      expect(bundledText).toContain("随桌面端同步");

      await page.click('[data-testid="profile-expand-win-local"]');
      await page.waitForSelector('[data-testid="device-status-grid-win-local"]');
      const winGridText = await page.$eval(
        '[data-testid="device-status-grid-win-local"]',
        (el) => el.textContent || "",
      );
      expect(winGridText).not.toContain("WSL 登录后保持在线");
      expect(winGridText).not.toContain("不适用");
      expect(winGridText).toContain("随桌面端内置版本自动同步");
      expect(await page.$('[data-testid="device-upgrade-hub-btn-win-local"]')).toBeNull();
      await page.waitForSelector('[data-testid="device-restart-hub-btn-win-local"]');

      // 2. Concurrent upgrades on WSL and SSH isolate their logs cleanly inside each card (ZERO cross-talk!)
      await page.click('[data-testid="profile-expand-ssh-ubuntu"]');
      await page.waitForSelector('[data-testid="device-upgrade-hub-btn-ssh-ubuntu"]');
      await page.waitForSelector('[data-testid="device-upgrade-hub-btn-wsl-ubuntu"]');

      await page.click('[data-testid="device-upgrade-hub-btn-wsl-ubuntu"]');
      await page.waitForSelector('[data-testid="device-inline-op-wsl-ubuntu"]');

      await page.$eval('[data-testid="device-upgrade-hub-btn-ssh-ubuntu"]', (el) => {
        el.scrollIntoView({ block: "center" });
        (el as HTMLButtonElement).click();
      });
      await page.waitForSelector('[data-testid="device-inline-op-ssh-ubuntu"]');
      // Global manageLog panel stays hidden during per-device upgrades
      expect(await page.$('[data-testid="settings-live-log-panel"]')).toBeNull();

      await page.evaluate(() => {
        const emit = (
          window as unknown as {
            __EMIT_TAURI_EVENT__: (name: string, payload: unknown) => void;
          }
        ).__EMIT_TAURI_EVENT__;
        emit("desktop:provision-log", {
          profileId: "wsl-ubuntu",
          stream: "stdout",
          line: "正在下载 mgs-linux-x64 (hub-v1.3.0)：42% (42.0 / 100.0 MB · 320 KB/s)",
        });
        emit("desktop:provision-log", {
          profileId: "ssh-ubuntu",
          stream: "stdout",
          line: "正在通过 SSH 连接 ubuntu-build 检查服务…",
        });
        // Unscoped migration log MUST route to manageLog, NEVER into either concurrent upgrade card!
        emit("desktop:provision-log", {
          stream: "stdout",
          line: "正在迁移新设备到工作空间…",
        });
      });

      await page.waitForFunction(() => {
        const wsl = document.querySelector('[data-testid="device-inline-op-wsl-ubuntu"]')?.textContent || "";
        const ssh = document.querySelector('[data-testid="device-inline-op-ssh-ubuntu"]')?.textContent || "";
        const globalLog = document.querySelector('[data-testid="settings-live-log-panel"]')?.textContent || "";
        return (
          wsl.includes("mgs-linux-x64") &&
          ssh.includes("ubuntu-build") &&
          globalLog.includes("正在迁移新设备到工作空间")
        );
      });

      const wslOpText = await page.$eval(
        '[data-testid="device-inline-op-wsl-ubuntu"]',
        (el) => el.textContent || "",
      );
      const sshOpText = await page.$eval(
        '[data-testid="device-inline-op-ssh-ubuntu"]',
        (el) => el.textContent || "",
      );
      const globalLogText = await page.$eval(
        '[data-testid="settings-live-log-panel"]',
        (el) => el.textContent || "",
      );
      expect(wslOpText).toContain("mgs-linux-x64");
      expect(wslOpText).not.toContain("ubuntu-build");
      expect(wslOpText).not.toContain("正在迁移新设备到工作空间");
      expect(sshOpText).toContain("ubuntu-build");
      expect(sshOpText).not.toContain("mgs-linux-x64");
      expect(sshOpText).not.toContain("正在迁移新设备到工作空间");
      expect(globalLogText).toContain("正在迁移新设备到工作空间");
      expect(globalLogText).not.toContain("mgs-linux-x64");

      // Resolve both in-flight upgrades cleanly
      await page.evaluate(() => {
        const pending = (
          window as unknown as {
            __PENDING_UPGRADES__?: Map<string, () => void>;
          }
        ).__PENDING_UPGRADES__;
        pending?.get("wsl-ubuntu")?.();
        pending?.get("ssh-ubuntu")?.();
      });

      await assertCleanLayout(page, consoleErrors, pageErrors);
    } finally {
      await page.close();
    }
  }, 45_000);
});
