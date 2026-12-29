import { useEffect, useRef, useState } from "react";
import { Check, Copy, Download, KeyRound, Plus, RotateCcw, Server, Terminal, Trash2, Zap } from "lucide-react";
import { api, type NodeSummary } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import {
  detectDesktopEnvironment,
  isDesktopLocalHub,
  isLoopbackHubUrl,
  listDesktopProfiles,
  provisionDesktopLocalNode,
  provisionDesktopSshNode,
  provisionDesktopWslNode,
  subscribeDesktopProvisionLogs,
  type DesktopEnvironmentInfo,
  type DesktopHubProfile,
} from "../../lib/desktopBridge.ts";
import { queryClient, qk } from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { useDesktopRuntimeInfo } from "./DesktopTitlebar.tsx";

export interface NodeHealthSnapshot {
  ok: boolean;
  serverPid?: number;
  version?: string;
  commit?: string;
  installMode?: "binary" | "source";
}

export interface NodeOperationState {
  action: "upgrade" | "restart";
  phase: "upgrading" | "restarting" | "reconnecting";
  detail: string;
}

export interface NodeOperationNotice {
  tone: "success" | "warning" | "error";
  text: string;
}

const NODE_PREFLIGHT_HEALTH_TIMEOUT_MS = 1_500;
const NODE_POLL_HEALTH_TIMEOUT_MS = 2_500;
const NODE_RESTART_POLL_INITIAL_DELAY_MS = 600;
const NODE_RESTART_POLL_INTERVAL_MS = 700;
const NODE_RESTART_WAIT_TIMEOUT_MS = 30_000;

export async function probeNodeHealth(
  nodeId: string,
  timeoutMs: number,
  fetchHealth: (id: string, signal?: AbortSignal) => Promise<NodeHealthSnapshot> = api.nodeHealth,
): Promise<NodeHealthSnapshot | null> {
  if (timeoutMs <= 0) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchHealth(nodeId, controller.signal);
    return res.ok ? res : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForNodeRestartHealth(
  nodeId: string,
  opts: {
    previousPid: number | null;
    timeoutMs?: number;
    initialDelayMs?: number;
    pollIntervalMs?: number;
    probeTimeoutMs?: number;
    onObservedDown?: () => void;
    fetchHealth?: (id: string, signal?: AbortSignal) => Promise<NodeHealthSnapshot>;
  },
): Promise<{ reconnected: boolean; health: NodeHealthSnapshot | null }> {
  const timeoutMs = opts.timeoutMs ?? NODE_RESTART_WAIT_TIMEOUT_MS;
  const initialDelayMs = opts.initialDelayMs ?? NODE_RESTART_POLL_INITIAL_DELAY_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? NODE_RESTART_POLL_INTERVAL_MS;
  const probeTimeoutMs = opts.probeTimeoutMs ?? NODE_POLL_HEALTH_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let observedDown = false;

  const firstSleepMs = Math.min(initialDelayMs, Math.max(0, deadline - Date.now()));
  if (firstSleepMs > 0) {
    await new Promise((r) => setTimeout(r, firstSleepMs));
  }

  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const health = await probeNodeHealth(
      nodeId,
      Math.min(probeTimeoutMs, remainingMs),
      opts.fetchHealth,
    );
    if (health) {
      const nextPid = typeof health.serverPid === "number" ? health.serverPid : null;
      const pidChanged =
        opts.previousPid !== null && nextPid !== null
          ? nextPid !== opts.previousPid
          : observedDown;
      if (pidChanged) {
        return { reconnected: true, health };
      }
    } else if (!observedDown) {
      observedDown = true;
      opts.onObservedDown?.();
    }
    const nextSleepMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
    if (nextSleepMs <= 0) break;
    await new Promise((r) => setTimeout(r, nextSleepMs));
  }
  return { reconnected: false, health: null };
}

function formatVersionTag(version?: string, commit?: string): string | null {
  const shortCommit = commit?.trim().slice(0, 7) || "";
  if (version && shortCommit) return `v${version} (${shortCommit})`;
  if (version) return `v${version}`;
  if (shortCommit) return shortCommit;
  return null;
}

function formatConnectedAt(ts: number | null): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `连接于 ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatLastSeen(ts: number | null): string {
  if (!ts) return "从未连接";
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "刚刚活跃";
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  return `${Math.floor(hrs / 24)} 天前`;
}

function sanitizeNodeId(raw: string, fallback: string): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  return clean && /^[a-z0-9]/.test(clean) ? clean : fallback;
}

function uniqueNodeId(base: string, existing: NodeSummary[]): string {
  const taken = new Set(existing.map((n) => n.id));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 50; i++) {
    const candidate = `${base.slice(0, 24)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 20)}-${Date.now().toString(36).slice(-4)}`;
}

function extractHubUrlFromCommand(command: string): string | null {
  const match = /\bmgs\s+node\s+connect\s+(\S+)/.exec(command);
  return match?.[1] ?? null;
}

function isLocalOnlyCallbackUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  if (isLoopbackHubUrl(rawUrl)) return true;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "0.0.0.0";
  } catch {
    return false;
  }
}

export interface NodesSettingsSectionProps {
  nodes: NodeSummary[];
  nodeOps?: Record<string, NodeOperationState>;
  nodeNotices?: Record<string, NodeOperationNotice>;
  onNodeOpChange?: (nodeId: string, next: NodeOperationState | null) => void;
  onNodeNoticeChange?: (nodeId: string, next: NodeOperationNotice | null) => void;
}

export function NodesSettingsSection({
  nodes,
  nodeOps: controlledNodeOps,
  nodeNotices: controlledNodeNotices,
  onNodeOpChange,
  onNodeNoticeChange,
}: NodesSettingsSectionProps) {
  const showToast = useUiStore((s) => s.showToast);
  const { isDesktop, info: desktopInfo } = useDesktopRuntimeInfo();
  const [newNodeId, setNewNodeId] = useState("");
  const [newNodeName, setNewNodeName] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [localNodeOps, setLocalNodeOps] = useState<Record<string, NodeOperationState>>({});
  const [localNodeNotices, setLocalNodeNotices] = useState<Record<string, NodeOperationNotice>>({});
  const [adding, setAdding] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<NodeSummary | null>(null);
  const [issuedCommand, setIssuedCommand] = useState<{ nodeId: string; nodeName: string; command: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const unmountedRef = useRef(false);

  const nodeOps = controlledNodeOps ?? localNodeOps;
  const nodeNotices = controlledNodeNotices ?? localNodeNotices;

  // Desktop 1-click node provisioning state
  const [envInfo, setEnvInfo] = useState<DesktopEnvironmentInfo | null>(null);
  const [activeDesktopProfile, setActiveDesktopProfile] = useState<DesktopHubProfile | null>(null);
  const [selectedWslDistro, setSelectedWslDistro] = useState("");
  const [sshHostInput, setSshHostInput] = useState("");
  const [provisionHubUrl, setProvisionHubUrl] = useState("");
  const [provisioningMode, setProvisioningMode] = useState<"local" | "wsl" | "ssh" | null>(null);
  const [provisionLogs, setProvisionLogs] = useState<string[]>([]);

  const localHubNode = nodes.find((n) => n.isLocal);
  const localHubVersion = localHubNode?.version ?? null;
  const localHubCommit = localHubNode?.commit?.trim().slice(0, 7) || null;
  const activeIsTunneledSsh = Boolean(
    activeDesktopProfile?.kind === "remote_ssh" && activeDesktopProfile?.useSshTunnel,
  );

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  useEffect(() => {
    if (!isDesktop) return;
    let cancelled = false;
    void Promise.all([detectDesktopEnvironment(), listDesktopProfiles()]).then(([env, profs]) => {
      if (cancelled) return;
      if (env) {
        setEnvInfo(env);
        if (env.wslDistros.length > 0) {
          setSelectedWslDistro((prev) => prev || env.wslDistros[0]!);
        }
      }
      const active = profs.find((p) => p.isActive) ?? null;
      setActiveDesktopProfile(active);
    });
    return () => {
      cancelled = true;
    };
  }, [isDesktop]);

  useEffect(() => {
    // Only prefill a non-loopback Hub URL so remote SSH/WSL nodes never default to 127.0.0.1.
    if (!provisionHubUrl && desktopInfo?.activeHubUrl && !isLocalOnlyCallbackUrl(desktopInfo.activeHubUrl)) {
      setProvisionHubUrl(desktopInfo.activeHubUrl);
    }
  }, [desktopInfo?.activeHubUrl, provisionHubUrl]);

  useEffect(() => {
    if (!provisioningMode) return;
    return subscribeDesktopProvisionLogs((ev) => {
      if (ev.line) {
        setProvisionLogs((prev) => [...prev.slice(-80), ev.line]);
      }
    });
  }, [provisioningMode]);

  const handleAddNode = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = newNodeId.trim();
    if (!id || adding) return;
    setAdding(true);
    try {
      const res = await api.createNode({ id, name: newNodeName.trim() || undefined });
      setNewNodeId("");
      setNewNodeName("");
      setIssuedCommand({
        nodeId: res.node?.id ?? id,
        nodeName: res.node?.name ?? id,
        command: res.connectCommand,
      });
      setCopied(false);
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast(`已创建节点：${res.node?.name ?? id}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "创建节点失败", "error");
    } finally {
      setAdding(false);
    }
  };

  const resolveCallbackHubUrl = (opts: { allowLoopback: boolean; connectCommand?: string }): string | null => {
    const explicit = provisionHubUrl.trim();
    if (explicit) {
      if (!opts.allowLoopback && isLocalOnlyCallbackUrl(explicit)) return null;
      return explicit;
    }
    const candidates = [
      desktopInfo?.activeHubUrl ?? "",
      opts.connectCommand ? extractHubUrlFromCommand(opts.connectCommand) ?? "" : "",
      window.location.origin,
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (!isLocalOnlyCallbackUrl(candidate)) return candidate;
    }
    if (opts.allowLoopback && !activeIsTunneledSsh) {
      return candidates[0] ?? null;
    }
    return null;
  };

  const handleOneClickLocalNode = async () => {
    if (provisioningMode) return;
    const precheckUrl = resolveCallbackHubUrl({ allowLoopback: false });
    if (!precheckUrl) {
      showToast("本机接入远程主控 Hub 不能回连 127.0.0.1 / localhost，请先在上方填写主控 Hub 的局域网或 Tailscale 地址", "warning");
      return;
    }
    setProvisioningMode("local");
    setProvisionLogs([]);
    try {
      const baseId = envInfo?.platform === "macos" ? "mac" : "local-node";
      const displayName = envInfo?.platform === "macos" ? "本机 Mac" : "本机节点";
      const nodeId = uniqueNodeId(sanitizeNodeId(baseId, "mac"), nodes);
      const created = await api.createNode({ id: nodeId, name: displayName });
      const hubUrl = resolveCallbackHubUrl({
        allowLoopback: false,
        connectCommand: created.connectCommand,
      });
      if (!hubUrl) {
        throw new Error("本机接入远程主控 Hub 必须使用非回环的主控地址");
      }
      await provisionDesktopLocalNode({
        hubUrl,
        nodeId: created.node?.id ?? nodeId,
        token: created.token,
      });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast(`已将${displayName}自动接入并安装常驻节点服务`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : `本机节点接入失败：${String(err)}`, "error");
    } finally {
      setProvisioningMode(null);
    }
  };

  const handleOneClickWslNode = async () => {
    const distro = selectedWslDistro.trim();
    if (!distro || provisioningMode) return;
    const precheckUrl = resolveCallbackHubUrl({ allowLoopback: !activeIsTunneledSsh });
    if (!precheckUrl) {
      showToast("当前通过 SSH 隧道连接远程 Hub，请先在上方填写节点可直连的主控 Hub 局域网/Tailscale 地址", "warning");
      return;
    }
    setProvisioningMode("wsl");
    setProvisionLogs([]);
    try {
      const nodeId = uniqueNodeId(sanitizeNodeId(`wsl-${distro}`, "wsl"), nodes);
      const created = await api.createNode({ id: nodeId, name: `WSL (${distro})` });
      const hubUrl = resolveCallbackHubUrl({
        allowLoopback: !activeIsTunneledSsh,
        connectCommand: created.connectCommand,
      });
      if (!hubUrl) {
        throw new Error("未找到可用的主控 Hub 回连地址，请手动填写非回环地址");
      }
      await provisionDesktopWslNode({
        distro,
        hubUrl,
        nodeId: created.node?.id ?? nodeId,
        token: created.token,
      });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast(`已自动接入 WSL2 节点：${distro}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : `WSL2 节点接入失败：${String(err)}`, "error");
    } finally {
      setProvisioningMode(null);
    }
  };

  const handleOneClickSshNode = async (e: React.FormEvent) => {
    e.preventDefault();
    const sshTarget = sshHostInput.trim();
    if (!sshTarget || provisioningMode) return;
    const precheckUrl = resolveCallbackHubUrl({ allowLoopback: false });
    if (!precheckUrl) {
      showToast("远端 SSH 节点不能回连 127.0.0.1 / localhost，请先在上方填写主控 Hub 的局域网或 Tailscale 地址", "warning");
      return;
    }
    setProvisioningMode("ssh");
    setProvisionLogs([]);
    try {
      const hostLabel = sshTarget.split("@").pop() || sshTarget;
      const nodeId = uniqueNodeId(sanitizeNodeId(hostLabel, "ssh-node"), nodes);
      const created = await api.createNode({ id: nodeId, name: hostLabel });
      const hubUrl = resolveCallbackHubUrl({
        allowLoopback: false,
        connectCommand: created.connectCommand,
      });
      if (!hubUrl) {
        throw new Error("远端 SSH 节点必须使用非回环的主控 Hub 地址");
      }
      await provisionDesktopSshNode({
        sshTarget,
        hubUrl,
        nodeId: created.node?.id ?? nodeId,
        token: created.token,
      });
      setSshHostInput("");
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast(`已通过 SSH 自动接入节点：${hostLabel}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : `SSH 节点接入失败：${String(err)}`, "error");
    } finally {
      setProvisioningMode(null);
    }
  };

  const setNodeOp = (nodeId: string, next: NodeOperationState | null) => {
    if (onNodeOpChange) {
      onNodeOpChange(nodeId, next);
      return;
    }
    if (unmountedRef.current) return;
    setLocalNodeOps((prev) => {
      if (!next) {
        if (!(nodeId in prev)) return prev;
        const copy = { ...prev };
        delete copy[nodeId];
        return copy;
      }
      return { ...prev, [nodeId]: next };
    });
  };

  const setNodeNotice = (nodeId: string, next: NodeOperationNotice | null) => {
    if (onNodeNoticeChange) {
      onNodeNoticeChange(nodeId, next);
      return;
    }
    if (unmountedRef.current) return;
    setLocalNodeNotices((prev) => {
      if (!next) {
        if (!(nodeId in prev)) return prev;
        const copy = { ...prev };
        delete copy[nodeId];
        return copy;
      }
      return { ...prev, [nodeId]: next };
    });
  };

  const handleRestartNode = async (node: NodeSummary) => {
    if (nodeOps[node.id] || busyId === node.id) return;
    setNodeNotice(node.id, null);
    setNodeOp(node.id, {
      action: "restart",
      phase: "restarting",
      detail: "正在下发重启指令…",
    });
    try {
      const beforeHealth = await probeNodeHealth(node.id, NODE_PREFLIGHT_HEALTH_TIMEOUT_MS);
      const res = await api.restartNode(node.id);
      const previousPid =
        typeof res.previousPid === "number"
          ? res.previousPid
          : typeof beforeHealth?.serverPid === "number"
            ? beforeHealth.serverPid
            : null;
      setNodeOp(node.id, {
        action: "restart",
        phase: "reconnecting",
        detail: "已下发重启指令，等待节点新进程重连…",
      });
      showToast(`已向节点「${node.name}」下发重启指令，正在等待新进程重连…`, "info");

      const result = await waitForNodeRestartHealth(node.id, {
        previousPid,
        onObservedDown: () => {
          setNodeOp(node.id, {
            action: "restart",
            phase: "reconnecting",
            detail: "节点已断开连接，正在等待新进程重连…",
          });
        },
      });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      if (result.reconnected) {
        const ver = formatVersionTag(result.health?.version ?? node.version, result.health?.commit);
        const msg = ver ? `节点「${node.name}」已重启上线（${ver}）` : `节点「${node.name}」已重启并重新上线`;
        setNodeNotice(node.id, { tone: "success", text: ver ? `已重启上线 · ${ver}` : "已重启并重新上线" });
        showToast(msg, "success");
      } else {
        const warn = `未检测到节点「${node.name}」新进程上线，可能未重启成功，请检查节点服务日志`;
        setNodeNotice(node.id, { tone: "warning", text: "超时未检测到新进程上线，请检查节点日志" });
        showToast(warn, "warning");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "重启节点失败";
      setNodeNotice(node.id, { tone: "error", text: msg });
      showToast(msg, "error");
    } finally {
      setNodeOp(node.id, null);
    }
  };

  const handleUpgradeNode = async (node: NodeSummary) => {
    if (nodeOps[node.id] || busyId === node.id) return;
    setNodeNotice(node.id, null);
    setNodeOp(node.id, {
      action: "upgrade",
      phase: "upgrading",
      detail: "正在拉取更新并刷新依赖…",
    });
    try {
      const beforeHealth = await probeNodeHealth(node.id, NODE_PREFLIGHT_HEALTH_TIMEOUT_MS);
      const res = await api.upgradeNode(node.id);
      if (!res.restarting) {
        const msg = res.message || `节点「${node.name}」已是最新版本，无需升级`;
        setNodeNotice(node.id, { tone: "success", text: msg });
        showToast(msg, "success");
        await queryClient.invalidateQueries({ queryKey: qk.hub });
        return;
      }
      const previousPid =
        typeof res.previousPid === "number"
          ? res.previousPid
          : typeof beforeHealth?.serverPid === "number"
            ? beforeHealth.serverPid
            : null;
      setNodeOp(node.id, {
        action: "upgrade",
        phase: "reconnecting",
        detail: "更新已拉取，正在等待节点重启重连…",
      });
      showToast(res.message || `已触发节点「${node.name}」更新并重启，正在等待重连…`, "info");

      const result = await waitForNodeRestartHealth(node.id, {
        previousPid,
        onObservedDown: () => {
          setNodeOp(node.id, {
            action: "upgrade",
            phase: "reconnecting",
            detail: "节点已断开连接，正在等待新进程重连…",
          });
        },
      });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      if (result.reconnected) {
        const ver = formatVersionTag(result.health?.version ?? res.targetVersion ?? node.version, result.health?.commit);
        const msg = ver ? `节点「${node.name}」更新并重启完成（${ver}）` : `节点「${node.name}」更新并重启完成`;
        setNodeNotice(node.id, { tone: "success", text: ver ? `更新并重启完成 · ${ver}` : "更新并重启完成" });
        showToast(msg, "success");
      } else {
        const warn = `节点「${node.name}」已完成拉取，但超时未检测到新进程上线，请检查节点服务日志`;
        setNodeNotice(node.id, { tone: "warning", text: "已拉取更新，但超时未检测到新进程上线" });
        showToast(warn, "warning");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "更新节点失败";
      setNodeNotice(node.id, { tone: "error", text: msg });
      showToast(msg, "error");
    } finally {
      setNodeOp(node.id, null);
    }
  };

  const handleRotateToken = async (node: NodeSummary) => {
    setBusyId(node.id);
    try {
      const res = await api.rotateNodeToken(node.id);
      setIssuedCommand({
        nodeId: node.id,
        nodeName: node.name,
        command: res.connectCommand,
      });
      setCopied(false);
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast(`已为 ${node.name} 生成新令牌`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "轮换令牌失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteNode = async (node: NodeSummary) => {
    setBusyId(node.id);
    try {
      await api.deleteNode(node.id);
      if (issuedCommand?.nodeId === node.id) setIssuedCommand(null);
      setNodeNotice(node.id, null);
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast(`已移除节点：${node.name}`, "info");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "移除节点失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const copyCommand = async () => {
    if (!issuedCommand) return;
    const ok = await copyTextToClipboard(issuedCommand.command);
    if (ok) {
      setCopied(true);
      showToast("已复制接入命令", "success");
    } else {
      showToast("复制失败，请手动选中命令复制", "warning");
    }
  };

  const canOneClickLocalMac = Boolean(
    isDesktop && envInfo?.platform === "macos" && !isDesktopLocalHub(desktopInfo),
  );
  const canOneClickWsl = Boolean(isDesktop && envInfo?.platform === "windows" && envInfo.wslDistros.length > 0);
  const canOneClickSsh = Boolean(isDesktop && envInfo?.sshAvailable);

  return (
    <div className="flex flex-col gap-5 text-sm" data-testid="nodes-settings-section">
      <div className="flex flex-col gap-1">
        <div className="font-medium text-foreground">执行设备节点</div>
        <p className="text-xs text-muted-foreground">
          统一管理本机主控 Hub 与远端执行设备。
        </p>
      </div>

      <div className="divide-y divide-border rounded-xl border border-border">
        {nodes.map((node) => {
          const nodeOp = nodeOps[node.id] ?? null;
          const nodeNotice = nodeNotices[node.id] ?? null;
          const isRowBusy = busyId === node.id || Boolean(nodeOp);
          const nodeCommit = node.commit?.trim().slice(0, 7) || null;
          const versionMismatch = Boolean(
            !node.isLocal &&
              node.online &&
              ((localHubVersion && node.version && node.version !== localHubVersion) ||
                (localHubCommit && nodeCommit && nodeCommit !== localHubCommit)),
          );
          const versionTag = formatVersionTag(node.version, node.commit);
          const connectedLabel = !node.isLocal && node.online ? formatConnectedAt(node.connectedAt) : null;
          return (
            <div
              key={node.id}
              data-testid={`node-row-${node.id}`}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={`size-2 shrink-0 rounded-full ${
                      nodeOp
                        ? "animate-pulse bg-warning"
                        : node.online
                          ? "bg-success"
                          : "bg-muted-foreground/45"
                    }`}
                  />
                  <Server aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate font-medium text-foreground">{node.name}</span>
                  {node.isLocal ? (
                    <Badge size="sm" variant="secondary">本机主控</Badge>
                  ) : nodeOp ? (
                    <Badge size="sm" variant="warning">
                      {nodeOp.phase === "upgrading" ? "更新中" : "重启中"}
                    </Badge>
                  ) : (
                    <Badge size="sm" variant={node.online ? "success" : "outline"}>
                      {node.online ? "在线" : "离线"}
                    </Badge>
                  )}
                  {versionMismatch && !nodeOp && (
                    <Badge size="sm" variant="warning">版本不一致</Badge>
                  )}
                  {(node.duplicateRuntimeWarning ||
                    (Boolean(node.runtimeId) &&
                      nodes.filter((other) => other.runtimeId && other.runtimeId === node.runtimeId).length > 1)) && (
                    <Badge
                      size="sm"
                      variant="warning"
                      data-testid={`node-duplicate-runtime-warning-${node.id}`}
                      title="检测到多个节点上报了相同的 runtimeId，请核对是否重复注册"
                    >
                      重复 Runtime
                    </Badge>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                  <span>id: {node.id}</span>
                  {node.runtimeId && (
                    <span
                      data-testid={`node-runtime-id-${node.id}`}
                      title={`Runtime ID: ${node.runtimeId}`}
                    >
                      runtime: {node.runtimeId.slice(0, 8)}
                    </span>
                  )}
                  <span>{node.projectCount} 个项目</span>
                  {node.platform && <span>{node.platform}{node.arch ? `/${node.arch}` : ""}</span>}
                  {versionTag && <span>{versionTag}</span>}
                  {connectedLabel && <span>{connectedLabel}</span>}
                  {!node.isLocal && !node.online && <span>{formatLastSeen(node.lastSeenAt)}</span>}
                </div>
                {nodeOp && (
                  <div
                    data-testid={`node-op-status-${node.id}`}
                    className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground"
                  >
                    <Spinner aria-hidden="true" className="size-3 shrink-0" />
                    <span>{nodeOp.detail}</span>
                  </div>
                )}
                {!nodeOp && nodeNotice && (
                  <div
                    data-testid={`node-op-notice-${node.id}`}
                    className={`mt-1.5 text-xs ${
                      nodeNotice.tone === "success"
                        ? "text-success-foreground"
                        : nodeNotice.tone === "warning"
                          ? "text-warning-foreground"
                          : "text-destructive-foreground"
                    }`}
                  >
                    {nodeNotice.text}
                  </div>
                )}
              </div>

              {!node.isLocal && (
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {(node.online || Boolean(nodeOp)) && (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        variant={versionMismatch ? "default" : "outline"}
                        disabled={isRowBusy}
                        loading={nodeOp?.action === "upgrade"}
                        data-testid={`node-upgrade-btn-${node.id}`}
                        onClick={() => void handleUpgradeNode(node)}
                      >
                        <Download aria-hidden="true" className="size-3" />
                        <span>更新</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isRowBusy}
                        loading={nodeOp?.action === "restart"}
                        data-testid={`node-restart-btn-${node.id}`}
                        onClick={() => void handleRestartNode(node)}
                      >
                        <RotateCcw aria-hidden="true" className="size-3" />
                        <span>重启</span>
                      </Button>
                    </>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={isRowBusy}
                    data-testid={`node-rotate-btn-${node.id}`}
                    onClick={() => void handleRotateToken(node)}
                  >
                    <KeyRound aria-hidden="true" className="size-3" />
                    <span>重置令牌</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={isRowBusy}
                    data-testid={`node-delete-btn-${node.id}`}
                    className="text-destructive-foreground hover:text-destructive-foreground"
                    onClick={() => setDeleteTarget(node)}
                  >
                    <Trash2 aria-hidden="true" className="size-3" />
                    <span>移除</span>
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Desktop One-Click Node Provisioning (Local Mac / WSL2 / SSH) */}
      {(canOneClickLocalMac || canOneClickWsl || canOneClickSsh) && (
        <div
          className="flex flex-col gap-3 rounded-xl border border-border bg-[var(--surface-sunken)] p-4"
          data-testid="desktop-oneclick-node-card"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
            <Zap aria-hidden="true" className="size-3.5 text-brand" />
            <span>一键接入执行节点</span>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="node-provision-hub-url" className="text-xs text-muted-foreground">
              主控 Hub 地址
            </Label>
            <Input
              id="node-provision-hub-url"
              size="sm"
              value={provisionHubUrl}
              onChange={(e) => setProvisionHubUrl(e.target.value)}
              placeholder="例如: http://192.168.1.116:4318"
              className="font-mono text-xs"
            />
          </div>

          {canOneClickLocalMac && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
              <div className="min-w-44 flex-1">
                <div className="text-xs font-medium text-foreground">接入当前 Mac</div>
                <div className="text-xs text-muted-foreground">
                  安装常驻服务并连接到当前远端主控 Hub。
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                data-testid="oneclick-local-mac-node-btn"
                disabled={Boolean(provisioningMode)}
                loading={provisioningMode === "local"}
                onClick={() => void handleOneClickLocalNode()}
              >
                <Terminal aria-hidden="true" className="size-3.5" />
                <span>一键接入本机 Mac</span>
              </Button>
            </div>
          )}

          {canOneClickWsl && envInfo && (
            <div className="flex flex-wrap items-end gap-2 border-t border-border/70 pt-3">
              <div className="min-w-44 flex-1">
                <Label htmlFor="oneclick-wsl-distro" className="mb-1 block text-xs text-muted-foreground">
                  WSL2 发行版
                </Label>
                <SimpleSelect
                  id="oneclick-wsl-distro"
                  size="sm"
                  value={selectedWslDistro}
                  onValueChange={(v) => setSelectedWslDistro(v)}
                  options={envInfo.wslDistros.map((d) => ({ value: d, label: d }))}
                />
              </div>
              <Button
                type="button"
                size="sm"
                data-testid="oneclick-wsl-node-btn"
                disabled={Boolean(provisioningMode) || !selectedWslDistro}
                loading={provisioningMode === "wsl"}
                onClick={() => void handleOneClickWslNode()}
              >
                <Terminal aria-hidden="true" className="size-3.5" />
                <span>一键接入本机 WSL2</span>
              </Button>
            </div>
          )}

          {canOneClickSsh && envInfo && (
            <form
              onSubmit={(e) => void handleOneClickSshNode(e)}
              className="flex flex-col gap-2 border-t border-border/70 pt-3"
            >
              <Label htmlFor="oneclick-ssh-host" className="text-xs text-muted-foreground">
                通过 SSH 部署远端节点
              </Label>
              {envInfo.sshHosts.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">SSH 主机：</span>
                  {envInfo.sshHosts.slice(0, 6).map((host) => (
                    <button
                      key={host}
                      type="button"
                      onClick={() => setSshHostInput(host)}
                      className="cursor-pointer rounded-full border border-border bg-[var(--surface-paper)] px-2 py-0.5 font-mono text-xs text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {host}
                    </button>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-2">
                <Input
                  id="oneclick-ssh-host"
                  size="sm"
                  value={sshHostInput}
                  onChange={(e) => setSshHostInput(e.target.value)}
                  placeholder="例如: user@192.168.1.50 或 mac-studio"
                  className="flex-1 font-mono text-xs"
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  data-testid="oneclick-ssh-node-btn"
                  disabled={Boolean(provisioningMode) || !sshHostInput.trim()}
                  loading={provisioningMode === "ssh"}
                >
                  <Zap aria-hidden="true" className="size-3.5" />
                  <span>SSH 一键接入</span>
                </Button>
              </div>
            </form>
          )}

          {provisionLogs.length > 0 && (
            <pre className="max-h-32 overflow-auto rounded-lg border border-border bg-[var(--surface-paper)] p-2.5 font-mono text-xs leading-relaxed text-muted-foreground">
              {provisionLogs.join("\n")}
            </pre>
          )}
        </div>
      )}

      {issuedCommand && (
        <Alert variant="info" data-testid="node-connect-command-alert">
          <Server aria-hidden="true" />
          <AlertTitle>节点「{issuedCommand.nodeName}」接入命令（令牌仅显示一次）</AlertTitle>
          <AlertDescription className="mt-2 flex flex-col gap-2 text-xs text-foreground">
            <div className="flex items-center gap-2 rounded-lg bg-background/80 px-3 py-2 font-mono">
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap" data-testid="node-connect-command-text">
                {issuedCommand.command}
              </code>
              <Button type="button" size="xs" variant="outline" onClick={() => void copyCommand()}>
                {copied ? <Check aria-hidden="true" className="size-3" /> : <Copy aria-hidden="true" className="size-3" />}
                <span>{copied ? "已复制" : "复制"}</span>
              </Button>
            </div>
            <p className="text-muted-foreground">
              在目标设备执行上述命令即可连入。
            </p>
          </AlertDescription>
        </Alert>
      )}

      <form
        onSubmit={(e) => void handleAddNode(e)}
        className="flex flex-col gap-3 rounded-xl border border-border bg-[var(--surface-sunken)] p-4"
        data-testid="add-node-form"
      >
        <div className="text-xs font-medium text-foreground">手动生成接入命令</div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-node-id" className="text-xs">
              节点 ID
            </Label>
            <Input
              id="new-node-id"
              data-testid="new-node-id-input"
              value={newNodeId}
              placeholder="例如: wsl"
              className="font-mono text-xs"
              onChange={(e) => setNewNodeId(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-node-name" className="text-xs">
              显示名称（可选）
            </Label>
            <Input
              id="new-node-name"
              data-testid="new-node-name-input"
              value={newNodeName}
              placeholder="例如: Windows WSL"
              className="text-xs"
              onChange={(e) => setNewNodeName(e.target.value)}
            />
          </div>
        </div>
        <div className="flex justify-end">
          <Button
            type="submit"
            size="sm"
            data-testid="add-node-submit-btn"
            disabled={adding || !newNodeId.trim()}
            loading={adding}
          >
            <Plus aria-hidden="true" className="size-3.5" />
            <span>生成接入命令</span>
          </Button>
        </div>
      </form>

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>移除节点「{deleteTarget?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              移除后该设备将断开连接，且令牌立即失效。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button type="button" variant="ghost" size="sm" />}>
              取消
            </AlertDialogClose>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              loading={Boolean(deleteTarget && busyId === deleteTarget.id)}
              onClick={async () => {
                if (!deleteTarget) return;
                const target = deleteTarget;
                setDeleteTarget(null);
                await handleDeleteNode(target);
              }}
            >
              移除
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
