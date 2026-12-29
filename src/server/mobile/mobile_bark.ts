import { createCipheriv, randomBytes } from "node:crypto";
import type { MobileBarkConfig } from "../../core/mobile_auth.ts";
import { fromBase64Url, sha256 } from "../../core/noise_e2ee.ts";

export type MobilePushCategory = "approval" | "failure" | "finished";

export interface MobilePushTrigger {
  category: MobilePushCategory;
  runtimeId: string;
  projectId?: string | null;
  taskId: string;
  elicitationId?: string | null;
}

const BARK_TIMEOUT_MS = 6_000;
const DEDUP_WINDOW_MS = 15_000;

/**
 * Desensitized alert copy that NEVER leaks project names, shell commands, code, or chat body
 * to lock screens, bark-server, or Apple APNs.
 */
function desensitizedCopy(category: MobilePushCategory): { title: string; body: string; level: string } {
  switch (category) {
    case "approval":
      return {
        title: "Mangosteen",
        body: "有一项操作或提问等待你的确认",
        level: "timeSensitive",
      };
    case "failure":
      return {
        title: "Mangosteen",
        body: "有一项任务遇到异常或审查问题需要处理",
        level: "timeSensitive",
      };
    case "finished":
      return {
        title: "Mangosteen",
        body: "有一项任务已就绪，可查看或交付",
        level: "active",
      };
  }
}

/** Builds a Custom URL Scheme deep link (`mangosteen://open?...`) handled directly by the native iOS app. */
export function buildMobileDeepLink(trigger: MobilePushTrigger): string {
  const params = new URLSearchParams();
  params.set("v", "1");
  params.set("rid", trigger.runtimeId);
  if (trigger.projectId) params.set("pid", trigger.projectId);
  params.set("tid", trigger.taskId);
  if (trigger.elicitationId) params.set("eid", trigger.elicitationId);
  params.set("kind", trigger.category);
  return `mangosteen://open?${params.toString()}`;
}

/**
 * Encrypts a Bark push JSON payload with AES-256-GCM matching Bark's Notification Service Extension format.
 * Uses a 12-byte ASCII alphanumeric IV (Bark accepts a 12-byte IV string directly).
 */
export function encryptBarkPayloadAesGcm(
  innerPayload: Record<string, unknown>,
  encryptionKeyB64: string,
): { ciphertext: string; iv: string } {
  const key = fromBase64Url(encryptionKeyB64);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const rand = randomBytes(12);
  let iv = "";
  for (let i = 0; i < 12; i++) {
    iv += alphabet[rand[i]! % alphabet.length];
  }
  const cipher = createCipheriv("aes-256-gcm", key, Buffer.from(iv, "ascii"), { authTagLength: 16 });
  const plaintext = Buffer.from(JSON.stringify(innerPayload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: Buffer.concat([encrypted, tag]).toString("base64"),
    iv,
  };
}

export class MobileBarkDispatcher {
  private readonly lastSentByKey = new Map<string, number>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options?: { fetchImpl?: typeof fetch; now?: () => number }) {
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.now = options?.now ?? Date.now;
  }

  async notify(
    config: MobileBarkConfig | null | undefined,
    trigger: MobilePushTrigger,
    options?: { skipDedup?: boolean },
  ): Promise<{ sent: boolean; skippedReason?: string; status?: number; error?: string }> {
    if (!config || !config.enabled) {
      return { sent: false, skippedReason: "disabled" };
    }
    const cats = config.categories ?? { approval: true, failure: true, finished: false };
    if (!cats[trigger.category]) {
      return { sent: false, skippedReason: "category_disabled" };
    }

    const dedupKey = `${trigger.runtimeId}:${trigger.taskId}:${trigger.category}:${trigger.elicitationId ?? ""}`;
    const t = this.now();
    if (!options?.skipDedup) {
      const prev = this.lastSentByKey.get(dedupKey);
      if (prev !== undefined && t - prev < DEDUP_WINDOW_MS) {
        return { sent: false, skippedReason: "deduplicated" };
      }
      this.lastSentByKey.set(dedupKey, t);
      if (this.lastSentByKey.size > 512) {
        for (const [k, ts] of this.lastSentByKey) {
          if (t - ts >= DEDUP_WINDOW_MS) this.lastSentByKey.delete(k);
        }
      }
    }

    const copy = desensitizedCopy(trigger.category);
    const deepLink = buildMobileDeepLink(trigger);
    const groupHash = sha256(Buffer.from(`${trigger.runtimeId}:${trigger.taskId}`, "utf8"))
      .subarray(0, 4)
      .toString("hex");

    const innerPayload: Record<string, unknown> = {
      title: copy.title,
      body: copy.body,
      level: copy.level,
      group: `mgs-${groupHash}`,
      url: deepLink,
      isArchive: 0,
    };

    const requestBody: Record<string, unknown> = config.encryptionKeyB64
      ? {
          device_key: config.deviceKey,
          ...encryptBarkPayloadAesGcm(innerPayload, config.encryptionKeyB64),
        }
      : {
          device_key: config.deviceKey,
          ...innerPayload,
        };

    const endpoint = `${config.serverUrl.replace(/\/+$/, "")}/push`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BARK_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        return {
          sent: false,
          status: res.status,
          error: `Bark 返回 HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ""}`,
        };
      }
      return { sent: true, status: res.status };
    } catch (err) {
      return { sent: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  }
}
