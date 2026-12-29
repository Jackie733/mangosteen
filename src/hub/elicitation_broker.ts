import { randomUUID } from "node:crypto";
import {
  parseRecommendedLabel,
  parseSafeHttpUrl,
  validateElicitationResponseContent,
} from "../core/elicitation.ts";
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import type {
  AgentAction,
  ElicitationAction,
  ElicitationField,
  ElicitationMode,
  ElicitationOption,
  ElicitationResponsePayload,
  ElicitationSource,
  PendingElicitationItem,
} from "../core/types.ts";

export interface ElicitationRunContext {
  runId: string;
  root: string;
  taskId: string;
  action: AgentAction;
  harness: string;
}

export interface ElicitationRequestInput {
  toolCallId?: string;
  mode?: ElicitationMode;
  source?: ElicitationSource;
  url?: string;
  serverName?: string;
  message: string;
  /** Pre-parsed structured fields (lossless path for AGY ask_question & Codex requestUserInput). */
  fields?: ElicitationField[];
  /** Standard JSON Schema payload (ACP `elicitation/create` / MCP form elicitation). */
  requestedSchema?: Record<string, unknown>;
  /** Synchronously invoked with the allocated elicitationId once registered as pending. */
  onCreated?: (elicitationId: string) => void;
}

export type ElicitationResolveSource =
  | "human"
  | "run_cleanup"
  | "server_resolved"
  | "superseded_by_steer"
  | "timeout";

/**
 * Only non-sensitive, non-MCP structured form questions can safely hibernate into
 * `TaskMessage.questions` for later text-turn resumption:
 * - `mode: "url"` (OAuth) and `codex_mcp_elicitation` depend on a live MCP RPC / ephemeral callback.
 * - `secret: true` fields would leak plaintext credentials if resumed via normal user chat turns.
 * - Empty confirmation prompts (`fields.length === 0`) cannot be represented as `persistedQuestions`.
 */
export function isElicitationHibernatable(
  item: Pick<PendingElicitationItem, "mode" | "source" | "fields" | "serverName">,
): boolean {
  if (item.mode !== "form") return false;
  if (item.source === "codex_mcp_elicitation") return false;
  // MCP-backed forms (including ACP MCP elicitations) depend on a live MCP RPC that a later chat turn cannot complete.
  if (typeof item.serverName === "string" && item.serverName.trim().length > 0) return false;
  if (!Array.isArray(item.fields) || item.fields.length === 0) return false;
  if (item.fields.some((f) => f.secret === true)) return false;
  return true;
}

export interface ElicitationResolvedPayload {
  elicitationId: string;
  runId: string;
  root: string;
  taskId: string;
  action: ElicitationAction;
  source: ElicitationResolveSource;
  waitingCount: number;
  resolvedAt: number;
  resolvedBy?: string;
}

export interface RecentlyResolvedElicitation {
  elicitationId: string;
  runId: string;
  root: string;
  taskId: string;
  message: string;
  action: ElicitationAction;
  source: ElicitationResolveSource;
  resolvedAt: number;
  resolvedBy?: string;
}

export type ElicitationLookupResult =
  | { status: "pending"; item: PendingElicitationItem }
  | { status: "resolved"; resolved: RecentlyResolvedElicitation }
  | { status: "not_found" };

const MAX_RECENTLY_RESOLVED = 200;
const RECENTLY_RESOLVED_TTL_MS = 24 * 60 * 60 * 1000;

export interface ElicitationBrokerCallbacks {
  onPendingCountChanged?: (runId: string, nextCount: number, prevCount: number) => void;
  onRequested?: (item: PendingElicitationItem, waitingCount: number) => void;
  onResolved?: (payload: ElicitationResolvedPayload) => void;
}

interface PendingEntry {
  seq: number;
  item: PendingElicitationItem;
  resolve: (result: ElicitationResponsePayload) => void;
}

function parseOptionList(rawList: unknown, enumNames?: unknown): ElicitationOption[] {
  if (!Array.isArray(rawList)) return [];
  const namesArr = Array.isArray(enumNames) ? enumNames : undefined;
  const options: ElicitationOption[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i];
    if (typeof raw === "string") {
      const named = typeof namesArr?.[i] === "string" && namesArr[i].trim() ? namesArr[i].trim() : raw;
      const parsed = parseRecommendedLabel(named);
      options.push({
        value: raw,
        label: parsed.label || raw,
        ...(parsed.recommended ? { recommended: true } : {}),
      });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const value =
      typeof rec.const === "string"
        ? rec.const
        : typeof rec.value === "string"
          ? rec.value
          : typeof rec.const === "number" || typeof rec.const === "boolean"
            ? String(rec.const)
            : "";
    if (!value) continue;
    const rawLabel =
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim()
        : typeof rec.label === "string" && rec.label.trim()
          ? rec.label.trim()
          : value;
    const parsed = parseRecommendedLabel(rawLabel);
    const description =
      typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
    options.push({
      value,
      label: parsed.label || value,
      ...(description ? { description } : {}),
      ...(parsed.recommended ? { recommended: true } : {}),
    });
  }
  return options;
}

function parseNonNegInt(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
}

function isValidEmptyFormSchema(schema?: Record<string, unknown>): boolean {
  if (!schema) return false;
  if (schema.type !== undefined && schema.type !== "object") return false;
  if (schema.properties === undefined) return true;
  if (typeof schema.properties !== "object" || schema.properties === null || Array.isArray(schema.properties)) {
    return false;
  }
  return Object.keys(schema.properties as Record<string, unknown>).length === 0;
}

/**
 * 将 ACP `elicitation/create` / MCP 表单的 JSON Schema（`requestedSchema`）解析为统一的交互字段列表。
 * 兼容通用 ACP 约定：仅当父选项字段本身不是必填（`!required`）且伴随 `${key}_custom` 为无额外约束的
 * 可选纯字符串字段时，自动折叠为内联自定义输入；必填原生 select 字段绝不折叠，避免可选 `_custom` 绕过 schema 必填要求。
 */
export function parseElicitationSchema(schema: Record<string, unknown>): ElicitationField[] {
  const rawProps = schema.properties;
  if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return [];
  const props = rawProps as Record<string, unknown>;
  const requiredSet = new Set<string>(
    Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === "string") : [],
  );

  const consumedCustomKeys = new Set<string>();
  const fields: ElicitationField[] = [];
  const keys = Object.keys(props);

  // 预先识别会被父选项字段吸收的 `${key}_custom` 伴随字段（仅允许非必填父字段）
  for (const key of keys) {
    if (requiredSet.has(key)) continue;
    const rawProp = props[key];
    if (!rawProp || typeof rawProp !== "object" || Array.isArray(rawProp)) continue;
    const prop = rawProp as Record<string, unknown>;
    const hasSelectOptions =
      (prop.type === "string" && (Array.isArray(prop.oneOf) || Array.isArray(prop.enum))) ||
      (prop.type === "array" &&
        prop.items &&
        typeof prop.items === "object" &&
        (Array.isArray((prop.items as Record<string, unknown>).anyOf) ||
          Array.isArray((prop.items as Record<string, unknown>).oneOf) ||
          Array.isArray((prop.items as Record<string, unknown>).enum)));
    if (!hasSelectOptions) continue;
    const customKey = `${key}_custom`;
    const customRaw = props[customKey];
    if (
      customRaw &&
      typeof customRaw === "object" &&
      !Array.isArray(customRaw) &&
      !requiredSet.has(customKey)
    ) {
      const customObj = customRaw as Record<string, unknown>;
      const isPlainCustomString =
        customObj.type === "string" &&
        !Array.isArray(customObj.enum) &&
        !Array.isArray(customObj.oneOf) &&
        customObj.format === undefined &&
        customObj.minLength === undefined &&
        customObj.maxLength === undefined &&
        customObj.writeOnly !== true &&
        customObj["x-secret"] !== true;
      if (isPlainCustomString) {
        consumedCustomKeys.add(customKey);
      }
    }
  }

  for (const key of keys) {
    if (consumedCustomKeys.has(key)) continue;
    const rawProp = props[key];
    if (!rawProp || typeof rawProp !== "object" || Array.isArray(rawProp)) continue;
    const prop = rawProp as Record<string, unknown>;
    const title =
      typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : key;
    const description =
      typeof prop.description === "string" && prop.description.trim() ? prop.description.trim() : undefined;
    const header =
      typeof prop["x-header"] === "string" && prop["x-header"].trim() ? prop["x-header"].trim() : undefined;
    const required = requiredSet.has(key);

    const customKey = `${key}_custom`;
    const customProp = consumedCustomKeys.has(customKey)
      ? (props[customKey] as Record<string, unknown>)
      : undefined;
    const customPlaceholder =
      customProp && typeof customProp.description === "string" && customProp.description.trim()
        ? customProp.description.trim()
        : undefined;

    if (prop.type === "string") {
      const options = Array.isArray(prop.oneOf)
        ? parseOptionList(prop.oneOf)
        : Array.isArray(prop.enum)
          ? parseOptionList(prop.enum, prop.enumNames)
          : [];
      const secret = prop.writeOnly === true || prop["x-secret"] === true;
      const format = typeof prop.format === "string" && prop.format.trim() ? prop.format.trim() : undefined;
      const minLength = parseNonNegInt(prop.minLength);
      const maxLength = parseNonNegInt(prop.maxLength);
      if (options.length > 0) {
        fields.push({
          key,
          kind: "single_select",
          ...(header ? { header } : {}),
          title,
          ...(description ? { description } : {}),
          required,
          ...(secret ? { secret: true } : {}),
          options,
          ...(typeof prop.default === "string" ? { defaultValue: prop.default } : {}),
          ...(customProp ? { customFieldKey: customKey, customReplacesSelection: true } : {}),
          ...(customPlaceholder ? { customPlaceholder } : {}),
        });
      } else {
        fields.push({
          key,
          kind: "text",
          ...(header ? { header } : {}),
          title,
          ...(description ? { description } : {}),
          required,
          ...(secret ? { secret: true } : {}),
          ...(format ? { format } : {}),
          ...(minLength !== undefined ? { minLength } : {}),
          ...(maxLength !== undefined ? { maxLength } : {}),
          ...(typeof prop.default === "string" ? { defaultValue: prop.default } : {}),
        });
      }
      continue;
    }

    if (prop.type === "array" && prop.items && typeof prop.items === "object" && !Array.isArray(prop.items)) {
      const items = prop.items as Record<string, unknown>;
      const options = Array.isArray(items.anyOf)
        ? parseOptionList(items.anyOf)
        : Array.isArray(items.oneOf)
          ? parseOptionList(items.oneOf)
          : Array.isArray(items.enum)
            ? parseOptionList(items.enum)
            : [];
      if (options.length > 0) {
        const secret =
          prop.writeOnly === true ||
          prop["x-secret"] === true ||
          items.writeOnly === true ||
          items["x-secret"] === true;
        const defaultArr = Array.isArray(prop.default)
          ? prop.default.filter((v): v is string => typeof v === "string")
          : undefined;
        const minItems = parseNonNegInt(prop.minItems);
        const maxItems = parseNonNegInt(prop.maxItems);
        fields.push({
          key,
          kind: "multi_select",
          ...(header ? { header } : {}),
          title,
          ...(description ? { description } : {}),
          required,
          ...(secret ? { secret: true } : {}),
          options,
          ...(defaultArr ? { defaultValue: defaultArr } : {}),
          ...(minItems !== undefined ? { minItems } : {}),
          ...(maxItems !== undefined ? { maxItems } : {}),
          ...(customProp ? { customFieldKey: customKey, customReplacesSelection: true } : {}),
          ...(customPlaceholder ? { customPlaceholder } : {}),
        });
        continue;
      }
    }

    if (prop.type === "number" || prop.type === "integer") {
      fields.push({
        key,
        kind: "number",
        ...(header ? { header } : {}),
        title,
        ...(description ? { description } : {}),
        required,
        integer: prop.type === "integer",
        ...(typeof prop.minimum === "number" ? { minimum: prop.minimum } : {}),
        ...(typeof prop.maximum === "number" ? { maximum: prop.maximum } : {}),
        ...(typeof prop.default === "number" ? { defaultValue: prop.default } : {}),
      });
      continue;
    }

    if (prop.type === "boolean") {
      fields.push({
        key,
        kind: "boolean",
        ...(header ? { header } : {}),
        title,
        ...(description ? { description } : {}),
        required,
        ...(typeof prop.default === "boolean" ? { defaultValue: prop.default } : {}),
      });
    }
  }

  return fields;
}

/**
 * 管理运行中 Agent 发起的 ACP `elicitation/create` 表单提问。
 * 在人类通过前端交互卡片提交选择或取消前挂起对应的 JSON-RPC 请求，并配合 Executor 暂停空闲超时计时器。
 */
export class ElicitationBroker {
  private readonly callbacks: ElicitationBrokerCallbacks;
  private readonly runContexts = new Map<string, ElicitationRunContext>();
  private readonly pendingById = new Map<string, PendingEntry>();
  private readonly pendingCountByRun = new Map<string, number>();
  private readonly recentlyResolved = new Map<string, RecentlyResolvedElicitation>();
  private nextSeq = 0;

  private recordResolved(
    entry: PendingEntry,
    action: ElicitationAction,
    source: ElicitationResolveSource,
    resolvedAt: number,
    resolvedBy?: string,
  ): void {
    const cutoff = resolvedAt - RECENTLY_RESOLVED_TTL_MS;
    for (const [id, rec] of this.recentlyResolved) {
      if (rec.resolvedAt < cutoff) this.recentlyResolved.delete(id);
    }
    this.recentlyResolved.delete(entry.item.elicitationId);
    this.recentlyResolved.set(entry.item.elicitationId, {
      elicitationId: entry.item.elicitationId,
      runId: entry.item.runId,
      root: entry.item.root,
      taskId: entry.item.taskId,
      message: entry.item.message,
      action,
      source,
      resolvedAt,
      ...(resolvedBy ? { resolvedBy } : {}),
    });
    while (this.recentlyResolved.size > MAX_RECENTLY_RESOLVED) {
      const oldestKey = this.recentlyResolved.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentlyResolved.delete(oldestKey);
    }
  }

  getStatus(elicitationId: string): ElicitationLookupResult {
    const pending = this.pendingById.get(elicitationId);
    if (pending) {
      return { status: "pending", item: pending.item };
    }
    const resolved = this.recentlyResolved.get(elicitationId);
    if (resolved) {
      if (Date.now() - resolved.resolvedAt > RECENTLY_RESOLVED_TTL_MS) {
        this.recentlyResolved.delete(elicitationId);
        return { status: "not_found" };
      }
      return { status: "resolved", resolved };
    }
    return { status: "not_found" };
  }

  constructor(callbacks: ElicitationBrokerCallbacks = {}) {
    this.callbacks = callbacks;
  }

  registerRun(ctx: ElicitationRunContext): void {
    this.runContexts.set(ctx.runId, {
      ...ctx,
      root: canonicalRoot(ctx.root),
    });
  }

  getWaitingCount(runId: string): number {
    return this.pendingCountByRun.get(runId) ?? 0;
  }

  listPending(filter?: { root?: string; runId?: string }): PendingElicitationItem[] {
    const normalizedRoot = filter?.root ? canonicalRoot(filter.root) : undefined;
    const entries: PendingEntry[] = [];
    for (const entry of this.pendingById.values()) {
      if (normalizedRoot && entry.item.root !== normalizedRoot) continue;
      if (filter?.runId && entry.item.runId !== filter.runId) continue;
      entries.push(entry);
    }
    entries.sort((a, b) => a.seq - b.seq);
    return entries.map((e) => e.item);
  }

  request(runId: string, input: ElicitationRequestInput): Promise<ElicitationResponsePayload> {
    const ctx = this.runContexts.get(runId);
    if (!ctx) {
      return Promise.resolve({ action: "cancel" });
    }
    const mode: ElicitationMode = input.mode === "url" ? "url" : "form";
    const safeUrl = mode === "url" ? parseSafeHttpUrl(input.url) : null;
    const trimmedMessage = input.message.trim();
    const hasExplicitFields = Array.isArray(input.fields);
    const fields =
      mode === "url"
        ? []
        : hasExplicitFields
          ? input.fields!
          : input.requestedSchema
            ? parseElicitationSchema(input.requestedSchema)
            : [];

    if (mode === "url" && !safeUrl) {
      return Promise.resolve({ action: "cancel" });
    }
    if (mode === "form" && fields.length === 0) {
      const validEmptyConfirmation =
        trimmedMessage.length > 0 &&
        (hasExplicitFields || isValidEmptyFormSchema(input.requestedSchema));
      if (!validEmptyConfirmation) {
        return Promise.resolve({ action: "cancel" });
      }
    }

    const elicitationId = `ELI-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const requestedAt = Date.now();
    const fallbackMessage =
      mode === "url"
        ? input.serverName
          ? `${input.serverName} 需要你完成网页授权`
          : "需要你完成网页授权"
        : fields[0]?.title ?? "请确认是否继续";
    const item: PendingElicitationItem = {
      elicitationId,
      runId,
      root: ctx.root,
      taskId: ctx.taskId,
      action: ctx.action,
      harness: ctx.harness,
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      mode,
      ...(input.source ? { source: input.source } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
      ...(input.serverName ? { serverName: input.serverName } : {}),
      message: trimmedMessage || fallbackMessage,
      fields,
      requestedAt,
    };

    const prevCount = this.pendingCountByRun.get(runId) ?? 0;
    const nextCount = prevCount + 1;
    this.pendingCountByRun.set(runId, nextCount);

    const seq = ++this.nextSeq;
    return new Promise<ElicitationResponsePayload>((resolve) => {
      this.pendingById.set(elicitationId, { seq, item, resolve });
      input.onCreated?.(elicitationId);
      this.callbacks.onPendingCountChanged?.(runId, nextCount, prevCount);
      this.callbacks.onRequested?.(item, nextCount);
    });
  }

  cancel(
    elicitationId: string,
    source: Exclude<ElicitationResolveSource, "human"> = "run_cleanup",
  ): boolean {
    const entry = this.pendingById.get(elicitationId);
    if (!entry) return false;

    this.pendingById.delete(elicitationId);
    const prevCount = this.pendingCountByRun.get(entry.item.runId) ?? 1;
    const nextCount = Math.max(0, prevCount - 1);
    if (nextCount === 0) {
      this.pendingCountByRun.delete(entry.item.runId);
    } else {
      this.pendingCountByRun.set(entry.item.runId, nextCount);
    }

    const resolvedAt = Date.now();
    this.recordResolved(entry, "cancel", source, resolvedAt);
    entry.resolve({ action: "cancel" });
    this.callbacks.onPendingCountChanged?.(entry.item.runId, nextCount, prevCount);
    this.callbacks.onResolved?.({
      elicitationId: entry.item.elicitationId,
      runId: entry.item.runId,
      root: entry.item.root,
      taskId: entry.item.taskId,
      action: "cancel",
      source,
      waitingCount: nextCount,
      resolvedAt,
    });
    return true;
  }

  resolve(input: {
    runId: string;
    elicitationId: string;
    root?: string;
    response: ElicitationResponsePayload;
    resolvedBy?: string;
  }): ElicitationResolvedPayload {
    const entry = this.pendingById.get(input.elicitationId);
    if (!entry || entry.item.runId !== input.runId) {
      throw new MangosteenError("revision_conflict", "该交互提问已处理或已失效，请刷新当前状态");
    }
    if (input.root && canonicalRoot(input.root) !== entry.item.root) {
      throw new MangosteenError("invalid_input", "项目路径不匹配，无法提交该交互提问");
    }

    const sanitizedResponse: ElicitationResponsePayload =
      input.response.action === "accept"
        ? entry.item.mode === "url"
          ? { action: "accept" }
          : { action: "accept", content: input.response.content ?? {} }
        : { action: input.response.action };

    if (sanitizedResponse.action === "accept" && entry.item.mode !== "url") {
      const validation = validateElicitationResponseContent(entry.item.fields, sanitizedResponse.content);
      if (!validation.ok) {
        throw new MangosteenError("invalid_input", validation.error ?? "表单回答不符合要求");
      }
    }

    this.pendingById.delete(input.elicitationId);
    const prevCount = this.pendingCountByRun.get(entry.item.runId) ?? 1;
    const nextCount = Math.max(0, prevCount - 1);
    if (nextCount === 0) {
      this.pendingCountByRun.delete(entry.item.runId);
    } else {
      this.pendingCountByRun.set(entry.item.runId, nextCount);
    }

    const resolvedAt = Date.now();
    const resolvedBy = input.resolvedBy ?? "desktop";
    this.recordResolved(entry, sanitizedResponse.action, "human", resolvedAt, resolvedBy);
    entry.resolve(sanitizedResponse);
    this.callbacks.onPendingCountChanged?.(entry.item.runId, nextCount, prevCount);

    const payload: ElicitationResolvedPayload = {
      elicitationId: entry.item.elicitationId,
      runId: entry.item.runId,
      root: entry.item.root,
      taskId: entry.item.taskId,
      action: sanitizedResponse.action,
      source: "human",
      waitingCount: nextCount,
      resolvedAt,
      resolvedBy,
    };
    this.callbacks.onResolved?.(payload);
    return payload;
  }

  listPendingForRun(runId: string): PendingElicitationItem[] {
    return Array.from(this.pendingById.values())
      .filter((entry) => entry.item.runId === runId)
      .sort((a, b) => a.seq - b.seq)
      .map((entry) => entry.item);
  }

  /**
   * Cancels all currently pending elicitations for a run without unregistering the run context,
   * returning the cancelled items in arrival order (used by TTL hibernation / expiry).
   */
  cancelRunPending(
    runId: string,
    source: Exclude<ElicitationResolveSource, "human"> = "timeout",
  ): PendingElicitationItem[] {
    const matching: PendingEntry[] = [];
    for (const [id, entry] of this.pendingById.entries()) {
      if (entry.item.runId === runId) {
        matching.push(entry);
        this.pendingById.delete(id);
      }
    }
    matching.sort((a, b) => a.seq - b.seq);
    const prevCount = this.pendingCountByRun.get(runId) ?? matching.length;
    this.pendingCountByRun.delete(runId);
    if (matching.length === 0) return [];

    const resolvedAt = Date.now();
    this.callbacks.onPendingCountChanged?.(runId, 0, prevCount);
    for (const entry of matching) {
      this.recordResolved(entry, "cancel", source, resolvedAt);
      entry.resolve({ action: "cancel" });
      this.callbacks.onResolved?.({
        elicitationId: entry.item.elicitationId,
        runId: entry.item.runId,
        root: entry.item.root,
        taskId: entry.item.taskId,
        action: "cancel",
        source,
        waitingCount: 0,
        resolvedAt,
      });
    }
    return matching.map((entry) => entry.item);
  }

  clearRun(runId: string): void {
    this.runContexts.delete(runId);
    const matching: PendingEntry[] = [];
    for (const [id, entry] of this.pendingById.entries()) {
      if (entry.item.runId === runId) {
        matching.push(entry);
        this.pendingById.delete(id);
      }
    }
    const prevCount = this.pendingCountByRun.get(runId) ?? matching.length;
    this.pendingCountByRun.delete(runId);
    if (matching.length === 0) return;

    const resolvedAt = Date.now();
    this.callbacks.onPendingCountChanged?.(runId, 0, prevCount);
    for (const entry of matching) {
      this.recordResolved(entry, "cancel", "run_cleanup", resolvedAt);
      entry.resolve({ action: "cancel" });
      this.callbacks.onResolved?.({
        elicitationId: entry.item.elicitationId,
        runId: entry.item.runId,
        root: entry.item.root,
        taskId: entry.item.taskId,
        action: "cancel",
        source: "run_cleanup",
        waitingCount: 0,
        resolvedAt,
      });
    }
  }

  clearAll(): void {
    const runIds = new Set<string>([...this.runContexts.keys()]);
    for (const entry of this.pendingById.values()) {
      runIds.add(entry.item.runId);
    }
    for (const runId of runIds) {
      this.clearRun(runId);
    }
  }
}
