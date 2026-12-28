import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, reqJson } from "../api.ts";
import { ApiError } from "../api_error.ts";
import { denied, gatewayAuthRequired, reloadForGatewayAuth, taskPath } from "./data.ts";

export type Delta = { projectId: string; taskId: string; runId: string; text: string };

const interactions = ["pointerdown", "keydown", "input", "wheel", "click"];

export function useRemoteSync(onExpired: () => void, expiresAt: number) {
  const client = useQueryClient();
  const [status, setStatus] = useState("连接中");
  const [locked, setLocked] = useState(false);
  const onDelta = useRef<((delta: Delta) => void) | null>(null);

  useEffect(() => {
    let disposed = false;
    let ws: WebSocket | undefined;
    let attempt = 0;
    let auth: AbortController | undefined;
    let reconnect: number | undefined;
    let refresh: number | undefined;
    let expiry: number | undefined;
    let activity: AbortController | undefined;
    let lastReport = -Infinity;
    let interactive = !document.hidden && Date.now() < expiresAt;
    const changed = new Set<string>();
    const flush = () => {
      refresh = undefined;
      const paths = new Set(changed);
      changed.clear();
      void client.invalidateQueries({ predicate: q => {
        const path = String(q.queryKey[0]);
        return paths.has(path) || path.startsWith("/api/tasks?") || path === "/api/hub/attention";
      } });
    };

    // A disconnected client may still display cached messages. Lock first, then
    // check whether another tab has kept this same session alive.
    function armExpiry(ms: number) {
      window.clearTimeout(expiry);
      expiry = window.setTimeout(() => {
        hide();
        if (navigator.onLine) resume();
      }, ms);
    }

    function reportActivity(event: Event) {
      if (!interactive || !event.isTrusted || document.hidden || !navigator.onLine || activity) return;
      const at = performance.now();
      if (at - lastReport < 15_000) return;
      lastReport = at;
      const controller = new AbortController();
      activity = controller;
      const timeout = window.setTimeout(() => controller.abort(), 10_000);
      void reqJson<{ expiresInMs: number }>("/api/auth/activity", {
        method: "POST", signal: controller.signal, cache: "no-store", redirect: "error",
      }).then(result => {
        if (activity === controller && result?.expiresInMs > 0) armExpiry(result.expiresInMs);
      }).catch(error => {
        // Keep the previous deadline on network failure. Never queue or replay touches.
        if (activity !== controller) return;
        if (gatewayAuthRequired(error)) {
          reloadForGatewayAuth();
          return;
        }
        if (denied(error) || (error instanceof ApiError && error.status === 401)) onExpired();
      }).finally(() => {
        window.clearTimeout(timeout);
        if (activity === controller) activity = undefined;
      });
    }

    function stop() {
      window.clearTimeout(refresh);
      refresh = undefined;
      changed.clear();
      window.clearTimeout(reconnect);
      activity?.abort();
      activity = undefined;
      auth?.abort();
      auth = undefined;
      const old = ws;
      ws = undefined;
      old?.close();
    }

    function schedule() {
      if (disposed || document.hidden) return;
      setStatus(navigator.onLine ? "重连中" : "离线");
      if (!navigator.onLine) return;
      const delay = Math.min(15_000, 600 * 2 ** Math.min(attempt++, 5));
      reconnect = window.setTimeout(() => void connect(true), delay * (0.8 + Math.random() * 0.4));
    }

    async function connect(verify: boolean) {
      stop();
      if (disposed || document.hidden) return;
      if (verify) {
        const controller = new AbortController();
        auth = controller;
        const timeout = window.setTimeout(() => controller.abort(), 10_000);
        try {
          const state = await api.authStatus(controller.signal);
          if (auth !== controller) return;
          if (!state?.authenticated || !state.remote || (state.mode !== "read-only" && state.mode !== "controlled")) return onExpired();
          if (!state.expiresInMs || state.expiresInMs <= 0) return onExpired();
          armExpiry(state.expiresInMs);
          interactive = true;
          setLocked(false);
        } catch (error) {
          if (auth !== controller) return;
          if (gatewayAuthRequired(error)) {
            reloadForGatewayAuth();
            return;
          }
          if (denied(error) || (error instanceof ApiError && error.status === 401)) return onExpired();
          schedule();
          return;
        } finally {
          window.clearTimeout(timeout);
        }
      }
      const socket = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`);
      ws = socket;
      const started = Date.now();
      reconnect = window.setTimeout(() => socket.close(), 12_000);
      socket.onopen = () => {
        if (ws !== socket) return;
        window.clearTimeout(reconnect);
        setStatus("已连接");
        // Take authoritative snapshots after subscribing so the gap during reconnect is covered.
        void client.invalidateQueries();
      };
      socket.onmessage = ({ data }) => {
        if (ws !== socket || typeof data !== "string") return;
        let event;
        try { event = JSON.parse(data); } catch { return; }
        if (!event || typeof event.projectId !== "string") return;
        if (event.type === "run.delta" && event.kind === "text" && typeof event.text === "string" &&
            typeof event.taskId === "string" && typeof event.runId === "string") {
          onDelta.current?.(event);
          return;
        }
        if (event.type === "task.updated" && typeof event.taskId === "string") {
          changed.add(taskPath(event.projectId, event.taskId));
          changed.add(taskPath(event.projectId, event.taskId, true));
        } else if (event.type === "project.updated") {
          changed.add("/api/hub/state");
        } else return;
        refresh ??= window.setTimeout(flush, 180);
      };
      socket.onclose = () => {
        if (ws !== socket) return;
        ws = undefined;
        window.clearTimeout(reconnect);
        if (Date.now() - started > 10_000) attempt = 0;
        schedule();
      };
    }

    const resume = () => {
      if (document.hidden) return;
      setStatus("重连中");
      void connect(true);
    };
    const hide = () => {
      interactive = false;
      window.clearTimeout(expiry);
      stop();
      setLocked(true);
      void client.cancelQueries();
    };
    const visibility = () => document.hidden ? hide() : resume();
    const offline = () => { interactive = false; stop(); setStatus("离线"); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    if (interactive) {
      armExpiry(expiresAt - Date.now());
      void connect(false);
    } else {
      hide();
      resume();
    }
    for (const type of interactions) document.addEventListener(type, reportActivity, { capture: true, passive: true });
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", restore);
    window.addEventListener("online", resume);
    window.addEventListener("offline", offline);
    return () => {
      disposed = true;
      window.clearTimeout(expiry);
      for (const type of interactions) document.removeEventListener(type, reportActivity, true);
      stop();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("online", resume);
      window.removeEventListener("offline", offline);
    };
  }, [client, onExpired, expiresAt]);

  return { status, locked, onDelta };
}
