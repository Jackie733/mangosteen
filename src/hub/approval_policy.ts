import * as path from "node:path";
import type { ApprovalKind } from "../core/types.ts";
import type { RunPermissionPolicy } from "./drivers/types.ts";

export interface ApprovalRequestInput {
  protocol: "acp" | "codex";
  kind: ApprovalKind;
  command?: string;
  targetPaths?: readonly string[];
}

export type RunApprovalHandler = (request: ApprovalRequestInput) => boolean;

const SAFE_NULL_OR_FD_REDIRECT_RE = /(?:^|\s)(?:[12]>&[12]|(?:[12]?)>\s*\/dev\/null)(?=\s|$)/g;

const SHELL_MUTATION_RE =
  /(?:\|\s*tee\b|\bsed\s+-i\b|\bfind\b.*\s-(?:delete|exec|execdir|ok|okdir)\b|\bsort\b.*\s-o\b|\bgit\b.*\s(?:--output(?:=|\s)|--ext-diff\b)|\brm\b|\bmv\b|\bcp\b|\bmkdir\b|\brmdir\b|\btouch\b|\bchmod\b|\bchown\b|\bln\b|\bdd\b|\btruncate\b|\bgit\s+(?:add|commit|push|checkout|switch|reset|clean|rebase|merge|cherry-pick|revert|stash|branch\s+-[dDmM]|tag\s+-[df]|config|init|apply|am)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|uninstall|update|publish)\b|\bpip\s+install\b|\bcargo\s+(?:add|install|publish)\b)/i;

// Case-sensitive: `git -c k=v` injects arbitrary config (unsafe), whereas `git -C dir` only changes cwd (safe).
const GIT_CONFIG_INJECTION_RE = /\bgit\b.*\s-c(?:\s|$)/;

const READ_ONLY_SEGMENT_PREFIX_RE =
  /^\s*(?:(?:cd|pwd|ls|ll|la|tree|cat|head|tail|nl|wc|file|stat|readlink|realpath|which|type|uname|date|basename|dirname|rg|grep|egrep|fgrep|ag|fd|find|cut|sort|uniq|tr|jq|yq|diff|cmp|sed\s+-n|pytest|cargo\s+check|go\s+(?:test|vet)|(?:(?:bun|npx)\s+)?tsc\s+.*--noEmit|bun\s+(?:test|run\s+typecheck)|git(?:\s+(?:-C\s+\S+|--no-pager))*\s+(?:status|diff|log|show|rev-parse|ls-files|ls-tree|branch(?:\s+(?:--list|-a|-r|--show-current))?|describe|merge-base|blame|grep|shortlog|for-each-ref))(?:\s|$))/i;

/**
 * Splits a shell command into unquoted segments while inspecting for unquoted
 * redirections or command substitutions. Characters like `|`, `=>`, `<Button`
 * inside quotes (e.g. `rg "foo|bar"`, `rg "=>"`) are treated as literal data.
 */
function parseReadOnlyShellSegments(command: string): string[] | null {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
      continue;
    }

    if (quote === '"') {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) {
        return null;
      }
      if (ch === '"') {
        quote = null;
      }
      continue;
    }

    if (escaped) {
      escaped = false;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      // Replace quoted content with a safe single-token placeholder so argument arity
      // (e.g. `git -C 'repo' status`) stays intact while quoted metacharacters stay inert.
      current += "_";
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(")) {
      return null;
    }
    if (ch === ";" || ch === "\n") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === "|") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    if (ch === "&") {
      // Allow FD redirect targets like 2>&1; reject backgrounding `&`.
      const prev = command[i - 1];
      if (prev === ">") {
        current += ch;
        continue;
      }
      return null;
    }
    current += ch;
  }

  if (quote !== null) return null;
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function isSafeReadOnlyShellCommand(command?: string): boolean {
  const trimmed = (command ?? "").trim();
  if (!trimmed) return false;
  const segments = parseReadOnlyShellSegments(trimmed);
  if (!segments || segments.length === 0) return false;

  for (const seg of segments) {
    const withoutSafeRedirects = seg.replace(SAFE_NULL_OR_FD_REDIRECT_RE, " ");
    if (/[<>]/.test(withoutSafeRedirects)) return false;
    if (SHELL_MUTATION_RE.test(withoutSafeRedirects) || GIT_CONFIG_INJECTION_RE.test(withoutSafeRedirects)) return false;
    if (!READ_ONLY_SEGMENT_PREFIX_RE.test(withoutSafeRedirects)) return false;
  }
  return true;
}

function areAllPathsAllowed(
  targetPaths: readonly string[] | undefined,
  allowedWritePaths: readonly string[] | undefined,
): boolean {
  if (!targetPaths || targetPaths.length === 0 || !allowedWritePaths || allowedWritePaths.length === 0) {
    return false;
  }
  const normalizedAllowed = new Set(allowedWritePaths.map((p) => path.resolve(p)));
  return targetPaths.every((p) => normalizedAllowed.has(path.resolve(p)));
}

/**
 * Answers native permission prompts synchronously without blocking on interactive approval modals.
 * - `write`: permits standard developer workflow without artificial host restrictions.
 * - `plan` / `active_review`: denies file writes (except explicit `allowedWritePaths`), denies Codex sandbox escape,
 *   and allows read-only ACP inspection & verification commands via quote-aware segment validation.
 */
export function createRunApprovalPolicy(
  policy: RunPermissionPolicy,
  _osSandboxActive = false,
  opts?: { allowedWritePaths?: readonly string[] },
): RunApprovalHandler {
  return (req) => {
    if (policy === "write") {
      return true;
    }

    if (req.kind === "file_write") {
      return areAllPathsAllowed(req.targetPaths, opts?.allowedWritePaths);
    }

    // Codex command approvals would escape its native readOnly sandbox.
    if (req.protocol === "codex") return false;

    if (req.kind === "command") {
      return isSafeReadOnlyShellCommand(req.command);
    }
    return true;
  };
}
