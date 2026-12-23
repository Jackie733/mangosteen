/**
 * Pure helpers for zero-trust sandboxed HTML prototype preview.
 *
 * Security invariants:
 * - Preview runs inside a two-layer sandbox:
 *   1. An outer trusted `<iframe sandbox="allow-scripts">` shell with `frame-src 'none'`
 *      so inner preview scripts cannot navigate their own frame to external or localhost URLs.
 *   2. An inner `<iframe sandbox="allow-scripts">` whose `srcdoc` has our strict CSP
 *      (`connect-src 'none'`, `frame-src 'none'`, `object-src 'none'`, `base-uri 'none'`,
 *      `form-action 'none'`) installed at the very front of `<head>` BEFORE any untrusted HTML
 *      is parsed (using the browser's inert `DOMParser` when available, or a fixed trusted head
 *      prefix in non-DOM environments).
 * - Bridge messages are authenticated via a per-instance random token and strictly validated.
 */

export const SANDBOX_HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

export const SANDBOX_OUTER_SHELL_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

export const SANDBOX_MIN_HEIGHT = 180;
export const SANDBOX_MAX_HEIGHT = 760;
export const SANDBOX_DEFAULT_HEIGHT = 380;
export const MAX_SANDBOX_DRAFT_CHARS = 2000;
export const MAX_SANDBOX_ERROR_CHARS = 400;

const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const HTML_LANG_RE = /^(?:html|htm|xhtml)$/i;
const HTML_FILE_RE = /\.html?$/i;

const FULL_DOC_DOCTYPE_RE = /<!doctype\s+html\b/i;
const FULL_HTML_PAIR_RE = /<html\b[\s\S]*<\/html>/i;
const FULL_BODY_PAIR_RE = /<body\b[\s\S]*<\/body>/i;
const STYLE_OR_SCRIPT_RE = /<(?:style|script)\b/i;
const INTERACTIVE_CONTAINER_RE =
  /<(?:div|main|section|article|header|nav|form|canvas|svg|table|button|input)\b/i;
const ANY_HTML_TAG_RE = /<[a-z][\w:-]*(?:\s[^>]*)?>/i;

// Fallback regex stripping for non-DOM environments (DOMParser handles this via real DOM in browsers).
const META_CSP_OR_REFRESH_RE =
  /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"(?:content-security-policy|refresh)"|'(?:content-security-policy|refresh)'|(?:content-security-policy|refresh)\b)[^>]*>/gi;
const BASE_TAG_RE = /<base\b[^>]*>/gi;
const TITLE_TAG_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;

export type SandboxBridgeMessage =
  | { type: "mgs:resize"; height: number }
  | { type: "mgs:error"; message: string; line?: number }
  | { type: "mgs:suggest_draft"; text: string; label?: string };

export function isHtmlLanguage(lang: string): boolean {
  return HTML_LANG_RE.test(lang.trim());
}

export function isHtmlFilePath(filePath: string): boolean {
  return HTML_FILE_RE.test(filePath.trim());
}

/**
 * Heuristic deciding whether a fenced `html` block is a complete interactive prototype / document
 * that should default to sandboxed preview mode rather than a plain syntax-highlighted snippet.
 */
export function isPreviewableHtmlDocument(code: string): boolean {
  const trimmed = code.trim();
  if (trimmed.length < 60) return false;
  if (FULL_DOC_DOCTYPE_RE.test(trimmed)) return true;
  if (FULL_HTML_PAIR_RE.test(trimmed)) return true;
  if (FULL_BODY_PAIR_RE.test(trimmed)) return true;
  if (
    trimmed.length >= 160 &&
    STYLE_OR_SCRIPT_RE.test(trimmed) &&
    INTERACTIVE_CONTAINER_RE.test(trimmed)
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true when an `html` snippet is substantial enough to offer a manual "Preview" toggle
 * even though it is not auto-promoted to preview mode.
 */
export function canManuallyPreviewHtml(code: string): boolean {
  const trimmed = code.trim();
  return trimmed.length >= 40 && ANY_HTML_TAG_RE.test(trimmed);
}

export function extractHtmlDocumentTitle(code: string): string | null {
  const match = TITLE_TAG_RE.exec(code);
  if (!match?.[1]) return null;
  const cleaned = match[1]
    .replace(/<[^>]+>/g, "")
    .replace(CONTROL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 80 ? `${cleaned.slice(0, 79)}…` : cleaned;
}

export function stripUnsafeDocumentDirectives(html: string): string {
  return html.replace(META_CSP_OR_REFRESH_RE, "").replace(BASE_TAG_RE, "");
}

function serializeJsString(value: string): string {
  return JSON.stringify(value)
    .replace(/<\//g, "<\\/")
    .replace(/<!--/g, "<\\!--")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildInjectedBridgeScriptBody(token: string, theme: "light" | "dark"): string {
  const safeToken = serializeJsString(token);
  const safeTheme = serializeJsString(theme);
  return `(function(){
var TOKEN=${safeToken};
var curTheme=${safeTheme};
function post(payload){try{window.parent.postMessage(Object.assign({token:TOKEN},payload),"*");}catch(_){}}
try{window.alert=function(){};window.confirm=function(){return false;};window.prompt=function(){return null;};}catch(_){}
function applyTheme(t){
  curTheme=t==="dark"?"dark":"light";
  try{
    document.documentElement.dataset.theme=curTheme;
    document.documentElement.style.colorScheme=curTheme;
    window.dispatchEvent(new CustomEvent("mgs:themechange",{detail:{theme:curTheme}}));
  }catch(_){}
}
applyTheme(curTheme);
try{
  Object.defineProperty(window,"mgs",{
    value:Object.freeze({
      get theme(){return curTheme;},
      suggestPrompt:function(text,label){
        if(typeof text!=="string")return;
        var clean=text.trim();
        if(!clean)return;
        post({type:"mgs:suggest_draft",text:clean.slice(0,${MAX_SANDBOX_DRAFT_CHARS}),label:typeof label==="string"?label.slice(0,120):undefined});
      }
    }),
    configurable:false,
    writable:false
  });
}catch(_){}
window.addEventListener("message",function(ev){
  var d=ev&&ev.data;
  if(!d||typeof d!=="object"||d.token!==TOKEN)return;
  if(d.type==="mgs:theme")applyTheme(d.theme);
});
var errCount=0;
function reportErr(msg,line){
  if(errCount>=3)return;
  errCount+=1;
  var text=String(msg||"Script error").slice(0,${MAX_SANDBOX_ERROR_CHARS});
  post({type:"mgs:error",message:text,line:typeof line==="number"&&isFinite(line)&&line>0?Math.floor(line):undefined});
}
window.addEventListener("error",function(ev){
  if(!ev)return;
  reportErr(ev.message||(ev.error&&ev.error.message)||"Runtime error",ev.lineno);
});
window.addEventListener("unhandledrejection",function(ev){
  var r=ev&&ev.reason;
  reportErr(r&&r.message?r.message:String(r||"Unhandled promise rejection"));
});
var lastH=0,timer=null;
function measure(){
  try{
    var de=document.documentElement,b=document.body;
    var h=Math.max(de?de.scrollHeight:0,b?b.scrollHeight:0,b?b.offsetHeight:0);
    if(h>0&&Math.abs(h-lastH)>=4){lastH=h;post({type:"mgs:resize",height:h});}
  }catch(_){}
}
function scheduleMeasure(){
  if(timer)return;
  timer=setTimeout(function(){timer=null;measure();},120);
}
window.addEventListener("DOMContentLoaded",function(){
  measure();
  if(typeof ResizeObserver==="function"){
    try{
      var ro=new ResizeObserver(scheduleMeasure);
      if(document.documentElement)ro.observe(document.documentElement);
      if(document.body)ro.observe(document.body);
    }catch(_){}
  }
});
window.addEventListener("load",function(){measure();setTimeout(measure,250);});
})();`;
}

/**
 * Wraps raw HTML so our strict CSP and bridge script are installed at the very start of `<head>`
 * BEFORE any untrusted element is parsed.
 *
 * In browser environments this uses the HTML5 `DOMParser` (inert: no script execution or network
 * fetches) so comments, attributes, or misplaced `<head>` tags in untrusted HTML can never bypass
 * policy placement. In non-DOM environments it always prepends a fixed trusted `<head>` shell.
 */
export function buildSandboxedHtmlDoc(
  rawHtml: string,
  opts: { token: string; theme: "light" | "dark" },
): string {
  const theme = opts.theme === "dark" ? "dark" : "light";
  const bridgeBody = buildInjectedBridgeScriptBody(opts.token, theme);

  if (typeof DOMParser !== "undefined") {
    const parser = new DOMParser();
    const doc = parser.parseFromString(rawHtml, "text/html");

    // Remove attacker-supplied CSP, meta-refresh, and <base> elements via real DOM traversal.
    for (const el of Array.from(doc.querySelectorAll("meta[http-equiv], base"))) {
      if (el.tagName.toLowerCase() === "base") {
        el.remove();
        continue;
      }
      const equiv = (el.getAttribute("http-equiv") ?? "").trim().toLowerCase();
      if (equiv === "content-security-policy" || equiv === "refresh") {
        el.remove();
      }
    }

    const htmlEl = doc.documentElement;
    if (!htmlEl.getAttribute("data-theme")) {
      htmlEl.setAttribute("data-theme", theme);
    }

    let head = doc.head;
    if (!head) {
      head = doc.createElement("head");
      htmlEl.prepend(head);
    }

    const charsetMeta = doc.createElement("meta");
    charsetMeta.setAttribute("charset", "utf-8");

    const cspMeta = doc.createElement("meta");
    cspMeta.setAttribute("http-equiv", "Content-Security-Policy");
    cspMeta.setAttribute("content", SANDBOX_HTML_CSP);

    const viewportMeta = doc.createElement("meta");
    viewportMeta.setAttribute("name", "viewport");
    viewportMeta.setAttribute("content", "width=device-width, initial-scale=1");

    const baseStyle = doc.createElement("style");
    baseStyle.setAttribute("data-mgs-base", "1");
    baseStyle.textContent = `:root{color-scheme:${theme};}*,*::before,*::after{box-sizing:border-box;}`;

    const bridgeScript = doc.createElement("script");
    bridgeScript.setAttribute("data-mgs-bridge", "1");
    bridgeScript.textContent = bridgeBody;

    head.prepend(charsetMeta, cspMeta, viewportMeta, baseStyle, bridgeScript);
    return `<!doctype html>\n${htmlEl.outerHTML}`;
  }

  // Non-DOM fallback: ALWAYS place the trusted <head> (and CSP) at byte 0 before untrusted bytes.
  const cleaned = stripUnsafeDocumentDirectives(rawHtml);
  const headInject = [
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_HTML_CSP}">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<style data-mgs-base="1">:root{color-scheme:${theme};}*,*::before,*::after{box-sizing:border-box;}</style>`,
    `<script data-mgs-bridge="1">${bridgeBody}</script>`,
  ].join("\n");

  return [
    "<!doctype html>",
    `<html data-theme="${theme}">`,
    "<head>",
    headInject,
    "</head>",
    "<body>",
    cleaned,
    "</body>",
    "</html>",
  ].join("\n");
}

/**
 * Builds an outer trusted sandboxed shell document whose CSP enforces `frame-src 'none'`.
 * The untrusted preview document is mounted inside a nested `<iframe sandbox="allow-scripts">`
 * via `srcdoc`, which blocks self-navigation (`location.href = ...`, `<a href>`, etc.) to any
 * external or localhost URL before a network request can be issued.
 */
export function buildSandboxedShellDoc(
  rawHtml: string,
  opts: { token: string; theme: "light" | "dark" },
): string {
  const innerDoc = buildSandboxedHtmlDoc(rawHtml, opts);
  const safeToken = serializeJsString(opts.token);
  const safeInnerDoc = serializeJsString(innerDoc);

  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_OUTER_SHELL_CSP}">`,
    `<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}iframe{display:block;width:100%;height:100%;border:0;}</style>`,
    "</head>",
    "<body>",
    `<iframe id="mgs-sandbox-inner" data-testid="html-sandbox-inner-iframe" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>`,
    `<script>(function(){`,
    `var TOKEN=${safeToken};`,
    `var inner=document.getElementById("mgs-sandbox-inner");`,
    `var pendingTheme=null;`,
    `window.addEventListener("message",function(ev){`,
    `  var d=ev&&ev.data;`,
    `  if(!d||typeof d!=="object"||d.token!==TOKEN)return;`,
    `  if(ev.source===window.parent){`,
    `    if(d.type==="mgs:theme"){`,
    `      pendingTheme=d;`,
    `      try{if(inner&&inner.contentWindow)inner.contentWindow.postMessage(d,"*");}catch(_){}`,
    `    }`,
    `  }else if(inner&&ev.source===inner.contentWindow){`,
    `    try{window.parent.postMessage(d,"*");}catch(_){}`,
    `  }`,
    `});`,
    `inner.addEventListener("load",function(){`,
    `  if(pendingTheme){`,
    `    try{if(inner&&inner.contentWindow)inner.contentWindow.postMessage(pendingTheme,"*");}catch(_){}`,
    `  }`,
    `});`,
    `inner.srcdoc=${safeInnerDoc};`,
    `})();</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}

function sanitizeBridgeString(raw: unknown, maxChars: number): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (!cleaned) return null;
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

/**
 * Validates and clamps a `postMessage` payload received from a sandboxed HTML iframe.
 */
export function parseSandboxBridgeMessage(
  data: unknown,
  expectedToken: string,
): SandboxBridgeMessage | null {
  if (!data || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  if (typeof rec.token !== "string" || rec.token !== expectedToken) return null;

  if (rec.type === "mgs:resize") {
    if (typeof rec.height !== "number" || !Number.isFinite(rec.height)) return null;
    const clamped = Math.max(
      SANDBOX_MIN_HEIGHT,
      Math.min(SANDBOX_MAX_HEIGHT, Math.ceil(rec.height)),
    );
    return { type: "mgs:resize", height: clamped };
  }

  if (rec.type === "mgs:error") {
    const message = sanitizeBridgeString(rec.message, MAX_SANDBOX_ERROR_CHARS);
    if (!message) return null;
    const line =
      typeof rec.line === "number" && Number.isSafeInteger(rec.line) && rec.line > 0
        ? rec.line
        : undefined;
    return { type: "mgs:error", message, ...(line !== undefined ? { line } : {}) };
  }

  if (rec.type === "mgs:suggest_draft") {
    const text = sanitizeBridgeString(rec.text, MAX_SANDBOX_DRAFT_CHARS);
    if (!text) return null;
    const label = sanitizeBridgeString(rec.label, 120) ?? undefined;
    return { type: "mgs:suggest_draft", text, ...(label ? { label } : {}) };
  }

  return null;
}

export function createSandboxInstanceToken(): string {
  const cryptoObj = globalThis.crypto as Crypto | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  return `sb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Detects whether a markdown string already contains an inline previewable `html` fenced block
 * so scratch `.html` inline cards don't duplicate an already-rendered inline prototype.
 */
export function hasInlinePreviewableHtmlBlock(markdown: string): boolean {
  if (!markdown || (!markdown.includes("```") && !markdown.includes("~~~"))) return false;
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let fenceLang = "";
  let bodyLines: string[] = [];

  for (const line of lines) {
    if (fenceChar) {
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        if (isHtmlLanguage(fenceLang) && isPreviewableHtmlDocument(bodyLines.join("\n"))) {
          return true;
        }
        fenceChar = null;
        fenceLen = 0;
        fenceLang = "";
        bodyLines = [];
      } else {
        bodyLines.push(line);
      }
      continue;
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = (openMatch[2] ?? "").trim();
      if (marker[0] === "`" && info.includes("`")) continue;
      fenceChar = marker[0] as "`" | "~";
      fenceLen = marker.length;
      fenceLang = (info.split(/\s+/)[0] ?? "").toLowerCase();
      bodyLines = [];
    }
  }
  return false;
}

function normalizeCandidateHtmlRef(raw: string): { path: string; isAbsolute: boolean } | null {
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(?:https?:|mailto:|mgs-attachment:|data:|blob:|javascript:)/i.test(trimmed)) return null;
  if (/^file:/i.test(trimmed)) {
    trimmed = trimmed.replace(/^file:\/{0,3}(?:localhost\/)?/i, "/");
  }
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) trimmed = trimmed.slice(0, hashIdx);
  const queryIdx = trimmed.indexOf("?");
  if (queryIdx >= 0) trimmed = trimmed.slice(0, queryIdx);
  try {
    trimmed = decodeURIComponent(trimmed);
  } catch {
    // Keep raw string when percent-decoding fails.
  }
  const unified = trimmed.replace(/\\/g, "/");
  const isAbsolute = unified.startsWith("/") || /^[a-zA-Z]:\//.test(unified);
  const normalized = unified.replace(/^\.\/+/, "").replace(/^\/+/, "");
  if (!normalized || !isHtmlFilePath(normalized)) return null;
  return { path: normalized.toLowerCase(), isAbsolute };
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar) {
      const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const openMatch = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = (openMatch[2] ?? "").trim();
      if (!(marker[0] === "`" && info.includes("`"))) {
        fenceChar = marker[0] as "`" | "~";
        fenceLen = marker.length;
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

function extractReferencedHtmlCandidates(markdown: string): Array<{ path: string; isAbsolute: boolean }> {
  if (!markdown) return [];
  const results: Array<{ path: string; isAbsolute: boolean }> = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const parsed = normalizeCandidateHtmlRef(raw);
    if (!parsed) return;
    const key = `${parsed.isAbsolute ? "1" : "0"}:${parsed.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(parsed);
  };

  // Strip fenced code blocks line-by-line before scanning links/inline code spans.
  const withoutFences = stripFencedCodeBlocks(markdown);

  // Markdown links: [label](target)
  const linkRe = /\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(withoutFences)) !== null) {
    if (m[1]) push(m[1]);
  }

  // Inline code spans: `path/to/file.html`
  const codeRe = /`([^`\n]+)`/g;
  while ((m = codeRe.exec(withoutFences)) !== null) {
    if (m[1]) push(m[1]);
  }

  return results;
}

/**
 * Finds scratch `.html`/`.htm` files that correspond to an assistant message:
 * - Explicitly linked or inline-code referenced in the markdown reply (exact path first,
 *   unambiguous basename fallback only when the reference has no directory prefix);
 * - Or (for the latest assistant message) created/modified during that run's time window.
 */
export function findMessageScratchHtmlFiles<T extends { path: string; name: string; mtimeMs: number }>(
  input: {
    markdown: string;
    scratchFiles: readonly T[];
    isLatestAssistant: boolean;
    runStartedAt?: number;
    runEndedAt?: number;
  },
): T[] {
  const htmlFiles = input.scratchFiles.filter((f) => isHtmlFilePath(f.path));
  if (htmlFiles.length === 0) return [];

  const matched = new Map<string, T>();
  const byExactPath = new Map<string, T>();
  const byBaseName = new Map<string, T[]>();

  for (const file of htmlFiles) {
    const normPath = file.path.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    const normName = file.name.toLowerCase();
    byExactPath.set(normPath, file);
    const list = byBaseName.get(normName) ?? [];
    list.push(file);
    byBaseName.set(normName, list);
  }

  // 1. Exact path & unambiguous basename matching from parsed Markdown links and inline code spans
  const candidates = extractReferencedHtmlCandidates(input.markdown || "");
  for (const candidate of candidates) {
    const exact = byExactPath.get(candidate.path);
    if (exact) {
      matched.set(exact.path, exact);
      continue;
    }
    if (candidate.isAbsolute) {
      const suffixMatches = htmlFiles.filter((file) => {
        const normPath = file.path.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
        return candidate.path === normPath || candidate.path.endsWith(`/${normPath}`);
      });
      if (suffixMatches.length === 1) {
        matched.set(suffixMatches[0]!.path, suffixMatches[0]!);
      }
      continue;
    }
    if (!candidate.path.includes("/")) {
      const baseMatches = byBaseName.get(candidate.path);
      if (baseMatches && baseMatches.length === 1) {
        matched.set(baseMatches[0]!.path, baseMatches[0]!);
      }
    }
  }

  // 2. For the latest assistant reply, also pick up HTML files written during this run window
  if (input.isLatestAssistant && typeof input.runStartedAt === "number") {
    const start = input.runStartedAt - 2_000;
    const end = (input.runEndedAt ?? Date.now()) + 15_000;
    for (const file of htmlFiles) {
      if (file.mtimeMs >= start && file.mtimeMs <= end) {
        matched.set(file.path, file);
      }
    }
  }

  return Array.from(matched.values()).slice(0, 3);
}
