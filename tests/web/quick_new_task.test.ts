import { describe, expect, test } from "bun:test";
import {
  formatQuickNewTaskTooltip,
  isQuickNewTaskShortcut,
  resolveQuickNewTaskTarget,
} from "../../src/web/lib/quickNewTask.ts";

describe("quickNewTask helpers", () => {
  test("resolves the currently active project first in Hub mode", () => {
    const hub = {
      hubMode: true,
      activeProjectId: "proj-a",
      projects: [
        { id: "proj-a", name: "Alpha" },
        { id: "proj-b", name: "Beta" },
      ],
    };

    expect(resolveQuickNewTaskTarget(hub, "proj-b")).toEqual({
      projectId: "proj-b",
      projectName: "Beta",
      disabled: false,
      isMultiProject: true,
    });
  });

  test("falls back to hub activeProjectId and then first project when activeProjectId is stale", () => {
    const hub = {
      hubMode: true,
      activeProjectId: "proj-b",
      projects: [
        { id: "proj-a", name: "Alpha" },
        { id: "proj-b", name: "Beta" },
      ],
    };

    expect(resolveQuickNewTaskTarget(hub, "removed-project")).toEqual({
      projectId: "proj-b",
      projectName: "Beta",
      disabled: false,
      isMultiProject: true,
    });

    expect(resolveQuickNewTaskTarget({ ...hub, activeProjectId: null }, null)).toEqual({
      projectId: "proj-a",
      projectName: "Alpha",
      disabled: false,
      isMultiProject: true,
    });
  });

  test("disables quick new task in Hub mode when no projects are registered", () => {
    expect(
      resolveQuickNewTaskTarget(
        { hubMode: true, activeProjectId: null, projects: [] },
        null,
      ),
    ).toEqual({
      projectId: null,
      projectName: null,
      disabled: true,
      isMultiProject: false,
    });
  });

  test("targets built-in general workspace when 0 projects or when general workspace is active", () => {
    const generalWorkspace = { id: "__general__", name: "通用会话" };
    expect(
      resolveQuickNewTaskTarget(
        { hubMode: true, activeProjectId: "__general__", generalWorkspace, projects: [] },
        null,
      ),
    ).toEqual({
      projectId: "__general__",
      projectName: "通用会话",
      disabled: false,
      isMultiProject: false,
    });

    expect(
      resolveQuickNewTaskTarget(
        {
          hubMode: true,
          activeProjectId: "proj-a",
          generalWorkspace,
          projects: [{ id: "proj-a", name: "Alpha" }],
        },
        "__general__",
      ),
    ).toEqual({
      projectId: "__general__",
      projectName: "通用会话",
      disabled: false,
      isMultiProject: true,
    });

    expect(
      formatQuickNewTaskTooltip({ projectId: "__general__", projectName: "通用会话", disabled: false }, "⌘⇧O"),
    ).toBe("新建会话（通用会话） (⌘⇧O)");
  });

  test("handles single-project mode and pre-hub-load URL state", () => {
    expect(
      resolveQuickNewTaskTarget(
        { hubMode: false, activeProjectId: null, projects: [] },
        null,
      ),
    ).toEqual({
      projectId: null,
      projectName: null,
      disabled: false,
      isMultiProject: false,
    });

    expect(resolveQuickNewTaskTarget(undefined, "proj-from-url")).toEqual({
      projectId: "proj-from-url",
      projectName: null,
      disabled: false,
      isMultiProject: false,
    });
  });

  test("formats tooltips for disabled, named project, and single-project targets", () => {
    expect(formatQuickNewTaskTooltip({ projectName: null, disabled: true }, "⌘⇧O")).toBe(
      "请先添加本地项目",
    );
    expect(formatQuickNewTaskTooltip({ projectName: "Mangosteen", disabled: false }, "⌘⇧O")).toBe(
      "新建任务（Mangosteen） (⌘⇧O)",
    );
    expect(formatQuickNewTaskTooltip({ projectName: null, disabled: false }, "Ctrl+Shift+O")).toBe(
      "新建任务 (Ctrl+Shift+O)",
    );
  });

  test("matches Mod+Shift+O and ignores composing/alt/repeat/defaultPrevented events", () => {
    expect(
      isQuickNewTaskShortcut({
        key: "O",
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
      }),
    ).toBe(true);
    expect(
      isQuickNewTaskShortcut({
        key: "o",
        metaKey: false,
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
      }),
    ).toBe(true);
    expect(
      isQuickNewTaskShortcut({
        key: "O",
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(false);
    expect(
      isQuickNewTaskShortcut({
        key: "O",
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: true,
      }),
    ).toBe(false);
    expect(
      isQuickNewTaskShortcut({
        key: "O",
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        isComposing: true,
      }),
    ).toBe(false);
    expect(
      isQuickNewTaskShortcut({
        key: "O",
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        repeat: true,
      }),
    ).toBe(false);
    expect(
      isQuickNewTaskShortcut({
        key: "O",
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        defaultPrevented: true,
      }),
    ).toBe(false);
  });
});
