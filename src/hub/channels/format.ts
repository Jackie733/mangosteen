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
  item.fields.forEach((field, i) => {
    lines.push("");
    lines.push(multi ? `${i + 1}) ${field.title}${field.required ? "" : "（可选）"}` : field.title !== item.message ? field.title : "");
    if (field.description) lines.push(shorten(field.description, 200));
    lines.push(...optionLines(field));
    lines.push(`→ ${fieldHint(field)}`);
  });
  lines.push("");
  lines.push(multi
    ? "请「引用本消息」回复，每行依次回答一个问题。回复「取消」放弃回答。"
    : "请「引用本消息」回复。回复「取消」放弃回答。");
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
      if (field.customFieldKey) return { ok: true, values: { [field.customFieldKey]: answer } };
      return { ok: false, error: `「${field.title}」请回复 1-${options.length} 之间的编号` };
    }
    case "multi_select": {
      const tokens = answer.split(/[\s,，、]+/).filter(Boolean);
      const values = tokens.map(pick);
      if (values.every((v): v is string => v !== undefined)) return { ok: true, values: { [field.key]: [...new Set(values)] } };
      if (field.customFieldKey) return { ok: true, values: { [field.customFieldKey]: answer } };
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

/** Parses a quoted text reply into an elicitation response. */
export function parseElicitationAnswer(fields: ElicitationField[], text: string): ElicitationAnswer {
  const trimmed = text.trim();
  if (/^(取消|\/cancel|cancel)$/i.test(trimmed)) return { ok: true, response: { action: "cancel" } };
  if (/^(拒绝|\/decline|decline)$/i.test(trimmed)) return { ok: true, response: { action: "decline" } };
  const lines = fields.length > 1 ? trimmed.split(/\n+/).map((line) => line.replace(/^\s*\d+[)）]\s*/, "")) : [trimmed];
  const content: Record<string, FieldValue> = {};
  for (const [i, field] of fields.entries()) {
    const result = parseField(field, lines[i] ?? "");
    if (!result.ok) return result;
    Object.assign(content, result.values);
  }
  return { ok: true, response: { action: "accept", content } };
}
