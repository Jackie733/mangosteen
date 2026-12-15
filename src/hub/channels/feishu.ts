import fs, { readFileSync } from "node:fs";
import path from "node:path";
import type { EventDispatcher } from "@larksuiteoapi/node-sdk";
import { atomicWriteFile } from "../../core/fs.ts";
import { resolveHubDir } from "../registry.ts";
import { createChannelStore, type ChannelStore } from "./channel_store.ts";
import { createChannelController, type ChannelAttentionEvent, type ChannelControllerDeps, type InboundMessage } from "./controller.ts";

export type FeishuReceiveEvent = Parameters<NonNullable<Parameters<EventDispatcher["register"]>[0]["im.message.receive_v1"]>>[0];

export class FeishuSendError extends Error {
  constructor(readonly code: number | undefined) {
    super(`Feishu message rejected (${code ?? "unknown"})`);
  }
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

/** Keeps only the owner's private text messages and converts them to channel input. */
export function toInboundMessage(event: FeishuReceiveEvent, ownerOpenId: string): InboundMessage | undefined {
  const { sender, message } = event;
  if (sender?.sender_type !== "user" || sender.sender_id?.open_id !== ownerOpenId) return;
  if (message?.chat_type !== "p2p" || message.message_type !== "text" || !message.message_id) return;
  let text: unknown;
  try {
    text = JSON.parse(message.content)?.text;
  } catch {
    return;
  }
  if (typeof text !== "string" || !text.trim()) return;
  return {
    messageId: message.message_id,
    text: text.trim(),
    ...(message.parent_id ? { parentId: message.parent_id } : {}),
    ...(message.root_id ? { rootId: message.root_id } : {}),
  };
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

export interface FeishuConnectionCallbacks {
  onReady?(): void;
  onReconnecting?(): void;
  onError?(): void;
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
  deps: Omit<ChannelControllerDeps, "send" | "store"> & { store?: ChannelStore },
  callbacks: FeishuConnectionCallbacks = {},
): Promise<FeishuChannelHandle> {
  const { Client, EventDispatcher, WSClient } = await import("@larksuiteoapi/node-sdk");
  // SDK logs can include signed WebSocket URLs and HTTP request credentials.
  const ignoreSdkLog = () => {};
  const logger = { error: ignoreSdkLog, warn: ignoreSdkLog, info: ignoreSdkLog, debug: ignoreSdkLog, trace: ignoreSdkLog };
  const options = { appId: config.appId, appSecret: config.appSecret, logger };
  const client = new Client(options);
  async function send(text: string, uuid?: string) {
    // Address the owner by open_id so pushes work before the owner has messaged since a restart.
    const result = await client.im.v1.message.create({
      params: { receive_id_type: "open_id" },
      data: { receive_id: config.openId, msg_type: "text", content: JSON.stringify({ text }), ...(uuid ? { uuid } : {}) },
    });
    if (result.code !== 0) {
      console.warn(`[mangosteen] 飞书发送消息失败，错误码 ${result.code}`);
      throw new FeishuSendError(result.code);
    }
    return result.data?.message_id;
  }
  const controller = createChannelController({
    ...deps,
    store: deps.store ?? createChannelStore(feishuChannelStatePath()),
    send,
  });
  const ws = new WSClient({
    ...options,
    handshakeTimeoutMs: 10_000,
    onReady: () => {
      console.info("[mangosteen] 飞书机器人已连接");
      callbacks.onReady?.();
    },
    onReconnected: () => callbacks.onReady?.(),
    onReconnecting: () => callbacks.onReconnecting?.(),
    onError: () => {
      console.warn("[mangosteen] 飞书长连接失败，请检查应用凭证和网络");
      callbacks.onError?.();
    },
  });
  const dispatcher = new EventDispatcher({ logger }).register({
    "im.message.receive_v1": (event) => {
      const inbound = toInboundMessage(event, config.openId);
      // Acknowledge the Feishu event without waiting on MGS or outbound requests.
      if (inbound) void controller.accept(inbound);
    },
  });
  void ws.start({ eventDispatcher: dispatcher }).catch(() => {
    console.warn("[mangosteen] 飞书机器人启动失败");
    callbacks.onError?.();
  });
  return {
    async sendText(text) {
      await send(text);
    },
    notifyAttention: (event) => controller.notifyAttention(event),
    stop() {
      controller.stop();
      ws.close({ force: true });
    },
  };
}
