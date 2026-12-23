import { useCallback, useRef, useState } from "react";

const MAX_BLOCK_STATE_ENTRIES = 240;

const blockStateCache = new Map<string, unknown>();

function touchEntry(key: string, value: unknown): void {
  if (blockStateCache.has(key)) {
    blockStateCache.delete(key);
  }
  blockStateCache.set(key, value);
  while (blockStateCache.size > MAX_BLOCK_STATE_ENTRIES) {
    const oldestKey = blockStateCache.keys().next().value;
    if (oldestKey === undefined) break;
    blockStateCache.delete(oldestKey);
  }
}

export function getMarkdownBlockState<T>(key: string): T | undefined {
  if (!blockStateCache.has(key)) return undefined;
  const val = blockStateCache.get(key) as T;
  touchEntry(key, val);
  return val;
}

export function setMarkdownBlockState<T>(key: string, value: T): void {
  touchEntry(key, value);
}

export function clearMarkdownBlockStateCache(): void {
  blockStateCache.clear();
}

/**
 * Drop-in `useState` replacement backed by an in-memory LRU map keyed by `stateKey`.
 * Preserves local widget interaction state across streaming -> settled -> persisted handoffs
 * or markdown block tree re-renders without persisting transient UI state to disk.
 */
export function usePersistedBlockState<T>(
  stateKey: string | null | undefined,
  initialValue: T | (() => T),
): [T, (next: T | ((prev: T) => T)) => void] {
  const keyRef = useRef(stateKey);
  keyRef.current = stateKey;

  const [value, setValue] = useState<T>(() => {
    if (stateKey) {
      const cached = getMarkdownBlockState<T>(stateKey);
      if (cached !== undefined) return cached;
    }
    return typeof initialValue === "function" ? (initialValue as () => T)() : initialValue;
  });

  const setPersisted = useCallback((next: T | ((prev: T) => T)) => {
    setValue((prev) => {
      const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      if (keyRef.current) {
        setMarkdownBlockState(keyRef.current, resolved);
      }
      return resolved;
    });
  }, []);

  return [value, setPersisted];
}
