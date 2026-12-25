import { OUTPUT_LANGUAGES, type OutputLanguage } from "./types.ts";

export type ResolvedOutputLanguage = "zh-CN" | "en";

export const DEFAULT_OUTPUT_LANGUAGE: OutputLanguage = "auto";

export function normalizeOutputLanguage(raw: unknown): OutputLanguage | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return (OUTPUT_LANGUAGES as readonly string[]).includes(trimmed) ? (trimmed as OutputLanguage) : undefined;
}

function stripCodeBlocksAndInlineCode(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/https?:\/\/\S+/g, " ");
}

export function detectLanguageFromText(text?: string | null): ResolvedOutputLanguage {
  if (!text || !text.trim()) return "zh-CN";
  const prose = stripCodeBlocksAndInlineCode(text);
  const cjkCount = (prose.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinWords = (prose.match(/\b[A-Za-z]{2,}\b/g) ?? []).length;
  if (cjkCount >= 2 || (cjkCount > 0 && cjkCount >= latinWords * 0.2)) {
    return "zh-CN";
  }
  if (latinWords >= 4 && cjkCount === 0) {
    return "en";
  }
  return "zh-CN";
}

/**
 * Resolves the configured output language preference (preserving `"auto"` so prompts can
 * instruct the model to mirror the user's language directly):
 * project.outputLanguage -> hub.outputLanguage -> DEFAULT_OUTPUT_LANGUAGE ("auto").
 */
export function resolveConfiguredOutputLanguage(options: {
  projectLanguage?: OutputLanguage;
  hubLanguage?: OutputLanguage;
} = {}): OutputLanguage {
  return options.projectLanguage ?? options.hubLanguage ?? DEFAULT_OUTPUT_LANGUAGE;
}
