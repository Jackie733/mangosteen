import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const WEB_DIRS = [
  path.resolve(import.meta.dir, "../../src/web/components"),
  path.resolve(import.meta.dir, "../../src/web/mobile"),
];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);

interface DesignViolation {
  file: string;
  line: number;
  snippet: string;
  reason: string;
}

function collectFiles(dirs: readonly string[]): string[] {
  const results: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
        results.push(fullPath);
      }
    }
  };
  for (const dir of dirs) walk(dir);
  return results.sort();
}

function scanFiles(
  checkLine: (line: string, lineNo: number, fileLabel: string) => DesignViolation[],
): DesignViolation[] {
  const root = path.resolve(import.meta.dir, "../..");
  const violations: DesignViolation[] = [];
  for (const filePath of collectFiles(WEB_DIRS)) {
    const rel = path.relative(root, filePath).replace(/\\/g, "/");
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      violations.push(...checkLine(lines[i]!, i + 1, rel));
    }
  }
  return violations;
}

describe("Mangosteen design system static guards", () => {
  test("no off-scale arbitrary font sizes (<= 15px) in components or mobile", () => {
    const re = /\btext-\[(?:[0-9]|1[0-5])(?:\.\d+)?px\]/g;
    const violations = scanFiles((line, lineNo, file) =>
      Array.from(line.matchAll(re)).map((m) => ({
        file,
        line: lineNo,
        snippet: m[0],
        reason: "Use semantic type scale tokens (text-xs / text-sm / text-base) instead of arbitrary sub-16px sizes",
      })),
    );
    expect(violations).toEqual([]);
  });

  test("no raw z-10..z-50 utilities in components or mobile", () => {
    const re = /(?:^|[\s"'`:({[,])(z-(?:10|20|30|40|50))(?![\w-])/g;
    const violations = scanFiles((line, lineNo, file) =>
      Array.from(line.matchAll(re)).map((m) => ({
        file,
        line: lineNo,
        snippet: m[1]!,
        reason: "Use semantic z-[var(--z-*)] ladder tokens for overlays, or z-[1] for local component stacking",
      })),
    );
    expect(violations).toEqual([]);
  });

  test("no hardcoded Tailwind palette colors in components or mobile", () => {
    const re =
      /\b(?:bg|text|border|ring|fill|stroke)-(?:amber|emerald|zinc|slate|gray|stone|indigo|violet|purple|pink|rose|teal|cyan|sky|blue|green|yellow|orange|red)-\d{2,3}\b/g;
    const violations = scanFiles((line, lineNo, file) =>
      Array.from(line.matchAll(re)).map((m) => ({
        file,
        line: lineNo,
        snippet: m[0],
        reason: "Use semantic surface/status tokens (--surface-*, --status-*, --brand) instead of raw palette scales",
      })),
    );
    expect(violations).toEqual([]);
  });

  test("no ad-hoc [@media(hover:none)] workarounds in components or mobile", () => {
    const re = /\[@media\(hover:none\)\]/g;
    const violations = scanFiles((line, lineNo, file) =>
      Array.from(line.matchAll(re)).map((m) => ({
        file,
        line: lineNo,
        snippet: m[0],
        reason: "Use shared .touch-visible or .touch-inline-action utilities from base.css",
      })),
    );
    expect(violations).toEqual([]);
  });
});
