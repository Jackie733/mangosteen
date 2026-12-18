import type {
  ElicitationField,
  ElicitationOption,
  ElicitationResponsePayload,
} from "./types.ts";

const RECOMMENDED_PREFIX_RE = /^\s*(?:\(recommended\)|\[recommended\]|recommended:|（推荐）|\(推荐\)|\[推荐\]|推荐[:：])\s*/i;
const RECOMMENDED_SUFFIX_RE = /\s*(?:\(recommended\)|\[recommended\]|（推荐）|\(推荐\)|\[推荐\])\s*$/i;
const PERSISTED_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const PERSISTED_LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const FORBIDDEN_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_FIELD_KINDS = new Set(["single_select", "multi_select", "text", "number", "boolean"]);
const UTF8_ENCODER = new TextEncoder();

export const MAX_PERSISTED_QUESTIONS = 24;
export const MAX_PERSISTED_QUESTION_OPTIONS = 64;
/** Hard serialized JSON byte budget for `TaskMessage.questions` so oversized model metadata can never exceed `MAX_TASK_BYTES`. */
export const MAX_PERSISTED_QUESTIONS_BYTES = 256 * 1024;

/**
 * 查找当前任务中尚未被回答的异步提问消息（例如 Codex 0.178+ `agentMessage.questions`）。
 * 从最新消息向前跳过所有 `role === "system"` 消息（如自动 Checks 报告或系统提示），
 * 仅当遇到的首条非系统消息是 `role === "assistant"` 且携带非空 `questions` 时返回该消息。
 */
export function findPendingAsyncQuestionMessage<
  T extends { role: string; questions?: readonly ElicitationField[] },
>(messages: readonly T[]): T | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === "system") continue;
    if (msg.role === "assistant" && Array.isArray(msg.questions) && msg.questions.length > 0) {
      return msg;
    }
    return null;
  }
  return null;
}

function truncateUtf8ByCodePoints(input: string, maxBytes: number): string {
  if (UTF8_ENCODER.encode(input).length <= maxBytes) return input;
  let used = 0;
  let out = "";
  for (const ch of input) {
    const bytes = UTF8_ENCODER.encode(ch).length;
    if (used + bytes > maxBytes) break;
    out += ch;
    used += bytes;
  }
  return out;
}

function sanitizePersistedText(raw: unknown, maxBytes: number, allowEmpty = false): string | undefined {
  if (typeof raw !== "string") return undefined;
  const stripped = raw
    .replace(PERSISTED_CONTROL_CHARS_RE, "")
    .replace(PERSISTED_LONE_SURROGATE_RE, "");
  const bounded = truncateUtf8ByCodePoints(stripped, maxBytes);
  if (!allowEmpty && bounded.trim().length === 0) return undefined;
  return bounded;
}

function sanitizeNonNegInt(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) return undefined;
  return raw;
}

/**
 * 规范化待持久化到 `TaskMessage.questions` 的结构化问题，严格满足 `validateMessageQuestions` 边界：
 * 最多 24 题、每题最多 64 个选项、过滤控制字符与孤立代理项、按 UTF-8 字节截断超长文本。
 * 保证异常或不规范的模型元数据绝不会阻断成功回复的持久化。
 */
export function normalizePersistedQuestions(
  rawFields: readonly ElicitationField[] | undefined | null,
): ElicitationField[] {
  if (!Array.isArray(rawFields) || rawFields.length === 0) return [];
  const normalized: ElicitationField[] = [];
  const usedKeys = new Set<string>();
  let totalBytes = 2; // "[]"

  for (let i = 0; i < rawFields.length && normalized.length < MAX_PERSISTED_QUESTIONS; i += 1) {
    const raw = rawFields[i];
    if (!raw || typeof raw !== "object") continue;
    if (typeof raw.kind !== "string" || !VALID_FIELD_KINDS.has(raw.kind)) continue;

    const title = sanitizePersistedText(raw.title, 2048);
    if (!title) continue;

    let key = sanitizePersistedText(raw.key, 128) ?? `q_${i + 1}`;
    if (FORBIDDEN_FIELD_KEYS.has(key)) key = `q_${i + 1}`;
    if (usedKeys.has(key)) {
      let suffix = 2;
      let candidate = `${truncateUtf8ByCodePoints(key, 116)}_${suffix}`;
      while (usedKeys.has(candidate)) {
        suffix += 1;
        candidate = `${truncateUtf8ByCodePoints(key, 116)}_${suffix}`;
      }
      key = candidate;
    }
    usedKeys.add(key);

    const header = sanitizePersistedText(raw.header, 256, true);
    const description = sanitizePersistedText(raw.description, 2048, true);
    const customFieldKeyRaw = sanitizePersistedText(raw.customFieldKey, 160);
    const customFieldKey =
      customFieldKeyRaw && !FORBIDDEN_FIELD_KEYS.has(customFieldKeyRaw) ? customFieldKeyRaw : undefined;
    const customPlaceholder = sanitizePersistedText(raw.customPlaceholder, 512, true);
    const format = sanitizePersistedText(raw.format, 64);
    const minLength = sanitizeNonNegInt(raw.minLength);
    const maxLength = sanitizeNonNegInt(raw.maxLength);
    const minItems = sanitizeNonNegInt(raw.minItems);
    const maxItems = sanitizeNonNegInt(raw.maxItems);
    const minimum = typeof raw.minimum === "number" && Number.isFinite(raw.minimum) ? raw.minimum : undefined;
    const maximum = typeof raw.maximum === "number" && Number.isFinite(raw.maximum) ? raw.maximum : undefined;

    let kind = raw.kind;
    let options: ElicitationOption[] | undefined;
    if (Array.isArray(raw.options)) {
      const cleanedOpts: ElicitationOption[] = [];
      for (const opt of raw.options) {
        if (cleanedOpts.length >= MAX_PERSISTED_QUESTION_OPTIONS) break;
        if (!opt || typeof opt !== "object") continue;
        const value = sanitizePersistedText(opt.value, 512);
        const label = sanitizePersistedText(opt.label, 512) ?? value;
        if (!value || !label) continue;
        const optDesc = sanitizePersistedText(opt.description, 1024, true);
        cleanedOpts.push({
          value,
          label,
          ...(optDesc !== undefined ? { description: optDesc } : {}),
          ...(opt.recommended === true ? { recommended: true } : {}),
        });
      }
      if (cleanedOpts.length > 0) {
        options = cleanedOpts;
      }
    }

    if ((kind === "single_select" || kind === "multi_select") && (!options || options.length === 0)) {
      kind = "text";
    }

    let defaultValue: ElicitationField["defaultValue"];
    if (typeof raw.defaultValue === "string") {
      defaultValue = sanitizePersistedText(raw.defaultValue, 512, true);
    } else if (typeof raw.defaultValue === "number" && Number.isFinite(raw.defaultValue)) {
      defaultValue = raw.defaultValue;
    } else if (typeof raw.defaultValue === "boolean") {
      defaultValue = raw.defaultValue;
    } else if (Array.isArray(raw.defaultValue)) {
      const cleanedDefaults = (raw.defaultValue as unknown[])
        .slice(0, MAX_PERSISTED_QUESTION_OPTIONS)
        .map((item: unknown) => sanitizePersistedText(item, 512))
        .filter((item: string | undefined): item is string => Boolean(item));
      if (cleanedDefaults.length > 0) defaultValue = cleanedDefaults;
    }

    const effectiveCustomKey =
      (kind === "single_select" || kind === "multi_select") && customFieldKey ? customFieldKey : undefined;

    const candidate: ElicitationField = {
      key,
      kind,
      ...(header !== undefined ? { header } : {}),
      title,
      ...(description !== undefined ? { description } : {}),
      required: Boolean(raw.required),
      ...(options ? { options } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(effectiveCustomKey ? { customFieldKey: effectiveCustomKey } : {}),
      ...(effectiveCustomKey && customPlaceholder !== undefined ? { customPlaceholder } : {}),
      ...(effectiveCustomKey && typeof raw.customReplacesSelection === "boolean"
        ? { customReplacesSelection: raw.customReplacesSelection }
        : {}),
      ...(raw.secret === true ? { secret: true } : {}),
      ...(format ? { format } : {}),
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(typeof raw.integer === "boolean" ? { integer: raw.integer } : {}),
    };

    const candidateBytes = UTF8_ENCODER.encode(JSON.stringify(candidate)).length + 1;
    if (totalBytes + candidateBytes > MAX_PERSISTED_QUESTIONS_BYTES) {
      break;
    }
    totalBytes += candidateBytes;
    normalized.push(candidate);
  }

  return normalized;
}

export function fieldAllowsCustomReplacement(field: ElicitationField): boolean {
  return Boolean(field.customFieldKey && field.customReplacesSelection !== false);
}

export interface ElicitationValidationResult {
  ok: boolean;
  error?: string;
  fieldErrors?: Record<string, string>;
}

/**
 * 校验用户提交的表单内容是否满足字段 schema 约束（必填、选项成员、minLength/maxLength、
 * minItems/maxItems、minimum/maximum、integer、customReplacesSelection）。
 * 供 `ElicitationBroker.resolve` 与前端 `ElicitationCard` 共用，避免非法值被提交至原生协议。
 */
export function validateElicitationResponseContent(
  fields: readonly ElicitationField[],
  content: Record<string, string | number | boolean | string[]> | undefined | null,
): ElicitationValidationResult {
  if (content !== undefined && content !== null && (typeof content !== "object" || Array.isArray(content))) {
    return { ok: false, error: "表单响应内容必须是对象" };
  }
  const data = content ?? {};
  const fieldErrors: Record<string, string> = {};
  let firstError: string | undefined;

  const setErr = (field: ElicitationField, msg: string) => {
    if (!fieldErrors[field.key]) fieldErrors[field.key] = msg;
    if (!firstError) firstError = msg;
  };

  for (const field of fields) {
    const label = field.header?.trim() || field.title.trim() || field.key;
    const raw = data[field.key];
    const customRaw = field.customFieldKey ? data[field.customFieldKey] : undefined;
    if (customRaw !== undefined && typeof customRaw !== "string") {
      setErr(field, `「${label}」的自定义输入必须是文本`);
      continue;
    }
    const customText = typeof customRaw === "string" ? customRaw.trim() : "";
    const allowCustomReplace = fieldAllowsCustomReplacement(field);

    if (field.kind === "single_select") {
      const validValues = new Set((field.options ?? []).map((o) => o.value));
      if (raw !== undefined) {
        if (typeof raw !== "string" || raw.length === 0) {
          setErr(field, `「${label}」需要选择一个有效选项`);
          continue;
        }
        if (validValues.size > 0 && !validValues.has(raw)) {
          setErr(field, `「${label}」包含不在选项列表中的值`);
          continue;
        }
      }
      const hasValidChoice = typeof raw === "string" && raw.length > 0;
      const hasValidCustom = allowCustomReplace && customText.length > 0;
      if (field.required && !hasValidChoice && !hasValidCustom) {
        setErr(field, `请完成必填项「${label}」`);
      }
      continue;
    }

    if (field.kind === "multi_select") {
      const validValues = new Set((field.options ?? []).map((o) => o.value));
      if (raw !== undefined) {
        if (!Array.isArray(raw)) {
          setErr(field, `「${label}」需要传入选项数组`);
          continue;
        }
        if (
          !raw.every(
            (item): item is string =>
              typeof item === "string" && item.length > 0 && (validValues.size === 0 || validValues.has(item)),
          )
        ) {
          setErr(field, `「${label}」包含不在选项列表中的值`);
          continue;
        }
        if (field.minItems !== undefined && raw.length < field.minItems) {
          setErr(field, `「${label}」至少选择 ${field.minItems} 项`);
          continue;
        }
        if (field.maxItems !== undefined && raw.length > field.maxItems) {
          setErr(field, `「${label}」最多选择 ${field.maxItems} 项`);
          continue;
        }
      }
      const hasSelection = Array.isArray(raw) && raw.length > 0;
      const hasCustom = allowCustomReplace && customText.length > 0;
      if (field.required && !hasSelection && !hasCustom) {
        setErr(field, `请完成必填项「${label}」`);
        continue;
      }
      if (field.required && field.minItems !== undefined && field.minItems > 0 && !hasCustom) {
        const count = Array.isArray(raw) ? raw.length : 0;
        if (count < field.minItems) {
          setErr(field, `「${label}」至少选择 ${field.minItems} 项`);
        }
      }
      continue;
    }

    if (field.kind === "text") {
      if (raw === undefined) {
        if (field.required) setErr(field, `请填写必填项「${label}」`);
        continue;
      }
      if (typeof raw !== "string") {
        setErr(field, `「${label}」必须是文本`);
        continue;
      }
      if (field.required && raw.trim().length === 0) {
        setErr(field, `请填写必填项「${label}」`);
        continue;
      }
      const charCount = [...raw].length;
      if (field.minLength !== undefined && (field.required || raw.length > 0) && charCount < field.minLength) {
        setErr(field, `「${label}」至少需要 ${field.minLength} 个字符`);
        continue;
      }
      if (field.maxLength !== undefined && charCount > field.maxLength) {
        setErr(field, `「${label}」不能超过 ${field.maxLength} 个字符`);
        continue;
      }
      continue;
    }

    if (field.kind === "number") {
      if (raw === undefined) {
        if (field.required) setErr(field, `请填写必填数字「${label}」`);
        continue;
      }
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        setErr(field, `「${label}」必须是有效数字`);
        continue;
      }
      if (field.integer && !Number.isInteger(raw)) {
        setErr(field, `「${label}」必须为整数`);
        continue;
      }
      if (field.minimum !== undefined && raw < field.minimum) {
        setErr(field, `「${label}」不能小于 ${field.minimum}`);
        continue;
      }
      if (field.maximum !== undefined && raw > field.maximum) {
        setErr(field, `「${label}」不能大于 ${field.maximum}`);
        continue;
      }
      continue;
    }

    if (field.kind === "boolean") {
      if (raw === undefined) {
        if (field.required) setErr(field, `请确认必填项「${label}」`);
        continue;
      }
      if (typeof raw !== "boolean") {
        setErr(field, `「${label}」必须是布尔值`);
      }
    }
  }

  return firstError ? { ok: false, error: firstError, fieldErrors } : { ok: true };
}

/**
 * 识别并剥离选项展示文案中的 `(Recommended)` / `（推荐）` 前后缀，保留语义标记供 UI 统一渲染徽章。
 * 调用方应始终保留原始字符串作为 `option.value`，以确保回传给模型/协议的值精确匹配。
 */
export function parseRecommendedLabel(raw: string): { label: string; recommended: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { label: "", recommended: false };
  if (RECOMMENDED_PREFIX_RE.test(trimmed)) {
    const stripped = trimmed.replace(RECOMMENDED_PREFIX_RE, "").trim();
    return { label: stripped || trimmed, recommended: true };
  }
  if (RECOMMENDED_SUFFIX_RE.test(trimmed)) {
    const stripped = trimmed.replace(RECOMMENDED_SUFFIX_RE, "").trim();
    return { label: stripped || trimmed, recommended: true };
  }
  return { label: trimmed, recommended: false };
}

/** 仅允许安全的 http(s) 外链，阻断 javascript:/file:/data: 等协议。 */
export function parseSafeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function extractUrlHost(raw: string | undefined): string | null {
  const safe = parseSafeHttpUrl(raw);
  if (!safe) return null;
  try {
    return new URL(safe).host;
  } catch {
    return null;
  }
}

/**
 * 将 `ElicitationOption[]` 中首个带有 `recommended: true` 的选项返回，用于「全部按推荐」快捷采纳。
 */
export function findRecommendedOption(field: ElicitationField): ElicitationOption | undefined {
  return field.options?.find((opt) => opt.recommended === true);
}

/**
 * 判断一组问题是否满足「全部按推荐」一键提交条件：
 * - 至少包含 1 个带推荐选项的字段；
 * - 所有必填字段均具备推荐选项或已存在默认值（避免跳过必填纯文本/密钥题）。
 */
export function canApplyAllRecommended(fields: readonly ElicitationField[]): boolean {
  if (fields.length === 0) return false;
  let hasAnyRecommended = false;
  for (const field of fields) {
    const rec = findRecommendedOption(field);
    if (rec) {
      hasAnyRecommended = true;
      continue;
    }
    if (!field.required) continue;
    if (field.defaultValue !== undefined) continue;
    return false;
  }
  if (!hasAnyRecommended) return false;
  return validateElicitationResponseContent(fields, buildRecommendedContent(fields)).ok;
}

/** 生成「全部按推荐」对应的 `ElicitationResponsePayload.content`。 */
export function buildRecommendedContent(
  fields: readonly ElicitationField[],
): Record<string, string | number | boolean | string[]> {
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const field of fields) {
    const recOptions = (field.options ?? []).filter((opt) => opt.recommended === true);
    if (field.kind === "single_select" && recOptions[0]) {
      content[field.key] = recOptions[0].value;
    } else if (field.kind === "multi_select" && recOptions.length > 0) {
      content[field.key] = recOptions.map((o) => o.value);
    } else if (field.defaultValue !== undefined) {
      content[field.key] = field.defaultValue;
    }
  }
  return content;
}

function optionLabelByValue(field: ElicitationField, value: string): string {
  const matched = field.options?.find((o) => o.value === value);
  return matched ? matched.label : value;
}

function formatSingleFieldAnswer(
  field: ElicitationField,
  content: Record<string, string | number | boolean | string[]>,
  opts: { redactSecrets: boolean },
): string | null {
  const customRaw = field.customFieldKey ? content[field.customFieldKey] : undefined;
  const customText = typeof customRaw === "string" ? customRaw.trim() : "";
  const val = content[field.key];

  if (field.secret && opts.redactSecrets) {
    const hasSecret = (typeof val === "string" && val.length > 0) || customText.length > 0;
    return hasSecret ? "••••••" : null;
  }

  if (field.kind === "single_select") {
    if (customText) return customText;
    if (typeof val === "string" && val.trim()) return optionLabelByValue(field, val);
    return null;
  }
  if (field.kind === "multi_select") {
    const parts: string[] = [];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim()) {
          parts.push(optionLabelByValue(field, item));
        }
      }
    }
    if (customText) parts.push(customText);
    return parts.length > 0 ? parts.join("、") : null;
  }
  if (field.kind === "boolean") {
    if (typeof val === "boolean") return val ? "是" : "否";
    return null;
  }
  if (field.kind === "number") {
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
    return null;
  }
  if (typeof val === "string" && val.trim()) {
    return val.trim();
  }
  return null;
}

/**
 * 格式化可读的 Q&A 摘要（供 ExecutionSteps 回显与飞书回执使用）；
 * 自动对 `field.secret` 字段脱敏为 `••••••`。
 */
export function formatElicitationAnswerSummary(
  fields: readonly ElicitationField[],
  response: ElicitationResponsePayload,
): string {
  if (response.action !== "accept") {
    return response.action === "decline" ? "已跳过提问" : "已取消提问";
  }
  const content = response.content ?? {};
  if (fields.length === 0) return "已确认";
  const lines: string[] = [];
  for (const [idx, field] of fields.entries()) {
    const formatted = formatSingleFieldAnswer(field, content, { redactSecrets: true });
    const title = field.header?.trim() || field.title.trim() || `问题 ${idx + 1}`;
    lines.push(fields.length > 1 ? `${idx + 1}. ${title}：${formatted ?? "（未填）"}` : `${title}：${formatted ?? "（未填）"}`);
  }
  return lines.join("\n");
}

/**
 * 将用户的结构化选择格式化为续聊 Prompt（供 AGY synthetic 续发与 Codex 异步提问续聊复用）。
 */
export function formatElicitationAnswerPrompt(
  fields: readonly ElicitationField[],
  response: ElicitationResponsePayload,
): string {
  if (response.action !== "accept") {
    return "我选择跳过上述提问，请基于你的推荐方案或合理默认直接继续。";
  }
  const content = response.content ?? {};
  if (fields.length === 0) return "已确认，请继续。";
  if (fields.length === 1) {
    const field = fields[0]!;
    const ans = formatSingleFieldAnswer(field, content, { redactSecrets: false }) ?? "（未填写）";
    return `关于「${field.title}」，我的选择是：${ans}`;
  }
  const lines = ["以下是我对你提出的问题的选择："];
  for (const [idx, field] of fields.entries()) {
    const ans = formatSingleFieldAnswer(field, content, { redactSecrets: false }) ?? "（未填写）";
    lines.push(`${idx + 1}. ${field.title}\n   选择：${ans}`);
  }
  return lines.join("\n");
}
