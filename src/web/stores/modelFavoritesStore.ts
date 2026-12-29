import { create } from "zustand";
import {
  browserStorage,
  normalizeRuntimeStorageId,
  readRuntimeScopedPrefixedEntries,
  scopedStoragePrefix,
  type StorageLike,
} from "./storageHelpers.ts";

/** 收藏以“一条一个键”保存，与既有本地收藏完全兼容。 */
export const MODEL_FAVORITE_KEY_PREFIX = "mgs-model-favorite::";

export interface ModelFavoritesState {
  runtimeId: string | null;
  favorites: string[];
  setRuntimeId: (runtimeId: string | null) => void;
  toggleFavorite: (key: string) => void;
}

export function normalizeModelFavoriteKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  const separator = key.indexOf("::");
  if (separator <= 0) return null;
  const harness = key.slice(0, separator);
  const model = key.slice(separator + 2);
  if (!harness || !model) return null;
  return `${harness}::${model}`;
}

function readModelFavorites(storage: StorageLike | null, runtimeId: string | null): string[] | null {
  const entries = readRuntimeScopedPrefixedEntries(storage, MODEL_FAVORITE_KEY_PREFIX, runtimeId);
  if (entries === null) return null;
  const seen = new Set<string>();
  const favorites: string[] = [];
  for (const [suffix] of entries) {
    const key = normalizeModelFavoriteKey(suffix);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    favorites.push(key);
  }
  return favorites.sort();
}

function persistModelFavorite(
  entry: string,
  favorited: boolean,
  runtimeId: string | null,
  storage: StorageLike | null = browserStorage(),
): boolean {
  const key = normalizeModelFavoriteKey(entry);
  if (!key || !storage) return false;
  const storageKey = `${scopedStoragePrefix(MODEL_FAVORITE_KEY_PREFIX, runtimeId)}${key}`;
  try {
    if (favorited) storage.setItem(storageKey, "1");
    else storage.removeItem(storageKey);
    return true;
  } catch {
    return false;
  }
}

export function createModelFavoritesStore(
  storage: StorageLike | null = browserStorage(),
  initialRuntimeId: string | null = null,
) {
  const normalizedInitial = normalizeRuntimeStorageId(initialRuntimeId);
  return create<ModelFavoritesState>((set, get) => ({
    runtimeId: normalizedInitial,
    favorites: readModelFavorites(storage, normalizedInitial) ?? [],
    setRuntimeId: (nextRuntimeId) => {
      const normalized = normalizeRuntimeStorageId(nextRuntimeId);
      if (normalized === get().runtimeId) return;
      set({
        runtimeId: normalized,
        favorites: readModelFavorites(storage, normalized) ?? [],
      });
    },
    toggleFavorite: (key) => {
      const normalized = normalizeModelFavoriteKey(key);
      if (!normalized) return;
      const runtimeId = get().runtimeId;
      const current = get().favorites;
      const favorited = !current.includes(normalized);
      const persisted = persistModelFavorite(normalized, favorited, runtimeId, storage);
      const latest = persisted ? readModelFavorites(storage, runtimeId) : null;
      if (latest) {
        set({ favorites: latest });
        return;
      }
      set({
        favorites: favorited
          ? [...current, normalized]
          : current.filter((entry) => entry !== normalized),
      });
    },
  }));
}

export const useModelFavoritesStore = createModelFavoritesStore();

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    const runtimeId = useModelFavoritesStore.getState().runtimeId;
    const activePrefix = scopedStoragePrefix(MODEL_FAVORITE_KEY_PREFIX, runtimeId);
    if (event.key === null || (typeof event.key === "string" && event.key.startsWith(activePrefix))) {
      const latest = readModelFavorites(browserStorage(), runtimeId);
      if (latest !== null) useModelFavoritesStore.setState({ favorites: latest });
    }
  });
}
