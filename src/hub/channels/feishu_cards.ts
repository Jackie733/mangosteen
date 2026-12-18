import { extractUrlHost, parseSafeHttpUrl } from "../../core/elicitation.ts";
import type { ElicitationField } from "../../core/types.ts";
import type {
  AttentionCardPayload,
  ChannelCardPayload,
  CloseConfirmCardPayload,
  DeliverCardPayload,
  DiffCardPayload,
  ElicitationCardPayload,
  ModelsCardPayload,
  PlanCardPayload,
  ProgressCardPayload,
  ProjectsCardPayload,
  PromoteCardPayload,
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

function shortenFilePath(relPath: string, max = 48): string {
  const clean = relPath.replace(/\\/g, "/").trim();
  if (clean.length <= max) return clean;
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 2) return `…${clean.slice(-(max - 1))}`;
  const tail = parts.slice(-2).join("/");
  if (tail.length + 2 >= max) return `…/${parts[parts.length - 1]!.slice(-(max - 3))}`;
  const headBudget = max - tail.length - 2;
  let head = "";
  for (let i = 0; i < parts.length - 2; i += 1) {
    const candidate = head ? `${head}${parts[i]!}/` : `${parts[i]!}/`;
    if (candidate.length <= headBudget) head = candidate;
    else break;
  }
  return head ? `${head}…/${tail}` : `…/${tail}`;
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
  opts: {
    name?: string;
    type?: "default" | "primary" | "danger";
    size?: "small" | "medium";
    width?: "default" | "fill";
    disabled?: boolean;
    formActionType?: "submit" | "reset";
  } = {},
): Record<string, unknown> {
  return {
    tag: "button",
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.formActionType ? { form_action_type: opts.formActionType } : {}),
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
    flex_mode: "flow",
    horizontal_spacing: "small",
    columns: buttons.map((btn) => ({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [btn],
    })),
  };
}

function estimateButtonWidthPx(btn: Record<string, unknown>): number {
  const textObj = btn.text as { content?: string } | undefined;
  const label = typeof textObj?.content === "string" ? textObj.content : "";
  let px = 28; // horizontal padding + border
  for (const ch of label) {
    px += ch.charCodeAt(0) > 0x7f ? 14 : 8;
  }
  return px;
}

/**
 * Splits action buttons into mobile-safe rows (~264px inner budget, max 3 buttons/row)
 * and pairs with `flex_mode: "flow"` so mobile Feishu never truncates button labels.
 */
function buttonRows(buttons: Record<string, unknown>[], maxPerRow = 3, maxRowPx = 264): Record<string, unknown>[] {
  if (buttons.length === 0) return [];
  const rows: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  let currentPx = 0;
  for (const btn of buttons) {
    const w = estimateButtonWidthPx(btn);
    const gap = current.length > 0 ? 8 : 0;
    if (current.length > 0 && (current.length >= maxPerRow || currentPx + gap + w > maxRowPx)) {
      rows.push(current);
      current = [btn];
      currentPx = w;
    } else {
      current.push(btn);
      currentPx += gap + w;
    }
  }
  if (current.length > 0) rows.push(current);
  return rows.map((row) => buttonRow(row));
}

function formatWorkspaceTag(workspaceName: string): string {
  const clean = workspaceName.trim();
  const scoped = /^\[([^\]]+)\]\s*(.+)$/.exec(clean);
  if (scoped) {
    return `[${shorten(`${scoped[1]!.trim()} · ${scoped[2]!.trim()}`, 16)}]`;
  }
  return `[${shorten(clean, 14)}]`;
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
      const modeTag = item.mode === "plan" ? " · Plan" : "";
      const left = `${prefix}**#${item.index}** ${formatWorkspaceTag(item.workspaceName)} ${shorten(item.title, 26)}\n<font color='grey'>${statusLabel(item.status)}${modeTag}</font>`;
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
  const scope = card.scope ?? "lead";
  const isReviewScope = scope === "review";
  const elements: Record<string, unknown>[] = [];
  const current = card.current;
  const currentLabel = current
    ? `${current.harness} / ${current.model}${current.reasoningEffort ? ` (${current.reasoningEffort})` : ""}`
    : isReviewScope
      ? "自动异构推荐（优先不同 CLI）"
      : "自动路由（跟随项目与全局默认）";

  // Dual-slot scope selector (Lead vs Review)
  elements.push(
    buttonRow([
      button(
        "主程模型",
        { action: "switch_model_scope", scope: "lead", ...(card.nodeId ? { nodeId: card.nodeId } : {}) },
        { type: !isReviewScope ? "primary" : "default", disabled: !isReviewScope },
      ),
      button(
        "审查模型",
        { action: "switch_model_scope", scope: "review", ...(card.nodeId ? { nodeId: card.nodeId } : {}) },
        { type: isReviewScope ? "primary" : "default", disabled: isReviewScope },
      ),
    ]),
  );
  elements.push(
    markdown(
      `<font color='grey'>${
        isReviewScope
          ? "审查模型仅用于 /review 与「发起审查」，不会影响主程编码对话。"
          : "主程模型用于日常对话、/plan 与自动修复。"
      }</font>`,
    ),
  );
  elements.push(hr());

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
          {
            action: "select_model",
            scope,
            harness: item.harness,
            model: item.model,
            ...(card.nodeId ? { nodeId: card.nodeId } : {}),
          },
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
    elements.push(...buttonRows(
      efforts.slice(0, 5).map((effort) =>
        button(
          effort,
          { action: "select_effort", scope, effort, ...(card.nodeId ? { nodeId: card.nodeId } : {}) },
          { type: activeEffort === effort ? "primary" : "default", disabled: activeEffort === effort },
        ),
      ),
    ));
  }

  elements.push(hr());
  elements.push(buttonRow([
    button(
      isReviewScope ? "恢复自动异构" : "恢复自动路由",
      { action: "reset_model", scope, ...(card.nodeId ? { nodeId: card.nodeId } : {}) },
      { type: "default", disabled: !current },
    ),
  ]));

  const subtitlePrefix = card.nodeName ? `[${shorten(card.nodeName, 14)}] ` : "";
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: isReviewScope ? "切换审查模型" : "切换主程模型" },
      subtitle: { tag: "plain_text", content: `${subtitlePrefix}当前：${shorten(currentLabel, 44)}` },
      template: isReviewScope ? "indigo" : "blue",
    },
    body: { elements },
  };
}

function buildStatusCard(card: StatusCardPayload): FeishuCardJson {
  const modeLine = card.mode === "plan" ? "**模式**：Plan 只读模式（回复将修订方案，/go 开始实施）" : null;
  const lines = [
    `**状态**：${statusLabel(card.status)}`,
    modeLine,
    card.modelLabel ? `**主程模型**：${card.modelLabel}` : null,
    card.reviewModelLabel ? `**审查模型**：${card.reviewModelLabel}` : null,
    card.queuedCount > 0 ? `**排队**：${card.queuedCount} 条` : null,
    card.pendingElicitations > 0 ? `**等待回答**：${card.pendingElicitations} 个问题` : null,
    card.preview ? `\n**最近回复**\n${card.preview}` : null,
  ].filter(Boolean);
  const elements: Record<string, unknown>[] = [markdown(lines.join("\n"))];
  const actions: Record<string, unknown>[] = [];
  if (card.isRunning) {
    actions.push(button("停止运行", { action: "stop_task", taskId: card.taskId, projectId: card.projectId, origin: "status" }, { type: "danger" }));
  }
  if (card.hasPlan) {
    actions.push(button("查看方案", { action: "open_plan", taskId: card.taskId, projectId: card.projectId }, { type: "default" }));
  }
  if (!card.isGeneral && card.status !== "closed") {
    actions.push(button("查看 Diff", { action: "open_diff", taskId: card.taskId, projectId: card.projectId }, { type: "default" }));
    actions.push(button("去交付", { action: "open_deliver", taskId: card.taskId, projectId: card.projectId }, { type: "default" }));
  } else if (card.isGeneral) {
    actions.push(
      button(
        "转入项目",
        { action: "open_promote", taskId: card.taskId, projectId: card.projectId },
        { type: card.status !== "closed" ? "primary" : "default" },
      ),
    );
  }
  if (card.isFocus) {
    actions.push(button("解除当前任务", { action: "end_focus", taskId: card.taskId }, { type: "default" }));
  } else if (card.status !== "closed") {
    actions.push(button("设为当前任务", { action: "use_task", taskId: card.taskId, projectId: card.projectId, origin: "status" }, { type: "primary" }));
  }
  actions.push(button("切换模型", { action: "open_models", taskId: card.taskId, projectId: card.projectId, spawn: "1" }, { type: "default" }));
  actions.push(button("刷新", { action: "refresh_status", taskId: card.taskId, projectId: card.projectId, origin: "status" }, { type: "default" }));
  if (card.openUrl) {
    actions.push(linkButton("在 MGS 打开", card.openUrl));
  }
  elements.push(hr(), ...buttonRows(actions));
  const subtitle = `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}${card.index ? ` #${card.index}` : ""}`;
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: card.heading ?? "任务状态" },
      subtitle: { tag: "plain_text", content: subtitle },
      template: card.isRunning
        ? "wathet"
        : card.mode === "plan"
          ? "purple"
          : card.status === "checks_failed"
            ? "red"
            : card.status === "ready_to_deliver"
              ? "green"
              : "blue",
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

function canRenderFormElicitation(fields: ElicitationField[]): boolean {
  if (fields.length === 0 || fields.length > 6) return false;
  return true;
}

function buildElicitationFormElements(card: ElicitationCardPayload): Record<string, unknown>[] {
  const { item } = card;
  const formElements: Record<string, unknown>[] = [];
  const multi = item.fields.length > 1;

  item.fields.forEach((field, i) => {
    const label = multi ? `**${i + 1}) ${field.title}**${field.required ? "" : "（可选）"}` : `**${field.title}**`;
    formElements.push(markdown(label));
    if (field.description) {
      formElements.push(markdown(`<font color='grey'>${shorten(field.description, 200)}</font>`));
    }
    const fieldName = `f_${i}`;
    if (field.kind === "boolean") {
      formElements.push({
        tag: "select_static",
        name: fieldName,
        placeholder: { tag: "plain_text", content: "请选择 是 / 否" },
        width: "fill",
        options: [
          { text: { tag: "plain_text", content: "是" }, value: "true" },
          { text: { tag: "plain_text", content: "否" }, value: "false" },
        ],
      });
    } else if (field.kind === "single_select" && (field.options?.length ?? 0) > 0) {
      formElements.push({
        tag: "select_static",
        name: fieldName,
        placeholder: { tag: "plain_text", content: shorten(`选择${field.title}`, 28) },
        width: "fill",
        options: (field.options ?? []).map((opt) => ({
          text: {
            tag: "plain_text",
            content: shorten(
              `${opt.recommended ? "[推荐] " : ""}${opt.description ? `${opt.label} — ${opt.description}` : opt.label}`,
              60,
            ),
          },
          value: opt.value,
        })),
      });
      if (field.customFieldKey) {
        formElements.push({
          tag: "input",
          name: `${fieldName}_custom`,
          placeholder: { tag: "plain_text", content: "或在此输入自定义答案（可选）" },
          width: "fill",
        });
      }
    } else if (field.kind === "multi_select" && (field.options?.length ?? 0) > 0) {
      formElements.push({
        tag: "multi_select_static",
        name: fieldName,
        placeholder: { tag: "plain_text", content: shorten(`可多选：${field.title}`, 28) },
        width: "fill",
        options: (field.options ?? []).map((opt) => ({
          text: {
            tag: "plain_text",
            content: shorten(
              `${opt.recommended ? "[推荐] " : ""}${opt.description ? `${opt.label} — ${opt.description}` : opt.label}`,
              60,
            ),
          },
          value: opt.value,
        })),
      });
      if (field.customFieldKey) {
        formElements.push({
          tag: "input",
          name: `${fieldName}_custom`,
          placeholder: { tag: "plain_text", content: "或在此输入自定义答案（可选）" },
          width: "fill",
        });
      }
    } else {
      formElements.push({
        tag: "input",
        name: fieldName,
        placeholder: {
          tag: "plain_text",
          content: field.secret
            ? "敏感信息（建议在 MGS 本地页面输入）"
            : field.kind === "number"
              ? (field.integer ? "请输入整数" : "请输入数字")
              : "请输入回答",
        },
        width: "fill",
      });
    }
  });

  formElements.push(
    button(
      "提交回答",
      {
        action: "submit_elicitation_form",
        projectId: card.projectId,
        taskId: card.taskId,
        runId: item.runId,
        elicitationId: item.elicitationId,
      },
      { name: "submit_elicitation_btn", type: "primary", width: "fill", formActionType: "submit" },
    ),
  );

  return [
    {
      tag: "form",
      name: "elicitation_form",
      elements: formElements,
    },
  ];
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

  if (item.mode === "url") {
    const safeUrl = parseSafeHttpUrl(item.url);
    const host = extractUrlHost(item.url);
    if (host) {
      elements.push(markdown(`<font color='grey'>目标站点：\`${host}\`</font>`));
    }
    elements.push(hr());
    elements.push(
      ...buttonRows([
        ...(safeUrl ? [linkButton("打开授权页面", safeUrl)] : []),
        button(
          "已完成授权并继续",
          {
            action: "accept_url_elicitation",
            projectId: card.projectId,
            taskId: card.taskId,
            runId: item.runId,
            elicitationId: item.elicitationId,
          },
          { type: "primary" },
        ),
        button(
          "放弃回答",
          {
            action: "cancel_elicitation",
            projectId: card.projectId,
            taskId: card.taskId,
            runId: item.runId,
            elicitationId: item.elicitationId,
          },
          { type: "default" },
        ),
        ...(card.openUrl ? [linkButton("在 MGS 打开", card.openUrl)] : []),
      ]),
    );
    return {
      schema: "2.0",
      config: { update_multi: true },
      header: {
        title: { tag: "plain_text", content: "AI 需要你完成网页授权" },
        subtitle: { tag: "plain_text", content: `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}` },
        template: "orange",
      },
      body: { elements },
    };
  }

  if (item.fields.length === 0) {
    if (item.serverName) {
      elements.push(markdown(`<font color='grey'>服务：${item.serverName}</font>`));
    }
    elements.push(hr());
    elements.push(
      ...buttonRows([
        button(
          "确认并继续",
          {
            action: "accept_empty_elicitation",
            projectId: card.projectId,
            taskId: card.taskId,
            runId: item.runId,
            elicitationId: item.elicitationId,
          },
          { type: "primary" },
        ),
        button(
          "拒绝",
          {
            action: "decline_elicitation",
            projectId: card.projectId,
            taskId: card.taskId,
            runId: item.runId,
            elicitationId: item.elicitationId,
          },
          { type: "default" },
        ),
        button(
          "放弃回答",
          {
            action: "cancel_elicitation",
            projectId: card.projectId,
            taskId: card.taskId,
            runId: item.runId,
            elicitationId: item.elicitationId,
          },
          { type: "default" },
        ),
        ...(card.openUrl ? [linkButton("在 MGS 打开", card.openUrl)] : []),
      ]),
    );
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

  const buttonField = canRenderOptionButtons(item.fields);
  if (buttonField) {
    const fieldTitle = buttonField.title.trim();
    if (fieldTitle && fieldTitle !== item.message.trim()) {
      elements.push(markdown(`**${fieldTitle}**`));
    }
    if (buttonField.description) elements.push(markdown(`<font color='grey'>${shorten(buttonField.description, 200)}</font>`));
    elements.push(hr());
    if (buttonField.kind === "boolean") {
      elements.push(...buttonRows([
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
      const hasRecommended = options.some((opt) => opt.recommended);
      for (const [i, opt] of options.entries()) {
        const recTag = opt.recommended ? " [推荐]" : "";
        const desc = opt.description ? ` — ${shorten(opt.description, 40)}` : "";
        elements.push(button(`${i + 1}. ${opt.label}${recTag}${desc}`, {
          action: "answer_elicitation",
          projectId: card.projectId,
          taskId: card.taskId,
          runId: item.runId,
          elicitationId: item.elicitationId,
          fieldKey: buttonField.key,
          valueType: "string",
          value: opt.value,
          label: opt.label,
        }, { type: (hasRecommended ? opt.recommended : i === 0) ? "primary" : "default", width: "fill" }));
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
        elements.push(markdown("<font color='grey'>如需自定义回答，可直接发送文字消息（无需长按引用）。</font>"));
      }
    }
  } else if (canRenderFormElicitation(item.fields)) {
    elements.push(hr());
    elements.push(...buildElicitationFormElements(card));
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
    elements.push(markdown("<font color='grey'>也可直接发送文字回答（多题按行分隔，无需长按引用）。</font>"));
  } else {
    // Fallback for >6 fields: list fields clearly and support direct or quote reply + cancel button.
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
    lines.push(multi ? "请直接回复答案（每行依次回答一题），或引用本卡片回复。" : "请直接回复答案，或引用本卡片回复。");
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
  if (card.body) elements.push(markdown(truncateBody(card.body, 1800)));
  elements.push(hr());
  const actions: Record<string, unknown>[] = [];
  if (card.kind === "ready_to_deliver" && !card.isGeneral) {
    actions.push(
      button("去交付", { action: "open_deliver", taskId: card.taskId, projectId: card.projectId }, { type: "primary" }),
      button("查看 Diff", { action: "open_diff", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
      button("发起审查", { action: "trigger_review", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    );
    if (!card.isFocus) {
      actions.push(button("切换到此任务", { action: "use_task", taskId: card.taskId, projectId: card.projectId, origin: "attention" }, { type: "default" }));
    }
  } else {
    actions.push(
      card.isFocus
        ? button("已是当前任务", { action: "noop" }, { type: "default", disabled: true })
        : button("切换到此任务", { action: "use_task", taskId: card.taskId, projectId: card.projectId, origin: "attention" }, { type: "primary" }),
      button("查看状态", { action: "open_status", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    );
  }
  if (card.openUrl) actions.push(linkButton("在 MGS 打开", card.openUrl));
  elements.push(...buttonRows(actions));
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
  const isReview = card.action === "review";
  const isPlan = card.action === "plan" || card.mode === "plan";
  let template: string;
  let title: string;
  if (card.status === "failed") {
    template = "red";
    title = isReview ? "代码审查失败" : "运行失败";
  } else if (card.status === "cancelled") {
    template = "grey";
    title = "运行已停止";
  } else if (isReview) {
    if (card.reviewVerdict === "pass") {
      template = "green";
      title = "代码审查通过";
    } else if (card.reviewVerdict === "block") {
      template = "red";
      title = card.reviewFindingsCount ? `代码审查：阻塞项（${card.reviewFindingsCount} 条）` : "代码审查：发现阻塞项";
    } else {
      template = "orange";
      title = card.reviewFindingsCount ? `代码审查：关注项（${card.reviewFindingsCount} 条）` : "代码审查：发现关注项";
    }
  } else if (isPlan) {
    template = "purple";
    title = "方案讨论 · Plan 只读模式";
  } else {
    template = "green";
    title = "回复完成";
  }

  const subtitle = [
    `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 24)}${card.index ? ` #${card.index}` : ""}`,
    card.modelLabel ? shorten(card.modelLabel, 24) : null,
  ].filter(Boolean).join(" · ");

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

  if (isPlan && card.status === "succeeded") {
    elements.push(markdown("<font color='grey'>当前处于 Plan 只读模式：直接回复继续讨论方案；发送 /go 或点「退出 Plan」可切回编码模式。</font>"));
  }

  const actions: Record<string, unknown>[] = [];
  if (isReview && card.status === "succeeded") {
    if (card.reviewVerdict === "concern" || card.reviewVerdict === "block") {
      actions.push(
        button("让主程修复", { action: "fix_review", taskId: card.taskId, projectId: card.projectId }, { type: "primary" }),
        button("去交付", { action: "open_deliver", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
        button("再次审查", { action: "trigger_review", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
        button("切换审查模型", { action: "open_models", scope: "review", taskId: card.taskId, projectId: card.projectId, spawn: "1" }, { type: "default" }),
      );
    } else {
      actions.push(
        button("去交付", { action: "open_deliver", taskId: card.taskId, projectId: card.projectId }, { type: "primary" }),
        button("查看 Diff", { action: "open_diff", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
        button("查看状态", { action: "open_status", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
      );
    }
  } else if (isPlan && card.status === "succeeded") {
    if (card.isGeneral) {
      actions.push(
        button("转入项目", { action: "open_promote", taskId: card.taskId, projectId: card.projectId }, { type: "primary" }),
      );
    }
    actions.push(
      button("退出 Plan", { action: "exit_plan_mode", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
      button("切换模型", { action: "open_models", scope: "lead", taskId: card.taskId, projectId: card.projectId, spawn: "1" }, { type: "default" }),
      button("查看状态", { action: "open_status", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    );
  } else if (card.status === "succeeded" && !card.isGeneral && card.hasChanges) {
    actions.push(
      button("去交付", { action: "open_deliver", taskId: card.taskId, projectId: card.projectId }, { type: "primary" }),
      button("发起审查", { action: "trigger_review", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
      button("查看 Diff", { action: "open_diff", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
      button("切换模型", { action: "open_models", scope: "lead", taskId: card.taskId, projectId: card.projectId, spawn: "1" }, { type: "default" }),
    );
  } else if (card.status === "succeeded" && card.isGeneral) {
    actions.push(
      button("转入项目", { action: "open_promote", taskId: card.taskId, projectId: card.projectId }, { type: "primary" }),
      button("查看状态", { action: "open_status", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
      button("切换模型", { action: "open_models", scope: "lead", taskId: card.taskId, projectId: card.projectId, spawn: "1" }, { type: "default" }),
      button("新会话", { action: "new_chat" }, { type: "default" }),
    );
  } else {
    actions.push(
      button("查看状态", { action: "open_status", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
      button("切换模型", { action: "open_models", scope: "lead", taskId: card.taskId, projectId: card.projectId, spawn: "1" }, { type: "default" }),
      button("新会话", { action: "new_chat" }, { type: "default" }),
    );
  }
  if (card.openUrl) actions.push(linkButton("在 MGS 打开", card.openUrl));

  elements.push(hr(), ...buttonRows(actions));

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

function buildPlanCard(card: PlanCardPayload): FeishuCardJson {
  const isPlanMode = card.mode === "plan";
  const elements: Record<string, unknown>[] = [];
  if (card.note?.trim()) {
    elements.push(markdown(`<font color='grey'>${shorten(card.note.trim(), 400)}</font>`));
    elements.push(hr());
  }
  if (card.outline && card.outline.length > 0 && card.truncated) {
    elements.push(markdown(`**方案目录**\n${card.outline.join("\n")}`));
    elements.push(hr());
  }
  elements.push(markdown(card.body.trim() || "当前暂无 `plan.md` 方案内容。"));
  if (card.truncated) {
    elements.push(
      markdown(
        `<font color='grey'>方案全文共约 ${card.totalChars ?? card.body.length} 字，以上为前段预览，可点下方「分段查看全文」阅读完整方案。</font>`,
      ),
    );
  }
  if (isPlanMode) {
    elements.push(
      markdown(
        "<font color='grey'>当前处于 Plan 只读模式：直接回复修改意见可继续完善方案；确认后点击「批准并开始实施」或发送 /go。</font>",
      ),
    );
  }

  const actions: Record<string, unknown>[] = [];
  if (!card.isGeneral && card.hasPlan) {
    actions.push(
      button("批准并开始实施", { action: "approve_plan", taskId: card.taskId, projectId: card.projectId }, { type: "primary" }),
    );
  } else if (card.isGeneral) {
    actions.push(
      button("转入项目", { action: "open_promote", taskId: card.taskId, projectId: card.projectId }, { type: "primary" }),
    );
  }
  if (card.truncated) {
    actions.push(
      button("分段查看全文", { action: "read_full_plan", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    );
  }
  if (isPlanMode) {
    actions.push(
      button("退出 Plan", { action: "exit_plan_mode", taskId: card.taskId, projectId: card.projectId, origin: "plan" }, { type: "default" }),
    );
  } else {
    actions.push(
      button("进入 Plan", { action: "enter_plan_mode", taskId: card.taskId, projectId: card.projectId, origin: "plan" }, { type: "default" }),
    );
  }
  actions.push(
    button("切换模型", { action: "open_models", scope: "lead", taskId: card.taskId, projectId: card.projectId, spawn: "1" }, { type: "default" }),
  );
  if (card.openUrl) actions.push(linkButton("在 MGS 打开", card.openUrl));

  elements.push(hr(), ...buttonRows(actions));

  const subtitle = [
    `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 24)}${card.index ? ` #${card.index}` : ""}`,
    card.modelLabel ? shorten(card.modelLabel, 22) : null,
  ].filter(Boolean).join(" · ");

  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: {
        tag: "plain_text",
        content: card.heading ?? (isPlanMode ? "技术方案 · Plan 只读模式" : "当前技术方案"),
      },
      subtitle: { tag: "plain_text", content: subtitle },
      template: isPlanMode ? "purple" : "blue",
    },
    body: { elements },
  };
}

function buildDeliverCard(card: DeliverCardPayload): FeishuCardJson {
  const subtitle = `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}${card.index ? ` #${card.index}` : ""}`;
  const elements: Record<string, unknown>[] = [];
  const canGuidePr = Boolean(card.remoteProvider) && card.hasOriginRemote !== false;
  const isAttach = card.branchMode === "attach" || card.mode === "commit";
  const targetBranch = card.targetBranch || card.baseBranch || "main";
  const isDefaultMainTarget = !targetBranch || targetBranch === "main" || targetBranch === "master";
  const targetShortLabel = isDefaultMainTarget ? "主干" : shorten(targetBranch, 16);
  const targetFullLabel = isDefaultMainTarget ? "本地主干" : `分支 \`${targetBranch}\``;
  const dirtyBlocked = !isAttach && Boolean(card.targetWorktreeDirty ?? card.mainDirty);
  const dirtyCount = card.targetWorktreeDirtyFilesCount ?? card.mainDirtyFilesCount ?? 0;
  const dirtyWhere =
    card.targetBranchCheckedOutIn === "other_worktree" ? `分支 \`${targetBranch}\` 所在工作区` : "主仓库工作区";

  const showDiffStats = card.phase === "confirm" || card.filesChanged > 0 || card.additions > 0 || card.deletions > 0;
  const summaryLines = [
    card.branch
      ? isAttach
        ? `**附着分支**：\`${card.branch}\`${card.baseBranch && card.baseBranch !== card.branch ? `（基线 \`${card.baseBranch}\`）` : ""}`
        : `**分支**：\`${card.branch}\`${card.baseBranch ? ` → \`${card.baseBranch}\`` : ""}`
      : null,
    showDiffStats
      ? `**变更**：${card.filesChanged} 个文件 · <font color='green'>+${card.additions}</font> <font color='red'>-${card.deletions}</font>`
      : null,
    card.remoteRepo ? `**远端仓库**：${card.remoteProvider === "gitee" ? "Gitee" : "GitHub"} · \`${card.remoteRepo}\`` : null,
    card.checksSummary ? `**检查**：${card.checksSummary}` : null,
    card.reviewSummary ? `**审查**：${card.reviewSummary}` : null,
    (card.behindCommits ?? 0) > 0
      ? `<font color='orange'>⚠️ ${isDefaultMainTarget ? "主干" : `基线分支 \`${targetBranch}\``}已新增 ${card.behindCommits} 个提交，建议先同步再${isAttach ? "提交" : "合入"}。</font>`
      : null,
    dirtyBlocked
      ? `<font color='orange'>⚠️ ${dirtyWhere}存在${dirtyCount > 0 ? ` ${dirtyCount} 个` : ""}未提交改动，暂无法直接合入${targetFullLabel}${canGuidePr ? "；建议改走「推送并创建 PR」（在独立 Worktree 执行，不受其他工作区影响）" : `，请先提交或暂存${card.targetBranchCheckedOutIn === "other_worktree" ? "目标工作区" : "主仓库"}后再合入`}。</font>`
      : null,
  ].filter(Boolean);
  if (summaryLines.length > 0) {
    elements.push(markdown(summaryLines.join("\n")));
  }

  if (card.phase === "confirm") {
    if (card.naturalIntentHint) {
      elements.push(markdown(`<font color='grey'>${card.naturalIntentHint}</font>`));
    }
    elements.push(hr());

    const submitButtons: Record<string, unknown>[] = [];
    const preferPr = Boolean(card.remoteProvider) && (card.mode === "pr" || (dirtyBlocked && canGuidePr));
    const prButton = card.remoteProvider
      ? button(
          card.existingPr?.state === "open" ? `更新 PR #${card.existingPr.number}` : "推送并创建 PR",
          { action: "deliver_pr", taskId: card.taskId, projectId: card.projectId },
          { name: "btn_pr", type: preferPr ? "primary" : "default", formActionType: "submit" },
        )
      : null;
    if (prButton && dirtyBlocked && canGuidePr) {
      submitButtons.push(prButton);
    }
    if (isAttach) {
      if (card.hasOriginRemote) {
        submitButtons.push(
          button(
            "提交并推送 origin",
            { action: "deliver_commit", taskId: card.taskId, projectId: card.projectId, push: "true" },
            { name: "btn_commit_push", type: preferPr ? "default" : "primary", formActionType: "submit" },
          ),
          button(
            "仅提交到本地分支",
            { action: "deliver_commit", taskId: card.taskId, projectId: card.projectId, push: "false" },
            { name: "btn_commit_local", type: "default", formActionType: "submit" },
          ),
        );
      } else {
        submitButtons.push(
          button(
            "确认提交到分支",
            { action: "deliver_commit", taskId: card.taskId, projectId: card.projectId, push: "false" },
            { name: "btn_commit_local", type: preferPr ? "default" : "primary", formActionType: "submit" },
          ),
        );
      }
    } else if (card.hasOriginRemote) {
      submitButtons.push(
        button(
          "合入并推送 origin",
          { action: "deliver_merge", taskId: card.taskId, projectId: card.projectId, push: "true" },
          { name: "btn_merge_push", type: preferPr ? "default" : "primary", formActionType: "submit" },
        ),
        button(
          `仅合入${targetShortLabel}`,
          { action: "deliver_merge", taskId: card.taskId, projectId: card.projectId, push: "false" },
          { name: "btn_merge_local", type: "default", formActionType: "submit" },
        ),
      );
    } else {
      submitButtons.push(
        button(
          `确认合入${targetShortLabel}`,
          { action: "deliver_merge", taskId: card.taskId, projectId: card.projectId, push: "false" },
          { name: "btn_merge_local", type: preferPr ? "default" : "primary", formActionType: "submit" },
        ),
      );
    }
    if (prButton && !(dirtyBlocked && canGuidePr)) {
      submitButtons.push(prButton);
    }

    const defaultCommitMessage = card.commitMessage.replace(/\r?\n+/g, " ").trim().slice(0, 500);
    elements.push({
      tag: "form",
      name: "deliver_form",
      elements: [
        markdown(`**提交信息**${card.suggestedByAi ? " <font color='grey'>(AI 已生成)</font>" : ""}`),
        {
          tag: "input",
          name: "commitMessage",
          default_value: defaultCommitMessage,
          placeholder: { tag: "plain_text", content: "输入提交标题（留空则使用默认标题）" },
          width: "fill",
        },
        ...buttonRows(submitButtons),
      ],
    });

    const auxButtons: Record<string, unknown>[] = [
      button(
        card.suggestedByAi ? "重新生成提交信息" : "AI 生成提交信息",
        { action: "deliver_suggest", taskId: card.taskId, projectId: card.projectId, mode: card.mode },
        { type: "default" },
      ),
    ];
    if ((card.behindCommits ?? 0) > 0) {
      auxButtons.push(
        button("先同步主干", { action: "deliver_sync_main", taskId: card.taskId, projectId: card.projectId, mode: card.mode }, { type: "default" }),
      );
    }
    if (card.existingPr) {
      auxButtons.push(
        button("同步 PR 状态", { action: "deliver_sync_pr", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
        linkButton(`查看 PR #${card.existingPr.number}`, card.existingPr.url),
      );
    }
    if (card.escapeToken) {
      auxButtons.push(
        button("仍作为对话发给 AI", { action: "deliver_escape_chat", taskId: card.taskId, projectId: card.projectId, token: card.escapeToken }, { type: "default" }),
      );
    }
    auxButtons.push(
      button("取消", { action: "deliver_cancel", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    );
    if (card.openUrl) auxButtons.push(linkButton("在 MGS 打开", card.openUrl));

    elements.push(hr(), ...buttonRows(auxButtons));

    return {
      schema: "2.0",
      config: { update_multi: true },
      header: {
        title: {
          tag: "plain_text",
          content: preferPr ? "确认交付 · 创建/更新 PR" : isAttach ? "确认提交到分支" : "确认交付任务",
        },
        subtitle: { tag: "plain_text", content: subtitle },
        template: "blue",
      },
      body: { elements },
    };
  }

  elements.push(hr());
  elements.push(markdown(card.statusMessage || "交付状态已更新"));

  const postActions: Record<string, unknown>[] = [];
  const retryPushValue: Record<string, string> = {
    action: "deliver_push_retry",
    taskId: card.taskId,
    projectId: card.projectId,
    ...(card.commitHash ? { commitHash: card.commitHash } : {}),
  };
  if (card.phase === "succeeded") {
    if (card.canPushAfterMerge) {
      postActions.push(
        button("推送到 origin", retryPushValue, { type: "primary" }),
      );
    }
    if (card.prUrl) {
      postActions.push(linkButton("查看 PR", card.prUrl, { type: "primary" }));
      if (card.canSyncPr !== false) {
        postActions.push(button("同步 PR 状态", { action: "deliver_sync_pr", taskId: card.taskId, projectId: card.projectId }, { type: "default" }));
      }
    }
  } else if (card.phase === "partial_push_failed") {
    postActions.push(
      button("重试推送 origin", retryPushValue, { type: "primary" }),
    );
  } else if (card.phase === "failed") {
    if (card.mainDirtyDetected && canGuidePr) {
      const switchPrLabel = card.existingPr?.state === "open" ? `改为更新 PR #${card.existingPr.number}` : "改为推送并创建 PR";
      postActions.push(
        button(
          switchPrLabel,
          { action: "open_deliver", taskId: card.taskId, projectId: card.projectId, mode: "pr", preserveCommit: "true" },
          { type: "primary" },
        ),
      );
    }
    if (card.conflictDetected) {
      postActions.push(
        button("先同步主干", { action: "deliver_sync_main", taskId: card.taskId, projectId: card.projectId, mode: card.mode }, { type: "primary" }),
        button("让 AI 解决冲突", { action: "deliver_resolve_conflict", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
      );
    }
    postActions.push(
      button("重新打开交付卡", { action: "open_deliver", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    );
  }
  if (card.openUrl && card.phase !== "submitting") {
    postActions.push(linkButton("在 MGS 打开", card.openUrl));
  }
  if (postActions.length > 0) {
    elements.push(hr(), ...buttonRows(postActions));
  }

  const headerMap: Record<DeliverCardPayload["phase"], { title: string; template: string }> = {
    confirm: { title: "确认交付任务", template: "blue" },
    submitting: { title: card.submittingTitle || "正在执行交付…", template: "wathet" },
    succeeded: { title: "交付已完成", template: "green" },
    partial_push_failed: {
      title: isAttach ? "已提交到本地分支（推送失败）" : `已合入本地${targetShortLabel}（推送失败）`,
      template: "orange",
    },
    failed: { title: "交付未完成", template: "red" },
    cancelled: { title: "已取消交付", template: "grey" },
  };
  const header = headerMap[card.phase];

  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: header.title },
      subtitle: { tag: "plain_text", content: subtitle },
      template: header.template,
    },
    body: { elements },
  };
}

function buildProgressCard(card: ProgressCardPayload): FeishuCardJson {
  const isRunning = card.phase === "running";
  const isChecks = card.kind === "checks";
  const isPlan = card.mode === "plan";
  const template = isRunning
    ? isPlan
      ? "purple"
      : "wathet"
    : card.phase === "succeeded"
      ? "green"
      : card.phase === "failed"
        ? "red"
        : "grey";
  const title = isChecks
    ? isRunning
      ? "正在自动检查"
      : card.phase === "succeeded"
        ? "自动检查已通过"
        : card.phase === "failed"
          ? "自动检查未通过"
          : "自动检查已停止"
    : isRunning
      ? isPlan
        ? "正在规划 · Plan 只读模式"
        : "正在处理"
      : card.phase === "succeeded"
        ? "本轮已结束"
        : card.phase === "failed"
          ? "运行失败"
          : "运行已停止";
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
    elements.push(hr(), ...buttonRows(actions));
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
      (f) => `- \`${f.status || "M"}\` ${shortenFilePath(f.path, 48)} <font color='green'>+${f.additions}</font> <font color='red'>-${f.deletions}</font>`,
    );
    if (card.truncatedCount && card.truncatedCount > 0) {
      fileLines.push(`<font color='grey'>… 另有 ${card.truncatedCount} 个变更文件，请在 MGS 查看完整 Diff</font>`);
    }
    elements.push(hr(), markdown(fileLines.join("\n")));
  }
  const actions: Record<string, unknown>[] = [];
  if (card.filesChanged > 0) {
    actions.push(
      button("去交付", { action: "open_deliver", taskId: card.taskId, projectId: card.projectId }, { type: "primary" }),
      button("发起审查", { action: "trigger_review", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    );
  }
  actions.push(
    button("刷新 Diff", { action: "refresh_diff", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
    button("查看状态", { action: "open_status", taskId: card.taskId, projectId: card.projectId }, { type: "default" }),
  );
  if (card.openUrl) actions.push(linkButton("在 MGS 打开", card.openUrl));
  elements.push(hr(), ...buttonRows(actions));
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
    elements.push(hr(), ...buttonRows(actions));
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

const PROMOTE_LIST_MAX_ROWS = 8;

function buildPromoteCard(card: PromoteCardPayload): FeishuCardJson {
  const sourceSubtitle = `${shorten(card.workspaceName, 14)} · ${shorten(card.title, 28)}${card.index ? ` #${card.index}` : ""}`;
  const elements: Record<string, unknown>[] = [];

  if (card.phase === "select") {
    const infoLines: string[] = [];
    if (card.carrySummary && card.carrySummary.length > 0) {
      infoLines.push(`**将携带内容**：${card.carrySummary.join(" · ")}`);
    } else {
      infoLines.push("**将携带内容**：新建空白项目任务并沿用当前标题");
    }
    if (card.previousPromotions && card.previousPromotions.length > 0) {
      const latest = card.previousPromotions[card.previousPromotions.length - 1]!;
      const countNote =
        card.previousPromotions.length > 1
          ? `共 ${card.previousPromotions.length} 次，最近一次为 ${shorten(latest.projectName, 16)}「${shorten(latest.taskTitle, 18)}」`
          : `${shorten(latest.projectName, 16)}「${shorten(latest.taskTitle, 18)}」`;
      infoLines.push(`<font color='grey'>此前已转入：${countNote}（再次转入将新建独立任务）</font>`);
    }
    if (card.sourceCloseNote) {
      infoLines.push(`<font color='grey'>${card.sourceCloseNote}</font>`);
    } else {
      infoLines.push(
        `<font color='grey'>${
          card.closeSource
            ? "转入后将自动归档原通用会话，并切换当前焦点至新项目任务。"
            : "转入后将保持原通用会话打开，并切换当前焦点至新项目任务。"
        }</font>`,
      );
    }
    elements.push(markdown(infoLines.join("\n")));
    elements.push(hr());

    if (card.projects.length === 0) {
      elements.push(markdown("当前还没有可转入的项目，请先在 MGS 中添加本地项目或连接远端节点。"));
    } else if (card.projects.length <= PROMOTE_LIST_MAX_ROWS) {
      for (const item of card.projects) {
        const left = `**${shorten(item.name, 22)}**${item.online ? "" : " <font color='grey'>（离线）</font>"}\n<font color='grey'>${item.id}</font>`;
        elements.push(
          splitRow(left, [
            button(
              item.online ? "转入" : "离线",
              {
                action: "promote_to_project",
                taskId: card.sourceTaskId,
                projectId: card.sourceProjectId,
                targetProjectId: item.id,
                closeSource: card.closeSource ? "true" : "false",
              },
              { type: item.online ? "primary" : "default", disabled: !item.online },
            ),
          ]),
        );
      }
    } else {
      const onlineProjects = card.projects.filter((p) => p.online);
      if (onlineProjects.length === 0) {
        elements.push(markdown("当前所有项目所在节点均处于离线状态，请待节点上线后再试。"));
      } else {
        const offlineCount = card.projects.length - onlineProjects.length;
        elements.push({
          tag: "form",
          name: "promote_form",
          elements: [
            markdown("**选择目标项目**"),
            {
              tag: "select_static",
              name: "targetProjectId",
              placeholder: { tag: "plain_text", content: "请选择要转入的项目" },
              width: "fill",
              options: onlineProjects.map((item) => ({
                text: { tag: "plain_text", content: shorten(item.name, 40) },
                value: item.id,
              })),
            },
            button(
              "确认转入",
              {
                action: "promote_to_project_form",
                taskId: card.sourceTaskId,
                projectId: card.sourceProjectId,
                closeSource: card.closeSource ? "true" : "false",
              },
              { name: "submit_promote_btn", type: "primary", width: "fill", formActionType: "submit" },
            ),
          ],
        });
        if (offlineCount > 0) {
          elements.push(markdown(`<font color='grey'>已隐藏 ${offlineCount} 个离线节点项目。</font>`));
        }
      }
    }

    const footerActions: Record<string, unknown>[] = [];
    if (!card.sourceCloseNote && card.projects.length > 0) {
      footerActions.push(
        button(
          card.closeSource ? "原会话：转入后归档" : "原会话：保持打开",
          {
            action: "toggle_promote_close",
            taskId: card.sourceTaskId,
            projectId: card.sourceProjectId,
            closeSource: card.closeSource ? "false" : "true",
          },
          { type: "default" },
        ),
      );
    }
    footerActions.push(
      button("取消", { action: "promote_cancel", taskId: card.sourceTaskId, projectId: card.sourceProjectId }, { type: "default" }),
    );
    if (card.openUrl) footerActions.push(linkButton("在 MGS 打开", card.openUrl));
    elements.push(hr(), ...buttonRows(footerActions));

    return {
      schema: "2.0",
      config: { update_multi: true },
      header: {
        title: { tag: "plain_text", content: "转入项目" },
        subtitle: { tag: "plain_text", content: sourceSubtitle },
        template: "blue",
      },
      body: { elements },
    };
  }

  if (card.phase === "submitting") {
    elements.push(markdown(card.statusMessage || "⏳ 正在创建项目任务并迁移上下文…"));
    return {
      schema: "2.0",
      config: { update_multi: true },
      header: {
        title: { tag: "plain_text", content: "正在转入项目…" },
        subtitle: {
          tag: "plain_text",
          content: card.targetProjectName ? `${shorten(card.targetProjectName, 16)} · ${shorten(card.title, 26)}` : sourceSubtitle,
        },
        template: "wathet",
      },
      body: { elements },
    };
  }

  if (card.phase === "succeeded") {
    elements.push(markdown(card.statusMessage || "✅ 已转入项目任务，直接发送消息即可继续开发。"));
    const actions: Record<string, unknown>[] = [];
    if (card.targetHasPlan && card.targetProjectId && card.targetTaskId) {
      actions.push(
        button("批准并开始实施", { action: "approve_plan", taskId: card.targetTaskId, projectId: card.targetProjectId }, { type: "primary" }),
        button("查看方案", { action: "open_plan", taskId: card.targetTaskId, projectId: card.targetProjectId }, { type: "default" }),
      );
    }
    if (card.targetProjectId && card.targetTaskId) {
      actions.push(
        button("查看状态", { action: "open_status", taskId: card.targetTaskId, projectId: card.targetProjectId }, { type: "default" }),
      );
    }
    if (card.openUrl) actions.push(linkButton("在 MGS 打开", card.openUrl));
    if (actions.length > 0) elements.push(hr(), ...buttonRows(actions));

    const targetSubtitle = card.targetProjectName && card.targetTaskTitle
      ? `${shorten(card.targetProjectName, 14)} · ${shorten(card.targetTaskTitle, 28)}`
      : sourceSubtitle;
    return {
      schema: "2.0",
      config: { update_multi: true },
      header: {
        title: { tag: "plain_text", content: "已转入项目" },
        subtitle: { tag: "plain_text", content: targetSubtitle },
        template: "green",
      },
      body: { elements },
    };
  }

  if (card.phase === "failed") {
    elements.push(markdown(card.statusMessage || "❌ 转入项目失败，请稍后重试。"));
    const actions: Record<string, unknown>[] = [
      button(
        "重新选择项目",
        { action: "open_promote", taskId: card.sourceTaskId, projectId: card.sourceProjectId, inplace: "1" },
        { type: "primary" },
      ),
    ];
    if (card.openUrl) actions.push(linkButton("在 MGS 打开", card.openUrl));
    elements.push(hr(), ...buttonRows(actions));
    return {
      schema: "2.0",
      config: { update_multi: true },
      header: {
        title: { tag: "plain_text", content: "转入项目失败" },
        subtitle: { tag: "plain_text", content: sourceSubtitle },
        template: "red",
      },
      body: { elements },
    };
  }

  elements.push(markdown(card.statusMessage || "已取消转入，通用会话保持不变。"));
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: "已取消转入" },
      subtitle: { tag: "plain_text", content: sourceSubtitle },
      template: "grey",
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
    case "plan":
      return buildPlanCard(card);
    case "deliver":
      return buildDeliverCard(card);
    case "progress":
      return buildProgressCard(card);
    case "diff":
      return buildDiffCard(card);
    case "close_confirm":
      return buildCloseConfirmCard(card);
    case "promote":
      return buildPromoteCard(card);
  }
}
