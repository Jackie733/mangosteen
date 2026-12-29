import type { AgentAction, PendingElicitationItem } from "../../core/types.ts";
import {
  focusDesktopTask,
  getCachedDesktopInfo,
  isDesktopApp,
  sendDesktopNotification,
  shouldSuppressWebDesktopNotifications,
} from "./desktopBridge.ts";
import { buildTaskRouteUrl } from "./taskRoute.ts";

export interface DesktopNotificationPayload {
  title: string;
  body: string;
  tag: string;
  projectId: string | null;
  taskId: string;
}

export interface RunEndedNoticeInput {
  projectId: string | null;
  taskId: string;
  taskTitle?: string;
  runId: string;
  action?: AgentAction;
  status?: string;
  error?: string;
}

function actionDisplayLabel(action?: AgentAction): string {
  switch (action) {
    case "plan":
      return "规划";
    case "review":
      return "异构审查";
    case "heal":
      return "自动修复";
    case "summarize":
      return "摘要生成";
    default:
      return "任务执行";
  }
}

export function buildRunEndedNotification(input: RunEndedNoticeInput): DesktopNotificationPayload | null {
  if (input.action === "summarize") return null;
  if (input.status === "cancelled") return null;
  const label = actionDisplayLabel(input.action);
  const subject = input.taskTitle ? `「${input.taskTitle}」` : input.taskId;
  if (input.status === "failed") {
    return {
      title: `Mangosteen · ${label}失败`,
      body: input.error ? `${subject}：${input.error}` : `${subject} 运行失败，请查看详情`,
      tag: `mgs-run-${input.runId}`,
      projectId: input.projectId,
      taskId: input.taskId,
    };
  }
  return {
    title: `Mangosteen · ${label}已完成`,
    body: `${subject} 已完成，等待你查看或继续下一步`,
    tag: `mgs-run-${input.runId}`,
    projectId: input.projectId,
    taskId: input.taskId,
  };
}

export function buildElicitationNotification(
  item: PendingElicitationItem,
  taskTitle?: string,
): DesktopNotificationPayload {
  const subject = taskTitle ? `「${taskTitle}」` : item.taskId;
  return {
    title: "Mangosteen · 需要你确认信息",
    body: `${subject}：${item.message}`,
    tag: `mgs-elicitation-${item.elicitationId}`,
    projectId: item.projectId ?? null,
    taskId: item.taskId,
  };
}

export function buildAttentionNotification(input: {
  kind: string;
  projectId: string | null;
  taskId: string;
  taskTitle?: string;
  title: string;
  body: string;
  at: number;
}): DesktopNotificationPayload | null {
  // Elicitations already fire dedicated elicitation.pending notifications.
  if (input.kind === "elicitation") return null;
  const subject = input.taskTitle ? `「${input.taskTitle}」` : input.taskId;
  return {
    title: input.title,
    body: input.body ? `${subject}：${input.body}` : subject,
    tag: `mgs-attention-${input.kind}-${input.taskId}-${Math.floor(input.at / 5000)}`,
    projectId: input.projectId,
    taskId: input.taskId,
  };
}

export function canDeliverDesktopNotification(options: {
  enabled: boolean;
  hidden: boolean;
  permission: NotificationPermission | "unsupported";
}): boolean {
  return options.enabled && options.hidden && options.permission === "granted";
}

export function getBrowserNotificationPermission(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  return Notification.permission;
}

export function deliverDesktopNotification(
  payload: DesktopNotificationPayload,
  options: {
    enabled: boolean;
    onSelectTask: (taskId: string, projectId: string | null) => void;
  },
): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") return false;
  if (isDesktopApp()) {
    if (!options.enabled || !document.hidden) return false;
    // In M4 multi-connection workspace mode, per-profile native Rust watchers own OS notifications
    // with device names so detail views do not fire duplicate notifications.
    if (shouldSuppressWebDesktopNotifications(getCachedDesktopInfo())) return false;
    // task.attention is already dispatched natively by the Rust background Hub watcher
    // (which mirrors uiStore.desktopNotifications via desktop_set_notifications_enabled).
    if (payload.tag.startsWith("mgs-attention-")) return false;
    const permission = getBrowserNotificationPermission();
    if (permission === "granted") {
      try {
        const notice = new Notification(payload.title, {
          body: payload.body,
          tag: payload.tag,
        });
        notice.onclick = () => {
          void focusDesktopTask(payload.projectId, payload.taskId);
          options.onSelectTask(payload.taskId, payload.projectId);
          notice.close();
        };
        return true;
      } catch {
        // Fall back to Rust native OS notification below.
      }
    }
    void sendDesktopNotification(payload.title, payload.body);
    return true;
  }
  const permission = getBrowserNotificationPermission();
  if (!canDeliverDesktopNotification({ enabled: options.enabled, hidden: document.hidden, permission })) {
    return false;
  }

  const deliverViaBrowserConstructor = (): boolean => {
    try {
      const notice = new Notification(payload.title, {
        body: payload.body,
        tag: payload.tag,
      });
      notice.onclick = () => {
        window.focus();
        options.onSelectTask(payload.taskId, payload.projectId);
        notice.close();
      };
      return true;
    } catch {
      return false;
    }
  };

  if (
    window.isSecureContext &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    navigator.serviceWorker
  ) {
    const taskUrl = buildTaskRouteUrl(`${window.location.origin}/`, {
      projectId: payload.projectId,
      taskId: payload.taskId,
    });
    const showViaServiceWorker = (registration: ServiceWorkerRegistration) =>
      registration.showNotification(payload.title, {
        body: payload.body,
        tag: payload.tag,
        icon: "/brand/icon-192.png",
        data: {
          url: taskUrl,
          projectId: payload.projectId,
          taskId: payload.taskId,
        },
      });

    if (typeof navigator.serviceWorker.getRegistration === "function") {
      void navigator.serviceWorker
        .getRegistration()
        .then(async (reg) => {
          if (reg?.active) {
            const readyReg = (await navigator.serviceWorker.ready) ?? reg;
            await showViaServiceWorker(readyReg);
            return;
          }
          deliverViaBrowserConstructor();
        })
        .catch(() => {
          deliverViaBrowserConstructor();
        });
      return true;
    }

    if (navigator.serviceWorker.controller && navigator.serviceWorker.ready) {
      void navigator.serviceWorker.ready
        .then((reg) => showViaServiceWorker(reg))
        .catch(() => {
          deliverViaBrowserConstructor();
        });
      return true;
    }
  }

  return deliverViaBrowserConstructor();
}
