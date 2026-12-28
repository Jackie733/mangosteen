import {
  MAX_TOOL_INPUT_BYTES,
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TRACE_TEXT_BYTES,
  type RunToolCategory,
  type RunTraceEvent,
} from "../core/types.ts";
import { clipHeadTailUtf8 } from "../core/validate.ts";

const CLI_NOISE_RE =
  /^Model ".*" is not available right now; using ".*" instead\.?(?: Use \/model to choose another model\.?)?$/i;

export function stripCliNoise(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !CLI_NOISE_RE.test(line.trim()))
    .join("\n");
}

export type PartialTraceEvent =
  | Omit<Extract<RunTraceEvent, { type: "turn.start" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "turn.end" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "thinking" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "tool.start" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "tool.progress" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "tool.end" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "context.compaction" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "assistant.message" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "raw.line" }>, "seq" | "ts">
  | Omit<Extract<RunTraceEvent, { type: "run.error" }>, "seq" | "ts">;

function clipToolSummary(raw: string, isPath: boolean): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat.length <= 90) return flat;
  if (isPath) return `…${flat.slice(-88)}`;
  return flat.slice(0, 90);
}

export function summarizeToolInput(inp: unknown): string {
  if (typeof inp === "string") {
    const trimmed = inp.trim();
    return clipToolSummary(trimmed, trimmed.startsWith("/") && !trimmed.includes(" "));
  }
  if (!inp || typeof inp !== "object") return "";
  const rec = inp as Record<string, unknown>;
  const cmdRaw =
    typeof rec.command === "string"
      ? rec.command
      : typeof rec.cmd === "string"
        ? rec.cmd
        : typeof rec.CommandLine === "string"
          ? rec.CommandLine
          : "";
  if (cmdRaw) return clipToolSummary(cmdRaw, false);

  const pathRaw =
    typeof rec.file_path === "string"
      ? rec.file_path
      : typeof rec.TargetFile === "string"
        ? rec.TargetFile
        : typeof rec.Path === "string"
          ? rec.Path
          : typeof rec.AbsolutePath === "string"
            ? rec.AbsolutePath
            : typeof rec.path === "string"
              ? rec.path
              : typeof rec.DirectoryPath === "string"
                ? rec.DirectoryPath
                : typeof rec.SearchPath === "string"
                  ? rec.SearchPath
                  : "";
  if (pathRaw) return clipToolSummary(pathRaw, true);

  const otherRaw =
    typeof rec.pattern === "string"
      ? rec.pattern
      : typeof rec.Pattern === "string"
        ? rec.Pattern
        : typeof rec.query === "string"
          ? rec.query
          : typeof rec.Query === "string"
            ? rec.Query
            : typeof rec.url === "string"
              ? rec.url
              : typeof rec.Url === "string"
                ? rec.Url
                : typeof rec.prompt === "string"
                  ? rec.prompt
                  : typeof rec.Prompt === "string"
                    ? rec.Prompt
                    : typeof rec.description === "string"
                      ? rec.description
                      : typeof rec.Description === "string"
                        ? rec.Description
                        : typeof rec.objective === "string"
                          ? rec.objective
                          : typeof rec.Objective === "string"
                            ? rec.Objective
                            : typeof rec.task === "string"
                              ? rec.task
                              : typeof rec.Task === "string"
                                ? rec.Task
                                : "";
  return clipToolSummary(otherRaw, false);
}

export function formatToolInputBounded(inp: unknown): { text?: string; truncated?: boolean } {
  if (inp === undefined || inp === null) return {};
  let raw: string;
  if (typeof inp === "string") {
    raw = inp;
  } else {
    try {
      raw = JSON.stringify(inp, null, 2);
    } catch {
      raw = String(inp);
    }
  }
  if (!raw.trim()) return {};
  const clipped = clipHeadTailUtf8(raw, 10 * 1024, MAX_TOOL_INPUT_BYTES - 10 * 1024);
  return {
    text: clipped.text,
    ...(clipped.truncated ? { truncated: true } : {}),
  };
}

export function formatToolOutputBounded(rawOut: unknown): {
  output?: string;
  outputBytes?: number;
  outputTruncated?: boolean;
} {
  if (rawOut === undefined || rawOut === null) return {};
  let raw: string;
  if (typeof rawOut === "string") {
    raw = rawOut;
  } else if (Array.isArray(rawOut)) {
    raw = rawOut
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
          return (item as { text: string }).text;
        }
        try {
          return JSON.stringify(item);
        } catch {
          return String(item);
        }
      })
      .join("\n");
  } else {
    try {
      raw = JSON.stringify(rawOut, null, 2);
    } catch {
      raw = String(rawOut);
    }
  }
  const clipped = clipHeadTailUtf8(raw, 20 * 1024, MAX_TOOL_OUTPUT_BYTES - 20 * 1024);
  return {
    output: clipped.text,
    outputBytes: clipped.bytes,
    ...(clipped.truncated ? { outputTruncated: true } : {}),
  };
}

export function formatTraceTextBounded(raw: string): { text: string; truncated: boolean } {
  const head = 40 * 1024;
  const tail = MAX_TRACE_TEXT_BYTES - head;
  const clipped = clipHeadTailUtf8(raw, head, tail);
  return { text: clipped.text, truncated: clipped.truncated };
}

export function classifyToolName(toolName: string, input?: unknown): RunToolCategory {
  const lower = toolName.trim().toLowerCase();
  if (/^(?:bash|sh|shell|exec|command_execution|run_command|execute|terminal)$/.test(lower)) return "bash";
  if (lower.startsWith("mcp__") || lower.includes("mcp")) return "mcp";
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const typeName = String(rec.TypeName ?? rec.typeName ?? "").toLowerCase();
    if (/image[_-]?gen|generate_image|image-generator/.test(typeName)) return "media";
  }
  if (/image[_-]?gen|generate_image|image-generator/.test(lower)) return "media";
  if (/(?:collab_agent|collab_tool|wait_agent|send_input|close_agent|subagent|invoke_subagent|delegate|spawn_agent|agent_task|task(?:_tool)?$)/.test(lower)) return "subagent";
  if (/web_search|search_web|fetch|read_url|webfetch|browser/.test(lower)) return "web";
  if (/write|edit|replace|patch|file_change|create_file|delete_file|notebookedit|notebook_edit|sed_file/.test(lower)) return "write";
  if (/grep|glob|search|find|list_dir|ls$/.test(lower)) return "search";
  if (/read|view|cat|open_file/.test(lower)) return "read";
  return "other";
}

export function extractTouchedFiles(toolName: string, input: unknown): {
  all: string[];
  read: string[];
  written: string[];
} {
  const cat = classifyToolName(toolName, input);
  const paths: string[] = [];
  const collect = (v: unknown) => {
    if (typeof v === "string" && v.trim() && v.length < 400 && !v.includes("\n")) {
      paths.push(v.trim());
    }
  };
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    collect(rec.file_path);
    collect(rec.path);
    collect(rec.Path);
    collect(rec.AbsolutePath);
    collect(rec.TargetFile);
    collect(rec.target_file);
    collect(rec.targetFile);
    collect(rec.file);
    collect(rec.DirectoryPath);
    collect(rec.SearchPath);
    if (Array.isArray(rec.paths)) for (const p of rec.paths) collect(p);
    if (Array.isArray(rec.files)) for (const p of rec.files) collect(p);
    if (Array.isArray(rec.changes)) {
      for (const ch of rec.changes) {
        if (ch && typeof ch === "object") collect((ch as Record<string, unknown>).path);
      }
    }
  }
  const uniq = Array.from(new Set(paths)).slice(0, 24);
  if (cat === "write") return { all: uniq, read: [], written: uniq };
  if (cat === "read" || cat === "search") return { all: uniq, read: uniq, written: [] };
  return { all: uniq, read: [], written: [] };
}

export function toSafeCount(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}
