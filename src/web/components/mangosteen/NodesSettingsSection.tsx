import { useEffect, useState } from "react";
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
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { useDesktopRuntimeInfo } from "./DesktopTitlebar.tsx";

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
    return host === "0.0.0.0" || host.startsWith("127.");
  } catch {
    return false;
  }
}

export function NodesSettingsSection({ nodes }: { nodes: NodeSummary[] }) {
  const showToast = useUiStore((s) => s.showToast);
  const { isDesktop, info: desktopInfo } = useDesktopRuntimeInfo();
  const [newNodeId, setNewNodeId] = useState("");
  const [newNodeName, setNewNodeName] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [issuedCommand, setIssuedCommand] = useState<{ nodeId: string; nodeName: string; command: string } | null>(null);
  const [copied, setCopied] = useState(false);

  // Desktop 1-click node provisioning state
  const [envInfo, setEnvInfo] = useState<DesktopEnvironmentInfo | null>(null);
  const [activeDesktopProfile, setActiveDesktopProfile] = useState<DesktopHubProfile | null>(null);
  const [selectedWslDistro, setSelectedWslDistro] = useState("");
  const [sshHostInput, setSshHostInput] = useState("");
  const [provisionHubUrl, setProvisionHubUrl] = useState("");
  const [provisioningMode, setProvisioningMode] = useState<"local" | "wsl" | "ssh" | null>(null);
  const [provisionLogs, setProvisionLogs] = useState<string[]>([]);

  const localHubVersion = nodes.find((n) => n.isLocal)?.version ?? null;
  const activeIsTunneledSsh = Boolean(
    activeDesktopProfile?.kind === "remote_ssh" && activeDesktopProfile?.useSshTunnel,
  );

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

  const handleRestartNode = async (node: NodeSummary) => {
    setBusyId(node.id);
    try {
      await api.restartNode(node.id);
      showToast(`已向节点「${node.name}」下发重启指令，稍后将自动重连`, "info");
      setTimeout(() => void queryClient.invalidateQueries({ queryKey: qk.hub }), 2_500);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "重启节点失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleUpgradeNode = async (node: NodeSummary) => {
    setBusyId(node.id);
    try {
      const res = await api.upgradeNode(node.id);
      showToast(res.message || `已触发节点「${node.name}」更新并重启`, "info");
      setTimeout(() => void queryClient.invalidateQueries({ queryKey: qk.hub }), 3_500);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "更新节点失败", "error");
    } finally {
      setBusyId(null);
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
          本机作为常驻主控 Hub，其他设备（如 Windows WSL2、Linux 服务器或另一台 Mac）运行无头{" "}
          <code className="font-mono">mgs node</code> 主动出站连接即可统一纳管项目、终端与飞书调度。
        </p>
      </div>

      <div className="divide-y divide-border rounded-xl border border-border">
        {nodes.map((node) => {
          const versionMismatch = Boolean(
            !node.isLocal && node.online && localHubVersion && node.version && node.version !== localHubVersion,
          );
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
                    className={`size-2 shrink-0 rounded-full ${node.online ? "bg-success" : "bg-muted-foreground/45"}`}
                  />
                  <Server aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate font-medium text-foreground">{node.name}</span>
                  {node.isLocal ? (
                    <Badge size="sm" variant="secondary">本机主控</Badge>
                  ) : (
                    <Badge size="sm" variant={node.online ? "success" : "outline"}>
                      {node.online ? "在线" : "离线"}
                    </Badge>
                  )}
                  {versionMismatch && (
                    <Badge size="sm" variant="warning">版本不一致</Badge>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs text-muted-foreground">
                  <span>id: {node.id}</span>
                  <span>{node.projectCount} 个项目</span>
                  {node.platform && <span>{node.platform}{node.arch ? `/${node.arch}` : ""}</span>}
                  {node.version && <span>v{node.version}</span>}
                  {!node.isLocal && !node.online && <span>{formatLastSeen(node.lastSeenAt)}</span>}
                </div>
              </div>

              {!node.isLocal && (
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {node.online && (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        variant={versionMismatch ? "default" : "outline"}
                        disabled={busyId === node.id}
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
                        disabled={busyId === node.id}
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
                    disabled={busyId === node.id}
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
                    disabled={busyId === node.id}
                    data-testid={`node-delete-btn-${node.id}`}
                    className="text-destructive hover:text-destructive"
                    onClick={() => void handleDeleteNode(node)}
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
          className="flex flex-col gap-3 rounded-xl border border-brand/25 bg-brand-soft/30 p-4"
          data-testid="desktop-oneclick-node-card"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <Zap aria-hidden="true" className="size-3.5 text-brand" />
              <span>桌面端一键接入执行节点（免复制命令）</span>
            </div>
            <Badge size="sm" variant="secondary">自动安装并保活</Badge>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="node-provision-hub-url" className="text-xs text-muted-foreground">
              节点回连的主控 Hub 地址（供目标机器访问）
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
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/80 p-3">
              <div className="min-w-44 flex-1">
                <div className="text-xs font-medium text-foreground">将当前 Mac 本机接入为执行节点</div>
                <div className="text-[11px] text-muted-foreground">
                  自动复用或下载独立版 mgs 并注册为 macOS LaunchAgent 常驻保活，连接当前远端主控 Hub。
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
            <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-background/80 p-3">
              <div className="min-w-44 flex-1">
                <Label htmlFor="oneclick-wsl-distro" className="mb-1 block text-xs text-muted-foreground">
                  本机 WSL2 发行版（接入后自动绑定编辑器映射）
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
              className="flex flex-col gap-2 rounded-lg border border-border bg-background/80 p-3"
            >
              <Label htmlFor="oneclick-ssh-host" className="text-xs text-muted-foreground">
                通过 SSH 一键部署远端 Linux / Mac 执行节点
              </Label>
              {envInfo.sshHosts.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-muted-foreground">~/.ssh/config：</span>
                  {envInfo.sshHosts.slice(0, 6).map((host) => (
                    <button
                      key={host}
                      type="button"
                      onClick={() => setSshHostInput(host)}
                      className="cursor-pointer rounded-full border border-border bg-surface px-2 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:border-brand hover:text-brand"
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
            <pre className="max-h-32 overflow-auto rounded-lg border border-border bg-surface p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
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
              在目标设备（如 WSL）执行上述命令即可立即连入；如需开机自启，附加 <code className="font-mono">--save-only</code>{" "}
              后再执行 <code className="font-mono">mgs node install</code>。
            </p>
          </AlertDescription>
        </Alert>
      )}

      <form
        onSubmit={(e) => void handleAddNode(e)}
        className="flex flex-col gap-3 rounded-xl border border-border bg-muted/30 p-4"
        data-testid="add-node-form"
      >
        <div className="text-xs font-medium text-foreground">手动生成远端节点接入命令</div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-node-id" className="text-xs">
              节点 ID（小写字母/数字/连字符）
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
    </div>
  );
}
