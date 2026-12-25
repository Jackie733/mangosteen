import { describe, expect, test } from "bun:test";
import {
  DEFAULT_OUTPUT_LANGUAGE,
  detectLanguageFromText,
  normalizeOutputLanguage,
  resolveConfiguredOutputLanguage,
} from "../../src/core/language.ts";

describe("Output Language Resolution", () => {
  test("normalizes valid language codes and rejects invalid ones", () => {
    expect(DEFAULT_OUTPUT_LANGUAGE).toBe("auto");
    expect(normalizeOutputLanguage("zh-CN")).toBe("zh-CN");
    expect(normalizeOutputLanguage("en")).toBe("en");
    expect(normalizeOutputLanguage("auto")).toBe("auto");
    expect(normalizeOutputLanguage("fr")).toBeUndefined();
  });

  test("detects Chinese vs English text accurately", () => {
    expect(detectLanguageFromText("请帮我重构登录模块")).toBe("zh-CN");
    expect(detectLanguageFromText("Please refactor the authentication middleware cleanly")).toBe("en");
  });

  test("resolves precedence: project > hub > default (preserving auto for prompt directives)", () => {
    expect(resolveConfiguredOutputLanguage({ projectLanguage: "en", hubLanguage: "zh-CN" })).toBe("en");
    expect(resolveConfiguredOutputLanguage({ hubLanguage: "zh-CN" })).toBe("zh-CN");
    expect(resolveConfiguredOutputLanguage({})).toBe("auto");
  });
});
