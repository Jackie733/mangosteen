export const SCHEMA_VERSION = 7 as const;

export const MANGOSTEEN_DIR = ".mangosteen" as const;

export const MAX_PLAN_BYTES = 256 * 1024;

/** Deterministic writer budget for living `.mangosteen/tasks/<id>/handoff.md`. */
export const LIVING_HANDOFF_MAX_BYTES = 48 * 1024;

/** Permissive storage/validation ceiling for `.mangosteen/tasks/<id>/handoff.md`. */
export const MAX_HANDOFF_BYTES = 128 * 1024;

export const MAX_TASK_BYTES = 2 * 1024 * 1024;

export const MAX_TASK_MESSAGES = 400;

export const MAX_QUEUED_TURNS = 24;

export const MAX_AGENT_RUNS = 100;

export const MAX_CHECK_LOG_BYTES = 512 * 1024;

export const MAX_RUN_LOG_BYTES = 4 * 1024 * 1024;

export const MAX_RUN_TRACE_BYTES = 8 * 1024 * 1024;

export const MAX_TOOL_INPUT_BYTES = 16 * 1024;

export const MAX_TOOL_OUTPUT_BYTES = 32 * 1024;

export const MAX_TRACE_TEXT_BYTES = 64 * 1024;

export const MAX_TITLE_CHARS = 120;

export const MAX_REASON_CHARS = 2000;

export const LARGE_PASTE_THRESHOLD_BYTES = 32 * 1024;

/** 附件能力限额（图片与普通文件共用） */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export const MAX_ATTACHMENTS_PER_ITEM = 12;

export const MAX_TASK_ATTACHMENTS = 120;

export const MAX_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;

export const MAX_ATTACHMENT_NAME_CHARS = 120;

export const MAX_ATTACHMENT_CAPTION_CHARS = 2000;

export type AttachmentSource = "user" | "assistant";

/** 附件元数据：二进制独立落盘，此处只保存引用与摘要。 */
export interface AttachmentMeta {
  /** ATT-<timestamp36>-<rand6>，匹配 TOKEN_ID_RE */
  id: string;
  /** 清理后的原始文件名，仅用于展示 */
  name: string;
  /** 服务端按扩展名映射的 MIME，不信任客户端声明 */
  mimeType: string;
  size: number;
  sha256: string;
  addedAt: number;
  /** 附件来源（旧数据缺省时按用户输入处理） */
  source?: AttachmentSource;
  /** 可选说明或生成提示词（如图片生成 revisedPrompt） */
  caption?: string;
}
