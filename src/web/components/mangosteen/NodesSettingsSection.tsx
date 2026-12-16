import { useState } from "react";
import { Check, Copy, KeyRound, Plus, Server, Trash2 } from "lucide-react";
import { api, type NodeSummary } from "../../api.ts";
import { copyTextToClipboard } from "../../lib/clipboard.ts";
import { queryClient, qk } from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";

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

export function NodesSettingsSection({ nodes }: { nodes: NodeSummary[] }) {
  const showToast = useUiStore((s) => s.showToast);
  const [newNodeId, setNewNodeId] = useState("");
  const [newNodeName, setNewNodeName] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [issuedCommand, setIssuedCommand] = useState<{ nodeId: string; nodeName: string; command: string } | null>(null);
  const [copied, setCopied] = useState(false);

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

  return (
    <div className="flex flex-col gap-5 text-sm" data-testid="nodes-settings-section">
      <div className="flex flex-col gap-1">
        <div className="font-medium text-foreground">执行设备节点</div>
        <p className="text-xs text-muted-foreground">
          本机作为常驻主控 Hub，其他设备（如 Windows WSL）运行无头 <code className="font-mono">mgs node</code>{" "}
          主动出站连接即可统一纳管项目、终端与飞书调度。
        </p>
      </div>

      <div className="divide-y divide-border rounded-xl border border-border">
        {nodes.map((node) => (
          <div
            key={node.id}
            data-testid={`node-row-${node.id}`}
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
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
              <div className="flex shrink-0 items-center gap-1.5">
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
        ))}
      </div>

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
        <div className="text-xs font-medium text-foreground">添加远端执行节点</div>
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
