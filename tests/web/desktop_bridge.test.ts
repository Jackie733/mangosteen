import { afterEach, describe, expect, test } from "bun:test";
import {
  canOpenPathLocally,
  checkDesktopAppUpdate,
  desktopWindowControl,
  detectDesktopEnvironment,
  focusDesktopTask,
  formatDesktopShortcut,
  getCachedDesktopInfo,
  getDesktopInfo,
  isDesktopApp,
  isDesktopLocalHub,
  isDesktopWindowFullscreen,
  isLoopbackHubUrl,
  joinDesktopPath,
  listDesktopEditors,
  listDesktopProfiles,
  openDesktopLauncher,
  openDesktopOverview,
  openInDesktopEditor,
  pickDesktopDirectory,
  provisionDesktopLocalNode,
  provisionDesktopSshNode,
  provisionDesktopWslNode,
  setDesktopBadgeCount,
  shouldSuppressWebDesktopNotifications,
  shouldSyncDesktopBadgeFromWeb,
  subscribeDesktopFullscreen,
  subscribeDesktopMenuAction,
  subscribeDesktopNavigate,
  subscribeDesktopProvisionLogs,
  switchDesktopProfile,
  syncDesktopBadgeCount,
} from "../../src/web/lib/desktopBridge.ts";

const originalWindow = globalThis.window;

function setMockWindow(value: unknown): void {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value,
  });
}

afterEach(() => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: originalWindow,
  });
});

describe("desktopBridge", () => {
  test("degrades cleanly to no-ops outside Tauri runtime", async () => {
    setMockWindow({});
    expect(isDesktopApp()).toBe(false);
    expect(await getDesktopInfo()).toBeNull();
    expect(await listDesktopProfiles()).toEqual([]);
    expect(await switchDesktopProfile("p1")).toBeNull();
    expect(await isDesktopWindowFullscreen()).toBe(false);
    await desktopWindowControl("minimize");
    await openDesktopOverview();
    await openDesktopLauncher();
    await setDesktopBadgeCount(3);
    expect(await syncDesktopBadgeCount(3)).toBe(false);
    expect(getCachedDesktopInfo()).toBeNull();
    const unsub = subscribeDesktopNavigate(() => {});
    expect(() => unsub()).not.toThrow();
    const unsubFs = subscribeDesktopFullscreen(() => {});
    expect(() => unsubFs()).not.toThrow();
    const unsubMenu = subscribeDesktopMenuAction(() => {});
    expect(() => unsubMenu()).not.toThrow();
    expect(await detectDesktopEnvironment()).toBeNull();
    expect(await checkDesktopAppUpdate()).toBeNull();
    expect(
      await provisionDesktopLocalNode({
        hubUrl: "http://192.168.1.10:4318",
        nodeId: "mac",
        token: "tok",
      }),
    ).toBeNull();
    expect(
      await provisionDesktopWslNode({
        distro: "Ubuntu",
        hubUrl: "http://192.168.1.10:4318",
        nodeId: "wsl-1",
        token: "tok",
      }),
    ).toBeNull();
    expect(
      await provisionDesktopSshNode({
        sshTarget: "user@host",
        hubUrl: "http://192.168.1.10:4318",
        nodeId: "ssh-1",
        token: "tok",
      }),
    ).toBeNull();
    const unsubLog = subscribeDesktopProvisionLogs(() => {});
    expect(() => unsubLog()).not.toThrow();
  });

  test("invokes Tauri IPC commands and event subscriptions when __TAURI__ is present", async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const windowActions: string[] = [];
    type NavHandler = (ev: { payload: { project?: string; task?: string } }) => void;
    const listeners: { navigate: NavHandler | null } = { navigate: null };
    let unlistenCalled = false;

    setMockWindow({
      __TAURI__: {
        core: {
          async invoke(cmd: string, args?: Record<string, unknown>) {
            calls.push({ cmd, args });
            if (cmd === "desktop_get_info") {
              return {
                version: "0.1.0",
                platform: "windows",
                arch: "x86_64",
                bridgeUrl: "http://127.0.0.1:43180",
                activeProfileId: "hub-1",
                activeProfileName: "Workstation",
                activeHubUrl: "http://192.168.1.10:4318",
                closeToTray: true,
              };
            }
            if (cmd === "desktop_list_profiles") return [];
            return null;
          },
        },
        event: {
          async listen(event: string, handler: NavHandler) {
            expect(event).toBe("desktop:navigate");
            listeners.navigate = handler;
            return () => {
              unlistenCalled = true;
            };
          },
        },
        window: {
          getCurrentWindow() {
            return {
              async minimize() {
                windowActions.push("minimize");
              },
              async toggleMaximize() {
                windowActions.push("toggleMaximize");
              },
              async close() {
                windowActions.push("close");
              },
              async isMaximized() {
                return true;
              },
              async startDragging() {
                windowActions.push("startDragging");
              },
            };
          },
        },
      },
    });

    expect(isDesktopApp()).toBe(true);
    const info = await getDesktopInfo();
    expect(info?.platform).toBe("windows");

    await setDesktopBadgeCount(-4);
    await setDesktopBadgeCount(5.8);
    await switchDesktopProfile("hub-2");
    await desktopWindowControl("toggleMaximize");

    const received: Array<{ project?: string | null; task?: string | null }> = [];
    const unsub = subscribeDesktopNavigate((payload) => {
      received.push(payload);
    });
    await Promise.resolve();
    listeners.navigate?.({ payload: { project: "proj-1", task: "task-9" } });
    unsub();

    expect(received).toEqual([{ project: "proj-1", task: "task-9" }]);
    expect(unlistenCalled).toBe(true);
    expect(windowActions).toEqual(["toggleMaximize"]);
    expect(calls).toEqual([
      { cmd: "desktop_get_info", args: undefined },
      { cmd: "desktop_set_badge_count", args: { count: 0 } },
      { cmd: "desktop_set_badge_count", args: { count: 5 } },
      { cmd: "desktop_switch_profile", args: { id: "hub-2", navigate: true } },
    ]);
  });

  test("handles M2 desktop path joins and editor/dialog IPCs", async () => {
    expect(joinDesktopPath("/home/tsien/code/app/", "src/main.ts")).toBe("/home/tsien/code/app/src/main.ts");
    expect(joinDesktopPath("C:\\work\\app\\", "src/ui/App.tsx")).toBe("C:\\work\\app\\src\\ui\\App.tsx");

    const invoked: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    setMockWindow({
      __TAURI__: {
        core: {
          async invoke(cmd: string, args?: Record<string, unknown>) {
            invoked.push({ cmd, args });
            if (cmd === "desktop_pick_directory") return "/tmp/demo";
            if (cmd === "desktop_open_in_editor") return "Cursor";
            if (cmd === "desktop_list_editors") {
              return { editors: [], preferredEditor: null, wslDistros: ["Ubuntu"], nodeWslMap: {} };
            }
            return null;
          },
        },
      },
    });

    expect(await pickDesktopDirectory("/tmp")).toBe("/tmp/demo");
    expect(await openInDesktopEditor({ path: "/home/dev/a.ts", line: 10 })).toBe("Cursor");
    expect((await listDesktopEditors())?.wslDistros).toEqual(["Ubuntu"]);
    expect(invoked.map((i) => i.cmd)).toEqual([
      "desktop_pick_directory",
      "desktop_open_in_editor",
      "desktop_list_editors",
    ]);
  });

  test("gates local path opening strictly to loopback local nodes or explicitly mapped Windows WSL nodes", () => {
    expect(isLoopbackHubUrl("http://127.0.0.1:4318")).toBe(true);
    expect(isLoopbackHubUrl("http://localhost:4318")).toBe(true);
    expect(isLoopbackHubUrl("http://192.168.1.116:4318")).toBe(false);

    // Loopback Hub + local node => local path
    expect(
      canOpenPathLocally({
        hubUrl: "http://127.0.0.1:4318",
        platform: "macos",
        nodeId: "local",
        path: "/Users/dev/project",
      }),
    ).toBe(true);

    // Remote Hub + Hub's local node => NOT local to desktop!
    expect(
      canOpenPathLocally({
        hubUrl: "http://192.168.1.116:4318",
        platform: "macos",
        nodeId: "local",
        path: "/home/tsien/code/workbench",
      }),
    ).toBe(false);

    // Windows + unmapped remote Linux node => NOT openable until explicitly mapped
    expect(
      canOpenPathLocally({
        hubUrl: "http://192.168.1.116:4318",
        platform: "windows",
        nodeId: "wsl-1",
        path: "/home/tsien/code/workbench",
        nodeWslMap: {},
      }),
    ).toBe(false);

    // Windows + explicitly mapped WSL node => openable via --remote wsl+<distro>
    expect(
      canOpenPathLocally({
        hubUrl: "http://192.168.1.116:4318",
        platform: "windows",
        nodeId: "wsl-1",
        path: "/home/tsien/code/workbench",
        nodeWslMap: { "wsl-1": "Ubuntu-22.04" },
      }),
    ).toBe(true);

    // Remote SSH tunneled Hub bound to 127.0.0.1 locally => NEVER treated as local Hub!
    expect(
      canOpenPathLocally({
        hubUrl: "http://127.0.0.1:4318",
        platform: "macos",
        nodeId: "local",
        path: "/home/ubuntu/repo",
        profileKind: "remote_ssh",
        usesSshTunnel: true,
        isLocalHub: false,
      }),
    ).toBe(false);

    expect(
      isDesktopLocalHub({
        version: "0.2.0",
        platform: "macos",
        arch: "aarch64",
        bridgeUrl: "http://127.0.0.1:50000",
        activeProfileId: "ssh-1",
        activeProfileName: "Ubuntu SSH",
        activeHubUrl: "http://127.0.0.1:4318",
        activeProfileKind: "remote_ssh",
        activeProfileUsesSshTunnel: true,
        activeProfileIsLocal: false,
        closeToTray: true,
      }),
    ).toBe(false);

    expect(
      isDesktopLocalHub({
        version: "0.2.0",
        platform: "macos",
        arch: "aarch64",
        bridgeUrl: "http://127.0.0.1:50000",
        activeProfileId: "local-default",
        activeProfileName: "本机 Hub",
        activeHubUrl: "http://127.0.0.1:4318",
        activeProfileKind: "local_mac",
        activeProfileUsesSshTunnel: false,
        activeProfileIsLocal: true,
        closeToTray: true,
      }),
    ).toBe(true);
  });

  test("formats macOS shortcuts natively and subscribes to fullscreen & menu actions", async () => {
    expect(formatDesktopShortcut("CommandOrControl+Shift+M", true)).toBe("⌘⇧M");
    expect(formatDesktopShortcut("Alt+Shift+Space", true)).toBe("⌥⇧Space");
    expect(formatDesktopShortcut("CommandOrControl+Shift+M", false)).toBe("CommandOrControl+Shift+M");

    const handlers = new Map<string, (ev: { payload: unknown }) => void>();
    setMockWindow({
      __TAURI__: {
        core: {
          async invoke() {
            return null;
          },
        },
        event: {
          async listen(event: string, handler: (ev: { payload: unknown }) => void) {
            handlers.set(event, handler);
            return () => {
              handlers.delete(event);
            };
          },
        },
        window: {
          getCurrentWindow() {
            return {
              async minimize() {},
              async toggleMaximize() {},
              async close() {},
              async isMaximized() {
                return false;
              },
              async isFullscreen() {
                return true;
              },
              async startDragging() {},
            };
          },
        },
      },
    });

    expect(await isDesktopWindowFullscreen()).toBe(true);
    const fsEvents: boolean[] = [];
    const menuEvents: string[] = [];
    const unsubFs = subscribeDesktopFullscreen((v) => fsEvents.push(v));
    const unsubMenu = subscribeDesktopMenuAction((a) => menuEvents.push(a));
    await Promise.resolve();

    handlers.get("desktop:fullscreen-changed")?.({ payload: { fullscreen: true } });
    handlers.get("desktop:fullscreen-changed")?.({ payload: { fullscreen: false } });
    handlers.get("desktop:menu-action")?.({ payload: { action: "open-settings" } });
    handlers.get("desktop:menu-action")?.({ payload: { action: "close-or-hide" } });

    unsubFs();
    unsubMenu();

    expect(fsEvents).toEqual([true, false]);
    expect(menuEvents).toEqual(["open-settings", "close-or-hide"]);
  });

  test("M4 desktop overview command, subdomain loopback checks, and aggregated badge/notification guards", async () => {
    expect(isLoopbackHubUrl("http://p-abc12345.localhost:43180")).toBe(true);
    expect(isLoopbackHubUrl("http://agg-abc12345.localhost:43180")).toBe(true);
    expect(isLoopbackHubUrl("http://127.0.0.2:4318")).toBe(true);
    expect(isLoopbackHubUrl("http://127.255.255.254:4318")).toBe(true);
    expect(isLoopbackHubUrl("http://[::1]:4318")).toBe(true);
    expect(isLoopbackHubUrl("http://127.evil.com:4318")).toBe(false);
    expect(isLoopbackHubUrl("http://127.0.0.1.evil.com:4318")).toBe(false);
    expect(isLoopbackHubUrl("http://localhost.evil.com:4318")).toBe(false);
    expect(isLoopbackHubUrl("https://mgs.example.com")).toBe(false);
    expect(
      canOpenPathLocally({
        hubUrl: "http://127.evil.com:4318",
        platform: "macos",
        nodeId: "local",
        path: "/Users/dev/project",
      }),
    ).toBe(false);

    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    setMockWindow({
      __TAURI__: {
        core: {
          async invoke(cmd: string, args?: Record<string, unknown>) {
            calls.push({ cmd, args });
            if (cmd === "desktop_get_info") {
              return {
                version: "0.3.0",
                platform: "windows",
                arch: "x86_64",
                bridgeUrl: "http://p-11223344.localhost:43180",
                bridgePort: 43180,
                activeProfileId: "wsl-1",
                activeProfileName: "WSL",
                activeHubUrl: "http://127.0.0.1:4318",
                windowProfileId: "wsl-1",
                windowRuntimeId: "rt-wsl-1",
                windowMode: "local",
                workspaceMode: true,
                badgeManagedByDesktop: true,
                nativeWatcherNotifications: true,
                closeToTray: true,
              };
            }
            return null;
          },
        },
      },
    });

    await openDesktopOverview();
    await openDesktopLauncher();
    await focusDesktopTask("demo", "task-abc123");
    await focusDesktopTask("demo", "task-abc123", { profileId: "wsl-1", runtimeId: "rt-wsl-1" });

    // Aggregated desktop workspace mode: web detail page MUST NOT call desktop_set_badge_count.
    const syncedAggregated = await syncDesktopBadgeCount(7);
    expect(syncedAggregated).toBe(false);
    expect(getCachedDesktopInfo()?.workspaceMode).toBe(true);
    expect(shouldSyncDesktopBadgeFromWeb(getCachedDesktopInfo())).toBe(false);
    expect(shouldSuppressWebDesktopNotifications(getCachedDesktopInfo())).toBe(true);

    expect(calls).toEqual([
      { cmd: "desktop_open_overview", args: undefined },
      { cmd: "desktop_open_launcher", args: undefined },
      { cmd: "desktop_focus_task", args: { projectId: "demo", taskId: "task-abc123" } },
      {
        cmd: "desktop_focus_task",
        args: { projectId: "demo", taskId: "task-abc123", profileId: "wsl-1", runtimeId: "rt-wsl-1" },
      },
      { cmd: "desktop_get_info", args: undefined },
    ]);

    // Legacy single-hub desktop (no workspaceMode/badgeManagedByDesktop) still syncs badge count.
    const legacyCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    setMockWindow({
      __TAURI__: {
        core: {
          async invoke(cmd: string, args?: Record<string, unknown>) {
            legacyCalls.push({ cmd, args });
            if (cmd === "desktop_get_info") {
              return {
                version: "0.2.0",
                platform: "macos",
                arch: "aarch64",
                bridgeUrl: "http://127.0.0.1:43180",
                activeProfileId: "hub-1",
                activeProfileName: "Legacy Hub",
                activeHubUrl: "http://127.0.0.1:4318",
                closeToTray: true,
              };
            }
            return null;
          },
        },
      },
    });
    expect(await syncDesktopBadgeCount(4)).toBe(true);
    expect(shouldSuppressWebDesktopNotifications(getCachedDesktopInfo())).toBe(false);
    expect(legacyCalls).toEqual([
      { cmd: "desktop_get_info", args: undefined },
      { cmd: "desktop_set_badge_count", args: { count: 4 } },
    ]);
  });
});
