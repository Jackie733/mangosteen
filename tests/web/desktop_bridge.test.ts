import { afterEach, describe, expect, test } from "bun:test";
import {
  desktopWindowControl,
  getDesktopInfo,
  isDesktopApp,
  isDesktopWindowMaximized,
  listDesktopProfiles,
  openDesktopLauncher,
  setDesktopBadgeCount,
  subscribeDesktopNavigate,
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
    await desktopWindowControl("minimize");
    await openDesktopLauncher();
    await setDesktopBadgeCount(3);
    const unsub = subscribeDesktopNavigate(() => {});
    expect(() => unsub()).not.toThrow();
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
});
