import {
  fieldAllowsCustomReplacement,
  validateElicitationResponseContent,
} from "../../core/elicitation.ts";
import type {
  ElicitationField,
  ElicitationResponsePayload,
  PendingElicitationItem,
  TaskDerivedStatus,
} from "../../core/types.ts";

export const MAX_REPLY_CHARS = 6000;

const STATUS_LABEL: Record<TaskDerivedStatus, string> = {
  needs_attention: "待处理",
  running: "运行中",
  checks_failed: "检查未通过",
  review_concern: "审查有疑问",
  ready_to_deliver: "待交付",
  idle: "空闲",
  closed: "已关闭",
};

export function statusLabel(status: TaskDerivedStatus | string): string {
  return STATUS_LABEL[status as TaskDerivedStatus] ?? status;
}

function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function shortenPathMiddle(relPath: string, max = 46): string {
  const clean = relPath.replace(/\\/g, "/").trim();
  if (clean.length <= max) return clean;
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 2) return `…${clean.slice(-(max - 1))}`;
  const tail = parts.slice(-2).join("/");
  if (tail.length + 2 >= max) return `…/${parts[parts.length - 1]!.slice(-(max - 3))}`;
  const headBudget = max - tail.length - 2; // space for "…/"
  let head = "";
  for (let i = 0; i < parts.length - 2; i += 1) {
    const candidate = head ? `${head}${parts[i]!}/` : `${parts[i]!}/`;
    if (candidate.length <= headBudget) head = candidate;
    else break;
  }
  return head ? `${head}…/${tail}` : `…/${tail}`;
}

/** Strips absolute worktree/project prefixes so paths stay concise and readable on mobile. */
export function stripLocalPathPrefix(rawPath: string, codeRoot?: string | null): string {
  let clean = rawPath.trim().replace(/^file:\/\//i, "");
  if (codeRoot) {
    const normalizedRoot = codeRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalizedRoot && clean.replace(/\\/g, "/").startsWith(`${normalizedRoot}/`)) {
      clean = clean.replace(/\\/g, "/").slice(normalizedRoot.length + 1);
    }
  }
  const wtMatch = /\/worktrees\/[a-f0-9]{6,24}\/task-[a-z0-9]{6,24}\/(.+)$/i.exec(clean.replace(/\\/g, "/"));
  if (wtMatch?.[1]) return wtMatch[1];
  return clean.replace(/^\/+/, "");
}

function isFeishuPreviewableHtml(code: string): boolean {
  const trimmed = code.trim();
  if (trimmed.length < 60) return false;
  if (/<!doctype\s+html\b/i.test(trimmed)) return true;
  if (/<html\b[\s\S]*<\/html>/i.test(trimmed)) return true;
  if (/<body\b[\s\S]*<\/body>/i.test(trimmed)) return true;
  return (
    trimmed.length >= 160 &&
    /<(?:style|script)\b/i.test(trimmed) &&
    /<(?:div|main|section|article|header|nav|form|canvas|svg|table|button|input)\b/i.test(trimmed)
  );
}

function extractHtmlTitleForFeishu(code: string): string | null {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(code);
  if (!m?.[1]) return null;
  const clean = m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  return clean ? shorten(clean, 60) : null;
}

function formatFeishuChartLabel(raw: unknown, fallbackIdx: number): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? shorten(trimmed, 28) : `#${fallbackIdx + 1}`;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return String(raw);
  }
  return null;
}

function formatFeishuChartDatum(val: unknown, unit: string): string | null {
  if (val === null || val === undefined) return "—";
  if (typeof val === "number") {
    return Number.isFinite(val) ? `${val}${unit}` : null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return "—";
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? `${trimmed}${unit}` : null;
  }
  if (typeof val === "object" && !Array.isArray(val)) {
    const pt = val as Record<string, unknown>;
    if (
      typeof pt.x === "number" &&
      Number.isFinite(pt.x) &&
      typeof pt.y === "number" &&
      Number.isFinite(pt.y)
    ) {
      return `(${pt.x}, ${pt.y})`;
    }
  }
  return null;
}

function degradeChartBlockForFeishu(code: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(code.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const dataObj =
    obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : obj;
  const datasets = Array.isArray(dataObj.datasets) ? dataObj.datasets : null;
  if (!datasets || datasets.length === 0) return null;

  const optionsObj =
    obj.options && typeof obj.options === "object" && !Array.isArray(obj.options)
      ? (obj.options as Record<string, unknown>)
      : undefined;
  const pluginsObj =
    optionsObj?.plugins && typeof optionsObj.plugins === "object" && !Array.isArray(optionsObj.plugins)
      ? (optionsObj.plugins as Record<string, unknown>)
      : undefined;
  const titlePlugin =
    pluginsObj?.title && typeof pluginsObj.title === "object" && !Array.isArray(pluginsObj.title)
      ? (pluginsObj.title as Record<string, unknown>)
      : undefined;
  const rawTitle = typeof obj.title === "string" ? obj.title : typeof titlePlugin?.text === "string" ? titlePlugin.text : "";
  const title = rawTitle.trim() ? shorten(rawTitle, 80) : "数据图表";
  const unit = typeof obj.unit === "string" && obj.unit.trim() ? ` ${shorten(obj.unit, 16)}` : "";

  const labels: string[] = [];
  if (dataObj.labels !== undefined) {
    if (!Array.isArray(dataObj.labels)) return null;
    for (let i = 0; i < dataObj.labels.length; i += 1) {
      const formatted = formatFeishuChartLabel(dataObj.labels[i], i);
      if (formatted === null) return null;
      labels.push(formatted);
    }
  }

  const dsEntries: Array<{ label: string; values: string[] }> = [];
  for (let idx = 0; idx < Math.min(datasets.length, 6); idx += 1) {
    const raw = datasets[idx];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const arr = Array.isArray(rec.data) ? rec.data : null;
    if (!arr || arr.length === 0) return null;
    const values: string[] = [];
    for (const datum of arr) {
      const formatted = formatFeishuChartDatum(datum, unit);
      if (formatted === null) return null;
      values.push(formatted);
    }
    const label = typeof rec.label === "string" && rec.label.trim() ? shorten(rec.label, 28) : `系列 ${idx + 1}`;
    dsEntries.push({ label, values });
  }
  if (dsEntries.length === 0) return null;

  const rowCount = Math.max(labels.length, ...dsEntries.map((d) => d.values.length));
  const maxRows = Math.min(rowCount, 8);
  const lines: string[] = [`**📊 ${title}**`];

  if (dsEntries.length === 1 && labels.length > 0) {
    const ds = dsEntries[0]!;
    for (let i = 0; i < maxRows; i += 1) {
      lines.push(`- ${labels[i] ?? `#${i + 1}`}：${ds.values[i] ?? "—"}`);
    }
  } else {
    for (let i = 0; i < maxRows; i += 1) {
      const cat = labels[i] ?? `#${i + 1}`;
      const cells = dsEntries.map((ds) => `${ds.label} ${ds.values[i] ?? "—"}`);
      lines.push(`- **${cat}**：${cells.join(" · ")}`);
    }
  }
  if (rowCount > maxRows) {
    lines.push(`- …共 ${rowCount} 项，完整交互图表请在 Mangosteen Web / Desktop 端查看`);
  }
  return lines.join("\n");
}

function degradeDecisionBlockForFeishu(code: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(code.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const rawItems = Array.isArray(obj.items)
    ? obj.items
    : Array.isArray(obj.options)
      ? obj.options
      : null;
  if (!rawItems || rawItems.length < 2) return null;

  const title = typeof obj.title === "string" && obj.title.trim() ? shorten(obj.title, 80) : "方案对比";
  const lines: string[] = [`**⚖️ ${title}**`];

  rawItems.slice(0, 8).forEach((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.title === "string" ? rec.title.trim() : typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name) return;
    const badge =
      rec.recommended === true
        ? `（${typeof rec.badge === "string" && rec.badge.trim() ? rec.badge.trim() : "推荐"}）`
        : typeof rec.badge === "string" && rec.badge.trim()
          ? `（${rec.badge.trim()}）`
          : "";
    const summary = typeof rec.summary === "string" && rec.summary.trim() ? `：${shorten(rec.summary, 120)}` : "";
    lines.push(`${idx + 1}. **${shorten(name, 60)}**${badge}${summary}`);
    const pros = Array.isArray(rec.pros) ? rec.pros.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : [];
    const cons = Array.isArray(rec.cons) ? rec.cons.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : [];
    if (pros.length > 0) lines.push(`   - 优势：${pros.slice(0, 3).map((p) => shorten(p, 60)).join("；")}`);
    if (cons.length > 0) lines.push(`   - 不足：${cons.slice(0, 3).map((c) => shorten(c, 60)).join("；")}`);
  });

  return lines.length > 1 ? lines.join("\n") : null;
}

function degradeSingleRichFenceForFeishu(lang: string, body: string): string | null {
  if ((lang === "html" || lang === "htm" || lang === "xhtml") && isFeishuPreviewableHtml(body)) {
    const title = extractHtmlTitleForFeishu(body);
    const lineCount = body.split(/\r?\n/).length;
    const heading = title ? `「${title}」` : "";
    return `> 🎨 **交互原型已生成**${heading}（${lineCount} 行自包含 HTML）— 请在 Mangosteen Web / Desktop 端查看并操作实时预览。`;
  }
  if (lang === "chart" || lang === "chartjs" || lang === "chart.js") {
    return degradeChartBlockForFeishu(body);
  }
  if (lang === "options" || lang === "compare" || lang === "decision") {
    return degradeDecisionBlockForFeishu(body);
  }
  return null;
}

/**
 * Replaces rich Web-only fenced blocks (self-contained HTML prototypes, Chart.js JSON,
 * and structured option-comparison JSON) with concise mobile-friendly summaries so
 * Feishu messages stay readable and do not blow past the 6,000-char card cap.
 * Parses CommonMark fence boundaries line-by-line so empty fences and longer closing
 * fences are respected accurately.
 */
export function degradeRichFencesForFeishu(text: string): string {
  if (!text || (!text.includes("```") && !text.includes("~~~"))) return text;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const openMatch = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (!openMatch) {
      out.push(line);
      i += 1;
      continue;
    }
    const marker = openMatch[1]!;
    const info = (openMatch[2] ?? "").trim();
    if (marker[0] === "`" && info.includes("`")) {
      out.push(line);
      i += 1;
      continue;
    }

    const fenceChar = marker[0] as "`" | "~";
    const fenceLen = marker.length;
    const lang = (info.split(/\s+/)[0] ?? "").toLowerCase();
    const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);

    const bodyLines: string[] = [];
    let closeIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (closeRe.test(lines[j]!)) {
        closeIdx = j;
        break;
      }
      bodyLines.push(lines[j]!);
    }

    if (closeIdx === -1) {
      // Unclosed fence at EOF: preserve verbatim
      for (let j = i; j < lines.length; j += 1) {
        out.push(lines[j]!);
      }
      break;
    }

    const degraded = degradeSingleRichFenceForFeishu(lang, bodyLines.join("\n"));
    if (degraded !== null) {
      out.push(degraded);
    } else {
      for (let j = i; j <= closeIdx; j += 1) {
        out.push(lines[j]!);
      }
    }
    i = closeIdx + 1;
  }

  return out.join("\n");
}

/**
 * Rewrites unclickable local `file://` and absolute-filesystem Markdown links
 * into crisp inline code spans with relative paths, while keeping real http(s)
 * URLs intact, and degrades Web-only rich widget fences into mobile-friendly summaries.
 */
export function sanitizeMarkdownForFeishu(text: string, codeRoot?: string | null): string {
  if (!text) return text;
  const degraded = degradeRichFencesForFeishu(text);
  return degraded.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, _label: string, rawHref: string) => {
    const href = rawHref.trim();
    if (/^(https?:|mailto:|tel:|#)/i.test(href)) return full;
    const isFileUrl = /^file:\/\//i.test(href);
    const isAbsPosix = href.startsWith("/") && !href.startsWith("//");
    const isAbsWin = /^[A-Za-z]:[\\/]/.test(href);
    if (!isFileUrl && !isAbsPosix && !isAbsWin) return full;

    let pathPart = href;
    let lineSuffix = "";
    const hashLine = /#L(\d+(?:-L?\d+)?)$/i.exec(pathPart);
    if (hashLine) {
      lineSuffix = `:${hashLine[1]!.replace(/L/gi, "")}`;
      pathPart = pathPart.slice(0, hashLine.index);
    } else {
      const colonLine = /:(\d+(?:-\d+)?)$/.exec(pathPart);
      if (colonLine) {
        lineSuffix = `:${colonLine[1]!}`;
        pathPart = pathPart.slice(0, colonLine.index);
      }
    }
    try {
      pathPart = decodeURIComponent(pathPart);
    } catch {
      // Keep raw path if percent-decoding fails.
    }
    const rel = stripLocalPathPrefix(pathPart, codeRoot);
    return `\`${rel}${lineSuffix}\``;
  });
}

function stripShellWrapper(cmd: string): string {
  const flat = cmd.replace(/\s+/g, " ").trim();
  const match = /^(?:\/[\w/.-]+\/)?(?:ba|z|da)?sh\s+-[a-z]*c\s+([\s\S]+)$/i.exec(flat);
  if (!match) return flat;
  let inner = match[1]!.trim();
  if (
    (inner.startsWith("'") && inner.endsWith("'")) ||
    (inner.startsWith('"') && inner.endsWith('"'))
  ) {
    inner = inner.slice(1, -1).trim();
  }
  return inner;
}

/** Formats a run trace tool.start into a clean mobile-friendly Chinese progress line. */
export function formatToolProgressLabel(
  trace: { toolName?: string; category?: string; summary?: string; filesTouched?: string[] },
  codeRoot?: string | null,
): { label: string; silent?: boolean } {
  const toolName = (trace.toolName ?? "").trim();
  const lower = toolName.toLowerCase();
  if (lower === "update_steps" || lower === "todo_write" || lower === "todowrite") {
    return { label: "更新执行步骤", silent: true };
  }

  const rawSummary = (trace.summary ?? "").trim();
  const primaryFile = trace.filesTouched?.[0]?.trim();
  const category = trace.category ?? "";

  if (category === "read" || /^(read_file|view_file|read|open_file)$/i.test(lower)) {
    const target = primaryFile || rawSummary;
    if (target) {
      return { label: `读取 ${shortenPathMiddle(stripLocalPathPrefix(target, codeRoot), 42)}` };
    }
    return { label: "读取文件" };
  }

  if (category === "write" || /^(edit_file|write_file|replace_file|file_change|apply_patch)$/i.test(lower)) {
    const target = primaryFile || rawSummary;
    if (target) {
      return { label: `修改 ${shortenPathMiddle(stripLocalPathPrefix(target, codeRoot), 42)}` };
    }
    return { label: "修改文件" };
  }

  if (category === "search" || /^(grep|glob|find_by_name|grep_search|list_dir)$/i.test(lower)) {
    const target = rawSummary || primaryFile || "";
    return { label: target ? `搜索 ${shorten(stripLocalPathPrefix(target, codeRoot), 40)}` : "检索代码" };
  }

  if (category === "bash" || /^(run_command|exec|bash|shell|command_execution)$/i.test(lower)) {
    const cleanCmd = stripShellWrapper(rawSummary);
    return { label: cleanCmd ? `执行：${shorten(cleanCmd, 44)}` : "执行命令" };
  }

  if (category === "web" || /^(search_web|web_search|read_url|fetch)$/i.test(lower)) {
    return { label: rawSummary ? `联网查询：${shorten(rawSummary, 40)}` : "联网查询" };
  }

  const fallback = rawSummary ? shorten(stripLocalPathPrefix(rawSummary, codeRoot), 44) : toolName || "工具调用";
  return { label: `正在执行：${fallback}` };
}

/** Extracts top-level Markdown headings for long plan outlines. */
export function extractMarkdownOutline(markdown: string, maxItems = 12): string[] {
  const headings: string[] = [];
  let inFence = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,3})\s+(.+)$/.exec(line);
    if (!match) continue;
    const level = match[1]!.length;
    const title = match[2]!.replace(/\s+#+\s*$/, "").trim();
    if (!title) continue;
    const indent = level === 1 ? "" : level === 2 ? "  " : "    ";
    headings.push(`${indent}- ${shorten(title, 56)}`);
    if (headings.length >= maxItems) break;
  }
  return headings;
}

/** Splits long Markdown text into readable chunks along heading/paragraph boundaries. */
export function splitMarkdownChunks(markdown: string, maxChunkChars = 5000): string[] {
  const clean = markdown.trim();
  if (!clean) return [];
  if (clean.length <= maxChunkChars) return [clean];

  const blocks = clean.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
    current = "";
  };

  for (const block of blocks) {
    if (block.length > maxChunkChars) {
      pushCurrent();
      for (let i = 0; i < block.length; i += maxChunkChars) {
        chunks.push(block.slice(i, i + maxChunkChars).trim());
      }
      continue;
    }
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length > maxChunkChars) {
      pushCurrent();
      current = block;
    } else {
      current = candidate;
    }
  }
  pushCurrent();
  return chunks;
}

/**
 * Conservative natural-language delivery intent detector for mobile chat.
 * Only intercepts short, unambiguous standalone delivery requests so normal
 * coding instructions are never falsely caught.
 */
export function detectNaturalDeliveryIntent(text: string): "merge" | "pr" | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 36 || trimmed.includes("\n") || trimmed.startsWith("/")) return null;
  const clean = trimmed.replace(/[。！!？?，,\s]+$/g, "").trim();
  if (!clean) return null;

  if (
    /^(?:请|帮我|麻烦)?(?:直接)?(?:创建|新建|发起|提交|提|更新)(?:一个|个)?\s*pr$/i.test(clean) ||
    /^(?:请|帮我|麻烦)?推送并?(?:创建|发起|提|更新)\s*pr$/i.test(clean)
  ) {
    return "pr";
  }

  if (
    /^(?:请|帮我|麻烦)?(?:直接|确认)?(?:合并|合入)(?:到|入|进)?(?:本地)?(?:主分支|主干|main|master)(?:(?:分支)?(?:并|且|并?且|然后)?(?:提交|推送|push)(?:到?(?:远端|远程|origin))?)?$/i.test(
      clean,
    ) ||
    /^(?:请|帮我|麻烦)?(?:直接|确认)?(?:合并|合入)(?:到|入|进)?(?:本地)?(?:主分支|主干|main|master)(?:并|且)?(?:提交|推送)(?:并|且)?(?:推送|提交)$/i.test(
      clean,
    ) ||
    /^(?:请|帮我|麻烦)?(?:直接)?(?:合并并?推送|合入并?推送|提交并?推送)(?:到?(?:主分支|主干|远端|远程|origin|main|master))?$/i.test(
      clean,
    ) ||
    /^(?:请|帮我|麻烦)?(?:交付|合并交付|交付当前任务|合入并推送)$/i.test(clean)
  ) {
    return "merge";
  }

  return null;
}

/** Context header on every task-bound reply, e.g. `【通用 · 飞书接入方案】#3`. */
export function taskHeader(input: { workspaceName: string; title: string; index?: number }): string {
  const index = input.index ? ` #${input.index}` : "";
  return `【${shorten(input.workspaceName, 12)} · ${shorten(input.title || "未命名任务", 24)}】${index}`;
}

export function truncateBody(text: string, max = MAX_REPLY_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}\n… 完整内容请在 MGS 查看。` : text;
}

function optionLines(field: ElicitationField): string[] {
  return (field.options ?? []).map((option, i) =>
    `  ${i + 1}. ${option.label}${option.description ? ` — ${shorten(option.description, 60)}` : ""}`);
}

function fieldHint(field: ElicitationField): string {
  switch (field.kind) {
    case "single_select":
      return field.customFieldKey ? "回复编号，或直接输入自定义答案" : "回复编号";
    case "multi_select":
      return "回复一个或多个编号，用逗号或空格分隔";
    case "boolean":
      return "回复 是 / 否";
    case "number":
      return field.integer ? "回复整数" : "回复数字";
    default:
      return "回复文本";
  }
}

export function formatElicitation(item: PendingElicitationItem): string {
  const lines = [`🟡 AI 需要你确认：${item.message}`];
  const multi = item.fields.length > 1;
  if (item.fields.length === 0) {
    lines.push("");
    lines.push("回复「确认」继续，或回复「拒绝」/「取消」放弃。");
    return lines.join("\n").trim();
  }
  item.fields.forEach((field, i) => {
    lines.push("");
    lines.push(multi ? `${i + 1}) ${field.title}${field.required ? "" : "（可选）"}` : field.title !== item.message ? field.title : "");
    if (field.description) lines.push(shorten(field.description, 200));
    lines.push(...optionLines(field));
    lines.push(`→ ${fieldHint(field)}`);
  });
  lines.push("");
  lines.push(multi
    ? "可直接回复答案（每行依次回答一题），或引用本消息回复。回复「取消」放弃回答。"
    : "可直接回复答案，或引用本消息回复。回复「取消」放弃回答。");
  return lines.filter((line, i, all) => !(line === "" && all[i - 1] === "")).join("\n").trim();
}

type FieldValue = string | number | boolean | string[];
type FieldResult = { ok: true; values: Record<string, FieldValue> } | { ok: false; error: string };

const YES = new Set(["是", "y", "yes", "true", "1", "好", "确认", "同意", "ok"]);
const NO = new Set(["否", "n", "no", "false", "0", "不", "不要", "拒绝"]);

function parseField(field: ElicitationField, raw: string): FieldResult {
  const answer = raw.trim();
  if (!answer) {
    return field.required ? { ok: false, error: `「${field.title}」需要回答` } : { ok: true, values: {} };
  }
  const options = field.options ?? [];
  const pick = (token: string) => {
    const n = Number(token);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) return options[n - 1]!.value;
    const lower = token.toLowerCase();
    return options.find((o) => o.value.toLowerCase() === lower || o.label.toLowerCase() === lower)?.value;
  };
  switch (field.kind) {
    case "single_select": {
      const value = pick(answer);
      if (value !== undefined) return { ok: true, values: { [field.key]: value } };
      if (fieldAllowsCustomReplacement(field) && field.customFieldKey) {
        return { ok: true, values: { [field.customFieldKey]: answer } };
      }
      return { ok: false, error: `「${field.title}」请回复 1-${options.length} 之间的编号` };
    }
    case "multi_select": {
      const tokens = answer.split(/[\s,，、]+/).filter(Boolean);
      const values = tokens.map(pick);
      if (values.every((v): v is string => v !== undefined)) return { ok: true, values: { [field.key]: [...new Set(values)] } };
      if (fieldAllowsCustomReplacement(field) && field.customFieldKey) {
        return { ok: true, values: { [field.customFieldKey]: answer } };
      }
      return { ok: false, error: `「${field.title}」请回复 1-${options.length} 之间的编号` };
    }
    case "boolean": {
      const lower = answer.toLowerCase();
      if (YES.has(lower)) return { ok: true, values: { [field.key]: true } };
      if (NO.has(lower)) return { ok: true, values: { [field.key]: false } };
      return { ok: false, error: `「${field.title}」请回复 是 或 否` };
    }
    case "number": {
      const n = Number(answer);
      if (!Number.isFinite(n) || (field.integer && !Number.isInteger(n))) {
        return { ok: false, error: `「${field.title}」请回复${field.integer ? "整数" : "数字"}` };
      }
      if ((field.minimum !== undefined && n < field.minimum) || (field.maximum !== undefined && n > field.maximum)) {
        return { ok: false, error: `「${field.title}」超出允许范围` };
      }
      return { ok: true, values: { [field.key]: n } };
    }
    default:
      return { ok: true, values: { [field.key]: answer } };
  }
}

export type ElicitationAnswer =
  | { ok: true; response: ElicitationResponsePayload }
  | { ok: false; error: string };

/** Parses a quoted or direct text reply into an elicitation response. */
export function parseElicitationAnswer(fields: ElicitationField[], text: string): ElicitationAnswer {
  const trimmed = text.trim();
  if (/^(取消|\/cancel|cancel)$/i.test(trimmed)) return { ok: true, response: { action: "cancel" } };
  if (/^(拒绝|\/decline|decline)$/i.test(trimmed)) return { ok: true, response: { action: "decline" } };
  if (fields.length === 0) {
    const lower = trimmed.toLowerCase();
    if (YES.has(lower) || lower === "继续" || lower === "accept") {
      return { ok: true, response: { action: "accept", content: {} } };
    }
    if (NO.has(lower)) {
      return { ok: true, response: { action: "decline" } };
    }
    return { ok: false, error: "请回复「确认」继续，或回复「拒绝」/「取消」放弃" };
  }
  const lines = fields.length > 1 ? trimmed.split(/\n+/).map((line) => line.replace(/^\s*\d+[)）]\s*/, "")) : [trimmed];
  const content: Record<string, FieldValue> = {};
  for (const [i, field] of fields.entries()) {
    const result = parseField(field, lines[i] ?? "");
    if (!result.ok) return result;
    Object.assign(content, result.values);
  }
  const validation = validateElicitationResponseContent(fields, content);
  if (!validation.ok) return { ok: false, error: validation.error ?? "回答不符合要求" };
  return { ok: true, response: { action: "accept", content } };
}

/** Parses Feishu Card 2.0 `form_value` submission (keyed by `f_0`, `f_1`, `f_0_custom`, ...). */
export function parseElicitationFormValues(
  fields: ElicitationField[],
  formValue: Record<string, unknown>,
): ElicitationAnswer {
  const content: Record<string, FieldValue> = {};
  for (const [i, field] of fields.entries()) {
    const raw = formValue[`f_${i}`];
    const customRaw = field.customFieldKey ? formValue[`f_${i}_custom`] : undefined;
    const customText = typeof customRaw === "string" ? customRaw.trim() : "";

    if (field.kind === "multi_select") {
      const list = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : typeof raw === "string" && raw.trim()
          ? [raw.trim()]
          : [];
      const selected = [...new Set(list)];
      if (selected.length > 0) {
        content[field.key] = selected;
      }
      if (customText && field.customFieldKey) {
        content[field.customFieldKey] = customText;
      }
      const hasCustomSatisfy = Boolean(customText && fieldAllowsCustomReplacement(field));
      if (selected.length === 0 && !hasCustomSatisfy) {
        if (field.required) return { ok: false, error: `「${field.title}」需要至少选择一项` };
      }
      continue;
    }

    if (customText && field.customFieldKey) {
      content[field.customFieldKey] = customText;
      if (field.kind === "single_select" && fieldAllowsCustomReplacement(field)) {
        continue;
      }
    }

    if (field.kind === "boolean") {
      if (typeof raw === "boolean") {
        content[field.key] = raw;
        continue;
      }
      const res = parseField(field, typeof raw === "string" ? raw : "");
      if (!res.ok) return res;
      Object.assign(content, res.values);
      continue;
    }

    if (field.kind === "number") {
      const asStr = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw : "";
      const res = parseField(field, asStr);
      if (!res.ok) return res;
      Object.assign(content, res.values);
      continue;
    }

    const asStr = typeof raw === "string" ? raw : "";
    const res = parseField(field, asStr);
    if (!res.ok) return res;
    Object.assign(content, res.values);
  }
  const validation = validateElicitationResponseContent(fields, content);
  if (!validation.ok) return { ok: false, error: validation.error ?? "表单回答不符合要求" };
  return { ok: true, response: { action: "accept", content } };
}
