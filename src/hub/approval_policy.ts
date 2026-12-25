import * as path from "node:path";
import type { ApprovalKind } from "../core/types.ts";
import type { RunPermissionPolicy } from "./drivers/types.ts";
import { isUntrustedSandboxEnabled } from "./sandbox_guard.ts";

export interface ApprovalRequestInput {
  protocol: "acp" | "codex";
  kind: ApprovalKind;
  command?: string;
  targetPaths?: readonly string[];
}

export type RunApprovalHandler = (request: ApprovalRequestInput) => boolean;

const SHELL_WRITE_OR_MUTATION_RE =
  /(?:[<>]{1,2}|[0-9]?>|\|\s*tee\b|\bsed\s+-i\b|\bfind\b[^;&|]*\s-(?:delete|exec|execdir|ok|okdir)\b|\bsort\b[^;&|]*\s-o\b|\brm\b|\bmv\b|\bcp\b|\bmkdir\b|\brmdir\b|\btouch\b|\bchmod\b|\bchown\b|\bln\b|\bdd\b|\btruncate\b|\bgit\s+(?:add|commit|push|checkout|switch|reset|clean|rebase|merge|cherry-pick|revert|stash|branch\s+-[dDmM]|tag\s+-[df]|config|init|apply|am)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|uninstall|update|publish)\b|\bpip\s+install\b|\bcargo\s+(?:add|install|publish)\b)/i;

const READ_ONLY_COMMAND_PREFIX_RE =
  /^\s*(?:(?:cd|pwd|ls|ll|la|tree|cat|head|tail|nl|wc|file|stat|readlink|realpath|which|type|env|uname|date|basename|dirname|rg|grep|egrep|fgrep|ag|fd|find|cut|sort|uniq|tr|jq|yq|diff|cmp|sed\s+-n|git(?:\s+(?:-C\s+\S+|--no-pager|-c\s+\S+))*\s+(?:status|diff|log|show|rev-parse|ls-files|ls-tree|branch(?:\s+(?:--list|-a|-r|--show-current))?|describe|merge-base|blame|grep|shortlog|for-each-ref))\b)/i;

function isSafeReadOnlyShellCommand(command?: string): boolean {
  const trimmed = (command ?? "").trim();
  if (!trimmed) return false;
  if (SHELL_WRITE_OR_MUTATION_RE.test(trimmed)) return false;
  if (/`|\$\(/.test(trimmed)) return false;
  const segments = trimmed.split(/\s*(?:&&|\|\||;|\|)\s*/).filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((seg) => READ_ONLY_COMMAND_PREFIX_RE.test(seg));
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
 * - `write`: permits standard developer workflow (only blocks unsolicited `git push` when untrusted sandbox is enabled).
 * - `plan` / `active_review`: denies file writes (except explicit `allowedWritePaths`), denies Codex sandbox escape,
 *   and allows ACP read-only inspection commands via a lightweight prefix allowlist as a best-effort soft constraint
 *   when no outer OS sandbox is active. Kernel-enforced read-only isolation requires `MANGOSTEEN_UNTRUSTED_SANDBOX=1`.
 */
export function createRunApprovalPolicy(
  policy: RunPermissionPolicy,
  osSandboxActive: boolean,
  opts?: { allowedWritePaths?: readonly string[] },
): RunApprovalHandler {
  return (req) => {
    if (policy === "write") {
      if (isUntrustedSandboxEnabled() && req.kind === "command" && /\bgit\s+(?:[^;&|]*?\s)?push\b/.test(req.command ?? "")) {
        return false;
      }
      return true;
    }

    if (req.kind === "file_write") {
      return areAllPathsAllowed(req.targetPaths, opts?.allowedWritePaths);
    }

    // Codex command approvals would escape its native readOnly sandbox.
    if (req.protocol === "codex") return false;

    if (osSandboxActive) {
      return !(req.kind === "command" && /\bgit\s+(?:[^;&|]*?\s)?push\b/.test(req.command ?? ""));
    }
    if (req.kind === "command") {
      return isSafeReadOnlyShellCommand(req.command);
    }
    return true;
  };
}
