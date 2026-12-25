import * as fs from "node:fs";
import * as path from "node:path";
import { MANGOSTEEN_DIR } from "../core/types.ts";

export interface ProjectWatchersController {
  ensureWatcherFor(projectRoot: string): void;
  closeWatcherFor(projectRoot: string): void;
  closeAll(): void;
}

/**
 * Shared `.mangosteen/` filesystem watcher for both Hub (`server/index.ts`) and Remote Nodes
 * (`node_runtime.ts`). Filters out high-frequency internal writes (temp files, locks, runs,
 * handoff, checks, rewind backups) and debounces task-scoped vs project-scoped notifications.
 */
export function createProjectWatchers(
  onNotify: (event: { type: "task.updated" | "project.updated"; reason: "fs"; root: string; taskId?: string; at: number }) => void,
  debounceMs = 80,
): ProjectWatchersController {
  interface PendingNotify {
    projectWide: boolean;
    taskIds: Set<string>;
    timer: ReturnType<typeof setTimeout>;
  }
  const watchers = new Map<string, fs.FSWatcher>();
  const debounces = new Map<string, PendingNotify>();

  const ensureWatcherFor = (projectRoot: string) => {
    if (watchers.has(projectRoot)) return;
    const mgsDir = path.join(projectRoot, MANGOSTEEN_DIR);
    if (!fs.existsSync(mgsDir)) return;
    try {
      const watcher = fs.watch(mgsDir, { recursive: true }, (_eventType, filename) => {
        const rel = typeof filename === "string" ? filename.replaceAll("\\", "/") : "";
        if (
          rel &&
          (rel.includes(".tmp-") ||
            rel === ".lock" ||
            rel.endsWith("/.lock") ||
            rel.includes("/runs/") ||
            rel.startsWith("runs/") ||
            rel.endsWith("/handoff.md") ||
            rel.includes("/checks/") ||
            rel.includes("/rewind-backups/"))
        ) {
          return;
        }
        const taskId = /^tasks\/(task-[A-Za-z0-9_-]+)\//.exec(rel)?.[1];
        const prev = debounces.get(projectRoot);
        const taskIds = prev ? prev.taskIds : new Set<string>();
        let projectWide = prev ? prev.projectWide : false;
        if (prev) clearTimeout(prev.timer);
        if (taskId) {
          taskIds.add(taskId);
        } else {
          projectWide = true;
        }
        const timer = setTimeout(() => {
          debounces.delete(projectRoot);
          const now = Date.now();
          if (projectWide) {
            onNotify({ type: "project.updated", reason: "fs", root: projectRoot, at: now });
          }
          for (const dirtyTaskId of taskIds) {
            onNotify({ type: "task.updated", reason: "fs", root: projectRoot, taskId: dirtyTaskId, at: now });
          }
        }, debounceMs);
        debounces.set(projectRoot, { projectWide, taskIds, timer });
      });
      watchers.set(projectRoot, watcher);
    } catch {
      // Non-fatal on unsupported filesystems.
    }
  };

  const closeWatcherFor = (projectRoot: string) => {
    const prev = debounces.get(projectRoot);
    if (prev) clearTimeout(prev.timer);
    debounces.delete(projectRoot);
    const watcher = watchers.get(projectRoot);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore.
      }
      watchers.delete(projectRoot);
    }
  };

  const closeAll = () => {
    for (const root of Array.from(watchers.keys())) {
      closeWatcherFor(root);
    }
    for (const pending of debounces.values()) clearTimeout(pending.timer);
    debounces.clear();
  };

  return { ensureWatcherFor, closeWatcherFor, closeAll };
}
