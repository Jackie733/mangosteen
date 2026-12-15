type HighlightFn = (code: string, rawLang?: string) => { html: string; language: string } | null;

let cachedHighlight: HighlightFn | null = null;
let loadPromise: Promise<HighlightFn> | null = null;

export function getCachedHighlighter(): HighlightFn | null {
  return cachedHighlight;
}

export function loadCodeHighlighter(): Promise<HighlightFn> {
  if (cachedHighlight) return Promise.resolve(cachedHighlight);
  if (!loadPromise) {
    loadPromise = import("./codeHighlight.ts").then((mod) => {
      cachedHighlight = mod.highlightCode;
      return mod.highlightCode;
    });
  }
  return loadPromise;
}
