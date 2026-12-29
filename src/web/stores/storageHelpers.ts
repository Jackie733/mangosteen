export interface StorageLike {
  readonly length: number;
  key: (index: number) => string | null;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export const RUNTIME_STORAGE_KEY_PREFIX = "mgs-rt::";
export const RUNTIME_MIGRATION_KEY_PREFIX = "mgs-rt-migrated::";

export function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function normalizeRuntimeStorageId(runtimeId: string | null | undefined): string | null {
  if (typeof runtimeId !== "string") return null;
  const trimmed = runtimeId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function scopedStorageKey(baseKey: string, runtimeId?: string | null): string {
  const normalized = normalizeRuntimeStorageId(runtimeId);
  if (!normalized) return baseKey;
  return `${RUNTIME_STORAGE_KEY_PREFIX}${encodeURIComponent(normalized)}::${baseKey}`;
}

export function scopedStoragePrefix(basePrefix: string, runtimeId?: string | null): string {
  return scopedStorageKey(basePrefix, runtimeId);
}

function legacyMigrationOwnerKey(baseKeyOrPrefix: string): string {
  return `${RUNTIME_MIGRATION_KEY_PREFIX}${baseKeyOrPrefix}`;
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

/**
 * Reads `(suffixKey, rawValue)` pairs under `basePrefix` scoped by `runtimeId`.
 * - When `runtimeId` is unknown/absent (legacy server or before hub state loads), reads unscoped legacy keys.
 * - When `runtimeId` is known, reads only `mgs-rt::<encodedRuntimeId>::<basePrefix>*`.
 * - Performs a one-time migration of existing unscoped legacy keys into the first claiming runtime,
 *   recording an ownership marker so switching to a second runtime on the same origin never inherits them.
 */
export function readRuntimeScopedPrefixedEntries(
  storage: StorageLike | null,
  basePrefix: string,
  runtimeId?: string | null,
): Array<[string, string]> | null {
  const normalized = normalizeRuntimeStorageId(runtimeId);
  if (!normalized) {
    return readPrefixedStorageEntries(storage, basePrefix);
  }
  const scopedPrefix = scopedStoragePrefix(basePrefix, normalized);
  const scopedEntries = readPrefixedStorageEntries(storage, scopedPrefix);
  if (scopedEntries === null) return null;
  if (scopedEntries.length > 0 || !storage) return scopedEntries;

  const ownerKey = legacyMigrationOwnerKey(basePrefix);
  try {
    if (storage.getItem(ownerKey) !== null) return scopedEntries;
    const legacyEntries = readPrefixedStorageEntries(storage, basePrefix);
    if (!legacyEntries || legacyEntries.length === 0) return scopedEntries;
    for (const [suffix, raw] of legacyEntries) {
      storage.setItem(`${scopedPrefix}${suffix}`, raw);
    }
    storage.setItem(ownerKey, normalized);
    return legacyEntries;
  } catch {
    return scopedEntries;
  }
}

export function readRuntimeScopedItem(
  storage: Pick<StorageLike, "getItem"> | null,
  baseKey: string,
  runtimeId?: string | null,
): string | null {
  if (!storage) return null;
  const normalized = normalizeRuntimeStorageId(runtimeId);
  try {
    if (!normalized) {
      return storage.getItem(baseKey);
    }
    const scopedKey = scopedStorageKey(baseKey, normalized);
    const scopedRaw = storage.getItem(scopedKey);
    if (scopedRaw !== null) return scopedRaw;

    const ownerKey = legacyMigrationOwnerKey(baseKey);
    if (storage.getItem(ownerKey) !== null) return null;

    const legacyRaw = storage.getItem(baseKey);
    if (legacyRaw === null) return null;

    if ("setItem" in storage && typeof (storage as Partial<StorageLike>).setItem === "function") {
      try {
        (storage as Pick<StorageLike, "setItem">).setItem(scopedKey, legacyRaw);
        (storage as Pick<StorageLike, "setItem">).setItem(ownerKey, normalized);
      } catch {
        // Ignore quota / read-only storage errors during best-effort migration.
      }
    }
    return legacyRaw;
  } catch {
    return null;
  }
}

export function writeRuntimeScopedItem(
  storage: Pick<StorageLike, "setItem"> | null,
  baseKey: string,
  value: string,
  runtimeId?: string | null,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(scopedStorageKey(baseKey, runtimeId), value);
    return true;
  } catch {
    return false;
  }
}
