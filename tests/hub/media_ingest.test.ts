import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { attachmentFileName, normalizeAttachmentCaption, taskAttachmentsDir } from "../../src/core/attachments.ts";
import {
  appendTaskMessage,
  cleanupTaskWorktree,
  createTask,
  createTaskWorktree,
  deleteTaskAttachment,
  ensureGeneralTaskScratchDir,
  ensureGeneralWorkspaceInitializedSync,
  ingestTaskGeneratedAttachments,
  initProject,
  mergeTaskToMain,
  readTaskState,
  serveTaskAttachment,
  serveTaskDiffImage,
  serveWorktreeImage,
} from "../../src/core/engine.ts";
import {
  MAX_ATTACHMENTS_PER_ITEM,
  MAX_ATTACHMENT_CAPTION_CHARS,
  MAX_TASK_ATTACHMENTS,
  type RunTokenUsage,
} from "../../src/core/types.ts";
import { driveCodexAppServerProcess } from "../../src/hub/codex_app_server.ts";
import { createAcpDriver } from "../../src/hub/drivers/acp_driver.ts";
import { AGY_ACP_PROFILE } from "../../src/hub/drivers/acp_profiles.ts";
import {
  collectAndIngestRunMedia,
  snapshotTrustedRunImages,
  type CapturedGeneratedMedia,
} from "../../src/hub/media_ingest.ts";
import { resolveModelSpec } from "../../src/hub/pricing.ts";
import { promoteGeneralTaskToProject } from "../../src/hub/promote.ts";
import type { PartialTraceEvent } from "../../src/hub/stream_adapters.ts";

// Valid minimal 1x1 transparent PNG.
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const VALID_PNG_BYTES = Buffer.from(VALID_PNG_BASE64, "base64");

// Valid minimal JPEG header + EOI bytes (passes JPEG magic check).
const VALID_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

const tempDirs: string[] = [];
const prevHubDir = process.env.MANGOSTEEN_HUB_DIR;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (prevHubDir === undefined) {
    delete process.env.MANGOSTEEN_HUB_DIR;
  } else {
    process.env.MANGOSTEEN_HUB_DIR = prevHubDir;
  }
});

function createFakeChildProcess(): {
  child: ChildProcess;
  stdinChunks: string[];
  emitStdoutJson: (payload: Record<string, unknown>) => void;
  closeChild: (code?: number) => void;
} {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  stdin.on("data", (buf: Buffer) => {
    stdinChunks.push(buf.toString("utf8"));
  });
  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 99999,
    kill: () => true,
  }) as unknown as ChildProcess;

  return {
    child,
    stdinChunks,
    emitStdoutJson: (payload) => {
      stdout.write(`${JSON.stringify(payload)}\n`);
    },
    closeChild: (code = 0) => {
      stdout.end();
      emitter.emit("close", code);
    },
  };
}

describe("Codex app-server multimodal & token delta", () => {
  test("passes localImage inputs, captures imageGeneration & imageView without base64 trace bloat, and computes resumed token deltas without double counting", async () => {
    const tmp = makeTempDir("mgs-codex-mm-");
    const inputImg = path.join(tmp, "sketch.png");
    const generatedImg = path.join(tmp, "moon.png");
    fs.writeFileSync(inputImg, VALID_PNG_BYTES);
    fs.writeFileSync(generatedImg, VALID_PNG_BYTES);

    const fake = createFakeChildProcess();
    const traceEvents: PartialTraceEvent[] = [];
    const capturedMedia: CapturedGeneratedMedia[] = [];
    const reportedUsages: RunTokenUsage[] = [];
    let finalReply = "";
    let turnStartInput: unknown = null;

    let stdinLineBuf = "";
    fake.child.stdin!.on("data", (buf: Buffer) => {
      stdinLineBuf += buf.toString("utf8");
      let nl = stdinLineBuf.indexOf("\n");
      while (nl !== -1) {
        const line = stdinLineBuf.slice(0, nl).trim();
        stdinLineBuf = stdinLineBuf.slice(nl + 1);
        nl = stdinLineBuf.indexOf("\n");
        if (!line) continue;
        const req = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (req.method === "initialize" && req.id !== undefined) {
          fake.emitStdoutJson({ jsonrpc: "2.0", id: req.id, result: { serverInfo: { name: "codex" } } });
        } else if (req.method === "thread/resume" && req.id !== undefined) {
          fake.emitStdoutJson({
            jsonrpc: "2.0",
            id: req.id,
            result: { thread: { id: "thread-moon-1" } },
          });
        } else if (req.method === "turn/start" && req.id !== undefined) {
          turnStartInput = req.params?.input;
          fake.emitStdoutJson({ jsonrpc: "2.0", id: req.id, result: { turn: { id: "turn-2" } } });
          fake.emitStdoutJson({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-2" } } });

          // Simulate a resumed thread where Run 1 already spent 13,443 in (10,368 cached) / 12 out = 13,455 total.
          // Step 1 of Run 2 uses 13,657 in (13,440 cached) / 94 out = 13,751 -> thread total = 27,100 in / 106 out.
          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "thread/tokenUsage/updated",
            params: {
              tokenUsage: {
                total: { inputTokens: 27100, cachedInputTokens: 23808, outputTokens: 106, totalTokens: 27206 },
                last: { inputTokens: 13657, cachedInputTokens: 13440, outputTokens: 94, totalTokens: 13751 },
              },
            },
          });

          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "item/started",
            params: { item: { id: "view-1", type: "imageView", path: inputImg } },
          });
          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "item/completed",
            params: { item: { id: "view-1", type: "imageView", path: inputImg, durationMs: 12 } },
          });

          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "item/started",
            params: { item: { id: "img-1", type: "imageGeneration", status: "inProgress" } },
          });
          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              item: {
                id: "img-1",
                type: "imageGeneration",
                status: "completed",
                revisedPrompt: "写实风格的满月",
                savedPath: generatedImg,
                result: VALID_PNG_BASE64,
                startedAtMs: 1000,
                completedAtMs: 18500,
              },
            },
          });

          // Step 2 of Run 2 uses 20,299 in (18,048 cached) / 17 out = 20,316 -> thread total = 47,399 in / 123 out.
          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "thread/tokenUsage/updated",
            params: {
              tokenUsage: {
                total: { inputTokens: 47399, cachedInputTokens: 41856, outputTokens: 123, totalTokens: 47522 },
                last: { inputTokens: 20299, cachedInputTokens: 18048, outputTokens: 17, totalTokens: 20316 },
              },
            },
          });

          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "item/completed",
            params: { item: { id: "msg-final", type: "agentMessage", text: "生成好了，一轮满月 🌕" } },
          });
          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: { turn: { id: "turn-2", status: "completed" } },
          });
        }
      }
    });

    const handle = driveCodexAppServerProcess(fake.child, {
      cwd: tmp,
      prompt: "参考这张草图生成月亮",
      inputImages: [inputImg],
      resumedSessionId: "thread-moon-1",
      permissionPolicy: "write",
      externalSandboxActive: true,
      onTraceEvent: (ev) => traceEvents.push(ev),
      onGeneratedMedia: (m) => capturedMedia.push(m),
      onUsage: (u) => reportedUsages.push(u),
      onReplyText: (text) => {
        finalReply = text;
      },
      onApprovalRequest: () => true,
    });

    const res = await handle.done;
    expect(res.exitCode).toBe(0);
    expect(res.resumed).toBe(true);
    expect(finalReply).toBe("生成好了，一轮满月 🌕");

    // 1. Native localImage passed in turn/start input.
    expect(turnStartInput).toEqual([
      { type: "text", text: "参考这张草图生成月亮" },
      { type: "localImage", path: inputImg },
    ]);

    // 2. imageGeneration & imageView emitted cleanly as trace steps with accurate duration and no base64 dump.
    const imgEnd = traceEvents.find((e) => e.type === "tool.end" && e.toolName === "image_gen");
    expect(imgEnd).toBeDefined();
    if (imgEnd?.type === "tool.end") {
      expect(imgEnd.category).toBe("media");
      expect(imgEnd.durationMs).toBe(17500);
      expect(imgEnd.output).toBe(generatedImg);
      expect(imgEnd.output).not.toContain("iVBORw0");
    }
    const viewEnd = traceEvents.find((e) => e.type === "tool.end" && e.toolName === "view_image");
    expect(viewEnd).toBeDefined();

    // 3. Generated media callback captured savedPath, base64 fallback, and revisedPrompt.
    expect(capturedMedia).toHaveLength(1);
    expect(capturedMedia[0]?.savedPath).toBe(generatedImg);
    expect(capturedMedia[0]?.caption).toBe("写实风格的满月");

    // 4. Token usage reports ONLY Run 2's delta (13,751 + 20,316 = 34,067), NOT cumulative thread total (47,522).
    const finalUsage = reportedUsages[reportedUsages.length - 1]!;
    expect(finalUsage).toEqual({
      inputTokens: 13657 + 20299,
      cacheReadTokens: 13440 + 18048,
      uncachedInputTokens: 13657 + 20299 - (13440 + 18048),
      cacheWriteTokens: 0,
      outputTokens: 94 + 17,
      reasoningTokens: 0,
      totalTokens: 13751 + 20316,
    });
  });
});

describe("Controlled media ingestion, markdown rewriting & security containment", () => {
  test("ingests Codex generated_images + base64 fallback and mirrors to general scratch dir with dedup", async () => {
    const tmp = makeTempDir("mgs-ingest-codex-");
    const hubDir = path.join(tmp, "hub");
    const codexHome = path.join(tmp, "codex-home");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
    const task = await createTask(generalRoot, { initialPrompt: "生成月亮图" });
    const scratchDir = ensureGeneralTaskScratchDir(task.id);

    const threadId = "01a2738a-bf1b-7a60-be6e-4a7ffbd92f48";
    const genDir = path.join(codexHome, "generated_images", threadId);
    fs.mkdirSync(genDir, { recursive: true });
    const savedMoon = path.join(genDir, "moon.png");
    fs.writeFileSync(savedMoon, VALID_PNG_BYTES);

    const startedAt = Date.now() - 100;
    const result = await collectAndIngestRunMedia({
      projectRoot: generalRoot,
      taskId: task.id,
      codeRoot: scratchDir,
      isGeneral: true,
      harness: "codex",
      sessionId: threadId,
      startedAt,
      replyText: "生成好了，一轮写实风格的满月 🌕",
      capturedMedia: [
        {
          savedPath: savedMoon,
          base64Data: VALID_PNG_BASE64,
          caption: "写实风格的满月",
          origin: "codex_image_gen",
        },
      ],
      overrides: { codexHome },
    });

    expect(result.attachments).toHaveLength(1);
    const att = result.attachments[0]!;
    expect(att.source).toBe("assistant");
    expect(att.mimeType).toBe("image/png");
    expect(att.caption).toBe("写实风格的满月");
    expect(result.rewrittenReplyText).toBe("生成好了，一轮写实风格的满月 🌕");

    // Stored in task attachments and servable via task attachment endpoint helper.
    const served = serveTaskAttachment(generalRoot, task.id, att.id);
    expect(served.bytes.equals(VALID_PNG_BYTES)).toBe(true);

    // Mirrored into general scratch dir for ScratchFilesTab visibility.
    expect(fs.existsSync(path.join(scratchDir, "moon.png"))).toBe(true);

    // Persisted in task.json attachments list.
    const reloaded = readTaskState(generalRoot, task.id);
    expect(reloaded.attachments.some((a) => a.id === att.id)).toBe(true);
  });

  test("ingests AGY brain image, rewrites Markdown img + file:// link to mgs-attachment://, skips code fences, and blocks untrusted paths/symlinks", async () => {
    const tmp = makeTempDir("mgs-ingest-agy-");
    const hubDir = path.join(tmp, "hub");
    const agyBrainBase = path.join(tmp, "agy-brain");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
    const task = await createTask(generalRoot, { initialPrompt: "生成太阳图" });
    const scratchDir = ensureGeneralTaskScratchDir(task.id);

    const convId = "6ca7fba5-f87b-4553-a200-9958f5d62d61";
    const convDir = path.join(agyBrainBase, convId);
    const otherConvDir = path.join(agyBrainBase, "other-session-secret");
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(otherConvDir, { recursive: true });

    const sunImg = path.join(convDir, "sun_123.jpg");
    fs.writeFileSync(sunImg, VALID_JPEG_BYTES);

    // Untrusted files: cross-session image, symlink escaping root, fake png.
    const secretImg = path.join(otherConvDir, "secret.png");
    fs.writeFileSync(secretImg, VALID_PNG_BYTES);
    const escapingSymlink = path.join(convDir, "escape.png");
    fs.symlinkSync(secretImg, escapingSymlink);
    const fakePng = path.join(convDir, "fake.png");
    fs.writeFileSync(fakePng, "not actually a png file", "utf8");

    const preRunSnapshot = snapshotTrustedRunImages({
      harness: "agy",
      codeRoot: scratchDir,
      isGeneral: true,
      existingSessionId: undefined,
      overrides: { agyBrainBase },
    });

    const rawReply = [
      "太阳图片已经生成好了！",
      "",
      `![太阳](${sunImg})`,
      "",
      `图片路径：[sun_123.jpg](file://${sunImg})`,
      `越权图：![越权](${secretImg})`,
      `符号链接：![软链](${escapingSymlink})`,
      `伪造图：![伪造](${fakePng})`,
      "",
      "```markdown",
      `![代码块里的示例](${sunImg})`,
      "```",
    ].join("\n");

    const result = await collectAndIngestRunMedia({
      projectRoot: generalRoot,
      taskId: task.id,
      codeRoot: scratchDir,
      isGeneral: true,
      harness: "agy",
      sessionId: convId,
      startedAt: Date.now() - 500,
      replyText: rawReply,
      preRunSnapshot,
      overrides: { agyBrainBase },
    });

    // Only the legitimate sun image inside this session's brain dir is ingested.
    expect(result.attachments).toHaveLength(1);
    const att = result.attachments[0]!;
    expect(att.mimeType).toBe("image/jpeg");

    // Legitimate image & file:// link rewritten to portable mgs-attachment:// URI.
    expect(result.rewrittenReplyText).toContain(`![太阳](mgs-attachment://${att.id})`);
    expect(result.rewrittenReplyText).toContain(`[sun_123.jpg](mgs-attachment://${att.id})`);
    // Fenced code block remains untouched.
    expect(result.rewrittenReplyText).toContain(`![代码块里的示例](${sunImg})`);
    // Untrusted paths were NOT ingested or rewritten.
    expect(result.rewrittenReplyText).toContain(`![越权](${secretImg})`);
    expect(result.rewrittenReplyText).toContain(`![软链](${escapingSymlink})`);
    expect(result.rewrittenReplyText).toContain(`![伪造](${fakePng})`);

    // Mirrored into scratch for general Files panel.
    expect(fs.existsSync(path.join(scratchDir, "sun_123.jpg"))).toBe(true);
  });

  test("serveWorktreeImage serves valid worktree PNG/SVG with sandbox CSP and rejects traversal, symlinks, and non-images", async () => {
    const tmp = makeTempDir("mgs-wt-img-");
    const repo = path.join(tmp, "repo");
    const outside = path.join(tmp, "outside.png");
    fs.mkdirSync(path.join(repo, "public"), { recursive: true });
    fs.writeFileSync(outside, VALID_PNG_BYTES);
    fs.writeFileSync(path.join(repo, "public", "hero.png"), VALID_PNG_BYTES);
    fs.writeFileSync(path.join(repo, "public", "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    fs.writeFileSync(path.join(repo, "public", "code.ts"), "export const x = 1;");
    fs.writeFileSync(path.join(repo, "public", "bad.png"), "not-a-png");
    fs.symlinkSync(outside, path.join(repo, "public", "link.png"));

    const png = serveWorktreeImage(repo, "public/hero.png");
    expect(png.mimeType).toBe("image/png");
    expect(png.headers["Content-Security-Policy"]).toBe("sandbox");
    expect(png.headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(png.bytes.equals(VALID_PNG_BYTES)).toBe(true);

    const svg = serveWorktreeImage(repo, "public/icon.svg");
    expect(svg.mimeType).toBe("image/svg+xml");
    expect(svg.headers["Content-Security-Policy"]).toBe("sandbox");

    expect(() => serveWorktreeImage(repo, "../outside.png")).toThrow();
    expect(() => serveWorktreeImage(repo, "public/link.png")).toThrow();
    expect(() => serveWorktreeImage(repo, "public/code.ts")).toThrow();
    expect(() => serveWorktreeImage(repo, "public/bad.png")).toThrow();
  });

  test("adds --add-dir for AGY ACP when extraDirs exist and resolves builtin pricing for gemini-4-neon", async () => {
    const tmp = makeTempDir("mgs-agy-cmd-");
    await initProject(tmp, { name: "Demo" });
    const attDir = path.join(tmp, "attachments");
    const extraDir2 = path.join(tmp, "extra2");
    fs.mkdirSync(attDir, { recursive: true });
    fs.mkdirSync(extraDir2, { recursive: true });

    const agyDriver = createAcpDriver(AGY_ACP_PROFILE);
    const spawn = agyDriver.resolveSpawn({
      target: { harness: "agy", model: "gemini-4-neon" },
      action: "turn",
      structuredJsonEnabled: true,
      rpcFallbackHarnesses: new Set(),
      commandBuilderAvailable: false,
      extraDirs: [attDir, attDir, extraDir2, path.join(tmp, "nonexistent")],
    });
    expect(spawn.args).toEqual(["acp", "--add-dir", attDir, "--add-dir", extraDir2]);

    const spec = resolveModelSpec("agy", "gemini-4-neon");
    expect(spec.source).toBe("builtin");
    expect(spec.input).toBeGreaterThan(0);
    expect(spec.output).toBeGreaterThan(0);
  });

  test("serves the exact delivered Git commit image after worktree removal and preserves exact Git filename characters", async () => {
    const tmp = makeTempDir("mgs-diff-rev-");
    const repo = path.join(tmp, "repo");
    const hubDir = path.join(tmp, "hub");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "README.md"), "# repo\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    await initProject(repo, { name: "DiffRev" });
    const task = await createTask(repo, { title: "add banner", worktree: { enabled: true } });
    const wt = await createTaskWorktree(repo, task.id);

    // Build two distinct valid PNG payloads (different trailing tEXt/comment bytes after IEND or distinct PNG headers).
    const pngV1 = Buffer.concat([VALID_PNG_BYTES, Buffer.from("v1")]);
    const pngV2 = Buffer.concat([VALID_PNG_BYTES, Buffer.from("v2-later-main-change")]);
    const exactFileName = " spaced\\banner .png";
    fs.writeFileSync(path.join(wt.path!, exactFileName), pngV1);

    // Before merge (live worktree), serveTaskDiffImage preserves exact spaces and literal backslash on Linux.
    const liveServed = await serveTaskDiffImage(repo, task.id, exactFileName);
    expect(liveServed.bytes.equals(pngV1)).toBe(true);

    // Merge to main and clean up the task worktree.
    await mergeTaskToMain(repo, task.id, { commitMessage: "feat: add banner" });
    await cleanupTaskWorktree(repo, task.id, { force: true });

    // Mutate and then delete the file on main's live checkout.
    fs.writeFileSync(path.join(repo, exactFileName), pngV2);
    execFileSync("git", ["add", "--", exactFileName], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: overwrite banner on main"], { cwd: repo, stdio: "ignore" });
    fs.rmSync(path.join(repo, exactFileName));

    // Diff image endpoint MUST still serve the delivered commit's exact pngV1 bytes, not main's pngV2 or 404!
    const deliveredServed = await serveTaskDiffImage(repo, task.id, exactFileName);
    expect(deliveredServed.bytes.equals(pngV1)).toBe(true);
    expect(deliveredServed.headers["Content-Security-Policy"]).toBe("sandbox");

    // Exact path validation rejects trimmed/rewritten paths instead of silently aliasing them.
    expect(() => serveWorktreeImage(repo, " leading-missing.png ")).toThrow();
  });

  test("enforces UTF-8 byte cap on multibyte captions, preserves message-referenced files on delete, and deduplicates at task attachment limit", async () => {
    const tmp = makeTempDir("mgs-att-life-");
    const hubDir = path.join(tmp, "hub");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;
    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
    const task = await createTask(generalRoot, { initialPrompt: "附件生命周期" });

    // 1. Multibyte Chinese caption (900 chars = 2700 UTF-8 bytes > 2000 byte limit) truncates safely by UTF-8 bytes
    //    before disk write and persists cleanly without throwing corrupt_record!
    const longChineseCaption = "月亮".repeat(450);
    const normalized = normalizeAttachmentCaption(longChineseCaption)!;
    expect(Buffer.byteLength(normalized, "utf8")).toBeLessThanOrEqual(MAX_ATTACHMENT_CAPTION_CHARS);

    const ingested = await ingestTaskGeneratedAttachments(generalRoot, task.id, [
      { name: "moon.png", bytes: VALID_PNG_BYTES, caption: longChineseCaption },
    ]);
    expect(ingested).toHaveLength(1);
    const moonAtt = ingested[0]!;
    expect(Buffer.byteLength(moonAtt.caption ?? "", "utf8")).toBeLessThanOrEqual(MAX_ATTACHMENT_CAPTION_CHARS);

    // 2. Attach moonAtt to a persisted message, then delete from task.attachments -> physical file MUST stay intact!
    await appendTaskMessage(generalRoot, task.id, {
      role: "assistant",
      text: "保留引用测试",
      attachments: [moonAtt],
    });
    const attFilePath = path.join(taskAttachmentsDir(generalRoot, task.id), attachmentFileName(moonAtt));
    await deleteTaskAttachment(generalRoot, task.id, moonAtt.id);
    expect(fs.existsSync(attFilePath)).toBe(true);
    expect(serveTaskAttachment(generalRoot, task.id, moonAtt.id).bytes.equals(VALID_PNG_BYTES)).toBe(true);

    // Unreferenced attachment's physical file IS deleted when removed from task.attachments.
    const unrefIngested = await ingestTaskGeneratedAttachments(generalRoot, task.id, [
      { name: "temp.jpg", bytes: VALID_JPEG_BYTES },
    ]);
    const unrefAtt = unrefIngested[0]!;
    const unrefFilePath = path.join(taskAttachmentsDir(generalRoot, task.id), attachmentFileName(unrefAtt));
    expect(fs.existsSync(unrefFilePath)).toBe(true);
    await deleteTaskAttachment(generalRoot, task.id, unrefAtt.id);
    expect(fs.existsSync(unrefFilePath)).toBe(false);

    // 3. Fill task.attachments up to MAX_TASK_ATTACHMENTS (120); deduplicating an existing image MUST still succeed!
    const fillerTask = await createTask(generalRoot, { initialPrompt: "上限去重测试" });
    const firstBytes = Buffer.concat([VALID_PNG_BYTES, Buffer.from("slot-0")]);
    const batchSize = MAX_ATTACHMENTS_PER_ITEM;
    for (let start = 0; start < MAX_TASK_ATTACHMENTS; start += batchSize) {
      const batch = [];
      for (let i = start; i < Math.min(start + batchSize, MAX_TASK_ATTACHMENTS); i += 1) {
        batch.push({
          name: `img-${i}.png`,
          bytes: Buffer.concat([VALID_PNG_BYTES, Buffer.from(`slot-${i}`)]),
        });
      }
      await ingestTaskGeneratedAttachments(generalRoot, fillerTask.id, batch);
    }
    const atLimitState = readTaskState(generalRoot, fillerTask.id);
    expect(atLimitState.attachments).toHaveLength(MAX_TASK_ATTACHMENTS);

    const existingSlot0Id = atLimitState.attachments[0]!.id;
    const brandNewBytes = Buffer.concat([VALID_PNG_BYTES, Buffer.from("slot-121-new")]);
    const dedupResult = await ingestTaskGeneratedAttachments(generalRoot, fillerTask.id, [
      { name: "brand-new.png", bytes: brandNewBytes },
      { name: "reused-slot-0.png", bytes: firstBytes },
    ]);
    // Brand-new image rejected at limit, existing slot-0 image reused without adding a 121st slot!
    expect(dedupResult).toHaveLength(1);
    expect(dedupResult[0]!.id).toBe(existingSlot0Id);
    expect(readTaskState(generalRoot, fillerTask.id).attachments).toHaveLength(MAX_TASK_ATTACHMENTS);
  });

  test("skips indented code blocks and multi-backtick inline code, rewrites nested linked images cleanly, and stops Step 3 scan at gallery cap", async () => {
    const tmp = makeTempDir("mgs-ast-cap-");
    const hubDir = path.join(tmp, "hub");
    const agyBrainBase = path.join(tmp, "agy-brain");
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
    const task = await createTask(generalRoot, { initialPrompt: "AST与扫描上限" });
    const scratchDir = ensureGeneralTaskScratchDir(task.id);

    const convId = "conv-ast-1";
    const convDir = path.join(agyBrainBase, convId);
    fs.mkdirSync(convDir, { recursive: true });
    const imgPath = path.join(convDir, "nested.png");
    fs.writeFileSync(imgPath, VALID_PNG_BYTES);

    const rawReply = [
      `    ![indented code](${imgPath})`,
      "",
      `Inline: \`\` \`![multi-tick](${imgPath})\` \`\``,
      "",
      `[![嵌套图片](${imgPath})](file://${imgPath})`,
    ].join("\n");

    const res = await collectAndIngestRunMedia({
      projectRoot: generalRoot,
      taskId: task.id,
      codeRoot: scratchDir,
      isGeneral: true,
      harness: "agy",
      sessionId: convId,
      startedAt: Date.now() - 500,
      replyText: rawReply,
      overrides: { agyBrainBase },
    });

    expect(res.attachments).toHaveLength(1);
    const id = res.attachments[0]!.id;
    // Indented code block & multi-backtick inline code untouched.
    expect(res.rewrittenReplyText).toContain(`    ![indented code](${imgPath})`);
    expect(res.rewrittenReplyText).toContain(`\`\` \`![multi-tick](${imgPath})\` \`\``);
    // Both destinations in nested linked image rewritten cleanly with zero span corruption.
    expect(res.rewrittenReplyText).toContain(`[![嵌套图片](mgs-attachment://${id})](mgs-attachment://${id})`);

    // Step 3 cap: generate 15 unique images in scratch and ensure ingestion stops cleanly at MAX_ATTACHMENTS_PER_ITEM (12).
    const capTask = await createTask(generalRoot, { initialPrompt: "批量生图上限" });
    const capScratch = ensureGeneralTaskScratchDir(capTask.id);
    for (let i = 0; i < MAX_ATTACHMENTS_PER_ITEM + 3; i += 1) {
      fs.writeFileSync(
        path.join(capScratch, `batch-${String(i).padStart(2, "0")}.png`),
        Buffer.concat([VALID_PNG_BYTES, Buffer.from(`batch-${i}`)]),
      );
    }
    const capRes = await collectAndIngestRunMedia({
      projectRoot: generalRoot,
      taskId: capTask.id,
      codeRoot: capScratch,
      isGeneral: true,
      harness: "codex",
      startedAt: Date.now() - 1000,
      replyText: "批量完成",
    });
    expect(capRes.attachments).toHaveLength(MAX_ATTACHMENTS_PER_ITEM);
  });

  test("promotes image-heavy general conversations exceeding 20 MiB total attachments by enforcing the byte budget before creating target task", async () => {
    const tmp = makeTempDir("mgs-promote-budget-");
    const hubDir = path.join(tmp, "hub");
    const targetRepo = path.join(tmp, "target-repo");
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(targetRepo, { recursive: true });
    process.env.MANGOSTEEN_HUB_DIR = hubDir;

    execFileSync("git", ["init", "-b", "main"], { cwd: targetRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: targetRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: targetRepo, stdio: "ignore" });
    fs.writeFileSync(path.join(targetRepo, "index.ts"), "export {};\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: targetRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: targetRepo, stdio: "ignore" });

    const { root: generalRoot } = ensureGeneralWorkspaceInitializedSync();
    const generalTask = await createTask(generalRoot, { title: "大量高分辨率设计图" });

    // Create 4 valid PNG files of ~6 MiB each (~24 MiB total > 20 MiB MAX_ATTACHMENT_TOTAL_BYTES).
    const chunk = Buffer.alloc(6 * 1024 * 1024, 0x41);
    for (let i = 0; i < 4; i += 1) {
      const payload = Buffer.concat([VALID_PNG_BYTES, Buffer.from(`big-${i}`), chunk]);
      await ingestTaskGeneratedAttachments(generalRoot, generalTask.id, [
        { name: `render-${i}.png`, bytes: payload },
      ]);
      // Ensure distinct addedAt timestamps so newest-first ordering is deterministic.
      await new Promise((r) => setTimeout(r, 5));
    }

    const promoted = await promoteGeneralTaskToProject({
      sourceRoot: generalRoot,
      sourceTaskId: generalTask.id,
      targetRoot: targetRepo,
      useWorktree: false,
    });

    // Must succeed cleanly, carry 3 newest attachments (18 MiB <= 20 MiB), and note the skipped older attachment.
    expect(promoted.copiedAttachmentsCount).toBe(3);
    expect(promoted.task.attachments).toHaveLength(3);
    const sysMsg = promoted.task.messages.find((m) => m.role === "system")?.text ?? "";
    expect(sysMsg).toContain("跳过 1 个超出大小预算的较早附件");
  });

  test("Codex app-server sends fallbackInputImages on resume failure and reports fileId transparently when no local image is present", async () => {
    const tmp = makeTempDir("mgs-codex-fb-");
    const currImg = path.join(tmp, "curr.png");
    const prevImg = path.join(tmp, "prev.png");
    fs.writeFileSync(currImg, VALID_PNG_BYTES);
    fs.writeFileSync(prevImg, VALID_PNG_BYTES);

    const fake = createFakeChildProcess();
    const traceEvents: PartialTraceEvent[] = [];
    let turnStartInput: unknown = null;

    let stdinLineBuf = "";
    fake.child.stdin!.on("data", (buf: Buffer) => {
      stdinLineBuf += buf.toString("utf8");
      let nl = stdinLineBuf.indexOf("\n");
      while (nl !== -1) {
        const line = stdinLineBuf.slice(0, nl).trim();
        stdinLineBuf = stdinLineBuf.slice(nl + 1);
        nl = stdinLineBuf.indexOf("\n");
        if (!line) continue;
        const req = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (req.method === "initialize" && req.id !== undefined) {
          fake.emitStdoutJson({ jsonrpc: "2.0", id: req.id, result: { serverInfo: { name: "codex" } } });
        } else if (req.method === "thread/resume" && req.id !== undefined) {
          // Force resume failure -> transparent fallback to thread/start with fallbackFreshPrompt & fallbackInputImages!
          fake.emitStdoutJson({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "thread expired" } });
        } else if (req.method === "thread/start" && req.id !== undefined) {
          fake.emitStdoutJson({ jsonrpc: "2.0", id: req.id, result: { thread: { id: "thread-fresh-2" } } });
        } else if (req.method === "turn/start" && req.id !== undefined) {
          turnStartInput = req.params?.input;
          fake.emitStdoutJson({ jsonrpc: "2.0", id: req.id, result: { turn: { id: "turn-1" } } });
          fake.emitStdoutJson({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-1" } } });
          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              item: {
                id: "img-remote",
                type: "imageGeneration",
                status: "completed",
                revisedPrompt: "cloud image",
                fileId: "file_abc123",
              },
            },
          });
          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "item/completed",
            params: { item: { id: "msg-1", type: "agentMessage", text: "完成。" } },
          });
          fake.emitStdoutJson({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: { turn: { id: "turn-1", status: "completed" } },
          });
        }
      }
    });

    const handle = driveCodexAppServerProcess(fake.child, {
      cwd: tmp,
      prompt: "resume prompt",
      fallbackFreshPrompt: "fresh handoff prompt",
      inputImages: [currImg],
      fallbackInputImages: [currImg, prevImg],
      resumedSessionId: "expired-thread",
      permissionPolicy: "write",
      externalSandboxActive: true,
      onTraceEvent: (ev) => traceEvents.push(ev),
      onApprovalRequest: () => true,
    });

    const res = await handle.done;
    expect(res.exitCode).toBe(0);
    expect(res.resumed).toBe(false);
    expect(turnStartInput).toEqual([
      { type: "text", text: "fresh handoff prompt" },
      { type: "localImage", path: currImg },
      { type: "localImage", path: prevImg },
    ]);

    const imgEnd = traceEvents.find((e) => e.type === "tool.end" && e.toolName === "image_gen");
    expect(imgEnd?.type).toBe("tool.end");
    if (imgEnd?.type === "tool.end") {
      expect(imgEnd.output).toContain("file_abc123");
    }
  });
});
