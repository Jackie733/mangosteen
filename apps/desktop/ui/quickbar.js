(() => {
  const tauri = window.__TAURI__;
  const invoke = tauri?.core?.invoke;
  const listen = tauri?.event?.listen;

  const $ = (id) => document.getElementById(id);
  const hubBadge = $("qb-hub-name");
  const projectSelect = $("qb-project");
  const promptInput = $("qb-prompt");
  const statusEl = $("qb-status");
  const sendBtn = $("qb-send");
  const openMainBtn = $("qb-open-main");
  const closeBtn = $("qb-close");
  const screenshotBtn = $("qb-screenshot");
  const attBox = $("qb-attachment");
  const attImg = $("qb-att-preview");
  const attName = $("qb-att-name");
  const attRemove = $("qb-att-remove");
  const modeBtns = Array.from(document.querySelectorAll(".seg-btn"));

  let projects = [];
  let mode = "auto";
  let attachment = null; // { fileName, mimeType, base64 }
  let busy = false;

  function setStatus(text, tone = "") {
    if (!text) {
      statusEl.hidden = true;
      return;
    }
    statusEl.hidden = false;
    statusEl.className = `status-banner${tone ? ` ${tone}` : ""}`;
    statusEl.textContent = text;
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

  async function refreshProjects() {
    if (!invoke) return;
    setStatus("");
    try {
      const res = await invoke("desktop_quick_list_projects");
      hubBadge.textContent = res.hubName || (res.connected ? "已连接" : "未连接");
      if (!res.connected) {
        projects = [];
        projectSelect.innerHTML = "";
        setStatus(res.error || "当前 Hub 不可达", "err");
        return;
      }
      projects = res.projects || [];
      const prev = projectSelect.value;
      projectSelect.innerHTML = "";
      for (const p of projects) {
        const opt = document.createElement("option");
        opt.value = p.id;
        const suffix = p.isGeneral
          ? " · 通用"
          : p.nodeName && p.nodeId !== "local"
            ? ` · ${p.nodeName}${p.online ? "" : " (离线)"}`
            : "";
        opt.textContent = `${p.name}${suffix}`;
        opt.disabled = !p.online;
        projectSelect.appendChild(opt);
      }
      const preferred =
        (prev && projects.some((p) => p.id === prev && p.online) && prev) ||
        (res.activeProjectId && projects.some((p) => p.id === res.activeProjectId && p.online) && res.activeProjectId) ||
        projects.find((p) => p.online)?.id ||
        "";
      if (preferred) projectSelect.value = preferred;
    } catch (err) {
      setStatus(String(err), "err");
    }
  }

  async function dispatch(openMainWindow) {
    if (busy || !invoke) return;
    const projectId = projectSelect.value;
    const text = promptInput.value.trim();
    if (!projectId) {
      setStatus("请选择一个可用的目标项目", "warn");
      return;
    }
    if (!text && !attachment) {
      setStatus("请输入任务描述或附带截图", "warn");
      promptInput.focus();
      return;
    }
    const proj = projects.find((p) => p.id === projectId);
    busy = true;
    sendBtn.disabled = true;
    setStatus("正在派发任务…");
    try {
      await invoke("desktop_quick_dispatch_task", {
        input: {
          projectId,
          nodeId: proj?.nodeId || null,
          prompt: text,
          mode,
          attachment,
          openMainWindow: Boolean(openMainWindow),
        },
      });
      promptInput.value = "";
      attachment = null;
      renderAttachment();
      setStatus("");
    } catch (err) {
      setStatus(String(err), "err");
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

  for (const btn of modeBtns) {
    btn.onclick = () => setMode(btn.dataset.mode);
  }

  attRemove.onclick = () => {
    attachment = null;
    renderAttachment();
  };

  closeBtn.onclick = () => void invoke?.("desktop_hide_quickbar");
  openMainBtn.onclick = () => void invoke?.("desktop_open_workspace", { route: "/" });
  sendBtn.onclick = () => void dispatch(false);

  screenshotBtn.onclick = async () => {
    if (!invoke || busy) return;
    setStatus("请框选屏幕区域…");
    try {
      await invoke("desktop_hide_quickbar");
      const shot = await invoke("desktop_capture_screenshot");
      await invoke("desktop_open_quickbar");
      if (!shot || shot.cancelled || !shot.base64) {
        setStatus("");
        return;
      }
      attachment = {
        fileName: shot.fileName || "screenshot.png",
        mimeType: shot.mimeType || "image/png",
        base64: shot.base64,
      };
      renderAttachment();
      setStatus("");
      promptInput.focus();
    } catch (err) {
      await invoke("desktop_open_quickbar");
      setStatus(String(err), "err");
    }
  };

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
      void refreshProjects();
      setTimeout(() => promptInput.focus(), 30);
    });
  }

  if (/Mac/i.test(navigator.platform || navigator.userAgent || "")) {
    document.body.classList.add("is-macos");
    const hint = document.querySelector(".quickbar-foot .small-hint");
    if (hint) hint.textContent = "↩ 静默派发 · ⌘↩ 派发并跳转";
  }

  void refreshProjects();
})();
