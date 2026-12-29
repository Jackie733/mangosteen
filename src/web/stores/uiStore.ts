import { create } from "zustand";
import { toastManager } from "../components/ui/toast.tsx";
import {
  readCurrentTaskRoute,
  syncTaskRouteToHistory,
  type TaskRouteHistoryMode,
} from "../lib/taskRoute.ts";

import {
  applyResolvedThemeToDom,
  getNextThemeMode,
  persistTheme,
  readStoredTheme,
  resolveTheme,
  resolveThemeFromStorageEvent,
  subscribeSystemTheme,
  type ResolvedTheme,
  type ThemeMode,
} from "../lib/theme.ts";

import {
  applyTaskRead,
  applyTaskUnread,
  makeTaskUnreadKey,
  persistTaskUnreadSnapshot,
  readTaskUnreadSnapshot,
  reconcileTaskListUnread,
  type TaskUnreadSnapshot,
} from "../lib/taskStatusIndicator.ts";
import type { TaskSummary } from "../../core/types.ts";
import {
  browserStorage,
  normalizeRuntimeStorageId,
  readRuntimeScopedItem,
  writeRuntimeScopedItem,
} from "./storageHelpers.ts";

export type { ResolvedTheme, ThemeMode };

export type RightPanelTab = "diff" | "file" | "checks" | "plan" | "files" | "context" | "terminal" | "runs";
export type GlobalSettingsSection = "general" | "nodes" | "channels" | "cli" | "mcp" | "workspace";
export type ProjectSettingsSection = "checks" | "worktree" | "mcp" | "general";
export type TaskListFilter = "open" | "closed";
export type ShellPreference = "auto" | "mobile" | "desktop";

export type ToastTone = "info" | "success" | "error" | "warning";

export interface ToastOptions {
  description?: string;
  timeout?: number;
  action?: {
    label: string;
    onClick: () => void;
  };
}

export const RIGHT_PANEL_MIN_WIDTH = 360;
export const SIDEBAR_DEFAULT_WIDTH = 268;
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 420;

interface UiState {
  runtimeId: string | null;
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  shellPreference: ShellPreference;
  desktopNotifications: boolean;
  hasUnsavedPlanEdit: boolean;
  sidebarOpen: boolean;
  sidebarWidth: number;
  desktopInboxOpen: boolean;
  /** Sidebar toggle button that should receive focus after the current open/close transition. */
  sidebarToggleFocus: "collapse" | "expand" | null;
  /** Right engineering/delivery drawer is CLOSED by default for immersive centered chat. */
  rightPanelOpen: boolean;
  rightPanelWidth: number | null;
  rightTab: RightPanelTab;
  activeProjectId: string | null;
  /** null means composing a brand new task on the blank canvas. */
  selectedTaskId: string | null;
  /** Changes when navigation changes the selected task or its project. */
  taskSelectionVersion: number;
  taskFilter: TaskListFilter;
  searchDialogOpen: boolean;
  globalSettingsOpen: boolean;
  globalSettingsSection: GlobalSettingsSection;
  settingsOpen: boolean;
  settingsProjectId: string | null;
  settingsSection: ProjectSettingsSection;
  addProjectOpen: boolean;
  addProjectNodeId: string | null;
  sidebarCollapsed: Record<string, boolean>;
  taskUnread: TaskUnreadSnapshot;
  activeRewindToast: { id: string; taskId: string } | null;

  setRuntimeId: (runtimeId: string | null) => void;
  setHasUnsavedPlanEdit: (dirty: boolean) => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setShellPreference: (pref: ShellPreference) => void;
  setDesktopNotifications: (enabled: boolean) => void;
  setSidebarOpen: (open: boolean, options?: { restoreFocus?: boolean }) => void;
  setDesktopInboxOpen: (open: boolean) => void;
  consumeSidebarToggleFocus: () => void;
  setSidebarWidth: (width: number) => void;
  resetSidebarWidth: () => void;
  setRightPanelOpen: (open: boolean) => void;
  setRightPanelWidth: (width: number | null) => void;
  openRightPanelTab: (tab: RightPanelTab) => void;
  /** Open links without closing a tab that is already visible. */
  showRightPanelTab: (tab: RightPanelTab) => void;
  setRightTab: (tab: RightPanelTab) => void;
  setActiveProjectId: (projectId: string | null, options?: { history?: TaskRouteHistoryMode }) => void;
  selectTask: (
    taskId: string | null,
    projectId?: string | null,
    options?: { history?: TaskRouteHistoryMode },
  ) => void;
  setTaskFilter: (filter: TaskListFilter) => void;
  setSearchDialogOpen: (open: boolean) => void;
  setGlobalSettingsOpen: (open: boolean, section?: GlobalSettingsSection) => void;
  setGlobalSettingsSection: (section: GlobalSettingsSection) => void;
  setSettingsOpen: (open: boolean, projectId?: string | null, section?: ProjectSettingsSection) => void;
  setSettingsSection: (section: ProjectSettingsSection) => void;
  setAddProjectOpen: (open: boolean, nodeId?: string | null) => void;
  setSidebarSectionCollapsed: (key: string, collapsed: boolean) => void;
  expandSidebarSections: (keys: string[]) => void;
  markTaskUnread: (projectId: string | null, taskId: string) => void;
  markTaskRead: (projectId: string | null, taskId: string, seenMessageCount?: number, seenUpdatedAt?: number) => void;
  syncTaskListUnread: (
    projectId: string | null,
    tasks: Array<Pick<TaskSummary, "id" | "status" | "messageCount" | "updatedAt">>,
  ) => void;
  showToast: (text: string, tone?: ToastTone, opts?: ToastOptions) => string;
  dismissToast: (id: string) => void;
  setActiveRewindToast: (taskId: string, toastId: string) => void;
  dismissRewindToast: (taskId?: string) => void;
}

export const SIDEBAR_COLLAPSED_STORAGE_KEY = "mgs.sidebarCollapsed.v1";
const SIDEBAR_WIDTH_STORAGE_KEY = "mgs.sidebarWidth.v1";
const SHELL_PREFERENCE_STORAGE_KEY = "mgs.shellPreference.v1";

function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));
}

function readStoredSidebarWidth(): number {
  if (typeof window === "undefined") return SIDEBAR_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return SIDEBAR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return SIDEBAR_DEFAULT_WIDTH;
    return clampSidebarWidth(parsed);
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

function persistSidebarWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function readStoredShellPreference(): ShellPreference {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = window.localStorage.getItem(SHELL_PREFERENCE_STORAGE_KEY);
    if (raw === "mobile" || raw === "desktop" || raw === "auto") return raw;
  } catch {
    // Ignore private-mode storage errors.
  }
  return "auto";
}

function persistShellPreference(pref: ShellPreference): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SHELL_PREFERENCE_STORAGE_KEY, pref);
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function readStoredSidebarCollapsed(
  runtimeId: string | null = null,
  storage: Pick<Storage, "getItem"> | null = browserStorage(),
): Record<string, boolean> {
  if (!storage) return {};
  try {
    const raw = readRuntimeScopedItem(storage, SIDEBAR_COLLAPSED_STORAGE_KEY, runtimeId);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof val === "boolean") result[key] = val;
    }
    return result;
  } catch {
    return {};
  }
}

export function persistSidebarCollapsed(
  state: Record<string, boolean>,
  runtimeId: string | null = null,
  storage: Pick<Storage, "setItem"> | null = browserStorage(),
): void {
  writeRuntimeScopedItem(storage, SIDEBAR_COLLAPSED_STORAGE_KEY, JSON.stringify(state), runtimeId);
}

function readStoredDesktopNotifications(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem("mgs.desktopNotifications") === "1";
}

const initialTheme = readStoredTheme();
const initialResolvedTheme = resolveTheme(initialTheme);
applyResolvedThemeToDom(initialResolvedTheme, initialTheme);
const initialRoute = readCurrentTaskRoute();
const initialSidebarOpen = typeof window !== "undefined" ? window.innerWidth >= 640 : true;

export const useUiStore = create<UiState>((set, get) => ({
  runtimeId: null,
  theme: initialTheme,
  resolvedTheme: initialResolvedTheme,
  shellPreference: readStoredShellPreference(),
  desktopNotifications: readStoredDesktopNotifications(),
  hasUnsavedPlanEdit: false,
  sidebarOpen: initialSidebarOpen,
  sidebarWidth: readStoredSidebarWidth(),
  desktopInboxOpen: false,
  sidebarToggleFocus: null,
  rightPanelOpen: false,
  rightPanelWidth: null,
  rightTab: "diff",
  activeProjectId: initialRoute.projectId,
  selectedTaskId: initialRoute.taskId,
  taskSelectionVersion: 0,
  taskFilter: "open",
  searchDialogOpen: false,
  globalSettingsOpen: false,
  globalSettingsSection: "general",
  settingsOpen: false,
  settingsProjectId: null,
  settingsSection: "checks",
  addProjectOpen: false,
  addProjectNodeId: null,
  sidebarCollapsed: readStoredSidebarCollapsed(),
  taskUnread: readTaskUnreadSnapshot(),
  activeRewindToast: null,

  setRuntimeId: (nextRuntimeId) => {
    const normalized = normalizeRuntimeStorageId(nextRuntimeId);
    if (normalized === get().runtimeId) return;
    const storage = browserStorage();
    set({
      runtimeId: normalized,
      sidebarCollapsed: readStoredSidebarCollapsed(normalized, storage),
      taskUnread: readTaskUnreadSnapshot(storage, normalized),
    });
  },
  setHasUnsavedPlanEdit: (hasUnsavedPlanEdit) => {
    if (hasUnsavedPlanEdit !== get().hasUnsavedPlanEdit) {
      set({ hasUnsavedPlanEdit });
    }
  },
  setTheme: (theme) => {
    const resolvedTheme = resolveTheme(theme);
    persistTheme(theme);
    applyResolvedThemeToDom(resolvedTheme, theme);
    set({ theme, resolvedTheme });
  },
  toggleTheme: () => {
    const next = getNextThemeMode(get().theme);
    const resolvedTheme = resolveTheme(next);
    persistTheme(next);
    applyResolvedThemeToDom(resolvedTheme, next);
    set({ theme: next, resolvedTheme });
  },
  setShellPreference: (shellPreference) => {
    persistShellPreference(shellPreference);
    set({ shellPreference });
  },
  setDesktopNotifications: (desktopNotifications) => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem("mgs.desktopNotifications", desktopNotifications ? "1" : "0");
    }
    set({ desktopNotifications });
  },
  setSidebarOpen: (sidebarOpen, options) =>
    set({
      sidebarOpen,
      sidebarToggleFocus: options?.restoreFocus === false ? null : sidebarOpen ? "collapse" : "expand",
    }),
  setDesktopInboxOpen: (desktopInboxOpen) => set({ desktopInboxOpen }),
  consumeSidebarToggleFocus: () => set({ sidebarToggleFocus: null }),
  setSidebarWidth: (width) => {
    const sidebarWidth = clampSidebarWidth(width);
    persistSidebarWidth(sidebarWidth);
    if (sidebarWidth !== get().sidebarWidth) {
      set({ sidebarWidth });
    }
  },
  resetSidebarWidth: () => {
    persistSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    if (get().sidebarWidth !== SIDEBAR_DEFAULT_WIDTH) {
      set({ sidebarWidth: SIDEBAR_DEFAULT_WIDTH });
    }
  },
  setRightPanelOpen: (rightPanelOpen) => set({ rightPanelOpen }),
  setRightPanelWidth: (width) => {
    const rightPanelWidth = width === null ? null : Math.max(RIGHT_PANEL_MIN_WIDTH, width);
    if (rightPanelWidth !== get().rightPanelWidth) set({ rightPanelWidth });
  },
  openRightPanelTab: (tab) => {
    const state = get();
    if (state.rightPanelOpen && state.rightTab === tab) {
      set({ rightPanelOpen: false });
    } else {
      set({ rightPanelOpen: true, rightTab: tab });
    }
  },
  showRightPanelTab: (tab) => set({ rightPanelOpen: true, rightTab: tab }),
  setRightTab: (rightTab) => set({ rightTab }),
  setActiveProjectId: (activeProjectId, options) => {
    const prev = get();
    const changed = activeProjectId !== prev.activeProjectId;
    if (changed) {
      set({
        activeProjectId,
        taskSelectionVersion: prev.taskSelectionVersion + 1,
        ...(prev.rightTab === "plan" ? { rightTab: "diff" as const } : {}),
      });
    }
    const historyMode = options?.history ?? "replace";
    if (historyMode !== "none") {
      syncTaskRouteToHistory({ projectId: activeProjectId, taskId: prev.selectedTaskId }, historyMode);
    }
  },
  selectTask: (selectedTaskId, projectId, options) => {
    const prev = get();
    const activeProjectId = projectId === undefined ? prev.activeProjectId : projectId;
    const selectionChanged = selectedTaskId !== prev.selectedTaskId || activeProjectId !== prev.activeProjectId;
    const isVisible = typeof document === "undefined" || document.visibilityState === "visible";
    const nextUnread =
      selectedTaskId && isVisible
        ? applyTaskRead(prev.taskUnread, makeTaskUnreadKey(activeProjectId, selectedTaskId))
        : prev.taskUnread;
    if (nextUnread !== prev.taskUnread) {
      persistTaskUnreadSnapshot(nextUnread, browserStorage(), prev.runtimeId);
    }
    set({
      selectedTaskId,
      activeProjectId,
      desktopInboxOpen: false,
      taskSelectionVersion: prev.taskSelectionVersion + (selectionChanged ? 1 : 0),
      ...(nextUnread !== prev.taskUnread ? { taskUnread: nextUnread } : {}),
      // A manual document selection belongs to its task, not the next task's future plan.
      ...(selectionChanged && prev.rightTab === "plan" ? { rightTab: "diff" as const } : {}),
      // Keep right panel closed on brand-new task canvas.
      ...(selectedTaskId === null ? { rightPanelOpen: false } : {}),
    });
    const historyMode = options?.history ?? "push";
    if (historyMode !== "none") {
      syncTaskRouteToHistory({ projectId: activeProjectId, taskId: selectedTaskId }, historyMode);
    }
  },
  setTaskFilter: (taskFilter) => set({ taskFilter }),
  setSearchDialogOpen: (searchDialogOpen) => set({ searchDialogOpen }),
  setGlobalSettingsOpen: (globalSettingsOpen, section) =>
    set({
      globalSettingsOpen,
      ...(globalSettingsOpen ? { globalSettingsSection: section ?? "general" } : {}),
    }),
  setGlobalSettingsSection: (globalSettingsSection) => set({ globalSettingsSection }),
  setSettingsOpen: (settingsOpen, projectId, section) =>
    set((prev) => ({
      settingsOpen,
      settingsProjectId: settingsOpen
        ? projectId !== undefined
          ? projectId
          : prev.activeProjectId
        : prev.settingsProjectId,
      ...(settingsOpen ? { settingsSection: section ?? "checks" } : {}),
    })),
  setSettingsSection: (settingsSection) => set({ settingsSection }),
  setAddProjectOpen: (addProjectOpen, nodeId) =>
    set({
      addProjectOpen,
      addProjectNodeId: addProjectOpen ? (nodeId ?? null) : null,
    }),
  setSidebarSectionCollapsed: (key, collapsed) =>
    set((prev) => {
      if (prev.sidebarCollapsed[key] === collapsed) return prev;
      const next = { ...prev.sidebarCollapsed, [key]: collapsed };
      persistSidebarCollapsed(next, prev.runtimeId);
      return { sidebarCollapsed: next };
    }),
  expandSidebarSections: (keys) =>
    set((prev) => {
      let changed = false;
      const next = { ...prev.sidebarCollapsed };
      for (const key of keys) {
        if (next[key] === true) {
          next[key] = false;
          changed = true;
        }
      }
      if (!changed) return prev;
      persistSidebarCollapsed(next, prev.runtimeId);
      return { sidebarCollapsed: next };
    }),
  markTaskUnread: (projectId, taskId) =>
    set((prev) => {
      const key = makeTaskUnreadKey(projectId, taskId);
      const next = applyTaskUnread(prev.taskUnread, key);
      if (next === prev.taskUnread) return prev;
      persistTaskUnreadSnapshot(next, browserStorage(), prev.runtimeId);
      return { taskUnread: next };
    }),
  markTaskRead: (projectId, taskId, seenMessageCount, seenUpdatedAt) =>
    set((prev) => {
      const key = makeTaskUnreadKey(projectId, taskId);
      const next = applyTaskRead(prev.taskUnread, key, seenMessageCount, seenUpdatedAt);
      if (next === prev.taskUnread) return prev;
      persistTaskUnreadSnapshot(next, browserStorage(), prev.runtimeId);
      return { taskUnread: next };
    }),
  syncTaskListUnread: (projectId, tasks) =>
    set((prev) => {
      const activeTaskKey = prev.selectedTaskId ? makeTaskUnreadKey(prev.activeProjectId, prev.selectedTaskId) : null;
      const isDocumentVisible = typeof document === "undefined" || document.visibilityState === "visible";
      const next = reconcileTaskListUnread(prev.taskUnread, {
        projectId,
        tasks,
        activeTaskKey,
        isDocumentVisible,
      });
      if (next === prev.taskUnread) return prev;
      persistTaskUnreadSnapshot(next, browserStorage(), prev.runtimeId);
      return { taskUnread: next };
    }),
  showToast: (text, tone = "info", opts) =>
    toastManager.add({
      title: text,
      ...(opts?.description ? { description: opts.description } : {}),
      type: tone,
      timeout: opts?.timeout ?? (tone === "error" ? 5000 : 3400),
      ...(opts?.action
        ? {
            actionProps: {
              children: opts.action.label,
              onClick: opts.action.onClick,
            },
          }
        : {}),
    }),
  dismissToast: (id) => {
    toastManager.close(id);
  },
  setActiveRewindToast: (taskId, toastId) => {
    const prev = get().activeRewindToast;
    if (prev && prev.id !== toastId) {
      toastManager.close(prev.id);
    }
    set({ activeRewindToast: { id: toastId, taskId } });
  },
  dismissRewindToast: (taskId) => {
    const prev = get().activeRewindToast;
    if (!prev) return;
    if (taskId && prev.taskId !== taskId) return;
    toastManager.close(prev.id);
    set({ activeRewindToast: null });
  },
}));

subscribeSystemTheme((systemTheme) => {
  const { theme, resolvedTheme } = useUiStore.getState();
  if (theme !== "system") return;
  applyResolvedThemeToDom(systemTheme, "system");
  if (resolvedTheme !== systemTheme) {
    useUiStore.setState({ resolvedTheme: systemTheme });
  }
});

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    const nextTheme = resolveThemeFromStorageEvent(event);
    if (!nextTheme) return;
    const nextResolved = resolveTheme(nextTheme);
    applyResolvedThemeToDom(nextResolved, nextTheme);
    const current = useUiStore.getState();
    if (current.theme !== nextTheme || current.resolvedTheme !== nextResolved) {
      useUiStore.setState({ theme: nextTheme, resolvedTheme: nextResolved });
    }
  });
}
