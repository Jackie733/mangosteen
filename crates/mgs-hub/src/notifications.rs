//! Outgoing webhook notifications (Feishu, DingTalk, WeCom, Slack/Discord/generic JSON)
//! and clickable task deep-link builder.
//!
//! Mirrors `src/hub/notifications.ts`.

use std::time::Duration;

use mgs_protocol::{MangosteenError, MangosteenErrorCode, MangosteenResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::{Url, form_urlencoded};

use crate::types::HubNotificationsConfig;

const WEBHOOK_TIMEOUT_MS: u64 = 6_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttentionNotificationKind {
    Elicitation,
    Attention,
    ReviewBlock,
    ReadyToDeliver,
}

impl AttentionNotificationKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Elicitation => "elicitation",
            Self::Attention => "attention",
            Self::ReviewBlock => "review_block",
            Self::ReadyToDeliver => "ready_to_deliver",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionNotificationEvent {
    pub kind: AttentionNotificationKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    pub task_id: String,
    pub task_title: String,
    pub title: String,
    pub body: String,
    pub at: i64,
}

pub fn is_valid_webhook_url(raw: &str) -> bool {
    Url::parse(raw)
        .map(|u| matches!(u.scheme(), "http" | "https"))
        .unwrap_or(false)
}

pub fn is_valid_public_base_url(raw: &str) -> bool {
    Url::parse(raw)
        .map(|u| matches!(u.scheme(), "http" | "https" | "mangosteen"))
        .unwrap_or(false)
}

pub fn build_task_deep_link(
    public_base_url: Option<&str>,
    project_id: Option<&str>,
    task_id: &str,
) -> Option<String> {
    let base = public_base_url?.trim().trim_end_matches('/');
    if base.is_empty() || !is_valid_public_base_url(base) {
        return None;
    }
    let mut serializer = form_urlencoded::Serializer::new(String::new());
    if let Some(pid) = project_id
        && !pid.is_empty()
    {
        serializer.append_pair("project", pid);
    }
    if !task_id.is_empty() {
        serializer.append_pair("task", task_id);
    }
    let qs = serializer.finish();

    if base.starts_with("mangosteen://") {
        let normalized = if base == "mangosteen://" {
            "mangosteen://open"
        } else {
            base
        };
        return Some(if qs.is_empty() {
            normalized.to_string()
        } else {
            format!("{normalized}?{qs}")
        });
    }
    Some(if qs.is_empty() {
        base.to_string()
    } else {
        format!("{base}/?{qs}")
    })
}

pub fn format_webhook_payload(
    webhook_url: &str,
    event: &AttentionNotificationEvent,
    deep_link: Option<&str>,
) -> Value {
    let host = Url::parse(webhook_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_default();

    let mut summary_lines: Vec<String> = Vec::new();
    if !event.title.is_empty() {
        summary_lines.push(event.title.clone());
    }
    if let Some(pname) = event.project_name.as_deref().filter(|s| !s.is_empty()) {
        summary_lines.push(format!("项目：{pname}"));
    }
    summary_lines.push(format!("任务：{}", event.task_title));
    if !event.body.is_empty() {
        summary_lines.push(event.body.clone());
    }
    if let Some(link) = deep_link.filter(|s| !s.is_empty()) {
        summary_lines.push(format!("直达链接：{link}"));
    }
    let text = summary_lines.join("\n");

    if host.contains("feishu.cn") || host.contains("larksuite.com") {
        return json!({
            "msg_type": "text",
            "content": { "text": text },
        });
    }

    if host.contains("dingtalk.com") || host.contains("qyapi.weixin.qq.com") {
        return json!({
            "msgtype": "text",
            "text": { "content": text },
        });
    }

    json!({
        "text": text,
        "content": text,
        "event": {
            "kind": event.kind.as_str(),
            "title": event.title,
            "body": event.body,
            "projectId": event.project_id,
            "projectName": event.project_name,
            "taskId": event.task_id,
            "taskTitle": event.task_title,
            "url": deep_link,
            "at": event.at,
        }
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookSendResult {
    pub sent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SendWebhookOptions {
    pub strict: bool,
    pub timeout_ms: Option<u64>,
}

pub async fn send_webhook_notification(
    config: Option<&HubNotificationsConfig>,
    event: &AttentionNotificationEvent,
    options: SendWebhookOptions,
) -> MangosteenResult<WebhookSendResult> {
    let enabled = config.and_then(|c| c.webhook_enabled) == Some(true);
    if !enabled && !options.strict {
        return Ok(WebhookSendResult {
            sent: false,
            status: None,
            error: None,
        });
    }
    let url = config
        .and_then(|c| c.webhook_url.as_deref())
        .map(str::trim)
        .unwrap_or("");
    if url.is_empty() {
        if options.strict {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "请先填写有效的 Webhook URL",
            ));
        }
        return Ok(WebhookSendResult {
            sent: false,
            status: None,
            error: None,
        });
    }
    if !is_valid_webhook_url(url) {
        if options.strict {
            return Err(MangosteenError::new(
                MangosteenErrorCode::InvalidInput,
                "Webhook URL 必须以 http:// 或 https:// 开头",
            ));
        }
        return Ok(WebhookSendResult {
            sent: false,
            status: None,
            error: Some("invalid_webhook_url".to_string()),
        });
    }

    let deep_link = build_task_deep_link(
        config.and_then(|c| c.public_base_url.as_deref()),
        event.project_id.as_deref(),
        &event.task_id,
    );
    let payload = format_webhook_payload(url, event, deep_link.as_deref());
    let timeout_ms = options.timeout_ms.unwrap_or(WEBHOOK_TIMEOUT_MS);

    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .map_err(|err| {
            MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                format!("发送 Webhook 失败：{err}"),
            )
        })?;

    let resp = match client
        .post(url)
        .header("Content-Type", "application/json; charset=utf-8")
        .json(&payload)
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let msg = err.to_string();
            if options.strict {
                return Err(MangosteenError::new(
                    MangosteenErrorCode::ExecutionFailed,
                    format!("发送 Webhook 失败：{msg}"),
                ));
            }
            return Ok(WebhookSendResult {
                sent: false,
                status: None,
                error: Some(msg),
            });
        }
    };

    let status_code = resp.status().as_u16();
    if !resp.status().is_success() {
        let err_text = resp.text().await.unwrap_or_default();
        let preview: String = err_text.chars().take(160).collect();
        let msg = if preview.is_empty() {
            format!("Webhook 返回 HTTP {status_code}")
        } else {
            format!("Webhook 返回 HTTP {status_code}: {preview}")
        };
        if options.strict {
            return Err(MangosteenError::new(
                MangosteenErrorCode::ExecutionFailed,
                msg,
            ));
        }
        return Ok(WebhookSendResult {
            sent: false,
            status: Some(status_code),
            error: Some(msg),
        });
    }

    Ok(WebhookSendResult {
        sent: true,
        status: Some(status_code),
        error: None,
    })
}
