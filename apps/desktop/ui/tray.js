(() => {
  const tauri = window.__TAURI__;
  const invoke = tauri?.core?.invoke;
  const listen = tauri?.event?.listen;

  const $ = (id) => document.getElementById(id);
  const dotEl = $("tray-dot");
  const hubNameEl = $("tray-hub-name");
  const statusEl = $("tray-status");
  const secElicitations = $("sec-elicitations");
  const elicitListEl = $("tray-elicitations");
  const taskListEl = $("tray-tasks");
  const emptyEl = $("tray-empty");

  function setStatus(text, tone = "") {
    if (!text) {
      statusEl.hidden = true;
      return;
    }
    statusEl.hidden = false;
    statusEl.className = `status-banner${tone ? ` ${tone}` : ""}`;
    statusEl.textContent = text;
  }

  function extractQuickElicitationChoices(item) {
    const fields = Array.isArray(item?.fields) ? item.fields : [];
    if (item?.mode === "url") {
      return { simple: false };
    }
    if (fields.length === 0) {
      return { simple: true, kind: "confirm" };
    }
    if (fields.length !== 1) return { simple: false };
    const field = fields[0];
    if (!field || field.secret) return { simple: false };
    const fieldKind = field.kind || field.type;
    if (fieldKind === "boolean") {
      return { simple: true, kind: "boolean", key: field.key };
    }
    if (
      (fieldKind === "single_select" || fieldKind === "select") &&
      Array.isArray(field.options) &&
      field.options.length > 0 &&
      field.options.length <= 4
    ) {
      return {
        simple: true,
        kind: "enum",
        key: field.key,
        options: field.options.map((opt) => (typeof opt === "string" ? opt : opt.value)),
        labels: field.options.map((opt) => (typeof opt === "string" ? opt : opt.label || opt.value)),
      };
    }
    return { simple: false };
  }

  async function answerElicitation(item, action, content) {
    if (!invoke) return;
    try {
      await invoke("desktop_tray_answer_elicitation", {
        input: {
          runId: item.runId,
          elicitationId: item.elicitationId,
          projectId: item.projectId || null,
          action,
          content: content ?? null,
        },
      });
      await refresh();
    } catch (err) {
      setStatus(String(err), "err");
    }
  }

  function renderElicitations(items) {
    elicitListEl.innerHTML = "";
    secElicitations.hidden = items.length === 0;
    for (const item of items) {
      const card = document.createElement("div");
      card.className = "tray-card elicit";

      const title = document.createElement("div");
      title.className = "tray-card-title";
      title.textContent = item.taskTitle || item.taskId || "待确认提问";

      const msg = document.createElement("div");
      msg.className = "tray-card-sub";
      msg.textContent = item.message || "AI 正在等待你的输入";

      const actions = document.createElement("div");
      actions.className = "tray-card-actions";

      const quick = extractQuickElicitationChoices(item);
      if (quick.simple && quick.kind === "confirm") {
        const okBtn = document.createElement("button");
        okBtn.type = "button";
        okBtn.className = "btn btn-sm btn-primary";
        okBtn.textContent = "批准";
        okBtn.onclick = () => void answerElicitation(item, "accept", {});

        const denyBtn = document.createElement("button");
        denyBtn.type = "button";
        denyBtn.className = "btn btn-sm btn-danger";
        denyBtn.textContent = "拒绝";
        denyBtn.onclick = () => void answerElicitation(item, "decline", null);

        actions.appendChild(okBtn);
        actions.appendChild(denyBtn);
      } else if (quick.simple && quick.kind === "boolean") {
        const yesBtn = document.createElement("button");
        yesBtn.type = "button";
        yesBtn.className = "btn btn-sm btn-primary";
        yesBtn.textContent = "是";
        yesBtn.onclick = () => void answerElicitation(item, "accept", { [quick.key]: true });

        const noBtn = document.createElement("button");
        noBtn.type = "button";
        noBtn.className = "btn btn-sm";
        noBtn.textContent = "否";
        noBtn.onclick = () => void answerElicitation(item, "accept", { [quick.key]: false });

        actions.appendChild(yesBtn);
        actions.appendChild(noBtn);
      } else if (quick.simple && quick.kind === "enum") {
        for (let idx = 0; idx < quick.options.length; idx++) {
          const opt = quick.options[idx];
          const label = quick.labels?.[idx] ?? String(opt);
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "btn btn-sm";
          btn.textContent = String(label);
          btn.onclick = () => void answerElicitation(item, "accept", { [quick.key]: opt });
          actions.appendChild(btn);
        }
      }

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-sm";
      openBtn.textContent = "去主窗查看";
      openBtn.onclick = () =>
        void invoke?.("desktop_focus_task", {
          projectId: item.projectId || null,
          taskId: item.taskId || null,
        });
      actions.appendChild(openBtn);

      card.appendChild(title);
      card.appendChild(msg);
      card.appendChild(actions);
      elicitListEl.appendChild(card);
    }
  }

  function renderTasks(tasks) {
    taskListEl.innerHTML = "";
    emptyEl.hidden = tasks.length > 0;
    for (const t of tasks.slice(0, 12)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tray-card clickable";
      btn.onclick = () =>
        void invoke?.("desktop_focus_task", {
          projectId: t.projectId || null,
          taskId: t.id || t.taskId || null,
        });

      const top = document.createElement("div");
      top.className = "tray-card-row";

      const title = document.createElement("span");
      title.className = "tray-card-title";
      title.textContent = t.title || t.id || "未命名任务";

      const tag = document.createElement("span");
      tag.className = "badge";
      tag.textContent = t.projectName || t.projectId || "任务";

      top.appendChild(title);
      top.appendChild(tag);

      const sub = document.createElement("div");
      sub.className = "tray-card-sub";
      sub.textContent = t.attentionReason || (t.activeRun ? "正在执行中…" : "点击直达任务");

      btn.appendChild(top);
      btn.appendChild(sub);
      taskListEl.appendChild(btn);
    }
  }

  async function refresh() {
    if (!invoke) return;
    setStatus("");
    try {
      const snap = await invoke("desktop_tray_snapshot");
      hubNameEl.textContent = snap.hubName || "Mangosteen";
      dotEl.className = `status-dot ${snap.connected ? "online" : "offline"}`;
      if (!snap.connected) {
        secElicitations.hidden = true;
        taskListEl.innerHTML = "";
        emptyEl.hidden = true;
        setStatus(snap.error || "无法连接到当前 Hub", "err");
        return;
      }
      const elicitations = snap.elicitations || [];
      const tasks = snap.tasks || [];
      renderElicitations(elicitations);
      renderTasks(tasks);
      await invoke("desktop_set_badge_count", { count: elicitations.length + tasks.length });
    } catch (err) {
      setStatus(String(err), "err");
    }
  }

  $("tray-refresh").onclick = () => void refresh();
  $("tray-quickbar").onclick = () => void invoke?.("desktop_open_quickbar");
  $("tray-launcher").onclick = () => void invoke?.("desktop_open_launcher");
  $("tray-open-main").onclick = () => void invoke?.("desktop_open_workspace", { route: "/" });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      void invoke?.("desktop_hide_tray_popover");
    }
  });

  if (listen) {
    void listen("desktop:tray-opened", () => {
      void refresh();
    });
  }

  if (/Mac/i.test(navigator.platform || navigator.userAgent || "")) {
    document.body.classList.add("is-macos");
  }

  void refresh();
})();
