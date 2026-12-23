import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as fc from "fast-check";

export { fc };

const ENV_SEED = process.env.MANGOSTEEN_PBT_SEED ? Number(process.env.MANGOSTEEN_PBT_SEED) : undefined;
const ENV_RUNS = process.env.MANGOSTEEN_PBT_RUNS ? Number(process.env.MANGOSTEEN_PBT_RUNS) : undefined;

/**
 * Standard fast-check parameters for pure/in-memory properties.
 * Supports `MANGOSTEEN_PBT_SEED` and `MANGOSTEEN_PBT_RUNS` for deterministic replay or deep fuzzing.
 */
export function pbtParams<T = unknown>(overrides: fc.Parameters<T> = {}): fc.Parameters<T> {
  const baseRuns = Number.isFinite(ENV_RUNS) && (ENV_RUNS ?? 0) > 0 ? Math.floor(ENV_RUNS!) : 60;
  return {
    numRuns: baseRuns,
    ...(Number.isFinite(ENV_SEED) ? { seed: Math.floor(ENV_SEED!) } : {}),
    ...overrides,
  };
}

/**
 * Smaller default run budget for properties that spawn real Git subprocesses or hit disk.
 */
export function ioPbtParams<T = unknown>(overrides: fc.Parameters<T> = {}): fc.Parameters<T> {
  const baseRuns = Number.isFinite(ENV_RUNS) && (ENV_RUNS ?? 0) > 0 ? Math.max(4, Math.floor(ENV_RUNS! / 6)) : 12;
  return {
    numRuns: baseRuns,
    ...(Number.isFinite(ENV_SEED) ? { seed: Math.floor(ENV_SEED!) } : {}),
    ...overrides,
  };
}

export interface TempDirManager {
  makeTempDir(prefix?: string): string;
  makeTempGitRepo(opts?: { branch?: string; initialFile?: string; initialContent?: string }): string;
  cleanup(): void;
}

export function createTempDirManager(): TempDirManager {
  const dirs: string[] = [];
  return {
    makeTempDir(prefix = "mgs-pbt-"): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    makeTempGitRepo(opts = {}): string {
      const branch = opts.branch ?? "main";
      const file = opts.initialFile ?? "README.md";
      const content = opts.initialContent ?? "# demo\n";
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-pbt-repo-"));
      dirs.push(repo);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
      git("init", "-b", branch);
      git("config", "user.name", "PBT Runner");
      git("config", "user.email", "pbt@example.com");
      git("config", "commit.gpgsign", "false");
      const fullFile = path.join(repo, file);
      fs.mkdirSync(path.dirname(fullFile), { recursive: true });
      fs.writeFileSync(fullFile, content, "utf8");
      git("add", file);
      git("commit", "-m", "init");
      return repo;
    },
    cleanup(): void {
      while (dirs.length > 0) {
        const dir = dirs.pop()!;
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
    },
  };
}

const HEX_CHARS = "0123456789abcdef".split("");
const LOWER_ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789".split("");
const SAFE_SEG_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_-".split("");
const CJK_POOL = ["中", "文", "测", "试", "附", "件", "修", "复", "分", "支", "任", "务", "山", "竹", "🚀", "🧪"];

export const arbHexSha: fc.Arbitrary<string> = fc.string({
  unit: fc.constantFrom(...HEX_CHARS),
  minLength: 40,
  maxLength: 40,
});

export const arbShortId: fc.Arbitrary<string> = fc
  .tuple(
    fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split("")),
    fc.string({ unit: fc.constantFrom(...LOWER_ALNUM), minLength: 3, maxLength: 12 }),
  )
  .map(([head, tail]) => `${head}${tail}`);

export const arbTaskId: fc.Arbitrary<string> = fc
  .string({ unit: fc.constantFrom(...LOWER_ALNUM), minLength: 6, maxLength: 16 })
  .map((id) => `task-${id}`);

export const arbBranchSegment: fc.Arbitrary<string> = fc
  .tuple(
    fc.constantFrom(...LOWER_ALNUM),
    fc.string({ unit: fc.constantFrom(...SAFE_SEG_CHARS), minLength: 0, maxLength: 14 }),
  )
  .map(([head, tail]) => `${head}${tail}`)
  .filter((seg) => !seg.endsWith(".lock") && !seg.includes("..") && seg !== "HEAD");

export const arbBranchName: fc.Arbitrary<string> = fc
  .array(arbBranchSegment, { minLength: 1, maxLength: 3 })
  .map((parts) => parts.join("/"))
  .filter((name) => name !== "HEAD" && !name.endsWith(".lock"));

export const arbSafeRelPath: fc.Arbitrary<string> = fc
  .array(
    fc
      .tuple(
        fc.constantFrom(...LOWER_ALNUM),
        fc.string({ unit: fc.constantFrom(...SAFE_SEG_CHARS, "."), minLength: 0, maxLength: 12 }),
      )
      .map(([a, b]) => `${a}${b}`)
      .filter((seg) => seg !== "." && seg !== ".." && !seg.endsWith(".") && !seg.includes("..")),
    { minLength: 1, maxLength: 4 },
  )
  .map((parts) => parts.join("/"));

export const arbMultilingualText: fc.Arbitrary<string> = fc.oneof(
  fc.string({ minLength: 0, maxLength: 80 }),
  fc.array(fc.constantFrom(...CJK_POOL, "a", "B", "1", " ", "-", "_", ".", "/", "\n"), {
    minLength: 1,
    maxLength: 48,
  }).map((arr) => arr.join("")),
);

export const arbShellMetaString: fc.Arbitrary<string> = fc.oneof(
  fc.string({ minLength: 0, maxLength: 40 }),
  fc
    .array(
      fc.constantFrom(
        "a",
        "b",
        " ",
        "'",
        '"',
        "`",
        "$",
        "(",
        ")",
        "{",
        "}",
        ";",
        "&",
        "|",
        "\n",
        "\\",
        "/",
        "=",
        "#",
      ),
      { minLength: 1, maxLength: 24 },
    )
    .map((arr) => arr.join("")),
);
