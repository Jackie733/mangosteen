(() => {
  const tauri = window.__TAURI__;
  const invoke = tauri?.core?.invoke;
  const listen = tauri?.event?.listen;
  const ui = window.MgsDesktopUI;

  const $ = (id) => document.getElementById(id);
  const hubBadge = $("qb-hub-name");
  const projectSelect = $("qb-project");
  const promptInput = $("qb-prompt");
  const statusEl = $("qb-status");
  const statusTextEl = $("qb-status-text");
  const statusActionsEl = $("qb-status-actions");
  const sendBtn = $("qb-send");
  const openMainBtn = $("qb-open-main");
  const closeBtn = $("qb-close");
  const attBox = $("qb-attachment");
  const attImg = $("qb-att-preview");
  const attName = $("qb-att-name");
  const attRemove = $("qb-att-remove");
  const hintEl = $("qb-hint");
  const modeBtns = Array.from(document.querySelectorAll(".seg-btn"));

  let projects = [];
  let projectByKey = new Map();
  let explicitSelectionKey = "";
  let mode = "auto";
  let attachment = null; // { fileName, mimeType, base64 }
  let busy = false;
  let refreshInFlight = false;
  let refreshPending = false;

  function setStatus(text, tone = "", actions = []) {
    if (!text) {
      statusEl.hidden = true;
      statusTextEl.textContent = "";
      statusActionsEl.innerHTML = "";
      return;
    }
    statusEl.hidden = false;
    statusEl.className = `status-banner${tone ? ` ${tone}` : ""}`;
    statusTextEl.textContent = text;
    statusActionsEl.innerHTML = "";
    for (const act of actions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `btn btn-xs${act.primary ? " btn-primary" : ""}`;
      btn.textContent = act.label;
      btn.onclick = act.onClick;
      statusActionsEl.appendChild(btn);
    }
  }

  function renderAttachment() {
    if (!attachment) {
      attBox.hidden = true;
      attImg.removeAttribute("src");
      return;
    }
    attBox.hidden = false;
    attImg.src = `data:${attachment.mimeType};base64,${attachment.base64}`;
    attName.textContent = attachment.fileName;
  }

  function setMode(next) {
    mode = next === "plan" ? "plan" : "auto";
    for (const btn of modeBtns) {
      btn.classList.toggle("active", btn.dataset.mode === mode);
    }
  }

  function buildProjectDropdown(list, preserveSelection) {
    projectByKey = new Map();
    projectSelect.innerHTML = "";

    // Always include explicit unselected placeholder — NEVER silently fall back to last-used or first project.
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent =
      list.some((p) => p.online && !p.stale)
        ? "请选择目标设备与项目（必选）…"
        : "暂无可用的在线项目";
    projectSelect.appendChild(placeholder);

    // Group projects by device (profileId) so same-named projects across devices are unmistakable.
    const groups = new Map();
    for (const p of list) {
      const groupKey = p.profileId || p.profileName || "default";
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          profileId: p.profileId || "",
          profileName: p.profileName || p.nodeName || "未知设备",
          online: Boolean(p.online && !p.stale),
          items: [],
        };
        groups.set(groupKey, group);
      }
      if (p.online && !p.stale) group.online = true;
      group.items.push(p);
    }

    for (const group of groups.values()) {
      const optgroup = document.createElement("optgroup");
      optgroup.label = group.online
        ? `${group.profileName} · 在线`
        : `${group.profileName} · 离线（已过期）`;

      for (const p of group.items) {
        const key = ui.makeProjectOptionKey(p);
        projectByKey.set(key, p);

        const opt = document.createElement("option");
        opt.value = key;
        const deviceLabel = p.profileName || group.profileName;
        const projLabel = p.isGeneral || p.id === "__general__" ? "通用对话" : p.name || p.id;
        const available = Boolean(p.online && !p.stale);
        // Include device name directly in option text so closed <select> always shows device clearly.
        opt.textContent = available
          ? `${deviceLabel} / ${projLabel}`
          : `${deviceLabel} / ${projLabel}（离线 · 已过期）`;
        opt.disabled = !available;
        optgroup.appendChild(opt);
      }

      projectSelect.appendChild(optgroup);
    }

    if (preserveSelection && explicitSelectionKey) {
      const prevProj = projectByKey.get(explicitSelectionKey);
      if (prevProj && prevProj.online && !prevProj.stale) {
        projectSelect.value = explicitSelectionKey;
        projectSelect.classList.remove("needs-selection");
        return;
      }
      // Previously selected project went offline or disappeared; clear and warn user.
      explicitSelectionKey = "";
      projectSelect.value = "";
      setStatus("之前选择的目标设备或项目当前不可用，请重新明确选择目标项目。", "warn");
    } else {
      explicitSelectionKey = "";
      projectSelect.value = "";
    }
  }

  async function refreshProjects(options = {}) {
    if (!invoke) return;
    const preserveSelection = options.preserveSelection !== false;
    if (refreshInFlight) {
      refreshPending = true;
      return;
    }
    refreshInFlight = true;
    try {
      const res = await invoke("desktop_quick_list_projects");
      const total = Number(res?.totalSourceCount ?? 0);
      const online = Number(res?.onlineSourceCount ?? 0);

      if (total > 0) {
        hubBadge.textContent = `${online}/${total} 台设备在线`;
        hubBadge.className = `badge ${online > 0 ? "badge-ok" : "badge-err"}`;
      } else if (res?.hubName) {
        hubBadge.textContent = res.hubName;
        hubBadge.className = `badge ${res.connected ? "badge-ok" : "badge-err"}`;
      } else {
        hubBadge.textContent = "未加入设备";
        hubBadge.className = "badge badge-warn";
      }

      projects = Array.isArray(res?.projects) ? res.projects : [];
      buildProjectDropdown(projects, preserveSelection);

      if (total === 0 && !res?.connected) {
        setStatus("尚未加入任何设备，请先在工作空间中连接 WSL / SSH 或已有服务。", "warn", [
          {
            label: "打开工作空间",
            primary: true,
            onClick: () => void openWorkspaceOverview(),
          },
        ]);
      } else if (!res?.connected || (total > 0 && online === 0)) {
        setStatus(res?.error || "已加入的设备当前均不可达，无法派发新任务。", "err", [
          {
            label: "刷新",
            onClick: () => void manualRefresh(),
          },
        ]);
      } else if (online < total) {
        const offlineCount = total - online;
        setStatus(`有 ${offlineCount} 台设备当前离线（其已过期项目已禁用写入），仅可向在线设备派发。`, "warn");
      } else if (!options.keepStatus) {
        setStatus("");
      }
    } catch (err) {
      setStatus(String(err), "err");
    } finally {
      refreshInFlight = false;
      if (refreshPending) {
        refreshPending = false;
        void refreshProjects({ preserveSelection: true, keepStatus: true });
      }
    }
  }

  async function manualRefresh() {
    if (!invoke) return;
    try {
      await invoke("desktop_refresh_workspace", { profileId: null });
    } catch {
      // Fallback to snapshot read even if refresh reports partial failure.
    }
    await refreshProjects({ preserveSelection: true });
  }

  async function openWorkspaceOverview() {
    if (!invoke) return;
    try {
      await invoke("desktop_hide_quickbar");
      await invoke("desktop_open_overview");
    } catch {
      await invoke("desktop_open_workspace", {
        route: "/",
        profileId: null,
        runtimeId: null,
        mode: null,
      }).catch(() => {});
    }
  }

  async function dispatch(openMainWindow) {
    if (busy || !invoke) return;
    const selectedKey = projectSelect.value;
    const proj = selectedKey ? projectByKey.get(selectedKey) : null;

    if (!proj) {
      projectSelect.classList.add("needs-selection");
      setStatus("请先明确选择目标设备和项目（不会自动写入最近使用的项目）。", "warn");
      projectSelect.focus();
      return;
    }
    if (!proj.online || proj.stale) {
      projectSelect.classList.add("needs-selection");
      setStatus(`「${proj.profileName || "目标设备"}」当前离线，已过期项目不可写入，请重新选择在线项目。`, "err");
      projectSelect.focus();
      return;
    }

    const text = promptInput.value.trim();
    if (!text && !attachment) {
      setStatus("请输入任务描述或粘贴图片附件。", "warn");
      promptInput.focus();
      return;
    }

    projectSelect.classList.remove("needs-selection");
    busy = true;
    sendBtn.disabled = true;
    const targetName = `${proj.profileName || proj.profileId} / ${proj.isGeneral ? "通用对话" : proj.name}`;
    setStatus(`正在派发至 ${targetName}…`, "info");

    try {
      await invoke("desktop_quick_dispatch_task", {
        input: {
          profileId: proj.profileId,
          runtimeId: proj.runtimeId ?? null,
          generation: proj.generation ?? null,
          projectId: proj.id,
          nodeId: proj.nodeId || null,
          prompt: text,
          mode,
          attachment,
          openMainWindow: Boolean(openMainWindow),
        },
      });
      // Reset draft AND require explicit selection for next dispatch.
      promptInput.value = "";
      attachment = null;
      explicitSelectionKey = "";
      projectSelect.value = "";
      renderAttachment();
      setStatus("");
    } catch (err) {
      if (ui.isTimeoutError(err)) {
        setStatus("结果未知，请刷新确认（请勿盲目重复提交，先刷新工作空间核对任务是否已创建）。", "warn", [
          {
            label: "刷新确认",
            primary: true,
            onClick: () => void manualRefresh(),
          },
          {
            label: "打开工作空间",
            onClick: () => void openWorkspaceOverview(),
          },
        ]);
      } else {
        setStatus(String(err), "err");
        void refreshProjects({ preserveSelection: true, keepStatus: true });
      }
    } finally {
      busy = false;
      sendBtn.disabled = false;
    }
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.readAsDataURL(file);
    });
  }

  projectSelect.addEventListener("change", () => {
    explicitSelectionKey = projectSelect.value;
    projectSelect.classList.remove("needs-selection");
    if (explicitSelectionKey) {
      setStatus("");
    }
  });

  for (const btn of modeBtns) {
    btn.onclick = () => setMode(btn.dataset.mode);
  }

  attRemove.onclick = () => {
    attachment = null;
    renderAttachment();
  };

  closeBtn.onclick = () => void invoke?.("desktop_hide_quickbar");
  openMainBtn.onclick = () => void openWorkspaceOverview();
  sendBtn.onclick = () => void dispatch(false);

  promptInput.addEventListener("paste", async (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((i) => i.type && i.type.startsWith("image/"));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    try {
      const base64 = await fileToBase64(file);
      attachment = {
        fileName: file.name || `paste-${Date.now()}.png`,
        mimeType: file.type || "image/png",
        base64,
      };
      renderAttachment();
      setStatus("");
    } catch (err) {
      setStatus(String(err), "err");
    }
  });

  promptInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      void invoke?.("desktop_hide_quickbar");
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void dispatch(e.metaKey || e.ctrlKey);
    }
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      void invoke?.("desktop_hide_quickbar");
    }
  });

  if (listen) {
    void listen("desktop:quickbar-opened", () => {
      // If user has no in-progress draft, require fresh explicit project selection every open.
      const hasDraft = Boolean(promptInput.value.trim() || attachment);
      if (!hasDraft) {
        explicitSelectionKey = "";
      }
      void refreshProjects({ preserveSelection: hasDraft });
      setTimeout(() => {
        if (!projectSelect.value) {
          projectSelect.focus();
        } else {
          promptInput.focus();
        }
      }, 30);
    });

    void listen("desktop:workspace-changed", () => {
      void refreshProjects({ preserveSelection: true, keepStatus: true });
    });
  }

  if (/Mac/i.test(navigator.platform || navigator.userAgent || "")) {
    document.body.classList.add("is-macos");
    if (hintEl) hintEl.textContent = "↩ 静默派发 · ⌘↩ 派发并跳转";
  }

  void refreshProjects({ preserveSelection: false });
})();
