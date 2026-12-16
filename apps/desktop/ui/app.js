(() => {
  const tauri = window.__TAURI__;
  const invoke = tauri?.core?.invoke;
  const winApi = tauri?.window?.getCurrentWindow?.();

  const $ = (id) => document.getElementById(id);
  const titlebar = $("titlebar");
  const versionBadge = $("app-version");
  const statusBanner = $("status-banner");
  const profileList = $("profile-list");
  const chkCloseToTray = $("chk-close-to-tray");
  const fieldQuickShortcut = $("field-quickbar-shortcut");
  const btnSaveShortcut = $("btn-save-shortcut");
  const btnConnectActive = $("btn-connect-active");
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
  let pendingRoute = "/";

  function setStatus(text, tone = "") {
    if (!text) {
      statusBanner.hidden = true;
      return;
    }
    statusBanner.hidden = false;
    statusBanner.className = `status-banner${tone ? ` ${tone}` : ""}`;
    statusBanner.textContent = text;
  }

  let editingOriginalUrl = "";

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
      if (p.hasPassword) {
        const keyTag = document.createElement("span");
        keyTag.className = "badge";
        keyTag.textContent = "已存密钥";
        nameRow.appendChild(keyTag);
      }

      const urlRow = document.createElement("div");
      urlRow.className = "profile-url";
      urlRow.textContent = p.url;
      urlRow.title = p.url;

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
      editBtn.onclick = () => fillForm(p);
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

  async function connectToProfile(profile, route = pendingRoute) {
    setStatus(`正在检测 ${profile.name} (${profile.url})…`);
    try {
      const probe = await invoke("desktop_test_hub", {
        url: profile.url,
        profileId: profile.id,
        password: null,
      });
      if (!probe.reachable) {
        setStatus(probe.error || `无法连接到 ${profile.url}`, "err");
        fillForm(profile);
        return;
      }
      if (!probe.authenticated) {
        setStatus(probe.error || "请输入该 Hub 的访问密码并保存", "warn");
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

  async function init() {
    if (!invoke) {
      setStatus("请在 Mangosteen Desktop 客户端内打开此页面。", "warn");
      return;
    }

    $("btn-min").onclick = () => void winApi?.minimize();
    $("btn-max").onclick = () => void winApi?.toggleMaximize();
    $("btn-close").onclick = () => void winApi?.close();

    desktopInfo = await invoke("desktop_get_info");
    if (desktopInfo.platform === "macos") {
      titlebar.classList.add("is-macos");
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

    // Auto-connect on cold launch unless user explicitly navigated here to manage connections.
    const manualManage = window.location.hash === "#manage" || window.sessionStorage.getItem("mgs_desktop_manual_launcher") === "1";
    window.sessionStorage.removeItem("mgs_desktop_manual_launcher");
    if (active && !manualManage) {
      await connectToProfile(active, pendingRoute);
    }
  }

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
        setStatus(res.error || "无法连接目标 Hub。", "err");
      }
    } catch (err) {
      setStatus(String(err), "err");
    }
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    btnSave.disabled = true;
    try {
      profiles = await invoke("desktop_save_profile", {
        input: {
          id: fieldId.value || null,
          name: fieldName.value.trim(),
          url: fieldUrl.value.trim(),
          password: fieldPassword.value || null,
          clearPassword: false,
          activate: true,
        },
      });
      renderProfiles();
      const active = profiles.find((p) => p.isActive) || profiles[profiles.length - 1];
      if (active) await connectToProfile(active);
    } catch (err) {
      setStatus(String(err), "err");
    } finally {
      btnSave.disabled = false;
    }
  };

  void init();
})();
