import { getFiletypeFromFileName } from "@pierre/diffs";
import { createHighlighterCore, type HighlighterCore, type LanguageRegistration } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import githubDarkDimmed from "shiki/themes/github-dark-dimmed.mjs";
import githubLight from "shiki/themes/github-light.mjs";
import type { PatchRow } from "./taskDiff.ts";

export const CURATED_DIFF_LANGUAGES = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "json",
  "css",
  "html",
  "markdown",
  "python",
  "rust",
  "go",
  "bash",
  "sql",
  "yaml",
  "toml",
  "diff",
] as const;

export type CuratedDiffLanguage = (typeof CURATED_DIFF_LANGUAGES)[number];

export type DiffThemeMode = "light" | "dark";
export type ShikiDiffThemeName = "github-light" | "github-dark-dimmed";

export interface DiffCodeToken {
  content: string;
  color?: string;
  fontStyle?: number;
}

export const DIFF_LAZY_HIGHLIGHT_THRESHOLD = 400;
export const DIFF_HIGHLIGHT_BATCH_SIZE = 200;

const MAX_CACHE_ENTRIES = 128;
const MAX_LINE_HIGHLIGHT_CHARS = 1200;

type LangModule = { default: LanguageRegistration[] };

const LANG_LOADERS: Record<CuratedDiffLanguage, () => Promise<LangModule>> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
};

const CURATED_SET = new Set<string>(CURATED_DIFF_LANGUAGES);

const LANG_ALIAS_MAP: Record<string, CuratedDiffLanguage> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  css: "css",
  scss: "css",
  sass: "css",
  less: "css",
  postcss: "css",
  html: "html",
  htm: "html",
  xml: "html",
  svg: "html",
  vue: "html",
  svelte: "html",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  py: "python",
  pyi: "python",
  pyw: "python",
  python: "python",
  rs: "rust",
  rust: "rust",
  go: "go",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  shellscript: "bash",
  fish: "bash",
  dotenv: "bash",
  makefile: "bash",
  sql: "sql",
  pgsql: "sql",
  sqlite: "sql",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  ini: "toml",
  diff: "diff",
  patch: "diff",
};

export function getShikiThemeName(theme: DiffThemeMode): ShikiDiffThemeName {
  return theme === "dark" ? "github-dark-dimmed" : "github-light";
}

export function resolveDiffLanguage(filePathOrLang: string): CuratedDiffLanguage | null {
  const clean = filePathOrLang.trim();
  if (!clean) return null;

  const direct = clean.toLowerCase().replace(/^language-/, "");
  if (CURATED_SET.has(direct)) return direct as CuratedDiffLanguage;
  if (LANG_ALIAS_MAP[direct]) return LANG_ALIAS_MAP[direct]!;

  const normalizedPath = clean.replace(/\\/g, "/");
  const baseName = (normalizedPath.split("/").pop() ?? normalizedPath).toLowerCase();
  if (baseName === "makefile" || baseName === ".bashrc" || baseName === ".zshrc" || baseName === ".env" || baseName.startsWith(".env.")) {
    return "bash";
  }

  // Use @pierre/diffs filetype detection first for compound filenames/extensions.
  const pierreType = String(getFiletypeFromFileName(normalizedPath) ?? "").toLowerCase();
  if (pierreType && pierreType !== "text") {
    if (CURATED_SET.has(pierreType)) return pierreType as CuratedDiffLanguage;
    if (LANG_ALIAS_MAP[pierreType]) return LANG_ALIAS_MAP[pierreType]!;
  }

  const dot = baseName.lastIndexOf(".");
  if (dot >= 0 && dot < baseName.length - 1) {
    const ext = baseName.slice(dot + 1);
    if (CURATED_SET.has(ext)) return ext as CuratedDiffLanguage;
    if (LANG_ALIAS_MAP[ext]) return LANG_ALIAS_MAP[ext]!;
  }

  return null;
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<CuratedDiffLanguage>();
const loadingLangs = new Map<CuratedDiffLanguage, Promise<void>>();

async function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [githubLight, githubDarkDimmed],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    });
  }
  return highlighterPromise;
}

async function ensureLanguageLoaded(hl: HighlighterCore, lang: CuratedDiffLanguage): Promise<void> {
  if (loadedLangs.has(lang)) return;
  let inflight = loadingLangs.get(lang);
  if (!inflight) {
    inflight = LANG_LOADERS[lang]()
      .then(async (mod) => {
        await hl.loadLanguage(mod.default);
        loadedLangs.add(lang);
      })
      .finally(() => {
        loadingLangs.delete(lang);
      });
    loadingLangs.set(lang, inflight);
  }
  await inflight;
}

function hashKey(input: string): string {
  // Fast 32-bit FNV-1a hash for cache keying.
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

const tokenCache = new Map<string, DiffCodeToken[][]>();

function getCached(key: string): DiffCodeToken[][] | undefined {
  const hit = tokenCache.get(key);
  if (!hit) return undefined;
  // Refresh LRU recency.
  tokenCache.delete(key);
  tokenCache.set(key, hit);
  return hit;
}

function setCached(key: string, value: DiffCodeToken[][]): void {
  if (tokenCache.has(key)) {
    tokenCache.delete(key);
  } else if (tokenCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(key, value);
}

export function clearShikiDiffCache(): void {
  tokenCache.clear();
}

export function getShikiDiffCacheSize(): number {
  return tokenCache.size;
}

/**
 * Highlights an array of source lines with zero-WASM Shiki JS regex engine.
 * Returns one token array per input line, or null if the file type is unsupported.
 */
export async function highlightCodeLines(
  codeLines: readonly string[],
  filePathOrLang: string,
  theme: DiffThemeMode,
): Promise<DiffCodeToken[][] | null> {
  if (codeLines.length === 0) return [];
  const lang = resolveDiffLanguage(filePathOrLang);
  if (!lang) return null;

  const themeName = getShikiThemeName(theme);
  // Protect tokenizer from pathological minified lines while preserving exact text.
  const safeLines = codeLines.map((line) => (line.length > MAX_LINE_HIGHLIGHT_CHARS ? "" : line));
  const joined = safeLines.join("\n");
  const cacheKey = `${lang}:${themeName}:${codeLines.length}:${hashKey(joined)}`;
  const cached = getCached(cacheKey);
  if (cached) {
    return codeLines.map((orig, idx) =>
      orig.length > MAX_LINE_HIGHLIGHT_CHARS ? [{ content: orig }] : (cached[idx] ?? [{ content: orig }]),
    );
  }

  try {
    const hl = await getHighlighter();
    await ensureLanguageLoaded(hl, lang);
    const result = hl.codeToTokensBase(joined, {
      lang,
      theme: themeName,
    });
    const normalized: DiffCodeToken[][] = codeLines.map((orig, idx) => {
      if (orig.length > MAX_LINE_HIGHLIGHT_CHARS) {
        return [{ content: orig }];
      }
      const lineTokens = result[idx];
      if (!lineTokens || lineTokens.length === 0) {
        return orig ? [{ content: orig }] : [];
      }
      return lineTokens.map((t) => ({
        content: t.content,
        ...(t.color ? { color: t.color } : {}),
        ...(t.fontStyle ? { fontStyle: t.fontStyle } : {}),
      }));
    });
    setCached(cacheKey, normalized);
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Highlights a slice of PatchRows (skipping hunk/note markers) and returns a map from
 * original row index to highlighted Shiki tokens.
 */
export async function highlightPatchRowSlice(
  rows: readonly PatchRow[],
  filePath: string,
  theme: DiffThemeMode,
  range?: { start: number; end: number },
): Promise<Map<number, DiffCodeToken[]>> {
  const out = new Map<number, DiffCodeToken[]>();
  const lang = resolveDiffLanguage(filePath);
  if (!lang || rows.length === 0) return out;

  const start = Math.max(0, range?.start ?? 0);
  const end = Math.min(rows.length, range?.end ?? rows.length);
  if (start >= end) return out;

  // Tokenize old-side lines (context + delete) and new-side lines (context + add) cleanly,
  // or tokenize the slice's code rows in order so multiline constructs stay coherent.
  const rowIndices: number[] = [];
  const lines: string[] = [];
  for (let i = start; i < end; i += 1) {
    const row = rows[i]!;
    if (row.kind === "hunk" || row.kind === "note") continue;
    rowIndices.push(i);
    lines.push(row.text);
  }
  if (lines.length === 0) return out;

  const tokenized = await highlightCodeLines(lines, lang, theme);
  if (!tokenized) return out;

  for (let idx = 0; idx < rowIndices.length; idx += 1) {
    const tokens = tokenized[idx];
    if (tokens) {
      out.set(rowIndices[idx]!, tokens);
    }
  }
  return out;
}

export interface SplitDiffCell {
  rowIndex: number;
  row: PatchRow;
}

export type SplitDiffRow =
  | { kind: "marker"; rowIndex: number; row: PatchRow }
  | { kind: "pair"; left: SplitDiffCell | null; right: SplitDiffCell | null };

/**
 * Pairs consecutive delete/add blocks side-by-side within each hunk while preserving
 * exact original PatchRow indices for line targeting and inline diffComments.
 */
export function buildSplitDiffRows(rows: readonly PatchRow[]): SplitDiffRow[] {
  const out: SplitDiffRow[] = [];
  let i = 0;

  while (i < rows.length) {
    const row = rows[i]!;
    if (row.kind === "hunk" || row.kind === "note") {
      out.push({ kind: "marker", rowIndex: i, row });
      i += 1;
      continue;
    }

    if (row.kind === "context") {
      const cell: SplitDiffCell = { rowIndex: i, row };
      out.push({ kind: "pair", left: cell, right: cell });
      i += 1;
      continue;
    }

    const deletes: SplitDiffCell[] = [];
    const adds: SplitDiffCell[] = [];
    while (i < rows.length && rows[i]!.kind === "delete") {
      deletes.push({ rowIndex: i, row: rows[i]! });
      i += 1;
    }
    while (i < rows.length && rows[i]!.kind === "add") {
      adds.push({ rowIndex: i, row: rows[i]! });
      i += 1;
    }

    const count = Math.max(deletes.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      out.push({
        kind: "pair",
        left: deletes[k] ?? null,
        right: adds[k] ?? null,
      });
    }
  }

  return out;
}
