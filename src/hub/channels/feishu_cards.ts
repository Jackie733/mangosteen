import type { ElicitationField } from "../../core/types.ts";
import type {
  AttentionCardPayload,
  ChannelCardPayload,
  CloseConfirmCardPayload,
  DiffCardPayload,
  ElicitationCardPayload,
  ModelsCardPayload,
  ProgressCardPayload,
  ProjectsCardPayload,
  ResultCardPayload,
  StatusCardPayload,
  TasksCardPayload,
} from "./cards.ts";
import { statusLabel, truncateBody } from "./format.ts";

export interface FeishuCardJson {
  schema: "2.0";
  config: { update_multi: true };
  header: {
    title: { tag: "plain_text"; content: string };
    subtitle?: { tag: "plain_text"; content: string };
    template: string;
  };
  body: {
    elements: Record<string, unknown>[];
  };
}

function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function markdown(content: string): Record<string, unknown> {
  return { tag: "markdown", content };
}

function hr(): Record<string, unknown> {
  return { tag: "hr" };
}

function button(
  label: string,
  value: Record<string, string>,
  opts: { type?: "default" | "primary" | "danger"; size?: "small" | "medium"; width?: "default" | "fill"; disabled?: boolean } = {},
): Record<string, unknown> {
  return {
    tag: "button",
    text: { tag: "plain_text", content: shorten(label, 40) },
    type: opts.type ?? "default",
    size: opts.size ?? "small",
    ...(opts.width ? { width: opts.width } : {}),
    ...(opts.disabled ? { disabled: true } : {}),
    behaviors: [{ type: "callback", value }],
  };
}

function linkButton(
  label: string,
  url: string,
  opts: { type?: "default" | "primary"; size?: "small" | "medium" } = {},
): Record<string, unknown> {
  return {
    tag: "button",
    text: { tag: "plain_text", content: shorten(label, 40) },
    type: opts.type ?? "default",
    size: opts.size ?? "small",
    behaviors: [
      {
        type: "open_url",
        default_url: url,
        pc_url: url,
        ios_url: url,
        android_url: url,
      },
    ],
  };
}

function buttonRow(buttons: Record<string, unknown>[]): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: buttons.map((btn) => ({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [btn],
    })),
  };
}

function splitRow(leftMarkdown: string, rightButtons: Record<string, unknown>[]): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: [markdown(leftMarkdown)],
      },
      ...rightButtons.map((btn) => ({
        tag: "column",
        width: "auto",
        vertical_align: "center",
        elements: [btn],
      })),
    ],
  };
}

function buildTasksCard(card: TasksCardPayload): FeishuCardJson {
  const elements: Record<string, unknown>[] = [];
  if (card.items.length === 0) {
    elements.push(markdown("没有开放任务。直接发消息即可开启新对话。"));
  } else {
    for (const item of card.items) {
      const prefix = item.isFocus ? "★ " : "";
      const left = `${prefix}**#${item.index}** [${shorten(item.workspaceName, 12)}] ${shorten(item.title, 26)}\n<font color='grey'>${statusLabel(item.status)}</font>`;
      const actions: Record<string, unknown>[] = [];
      if (item.isFocus) {
        actions.push(button("当前", { action: "noop" }, { type: "default", disabled: true }));
      } else {
        actions.push(button("切换", { action: "use_task", taskId: item.taskId, projectId: item.projectId, origin: "tasks" }, { type: "primary" }));
      }
      if (item.isRunning) {
        actions.push(button("停止", { action: "stop_task", taskId: item.taskId, projectId: item.projectId, origin: "tasks" }, { type: "danger" }));
      }
      elements.push(splitRow(left, actions));
    }
  }
  elements.push(hr());
  elements.push(buttonRow([
    button("新会话", { action: "new_chat" }, { type: "default" }),
    button("刷新", { action: "refresh_tasks" }, { type: "default" }),
  ]));
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: "最近开放任务" },
      subtitle: { tag: "plain_text", content: "点击「切换」设为当前任务，之后直接发消息即可续聊" },
      template: "blue",
    },
    body: { elements },
  };
}

function buildProjectsCard(card: ProjectsCardPayload): FeishuCardJson {
  const elements: Record<string, unknown>[] = [];
  for (const item of card.items) {
    const tags = [
      item.isDefault ? "默认" : null,
      card.pendingProjectId === item.id ? "待发消息" : null,
    ].filter(Boolean).join(" · ");
    const left = `**#${item.index}** ${shorten(item.name, 20)}${tags ? ` <font color='blue'>（${tags}）</font>` : ""}\n<font color='grey'>${item.id}</font>`;
    const selected = card.pendingProjectId === item.id;
    elements.push(splitRow(left, [
      button(
        selected ? "已选定" : "在此新建",
        { action: "pick_project", projectId: item.id },
        { type: selected ? "default" : "primary", disabled: selected },
      ),
    ]));
  }
  if (card.pendingProjectId) {
    elements.push(hr());
    elements.push(markdown("下一条直接发送的消息会在已选定项目中创建任务。"));
  }
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: "工作空间与项目" },
      subtitle: { tag: "plain_text", content: "点击「在此新建」后，直接发下一条消息即可在该项目建任务" },
      template: "blue",
    },
    body: { elements },
  };
}

function buildModelsCard(card: ModelsCardPayload): FeishuCardJson {
  const elements: Record<string, unknown>[] = [];
  const current = card.current;
  const currentLabel = current
    ? `${current.harness} / ${current.model}${current.reasoningEffort ? ` (${current.reasoningEffort})` : ""}`
    : "自动路由（跟随项目与全局默认）";

  if (card.items.length === 0) {
    elements.push(markdown("当前没有可用的模型，请在 MGS「全局设置 → CLI 与模型」中检查配置。"));
  } else {
    let lastHarness = "";
    for (const item of card.items) {
      if (item.harness !== lastHarness) {
        if (lastHarness) elements.push(hr());
        elements.push(markdown(`**${shorten(item.harnessLabel, 20)}** <font color='grey'>(${item.harness})</font>`));
        lastHarness = item.harness;
      }
      const selected = Boolean(current && current.harness === item.harness && current.model === item.model);
      const display = item.label && item.label !== item.model
        ? `**#${item.index}** ${shorten(item.label, 24)} <font color='grey'>${shorten(item.model, 24)}</font>`
        : `**#${item.index}** ${shorten(item.model, 32)}`;
      elements.push(splitRow(selected ? `★ ${display}` : display, [
        button(
          selected ? "当前" : "选择",
          { action: "select_model", harness: item.harness, model: item.model, ...(card.nodeId ? { nodeId: card.nodeId } : {}) },
          { type: selected ? "default" : "primary", disabled: selected },
        ),
      ]));
    }
  }

  const selectedItem = current
    ? card.items.find((item) => item.harness === current.harness && item.model === current.model)
    : undefined;
  const efforts = selectedItem && !selectedItem.effortLocked ? selectedItem.supportedEfforts : undefined;
  if (current && efforts && efforts.length > 1) {
    const activeEffort = current.reasoningEffort ?? selectedItem?.defaultEffort;
    elements.push(hr());
    elements.push(markdown("**思考深度**"));
    elements.push(buttonRow(
      efforts.slice(0, 5).map((effort) =>
        button(
          effort,
          { action: "select_effort", effort, ...(card.nodeId ? { nodeId: card.nodeId } : {}) },
          { type: activeEffort === effort ? "primary" : "default", disabled: activeEffort === effort },
        ),
      ),
    ));
  }

  elements.push(hr());
  elements.push(buttonRow([
    button("恢复自动路由", { action: "reset_model", ...(card.nodeId ? { nodeId: card.nodeId } : {}) }, { type: "default", disabled: !current }),
  ]));

  const subtitlePrefix = card.nodeName ? `[${shorten(card.nodeName, 14)}] ` : "";
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: "切换模型" },
      subtitle: { tag: "plain_text", content: `${subtitlePrefix}当前：${shorten(currentLabel, 44)}` },
      template: "blue",
    },
    body: { elements },
  };
}

function buildStatusCard(card: StatusCardPayload): FeishuCardJson {
  const lines = [
    `**状态**：${statusLabel(card.status)}`,
    card.modelLabel ? `**模型**：${card.modelLabel}` : null,
    card.queuedCount > 0 ? `**排队**：${card.queuedCount} 条` : null,
    card.pendingElicitations > 0 ? `**等待回答**：${card.pendingElicitations} 个问题` : null,
    card.preview ? `\n**最近回复**\n${card.preview}` : null,
  ].filter(Boolean);
  const elements: Record<string, unknown>[] = [markdown(lines.join("\n"))];
  const actions: Record<string, unknown>[] = [];
  if (card.isRunning) {
    actions.push(button("停止运行", { action: "stop_task", taskId: card.taskId, projectId: card.projectId, origin: "status" }, { type: "danger" }));
  }
  if (card.isFocus) {
    actions.push(button("解除当前任务", { action: "end_focus", taskId: card.taskId }, { type: "default" }));
  } else if (card.status !== "closed") {
    actions.push(button("设为当前任务", { action: "use_task", taskId: card.taskId, projectId: card.projectId, origin: "status" }, { type: "primary" }));
  }
  actions.push(button("切换模型", { action: "open_models" }, { type: "default" }));
  actions.push(button("刷新", { action: "refresh_status", taskId: card.taskId, projectId: card.projectId }, { type: "default" }));
  if (card.openUrl) {
    actions.push(linkButton("在 MGS 打开", card.openUrl));
  }
  elements.push(hr());
  elements.push(buttonRow(actions));
  const subtitle = `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}${card.index ? ` #${card.index}` : ""}`;
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: card.heading ?? "任务状态" },
      subtitle: { tag: "plain_text", content: subtitle },
      template: card.isRunning ? "wathet" : card.status === "checks_failed" ? "red" : card.status === "ready_to_deliver" ? "green" : "blue",
    },
    body: { elements },
  };
}

function canRenderOptionButtons(fields: ElicitationField[]): ElicitationField | null {
  if (fields.length !== 1) return null;
  const field = fields[0]!;
  if (field.kind === "boolean") return field;
  if (field.kind === "single_select" && (field.options?.length ?? 0) > 0 && (field.options?.length ?? 0) <= 6) {
    return field;
  }
  return null;
}

function buildElicitationCard(card: ElicitationCardPayload): FeishuCardJson {
  const { item } = card;
  const elements: Record<string, unknown>[] = [];
  elements.push(markdown(item.message));

  if (card.resolvedStatus) {
    elements.push(hr());
    const icon = card.resolvedStatus === "accepted" ? "✅" : "⏹";
    elements.push(markdown(`${icon} ${card.resolvedSummary ?? (card.resolvedStatus === "accepted" ? "已提交回答，任务继续运行" : "已放弃回答")}`));
    return {
      schema: "2.0",
      config: { update_multi: true },
      header: {
        title: { tag: "plain_text", content: card.resolvedStatus === "accepted" ? "已确认" : "已取消确认" },
        subtitle: { tag: "plain_text", content: `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}` },
        template: card.resolvedStatus === "accepted" ? "green" : "grey",
      },
      body: { elements },
    };
  }

  const buttonField = canRenderOptionButtons(item.fields);
  if (buttonField) {
    const fieldTitle = buttonField.title.trim();
    if (fieldTitle && fieldTitle !== item.message.trim()) {
      elements.push(markdown(`**${fieldTitle}**`));
    }
    if (buttonField.description) elements.push(markdown(`<font color='grey'>${shorten(buttonField.description, 200)}</font>`));
    elements.push(hr());
    if (buttonField.kind === "boolean") {
      elements.push(buttonRow([
        button("是", {
          action: "answer_elicitation",
          projectId: card.projectId,
          taskId: card.taskId,
          runId: item.runId,
          elicitationId: item.elicitationId,
          fieldKey: buttonField.key,
          valueType: "boolean",
          value: "true",
          label: "是",
        }, { type: "primary" }),
        button("否", {
          action: "answer_elicitation",
          projectId: card.projectId,
          taskId: card.taskId,
          runId: item.runId,
          elicitationId: item.elicitationId,
          fieldKey: buttonField.key,
          valueType: "boolean",
          value: "false",
          label: "否",
        }, { type: "default" }),
        button("放弃回答", {
          action: "cancel_elicitation",
          projectId: card.projectId,
          taskId: card.taskId,
          runId: item.runId,
          elicitationId: item.elicitationId,
        }, { type: "default" }),
        ...(card.openUrl ? [linkButton("在 MGS 打开", card.openUrl)] : []),
      ]));
    } else {
      const options = buttonField.options ?? [];
      for (const [i, opt] of options.entries()) {
        const desc = opt.description ? ` — ${shorten(opt.description, 40)}` : "";
        elements.push(button(`${i + 1}. ${opt.label}${desc}`, {
          action: "answer_elicitation",
          projectId: card.projectId,
          taskId: card.taskId,
          runId: item.runId,
          elicitationId: item.elicitationId,
          fieldKey: buttonField.key,
          valueType: "string",
          value: opt.value,
          label: opt.label,
        }, { type: i === 0 ? "primary" : "default", width: "fill" }));
      }
      elements.push(buttonRow([
        button("放弃回答", {
          action: "cancel_elicitation",
          projectId: card.projectId,
          taskId: card.taskId,
          runId: item.runId,
          elicitationId: item.elicitationId,
        }, { type: "default" }),
        ...(card.openUrl ? [linkButton("在 MGS 打开", card.openUrl)] : []),
      ]));
      if (buttonField.customFieldKey) {
        elements.push(markdown("<font color='grey'>如需自定义回答，可直接「引用本卡片」输入文本。</font>"));
      }
    }
  } else {
    // Multi-field / multi-select / text / number: list fields clearly and support quote reply + cancel button.
    const lines: string[] = [];
    const multi = item.fields.length > 1;
    item.fields.forEach((field, i) => {
      lines.push(multi ? `**${i + 1}) ${field.title}**${field.required ? "" : "（可选）"}` : `**${field.title}**`);
      if (field.description) lines.push(shorten(field.description, 200));
      for (const [idx, opt] of (field.options ?? []).entries()) {
        lines.push(`- ${idx + 1}. ${opt.label}${opt.description ? ` — ${shorten(opt.description, 60)}` : ""}`);
      }
      lines.push("");
    });
    lines.push(multi ? "请「引用本卡片」回复，每行依次回答一个问题。" : "请「引用本卡片」直接回复答案。");
    elements.push(markdown(lines.join("\n").trim()));
    elements.push(hr());
    elements.push(buttonRow([
      button("放弃回答", {
        action: "cancel_elicitation",
        projectId: card.projectId,
        taskId: card.taskId,
        runId: item.runId,
        elicitationId: item.elicitationId,
      }, { type: "default" }),
      ...(card.openUrl ? [linkButton("在 MGS 打开", card.openUrl)] : []),
    ]));
  }

  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: "AI 需要你确认" },
      subtitle: { tag: "plain_text", content: `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}` },
      template: "orange",
    },
    body: { elements },
  };
}

function buildAttentionCard(card: AttentionCardPayload): FeishuCardJson {
  const elements: Record<string, unknown>[] = [];
  if (card.body) elements.push(markdown(truncateBody(card.body, 1500)));
  elements.push(hr());
  const actions: Record<string, unknown>[] = [
    card.isFocus
      ? button("已是当前任务", { action: "noop" }, { type: "default", disabled: true })
      : button("切换到此任务", { action: "use_task", taskId: card.taskId, projectId: card.projectId, origin: "attention" }, { type: "primary" }),
    button("查看状态", { action: "refresh_status", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
  ];
  if (card.openUrl) actions.push(linkButton("在 MGS 打开", card.openUrl));
  elements.push(buttonRow(actions));
  const template = card.kind === "ready_to_deliver" || card.kind === "pr_ready"
    ? "green"
    : card.kind === "review_block" || card.kind === "pr_failed"
      ? "red"
      : "orange";
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: shorten(card.alertTitle, 40) },
      subtitle: { tag: "plain_text", content: `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}` },
      template,
    },
    body: { elements },
  };
}

function buildResultCard(card: ResultCardPayload): FeishuCardJson {
  const template = card.status === "succeeded" ? "green" : card.status === "failed" ? "red" : "grey";
  const subtitle = [
    `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 24)}${card.index ? ` #${card.index}` : ""}`,
    card.modelLabel ? shorten(card.modelLabel, 24) : null,
  ].filter(Boolean).join(" · ");
  const title = card.status === "succeeded" ? "回复完成" : card.status === "failed" ? "运行失败" : "运行已停止";
  const elements: Record<string, unknown>[] = [markdown(truncateBody(card.body))];
  for (const image of card.images ?? []) {
    elements.push({
      tag: "img",
      img_key: image.imageKey,
      alt: { tag: "plain_text", content: shorten(image.caption || "AI 生成图片", 60) },
      mode: "fit_horizontal",
      preview: true,
    });
  }
  const actions: Record<string, unknown>[] = [
    button("查看状态", { action: "refresh_status", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    button("切换模型", { action: "open_models" }, { type: "default" }),
    button("新会话", { action: "new_chat" }, { type: "default" }),
  ];
  if (card.openUrl) actions.push(linkButton("在 MGS 打开", card.openUrl));
  elements.push(hr(), buttonRow(actions));
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: title },
      subtitle: { tag: "plain_text", content: subtitle },
      template,
    },
    body: { elements },
  };
}

function buildProgressCard(card: ProgressCardPayload): FeishuCardJson {
  const isRunning = card.phase === "running";
  const template = isRunning ? "wathet" : card.phase === "succeeded" ? "green" : card.phase === "failed" ? "red" : "grey";
  const title = isRunning ? "正在处理" : card.phase === "succeeded" ? "本轮已结束" : card.phase === "failed" ? "运行失败" : "运行已停止";
  const metaParts = [
    typeof card.toolCount === "number" && card.toolCount > 0 ? `工具调用 ${card.toolCount} 次` : null,
    typeof card.elapsedSec === "number" && card.elapsedSec > 0 ? `耗时 ${card.elapsedSec}s` : null,
    card.modelLabel ? shorten(card.modelLabel, 24) : null,
  ].filter(Boolean);
  const lines = [
    card.note ? `<font color='grey'>${card.note}</font>` : null,
    card.stageText,
    metaParts.length > 0 ? `<font color='grey'>${metaParts.join(" · ")}</font>` : null,
  ].filter(Boolean);
  const elements: Record<string, unknown>[] = [markdown(lines.join("\n"))];
  const actions: Record<string, unknown>[] = [];
  if (isRunning) {
    actions.push(button("停止运行", { action: "stop_task", taskId: card.taskId, projectId: card.projectId, origin: "status" }, { type: "danger" }));
  }
  if (card.openUrl) {
    actions.push(linkButton("在 MGS 打开", card.openUrl));
  }
  if (actions.length > 0) {
    elements.push(hr(), buttonRow(actions));
  }
  const subtitle = `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}${card.index ? ` #${card.index}` : ""}`;
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: title },
      subtitle: { tag: "plain_text", content: subtitle },
      template,
    },
    body: { elements },
  };
}

function buildDiffCard(card: DiffCardPayload): FeishuCardJson {
  const summaryLines = [
    card.branch ? `**分支**：\`${card.branch}\`${card.baseBranch ? ` ← \`${card.baseBranch}\`` : ""}` : null,
    `**变更统计**：${card.filesChanged} 个文件 · <font color='green'>+${card.additions}</font> <font color='red'>-${card.deletions}</font>`,
  ].filter(Boolean);
  const elements: Record<string, unknown>[] = [markdown(summaryLines.join("\n"))];
  if (card.files.length === 0) {
    elements.push(markdown("<font color='grey'>当前工作区暂无代码变更。</font>"));
  } else {
    const fileLines = card.files.map(
      (f) => `- \`${f.status || "M"}\` ${shorten(f.path, 52)} <font color='green'>+${f.additions}</font> <font color='red'>-${f.deletions}</font>`,
    );
    if (card.truncatedCount && card.truncatedCount > 0) {
      fileLines.push(`<font color='grey'>… 另有 ${card.truncatedCount} 个变更文件，请在 MGS 查看完整 Diff</font>`);
    }
    elements.push(hr(), markdown(fileLines.join("\n")));
  }
  const actions: Record<string, unknown>[] = [
    button("刷新 Diff", { action: "refresh_diff", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    button("查看状态", { action: "refresh_status", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
  ];
  if (card.openUrl) actions.push(linkButton("在 MGS 打开", card.openUrl));
  elements.push(hr(), buttonRow(actions));
  const subtitle = `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}${card.index ? ` #${card.index}` : ""}`;
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: "代码变更摘要" },
      subtitle: { tag: "plain_text", content: subtitle },
      template: card.filesChanged > 0 ? "blue" : "grey",
    },
    body: { elements },
  };
}

function buildCloseConfirmCard(card: CloseConfirmCardPayload): FeishuCardJson {
  const elements: Record<string, unknown>[] = [markdown(card.message)];
  if (card.resolvedSummary) {
    elements.push(hr(), markdown(card.resolvedSummary));
  } else {
    const actions: Record<string, unknown>[] = [
      button("保留 Worktree 并关闭", { action: "close_task", taskId: card.taskId, projectId: card.projectId, discardWorktree: "false" }, { type: "primary" }),
      button("丢弃改动并关闭", { action: "close_task", taskId: card.taskId, projectId: card.projectId, discardWorktree: "true" }, { type: "danger" }),
      button("取消", { action: "cancel_close", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    ];
    if (card.openUrl) actions.push(linkButton("在 MGS 打开", card.openUrl));
    elements.push(hr(), buttonRow(actions));
  }
  const subtitle = `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}${card.index ? ` #${card.index}` : ""}`;
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: card.resolvedSummary ? "关闭任务" : "确认关闭任务" },
      subtitle: { tag: "plain_text", content: subtitle },
      template: card.resolvedSummary ? "grey" : "orange",
    },
    body: { elements },
  };
}

export function renderFeishuCard(card: ChannelCardPayload): FeishuCardJson {
  switch (card.type) {
    case "tasks":
      return buildTasksCard(card);
    case "projects":
      return buildProjectsCard(card);
    case "models":
      return buildModelsCard(card);
    case "status":
      return buildStatusCard(card);
    case "elicitation":
      return buildElicitationCard(card);
    case "attention":
      return buildAttentionCard(card);
    case "result":
      return buildResultCard(card);
    case "progress":
      return buildProgressCard(card);
    case "diff":
      return buildDiffCard(card);
    case "close_confirm":
      return buildCloseConfirmCard(card);
  }
}
