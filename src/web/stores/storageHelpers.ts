export interface StorageLike {
  readonly length: number;
  key: (index: number) => string | null;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Enumerates `(suffixKey, rawValue)` pairs for all keys starting with `prefix`. Returns `null` if storage throws. */
export function readPrefixedStorageEntries(
  storage: StorageLike | null,
  prefix: string,
): Array<[string, string]> | null {
  if (!storage) return [];
  try {
    const names: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const name = storage.key(i);
      if (typeof name === "string" && name.startsWith(prefix)) names.push(name);
    }
    const entries: Array<[string, string]> = [];
    for (const name of names) {
      const suffix = name.slice(prefix.length);
      if (!suffix) continue;
      const raw = storage.getItem(name);
      if (raw !== null) entries.push([suffix, raw]);
    }
    return entries;
  } catch {
    return null;
  }
}
