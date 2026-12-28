import { driveCodexAppServerProcess, type CodexAppServerOptions } from "../codex_app_server.ts";
import type {
  DriverAttachOptions,
  DriverCapabilities,
  HarnessRunDriver,
  RunDriverSession,
} from "./types.ts";

const CODEX_CAPABILITIES: DriverCapabilities = {
  steerMode: "native_mid_turn",
  tokenStreaming: true,
  nativeResume: true,
  osSandbox: "native",
  controlledDelegation: true,
};

export const codexAppServerDriver: HarnessRunDriver = {
  id: "codex_app_server",
  warmPoolProtocol: "codex",
  canHandle: (ctx) => ctx.target.harness === "codex",
  resolveSpawn: (ctx) => {
    const bin = ctx.targetHarnessInfo?.executable || "codex";
    return {
      command: bin,
      args: ["app-server", "--stdio"],
      displayCommand:
        `${bin} app-server --stdio --model ${ctx.target.model}` +
        (ctx.resumedSessionId ? ` --resume ${ctx.resumedSessionId}` : ""),
      stdioPipe: true,
    };
  },
  capabilities: () => CODEX_CAPABILITIES,
  attach: (child, options) => {
    const handle = driveCodexAppServerProcess(child, mapCodexAttachOptions(options));
    const session: RunDriverSession = {
      driverId: "codex_app_server",
      capabilities: CODEX_CAPABILITIES,
      done: handle.done,
      cancel: handle.cancel,
      gracefulInterrupt: handle.gracefulInterrupt,
      steer: handle.steer,
      flush: () => {},
      readReplyTail: () => "",
    };
    return session;
  },
};

export function mapCodexAttachOptions(options: DriverAttachOptions): CodexAppServerOptions {
  const toImagePaths = (atts?: DriverAttachOptions["inputAttachments"]) =>
    (atts ?? []).filter((att) => att.mimeType.startsWith("image/") && att.path).map((att) => att.path);
  const inputImages = toImagePaths(options.inputAttachments);
  const fallbackInputImages = toImagePaths(options.fallbackInputAttachments);
  return {
    cwd: options.cwd,
    delegationKind: options.delegationKind,
    requestDelegation: options.requestDelegation,
    prompt: options.prompt,
    ...(options.developerInstructions ? { developerInstructions: options.developerInstructions } : {}),
    ...(options.promptWithoutRolePrefix ? { promptWithoutRolePrefix: options.promptWithoutRolePrefix } : {}),
    ...(options.fallbackFreshPrompt ? { fallbackFreshPrompt: options.fallbackFreshPrompt } : {}),
    ...(inputImages.length > 0 ? { inputImages } : {}),
    ...(fallbackInputImages.length > 0 ? { fallbackInputImages } : {}),
    ...(options.mcpServers && options.mcpServers.length > 0 ? { mcpServers: options.mcpServers } : {}),
    ...(options.mcpSignature ? { mcpSignature: options.mcpSignature } : {}),
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    resumedSessionId: options.resumedSessionId,
    permissionPolicy: options.permissionPolicy,
    externalSandboxActive: options.osSandboxActive === true && options.permissionPolicy === "write",
    onActivity: options.onActivity,
    ...(options.onPhase ? { onPhase: options.onPhase } : {}),
    ...(options.onProtocolSetupMs ? { onProtocolSetupMs: options.onProtocolSetupMs } : {}),
    onSessionId: options.onSessionId,
    ...(options.onSessionTitle ? { onSessionTitle: options.onSessionTitle } : {}),
    onDelta: options.onDelta,
    onTraceEvent: options.onTraceEvent,
    ...(options.onContextUsage ? { onContextUsage: options.onContextUsage } : {}),
    onUsage: (usage, turnsCount) => options.onAuthoritativeTotals({ usage, turnsCount }),
    onReplyText: options.onReplyText,
    ...(options.onGeneratedMedia ? { onGeneratedMedia: options.onGeneratedMedia } : {}),
    onDisplayText: options.onDisplayText,
    onWarning: options.onWarning,
    onApprovalRequest: options.onApprovalRequest,
    ...(options.onElicitationRequest ? { onElicitationRequest: options.onElicitationRequest } : {}),
    ...(options.onCancelElicitation ? { onCancelElicitation: options.onCancelElicitation } : {}),
    ...(options.onStructuredQuestions ? { onStructuredQuestions: options.onStructuredQuestions } : {}),
  };
}
