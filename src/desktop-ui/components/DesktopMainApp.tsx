import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { GENERAL_WORKSPACE_ID } from "../../core/types.ts";
import type { AutomationSeed } from "../../hub/automation_types.ts";
import { toastManager } from "../../web/components/ui/toast.tsx";
import { api } from "../../web/api.ts";
import {
  DesktopComposerContext,
  type DesktopComposerContextValue,
  type DesktopComposerProjectOption,
} from "../../web/components/mangosteen/DesktopComposerContext.tsx";
import { isGlobalSearchShortcut } from "../../web/components/mangosteen/GlobalSearchDialog.tsx";
import { MangosteenWorkspace } from "../../web/components/mangosteen/MangosteenWorkspace.tsx";
import { requestCloseSettingsBeforeAction } from "../../web/components/mangosteen/SettingsDialogLayout.tsx";
import { ShortcutCheatSheet } from "../../web/components/mangosteen/ShortcutCheatSheet.tsx";
import WorkspaceDialogsHost from "../../web/components/mangosteen/WorkspaceDialogsHost.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../web/components/ui/alert-dialog.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import { focusComposerInput } from "../../web/lib/quickNewTask.ts";
import {
  connectMangosteenWs,
  qk,
  queryClient,
  switchActiveRuntimeTransport,
  useHubStateQuery,
} from "../../web/queries.ts";
import { hasUnsentDraftContent, useDraftStore } from "../../web/stores/draftStore.ts";
import { useUiStore } from "../../web/stores/uiStore.ts";
import { useDesktopTheme } from "../hooks/useDesktopTheme.ts";
import { desktopIpc, hasTauriIpc, isWindowFullscreen, listenTauri, windowControl } from "../ipc.ts";
import {
  classifyMigrationError,
  formatAnswerOutcome,
  formatProvisionSummary,
  isInsecurePlaintextLanUrl,
  isMobileExportConfigured,
  makeElicitationKey,
  mergeOnlineWorkspaceInbox,
  normalizeRouteMode,
  parseHashRoute,
  pickDefaultDeviceProjectId,
  resolveNavigatePayload,
  type MainView,
  type SettingsSection,
} from "../logic.ts";
import type {
  ActiveDeviceSession,
  BridgeRouteMode,
  ConnectWslProfileInput,
  DeeplinkNotice,
  DesktopAppPreferencesView,
  DesktopEnvironmentInfo,
  DesktopInfo,
  DesktopUpdateCheckResult,
  HubProfileView,
  MigrateDeviceRuntimeInput,
  NavigatePayload,
  SetMobileExportInput,
  UpdateAppPreferencesInput,
  WorkspaceElicitationItem,
  WorkspaceProjectSummary,
  WorkspaceSnapshot,
  WorkspaceSourceSnapshot,
} from "../types.ts";
import { AddDeviceDialog, type AddDeviceTab } from "./AddDeviceDialog.tsx";
import { AppTopBar } from "./AppTopBar.tsx";
import { AutomationView } from "./AutomationView.tsx";
import { DesktopSidebar } from "./DesktopSidebar.tsx";
import { EditDeviceDialog } from "./EditDeviceDialog.tsx";
import { InboxView, type InboxFilterMode, type WorkspaceBannerState } from "./InboxView.tsx";
import { MobileExportDialog } from "./MobileExportDialog.tsx";
import {
  SettingsCanvas,
  type DeviceOpProgress,
  type ManageLogState,
  type SettingsFeedback,
} from "./SettingsCanvas.tsx";

type ActiveLogTarget =
  | { kind: "manage" }
  | { kind: "device"; profileId: string }
  | { kind: "modal"; profileId: string };

type PostOpenAction = "add-project" | "project-settings" | "focus-composer";

interface OpenDeviceWorkspaceRequest {
  profileId: string;
  mode?: BridgeRouteMode;
  projectId?: string | null;
  taskId?: string | null;
  resolvedBridge?: {
    runtimeId: string | null;
    generation: number;
    apiBaseUrl: string;
  };
  afterOpen?: PostOpenAction;
  bypassUnsavedGuard?: boolean;
  preserveDraftText?: string;
}

const OVERVIEW_STATE_KEY = "mgs.desktop.overview.state.v2";

interface PersistedOverviewState {
  sidebarOpen: boolean;
  inboxFilter: InboxFilterMode;
}

function readPersistedOverviewState(): PersistedOverviewState {
  try {
    const raw = window.sessionStorage.getItem(OVERVIEW_STATE_KEY);
    if (!raw) return { sidebarOpen: true, inboxFilter: "all" };
    const parsed = JSON.parse(raw) as Partial<PersistedOverviewState>;
    return {
      sidebarOpen: typeof parsed.sidebarOpen === "boolean" ? parsed.sidebarOpen : true,
      inboxFilter:
        parsed.inboxFilter === "attention" || parsed.inboxFilter === "running"
          ? parsed.inboxFilter
          : "all",
    };
  } catch {
    return { sidebarOpen: true, inboxFilter: "all" };
  }
}

export function DesktopMainApp() {
  const { mode: themeMode, setMode: setThemeMode } = useDesktopTheme();

  // Shell navigation state
  const initialOverview = useMemo(() => readPersistedOverviewState(), []);
  const [sidebarOpen, setSidebarOpen] = useState(initialOverview.sidebarOpen);
  const [activeView, setActiveView] = useState<MainView>("inbox");
  const [automationSeed, setAutomationSeed] = useState<AutomationSeed | null>(null);
  const [automationCounts, setAutomationCounts] = useState<Record<string, number>>({});
  const [inboxFilter, setInboxFilter] = useState<InboxFilterMode>(initialOverview.inboxFilter);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("connections");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [activeSession, setActiveSession] = useState<ActiveDeviceSession | null>(null);

  // Domain state from Tauri IPC
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [envInfo, setEnvInfo] = useState<DesktopEnvironmentInfo | null>(null);
  const [profiles, setProfiles] = useState<HubProfileView[]>([]);
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [deeplinkNotice, setDeeplinkNotice] = useState<DeeplinkNotice | null>(null);
  const [closeToTray, setCloseToTray] = useState(true);
  const [quickBarShortcut, setQuickBarShortcut] = useState("CommandOrControl+Shift+M");
  const [appPreferences, setAppPreferences] = useState<DesktopAppPreferencesView>({
    notificationsEnabled: true,
    outputLanguage: "auto",
    outputLanguageConfigured: false,
    webhookEnabled: false,
    webhookUrl: "",
    publicBaseUrl: "",
    webhookConfigured: false,
  });

  // Transient UI feedback & async locks
  const [refreshing, setRefreshing] = useState(false);
  const [workspaceBanner, setWorkspaceBanner] = useState<WorkspaceBannerState | null>(null);
  const [settingsFeedback, setSettingsFeedback] = useState<SettingsFeedback | null>(null);
  const [manageLog, setManageLog] = useState<ManageLogState | null>(null);
  const [deviceOps, setDeviceOps] = useState<Map<string, DeviceOpProgress>>(() => new Map());
  const [inFlightElicits, setInFlightElicits] = useState<Set<string>>(() => new Set());
  const [inFlightUpgrades, setInFlightUpgrades] = useState<Set<string>>(() => new Set());
  const [inFlightKeepalive, setInFlightKeepalive] = useState<Set<string>>(() => new Set());
  const [inFlightMobileExport, setInFlightMobileExport] = useState<Set<string>>(() => new Set());
  const [busyProfileId, setBusyProfileId] = useState<string | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);

  // Dialogs
  const [addDialogState, setAddDialogState] = useState<{
    open: boolean;
    tab: AddDeviceTab;
    distro?: string;
  }>({ open: false, tab: "wsl" });
  const [editProfile, setEditProfile] = useState<HubProfileView | null>(null);
  const [mobileExportModal, setMobileExportModal] = useState<{
    source: WorkspaceSourceSnapshot;
    notice?: string;
  } | null>(null);
  const [modalLogs, setModalLogs] = useState<string[]>([]);
  const [pendingSwitchConfirm, setPendingSwitchConfirm] = useState<{
    req: OpenDeviceWorkspaceRequest;
    hasPlanEdit: boolean;
    hasDraft: boolean;
    targetDeviceName: string;
  } | null>(null);

  // Update check state
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<DesktopUpdateCheckResult | null>(null);

  const activeLogTargetRef = useRef<ActiveLogTarget>({ kind: "manage" });
  const prevSettingsTriggerRef = useRef<HTMLElement | null>(null);
  const snapshotInFlightRef = useRef(false);
  const snapshotPendingRef = useRef(false);
  const openSeqRef = useRef(0);
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  const activeSessionRef = useRef(activeSession);
  activeSessionRef.current = activeSession;
  const sourcesRef = useRef<WorkspaceSourceSnapshot[]>([]);
  const profilesRef = useRef<HubProfileView[]>([]);

  // Establish expanded shell tier on root for embedded MangosteenWorkspace CSS rules.
  useLayoutEffect(() => {
    document.documentElement.dataset.shellTier = "expanded";
  }, []);

  // Keep embedded workspace uiStore sidebarOpen in sync with DesktopMainApp sidebarOpen.
  useEffect(() => {
    useUiStore.getState().setSidebarOpen(sidebarOpen, { restoreFocus: false });
  }, [sidebarOpen]);

  // App-level live WebSocket connection — waits until runtimeTransport.apiBaseUrl is set
  // (never connects to ws://tauri.localhost/ws when idle) and switches cleanly across devices.
  useEffect(() => connectMangosteenWs({ waitForBaseUrl: true }), []);

  // Hydrate default project for the active device once its /api/hub/state loads.
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const taskSelectionVersion = useUiStore((s) => s.taskSelectionVersion);
  const embeddedGlobalSettingsOpen = useUiStore((s) => s.globalSettingsOpen);
  const embeddedGlobalSettingsSection = useUiStore((s) => s.globalSettingsSection);
  const { data: activeHub } = useHubStateQuery(Boolean(activeSession));

  // If a task is selected via GlobalSearchDialog or AttentionQueueDialog while on another view,
  // jump cleanly in-place back to the embedded workspace.
  const prevTaskSelectionVersionRef = useRef(taskSelectionVersion);
  useEffect(() => {
    if (taskSelectionVersion === prevTaskSelectionVersionRef.current) return;
    prevTaskSelectionVersionRef.current = taskSelectionVersion;
    if (!activeSession) return;
    if (activeView !== "workspace" || settingsOpenRef.current) {
      setSettingsOpen(false);
      setActiveView("workspace");
    }
  }, [taskSelectionVersion, activeSession, activeView]);
  useEffect(() => {
    if (!activeSession || !activeHub) return;
    const ui = useUiStore.getState();
    if (!activeHub.hubMode) {
      if (activeProjectId !== null) {
        ui.selectTask(null, null, { history: "none" });
      }
      return;
    }
    const generalId = activeHub.generalWorkspace?.id ?? null;
    const isValidTarget = (id: string | null) =>
      Boolean(id && ((generalId && id === generalId) || activeHub.projects.some((p) => p.id === id)));
    if (isValidTarget(activeProjectId)) return;
    const fallbackProjectId =
      (isValidTarget(activeHub.activeProjectId) ? activeHub.activeProjectId : null) ??
      activeHub.projects[0]?.id ??
      generalId ??
      null;
    if (activeProjectId !== null) {
      ui.selectTask(null, fallbackProjectId, { history: "none" });
    } else if (fallbackProjectId) {
      ui.setActiveProjectId(fallbackProjectId, { history: "none" });
    } else if (selectedTaskId !== null) {
      ui.selectTask(null, null, { history: "none" });
    }
  }, [activeSession, activeHub, activeProjectId, selectedTaskId]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(
        OVERVIEW_STATE_KEY,
        JSON.stringify({ sidebarOpen, inboxFilter }),
      );
    } catch {
      // Ignore restricted sessionStorage
    }
  }, [sidebarOpen, inboxFilter]);

  const sources = snapshot?.sources ?? [];
  sourcesRef.current = sources;
  profilesRef.current = profiles;

  const unjoinedProfiles = useMemo(
    () => snapshot?.unjoinedProfiles ?? profiles.filter((p) => !p.includeInWorkspace),
    [snapshot, profiles],
  );
  const mergedInbox = useMemo(() => mergeOnlineWorkspaceInbox(snapshot), [snapshot]);

  // Keep activeSession.deviceName synced if user renames a profile.
  useEffect(() => {
    if (!activeSession) return;
    const matched =
      sources.find((s) => s.profileId === activeSession.profileId)?.name ??
      profiles.find((p) => p.id === activeSession.profileId)?.name;
    if (matched && matched !== activeSession.deviceName) {
      setActiveSession((prev) => (prev ? { ...prev, deviceName: matched } : prev));
    }
  }, [activeSession, profiles, sources]);

  const syncHash = useCallback((open: boolean, section: SettingsSection) => {
    const desired = !open
      ? ""
      : section === "connections"
        ? "#settings"
        : `#settings/${section}`;
    if (window.location.hash !== desired) {
      try {
        window.history.replaceState(
          null,
          "",
          desired || window.location.pathname + window.location.search,
        );
      } catch {
        window.location.hash = desired;
      }
    }
  }, []);

  const openSettings = useCallback(
    (section: SettingsSection = "connections") => {
      requestCloseSettingsBeforeAction(() => {
        if (!settingsOpenRef.current && document.activeElement instanceof HTMLElement) {
          prevSettingsTriggerRef.current = document.activeElement;
        }
        setSettingsSection(section);
        setSettingsOpen(true);
        syncHash(true, section);
      });
    },
    [syncHash],
  );

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    syncHash(false, settingsSection);
    const trigger = prevSettingsTriggerRef.current;
    prevSettingsTriggerRef.current = null;
    requestAnimationFrame(() => {
      if (trigger && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    });
  }, [settingsSection, syncHash]);

  const selectSettingsSection = useCallback(
    (next: SettingsSection) => {
      setSettingsSection(next);
      syncHash(true, next);
    },
    [syncHash],
  );

  const loadSnapshot = useCallback(async () => {
    if (!hasTauriIpc()) return;
    if (snapshotInFlightRef.current) {
      snapshotPendingRef.current = true;
      return;
    }
    snapshotInFlightRef.current = true;
    try {
      const next = await desktopIpc.workspaceSnapshot();
      setSnapshot(next);
    } catch (err) {
      setWorkspaceBanner({ text: `读取工作空间快照失败：${String(err)}`, tone: "err" });
    } finally {
      snapshotInFlightRef.current = false;
      if (snapshotPendingRef.current) {
        snapshotPendingRef.current = false;
        void loadSnapshot();
      }
    }
  }, []);

  const refreshProfiles = useCallback(async () => {
    if (!hasTauriIpc()) return;
    try {
      const next = await desktopIpc.listProfiles();
      setProfiles(Array.isArray(next) ? next : []);
    } catch {
      // Non-fatal
    }
  }, []);

  const refreshWorkspace = useCallback(
    async (profileId?: string | null) => {
      if (!hasTauriIpc()) return;
      setRefreshing(true);
      try {
        const next = await desktopIpc.refreshWorkspace(profileId ?? null);
        setSnapshot(next);
        await refreshProfiles();
        if (activeSessionRef.current) {
          void queryClient.invalidateQueries({ queryKey: qk.hub });
        }
      } catch (err) {
        setWorkspaceBanner({ text: `刷新设备状态失败：${String(err)}`, tone: "err" });
      } finally {
        setRefreshing(false);
      }
    },
    [refreshProfiles],
  );

  const handleCheckUpdate = useCallback(async () => {
    if (!hasTauriIpc() || checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const res = await desktopIpc.checkUpdate();
      setUpdateResult(res);
    } catch (err) {
      setUpdateResult({
        currentVersion: desktopInfo?.version || "1.2.0",
        updateAvailable: false,
        error: `检查桌面端更新失败：${String(err)}`,
      });
    } finally {
      setCheckingUpdate(false);
    }
  }, [checkingUpdate, desktopInfo?.version]);

  // ========================================================================
  // Zero-Jump In-Place Device Workspace Opening Flow
  // ========================================================================

  const reportOpenError = useCallback((message: string) => {
    const clean = message.replace(/^Error:\s*/i, "").trim() || "无法打开设备工作台";
    if (settingsOpenRef.current) {
      setSettingsFeedback({ text: clean, tone: "err" });
    } else {
      setWorkspaceBanner({ text: clean, tone: "err" });
    }
    useUiStore.getState().showToast(clean, "error");
  }, []);

  const executeOpenDeviceWorkspace = useCallback(
    async (req: OpenDeviceWorkspaceRequest) => {
      const mode: BridgeRouteMode = req.mode ?? "local";
      const prevSession = activeSessionRef.current;
      const isDifferentDevice =
        !prevSession || prevSession.profileId !== req.profileId || prevSession.mode !== mode;

      const source = sourcesRef.current.find((s) => s.profileId === req.profileId) ?? null;
      const profile = profilesRef.current.find((p) => p.id === req.profileId) ?? null;
      const deviceName = source?.name || profile?.name || req.profileId;

      if (isDifferentDevice && prevSession && !req.bypassUnsavedGuard) {
        const hasPlanEdit = useUiStore.getState().hasUnsavedPlanEdit;
        const hasDraft = Object.values(useDraftStore.getState().draftsByKey).some(
          hasUnsentDraftContent,
        );
        if (hasPlanEdit || hasDraft) {
          setPendingSwitchConfirm({
            req,
            hasPlanEdit,
            hasDraft,
            targetDeviceName: deviceName,
          });
          return;
        }
      }

      const seq = ++openSeqRef.current;

      let bridgeMeta: {
        profileId: string;
        runtimeId: string | null;
        generation: number;
        mode: BridgeRouteMode;
        apiBaseUrl: string;
      };

      if (req.resolvedBridge?.apiBaseUrl) {
        bridgeMeta = {
          profileId: req.profileId,
          runtimeId: req.resolvedBridge.runtimeId,
          generation: req.resolvedBridge.generation,
          mode,
          apiBaseUrl: req.resolvedBridge.apiBaseUrl,
        };
      } else {
        try {
          const ensured = await desktopIpc.ensureProfileBridge({
            profileId: req.profileId,
            mode,
          });
          if (seq !== openSeqRef.current) return;
          bridgeMeta = {
            profileId: ensured.profileId || req.profileId,
            runtimeId: ensured.runtimeId ?? source?.runtimeId ?? profile?.runtimeId ?? null,
            generation: ensured.generation ?? source?.generation ?? 1,
            mode: normalizeRouteMode(ensured.mode),
            apiBaseUrl: ensured.apiBaseUrl,
          };
        } catch (err) {
          if (seq !== openSeqRef.current) return;
          reportOpenError(String(err));
          return;
        }
      }

      if (seq !== openSeqRef.current) return;
      if (!bridgeMeta.apiBaseUrl) {
        reportOpenError("目标设备未返回有效的本地桥接地址。");
        return;
      }

      const ui = useUiStore.getState();
      const targetProjectId =
        req.projectId !== undefined && req.projectId !== null
          ? req.projectId
          : !isDifferentDevice && ui.activeProjectId
            ? ui.activeProjectId
            : pickDefaultDeviceProjectId(source);
      const targetTaskId =
        req.taskId !== undefined
          ? req.taskId
          : !isDifferentDevice
            ? ui.selectedTaskId
            : null;

      const prevProjectId = ui.activeProjectId;

      if (isDifferentDevice) {
        // Prevent any draft / unsaved-plan state from bleeding across devices.
        useDraftStore.setState({ draftsByKey: {} });
        ui.setHasUnsavedPlanEdit(false);
      }

      if (req.preserveDraftText !== undefined && targetTaskId === null) {
        const nextDraftKey = `__new__:${targetProjectId ?? "__local__"}`;
        if (!isDifferentDevice && prevProjectId !== targetProjectId) {
          const prevDraftKey = `__new__:${prevProjectId ?? "__local__"}`;
          const prevDraft = useDraftStore.getState().getDraft(prevDraftKey);
          if (prevDraft.text === req.preserveDraftText) {
            useDraftStore.getState().patchDraft(prevDraftKey, { text: "" });
          }
        }
        if (req.preserveDraftText) {
          useDraftStore.getState().patchDraft(nextDraftKey, { text: req.preserveDraftText });
        }
      }

      switchActiveRuntimeTransport(
        {
          apiBaseUrl: bridgeMeta.apiBaseUrl,
          profileId: bridgeMeta.profileId,
          runtimeId: bridgeMeta.runtimeId,
          generation: bridgeMeta.generation,
          scopeLocal: bridgeMeta.mode === "local",
        },
        { projectId: targetProjectId, taskId: targetTaskId },
      );

      // `switchActiveRuntimeTransport` returns early without calling `selectTask` when staying on
      // the same device/generation, so explicitly apply selection + clear single-device inbox here.
      const liveUi = useUiStore.getState();
      liveUi.setDesktopInboxOpen(false);
      liveUi.selectTask(targetTaskId, targetProjectId, { history: "none" });
      if (!isDifferentDevice && targetProjectId) {
        void api.activateHubProject(targetProjectId).catch(() => {});
      }

      setActiveSession({
        profileId: bridgeMeta.profileId,
        runtimeId: bridgeMeta.runtimeId,
        generation: bridgeMeta.generation,
        mode: bridgeMeta.mode,
        apiBaseUrl: bridgeMeta.apiBaseUrl,
        deviceName,
      });
      setActiveView("workspace");
      setSettingsOpen(false);
      syncHash(false, settingsSection);
      setWorkspaceBanner(null);

      if (req.afterOpen === "add-project") {
        useUiStore.getState().setAddProjectOpen(true);
      } else if (req.afterOpen === "project-settings" && targetProjectId) {
        useUiStore.getState().setSettingsOpen(true, targetProjectId, "checks");
      } else if (req.afterOpen === "focus-composer") {
        requestAnimationFrame(() => focusComposerInput());
      }
    },
    [reportOpenError, settingsSection, syncHash],
  );

  const openDeviceWorkspace = useCallback(
    (req: OpenDeviceWorkspaceRequest) => {
      requestCloseSettingsBeforeAction(() => {
        void executeOpenDeviceWorkspace(req);
      });
    },
    [executeOpenDeviceWorkspace],
  );

  const handleConfirmSwitchDevice = useCallback(() => {
    const pending = pendingSwitchConfirm;
    if (!pending) return;
    setPendingSwitchConfirm(null);
    useDraftStore.setState({ draftsByKey: {} });
    useUiStore.getState().setHasUnsavedPlanEdit(false);
    void executeOpenDeviceWorkspace({ ...pending.req, bypassUnsavedGuard: true });
  }, [executeOpenDeviceWorkspace, pendingSwitchConfirm]);

  const handleNewTask = useCallback(() => {
    const cur = activeSessionRef.current;
    const allSources = sourcesRef.current;
    if (cur) {
      const curSource = allSources.find((s) => s.profileId === cur.profileId);
      if (!curSource || (curSource.status === "online" && !curSource.stale)) {
        const ui = useUiStore.getState();
        const targetProjectId =
          ui.activeProjectId ?? pickDefaultDeviceProjectId(curSource);
        openDeviceWorkspace({
          profileId: cur.profileId,
          mode: cur.mode,
          projectId: targetProjectId,
          taskId: null,
          afterOpen: "focus-composer",
        });
        return;
      }
    }
    const firstOnline = allSources.find((s) => s.status === "online" && !s.stale);
    if (firstOnline) {
      openDeviceWorkspace({
        profileId: firstOnline.profileId,
        mode: "local",
        projectId: pickDefaultDeviceProjectId(firstOnline),
        taskId: null,
        afterOpen: "focus-composer",
      });
      return;
    }
    if (allSources.length === 0) {
      setAddDialogState({
        open: true,
        tab: envInfo?.platform === "windows" ? "wsl" : "ssh",
      });
    } else {
      openSettings("connections");
      setSettingsFeedback({
        text: "暂无在线设备，请先重新连接或添加设备后再新建任务。",
        tone: "warn",
      });
    }
  }, [envInfo?.platform, openDeviceWorkspace, openSettings]);

  const handleNewGeneralChat = useCallback(() => {
    const cur = activeSessionRef.current;
    const allSources = sourcesRef.current;
    const targetSource =
      (cur
        ? allSources.find(
            (s) => s.profileId === cur.profileId && s.status === "online" && !s.stale,
          )
        : null) ?? allSources.find((s) => s.status === "online" && !s.stale);
    if (!targetSource) {
      openSettings("connections");
      setSettingsFeedback({
        text: "暂无在线设备，请先连接设备后再开始通用对话。",
        tone: "warn",
      });
      return;
    }
    openDeviceWorkspace({
      profileId: targetSource.profileId,
      mode: "local",
      projectId: GENERAL_WORKSPACE_ID,
      taskId: null,
      afterOpen: "focus-composer",
    });
  }, [openDeviceWorkspace, openSettings]);

  const handleNewTaskRef = useRef(handleNewTask);
  handleNewTaskRef.current = handleNewTask;

  const applyNavigatePayload = useCallback(
    (payload: NavigatePayload | null | undefined) => {
      const cmd = resolveNavigatePayload(payload);
      if (!cmd) return;
      if (cmd.kind === "inbox") {
        requestCloseSettingsBeforeAction(() => {
          setSettingsOpen(false);
          syncHash(false, settingsSection);
          setActiveView("inbox");
        });
        return;
      }
      if (cmd.kind === "new-task") {
        handleNewTaskRef.current();
        return;
      }
      if (cmd.kind === "settings") {
        openSettings(cmd.section);
        return;
      }
      openDeviceWorkspace({
        profileId: cmd.profileId,
        mode: cmd.mode,
        projectId: cmd.projectId,
        taskId: cmd.taskId,
        resolvedBridge: cmd.resolvedBridge,
      });
    },
    [openDeviceWorkspace, openSettings, settingsSection, syncHash],
  );

  const handleCheckUpdateRef = useRef(handleCheckUpdate);
  handleCheckUpdateRef.current = handleCheckUpdate;
  const openSettingsRef = useRef(openSettings);
  openSettingsRef.current = openSettings;
  const loadSnapshotRef = useRef(loadSnapshot);
  loadSnapshotRef.current = loadSnapshot;
  const refreshProfilesRef = useRef(refreshProfiles);
  refreshProfilesRef.current = refreshProfiles;
  const applyNavigatePayloadRef = useRef(applyNavigatePayload);
  applyNavigatePayloadRef.current = applyNavigatePayload;

  // Redirect any in-workspace "Global Settings" triggers (e.g. Composer "管理模型" or Cmd+K)
  // straight into the unified Desktop SettingsCanvas so legacy GlobalSettingsModal never nests.
  useEffect(() => {
    if (!embeddedGlobalSettingsOpen) return;
    useUiStore.getState().setGlobalSettingsOpen(false);
    const mapped: SettingsSection =
      embeddedGlobalSettingsSection === "cli"
        ? "models"
        : embeddedGlobalSettingsSection === "mcp"
          ? "mcp"
          : embeddedGlobalSettingsSection === "channels"
            ? "channels"
            : embeddedGlobalSettingsSection === "nodes"
              ? "connections"
              : "general";
    openSettings(mapped);
  }, [embeddedGlobalSettingsOpen, embeddedGlobalSettingsSection, openSettings]);

  // Initial hash sync + global shortcuts (strictly mount-only)
  useEffect(() => {
    const manualLauncher = window.sessionStorage.getItem("mgs_desktop_manual_launcher") === "1";
    window.sessionStorage.removeItem("mgs_desktop_manual_launcher");
    const route = parseHashRoute(window.location.hash);
    if (manualLauncher) {
      setSettingsOpen(true);
      setSettingsSection("connections");
    } else if (route.settingsOpen) {
      setSettingsOpen(true);
      setSettingsSection(route.settingsSection);
    }

    const onHashChange = () => {
      const parsed = parseHashRoute(window.location.hash);
      setSettingsOpen(parsed.settingsOpen);
      if (parsed.settingsOpen) {
        setSettingsSection(parsed.settingsSection);
      }
    };
    window.addEventListener("hashchange", onHashChange);

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === ",") {
        e.preventDefault();
        openSettingsRef.current("general");
        return;
      }
      if (isGlobalSearchShortcut(e) && activeSessionRef.current) {
        const ui = useUiStore.getState();
        if (ui.searchDialogOpen) {
          e.preventDefault();
          ui.setSearchDialogOpen(false);
          return;
        }
        if (settingsOpenRef.current || ui.globalSettingsOpen || ui.settingsOpen || ui.addProjectOpen) {
          return;
        }
        if (document.querySelector('[role="dialog"]:not([data-drawer]), [role="alertdialog"]')) {
          return;
        }
        e.preventDefault();
        ui.setSearchDialogOpen(true);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.code === "KeyI") {
        const ui = useUiStore.getState();
        if (ui.globalSettingsOpen || ui.settingsOpen || ui.addProjectOpen || ui.searchDialogOpen) {
          return;
        }
        e.preventDefault();
        applyNavigatePayloadRef.current({ view: "inbox" });
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // Tauri IPC event listeners + one-time bootstrap (strictly mount-only)
  useEffect(() => {
    if (!hasTauriIpc()) {
      setWorkspaceBanner({
        text: "请在 Mangosteen Desktop 客户端内打开此页面。",
        tone: "warn",
      });
      return;
    }

    let workspaceChangedTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleWorkspaceRefresh = () => {
      if (workspaceChangedTimer !== null) {
        clearTimeout(workspaceChangedTimer);
      }
      workspaceChangedTimer = setTimeout(() => {
        workspaceChangedTimer = null;
        void loadSnapshotRef.current();
        void refreshProfilesRef.current();
      }, 80);
    };

    const unsubs = [
      listenTauri("desktop:workspace-changed", scheduleWorkspaceRefresh),
      listenTauri<{ profileId: string; attentionCount: number; title?: string; body?: string }>(
        "desktop:automation-updated",
        ({ profileId, attentionCount, title, body }) => {
          setAutomationCounts((counts) => counts[profileId] === attentionCount ? counts : { ...counts, [profileId]: attentionCount });
          if (title && document.hasFocus()) {
            const device = sourcesRef.current.find((source) => source.profileId === profileId);
            toastManager.add({ title: device ? `${device.name} · ${title}` : title, description: body });
          }
        },
      ),
      listenTauri<NavigatePayload>("desktop:navigate", (payload) => {
        applyNavigatePayloadRef.current(payload);
      }),
      listenTauri<DeeplinkNotice>("desktop:deeplink-notice", (notice) => {
        if (!notice) return;
        setDeeplinkNotice(notice);
        requestCloseSettingsBeforeAction(() => {
          setSettingsOpen(false);
          setActiveView("inbox");
        });
      }),
      listenTauri<{ line?: string }>("desktop:provision-log", (payload) => {
        const line = payload?.line;
        if (typeof line !== "string" || !line) return;
        const target = activeLogTargetRef.current;
        if (target.kind === "modal") {
          setModalLogs((prev) => [...prev, line]);
          return;
        }
        if (target.kind === "device") {
          setDeviceOps((prev) => {
            const next = new Map(prev);
            const cur = next.get(target.profileId);
            if (cur) {
              next.set(target.profileId, { ...cur, logs: [...cur.logs, line] });
            }
            return next;
          });
          return;
        }
        setManageLog((prev) =>
          prev
            ? { ...prev, lines: [...prev.lines, line] }
            : { running: true, title: "操作日志", lines: [line], summary: null },
        );
      }),
      listenTauri<{ fullscreen?: boolean }>("desktop:fullscreen-changed", (payload) => {
        setIsFullscreen(Boolean(payload?.fullscreen));
      }),
      listenTauri<{ action?: string }>("desktop:menu-action", (payload) => {
        const action = payload?.action;
        if (action === "check-update") {
          openSettingsRef.current("about");
          void handleCheckUpdateRef.current();
        } else if (action === "open-settings") {
          openSettingsRef.current("general");
        } else if (action === "new-task") {
          handleNewTaskRef.current();
        } else if (action === "global-search") {
          if (!activeSessionRef.current) return;
          const ui = useUiStore.getState();
          if (ui.searchDialogOpen) {
            ui.setSearchDialogOpen(false);
            return;
          }
          if (settingsOpenRef.current || ui.globalSettingsOpen || ui.settingsOpen || ui.addProjectOpen) {
            return;
          }
          ui.setSearchDialogOpen(true);
        } else if (action === "close-or-hide") {
          const ui = useUiStore.getState();
          if (ui.searchDialogOpen) {
            ui.setSearchDialogOpen(false);
            return;
          }
          if (ui.rightPanelOpen) {
            ui.setRightPanelOpen(false);
            return;
          }
          if (settingsOpenRef.current) {
            setSettingsOpen(false);
            return;
          }
          void windowControl("close");
        }
      }),
    ];

    void Promise.all([
      desktopIpc.getInfo().catch(() => null),
      desktopIpc.listProfiles().catch(() => []),
      desktopIpc.workspaceSnapshot().catch(() => null),
      desktopIpc.takeOverviewNotice().catch(() => null),
      desktopIpc.takePendingNavigation().catch(() => null),
      desktopIpc.getAppPreferences().catch(() => null),
      isWindowFullscreen(),
    ]).then(([info, profs, initialSnap, notice, pendingNav, prefs, fs]) => {
      if (info) {
        setDesktopInfo(info);
        setCloseToTray(Boolean(info.closeToTray));
        if (info.quickBarShortcut) setQuickBarShortcut(info.quickBarShortcut);
        if (info.platform) {
          document.documentElement.dataset.desktopOs = info.platform;
        }
      }
      if (prefs) {
        setAppPreferences(prefs);
      } else if (typeof info?.desktopNotificationsEnabled === "boolean") {
        setAppPreferences((prev) => ({
          ...prev,
          notificationsEnabled: info.desktopNotificationsEnabled!,
        }));
      }
      setIsFullscreen(fs);
      const nextProfs = Array.isArray(profs) ? profs : [];
      profilesRef.current = nextProfs;
      setProfiles(nextProfs);
      if (initialSnap) {
        sourcesRef.current = initialSnap.sources ?? [];
        setSnapshot(initialSnap);
      }
      if (notice) setDeeplinkNotice(notice);
      if (pendingNav) {
        applyNavigatePayloadRef.current(pendingNav);
      }
    });

    void desktopIpc
      .detectEnvironment()
      .then((env) => setEnvInfo(env))
      .catch(() => {});

    return () => {
      if (workspaceChangedTimer !== null) {
        clearTimeout(workspaceChangedTimer);
        workspaceChangedTimer = null;
      }
      for (const unsub of unsubs) unsub();
    };
  }, []);

  // ========================================================================
  // Actions
  // ========================================================================

  const handleOpenTask = useCallback(
    (target: {
      profileId: string;
      runtimeId?: string | null;
      projectId?: string | null;
      taskId?: string | null;
    }) => {
      openDeviceWorkspace({
        profileId: target.profileId,
        mode: "local",
        projectId: target.projectId ?? null,
        taskId: target.taskId ?? null,
      });
    },
    [openDeviceWorkspace],
  );

  const handleOpenProject = useCallback(
    (source: WorkspaceSourceSnapshot, project: WorkspaceProjectSummary) => {
      openDeviceWorkspace({
        profileId: source.profileId,
        mode: "local",
        projectId: project.id,
        taskId: null,
      });
    },
    [openDeviceWorkspace],
  );

  const handleOpenWorkbench = useCallback(
    (
      target: { profileId?: string; id?: string; runtimeId?: string | null },
      mode: BridgeRouteMode = "local",
    ) => {
      const profileId = target.profileId ?? target.id;
      if (!profileId) return;
      openDeviceWorkspace({
        profileId,
        mode,
        projectId: null,
        taskId: null,
      });
    },
    [openDeviceWorkspace],
  );

  const handleSelectAllTasks = useCallback(() => {
    requestCloseSettingsBeforeAction(() => {
      setSettingsOpen(false);
      syncHash(false, settingsSection);
      setActiveView("inbox");
    });
  }, [settingsSection, syncHash]);

  const openAutomations = useCallback((seed: AutomationSeed | null) => {
    requestCloseSettingsBeforeAction(() => {
      setSettingsOpen(false);
      syncHash(false, settingsSection);
      setAutomationSeed(seed);
      setActiveView("automations");
    });
  }, [settingsSection, syncHash]);

  useEffect(() => {
    if (activeView !== "workspace" || !activeSession || !activeProjectId || !selectedTaskId) return;
    const fromMessage = (event: Event) => {
      const question = (event as CustomEvent<string>).detail;
      if (typeof question !== "string" || !question.trim()) return;
      openAutomations({ profileId: activeSession.profileId, projectId: activeProjectId, taskId: selectedTaskId, question });
    };
    window.addEventListener("mgs:automation-from-message", fromMessage);
    return () => window.removeEventListener("mgs:automation-from-message", fromMessage);
  }, [activeView, activeSession, activeProjectId, selectedTaskId, openAutomations]);

  const handleTaskSelectedFromActiveDevice = useCallback(() => {
    requestCloseSettingsBeforeAction(() => {
      useUiStore.getState().setDesktopInboxOpen(false);
      setSettingsOpen(false);
      syncHash(false, settingsSection);
      setActiveView("workspace");
    });
  }, [settingsSection, syncHash]);

  const handleAnswerElicitation = useCallback(
    async (
      item: WorkspaceElicitationItem,
      action: "accept" | "decline",
      content: Record<string, unknown> | null,
    ) => {
      const key = makeElicitationKey(item);
      if (inFlightElicits.has(key)) return;
      setInFlightElicits((prev) => new Set(prev).add(key));
      try {
        const res = await desktopIpc.answerElicitation({
          profileId: item.profileId,
          runtimeId: item.runtimeId ?? null,
          generation: item.generation ?? null,
          projectId: item.projectId ?? null,
          taskId: item.taskId ?? null,
          runId: item.runId,
          elicitationId: item.elicitationId,
          action,
          content,
        });
        const outcome = formatAnswerOutcome(res, null);
        if (outcome.kind === "timeout") {
          setWorkspaceBanner({
            text: outcome.bannerText,
            tone: "warn",
            actionLabel: "立即刷新",
            onAction: () => void refreshWorkspace(item.profileId),
          });
        } else {
          setWorkspaceBanner({ text: outcome.bannerText, tone: outcome.tone });
          await loadSnapshot();
        }
      } catch (err) {
        const outcome = formatAnswerOutcome(null, err);
        if (outcome.kind === "timeout") {
          setWorkspaceBanner({
            text: outcome.bannerText,
            tone: "warn",
            actionLabel: "立即刷新",
            onAction: () => void refreshWorkspace(item.profileId),
          });
        } else {
          setWorkspaceBanner({ text: outcome.bannerText, tone: outcome.tone });
          if (outcome.kind === "conflict") await loadSnapshot();
        }
      } finally {
        setInFlightElicits((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [inFlightElicits, loadSnapshot, refreshWorkspace],
  );

  const handleUpgradeDevice = useCallback(
    async (profileId: string, fromSettings: boolean) => {
      if (inFlightUpgrades.has(profileId)) return;
      const source = sources.find((s) => s.profileId === profileId);
      const prof = profiles.find((p) => p.id === profileId);
      const displayName = source?.name || prof?.name || profileId;

      setInFlightUpgrades((prev) => new Set(prev).add(profileId));
      if (fromSettings) {
        activeLogTargetRef.current = { kind: "manage" };
        setSettingsFeedback(null);
        setManageLog({
          running: true,
          title: `正在一键升级「${displayName}」Runtime…`,
          lines: [],
          summary: null,
        });
      } else {
        activeLogTargetRef.current = { kind: "device", profileId };
        setDeviceOps((prev) => {
          const next = new Map(prev);
          next.set(profileId, {
            kind: "upgrade",
            status: "running",
            title: `正在一键升级「${displayName}」Runtime…`,
            logs: [],
          });
          return next;
        });
      }

      try {
        const res = await desktopIpc.upgradeDeviceRuntime(profileId);
        if (Array.isArray(res?.profiles)) setProfiles(res.profiles);
        if (res?.snapshot) setSnapshot(res.snapshot);
        const summary = formatProvisionSummary(res, `「${displayName}」Runtime 升级完成`);
        const resLogs = Array.isArray(res?.provision?.logs) ? res.provision.logs : [];

        if (fromSettings) {
          setManageLog((prev) => ({
            running: false,
            title: summary.title,
            lines: prev && prev.lines.length > 0 ? prev.lines : resLogs,
            summary,
          }));
        } else {
          setDeviceOps((prev) => {
            const next = new Map(prev);
            const cur = next.get(profileId);
            next.set(profileId, {
              kind: "upgrade",
              status: "ok",
              title: summary.title,
              logs: cur && cur.logs.length > 0 ? cur.logs : resLogs,
              summary,
            });
            return next;
          });
        }
      } catch (err) {
        const classified = classifyMigrationError(err);
        if (fromSettings) {
          setSettingsFeedback({
            text: `${classified.headline}：${classified.hint}`,
            tone: "err",
          });
          setManageLog((prev) =>
            prev ? { ...prev, running: false, title: `升级「${displayName}」失败` } : null,
          );
        } else {
          setDeviceOps((prev) => {
            const next = new Map(prev);
            const cur = next.get(profileId);
            next.set(profileId, {
              kind: "upgrade",
              status: "err",
              title: `升级「${displayName}」失败`,
              logs: cur?.logs ?? [],
              error: classified,
            });
            return next;
          });
        }
      } finally {
        setInFlightUpgrades((prev) => {
          const next = new Set(prev);
          next.delete(profileId);
          return next;
        });
        activeLogTargetRef.current = { kind: "manage" };
      }
    },
    [inFlightUpgrades, profiles, sources],
  );

  const handleToggleWslKeepalive = useCallback(
    async (profileId: string, enabled: boolean) => {
      if (inFlightKeepalive.has(profileId)) return;
      setInFlightKeepalive((prev) => new Set(prev).add(profileId));
      const report = (text: string, tone: "ok" | "err") => {
        if (settingsOpenRef.current) setSettingsFeedback({ text, tone });
        else setWorkspaceBanner({ text, tone });
      };
      try {
        const res = await desktopIpc.setWslKeepalive(profileId, enabled);
        report(
          enabled
            ? `已开启「登录后保持此 WSL 在线」${res?.keepaliveStatus?.taskName ? `（${res.keepaliveStatus.taskName}）` : ""}`
            : "已关闭「登录后保持此 WSL 在线」并移除登录任务。",
          "ok",
        );
        await loadSnapshot();
        await refreshProfiles();
      } catch (err) {
        report(`切换 WSL 保活失败：${String(err)}`, "err");
      } finally {
        setInFlightKeepalive((prev) => {
          const next = new Set(prev);
          next.delete(profileId);
          return next;
        });
      }
    },
    [inFlightKeepalive, loadSnapshot, refreshProfiles],
  );

  const handleToggleMobileExport = useCallback(
    async (source: WorkspaceSourceSnapshot, nextEnabled: boolean) => {
      if (inFlightMobileExport.has(source.profileId)) return;
      const info = source.mobileExportStatus;
      const configured = isMobileExportConfigured(info);

      if (nextEnabled) {
        if (!configured) {
          setModalLogs([]);
          setMobileExportModal({ source });
          return;
        }
        if (isInsecurePlaintextLanUrl(info?.hubUrl)) {
          setModalLogs([]);
          setMobileExportModal({
            source,
            notice: "检测到已保存的共享入口为非回环明文地址，请确认安全风险或改用 SSH 加密转发后再开启。",
          });
          return;
        }
      }

      setInFlightMobileExport((prev) => new Set(prev).add(source.profileId));
      activeLogTargetRef.current = { kind: "device", profileId: source.profileId };
      const report = (text: string, tone: "ok" | "err") => {
        if (settingsOpenRef.current) setSettingsFeedback({ text, tone });
        else setWorkspaceBanner({ text, tone });
      };
      try {
        const res = await desktopIpc.setMobileExport({
          profileId: source.profileId,
          enabled: nextEnabled,
          hubUrl: null,
          nodeId: null,
          token: null,
          allowInsecureLan: false,
          sshForward: null,
        });
        if (res?.snapshot) setSnapshot(res.snapshot);
        if (res?.profile) {
          setProfiles((prev) =>
            prev.map((p) => (p.id === res.profile.id ? res.profile : p)),
          );
        }
        report(
          nextEnabled
            ? `已开启「${source.name}」共享到手机入口${res?.mobileExportStatus?.nodeId ? `（节点 ${res.mobileExportStatus.nodeId}）` : ""}。`
            : `已关闭「${source.name}」共享到手机入口（已保留凭据，下次可一键重新开启）。`,
          "ok",
        );
      } catch (err) {
        const classified = classifyMigrationError(err);
        if (nextEnabled && (classified.isMissingClientConfig || classified.isInsecureLanBlock)) {
          setModalLogs([]);
          setMobileExportModal({
            source,
            notice: `${classified.headline}：${classified.hint}`,
          });
        } else {
          report(`${nextEnabled ? "开启" : "关闭"}共享失败：${classified.headline}`, "err");
        }
      } finally {
        setInFlightMobileExport((prev) => {
          const next = new Set(prev);
          next.delete(source.profileId);
          return next;
        });
        activeLogTargetRef.current = { kind: "manage" };
      }
    },
    [inFlightMobileExport],
  );

  const handleSubmitMobileExport = useCallback(async (input: SetMobileExportInput) => {
    setModalLogs([]);
    activeLogTargetRef.current = { kind: "modal", profileId: input.profileId };
    setInFlightMobileExport((prev) => new Set(prev).add(input.profileId));
    try {
      const res = await desktopIpc.setMobileExport(input);
      if (res?.snapshot) setSnapshot(res.snapshot);
      if (res?.profile) {
        setProfiles((prev) =>
          prev.map((p) => (p.id === res.profile.id ? res.profile : p)),
        );
      }
      const msg = `已配置并开启「${res?.profile?.name || input.profileId}」共享到手机入口。`;
      setWorkspaceBanner({ text: msg, tone: "ok" });
      setSettingsFeedback({ text: msg, tone: "ok" });
    } finally {
      setInFlightMobileExport((prev) => {
        const next = new Set(prev);
        next.delete(input.profileId);
        return next;
      });
      activeLogTargetRef.current = { kind: "manage" };
    }
  }, []);

  const handleJoinProfile = useCallback(
    async (profileId: string) => {
      const report = (text: string, tone: "ok" | "err") => {
        if (settingsOpenRef.current) setSettingsFeedback({ text, tone });
        else setWorkspaceBanner({ text, tone });
      };
      setBusyProfileId(profileId);
      try {
        const res = await desktopIpc.joinWorkspace(profileId);
        if (Array.isArray(res?.profiles)) setProfiles(res.profiles);
        if (res?.snapshot) setSnapshot(res.snapshot);
        report(`已将「${res?.profile?.name || profileId}」加入工作空间。`, "ok");
      } catch (err) {
        report(String(err), "err");
        await refreshProfiles();
        await loadSnapshot();
      } finally {
        setBusyProfileId(null);
      }
    },
    [loadSnapshot, refreshProfiles],
  );

  const handleLeaveProfile = useCallback(async (profileId: string) => {
    setBusyProfileId(profileId);
    try {
      const res = await desktopIpc.leaveWorkspace(profileId);
      if (Array.isArray(res?.profiles)) setProfiles(res.profiles);
      if (res?.snapshot) setSnapshot(res.snapshot);
      if (activeSessionRef.current?.profileId === profileId) {
        activeSessionRef.current = null;
        setActiveSession(null);
        switchActiveRuntimeTransport(null);
        setActiveView("inbox");
      }
      setSettingsFeedback({ text: "已将该设备移出工作空间。", tone: "ok" });
    } catch (err) {
      setSettingsFeedback({ text: String(err), tone: "err" });
    } finally {
      setBusyProfileId(null);
    }
  }, []);

  const handleRebindProfile = useCallback(async (profileId: string) => {
    const res = await desktopIpc.rebindRuntime(profileId);
    if (Array.isArray(res?.profiles)) setProfiles(res.profiles);
    if (res?.snapshot) setSnapshot(res.snapshot);
    setSettingsFeedback({
      text: `已重新绑定「${res?.profile?.name || profileId}」的设备身份。`,
      tone: "ok",
    });
  }, []);

  const handleDeleteProfile = useCallback(
    async (profileId: string) => {
      const targetName = profiles.find((p) => p.id === profileId)?.name || profileId;
      const next = await desktopIpc.deleteProfile(profileId);
      setProfiles(next);
      if (activeSessionRef.current?.profileId === profileId) {
        activeSessionRef.current = null;
        setActiveSession(null);
        switchActiveRuntimeTransport(null);
        setActiveView("inbox");
      }
      await loadSnapshot();
      setSettingsFeedback({ text: `已删除连接「${targetName}」。`, tone: "ok" });
    },
    [loadSnapshot, profiles],
  );

  const handleMigrateDevice = useCallback(
    async (input: MigrateDeviceRuntimeInput, targetLabel: string) => {
      openSettings("connections");
      setDialogBusy(true);
      setSettingsFeedback(null);
      activeLogTargetRef.current = { kind: "manage" };
      setManageLog({
        running: true,
        title: `正在 ${targetLabel} 安装 / 迁移 Runtime…`,
        lines: [],
        summary: null,
      });
      try {
        const res = await desktopIpc.migrateDeviceRuntime(input);
        if (Array.isArray(res?.profiles)) setProfiles(res.profiles);
        if (res?.snapshot) setSnapshot(res.snapshot);
        const summary = formatProvisionSummary(res, `${targetLabel} Runtime 安装 / 迁移完成`);
        const resLogs = Array.isArray(res?.provision?.logs) ? res.provision.logs : [];
        setManageLog((prev) => ({
          running: false,
          title: summary.title,
          lines: prev && prev.lines.length > 0 ? prev.lines : resLogs,
          summary,
        }));
      } catch (err) {
        const classified = classifyMigrationError(err);
        setSettingsFeedback({
          text: `${classified.headline}：${classified.hint}`,
          tone: "err",
        });
        setManageLog((prev) =>
          prev ? { ...prev, running: false, title: `${targetLabel} 安装 / 迁移失败` } : null,
        );
      } finally {
        setDialogBusy(false);
      }
    },
    [openSettings],
  );

  const handleConnectWslOffline = useCallback(async (input: ConnectWslProfileInput) => {
    setDialogBusy(true);
    try {
      const res = await desktopIpc.connectWslProfile(input);
      if (Array.isArray(res?.profiles)) setProfiles(res.profiles);
      if (res?.snapshot) setSnapshot(res.snapshot);
      setSettingsFeedback({
        text: `已连接 WSL2（${input.distro}）${input.joinWorkspace ? "并加入工作空间" : ""}。`,
        tone: "ok",
      });
    } finally {
      setDialogBusy(false);
    }
  }, []);

  const handleProvisionLocalHub = useCallback(
    async (port: number, joinWorkspace: boolean) => {
      setDialogBusy(true);
      activeLogTargetRef.current = { kind: "manage" };
      setManageLog({
        running: true,
        title: "正在本机部署 Mangosteen 服务…",
        lines: [],
        summary: null,
      });
      try {
        const res = await desktopIpc.provisionLocalHub(port);
        let nextProfiles = res.profiles;
        if (joinWorkspace && res?.profile?.id && !res.profile.includeInWorkspace) {
          const joined = await desktopIpc.joinWorkspace(res.profile.id).catch(() => null);
          if (joined) {
            nextProfiles = joined.profiles;
            setSnapshot(joined.snapshot);
          }
        } else {
          await loadSnapshot();
        }
        setProfiles(nextProfiles);
        setManageLog((prev) => (prev ? { ...prev, running: false, title: "本机服务已就绪" } : null));
        setSettingsFeedback({ text: "本机服务部署完成并已保存配置。", tone: "ok" });
      } finally {
        setDialogBusy(false);
      }
    },
    [loadSnapshot],
  );

  const handleConnectExistingSsh = useCallback(
    async (input: {
      sshTarget: string;
      name: string;
      remotePort: number;
      useTunnel: boolean;
      joinWorkspace: boolean;
    }) => {
      setDialogBusy(true);
      try {
        const beforeIds = new Set(profiles.map((p) => p.id));
        const nextProfiles = await desktopIpc.saveProfile({
          id: null,
          name: input.name,
          url: `http://127.0.0.1:${input.remotePort}`,
          password: null,
          clearPassword: false,
          activate: false,
          kind: "remote_ssh",
          wslDistro: null,
          sshTarget: input.sshTarget,
          sshRemotePort: input.remotePort,
          useSshTunnel: input.useTunnel,
          includeInWorkspace: false,
        });
        setProfiles(nextProfiles);
        const created =
          nextProfiles.find((p) => !beforeIds.has(p.id)) || nextProfiles[nextProfiles.length - 1];
        if (created && input.joinWorkspace) {
          await handleJoinProfile(created.id);
        } else {
          setSettingsFeedback({ text: `已保存 SSH 连接「${input.name}」。`, tone: "ok" });
        }
      } finally {
        setDialogBusy(false);
      }
    },
    [handleJoinProfile, profiles],
  );

  const handleSaveManualUrl = useCallback(
    async (input: {
      name: string;
      url: string;
      password: string | null;
      joinWorkspace: boolean;
    }) => {
      setDialogBusy(true);
      try {
        const probe = await desktopIpc.testHub({
          url: input.url,
          profileId: null,
          password: input.password,
        });
        if (!probe.reachable) {
          throw new Error(probe.error || "无法连接到该服务地址。");
        }
        if (!probe.authenticated) {
          throw new Error(probe.error || "访问密码无效，请检查后重试。");
        }
        if (probe.identityMismatch) {
          throw new Error("检测到身份冲突（runtimeId 与原绑定不一致），已阻断保存。");
        }
        if (probe.duplicateProfileId) {
          throw new Error(
            `同一设备已存在于连接「${probe.duplicateProfileName || probe.duplicateProfileId}」，不可重复添加。`,
          );
        }

        const beforeIds = new Set(profiles.map((p) => p.id));
        const nextProfiles = await desktopIpc.saveProfile({
          id: null,
          name: input.name,
          url: input.url,
          password: input.password,
          clearPassword: false,
          activate: false,
          includeInWorkspace: false,
        });
        setProfiles(nextProfiles);
        const created =
          nextProfiles.find((p) => !beforeIds.has(p.id)) || nextProfiles[nextProfiles.length - 1];
        if (created && input.joinWorkspace && probe.supportsScopeLocal !== false) {
          await handleJoinProfile(created.id);
        } else {
          await loadSnapshot();
          setSettingsFeedback({
            text:
              probe.supportsScopeLocal === false
                ? "已保存为旧版本服务配置，请点击「一键升级」或打开原聚合视图。"
                : `已保存配置「${input.name}」。`,
            tone: probe.supportsScopeLocal === false ? "warn" : "ok",
          });
        }
      } finally {
        setDialogBusy(false);
      }
    },
    [handleJoinProfile, loadSnapshot, profiles],
  );

  const handleSaveEditedProfile = useCallback(
    async (input: {
      profile: HubProfileView;
      name: string;
      url: string;
      password: string | null;
      includeInWorkspace: boolean;
    }) => {
      setDialogBusy(true);
      try {
        // Keep existing includeInWorkspace flag on save so desktop_join_workspace /
        // desktop_leave_workspace remain the sole authority for identity & scope-local checks.
        const nextProfiles = await desktopIpc.saveProfile({
          id: input.profile.id,
          name: input.name,
          url: input.url,
          password: input.password,
          clearPassword: false,
          activate: false,
          kind: input.profile.kind,
          wslDistro: input.profile.wslDistro ?? null,
          sshTarget: input.profile.sshTarget ?? null,
          sshRemotePort: input.profile.sshRemotePort ?? null,
          useSshTunnel: input.profile.useSshTunnel,
          includeInWorkspace: input.profile.includeInWorkspace,
        });
        setProfiles(nextProfiles);
        if (input.includeInWorkspace && !input.profile.includeInWorkspace) {
          await handleJoinProfile(input.profile.id);
        } else if (!input.includeInWorkspace && input.profile.includeInWorkspace) {
          await handleLeaveProfile(input.profile.id);
        } else {
          await loadSnapshot();
          setSettingsFeedback({ text: `已保存配置「${input.name}」。`, tone: "ok" });
        }
      } finally {
        setDialogBusy(false);
      }
    },
    [handleJoinProfile, handleLeaveProfile, loadSnapshot],
  );

  const handleToggleCloseToTray = useCallback(async (enabled: boolean) => {
    setCloseToTray(enabled);
    try {
      await desktopIpc.setCloseToTray(enabled);
    } catch (err) {
      setCloseToTray(!enabled);
      setSettingsFeedback({ text: String(err), tone: "err" });
    }
  }, []);

  const handleSaveShortcut = useCallback(async (shortcut: string) => {
    try {
      const saved = await desktopIpc.setQuickbarShortcut(shortcut);
      setQuickBarShortcut(saved);
      setSettingsFeedback({ text: `全局快速派发快捷键已更新为 ${saved}`, tone: "ok" });
    } catch (err) {
      setSettingsFeedback({ text: String(err), tone: "err" });
    }
  }, []);

  const handleShowSettingsFeedback = useCallback(
    (text: string, tone: "ok" | "info" | "warn" | "err" | "muted") => {
      setSettingsFeedback({ text, tone });
    },
    [],
  );

  const handleUpdateAppPreferences = useCallback(async (input: UpdateAppPreferencesInput) => {
    try {
      const res = await desktopIpc.updateAppPreferences(input);
      // Merge ONLY fields submitted by this request so an in-flight sync never reverts a newer toggle.
      setAppPreferences((prev) => ({
        ...prev,
        ...(input.notificationsEnabled !== undefined
          ? { notificationsEnabled: res.preferences.notificationsEnabled }
          : {}),
        ...(input.outputLanguage !== undefined
          ? {
              outputLanguage: res.preferences.outputLanguage,
              outputLanguageConfigured: res.preferences.outputLanguageConfigured,
            }
          : {}),
        ...(input.webhookEnabled !== undefined ||
        input.webhookUrl !== undefined ||
        input.publicBaseUrl !== undefined
          ? {
              webhookEnabled: res.preferences.webhookEnabled,
              webhookUrl: res.preferences.webhookUrl,
              publicBaseUrl: res.preferences.publicBaseUrl,
              webhookConfigured: res.preferences.webhookConfigured,
            }
          : {}),
      }));
      if (input.notificationsEnabled !== undefined && input.outputLanguage === undefined && input.webhookEnabled === undefined) {
        setSettingsFeedback({
          text: res.preferences.notificationsEnabled
            ? "已开启桌面原生系统提醒。"
            : "已关闭桌面原生系统提醒。",
          tone: "ok",
        });
      } else if (res.sync.failedProfiles.length > 0) {
        setSettingsFeedback({
          text: `应用设置已保存（已同步 ${res.sync.syncedCount} 台设备，同步失败：${res.sync.failedProfiles.join("、")}）`,
          tone: "warn",
        });
      } else if (res.sync.syncedCount > 0) {
        setSettingsFeedback({
          text: `应用设置已保存，并自动同步至 ${res.sync.syncedCount} 台在线设备。`,
          tone: "ok",
        });
      } else {
        setSettingsFeedback({
          text: "应用设置已保存，设备上线后将自动同步。",
          tone: "ok",
        });
      }
    } catch (err) {
      setSettingsFeedback({ text: String(err), tone: "err" });
    }
  }, []);

  const handleTestWebhook = useCallback(
    async (args: { webhookUrl: string; publicBaseUrl?: string }) => {
      try {
        await desktopIpc.testWebhook(args);
        setSettingsFeedback({ text: "测试推送已发送成功。", tone: "ok" });
      } catch (err) {
        setSettingsFeedback({ text: String(err), tone: "err" });
      }
    },
    [],
  );

  const desktopComposerContextValue = useMemo<DesktopComposerContextValue>(() => {
    const devices = sources.map((s) => ({
      profileId: s.profileId,
      profileName: s.name,
      runtimeId: s.runtimeId ?? null,
      online: s.status === "online" && !s.stale,
    }));

    const projectOptions: DesktopComposerProjectOption[] = [];
    for (const s of sources) {
      const sourceOnline = s.status === "online" && !s.stale;
      const byId = new Map<string, DesktopComposerProjectOption>();
      for (const p of s.projects) {
        const isGen = Boolean(p.isGeneral || p.id === GENERAL_WORKSPACE_ID);
        byId.set(p.id, {
          profileId: s.profileId,
          profileName: s.name,
          runtimeId: s.runtimeId ?? null,
          projectId: p.id,
          projectName: isGen ? "通用对话" : p.name || p.id,
          isGeneral: isGen,
          online: sourceOnline && !p.stale && p.online !== false,
          root: p.root || undefined,
          isGitRepo: p.isGitRepo,
        });
      }
      if (activeSession?.profileId === s.profileId && sourceOnline && activeHub?.hubMode) {
        for (const p of activeHub.projects) {
          if (p.nodeOnline === false) continue;
          const prev = byId.get(p.id);
          byId.set(p.id, {
            profileId: s.profileId,
            profileName: s.name,
            runtimeId: s.runtimeId ?? null,
            projectId: p.id,
            projectName: p.name || p.id,
            isGeneral: false,
            online: true,
            root: p.root || prev?.root,
            isGitRepo: p.isGitRepo ?? prev?.isGitRepo,
          });
        }
      }
      for (const opt of byId.values()) {
        projectOptions.push(opt);
      }
    }

    return {
      activeProfileId: activeSession?.profileId ?? null,
      activeProfileName: activeSession?.deviceName ?? null,
      devices,
      projects: projectOptions,
      onSelectTarget: (profileId, projectId, preserveDraftText) => {
        openDeviceWorkspace({
          profileId,
          mode: "local",
          projectId,
          taskId: null,
          preserveDraftText: preserveDraftText ?? "",
          bypassUnsavedGuard: true,
          afterOpen: "focus-composer",
        });
      },
      onAddProjectForDevice: (profileId) => {
        openDeviceWorkspace({
          profileId,
          mode: "local",
          afterOpen: "add-project",
        });
      },
    };
  }, [activeHub, activeSession?.deviceName, activeSession?.profileId, openDeviceWorkspace, sources]);

  const showEmbeddedWorkspace = !settingsOpen && activeView === "workspace" && Boolean(activeSession);

  return (
    <div
      data-shell-tier="expanded"
      data-sidebar-open={sidebarOpen ? "true" : "false"}
      data-active-view={settingsOpen ? "settings" : activeView}
      data-active-profile={activeSession?.profileId ?? ""}
      className="flex h-dvh w-screen flex-col overflow-hidden bg-[var(--surface-navigator)] text-foreground"
    >
      {/* Ultra-Calm 40px TopBar */}
      <AppTopBar
        platform={desktopInfo?.platform || "linux"}
        isFullscreen={isFullscreen}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        onNewTask={handleNewTask}
        onBrandClick={handleSelectAllTasks}
      />

      {/* Persistent Left KISS Sidebar + Right Joined Paper Card */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <DesktopSidebar
          open={sidebarOpen}
          activeView={activeView}
          settingsOpen={settingsOpen}
          activeSession={activeSession}
          sources={sources}
          unjoinedProfiles={unjoinedProfiles}
          mergedInbox={mergedInbox}
          refreshing={refreshing}
          themeMode={themeMode}
          onSetThemeMode={setThemeMode}
          onNewTask={handleNewTask}
          onNewGeneralChat={handleNewGeneralChat}
          onSelectAllTasks={handleSelectAllTasks}
          onSelectAutomations={() => openAutomations(null)}
          automationAttention={sources.reduce((count, source) =>
            count + (source.status === "online" ? automationCounts[source.profileId] ?? 0 : 0), 0)}
          onOpenSettings={(sec) => {
            if (settingsOpen) {
              closeSettings();
            } else {
              openSettings(sec ?? "connections");
            }
          }}
          onOpenGlobalSearch={() => {
            if (!activeSession) return;
            useUiStore.getState().setSearchDialogOpen(true);
          }}
          onOpenAddDevice={() =>
            setAddDialogState({
              open: true,
              tab:
                envInfo?.platform === "windows"
                  ? profiles.some((p) => p.kind === "local_windows")
                    ? "wsl"
                    : "local"
                  : "ssh",
            })
          }
          onRefreshAll={() => void refreshWorkspace(null)}
          onOpenTask={handleOpenTask}
          onOpenProject={handleOpenProject}
          onQuickNewTaskInProject={(s, projectId) =>
            openDeviceWorkspace({
              profileId: s.profileId,
              mode: "local",
              projectId,
              taskId: null,
              afterOpen: "focus-composer",
            })
          }
          onOpenProjectSettings={(s, projectId) =>
            openDeviceWorkspace({
              profileId: s.profileId,
              mode: "local",
              projectId,
              afterOpen: "project-settings",
            })
          }
          onTaskSelectedFromActiveDevice={handleTaskSelectedFromActiveDevice}
        />

        {/* Right Joined Paper Card: either real MangosteenWorkspace in-place, or All-Tasks / Settings */}
        {showEmbeddedWorkspace ? (
          <DesktopComposerContext.Provider value={desktopComposerContextValue}>
            <MangosteenWorkspace shellTier="expanded" />
          </DesktopComposerContext.Provider>
        ) : (
          <main className="mangosteen-workspace-desktop relative flex min-h-0 min-w-0 flex-1 flex-col">
            {settingsOpen ? (
              <SettingsCanvas
                section={settingsSection}
                onSelectSection={selectSettingsSection}
                onClose={closeSettings}
                desktopInfo={desktopInfo}
                envInfo={envInfo}
                profiles={profiles}
                sources={sources}
                activeProfileId={activeSession?.profileId ?? null}
                refreshing={refreshing}
                onRefreshAll={() => void refreshWorkspace(null)}
                themeMode={themeMode}
                onSetThemeMode={setThemeMode}
                closeToTray={closeToTray}
                onToggleCloseToTray={(enabled) => void handleToggleCloseToTray(enabled)}
                quickBarShortcut={quickBarShortcut}
                onSaveShortcut={handleSaveShortcut}
                appPreferences={appPreferences}
                onUpdateAppPreferences={handleUpdateAppPreferences}
                onTestWebhook={handleTestWebhook}
                feedback={settingsFeedback}
                onShowFeedback={handleShowSettingsFeedback}
                onDismissFeedback={() => setSettingsFeedback(null)}
                manageLog={manageLog}
                onDismissManageLog={() => setManageLog(null)}
                deviceOps={deviceOps}
                onDismissDeviceOp={(profileId) =>
                  setDeviceOps((prev) => {
                    const next = new Map(prev);
                    next.delete(profileId);
                    return next;
                  })
                }
                inFlightUpgrades={inFlightUpgrades}
                inFlightKeepalive={inFlightKeepalive}
                inFlightMobileExport={inFlightMobileExport}
                busyProfileId={busyProfileId}
                onOpenAddDevice={(preset) =>
                  setAddDialogState({
                    open: true,
                    tab:
                      preset?.tab ??
                      (envInfo?.platform === "windows"
                        ? profiles.some((p) => p.kind === "local_windows")
                          ? "wsl"
                          : "local"
                        : "ssh"),
                    distro: preset?.distro,
                  })
                }
                onEditProfile={(p) => setEditProfile(p)}
                onJoinProfile={(id) => void handleJoinProfile(id)}
                onLeaveProfile={(id) => void handleLeaveProfile(id)}
                onUpgradeProfile={(id) => void handleUpgradeDevice(id, true)}
                onRebindProfile={handleRebindProfile}
                onDeleteProfile={handleDeleteProfile}
                onOpenWorkbench={(p, mode) => handleOpenWorkbench(p, mode)}
                onReconnectProfile={(id) => void refreshWorkspace(id)}
                onToggleMobileExport={(s, enabled) => void handleToggleMobileExport(s, enabled)}
                onConfigureMobileExport={(s) => {
                  setModalLogs([]);
                  setMobileExportModal({ source: s });
                }}
                onToggleWslKeepalive={(id, enabled) => void handleToggleWslKeepalive(id, enabled)}
                checkingUpdate={checkingUpdate}
                updateResult={updateResult}
                onCheckUpdate={() => void handleCheckUpdate()}
                onOpenExternalUrl={(url) => void desktopIpc.openExternalUrl(url).catch(() => {})}
              />
            ) : activeView === "automations" ? (
              <AutomationView
                sources={sources}
                initialProfileId={automationSeed?.profileId ?? sources.find((s) => automationCounts[s.profileId] > 0)?.profileId ?? activeSession?.profileId ?? null}
                seed={automationSeed}
                onChanged={() => setAutomationSeed(null)}
              />
            ) : (
              <InboxView
                sources={sources}
                unjoinedProfiles={unjoinedProfiles}
                mergedInbox={mergedInbox}
                filter={inboxFilter}
                onFilterChange={setInboxFilter}
                deeplinkNotice={deeplinkNotice}
                banner={workspaceBanner}
                inFlightElicits={inFlightElicits}
                onDismissDeeplink={() => setDeeplinkNotice(null)}
                onDismissBanner={() => setWorkspaceBanner(null)}
                onOpenTask={handleOpenTask}
                onAnswerElicitation={(el, action, content) =>
                  void handleAnswerElicitation(el, action, content)
                }
                onRefreshAll={() => void refreshWorkspace(null)}
                onOpenSettingsConnections={() => openSettings("connections")}
                onOpenAddDevice={() =>
                  setAddDialogState({
                    open: true,
                    tab: envInfo?.platform === "windows" ? "wsl" : "ssh",
                  })
                }
                onNewTask={handleNewTask}
              />
            )}
          </main>
        )}
      </div>

      {/* Shared Workspace Dialogs (AddProjectModal, GlobalSearchDialog, ProjectSettingsModal; legacy GlobalSettingsModal disabled in Desktop) */}
      {activeSession && (
        <>
          <WorkspaceDialogsHost hideGlobalSettings />
          <ShortcutCheatSheet />
        </>
      )}

      {/* Unsaved Draft / Plan Edit Guard when switching to a DIFFERENT device */}
      <AlertDialog
        open={Boolean(pendingSwitchConfirm)}
        onOpenChange={(next) => {
          if (!next) setPendingSwitchConfirm(null);
        }}
      >
        <AlertDialogPopup data-testid="device-switch-unsaved-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              放弃未保存内容并切换到「{pendingSwitchConfirm?.targetDeviceName}」？
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingSwitchConfirm?.hasPlanEdit && pendingSwitchConfirm?.hasDraft
                ? "当前设备有未保存的计划编辑与未发送的输入草稿，切换设备后这些内容将会丢失。"
                : pendingSwitchConfirm?.hasPlanEdit
                  ? "当前设备有未保存的计划文档编辑，切换设备后这些修改将会丢失。"
                  : "当前设备有未发送的输入草稿，切换设备后该草稿将会丢失。"}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button
                  type="button"
                  variant="ghost"
                  data-testid="device-switch-stay-btn"
                />
              }
            >
              继续编辑
            </AlertDialogClose>
            <Button
              type="button"
              variant="destructive"
              data-testid="device-switch-confirm-btn"
              onClick={handleConfirmSwitchDevice}
            >
              放弃并切换
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      {/* Focused Add / Migrate Device Dialog */}
      <AddDeviceDialog
        open={addDialogState.open}
        initialTab={addDialogState.tab}
        initialDistro={addDialogState.distro}
        envInfo={envInfo}
        busy={dialogBusy}
        onOpenChange={(open) => setAddDialogState((prev) => ({ ...prev, open }))}
        onMigrateDevice={handleMigrateDevice}
        onConnectWslOffline={handleConnectWslOffline}
        onProvisionLocalHub={handleProvisionLocalHub}
        onConnectExistingSsh={handleConnectExistingSsh}
        onTestManualUrl={(url, password) =>
          desktopIpc.testHub({ url, profileId: null, password })
        }
        onSaveManualUrl={handleSaveManualUrl}
      />

      {/* Focused Edit Device Dialog */}
      <EditDeviceDialog
        profile={editProfile}
        busy={dialogBusy}
        onClose={() => setEditProfile(null)}
        onTestHub={(args) => desktopIpc.testHub(args)}
        onSaveProfile={handleSaveEditedProfile}
      />

      {/* Focused Mobile Export Configuration Dialog */}
      <MobileExportDialog
        source={mobileExportModal?.source ?? null}
        initialNotice={mobileExportModal?.notice}
        sshHosts={envInfo?.sshHosts ?? []}
        liveLogs={modalLogs}
        onClose={() => {
          setMobileExportModal(null);
          setModalLogs([]);
        }}
        onSubmit={handleSubmitMobileExport}
      />
    </div>
  );
}
