import type { HarnessId } from "./types.ts";
import { AgyStreamAdapter } from "./stream_adapters/agy.ts";
import { CodexStreamAdapter } from "./stream_adapters/codex.ts";
import { OmpStreamAdapter } from "./stream_adapters/omp.ts";
import { OpencodeStreamAdapter } from "./stream_adapters/opencode.ts";
import { PlainTextStreamAdapter } from "./stream_adapters/plain.ts";
import { QoderStreamAdapter } from "./stream_adapters/qoder.ts";
import type { HarnessStreamAdapter } from "./stream_adapters/shared.ts";

export {
  stripCliNoise,
  isUnsupportedJsonFlagError,
  type PartialTraceEvent,
  type AdapterLineResult,
  type HarnessStreamAdapter,
  summarizeToolInput,
  formatToolInputBounded,
  formatToolOutputBounded,
  formatTraceTextBounded,
  extractMgsCommand,
  classifyToolName,
  extractTouchedFiles,
  toSafeCount,
  normalizeUsageAgy,
} from "./stream_adapters/shared.ts";

export function createHarnessStreamAdapter(
  harness: HarnessId,
  requestedModel: string,
  structuredJson = true,
  opts: { isResumed?: boolean } = {},
): HarnessStreamAdapter {
  if (!structuredJson) {
    return new PlainTextStreamAdapter();
  }
  switch (harness) {
    case "qodercn":
      return new QoderStreamAdapter(requestedModel);
    case "codex":
      return new CodexStreamAdapter();
    case "opencode":
      return new OpencodeStreamAdapter();
    case "agy":
      return new AgyStreamAdapter(requestedModel, { isResumed: opts.isResumed });
    case "omp":
      return new OmpStreamAdapter();
    case "acp":
      return new PlainTextStreamAdapter();
  }
}
