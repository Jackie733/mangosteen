import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CLIPBOARD_WRITE_TIMEOUT_MS, copyTextToClipboard } from "../../src/web/lib/clipboard.ts";

interface MockTextarea {
  tagName: string;
  value: string;
  readOnly: boolean;
  style: { cssText: string };
  focusCalls: Array<FocusOptions | undefined>;
  selected: boolean;
  selectionRange: [number, number] | null;
  removed: boolean;
  focus(options?: FocusOptions): void;
  select(): void;
  setSelectionRange(start: number, end: number): void;
  remove(): void;
}

interface MockFocusableElement {
  focusCalls: Array<FocusOptions | undefined>;
  closest(selector: string): null;
  focus(options?: FocusOptions): void;
}

const origDocument = globalThis.document;
const origNavigator = globalThis.navigator;
const origHTMLElement = globalThis.HTMLElement;

function installMockDom(options?: {
  writeText?: (text: string) => Promise<void>;
  execCommandImpl?: (cmd: string) => boolean;
}) {
  const appended: MockTextarea[] = [];
  const execCommands: string[] = [];

  class FakeHTMLElement implements MockFocusableElement {
    focusCalls: Array<FocusOptions | undefined> = [];
    closest(_selector: string) {
      return null;
    }
    focus(opts?: FocusOptions) {
      this.focusCalls.push(opts);
    }
  }

  const focusedEl = new FakeHTMLElement();

  const mockDocument = {
    activeElement: focusedEl,
    body: {
      append(el: MockTextarea) {
        appended.push(el);
      },
    },
    createElement(tag: string): MockTextarea {
      const el: MockTextarea = {
        tagName: tag.toUpperCase(),
        value: "",
        readOnly: false,
        style: { cssText: "" },
        focusCalls: [],
        selected: false,
        selectionRange: null,
        removed: false,
        focus(opts?: FocusOptions) {
          el.focusCalls.push(opts);
        },
        select() {
          el.selected = true;
        },
        setSelectionRange(start: number, end: number) {
          el.selectionRange = [start, end];
        },
        remove() {
          el.removed = true;
        },
      };
      return el;
    },
    execCommand(cmd: string): boolean {
      execCommands.push(cmd);
      return options?.execCommandImpl ? options.execCommandImpl(cmd) : true;
    },
  };

  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    writable: true,
    value: FakeHTMLElement,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: mockDocument,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: options?.writeText
      ? { clipboard: { writeText: options.writeText } }
      : {},
  });

  return { appended, execCommands, focusedEl };
}

describe("copyTextToClipboard", () => {
  beforeEach(() => {
    // Clean baseline set per test.
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: origDocument,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: origNavigator,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      writable: true,
      value: origHTMLElement,
    });
  });

  test("returns false for empty text without touching clipboard APIs", async () => {
    let called = false;
    const { execCommands } = installMockDom({
      writeText: async () => {
        called = true;
      },
    });
    expect(await copyTextToClipboard("")).toBe(false);
    expect(called).toBe(false);
    expect(execCommands).toEqual([]);
  });

  test("succeeds fast via navigator.clipboard.writeText without falling back to execCommand", async () => {
    const written: string[] = [];
    const { appended, execCommands } = installMockDom({
      writeText: async (text) => {
        written.push(text);
      },
    });

    const start = performance.now();
    const ok = await copyTextToClipboard("hello-mangosteen");
    const elapsed = performance.now() - start;

    expect(ok).toBe(true);
    expect(written).toEqual(["hello-mangosteen"]);
    expect(execCommands).toEqual([]);
    expect(appended).toEqual([]);
    expect(elapsed).toBeLessThan(CLIPBOARD_WRITE_TIMEOUT_MS);
  });

  test("falls back cleanly to off-screen textarea + execCommand('copy') when writeText rejects", async () => {
    const { appended, execCommands, focusedEl } = installMockDom({
      writeText: async () => {
        throw new Error("Permission denied");
      },
    });

    const ok = await copyTextToClipboard("fallback-copy-text");

    expect(ok).toBe(true);
    expect(execCommands).toEqual(["copy"]);
    expect(appended).toHaveLength(1);
    const field = appended[0]!;
    expect(field.tagName).toBe("TEXTAREA");
    expect(field.value).toBe("fallback-copy-text");
    expect(field.readOnly).toBe(true);
    expect(field.style.cssText).toBe("position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none");
    expect(field.focusCalls).toEqual([{ preventScroll: true }]);
    expect(field.selected).toBe(true);
    expect(field.selectionRange).toEqual([0, "fallback-copy-text".length]);
    expect(field.removed).toBe(true);
    expect(focusedEl.focusCalls).toEqual([{ preventScroll: true }]);
  });

  test("times out a hung navigator.clipboard.writeText promise around 400ms and falls back cleanly", async () => {
    const { appended, execCommands, focusedEl } = installMockDom({
      writeText: () => new Promise<void>(() => {
        // Intentionally never settles (simulating stalled WebView2 clipboard permission prompt).
      }),
    });

    const start = performance.now();
    const ok = await copyTextToClipboard("hung-promise-text");
    const elapsed = performance.now() - start;

    expect(ok).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(CLIPBOARD_WRITE_TIMEOUT_MS - 40);
    expect(elapsed).toBeLessThan(CLIPBOARD_WRITE_TIMEOUT_MS + 500);
    expect(execCommands).toEqual(["copy"]);
    expect(appended).toHaveLength(1);
    const field = appended[0]!;
    expect(field.value).toBe("hung-promise-text");
    expect(field.style.cssText).toBe("position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none");
    expect(field.removed).toBe(true);
    expect(focusedEl.focusCalls).toEqual([{ preventScroll: true }]);
  });

  test("cleans up textarea and restores focus even when execCommand('copy') throws", async () => {
    const { appended, focusedEl } = installMockDom({
      writeText: async () => {
        throw new Error("Denied");
      },
      execCommandImpl: () => {
        throw new Error("execCommand blocked");
      },
    });

    const ok = await copyTextToClipboard("still-cleans-up");

    expect(ok).toBe(false);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.removed).toBe(true);
    expect(focusedEl.focusCalls).toEqual([{ preventScroll: true }]);
  });
});
