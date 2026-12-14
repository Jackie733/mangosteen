import { createContext, useContext } from "react";
import type { AttachmentMeta } from "../../../core/types.ts";

export interface MarkdownMediaContextValue {
  projectId: string | null;
  taskId: string | null;
  isGeneral: boolean;
  /** 当前被预览文档所在的相对目录（如 `reports`），用于解析相对路径图片。 */
  baseDir?: string;
  attachments?: AttachmentMeta[];
  onReuseAttachment?: (meta: AttachmentMeta) => void;
}

const MarkdownMediaContext = createContext<MarkdownMediaContextValue | null>(null);

export const MarkdownMediaProvider = MarkdownMediaContext.Provider;

export function useMarkdownMediaContext(): MarkdownMediaContextValue | null {
  return useContext(MarkdownMediaContext);
}
