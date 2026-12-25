import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendTaskMessage,
  createTask,
  getTask,
  initProject,
  resolvePasteBlocksFromHints,
} from "../../src/core/engine.ts";
import { validateTaskMessage } from "../../src/core/validate/task.ts";
import {
  assembleTextWithPasteBlocks,
  buildPasteBlockHint,
  detectPasteKind,
  sha256Hex,
  shouldFoldPaste,
  splitMessageWithPasteBlocks,
} from "../../src/web/lib/composerPaste.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mgs-paste-blocks-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("M3 Mid-Size Paste Folding", () => {
  test("pure-TS sha256Hex matches Node crypto SHA-256 for ASCII and UTF-8 text", () => {
    const samples = [
      "",
      "hello world",
      "export function add(a: number, b: number) {\n  return a + b;\n}",
      "中文日志报错：连接超时 🚀\n第二行\n第三行\n第四行",
    ];
    for (const s of samples) {
      const expected = createHash("sha256").update(s, "utf8").digest("hex");
      expect(sha256Hex(s)).toBe(expected);
    }
  });

  test("shouldFoldPaste enforces 20-line / 1000-char threshold and <= 32KB ceiling", () => {
    expect(shouldFoldPaste(Array.from({ length: 19 }, (_, i) => `line${i + 1}`).join("\n"))).toBe(false);
    expect(shouldFoldPaste(Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n"))).toBe(true);
    expect(shouldFoldPaste("a".repeat(999))).toBe(false);
    expect(shouldFoldPaste("a".repeat(1000))).toBe(true);
    expect(shouldFoldPaste("x".repeat(33 * 1024))).toBe(false);
  });

  test("detectPasteKind distinguishes editor HTML & code from plain prose", () => {
    const code = "export function foo() {\n  const x = 1;\n  return x + 1;\n}";
    expect(
      detectPasteKind(
        code,
        '<div style="font-family: Menlo, monospace; white-space: pre;">code</div>',
      ),
    ).toBe("code");
    expect(detectPasteKind(code)).toBe("code");
    expect(
      detectPasteKind("第一段说明文档\n第二段需求背景\n第三段验收标准\n第四段注意事项"),
    ).toBe("text");
  });

  test("server-side resolvePasteBlocksFromHints handles /plan prefixes, duplicates, and drops edited hints gracefully", () => {
    const snippet = "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;";
    const hint = buildPasteBlockHint(snippet, "code");
    const fullText = `/plan 帮我重构这两段代码\n\n${snippet}\n\n以及重复段：\n\n${snippet}`;

    const blocks = resolvePasteBlocksFromHints(fullText, [hint, hint]);
    expect(blocks).toHaveLength(2);
    expect(fullText.slice(blocks[0]!.start, blocks[0]!.end)).toBe(snippet);
    expect(fullText.slice(blocks[1]!.start, blocks[1]!.end)).toBe(snippet);
    expect(blocks[0]!.end).toBeLessThan(blocks[1]!.start);
    expect(blocks[0]!.kind).toBe("code");
    expect(blocks[0]!.lineCount).toBe(4);

    // Unlocated hint (modified text) is dropped silently without throwing
    const badHint = { ...hint, sha256: "0".repeat(64) };
    expect(resolvePasteBlocksFromHints(fullText, [badHint, hint])).toHaveLength(1);
  });

  test("appendTaskMessage persists server-resolved pasteBlocks and preserves full text for agents", async () => {
    const dir = makeTempDir();
    await initProject(dir);
    const task = await createTask(dir, { title: "Paste test" });

    const snippet = "Error: ECONNREFUSED\n  at Socket.onError (net.js:12)\n  at emit (events.js:4)\n  at done (main.js:9)";
    const { text, pasteBlockHints } = assembleTextWithPasteBlocks("帮我看看这个报错", [
      { text: snippet, kind: "code" },
    ]);

    const { message } = await appendTaskMessage(dir, task.id, {
      role: "user",
      text,
      pasteBlockHints,
    });

    expect(message.text).toContain(snippet);
    expect(message.pasteBlocks).toHaveLength(1);
    const block = message.pasteBlocks![0]!;
    expect(message.text.slice(block.start, block.end)).toBe(snippet);

    // Reload from disk to verify Schema v7 validation passes
    const reloaded = getTask(dir, task.id).state;
    const savedMsg = reloaded.messages.find((m) => m.id === message.id)!;
    expect(savedMsg.pasteBlocks).toEqual(message.pasteBlocks);

    // Client segment splitter reconstructs text + folded paste chip cleanly
    const segments = splitMessageWithPasteBlocks(savedMsg.text, savedMsg.pasteBlocks);
    expect(segments).toHaveLength(2);
    expect(segments[0]).toEqual({ type: "text", text: "帮我看看这个报错" });
    expect(segments[1]).toMatchObject({ type: "paste", text: snippet });
  });

  test("validateTaskMessage rejects overlapping or out-of-bounds pasteBlocks", () => {
    const base = {
      id: "msg-abc123",
      role: "user",
      at: Date.now(),
      text: "0123456789",
    };
    expect(() =>
      validateTaskMessage({
        ...base,
        pasteBlocks: [
          { start: 0, end: 6, lineCount: 4 },
          { start: 5, end: 9, lineCount: 4 },
        ],
      }),
    ).toThrow();
    expect(() =>
      validateTaskMessage({
        ...base,
        pasteBlocks: [{ start: 0, end: 20, lineCount: 4 }],
      }),
    ).toThrow();
  });
});
