import type { HarnessId } from "./types.ts";
import { CodexStreamAdapter } from "./stream_adapters/codex.ts";
import { OmpStreamAdapter } from "./stream_adapters/omp.ts";
import { PlainTextStreamAdapter } from "./stream_adapters/plain.ts";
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
} from "./stream_adapters/shared.ts";

export function createHarnessStreamAdapter(
  harness: HarnessId,
  _requestedModel: string,
  structuredJson = true,
  _opts: { isResumed?: boolean } = {},
): HarnessStreamAdapter {
  if (!structuredJson) {
    return new PlainTextStreamAdapter();
  }
  switch (harness) {
    case "codex":
      return new CodexStreamAdapter();
    case "omp":
      return new OmpStreamAdapter();
    case "agy":
    case "acp":
      return new PlainTextStreamAdapter();
  }
}
