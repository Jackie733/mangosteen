import type { ReviewFinding } from "./types.ts";

export const REVIEW_FIX_GUIDANCE =
  "执行原则：优先采用最简、可逆、低维护成本的修复方案；若某条建议需要引入新的持久化存储、接口或复杂跨锁机制，先评估是否过度设计，优先给出更简降级方案或说明利弊后再决定，不要为极低概率的理论边界堆砌复杂度。";

const GENERATED_FIX_PREFIXES = [
  "请修复审查中指出的问题 [",
  "请一并修复异构审查中指出的以下 ",
] as const;

export function isGeneratedReviewFixPrompt(text: string): boolean {
  const trimmed = text.trim();
  return GENERATED_FIX_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function formatFilesHint(files?: string[]): string {
  if (!files || files.length === 0) return "";
  return `（涉及文件：${files.join(", ")}）`;
}

export function formatReviewFixPrompt(findings: readonly ReviewFinding[]): string {
  if (findings.length === 0) return "";

  if (findings.length === 1) {
    const finding = findings[0]!;
    const filesHint = formatFilesHint(finding.files);
    const detail = finding.detail?.trim() ?? "";
    const suggestion = finding.suggestion?.trim() ?? "";
    if (detail && suggestion && detail !== suggestion) {
      return [
        `请修复审查中指出的问题 [${finding.id}] ${finding.title}${filesHint}：`,
        `问题说明：${detail}`,
        `修复建议：${suggestion}`,
        "",
        REVIEW_FIX_GUIDANCE,
      ].join("\n");
    }
    const body = suggestion || detail;
    const headline = body
      ? `请修复审查中指出的问题 [${finding.id}] ${finding.title}${filesHint}：${body}`
      : `请修复审查中指出的问题 [${finding.id}] ${finding.title}${filesHint}`;
    return `${headline}\n\n${REVIEW_FIX_GUIDANCE}`;
  }

  const lines: string[] = [`请一并修复异构审查中指出的以下 ${findings.length} 个问题：`, ""];
  findings.forEach((finding, index) => {
    const filesHint = formatFilesHint(finding.files);
    lines.push(`${index + 1}. [${finding.severity}] [${finding.id}] ${finding.title}${filesHint}`);
    const detail = finding.detail?.trim() ?? "";
    const suggestion = finding.suggestion?.trim() ?? "";
    if (detail) {
      lines.push(`   问题说明：${detail}`);
    }
    if (suggestion && suggestion !== detail) {
      lines.push(`   修复建议：${suggestion}`);
    }
  });
  lines.push("", REVIEW_FIX_GUIDANCE);
  return lines.join("\n");
}
