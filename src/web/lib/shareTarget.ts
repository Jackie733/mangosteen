export type StartupShareTargetIntent =
  | {
      kind: "share";
      snippet: string;
      title: string | null;
      text: string | null;
      url: string | null;
    }
  | {
      kind: "new";
    }
  | {
      kind: "inbox";
    };

const SHARE_PARAMS = ["title", "text", "url"] as const;
const ACTION_PARAM = "action";
const VIEW_PARAM = "view";

function cleanParam(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Compose a clean Markdown-friendly snippet from PWA Web Share Target parameters,
 * deduplicating `url` when `text` (or `title`) already includes it and deduplicating
 * `title` when it is identical to `text`.
 */
export function composeSharedSnippet(input: {
  title?: string | null;
  text?: string | null;
  url?: string | null;
}): string {
  const title = cleanParam(input.title ?? null);
  const text = cleanParam(input.text ?? null);
  const url = cleanParam(input.url ?? null);

  const parts: string[] = [];
  if (title && title !== text) {
    parts.push(title);
  }
  if (text) {
    parts.push(text);
  }
  if (url) {
    const alreadyPresent =
      (text !== null && text.includes(url)) || (title !== null && title.includes(url));
    if (!alreadyPresent) {
      parts.push(url);
    }
  }
  return parts.join("\n\n");
}

export function parseShareTargetSearch(search: string): StartupShareTargetIntent | null {
  const params = new URLSearchParams(search);
  const title = cleanParam(params.get("title"));
  const text = cleanParam(params.get("text"));
  const url = cleanParam(params.get("url"));

  if (title || text || url) {
    const snippet = composeSharedSnippet({ title, text, url });
    if (snippet) {
      return { kind: "share", snippet, title, text, url };
    }
  }

  const action = cleanParam(params.get(ACTION_PARAM))?.toLowerCase() ?? null;
  if (action === "new") {
    return { kind: "new" };
  }
  if (action === "inbox") {
    return { kind: "inbox" };
  }

  const view = cleanParam(params.get(VIEW_PARAM))?.toLowerCase() ?? null;
  if (view === "inbox") {
    return { kind: "inbox" };
  }

  return null;
}

export function buildScrubbedShareTargetUrl(currentHref: string): string {
  const url = new URL(currentHref);
  for (const key of SHARE_PARAMS) {
    url.searchParams.delete(key);
  }
  url.searchParams.delete(ACTION_PARAM);
  if (url.searchParams.get(VIEW_PARAM)?.trim().toLowerCase() === "inbox") {
    url.searchParams.delete(VIEW_PARAM);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

export function scrubShareTargetParams(): boolean {
  if (typeof window === "undefined" || !window.history) return false;
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const nextUrl = buildScrubbedShareTargetUrl(window.location.href);
  if (nextUrl === currentUrl) return false;
  try {
    window.history.replaceState(window.history.state, "", nextUrl);
    return true;
  } catch {
    return false;
  }
}

export function newTaskDraftKey(projectId: string | null): string {
  return `__new__:${projectId ?? "__local__"}`;
}
