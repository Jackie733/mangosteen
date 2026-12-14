import { describe, expect, test } from "bun:test";
import { DEFAULT_FOREGROUND_SERVE_PORT, resolveForegroundServePort } from "../../src/cli/index.ts";
import { parseCliArgs } from "../../src/cli/args.ts";

describe("前台 mgs serve 的默认访问地址", () => {
  test("默认使用稳定端口，显式 --port 仍可覆盖或申请随机端口", () => {
    expect(DEFAULT_FOREGROUND_SERVE_PORT).toBe(4318);
    expect(resolveForegroundServePort(undefined)).toBe(4318);
    expect(resolveForegroundServePort(true)).toBe(4318);
    expect(resolveForegroundServePort("4317")).toBe(4317);
    expect(resolveForegroundServePort("0")).toBe(0);
  });
});

describe("Hub flag parsing", () => {
  test("--hub and --single are boolean and never consume a following positional", () => {
    for (const argv of [["serve", "--hub", "project"], ["--hub", "serve", "project"]]) {
      const parsed = parseCliArgs(argv);
      expect(parsed.command).toBe("serve");
      expect(parsed.flags.get("hub")).toBe(true);
      expect(parsed.positionals).toEqual(["project"]);
    }
    const singleParsed = parseCliArgs(["serve", "--single", "project"]);
    expect(singleParsed.command).toBe("serve");
    expect(singleParsed.flags.get("single")).toBe(true);
    expect(singleParsed.positionals).toEqual(["project"]);
  });
});
