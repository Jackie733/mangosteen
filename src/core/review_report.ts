import type { ReviewFinding, ReviewFindingSeverity, ReviewReport, ReviewVerdict } from "./types.ts";

const LEADING_VERDICT_PREFIX_RE =
  /^(?:\*\*)?(?:结论|审查结论|verdict)(?:\*\*)?\s*[:：]?\s*(?:`|(?:\*\*))?(?:block|concern|pass|建议修复|关注点|通过)(?:`|(?:\*\*))?\s*[。.:：\-—–]?\s*/i;

export function reviewVerdictLabel(verdict: ReviewVerdict): string {
  if (verdict === "block") return "建议修复";
  if (verdict === "concern") return "关注点";
  return "通过";
}

export function reviewSeverityLabel(severity: ReviewFindingSeverity): string {
  if (severity === "high") return "高";
  if (severity === "medium") return "中";
  return "低";
}

/**
 * Removes redundant verdict prefixes like "结论 block。" or "Verdict: concern -"
 * when the UI already displays a structured verdict badge.
 */
export function stripReviewVerdictPrefix(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(LEADING_VERDICT_PREFIX_RE, "").trim();
  return stripped || trimmed;
}

function normalizeComparableText(text: string): string {
  return stripReviewVerdictPrefix(text)
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Returns true when `report.markdown` carries meaningful prose beyond the structured
 * `summary` / `verificationNote` fields (e.g. historical reviews or extra reviewer notes).
 */
export function isReviewMarkdownSubstantive(
  report: Pick<ReviewReport, "summary" | "markdown" | "verificationNote">,
): boolean {
  const raw = report.markdown?.trim() ?? "";
  if (!raw) return false;
  const normRaw = normalizeComparableText(raw);
  if (!normRaw) return false;
  const normSummary = normalizeComparableText(report.summary ?? "");
  if (normRaw === normSummary) return false;
  const normNote = normalizeComparableText(report.verificationNote ?? "");
  if (normNote && (normRaw === normNote || normRaw === `${normSummary} ${normNote}`.trim())) {
    return false;
  }
  return true;
}

/**
 * Detects whether free-form `markdown` already repeats the structured `findings` list
 * (as legacy/verbose reviews do), so formatters can preserve genuinely non-redundant
 * cross-cutting notes without duplicating the findings checklist.
 */
export function isReviewMarkdownRedundantWithFindings(
  rawMarkdown: string,
  findings: readonly ReviewFinding[],
): boolean {
  const trimmed = rawMarkdown.trim();
  if (!trimmed || findings.length === 0) return false;
  const lower = trimmed.toLowerCase();
  for (const f of findings) {
    const id = f.id?.trim();
    if (id && new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(id.toLowerCase())}(?:$|[^a-z0-9_-])`, "i").test(trimmed)) {
      return true;
    }
    const title = f.title?.trim().toLowerCase() ?? "";
    if (title.length >= 4 && lower.includes(title)) {
      return true;
    }
  }
  return false;
}

/**
 * Renders a clean, single-source Markdown representation of a ReviewReport for
 * clipboard copy, message text searchability, and external channels (e.g. Feishu).
 */
export function formatReviewReportMarkdown(report: ReviewReport): string {
  const verdictText = reviewVerdictLabel(report.verdict);
  const summary = stripReviewVerdictPrefix(report.summary ?? "");
  const verificationNote = report.verificationNote?.trim() ?? "";
  const rawMarkdown = report.markdown?.trim() ?? "";
  const hasSubstantiveMarkdown = isReviewMarkdownSubstantive(report);
  const findings = report.findings ?? [];

  if (findings.length > 0) {
    const lines: string[] = [];
    lines.push(summary ? `**代码审查 · ${verdictText}**：${summary}` : `**代码审查 · ${verdictText}**`);
    if (hasSubstantiveMarkdown && !isReviewMarkdownRedundantWithFindings(rawMarkdown, findings)) {
      lines.push("", rawMarkdown);
    }
    lines.push("");
    for (const f of findings) {
      const sev = reviewSeverityLabel(f.severity);
      const waivedSuffix = f.disposition === "waived" ? "（已忽略）" : "";
      lines.push(`- **[${sev}] [${f.id}] ${f.title}**${waivedSuffix}`);
      const detail = f.detail?.trim() ?? "";
      const suggestion = f.suggestion?.trim() ?? "";
      if (detail) {
        lines.push(`  ${detail}`);
      }
      if (suggestion && suggestion !== detail) {
        lines.push(`  建议：${suggestion}`);
      }
      if (f.files && f.files.length > 0) {
        lines.push(`  文件：${f.files.map((file) => `\`${file}\``).join(" · ")}`);
      }
    }
    if (verificationNote) {
      lines.push("", verificationNote);
    }
    return lines.join("\n");
  }

  const parts: string[] = [];
  const markdownIncludesSummary = Boolean(summary && rawMarkdown && rawMarkdown.includes(summary));
  if (summary && !markdownIncludesSummary) {
    parts.push(`**代码审查 · ${verdictText}**：${summary}`);
  }
  if (hasSubstantiveMarkdown) {
    parts.push(rawMarkdown);
  } else if (parts.length === 0) {
    if (rawMarkdown) {
      parts.push(rawMarkdown);
    } else {
      parts.push(summary ? `**代码审查 · ${verdictText}**：${summary}` : `**代码审查 · ${verdictText}**`);
    }
  }
  if (verificationNote && !parts.some((p) => p.includes(verificationNote))) {
    parts.push(verificationNote);
  }
  return parts.join("\n\n");
}
