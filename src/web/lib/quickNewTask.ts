import type { HubProjectSummary } from "../api.ts";

export interface QuickNewTaskHubSnapshot {
  hubMode: boolean;
  activeProjectId: string | null;
  projects: Pick<HubProjectSummary, "id" | "name">[];
}

export interface QuickNewTaskTarget {
  projectId: string | null;
  projectName: string | null;
  disabled: boolean;
  isMultiProject: boolean;
}

export function resolveQuickNewTaskTarget(
  hub: QuickNewTaskHubSnapshot | undefined,
  activeProjectId: string | null,
): QuickNewTaskTarget {
  if (hub?.hubMode) {
    if (hub.projects.length === 0) {
      return {
        projectId: null,
        projectName: null,
        disabled: true,
        isMultiProject: false,
      };
    }
    const target =
      (activeProjectId ? hub.projects.find((p) => p.id === activeProjectId) : undefined) ??
      (hub.activeProjectId ? hub.projects.find((p) => p.id === hub.activeProjectId) : undefined) ??
      hub.projects[0]!;
    return {
      projectId: target.id,
      projectName: target.name,
      disabled: false,
      isMultiProject: hub.projects.length > 1,
    };
  }

  return {
    projectId: hub ? null : activeProjectId,
    projectName: null,
    disabled: false,
    isMultiProject: false,
  };
}

export function getQuickNewTaskShortcutHint(): string {
  if (typeof navigator !== "undefined") {
    const platform = navigator.platform || navigator.userAgent || "";
    if (/Mac|iPhone|iPad|iPod/i.test(platform)) {
      return "⌘⇧O";
    }
  }
  return "Ctrl+Shift+O";
}

export function formatQuickNewTaskTooltip(
  target: Pick<QuickNewTaskTarget, "projectName" | "disabled">,
  shortcutHint?: string,
): string {
  if (target.disabled) {
    return "请先添加本地项目";
  }
  const base = target.projectName ? `新建任务（${target.projectName}）` : "新建任务";
  return shortcutHint ? `${base} (${shortcutHint})` : base;
}

export function isQuickNewTaskShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
}): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat) return false;
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return false;
  return event.key.toLowerCase() === "o";
}

export function focusComposerInput(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  window.requestAnimationFrame(() => {
    const el = document.getElementById("mgs-composer-input");
    if (el instanceof HTMLElement) {
      el.focus();
    }
  });
}
