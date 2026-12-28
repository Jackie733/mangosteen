import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Z_INDEX_LADDER } from "../../src/web/lib/themeRoles.ts";

const WEB_DIR = path.resolve(import.meta.dir, "../../src/web");
const TOKENS_CSS_PATH = path.join(WEB_DIR, "styles", "tokens.css");
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".css"]);
const MAGIC_Z_THRESHOLD = 100;

interface ZIndexViolation {
  file: string;
  line: number;
  snippet: string;
  reason: string;
}

function collectWebSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectWebSourceFiles(fullPath));
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function extractLargeIntegers(expr: string): number[] {
  // Ignore CSS custom property identifiers like `--z-100` before inspecting numeric literals.
  const withoutVarNames = expr.replace(/--[a-zA-Z0-9_-]+/g, "");
  const matches = withoutVarNames.match(/\b\d+\b/g) ?? [];
  return matches.map((n) => Number.parseInt(n, 10)).filter((n) => n >= MAGIC_Z_THRESHOLD);
}

/**
 * Scan source text for arbitrary magic high z-index literals (>= 100):
 * - Tailwind arbitrary utilities: `z-[100]`, `focus:z-[999]`, `z-[calc(9999-var(--toast-index))]`
 * - Standard CSS declarations: `z-index: 100`, `z-index: 9999`, `z-index: calc(1000 - 1)`
 * - Inline React style objects: `zIndex: 999`, `zIndex: "9999"`
 */
export function findMagicHighZIndexViolations(
  source: string,
  fileLabel: string,
): ZIndexViolation[] {
  const violations: ZIndexViolation[] = [];
  const lines = source.split(/\r?\n/);

  const tailwindBracketRe = /(?:^|[\s"'`:({[,])z-\[([^\]]+)\]/g;
  const cssDeclRe = /\bz-index\s*:\s*([^;}\n]+)/gi;
  const jsStyleRe = /\bzIndex\s*:\s*(?:["']([^"']+)["']|(\d+))/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineNo = i + 1;

    for (const match of line.matchAll(tailwindBracketRe)) {
      const expr = match[1] ?? "";
      const large = extractLargeIntegers(expr);
      if (large.length > 0) {
        violations.push({
          file: fileLabel,
          line: lineNo,
          snippet: match[0].trim(),
          reason: `Tailwind arbitrary z-index uses raw value >= ${MAGIC_Z_THRESHOLD} (${large.join(", ")}); use var(--z-*) ladder instead`,
        });
      }
    }

    for (const match of line.matchAll(cssDeclRe)) {
      const expr = match[1] ?? "";
      const large = extractLargeIntegers(expr);
      if (large.length > 0) {
        violations.push({
          file: fileLabel,
          line: lineNo,
          snippet: match[0].trim(),
          reason: `CSS z-index uses raw value >= ${MAGIC_Z_THRESHOLD} (${large.join(", ")}); use var(--z-*) ladder instead`,
        });
      }
    }

    for (const match of line.matchAll(jsStyleRe)) {
      const expr = match[1] ?? match[2] ?? "";
      const large = extractLargeIntegers(expr);
      if (large.length > 0) {
        violations.push({
          file: fileLabel,
          line: lineNo,
          snippet: match[0].trim(),
          reason: `Inline zIndex uses raw value >= ${MAGIC_Z_THRESHOLD} (${large.join(", ")}); use var(--z-*) ladder instead`,
        });
      }
    }
  }

  return violations;
}

describe("Semantic Z-Index ladder static guard", () => {
  test("tokens.css declares a strictly ascending semantic --z-* ladder below 100", () => {
    const tokensCss = fs.readFileSync(TOKENS_CSS_PATH, "utf8");
    const orderedKeys: Array<keyof typeof Z_INDEX_LADDER> = [
      "base",
      "panel",
      "sticky",
      "rail",
      "drawer",
      "popover",
      "dialog",
      "fullscreen",
      "toast",
    ];

    let previous = -1;
    for (const key of orderedKeys) {
      const expected = Z_INDEX_LADDER[key];
      expect(expected).toBeGreaterThan(previous);
      expect(expected).toBeLessThan(MAGIC_Z_THRESHOLD);
      expect(tokensCss).toMatch(new RegExp(`--z-${key}\\s*:\\s*${expected}\\s*;`));
      previous = expected;
    }
  });

  test("scanner catches arbitrary magic z-index >= 100 and allows semantic tokens", () => {
    const badSample = [
      'className="focus:z-[100]"',
      'className="z-[999] z-[calc(9999-var(--toast-index))]"',
      ".overlay { z-index: 99999; }",
      "style={{ zIndex: 1000 }}",
      'style={{ zIndex: "250" }}',
    ].join("\n");
    const caught = findMagicHighZIndexViolations(badSample, "sample.tsx");
    expect(caught.length).toBe(6);

    const goodSample = [
      'className="fixed z-[var(--z-toast)]"',
      'className="z-[calc(var(--z-toast)-var(--toast-index))]"',
      'className="z-50 z-20 focus:z-[var(--z-toast)]"',
      ".resizer { z-index: var(--z-panel); }",
      ".trigger { z-index: 2; }",
      "style={{ zIndex: 10 }}",
    ].join("\n");
    expect(findMagicHighZIndexViolations(goodSample, "clean.tsx")).toEqual([]);
  });

  test("ZERO files in src/web/ contain arbitrary magic z-index values >= 100 outside tokens.css", () => {
    const files = collectWebSourceFiles(WEB_DIR);
    expect(files.length).toBeGreaterThan(0);

    const allViolations: ZIndexViolation[] = [];
    for (const filePath of files) {
      if (filePath === TOKENS_CSS_PATH) continue;
      const content = fs.readFileSync(filePath, "utf8");
      const rel = path.relative(path.resolve(WEB_DIR, "../.."), filePath);
      allViolations.push(...findMagicHighZIndexViolations(content, rel));
    }

    expect(
      allViolations,
      allViolations.map((v) => `${v.file}:${v.line} [${v.snippet}] — ${v.reason}`).join("\n"),
    ).toEqual([]);
  });
});
