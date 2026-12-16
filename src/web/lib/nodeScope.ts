import type { NodeSummary } from "../../hub/nodes/types.ts";
import type { HarnessInfo, HubModelVisibilityConfig } from "../../hub/types.ts";
import type { HubStateResponse } from "../api.ts";

export const LOCAL_NODE_ID = "local";

export interface ParsedScopedProject {
  nodeId: string;
  localProjectId: string;
  isRemote: boolean;
}

export function parseScopedProjectId(projectId: string | null | undefined): ParsedScopedProject {
  if (!projectId) {
    return { nodeId: LOCAL_NODE_ID, localProjectId: "", isRemote: false };
  }
  const idx = projectId.indexOf("::");
  if (idx <= 0) {
    return { nodeId: LOCAL_NODE_ID, localProjectId: projectId, isRemote: false };
  }
  const nodeId = projectId.slice(0, idx);
  const localProjectId = projectId.slice(idx + 2);
  if (!localProjectId || nodeId === LOCAL_NODE_ID) {
    return { nodeId: LOCAL_NODE_ID, localProjectId: projectId, isRemote: false };
  }
  return { nodeId, localProjectId, isRemote: true };
}

export function resolveNodeIdForProject(projectId: string | null | undefined): string {
  return parseScopedProjectId(projectId).nodeId;
}

/** True only when at least one remote execution node is registered on this Hub. */
export function isMultiNodeHub(hub: HubStateResponse | undefined | null): boolean {
  return Boolean(hub?.hubMode && (hub.nodes?.length ?? 0) > 1);
}

export function resolveNodeForProject(
  hub: HubStateResponse | undefined | null,
  projectId: string | null | undefined,
): NodeSummary | null {
  if (!hub?.nodes?.length) return null;
  const nodeId = resolveNodeIdForProject(projectId);
  return hub.nodes.find((n) => n.id === nodeId) ?? hub.nodes.find((n) => n.isLocal) ?? null;
}

export function resolveNodeHarnesses(
  hub: HubStateResponse | undefined | null,
  projectId: string | null | undefined,
): HarnessInfo[] {
  const node = resolveNodeForProject(hub, projectId);
  if (node) return node.harnesses;
  return hub?.harnesses ?? [];
}

export function resolveNodeModelVisibility(
  hub: HubStateResponse | undefined | null,
  projectId: string | null | undefined,
): HubModelVisibilityConfig | undefined {
  const node = resolveNodeForProject(hub, projectId);
  if (node) {
    return node.isLocal ? (node.modelVisibility ?? hub?.modelVisibility) : node.modelVisibility;
  }
  return hub?.modelVisibility;
}

export function resolveNodeCooldowns(
  hub: HubStateResponse | undefined | null,
  projectId: string | null | undefined,
): {
  activeCooldowns: Array<{ harness: string; model: string; until: number }>;
  poolCooldowns: Record<string, number>;
} {
  const node = resolveNodeForProject(hub, projectId);
  if (node) {
    return {
      activeCooldowns: node.activeCooldowns ?? [],
      poolCooldowns: node.poolCooldowns ?? {},
    };
  }
  return {
    activeCooldowns: hub?.activeCooldowns ?? [],
    poolCooldowns: hub?.poolCooldowns ?? {},
  };
}

export function isProjectNodeOffline(
  hub: HubStateResponse | undefined | null,
  projectId: string | null | undefined,
): boolean {
  const parsed = parseScopedProjectId(projectId);
  if (!parsed.isRemote) return false;
  const node = hub?.nodes?.find((n) => n.id === parsed.nodeId);
  if (!node) return false;
  return !node.online;
}
