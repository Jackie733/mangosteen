import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { MangosteenError } from "../../core/errors.ts";
import type { HarnessId } from "../../core/types.ts";
import { createHarnessStreamAdapter, type AdapterLineResult } from "../stream_adapters.ts";
import { isProtocolOnlyHarness } from "./acp_profiles.ts";
import type {
  DriverAttachOptions,
  DriverCapabilities,
  DriverRunResult,
  HarnessRunDriver,
  RunDriverSession,
} from "./types.ts";

const REPLY_TAIL_LIMIT = 64 * 1024;

function headlessCapabilities(resumedSessionId?: string, nativeReadOnly = false): DriverCapabilities {
  return {
    steerMode: "none",
    tokenStreaming: false,
    nativeResume: Boolean(resumedSessionId),
    osSandbox: nativeReadOnly ? "native" : "none",
  };
}

export const headlessCliDriver: HarnessRunDriver = {
  id: "headless_cli",
  canHandle: (ctx) => !isProtocolOnlyHarness(ctx.target.harness) && Boolean(ctx.built),
  resolveSpawn: (ctx) => {
    if (!ctx.built) {
      throw new MangosteenError("invalid_input", `Harness ${ctx.target.harness} 不支持 headless CLI 启动`);
    }
    return {
      command: ctx.built.command,
      args: ctx.built.args,
      displayCommand: ctx.built.displayCommand,
      stdioPipe: ctx.built.stdinPrompt !== undefined,
      ...(ctx.built.stdinPrompt !== undefined ? { stdinPrompt: ctx.built.stdinPrompt } : {}),
    };
  },
  capabilities: (ctx) =>
    headlessCapabilities(
      ctx.resumedSessionId,
      ctx.target.harness === "codex" &&
        (ctx.action === "review" || ctx.action === "summarize" || ctx.action === "plan"),
    ),
  attach: (child, options) => {
    const capabilities = headlessCapabilities(
      options.resumedSessionId,
      options.harness === "codex" &&
        (options.permissionPolicy === "active_review" || options.permissionPolicy === "plan"),
    );
    const adapter = createHarnessStreamAdapter(options.harness, options.model, options.structuredJsonEnabled, {
      isResumed: Boolean(options.resumedSessionId),
    });

    if (options.stdinPrompt !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE if child exits before consuming stdin.
      });
      child.stdin.end(options.stdinPrompt, "utf8");
    }

    let lineBuf = "";
    let replyTail = "";
    let flushed = false;
    let settled = false;
    let resolveDone!: (result: DriverRunResult) => void;
    const done = new Promise<DriverRunResult>((resolve) => {
      resolveDone = resolve;
    });

    const appendReplyTail = (text: string) => {
      if (!text) return;
      const next = replyTail + text;
      replyTail = next.length > REPLY_TAIL_LIMIT ? next.slice(next.length - REPLY_TAIL_LIMIT) : next;
    };

    const handleResult = (parsed: AdapterLineResult, hadTrailingNewline = true) => {
      if (parsed.sessionId) options.onSessionId(parsed.sessionId);
      if (parsed.effectiveModel || parsed.modelFallback) {
        options.onEffectiveModel?.({
          ...(parsed.effectiveModel ? { model: parsed.effectiveModel } : {}),
          ...(parsed.modelFallback ? { fallback: true } : {}),
        });
      }
      if (
        parsed.authoritativeUsage ||
        parsed.authoritativeCostUsd !== undefined ||
        parsed.authoritativeTurnsCount !== undefined
      ) {
        options.onAuthoritativeTotals({
          usage: parsed.authoritativeUsage,
          costUsd: parsed.authoritativeCostUsd,
          turnsCount: parsed.authoritativeTurnsCount,
        });
      }
      for (const ev of parsed.events) {
        options.onTraceEvent(ev);
      }
      if (parsed.thinkingDelta) {
        options.onDelta("thinking", parsed.thinkingDelta);
      }
      if (parsed.textDelta) {
        options.onDelta("text", parsed.textDelta);
      }
      if (parsed.generatedMedia && parsed.generatedMedia.length > 0) {
        for (const media of parsed.generatedMedia) {
          options.onGeneratedMedia?.(media);
        }
      }
      if (parsed.authoritativeReplyText) {
        if (options.onReplaceReplyText) {
          options.onReplaceReplyText(parsed.authoritativeReplyText);
        } else if (parsed.replyText) {
          options.onReplyText(parsed.replyText);
        }
      } else if (parsed.replyText) {
        options.onReplyText(parsed.replyText);
      }
      if (parsed.displayText) {
        const allRawLine = parsed.events.length > 0 && parsed.events.every((e) => e.type === "raw.line");
        const displayOut =
          !hadTrailingNewline && allRawLine ? parsed.displayText.replace(/\n$/, "") : parsed.displayText;
        options.onDisplayText(displayOut);
        if (allRawLine) {
          appendReplyTail(displayOut);
        }
      }
    };

    const utf8Decoder = new StringDecoder("utf8");
    child.stdout?.on("data", (buf: Buffer) => {
      if (buf.length > 0) options.onActivity();
      const chunk = utf8Decoder.write(buf);
      let nlIdx = chunk.indexOf("\n");
      if (nlIdx === -1) {
        lineBuf += chunk;
        return;
      }
      let start = 0;
      let first = true;
      while (nlIdx !== -1) {
        const piece = chunk.slice(start, nlIdx);
        let line = first ? lineBuf + piece : piece;
        if (first) {
          lineBuf = "";
          first = false;
        }
        if (line.endsWith("\r")) line = line.slice(0, -1);
        handleResult(adapter.feedLine(line), true);
        start = nlIdx + 1;
        nlIdx = chunk.indexOf("\n", start);
      }
      if (start < chunk.length) {
        lineBuf = chunk.slice(start);
      }
    });

    child.once("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      resolveDone({ exitCode: code });
    });

    const session: RunDriverSession = {
      driverId: "headless_cli",
      capabilities,
      done,
      cancel: () => {},
      flush: () => {
        if (flushed) return;
        flushed = true;
        const tail = utf8Decoder.end();
        if (tail) lineBuf += tail;
        if (lineBuf.trim()) {
          handleResult(adapter.feedLine(lineBuf), false);
          lineBuf = "";
        }
        const flushedResult = adapter.flush();
        if (flushedResult) handleResult(flushedResult);
      },
      readReplyTail: () => replyTail,
    };
    return session;
  },
};

/**
 * 握手失败自动降级判定：只要协议驱动在首个 prompt/turn 下发前失败、且本轮未被取消/超时/禁用 RPC 即降级，
 * 是否快速退出与协商耗时无关；真正的执行期失败由驱动的协议阶段标记排除。
 * 下一轮由续跑链路以 `disableRpcStdio: true` 改走命令行，且只重试一次。
 */
export function shouldFallbackToHeadless(input: {
  harness?: HarnessId;
  rpcStdio: boolean;
  disableRpcStdio?: boolean;
  cancelled: boolean;
  timedOut: boolean;
  spawnErr?: string;
  exitCode: number | null;
  handshakeFailed?: boolean;
}): boolean {
  if (input.harness && isProtocolOnlyHarness(input.harness)) {
    return false;
  }
  return (
    input.rpcStdio &&
    !input.disableRpcStdio &&
    !input.cancelled &&
    !input.timedOut &&
    !input.spawnErr &&
    input.exitCode !== 0 &&
    Boolean(input.handshakeFailed)
  );
}
