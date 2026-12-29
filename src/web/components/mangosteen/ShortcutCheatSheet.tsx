import { useEffect, useRef, useState } from "react";
import { Keyboard } from "lucide-react";
import { DISMISS_PRIORITY, useDismissibleLayer } from "../../lib/dismissibleLayer.ts";
import {
  hasOpenFloatingPopup,
  hasOpenModalDialog,
  resolveSafeDialogFinalFocus,
} from "../../lib/focusTrap.ts";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Kbd, KbdGroup } from "../ui/kbd.tsx";

export interface ShortcutItem {
  keys: string[];
  label: string;
}

export interface ShortcutGroup {
  id: string;
  title: string;
  items: ShortcutItem[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    id: "navigation",
    title: "导航与分诊",
    items: [
      { keys: ["⌘", "K"], label: "全局搜索" },
      { keys: ["⌘", "⇧", "I"], label: "统一收件箱" },
      { keys: ["⌘", "⇧", "J"], label: "快速待处理队列" },
      { keys: ["⌘", "B"], label: "折叠/展开侧栏" },
      { keys: ["⌘", "."], label: "切换检查器" },
    ],
  },
  {
    id: "conversation",
    title: "对话与输入",
    items: [
      { keys: ["Enter"], label: "发送（移动端换行）" },
      { keys: ["⇧", "Enter"], label: "换行" },
      { keys: ["⇧", "Tab"], label: "计划模式" },
      { keys: ["⌘", "/"], label: "切换模型" },
      { keys: ["⌘", "Enter"], label: "介入 Steer" },
      { keys: ["Esc × 2"], label: "停止运行中任务" },
    ],
  },
  {
    id: "review",
    title: "审查与帮助",
    items: [
      { keys: ["Esc"], label: "退出全屏审查 / 关闭浮层" },
      { keys: ["⌘", "⇧", "/"], label: "或 ? 打开快捷键速查表" },
    ],
  },
];

export interface ShortcutTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => Element | null;
}

export interface ShortcutKeyEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  target?: EventTarget | ShortcutTargetLike | null;
}

export function isEditableShortcutTarget(
  target: EventTarget | ShortcutTargetLike | null | undefined,
): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as ShortcutTargetLike;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (el.isContentEditable === true) {
    return true;
  }
  const contentEditable = typeof el.getAttribute === "function" ? el.getAttribute("contenteditable") : null;
  if (contentEditable === "" || contentEditable === "true" || contentEditable === "plaintext-only") {
    return true;
  }
  if (typeof el.closest === "function") {
    if (
      el.closest(
        '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], .xterm',
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Matches `⌘⇧/` (`Meta+Shift+/` or `Ctrl+Shift+/`) everywhere, or single-key `?`
 * ONLY when focus is outside editable controls and no modifier key (Meta/Ctrl/Alt) is pressed.
 * Never steals `⌘/` (`Meta+/` or `Ctrl+/`) from ComposerModelEffortPicker.
 */
export function isShortcutCheatSheetTrigger(event: ShortcutKeyEventLike): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat) return false;

  const hasMod = event.metaKey || event.ctrlKey;
  if (hasMod) {
    // Strictly require Shift so ⌘/ (without Shift) stays owned by ComposerModelEffortPicker.
    if (!event.shiftKey || event.altKey) return false;
    return event.code === "Slash" || event.key === "?" || event.key === "/";
  }

  if (event.altKey) return false;
  if (event.key !== "?") return false;
  return !isEditableShortcutTarget(event.target);
}

export function ShortcutCheatSheet() {
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useDismissibleLayer(open, DISMISS_PRIORITY.CHEAT_SHEET, () => {
    setOpen(false);
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isShortcutCheatSheetTrigger(event)) return;

      const isSingleQuestionMark = !(event.metaKey || event.ctrlKey);
      if (!openRef.current && isSingleQuestionMark && (hasOpenModalDialog() || hasOpenFloatingPopup())) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      if (!openRef.current) {
        returnFocusRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setOpen(true);
      } else {
        setOpen(false);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPopup
        data-testid="shortcut-cheat-sheet-dialog"
        className="max-w-2xl"
        finalFocus={() => resolveSafeDialogFinalFocus(returnFocusRef.current)}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-lg font-semibold">
            <Keyboard aria-hidden="true" className="size-4 text-brand" />
            <span>键盘快捷键</span>
          </DialogTitle>
        </DialogHeader>

        <DialogPanel className="space-y-4">
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            {SHORTCUT_GROUPS.map((group) => (
              <section
                key={group.id}
                data-testid={`shortcut-group-${group.id}`}
                className={group.id === "review" ? "sm:col-span-2" : undefined}
              >
                <h3 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground">
                  {group.title}
                </h3>
                <dl className="divide-y divide-border/60 rounded-lg border border-border/80 bg-[var(--surface-sunken)]">
                  {group.items.map((item) => (
                    <div
                      key={`${group.id}-${item.label}`}
                      className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                    >
                      <dt className="min-w-0 text-foreground">{item.label}</dt>
                      <dd className="shrink-0">
                        <KbdGroup>
                          {item.keys.map((key) => (
                            <Kbd key={key}>{key}</Kbd>
                          ))}
                        </KbdGroup>
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            ))}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
