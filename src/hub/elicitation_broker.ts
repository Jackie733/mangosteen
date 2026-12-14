import { randomUUID } from "node:crypto";
import { MangosteenError } from "../core/errors.ts";
import { canonicalRoot } from "../core/fs.ts";
import type {
  AgentAction,
  ElicitationAction,
  ElicitationField,
  ElicitationOption,
  ElicitationResponsePayload,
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
  message: string;
  requestedSchema: Record<string, unknown>;
}

export interface ElicitationResolvedPayload {
  elicitationId: string;
  runId: string;
  root: string;
  taskId: string;
  action: ElicitationAction;
  source: "human" | "run_cleanup";
  waitingCount: number;
  resolvedAt: number;
}

export interface ElicitationBrokerCallbacks {
  onPendingCountChanged?: (runId: string, nextCount: number, prevCount: number) => void;
  onRequested?: (item: PendingElicitationItem, waitingCount: number) => void;
  onResolved?: (payload: ElicitationResolvedPayload) => void;
}

interface PendingEntry {
  item: PendingElicitationItem;
  resolve: (result: ElicitationResponsePayload) => void;
}

function parseOptionList(rawList: unknown): ElicitationOption[] {
  if (!Array.isArray(rawList)) return [];
  const options: ElicitationOption[] = [];
  for (const raw of rawList) {
    if (typeof raw === "string") {
      options.push({ value: raw, label: raw });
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
    const label =
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim()
        : typeof rec.label === "string" && rec.label.trim()
          ? rec.label.trim()
          : value;
    const description =
      typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : undefined;
    options.push({
      value,
      label,
      ...(description ? { description } : {}),
    });
  }
  return options;
}

/**
 * 将 ACP `elicitation/create` 的 JSON Schema（`requestedSchema`）解析为统一的交互字段列表。
 * 兼容 OpenCode ACP 约定：若存在 `${key}_custom` 字符串字段，则自动折叠为父选项字段的内联自定义输入，
 * 避免在界面中拆成两个割裂的表单项。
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

  // 预先识别会被父选项字段吸收的 `${key}_custom` 伴随字段
  for (const key of keys) {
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
      (customRaw as Record<string, unknown>).type === "string" &&
      !requiredSet.has(customKey)
    ) {
      consumedCustomKeys.add(customKey);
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
          ? parseOptionList(prop.enum)
          : [];
      if (options.length > 0) {
        fields.push({
          key,
          kind: "single_select",
          title,
          ...(description ? { description } : {}),
          required,
          options,
          ...(typeof prop.default === "string" ? { defaultValue: prop.default } : {}),
          ...(customProp ? { customFieldKey: customKey } : {}),
          ...(customPlaceholder ? { customPlaceholder } : {}),
        });
      } else {
        fields.push({
          key,
          kind: "text",
          title,
          ...(description ? { description } : {}),
          required,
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
        const defaultArr = Array.isArray(prop.default)
          ? prop.default.filter((v): v is string => typeof v === "string")
          : undefined;
        fields.push({
          key,
          kind: "multi_select",
          title,
          ...(description ? { description } : {}),
          required,
          options,
          ...(defaultArr ? { defaultValue: defaultArr } : {}),
          ...(customProp ? { customFieldKey: customKey } : {}),
          ...(customPlaceholder ? { customPlaceholder } : {}),
        });
        continue;
      }
    }

    if (prop.type === "number" || prop.type === "integer") {
      fields.push({
        key,
        kind: "number",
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
 * 管理运行中 Agent 发起的 ACP `elicitation/create` 表单提问（如 OpenCode 的 `question` 工具）。
 * 在人类通过前端交互卡片提交选择或取消前挂起对应的 JSON-RPC 请求，并配合 Executor 暂停空闲超时计时器。
 */
export class ElicitationBroker {
  private readonly callbacks: ElicitationBrokerCallbacks;
  private readonly runContexts = new Map<string, ElicitationRunContext>();
  private readonly pendingById = new Map<string, PendingEntry>();
  private readonly pendingCountByRun = new Map<string, number>();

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
    const out: PendingElicitationItem[] = [];
    for (const entry of this.pendingById.values()) {
      if (normalizedRoot && entry.item.root !== normalizedRoot) continue;
      if (filter?.runId && entry.item.runId !== filter.runId) continue;
      out.push(entry.item);
    }
    out.sort((a, b) => a.requestedAt - b.requestedAt || a.elicitationId.localeCompare(b.elicitationId));
    return out;
  }

  request(runId: string, input: ElicitationRequestInput): Promise<ElicitationResponsePayload> {
    const ctx = this.runContexts.get(runId);
    if (!ctx) {
      return Promise.resolve({ action: "cancel" });
    }
    const fields = parseElicitationSchema(input.requestedSchema);
    if (fields.length === 0) {
      return Promise.resolve({ action: "cancel" });
    }

    const elicitationId = `ELI-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const requestedAt = Date.now();
    const item: PendingElicitationItem = {
      elicitationId,
      runId,
      root: ctx.root,
      taskId: ctx.taskId,
      action: ctx.action,
      harness: ctx.harness,
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      message: input.message.trim() || fields[0]!.title,
      fields,
      requestedAt,
    };

    const prevCount = this.pendingCountByRun.get(runId) ?? 0;
    const nextCount = prevCount + 1;
    this.pendingCountByRun.set(runId, nextCount);

    return new Promise<ElicitationResponsePayload>((resolve) => {
      this.pendingById.set(elicitationId, { item, resolve });
      this.callbacks.onPendingCountChanged?.(runId, nextCount, prevCount);
      this.callbacks.onRequested?.(item, nextCount);
    });
  }

  resolve(input: {
    runId: string;
    elicitationId: string;
    root?: string;
    response: ElicitationResponsePayload;
  }): ElicitationResolvedPayload {
    const entry = this.pendingById.get(input.elicitationId);
    if (!entry || entry.item.runId !== input.runId) {
      throw new MangosteenError("revision_conflict", "该交互提问已处理或已失效，请刷新当前状态");
    }
    if (input.root && canonicalRoot(input.root) !== entry.item.root) {
      throw new MangosteenError("invalid_input", "项目路径不匹配，无法提交该交互提问");
    }

    this.pendingById.delete(input.elicitationId);
    const prevCount = this.pendingCountByRun.get(entry.item.runId) ?? 1;
    const nextCount = Math.max(0, prevCount - 1);
    if (nextCount === 0) {
      this.pendingCountByRun.delete(entry.item.runId);
    } else {
      this.pendingCountByRun.set(entry.item.runId, nextCount);
    }

    const sanitizedResponse: ElicitationResponsePayload =
      input.response.action === "accept"
        ? { action: "accept", content: input.response.content ?? {} }
        : { action: input.response.action };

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
      resolvedAt: Date.now(),
    };
    this.callbacks.onResolved?.(payload);
    return payload;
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
