import { describe, expect, test } from "bun:test";
import {
  buildTaskDeepLink,
  formatWebhookPayload,
  sendWebhookNotification,
  type AttentionNotificationEvent,
} from "../../src/hub/notifications.ts";

const sampleEvent: AttentionNotificationEvent = {
  kind: "review_block",
  projectId: "proj-1",
  projectName: "mangosteen",
  taskId: "task-abc",
  taskTitle: "优化并发检查队列",
  title: "Mangosteen · 异构审查发现阻塞项",
  body: "发现 2 条高优建议",
  at: 1700000000000,
};

describe("hub notifications", () => {
  test("builds task deep link cleanly", () => {
    expect(buildTaskDeepLink("http://192.168.1.10:4318/", "proj-1", "task-abc")).toBe(
      "http://192.168.1.10:4318/?project=proj-1&task=task-abc",
    );
    expect(buildTaskDeepLink("mangosteen://open", "proj-1", "task-abc")).toBe(
      "mangosteen://open?project=proj-1&task=task-abc",
    );
    expect(buildTaskDeepLink("mangosteen://open/", "proj-1", "task-abc")).toBe(
      "mangosteen://open?project=proj-1&task=task-abc",
    );
    expect(buildTaskDeepLink("", "proj-1", "task-abc")).toBeNull();
    expect(buildTaskDeepLink("not-a-url", "proj-1", "task-abc")).toBeNull();
    expect(buildTaskDeepLink("javascript:alert(1)", "proj-1", "task-abc")).toBeNull();
  });

  test("formats provider-specific webhook payloads", () => {
    const deepLink = "http://192.168.1.10:4318/?project=proj-1&task=task-abc";
    const feishu = formatWebhookPayload("https://open.feishu.cn/open-apis/bot/v2/hook/xxx", sampleEvent, deepLink);
    expect(feishu.msg_type).toBe("text");
    expect((feishu.content as { text: string }).text).toContain(deepLink);

    const ding = formatWebhookPayload("https://oapi.dingtalk.com/robot/send?access_token=abc", sampleEvent, deepLink);
    expect(ding.msgtype).toBe("text");
    expect((ding.text as { content: string }).content).toContain("优化并发检查队列");

    const wecom = formatWebhookPayload("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k", sampleEvent, deepLink);
    expect(wecom.msgtype).toBe("text");

    const generic = formatWebhookPayload("https://example.com/hook", sampleEvent, deepLink);
    expect((generic.event as { kind: string }).kind).toBe("review_block");
  });

  test("sends webhook with mock fetch and respects enabled flag", async () => {
    let called = 0;
    const mockFetch = (async () => {
      called += 1;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const disabledRes = await sendWebhookNotification(
      { webhookEnabled: false, webhookUrl: "https://example.com/hook" },
      sampleEvent,
      { fetchImpl: mockFetch },
    );
    expect(disabledRes.sent).toBe(false);
    expect(called).toBe(0);

    const enabledRes = await sendWebhookNotification(
      {
        webhookEnabled: true,
        webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test",
        publicBaseUrl: "http://127.0.0.1:4318",
      },
      sampleEvent,
      { fetchImpl: mockFetch },
    );
    expect(enabledRes.sent).toBe(true);
    expect(called).toBe(1);
  });
});
