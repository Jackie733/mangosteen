import type { ConsultationRecommendation, TaskConsultationReport } from "./types.ts";

function formatFilesHint(files?: string[]): string {
  if (!files || files.length === 0) return "";
  return `（涉及文件：${files.join(", ")}）`;
}

export function formatConsultationAdoptPrompt(
  report: TaskConsultationReport,
  selectedRecommendations?: readonly ConsultationRecommendation[],
): string {
  const oracleLabel = `${report.oracleHarness}/${report.oracleModel}`;
  const question = report.question.trim();
  const recs = selectedRecommendations ?? report.recommendations ?? [];

  if (recs.length > 0) {
    const lines: string[] = [
      `请采纳跨模型会诊（${oracleLabel}）针对问题「${question}」的以下 ${recs.length} 条建议并继续执行：`,
      "",
    ];
    recs.forEach((rec, index) => {
      const filesHint = formatFilesHint(rec.files);
      lines.push(`${index + 1}. [${rec.id}] ${rec.title}${filesHint}`);
      const detail = rec.detail?.trim();
      if (detail) {
        lines.push(`   说明：${detail}`);
      }
    });
    lines.push("", "请结合当前代码实际核实上述建议，采用最简可逆方案落地并做对应验证。");
    return lines.join("\n");
  }

  const body = report.markdown.trim() || report.summary.trim();
  const clippedBody = body.length > 6000 ? `${body.slice(0, 6000)}\n…` : body;
  return [
    `请采纳跨模型会诊（${oracleLabel}）针对问题「${question}」的结论并继续执行：`,
    "",
    clippedBody,
    "",
    "请结合当前代码实际核实上述结论，采用最简可逆方案落地并做对应验证。",
  ].join("\n");
}
