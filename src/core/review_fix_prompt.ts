import type { ReviewFinding } from "./types.ts";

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
      ].join("\n");
    }
    const body = suggestion || detail;
    return body
      ? `请修复审查中指出的问题 [${finding.id}] ${finding.title}${filesHint}：${body}`
      : `请修复审查中指出的问题 [${finding.id}] ${finding.title}${filesHint}`;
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
  return lines.join("\n");
}
