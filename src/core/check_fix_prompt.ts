import type { TaskCheckResult } from "./types.ts";

export const CHECK_FIX_GUIDANCE =
  "执行原则：针对上述检查失败的根因采用最简、可逆、低维护成本的修复方案，不要进行无关重构；修复完成后请运行对应的失败检查命令确认通过。";

const MULTI_CHECK_FIX_RE = /^请修复以下 \d+ 个检查失败项：/;

const MAX_OUTPUT_SNIPPET_CHARS = 1200;

export function isGeneratedCheckFixPrompt(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("请修复检查失败项：") || MULTI_CHECK_FIX_RE.test(trimmed);
}

export function isFailedCheckResult(result: Pick<TaskCheckResult, "passed" | "skipped" | "cancelled" | "outcome">): boolean {
  if (result.skipped || result.cancelled || result.outcome === "cancelled") return false;
  return !result.passed;
}

function summarizeCheckOutput(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= MAX_OUTPUT_SNIPPET_CHARS) return trimmed;
  return `…\n${trimmed.slice(-MAX_OUTPUT_SNIPPET_CHARS)}`;
}

function formatFailureReason(result: TaskCheckResult): string {
  if (result.timedOut || result.outcome === "timed_out") return "超时";
  return `退出码 ${result.exitCode ?? "?"}`;
}

export function formatCheckFixPrompt(results: readonly TaskCheckResult[]): string {
  const failed = results.filter((r) => isFailedCheckResult(r));
  if (failed.length === 0) return "";

  if (failed.length === 1) {
    const item = failed[0]!;
    const snippet = summarizeCheckOutput(item.outputPreview);
    const lines = [
      `请修复检查失败项：**${item.name}**（\`${item.command}\`，${formatFailureReason(item)}）。`,
    ];
    if (snippet) {
      lines.push("", "错误输出摘要：", "```", snippet, "```");
    }
    lines.push("", CHECK_FIX_GUIDANCE);
    return lines.join("\n");
  }

  const lines: string[] = [`请修复以下 ${failed.length} 个检查失败项：`, ""];
  failed.forEach((item, index) => {
    lines.push(`${index + 1}. **${item.name}**（\`${item.command}\`，${formatFailureReason(item)}）`);
    const snippet = summarizeCheckOutput(item.outputPreview);
    if (snippet) {
      lines.push("```", snippet, "```");
    }
  });
  lines.push("", CHECK_FIX_GUIDANCE);
  return lines.join("\n");
}
