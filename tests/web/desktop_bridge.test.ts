import { afterEach, describe, expect, test } from "bun:test";
import {
  canOpenPathLocally,
  captureDesktopScreenshot,
  checkDesktopAppUpdate,
  desktopWindowControl,
  detectDesktopEnvironment,
  formatDesktopShortcut,
  getDesktopInfo,
  isDesktopApp,
  isDesktopLocalHub,
  isDesktopWindowFullscreen,
  isDesktopWindowMaximized,
  isLoopbackHubUrl,
  joinDesktopPath,
  listDesktopEditors,
  listDesktopProfiles,
  openDesktopLauncher,
  openInDesktopEditor,
  pickDesktopDirectory,
  provisionDesktopLocalNode,
  provisionDesktopSshNode,
  provisionDesktopWslNode,
  screenshotResultToFile,
  setDesktopBadgeCount,
  subscribeDesktopFullscreen,
  subscribeDesktopMenuAction,
  subscribeDesktopNavigate,
  subscribeDesktopProvisionLogs,
  switchDesktopProfile,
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
    expect(await isDesktopWindowMaximized()).toBe(false);
    expect(await isDesktopWindowFullscreen()).toBe(false);
    await desktopWindowControl("minimize");
    await openDesktopLauncher();
    await setDesktopBadgeCount(3);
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
    expect(await isDesktopWindowMaximized()).toBe(true);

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

  test("handles M2 desktop path joins, screenshot PNG conversion, and editor/dialog IPCs", async () => {
    expect(joinDesktopPath("/home/tsien/code/app/", "src/main.ts")).toBe("/home/tsien/code/app/src/main.ts");
    expect(joinDesktopPath("C:\\work\\app\\", "src/ui/App.tsx")).toBe("C:\\work\\app\\src\\ui\\App.tsx");

    expect(screenshotResultToFile(null)).toBeNull();
    expect(screenshotResultToFile({ cancelled: true })).toBeNull();
    const file = screenshotResultToFile({
      cancelled: false,
      fileName: "shot.png",
      mimeType: "image/png",
      base64: btoa("PNGDATA"),
      byteSize: 7,
    });
    expect(file).not.toBeNull();
    expect(file?.name).toBe("shot.png");
    expect(file?.type).toBe("image/png");
    expect(await file?.text()).toBe("PNGDATA");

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
            if (cmd === "desktop_capture_screenshot") return { cancelled: true };
            return null;
          },
        },
      },
    });

    expect(await pickDesktopDirectory("/tmp")).toBe("/tmp/demo");
    expect(await openInDesktopEditor({ path: "/home/dev/a.ts", line: 10 })).toBe("Cursor");
    expect((await listDesktopEditors())?.wslDistros).toEqual(["Ubuntu"]);
    expect((await captureDesktopScreenshot())?.cancelled).toBe(true);
    expect(invoked.map((i) => i.cmd)).toEqual([
      "desktop_pick_directory",
      "desktop_open_in_editor",
      "desktop_list_editors",
      "desktop_capture_screenshot",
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
});
