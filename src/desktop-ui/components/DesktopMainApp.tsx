import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { GENERAL_WORKSPACE_ID } from "../../core/types.ts";
import type { AutomationSeed } from "../../hub/automation_types.ts";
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
import { useUiStore, type ToastOptions, type ToastTone } from "../../web/stores/uiStore.ts";
import { useDesktopTheme } from "../hooks/useDesktopTheme.ts";
import { promoteGeneralTaskAcrossDevices, resolveDeviceApiBaseUrl } from "../deviceApi.ts";
import { desktopIpc, hasTauriIpc, isWindowFullscreen, listenTauri, windowControl } from "../ipc.ts";
import {
  classifyMigrationError,
  connectionStatusMeta,
  formatProvisionSummary,
  getProfileSubtitle,
  isInsecurePlaintextLanUrl,
  isMobileExportConfigured,
  mergeOnlineWorkspaceInbox,
  normalizeRouteMode,
  parseHashRoute,
  pickDefaultDeviceProjectId,
  resolveGeneralChatTargetSource,
  resolveNavigatePayload,
  resolveWorkspaceFallbackState,
  type MainView,
  type SettingsSection,
  type StatusTone,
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
  OobStateSnapshot,
  SetMobileExportInput,
  UpdateAppPreferencesInput,
  WorkspaceProjectSummary,
  WorkspaceSnapshot,
  WorkspaceSourceSnapshot,
} from "../types.ts";
import { AddDeviceDialog, type AddDeviceTab } from "./AddDeviceDialog.tsx";
import { AppTopBar } from "./AppTopBar.tsx";
import { AutomationView } from "./AutomationView.tsx";
import { DesktopSidebar } from "./DesktopSidebar.tsx";
import { EditDeviceDialog } from "./EditDeviceDialog.tsx";
import { MobileExportDialog } from "./MobileExportDialog.tsx";
import {
  SettingsCanvas,
  type DeviceOpProgress,
  type ManageLogState,
} from "./SettingsCanvas.tsx";

function showDesktopToast(text: string, tone: StatusTone = "info", opts?: ToastOptions): void {
  const toastTone: ToastTone =
    tone === "ok"
      ? "success"
      : tone === "err"
        ? "error"
        : tone === "warn"
          ? "warning"
          : "info";
  useUiStore.getState().showToast(text, toastTone, opts);
}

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
}

function readPersistedOverviewState(): PersistedOverviewState {
  try {
    const raw = window.sessionStorage.getItem(OVERVIEW_STATE_KEY);
    if (!raw) return { sidebarOpen: true };
    const parsed = JSON.parse(raw) as Partial<PersistedOverviewState>;
    return {
      sidebarOpen: typeof parsed.sidebarOpen === "boolean" ? parsed.sidebarOpen : true,
    };
  } catch {
    return { sidebarOpen: true };
  }
}

export function DesktopMainApp() {
  const { mode: themeMode, setMode: setThemeMode } = useDesktopTheme();

  // Shell navigation state
  const initialOverview = useMemo(() => readPersistedOverviewState(), []);
  const [sidebarOpen, setSidebarOpen] = useState(initialOverview.sidebarOpen);
  const [activeView, setActiveView] = useState<MainView>("workspace");
  const [automationSeed, setAutomationSeed] = useState<AutomationSeed | null>(null);
  const [automationCounts, setAutomationCounts] = useState<Record<string, number>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [activeSession, setActiveSession] = useState<ActiveDeviceSession | null>(null);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [oobState, setOobState] = useState<OobStateSnapshot>({ state: "idle", message: null });
  const [openingWorkspace, setOpeningWorkspace] = useState(false);
  const [, setAutoOpenVersion] = useState(0);

  // Domain state from Tauri IPC
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [envInfo, setEnvInfo] = useState<DesktopEnvironmentInfo | null>(null);
  const [profiles, setProfiles] = useState<HubProfileView[]>([]);
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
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
    defaultGeneralProfileId: null,
  });

  // Transient UI feedback & async locks
  const [refreshing, setRefreshing] = useState(false);
  const [manageLog, setManageLog] = useState<ManageLogState | null>(null);
  const [deviceOps, setDeviceOps] = useState<Map<string, DeviceOpProgress>>(() => new Map());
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
  const openingWorkspaceRef = useRef(false);
  const autoOpenTriedRef = useRef<Set<string>>(new Set());
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  const activeSessionRef = useRef(activeSession);
  activeSessionRef.current = activeSession;
  const defaultGeneralProfileIdRef = useRef<string | null>(
    appPreferences.defaultGeneralProfileId ?? null,
  );
  defaultGeneralProfileIdRef.current = appPreferences.defaultGeneralProfileId ?? null;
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
        JSON.stringify({ sidebarOpen }),
      );
    } catch {
      // Ignore restricted sessionStorage
    }
  }, [sidebarOpen]);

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
      : section === "general"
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
    (section: SettingsSection = "general") => {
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
      showDesktopToast(`读取工作空间快照失败：${String(err)}`, "err");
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
      autoOpenTriedRef.current.clear();
      setAutoOpenVersion((v) => v + 1);
      setRefreshing(true);
      try {
        const next = await desktopIpc.refreshWorkspace(profileId ?? null);
        setSnapshot(next);
        await refreshProfiles();
        if (activeSessionRef.current) {
          void queryClient.invalidateQueries({ queryKey: qk.hub });
        }
      } catch (err) {
        showDesktopToast(`刷新设备状态失败：${String(err)}`, "err");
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
    showDesktopToast(clean, "err");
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
      openingWorkspaceRef.current = true;
      setOpeningWorkspace(true);

      let bridgeMeta: {
        profileId: string;
        runtimeId: string | null;
        generation: number;
        mode: BridgeRouteMode;
        apiBaseUrl: string;
      };

      try {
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
      } finally {
        if (seq === openSeqRef.current) {
          openingWorkspaceRef.current = false;
          setOpeningWorkspace(false);
          setAutoOpenVersion((v) => v + 1);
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

      if (req.preserveDraftText !== undefined) {
        if (targetTaskId === null) {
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
        } else if (req.preserveDraftText) {
          useDraftStore.getState().patchDraft(targetTaskId, { text: req.preserveDraftText });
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

      autoOpenTriedRef.current.clear();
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

  // Clear auto-open retry suppression whenever a device transitions offline so it can auto-open once back online.
  useEffect(() => {
    for (const pid of Array.from(autoOpenTriedRef.current)) {
      const src = sources.find((s) => s.profileId === pid);
      if (!src || src.status !== "online" || src.stale) {
        autoOpenTriedRef.current.delete(pid);
      }
    }
  }, [sources]);

  // Automatically open the first online device workspace on startup or after leaving/deleting the active device.
  useEffect(() => {
    if (!bootstrapped || activeSession || settingsOpen || activeView !== "workspace" || openingWorkspaceRef.current) {
      return;
    }
    const candidate = sources.find(
      (s) => s.status === "online" && !s.stale && !autoOpenTriedRef.current.has(s.profileId),
    );
    if (!candidate) return;
    const defaultProjectId = pickDefaultDeviceProjectId(candidate);
    const resolvedTarget =
      defaultProjectId === GENERAL_WORKSPACE_ID
        ? (resolveGeneralChatTargetSource(
            sources.filter((s) => !autoOpenTriedRef.current.has(s.profileId)),
            defaultGeneralProfileIdRef.current,
          ) ?? candidate)
        : candidate;
    autoOpenTriedRef.current.add(resolvedTarget.profileId);
    setAutoOpenVersion((v) => v + 1);
    void executeOpenDeviceWorkspace({
      profileId: resolvedTarget.profileId,
      mode: "local",
      projectId: defaultProjectId,
      taskId: null,
    });
  }, [activeSession, activeView, bootstrapped, executeOpenDeviceWorkspace, settingsOpen, sources]);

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
        if (targetProjectId === GENERAL_WORKSPACE_ID) {
          const generalTarget = resolveGeneralChatTargetSource(
            allSources,
            defaultGeneralProfileIdRef.current,
          );
          if (generalTarget) {
            openDeviceWorkspace({
              profileId: generalTarget.profileId,
              mode: "local",
              projectId: GENERAL_WORKSPACE_ID,
              taskId: null,
              afterOpen: "focus-composer",
            });
            return;
          }
        }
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
      const defaultProjId = pickDefaultDeviceProjectId(firstOnline);
      const targetSource =
        defaultProjId === GENERAL_WORKSPACE_ID
          ? (resolveGeneralChatTargetSource(allSources, defaultGeneralProfileIdRef.current) ??
            firstOnline)
          : firstOnline;
      openDeviceWorkspace({
        profileId: targetSource.profileId,
        mode: "local",
        projectId: defaultProjId,
        taskId: null,
        afterOpen: "focus-composer",
      });
      return;
    }
    if (allSources.length === 0) {
      if (profilesRef.current.length === 0) {
        setOobState({ state: "bootstrapping", message: "正在启动本机 Mangosteen 服务…" });
        void desktopIpc.bootstrapLocalOob().catch((err) => {
          setOobState({ state: "error", message: String(err) });
        });
      } else {
        openSettings("connections");
        showDesktopToast("暂无已加入工作空间的设备，请先加入或添加设备。", "warn");
      }
    } else {
      void refreshWorkspace(null);
      showDesktopToast("暂无在线设备，正在尝试重新连接…", "info");
    }
  }, [openDeviceWorkspace, openSettings, refreshWorkspace]);

  const handleNewGeneralChat = useCallback(() => {
    const targetSource = resolveGeneralChatTargetSource(
      sourcesRef.current,
      defaultGeneralProfileIdRef.current,
    );
    if (!targetSource) {
      openSettings("connections");
      showDesktopToast("暂无在线设备，请先连接设备后再开始通用对话。", "warn");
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
          setActiveView("workspace");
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
              : embeddedGlobalSettingsSection === "workspace"
                ? "projects"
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
      showDesktopToast("请在 Mangosteen Desktop 客户端内打开此页面。", "warn");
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

    let receivedLiveOobEvent = false;
    let oobEventSeq = 0;

    const unsubs = [
      listenTauri("desktop:workspace-changed", scheduleWorkspaceRefresh),
      listenTauri<{ state?: "bootstrapping" | "ready" | "error"; message?: string | null }>(
        "desktop:oob-state",
        (payload) => {
          if (!payload?.state) return;
          receivedLiveOobEvent = true;
          const seq = ++oobEventSeq;
          if (payload.state === "ready") {
            void Promise.all([
              loadSnapshotRef.current(),
              refreshProfilesRef.current(),
            ]).finally(() => {
              if (seq === oobEventSeq) {
                setOobState({ state: "ready", message: payload.message ?? null });
              }
            });
          } else {
            setOobState({ state: payload.state, message: payload.message ?? null });
          }
        },
      ),
      listenTauri<{ profileId: string; attentionCount: number; title?: string; body?: string }>(
        "desktop:automation-updated",
        ({ profileId, attentionCount, title, body }) => {
          setAutomationCounts((counts) => counts[profileId] === attentionCount ? counts : { ...counts, [profileId]: attentionCount });
          if (title && document.hasFocus()) {
            const device = sourcesRef.current.find((source) => source.profileId === profileId);
            showDesktopToast(device ? `${device.name} · ${title}` : title, "info", {
              description: body,
            });
          }
        },
      ),
      listenTauri<NavigatePayload>("desktop:navigate", (payload) => {
        applyNavigatePayloadRef.current(payload);
      }),
      listenTauri<DeeplinkNotice>("desktop:deeplink-notice", (notice) => {
        if (!notice?.message) return;
        showDesktopToast(notice.message, notice.kind === "identity_mismatch" ? "err" : "warn");
      }),
      listenTauri<{ line?: string; profileId?: string | null }>("desktop:provision-log", (payload) => {
        const line = payload?.line;
        if (typeof line !== "string" || !line) return;
        const scopedProfileId =
          typeof payload?.profileId === "string" && payload.profileId.trim()
            ? payload.profileId.trim()
            : null;
        const target = activeLogTargetRef.current;

        // If the backend tagged this log line with a specific profileId, ALWAYS route to that
        // device (or its open modal) so concurrent operations on multiple devices never cross-talk.
        if (scopedProfileId) {
          if (target.kind === "modal" && target.profileId === scopedProfileId) {
            setModalLogs((prev) => [...prev, line]);
            return;
          }
          setDeviceOps((prev) => {
            const cur = prev.get(scopedProfileId);
            if (cur) {
              const next = new Map(prev);
              next.set(scopedProfileId, { ...cur, logs: [...cur.logs, line] });
              return next;
            }
            return prev;
          });
          return;
        }

        // Unscoped events belong to global add/migrate operations (`manageLog`) — never let a
        // concurrent per-device upgrade hijack them into an unrelated device card.
        if (target.kind === "modal") {
          setModalLogs((prev) => [...prev, line]);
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
          openSettingsRef.current("general");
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
        if (info.oobState?.state && !receivedLiveOobEvent) {
          setOobState({
            state: info.oobState.state,
            message: info.oobState.message ?? null,
          });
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
      if (notice?.message) {
        showDesktopToast(notice.message, notice.kind === "identity_mismatch" ? "err" : "warn");
      }
      if (pendingNav) {
        applyNavigatePayloadRef.current(pendingNav);
      }
      setBootstrapped(true);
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

  const handleUpgradeDevice = useCallback(
    async (profileId: string, fromSettings: boolean) => {
      if (inFlightUpgrades.has(profileId)) return;
      const source = sources.find((s) => s.profileId === profileId);
      const prof = profiles.find((p) => p.id === profileId);
      const displayName = source?.name || prof?.name || profileId;

      const isLocalBundled = prof?.kind === "local_windows" || prof?.kind === "local_mac";
      const runningTitle = isLocalBundled
        ? `正在检查/同步「${displayName}」本机服务…`
        : `正在升级「${displayName}」服务…`;

      // Per-device upgrade logs are always routed by backend `profileId`, so never touch
      // `activeLogTargetRef` (avoiding interference with concurrent global migrations/modals).
      void fromSettings;
      setInFlightUpgrades((prev) => new Set(prev).add(profileId));
      setDeviceOps((prev) => {
        const next = new Map(prev);
        next.set(profileId, {
          kind: "upgrade",
          status: "running",
          title: runningTitle,
          logs: [],
        });
        return next;
      });

      try {
        const res = await desktopIpc.upgradeDeviceRuntime(profileId);
        if (Array.isArray(res?.profiles)) setProfiles(res.profiles);
        if (res?.snapshot) setSnapshot(res.snapshot);
        const summary = formatProvisionSummary(
          res,
          isLocalBundled ? `「${displayName}」本机服务检查完成` : `「${displayName}」服务升级完成`,
        );
        const resLogs = Array.isArray(res?.provision?.logs) ? res.provision.logs : [];

        showDesktopToast(summary.title, "ok");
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
      } catch (err) {
        const classified = classifyMigrationError(err);
        showDesktopToast(`${classified.headline}：${classified.hint}`, "err");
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
      } finally {
        setInFlightUpgrades((prev) => {
          const next = new Set(prev);
          next.delete(profileId);
          return next;
        });
      }
    },
    [inFlightUpgrades, profiles, sources],
  );

  const handleToggleWslKeepalive = useCallback(
    async (profileId: string, enabled: boolean) => {
      if (inFlightKeepalive.has(profileId)) return;
      setInFlightKeepalive((prev) => new Set(prev).add(profileId));
      try {
        const res = await desktopIpc.setWslKeepalive(profileId, enabled);
        showDesktopToast(
          enabled
            ? `已开启「登录后保持此 WSL 在线」${res?.keepaliveStatus?.taskName ? `（${res.keepaliveStatus.taskName}）` : ""}`
            : "已关闭「登录后保持此 WSL 在线」并移除登录任务。",
          "ok",
        );
        await loadSnapshot();
        await refreshProfiles();
      } catch (err) {
        showDesktopToast(`切换 WSL 保活失败：${String(err)}`, "err");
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
        showDesktopToast(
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
          showDesktopToast(`${nextEnabled ? "开启" : "关闭"}共享失败：${classified.headline}`, "err");
        }
      } finally {
        setInFlightMobileExport((prev) => {
          const next = new Set(prev);
          next.delete(source.profileId);
          return next;
        });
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
      showDesktopToast(msg, "ok");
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
      setBusyProfileId(profileId);
      try {
        const res = await desktopIpc.joinWorkspace(profileId);
        if (Array.isArray(res?.profiles)) setProfiles(res.profiles);
        if (res?.snapshot) setSnapshot(res.snapshot);
        showDesktopToast(`已将「${res?.profile?.name || profileId}」加入工作空间。`, "ok");
      } catch (err) {
        showDesktopToast(String(err), "err");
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
        setActiveView("workspace");
      }
      showDesktopToast("已将该设备移出工作空间。", "ok");
    } catch (err) {
      showDesktopToast(String(err), "err");
    } finally {
      setBusyProfileId(null);
    }
  }, []);

  const handleRebindProfile = useCallback(async (profileId: string) => {
    const res = await desktopIpc.rebindRuntime(profileId);
    if (Array.isArray(res?.profiles)) setProfiles(res.profiles);
    if (res?.snapshot) setSnapshot(res.snapshot);
    showDesktopToast(`已重新绑定「${res?.profile?.name || profileId}」的设备身份。`, "ok");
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
        setActiveView("workspace");
      }
      await loadSnapshot();
      showDesktopToast(`已删除连接「${targetName}」。`, "ok");
    },
    [loadSnapshot, profiles],
  );

  const handleMigrateDevice = useCallback(
    async (input: MigrateDeviceRuntimeInput, targetLabel: string) => {
      openSettings("connections");
      setDialogBusy(true);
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
        showDesktopToast(`${classified.headline}：${classified.hint}`, "err");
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
      showDesktopToast(
        `已连接 WSL2（${input.distro}）${input.joinWorkspace ? "并加入工作空间" : ""}。`,
        "ok",
      );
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
        showDesktopToast("本机服务部署完成并已保存配置。", "ok");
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
          showDesktopToast(`已保存 SSH 连接「${input.name}」。`, "ok");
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
          showDesktopToast(
            probe.supportsScopeLocal === false
              ? "已保存为旧版本服务配置，请点击「一键升级」或打开原聚合视图。"
              : `已保存配置「${input.name}」。`,
            probe.supportsScopeLocal === false ? "warn" : "ok",
          );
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
          showDesktopToast(`已保存配置「${input.name}」。`, "ok");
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
      showDesktopToast(String(err), "err");
    }
  }, []);

  const handleSaveShortcut = useCallback(async (shortcut: string) => {
    try {
      const saved = await desktopIpc.setQuickbarShortcut(shortcut);
      setQuickBarShortcut(saved);
      showDesktopToast(`全局快速派发快捷键已更新为 ${saved}`, "ok");
    } catch (err) {
      showDesktopToast(String(err), "err");
    }
  }, []);

  const handleShowSettingsFeedback = useCallback(
    (text: string, tone: StatusTone) => {
      showDesktopToast(text, tone);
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
        ...(input.defaultGeneralProfileId !== undefined
          ? {
              defaultGeneralProfileId: res.preferences.defaultGeneralProfileId ?? null,
            }
          : {}),
      }));
      const isOnlyDefaultGeneralUpdate =
        input.defaultGeneralProfileId !== undefined &&
        input.notificationsEnabled === undefined &&
        input.outputLanguage === undefined &&
        input.webhookEnabled === undefined &&
        input.webhookUrl === undefined &&
        input.publicBaseUrl === undefined;
      if (isOnlyDefaultGeneralUpdate) {
        showDesktopToast("默认通用对话设备已更新。", "ok");
      } else if (
        input.notificationsEnabled !== undefined &&
        input.outputLanguage === undefined &&
        input.webhookEnabled === undefined
      ) {
        showDesktopToast(
          res.preferences.notificationsEnabled
            ? "已开启桌面原生系统提醒。"
            : "已关闭桌面原生系统提醒。",
          "ok",
        );
      } else if (res.sync.failedProfiles.length > 0) {
        showDesktopToast(
          `应用设置已保存（已同步 ${res.sync.syncedCount} 台设备，同步失败：${res.sync.failedProfiles.join("、")}）`,
          "warn",
        );
      } else if (res.sync.syncedCount > 0) {
        showDesktopToast(
          `应用设置已保存，并自动同步至 ${res.sync.syncedCount} 台在线设备。`,
          "ok",
        );
      } else {
        showDesktopToast("应用设置已保存，设备上线后将自动同步。", "ok");
      }
    } catch (err) {
      showDesktopToast(String(err), "err");
    }
  }, []);

  const handleTestWebhook = useCallback(
    async (args: { webhookUrl: string; publicBaseUrl?: string }) => {
      try {
        await desktopIpc.testWebhook(args);
        showDesktopToast("测试推送已发送成功。", "ok");
      } catch (err) {
        showDesktopToast(String(err), "err");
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

    const defaultGeneralSource = resolveGeneralChatTargetSource(
      sources,
      appPreferences.defaultGeneralProfileId,
    );

    return {
      activeProfileId: activeSession?.profileId ?? null,
      activeProfileName: activeSession?.deviceName ?? null,
      defaultGeneralProfileId: defaultGeneralSource?.profileId ?? null,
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
      onPromoteTask: async (input) => {
        const curSession = activeSessionRef.current;
        if (!curSession) {
          throw new Error("当前没有活跃设备会话，无法执行转入项目。");
        }
        const sourceProfileId = curSession.profileId;
        const sourceObj = sourcesRef.current.find((s) => s.profileId === sourceProfileId);
        const targetObj = sourcesRef.current.find((s) => s.profileId === input.targetProfileId);
        if (!targetObj || targetObj.status !== "online" || targetObj.stale) {
          throw new Error("目标设备当前离线，请待设备上线后再转入。");
        }
        const sourceBaseUrl =
          curSession.apiBaseUrl ||
          (sourceObj ? await resolveDeviceApiBaseUrl(sourceObj) : "");
        if (!sourceBaseUrl) {
          throw new Error("未获取到源设备的本地桥接地址。");
        }
        const targetBaseUrl =
          sourceProfileId === input.targetProfileId
            ? sourceBaseUrl
            : await resolveDeviceApiBaseUrl(targetObj);

        const res = await promoteGeneralTaskAcrossDevices({
          sourceProfileId,
          sourceBaseUrl,
          sourceGeneration: curSession.generation,
          sourceTaskId: input.sourceTaskId,
          targetProfileId: input.targetProfileId,
          targetProfileName: targetObj.name,
          targetBaseUrl,
          targetGeneration:
            sourceProfileId === input.targetProfileId
              ? curSession.generation
              : targetObj.generation,
          targetProjectId: input.targetProjectId,
          targetProjectName: input.targetProjectName,
          title: input.title,
          useWorktree: input.useWorktree,
          closeSource: input.closeSource,
          initialPrompt: input.initialPrompt,
        });
        void refreshWorkspace(null);
        return res;
      },
      onOpenCrossDeviceTask: ({
        profileId,
        projectId,
        taskId,
        preserveDraftText,
        bypassUnsavedGuard,
      }) => {
        openDeviceWorkspace({
          profileId,
          mode: "local",
          projectId,
          taskId,
          ...(preserveDraftText ? { preserveDraftText } : {}),
          ...(bypassUnsavedGuard ? { bypassUnsavedGuard: true } : {}),
        });
      },
    };
  }, [
    activeHub,
    activeSession?.deviceName,
    activeSession?.profileId,
    appPreferences.defaultGeneralProfileId,
    openDeviceWorkspace,
    refreshWorkspace,
    sources,
  ]);

  const openDefaultAddDevice = useCallback(() => {
    setAddDialogState({
      open: true,
      tab:
        envInfo?.platform === "windows"
          ? profiles.some((p) => p.kind === "local_windows")
            ? "wsl"
            : "local"
          : "ssh",
    });
  }, [envInfo?.platform, profiles]);

  const handleTriggerLocalOob = useCallback((message = "正在启动本机 Mangosteen 服务…") => {
    setOobState({ state: "bootstrapping", message });
    void desktopIpc.bootstrapLocalOob().catch((err) => {
      setOobState({ state: "error", message: String(err) });
    });
  }, []);

  const hasUntriedOnlineSource = sources.some(
    (s) => s.status === "online" && !s.stale && !autoOpenTriedRef.current.has(s.profileId),
  );
  const workspaceFallback = resolveWorkspaceFallbackState({
    bootstrapped,
    oobState,
    profiles,
    sources,
    unjoinedProfiles,
    openingWorkspace,
    hasUntriedOnlineSource,
  });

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
        onBrandClick={handleNewTask}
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
          onSelectAutomations={() => openAutomations(null)}
          automationAttention={sources.reduce((count, source) =>
            count + (source.status === "online" ? automationCounts[source.profileId] ?? 0 : 0), 0)}
          onOpenSettings={(sec) => {
            if (settingsOpen && (!sec || sec === settingsSection)) {
              closeSettings();
            } else {
              openSettings(sec ?? "general");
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
                onShowFeedback={handleShowSettingsFeedback}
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
                onAddProjectForDevice={(profileId) =>
                  openDeviceWorkspace({
                    profileId,
                    mode: "local",
                    afterOpen: "add-project",
                  })
                }
                onOpenProjectSettings={(source, projectId) =>
                  openDeviceWorkspace({
                    profileId: source.profileId,
                    mode: "local",
                    projectId,
                    taskId: null,
                    afterOpen: "project-settings",
                  })
                }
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
                onUpgradeDevice={(id) => void handleUpgradeDevice(id, false)}
                upgradingProfileIds={inFlightUpgrades}
                deviceOps={deviceOps}
                onRefreshDevice={(id) => void refreshWorkspace(id)}
              />
            ) : (
              <div
                data-testid="desktop-oob-status"
                data-workspace-state={workspaceFallback.kind}
                className="flex h-full w-full flex-col items-center justify-center gap-4 px-6 text-center"
              >
                {workspaceFallback.kind === "error" ? (
                  <>
                    <div className="text-sm font-semibold text-foreground">
                      本机 Mangosteen 服务未能就绪
                    </div>
                    <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                      {workspaceFallback.message}
                    </p>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button
                        size="sm"
                        variant="default"
                        onClick={() => handleTriggerLocalOob("正在重新启动本机 Mangosteen 服务…")}
                      >
                        重试启动本机服务
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={openDefaultAddDevice}
                      >
                        添加设备
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => openSettings("connections")}
                      >
                        设备管理
                      </Button>
                    </div>
                  </>
                ) : workspaceFallback.kind === "bootstrapping" ? (
                  <>
                    <div className="size-6 animate-spin rounded-full border-2 border-border border-t-brand motion-reduce:animate-none" />
                    <div className="text-sm font-medium text-foreground">
                      {workspaceFallback.message}
                    </div>
                    {!workspaceFallback.isConnectingDevices && (
                      <p className="max-w-sm text-xs text-muted-foreground">
                        首次启动会自动启动本机服务并接入工作空间，无需手动配置。
                      </p>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => openSettings("connections")}
                    >
                      设备管理
                    </Button>
                  </>
                ) : workspaceFallback.kind === "offline" ? (
                  <>
                    <div className="space-y-1">
                      <div className="text-sm font-semibold text-foreground">
                        {workspaceFallback.hasOnlineOpenFailure
                          ? "无法打开设备工作空间"
                          : "工作空间设备当前离线"}
                      </div>
                      <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                        {workspaceFallback.hasOnlineOpenFailure
                          ? "设备在线但未能建立本地工作区连接，请重试打开或检查设备配置。"
                          : "已加入工作空间的设备均未在线，请确认目标设备已启动后重试连接。"}
                      </p>
                    </div>
                    <div className="w-full max-w-md divide-y divide-border rounded-xl border border-border bg-card text-left">
                      {workspaceFallback.sources.slice(0, 5).map((src) => {
                        const statusMeta = connectionStatusMeta(src.status);
                        const matchedProfile = profiles.find((p) => p.id === src.profileId) ?? null;
                        const statusDotClass =
                          statusMeta.tone === "ok"
                            ? "bg-[var(--status-success-raw)]"
                            : statusMeta.tone === "warn"
                              ? "bg-[var(--status-warning-raw)]"
                              : statusMeta.tone === "err"
                                ? "bg-[var(--status-danger-raw)]"
                                : "bg-muted-foreground/40";
                        return (
                          <div
                            key={src.profileId}
                            data-testid={`workspace-offline-device-${src.profileId}`}
                            className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className={`size-2 shrink-0 rounded-full ${statusDotClass}`} />
                                <span className="truncate text-sm font-medium text-foreground">
                                  {src.name}
                                </span>
                                <span className="shrink-0 text-xs text-muted-foreground">
                                  {statusMeta.label}
                                </span>
                              </div>
                              {src.error && (
                                <p className="mt-0.5 truncate pl-4 text-xs text-muted-foreground" title={src.error}>
                                  {src.error}
                                </p>
                              )}
                            </div>
                            {src.status === "online" && !src.stale ? (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => handleOpenWorkbench(src, "local")}
                              >
                                打开
                              </Button>
                            ) : src.status === "auth_required" && matchedProfile ? (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => setEditProfile(matchedProfile)}
                              >
                                更新密码
                              </Button>
                            ) : src.status === "identity_mismatch" ? (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() => openSettings("connections")}
                              >
                                去处理
                              </Button>
                            ) : (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={refreshing}
                                onClick={() => void refreshWorkspace(src.profileId)}
                              >
                                重连
                              </Button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button
                        size="sm"
                        variant="default"
                        disabled={refreshing}
                        onClick={() => void refreshWorkspace(null)}
                      >
                        {refreshing ? "正在重连…" : "重新连接"}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={openDefaultAddDevice}
                      >
                        添加设备
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => openSettings("connections")}
                      >
                        设备管理
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="space-y-1">
                      <div className="text-sm font-semibold text-foreground">
                        {workspaceFallback.unjoinedProfiles.length > 0
                          ? "暂无已加入工作空间的设备"
                          : "工作空间暂无设备"}
                      </div>
                      <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                        {workspaceFallback.unjoinedProfiles.length > 0
                          ? "选择下方已保存的设备加入工作空间，或添加一台新设备。"
                          : "启动本机 Hub 服务或添加远程设备即可开始工作。"}
                      </p>
                    </div>
                    {workspaceFallback.unjoinedProfiles.length > 0 && (
                      <div className="w-full max-w-md divide-y divide-border rounded-xl border border-border bg-card text-left">
                        {workspaceFallback.unjoinedProfiles.slice(0, 5).map((prof) => (
                          <div
                            key={prof.id}
                            data-testid={`workspace-empty-unjoined-${prof.id}`}
                            className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-medium text-foreground">
                                {prof.name}
                              </div>
                              <div className="truncate text-xs text-muted-foreground">
                                {getProfileSubtitle(prof)}
                              </div>
                            </div>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busyProfileId === prof.id}
                              onClick={() => void handleJoinProfile(prof.id)}
                            >
                              {busyProfileId === prof.id ? "加入中…" : "加入工作空间"}
                            </Button>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {!workspaceFallback.hasProfiles && (
                        <Button
                          size="sm"
                          variant="default"
                          onClick={() => handleTriggerLocalOob()}
                        >
                          启动本机服务
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant={workspaceFallback.hasProfiles ? "default" : "outline"}
                        onClick={openDefaultAddDevice}
                      >
                        添加设备
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => openSettings("connections")}
                      >
                        设备管理
                      </Button>
                    </div>
                  </>
                )}
              </div>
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
