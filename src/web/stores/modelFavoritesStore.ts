import { create } from "zustand";

/** 收藏以“一条一个键”保存，与既有本地收藏完全兼容。 */
export const MODEL_FAVORITE_KEY_PREFIX = "mgs-model-favorite::";

interface StorageLike {
  readonly length: number;
  key: (index: number) => string | null;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export interface ModelFavoritesState {
  favorites: string[];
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

function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readModelFavorites(storage: StorageLike | null): string[] | null {
  if (!storage) return [];
  try {
    const names: string[] = [];
    const total = storage.length;
    for (let i = 0; i < total; i += 1) {
      const name = storage.key(i);
      if (typeof name === "string" && name.startsWith(MODEL_FAVORITE_KEY_PREFIX)) {
        names.push(name);
      }
    }
    const seen = new Set<string>();
    const favorites: string[] = [];
    for (const name of names) {
      const key = normalizeModelFavoriteKey(name.slice(MODEL_FAVORITE_KEY_PREFIX.length));
      if (!key || seen.has(key)) continue;
      seen.add(key);
      favorites.push(key);
    }
    return favorites.sort();
  } catch {
    return null;
  }
}

function persistModelFavorite(
  entry: string,
  favorited: boolean,
  storage: StorageLike | null = browserStorage(),
): boolean {
  const key = normalizeModelFavoriteKey(entry);
  if (!key || !storage) return false;
  try {
    if (favorited) storage.setItem(`${MODEL_FAVORITE_KEY_PREFIX}${key}`, "1");
    else storage.removeItem(`${MODEL_FAVORITE_KEY_PREFIX}${key}`);
    return true;
  } catch {
    return false;
  }
}

export function createModelFavoritesStore(storage: StorageLike | null = browserStorage()) {
  return create<ModelFavoritesState>((set, get) => ({
    favorites: readModelFavorites(storage) ?? [],
    toggleFavorite: (key) => {
      const normalized = normalizeModelFavoriteKey(key);
      if (!normalized) return;
      const current = get().favorites;
      const favorited = !current.includes(normalized);
      const persisted = persistModelFavorite(normalized, favorited, storage);
      const latest = persisted ? readModelFavorites(storage) : null;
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
    if (event.key === null || (typeof event.key === "string" && event.key.startsWith(MODEL_FAVORITE_KEY_PREFIX))) {
      const latest = readModelFavorites(browserStorage());
      if (latest !== null) useModelFavoritesStore.setState({ favorites: latest });
    }
  });
}
