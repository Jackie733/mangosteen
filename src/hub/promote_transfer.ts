import { GENERAL_WORKSPACE_ID, MAX_ATTACHMENT_TOTAL_BYTES, type AttachmentSource } from "../core/types.ts";
import type { ExportedPromoteAttachment } from "./promote.ts";

/**
 * Reserve headroom for multipart/form-data boundaries and headers so a bundle
 * whose raw attachment bytes are near `MAX_ATTACHMENT_TOTAL_BYTES` (20 MiB)
 * never trips the target Hub's Content-Length limit with HTTP 413.
 */
export const MAX_PROMOTE_UPLOAD_BATCH_BYTES = Math.max(
  1024 * 1024,
  MAX_ATTACHMENT_TOTAL_BYTES - 512 * 1024,
);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export interface TransferredAttachmentMetadata {
  stagedId: string;
  source?: AttachmentSource;
  caption?: string;
}

export interface TransferPromotedAttachmentsInput {
  sourceBaseUrl: string;
  sourceTaskId: string;
  targetBaseUrl: string;
  targetProfileName?: string;
  attachments: readonly ExportedPromoteAttachment[];
  sourceHeaders?: Record<string, string>;
  targetHeaders?: Record<string, string>;
  maxBatchBytes?: number;
  fetchImpl?: typeof fetch;
}

export interface TransferPromotedAttachmentsResult {
  stagedAttachmentIds: string[];
  attachmentMetadata: TransferredAttachmentMetadata[];
}

export class PromoteTransferError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status = 500, code?: string) {
    super(message);
    this.name = "PromoteTransferError";
    this.status = status;
    this.code = code;
  }
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Downloads verified attachments from a source general conversation, checks byte
 * length and SHA-256 integrity against the exported metadata, and uploads them
 * to the target Hub's `/api/uploads` in size-bounded multipart batches.
 */
export async function transferPromotedAttachments(
  input: TransferPromotedAttachmentsInput,
): Promise<TransferPromotedAttachmentsResult> {
  if (input.attachments.length === 0) {
    return { stagedAttachmentIds: [], attachmentMetadata: [] };
  }

  const doFetch = input.fetchImpl ?? fetch;
  const srcBase = input.sourceBaseUrl.replace(/\/+$/, "");
  const dstBase = input.targetBaseUrl.replace(/\/+$/, "");
  const maxBatchBytes = Math.max(1, input.maxBatchBytes ?? MAX_PROMOTE_UPLOAD_BATCH_BYTES);

  const verifiedFiles: Array<{ meta: ExportedPromoteAttachment; bytes: Uint8Array }> = [];
  for (const att of input.attachments) {
    const dlRes = await doFetch(
      `${srcBase}/api/tasks/${encodeURIComponent(input.sourceTaskId)}/attachments/${encodeURIComponent(att.id)}?project=${encodeURIComponent(GENERAL_WORKSPACE_ID)}`,
      {
        method: "GET",
        credentials: "omit",
        headers: input.sourceHeaders,
      },
    );
    if (!dlRes.ok) {
      throw new PromoteTransferError(
        `跨设备转入时读取源附件「${att.name}」失败（HTTP ${dlRes.status}）`,
        dlRes.status,
      );
    }
    const bytes = new Uint8Array(await dlRes.arrayBuffer());
    if (typeof att.size === "number" && att.size >= 0 && bytes.byteLength !== att.size) {
      throw new PromoteTransferError(
        `跨设备转入时源附件「${att.name}」大小校验失败（期望 ${att.size} 字节，实际 ${bytes.byteLength} 字节）`,
        422,
        "corrupt_record",
      );
    }
    const expectedSha = typeof att.sha256 === "string" ? att.sha256.trim().toLowerCase() : "";
    if (!expectedSha || !SHA256_HEX_RE.test(expectedSha)) {
      throw new PromoteTransferError(
        `跨设备转入时源附件「${att.name}」缺少有效完整性摘要`,
        422,
        "corrupt_record",
      );
    }
    const actualSha = await computeSha256Hex(bytes);
    if (actualSha !== null && actualSha !== expectedSha) {
      throw new PromoteTransferError(
        `跨设备转入时源附件「${att.name}」完整性校验失败（SHA-256 不匹配）`,
        422,
        "corrupt_record",
      );
    }
    verifiedFiles.push({ meta: att, bytes });
  }

  // Group into multipart-safe batches so total request size never exceeds target Content-Length cap.
  const batches: Array<Array<{ meta: ExportedPromoteAttachment; bytes: Uint8Array }>> = [];
  let currentBatch: Array<{ meta: ExportedPromoteAttachment; bytes: Uint8Array }> = [];
  let currentBytes = 0;
  for (const item of verifiedFiles) {
    if (currentBatch.length > 0 && currentBytes + item.bytes.byteLength > maxBatchBytes) {
      batches.push(currentBatch);
      currentBatch = [];
      currentBytes = 0;
    }
    currentBatch.push(item);
    currentBytes += item.bytes.byteLength;
  }
  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  const stagedAttachmentIds: string[] = [];
  const attachmentMetadata: TransferredAttachmentMetadata[] = [];
  const targetLabel = input.targetProfileName ? `「${input.targetProfileName}」` : "目标设备";

  for (const batch of batches) {
    const form = new FormData();
    for (const item of batch) {
      const partBytes = new Uint8Array(item.bytes.byteLength);
      partBytes.set(item.bytes);
      form.append(
        "files",
        new Blob([partBytes], { type: item.meta.mimeType || "application/octet-stream" }),
        item.meta.name,
      );
    }

    const uploadRes = await doFetch(`${dstBase}/api/uploads`, {
      method: "POST",
      credentials: "omit",
      headers: input.targetHeaders,
      body: form,
    });
    const uploadJson = (await uploadRes.json().catch(() => null)) as {
      attachments?: Array<{ id: string }>;
      error?: { code?: string; message?: string };
    } | null;
    if (!uploadRes.ok || !uploadJson?.attachments || uploadJson.attachments.length !== batch.length) {
      throw new PromoteTransferError(
        uploadJson?.error?.message ||
          `跨设备转入时上传附件到${targetLabel}失败（HTTP ${uploadRes.status}）`,
        uploadRes.status,
        uploadJson?.error?.code,
      );
    }
    for (let i = 0; i < uploadJson.attachments.length; i++) {
      const staged = uploadJson.attachments[i]!;
      const srcMeta = batch[i]!.meta;
      stagedAttachmentIds.push(staged.id);
      if (srcMeta.source || srcMeta.caption) {
        attachmentMetadata.push({
          stagedId: staged.id,
          ...(srcMeta.source ? { source: srcMeta.source } : {}),
          ...(srcMeta.caption ? { caption: srcMeta.caption } : {}),
        });
      }
    }
  }

  return { stagedAttachmentIds, attachmentMetadata };
}
