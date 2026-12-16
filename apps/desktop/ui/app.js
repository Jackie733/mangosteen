(() => {
  const tauri = window.__TAURI__;
  const invoke = tauri?.core?.invoke;
  const listen = tauri?.event?.listen;
  const winApi = tauri?.window?.getCurrentWindow?.();

  const $ = (id) => document.getElementById(id);
  const titlebar = $("titlebar");
  const versionBadge = $("app-version");
  const btnCheckDesktopUpdate = $("btn-check-desktop-update");
  const statusBanner = $("status-banner");
  const profileList = $("profile-list");
  const chkCloseToTray = $("chk-close-to-tray");
  const fieldQuickShortcut = $("field-quickbar-shortcut");
  const btnSaveShortcut = $("btn-save-shortcut");
  const btnConnectActive = $("btn-connect-active");

  // Quickstart elements
  const quickstartTitle = $("quickstart-title");
  const quickstartBadge = $("quickstart-badge");
  const quickstartDesc = $("quickstart-desc");
  const wslDistroSelect = $("wsl-distro-select");
  const btnQuickstart = $("btn-quickstart");

  // Provisioning log console
  const logPanel = $("provision-log-panel");
  const logBody = $("provision-log-body");
  const btnClearLog = $("btn-clear-log");

  // Tabs & SSH form
  const tabSsh = $("tab-ssh");
  const tabManual = $("tab-manual");
  const sshForm = $("ssh-form");
  const sshHostChips = $("ssh-host-chips");
  const sshFieldTarget = $("ssh-field-target");
  const sshFieldName = $("ssh-field-name");
  const sshFieldPort = $("ssh-field-port");
  const sshChkTunnel = $("ssh-chk-tunnel");
  const btnSshDeploy = $("btn-ssh-deploy");

  // Manual form
  const form = $("profile-form");
  const formTitle = $("form-title");
  const fieldId = $("field-id");
  const fieldName = $("field-name");
  const fieldUrl = $("field-url");
  const fieldPassword = $("field-password");
  const passwordLabel = $("password-label");
  const btnTest = $("btn-test");
  const btnReset = $("btn-reset");
  const btnSave = $("btn-save");

  let profiles = [];
  let desktopInfo = null;
  let envInfo = null;
  let pendingRoute = "/";
  let editingOriginalUrl = "";
  let busy = false;

  function setStatus(text, tone = "") {
    if (!text) {
      statusBanner.hidden = true;
      return;
    }
    statusBanner.hidden = false;
    statusBanner.className = `status-banner${tone ? ` ${tone}` : ""}`;
    statusBanner.textContent = text;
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

  function switchTab(mode) {
    const isSsh = mode === "ssh";
    tabSsh.classList.toggle("active", isSsh);
    tabManual.classList.toggle("active", !isSsh);
    tabSsh.setAttribute("aria-selected", String(isSsh));
    tabManual.setAttribute("aria-selected", String(!isSsh));
    sshForm.hidden = !isSsh;
    form.hidden = isSsh;
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    btnQuickstart.disabled = nextBusy;
    btnSshDeploy.disabled = nextBusy;
    btnSave.disabled = nextBusy;
    btnTest.disabled = nextBusy;
    btnConnectActive.disabled = nextBusy;
  }

  function profileKindLabel(p) {
    if (p.kind === "local_mac") return "本机";
    if (p.kind === "local_wsl") return p.wslDistro ? `WSL2 · ${p.wslDistro}` : "WSL2";
    if (p.kind === "remote_ssh") return p.useSshTunnel ? "SSH 隧道" : "SSH";
    return "";
  }

  function resetForm() {
    fieldId.value = "";
    fieldName.value = "";
    fieldUrl.value = "";
    fieldPassword.value = "";
    editingOriginalUrl = "";
    formTitle.textContent = "新增主控服务器（Hub）";
    passwordLabel.textContent = "访问密码（局域网 Hub 需填写，保存在系统钥匙串）";
  }

  function fillForm(profile) {
    fieldId.value = profile.id;
    fieldName.value = profile.name;
    fieldUrl.value = profile.url;
    fieldPassword.value = "";
    editingOriginalUrl = profile.url || "";
    formTitle.textContent = `编辑「${profile.name}」`;
    passwordLabel.textContent = profile.hasPassword
      ? "访问密码（已保存在系统钥匙串，留空则不修改；更改地址后需重新填写）"
      : "访问密码（局域网 Hub 需填写，本机回环可留空）";
  }

  fieldUrl.addEventListener("input", () => {
    if (!fieldId.value || !editingOriginalUrl) return;
    const nextUrl = fieldUrl.value.trim().replace(/\/+$/, "");
    const origUrl = editingOriginalUrl.trim().replace(/\/+$/, "");
    if (nextUrl && nextUrl !== origUrl) {
      passwordLabel.textContent = "访问密码（地址已变更，不会沿用旧密码；如新 Hub 需密码请填写）";
    }
  });

  function renderProfiles() {
    profileList.innerHTML = "";
    for (const p of profiles) {
      const item = document.createElement("div");
      item.className = `profile-item${p.isActive ? " active" : ""}`;

      const meta = document.createElement("div");
      meta.className = "profile-meta";

      const nameRow = document.createElement("div");
      nameRow.className = "profile-name";
      nameRow.textContent = p.name;
      if (p.isActive) {
        const tag = document.createElement("span");
        tag.className = "badge";
        tag.textContent = "当前";
        nameRow.appendChild(tag);
      }
      const kindTagText = profileKindLabel(p);
      if (kindTagText) {
        const kindTag = document.createElement("span");
        kindTag.className = "badge";
        kindTag.textContent = kindTagText;
        nameRow.appendChild(kindTag);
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

      const actions = document.createElement("div");
      actions.className = "profile-actions";

      const connectBtn = document.createElement("button");
      connectBtn.type = "button";
      connectBtn.className = `btn btn-sm${p.isActive ? " btn-primary" : ""}`;
      connectBtn.textContent = "连接";
      connectBtn.onclick = () => void connectToProfile(p);
      actions.appendChild(connectBtn);

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "btn btn-sm";
      editBtn.textContent = "编辑";
      editBtn.onclick = () => {
        switchTab("manual");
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
            setStatus(`已删除连接「${p.name}」`);
          } catch (err) {
            setStatus(String(err), "err");
          }
        };
        actions.appendChild(delBtn);
      }

      item.appendChild(meta);
      item.appendChild(actions);
      profileList.appendChild(item);
    }
  }

  function renderEnvironment(env) {
    envInfo = env;
    const isWindows = env.platform === "windows";

    // Render ~/.ssh/config quick-pick chips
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
          if (!sshFieldName.value.trim()) {
            sshFieldName.value = host;
          }
        };
        sshHostChips.appendChild(chip);
      }
    } else {
      sshHostChips.hidden = true;
    }

    if (isWindows) {
      const distros = Array.isArray(env.wslDistros) ? env.wslDistros : [];
      if (env.localHubReachable) {
        quickstartTitle.textContent = "本机 WSL2 Hub 已就绪";
        quickstartBadge.hidden = false;
        quickstartBadge.textContent = env.localHubVersion ? `v${env.localHubVersion}` : "在线";
        quickstartDesc.textContent = "检测到 127.0.0.1:4318 正在运行，可直接进入工作台。";
        wslDistroSelect.hidden = true;
        btnQuickstart.disabled = false;
        btnQuickstart.textContent = "进入本机工作台";
      } else if (distros.length > 0) {
        quickstartTitle.textContent = "在 WSL2 中一键启动本机 Hub（推荐）";
        quickstartBadge.hidden = false;
        quickstartBadge.textContent = `${distros.length} 个 WSL2`;
        quickstartDesc.textContent = "桌面端将在选定的 WSL2 发行版中自动安装并托管 Mangosteen Hub，免手动配置命令行。";
        wslDistroSelect.innerHTML = "";
        for (const d of distros) {
          const opt = document.createElement("option");
          opt.value = d;
          opt.textContent = d;
          wslDistroSelect.appendChild(opt);
        }
        wslDistroSelect.hidden = false;
        btnQuickstart.disabled = false;
        btnQuickstart.textContent = "一键部署并启动";
      } else {
        quickstartTitle.textContent = "未检测到本机 WSL2 发行版";
        quickstartBadge.hidden = true;
        quickstartDesc.textContent = "Windows 单机使用需先运行 wsl --install 启用 WSL2；如果你已有 Ubuntu/Linux 服务器，可直接在下方「SSH 一键部署」连接。";
        wslDistroSelect.hidden = true;
        btnQuickstart.disabled = true;
        btnQuickstart.textContent = "需先安装 WSL2";
      }
    } else {
      wslDistroSelect.hidden = true;
      if (env.localHubReachable) {
        quickstartTitle.textContent = "本机 Hub 已就绪";
        quickstartBadge.hidden = false;
        quickstartBadge.textContent = env.localHubVersion ? `v${env.localHubVersion}` : "在线";
        quickstartDesc.textContent = "检测到本机 Mangosteen Hub（127.0.0.1:4318）运行中，可直接进入工作台。";
        btnQuickstart.disabled = false;
        btnQuickstart.textContent = "进入本机工作台";
      } else {
        quickstartTitle.textContent = "一键启动本机模式（推荐）";
        quickstartBadge.hidden = !env.localMgsPath;
        if (env.localMgsPath) quickstartBadge.textContent = "已安装 mgs";
        quickstartDesc.textContent = env.localMgsPath
          ? "检测到本机已安装 mgs，点击即可自动拉起并托管本机 Hub。"
          : "自动下载独立版 mgs 并托管为本机用户服务，无需预装 Bun 或拉取源码。";
        btnQuickstart.disabled = false;
        btnQuickstart.textContent = "一键启动本机 Hub";
      }
    }
  }

  async function connectToProfile(profile, route = pendingRoute) {
    setStatus(`正在检测 ${profile.name} (${profile.useSshTunnel && profile.sshTarget ? `SSH 隧道: ${profile.sshTarget}` : profile.url})…`);
    try {
      const probe = await invoke("desktop_test_hub", {
        url: profile.url,
        profileId: profile.id,
        password: null,
      });
      if (!probe.reachable) {
        setStatus(probe.error || `无法连接到 ${profile.url}`, "err");
        switchTab("manual");
        fillForm(profile);
        return;
      }
      if (!probe.authenticated) {
        setStatus(probe.error || "请输入该 Hub 的访问密码并保存", "warn");
        switchTab("manual");
        fillForm(profile);
        fieldPassword.focus();
        return;
      }
      await invoke("desktop_switch_profile", { id: profile.id, navigate: false });
      await invoke("desktop_open_workspace", { route });
    } catch (err) {
      setStatus(String(err), "err");
    }
  }

  async function handleQuickstart() {
    if (busy || !envInfo) return;
    if (envInfo.localHubReachable) {
      const localProfile = profiles.find((p) => p.url === "http://127.0.0.1:4318") || profiles[0];
      if (localProfile) {
        await connectToProfile(localProfile, pendingRoute);
        return;
      }
    }

    setBusy(true);
    resetLog();
    try {
      let res;
      if (envInfo.platform === "windows") {
        const distro = wslDistroSelect.value;
        if (!distro) {
          setStatus("请先选择一个 WSL2 发行版", "warn");
          return;
        }
        setStatus(`正在 WSL2（${distro}）中部署并启动 Mangosteen Hub…`);
        res = await invoke("desktop_provision_wsl_hub", {
          input: { distro, port: 4318 },
        });
      } else {
        setStatus("正在本机部署并启动 Mangosteen Hub…");
        res = await invoke("desktop_provision_local_hub", { port: 4318 });
      }
      profiles = res.profiles || (await invoke("desktop_list_profiles"));
      renderProfiles();
      setStatus("本机 Hub 已就绪，正在进入工作台…", "ok");
      await invoke("desktop_open_workspace", { route: pendingRoute });
    } catch (err) {
      setStatus(`一键启动失败：${String(err)}`, "err");
    } finally {
      setBusy(false);
    }
  }

  async function init() {
    if (!invoke) {
      setStatus("请在 Mangosteen Desktop 客户端内打开此页面。", "warn");
      return;
    }

    $("btn-min").onclick = () => void winApi?.minimize();
    $("btn-max").onclick = () => void winApi?.toggleMaximize();
    $("btn-close").onclick = () => void winApi?.close();

    tabSsh.onclick = () => switchTab("ssh");
    tabManual.onclick = () => switchTab("manual");
    btnClearLog.onclick = () => {
      logPanel.hidden = true;
    };
    btnQuickstart.onclick = () => void handleQuickstart();

    if (listen) {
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

    desktopInfo = await invoke("desktop_get_info");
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

    const pendingDl = await invoke("desktop_take_pending_deeplink");
    if (pendingDl && (pendingDl.project || pendingDl.task)) {
      const params = new URLSearchParams();
      if (pendingDl.project) params.set("project", pendingDl.project);
      if (pendingDl.task) params.set("task", pendingDl.task);
      pendingRoute = `/?${params.toString()}`;
    }

    profiles = await invoke("desktop_list_profiles");
    renderProfiles();

    const active = profiles.find((p) => p.isActive) || profiles[0];
    if (active) fillForm(active);

    // Detect local environment asynchronously for 1-click onboarding
    invoke("desktop_detect_environment")
      .then(renderEnvironment)
      .catch((err) => {
        quickstartTitle.textContent = "本机环境探测失败";
        quickstartDesc.textContent = String(err);
      });

    // Auto-connect on cold launch unless user explicitly navigated here to manage connections.
    const manualManage =
      window.location.hash === "#manage" || window.sessionStorage.getItem("mgs_desktop_manual_launcher") === "1";
    window.sessionStorage.removeItem("mgs_desktop_manual_launcher");
    if (active && !manualManage) {
      await connectToProfile(active, pendingRoute);
    }
  }

  btnCheckDesktopUpdate.onclick = async () => {
    btnCheckDesktopUpdate.disabled = true;
    btnCheckDesktopUpdate.textContent = "检查中…";
    try {
      const res = await invoke("desktop_check_update");
      if (res.error) {
        setStatus(res.error, "warn");
      } else if (res.updateAvailable) {
        const target = res.downloadUrl || res.releaseUrl;
        setStatus(
          `发现新版桌面端 v${res.latestVersion}（当前 v${res.currentVersion}）${target ? "，已打开下载页面。" : ""}`,
          "ok",
        );
        if (target) {
          await invoke("desktop_open_external_url", { url: target });
        }
      } else {
        setStatus(`当前桌面端 v${res.currentVersion} 已是最新版本。`, "ok");
      }
    } catch (err) {
      setStatus(`检查桌面端更新失败：${String(err)}`, "err");
    } finally {
      btnCheckDesktopUpdate.disabled = false;
      btnCheckDesktopUpdate.textContent = "检查更新";
    }
  };

  chkCloseToTray.onchange = async () => {
    try {
      await invoke("desktop_set_close_to_tray", { enabled: chkCloseToTray.checked });
    } catch (err) {
      setStatus(String(err), "err");
    }
  };

  if (btnSaveShortcut && fieldQuickShortcut) {
    btnSaveShortcut.onclick = async () => {
      const val = fieldQuickShortcut.value.trim();
      if (!val) return;
      try {
        const saved = await invoke("desktop_set_quickbar_shortcut", { shortcut: val });
        setStatus(`全局悬浮指挥棒快捷键已更新为：${saved}`, "ok");
      } catch (err) {
        setStatus(String(err), "err");
      }
    };
  }

  btnConnectActive.onclick = async () => {
    const active = profiles.find((p) => p.isActive) || profiles[0];
    if (active) await connectToProfile(active);
  };

  sshForm.onsubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    const sshTarget = sshFieldTarget.value.trim();
    if (!sshTarget) {
      setStatus("请填写 SSH 主机（如 user@192.168.1.116）", "warn");
      return;
    }
    const remotePort = Number.parseInt(sshFieldPort.value, 10) || 4318;
    const useTunnel = sshChkTunnel.checked;
    const name = sshFieldName.value.trim() || null;

    setBusy(true);
    resetLog();
    setStatus(`正在通过 SSH 向 ${sshTarget} 部署 Mangosteen Hub…`);
    try {
      const res = await invoke("desktop_provision_ssh_hub", {
        input: { sshTarget, name, remotePort, useTunnel },
      });
      profiles = res.profiles || (await invoke("desktop_list_profiles"));
      renderProfiles();
      setStatus(`SSH 部署成功${useTunnel ? "并已建立本地加密隧道" : ""}，正在进入工作台…`, "ok");
      await invoke("desktop_open_workspace", { route: pendingRoute });
    } catch (err) {
      setStatus(`SSH 部署失败：${String(err)}`, "err");
    } finally {
      setBusy(false);
    }
  };

  btnReset.onclick = () => resetForm();

  btnTest.onclick = async () => {
    const url = fieldUrl.value.trim();
    if (!url) {
      setStatus("请先填写 Hub 地址", "warn");
      return;
    }
    setStatus("正在测试连接…");
    try {
      const res = await invoke("desktop_test_hub", {
        url,
        profileId: fieldId.value || null,
        password: fieldPassword.value || null,
      });
      if (res.reachable && res.authenticated) {
        setStatus(`连接成功${res.hubVersion ? `（Hub v${res.hubVersion}）` : ""}，可以保存并进入工作台。`, "ok");
      } else if (res.reachable && res.authRequired) {
        setStatus(res.error || "连接可达，但需要正确的访问密码。", "warn");
      } else {
        setStatus(res.error || "无法连接到该 Hub 地址。", "err");
      }
    } catch (err) {
      setStatus(String(err), "err");
    }
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    const name = fieldName.value.trim();
    const url = fieldUrl.value.trim();
    const password = fieldPassword.value;
    if (!name || !url) {
      setStatus("请填写完整的名称和 Hub 地址", "warn");
      return;
    }
    setStatus("正在保存并验证连接…");
    try {
      const probe = await invoke("desktop_test_hub", {
        url,
        profileId: fieldId.value || null,
        password: password || null,
      });
      if (!probe.reachable) {
        setStatus(probe.error || "无法连接到该 Hub 地址", "err");
        return;
      }
      if (!probe.authenticated) {
        setStatus(probe.error || "访问密码无效，请检查后重试", "warn");
        return;
      }
      profiles = await invoke("desktop_save_profile", {
        input: {
          id: fieldId.value || null,
          name,
          url,
          password: password || null,
          clearPassword: false,
          activate: true,
        },
      });
      renderProfiles();
      await invoke("desktop_open_workspace", { route: pendingRoute });
    } catch (err) {
      setStatus(String(err), "err");
    }
  };

  void init();
})();
