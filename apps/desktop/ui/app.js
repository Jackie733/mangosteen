(() => {
  const tauri = window.__TAURI__;
  const invoke = tauri?.core?.invoke;
  const listen = tauri?.event?.listen;
  const winApi = tauri?.window?.getCurrentWindow?.();
  const ui = window.MgsDesktopUI;

  const OVERVIEW_STATE_KEY = "mgs.desktop.overview.state.v1";

  const $ = (id) => document.getElementById(id);

  // Titlebar
  const titlebar = $("titlebar");
  const versionBadge = $("app-version");
  const modeBtnWorkspace = $("mode-btn-workspace");
  const modeBtnManage = $("mode-btn-manage");
  const btnOpenQuickbar = $("btn-open-quickbar");
  const btnRefreshWorkspace = $("btn-refresh-workspace");
  const btnThemeToggle = $("btn-theme-toggle");
  const btnCheckDesktopUpdate = $("btn-check-desktop-update");

  // Top-level Views
  const workspaceView = $("workspace-view");
  const manageView = $("manage-view");

  // Workspace Sidebar
  const navInbox = $("nav-inbox");
  const navProjects = $("nav-projects");
  const navDevices = $("nav-devices");
  const navCountInbox = $("nav-count-inbox");
  const navCountProjects = $("nav-count-projects");
  const navCountDevices = $("nav-count-devices");
  const btnSidebarClearFilter = $("btn-sidebar-clear-filter");
  const sidebarDeviceList = $("sidebar-device-list");
  const sidebarUnjoinedHint = $("sidebar-unjoined-hint");
  const sidebarUnjoinedText = $("sidebar-unjoined-text");
  const btnSidebarUnjoinedManage = $("btn-sidebar-unjoined-manage");
  const btnSidebarManage = $("btn-sidebar-manage");

  // Workspace Stage
  const wsPaperScroll = $("ws-paper-scroll");
  const wsBanner = $("ws-banner");
  const wsBannerText = $("ws-banner-text");
  const wsBannerActions = $("ws-banner-actions");
  const wsDeeplinkBanner = $("ws-deeplink-banner");
  const wsDeeplinkText = $("ws-deeplink-text");
  const wsDeeplinkCandidates = $("ws-deeplink-candidates");
  const btnDismissDeeplink = $("btn-dismiss-deeplink");
  const wsUnreachableStrip = $("ws-unreachable-strip");
  const wsUnreachableSummary = $("ws-unreachable-summary");
  const wsUnreachableDetail = $("ws-unreachable-detail");
  const btnUnreachableRetry = $("btn-unreachable-retry");
  const btnUnreachableView = $("btn-unreachable-view");

  // Empty Onboarding
  const wsEmptyOnboarding = $("ws-empty-onboarding");
  const ctaConnectWsl = $("cta-connect-wsl");
  const ctaConnectWslTitle = $("cta-connect-wsl-title");
  const ctaConnectWslDesc = $("cta-connect-wsl-desc");
  const ctaAddSsh = $("cta-add-ssh");
  const ctaAddExisting = $("cta-add-existing");
  const wsOnboardingLegacy = $("ws-onboarding-legacy");
  const wsOnboardingLegacyList = $("ws-onboarding-legacy-list");

  // Inbox Panel
  const wsPanelInbox = $("ws-panel-inbox");
  const inboxSummary = $("inbox-summary");
  const inboxDeviceChip = $("inbox-device-chip");
  const inboxDeviceChipLabel = $("inbox-device-chip-label");
  const btnClearInboxDevice = $("btn-clear-inbox-device");
  const btnInboxQuickDispatch = $("btn-inbox-quick-dispatch");
  const inboxFilterPills = Array.from(document.querySelectorAll("[data-inbox-filter]"));
  const inboxCntAll = $("inbox-cnt-all");
  const inboxCntAttention = $("inbox-cnt-attention");
  const inboxCntRunning = $("inbox-cnt-running");
  const inboxCntChecks = $("inbox-cnt-checks");
  const inboxCntDeliver = $("inbox-cnt-deliver");
  const inboxSearchInput = $("inbox-search");
  const inboxBody = $("inbox-body");

  // Projects Panel
  const wsPanelProjects = $("ws-panel-projects");
  const projectsSummary = $("projects-summary");
  const projectsDeviceChip = $("projects-device-chip");
  const projectsDeviceChipLabel = $("projects-device-chip-label");
  const btnClearProjectsDevice = $("btn-clear-projects-device");
  const projectsSearchInput = $("projects-search");
  const btnProjectsQuickDispatch = $("btn-projects-quick-dispatch");
  const projectsBody = $("projects-body");

  // Devices Panel
  const wsPanelDevices = $("ws-panel-devices");
  const devicesSummary = $("devices-summary");
  const btnDevicesRefreshAll = $("btn-devices-refresh-all");
  const btnDevicesAdd = $("btn-devices-add");
  const devicesBody = $("devices-body");
  const devicesUnjoinedSection = $("devices-unjoined-section");
  const devicesUnjoinedList = $("devices-unjoined-list");

  // Connection Management (#manage)
  const btnBackWorkspace = $("btn-back-workspace");
  const statusBanner = $("status-banner");
  const statusBannerText = $("status-banner-text");
  const profileList = $("profile-list");
  const chkCloseToTray = $("chk-close-to-tray");
  const fieldQuickShortcut = $("field-quickbar-shortcut");
  const btnSaveShortcut = $("btn-save-shortcut");

  // Quickstart
  const quickstartTitle = $("quickstart-title");
  const quickstartBadge = $("quickstart-badge");
  const quickstartDesc = $("quickstart-desc");
  const wslDistroSelect = $("wsl-distro-select");
  const btnConnectWslOffline = $("btn-connect-wsl-offline");
  const btnQuickstart = $("btn-quickstart");

  // Provisioning log
  const logPanel = $("provision-log-panel");
  const logBody = $("provision-log-body");
  const btnClearLog = $("btn-clear-log");

  // Manage Form Tabs
  const tabWsl = $("tab-wsl");
  const tabSsh = $("tab-ssh");
  const tabManual = $("tab-manual");
  const wslForm = $("wsl-form");
  const wslFormTitle = $("wsl-form-title");
  const wslFieldDistro = $("wsl-field-distro");
  const wslDistroDatalist = $("wsl-distro-datalist");
  const wslFieldName = $("wsl-field-name");
  const wslFieldPort = $("wsl-field-port");
  const wslChkJoin = $("wsl-chk-join");
  const btnWslDeploy = $("btn-wsl-deploy");
  const btnWslConnect = $("btn-wsl-connect");

  const sshForm = $("ssh-form");
  const sshHostChips = $("ssh-host-chips");
  const sshFieldTarget = $("ssh-field-target");
  const sshFieldName = $("ssh-field-name");
  const sshFieldPort = $("ssh-field-port");
  const sshChkTunnel = $("ssh-chk-tunnel");
  const btnSshConnectExisting = $("btn-ssh-connect-existing");
  const btnSshDeploy = $("btn-ssh-deploy");

  const form = $("profile-form");
  const formTitle = $("form-title");
  const fieldId = $("field-id");
  const fieldName = $("field-name");
  const fieldUrl = $("field-url");
  const fieldPassword = $("field-password");
  const fieldChkJoin = $("field-chk-join");
  const passwordLabel = $("password-label");
  const btnTest = $("btn-test");
  const btnReset = $("btn-reset");
  const btnSave = $("btn-save");

  // Application State
  let desktopInfo = null;
  let envInfo = null;
  let profiles = [];
  let workspaceSnapshot = null;
  let deeplinkNotice = null;
  let editingOriginalUrl = "";
  let busy = false;
  let snapshotInFlight = false;
  let snapshotPending = false;
  let hasRestoredOverviewState = false;
  const inFlightElicits = new Set();
  const inFlightKeepalive = new Set();
  const pendingRebindConfirmIds = new Set();

  // Persisted Workspace Home View State (restored on desktop_open_overview)
  let viewMode = "workspace"; // "workspace" | "manage"
  let manageTab = "wsl"; // "wsl" | "ssh" | "manual"
  let overviewState = {
    wsTab: "inbox", // "inbox" | "projects" | "devices"
    inboxFilter: "all",
    selectedDeviceId: "",
    inboxSearch: "",
    projectsSearch: "",
    scrollTop: 0,
    focusKey: "",
  };

  function loadOverviewState() {
    try {
      const raw = window.sessionStorage.getItem(OVERVIEW_STATE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (["inbox", "projects", "devices"].includes(parsed.wsTab)) {
          overviewState.wsTab = parsed.wsTab;
        }
        if (["all", "needs_attention", "running", "checks_failed", "ready_to_deliver"].includes(parsed.inboxFilter)) {
          overviewState.inboxFilter = parsed.inboxFilter;
        }
        if (typeof parsed.selectedDeviceId === "string") {
          overviewState.selectedDeviceId = parsed.selectedDeviceId;
        }
        if (typeof parsed.inboxSearch === "string") {
          overviewState.inboxSearch = parsed.inboxSearch;
        }
        if (typeof parsed.projectsSearch === "string") {
          overviewState.projectsSearch = parsed.projectsSearch;
        }
        if (Number.isFinite(parsed.scrollTop) && parsed.scrollTop >= 0) {
          overviewState.scrollTop = parsed.scrollTop;
        }
        if (typeof parsed.focusKey === "string") {
          overviewState.focusKey = parsed.focusKey;
        }
      }
    } catch {
      // Ignore storage read errors.
    }
  }

  function saveOverviewState() {
    try {
      if (wsPaperScroll) {
        overviewState.scrollTop = wsPaperScroll.scrollTop;
      }
      window.sessionStorage.setItem(OVERVIEW_STATE_KEY, JSON.stringify(overviewState));
    } catch {
      // Ignore storage write errors.
    }
  }

  function restoreScrollAndFocus() {
    if (hasRestoredOverviewState || viewMode !== "workspace") return;
    hasRestoredOverviewState = true;
    requestAnimationFrame(() => {
      if (wsPaperScroll && overviewState.scrollTop > 0) {
        wsPaperScroll.scrollTop = overviewState.scrollTop;
      }
      if (overviewState.focusKey) {
        const target = document.querySelector(`[data-focus-key="${CSS.escape(overviewState.focusKey)}"]`);
        if (target && typeof target.focus === "function" && !target.closest("[hidden]")) {
          target.focus({ preventScroll: true });
        }
      }
    });
  }

  // Theme Button Sync
  function syncThemeButton() {
    const mode = ui.theme.getMode();
    btnThemeToggle.textContent = `主题：${ui.theme.getLabel(mode)}`;
  }

  syncThemeButton();
  ui.theme.subscribe(syncThemeButton);
  btnThemeToggle.onclick = () => {
    ui.theme.cycleMode();
    syncThemeButton();
  };

  // Banners
  function setWorkspaceBanner(text, tone = "", actions = []) {
    if (!text) {
      wsBanner.hidden = true;
      wsBannerText.textContent = "";
      wsBannerActions.innerHTML = "";
      return;
    }
    wsBanner.hidden = false;
    wsBanner.className = `status-banner${tone ? ` ${tone}` : ""}`;
    wsBannerText.textContent = text;
    wsBannerActions.innerHTML = "";
    for (const act of actions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `btn btn-xs${act.primary ? " btn-primary" : ""}`;
      btn.textContent = act.label;
      btn.onclick = act.onClick;
      wsBannerActions.appendChild(btn);
    }
    const close = document.createElement("button");
    close.type = "button";
    close.className = "btn btn-xs btn-ghost";
    close.textContent = "关闭";
    close.onclick = () => setWorkspaceBanner("");
    wsBannerActions.appendChild(close);
  }

  function setManageStatus(text, tone = "") {
    if (!text) {
      statusBanner.hidden = true;
      statusBannerText.textContent = "";
      return;
    }
    statusBanner.hidden = false;
    statusBanner.className = `status-banner${tone ? ` ${tone}` : ""}`;
    statusBannerText.textContent = text;
  }

  function renderDeeplinkNotice() {
    if (!deeplinkNotice) {
      wsDeeplinkBanner.hidden = true;
      wsDeeplinkText.textContent = "";
      wsDeeplinkCandidates.innerHTML = "";
      return;
    }
    wsDeeplinkBanner.hidden = false;
    wsDeeplinkBanner.className = `status-banner ${deeplinkNotice.kind === "identity_mismatch" ? "err" : "warn"}`;
    wsDeeplinkText.textContent = deeplinkNotice.message || "无法直接打开深链，请选择目标设备或检查设备状态。";
    wsDeeplinkCandidates.innerHTML = "";

    const candidates = Array.isArray(deeplinkNotice.candidates) ? deeplinkNotice.candidates : [];
    for (const c of candidates) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-xs btn-primary";
      const projLabel = c.projectId === "__general__" ? "通用对话" : c.projectId;
      btn.textContent = `在 ${c.profileName} 打开 ${projLabel}${c.taskId ? ` / ${c.taskId}` : ""}`;
      btn.onclick = () => {
        deeplinkNotice = null;
        renderDeeplinkNotice();
        void openTaskDetail(c);
      };
      wsDeeplinkCandidates.appendChild(btn);
    }

    if (deeplinkNotice.kind === "identity_mismatch") {
      const rebindNav = document.createElement("button");
      rebindNav.type = "button";
      rebindNav.className = "btn btn-xs btn-danger";
      rebindNav.textContent = "前往连接管理重新绑定";
      rebindNav.onclick = () => setViewMode("manage");
      wsDeeplinkCandidates.appendChild(rebindNav);
    } else if (deeplinkNotice.kind === "offline") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "btn btn-xs";
      retry.textContent = "刷新设备状态";
      retry.onclick = () => void refreshAllSources();
      wsDeeplinkCandidates.appendChild(retry);
    }
  }

  function appendLog(line) {
    if (!line) return;
    logPanel.hidden = false;
    logBody.textContent += (logBody.textContent ? "\n" : "") + line;
    logBody.scrollTop = logBody.scrollHeight;
  }

  function resetLog() {
    logBody.textContent = "";
    logPanel.hidden = false;
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    btnQuickstart.disabled = nextBusy;
    btnConnectWslOffline.disabled = nextBusy;
    btnWslDeploy.disabled = nextBusy;
    btnWslConnect.disabled = nextBusy;
    btnSshConnectExisting.disabled = nextBusy;
    btnSshDeploy.disabled = nextBusy;
    btnSave.disabled = nextBusy;
    btnTest.disabled = nextBusy;
  }

  // View Switching: Workspace Home (default) vs #manage
  function setViewMode(nextMode, options = {}) {
    viewMode = nextMode === "manage" ? "manage" : "workspace";
    const isManage = viewMode === "manage";
    workspaceView.hidden = isManage;
    manageView.hidden = !isManage;
    modeBtnWorkspace.classList.toggle("active", !isManage);
    modeBtnManage.classList.toggle("active", isManage);
    modeBtnWorkspace.setAttribute("aria-selected", String(!isManage));
    modeBtnManage.setAttribute("aria-selected", String(isManage));

    if (!options.fromHash) {
      const desiredHash = isManage ? "#manage" : "";
      if (window.location.hash !== desiredHash) {
        try {
          window.history.replaceState(null, "", desiredHash || window.location.pathname + window.location.search);
        } catch {
          window.location.hash = desiredHash;
        }
      }
    }

    if (isManage) {
      renderProfiles();
      if (options.manageTab) switchManageTab(options.manageTab);
    } else {
      renderWorkspace();
    }
  }

  function switchManageTab(tab) {
    manageTab = tab === "ssh" || tab === "manual" ? tab : "wsl";
    tabWsl.classList.toggle("active", manageTab === "wsl");
    tabSsh.classList.toggle("active", manageTab === "ssh");
    tabManual.classList.toggle("active", manageTab === "manual");
    tabWsl.setAttribute("aria-selected", String(manageTab === "wsl"));
    tabSsh.setAttribute("aria-selected", String(manageTab === "ssh"));
    tabManual.setAttribute("aria-selected", String(manageTab === "manual"));
    wslForm.hidden = manageTab !== "wsl";
    sshForm.hidden = manageTab !== "ssh";
    form.hidden = manageTab !== "manual";
  }

  function setWsTab(tab) {
    if (!["inbox", "projects", "devices"].includes(tab)) return;
    overviewState.wsTab = tab;
    overviewState.scrollTop = 0;
    if (wsPaperScroll) wsPaperScroll.scrollTop = 0;
    saveOverviewState();
    renderWorkspace();
  }

  // ========================================================================
  // Workspace Actions (Structured Identity IPC Calls)
  // ========================================================================

  async function openTaskDetail(target) {
    if (!invoke) return;
    saveOverviewState();
    try {
      await invoke("desktop_focus_task", {
        profileId: target.profileId || null,
        runtimeId: target.runtimeId ?? null,
        projectId: target.projectId || null,
        taskId: target.taskId || null,
      });
    } catch (err) {
      setWorkspaceBanner(String(err), "err");
    }
  }

  async function openDeviceWorkspace(profileId, runtimeId, mode = "local", route = "/") {
    if (!invoke) return;
    saveOverviewState();
    try {
      await invoke("desktop_open_workspace", {
        route,
        profileId,
        runtimeId: runtimeId ?? null,
        mode,
      });
    } catch (err) {
      if (viewMode === "manage") setManageStatus(String(err), "err");
      else setWorkspaceBanner(String(err), "err");
    }
  }

  async function refreshAllSources(profileId = null) {
    if (!invoke) return;
    btnRefreshWorkspace.disabled = true;
    btnDevicesRefreshAll.disabled = true;
    try {
      workspaceSnapshot = await invoke("desktop_refresh_workspace", {
        profileId: profileId || null,
      });
      profiles = await invoke("desktop_list_profiles").catch(() => profiles);
      renderWorkspace();
      if (viewMode === "manage") renderProfiles();
    } catch (err) {
      setWorkspaceBanner(`刷新设备状态失败：${String(err)}`, "err");
    } finally {
      btnRefreshWorkspace.disabled = false;
      btnDevicesRefreshAll.disabled = false;
    }
  }

  async function loadWorkspaceSnapshot() {
    if (!invoke) return;
    if (snapshotInFlight) {
      snapshotPending = true;
      return;
    }
    snapshotInFlight = true;
    try {
      workspaceSnapshot = await invoke("desktop_workspace_snapshot");
      renderWorkspace();
      restoreScrollAndFocus();
    } catch (err) {
      setWorkspaceBanner(`读取工作空间快照失败：${String(err)}`, "err");
    } finally {
      snapshotInFlight = false;
      if (snapshotPending) {
        snapshotPending = false;
        void loadWorkspaceSnapshot();
      }
    }
  }

  async function answerInlineElicitation(item, action, content, panelEl) {
    if (!invoke) return;
    const key = ui.makeElicitationKey(item);
    if (inFlightElicits.has(key)) return;
    inFlightElicits.add(key);

    const buttons = panelEl ? Array.from(panelEl.querySelectorAll("button")) : [];
    for (const b of buttons) b.disabled = true;

    try {
      const res = await invoke("desktop_tray_answer_elicitation", {
        input: {
          profileId: item.profileId,
          runtimeId: item.runtimeId ?? null,
          generation: item.generation ?? null,
          projectId: item.projectId || null,
          taskId: item.taskId || null,
          runId: item.runId,
          elicitationId: item.elicitationId,
          action,
          content: content ?? null,
        },
      });
      const outcome = ui.formatAnswerOutcome(res, null);
      if (outcome.kind === "conflict") {
        setWorkspaceBanner(outcome.bannerText, "info");
        await loadWorkspaceSnapshot();
      } else if (outcome.kind === "timeout") {
        setWorkspaceBanner(outcome.bannerText, "warn", [
          { label: "立即刷新", primary: true, onClick: () => void refreshAllSources(item.profileId) },
        ]);
      } else if (outcome.kind === "ok") {
        setWorkspaceBanner(outcome.bannerText, "ok");
        await loadWorkspaceSnapshot();
      } else {
        setWorkspaceBanner(outcome.bannerText, "err");
        await loadWorkspaceSnapshot();
      }
    } catch (err) {
      const outcome = ui.formatAnswerOutcome(null, err);
      if (outcome.kind === "conflict") {
        setWorkspaceBanner(outcome.bannerText, "info");
        await loadWorkspaceSnapshot();
      } else if (outcome.kind === "timeout") {
        setWorkspaceBanner(outcome.bannerText, "warn", [
          { label: "立即刷新", primary: true, onClick: () => void refreshAllSources(item.profileId) },
        ]);
      } else {
        setWorkspaceBanner(outcome.bannerText, "err");
      }
    } finally {
      inFlightElicits.delete(key);
      for (const b of buttons) b.disabled = false;
    }
  }

  async function toggleWslKeepalive(profileId, enabled, checkboxEl) {
    if (!invoke || inFlightKeepalive.has(profileId)) return;
    inFlightKeepalive.add(profileId);
    if (checkboxEl) checkboxEl.disabled = true;
    try {
      const res = await invoke("desktop_set_wsl_keepalive", { profileId, enabled });
      const ks = res?.keepaliveStatus;
      setWorkspaceBanner(
        enabled
          ? `已开启「登录后保持此 WSL 在线」${ks?.taskName ? `（${ks.taskName}）` : ""}`
          : "已关闭「登录后保持此 WSL 在线」并移除登录任务。",
        "ok",
      );
      inFlightKeepalive.delete(profileId);
      await loadWorkspaceSnapshot();
      profiles = await invoke("desktop_list_profiles").catch(() => profiles);
    } catch (err) {
      inFlightKeepalive.delete(profileId);
      if (checkboxEl) {
        checkboxEl.checked = !enabled;
        checkboxEl.disabled = false;
      }
      setWorkspaceBanner(`切换 WSL 保活失败：${String(err)}`, "err");
    } finally {
      inFlightKeepalive.delete(profileId);
      if (checkboxEl && checkboxEl.isConnected) checkboxEl.disabled = false;
    }
  }

  async function joinWorkspaceProfile(profileId, fromManage = false) {
    if (!invoke) return;
    const report = (msg, tone) => (fromManage ? setManageStatus(msg, tone) : setWorkspaceBanner(msg, tone));
    report("正在验证设备身份与 scope-local 能力并加入工作空间…", "info");
    try {
      const res = await invoke("desktop_join_workspace", { profileId });
      if (Array.isArray(res?.profiles)) profiles = res.profiles;
      if (res?.snapshot) workspaceSnapshot = res.snapshot;
      report(`已将「${res?.profile?.name || profileId}」加入工作空间。`, "ok");
      renderProfiles();
      renderWorkspace();
    } catch (err) {
      report(String(err), "err");
      profiles = await invoke("desktop_list_profiles").catch(() => profiles);
      renderProfiles();
      await loadWorkspaceSnapshot();
    }
  }

  async function leaveWorkspaceProfile(profileId) {
    if (!invoke) return;
    try {
      const res = await invoke("desktop_leave_workspace", { profileId });
      if (Array.isArray(res?.profiles)) profiles = res.profiles;
      if (res?.snapshot) workspaceSnapshot = res.snapshot;
      setManageStatus("已将该配置移出工作空间。", "ok");
      renderProfiles();
      renderWorkspace();
    } catch (err) {
      setManageStatus(String(err), "err");
    }
  }

  async function rebindProfileRuntime(profileId) {
    if (!invoke) return;
    setManageStatus("正在重新验证并绑定设备 runtimeId…", "info");
    try {
      const res = await invoke("desktop_rebind_runtime", { profileId });
      pendingRebindConfirmIds.delete(profileId);
      if (Array.isArray(res?.profiles)) profiles = res.profiles;
      if (res?.snapshot) workspaceSnapshot = res.snapshot;
      setManageStatus(
        `已重新绑定「${res?.profile?.name || profileId}」的身份（runtime ${ui.shortId(res?.profile?.runtimeId)}）。`,
        "ok",
      );
      renderProfiles();
      renderWorkspace();
    } catch (err) {
      setManageStatus(`重新绑定失败：${String(err)}`, "err");
    }
  }

  // ========================================================================
  // Rendering Workspace Home
  // ========================================================================

  function renderUnjoinedList(container, unjoined, fromManage) {
    container.innerHTML = "";
    for (const p of unjoined) {
      const item = document.createElement("div");
      item.className = "profile-item";

      const top = document.createElement("div");
      top.className = "profile-top";

      const meta = document.createElement("div");
      meta.className = "profile-meta";

      const nameRow = document.createElement("div");
      nameRow.className = "profile-name";
      nameRow.textContent = p.name;

      const kindText = ui.profileKindLabel(p);
      if (kindText) {
        const b = document.createElement("span");
        b.className = "badge";
        b.textContent = kindText;
        nameRow.appendChild(b);
      }

      const unjoinedBadge = document.createElement("span");
      unjoinedBadge.className = "badge badge-warn";
      unjoinedBadge.textContent = "未加入工作空间";
      nameRow.appendChild(unjoinedBadge);

      const urlRow = document.createElement("div");
      urlRow.className = "profile-url";
      urlRow.textContent =
        p.kind === "remote_ssh" && p.useSshTunnel && p.sshTarget
          ? `ssh://${p.sshTarget} → 127.0.0.1:${p.sshRemotePort || 4318}`
          : p.url;
      urlRow.title = urlRow.textContent;

      meta.appendChild(nameRow);
      meta.appendChild(urlRow);

      const actions = document.createElement("div");
      actions.className = "profile-actions";

      const joinBtn = document.createElement("button");
      joinBtn.type = "button";
      joinBtn.className = "btn btn-sm btn-primary";
      joinBtn.textContent = "加入工作空间";
      joinBtn.onclick = () => void joinWorkspaceProfile(p.id, fromManage);
      actions.appendChild(joinBtn);

      const aggBtn = document.createElement("button");
      aggBtn.type = "button";
      aggBtn.className = "btn btn-sm";
      aggBtn.textContent = "打开原聚合视图";
      aggBtn.onclick = () => void openDeviceWorkspace(p.id, p.runtimeId, "aggregated", "/");
      actions.appendChild(aggBtn);

      top.appendChild(meta);
      top.appendChild(actions);
      item.appendChild(top);
      container.appendChild(item);
    }
  }

  function renderSidebar(sources, unjoined, mergedInbox, projectRows) {
    const onlineSources = sources.filter((s) => s.status === "online" && !s.stale);
    const onlineProjectsCount = projectRows.filter((r) => !r.stale).length;

    // Nav counts
    navCountInbox.textContent = String(mergedInbox.attentionCount);
    navCountInbox.classList.toggle("has-attention", mergedInbox.attentionCount > 0);
    navCountInbox.title = `${mergedInbox.attentionCount} 项待处理 · ${mergedInbox.runningCount} 项运行中（仅统计在线设备）`;

    navCountProjects.textContent = String(onlineProjectsCount);
    navCountProjects.title = `在线项目 ${onlineProjectsCount} 个（共 ${projectRows.length} 个）`;

    navCountDevices.textContent = `${onlineSources.length}/${sources.length}`;

    // Nav active states
    const tabs = [
      [navInbox, "inbox"],
      [navProjects, "projects"],
      [navDevices, "devices"],
    ];
    for (const [el, id] of tabs) {
      const active = overviewState.wsTab === id;
      el.classList.toggle("active", active);
      el.setAttribute("aria-selected", String(active));
    }

    // Sidebar device filter clear button
    btnSidebarClearFilter.hidden = !overviewState.selectedDeviceId;

    // Sidebar device rows
    sidebarDeviceList.innerHTML = "";
    if (sources.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.style.padding = "4px 8px";
      empty.style.fontSize = "11.5px";
      empty.textContent = "暂无已加入设备";
      sidebarDeviceList.appendChild(empty);
    } else {
      for (const s of sources) {
        const row = document.createElement("button");
        row.type = "button";
        const isSelected = overviewState.selectedDeviceId === s.profileId;
        row.className = `ws-device-row${isSelected ? " active" : ""}`;
        row.dataset.focusKey = `sidebar-dev:${s.profileId}`;
        row.title = `${s.name} · ${ui.connectionStatusMeta(s.status).label}${s.error ? ` (${s.error})` : ""}`;

        const main = document.createElement("span");
        main.className = "ws-device-row-main";

        const dot = document.createElement("span");
        dot.className = `status-dot ${s.status}`;
        dot.setAttribute("aria-hidden", "true");

        const name = document.createElement("span");
        name.className = "ws-device-row-name";
        name.textContent = s.name;

        main.appendChild(dot);
        main.appendChild(name);

        const right = document.createElement("span");
        right.className = "ws-device-row-meta";

        const stMeta = ui.connectionStatusMeta(s.status);
        const stText = document.createElement("span");
        stText.className = `ws-device-row-state ${stMeta.tone}`;
        stText.textContent = stMeta.label;
        right.appendChild(stText);

        if (s.status === "online" && !s.stale) {
          const attCount = Number(s.inbox?.attentionCount ?? (s.inbox?.attention?.length || 0));
          if (attCount > 0) {
            const cnt = document.createElement("span");
            cnt.className = "ws-nav-count has-attention";
            cnt.textContent = String(attCount);
            right.appendChild(cnt);
          }
        }

        row.appendChild(main);
        row.appendChild(right);

        row.onclick = () => {
          overviewState.selectedDeviceId =
            overviewState.selectedDeviceId === s.profileId ? "" : s.profileId;
          saveOverviewState();
          renderWorkspace();
        };

        sidebarDeviceList.appendChild(row);
      }
    }

    if (unjoined.length > 0) {
      sidebarUnjoinedHint.hidden = false;
      sidebarUnjoinedText.textContent = `${unjoined.length} 个未加入配置`;
    } else {
      sidebarUnjoinedHint.hidden = true;
    }
  }

  function renderInboxCard(item, elicitations) {
    const card = document.createElement("div");
    const hasElicits = elicitations.length > 0;
    card.className = `inbox-card${hasElicits ? " has-elicitation" : ""}`;

    const meta = ui.taskStatusMeta(item.derivedStatus);
    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "inbox-card-main";
    mainBtn.dataset.focusKey = `inbox:${ui.makeTaskIdentityKey(item)}`;
    mainBtn.onclick = () => void openTaskDetail(item);

    const icon = document.createElement("span");
    icon.className = `inbox-status-icon ${item.derivedStatus}`;
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = meta.icon;

    const body = document.createElement("div");
    body.className = "inbox-card-body";

    const top = document.createElement("div");
    top.className = "inbox-card-top";

    const title = document.createElement("span");
    title.className = "inbox-card-title";
    title.textContent = item.title || item.taskId;
    title.title = item.title || item.taskId;
    top.appendChild(title);

    const stBadge = document.createElement("span");
    stBadge.className = `badge badge-${meta.tone === "muted" ? "info" : meta.tone}`;
    stBadge.textContent = hasElicits
      ? `等待确认${elicitations.length > 1 ? ` · ${elicitations.length}` : ""}`
      : meta.label;
    top.appendChild(stBadge);

    const metaRow = document.createElement("div");
    metaRow.className = "inbox-card-meta";

    // Prominent source device badge so same-named demo/task-abc123 across WSL vs Ubuntu are unmistakable.
    const devBadge = document.createElement("span");
    devBadge.className = "badge badge-device";
    devBadge.textContent = item.profileName || item.profileId;
    metaRow.appendChild(devBadge);

    const projBadge = document.createElement("span");
    projBadge.className = "badge";
    projBadge.textContent = item.isGeneral ? "通用对话" : item.projectName || item.projectId;
    metaRow.appendChild(projBadge);

    if (item.task?.branch && !item.isGeneral) {
      const branch = document.createElement("span");
      branch.className = "mono";
      branch.textContent = item.task.branch;
      metaRow.appendChild(branch);
    }

    if (item.attentionReason) {
      const reason = document.createElement("span");
      reason.textContent = `· ${item.attentionReason}`;
      metaRow.appendChild(reason);
    }

    body.appendChild(top);
    body.appendChild(metaRow);

    const right = document.createElement("div");
    right.className = "inbox-card-right";

    const stats = item.task?.diffStats;
    if (stats && (stats.additions > 0 || stats.deletions > 0)) {
      const diffEl = document.createElement("span");
      diffEl.className = "diff-stat";
      if (stats.additions > 0) {
        const add = document.createElement("span");
        add.className = "diff-add";
        add.textContent = `+${stats.additions}`;
        diffEl.appendChild(add);
      }
      if (stats.deletions > 0) {
        const del = document.createElement("span");
        del.className = "diff-del";
        del.textContent = `−${stats.deletions}`;
        diffEl.appendChild(del);
      }
      right.appendChild(diffEl);
    }

    const time = document.createElement("time");
    time.className = "time-label";
    time.textContent = ui.formatRelativeTime(item.updatedAt);
    time.title = ui.formatDateTime(item.updatedAt);
    right.appendChild(time);

    mainBtn.appendChild(icon);
    mainBtn.appendChild(body);
    mainBtn.appendChild(right);
    card.appendChild(mainBtn);

    // Inline elicitation quick reply panel (first pending elicitation)
    if (hasElicits) {
      const el = elicitations[0];
      const panel = document.createElement("div");
      panel.className = "inbox-elicit-panel";

      const msg = document.createElement("div");
      msg.className = "inbox-elicit-msg";
      msg.textContent = el.message || "AI 正在等待你的确认";

      const actRow = document.createElement("div");
      actRow.className = "inbox-elicit-actions";

      const quick = ui.extractQuickElicitationChoices(el);
      if (quick.simple && quick.kind === "confirm") {
        const okBtn = document.createElement("button");
        okBtn.type = "button";
        okBtn.className = "btn btn-sm btn-primary";
        okBtn.textContent = "批准";
        okBtn.onclick = () => void answerInlineElicitation(el, "accept", {}, panel);

        const denyBtn = document.createElement("button");
        denyBtn.type = "button";
        denyBtn.className = "btn btn-sm btn-danger";
        denyBtn.textContent = "拒绝";
        denyBtn.onclick = () => void answerInlineElicitation(el, "decline", null, panel);

        actRow.appendChild(okBtn);
        actRow.appendChild(denyBtn);
      } else if (quick.simple && quick.kind === "boolean") {
        const yesBtn = document.createElement("button");
        yesBtn.type = "button";
        yesBtn.className = "btn btn-sm btn-primary";
        yesBtn.textContent = "是";
        yesBtn.onclick = () => void answerInlineElicitation(el, "accept", { [quick.key]: true }, panel);

        const noBtn = document.createElement("button");
        noBtn.type = "button";
        noBtn.className = "btn btn-sm";
        noBtn.textContent = "否";
        noBtn.onclick = () => void answerInlineElicitation(el, "accept", { [quick.key]: false }, panel);

        actRow.appendChild(yesBtn);
        actRow.appendChild(noBtn);
      } else if (quick.simple && quick.kind === "enum") {
        for (let idx = 0; idx < quick.options.length; idx++) {
          const opt = quick.options[idx];
          const label = quick.labels?.[idx] ?? String(opt);
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "btn btn-sm";
          btn.textContent = String(label);
          btn.onclick = () => void answerInlineElicitation(el, "accept", { [quick.key]: opt }, panel);
          actRow.appendChild(btn);
        }
      }

      const detailBtn = document.createElement("button");
      detailBtn.type = "button";
      detailBtn.className = "btn btn-sm";
      detailBtn.textContent = quick.simple ? "去详情查看" : "打开任务答复";
      detailBtn.onclick = () => void openTaskDetail(item);
      actRow.appendChild(detailBtn);

      panel.appendChild(msg);
      panel.appendChild(actRow);
      card.appendChild(panel);
    }

    return card;
  }

  function renderInboxPanel(sources, mergedInbox) {
    const onlineSources = sources.filter((s) => s.status === "online" && !s.stale);
    const connectingSources = sources.filter((s) => s.status === "connecting");
    const selectedSource = overviewState.selectedDeviceId
      ? sources.find((s) => s.profileId === overviewState.selectedDeviceId)
      : null;

    inboxSummary.textContent = `${mergedInbox.attentionCount} 项待处理 · ${mergedInbox.runningCount} 项运行中 · ${onlineSources.length}/${sources.length} 台设备在线`;

    if (selectedSource) {
      inboxDeviceChip.hidden = false;
      inboxDeviceChipLabel.textContent = `仅看设备：${selectedSource.name}`;
    } else {
      inboxDeviceChip.hidden = true;
    }

    if (inboxSearchInput.value !== overviewState.inboxSearch) {
      inboxSearchInput.value = overviewState.inboxSearch;
    }

    // Filter by selected device first so pill counts match visible scope.
    const scopeAttention = selectedSource
      ? mergedInbox.attention.filter((i) => i.profileId === selectedSource.profileId)
      : mergedInbox.attention;
    const scopeRunning = selectedSource
      ? mergedInbox.running.filter((i) => i.profileId === selectedSource.profileId)
      : mergedInbox.running;

    const counts = {
      all: scopeAttention.length + scopeRunning.length,
      needs_attention: scopeAttention.filter(
        (i) => i.derivedStatus === "needs_attention" || i.derivedStatus === "review_concern",
      ).length,
      running: scopeRunning.length,
      checks_failed: scopeAttention.filter((i) => i.derivedStatus === "checks_failed").length,
      ready_to_deliver: scopeAttention.filter((i) => i.derivedStatus === "ready_to_deliver").length,
    };

    inboxCntAll.textContent = String(counts.all);
    inboxCntAttention.textContent = String(counts.needs_attention);
    inboxCntRunning.textContent = String(counts.running);
    inboxCntChecks.textContent = String(counts.checks_failed);
    inboxCntDeliver.textContent = String(counts.ready_to_deliver);

    for (const pill of inboxFilterPills) {
      const active = pill.dataset.inboxFilter === overviewState.inboxFilter;
      pill.classList.toggle("active", active);
      pill.setAttribute("aria-selected", String(active));
    }

    inboxBody.innerHTML = "";

    // Case A: Selected single device is NOT online -> clearly state Device Unreachable (not "无待处理项")!
    if (selectedSource && (selectedSource.status !== "online" || selectedSource.stale)) {
      const box = document.createElement("div");
      box.className = `empty-state ${selectedSource.status === "connecting" ? "tone-warn" : "tone-err"}`;
      const stMeta = ui.connectionStatusMeta(selectedSource.status);

      const title = document.createElement("h2");
      title.className = "empty-state-title";
      title.textContent =
        selectedSource.status === "connecting"
          ? `正在连接「${selectedSource.name}」…`
          : `设备不可达：${selectedSource.name}（${stMeta.label}）`;

      const desc = document.createElement("p");
      desc.className = "empty-state-desc";
      desc.textContent =
        selectedSource.error ||
        "该设备当前未建立在线直连，实时任务列表不可用。其他在线设备不受影响。";

      const actions = document.createElement("div");
      actions.className = "profile-actions";

      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-primary";
      retryBtn.textContent = "重试连接";
      retryBtn.onclick = () => void refreshAllSources(selectedSource.profileId);

      const devBtn = document.createElement("button");
      devBtn.type = "button";
      devBtn.className = "btn";
      devBtn.textContent = "查看设备详情";
      devBtn.onclick = () => setWsTab("devices");

      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "btn";
      clearBtn.textContent = "查看全部在线设备";
      clearBtn.onclick = () => {
        overviewState.selectedDeviceId = "";
        saveOverviewState();
        renderWorkspace();
      };

      actions.appendChild(retryBtn);
      actions.appendChild(devBtn);
      actions.appendChild(clearBtn);
      box.appendChild(title);
      box.appendChild(desc);
      box.appendChild(actions);
      inboxBody.appendChild(box);
      return;
    }

    // Case B: ZERO joined devices are online -> separate "设备不可达" from "无待处理项"!
    if (sources.length > 0 && onlineSources.length === 0) {
      const allConnecting = connectingSources.length === sources.length;
      const box = document.createElement("div");
      box.className = `empty-state ${allConnecting ? "tone-warn" : "tone-err"}`;

      const title = document.createElement("h2");
      title.className = "empty-state-title";
      title.textContent = allConnecting ? "正在连接工作空间设备…" : "设备不可达";

      const desc = document.createElement("p");
      desc.className = "empty-state-desc";
      desc.textContent = allConnecting
        ? "各设备正在并发恢复直连，任意设备上线后会立即显示其收件箱，无需等待最慢设备。"
        : sources
            .map((s) => `${s.name}（${ui.connectionStatusMeta(s.status).label}${s.error ? `: ${s.error}` : ""}）`)
            .join("；");

      const actions = document.createElement("div");
      actions.className = "profile-actions";

      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-primary";
      retryBtn.textContent = "重试全部连接";
      retryBtn.onclick = () => void refreshAllSources(null);

      const devBtn = document.createElement("button");
      devBtn.type = "button";
      devBtn.className = "btn";
      devBtn.textContent = "检查设备状态";
      devBtn.onclick = () => setWsTab("devices");

      actions.appendChild(retryBtn);
      actions.appendChild(devBtn);
      box.appendChild(title);
      box.appendChild(desc);
      box.appendChild(actions);
      inboxBody.appendChild(box);
      return;
    }

    // Apply status filter and search query.
    const q = overviewState.inboxSearch.trim().toLowerCase();
    const matchesSearch = (item) => {
      if (!q) return true;
      return (
        String(item.title || "").toLowerCase().includes(q) ||
        String(item.projectName || "").toLowerCase().includes(q) ||
        String(item.projectId || "").toLowerCase().includes(q) ||
        String(item.profileName || "").toLowerCase().includes(q) ||
        String(item.taskId || "").toLowerCase().includes(q)
      );
    };

    let visibleAttention = [];
    let visibleRunning = [];

    if (overviewState.inboxFilter === "all") {
      visibleAttention = scopeAttention.filter(matchesSearch);
      visibleRunning = scopeRunning.filter(matchesSearch);
    } else if (overviewState.inboxFilter === "running") {
      visibleRunning = scopeRunning.filter(matchesSearch);
    } else if (overviewState.inboxFilter === "needs_attention") {
      visibleAttention = scopeAttention.filter(
        (i) =>
          (i.derivedStatus === "needs_attention" || i.derivedStatus === "review_concern") &&
          matchesSearch(i),
      );
    } else {
      visibleAttention = scopeAttention.filter(
        (i) => i.derivedStatus === overviewState.inboxFilter && matchesSearch(i),
      );
    }

    // Case C: Online devices exist, zero matching items -> "无待处理项"
    if (visibleAttention.length === 0 && visibleRunning.length === 0) {
      const box = document.createElement("div");
      box.className = "empty-state";

      const isUnfiltered = overviewState.inboxFilter === "all" && !q && !selectedSource;
      const title = document.createElement("h2");
      title.className = "empty-state-title";
      title.textContent = isUnfiltered ? "无待处理项" : "当前筛选下没有匹配任务";

      const desc = document.createElement("p");
      desc.className = "empty-state-desc";
      desc.textContent = isUnfiltered
        ? "所有在线设备当前均无等待确认、检查失败、待交付或运行中的任务。"
        : "尝试清除筛选条件或搜索关键词，或使用快速派发创建新任务。";

      const actions = document.createElement("div");
      actions.className = "profile-actions";

      if (!isUnfiltered) {
        const resetBtn = document.createElement("button");
        resetBtn.type = "button";
        resetBtn.className = "btn";
        resetBtn.textContent = "清除筛选";
        resetBtn.onclick = () => {
          overviewState.inboxFilter = "all";
          overviewState.inboxSearch = "";
          overviewState.selectedDeviceId = "";
          saveOverviewState();
          renderWorkspace();
        };
        actions.appendChild(resetBtn);
      }

      const dispatchBtn = document.createElement("button");
      dispatchBtn.type = "button";
      dispatchBtn.className = "btn btn-primary";
      dispatchBtn.textContent = "快速派发任务";
      dispatchBtn.onclick = () => void invoke?.("desktop_open_quickbar");
      actions.appendChild(dispatchBtn);

      box.appendChild(title);
      box.appendChild(desc);
      box.appendChild(actions);
      inboxBody.appendChild(box);
      return;
    }

    const wrap = document.createElement("div");
    wrap.className = "section-group";
    wrap.style.gap = "16px";

    if (visibleAttention.length > 0) {
      const sec = document.createElement("div");
      sec.className = "section-group";

      const head = document.createElement("div");
      head.className = "section-heading";
      head.textContent = `待处理（${visibleAttention.length}）`;
      sec.appendChild(head);

      const list = document.createElement("div");
      list.className = "inbox-list";
      for (const item of visibleAttention) {
        const taskKey = ui.makeTaskIdentityKey(item);
        const taskElicits = mergedInbox.elicitationsByTask.get(taskKey) || [];
        list.appendChild(renderInboxCard(item, taskElicits));
      }
      sec.appendChild(list);
      wrap.appendChild(sec);
    }

    if (visibleRunning.length > 0) {
      const sec = document.createElement("div");
      sec.className = "section-group";

      const head = document.createElement("div");
      head.className = "section-heading";
      head.textContent = `运行中（${visibleRunning.length}）`;
      sec.appendChild(head);

      const list = document.createElement("div");
      list.className = "inbox-list";
      for (const item of visibleRunning) {
        const taskKey = ui.makeTaskIdentityKey(item);
        const taskElicits = mergedInbox.elicitationsByTask.get(taskKey) || [];
        list.appendChild(renderInboxCard(item, taskElicits));
      }
      sec.appendChild(list);
      wrap.appendChild(sec);
    }

    inboxBody.appendChild(wrap);
  }

  function renderProjectsPanel(sources, projectRows) {
    const selectedSource = overviewState.selectedDeviceId
      ? sources.find((s) => s.profileId === overviewState.selectedDeviceId)
      : null;

    if (selectedSource) {
      projectsDeviceChip.hidden = false;
      projectsDeviceChipLabel.textContent = `仅看设备：${selectedSource.name}`;
    } else {
      projectsDeviceChip.hidden = true;
    }

    if (projectsSearchInput.value !== overviewState.projectsSearch) {
      projectsSearchInput.value = overviewState.projectsSearch;
    }

    const q = overviewState.projectsSearch.trim().toLowerCase();
    const filtered = projectRows.filter((row) => {
      if (selectedSource && row.profileId !== selectedSource.profileId) return false;
      if (!q) return true;
      return (
        String(row.name || "").toLowerCase().includes(q) ||
        String(row.id || "").toLowerCase().includes(q) ||
        String(row.root || "").toLowerCase().includes(q) ||
        String(row.profileName || "").toLowerCase().includes(q)
      );
    });

    const onlineCount = filtered.filter((r) => !r.stale).length;
    const staleCount = filtered.length - onlineCount;
    projectsSummary.textContent = `共 ${filtered.length} 个项目（在线 ${onlineCount} 个${
      staleCount > 0 ? ` · 已过期 ${staleCount} 个，离线项目禁止写入且不计入实时统计` : " · 包含各设备独立通用对话"
    }）`;

    projectsBody.innerHTML = "";
    if (filtered.length === 0) {
      const box = document.createElement("div");
      box.className = "empty-state";
      const title = document.createElement("h2");
      title.className = "empty-state-title";
      title.textContent = q || selectedSource ? "没有匹配的项目" : "暂未发现项目";
      const desc = document.createElement("p");
      desc.className = "empty-state-desc";
      desc.textContent =
        selectedSource && selectedSource.status !== "online"
          ? `设备「${selectedSource.name}」当前不可达且尚无缓存项目列表。`
          : "在线设备的已注册项目与通用对话会自动汇总在此。";
      box.appendChild(title);
      box.appendChild(desc);
      projectsBody.appendChild(box);
      return;
    }

    const list = document.createElement("div");
    list.className = "project-list";

    for (const row of filtered) {
      const el = document.createElement("div");
      el.className = `project-row${row.stale ? " is-stale" : ""}`;

      const main = document.createElement("div");
      main.className = "project-row-main";

      const titleLine = document.createElement("div");
      titleLine.className = "project-row-title-line";

      const name = document.createElement("span");
      name.className = "project-row-name";
      name.textContent = row.name;
      titleLine.appendChild(name);

      if (row.isGeneral) {
        const genBadge = document.createElement("span");
        genBadge.className = "badge badge-brand";
        genBadge.textContent = "通用对话";
        titleLine.appendChild(genBadge);
      }

      const devBadge = document.createElement("span");
      devBadge.className = "badge badge-device";
      devBadge.textContent = row.profileName;
      titleLine.appendChild(devBadge);

      const stMeta = ui.connectionStatusMeta(row.deviceStatus);
      const stBadge = document.createElement("span");
      stBadge.className = `badge badge-${stMeta.tone === "muted" ? "info" : stMeta.tone}`;
      stBadge.textContent = stMeta.label;
      titleLine.appendChild(stBadge);

      if (row.stale) {
        const staleBadge = document.createElement("span");
        staleBadge.className = "badge badge-warn";
        staleBadge.textContent = "已过期";
        staleBadge.title = row.lastSeenAt
          ? `最近在线同步：${ui.formatDateTime(row.lastSeenAt)}；离线期间不计入实时待处理与运行数，禁止写入`
          : "设备离线，缓存数据已过期，禁止写入";
        titleLine.appendChild(staleBadge);
      }

      main.appendChild(titleLine);

      const pathLine = document.createElement("div");
      pathLine.className = "project-row-path";
      pathLine.textContent = row.root || (row.isGeneral ? `${row.profileName} · __general__` : row.id);
      pathLine.title = pathLine.textContent;
      main.appendChild(pathLine);

      const right = document.createElement("div");
      right.className = "project-row-right";

      const countsEl = document.createElement("div");
      countsEl.className = "project-counts";
      if (row.stale) {
        const note = document.createElement("span");
        note.className = "text-tertiary";
        note.textContent = "离线只读缓存";
        countsEl.appendChild(note);
      } else {
        if (row.attentionCount > 0) {
          const b = document.createElement("span");
          b.className = "badge badge-warn";
          b.textContent = `${row.attentionCount} 待处理`;
          countsEl.appendChild(b);
        }
        if (row.runningCount > 0) {
          const b = document.createElement("span");
          b.className = "badge badge-info";
          b.textContent = `${row.runningCount} 运行中`;
          countsEl.appendChild(b);
        }
        const openBadge = document.createElement("span");
        openBadge.className = "badge";
        openBadge.textContent = `${row.openCount} 开放`;
        countsEl.appendChild(openBadge);
      }
      right.appendChild(countsEl);

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-sm";
      openBtn.textContent = row.stale ? "已过期（禁写）" : "打开项目";
      openBtn.disabled = row.stale;
      openBtn.setAttribute("aria-disabled", String(row.stale));
      openBtn.dataset.focusKey = `project:${ui.makeProjectOptionKey(row)}`;
      if (row.stale) {
        openBtn.title = "设备当前离线，已过期项目禁止写入与操作";
      } else {
        openBtn.onclick = () =>
          void openTaskDetail({
            profileId: row.profileId,
            runtimeId: row.runtimeId,
            projectId: row.id,
            taskId: null,
          });
      }
      right.appendChild(openBtn);

      el.appendChild(main);
      el.appendChild(right);
      list.appendChild(el);
    }

    projectsBody.appendChild(list);
  }

  function createStatusCell(titleText, meta) {
    const cell = document.createElement("div");
    cell.className = "device-status-cell";

    const head = document.createElement("div");
    head.className = "device-status-cell-head";

    const label = document.createElement("span");
    label.className = "device-status-label";
    label.textContent = titleText;

    const val = document.createElement("span");
    val.className = `device-status-value ${meta.tone}`;
    const dot = document.createElement("span");
    dot.className = `status-dot ${meta.tone}`;
    dot.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.textContent = meta.label;
    val.appendChild(dot);
    val.appendChild(text);

    head.appendChild(label);
    head.appendChild(val);

    const detail = document.createElement("div");
    detail.className = "device-status-detail";
    detail.textContent = meta.detail;

    cell.appendChild(head);
    cell.appendChild(detail);
    return cell;
  }

  function renderDevicesPanel(sources, unjoined) {
    const onlineCount = sources.filter((s) => s.status === "online" && !s.stale).length;
    devicesSummary.textContent = `已加入 ${sources.length} 台设备（${onlineCount} 台在线）· 每台设备分别展示 4 项独立状态`;

    devicesBody.innerHTML = "";
    for (const s of sources) {
      const card = document.createElement("article");
      card.className = `device-card status-${s.status}`;
      card.setAttribute("aria-label", `设备 ${s.name}`);

      // Header
      const header = document.createElement("div");
      header.className = "device-card-header";

      const ident = document.createElement("div");
      ident.className = "device-card-ident";

      const titleRow = document.createElement("div");
      titleRow.className = "device-card-title-row";

      const name = document.createElement("span");
      name.className = "device-card-name";
      name.textContent = s.name;
      titleRow.appendChild(name);

      const kindText = ui.profileKindLabel(s);
      if (kindText) {
        const kb = document.createElement("span");
        kb.className = "badge";
        kb.textContent = kindText;
        titleRow.appendChild(kb);
      }

      if (s.runtimeId) {
        const rb = document.createElement("span");
        rb.className = "badge mono";
        rb.textContent = `runtime:${ui.shortId(s.runtimeId)}`;
        rb.title = `已绑定 runtimeId: ${s.runtimeId}`;
        titleRow.appendChild(rb);
      }

      const sub = document.createElement("div");
      sub.className = "device-card-sub";
      const routeText =
        s.kind === "remote_ssh" && s.useSshTunnel && s.sshTarget
          ? `ssh://${s.sshTarget} (${s.url})`
          : s.url;
      sub.textContent = s.bridgeUrl ? `${routeText}  ·  ${s.bridgeUrl}` : routeText;

      ident.appendChild(titleRow);
      ident.appendChild(sub);

      const actions = document.createElement("div");
      actions.className = "device-card-actions";

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-sm btn-primary";
      openBtn.textContent = "进入工作台";
      openBtn.disabled = s.status !== "online";
      openBtn.dataset.focusKey = `dev-open:${s.profileId}`;
      openBtn.onclick = () => void openDeviceWorkspace(s.profileId, s.runtimeId, "local", "/");
      actions.appendChild(openBtn);

      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-sm";
      retryBtn.textContent = "刷新";
      retryBtn.onclick = () => void refreshAllSources(s.profileId);
      actions.appendChild(retryBtn);

      const aggBtn = document.createElement("button");
      aggBtn.type = "button";
      aggBtn.className = "btn btn-sm";
      aggBtn.textContent = "打开原聚合视图";
      aggBtn.disabled = s.status === "identity_mismatch";
      aggBtn.onclick = () => void openDeviceWorkspace(s.profileId, s.runtimeId, "aggregated", "/");
      actions.appendChild(aggBtn);

      const manageBtn = document.createElement("button");
      manageBtn.type = "button";
      manageBtn.className = "btn btn-sm btn-ghost";
      manageBtn.textContent = "管理";
      manageBtn.onclick = () => setViewMode("manage");
      actions.appendChild(manageBtn);

      header.appendChild(ident);
      header.appendChild(actions);
      card.appendChild(header);

      // Actionable alert bars for identity_mismatch / auth_required / upgrade_required
      if (s.status === "identity_mismatch") {
        const alert = document.createElement("div");
        alert.className = "profile-alert err";
        const msg = document.createElement("span");
        msg.textContent = `身份冲突：已绑定 runtimeId (${ui.shortId(s.runtimeId)}) 与当前探测值 (${ui.shortId(
          s.observedRuntimeId,
        ) || "未知"}) 不一致，已阻断所有操作。`;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-xs btn-danger";
        btn.textContent = "前往重新绑定";
        btn.onclick = () => setViewMode("manage");
        alert.appendChild(msg);
        alert.appendChild(btn);
        card.appendChild(alert);
      } else if (s.status === "auth_required") {
        const alert = document.createElement("div");
        alert.className = "profile-alert warn";
        const msg = document.createElement("span");
        msg.textContent = s.error || "该设备需要访问密码认证，请在连接管理中重新填写密码。";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-xs btn-warn";
        btn.textContent = "填写访问密码";
        btn.onclick = () => {
          const prof = profiles.find((p) => p.id === s.profileId);
          setViewMode("manage", { manageTab: "manual" });
          if (prof) {
            fillForm(prof);
            setTimeout(() => fieldPassword.focus(), 30);
          }
        };
        alert.appendChild(msg);
        alert.appendChild(btn);
        card.appendChild(alert);
      } else if (s.status === "upgrade_required") {
        const alert = document.createElement("div");
        alert.className = "profile-alert warn";
        const msg = document.createElement("span");
        msg.textContent = "该服务版本较旧，未声明 scope-local 能力，不参与工作空间聚合。请升级服务或使用原聚合视图打开。";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-xs btn-warn";
        btn.textContent = "打开原聚合视图";
        btn.onclick = () => void openDeviceWorkspace(s.profileId, s.runtimeId, "aggregated", "/");
        alert.appendChild(msg);
        alert.appendChild(btn);
        card.appendChild(alert);
      }

      // 4 Independent Statuses (NEVER one green dot for everything!)
      const grid = document.createElement("div");
      grid.className = "device-status-grid";

      // 1. 本机服务
      grid.appendChild(createStatusCell("1. 本机服务", ui.localServiceMeta(s.localServiceStatus, s)));

      // 2. 桌面直连
      grid.appendChild(createStatusCell("2. 桌面直连", ui.directStatusMeta(s.directStatus, s)));

      // 3. 共享到手机入口
      grid.appendChild(createStatusCell("3. 共享到手机入口", ui.mobileExportMeta(s.mobileExportStatus)));

      // 4. 保活 (with interactive toggle for WSL)
      const kaMeta = ui.keepaliveMeta(s.keepaliveStatus, s);
      const kaCell = createStatusCell("4. 保活", kaMeta);
      if (s.kind === "local_wsl" || kaMeta.supported) {
        const toggleRow = document.createElement("div");
        toggleRow.className = "keepalive-row";

        const labelId = `keepalive-${s.profileId}`;
        const label = document.createElement("label");
        label.className = "keepalive-label";
        label.htmlFor = labelId;
        label.textContent = "登录后保持此 WSL 在线";

        const sw = document.createElement("label");
        sw.className = "toggle-switch";
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.id = labelId;
        chk.checked = Boolean(kaMeta.enabled);
        chk.disabled = !kaMeta.supported || inFlightKeepalive.has(s.profileId);
        chk.setAttribute("aria-label", `为 ${s.name} 开启登录后保持此 WSL 在线`);
        chk.onchange = () => void toggleWslKeepalive(s.profileId, chk.checked, chk);

        const track = document.createElement("span");
        track.className = "toggle-track";
        track.setAttribute("aria-hidden", "true");

        sw.appendChild(chk);
        sw.appendChild(track);
        toggleRow.appendChild(label);
        toggleRow.appendChild(sw);
        kaCell.appendChild(toggleRow);
      }
      grid.appendChild(kaCell);

      card.appendChild(grid);
      devicesBody.appendChild(card);
    }

    if (unjoined.length > 0) {
      devicesUnjoinedSection.hidden = false;
      renderUnjoinedList(devicesUnjoinedList, unjoined, false);
    } else {
      devicesUnjoinedSection.hidden = true;
    }
  }

  function renderWorkspace() {
    const snap = workspaceSnapshot || {
      sources: [],
      unjoinedProfiles: profiles.filter((p) => !p.includeInWorkspace),
    };
    const sources = Array.isArray(snap.sources) ? snap.sources : [];
    const unjoined = Array.isArray(snap.unjoinedProfiles) ? snap.unjoinedProfiles : [];

    // Clear stale selected device filter if that profile was removed.
    if (
      overviewState.selectedDeviceId &&
      !sources.some((s) => s.profileId === overviewState.selectedDeviceId)
    ) {
      overviewState.selectedDeviceId = "";
    }

    const mergedInbox = ui.mergeOnlineWorkspaceInbox(snap);
    const projectRows = ui.buildWorkspaceProjectRows(snap);

    renderSidebar(sources, unjoined, mergedInbox, projectRows);
    renderDeeplinkNotice();

    // Empty onboarding when zero joined devices
    if (sources.length === 0) {
      wsUnreachableStrip.hidden = true;
      wsEmptyOnboarding.hidden = false;
      wsPanelInbox.hidden = true;
      wsPanelProjects.hidden = true;
      wsPanelDevices.hidden = true;

      if (unjoined.length > 0) {
        wsOnboardingLegacy.hidden = false;
        renderUnjoinedList(wsOnboardingLegacyList, unjoined, false);
      } else {
        wsOnboardingLegacy.hidden = true;
      }
      return;
    }

    wsEmptyOnboarding.hidden = true;

    // Non-blocking unreachable strip when SOME devices are online and SOME are not.
    const onlineSources = sources.filter((s) => s.status === "online" && !s.stale);
    const unreachableSources = sources.filter(
      (s) => (s.status !== "online" || s.stale) && s.status !== "connecting",
    );
    if (onlineSources.length > 0 && unreachableSources.length > 0 && overviewState.wsTab !== "devices") {
      wsUnreachableStrip.hidden = false;
      wsUnreachableSummary.textContent = `${unreachableSources.length} 台设备不可达：`;
      wsUnreachableDetail.textContent = unreachableSources
        .map((s) => `${s.name}（${ui.connectionStatusMeta(s.status).label}）`)
        .join("、");
    } else {
      wsUnreachableStrip.hidden = true;
    }

    wsPanelInbox.hidden = overviewState.wsTab !== "inbox";
    wsPanelProjects.hidden = overviewState.wsTab !== "projects";
    wsPanelDevices.hidden = overviewState.wsTab !== "devices";

    if (overviewState.wsTab === "inbox") {
      renderInboxPanel(sources, mergedInbox);
    } else if (overviewState.wsTab === "projects") {
      renderProjectsPanel(sources, projectRows);
    } else {
      renderDevicesPanel(sources, unjoined);
    }
  }

  // ========================================================================
  // Connection Management (#manage) Rendering & Handlers
  // ========================================================================

  function resetForm() {
    fieldId.value = "";
    fieldName.value = "";
    fieldUrl.value = "";
    fieldPassword.value = "";
    fieldChkJoin.checked = true;
    editingOriginalUrl = "";
    formTitle.textContent = "添加已有服务";
    passwordLabel.textContent = "访问密码（局域网服务需填写，保存在系统钥匙串）";
  }

  function fillForm(profile) {
    fieldId.value = profile.id;
    fieldName.value = profile.name;
    fieldUrl.value = profile.url;
    fieldPassword.value = "";
    fieldChkJoin.checked = Boolean(profile.includeInWorkspace);
    editingOriginalUrl = profile.url || "";
    formTitle.textContent = `编辑「${profile.name}」`;
    passwordLabel.textContent = profile.hasPassword
      ? "访问密码（已保存在系统钥匙串，留空则不修改；更改地址后需重新填写）"
      : "访问密码（局域网服务需填写，本机回环可留空）";
  }

  fieldUrl.addEventListener("input", () => {
    if (!fieldId.value || !editingOriginalUrl) return;
    const nextUrl = fieldUrl.value.trim().replace(/\/+$/, "");
    const origUrl = editingOriginalUrl.trim().replace(/\/+$/, "");
    if (nextUrl && nextUrl !== origUrl) {
      passwordLabel.textContent = "访问密码（地址已变更，不会沿用旧密码；如新服务需密码请填写）";
    }
  });

  function renderProfiles() {
    profileList.innerHTML = "";
    if (profiles.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.textContent = "尚无已保存的连接配置，请在右侧添加。";
      profileList.appendChild(empty);
      return;
    }

    for (const p of profiles) {
      const isMismatch = p.connectionStatus === "identity_mismatch";
      const item = document.createElement("div");
      item.className = `profile-item${p.isActive ? " active" : ""}${isMismatch ? " mismatch" : ""}`;

      const top = document.createElement("div");
      top.className = "profile-top";

      const meta = document.createElement("div");
      meta.className = "profile-meta";

      const nameRow = document.createElement("div");
      nameRow.className = "profile-name";
      nameRow.textContent = p.name;

      const kindTagText = ui.profileKindLabel(p);
      if (kindTagText) {
        const kindTag = document.createElement("span");
        kindTag.className = "badge";
        kindTag.textContent = kindTagText;
        nameRow.appendChild(kindTag);
      }

      const joinTag = document.createElement("span");
      joinTag.className = `badge ${p.includeInWorkspace ? "badge-brand" : "badge-warn"}`;
      joinTag.textContent = p.includeInWorkspace ? "已加入工作空间" : "未加入（旧配置）";
      nameRow.appendChild(joinTag);

      if (p.connectionStatus && p.connectionStatus !== "idle") {
        const stMeta = ui.connectionStatusMeta(p.connectionStatus);
        const stTag = document.createElement("span");
        stTag.className = `badge badge-${stMeta.tone === "muted" ? "info" : stMeta.tone}`;
        stTag.textContent = stMeta.label;
        nameRow.appendChild(stTag);
      }

      if (p.runtimeId) {
        const rtTag = document.createElement("span");
        rtTag.className = "badge mono";
        rtTag.textContent = ui.shortId(p.runtimeId);
        rtTag.title = `runtimeId: ${p.runtimeId}`;
        nameRow.appendChild(rtTag);
      }

      if (p.hasPassword) {
        const keyTag = document.createElement("span");
        keyTag.className = "badge";
        keyTag.textContent = "已存密钥";
        nameRow.appendChild(keyTag);
      }

      const urlRow = document.createElement("div");
      urlRow.className = "profile-url";
      const subtitle =
        p.kind === "remote_ssh" && p.useSshTunnel && p.sshTarget
          ? `ssh://${p.sshTarget} → 127.0.0.1:${p.sshRemotePort || 4318}`
          : p.url;
      urlRow.textContent = subtitle;
      urlRow.title = subtitle;

      meta.appendChild(nameRow);
      meta.appendChild(urlRow);
      top.appendChild(meta);
      item.appendChild(top);

      // Explicit Rebind alert on identity_mismatch
      if (isMismatch) {
        const alert = document.createElement("div");
        alert.className = "profile-alert err";

        const msg = document.createElement("span");
        msg.textContent = `身份冲突：已绑定 ${ui.shortId(p.runtimeId)}，当前探测到 ${
          ui.shortId(p.observedRuntimeId) || "不同身份"
        }。已阻断操作，确认安全后可显式重新绑定。`;
        alert.appendChild(msg);

        const rebindActs = document.createElement("div");
        rebindActs.className = "profile-actions";
        if (pendingRebindConfirmIds.has(p.id)) {
          const confirmBtn = document.createElement("button");
          confirmBtn.type = "button";
          confirmBtn.className = "btn btn-xs btn-danger";
          confirmBtn.textContent = "确认重新绑定";
          confirmBtn.onclick = () => void rebindProfileRuntime(p.id);

          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "btn btn-xs";
          cancelBtn.textContent = "取消";
          cancelBtn.onclick = () => {
            pendingRebindConfirmIds.delete(p.id);
            renderProfiles();
          };
          rebindActs.appendChild(confirmBtn);
          rebindActs.appendChild(cancelBtn);
        } else {
          const rebindBtn = document.createElement("button");
          rebindBtn.type = "button";
          rebindBtn.className = "btn btn-xs btn-danger";
          rebindBtn.textContent = "重新绑定身份";
          rebindBtn.onclick = () => {
            pendingRebindConfirmIds.add(p.id);
            renderProfiles();
          };
          rebindActs.appendChild(rebindBtn);
        }
        alert.appendChild(rebindActs);
        item.appendChild(alert);
      }

      const actions = document.createElement("div");
      actions.className = "profile-actions";

      if (!p.includeInWorkspace) {
        const joinBtn = document.createElement("button");
        joinBtn.type = "button";
        joinBtn.className = "btn btn-sm btn-primary";
        joinBtn.textContent = "加入工作空间";
        joinBtn.disabled = isMismatch;
        joinBtn.onclick = () => void joinWorkspaceProfile(p.id, true);
        actions.appendChild(joinBtn);
      } else {
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = `btn btn-sm${p.connectionStatus === "online" ? " btn-primary" : ""}`;
        openBtn.textContent = "进入工作台";
        openBtn.disabled = isMismatch || p.connectionStatus === "upgrade_required";
        openBtn.onclick = () => void openDeviceWorkspace(p.id, p.runtimeId, "local", "/");
        actions.appendChild(openBtn);

        const leaveBtn = document.createElement("button");
        leaveBtn.type = "button";
        leaveBtn.className = "btn btn-sm";
        leaveBtn.textContent = "移出工作空间";
        leaveBtn.onclick = () => void leaveWorkspaceProfile(p.id);
        actions.appendChild(leaveBtn);
      }

      const aggBtn = document.createElement("button");
      aggBtn.type = "button";
      aggBtn.className = "btn btn-sm";
      aggBtn.textContent = "打开原聚合视图";
      aggBtn.disabled = isMismatch;
      aggBtn.onclick = () => void openDeviceWorkspace(p.id, p.runtimeId, "aggregated", "/");
      actions.appendChild(aggBtn);

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "btn btn-sm";
      editBtn.textContent = "编辑";
      editBtn.onclick = () => {
        switchManageTab("manual");
        fillForm(p);
      };
      actions.appendChild(editBtn);

      if (profiles.length > 1) {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn btn-sm btn-danger";
        delBtn.textContent = "删除";
        delBtn.onclick = async () => {
          try {
            profiles = await invoke("desktop_delete_profile", { id: p.id });
            if (fieldId.value === p.id) resetForm();
            renderProfiles();
            await loadWorkspaceSnapshot();
            setManageStatus(`已删除连接「${p.name}」`, "ok");
          } catch (err) {
            setManageStatus(String(err), "err");
          }
        };
        actions.appendChild(delBtn);
      }

      item.appendChild(actions);
      profileList.appendChild(item);
    }
  }

  function renderEnvironment(env) {
    envInfo = env;
    const isWindows = env.platform === "windows";

    // Update onboarding WSL/local CTA wording based on OS
    if (!isWindows) {
      ctaConnectWslTitle.textContent = "连接本机服务";
      ctaConnectWslDesc.textContent = "自动识别或启动本机 Mangosteen 服务并加入工作空间。";
      tabWsl.textContent = "本机服务";
      wslFormTitle.textContent = "连接本机 WSL2 或本机服务";
    }

    // SSH ~/.ssh/config quick-pick chips
    sshHostChips.innerHTML = "";
    if (Array.isArray(env.sshHosts) && env.sshHosts.length > 0) {
      sshHostChips.hidden = false;
      const label = document.createElement("span");
      label.className = "ssh-chips-label";
      label.textContent = "~/.ssh/config：";
      sshHostChips.appendChild(label);
      for (const host of env.sshHosts.slice(0, 8)) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip-btn";
        chip.textContent = host;
        chip.onclick = () => {
          sshFieldTarget.value = host;
          if (!sshFieldName.value.trim()) sshFieldName.value = host;
        };
        sshHostChips.appendChild(chip);
      }
    } else {
      sshHostChips.hidden = true;
    }

    // Populate WSL datalist & quickstart dropdown
    const distros = Array.isArray(env.wslDistros) ? env.wslDistros : [];
    wslDistroDatalist.innerHTML = "";
    for (const d of distros) {
      const opt = document.createElement("option");
      opt.value = d;
      wslDistroDatalist.appendChild(opt);
    }
    if (distros.length > 0 && !wslFieldDistro.value) {
      wslFieldDistro.value = distros[0];
    }

    if (isWindows) {
      if (distros.length > 0) {
        wslDistroSelect.innerHTML = "";
        for (const d of distros) {
          const opt = document.createElement("option");
          opt.value = d;
          opt.textContent = d;
          wslDistroSelect.appendChild(opt);
        }
        wslDistroSelect.hidden = false;
        btnConnectWslOffline.hidden = false;
        btnConnectWslOffline.disabled = false;
        btnQuickstart.disabled = false;

        if (env.localHubReachable) {
          quickstartTitle.textContent = "本机 WSL2 服务已就绪";
          quickstartBadge.hidden = false;
          quickstartBadge.textContent = env.localHubVersion ? `v${env.localHubVersion}` : "在线";
          quickstartDesc.textContent = "检测到 127.0.0.1:4318 正在运行，可直接离线连接并加入工作空间。";
          btnConnectWslOffline.className = "btn btn-primary";
          btnQuickstart.className = "btn";
          btnQuickstart.textContent = "部署 / 重装服务";
        } else {
          quickstartTitle.textContent = "连接或部署本机 WSL2 服务";
          quickstartBadge.hidden = false;
          quickstartBadge.textContent = `${distros.length} 个 WSL2`;
          quickstartDesc.textContent = "已安装服务请直接点击「离线连接并加入」（自动唤醒不访问外网）；首次使用可点击「部署并安装」。";
          btnConnectWslOffline.className = "btn";
          btnQuickstart.className = "btn btn-primary";
          btnQuickstart.textContent = "部署并安装";
        }
      } else {
        quickstartTitle.textContent = "未检测到本机 WSL2 发行版";
        quickstartBadge.hidden = true;
        quickstartDesc.textContent = "Windows 本机需先启用 WSL2；若已有 Linux 服务器，请在下方「添加 SSH 设备」连接。";
        wslDistroSelect.hidden = true;
        btnConnectWslOffline.hidden = true;
        btnQuickstart.disabled = true;
        btnQuickstart.textContent = "需先安装 WSL2";
      }
    } else {
      wslDistroSelect.hidden = true;
      btnConnectWslOffline.hidden = true;
      if (env.localHubReachable) {
        quickstartTitle.textContent = "本机服务已就绪";
        quickstartBadge.hidden = false;
        quickstartBadge.textContent = env.localHubVersion ? `v${env.localHubVersion}` : "在线";
        quickstartDesc.textContent = "检测到本机 Mangosteen 服务（127.0.0.1:4318）运行中，可加入工作空间。";
        btnQuickstart.disabled = false;
        btnQuickstart.textContent = "连接并加入工作空间";
      } else {
        quickstartTitle.textContent = "一键启动本机服务";
        quickstartBadge.hidden = !env.localMgsPath;
        if (env.localMgsPath) quickstartBadge.textContent = "已安装 mgs";
        quickstartDesc.textContent = env.localMgsPath
          ? "检测到本机已安装 mgs，点击即可托管并启动本机服务。"
          : "自动部署并托管本机用户服务。";
        btnQuickstart.disabled = false;
        btnQuickstart.textContent = "部署并启动本机服务";
      }
    }
  }

  async function handleConnectWslOffline(distro, port, name, joinWorkspace) {
    if (busy || !invoke) return;
    if (!distro) {
      setManageStatus("请先填写或选择一个 WSL2 发行版名称。", "warn");
      return;
    }
    setBusy(true);
    setManageStatus(`正在离线唤醒并校验 WSL2（${distro}）中的 Mangosteen 服务…`, "info");
    try {
      const res = await invoke("desktop_connect_wsl_profile", {
        input: {
          distro,
          port: port || 4318,
          name: name || null,
          joinWorkspace: Boolean(joinWorkspace),
        },
      });
      if (Array.isArray(res?.profiles)) profiles = res.profiles;
      if (res?.snapshot) workspaceSnapshot = res.snapshot;
      renderProfiles();
      renderWorkspace();
      setManageStatus(`已连接 WSL2（${distro}）${joinWorkspace ? "并加入工作空间" : ""}。`, "ok");
      if (joinWorkspace) setViewMode("workspace");
    } catch (err) {
      setManageStatus(`连接本机 WSL 失败：${String(err)}`, "err");
    } finally {
      setBusy(false);
    }
  }

  async function handleQuickstart() {
    if (busy || !envInfo || !invoke) return;
    if (envInfo.platform !== "windows" && envInfo.localHubReachable) {
      const localProfile = profiles.find((p) => p.url === "http://127.0.0.1:4318") || profiles[0];
      if (localProfile) {
        await joinWorkspaceProfile(localProfile.id, true);
        return;
      }
    }

    setBusy(true);
    resetLog();
    try {
      let res;
      if (envInfo.platform === "windows") {
        const distro = wslDistroSelect.value || wslFieldDistro.value.trim();
        if (!distro) {
          setManageStatus("请先选择一个 WSL2 发行版。", "warn");
          return;
        }
        setManageStatus(`正在 WSL2（${distro}）中部署并启动 Mangosteen 服务…`, "info");
        res = await invoke("desktop_provision_wsl_hub", {
          input: { distro, port: 4318, name: null },
        });
      } else {
        setManageStatus("正在本机部署并启动 Mangosteen 服务…", "info");
        res = await invoke("desktop_provision_local_hub", { port: 4318 });
      }
      profiles = res.profiles || (await invoke("desktop_list_profiles"));
      if (res?.profile?.id && !res.profile.includeInWorkspace) {
        await invoke("desktop_join_workspace", { profileId: res.profile.id }).catch(() => {});
        profiles = await invoke("desktop_list_profiles").catch(() => profiles);
      }
      renderProfiles();
      await loadWorkspaceSnapshot();
      setManageStatus("本机服务已部署并就绪。", "ok");
      setViewMode("workspace");
    } catch (err) {
      setManageStatus(`部署失败：${String(err)}`, "err");
    } finally {
      setBusy(false);
    }
  }

  // ========================================================================
  // Event Bindings & Init
  // ========================================================================

  modeBtnWorkspace.onclick = () => setViewMode("workspace");
  modeBtnManage.onclick = () => setViewMode("manage");
  btnBackWorkspace.onclick = () => setViewMode("workspace");
  btnOpenQuickbar.onclick = () => void invoke?.("desktop_open_quickbar");
  btnRefreshWorkspace.onclick = () => void refreshAllSources(null);
  btnSidebarManage.onclick = () => setViewMode("manage");
  btnSidebarUnjoinedManage.onclick = () => setViewMode("manage");
  btnDevicesAdd.onclick = () => setViewMode("manage");
  btnDevicesRefreshAll.onclick = () => void refreshAllSources(null);
  btnInboxQuickDispatch.onclick = () => void invoke?.("desktop_open_quickbar");
  btnProjectsQuickDispatch.onclick = () => void invoke?.("desktop_open_quickbar");

  navInbox.onclick = () => setWsTab("inbox");
  navProjects.onclick = () => setWsTab("projects");
  navDevices.onclick = () => setWsTab("devices");

  btnSidebarClearFilter.onclick = () => {
    overviewState.selectedDeviceId = "";
    saveOverviewState();
    renderWorkspace();
  };
  btnClearInboxDevice.onclick = () => {
    overviewState.selectedDeviceId = "";
    saveOverviewState();
    renderWorkspace();
  };
  btnClearProjectsDevice.onclick = () => {
    overviewState.selectedDeviceId = "";
    saveOverviewState();
    renderWorkspace();
  };

  for (const pill of inboxFilterPills) {
    pill.onclick = () => {
      overviewState.inboxFilter = pill.dataset.inboxFilter || "all";
      saveOverviewState();
      renderWorkspace();
    };
  }

  inboxSearchInput.addEventListener("input", () => {
    overviewState.inboxSearch = inboxSearchInput.value;
    saveOverviewState();
    renderWorkspace();
  });

  projectsSearchInput.addEventListener("input", () => {
    overviewState.projectsSearch = projectsSearchInput.value;
    saveOverviewState();
    renderWorkspace();
  });

  btnDismissDeeplink.onclick = () => {
    deeplinkNotice = null;
    renderDeeplinkNotice();
  };
  btnUnreachableRetry.onclick = () => void refreshAllSources(null);
  btnUnreachableView.onclick = () => setWsTab("devices");

  // Onboarding 3 CTAs
  ctaConnectWsl.onclick = () => {
    setViewMode("manage", { manageTab: "wsl" });
    setTimeout(() => wslFieldDistro.focus(), 30);
  };
  ctaAddSsh.onclick = () => {
    setViewMode("manage", { manageTab: "ssh" });
    setTimeout(() => sshFieldTarget.focus(), 30);
  };
  ctaAddExisting.onclick = () => {
    setViewMode("manage", { manageTab: "manual" });
    resetForm();
    setTimeout(() => fieldName.focus(), 30);
  };

  // Manage Tabs & Forms
  tabWsl.onclick = () => switchManageTab("wsl");
  tabSsh.onclick = () => switchManageTab("ssh");
  tabManual.onclick = () => switchManageTab("manual");
  btnClearLog.onclick = () => {
    logPanel.hidden = true;
  };
  btnQuickstart.onclick = () => void handleQuickstart();
  btnConnectWslOffline.onclick = () => {
    const distro = wslDistroSelect.value || wslFieldDistro.value.trim();
    void handleConnectWslOffline(distro, 4318, null, true);
  };

  wslForm.onsubmit = (e) => {
    e.preventDefault();
    const distro = wslFieldDistro.value.trim();
    const port = Number.parseInt(wslFieldPort.value, 10) || 4318;
    const name = wslFieldName.value.trim() || null;
    void handleConnectWslOffline(distro, port, name, wslChkJoin.checked);
  };

  btnWslDeploy.onclick = async () => {
    if (busy || !invoke) return;
    const distro = wslFieldDistro.value.trim();
    const port = Number.parseInt(wslFieldPort.value, 10) || 4318;
    const name = wslFieldName.value.trim() || null;
    if (envInfo?.platform === "windows" && !distro) {
      setManageStatus("请先填写 WSL2 发行版名称。", "warn");
      return;
    }
    setBusy(true);
    resetLog();
    try {
      let res;
      if (distro) {
        setManageStatus(`正在 WSL2（${distro}）中部署 Mangosteen 服务…`, "info");
        res = await invoke("desktop_provision_wsl_hub", {
          input: { distro, port, name },
        });
      } else {
        setManageStatus("正在本机部署 Mangosteen 服务…", "info");
        res = await invoke("desktop_provision_local_hub", { port });
      }
      profiles = res.profiles || (await invoke("desktop_list_profiles"));
      if (wslChkJoin.checked && res?.profile?.id && !res.profile.includeInWorkspace) {
        await invoke("desktop_join_workspace", { profileId: res.profile.id }).catch(() => {});
        profiles = await invoke("desktop_list_profiles").catch(() => profiles);
      }
      renderProfiles();
      await loadWorkspaceSnapshot();
      setManageStatus("部署完成并已保存配置。", "ok");
    } catch (err) {
      setManageStatus(`部署失败：${String(err)}`, "err");
    } finally {
      setBusy(false);
    }
  };

  btnSshConnectExisting.onclick = async () => {
    if (busy || !invoke) return;
    const sshTarget = sshFieldTarget.value.trim();
    if (!sshTarget) {
      setManageStatus("请填写 SSH 主机（如 user@192.168.1.116 或 ~/.ssh/config 别名）。", "warn");
      return;
    }
    const remotePort = Number.parseInt(sshFieldPort.value, 10) || 4318;
    const useTunnel = sshChkTunnel.checked;
    const name = sshFieldName.value.trim() || `SSH · ${sshTarget}`;
    setBusy(true);
    setManageStatus(`正在建立 SSH 连接并校验 ${sshTarget} 身份…`, "info");
    try {
      const beforeIds = new Set(profiles.map((p) => p.id));
      const nextProfiles = await invoke("desktop_save_profile", {
        input: {
          id: null,
          name,
          url: `http://127.0.0.1:${remotePort}`,
          password: null,
          clearPassword: false,
          activate: false,
          kind: "remote_ssh",
          wslDistro: null,
          sshTarget,
          sshRemotePort: remotePort,
          useSshTunnel: useTunnel,
          includeInWorkspace: false,
        },
      });
      profiles = nextProfiles;
      const created = nextProfiles.find((p) => !beforeIds.has(p.id)) || nextProfiles[nextProfiles.length - 1];
      if (created) {
        await joinWorkspaceProfile(created.id, true);
      } else {
        renderProfiles();
      }
    } catch (err) {
      setManageStatus(`添加 SSH 设备失败：${String(err)}`, "err");
    } finally {
      setBusy(false);
    }
  };

  sshForm.onsubmit = async (e) => {
    e.preventDefault();
    if (busy || !invoke) return;
    const sshTarget = sshFieldTarget.value.trim();
    if (!sshTarget) {
      setManageStatus("请填写 SSH 主机（如 user@192.168.1.116）。", "warn");
      return;
    }
    const remotePort = Number.parseInt(sshFieldPort.value, 10) || 4318;
    const useTunnel = sshChkTunnel.checked;
    const name = sshFieldName.value.trim() || null;

    setBusy(true);
    resetLog();
    setManageStatus(`正在通过 SSH 向 ${sshTarget} 部署 Mangosteen 服务…`, "info");
    try {
      const res = await invoke("desktop_provision_ssh_hub", {
        input: { sshTarget, name, remotePort, useTunnel },
      });
      profiles = res.profiles || (await invoke("desktop_list_profiles"));
      if (res?.profile?.id && !res.profile.includeInWorkspace) {
        await invoke("desktop_join_workspace", { profileId: res.profile.id }).catch(() => {});
        profiles = await invoke("desktop_list_profiles").catch(() => profiles);
      }
      renderProfiles();
      await loadWorkspaceSnapshot();
      setManageStatus(`SSH 部署成功${useTunnel ? "并已建立独立本地加密隧道" : ""}。`, "ok");
      setViewMode("workspace");
    } catch (err) {
      setManageStatus(`SSH 部署失败：${String(err)}`, "err");
    } finally {
      setBusy(false);
    }
  };

  btnReset.onclick = () => resetForm();

  btnTest.onclick = async () => {
    if (!invoke) return;
    const url = fieldUrl.value.trim();
    if (!url) {
      setManageStatus("请先填写服务地址。", "warn");
      return;
    }
    setManageStatus("正在测试连接并校验身份与能力…", "info");
    try {
      const res = await invoke("desktop_test_hub", {
        url,
        profileId: fieldId.value || null,
        password: fieldPassword.value || null,
      });
      if (!res.reachable) {
        setManageStatus(res.error || "无法连接到该服务地址。", "err");
      } else if (!res.authenticated) {
        setManageStatus(res.error || "连接可达，但需要正确的访问密码。", "warn");
      } else if (res.identityMismatch) {
        setManageStatus("检测到该地址的 runtimeId 与已绑定身份不一致，请确认后再显式重新绑定。", "err");
      } else if (res.duplicateProfileId) {
        setManageStatus(
          `该设备（runtime ${ui.shortId(res.runtimeId)}）已由连接「${res.duplicateProfileName || res.duplicateProfileId}」管理，请直接使用已有连接。`,
          "warn",
        );
      } else if (res.supportsScopeLocal === false) {
        setManageStatus(
          `连接成功${res.hubVersion ? `（v${res.hubVersion}）` : ""}，但该旧版本服务不支持 scope-local，仅可通过「打开原聚合视图」访问。`,
          "warn",
        );
      } else {
        setManageStatus(
          `连接成功${res.hubVersion ? `（v${res.hubVersion}）` : ""}${
            res.runtimeId ? ` · runtime ${ui.shortId(res.runtimeId)}` : ""
          }，支持工作空间聚合。`,
          "ok",
        );
      }
    } catch (err) {
      setManageStatus(String(err), "err");
    }
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    if (busy || !invoke) return;
    const name = fieldName.value.trim();
    const url = fieldUrl.value.trim();
    const password = fieldPassword.value;
    if (!name || !url) {
      setManageStatus("请填写完整的设备名称和服务地址。", "warn");
      return;
    }
    setBusy(true);
    setManageStatus("正在校验连接并保存配置…", "info");
    try {
      const probe = await invoke("desktop_test_hub", {
        url,
        profileId: fieldId.value || null,
        password: password || null,
      });
      if (!probe.reachable) {
        setManageStatus(probe.error || "无法连接到该服务地址。", "err");
        return;
      }
      if (!probe.authenticated) {
        setManageStatus(probe.error || "访问密码无效，请检查后重试。", "warn");
        return;
      }
      if (probe.identityMismatch) {
        setManageStatus("检测到身份冲突（runtimeId 与原绑定不一致），已阻断保存。请先在列表中显式重新绑定。", "err");
        return;
      }
      if (probe.duplicateProfileId && probe.duplicateProfileId !== fieldId.value) {
        setManageStatus(
          `同一设备（runtime ${ui.shortId(probe.runtimeId)}）已存在于连接「${
            probe.duplicateProfileName || probe.duplicateProfileId
          }」，不可重复并入工作空间。`,
          "warn",
        );
        return;
      }

      const existing = fieldId.value ? profiles.find((p) => p.id === fieldId.value) : null;
      const wantJoin = fieldChkJoin.checked && probe.supportsScopeLocal !== false;
      const beforeIds = new Set(profiles.map((p) => p.id));
      profiles = await invoke("desktop_save_profile", {
        input: {
          id: fieldId.value || null,
          name,
          url,
          password: password || null,
          clearPassword: false,
          activate: false,
          kind: existing?.kind ?? null,
          wslDistro: existing?.wslDistro ?? null,
          sshTarget: existing?.sshTarget ?? null,
          sshRemotePort: existing?.sshRemotePort ?? null,
          useSshTunnel: existing?.useSshTunnel ?? null,
          includeInWorkspace: existing ? (wantJoin ? existing.includeInWorkspace : false) : false,
        },
      });
      const saved =
        (fieldId.value && profiles.find((p) => p.id === fieldId.value)) ||
        profiles.find((p) => !beforeIds.has(p.id)) ||
        profiles[profiles.length - 1];

      if (wantJoin && saved) {
        if (saved.includeInWorkspace) {
          await refreshAllSources(saved.id);
          renderProfiles();
          setManageStatus(`已保存并重新同步「${name}」。`, "ok");
        } else {
          await joinWorkspaceProfile(saved.id, true);
        }
      } else {
        if (existing?.includeInWorkspace && !fieldChkJoin.checked && saved) {
          await leaveWorkspaceProfile(saved.id);
        } else {
          renderProfiles();
          await loadWorkspaceSnapshot();
          setManageStatus(
            probe.supportsScopeLocal === false
              ? "已保存为旧服务配置（不支持 scope-local，可通过「打开原聚合视图」访问）。"
              : `已保存配置「${name}」。`,
            probe.supportsScopeLocal === false ? "warn" : "ok",
          );
        }
      }
    } catch (err) {
      setManageStatus(String(err), "err");
    } finally {
      setBusy(false);
    }
  };

  btnCheckDesktopUpdate.onclick = async () => {
    if (!invoke) return;
    btnCheckDesktopUpdate.disabled = true;
    btnCheckDesktopUpdate.textContent = "检查中…";
    const notify = (msg, tone) =>
      viewMode === "manage" ? setManageStatus(msg, tone) : setWorkspaceBanner(msg, tone);
    try {
      const res = await invoke("desktop_check_update");
      if (res.error) {
        notify(res.error, "warn");
      } else if (res.updateAvailable) {
        const target = res.downloadUrl || res.releaseUrl;
        notify(
          `发现新版桌面端 v${res.latestVersion}（当前 v${res.currentVersion}）${target ? "，已打开下载页面。" : ""}`,
          "ok",
        );
        if (target) {
          await invoke("desktop_open_external_url", { url: target });
        }
      } else {
        notify(`当前桌面端 v${res.currentVersion} 已是最新版本。`, "ok");
      }
    } catch (err) {
      notify(`检查桌面端更新失败：${String(err)}`, "err");
    } finally {
      btnCheckDesktopUpdate.disabled = false;
      btnCheckDesktopUpdate.textContent = "检查更新";
    }
  };

  chkCloseToTray.onchange = async () => {
    try {
      await invoke?.("desktop_set_close_to_tray", { enabled: chkCloseToTray.checked });
    } catch (err) {
      setManageStatus(String(err), "err");
    }
  };

  if (btnSaveShortcut && fieldQuickShortcut) {
    btnSaveShortcut.onclick = async () => {
      const val = fieldQuickShortcut.value.trim();
      if (!val) return;
      try {
        const saved = await invoke?.("desktop_set_quickbar_shortcut", { shortcut: val });
        setManageStatus(`全局快速派发快捷键已更新为：${saved}`, "ok");
      } catch (err) {
        setManageStatus(String(err), "err");
      }
    };
  }

  // Persist focusKey & scrollTop continuously so desktop_open_overview restores exact position & focus.
  document.addEventListener("focusin", (event) => {
    const el = event.target?.closest?.("[data-focus-key]");
    if (el && el.dataset.focusKey) {
      overviewState.focusKey = el.dataset.focusKey;
      saveOverviewState();
    }
  });

  let scrollTimer = null;
  wsPaperScroll.addEventListener(
    "scroll",
    () => {
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        overviewState.scrollTop = wsPaperScroll.scrollTop;
        saveOverviewState();
      }, 80);
    },
    { passive: true },
  );

  window.addEventListener("hashchange", () => {
    setViewMode(window.location.hash === "#manage" ? "manage" : "workspace", { fromHash: true });
  });

  async function init() {
    loadOverviewState();

    if (!invoke) {
      setWorkspaceBanner("请在 Mangosteen Desktop 客户端内打开此页面。", "warn");
      renderWorkspace();
      return;
    }

    $("btn-min").onclick = () => void winApi?.minimize();
    $("btn-max").onclick = () => void winApi?.toggleMaximize();
    $("btn-close").onclick = () => void winApi?.close();

    if (listen) {
      void listen("desktop:workspace-changed", () => {
        void loadWorkspaceSnapshot();
        if (viewMode === "manage") {
          invoke("desktop_list_profiles")
            .then((next) => {
              profiles = next;
              renderProfiles();
            })
            .catch(() => {});
        }
      });
      void listen("desktop:deeplink-notice", (event) => {
        if (event?.payload) {
          deeplinkNotice = event.payload;
          setViewMode("workspace");
          renderDeeplinkNotice();
        }
      });
      void listen("desktop:provision-log", (event) => {
        const line = event?.payload?.line;
        if (typeof line === "string") appendLog(line);
      });
      void listen("desktop:fullscreen-changed", (event) => {
        const fs = Boolean(event?.payload?.fullscreen);
        titlebar.classList.toggle("is-fullscreen", fs);
      });
      void listen("desktop:menu-action", (event) => {
        if (event?.payload?.action === "check-update") {
          btnCheckDesktopUpdate.click();
        }
      });
    }

    // Determine initial view: Default is Workspace Home, #manage is Connection Management.
    const manualManage =
      window.location.hash === "#manage" ||
      window.sessionStorage.getItem("mgs_desktop_manual_launcher") === "1";
    window.sessionStorage.removeItem("mgs_desktop_manual_launcher");
    setViewMode(manualManage ? "manage" : "workspace", { fromHash: true });

    const [infoRes, profilesRes, noticeRes] = await Promise.all([
      invoke("desktop_get_info").catch(() => null),
      invoke("desktop_list_profiles").catch(() => []),
      invoke("desktop_take_overview_notice").catch(() => null),
    ]);

    desktopInfo = infoRes;
    if (desktopInfo) {
      if (desktopInfo.platform === "macos") {
        document.body.classList.add("is-macos");
        titlebar.classList.add("is-macos");
        const isFs = await winApi?.isFullscreen?.().catch(() => false);
        titlebar.classList.toggle("is-fullscreen", Boolean(isFs));
      }
      versionBadge.textContent = `Desktop v${desktopInfo.version}`;
      chkCloseToTray.checked = Boolean(desktopInfo.closeToTray);
      if (fieldQuickShortcut && desktopInfo.quickBarShortcut) {
        fieldQuickShortcut.value = desktopInfo.quickBarShortcut;
      }
    }

    profiles = Array.isArray(profilesRes) ? profilesRes : [];
    if (noticeRes) {
      deeplinkNotice = noticeRes;
    }

    renderProfiles();
    await loadWorkspaceSnapshot();

    // Detect local environment asynchronously (never blocks workspace home rendering).
    invoke("desktop_detect_environment")
      .then(renderEnvironment)
      .catch((err) => {
        quickstartTitle.textContent = "本机环境探测失败";
        quickstartDesc.textContent = String(err);
      });
  }

  void init();
})();
