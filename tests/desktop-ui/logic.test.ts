import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  buildSshForwardInput,
  buildWorkspaceProjectRows,
  classifyMigrationError,
  directStatusMeta,
  extractQuickElicitationChoices,
  formatAnswerOutcome,
  formatProvisionSummary,
  getDevicesWarningTone,
  getProfilePrimaryAction,
  getUndiscoveredWslDistros,
  isInsecurePlaintextLanUrl,
  isLocalHostProfileKind,
  isLoopbackHostname,
  keepaliveMeta,
  localServiceMeta,
  mergeOnlineWorkspaceInbox,
  mobileExportMeta,
  normalizeRouteMode,
  normalizeSettingsSection,
  parseHashRoute,
  pickDefaultDeviceProjectId,
  resolveGeneralChatTargetSource,
  resolveNavigatePayload,
  resolveQuickBarGeneralOption,
  resolveWorkspaceFallbackState,
} from "../../src/desktop-ui/logic.ts";
import type {
  DesktopEnvironmentInfo,
  HubProfileView,
  QuickProjectOption,
  WorkspaceSnapshot,
  WorkspaceSourceSnapshot,
} from "../../src/desktop-ui/types.ts";

function makeProfile(overrides: Partial<HubProfileView> = {}): HubProfileView {
  return {
    id: "prof-1",
    name: "本机 WSL (Ubuntu)",
    url: "http://127.0.0.1:4318",
    kind: "local_wsl",
    wslDistro: "Ubuntu",
    sshTarget: null,
    sshRemotePort: null,
    useSshTunnel: false,
    hasPassword: false,
    isActive: false,
    runtimeId: "11111111-1111-1111-1111-111111111111",
    observedRuntimeId: null,
    includeInWorkspace: true,
    wslKeepaliveEnabled: false,
    bridgeHost: "abc.localhost:4319",
    connectionStatus: "online",
    lastSeenAt: Date.now(),
    lastError: null,
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeSource(overrides: Partial<WorkspaceSourceSnapshot> = {}): WorkspaceSourceSnapshot {
  return {
    profileId: "prof-1",
    runtimeId: "11111111-1111-1111-1111-111111111111",
    observedRuntimeId: null,
    name: "WSL Ubuntu",
    kind: "local_wsl",
    url: "http://127.0.0.1:4318",
    wslDistro: "Ubuntu",
    sshTarget: null,
    useSshTunnel: false,
    generation: 1,
    status: "online",
    stale: false,
    lastSeenAt: Date.now(),
    error: null,
    hubVersion: "1.2.0",
    capabilities: ["scope-local"],
    bridgeUrl: "http://abc.localhost:4319",
    legacyAggregatedUrl: null,
    localServiceStatus: { state: "running", version: "1.2.0", pid: 4242, detail: null },
    directStatus: { state: "online", via: "wsl_loopback", detail: null },
    mobileExportStatus: {
      state: "disabled",
      enabled: false,
      connected: false,
      nodeId: null,
      hubUrl: null,
      error: null,
    },
    keepaliveStatus: {
      supported: true,
      enabled: false,
      active: false,
      taskName: null,
      distro: "Ubuntu",
      detail: null,
    },
    projects: [],
    inbox: { attention: [], running: [], allActive: [], attentionCount: 0, runningCount: 0 },
    elicitations: [],
    ...overrides,
  };
}

describe("desktop-ui logic", () => {
  test("getProfilePrimaryAction prioritizes upgrade_required over join", () => {
    // Even if NOT joined to workspace, upgrade_required MUST offer upgrade (never broken join)
    expect(
      getProfilePrimaryAction(
        makeProfile({ includeInWorkspace: false, connectionStatus: "upgrade_required" }),
      ),
    ).toBe("upgrade");
    expect(
      getProfilePrimaryAction(
        makeProfile({ includeInWorkspace: true, connectionStatus: "upgrade_required" }),
      ),
    ).toBe("upgrade");
    expect(
      getProfilePrimaryAction(
        makeProfile({ includeInWorkspace: true, connectionStatus: "identity_mismatch" }),
      ),
    ).toBe("rebind");
    expect(
      getProfilePrimaryAction(
        makeProfile({ includeInWorkspace: false, connectionStatus: "idle" }),
      ),
    ).toBe("join");
    expect(
      getProfilePrimaryAction(
        makeProfile({ includeInWorkspace: true, connectionStatus: "online" }),
      ),
    ).toBe("open");
    expect(
      getProfilePrimaryAction(
        makeProfile({ includeInWorkspace: true, connectionStatus: "offline" }),
      ),
    ).toBe("reconnect");
  });

  test("getUndiscoveredWslDistros detects only unsaved Windows WSL distros", () => {
    const env: DesktopEnvironmentInfo = {
      platform: "windows",
      arch: "x86_64",
      localHubReachable: true,
      localHubVersion: "1.2.0",
      localMgsPath: null,
      wslDistros: ["Ubuntu", "Debian", "Arch"],
      sshAvailable: true,
      sshHosts: [],
    };
    const profiles = [makeProfile({ kind: "local_wsl", wslDistro: "ubuntu" })];
    expect(getUndiscoveredWslDistros(env, profiles)).toEqual(["Debian", "Arch"]);
    expect(getUndiscoveredWslDistros({ ...env, platform: "macos" }, profiles)).toEqual([]);
  });

  test("parseHashRoute maps #manage and #settings/* cleanly", () => {
    expect(parseHashRoute("#manage")).toEqual({ settingsOpen: true, settingsSection: "connections" });
    expect(parseHashRoute("#settings")).toEqual({ settingsOpen: true, settingsSection: "general" });
    expect(parseHashRoute("#settings/connections")).toEqual({
      settingsOpen: true,
      settingsSection: "connections",
    });
    expect(parseHashRoute("#settings/devices")).toEqual({
      settingsOpen: true,
      settingsSection: "connections",
    });
    expect(parseHashRoute("#settings/general")).toEqual({
      settingsOpen: true,
      settingsSection: "general",
    });
    expect(parseHashRoute("#settings/notifications")).toEqual({
      settingsOpen: true,
      settingsSection: "general",
    });
    expect(parseHashRoute("#settings/channels")).toEqual({
      settingsOpen: true,
      settingsSection: "channels",
    });
    expect(parseHashRoute("#settings/models")).toEqual({
      settingsOpen: true,
      settingsSection: "models",
    });
    expect(parseHashRoute("#settings/cli")).toEqual({
      settingsOpen: true,
      settingsSection: "models",
    });
    expect(parseHashRoute("#settings/mcp")).toEqual({
      settingsOpen: true,
      settingsSection: "mcp",
    });
    expect(parseHashRoute("#settings/projects")).toEqual({
      settingsOpen: true,
      settingsSection: "projects",
    });
    expect(parseHashRoute("#settings/about")).toEqual({
      settingsOpen: true,
      settingsSection: "general",
    });
    expect(parseHashRoute("")).toEqual({ settingsOpen: false, settingsSection: "general" });
  });

  test("loopback and insecure LAN URL checks reject 127.evil.com", () => {
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("abc.localhost")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("127.evil.com")).toBe(false);
    expect(isLoopbackHostname("127.0.0.1.evil.com")).toBe(false);

    expect(isInsecurePlaintextLanUrl("http://127.0.0.1:4318")).toBe(false);
    expect(isInsecurePlaintextLanUrl("https://192.168.1.10:4318")).toBe(false);
    expect(isInsecurePlaintextLanUrl("http://127.evil.com:4318")).toBe(true);
    expect(isInsecurePlaintextLanUrl("http://192.168.1.10:4318")).toBe(true);
    expect(isInsecurePlaintextLanUrl("ws://10.0.0.8:4318")).toBe(true);
  });

  test("formatAnswerOutcome distinguishes conflict and timeout cleanly", () => {
    expect(formatAnswerOutcome({ ok: false, conflict: true, unknownOutcome: false }, null)).toMatchObject({
      kind: "conflict",
    });
    expect(
      formatAnswerOutcome({ ok: false, conflict: true, unknownOutcome: false }, null).bannerText,
    ).toContain("已处理，已刷新");
    expect(
      formatAnswerOutcome({ ok: false, conflict: false, unknownOutcome: true }, null).bannerText,
    ).toContain("结果未知，请刷新确认");
    expect(formatAnswerOutcome(null, new Error("request timed out")).bannerText).toContain(
      "结果未知，请刷新确认",
    );
    expect(formatAnswerOutcome(null, new Error("HTTP 409 revision_conflict")).bannerText).toContain(
      "已处理，已刷新",
    );
  });

  test("mergeOnlineWorkspaceInbox isolates offline sources and preserves same-named tasks across runtimes", () => {
    const now = Date.now();
    const onlineA = makeSource({
      profileId: "wsl-a",
      runtimeId: "rt-wsl",
      name: "WSL Ubuntu",
      status: "online",
      inbox: {
        attention: [
          {
            profileId: "wsl-a",
            runtimeId: "rt-wsl",
            profileName: "WSL Ubuntu",
            projectId: "demo",
            projectName: "demo",
            isGeneral: false,
            taskId: "task-abc123",
            title: "Fix auth",
            derivedStatus: "needs_attention",
            isRunning: false,
            updatedAt: now,
          },
        ],
        running: [],
        allActive: [],
        attentionCount: 1,
        runningCount: 0,
      },
    });
    const onlineB = makeSource({
      profileId: "ssh-b",
      runtimeId: "rt-ubuntu",
      name: "Ubuntu Server",
      status: "online",
      inbox: {
        attention: [
          {
            profileId: "ssh-b",
            runtimeId: "rt-ubuntu",
            profileName: "Ubuntu Server",
            projectId: "demo",
            projectName: "demo",
            isGeneral: false,
            taskId: "task-abc123",
            title: "Fix auth",
            derivedStatus: "needs_attention",
            isRunning: false,
            updatedAt: now - 1000,
          },
        ],
        running: [],
        allActive: [],
        attentionCount: 1,
        runningCount: 0,
      },
    });
    const offlineC = makeSource({
      profileId: "ssh-c",
      runtimeId: "rt-offline",
      name: "Offline Box",
      status: "offline",
      stale: true,
      inbox: {
        attention: [
          {
            profileId: "ssh-c",
            runtimeId: "rt-offline",
            profileName: "Offline Box",
            projectId: "demo",
            projectName: "demo",
            isGeneral: false,
            taskId: "task-old",
            title: "Stale item",
            derivedStatus: "needs_attention",
            isRunning: false,
            updatedAt: now + 5000,
          },
        ],
        running: [],
        allActive: [],
        attentionCount: 1,
        runningCount: 0,
      },
    });

    const snap: Partial<WorkspaceSnapshot> = { sources: [onlineA, onlineB, offlineC] };
    const merged = mergeOnlineWorkspaceInbox(snap);
    expect(merged.attentionCount).toBe(2);
    expect(merged.attention.map((t) => t.profileId)).toEqual(["wsl-a", "ssh-b"]);

    // Verify mergedTasks & source.tasks include ordinary open tasks & general chats while filtering offline & deduping
    const withAllOpen = mergeOnlineWorkspaceInbox({
      sources: [
        {
          ...onlineA,
          tasks: [
            onlineA.inbox.attention[0]!,
            {
              profileId: "wsl-a",
              runtimeId: "rt-wsl",
              profileName: "WSL Ubuntu",
              projectId: "__general__",
              projectName: "通用对话",
              isGeneral: true,
              taskId: "task-gen-1",
              title: "General chat on WSL",
              derivedStatus: "idle",
              isRunning: false,
              updatedAt: now - 500,
            },
          ],
        },
        onlineB,
        {
          ...offlineC,
          tasks: [
            {
              profileId: "ssh-c",
              runtimeId: "rt-offline",
              profileName: "Offline Box",
              projectId: "demo",
              projectName: "demo",
              isGeneral: false,
              taskId: "task-offline-idle",
              title: "Should be excluded",
              derivedStatus: "idle",
              isRunning: false,
              updatedAt: now + 9999,
            },
          ],
        },
      ],
      mergedTasks: [
        {
          profileId: "ssh-b",
          runtimeId: "rt-ubuntu",
          profileName: "Ubuntu Server",
          projectId: "demo",
          projectName: "demo",
          isGeneral: false,
          taskId: "task-idle-b",
          title: "Idle open task on Ubuntu",
          derivedStatus: "idle",
          isRunning: false,
          updatedAt: now - 200,
        },
      ],
    });
    expect(withAllOpen.attentionCount).toBe(2);
    expect(withAllOpen.other.map((t) => t.taskId)).toEqual(["task-idle-b", "task-gen-1"]);
    expect(withAllOpen.totalCount).toBe(4);
    expect(withAllOpen.recentTasks.map((t) => t.taskId)).toEqual(["task-idle-b", "task-gen-1"]);

    expect(getDevicesWarningTone([onlineA, onlineB])).toBeNull();
    expect(getDevicesWarningTone([onlineA, makeSource({ status: "upgrade_required" })])).toBe("warn");
    expect(getDevicesWarningTone([onlineA, offlineC])).toBe("err");

    const rows = buildWorkspaceProjectRows({
      sources: [
        makeSource({
          profileId: "ssh-c",
          name: "Offline Box",
          status: "offline",
          stale: true,
          projects: [
            {
              profileId: "ssh-c",
              runtimeId: "rt-offline",
              profileName: "Offline Box",
              id: "demo",
              name: "demo",
              root: "/home/dev/demo",
              isGeneral: false,
              initialized: true,
              isGitRepo: true,
              openCount: 5,
              attentionCount: 2,
              runningCount: 1,
              online: false,
              stale: true,
            },
          ],
        }),
      ],
    });
    expect(rows[0]?.stale).toBe(true);
    expect(rows[0]?.attentionCount).toBe(0);
    expect(rows[0]?.runningCount).toBe(0);
  });

  test("4-status formatters and migration classifiers work accurately", () => {
    const src = makeSource();
    expect(localServiceMeta(src.localServiceStatus, src).label).toContain("运行中");
    expect(directStatusMeta(src.directStatus, src).label).toContain("WSL 回环直连");
    expect(mobileExportMeta(src.mobileExportStatus).label).toBe("未开启共享");
    expect(keepaliveMeta(src.keepaliveStatus, src).label).toBe("已关闭");

    expect(buildSshForwardInput({ enabled: true, sshTarget: "ubuntu-dev", localPort: "14318" })).toEqual({
      sshTarget: "ubuntu-dev",
      remoteHost: "127.0.0.1",
      remotePort: 4318,
      localPort: 14318,
    });
    expect(classifyMigrationError("blocked: active_tasks detected").isActiveTaskBlock).toBe(true);
    expect(classifyMigrationError("use --allow-insecure-lan").isInsecureLanBlock).toBe(true);
    expect(
      formatProvisionSummary({
        provision: {
          ok: true,
          url: "http://127.0.0.1:4318",
          version: "1.2.0",
          logs: [],
          migratedLegacyNode: true,
          mobileExportEnabled: true,
          upgradedBinary: true,
        },
      }).items.length,
    ).toBeGreaterThanOrEqual(3);

    expect(
      extractQuickElicitationChoices({
        profileId: "p",
        profileName: "P",
        runId: "r",
        elicitationId: "e",
        message: "Proceed?",
        fields: [],
      }),
    ).toEqual({ simple: true, kind: "confirm" });
    expect(
      extractQuickElicitationChoices({
        profileId: "p",
        profileName: "P",
        runId: "r",
        elicitationId: "e",
        message: "Secret?",
        fields: [{ key: "tok", kind: "boolean", secret: true }],
      }),
    ).toEqual({ simple: false });
  });

  test("resolveNavigatePayload and pickDefaultDeviceProjectId handle unified in-place routes", () => {
    expect(resolveNavigatePayload({ view: "inbox" })).toEqual({ kind: "inbox" });
    expect(resolveNavigatePayload({ view: "new-task" })).toEqual({ kind: "new-task" });
    expect(resolveNavigatePayload({ view: "devices" })).toEqual({
      kind: "settings",
      section: "connections",
    });
    expect(resolveNavigatePayload({ view: "settings", settingsSection: "general" })).toEqual({
      kind: "settings",
      section: "general",
    });
    expect(resolveNavigatePayload({ view: "settings", settingsSection: "connections" })).toEqual({
      kind: "settings",
      section: "connections",
    });
    expect(resolveNavigatePayload({ view: "settings", settingsSection: "unknown" })).toEqual({
      kind: "settings",
      section: "general",
    });
    expect(
      resolveNavigatePayload({
        view: "workspace",
        profileId: "ssh-116",
        runtimeId: "rt-116",
        generation: 4,
        mode: "local",
        apiBaseUrl: "http://127.0.0.1:4319/p/ssh-116",
        project: "workbench",
        task: "task-abc123",
      }),
    ).toEqual({
      kind: "workspace",
      profileId: "ssh-116",
      mode: "local",
      projectId: "workbench",
      taskId: "task-abc123",
      resolvedBridge: {
        runtimeId: "rt-116",
        generation: 4,
        apiBaseUrl: "http://127.0.0.1:4319/p/ssh-116",
      },
    });
    expect(normalizeSettingsSection("about")).toBe("general");
    expect(normalizeSettingsSection("projects")).toBe("projects");
    expect(normalizeRouteMode("aggregated")).toBe("local");
    expect(normalizeRouteMode("local")).toBe("local");

    expect(
      pickDefaultDeviceProjectId({
        projects: [
          {
            profileId: "p1",
            profileName: "P1",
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
            profileId: "p1",
            profileName: "P1",
            id: "workbench",
            name: "workbench",
            root: "/code/workbench",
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
      }),
    ).toBe("workbench");
  });

  test("resolveWorkspaceFallbackState distinguishes bootstrapping, error, offline, and empty states without infinite loading", () => {
    const offlineSource = makeSource({
      profileId: "ssh-remote",
      name: "远端服务器",
      status: "offline",
      stale: true,
      error: "SSH 隧道连接超时",
    });
    const connectingSource = makeSource({
      profileId: "wsl-1",
      name: "本机 WSL",
      status: "connecting",
      stale: false,
    });
    const onlineSource = makeSource({
      profileId: "mac-local",
      name: "本机 macOS",
      status: "online",
      stale: false,
    });
    const unjoinedLegacy = makeProfile({
      id: "hub-legacy",
      name: "历史设备",
      includeInWorkspace: false,
      connectionStatus: "idle",
    });

    // 1. Pre-bootstrap always shows loading
    expect(
      resolveWorkspaceFallbackState({
        bootstrapped: false,
        oobState: { state: "idle", message: null },
        profiles: [],
        sources: [],
        unjoinedProfiles: [],
      }),
    ).toEqual({
      kind: "bootstrapping",
      message: "正在加载工作空间…",
      isConnectingDevices: false,
    });

    // 2. Fresh OOB bootstrapping
    expect(
      resolveWorkspaceFallbackState({
        bootstrapped: true,
        oobState: { state: "bootstrapping", message: "正在启动本机 Mangosteen 服务…" },
        profiles: [],
        sources: [],
        unjoinedProfiles: [],
      }),
    ).toEqual({
      kind: "bootstrapping",
      message: "正在启动本机 Mangosteen 服务…",
      isConnectingDevices: false,
    });

    // 3. Fresh OOB failure
    expect(
      resolveWorkspaceFallbackState({
        bootstrapped: true,
        oobState: { state: "error", message: "端口被占用" },
        profiles: [],
        sources: [],
        unjoinedProfiles: [],
      }),
    ).toEqual({
      kind: "error",
      message: "端口被占用",
    });

    // 4. Only remote server powered off & backend emitted ready -> offline (never spins!)
    const offlineRes = resolveWorkspaceFallbackState({
      bootstrapped: true,
      oobState: { state: "ready", message: null },
      profiles: [makeProfile({ id: "ssh-remote", includeInWorkspace: true, connectionStatus: "offline" })],
      sources: [offlineSource],
      unjoinedProfiles: [],
    });
    expect(offlineRes.kind).toBe("offline");
    if (offlineRes.kind === "offline") {
      expect(offlineRes.sources.map((s) => s.profileId)).toEqual(["ssh-remote"]);
      expect(offlineRes.hasOnlineOpenFailure).toBe(false);
    }

    // 5. Initial connecting source shows connecting progress
    expect(
      resolveWorkspaceFallbackState({
        bootstrapped: true,
        oobState: { state: "ready", message: null },
        profiles: [makeProfile({ id: "wsl-1", includeInWorkspace: true, connectionStatus: "connecting" })],
        sources: [connectingSource],
        unjoinedProfiles: [],
      }),
    ).toEqual({
      kind: "bootstrapping",
      message: "正在连接工作空间设备…",
      isConnectingDevices: true,
    });

    // 6. Online device whose auto-open failed does NOT spin forever
    const openFailedRes = resolveWorkspaceFallbackState({
      bootstrapped: true,
      oobState: { state: "ready", message: null },
      profiles: [makeProfile({ id: "mac-local", includeInWorkspace: true, connectionStatus: "online" })],
      sources: [onlineSource],
      unjoinedProfiles: [],
      openingWorkspace: false,
      hasUntriedOnlineSource: false,
    });
    expect(openFailedRes.kind).toBe("offline");
    if (openFailedRes.kind === "offline") {
      expect(openFailedRes.hasOnlineOpenFailure).toBe(true);
    }

    // 7. All saved profiles unjoined (e.g. legacy upgrade or user left last online device) -> empty with join CTA
    expect(
      resolveWorkspaceFallbackState({
        bootstrapped: true,
        oobState: { state: "ready", message: null },
        profiles: [unjoinedLegacy],
        sources: [],
        unjoinedProfiles: [unjoinedLegacy],
      }),
    ).toEqual({
      kind: "empty",
      unjoinedProfiles: [unjoinedLegacy],
      hasProfiles: true,
    });

    // 8. Zero profiles after deleting all devices -> empty with local OOB / add device CTA
    expect(
      resolveWorkspaceFallbackState({
        bootstrapped: true,
        oobState: { state: "ready", message: null },
        profiles: [],
        sources: [],
        unjoinedProfiles: [],
      }),
    ).toEqual({
      kind: "empty",
      unjoinedProfiles: [],
      hasProfiles: false,
    });
  });

  test("resolveGeneralChatTargetSource & resolveQuickBarGeneralOption follow explicit -> local host -> first online and exclude single-project hubs", () => {
    expect(isLocalHostProfileKind("local_mac")).toBe(true);
    expect(isLocalHostProfileKind("local_windows")).toBe(true);
    expect(isLocalHostProfileKind("local_wsl")).toBe(false);
    expect(isLocalHostProfileKind("remote_ssh")).toBe(false);

    const makeGenProj = (profileId: string, profileName: string) => ({
      profileId,
      profileName,
      id: "__general__",
      name: "通用对话",
      root: "",
      isGeneral: true,
      initialized: true,
      isGitRepo: false,
      openCount: 0,
      attentionCount: 0,
      runningCount: 0,
      online: true,
      stale: false,
    });

    const singleOnly = makeSource({
      profileId: "single-only",
      name: "Single Hub",
      kind: "local_mac",
      status: "online",
      stale: false,
      projects: [
        {
          profileId: "single-only",
          profileName: "Single Hub",
          id: "only-repo",
          name: "only-repo",
          root: "/tmp/only-repo",
          isGeneral: false,
          initialized: true,
          isGitRepo: true,
          openCount: 0,
          attentionCount: 0,
          runningCount: 0,
          online: true,
          stale: false,
        },
      ],
    });
    const wsl = makeSource({
      profileId: "wsl-1",
      name: "WSL",
      kind: "local_wsl",
      status: "online",
      stale: false,
      projects: [makeGenProj("wsl-1", "WSL")],
    });
    const winHost = makeSource({
      profileId: "win-local",
      name: "本机 Windows",
      kind: "local_windows",
      status: "online",
      stale: false,
      projects: [makeGenProj("win-local", "本机 Windows")],
    });
    const sshOffline = makeSource({
      profileId: "ssh-1",
      name: "远端",
      kind: "remote_ssh",
      status: "offline",
      stale: true,
      projects: [makeGenProj("ssh-1", "远端")],
    });

    // Single-project Hub without __general__ is excluded even when explicitly preferred
    expect(resolveGeneralChatTargetSource([singleOnly, wsl], "single-only")?.profileId).toBe("wsl-1");
    expect(resolveGeneralChatTargetSource([singleOnly], null)).toBeNull();
    // Auto prefers online local host over earlier WSL device
    expect(resolveGeneralChatTargetSource([singleOnly, wsl, winHost, sshOffline], null)?.profileId).toBe("win-local");
    // Explicit preferred online device wins
    expect(resolveGeneralChatTargetSource([wsl, winHost, sshOffline], "wsl-1")?.profileId).toBe("wsl-1");
    // Offline explicit preference falls back to online local host
    expect(resolveGeneralChatTargetSource([wsl, winHost, sshOffline], "ssh-1")?.profileId).toBe("win-local");
    // Without local host, falls back to first online device
    expect(resolveGeneralChatTargetSource([sshOffline, wsl], null)?.profileId).toBe("wsl-1");
    // All offline -> null
    expect(resolveGeneralChatTargetSource([sshOffline], null)).toBeNull();

    const qbOpts: QuickProjectOption[] = [
      {
        profileId: "wsl-1",
        profileName: "WSL",
        generation: 1,
        id: "__general__",
        name: "通用对话",
        root: "",
        nodeId: "local",
        online: true,
        stale: false,
        isGeneral: true,
        isLocalHost: false,
      },
      {
        profileId: "win-local",
        profileName: "本机 Windows",
        generation: 1,
        id: "__general__",
        name: "通用对话",
        root: "",
        nodeId: "local",
        online: true,
        stale: false,
        isGeneral: true,
        isLocalHost: true,
      },
      {
        profileId: "wsl-1",
        profileName: "WSL",
        generation: 1,
        id: "demo",
        name: "demo",
        root: "/demo",
        nodeId: "local",
        online: true,
        stale: false,
        isGeneral: false,
        isLocalHost: false,
      },
    ];
    expect(resolveQuickBarGeneralOption(qbOpts, null)?.profileId).toBe("win-local");
    expect(resolveQuickBarGeneralOption(qbOpts, "wsl-1")?.profileId).toBe("wsl-1");
  });

  test("static guard: src/desktop-ui never calls desktop_set_badge_count, never renders 返回工作空间, and has zero magic z-index >= 100", () => {
    const desktopUiDir = path.resolve(import.meta.dir, "../../src/desktop-ui");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx|css)$/.test(entry.name)) files.push(full);
      }
    };
    walk(desktopUiDir);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      expect(content).not.toContain("desktop_set_badge_count");
      expect(content).not.toContain("返回工作空间");
      const magicZ = content.match(/\bz-\[(?:[^\]]*\b[1-9]\d{2,}\b[^\]]*)\]/g) ?? [];
      expect(magicZ).toEqual([]);
    }
  });
});
