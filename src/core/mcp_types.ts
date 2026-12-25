export const MCP_TRANSPORT_TYPES = ["stdio", "http"] as const;
export type McpTransportType = (typeof MCP_TRANSPORT_TYPES)[number];

export const MCP_SECRET_REFS = ["project_gitee_token"] as const;
export type McpSecretRef = (typeof MCP_SECRET_REFS)[number];

export const DEFAULT_GITEE_ENT_READONLY_TOOLSETS = [
  "get_enterprise_issue_detail",
  "list_enterprise_issues",
  "list_enterprise_issue_comments",
  "list_enterprise_repositories",
] as const;

export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  /** Command for `stdio` transport (e.g. `npx`, `/usr/local/bin/mcp-server`). */
  command?: string;
  /** Arguments for `stdio` transport. */
  args?: string[];
  /** Optional working directory for `stdio` transport. */
  cwd?: string;
  /** Secret environment variables for `stdio` transport (stored at 0600, never returned to browser). */
  env?: Record<string, string>;
  /** Endpoint URL for `http` transport. */
  url?: string;
  /** Secret HTTP headers for `http` transport (stored at 0600, never returned to browser). */
  headers?: Record<string, string>;
  /** Optional dynamic env bindings resolved at session launch from Hub-managed secrets. */
  secretRefs?: Record<string, McpSecretRef>;
}

export interface McpConfigFile {
  schemaVersion: 1;
  servers: McpServerConfig[];
}

export interface SanitizedMcpServer {
  id: string;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  scope: "global" | "project";
  command?: string;
  args: string[];
  cwd?: string;
  envKeys: string[];
  url?: string;
  headerKeys: string[];
  secretRefs: Record<string, McpSecretRef>;
}

export interface ResolvedMcpServer {
  id: string;
  name: string;
  transport: McpTransportType;
  scope: "global" | "project";
  /** Absolute command path (when resolvable via PATH) for `stdio` transport. */
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface ResolvedMcpServersResult {
  servers: ResolvedMcpServer[];
  skipped: Array<{ id: string; name: string; reason: string }>;
  /** Stable sha256 fingerprint of resolved servers (for session/worker invalidation). Never log. */
  signature: string;
}

export interface McpServerUpsertInput {
  id: string;
  name: string;
  transport: McpTransportType;
  enabled?: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  removeEnvKeys?: string[];
  url?: string;
  headers?: Record<string, string>;
  removeHeaderKeys?: string[];
  secretRefs?: Record<string, McpSecretRef>;
}

export interface McpServerTestResult {
  ok: boolean;
  latencyMs: number;
  serverName?: string;
  serverVersion?: string;
  tools?: string[];
  error?: string;
}

export function buildGiteeEntMcpPreset(opts?: { readOnlyToolsets?: readonly string[] }): McpServerUpsertInput {
  const toolsets = (opts?.readOnlyToolsets ?? DEFAULT_GITEE_ENT_READONLY_TOOLSETS).join(",");
  return {
    id: "gitee-ent",
    name: "Gitee 企业版",
    transport: "stdio",
    enabled: true,
    command: "npx",
    args: ["-y", "@gitee/mcp-gitee-ent@latest", `--enabled-toolsets=${toolsets}`],
    secretRefs: {
      GITEE_ENT_MCP_ACCESS_TOKEN: "project_gitee_token",
    },
  };
}
