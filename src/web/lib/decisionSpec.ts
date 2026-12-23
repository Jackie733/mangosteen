/**
 * Pure declarative option-comparison / decision-matrix parser.
 * Used by `DecisionCard` for opt-in structured comparison cards (` ```options ` / ` ```compare `).
 */

export interface DecisionMetric {
  label: string;
  value: string;
}

export interface DecisionOptionItem {
  id: string;
  title: string;
  badge?: string;
  recommended: boolean;
  summary?: string;
  pros: string[];
  cons: string[];
  metrics: DecisionMetric[];
  actionPrompt?: string;
  filePath?: string;
}

export interface NormalizedDecisionSpec {
  title?: string;
  subtitle?: string;
  items: DecisionOptionItem[];
}

const DECISION_LANG_RE = /^(?:options|compare|decision)$/i;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function isDecisionLanguage(lang: string): boolean {
  return DECISION_LANG_RE.test(lang.trim());
}

function cleanText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

function cleanStringList(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= maxItems) break;
    const text = cleanText(entry, maxLen);
    if (text) out.push(text);
  }
  return out;
}

function cleanMetrics(raw: unknown): DecisionMetric[] {
  if (!raw || typeof raw !== "object") return [];
  const out: DecisionMetric[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (out.length >= 6) break;
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const label = cleanText(rec.label, 40);
      const value = cleanText(
        typeof rec.value === "number" ? String(rec.value) : rec.value,
        60,
      );
      if (label && value) out.push({ label, value });
    }
    return out;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (out.length >= 6) break;
    if (FORBIDDEN_KEYS.has(k)) continue;
    const label = cleanText(k, 40);
    const value = cleanText(typeof v === "number" || typeof v === "boolean" ? String(v) : v, 60);
    if (label && value) out.push({ label, value });
  }
  return out;
}

export function parseDecisionSpec(raw: string): NormalizedDecisionSpec | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 * 1024) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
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

  if (!rawItems || rawItems.length < 2 || rawItems.length > 8) return null;

  const items: DecisionOptionItem[] = [];
  const usedIds = new Set<string>();
  for (let i = 0; i < rawItems.length; i += 1) {
    const rawItem = rawItems[i];
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return null;
    const rec = rawItem as Record<string, unknown>;
    const title = cleanText(rec.title ?? rec.name, 100);
    if (!title) return null;
    const baseId = cleanText(rec.id, 64) ?? `opt-${i + 1}`;
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId.slice(0, 56)}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    const badge = cleanText(rec.badge, 32);
    const recommended = rec.recommended === true;
    const summary = cleanText(rec.summary ?? rec.description, 320);
    const pros = cleanStringList(rec.pros, 6, 160);
    const cons = cleanStringList(rec.cons, 6, 160);
    const metrics = cleanMetrics(rec.metrics);
    const actionPrompt = cleanText(rec.actionPrompt ?? rec.prompt, 800);
    const filePath = cleanText(rec.filePath ?? rec.path, 260);
    items.push({
      id,
      title,
      ...(badge ? { badge } : {}),
      recommended,
      ...(summary ? { summary } : {}),
      pros,
      cons,
      metrics,
      ...(actionPrompt ? { actionPrompt } : {}),
      ...(filePath ? { filePath } : {}),
    });
  }

  const title = cleanText(obj.title, 120);
  const subtitle = cleanText(obj.subtitle, 200);
  return {
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    items,
  };
}
