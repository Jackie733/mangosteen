(() => {
  const tauri = window.__TAURI__;
  const invoke = tauri?.core?.invoke;
  const listen = tauri?.event?.listen;
  const ui = window.MgsDesktopUI;

  const $ = (id) => document.getElementById(id);
  const dotEl = $("tray-dot");
  const hubNameEl = $("tray-hub-name");
  const sourceBadgeEl = $("tray-source-badge");
  const statusEl = $("tray-status");
  const statusTextEl = $("tray-status-text");
  const statusActionsEl = $("tray-status-actions");
  const unreachableStripEl = $("tray-unreachable");
  const unreachableTextEl = $("tray-unreachable-text");
  const unreachableOpenBtn = $("tray-unreachable-open");
  const secElicitations = $("sec-elicitations");
  const elicitListEl = $("tray-elicitations");
  const taskListEl = $("tray-tasks");
  const emptyEl = $("tray-empty");
  const refreshBtn = $("tray-refresh");

  const inFlightElicits = new Set();
  let refreshInFlight = false;
  let refreshPending = false;
  let transientBannerUntil = 0;

  function setStatus(text, tone = "", actions = [], stickyMs = 0) {
    if (!text) {
      statusEl.hidden = true;
      statusTextEl.textContent = "";
      statusActionsEl.innerHTML = "";
      transientBannerUntil = 0;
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
    transientBannerUntil = stickyMs > 0 ? Date.now() + stickyMs : 0;
  }

  async function openOverview() {
    if (!invoke) return;
    await invoke("desktop_hide_tray_popover").catch(() => {});
    try {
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

  async function focusTask(target) {
    if (!invoke) return;
    try {
      await invoke("desktop_focus_task", {
        profileId: target.profileId || null,
        runtimeId: target.runtimeId ?? null,
        projectId: target.projectId || null,
        taskId: target.taskId || target.id || null,
      });
    } catch (err) {
      setStatus(String(err), "err");
    }
  }

  async function answerElicitation(item, action, content, cardEl) {
    if (!invoke) return;
    const key = ui.makeElicitationKey(item);
    if (inFlightElicits.has(key)) return;
    inFlightElicits.add(key);

    const buttons = cardEl ? Array.from(cardEl.querySelectorAll("button")) : [];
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
        setStatus(outcome.bannerText, "info", [], 5000);
        await refresh({ keepStatus: true });
      } else if (outcome.kind === "timeout") {
        setStatus(
          outcome.bannerText,
          "warn",
          [{ label: "立即刷新", primary: true, onClick: () => void manualRefresh() }],
          12000,
        );
      } else if (outcome.kind === "ok") {
        setStatus(outcome.bannerText, "ok", [], 3500);
        await refresh({ keepStatus: true });
      } else {
        setStatus(outcome.bannerText, "err", [], 6000);
        await refresh({ keepStatus: true });
      }
    } catch (err) {
      const outcome = ui.formatAnswerOutcome(null, err);
      if (outcome.kind === "conflict") {
        setStatus(outcome.bannerText, "info", [], 5000);
        await refresh({ keepStatus: true });
      } else if (outcome.kind === "timeout") {
        setStatus(
          outcome.bannerText,
          "warn",
          [{ label: "立即刷新", primary: true, onClick: () => void manualRefresh() }],
          12000,
        );
      } else {
        setStatus(outcome.bannerText, "err", [], 6000);
      }
    } finally {
      inFlightElicits.delete(key);
      for (const b of buttons) b.disabled = false;
    }
  }

  function renderElicitations(items) {
    elicitListEl.innerHTML = "";
    secElicitations.hidden = items.length === 0;
    for (const item of items) {
      const card = document.createElement("div");
      card.className = "tray-card elicit";

      const top = document.createElement("div");
      top.className = "tray-card-row";

      const title = document.createElement("div");
      title.className = "tray-card-title";
      title.textContent = item.taskTitle || item.taskId || "待确认提问";
      title.title = title.textContent;

      top.appendChild(title);

      const tags = document.createElement("div");
      tags.className = "tray-card-tags";

      const deviceBadge = document.createElement("span");
      deviceBadge.className = "badge badge-device";
      deviceBadge.textContent = item.profileName || item.profileId || "未知设备";
      tags.appendChild(deviceBadge);

      const projBadge = document.createElement("span");
      projBadge.className = "badge";
      projBadge.textContent =
        item.projectName || (item.projectId === "__general__" ? "通用对话" : item.projectId || "项目");
      tags.appendChild(projBadge);

      const msg = document.createElement("div");
      msg.className = "tray-card-sub";
      msg.textContent = item.message || "AI 正在等待你的输入";

      const actions = document.createElement("div");
      actions.className = "tray-card-actions";

      const quick = ui.extractQuickElicitationChoices(item);
      if (quick.simple && quick.kind === "confirm") {
        const okBtn = document.createElement("button");
        okBtn.type = "button";
        okBtn.className = "btn btn-xs btn-primary";
        okBtn.textContent = "批准";
        okBtn.onclick = () => void answerElicitation(item, "accept", {}, card);

        const denyBtn = document.createElement("button");
        denyBtn.type = "button";
        denyBtn.className = "btn btn-xs btn-danger";
        denyBtn.textContent = "拒绝";
        denyBtn.onclick = () => void answerElicitation(item, "decline", null, card);

        actions.appendChild(okBtn);
        actions.appendChild(denyBtn);
      } else if (quick.simple && quick.kind === "boolean") {
        const yesBtn = document.createElement("button");
        yesBtn.type = "button";
        yesBtn.className = "btn btn-xs btn-primary";
        yesBtn.textContent = "是";
        yesBtn.onclick = () => void answerElicitation(item, "accept", { [quick.key]: true }, card);

        const noBtn = document.createElement("button");
        noBtn.type = "button";
        noBtn.className = "btn btn-xs";
        noBtn.textContent = "否";
        noBtn.onclick = () => void answerElicitation(item, "accept", { [quick.key]: false }, card);

        actions.appendChild(yesBtn);
        actions.appendChild(noBtn);
      } else if (quick.simple && quick.kind === "enum") {
        for (let idx = 0; idx < quick.options.length; idx++) {
          const opt = quick.options[idx];
          const label = quick.labels?.[idx] ?? String(opt);
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "btn btn-xs";
          btn.textContent = String(label);
          btn.onclick = () => void answerElicitation(item, "accept", { [quick.key]: opt }, card);
          actions.appendChild(btn);
        }
      }

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-xs";
      openBtn.textContent = "去主窗查看";
      openBtn.onclick = () => void focusTask(item);
      actions.appendChild(openBtn);

      card.appendChild(top);
      card.appendChild(tags);
      card.appendChild(msg);
      card.appendChild(actions);
      elicitListEl.appendChild(card);
    }
  }

  function renderEmptyState(kind, detailText) {
    emptyEl.hidden = false;
    emptyEl.className = `tray-empty${kind === "unreachable" ? " tone-err" : ""}`;
    emptyEl.innerHTML = "";

    const title = document.createElement("strong");
    const desc = document.createElement("span");

    if (kind === "no_devices") {
      title.textContent = "尚未加入设备";
      desc.textContent = "前往工作空间连接本机 WSL、SSH 设备或已有服务。";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-xs btn-primary";
      btn.textContent = "打开工作空间";
      btn.onclick = () => void openOverview();
      emptyEl.appendChild(title);
      emptyEl.appendChild(desc);
      emptyEl.appendChild(btn);
    } else if (kind === "unreachable") {
      title.textContent = "设备不可达";
      desc.textContent = detailText || "已加入设备当前均离线或需要处理，请打开工作空间查看详情。";
      const row = document.createElement("div");
      row.className = "tray-card-actions";
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-xs";
      retryBtn.textContent = "重试连接";
      retryBtn.onclick = () => void manualRefresh();
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-xs btn-primary";
      openBtn.textContent = "查看设备";
      openBtn.onclick = () => void openOverview();
      row.appendChild(retryBtn);
      row.appendChild(openBtn);
      emptyEl.appendChild(title);
      emptyEl.appendChild(desc);
      emptyEl.appendChild(row);
    } else {
      title.textContent = "无待处理项";
      desc.textContent = "所有在线设备当前暂无待处理或运行中任务。";
      emptyEl.appendChild(title);
      emptyEl.appendChild(desc);
    }
  }

  function renderTasks(tasks, emptyKind, emptyDetail) {
    taskListEl.innerHTML = "";
    if (tasks.length === 0) {
      renderEmptyState(emptyKind, emptyDetail);
      return;
    }
    emptyEl.hidden = true;

    for (const t of tasks.slice(0, 16)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tray-card clickable";
      btn.onclick = () => void focusTask(t);

      const top = document.createElement("div");
      top.className = "tray-card-row";

      const title = document.createElement("span");
      title.className = "tray-card-title";
      title.textContent = t.title || t.taskId || t.id || "未命名任务";
      title.title = title.textContent;

      const meta = ui.taskStatusMeta(t.derivedStatus || (t.isRunning ? "running" : "needs_attention"));
      const stBadge = document.createElement("span");
      stBadge.className = `badge badge-${meta.tone === "muted" ? "info" : meta.tone}`;
      stBadge.textContent = meta.label;

      top.appendChild(title);
      top.appendChild(stBadge);

      const tags = document.createElement("div");
      tags.className = "tray-card-tags";

      const deviceBadge = document.createElement("span");
      deviceBadge.className = "badge badge-device";
      deviceBadge.textContent = t.profileName || t.profileId || "未知设备";
      tags.appendChild(deviceBadge);

      const projBadge = document.createElement("span");
      projBadge.className = "badge";
      projBadge.textContent =
        t.projectName || (t.isGeneral || t.projectId === "__general__" ? "通用对话" : t.projectId || "任务");
      tags.appendChild(projBadge);

      if (t.updatedAt) {
        const timeBadge = document.createElement("span");
        timeBadge.className = "time-label";
        timeBadge.style.marginLeft = "auto";
        timeBadge.textContent = ui.formatRelativeTime(t.updatedAt);
        tags.appendChild(timeBadge);
      }

      const sub = document.createElement("div");
      sub.className = "tray-card-sub";
      sub.textContent = t.attentionReason || (t.isRunning ? "正在执行中…" : "点击直达所属设备查看");

      btn.appendChild(top);
      btn.appendChild(tags);
      btn.appendChild(sub);
      taskListEl.appendChild(btn);
    }
  }

  async function refresh(options = {}) {
    if (!invoke) return;
    if (refreshInFlight) {
      refreshPending = true;
      return;
    }
    refreshInFlight = true;
    if (!options.keepStatus && Date.now() >= transientBannerUntil) {
      setStatus("");
    }
    try {
      const snap = await invoke("desktop_tray_snapshot");
      const sources = Array.isArray(snap?.sources) ? snap.sources : [];
      const total = Number(snap?.totalSourceCount ?? sources.length);
      const onlineSources = sources.filter((s) => s.status === "online" && !s.stale);
      const online = Number(snap?.onlineSourceCount ?? onlineSources.length);
      const unreachableSources = sources.filter((s) => s.status !== "online" || s.stale);

      hubNameEl.textContent = total > 1 ? "工作空间" : snap?.hubName || "工作空间";
      if (total > 0) {
        sourceBadgeEl.hidden = false;
        sourceBadgeEl.textContent = `${online}/${total} 在线`;
        sourceBadgeEl.className = `badge ${
          online === total ? "badge-ok" : online > 0 ? "badge-warn" : "badge-err"
        }`;
      } else {
        sourceBadgeEl.hidden = true;
      }

      if (total === 0) {
        dotEl.className = "status-dot";
      } else if (online === total) {
        dotEl.className = "status-dot online";
      } else if (online > 0) {
        dotEl.className = "status-dot warn";
      } else {
        dotEl.className = "status-dot offline";
      }

      if (online > 0 && unreachableSources.length > 0) {
        unreachableStripEl.hidden = false;
        const names = unreachableSources
          .map((s) => `${s.name}（${ui.connectionStatusMeta(s.status).label}）`)
          .join("、");
        unreachableTextEl.textContent = `不可达设备：${names}`;
      } else {
        unreachableStripEl.hidden = true;
      }

      if (total === 0 && !snap?.connected) {
        secElicitations.hidden = true;
        renderTasks([], "no_devices", "");
        return;
      }

      if (!snap?.connected || (total > 0 && online === 0)) {
        secElicitations.hidden = true;
        const details = unreachableSources
          .map((s) => `${s.name}（${ui.connectionStatusMeta(s.status).label}${s.error ? `: ${s.error}` : ""}）`)
          .join("；");
        renderTasks([], "unreachable", snap?.error || details);
        return;
      }

      // Filter strictly to online sources & deduplicate by (runtimeId || profileId, projectId, taskId).
      const onlineIds = new Set(onlineSources.map((s) => s.profileId));
      const rawElicits = Array.isArray(snap?.elicitations) ? snap.elicitations : [];
      const elicitations = [];
      const seenElicits = new Set();
      for (const el of rawElicits) {
        if (sources.length > 0 && el.profileId && !onlineIds.has(el.profileId)) continue;
        const key = ui.makeElicitationKey(el);
        if (seenElicits.has(key)) continue;
        seenElicits.add(key);
        elicitations.push(el);
      }

      const rawTasks = Array.isArray(snap?.tasks) ? snap.tasks : [];
      const tasks = [];
      const seenTasks = new Set();
      for (let idx = 0; idx < rawTasks.length; idx++) {
        const t = rawTasks[idx];
        if (sources.length > 0 && t.profileId && !onlineIds.has(t.profileId)) continue;
        const normalized = {
          ...t,
          taskId: t.taskId || t.id,
          _sourceOrder: idx,
        };
        const key = ui.makeTaskIdentityKey(normalized);
        if (seenTasks.has(key)) continue;
        seenTasks.add(key);
        tasks.push(normalized);
      }
      tasks.sort(ui.compareWorkspaceInboxItems);

      renderElicitations(elicitations);
      renderTasks(tasks, "clear", "");
    } catch (err) {
      setStatus(String(err), "err");
    } finally {
      refreshInFlight = false;
      if (refreshPending) {
        refreshPending = false;
        void refresh({ keepStatus: true });
      }
    }
  }

  async function manualRefresh() {
    if (!invoke) return;
    refreshBtn.disabled = true;
    try {
      await invoke("desktop_refresh_workspace", { profileId: null });
    } catch {
      // Proceed to read latest cached snapshot.
    } finally {
      refreshBtn.disabled = false;
    }
    await refresh();
  }

  refreshBtn.onclick = () => void manualRefresh();
  unreachableOpenBtn.onclick = () => void openOverview();
  $("tray-quickbar").onclick = () => void invoke?.("desktop_open_quickbar");
  $("tray-launcher").onclick = () => void invoke?.("desktop_open_launcher");
  $("tray-open-main").onclick = () => void openOverview();

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      void invoke?.("desktop_hide_tray_popover");
    }
  });

  if (listen) {
    void listen("desktop:tray-opened", () => {
      void refresh();
    });
    void listen("desktop:workspace-changed", () => {
      void refresh({ keepStatus: true });
    });
  }

  if (/Mac/i.test(navigator.platform || navigator.userAgent || "")) {
    document.body.classList.add("is-macos");
  }

  void refresh();
})();
