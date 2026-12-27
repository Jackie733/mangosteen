import { describe, expect, test } from "bun:test";
import { hasCoreSlashCommand, togglePlanCommandPrefix } from "../../src/web/lib/composerCommands.ts";
import { useUiStore } from "../../src/web/stores/uiStore.ts";

describe("Composer commands", () => {
  test("toggles /plan command prefix cleanly for Shift+Tab", () => {
    expect(togglePlanCommandPrefix("")).toBe("/plan ");
    expect(togglePlanCommandPrefix("/plan ")).toBe("");
    expect(togglePlanCommandPrefix("/plan")).toBe("");
    expect(togglePlanCommandPrefix("重构认证模块")).toBe("/plan 重构认证模块");
    expect(togglePlanCommandPrefix("/plan 重构认证模块")).toBe("重构认证模块");
    expect(togglePlanCommandPrefix("  /PLAN   重构认证模块")).toBe("重构认证模块");
    expect(togglePlanCommandPrefix("/plan\n补充细节")).toBe("补充细节");
  });

  test("detects built-in core slash commands", () => {
    expect(hasCoreSlashCommand("/plan 写方案")).toBe(true);
    expect(hasCoreSlashCommand("/review")).toBe(true);
    expect(hasCoreSlashCommand("/check")).toBe(true);
    expect(hasCoreSlashCommand("/compact")).toBe(true);
    expect(hasCoreSlashCommand("/planx 不是命令")).toBe(false);
    expect(hasCoreSlashCommand("普通消息")).toBe(false);
  });
});

describe("showRightPanelTab", () => {
  test("scopes a manual Plan selection to its task and preserves other tabs", () => {
    const initial = useUiStore.getState();
    try {
      initial.selectTask("task-aaa111", "project", { history: "none" });
      initial.showRightPanelTab("plan");
      initial.selectTask("task-aaa111", "project", { history: "none" });
      expect(useUiStore.getState().rightTab).toBe("plan");
      initial.selectTask("task-bbb222", "project", { history: "none" });
      expect(useUiStore.getState().rightTab).toBe("diff");
      expect(useUiStore.getState().rightPanelOpen).toBe(true);
      initial.setRightTab("checks");
      initial.selectTask("task-ccc333", "project", { history: "none" });
      expect(useUiStore.getState().rightTab).toBe("checks");
    } finally {
      useUiStore.setState(initial);
    }
  });

  test("always opens the requested tab instead of toggling it closed", () => {
    const store = useUiStore.getState();
    store.setRightPanelOpen(false);
    store.showRightPanelTab("plan");
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    expect(useUiStore.getState().rightTab).toBe("plan");

    // A second click on the message link keeps the document visible.
    store.showRightPanelTab("plan");
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    store.openRightPanelTab("plan");
    expect(useUiStore.getState().rightPanelOpen).toBe(false);

    // Switching tabs while open reveals the new tab.
    store.setRightPanelOpen(true);
    store.setRightTab("diff");
    store.showRightPanelTab("plan");
    expect(useUiStore.getState().rightTab).toBe("plan");
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
  });
});
