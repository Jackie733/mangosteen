import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  __resetDismissibleLayersForTest,
  DISMISS_PRIORITY,
  getActiveDismissibleLayerCount,
  handleDismissibleEscapeEvent,
  hasActiveDismissibleLayer,
  registerDismissibleLayer,
} from "../../src/web/lib/dismissibleLayer.ts";
import {
  createEscapeInterruptController,
  ESCAPE_INTERRUPT_WINDOW_MS,
  shouldHandleEscapeInterrupt,
} from "../../src/web/lib/escapeInterrupt.ts";
import {
  buildScrubbedShareTargetUrl,
  composeSharedSnippet,
  newTaskDraftKey,
  parseShareTargetSearch,
  scrubShareTargetParams,
} from "../../src/web/lib/shareTarget.ts";
import {
  isEditableShortcutTarget,
  isShortcutCheatSheetTrigger,
  SHORTCUT_GROUPS,
} from "../../src/web/components/mangosteen/ShortcutCheatSheet.tsx";

afterEach(() => {
  __resetDismissibleLayersForTest();
});

function makeEscapeEvent(overrides: Record<string, unknown> = {}) {
  let prevented = false;
  let stopped = false;
  const event = {
    key: "Escape",
    defaultPrevented: false,
    isComposing: false,
    repeat: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    target: null,
    preventDefault() {
      prevented = true;
      event.defaultPrevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
    ...overrides,
  };
  return {
    event,
    isPrevented: () => prevented,
    isStopped: () => stopped,
  };
}

describe("DismissibleLayer priority Escape stack", () => {
  test("tracks active layers accurately via hasActiveDismissibleLayer()", () => {
    expect(hasActiveDismissibleLayer()).toBe(false);
    expect(getActiveDismissibleLayerCount()).toBe(0);

    const unregisterDrawer = registerDismissibleLayer(DISMISS_PRIORITY.DRAWER, () => {});
    expect(hasActiveDismissibleLayer()).toBe(true);
    expect(getActiveDismissibleLayerCount()).toBe(1);

    const unregisterDialog = registerDismissibleLayer(DISMISS_PRIORITY.DIALOG, () => {});
    expect(getActiveDismissibleLayerCount()).toBe(2);

    unregisterDrawer();
    expect(hasActiveDismissibleLayer()).toBe(true);
    expect(getActiveDismissibleLayerCount()).toBe(1);

    // Calling unregister twice is idempotent
    unregisterDrawer();
    expect(getActiveDismissibleLayerCount()).toBe(1);

    unregisterDialog();
    expect(hasActiveDismissibleLayer()).toBe(false);
    expect(getActiveDismissibleLayerCount()).toBe(0);
  });

  test("dismisses highest semantic priority first and stops after one layer per Escape", () => {
    const order: string[] = [];
    const unregDrawer = registerDismissibleLayer(DISMISS_PRIORITY.DRAWER, () => {
      order.push("drawer");
      unregDrawer();
    });
    const unregPopover = registerDismissibleLayer(DISMISS_PRIORITY.POPOVER, () => {
      order.push("popover");
      unregPopover();
    });
    const unregFullscreen = registerDismissibleLayer(DISMISS_PRIORITY.FULLSCREEN, () => {
      order.push("fullscreen");
      unregFullscreen();
    });
    const unregDialog = registerDismissibleLayer(DISMISS_PRIORITY.DIALOG, () => {
      order.push("dialog");
      unregDialog();
    });
    const unregCheatSheet = registerDismissibleLayer(DISMISS_PRIORITY.CHEAT_SHEET, () => {
      order.push("cheat-sheet");
      unregCheatSheet();
    });

    for (const expected of ["cheat-sheet", "fullscreen", "dialog", "popover", "drawer"]) {
      const { event, isPrevented, isStopped } = makeEscapeEvent();
      expect(handleDismissibleEscapeEvent(event)).toBe(true);
      expect(isPrevented()).toBe(true);
      expect(isStopped()).toBe(true);
      expect(order[order.length - 1]).toBe(expected);
    }

    expect(order).toEqual(["cheat-sheet", "fullscreen", "dialog", "popover", "drawer"]);
    expect(hasActiveDismissibleLayer()).toBe(false);
  });

  test("breaks same-priority ties in LIFO order", () => {
    const dismissed: string[] = [];
    const unregFirst = registerDismissibleLayer(DISMISS_PRIORITY.DIALOG, () => {
      dismissed.push("first");
      unregFirst();
    });
    const unregSecond = registerDismissibleLayer(DISMISS_PRIORITY.DIALOG, () => {
      dismissed.push("second");
      unregSecond();
    });

    expect(handleDismissibleEscapeEvent(makeEscapeEvent().event)).toBe(true);
    expect(dismissed).toEqual(["second"]);
    expect(handleDismissibleEscapeEvent(makeEscapeEvent().event)).toBe(true);
    expect(dismissed).toEqual(["second", "first"]);
  });

  test("ignores IME composing, defaultPrevented, repeat, non-Escape keys, and respects canDismiss", () => {
    const dismissed: string[] = [];
    const unregBlocked = registerDismissibleLayer(
      DISMISS_PRIORITY.FULLSCREEN,
      () => {
        dismissed.push("blocked");
      },
      { canDismiss: () => false },
    );
    const unregFallback = registerDismissibleLayer(DISMISS_PRIORITY.DIALOG, () => {
      dismissed.push("fallback");
    });

    expect(handleDismissibleEscapeEvent(makeEscapeEvent({ key: "Enter" }).event)).toBe(false);
    expect(handleDismissibleEscapeEvent(makeEscapeEvent({ isComposing: true }).event)).toBe(false);
    expect(handleDismissibleEscapeEvent(makeEscapeEvent({ keyCode: 229 }).event)).toBe(false);
    expect(handleDismissibleEscapeEvent(makeEscapeEvent({ defaultPrevented: true }).event)).toBe(false);
    expect(handleDismissibleEscapeEvent(makeEscapeEvent({ repeat: true }).event)).toBe(false);
    expect(dismissed).toEqual([]);

    // canDismiss=false skips blocked layer and falls through to dialog
    expect(handleDismissibleEscapeEvent(makeEscapeEvent().event)).toBe(true);
    expect(dismissed).toEqual(["fallback"]);

    unregBlocked();
    unregFallback();
  });
});

describe("Double-Esc Interrupt Guard", () => {
  test("arms on 1st Esc (1800ms window) and interrupts on 2nd Esc within window", () => {
    let firstPresses = 0;
    let interrupts = 0;
    let scheduledMs: number | null = null as number | null;
    let scheduledCb: (() => void) | null = null;
    let cleared = 0;

    const controller = createEscapeInterruptController({
      onFirstPress: () => {
        firstPresses += 1;
      },
      onInterrupt: () => {
        interrupts += 1;
      },
      setTimeoutFn: (fn, ms) => {
        scheduledCb = fn;
        scheduledMs = ms;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {
        cleared += 1;
        scheduledCb = null;
      },
    });

    expect(controller.isArmed()).toBe(false);
    expect(controller.handleEscape()).toBe("armed");
    expect(controller.isArmed()).toBe(true);
    expect(scheduledMs).toBe(ESCAPE_INTERRUPT_WINDOW_MS);
    expect(ESCAPE_INTERRUPT_WINDOW_MS).toBe(1800);
    expect(firstPresses).toBe(1);
    expect(interrupts).toBe(0);

    // 2nd Esc within window triggers interrupt and disarms
    expect(controller.handleEscape()).toBe("interrupted");
    expect(controller.isArmed()).toBe(false);
    expect(cleared).toBe(1);
    expect(interrupts).toBe(1);
    expect(scheduledCb).toBeNull();
  });

  test("disarms cleanly after 1800ms timeout expiry so next Esc re-arms instead of interrupting", () => {
    let firstPresses = 0;
    let interrupts = 0;
    let scheduledCb: (() => void) | null = null;

    const controller = createEscapeInterruptController({
      onFirstPress: () => {
        firstPresses += 1;
      },
      onInterrupt: () => {
        interrupts += 1;
      },
      setTimeoutFn: (fn) => {
        scheduledCb = fn;
        return 42 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {
        scheduledCb = null;
      },
    });

    expect(controller.handleEscape()).toBe("armed");
    expect(controller.isArmed()).toBe(true);
    expect(firstPresses).toBe(1);

    // Simulate 1800ms timeout firing
    scheduledCb!();
    expect(controller.isArmed()).toBe(false);

    // Next Esc re-arms instead of interrupting
    expect(controller.handleEscape()).toBe("armed");
    expect(firstPresses).toBe(2);
    expect(interrupts).toBe(0);

    // Reset (e.g. active becomes false) disarms cleanly
    controller.reset();
    expect(controller.isArmed()).toBe(false);
    expect(scheduledCb).toBeNull();
  });

  test("shouldHandleEscapeInterrupt respects active dismissible layers, IME, modifiers, and defaultPrevented", () => {
    expect(shouldHandleEscapeInterrupt(makeEscapeEvent().event)).toBe(true);
    expect(shouldHandleEscapeInterrupt(makeEscapeEvent({ key: "a" }).event)).toBe(false);
    expect(shouldHandleEscapeInterrupt(makeEscapeEvent({ isComposing: true }).event)).toBe(false);
    expect(shouldHandleEscapeInterrupt(makeEscapeEvent({ defaultPrevented: true }).event)).toBe(false);
    expect(shouldHandleEscapeInterrupt(makeEscapeEvent({ shiftKey: true }).event)).toBe(false);
    expect(shouldHandleEscapeInterrupt(makeEscapeEvent({ metaKey: true }).event)).toBe(false);

    const unregister = registerDismissibleLayer(DISMISS_PRIORITY.FULLSCREEN, () => {});
    expect(shouldHandleEscapeInterrupt(makeEscapeEvent().event)).toBe(false);
    unregister();
    expect(shouldHandleEscapeInterrupt(makeEscapeEvent().event)).toBe(true);
  });
});

describe("ShortcutCheatSheet trigger discipline", () => {
  test("matches Cmd+Shift+/ and Ctrl+Shift+/ everywhere, and ? only outside editable controls", () => {
    const textareaTarget = { tagName: "TEXTAREA", isContentEditable: false };
    const inputTarget = { tagName: "INPUT", isContentEditable: false };
    const selectTarget = { tagName: "SELECT", isContentEditable: false };
    const editableDiv = { tagName: "DIV", isContentEditable: true };
    const plainDiv = { tagName: "DIV", isContentEditable: false };

    expect(isEditableShortcutTarget(textareaTarget)).toBe(true);
    expect(isEditableShortcutTarget(inputTarget)).toBe(true);
    expect(isEditableShortcutTarget(selectTarget)).toBe(true);
    expect(isEditableShortcutTarget(editableDiv)).toBe(true);
    expect(isEditableShortcutTarget(plainDiv)).toBe(false);

    // Single-key ? outside inputs opens cheat sheet (US keyboard sends shiftKey=true for '?')
    expect(
      isShortcutCheatSheetTrigger({
        key: "?",
        code: "Slash",
        metaKey: false,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        target: plainDiv,
      }),
    ).toBe(true);

    // Single-key ? inside inputs / textarea / select / contentEditable MUST NOT trigger
    for (const target of [textareaTarget, inputTarget, selectTarget, editableDiv]) {
      expect(
        isShortcutCheatSheetTrigger({
          key: "?",
          code: "Slash",
          metaKey: false,
          ctrlKey: false,
          shiftKey: true,
          altKey: false,
          target,
        }),
      ).toBe(false);
    }

    // Cmd+Shift+/ and Ctrl+Shift+/ trigger even from composer textarea
    expect(
      isShortcutCheatSheetTrigger({
        key: "?",
        code: "Slash",
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        target: textareaTarget,
      }),
    ).toBe(true);
    expect(
      isShortcutCheatSheetTrigger({
        key: "/",
        code: "Slash",
        metaKey: false,
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        target: textareaTarget,
      }),
    ).toBe(true);

    // CRITICAL: Cmd+/ and Ctrl+/ (without Shift) MUST NEVER be stolen from ComposerModelEffortPicker
    expect(
      isShortcutCheatSheetTrigger({
        key: "/",
        code: "Slash",
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: textareaTarget,
      }),
    ).toBe(false);
    expect(
      isShortcutCheatSheetTrigger({
        key: "/",
        code: "Slash",
        metaKey: false,
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        target: plainDiv,
      }),
    ).toBe(false);

    // Verify all 3 documented shortcut groups exist
    expect(SHORTCUT_GROUPS.map((g) => g.title)).toEqual([
      "导航与分诊",
      "对话与输入",
      "审查与帮助",
    ]);
  });
});

describe("PWA share_target & manifest shortcuts parser and URL scrubbing", () => {
  test("composes shared snippet and deduplicates url when text already contains url", () => {
    expect(
      composeSharedSnippet({
        title: "Bug Report",
        text: "Investigate https://example.com/issue/42 please",
        url: "https://example.com/issue/42",
      }),
    ).toBe("Bug Report\n\nInvestigate https://example.com/issue/42 please");

    expect(
      composeSharedSnippet({
        title: "Design Doc",
        text: "Review section 3",
        url: "https://example.com/doc",
      }),
    ).toBe("Design Doc\n\nReview section 3\n\nhttps://example.com/doc");

    // Duplicate title === text is collapsed
    expect(
      composeSharedSnippet({
        title: "https://example.com/only",
        text: "https://example.com/only",
        url: "https://example.com/only",
      }),
    ).toBe("https://example.com/only");
  });

  test("parses share_target, action=new, action=inbox, and view=inbox query strings", () => {
    expect(parseShareTargetSearch("?title=Hello&text=World&url=https%3A%2F%2Fa.test")).toEqual({
      kind: "share",
      snippet: "Hello\n\nWorld\n\nhttps://a.test",
      title: "Hello",
      text: "World",
      url: "https://a.test",
    });

    expect(parseShareTargetSearch("?action=new")).toEqual({ kind: "new" });
    expect(parseShareTargetSearch("?action=inbox")).toEqual({ kind: "inbox" });
    expect(parseShareTargetSearch("?view=inbox")).toEqual({ kind: "inbox" });
    expect(parseShareTargetSearch("?project=proj-1&task=task-abc123")).toBeNull();
    expect(parseShareTargetSearch("")).toBeNull();
  });

  test("scrubs share_target and shortcut params while preserving project/task/hash", () => {
    expect(
      buildScrubbedShareTargetUrl(
        "https://mgs.local/?title=T&text=Body&url=https%3A%2F%2Fx.dev&project=p1#top",
      ),
    ).toBe("/?project=p1#top");

    expect(buildScrubbedShareTargetUrl("https://mgs.local/?action=new")).toBe("/");
    expect(buildScrubbedShareTargetUrl("https://mgs.local/?action=inbox&project=p1")).toBe("/?project=p1");
    expect(buildScrubbedShareTargetUrl("https://mgs.local/?view=inbox")).toBe("/");
    expect(newTaskDraftKey("proj-1")).toBe("__new__:proj-1");
    expect(newTaskDraftKey(null)).toBe("__new__:__local__");
  });

  test("scrubShareTargetParams invokes history.replaceState once when params are present", () => {
    const originalWindow = globalThis.window;
    const calls: Array<{ state: unknown; title: string; url: string }> = [];
    try {
      (globalThis as Record<string, unknown>).window = {
        location: {
          href: "https://mgs.local/?title=Bug&url=https%3A%2F%2Fexample.com&project=p1",
          pathname: "/",
          search: "?title=Bug&url=https%3A%2F%2Fexample.com&project=p1",
          hash: "",
        },
        history: {
          state: { idx: 1 },
          replaceState(state: unknown, title: string, url: string) {
            calls.push({ state, title, url });
          },
        },
      };

      expect(scrubShareTargetParams()).toBe(true);
      expect(calls).toEqual([{ state: { idx: 1 }, title: "", url: "/?project=p1" }]);
    } finally {
      (globalThis as Record<string, unknown>).window = originalWindow;
    }
  });
});

describe("Motion grammar tokens in base.css", () => {
  test("defines --ease-spring and --motion-scale with prefers-reduced-motion override", () => {
    const baseCss = fs.readFileSync(
      path.resolve(import.meta.dir, "../../src/web/styles/base.css"),
      "utf8",
    );
    expect(baseCss).toContain("--ease-spring: linear(");
    expect(baseCss).toContain("--motion-scale: 1;");
    const scaleBaseIdx = baseCss.indexOf("--motion-scale: 1;");
    const scaleReducedIdx = baseCss.indexOf("--motion-scale: 0;");
    expect(scaleBaseIdx).toBeGreaterThan(-1);
    expect(scaleReducedIdx).toBeGreaterThan(scaleBaseIdx);
  });
});
