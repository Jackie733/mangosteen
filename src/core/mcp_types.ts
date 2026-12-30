export const MCP_TRANSPORT_TYPES = ["stdio", "http"] as const;
export type McpTransportType = (typeof MCP_TRANSPORT_TYPES)[number];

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
  cwd?: string | null;
  env?: Record<string, string>;
  removeEnvKeys?: string[];
  url?: string;
  headers?: Record<string, string>;
  removeHeaderKeys?: string[];
}

export interface McpServerTestResult {
  ok: boolean;
  latencyMs: number;
  serverName?: string;
  serverVersion?: string;
  tools?: string[];
  error?: string;
}
