import fs, { readFileSync } from "node:fs";
import path from "node:path";
import type { EventDispatcher } from "@larksuiteoapi/node-sdk";
import { MangosteenError } from "../../core/errors.ts";
import { atomicWriteFile } from "../../core/fs.ts";
import { MAX_ATTACHMENT_BYTES } from "../../core/types.ts";
import { resolveHubDir } from "../registry.ts";
import type { ChannelOutboundMessage } from "./cards.ts";
import { createChannelStore, type ChannelStore } from "./channel_store.ts";
import {
  createChannelController,
  type ChannelAttentionEvent,
  type ChannelControllerDeps,
  type InboundMessage,
  type InboundResource,
} from "./controller.ts";
import { renderFeishuCard } from "./feishu_cards.ts";

export type FeishuReceiveEvent = Parameters<NonNullable<Parameters<EventDispatcher["register"]>[0]["im.message.receive_v1"]>>[0];
export type FeishuBotMenuEvent = Parameters<NonNullable<Parameters<EventDispatcher["register"]>[0]["application.bot.menu_v6"]>>[0];

export interface FeishuCardActionEvent {
  context?: {
    open_message_id?: string;
    open_chat_id?: string;
  };
  open_message_id?: string;
  open_chat_id?: string;
  operator?: {
    open_id?: string;
  };
  action?: {
    value?: unknown;
    tag?: string;
    form_value?: Record<string, unknown>;
  };
}

export class FeishuSendError extends Error {
  constructor(
    readonly code: number | undefined,
    readonly feishuMsg?: string,
  ) {
    super(`Feishu message rejected (${code ?? "unknown"})`);
  }
}

export function formatFeishuApiError(error: unknown): string {
  if (error instanceof FeishuSendError) {
    const parts = [
      typeof error.code === "number" ? `错误码 ${error.code}` : null,
      error.feishuMsg ? error.feishuMsg.replace(/\s+/g, " ").trim().slice(0, 240) : null,
    ].filter(Boolean);
    return parts.join(" / ");
  }
  const errObj = error as {
    response?: { status?: number; data?: { code?: number; msg?: string } };
    status?: number;
    code?: number;
    message?: string;
  } | null;
  const status = errObj?.response?.status ?? errObj?.status;
  const code = errObj?.response?.data?.code ?? (typeof errObj?.code === "number" ? errObj.code : undefined);
  const msg = typeof errObj?.response?.data?.msg === "string"
    ? errObj.response.data.msg
    : typeof errObj?.message === "string"
      ? errObj.message
      : undefined;
  const parts = [
    typeof status === "number" ? `HTTP ${status}` : null,
    typeof code === "number" ? `错误码 ${code}` : null,
    msg ? msg.replace(/\s+/g, " ").trim().slice(0, 240) : null,
  ].filter(Boolean);
  return parts.join(" / ");
}

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  openId: string;
}

export type FeishuEnvConfig =
  | { kind: "none" }
  | { kind: "invalid"; error: string }
  | { kind: "ok"; config: FeishuConfig };

/**
 * Reads MANGOSTEEN_FEISHU_* variables. Any variable being set means the
 * environment owns the bot; an incomplete or unreadable setup is reported as
 * invalid instead of falling back to saved settings.
 */
export function readFeishuEnvConfig(): FeishuEnvConfig {
  const appId = process.env.MANGOSTEEN_FEISHU_APP_ID?.trim();
  const secretFile = process.env.MANGOSTEEN_FEISHU_APP_SECRET_FILE?.trim();
  const openId = process.env.MANGOSTEEN_FEISHU_OPEN_ID?.trim();
  if (!appId && !secretFile && !openId) return { kind: "none" };
  if (!appId || !secretFile || !openId?.startsWith("ou_")) {
    return { kind: "invalid", error: "环境变量需要同时设置 APP_ID、APP_SECRET_FILE 和以 ou_ 开头的 OPEN_ID" };
  }
  // Pass a file path in the environment so agent and check subprocesses never inherit the secret value.
  try {
    const appSecret = readFileSync(secretFile, "utf8").trim();
    if (appSecret) return { kind: "ok", config: { appId, appSecret, openId } };
  } catch {
    // Keep filesystem paths and error details out of logs and responses.
  }
  return { kind: "invalid", error: "环境变量指定的 App Secret 文件为空或无法读取" };
}

function parsePostContent(raw: unknown): { text: string; resources: InboundResource[] } {
  if (!raw || typeof raw !== "object") return { text: "", resources: [] };
  const obj = raw as Record<string, unknown>;
  // Post content can be either `{ title, content }` or `{ zh_cn: { title, content } }`.
  const localized = (Array.isArray(obj.content) ? obj : (obj.zh_cn ?? obj.en_us ?? Object.values(obj).find((v) => v && typeof v === "object" && Array.isArray((v as Record<string, unknown>).content)))) as
    | { title?: unknown; content?: unknown }
    | undefined;
  if (!localized || !Array.isArray(localized.content)) return { text: "", resources: [] };

  const lines: string[] = [];
  if (typeof localized.title === "string" && localized.title.trim()) lines.push(localized.title.trim());
  const resources: InboundResource[] = [];
  for (const row of localized.content) {
    if (!Array.isArray(row)) continue;
    const parts: string[] = [];
    for (const node of row) {
      if (!node || typeof node !== "object") continue;
      const el = node as Record<string, unknown>;
      if (el.tag === "text" && typeof el.text === "string") {
        parts.push(el.text);
      } else if (el.tag === "a" && typeof el.text === "string") {
        parts.push(typeof el.href === "string" ? `${el.text} (${el.href})` : el.text);
      } else if (el.tag === "img" && typeof el.image_key === "string" && el.image_key.trim()) {
        resources.push({ type: "image", key: el.image_key.trim() });
      }
    }
    const line = parts.join("").trim();
    if (line) lines.push(line);
  }
  return { text: lines.join("\n").trim(), resources };
}

/** Keeps only the owner's private messages (text, image, file, rich-text post) and converts them to channel input. */
export function toInboundMessage(event: FeishuReceiveEvent, ownerOpenId: string): InboundMessage | undefined {
  const { sender, message } = event;
  if (sender?.sender_type !== "user" || sender.sender_id?.open_id !== ownerOpenId) return;
  if (message?.chat_type !== "p2p" || !message.message_id) return;
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(message.content);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    parsed = raw as Record<string, unknown>;
  } catch {
    return;
  }

  let text = "";
  let resources: InboundResource[] = [];
  switch (message.message_type) {
    case "text": {
      if (typeof parsed.text !== "string" || !parsed.text.trim()) return;
      text = parsed.text.trim();
      break;
    }
    case "image": {
      if (typeof parsed.image_key !== "string" || !parsed.image_key.trim()) return;
      resources = [{ type: "image", key: parsed.image_key.trim() }];
      break;
    }
    case "file": {
      if (typeof parsed.file_key !== "string" || !parsed.file_key.trim()) return;
      const name = typeof parsed.file_name === "string" ? parsed.file_name.trim() : undefined;
      resources = [{ type: "file", key: parsed.file_key.trim(), ...(name ? { name } : {}) }];
      break;
    }
    case "post": {
      const post = parsePostContent(parsed);
      text = post.text;
      resources = post.resources;
      if (!text && !resources.length) return;
      break;
    }
    default:
      return;
  }

  return {
    messageId: message.message_id,
    text,
    ...(resources.length ? { resources } : {}),
    ...(message.parent_id ? { parentId: message.parent_id } : {}),
    ...(message.root_id ? { rootId: message.root_id } : {}),
  };
}

/** Converts a bot custom-menu click event (`application.bot.menu_v6`) into a slash command. */
export function toMenuInboundMessage(event: FeishuBotMenuEvent, ownerOpenId: string): InboundMessage | undefined {
  if (event?.operator?.operator_id?.open_id !== ownerOpenId) return;
  const rawKey = typeof event.event_key === "string" ? event.event_key.trim() : "";
  if (!rawKey) return;
  const command = rawKey.startsWith("/") ? rawKey : `/${rawKey}`;
  if (!/^\/[A-Za-z0-9_-]{1,32}$/.test(command)) return;
  const id = event.event_id?.trim() || `${event.timestamp ?? Date.now()}:${command}`;
  return {
    messageId: `menu:${id}`,
    text: command,
  };
}

/** Validates a `card.action.trigger` event against the owner open_id and extracts its callback value, form values, and card message id. */
export function extractCardActionValue(event: FeishuCardActionEvent, ownerOpenId: string): Record<string, unknown> | undefined {
  if (event?.operator?.open_id !== ownerOpenId) return;
  const value = event?.action?.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  return value as Record<string, unknown>;
}

export function extractCardActionContext(event: FeishuCardActionEvent): {
  formValue?: Record<string, unknown>;
  messageId?: string;
} {
  const rawForm = event?.action?.form_value;
  const formValue =
    rawForm && typeof rawForm === "object" && !Array.isArray(rawForm)
      ? (rawForm as Record<string, unknown>)
      : undefined;
  const messageId =
    (typeof event?.context?.open_message_id === "string" && event.context.open_message_id.trim()) ||
    (typeof event?.open_message_id === "string" && event.open_message_id.trim()) ||
    undefined;
  return {
    ...(formValue ? { formValue } : {}),
    ...(messageId ? { messageId } : {}),
  };
}

async function readStreamWithLimit(stream: AsyncIterable<Buffer | Uint8Array>, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new MangosteenError("payload_too_large", `附件超过单文件 ${Math.round(maxBytes / (1024 * 1024))}MB 上限`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export function feishuChannelStatePath(): string {
  return path.join(resolveHubDir(), "channels", "feishu.json");
}

/** App Secret saved from the settings UI. Kept out of hub.json, API responses and agent environments. */
export function feishuSecretPath(): string {
  return path.join(resolveHubDir(), "secrets", "feishu_app_secret");
}

export function readFeishuSecret(): string | undefined {
  try {
    return readFileSync(feishuSecretPath(), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export function writeFeishuSecret(secret: string): void {
  const filePath = feishuSecretPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  atomicWriteFile(filePath, `${secret}\n`, { mode: 0o600 });
}

export function clearFeishuSecret(): void {
  fs.rmSync(feishuSecretPath(), { force: true });
}

export interface FeishuWsDataFrame {
  headers: Array<{ key: string; value: string }>;
  payload?: Uint8Array;
  [key: string]: unknown;
}

interface PatchableWsClient {
  handleEventData?(data: FeishuWsDataFrame): Promise<void>;
  sendMessage?(data: FeishuWsDataFrame): void;
}

/**
 * `@larksuiteoapi/node-sdk` 1.78.0 drops WebSocket data frames whose `type`
 * header is `"card"` (returning early before fragment merge, dispatch, or ACK).
 * Patch the instance so `"card"` frames flow through the normal merge/invoke
 * pipeline and preserve `type: "card"` on the ACK frame sent back to Feishu.
 */
export function enableCardFrameDispatch(ws: unknown): void {
  const client = ws as PatchableWsClient;
  const origHandle = client.handleEventData;
  const origSend = client.sendMessage;
  if (typeof origHandle !== "function" || typeof origSend !== "function") return;

  const activeCardIds = new Map<string, number>();

  const headerValue = (headers: Array<{ key: string; value: string }>, key: string) =>
    headers.find((h) => h.key === key)?.value;

  client.sendMessage = function (frame: FeishuWsDataFrame) {
    const messageId = Array.isArray(frame?.headers) ? headerValue(frame.headers, "message_id") : undefined;
    if (messageId && (activeCardIds.get(messageId) ?? 0) > 0) {
      return origSend.call(this, {
        ...frame,
        headers: frame.headers.map((h) => (h.key === "type" ? { ...h, value: "card" } : h)),
      });
    }
    return origSend.call(this, frame);
  };

  client.handleEventData = async function (frame: FeishuWsDataFrame) {
    const type = Array.isArray(frame?.headers) ? headerValue(frame.headers, "type") : undefined;
    if (type !== "card") {
      return origHandle.call(this, frame);
    }
    const messageId = headerValue(frame.headers, "message_id") ?? "";
    if (messageId) activeCardIds.set(messageId, (activeCardIds.get(messageId) ?? 0) + 1);
    try {
      const rewritten: FeishuWsDataFrame = {
        ...frame,
        headers: frame.headers.map((h) => (h.key === "type" ? { ...h, value: "event" } : h)),
      };
      return await origHandle.call(this, rewritten);
    } finally {
      if (messageId) {
        const next = (activeCardIds.get(messageId) ?? 1) - 1;
        if (next <= 0) activeCardIds.delete(messageId);
        else activeCardIds.set(messageId, next);
      }
    }
  };
}

export interface FeishuConnectionCallbacks {
  onReady?(): void;
  onReconnecting?(): void;
  onError?(): void;
}

export const FEISHU_WS_HANDSHAKE_TIMEOUT_MS = 10_000;
/** Seconds without a pong or any inbound frame after sending a ping before terminating and reconnecting. */
export const FEISHU_WS_PING_TIMEOUT_SEC = 15;

/**
 * Translates a strict allowlist of Feishu SDK WebSocket diagnostics into fixed
 * messages without ever forwarding raw SDK strings (which can contain signed
 * WebSocket URLs, tickets, credentials, or message payloads).
 */
export function createFeishuSdkLogger(warn: (message: string) => void = console.warn) {
  const ignore = (..._args: unknown[]) => {};
  const handleDiagnostic = (...args: unknown[]) => {
    const text = args
      .flat(1)
      .filter((item): item is string => typeof item === "string")
      .join(" ");
    if (!text) return;
    if (text.includes("no pong/inbound")) {
      warn("[mangosteen] 飞书长连接心跳超时，正在主动断开重连");
    } else if (text.includes("handshake timeout")) {
      warn("[mangosteen] 飞书长连接握手超时，正在重试");
    } else if (text.includes("failed to handle inbound frame") || text.includes("failed to merge event fragments")) {
      warn("[mangosteen] 飞书长连接消息帧解析失败");
    } else if (text.includes("invalid pong payload")) {
      warn("[mangosteen] 飞书长连接心跳响应解析失败");
    } else if (text.includes("invoke event failed")) {
      warn("[mangosteen] 飞书事件回调处理异常");
    }
  };
  return {
    error: handleDiagnostic,
    warn: handleDiagnostic,
    info: ignore,
    debug: ignore,
    trace: ignore,
  };
}

export interface FeishuChannelHandle {
  /** Sends a plain text message to the owner outside of any task. */
  sendText(text: string): Promise<void>;
  /** Pushes an attention alert that does not come from executor events (e.g. PR watcher). */
  notifyAttention(event: ChannelAttentionEvent): void;
  stop(): void;
}

export async function startFeishuChannel(
  config: FeishuConfig,
  deps: Omit<ChannelControllerDeps, "send" | "store" | "downloadResource" | "updateMessage" | "uploadImage"> & { store?: ChannelStore },
  callbacks: FeishuConnectionCallbacks = {},
): Promise<FeishuChannelHandle> {
  const { Client, EventDispatcher, WSClient } = await import("@larksuiteoapi/node-sdk");
  const logger = createFeishuSdkLogger();
  const options = { appId: config.appId, appSecret: config.appSecret, logger };
  const client = new Client(options);

  async function sendRaw(msgType: "text" | "interactive", content: string, uuid?: string) {
    // Address the owner by open_id so pushes work before the owner has messaged since a restart.
    const result = await client.im.v1.message.create({
      params: { receive_id_type: "open_id" },
      data: { receive_id: config.openId, msg_type: msgType, content, ...(uuid ? { uuid } : {}) },
    });
    if (result.code !== 0) {
      const msg = typeof result.msg === "string" ? result.msg.replace(/\s+/g, " ").trim().slice(0, 240) : "";
      console.warn(`[mangosteen] 飞书发送消息失败（${msgType}），错误码 ${result.code}${msg ? `：${msg}` : ""}`);
      throw new FeishuSendError(result.code, msg || undefined);
    }
    return result.data?.message_id;
  }

  async function send(message: ChannelOutboundMessage, uuid?: string) {
    if (message.card) {
      try {
        return await sendRaw("interactive", JSON.stringify(renderFeishuCard(message.card)), uuid);
      } catch (error) {
        const detail = formatFeishuApiError(error);
        console.warn(`[mangosteen] 飞书发送交互卡片失败（type=${message.card.type}${detail ? `，${detail}` : ""}），已降级为纯文本`);
        // Fall back to plain text if card rendering or Feishu card validation fails.
        const fallbackUuid = uuid ? `${uuid.slice(0, 32)}-txt` : undefined;
        return sendRaw("text", JSON.stringify({ text: message.text }), fallbackUuid);
      }
    }
    return sendRaw("text", JSON.stringify({ text: message.text }), uuid);
  }

  async function downloadResource(messageId: string, resource: InboundResource): Promise<Buffer> {
    try {
      const response = await client.im.v1.messageResource.get({
        path: { message_id: messageId, file_key: resource.key },
        params: { type: resource.type },
      });
      const stream = response.getReadableStream();
      return await readStreamWithLimit(stream as unknown as AsyncIterable<Buffer | Uint8Array>, MAX_ATTACHMENT_BYTES);
    } catch (error) {
      if (error instanceof MangosteenError) throw error;
      const status = (error as { response?: { status?: number }; status?: number } | null)?.response?.status
        ?? (error as { status?: number } | null)?.status;
      const code = (error as { response?: { data?: { code?: number } }; code?: number } | null)?.response?.data?.code;
      const detail = [
        typeof status === "number" ? `HTTP ${status}` : null,
        typeof code === "number" ? `错误码 ${code}` : null,
      ].filter(Boolean).join(" / ");
      console.warn(`[mangosteen] 飞书附件下载失败${detail ? `（${detail}）` : ""}`);
      throw new MangosteenError(
        "execution_failed",
        `飞书附件下载失败${detail ? `（${detail}）` : ""}，请确认应用已开通 im:message:readonly（或 im:message）权限并发布版本`,
      );
    }
  }

  let patchDisabled = false;

  async function updateMessage(messageId: string, message: ChannelOutboundMessage): Promise<boolean> {
    if (patchDisabled || !message.card) return false;
    try {
      const result = await client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(renderFeishuCard(message.card)) },
      });
      if (result.code === 0) return true;
      // 99991672 indicates missing im:message:update scope (permanent until app scope is updated).
      if (result.code === 99991672) {
        patchDisabled = true;
        console.warn("[mangosteen] 飞书未开通 im:message:update 权限，已自动关闭原位进度卡片更新");
      } else {
        const msg = typeof result.msg === "string" ? result.msg.replace(/\s+/g, " ").trim().slice(0, 240) : "";
        console.warn(`[mangosteen] 飞书更新交互卡片失败（type=${message.card.type}，错误码 ${result.code}${msg ? ` / ${msg}` : ""}）`);
      }
      return false;
    } catch (error) {
      const code = (error as { response?: { data?: { code?: number } }; code?: number } | null)?.response?.data?.code
        ?? (error as { code?: number } | null)?.code;
      if (code === 99991672) {
        patchDisabled = true;
        console.warn("[mangosteen] 飞书未开通 im:message:update 权限，已自动关闭原位进度卡片更新");
      } else {
        const detail = formatFeishuApiError(error);
        console.warn(`[mangosteen] 飞书更新交互卡片失败（type=${message.card.type}${detail ? `，${detail}` : ""}）`);
      }
      return false;
    }
  }

  let imageUploadDisabled = false;

  async function uploadImage(bytes: Buffer, _name: string): Promise<string | undefined> {
    if (imageUploadDisabled || bytes.byteLength === 0) return undefined;
    try {
      const result = await client.im.v1.image.create({
        data: {
          image_type: "message",
          image: bytes,
        },
      });
      const imageKey = (result as { image_key?: string; data?: { image_key?: string } } | null)?.image_key
        ?? (result as { data?: { image_key?: string } } | null)?.data?.image_key;
      return typeof imageKey === "string" && imageKey.trim() ? imageKey.trim() : undefined;
    } catch (error) {
      const code = (error as { response?: { data?: { code?: number } }; code?: number } | null)?.response?.data?.code
        ?? (error as { code?: number } | null)?.code;
      if (code === 99991672) {
        imageUploadDisabled = true;
        console.warn("[mangosteen] 飞书未开通 im:resource 权限，无法回传 AI 生成的图片附件");
      } else {
        console.warn("[mangosteen] 飞书图片上传失败");
      }
      return undefined;
    }
  }

  const controller = createChannelController({
    ...deps,
    store: deps.store ?? createChannelStore(feishuChannelStatePath()),
    send,
    updateMessage,
    uploadImage,
    downloadResource,
  });

  const ws = new WSClient({
    ...options,
    handshakeTimeoutMs: FEISHU_WS_HANDSHAKE_TIMEOUT_MS,
    wsConfig: { pingTimeout: FEISHU_WS_PING_TIMEOUT_SEC },
    onReady: () => {
      console.info("[mangosteen] 飞书机器人已连接");
      callbacks.onReady?.();
    },
    onReconnected: () => {
      console.info("[mangosteen] 飞书机器人已重新连接");
      callbacks.onReady?.();
    },
    onReconnecting: () => {
      console.warn("[mangosteen] 飞书长连接已断开，正在重连…");
      callbacks.onReconnecting?.();
    },
    onError: () => {
      console.warn("[mangosteen] 飞书长连接失败，请检查应用凭证和网络");
      callbacks.onError?.();
    },
  });
  enableCardFrameDispatch(ws);

  const dispatcher = new EventDispatcher({ logger }).register({
    "im.message.receive_v1": (event) => {
      const inbound = toInboundMessage(event, config.openId);
      // Acknowledge the Feishu event without waiting on MGS or outbound requests.
      if (inbound) void controller.accept(inbound);
    },
    "application.bot.menu_v6": (event) => {
      const inbound = toMenuInboundMessage(event, config.openId);
      if (inbound) void controller.accept(inbound);
    },
    "card.action.trigger": async (raw: FeishuCardActionEvent) => {
      const value = extractCardActionValue(raw, config.openId);
      if (!value) return { toast: { type: "error", content: "无权执行该操作" } };
      const ctx = extractCardActionContext(raw);
      try {
        const result = await controller.handleCardAction(value, ctx);
        return {
          toast: result.toast,
          ...(result.card ? { card: { type: "raw", data: renderFeishuCard(result.card) } } : {}),
        };
      } catch (error) {
        const actionName = typeof value.action === "string" ? value.action : "";
        console.warn(
          `[mangosteen] 飞书卡片交互处理异常（action=${actionName}）：${error instanceof Error ? error.message : String(error)}`,
        );
        return { toast: { type: "error", content: "操作失败，请在 MGS 查看详情" } };
      }
    },
  });

  void ws.start({ eventDispatcher: dispatcher }).catch(() => {
    console.warn("[mangosteen] 飞书机器人启动失败");
    callbacks.onError?.();
  });

  return {
    async sendText(text) {
      await sendRaw("text", JSON.stringify({ text }));
    },
    notifyAttention: (event) => controller.notifyAttention(event),
    stop() {
      controller.stop();
      ws.close({ force: true });
    },
  };
}
