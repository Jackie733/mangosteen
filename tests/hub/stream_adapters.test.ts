import { describe, expect, test } from "bun:test";
import {
  classifyToolName,
  extractTouchedFiles,
  formatToolInputBounded,
  formatToolOutputBounded,
  stripCliNoise,
  summarizeToolInput,
} from "../../src/hub/stream_adapters.ts";

describe("stream_adapters trace helpers", () => {
  test("classifies common coding agent tool categories accurately", () => {
    expect(classifyToolName("run_command")).toBe("bash");
    expect(classifyToolName("command_execution")).toBe("bash");
    expect(classifyToolName("read_file")).toBe("read");
    expect(classifyToolName("grep_search")).toBe("search");
    expect(classifyToolName("edit_file")).toBe("write");
    expect(classifyToolName("apply_patch")).toBe("write");
    expect(classifyToolName("web_search")).toBe("web");
    expect(classifyToolName("invoke_subagent")).toBe("subagent");
    expect(classifyToolName("mcp__github__list_prs")).toBe("mcp");
    expect(classifyToolName("invoke_subagent", { TypeName: "image-generator" })).toBe("media");
  });

  test("extracts touched file paths partitioned by read vs write", () => {
    expect(extractTouchedFiles("edit_file", { path: "src/app.ts" })).toEqual({
      all: ["src/app.ts"],
      read: [],
      written: ["src/app.ts"],
    });
    expect(extractTouchedFiles("read_file", { files: ["a.ts", "b.ts"] })).toEqual({
      all: ["a.ts", "b.ts"],
      read: ["a.ts", "b.ts"],
      written: [],
    });
  });

  test("summarizes and bounds tool inputs/outputs and strips CLI model fallback noise", () => {
    expect(summarizeToolInput({ command: "bun test tests/core/" })).toBe("bun test tests/core/");
    expect(formatToolInputBounded({ a: 1 }).text).toContain('"a": 1');
    expect(formatToolOutputBounded("ok").output).toBe("ok");
    expect(
      stripCliNoise('Model "foo" is not available right now; using "bar" instead.\nreal line'),
    ).toBe("real line");
  });
});
