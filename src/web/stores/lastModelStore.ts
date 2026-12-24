import { create } from "zustand";
import { HARNESS_IDS, REASONING_EFFORTS, type ModelTarget, type ReasoningEffort } from "../../core/types.ts";

/** 按项目记住 Composer 上次显式选择的模型，仅保存在本地浏览器。 */
export const LAST_MODEL_KEY_PREFIX = "mgs-composer-last-model::";
/** 按项目记住右侧手动代码审查上次选择的模型，仅保存在本地浏览器。 */
export const REVIEWER_MODEL_KEY_PREFIX = "mgs-reviewer-last-model::";
/** 按项目记住交付弹窗上次选择的交付总结模型，仅保存在本地浏览器。 */
export const SUMMARIZER_MODEL_KEY_PREFIX = "mgs-summarizer-last-model::";
/** 按模型（harness::model）记住上次显式选择的思考深度，仅保存在本地浏览器。 */
export const MODEL_EFFORT_KEY_PREFIX = "mgs-model-effort::";

export type RememberedModelEffort = ReasoningEffort | "default";

interface StorageLike {
  readonly length: number;
  key: (index: number) => string | null;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export interface LastModelState {
  targetsByProject: Record<string, ModelTarget>;
  reviewerTargetsByProject: Record<string, ModelTarget>;
  summarizerTargetsByProject: Record<string, ModelTarget>;
  effortByModelKey: Record<string, RememberedModelEffort>;
  rememberModel: (projectKey: string, target: ModelTarget) => void;
  rememberReviewerModel: (projectKey: string, target: ModelTarget) => void;
  rememberSummarizerModel: (projectKey: string, target: ModelTarget) => void;
  rememberModelEffort: (modelKey: string, effort: ReasoningEffort | undefined) => void;
}

export function normalizeModelEffortKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const sep = trimmed.indexOf("::");
  if (sep <= 0) return null;
  const harness = HARNESS_IDS.find((id) => id === trimmed.slice(0, sep));
  const model = trimmed.slice(sep + 2).trim();
  if (!harness || !model) return null;
  return `${harness}::${model}`;
}

export function normalizeRememberedModelEffort(raw: unknown): RememberedModelEffort | null {
  if (raw === "default") return "default";
  if (typeof raw !== "string") return null;
  return REASONING_EFFORTS.find((effort) => effort === raw) ?? null;
}

export function normalizeLastModelTarget(raw: unknown): ModelTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { harness?: unknown; model?: unknown; reasoningEffort?: unknown };
  const harness = typeof value.harness === "string" ? HARNESS_IDS.find((id) => id === value.harness) : undefined;
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (!harness || !model) return null;
  if (value.reasoningEffort === undefined) return { harness, model };
  const reasoningEffort =
    typeof value.reasoningEffort === "string"
      ? REASONING_EFFORTS.find((effort) => effort === value.reasoningEffort)
      : undefined;
  if (!reasoningEffort) return null;
  return { harness, model, reasoningEffort };
}

function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readScopedModels(storage: StorageLike | null, prefix: string): Record<string, ModelTarget> | null {
  if (!storage) return {};
  try {
    const names: string[] = [];
    const total = storage.length;
    for (let i = 0; i < total; i += 1) {
      const name = storage.key(i);
      if (typeof name === "string" && name.startsWith(prefix)) names.push(name);
    }
    const targets: Record<string, ModelTarget> = {};
    for (const name of names) {
      const projectKey = name.slice(prefix.length);
      if (!projectKey) continue;
      const raw = storage.getItem(name);
      if (!raw) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const target = normalizeLastModelTarget(parsed);
      if (target) targets[projectKey] = target;
    }
    return targets;
  } catch {
    return null;
  }
}

function readModelEfforts(storage: StorageLike | null): Record<string, RememberedModelEffort> | null {
  if (!storage) return {};
  try {
    const names: string[] = [];
    const total = storage.length;
    for (let i = 0; i < total; i += 1) {
      const name = storage.key(i);
      if (typeof name === "string" && name.startsWith(MODEL_EFFORT_KEY_PREFIX)) names.push(name);
    }
    const efforts: Record<string, RememberedModelEffort> = {};
    for (const name of names) {
      const modelKey = normalizeModelEffortKey(name.slice(MODEL_EFFORT_KEY_PREFIX.length));
      if (!modelKey) continue;
      const raw = storage.getItem(name);
      const effort = normalizeRememberedModelEffort(raw);
      if (effort) efforts[modelKey] = effort;
    }
    return efforts;
  } catch {
    return null;
  }
}

function persistScopedModel(
  prefix: string,
  projectKey: string,
  target: ModelTarget,
  storage: StorageLike | null = browserStorage(),
): boolean {
  if (!projectKey || !storage) return false;
  const normalized = normalizeLastModelTarget(target);
  if (!normalized) return false;
  try {
    storage.setItem(`${prefix}${projectKey}`, JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}

function persistModelEffort(
  modelKey: string,
  effort: RememberedModelEffort,
  storage: StorageLike | null = browserStorage(),
): boolean {
  const normalizedKey = normalizeModelEffortKey(modelKey);
  const normalizedEffort = normalizeRememberedModelEffort(effort);
  if (!normalizedKey || !normalizedEffort || !storage) return false;
  try {
    storage.setItem(`${MODEL_EFFORT_KEY_PREFIX}${normalizedKey}`, normalizedEffort);
    return true;
  } catch {
    return false;
  }
}

export function createLastModelStore(storage: StorageLike | null = browserStorage()) {
  const rememberScoped = (
    prefix: string,
    field: "targetsByProject" | "reviewerTargetsByProject" | "summarizerTargetsByProject",
    set: (partial: Partial<LastModelState>) => void,
    get: () => LastModelState,
  ) => (projectKey: string, target: ModelTarget) => {
    const normalized = normalizeLastModelTarget(target);
    if (!normalized) return;
    const persisted = persistScopedModel(prefix, projectKey, normalized, storage);
    const latest = persisted ? readScopedModels(storage, prefix) : null;
    if (latest) {
      set({ [field]: latest });
      return;
    }
    set({ [field]: { ...get()[field], [projectKey]: normalized } });
  };

  return create<LastModelState>((set, get) => ({
    targetsByProject: readScopedModels(storage, LAST_MODEL_KEY_PREFIX) ?? {},
    reviewerTargetsByProject: readScopedModels(storage, REVIEWER_MODEL_KEY_PREFIX) ?? {},
    summarizerTargetsByProject: readScopedModels(storage, SUMMARIZER_MODEL_KEY_PREFIX) ?? {},
    effortByModelKey: readModelEfforts(storage) ?? {},
    rememberModel: rememberScoped(LAST_MODEL_KEY_PREFIX, "targetsByProject", set, get),
    rememberReviewerModel: rememberScoped(REVIEWER_MODEL_KEY_PREFIX, "reviewerTargetsByProject", set, get),
    rememberSummarizerModel: rememberScoped(SUMMARIZER_MODEL_KEY_PREFIX, "summarizerTargetsByProject", set, get),
    rememberModelEffort: (modelKey, effort) => {
      const normalizedKey = normalizeModelEffortKey(modelKey);
      const storedEffort: RememberedModelEffort | null =
        effort === undefined ? "default" : normalizeRememberedModelEffort(effort);
      if (!normalizedKey || !storedEffort) return;
      const persisted = persistModelEffort(normalizedKey, storedEffort, storage);
      const latest = persisted ? readModelEfforts(storage) : null;
      if (latest) {
        set({ effortByModelKey: latest });
        return;
      }
      set({ effortByModelKey: { ...get().effortByModelKey, [normalizedKey]: storedEffort } });
    },
  }));
}

export const useLastModelStore = createLastModelStore();

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    const storage = browserStorage();
    if (event.key === null || (typeof event.key === "string" && event.key.startsWith(LAST_MODEL_KEY_PREFIX))) {
      const latest = readScopedModels(storage, LAST_MODEL_KEY_PREFIX);
      if (latest !== null) useLastModelStore.setState({ targetsByProject: latest });
    }
    if (event.key === null || (typeof event.key === "string" && event.key.startsWith(REVIEWER_MODEL_KEY_PREFIX))) {
      const latest = readScopedModels(storage, REVIEWER_MODEL_KEY_PREFIX);
      if (latest !== null) useLastModelStore.setState({ reviewerTargetsByProject: latest });
    }
    if (event.key === null || (typeof event.key === "string" && event.key.startsWith(SUMMARIZER_MODEL_KEY_PREFIX))) {
      const latest = readScopedModels(storage, SUMMARIZER_MODEL_KEY_PREFIX);
      if (latest !== null) useLastModelStore.setState({ summarizerTargetsByProject: latest });
    }
    if (event.key === null || (typeof event.key === "string" && event.key.startsWith(MODEL_EFFORT_KEY_PREFIX))) {
      const latest = readModelEfforts(storage);
      if (latest !== null) useLastModelStore.setState({ effortByModelKey: latest });
    }
  });
}
