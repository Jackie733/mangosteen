//! Feishu Interactive Card JSON (Schema 2.0) renderer for all 13 Mangosteen channel cards.
//!
//! Mirrors `src/hub/channels/feishu_cards.ts` with exact Schema 2.0 structure,
//! mobile button row packing, header templates, callback payloads, and Chinese copy.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use mgs_core::elicitation::{extract_url_host, parse_safe_http_url};
use mgs_protocol::{
    ElicitationField, ElicitationFieldKind, ElicitationMode, GitRemoteProvider, ReviewVerdict,
    TaskBranchMode, TaskDerivedStatus, TaskInteractionMode,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::channels::cards::{
    AttentionCardPayload, ChannelCardPayload, CloseConfirmCardPayload, DeliverCardMode,
    DeliverCardPayload, DeliverCardPhase, DeliverTargetCheckedOutIn, DiffCardPayload,
    ElicitationCardPayload, ElicitationResolvedStatus, ModelsCardPayload, PlanCardPayload,
    ProgressCardKind, ProgressCardPayload, ProgressCardPhase, ProjectsCardPayload,
    PromoteCardPayload, PromoteCardPhase, ResultCardAction, ResultCardPayload, ResultCardStatus,
    StatusCardPayload, TasksCardPayload,
};
use crate::channels::format::{
    MAX_REPLY_CHARS, shorten, shorten_path_middle, status_label, truncate_body,
};
use crate::channels::router::ModelSlotScope;

const PROMOTE_LIST_MAX_ROWS: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeishuPlainText {
    pub tag: String,
    pub content: String,
}

impl FeishuPlainText {
    pub fn new(content: impl Into<String>) -> Self {
        Self {
            tag: "plain_text".to_string(),
            content: content.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeishuCardConfig {
    pub update_multi: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeishuCardHeader {
    pub title: FeishuPlainText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<FeishuPlainText>,
    pub template: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FeishuCardBody {
    pub elements: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FeishuCardJson {
    pub schema: String,
    pub config: FeishuCardConfig,
    pub header: FeishuCardHeader,
    pub body: FeishuCardBody,
}

fn card_frame(
    title: impl Into<String>,
    template: impl Into<String>,
    elements: Vec<Value>,
    subtitle: Option<String>,
) -> FeishuCardJson {
    FeishuCardJson {
        schema: "2.0".to_string(),
        config: FeishuCardConfig { update_multi: true },
        header: FeishuCardHeader {
            title: FeishuPlainText::new(title),
            subtitle: subtitle.filter(|s| !s.is_empty()).map(FeishuPlainText::new),
            template: template.into(),
        },
        body: FeishuCardBody { elements },
    }
}

fn task_subtitle(workspace_name: &str, title: &str, index: Option<usize>) -> String {
    let idx = match index {
        Some(n) if n > 0 => format!(" #{n}"),
        _ => String::new(),
    };
    format!(
        "{} · {}{idx}",
        shorten(workspace_name, 14),
        shorten(title, 28)
    )
}

fn markdown(content: impl Into<String>) -> Value {
    json!({
        "tag": "markdown",
        "content": content.into(),
    })
}

fn hr() -> Value {
    json!({ "tag": "hr" })
}

#[derive(Default)]
struct ButtonOpts<'a> {
    name: Option<&'a str>,
    btn_type: Option<&'a str>,
    size: Option<&'a str>,
    width: Option<&'a str>,
    disabled: bool,
    form_action_type: Option<&'a str>,
}

fn callback_value(pairs: &[(&str, &str)]) -> Map<String, Value> {
    let mut map = Map::new();
    for (k, v) in pairs {
        map.insert((*k).to_string(), Value::String((*v).to_string()));
    }
    map
}

fn button(label: &str, value: Map<String, Value>, opts: ButtonOpts<'_>) -> Value {
    let mut obj = Map::new();
    obj.insert("tag".to_string(), json!("button"));
    if let Some(name) = opts.name {
        obj.insert("name".to_string(), json!(name));
    }
    if let Some(fat) = opts.form_action_type {
        obj.insert("form_action_type".to_string(), json!(fat));
    }
    obj.insert(
        "text".to_string(),
        json!({ "tag": "plain_text", "content": shorten(label, 40) }),
    );
    obj.insert(
        "type".to_string(),
        json!(opts.btn_type.unwrap_or("default")),
    );
    obj.insert("size".to_string(), json!(opts.size.unwrap_or("small")));
    if let Some(width) = opts.width {
        obj.insert("width".to_string(), json!(width));
    }
    if opts.disabled {
        obj.insert("disabled".to_string(), json!(true));
    }
    obj.insert(
        "behaviors".to_string(),
        json!([{ "type": "callback", "value": Value::Object(value) }]),
    );
    Value::Object(obj)
}

fn link_button(label: &str, url: &str, btn_type: Option<&str>) -> Value {
    json!({
        "tag": "button",
        "text": { "tag": "plain_text", "content": shorten(label, 40) },
        "type": btn_type.unwrap_or("default"),
        "size": "small",
        "behaviors": [
            {
                "type": "open_url",
                "default_url": url,
                "pc_url": url,
                "ios_url": url,
                "android_url": url,
            }
        ],
    })
}

fn button_row(buttons: Vec<Value>) -> Value {
    let columns: Vec<Value> = buttons
        .into_iter()
        .map(|btn| {
            json!({
                "tag": "column",
                "width": "auto",
                "vertical_align": "center",
                "elements": [btn],
            })
        })
        .collect();
    json!({
        "tag": "column_set",
        "flex_mode": "flow",
        "horizontal_spacing": "small",
        "columns": columns,
    })
}

fn estimate_button_width_px(btn: &Value) -> usize {
    let label = btn
        .get("text")
        .and_then(|t| t.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut px = 28usize;
    for ch in label.chars() {
        px += if (ch as u32) > 0x7f { 14 } else { 8 };
    }
    px
}

/// Splits action buttons into mobile-safe rows (~264px inner budget, max 3 buttons/row)
/// and pairs with `flex_mode: "flow"` so mobile Feishu never truncates button labels.
fn button_rows(buttons: Vec<Value>) -> Vec<Value> {
    button_rows_with(buttons, 3, 264)
}

fn button_rows_with(buttons: Vec<Value>, max_per_row: usize, max_row_px: usize) -> Vec<Value> {
    if buttons.is_empty() {
        return Vec::new();
    }
    let mut rows: Vec<Vec<Value>> = Vec::new();
    let mut current: Vec<Value> = Vec::new();
    let mut current_px = 0usize;
    for btn in buttons {
        let w = estimate_button_width_px(&btn);
        let gap = if current.is_empty() { 0 } else { 8 };
        if !current.is_empty()
            && (current.len() >= max_per_row || current_px + gap + w > max_row_px)
        {
            rows.push(std::mem::take(&mut current));
            current.push(btn);
            current_px = w;
        } else {
            current.push(btn);
            current_px += gap + w;
        }
    }
    if !current.is_empty() {
        rows.push(current);
    }
    rows.into_iter().map(button_row).collect()
}

fn format_workspace_tag(workspace_name: &str) -> String {
    static SCOPED_RE: OnceLock<Regex> = OnceLock::new();
    let clean = workspace_name.trim();
    let re = SCOPED_RE.get_or_init(|| Regex::new(r"^\[([^\]]+)\]\s*(.+)$").unwrap());
    if let Some(caps) = re.captures(clean) {
        let node = caps.get(1).map_or("", |m| m.as_str()).trim();
        let name = caps.get(2).map_or("", |m| m.as_str()).trim();
        return format!("[{}]", shorten(&format!("{node} · {name}"), 16));
    }
    format!("[{}]", shorten(clean, 14))
}

fn split_row(left_markdown: impl Into<String>, right_buttons: Vec<Value>) -> Value {
    let mut columns = vec![json!({
        "tag": "column",
        "width": "weighted",
        "weight": 1,
        "vertical_align": "center",
        "elements": [markdown(left_markdown)],
    })];
    for btn in right_buttons {
        columns.push(json!({
            "tag": "column",
            "width": "auto",
            "vertical_align": "center",
            "elements": [btn],
        }));
    }
    json!({
        "tag": "column_set",
        "flex_mode": "none",
        "horizontal_spacing": "small",
        "columns": columns,
    })
}

fn build_tasks_card(card: &TasksCardPayload) -> FeishuCardJson {
    let mut elements = Vec::new();
    if card.items.is_empty() {
        elements.push(markdown("没有开放任务。直接发消息即可开启新对话。"));
    } else {
        for item in &card.items {
            let prefix = if item.is_focus { "★ " } else { "" };
            let mode_tag = if item.mode == Some(TaskInteractionMode::Plan) {
                " · Plan"
            } else {
                ""
            };
            let left = format!(
                "{prefix}**#{}** {} {}\n<font color='grey'>{}{mode_tag}</font>",
                item.index,
                format_workspace_tag(&item.workspace_name),
                shorten(&item.title, 26),
                status_label(item.status),
            );
            let mut actions = Vec::new();
            if item.is_focus {
                actions.push(button(
                    "当前",
                    callback_value(&[("action", "noop")]),
                    ButtonOpts {
                        btn_type: Some("default"),
                        disabled: true,
                        ..Default::default()
                    },
                ));
            } else {
                actions.push(button(
                    "切换",
                    callback_value(&[
                        ("action", "use_task"),
                        ("taskId", &item.task_id),
                        ("projectId", &item.project_id),
                        ("origin", "tasks"),
                    ]),
                    ButtonOpts {
                        btn_type: Some("primary"),
                        ..Default::default()
                    },
                ));
            }
            if item.is_running {
                actions.push(button(
                    "停止",
                    callback_value(&[
                        ("action", "stop_task"),
                        ("taskId", &item.task_id),
                        ("projectId", &item.project_id),
                        ("origin", "tasks"),
                    ]),
                    ButtonOpts {
                        btn_type: Some("danger"),
                        ..Default::default()
                    },
                ));
            }
            elements.push(split_row(left, actions));
        }
    }
    elements.push(hr());
    elements.push(button_row(vec![
        button(
            "新会话",
            callback_value(&[("action", "new_chat")]),
            ButtonOpts {
                btn_type: Some("default"),
                ..Default::default()
            },
        ),
        button(
            "刷新",
            callback_value(&[("action", "refresh_tasks")]),
            ButtonOpts {
                btn_type: Some("default"),
                ..Default::default()
            },
        ),
    ]));
    card_frame(
        "最近开放任务",
        "blue",
        elements,
        Some("点击「切换」设为当前任务，之后直接发消息即可续聊".to_string()),
    )
}

fn build_projects_card(card: &ProjectsCardPayload) -> FeishuCardJson {
    let mut elements = Vec::new();
    for item in &card.items {
        let selected = card.pending_project_id.as_deref() == Some(item.id.as_str());
        let mut tags = Vec::new();
        if item.is_default {
            tags.push("默认");
        }
        if selected {
            tags.push("待发消息");
        }
        let tag_str = if tags.is_empty() {
            String::new()
        } else {
            format!(" <font color='blue'>（{}）</font>", tags.join(" · "))
        };
        let left = format!(
            "**#{}** {}{tag_str}\n<font color='grey'>{}</font>",
            item.index,
            shorten(&item.name, 20),
            item.id,
        );
        elements.push(split_row(
            left,
            vec![button(
                if selected {
                    "已选定"
                } else {
                    "在此新建"
                },
                callback_value(&[("action", "pick_project"), ("projectId", &item.id)]),
                ButtonOpts {
                    btn_type: Some(if selected { "default" } else { "primary" }),
                    disabled: selected,
                    ..Default::default()
                },
            )],
        ));
    }
    if card.pending_project_id.is_some() {
        elements.push(hr());
        elements.push(markdown("下一条直接发送的消息会在已选定项目中创建任务。"));
    }
    card_frame(
        "工作空间与项目",
        "blue",
        elements,
        Some("点击「在此新建」后，直接发下一条消息即可在该项目建任务".to_string()),
    )
}

fn effort_str(effort: mgs_protocol::ReasoningEffort) -> &'static str {
    match effort {
        mgs_protocol::ReasoningEffort::Minimal => "minimal",
        mgs_protocol::ReasoningEffort::Low => "low",
        mgs_protocol::ReasoningEffort::Medium => "medium",
        mgs_protocol::ReasoningEffort::High => "high",
        mgs_protocol::ReasoningEffort::Xhigh => "xhigh",
        mgs_protocol::ReasoningEffort::Max => "max",
        mgs_protocol::ReasoningEffort::Ultra => "ultra",
        mgs_protocol::ReasoningEffort::Auto => "auto",
    }
}

fn build_models_card(card: &ModelsCardPayload) -> FeishuCardJson {
    let scope = card.scope.unwrap_or(ModelSlotScope::Lead);
    let is_review_scope = scope == ModelSlotScope::Review;
    let mut elements = Vec::new();
    let current = card.current.as_ref();
    let current_label = match current {
        Some(c) => {
            let effort = c
                .reasoning_effort
                .map(|e| format!(" ({})", effort_str(e)))
                .unwrap_or_default();
            format!("{} / {}{effort}", c.harness.as_str(), c.model)
        }
        None => {
            if is_review_scope {
                "自动异构推荐（优先不同 CLI）".to_string()
            } else {
                "自动路由（跟随项目与全局默认）".to_string()
            }
        }
    };

    let with_node = |mut map: Map<String, Value>| {
        if let Some(node_id) = card.node_id.as_deref() {
            map.insert("nodeId".to_string(), json!(node_id));
        }
        map
    };

    elements.push(button_row(vec![
        button(
            "主程模型",
            with_node(callback_value(&[
                ("action", "switch_model_scope"),
                ("scope", "lead"),
            ])),
            ButtonOpts {
                btn_type: Some(if !is_review_scope {
                    "primary"
                } else {
                    "default"
                }),
                disabled: !is_review_scope,
                ..Default::default()
            },
        ),
        button(
            "审查模型",
            with_node(callback_value(&[
                ("action", "switch_model_scope"),
                ("scope", "review"),
            ])),
            ButtonOpts {
                btn_type: Some(if is_review_scope {
                    "primary"
                } else {
                    "default"
                }),
                disabled: is_review_scope,
                ..Default::default()
            },
        ),
    ]));
    elements.push(markdown(format!(
        "<font color='grey'>{}</font>",
        if is_review_scope {
            "审查模型仅用于 /review 与「发起审查」，不会影响主程编码对话。"
        } else {
            "主程模型用于日常对话、/plan 与自动修复。"
        }
    )));
    elements.push(hr());

    if card.items.is_empty() {
        elements.push(markdown(
            "当前没有可用的模型，请在 MGS「全局设置 → CLI 与模型」中检查配置。",
        ));
    } else {
        let mut last_harness: Option<&str> = None;
        for item in &card.items {
            let h_str = item.harness.as_str();
            if last_harness != Some(h_str) {
                if last_harness.is_some() {
                    elements.push(hr());
                }
                elements.push(markdown(format!(
                    "**{}** <font color='grey'>({h_str})</font>",
                    shorten(&item.harness_label, 20)
                )));
                last_harness = Some(h_str);
            }
            let selected =
                current.is_some_and(|c| c.harness == item.harness && c.model == item.model);
            let display = if !item.label.is_empty() && item.label != item.model {
                format!(
                    "**#{}** {} <font color='grey'>{}</font>",
                    item.index,
                    shorten(&item.label, 24),
                    shorten(&item.model, 24),
                )
            } else {
                format!("**#{}** {}", item.index, shorten(&item.model, 32))
            };
            let left = if selected {
                format!("★ {display}")
            } else {
                display
            };
            elements.push(split_row(
                left,
                vec![button(
                    if selected { "当前" } else { "选择" },
                    with_node(callback_value(&[
                        ("action", "select_model"),
                        ("scope", scope.as_str()),
                        ("harness", h_str),
                        ("model", &item.model),
                    ])),
                    ButtonOpts {
                        btn_type: Some(if selected { "default" } else { "primary" }),
                        disabled: selected,
                        ..Default::default()
                    },
                )],
            ));
        }
    }

    if let Some(cur) = current {
        let selected_item = card
            .items
            .iter()
            .find(|item| item.harness == cur.harness && item.model == cur.model);
        let efforts = selected_item
            .filter(|it| it.effort_locked != Some(true))
            .and_then(|it| it.supported_efforts.as_deref());
        if let Some(efforts) = efforts
            && efforts.len() > 1
        {
            let active_effort = cur
                .reasoning_effort
                .or_else(|| selected_item.and_then(|it| it.default_effort));
            elements.push(hr());
            elements.push(markdown("**思考深度**"));
            let effort_btns: Vec<Value> = efforts
                .iter()
                .take(5)
                .map(|&effort| {
                    let is_active = active_effort == Some(effort);
                    button(
                        effort_str(effort),
                        with_node(callback_value(&[
                            ("action", "select_effort"),
                            ("scope", scope.as_str()),
                            ("effort", effort_str(effort)),
                        ])),
                        ButtonOpts {
                            btn_type: Some(if is_active { "primary" } else { "default" }),
                            disabled: is_active,
                            ..Default::default()
                        },
                    )
                })
                .collect();
            elements.extend(button_rows(effort_btns));
        }
    }

    elements.push(hr());
    elements.push(button_row(vec![button(
        if is_review_scope {
            "恢复自动异构"
        } else {
            "恢复自动路由"
        },
        with_node(callback_value(&[
            ("action", "reset_model"),
            ("scope", scope.as_str()),
        ])),
        ButtonOpts {
            btn_type: Some("default"),
            disabled: current.is_none(),
            ..Default::default()
        },
    )]));

    let subtitle_prefix = card
        .node_name
        .as_deref()
        .map(|n| format!("[{}] ", shorten(n, 14)))
        .unwrap_or_default();
    card_frame(
        if is_review_scope {
            "切换审查模型"
        } else {
            "切换主程模型"
        },
        if is_review_scope { "indigo" } else { "blue" },
        elements,
        Some(format!(
            "{subtitle_prefix}当前：{}",
            shorten(&current_label, 44)
        )),
    )
}

fn build_status_card(card: &StatusCardPayload) -> FeishuCardJson {
    let mut lines = vec![format!("**状态**：{}", status_label(card.status))];
    if card.mode == Some(TaskInteractionMode::Plan) {
        lines.push("**模式**：Plan 只读模式（回复将修订方案，/go 开始实施）".to_string());
    }
    if let Some(m) = card.model_label.as_deref() {
        lines.push(format!("**主程模型**：{m}"));
    }
    if let Some(rm) = card.review_model_label.as_deref() {
        lines.push(format!("**审查模型**：{rm}"));
    }
    if card.queued_count > 0 {
        lines.push(format!("**排队**：{} 条", card.queued_count));
    }
    if card.pending_elicitations > 0 {
        lines.push(format!(
            "**等待回答**：{} 个问题",
            card.pending_elicitations
        ));
    }
    if let Some(preview) = card.preview.as_deref() {
        lines.push(format!("\n**最近回复**\n{preview}"));
    }

    let mut elements = vec![markdown(lines.join("\n"))];
    let mut actions = Vec::new();
    if card.is_running {
        actions.push(button(
            "停止运行",
            callback_value(&[
                ("action", "stop_task"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
                ("origin", "status"),
            ]),
            ButtonOpts {
                btn_type: Some("danger"),
                ..Default::default()
            },
        ));
    }
    if card.has_plan == Some(true) {
        actions.push(button(
            "查看方案",
            callback_value(&[
                ("action", "open_plan"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
    }
    let is_general = card.is_general == Some(true);
    if !is_general && card.status != TaskDerivedStatus::Closed {
        actions.push(button(
            "查看 Diff",
            callback_value(&[
                ("action", "open_diff"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
        actions.push(button(
            "去交付",
            callback_value(&[
                ("action", "open_deliver"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
    } else if is_general {
        actions.push(button(
            "转入项目",
            callback_value(&[
                ("action", "open_promote"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts {
                btn_type: Some(if card.status != TaskDerivedStatus::Closed {
                    "primary"
                } else {
                    "default"
                }),
                ..Default::default()
            },
        ));
    }
    if card.is_focus {
        actions.push(button(
            "解除当前任务",
            callback_value(&[("action", "end_focus"), ("taskId", &card.task_id)]),
            ButtonOpts::default(),
        ));
    } else if card.status != TaskDerivedStatus::Closed {
        actions.push(button(
            "设为当前任务",
            callback_value(&[
                ("action", "use_task"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
                ("origin", "status"),
            ]),
            ButtonOpts {
                btn_type: Some("primary"),
                ..Default::default()
            },
        ));
    }
    actions.push(button(
        "切换模型",
        callback_value(&[
            ("action", "open_models"),
            ("taskId", &card.task_id),
            ("projectId", &card.project_id),
            ("spawn", "1"),
        ]),
        ButtonOpts::default(),
    ));
    actions.push(button(
        "刷新",
        callback_value(&[
            ("action", "refresh_status"),
            ("taskId", &card.task_id),
            ("projectId", &card.project_id),
            ("origin", "status"),
        ]),
        ButtonOpts::default(),
    ));
    if let Some(url) = card.open_url.as_deref() {
        actions.push(link_button("在 MGS 打开", url, None));
    }

    elements.push(hr());
    elements.extend(button_rows(actions));

    let template = if card.is_running {
        "wathet"
    } else if card.mode == Some(TaskInteractionMode::Plan) {
        "purple"
    } else if card.status == TaskDerivedStatus::ChecksFailed {
        "red"
    } else if card.status == TaskDerivedStatus::ReadyToDeliver {
        "green"
    } else {
        "blue"
    };

    card_frame(
        card.heading.as_deref().unwrap_or("任务状态"),
        template,
        elements,
        Some(task_subtitle(&card.workspace_name, &card.title, card.index)),
    )
}

fn can_render_option_buttons(fields: &[ElicitationField]) -> Option<&ElicitationField> {
    if fields.len() != 1 {
        return None;
    }
    let field = &fields[0];
    if field.kind == ElicitationFieldKind::Boolean {
        return Some(field);
    }
    if field.kind == ElicitationFieldKind::SingleSelect {
        let len = field.options.as_deref().map_or(0, |opts| opts.len());
        if (1..=6).contains(&len) {
            return Some(field);
        }
    }
    None
}

fn can_render_form_elicitation(fields: &[ElicitationField]) -> bool {
    !fields.is_empty() && fields.len() <= 6
}

fn build_elicitation_form_elements(card: &ElicitationCardPayload) -> Vec<Value> {
    let item = &card.item;
    let mut form_elements = Vec::new();
    let multi = item.fields.len() > 1;

    for (i, field) in item.fields.iter().enumerate() {
        let label = if multi {
            format!(
                "**{}) {}**{}",
                i + 1,
                field.title,
                if field.required { "" } else { "（可选）" }
            )
        } else {
            format!("**{}**", field.title)
        };
        form_elements.push(markdown(label));
        if let Some(desc) = field.description.as_deref().filter(|d| !d.is_empty()) {
            form_elements.push(markdown(format!(
                "<font color='grey'>{}</font>",
                shorten(desc, 200)
            )));
        }
        let field_name = format!("f_{i}");
        match field.kind {
            ElicitationFieldKind::Boolean => {
                form_elements.push(json!({
                    "tag": "select_static",
                    "name": field_name,
                    "placeholder": { "tag": "plain_text", "content": "请选择 是 / 否" },
                    "width": "fill",
                    "options": [
                        { "text": { "tag": "plain_text", "content": "是" }, "value": "true" },
                        { "text": { "tag": "plain_text", "content": "否" }, "value": "false" },
                    ],
                }));
            }
            ElicitationFieldKind::SingleSelect
                if field.options.as_deref().is_some_and(|o| !o.is_empty()) =>
            {
                let options: Vec<Value> = field
                    .options
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .map(|opt| {
                        let rec = if opt.recommended == Some(true) {
                            "[推荐] "
                        } else {
                            ""
                        };
                        let text = match opt.description.as_deref().filter(|d| !d.is_empty()) {
                            Some(d) => format!("{rec}{} — {d}", opt.label),
                            None => format!("{rec}{}", opt.label),
                        };
                        json!({
                            "text": { "tag": "plain_text", "content": shorten(&text, 60) },
                            "value": opt.value,
                        })
                    })
                    .collect();
                form_elements.push(json!({
                    "tag": "select_static",
                    "name": field_name,
                    "placeholder": { "tag": "plain_text", "content": shorten(&format!("选择{}", field.title), 28) },
                    "width": "fill",
                    "options": options,
                }));
                if field.custom_field_key.is_some() {
                    form_elements.push(json!({
                        "tag": "input",
                        "name": format!("{field_name}_custom"),
                        "placeholder": { "tag": "plain_text", "content": "或在此输入自定义答案（可选）" },
                        "width": "fill",
                    }));
                }
            }
            ElicitationFieldKind::MultiSelect
                if field.options.as_deref().is_some_and(|o| !o.is_empty()) =>
            {
                let options: Vec<Value> = field
                    .options
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .map(|opt| {
                        let rec = if opt.recommended == Some(true) {
                            "[推荐] "
                        } else {
                            ""
                        };
                        let text = match opt.description.as_deref().filter(|d| !d.is_empty()) {
                            Some(d) => format!("{rec}{} — {d}", opt.label),
                            None => format!("{rec}{}", opt.label),
                        };
                        json!({
                            "text": { "tag": "plain_text", "content": shorten(&text, 60) },
                            "value": opt.value,
                        })
                    })
                    .collect();
                form_elements.push(json!({
                    "tag": "multi_select_static",
                    "name": field_name,
                    "placeholder": { "tag": "plain_text", "content": shorten(&format!("可多选：{}", field.title), 28) },
                    "width": "fill",
                    "options": options,
                }));
                if field.custom_field_key.is_some() {
                    form_elements.push(json!({
                        "tag": "input",
                        "name": format!("{field_name}_custom"),
                        "placeholder": { "tag": "plain_text", "content": "或在此输入自定义答案（可选）" },
                        "width": "fill",
                    }));
                }
            }
            _ => {
                let placeholder = if field.secret == Some(true) {
                    "敏感信息（建议在 MGS 本地页面输入）"
                } else if field.kind == ElicitationFieldKind::Number {
                    if field.integer == Some(true) {
                        "请输入整数"
                    } else {
                        "请输入数字"
                    }
                } else {
                    "请输入回答"
                };
                form_elements.push(json!({
                    "tag": "input",
                    "name": field_name,
                    "placeholder": { "tag": "plain_text", "content": placeholder },
                    "width": "fill",
                }));
            }
        }
    }

    form_elements.push(button(
        "提交回答",
        callback_value(&[
            ("action", "submit_elicitation_form"),
            ("projectId", &card.project_id),
            ("taskId", &card.task_id),
            ("runId", &item.run_id),
            ("elicitationId", &item.elicitation_id),
        ]),
        ButtonOpts {
            name: Some("submit_elicitation_btn"),
            btn_type: Some("primary"),
            width: Some("fill"),
            form_action_type: Some("submit"),
            ..Default::default()
        },
    ));

    vec![json!({
        "tag": "form",
        "name": "elicitation_form",
        "elements": form_elements,
    })]
}

fn build_elicitation_card(card: &ElicitationCardPayload) -> FeishuCardJson {
    let item = &card.item;
    let mut elements = vec![markdown(&item.message)];

    if let Some(resolved) = card.resolved_status {
        elements.push(hr());
        let accepted = resolved == ElicitationResolvedStatus::Accepted;
        let icon = if accepted { "✅" } else { "⏹" };
        let summary = card.resolved_summary.as_deref().unwrap_or(if accepted {
            "已提交回答，任务继续运行"
        } else {
            "已放弃回答"
        });
        elements.push(markdown(format!("{icon} {summary}")));
        return card_frame(
            if accepted {
                "已确认"
            } else {
                "已取消确认"
            },
            if accepted { "green" } else { "grey" },
            elements,
            Some(task_subtitle(&card.workspace_name, &card.title, None)),
        );
    }

    if item.mode == Some(ElicitationMode::Url) {
        let safe_url = parse_safe_http_url(item.url.as_deref());
        if let Some(host) = extract_url_host(item.url.as_deref()) {
            elements.push(markdown(format!(
                "<font color='grey'>目标站点：`{host}`</font>"
            )));
        }
        elements.push(hr());
        let mut btns = Vec::new();
        if let Some(url) = safe_url {
            btns.push(link_button("打开授权页面", &url, None));
        }
        btns.push(button(
            "已完成授权并继续",
            callback_value(&[
                ("action", "accept_url_elicitation"),
                ("projectId", &card.project_id),
                ("taskId", &card.task_id),
                ("runId", &item.run_id),
                ("elicitationId", &item.elicitation_id),
            ]),
            ButtonOpts {
                btn_type: Some("primary"),
                ..Default::default()
            },
        ));
        btns.push(button(
            "放弃回答",
            callback_value(&[
                ("action", "cancel_elicitation"),
                ("projectId", &card.project_id),
                ("taskId", &card.task_id),
                ("runId", &item.run_id),
                ("elicitationId", &item.elicitation_id),
            ]),
            ButtonOpts::default(),
        ));
        if let Some(url) = card.open_url.as_deref() {
            btns.push(link_button("在 MGS 打开", url, None));
        }
        elements.extend(button_rows(btns));
        return card_frame(
            "AI 需要你完成网页授权",
            "orange",
            elements,
            Some(task_subtitle(&card.workspace_name, &card.title, None)),
        );
    }

    if item.fields.is_empty() {
        if let Some(server) = item.server_name.as_deref() {
            elements.push(markdown(format!(
                "<font color='grey'>服务：{server}</font>"
            )));
        }
        elements.push(hr());
        let mut btns = vec![
            button(
                "确认并继续",
                callback_value(&[
                    ("action", "accept_empty_elicitation"),
                    ("projectId", &card.project_id),
                    ("taskId", &card.task_id),
                    ("runId", &item.run_id),
                    ("elicitationId", &item.elicitation_id),
                ]),
                ButtonOpts {
                    btn_type: Some("primary"),
                    ..Default::default()
                },
            ),
            button(
                "拒绝",
                callback_value(&[
                    ("action", "decline_elicitation"),
                    ("projectId", &card.project_id),
                    ("taskId", &card.task_id),
                    ("runId", &item.run_id),
                    ("elicitationId", &item.elicitation_id),
                ]),
                ButtonOpts::default(),
            ),
            button(
                "放弃回答",
                callback_value(&[
                    ("action", "cancel_elicitation"),
                    ("projectId", &card.project_id),
                    ("taskId", &card.task_id),
                    ("runId", &item.run_id),
                    ("elicitationId", &item.elicitation_id),
                ]),
                ButtonOpts::default(),
            ),
        ];
        if let Some(url) = card.open_url.as_deref() {
            btns.push(link_button("在 MGS 打开", url, None));
        }
        elements.extend(button_rows(btns));
        return card_frame(
            "AI 需要你确认",
            "orange",
            elements,
            Some(task_subtitle(&card.workspace_name, &card.title, None)),
        );
    }

    if let Some(button_field) = can_render_option_buttons(&item.fields) {
        let field_title = button_field.title.trim();
        if !field_title.is_empty() && field_title != item.message.trim() {
            elements.push(markdown(format!("**{field_title}**")));
        }
        if let Some(desc) = button_field
            .description
            .as_deref()
            .filter(|d| !d.is_empty())
        {
            elements.push(markdown(format!(
                "<font color='grey'>{}</font>",
                shorten(desc, 200)
            )));
        }
        elements.push(hr());
        if button_field.kind == ElicitationFieldKind::Boolean {
            let mut btns = vec![
                button(
                    "是",
                    callback_value(&[
                        ("action", "answer_elicitation"),
                        ("projectId", &card.project_id),
                        ("taskId", &card.task_id),
                        ("runId", &item.run_id),
                        ("elicitationId", &item.elicitation_id),
                        ("fieldKey", &button_field.key),
                        ("valueType", "boolean"),
                        ("value", "true"),
                        ("label", "是"),
                    ]),
                    ButtonOpts {
                        btn_type: Some("primary"),
                        ..Default::default()
                    },
                ),
                button(
                    "否",
                    callback_value(&[
                        ("action", "answer_elicitation"),
                        ("projectId", &card.project_id),
                        ("taskId", &card.task_id),
                        ("runId", &item.run_id),
                        ("elicitationId", &item.elicitation_id),
                        ("fieldKey", &button_field.key),
                        ("valueType", "boolean"),
                        ("value", "false"),
                        ("label", "否"),
                    ]),
                    ButtonOpts::default(),
                ),
                button(
                    "放弃回答",
                    callback_value(&[
                        ("action", "cancel_elicitation"),
                        ("projectId", &card.project_id),
                        ("taskId", &card.task_id),
                        ("runId", &item.run_id),
                        ("elicitationId", &item.elicitation_id),
                    ]),
                    ButtonOpts::default(),
                ),
            ];
            if let Some(url) = card.open_url.as_deref() {
                btns.push(link_button("在 MGS 打开", url, None));
            }
            elements.extend(button_rows(btns));
        } else {
            let options = button_field.options.as_deref().unwrap_or(&[]);
            let has_recommended = options.iter().any(|o| o.recommended == Some(true));
            for (i, opt) in options.iter().enumerate() {
                let rec_tag = if opt.recommended == Some(true) {
                    " [推荐]"
                } else {
                    ""
                };
                let desc = opt
                    .description
                    .as_deref()
                    .filter(|d| !d.is_empty())
                    .map(|d| format!(" — {}", shorten(d, 40)))
                    .unwrap_or_default();
                let is_primary = if has_recommended {
                    opt.recommended == Some(true)
                } else {
                    i == 0
                };
                elements.push(button(
                    &format!("{}. {}{rec_tag}{desc}", i + 1, opt.label),
                    callback_value(&[
                        ("action", "answer_elicitation"),
                        ("projectId", &card.project_id),
                        ("taskId", &card.task_id),
                        ("runId", &item.run_id),
                        ("elicitationId", &item.elicitation_id),
                        ("fieldKey", &button_field.key),
                        ("valueType", "string"),
                        ("value", &opt.value),
                        ("label", &opt.label),
                    ]),
                    ButtonOpts {
                        btn_type: Some(if is_primary { "primary" } else { "default" }),
                        width: Some("fill"),
                        ..Default::default()
                    },
                ));
            }
            let mut footer = vec![button(
                "放弃回答",
                callback_value(&[
                    ("action", "cancel_elicitation"),
                    ("projectId", &card.project_id),
                    ("taskId", &card.task_id),
                    ("runId", &item.run_id),
                    ("elicitationId", &item.elicitation_id),
                ]),
                ButtonOpts::default(),
            )];
            if let Some(url) = card.open_url.as_deref() {
                footer.push(link_button("在 MGS 打开", url, None));
            }
            elements.push(button_row(footer));
            if button_field.custom_field_key.is_some() {
                elements.push(markdown(
                    "<font color='grey'>如需自定义回答，可直接发送文字消息（无需长按引用）。</font>",
                ));
            }
        }
    } else if can_render_form_elicitation(&item.fields) {
        elements.push(hr());
        elements.extend(build_elicitation_form_elements(card));
        let mut footer = vec![button(
            "放弃回答",
            callback_value(&[
                ("action", "cancel_elicitation"),
                ("projectId", &card.project_id),
                ("taskId", &card.task_id),
                ("runId", &item.run_id),
                ("elicitationId", &item.elicitation_id),
            ]),
            ButtonOpts::default(),
        )];
        if let Some(url) = card.open_url.as_deref() {
            footer.push(link_button("在 MGS 打开", url, None));
        }
        elements.push(button_row(footer));
        elements.push(markdown(
            "<font color='grey'>也可直接发送文字回答（多题按行分隔，无需长按引用）。</font>",
        ));
    } else {
        let mut lines = Vec::new();
        let multi = item.fields.len() > 1;
        for (i, field) in item.fields.iter().enumerate() {
            if multi {
                lines.push(format!(
                    "**{}) {}**{}",
                    i + 1,
                    field.title,
                    if field.required { "" } else { "（可选）" }
                ));
            } else {
                lines.push(format!("**{}**", field.title));
            }
            if let Some(desc) = field.description.as_deref().filter(|d| !d.is_empty()) {
                lines.push(shorten(desc, 200));
            }
            for (idx, opt) in field.options.as_deref().unwrap_or(&[]).iter().enumerate() {
                let desc = opt
                    .description
                    .as_deref()
                    .filter(|d| !d.is_empty())
                    .map(|d| format!(" — {}", shorten(d, 60)))
                    .unwrap_or_default();
                lines.push(format!("- {}. {}{desc}", idx + 1, opt.label));
            }
            lines.push(String::new());
        }
        lines.push(if multi {
            "请直接回复答案（每行依次回答一题），或引用本卡片回复。".to_string()
        } else {
            "请直接回复答案，或引用本卡片回复。".to_string()
        });
        elements.push(markdown(lines.join("\n").trim()));
        elements.push(hr());
        let mut footer = vec![button(
            "放弃回答",
            callback_value(&[
                ("action", "cancel_elicitation"),
                ("projectId", &card.project_id),
                ("taskId", &card.task_id),
                ("runId", &item.run_id),
                ("elicitationId", &item.elicitation_id),
            ]),
            ButtonOpts::default(),
        )];
        if let Some(url) = card.open_url.as_deref() {
            footer.push(link_button("在 MGS 打开", url, None));
        }
        elements.push(button_row(footer));
    }

    card_frame(
        "AI 需要你确认",
        "orange",
        elements,
        Some(task_subtitle(&card.workspace_name, &card.title, None)),
    )
}

fn build_attention_card(card: &AttentionCardPayload) -> FeishuCardJson {
    let mut elements = Vec::new();
    if let Some(body) = card.body.as_deref().filter(|b| !b.is_empty()) {
        elements.push(markdown(truncate_body(body, 1800)));
    }
    elements.push(hr());
    let mut actions = Vec::new();
    if card.kind == "ready_to_deliver" && card.is_general != Some(true) {
        actions.push(button(
            "去交付",
            callback_value(&[
                ("action", "open_deliver"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts {
                btn_type: Some("primary"),
                ..Default::default()
            },
        ));
        actions.push(button(
            "查看 Diff",
            callback_value(&[
                ("action", "open_diff"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
        actions.push(button(
            "发起审查",
            callback_value(&[
                ("action", "trigger_review"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
        if !card.is_focus {
            actions.push(button(
                "切换到此任务",
                callback_value(&[
                    ("action", "use_task"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                    ("origin", "attention"),
                ]),
                ButtonOpts::default(),
            ));
        }
    } else {
        if card.is_focus {
            actions.push(button(
                "已是当前任务",
                callback_value(&[("action", "noop")]),
                ButtonOpts {
                    disabled: true,
                    ..Default::default()
                },
            ));
        } else {
            actions.push(button(
                "切换到此任务",
                callback_value(&[
                    ("action", "use_task"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                    ("origin", "attention"),
                ]),
                ButtonOpts {
                    btn_type: Some("primary"),
                    ..Default::default()
                },
            ));
        }
        actions.push(button(
            "查看状态",
            callback_value(&[
                ("action", "open_status"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
    }
    if let Some(url) = card.open_url.as_deref() {
        actions.push(link_button("在 MGS 打开", url, None));
    }
    elements.extend(button_rows(actions));

    let template = match card.kind.as_str() {
        "ready_to_deliver" | "pr_ready" => "green",
        "review_block" | "pr_failed" => "red",
        _ => "orange",
    };

    card_frame(
        shorten(&card.alert_title, 40),
        template,
        elements,
        Some(task_subtitle(&card.workspace_name, &card.title, None)),
    )
}

fn build_result_card(card: &ResultCardPayload) -> FeishuCardJson {
    let is_review = card.action == Some(ResultCardAction::Review);
    let is_plan =
        card.action == Some(ResultCardAction::Plan) || card.mode == Some(TaskInteractionMode::Plan);

    let (template, title) = match card.status {
        ResultCardStatus::Failed => (
            "red",
            if is_review {
                "代码审查失败".to_string()
            } else {
                "运行失败".to_string()
            },
        ),
        ResultCardStatus::Cancelled => ("grey", "运行已停止".to_string()),
        ResultCardStatus::Succeeded if is_review => match card.review_verdict {
            Some(ReviewVerdict::Pass) => ("green", "代码审查通过".to_string()),
            Some(ReviewVerdict::Block) => (
                "red",
                match card.review_findings_count {
                    Some(n) if n > 0 => format!("代码审查：阻塞项（{n} 条）"),
                    _ => "代码审查：发现阻塞项".to_string(),
                },
            ),
            _ => (
                "orange",
                match card.review_findings_count {
                    Some(n) if n > 0 => format!("代码审查：关注项（{n} 条）"),
                    _ => "代码审查：发现关注项".to_string(),
                },
            ),
        },
        ResultCardStatus::Succeeded if is_plan => {
            ("purple", "方案讨论 · Plan 只读模式".to_string())
        }
        ResultCardStatus::Succeeded => ("green", "回复完成".to_string()),
    };

    let idx = match card.index {
        Some(n) if n > 0 => format!(" #{n}"),
        _ => String::new(),
    };
    let mut subtitle_parts = vec![format!(
        "{} · {}{idx}",
        shorten(&card.workspace_name, 14),
        shorten(&card.title, 24)
    )];
    if let Some(m) = card.model_label.as_deref() {
        subtitle_parts.push(shorten(m, 24));
    }
    let subtitle = subtitle_parts.join(" · ");

    let mut elements = vec![markdown(truncate_body(&card.body, MAX_REPLY_CHARS))];
    for image in card.images.as_deref().unwrap_or(&[]) {
        elements.push(json!({
            "tag": "img",
            "img_key": image.image_key,
            "alt": {
                "tag": "plain_text",
                "content": shorten(image.caption.as_deref().unwrap_or("AI 生成图片"), 60),
            },
            "mode": "fit_horizontal",
            "preview": true,
        }));
    }

    if is_plan && card.status == ResultCardStatus::Succeeded {
        elements.push(markdown(
            "<font color='grey'>当前处于 Plan 只读模式：直接回复继续讨论方案；发送 /go 或点「退出 Plan」可切回编码模式。</font>",
        ));
    }

    let mut actions = Vec::new();
    let is_general = card.is_general == Some(true);
    if is_review && card.status == ResultCardStatus::Succeeded {
        if matches!(
            card.review_verdict,
            Some(ReviewVerdict::Concern | ReviewVerdict::Block)
        ) {
            actions.push(button(
                "让主程修复",
                callback_value(&[
                    ("action", "fix_review"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts {
                    btn_type: Some("primary"),
                    ..Default::default()
                },
            ));
            actions.push(button(
                "去交付",
                callback_value(&[
                    ("action", "open_deliver"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts::default(),
            ));
            actions.push(button(
                "再次审查",
                callback_value(&[
                    ("action", "trigger_review"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts::default(),
            ));
            actions.push(button(
                "切换审查模型",
                callback_value(&[
                    ("action", "open_models"),
                    ("scope", "review"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                    ("spawn", "1"),
                ]),
                ButtonOpts::default(),
            ));
        } else {
            actions.push(button(
                "去交付",
                callback_value(&[
                    ("action", "open_deliver"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts {
                    btn_type: Some("primary"),
                    ..Default::default()
                },
            ));
            actions.push(button(
                "查看 Diff",
                callback_value(&[
                    ("action", "open_diff"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts::default(),
            ));
            actions.push(button(
                "查看状态",
                callback_value(&[
                    ("action", "open_status"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts::default(),
            ));
        }
    } else if is_plan && card.status == ResultCardStatus::Succeeded {
        if is_general {
            actions.push(button(
                "转入项目",
                callback_value(&[
                    ("action", "open_promote"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts {
                    btn_type: Some("primary"),
                    ..Default::default()
                },
            ));
        }
        actions.push(button(
            "退出 Plan",
            callback_value(&[
                ("action", "exit_plan_mode"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
        actions.push(button(
            "切换模型",
            callback_value(&[
                ("action", "open_models"),
                ("scope", "lead"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
                ("spawn", "1"),
            ]),
            ButtonOpts::default(),
        ));
        actions.push(button(
            "查看状态",
            callback_value(&[
                ("action", "open_status"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
    } else if card.status == ResultCardStatus::Succeeded
        && !is_general
        && card.has_changes == Some(true)
    {
        actions.push(button(
            "去交付",
            callback_value(&[
                ("action", "open_deliver"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts {
                btn_type: Some("primary"),
                ..Default::default()
            },
        ));
        actions.push(button(
            "发起审查",
            callback_value(&[
                ("action", "trigger_review"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
        actions.push(button(
            "查看 Diff",
            callback_value(&[
                ("action", "open_diff"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
        actions.push(button(
            "切换模型",
            callback_value(&[
                ("action", "open_models"),
                ("scope", "lead"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
                ("spawn", "1"),
            ]),
            ButtonOpts::default(),
        ));
    } else if card.status == ResultCardStatus::Succeeded && is_general {
        actions.push(button(
            "转入项目",
            callback_value(&[
                ("action", "open_promote"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts {
                btn_type: Some("primary"),
                ..Default::default()
            },
        ));
        actions.push(button(
            "查看状态",
            callback_value(&[
                ("action", "open_status"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
        actions.push(button(
            "切换模型",
            callback_value(&[
                ("action", "open_models"),
                ("scope", "lead"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
                ("spawn", "1"),
            ]),
            ButtonOpts::default(),
        ));
        actions.push(button(
            "新会话",
            callback_value(&[("action", "new_chat")]),
            ButtonOpts::default(),
        ));
    } else {
        actions.push(button(
            "查看状态",
            callback_value(&[
                ("action", "open_status"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
        actions.push(button(
            "切换模型",
            callback_value(&[
                ("action", "open_models"),
                ("scope", "lead"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
                ("spawn", "1"),
            ]),
            ButtonOpts::default(),
        ));
        actions.push(button(
            "新会话",
            callback_value(&[("action", "new_chat")]),
            ButtonOpts::default(),
        ));
    }

    if let Some(url) = card.open_url.as_deref() {
        actions.push(link_button("在 MGS 打开", url, None));
    }

    elements.push(hr());
    elements.extend(button_rows(actions));

    card_frame(title, template, elements, Some(subtitle))
}

fn build_plan_card(card: &PlanCardPayload) -> FeishuCardJson {
    let is_plan_mode = card.mode == TaskInteractionMode::Plan;
    let mut elements = Vec::new();
    if let Some(note) = card
        .note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        elements.push(markdown(format!(
            "<font color='grey'>{}</font>",
            shorten(note, 400)
        )));
        elements.push(hr());
    }
    if card.truncated == Some(true)
        && let Some(outline) = card.outline.as_deref().filter(|o| !o.is_empty())
    {
        elements.push(markdown(format!("**方案目录**\n{}", outline.join("\n"))));
        elements.push(hr());
    }
    let body = card.body.trim();
    elements.push(markdown(if body.is_empty() {
        "当前暂无 `plan.md` 方案内容。"
    } else {
        body
    }));
    if card.truncated == Some(true) {
        let total = card
            .total_chars
            .unwrap_or_else(|| card.body.chars().count());
        elements.push(markdown(format!(
            "<font color='grey'>方案全文共约 {total} 字，以上为前段预览，可点下方「分段查看全文」阅读完整方案。</font>"
        )));
    }
    if is_plan_mode {
        elements.push(markdown(
            "<font color='grey'>当前处于 Plan 只读模式：直接回复修改意见可继续完善方案；确认后点击「批准并开始实施」或发送 /go。</font>",
        ));
    }

    let mut actions = Vec::new();
    if card.is_general != Some(true) && card.has_plan {
        actions.push(button(
            "批准并开始实施",
            callback_value(&[
                ("action", "approve_plan"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts {
                btn_type: Some("primary"),
                ..Default::default()
            },
        ));
    } else if card.is_general == Some(true) {
        actions.push(button(
            "转入项目",
            callback_value(&[
                ("action", "open_promote"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts {
                btn_type: Some("primary"),
                ..Default::default()
            },
        ));
    }
    if card.truncated == Some(true) {
        actions.push(button(
            "分段查看全文",
            callback_value(&[
                ("action", "read_full_plan"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
    }
    if is_plan_mode {
        actions.push(button(
            "退出 Plan",
            callback_value(&[
                ("action", "exit_plan_mode"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
                ("origin", "plan"),
            ]),
            ButtonOpts::default(),
        ));
    } else {
        actions.push(button(
            "进入 Plan",
            callback_value(&[
                ("action", "enter_plan_mode"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
                ("origin", "plan"),
            ]),
            ButtonOpts::default(),
        ));
    }
    actions.push(button(
        "切换模型",
        callback_value(&[
            ("action", "open_models"),
            ("scope", "lead"),
            ("taskId", &card.task_id),
            ("projectId", &card.project_id),
            ("spawn", "1"),
        ]),
        ButtonOpts::default(),
    ));
    if let Some(url) = card.open_url.as_deref() {
        actions.push(link_button("在 MGS 打开", url, None));
    }

    elements.push(hr());
    elements.extend(button_rows(actions));

    let idx = match card.index {
        Some(n) if n > 0 => format!(" #{n}"),
        _ => String::new(),
    };
    let mut subtitle_parts = vec![format!(
        "{} · {}{idx}",
        shorten(&card.workspace_name, 14),
        shorten(&card.title, 24)
    )];
    if let Some(m) = card.model_label.as_deref() {
        subtitle_parts.push(shorten(m, 22));
    }
    let title = card.heading.as_deref().unwrap_or(if is_plan_mode {
        "技术方案 · Plan 只读模式"
    } else {
        "当前技术方案"
    });
    card_frame(
        title,
        if is_plan_mode { "purple" } else { "blue" },
        elements,
        Some(subtitle_parts.join(" · ")),
    )
}

fn build_deliver_card(card: &DeliverCardPayload) -> FeishuCardJson {
    let subtitle = task_subtitle(&card.workspace_name, &card.title, card.index);
    let mut elements = Vec::new();
    let can_guide_pr = card.remote_provider.is_some() && card.has_origin_remote != Some(false);
    let is_attach =
        card.branch_mode == Some(TaskBranchMode::Attach) || card.mode == DeliverCardMode::Commit;
    let target_branch = card
        .target_branch
        .as_deref()
        .or(card.base_branch.as_deref())
        .unwrap_or("main");
    let is_default_main_target =
        target_branch.is_empty() || target_branch == "main" || target_branch == "master";
    let target_short_label = if is_default_main_target {
        "主干".to_string()
    } else {
        shorten(target_branch, 16)
    };
    let target_full_label = if is_default_main_target {
        "本地主干".to_string()
    } else {
        format!("分支 `{target_branch}`")
    };
    let dirty_blocked = !is_attach
        && card
            .target_worktree_dirty
            .or(card.main_dirty)
            .unwrap_or(false);
    let dirty_count = card
        .target_worktree_dirty_files_count
        .or(card.main_dirty_files_count)
        .unwrap_or(0);
    let dirty_where =
        if card.target_branch_checked_out_in == Some(DeliverTargetCheckedOutIn::OtherWorktree) {
            format!("分支 `{target_branch}` 所在工作区")
        } else {
            "主仓库工作区".to_string()
        };

    let show_diff_stats = card.phase == DeliverCardPhase::Confirm
        || card.files_changed > 0
        || card.additions > 0
        || card.deletions > 0;
    let mut summary_lines = Vec::new();
    if let Some(branch) = card.branch.as_deref() {
        if is_attach {
            let base_note = card
                .base_branch
                .as_deref()
                .filter(|b| *b != branch)
                .map(|b| format!("（基线 `{b}`）"))
                .unwrap_or_default();
            summary_lines.push(format!("**附着分支**：`{branch}`{base_note}"));
        } else {
            let base_note = card
                .base_branch
                .as_deref()
                .map(|b| format!(" → `{b}`"))
                .unwrap_or_default();
            summary_lines.push(format!("**分支**：`{branch}`{base_note}"));
        }
    }
    if show_diff_stats {
        summary_lines.push(format!(
            "**变更**：{} 个文件 · <font color='green'>+{}</font> <font color='red'>-{}</font>",
            card.files_changed, card.additions, card.deletions
        ));
    }
    if let Some(repo) = card.remote_repo.as_deref() {
        let provider_label = if card.remote_provider == Some(GitRemoteProvider::Gitee) {
            "Gitee"
        } else {
            "GitHub"
        };
        summary_lines.push(format!("**远端仓库**：{provider_label} · `{repo}`"));
    }
    if let Some(cs) = card.checks_summary.as_deref() {
        summary_lines.push(format!("**检查**：{cs}"));
    }
    if let Some(rs) = card.review_summary.as_deref() {
        summary_lines.push(format!("**审查**：{rs}"));
    }
    if let Some(behind) = card.behind_commits
        && behind > 0
    {
        let base_label = if is_default_main_target {
            "主干".to_string()
        } else {
            format!("基线分支 `{target_branch}`")
        };
        summary_lines.push(format!(
            "<font color='orange'>⚠️ {base_label}已新增 {behind} 个提交，建议先同步再{}。</font>",
            if is_attach { "提交" } else { "合入" }
        ));
    }
    if dirty_blocked {
        let count_str = if dirty_count > 0 {
            format!(" {dirty_count} 个")
        } else {
            String::new()
        };
        let suffix = if can_guide_pr {
            "；建议改走「推送并创建 PR」（在独立 Worktree 执行，不受其他工作区影响）".to_string()
        } else {
            format!(
                "，请先提交或暂存{}后再合入",
                if card.target_branch_checked_out_in
                    == Some(DeliverTargetCheckedOutIn::OtherWorktree)
                {
                    "目标工作区"
                } else {
                    "主仓库"
                }
            )
        };
        summary_lines.push(format!(
            "<font color='orange'>⚠️ {dirty_where}存在{count_str}未提交改动，暂无法直接合入{target_full_label}{suffix}。</font>"
        ));
    }
    if !summary_lines.is_empty() {
        elements.push(markdown(summary_lines.join("\n")));
    }

    if card.phase == DeliverCardPhase::Confirm {
        if let Some(hint) = card.natural_intent_hint.as_deref() {
            elements.push(markdown(format!("<font color='grey'>{hint}</font>")));
        }
        elements.push(hr());

        let mut submit_buttons = Vec::new();
        let prefer_pr = card.remote_provider.is_some()
            && (card.mode == DeliverCardMode::Pr || (dirty_blocked && can_guide_pr));
        let pr_button = card.remote_provider.map(|_| {
            let label = match card.existing_pr.as_ref() {
                Some(pr) if pr.state == "open" => format!("更新 PR #{}", pr.number),
                _ => "推送并创建 PR".to_string(),
            };
            button(
                &label,
                callback_value(&[
                    ("action", "deliver_pr"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts {
                    name: Some("btn_pr"),
                    btn_type: Some(if prefer_pr { "primary" } else { "default" }),
                    form_action_type: Some("submit"),
                    ..Default::default()
                },
            )
        });

        let pr_first = dirty_blocked && can_guide_pr;
        if pr_first && let Some(btn) = pr_button.clone() {
            submit_buttons.push(btn);
        }

        let has_origin = card.has_origin_remote == Some(true);
        if is_attach {
            if has_origin {
                submit_buttons.push(button(
                    "提交并推送 origin",
                    callback_value(&[
                        ("action", "deliver_commit"),
                        ("taskId", &card.task_id),
                        ("projectId", &card.project_id),
                        ("push", "true"),
                    ]),
                    ButtonOpts {
                        name: Some("btn_commit_push"),
                        btn_type: Some(if prefer_pr { "default" } else { "primary" }),
                        form_action_type: Some("submit"),
                        ..Default::default()
                    },
                ));
                submit_buttons.push(button(
                    "仅提交到本地分支",
                    callback_value(&[
                        ("action", "deliver_commit"),
                        ("taskId", &card.task_id),
                        ("projectId", &card.project_id),
                        ("push", "false"),
                    ]),
                    ButtonOpts {
                        name: Some("btn_commit_local"),
                        btn_type: Some("default"),
                        form_action_type: Some("submit"),
                        ..Default::default()
                    },
                ));
            } else {
                submit_buttons.push(button(
                    "确认提交到分支",
                    callback_value(&[
                        ("action", "deliver_commit"),
                        ("taskId", &card.task_id),
                        ("projectId", &card.project_id),
                        ("push", "false"),
                    ]),
                    ButtonOpts {
                        name: Some("btn_commit_local"),
                        btn_type: Some(if prefer_pr { "default" } else { "primary" }),
                        form_action_type: Some("submit"),
                        ..Default::default()
                    },
                ));
            }
        } else if has_origin {
            submit_buttons.push(button(
                "合入并推送 origin",
                callback_value(&[
                    ("action", "deliver_merge"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                    ("push", "true"),
                ]),
                ButtonOpts {
                    name: Some("btn_merge_push"),
                    btn_type: Some(if prefer_pr { "default" } else { "primary" }),
                    form_action_type: Some("submit"),
                    ..Default::default()
                },
            ));
            submit_buttons.push(button(
                &format!("仅合入{target_short_label}"),
                callback_value(&[
                    ("action", "deliver_merge"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                    ("push", "false"),
                ]),
                ButtonOpts {
                    name: Some("btn_merge_local"),
                    btn_type: Some("default"),
                    form_action_type: Some("submit"),
                    ..Default::default()
                },
            ));
        } else {
            submit_buttons.push(button(
                &format!("确认合入{target_short_label}"),
                callback_value(&[
                    ("action", "deliver_merge"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                    ("push", "false"),
                ]),
                ButtonOpts {
                    name: Some("btn_merge_local"),
                    btn_type: Some(if prefer_pr { "default" } else { "primary" }),
                    form_action_type: Some("submit"),
                    ..Default::default()
                },
            ));
        }

        if !pr_first && let Some(btn) = pr_button {
            submit_buttons.push(btn);
        }

        let default_commit_message: String = card
            .commit_message
            .lines()
            .collect::<Vec<_>>()
            .join(" ")
            .trim()
            .chars()
            .take(500)
            .collect();
        let mut form_els = vec![
            markdown(format!(
                "**提交信息**{}",
                if card.suggested_by_ai == Some(true) {
                    " <font color='grey'>(AI 已生成)</font>"
                } else {
                    ""
                }
            )),
            json!({
                "tag": "input",
                "name": "commitMessage",
                "default_value": default_commit_message,
                "placeholder": { "tag": "plain_text", "content": "输入提交标题（留空则使用默认标题）" },
                "width": "fill",
            }),
        ];
        form_els.extend(button_rows(submit_buttons));
        elements.push(json!({
            "tag": "form",
            "name": "deliver_form",
            "elements": form_els,
        }));

        let mut aux_buttons = vec![button(
            if card.suggested_by_ai == Some(true) {
                "重新生成提交信息"
            } else {
                "AI 生成提交信息"
            },
            callback_value(&[
                ("action", "deliver_suggest"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
                ("mode", card.mode.as_str()),
            ]),
            ButtonOpts::default(),
        )];
        if card.behind_commits.unwrap_or(0) > 0 {
            aux_buttons.push(button(
                "先同步主干",
                callback_value(&[
                    ("action", "deliver_sync_main"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                    ("mode", card.mode.as_str()),
                ]),
                ButtonOpts::default(),
            ));
        }
        if let Some(existing_pr) = card.existing_pr.as_ref() {
            aux_buttons.push(button(
                "同步 PR 状态",
                callback_value(&[
                    ("action", "deliver_sync_pr"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts::default(),
            ));
            aux_buttons.push(link_button(
                &format!("查看 PR #{}", existing_pr.number),
                &existing_pr.url,
                None,
            ));
        }
        if let Some(token) = card.escape_token.as_deref() {
            aux_buttons.push(button(
                "仍作为对话发给 AI",
                callback_value(&[
                    ("action", "deliver_escape_chat"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                    ("token", token),
                ]),
                ButtonOpts::default(),
            ));
        }
        aux_buttons.push(button(
            "取消",
            callback_value(&[
                ("action", "deliver_cancel"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
        if let Some(url) = card.open_url.as_deref() {
            aux_buttons.push(link_button("在 MGS 打开", url, None));
        }

        elements.push(hr());
        elements.extend(button_rows(aux_buttons));

        let header_title = if prefer_pr {
            "确认交付 · 创建/更新 PR"
        } else if is_attach {
            "确认提交到分支"
        } else {
            "确认交付任务"
        };
        return card_frame(header_title, "blue", elements, Some(subtitle));
    }

    elements.push(hr());
    elements.push(markdown(
        card.status_message.as_deref().unwrap_or("交付状态已更新"),
    ));

    let mut post_actions = Vec::new();
    let retry_push_value = {
        let mut map = callback_value(&[
            ("action", "deliver_push_retry"),
            ("taskId", &card.task_id),
            ("projectId", &card.project_id),
        ]);
        if let Some(hash) = card.commit_hash.as_deref() {
            map.insert("commitHash".to_string(), json!(hash));
        }
        map
    };

    match card.phase {
        DeliverCardPhase::Succeeded => {
            if card.can_push_after_merge == Some(true) {
                post_actions.push(button(
                    "推送到 origin",
                    retry_push_value,
                    ButtonOpts {
                        btn_type: Some("primary"),
                        ..Default::default()
                    },
                ));
            }
            if let Some(pr_url) = card.pr_url.as_deref() {
                post_actions.push(link_button("查看 PR", pr_url, Some("primary")));
                if card.can_sync_pr != Some(false) {
                    post_actions.push(button(
                        "同步 PR 状态",
                        callback_value(&[
                            ("action", "deliver_sync_pr"),
                            ("taskId", &card.task_id),
                            ("projectId", &card.project_id),
                        ]),
                        ButtonOpts::default(),
                    ));
                }
            }
        }
        DeliverCardPhase::PartialPushFailed => {
            post_actions.push(button(
                "重试推送 origin",
                retry_push_value,
                ButtonOpts {
                    btn_type: Some("primary"),
                    ..Default::default()
                },
            ));
        }
        DeliverCardPhase::Failed => {
            if card.main_dirty_detected == Some(true) && can_guide_pr {
                let switch_label = match card.existing_pr.as_ref() {
                    Some(pr) if pr.state == "open" => format!("改为更新 PR #{}", pr.number),
                    _ => "改为推送并创建 PR".to_string(),
                };
                post_actions.push(button(
                    &switch_label,
                    callback_value(&[
                        ("action", "open_deliver"),
                        ("taskId", &card.task_id),
                        ("projectId", &card.project_id),
                        ("mode", "pr"),
                        ("preserveCommit", "true"),
                    ]),
                    ButtonOpts {
                        btn_type: Some("primary"),
                        ..Default::default()
                    },
                ));
            }
            if card.conflict_detected == Some(true) {
                post_actions.push(button(
                    "先同步主干",
                    callback_value(&[
                        ("action", "deliver_sync_main"),
                        ("taskId", &card.task_id),
                        ("projectId", &card.project_id),
                        ("mode", card.mode.as_str()),
                    ]),
                    ButtonOpts {
                        btn_type: Some("primary"),
                        ..Default::default()
                    },
                ));
                post_actions.push(button(
                    "让 AI 解决冲突",
                    callback_value(&[
                        ("action", "deliver_resolve_conflict"),
                        ("taskId", &card.task_id),
                        ("projectId", &card.project_id),
                    ]),
                    ButtonOpts::default(),
                ));
            }
            post_actions.push(button(
                "重新打开交付卡",
                callback_value(&[
                    ("action", "open_deliver"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts::default(),
            ));
        }
        DeliverCardPhase::Confirm | DeliverCardPhase::Submitting | DeliverCardPhase::Cancelled => {}
    }

    if card.phase != DeliverCardPhase::Submitting
        && let Some(url) = card.open_url.as_deref()
    {
        post_actions.push(link_button("在 MGS 打开", url, None));
    }
    if !post_actions.is_empty() {
        elements.push(hr());
        elements.extend(button_rows(post_actions));
    }

    let (title, template) = match card.phase {
        DeliverCardPhase::Confirm => ("确认交付任务".to_string(), "blue"),
        DeliverCardPhase::Submitting => (
            card.submitting_title
                .as_deref()
                .unwrap_or("正在执行交付…")
                .to_string(),
            "wathet",
        ),
        DeliverCardPhase::Succeeded => ("交付已完成".to_string(), "green"),
        DeliverCardPhase::PartialPushFailed => (
            if is_attach {
                "已提交到本地分支（推送失败）".to_string()
            } else {
                format!("已合入本地{target_short_label}（推送失败）")
            },
            "orange",
        ),
        DeliverCardPhase::Failed => ("交付未完成".to_string(), "red"),
        DeliverCardPhase::Cancelled => ("已取消交付".to_string(), "grey"),
    };

    card_frame(title, template, elements, Some(subtitle))
}

fn build_progress_card(card: &ProgressCardPayload) -> FeishuCardJson {
    let is_running = card.phase == ProgressCardPhase::Running;
    let is_checks = card.kind == Some(ProgressCardKind::Checks);
    let is_plan = card.mode == Some(TaskInteractionMode::Plan);

    let template = match card.phase {
        ProgressCardPhase::Running => {
            if is_plan {
                "purple"
            } else {
                "wathet"
            }
        }
        ProgressCardPhase::Succeeded => "green",
        ProgressCardPhase::Failed => "red",
        ProgressCardPhase::Cancelled => "grey",
    };

    let title = if is_checks {
        match card.phase {
            ProgressCardPhase::Running => "正在自动检查",
            ProgressCardPhase::Succeeded => "自动检查已通过",
            ProgressCardPhase::Failed => "自动检查未通过",
            ProgressCardPhase::Cancelled => "自动检查已停止",
        }
    } else {
        match card.phase {
            ProgressCardPhase::Running => {
                if is_plan {
                    "正在规划 · Plan 只读模式"
                } else {
                    "正在处理"
                }
            }
            ProgressCardPhase::Succeeded => "本轮已结束",
            ProgressCardPhase::Failed => "运行失败",
            ProgressCardPhase::Cancelled => "运行已停止",
        }
    };

    let mut meta_parts = Vec::new();
    if let Some(tc) = card.tool_count
        && tc > 0
    {
        meta_parts.push(format!("工具调用 {tc} 次"));
    }
    if let Some(sec) = card.elapsed_sec
        && sec > 0
    {
        meta_parts.push(format!("耗时 {sec}s"));
    }
    if let Some(m) = card.model_label.as_deref() {
        meta_parts.push(shorten(m, 24));
    }

    let mut lines = Vec::new();
    if let Some(note) = card.note.as_deref() {
        lines.push(format!("<font color='grey'>{note}</font>"));
    }
    lines.push(card.stage_text.clone());
    if !meta_parts.is_empty() {
        lines.push(format!(
            "<font color='grey'>{}</font>",
            meta_parts.join(" · ")
        ));
    }

    let mut elements = vec![markdown(lines.join("\n"))];
    let mut actions = Vec::new();
    if is_running {
        actions.push(button(
            "停止运行",
            callback_value(&[
                ("action", "stop_task"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
                ("origin", "status"),
            ]),
            ButtonOpts {
                btn_type: Some("danger"),
                ..Default::default()
            },
        ));
    }
    if let Some(url) = card.open_url.as_deref() {
        actions.push(link_button("在 MGS 打开", url, None));
    }
    if !actions.is_empty() {
        elements.push(hr());
        elements.extend(button_rows(actions));
    }

    card_frame(
        title,
        template,
        elements,
        Some(task_subtitle(&card.workspace_name, &card.title, card.index)),
    )
}

fn build_diff_card(card: &DiffCardPayload) -> FeishuCardJson {
    let mut summary_lines = Vec::new();
    if let Some(branch) = card.branch.as_deref() {
        let base = card
            .base_branch
            .as_deref()
            .map(|b| format!(" ← `{b}`"))
            .unwrap_or_default();
        summary_lines.push(format!("**分支**：`{branch}`{base}"));
    }
    summary_lines.push(format!(
        "**变更统计**：{} 个文件 · <font color='green'>+{}</font> <font color='red'>-{}</font>",
        card.files_changed, card.additions, card.deletions
    ));

    let mut elements = vec![markdown(summary_lines.join("\n"))];
    if card.files.is_empty() {
        elements.push(markdown(
            "<font color='grey'>当前工作区暂无代码变更。</font>",
        ));
    } else {
        let mut file_lines: Vec<String> = card
            .files
            .iter()
            .map(|f| {
                let st = if f.status.is_empty() { "M" } else { &f.status };
                format!(
                    "- `{st}` {} <font color='green'>+{}</font> <font color='red'>-{}</font>",
                    shorten_path_middle(&f.path, 48),
                    f.additions,
                    f.deletions,
                )
            })
            .collect();
        if let Some(trunc) = card.truncated_count
            && trunc > 0
        {
            file_lines.push(format!(
                "<font color='grey'>… 另有 {trunc} 个变更文件，请在 MGS 查看完整 Diff</font>"
            ));
        }
        elements.push(hr());
        elements.push(markdown(file_lines.join("\n")));
    }

    let mut actions = Vec::new();
    if card.files_changed > 0 {
        actions.push(button(
            "去交付",
            callback_value(&[
                ("action", "open_deliver"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts {
                btn_type: Some("primary"),
                ..Default::default()
            },
        ));
        actions.push(button(
            "发起审查",
            callback_value(&[
                ("action", "trigger_review"),
                ("taskId", &card.task_id),
                ("projectId", &card.project_id),
            ]),
            ButtonOpts::default(),
        ));
    }
    actions.push(button(
        "刷新 Diff",
        callback_value(&[
            ("action", "refresh_diff"),
            ("taskId", &card.task_id),
            ("projectId", &card.project_id),
        ]),
        ButtonOpts::default(),
    ));
    actions.push(button(
        "查看状态",
        callback_value(&[
            ("action", "open_status"),
            ("taskId", &card.task_id),
            ("projectId", &card.project_id),
        ]),
        ButtonOpts::default(),
    ));
    if let Some(url) = card.open_url.as_deref() {
        actions.push(link_button("在 MGS 打开", url, None));
    }
    elements.push(hr());
    elements.extend(button_rows(actions));

    card_frame(
        "代码变更摘要",
        if card.files_changed > 0 {
            "blue"
        } else {
            "grey"
        },
        elements,
        Some(task_subtitle(&card.workspace_name, &card.title, card.index)),
    )
}

fn build_close_confirm_card(card: &CloseConfirmCardPayload) -> FeishuCardJson {
    let mut elements = vec![markdown(&card.message)];
    if let Some(resolved) = card.resolved_summary.as_deref() {
        elements.push(hr());
        elements.push(markdown(resolved));
    } else {
        let mut actions = vec![
            button(
                "保留 Worktree 并关闭",
                callback_value(&[
                    ("action", "close_task"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                    ("discardWorktree", "false"),
                ]),
                ButtonOpts {
                    btn_type: Some("primary"),
                    ..Default::default()
                },
            ),
            button(
                "丢弃改动并关闭",
                callback_value(&[
                    ("action", "close_task"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                    ("discardWorktree", "true"),
                ]),
                ButtonOpts {
                    btn_type: Some("danger"),
                    ..Default::default()
                },
            ),
            button(
                "取消",
                callback_value(&[
                    ("action", "cancel_close"),
                    ("taskId", &card.task_id),
                    ("projectId", &card.project_id),
                ]),
                ButtonOpts::default(),
            ),
        ];
        if let Some(url) = card.open_url.as_deref() {
            actions.push(link_button("在 MGS 打开", url, None));
        }
        elements.push(hr());
        elements.extend(button_rows(actions));
    }
    card_frame(
        if card.resolved_summary.is_some() {
            "关闭任务"
        } else {
            "确认关闭任务"
        },
        if card.resolved_summary.is_some() {
            "grey"
        } else {
            "orange"
        },
        elements,
        Some(task_subtitle(&card.workspace_name, &card.title, card.index)),
    )
}

fn build_promote_card(card: &PromoteCardPayload) -> FeishuCardJson {
    let source_subtitle = task_subtitle(&card.workspace_name, &card.title, card.index);
    let mut elements = Vec::new();

    match card.phase {
        PromoteCardPhase::Select => {
            let mut info_lines = Vec::new();
            if let Some(carry) = card.carry_summary.as_deref().filter(|c| !c.is_empty()) {
                info_lines.push(format!("**将携带内容**：{}", carry.join(" · ")));
            } else {
                info_lines.push("**将携带内容**：新建空白项目任务并沿用当前标题".to_string());
            }
            if let Some(prev) = card
                .previous_promotions
                .as_deref()
                .filter(|p| !p.is_empty())
            {
                let latest = &prev[prev.len() - 1];
                let count_note = if prev.len() > 1 {
                    format!(
                        "共 {} 次，最近一次为 {}「{}」",
                        prev.len(),
                        shorten(&latest.project_name, 16),
                        shorten(&latest.task_title, 18)
                    )
                } else {
                    format!(
                        "{}「{}」",
                        shorten(&latest.project_name, 16),
                        shorten(&latest.task_title, 18)
                    )
                };
                info_lines.push(format!(
                    "<font color='grey'>此前已转入：{count_note}（再次转入将新建独立任务）</font>"
                ));
            }
            if let Some(note) = card.source_close_note.as_deref() {
                info_lines.push(format!("<font color='grey'>{note}</font>"));
            } else {
                info_lines.push(format!(
                    "<font color='grey'>{}</font>",
                    if card.close_source {
                        "转入后将自动归档原通用会话，并切换当前焦点至新项目任务。"
                    } else {
                        "转入后将保持原通用会话打开，并切换当前焦点至新项目任务。"
                    }
                ));
            }
            elements.push(markdown(info_lines.join("\n")));
            elements.push(hr());

            let close_str = if card.close_source { "true" } else { "false" };
            if card.projects.is_empty() {
                elements.push(markdown(
                    "当前还没有可转入的项目，请先在 MGS 中添加本地项目或连接远端节点。",
                ));
            } else if card.projects.len() <= PROMOTE_LIST_MAX_ROWS {
                for item in &card.projects {
                    let offline_tag = if item.online {
                        ""
                    } else {
                        " <font color='grey'>（离线）</font>"
                    };
                    let left = format!(
                        "**{}**{offline_tag}\n<font color='grey'>{}</font>",
                        shorten(&item.name, 22),
                        item.id
                    );
                    elements.push(split_row(
                        left,
                        vec![button(
                            if item.online { "转入" } else { "离线" },
                            callback_value(&[
                                ("action", "promote_to_project"),
                                ("taskId", &card.source_task_id),
                                ("projectId", &card.source_project_id),
                                ("targetProjectId", &item.id),
                                ("closeSource", close_str),
                            ]),
                            ButtonOpts {
                                btn_type: Some(if item.online { "primary" } else { "default" }),
                                disabled: !item.online,
                                ..Default::default()
                            },
                        )],
                    ));
                }
            } else {
                let online_projects: Vec<_> = card.projects.iter().filter(|p| p.online).collect();
                if online_projects.is_empty() {
                    elements.push(markdown(
                        "当前所有项目所在节点均处于离线状态，请待节点上线后再试。",
                    ));
                } else {
                    let offline_count = card.projects.len() - online_projects.len();
                    let options: Vec<Value> = online_projects
                        .iter()
                        .map(|item| {
                            json!({
                                "text": { "tag": "plain_text", "content": shorten(&item.name, 40) },
                                "value": item.id,
                            })
                        })
                        .collect();
                    elements.push(json!({
                        "tag": "form",
                        "name": "promote_form",
                        "elements": [
                            markdown("**选择目标项目**"),
                            {
                                "tag": "select_static",
                                "name": "targetProjectId",
                                "placeholder": { "tag": "plain_text", "content": "请选择要转入的项目" },
                                "width": "fill",
                                "options": options,
                            },
                            button(
                                "确认转入",
                                callback_value(&[
                                    ("action", "promote_to_project_form"),
                                    ("taskId", &card.source_task_id),
                                    ("projectId", &card.source_project_id),
                                    ("closeSource", close_str),
                                ]),
                                ButtonOpts {
                                    name: Some("submit_promote_btn"),
                                    btn_type: Some("primary"),
                                    width: Some("fill"),
                                    form_action_type: Some("submit"),
                                    ..Default::default()
                                },
                            ),
                        ],
                    }));
                    if offline_count > 0 {
                        elements.push(markdown(format!(
                            "<font color='grey'>已隐藏 {offline_count} 个离线节点项目。</font>"
                        )));
                    }
                }
            }

            let mut footer_actions = Vec::new();
            if card.source_close_note.is_none() && !card.projects.is_empty() {
                footer_actions.push(button(
                    if card.close_source {
                        "原会话：转入后归档"
                    } else {
                        "原会话：保持打开"
                    },
                    callback_value(&[
                        ("action", "toggle_promote_close"),
                        ("taskId", &card.source_task_id),
                        ("projectId", &card.source_project_id),
                        (
                            "closeSource",
                            if card.close_source { "false" } else { "true" },
                        ),
                    ]),
                    ButtonOpts::default(),
                ));
            }
            footer_actions.push(button(
                "取消",
                callback_value(&[
                    ("action", "promote_cancel"),
                    ("taskId", &card.source_task_id),
                    ("projectId", &card.source_project_id),
                ]),
                ButtonOpts::default(),
            ));
            if let Some(url) = card.open_url.as_deref() {
                footer_actions.push(link_button("在 MGS 打开", url, None));
            }
            elements.push(hr());
            elements.extend(button_rows(footer_actions));
            card_frame("转入项目", "blue", elements, Some(source_subtitle))
        }
        PromoteCardPhase::Submitting => {
            elements.push(markdown(
                card.status_message
                    .as_deref()
                    .unwrap_or("⏳ 正在创建项目任务并迁移上下文…"),
            ));
            let sub = card
                .target_project_name
                .as_deref()
                .map(|n| format!("{} · {}", shorten(n, 16), shorten(&card.title, 26)))
                .unwrap_or(source_subtitle);
            card_frame("正在转入项目…", "wathet", elements, Some(sub))
        }
        PromoteCardPhase::Succeeded => {
            elements.push(markdown(
                card.status_message
                    .as_deref()
                    .unwrap_or("✅ 已转入项目任务，直接发送消息即可继续开发。"),
            ));
            let mut actions = Vec::new();
            if let (Some(pid), Some(tid)) = (
                card.target_project_id.as_deref(),
                card.target_task_id.as_deref(),
            ) {
                if card.target_has_plan == Some(true) {
                    actions.push(button(
                        "批准并开始实施",
                        callback_value(&[
                            ("action", "approve_plan"),
                            ("taskId", tid),
                            ("projectId", pid),
                        ]),
                        ButtonOpts {
                            btn_type: Some("primary"),
                            ..Default::default()
                        },
                    ));
                    actions.push(button(
                        "查看方案",
                        callback_value(&[
                            ("action", "open_plan"),
                            ("taskId", tid),
                            ("projectId", pid),
                        ]),
                        ButtonOpts::default(),
                    ));
                }
                actions.push(button(
                    "查看状态",
                    callback_value(&[
                        ("action", "open_status"),
                        ("taskId", tid),
                        ("projectId", pid),
                    ]),
                    ButtonOpts::default(),
                ));
            }
            if let Some(url) = card.open_url.as_deref() {
                actions.push(link_button("在 MGS 打开", url, None));
            }
            if !actions.is_empty() {
                elements.push(hr());
                elements.extend(button_rows(actions));
            }
            let sub = match (
                card.target_project_name.as_deref(),
                card.target_task_title.as_deref(),
            ) {
                (Some(pname), Some(ttitle)) => task_subtitle(pname, ttitle, None),
                _ => source_subtitle,
            };
            card_frame("已转入项目", "green", elements, Some(sub))
        }
        PromoteCardPhase::Failed => {
            elements.push(markdown(
                card.status_message
                    .as_deref()
                    .unwrap_or("❌ 转入项目失败，请稍后重试。"),
            ));
            let mut actions = vec![button(
                "重新选择项目",
                callback_value(&[
                    ("action", "open_promote"),
                    ("taskId", &card.source_task_id),
                    ("projectId", &card.source_project_id),
                    ("inplace", "1"),
                ]),
                ButtonOpts {
                    btn_type: Some("primary"),
                    ..Default::default()
                },
            )];
            if let Some(url) = card.open_url.as_deref() {
                actions.push(link_button("在 MGS 打开", url, None));
            }
            elements.push(hr());
            elements.extend(button_rows(actions));
            card_frame("转入项目失败", "red", elements, Some(source_subtitle))
        }
        PromoteCardPhase::Cancelled => {
            elements.push(markdown(
                card.status_message
                    .as_deref()
                    .unwrap_or("已取消转入，通用会话保持不变。"),
            ));
            card_frame("已取消转入", "grey", elements, Some(source_subtitle))
        }
    }
}

/// Renders a transport-agnostic `ChannelCardPayload` into a Feishu Schema 2.0 Interactive Card JSON.
pub fn render_feishu_card(card: &ChannelCardPayload) -> FeishuCardJson {
    match card {
        ChannelCardPayload::Tasks(c) => build_tasks_card(c),
        ChannelCardPayload::Projects(c) => build_projects_card(c),
        ChannelCardPayload::Models(c) => build_models_card(c),
        ChannelCardPayload::Status(c) => build_status_card(c),
        ChannelCardPayload::Elicitation(c) => build_elicitation_card(c),
        ChannelCardPayload::Attention(c) => build_attention_card(c),
        ChannelCardPayload::Result(c) => build_result_card(c),
        ChannelCardPayload::Plan(c) => build_plan_card(c),
        ChannelCardPayload::Deliver(c) => build_deliver_card(c),
        ChannelCardPayload::Progress(c) => build_progress_card(c),
        ChannelCardPayload::Diff(c) => build_diff_card(c),
        ChannelCardPayload::CloseConfirm(c) => build_close_confirm_card(c),
        ChannelCardPayload::Promote(c) => build_promote_card(c),
    }
}

/// Helper to build a Feishu callback response body containing toast and optional card replacement.
pub fn build_card_action_http_response(
    result: &crate::channels::cards::ChannelCardActionResult,
) -> Value {
    let mut obj = BTreeMap::new();
    obj.insert(
        "toast".to_string(),
        serde_json::to_value(&result.toast).unwrap_or(Value::Null),
    );
    if let Some(card) = result.card.as_ref() {
        obj.insert(
            "card".to_string(),
            json!({
                "type": "raw",
                "data": render_feishu_card(card),
            }),
        );
    }
    Value::Object(obj.into_iter().collect())
}
