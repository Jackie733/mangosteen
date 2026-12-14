import { create } from "zustand";
import { HARNESS_IDS, REASONING_EFFORTS, type ModelTarget } from "../../core/types.ts";

/** 按项目记住 Composer 上次显式选择的模型，仅保存在本地浏览器。 */
export const LAST_MODEL_KEY_PREFIX = "mgs-composer-last-model::";
/** 按项目记住右侧手动代码审查上次选择的模型，仅保存在本地浏览器。 */
export const REVIEWER_MODEL_KEY_PREFIX = "mgs-reviewer-last-model::";
/** 按项目记住交付弹窗上次选择的交付总结模型，仅保存在本地浏览器。 */
export const SUMMARIZER_MODEL_KEY_PREFIX = "mgs-summarizer-last-model::";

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
  rememberModel: (projectKey: string, target: ModelTarget) => void;
  rememberReviewerModel: (projectKey: string, target: ModelTarget) => void;
  rememberSummarizerModel: (projectKey: string, target: ModelTarget) => void;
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
    rememberModel: rememberScoped(LAST_MODEL_KEY_PREFIX, "targetsByProject", set, get),
    rememberReviewerModel: rememberScoped(REVIEWER_MODEL_KEY_PREFIX, "reviewerTargetsByProject", set, get),
    rememberSummarizerModel: rememberScoped(SUMMARIZER_MODEL_KEY_PREFIX, "summarizerTargetsByProject", set, get),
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
  });
}
