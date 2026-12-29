export const CLIPBOARD_WRITE_TIMEOUT_MS = 400;

async function tryNavigatorClipboardWrite(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const writePromise = Promise.resolve(navigator.clipboard.writeText(text));
    // Swallow late rejections if the timeout wins the race first.
    writePromise.catch(() => {});
    return await Promise.race([
      writePromise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), CLIPBOARD_WRITE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text || typeof document === "undefined") return false;
  if (await tryNavigatorClipboardWrite(text)) {
    return true;
  }
  const focused = document.activeElement;
  const isFocusableEl =
    typeof HTMLElement !== "undefined"
      ? focused instanceof HTMLElement
      : Boolean(focused && typeof (focused as HTMLElement).focus === "function");
  const container =
    isFocusableEl && typeof (focused as HTMLElement).closest === "function"
      ? ((focused as HTMLElement).closest('[role="dialog"], [role="alertdialog"]') ?? document.body)
      : document.body;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none";
  container.append(field);
  field.focus({ preventScroll: true });
  field.select();
  field.setSelectionRange?.(0, text.length);
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    if (isFocusableEl) {
      try {
        (focused as HTMLElement).focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors on detached elements.
      }
    }
  }
}
