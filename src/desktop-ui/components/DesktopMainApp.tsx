import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { desktopIpc, hasTauriIpc, isWindowFullscreen, listenTauri } from "../ipc.ts";
import { useDesktopTheme } from "../hooks/useDesktopTheme.ts";
import {
  classifyMigrationError,
  formatAnswerOutcome,
  formatProvisionSummary,
  isInsecurePlaintextLanUrl,
  isMobileExportConfigured,
  makeElicitationKey,
  mergeOnlineWorkspaceInbox,
  parseHashRoute,
  type MainViewTab,
  type SettingsSection,
} from "../logic.ts";
import type {
  ConnectWslProfileInput,
  DeeplinkNotice,
  DesktopEnvironmentInfo,
  DesktopInfo,
  DesktopUpdateCheckResult,
  HubProfileView,
  MigrateDeviceRuntimeInput,
  SetMobileExportInput,
  WorkspaceElicitationItem,
  WorkspaceProjectSummary,
  WorkspaceSnapshot,
  WorkspaceSourceSnapshot,
} from "../types.ts";
import { AddDeviceDialog, type AddDeviceTab } from "./AddDeviceDialog.tsx";
import { AppTopBar } from "./AppTopBar.tsx";
import { DesktopSidebar } from "./DesktopSidebar.tsx";
import { DevicesView, type DeviceOpProgress } from "./DevicesView.tsx";
import { EditDeviceDialog } from "./EditDeviceDialog.tsx";
import { InboxView, type InboxFilterMode, type WorkspaceBannerState } from "./InboxView.tsx";
import { MobileExportDialog } from "./MobileExportDialog.tsx";
import {
  SettingsCanvas,
  type ManageLogState,
  type SettingsFeedback,
} from "./SettingsCanvas.tsx";

type ActiveLogTarget =
  | { kind: "manage" }
  | { kind: "device"; profileId: string }
  | { kind: "modal"; profileId: string };

const OVERVIEW_STATE_KEY = "mgs.desktop.overview.state.v2";

interface PersistedOverviewState {
  activeTab: MainViewTab;
  sidebarOpen: boolean;
  inboxFilter: InboxFilterMode;
}

function readPersistedOverviewState(): PersistedOverviewState {
  try {
    const raw = window.sessionStorage.getItem(OVERVIEW_STATE_KEY);
    if (!raw) return { activeTab: "inbox", sidebarOpen: true, inboxFilter: "all" };
    const parsed = JSON.parse(raw) as Partial<PersistedOverviewState>;
    return {
      activeTab: parsed.activeTab === "devices" ? "devices" : "inbox",
      sidebarOpen: typeof parsed.sidebarOpen === "boolean" ? parsed.sidebarOpen : true,
      inboxFilter:
        parsed.inboxFilter === "attention" || parsed.inboxFilter === "running"
          ? parsed.inboxFilter
          : "all",
    };
  } catch {
    return { activeTab: "inbox", sidebarOpen: true, inboxFilter: "all" };
  }
}

export function DesktopMainApp() {
  const { mode: themeMode, setMode: setThemeMode } = useDesktopTheme();

  // Shell navigation state (persisted across desktop_open_overview reloads)
  const initialOverview = useMemo(() => readPersistedOverviewState(), []);
  const [sidebarOpen, setSidebarOpen] = useState(initialOverview.sidebarOpen);
  const [activeTab, setActiveTab] = useState<MainViewTab>(initialOverview.activeTab);
  const [inboxFilter, setInboxFilter] = useState<InboxFilterMode>(initialOverview.inboxFilter);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("connections");
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Domain state from Tauri IPC
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [envInfo, setEnvInfo] = useState<DesktopEnvironmentInfo | null>(null);
  const [profiles, setProfiles] = useState<HubProfileView[]>([]);
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [deeplinkNotice, setDeeplinkNotice] = useState<DeeplinkNotice | null>(null);
  const [closeToTray, setCloseToTray] = useState(true);
  const [quickBarShortcut, setQuickBarShortcut] = useState("CommandOrControl+Shift+M");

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

  // Update check state
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<DesktopUpdateCheckResult | null>(null);

  const activeLogTargetRef = useRef<ActiveLogTarget>({ kind: "manage" });
  const prevSettingsTriggerRef = useRef<HTMLElement | null>(null);
  const snapshotInFlightRef = useRef(false);
  const snapshotPendingRef = useRef(false);
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;

  useEffect(() => {
    try {
      window.sessionStorage.setItem(
        OVERVIEW_STATE_KEY,
        JSON.stringify({ activeTab, sidebarOpen, inboxFilter }),
      );
    } catch {
      // Ignore restricted sessionStorage
    }
  }, [activeTab, sidebarOpen, inboxFilter]);

  const sources = snapshot?.sources ?? [];
  const unjoinedProfiles = useMemo(
    () => snapshot?.unjoinedProfiles ?? profiles.filter((p) => !p.includeInWorkspace),
    [snapshot, profiles],
  );
  const mergedInbox = useMemo(() => mergeOnlineWorkspaceInbox(snapshot), [snapshot]);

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
      if (!settingsOpenRef.current && document.activeElement instanceof HTMLElement) {
        prevSettingsTriggerRef.current = document.activeElement;
      }
      setSettingsSection(section);
      setSettingsOpen(true);
      syncHash(true, section);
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
        currentVersion: desktopInfo?.version || "1.1.0",
        updateAvailable: false,
        error: `检查桌面端更新失败：${String(err)}`,
      });
    } finally {
      setCheckingUpdate(false);
    }
  }, [checkingUpdate, desktopInfo?.version]);

  const handleCheckUpdateRef = useRef(handleCheckUpdate);
  handleCheckUpdateRef.current = handleCheckUpdate;
  const openSettingsRef = useRef(openSettings);
  openSettingsRef.current = openSettings;
  const loadSnapshotRef = useRef(loadSnapshot);
  loadSnapshotRef.current = loadSnapshot;
  const refreshProfilesRef = useRef(refreshProfiles);
  refreshProfilesRef.current = refreshProfiles;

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
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // Tauri IPC event listeners + one-time bootstrap (strictly mount-only, never re-runs on state changes)
  useEffect(() => {
    if (!hasTauriIpc()) {
      setWorkspaceBanner({
        text: "请在 Mangosteen Desktop 客户端内打开此页面。",
        tone: "warn",
      });
      return;
    }

    const unsubs = [
      listenTauri("desktop:workspace-changed", () => {
        void loadSnapshotRef.current();
        void refreshProfilesRef.current();
      }),
      listenTauri<DeeplinkNotice>("desktop:deeplink-notice", (notice) => {
        if (!notice) return;
        setDeeplinkNotice(notice);
        setSettingsOpen(false);
        setActiveTab("inbox");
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
        if (payload?.action === "check-update") {
          openSettingsRef.current("about");
          void handleCheckUpdateRef.current();
        } else if (payload?.action === "open-settings") {
          openSettingsRef.current("general");
        } else if (payload?.action === "new-task") {
          void desktopIpc.openQuickbar().catch(() => {});
        }
      }),
    ];

    void Promise.all([
      desktopIpc.getInfo().catch(() => null),
      desktopIpc.listProfiles().catch(() => []),
      desktopIpc.takeOverviewNotice().catch(() => null),
      isWindowFullscreen(),
    ]).then(([info, profs, notice, fs]) => {
      if (info) {
        setDesktopInfo(info);
        setCloseToTray(Boolean(info.closeToTray));
        if (info.quickBarShortcut) setQuickBarShortcut(info.quickBarShortcut);
        if (info.platform) {
          document.documentElement.dataset.desktopOs = info.platform;
        }
      }
      setIsFullscreen(fs);
      setProfiles(Array.isArray(profs) ? profs : []);
      if (notice) setDeeplinkNotice(notice);
    });

    void loadSnapshotRef.current();
    void desktopIpc
      .detectEnvironment()
      .then((env) => setEnvInfo(env))
      .catch(() => {});

    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, []);

  // ========================================================================
  // Actions
  // ========================================================================

  const handleOpenTask = useCallback(
    async (target: {
      profileId: string;
      runtimeId?: string | null;
      projectId?: string | null;
      taskId?: string | null;
    }) => {
      try {
        await desktopIpc.focusTask(target);
      } catch (err) {
        setWorkspaceBanner({ text: String(err), tone: "err" });
      }
    },
    [],
  );

  const handleOpenProject = useCallback(
    (source: WorkspaceSourceSnapshot, project: WorkspaceProjectSummary) => {
      void handleOpenTask({
        profileId: source.profileId,
        runtimeId: project.runtimeId ?? source.runtimeId ?? null,
        projectId: project.id,
        taskId: null,
      });
    },
    [handleOpenTask],
  );

  const handleOpenWorkbench = useCallback(
    async (
      target: { profileId?: string; id?: string; runtimeId?: string | null },
      mode: "local" | "aggregated" = "local",
    ) => {
      const profileId = target.profileId ?? target.id;
      if (!profileId) return;
      try {
        await desktopIpc.openWorkspace({
          route: "/",
          profileId,
          runtimeId: target.runtimeId ?? null,
          mode,
        });
      } catch (err) {
        if (settingsOpen) setSettingsFeedback({ text: String(err), tone: "err" });
        else setWorkspaceBanner({ text: String(err), tone: "err" });
      }
    },
    [settingsOpen],
  );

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
      try {
        const res = await desktopIpc.setWslKeepalive(profileId, enabled);
        setWorkspaceBanner({
          text: enabled
            ? `已开启「登录后保持此 WSL 在线」${res?.keepaliveStatus?.taskName ? `（${res.keepaliveStatus.taskName}）` : ""}`
            : "已关闭「登录后保持此 WSL 在线」并移除登录任务。",
          tone: "ok",
        });
        await loadSnapshot();
        await refreshProfiles();
      } catch (err) {
        setWorkspaceBanner({ text: `切换 WSL 保活失败：${String(err)}`, tone: "err" });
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
        setWorkspaceBanner({
          text: nextEnabled
            ? `已开启「${source.name}」共享到手机入口${res?.mobileExportStatus?.nodeId ? `（节点 ${res.mobileExportStatus.nodeId}）` : ""}。`
            : `已关闭「${source.name}」共享到手机入口（已保留凭据，下次可一键重新开启）。`,
          tone: "ok",
        });
      } catch (err) {
        const classified = classifyMigrationError(err);
        if (nextEnabled && (classified.isMissingClientConfig || classified.isInsecureLanBlock)) {
          setModalLogs([]);
          setMobileExportModal({
            source,
            notice: `${classified.headline}：${classified.hint}`,
          });
        } else {
          setWorkspaceBanner({
            text: `${nextEnabled ? "开启" : "关闭"}共享失败：${classified.headline}`,
            tone: "err",
          });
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

  return (
    <div
      data-sidebar-open={sidebarOpen ? "true" : "false"}
      className="flex h-dvh w-screen flex-col overflow-hidden bg-[var(--surface-navigator)] text-foreground"
    >
      {/* Ultra-Calm 40px TopBar */}
      <AppTopBar
        platform={desktopInfo?.platform || "linux"}
        isFullscreen={isFullscreen}
        sidebarOpen={sidebarOpen}
        quickBarShortcut={quickBarShortcut}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        onOpenQuickbar={() => void desktopIpc.openQuickbar().catch(() => {})}
        onBrandClick={() => {
          setSettingsOpen(false);
          syncHash(false, settingsSection);
          setActiveTab("inbox");
        }}
      />

      {/* Persistent Left Sidebar + Right Joined Paper Card */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <DesktopSidebar
          open={sidebarOpen}
          activeTab={activeTab}
          settingsOpen={settingsOpen}
          sources={sources}
          unjoinedProfiles={unjoinedProfiles}
          attentionCount={mergedInbox.attentionCount}
          refreshing={refreshing}
          themeMode={themeMode}
          onSetThemeMode={setThemeMode}
          onOpenQuickbar={() => void desktopIpc.openQuickbar().catch(() => {})}
          onSelectTab={(tab) => {
            setSettingsOpen(false);
            syncHash(false, settingsSection);
            setActiveTab(tab);
          }}
          onOpenSettings={(sec) => {
            if (settingsOpen && (!sec || sec === settingsSection)) {
              closeSettings();
            } else {
              openSettings(sec ?? "connections");
            }
          }}
          onOpenAddDevice={() =>
            setAddDialogState({
              open: true,
              tab: envInfo?.platform === "windows" ? "wsl" : "ssh",
            })
          }
          onRefreshAll={() => void refreshWorkspace(null)}
          onOpenDeviceWorkbench={(s) => void handleOpenWorkbench(s, "local")}
          onOpenProject={handleOpenProject}
        />

        {/* Right Joined Paper Card (exact Craft-Agent style via .mangosteen-workspace-desktop) */}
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
              themeMode={themeMode}
              onSetThemeMode={setThemeMode}
              closeToTray={closeToTray}
              onToggleCloseToTray={(enabled) => void handleToggleCloseToTray(enabled)}
              quickBarShortcut={quickBarShortcut}
              onSaveShortcut={handleSaveShortcut}
              feedback={settingsFeedback}
              onDismissFeedback={() => setSettingsFeedback(null)}
              manageLog={manageLog}
              onDismissManageLog={() => setManageLog(null)}
              inFlightUpgrades={inFlightUpgrades}
              busyProfileId={busyProfileId}
              onOpenAddDevice={(preset) =>
                setAddDialogState({
                  open: true,
                  tab: preset?.tab ?? (envInfo?.platform === "windows" ? "wsl" : "ssh"),
                  distro: preset?.distro,
                })
              }
              onEditProfile={(p) => setEditProfile(p)}
              onJoinProfile={(id) => void handleJoinProfile(id)}
              onLeaveProfile={(id) => void handleLeaveProfile(id)}
              onUpgradeProfile={(id) => void handleUpgradeDevice(id, true)}
              onRebindProfile={handleRebindProfile}
              onDeleteProfile={handleDeleteProfile}
              onOpenWorkbench={(p, mode) => void handleOpenWorkbench(p, mode)}
              onReconnectProfile={(id) => void refreshWorkspace(id)}
              onConfigureMobileExport={(s) => {
                setModalLogs([]);
                setMobileExportModal({ source: s });
              }}
              checkingUpdate={checkingUpdate}
              updateResult={updateResult}
              onCheckUpdate={() => void handleCheckUpdate()}
              onOpenExternalUrl={(url) => void desktopIpc.openExternalUrl(url).catch(() => {})}
            />
          ) : activeTab === "devices" ? (
            <DevicesView
              sources={sources}
              unjoinedProfiles={unjoinedProfiles}
              banner={workspaceBanner}
              onDismissBanner={() => setWorkspaceBanner(null)}
              refreshing={refreshing}
              inFlightUpgrades={inFlightUpgrades}
              inFlightKeepalive={inFlightKeepalive}
              inFlightMobileExport={inFlightMobileExport}
              deviceOps={deviceOps}
              onDismissDeviceOp={(profileId) =>
                setDeviceOps((prev) => {
                  const next = new Map(prev);
                  next.delete(profileId);
                  return next;
                })
              }
              onRefreshAll={() => void refreshWorkspace(null)}
              onRefreshDevice={(profileId) => void refreshWorkspace(profileId)}
              onOpenAddDevice={() =>
                setAddDialogState({
                  open: true,
                  tab: envInfo?.platform === "windows" ? "wsl" : "ssh",
                })
              }
              onOpenWorkbench={(s, mode) => void handleOpenWorkbench(s, mode)}
              onUpgradeDevice={(id) => void handleUpgradeDevice(id, false)}
              onToggleMobileExport={(s, enabled) => void handleToggleMobileExport(s, enabled)}
              onConfigureMobileExport={(s) => {
                setModalLogs([]);
                setMobileExportModal({ source: s });
              }}
              onToggleWslKeepalive={(id, enabled) => void handleToggleWslKeepalive(id, enabled)}
              onOpenSettingsConnections={() => openSettings("connections")}
              onJoinUnjoined={(id) => void handleJoinProfile(id)}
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
              onOpenTask={(target) => void handleOpenTask(target)}
              onAnswerElicitation={(el, action, content) =>
                void handleAnswerElicitation(el, action, content)
              }
              onRefreshAll={() => void refreshWorkspace(null)}
              onOpenDevices={() => setActiveTab("devices")}
              onOpenSettingsConnections={() => openSettings("connections")}
              onOpenAddDevice={() =>
                setAddDialogState({
                  open: true,
                  tab: envInfo?.platform === "windows" ? "wsl" : "ssh",
                })
              }
              onOpenQuickbar={() => void desktopIpc.openQuickbar().catch(() => {})}
            />
          )}
        </main>
      </div>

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
