import { describe, expect, test } from "bun:test";
import {
  applyTaskUnread,
  EMPTY_TASK_UNREAD_SNAPSHOT,
  makeTaskUnreadKey,
  persistTaskUnreadSnapshot,
  readTaskUnreadSnapshot,
  TASK_UNREAD_STORAGE_KEY,
} from "../../src/web/lib/taskStatusIndicator.ts";
import {
  createLastBranchStore,
  LAST_BRANCH_KEY_PREFIX,
} from "../../src/web/stores/lastBranchStore.ts";
import {
  createLastModelStore,
  LAST_MODEL_KEY_PREFIX,
  MODEL_EFFORT_KEY_PREFIX,
  REVIEWER_MODEL_KEY_PREFIX,
} from "../../src/web/stores/lastModelStore.ts";
import {
  createModelFavoritesStore,
  MODEL_FAVORITE_KEY_PREFIX,
} from "../../src/web/stores/modelFavoritesStore.ts";
import {
  RUNTIME_STORAGE_KEY_PREFIX,
  scopedStorageKey,
  scopedStoragePrefix,
  type StorageLike,
} from "../../src/web/stores/storageHelpers.ts";
import {
  persistSidebarCollapsed,
  readStoredSidebarCollapsed,
  SIDEBAR_COLLAPSED_STORAGE_KEY,
} from "../../src/web/stores/uiStore.ts";

class FakeStorage implements StorageLike {
  private items = new Map<string, string>();

  get length(): number {
    return this.items.size;
  }

  key(index: number): string | null {
    return Array.from(this.items.keys())[index] ?? null;
  }

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }

  removeItem(key: string): void {
    this.items.delete(key);
  }

  keys(): string[] {
    return Array.from(this.items.keys());
  }
}

describe("M3 runtimeId-prefixed localStorage isolation", () => {
  test("isolates lastModelStore preferences between two runtimes that both have project 'demo'", () => {
    const storage = new FakeStorage();
    const store = createLastModelStore(storage);

    store.getState().setRuntimeId("rt-wsl-1111");
    store.getState().rememberModel("demo", { harness: "codex", model: "gpt-5.4", reasoningEffort: "high" });
    store.getState().rememberReviewerModel("demo", { harness: "agy", model: "gemini-2.5-pro" });
    store.getState().rememberModelEffort("codex::gpt-5.4", "xhigh");

    // Verify storage keys are runtimeId-prefixed
    expect(storage.getItem(`${scopedStoragePrefix(LAST_MODEL_KEY_PREFIX, "rt-wsl-1111")}demo`)).toBeTruthy();
    expect(storage.getItem(`${LAST_MODEL_KEY_PREFIX}demo`)).toBeNull();
    expect(storage.getItem(`${scopedStoragePrefix(MODEL_EFFORT_KEY_PREFIX, "rt-wsl-1111")}codex::gpt-5.4`)).toBe("xhigh");

    // Switch to Ubuntu runtime that ALSO has project "demo" -> starts completely clean
    store.getState().setRuntimeId("rt-ubuntu-2222");
    expect(store.getState().targetsByProject).toEqual({});
    expect(store.getState().reviewerTargetsByProject).toEqual({});
    expect(store.getState().effortByModelKey).toEqual({});

    store.getState().rememberModel("demo", { harness: "agy", model: "claude-sonnet-4-6" });
    store.getState().rememberModelEffort("codex::gpt-5.4", "low");

    // Switch back to WSL runtime -> original preferences completely intact
    store.getState().setRuntimeId("rt-wsl-1111");
    expect(store.getState().targetsByProject["demo"]).toEqual({
      harness: "codex",
      model: "gpt-5.4",
      reasoningEffort: "high",
    });
    expect(store.getState().reviewerTargetsByProject["demo"]).toEqual({
      harness: "agy",
      model: "gemini-2.5-pro",
    });
    expect(store.getState().effortByModelKey["codex::gpt-5.4"]).toBe("xhigh");

    // Switch back to Ubuntu runtime -> Ubuntu preferences intact
    store.getState().setRuntimeId("rt-ubuntu-2222");
    expect(store.getState().targetsByProject["demo"]).toEqual({
      harness: "agy",
      model: "claude-sonnet-4-6",
    });
    expect(store.getState().effortByModelKey["codex::gpt-5.4"]).toBe("low");
  });

  test("isolates lastBranchStore preferences between two runtimes with same-named project 'demo'", () => {
    const storage = new FakeStorage();
    const store = createLastBranchStore(storage, "rt-wsl-1111");

    store.getState().rememberBranch("demo", {
      branchMode: "attach",
      branch: "feat/wsl-only",
      branchSource: "local",
    });
    expect(storage.getItem(`${scopedStoragePrefix(LAST_BRANCH_KEY_PREFIX, "rt-wsl-1111")}demo`)).toBeTruthy();

    store.getState().setRuntimeId("rt-ubuntu-2222");
    expect(store.getState().selectionsByProject["demo"]).toBeUndefined();

    store.getState().rememberBranch("demo", {
      branchMode: "spawn",
      branch: "release/ubuntu",
      branchSource: "remote",
    });

    // Clearing Ubuntu's demo branch must NOT touch WSL's demo branch
    store.getState().clearRememberedBranch("demo");
    expect(store.getState().selectionsByProject["demo"]).toBeUndefined();

    store.getState().setRuntimeId("rt-wsl-1111");
    expect(store.getState().selectionsByProject["demo"]).toEqual({
      branchMode: "attach",
      branch: "feat/wsl-only",
      branchSource: "local",
    });
  });

  test("isolates modelFavoritesStore across runtimes and prevents cleared legacy favorites from resurrecting", () => {
    const storage = new FakeStorage();
    // Seed pre-upgrade legacy favorite on the origin
    storage.setItem(`${MODEL_FAVORITE_KEY_PREFIX}codex::gpt-5.4`, "1");

    const store = createModelFavoritesStore(storage);
    // Before runtimeId loads (or on legacy servers without runtimeId), reads legacy unscoped key
    expect(store.getState().favorites).toEqual(["codex::gpt-5.4"]);

    // First modern runtime claims one-time migration of legacy favorites
    store.getState().setRuntimeId("rt-wsl-1111");
    expect(store.getState().favorites).toEqual(["codex::gpt-5.4"]);
    expect(storage.getItem(`${scopedStoragePrefix(MODEL_FAVORITE_KEY_PREFIX, "rt-wsl-1111")}codex::gpt-5.4`)).toBe("1");

    // Second runtime on same origin MUST NOT inherit WSL's migrated legacy favorites!
    store.getState().setRuntimeId("rt-ubuntu-2222");
    expect(store.getState().favorites).toEqual([]);
    store.getState().toggleFavorite("agy::gemini-2.5-pro");
    expect(store.getState().favorites).toEqual(["agy::gemini-2.5-pro"]);

    // Back on WSL: unfavoriting codex::gpt-5.4 leaves 0 favorites and MUST NOT resurrect from legacy key on reload
    store.getState().setRuntimeId("rt-wsl-1111");
    store.getState().toggleFavorite("codex::gpt-5.4");
    expect(store.getState().favorites).toEqual([]);

    const reloadedWsl = createModelFavoritesStore(storage, "rt-wsl-1111");
    expect(reloadedWsl.getState().favorites).toEqual([]);

    // Legacy server fallback (runtimeId = null) still reads legacy key intact
    const legacyFallback = createModelFavoritesStore(storage, null);
    expect(legacyFallback.getState().favorites).toEqual(["codex::gpt-5.4"]);
  });

  test("migrates legacy lastModelStore once to first runtime without leaking to second runtime", () => {
    const storage = new FakeStorage();
    storage.setItem(
      `${LAST_MODEL_KEY_PREFIX}demo`,
      JSON.stringify({ harness: "codex", model: "gpt-5.4" }),
    );

    const store = createLastModelStore(storage);
    expect(store.getState().targetsByProject["demo"]).toEqual({ harness: "codex", model: "gpt-5.4" });

    store.getState().setRuntimeId("rt-wsl-1111");
    expect(store.getState().targetsByProject["demo"]).toEqual({ harness: "codex", model: "gpt-5.4" });

    // Switching to another runtime does NOT inherit legacy "demo" model
    store.getState().setRuntimeId("rt-ubuntu-2222");
    expect(store.getState().targetsByProject["demo"]).toBeUndefined();

    // Legacy server (runtimeId = null) still falls back cleanly
    store.getState().setRuntimeId(null);
    expect(store.getState().targetsByProject["demo"]).toEqual({ harness: "codex", model: "gpt-5.4" });
  });

  test("isolates sidebarCollapsed and taskUnread snapshots by runtimeId", () => {
    const storage = new FakeStorage();

    // Legacy unscoped collapsed state
    persistSidebarCollapsed({ "project:demo": true }, null, storage);
    expect(readStoredSidebarCollapsed(null, storage)).toEqual({ "project:demo": true });

    // First runtime migrates legacy once
    expect(readStoredSidebarCollapsed("rt-wsl-1111", storage)).toEqual({ "project:demo": true });
    // Second runtime does NOT inherit it
    expect(readStoredSidebarCollapsed("rt-ubuntu-2222", storage)).toEqual({});

    persistSidebarCollapsed({ "project:demo": false }, "rt-ubuntu-2222", storage);
    expect(readStoredSidebarCollapsed("rt-wsl-1111", storage)).toEqual({ "project:demo": true });
    expect(readStoredSidebarCollapsed("rt-ubuntu-2222", storage)).toEqual({ "project:demo": false });
    expect(storage.getItem(scopedStorageKey(SIDEBAR_COLLAPSED_STORAGE_KEY, "rt-ubuntu-2222"))).toBeTruthy();

    // taskUnread isolation for same demo/task-abc123 across two runtimes
    const key = makeTaskUnreadKey("demo", "task-abc123");
    const wslUnread = applyTaskUnread(EMPTY_TASK_UNREAD_SNAPSHOT, key);
    persistTaskUnreadSnapshot(wslUnread, storage, "rt-wsl-1111");

    expect(readTaskUnreadSnapshot(storage, "rt-wsl-1111").unread[key]).toBe(true);
    expect(readTaskUnreadSnapshot(storage, "rt-ubuntu-2222").unread[key]).toBeUndefined();
    expect(storage.getItem(scopedStorageKey(TASK_UNREAD_STORAGE_KEY, "rt-wsl-1111"))).toBeTruthy();
    expect(scopedStorageKey(TASK_UNREAD_STORAGE_KEY, "rt-wsl-1111").startsWith(RUNTIME_STORAGE_KEY_PREFIX)).toBe(true);
  });

  test("encodes special characters in runtimeId so key prefixes can never collide", () => {
    const keyA = scopedStoragePrefix(REVIEWER_MODEL_KEY_PREFIX, "a::b");
    const keyB = scopedStoragePrefix(REVIEWER_MODEL_KEY_PREFIX, "a");
    expect(keyA).not.toBe(keyB);
    expect(keyA).toContain("a%3A%3Ab");
    expect(scopedStoragePrefix(REVIEWER_MODEL_KEY_PREFIX, "   ")).toBe(REVIEWER_MODEL_KEY_PREFIX);
  });
});
