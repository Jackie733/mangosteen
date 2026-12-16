import { MangosteenError } from "../core/errors.ts";
import type { HubNotificationsConfig } from "./types.ts";

export type AttentionNotificationKind =
  | "elicitation"
  | "attention"
  | "review_block"
  | "ready_to_deliver";

export interface AttentionNotificationEvent {
  kind: AttentionNotificationKind;
  projectId?: string | null;
  projectName?: string;
  taskId: string;
  taskTitle: string;
  title: string;
  body: string;
  at: number;
}

const WEBHOOK_TIMEOUT_MS = 6_000;

export function isValidWebhookUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function isValidPublicBaseUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mangosteen:";
  } catch {
    return false;
  }
}

export function buildTaskDeepLink(
  publicBaseUrl: string | undefined,
  projectId: string | null | undefined,
  taskId: string,
): string | null {
  const base = publicBaseUrl?.trim().replace(/\/+$/, "");
  if (!base || !isValidPublicBaseUrl(base)) return null;
  const params = new URLSearchParams();
  if (projectId) params.set("project", projectId);
  if (taskId) params.set("task", taskId);
  const qs = params.toString();
  if (base.startsWith("mangosteen://")) {
    const normalized = base === "mangosteen://" ? "mangosteen://open" : base;
    return qs ? `${normalized}?${qs}` : normalized;
  }
  return qs ? `${base}/?${qs}` : base;
}

export function formatWebhookPayload(
  webhookUrl: string,
  event: AttentionNotificationEvent,
  deepLink: string | null,
): Record<string, unknown> {
  const host = (() => {
    try {
      return new URL(webhookUrl).hostname.toLowerCase();
    } catch {
      return "";
    }
  })();

  const summaryLines = [
    event.title,
    event.projectName ? `项目：${event.projectName}` : null,
    `任务：${event.taskTitle}`,
    event.body,
    deepLink ? `直达链接：${deepLink}` : null,
  ].filter(Boolean);
  const text = summaryLines.join("\n");

  // Feishu / Lark custom bot webhook
  if (host.includes("feishu.cn") || host.includes("larksuite.com")) {
    return {
      msg_type: "text",
      content: { text },
    };
  }

  // DingTalk custom bot webhook
  if (host.includes("dingtalk.com")) {
    return {
      msgtype: "text",
      text: { content: text },
    };
  }

  // WeCom (企业微信) custom bot webhook
  if (host.includes("qyapi.weixin.qq.com")) {
    return {
      msgtype: "text",
      text: { content: text },
    };
  }

  // Slack / Discord / Generic JSON webhook
  return {
    text,
    content: text,
    event: {
      kind: event.kind,
      title: event.title,
      body: event.body,
      projectId: event.projectId ?? null,
      projectName: event.projectName ?? null,
      taskId: event.taskId,
      taskTitle: event.taskTitle,
      url: deepLink,
      at: event.at,
    },
  };
}

export async function sendWebhookNotification(
  config: HubNotificationsConfig | undefined,
  event: AttentionNotificationEvent,
  options: { strict?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<{ sent: boolean; status?: number; error?: string }> {
  if (!config?.webhookEnabled && !options.strict) return { sent: false };
  const url = config?.webhookUrl?.trim();
  if (!url) {
    if (options.strict) throw new MangosteenError("invalid_input", "请先填写有效的 Webhook URL");
    return { sent: false };
  }
  if (!isValidWebhookUrl(url)) {
    if (options.strict) throw new MangosteenError("invalid_input", "Webhook URL 必须以 http:// 或 https:// 开头");
    return { sent: false, error: "invalid_webhook_url" };
  }

  const deepLink = buildTaskDeepLink(config?.publicBaseUrl, event.projectId, event.taskId);
  const payload = formatWebhookPayload(url, event, deepLink);
  const fetchFn = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const msg = `Webhook 返回 HTTP ${res.status}${errText ? `: ${errText.slice(0, 160)}` : ""}`;
      if (options.strict) throw new MangosteenError("execution_failed", msg);
      return { sent: false, status: res.status, error: msg };
    }
    return { sent: true, status: res.status };
  } catch (err) {
    if (err instanceof MangosteenError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (options.strict) throw new MangosteenError("execution_failed", `发送 Webhook 失败：${msg}`);
    return { sent: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}
