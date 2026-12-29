import { useEffect, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, ShieldAlert } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "../../web/components/ui/alert.tsx";
import { Badge } from "../../web/components/ui/badge.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import { Checkbox } from "../../web/components/ui/checkbox.tsx";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../web/components/ui/dialog.tsx";
import { Input } from "../../web/components/ui/input.tsx";
import { Label } from "../../web/components/ui/label.tsx";
import { Switch } from "../../web/components/ui/switch.tsx";
import {
  buildSshForwardInput,
  classifyMigrationError,
  isInsecurePlaintextLanUrl,
  isMobileExportConfigured,
  parsePortOrDefault,
} from "../logic.ts";
import type { SetMobileExportInput, WorkspaceSourceSnapshot } from "../types.ts";

export interface MobileExportDialogProps {
  source: WorkspaceSourceSnapshot | null;
  initialNotice?: string;
  sshHosts: string[];
  liveLogs: string[];
  onClose: () => void;
  onSubmit: (input: SetMobileExportInput) => Promise<void>;
}

export function MobileExportDialog({
  source,
  initialNotice,
  sshHosts,
  liveLogs,
  onClose,
  onSubmit,
}: MobileExportDialogProps) {
  const [useSshForward, setUseSshForward] = useState(false);
  const [sshTarget, setSshTarget] = useState("");
  const [sshRemoteHost, setSshRemoteHost] = useState("127.0.0.1");
  const [sshRemotePort, setSshRemotePort] = useState("4318");
  const [sshLocalPort, setSshLocalPort] = useState("14318");
  const [hubUrl, setHubUrl] = useState("");
  const [nodeId, setNodeId] = useState("");
  const [token, setToken] = useState("");
  const [allowInsecureLan, setAllowInsecureLan] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [banner, setBanner] = useState<{ text: string; tone: "warn" | "err" } | null>(null);
  const [logExpanded, setLogExpanded] = useState(true);

  const info = source?.mobileExportStatus;
  const alreadyConfigured = isMobileExportConfigured(info);

  useEffect(() => {
    if (!source) return;
    setUseSshForward(false);
    setSshTarget("");
    setSshRemoteHost("127.0.0.1");
    setSshRemotePort("4318");
    setSshLocalPort("14318");
    setHubUrl(source.mobileExportStatus?.hubUrl || "");
    setNodeId(source.mobileExportStatus?.nodeId || (source.wslDistro ? "wsl" : ""));
    // NEVER echo stored token into the form
    setToken("");
    setAllowInsecureLan(false);
    setSubmitting(false);
    setBanner(initialNotice ? { text: initialNotice, tone: "warn" } : null);
    setLogExpanded(true);
  }, [source, initialNotice]);

  const localPortNum = parsePortOrDefault(sshLocalPort, 14318);
  const effectiveHubUrl = useSshForward ? `http://127.0.0.1:${localPortNum}` : hubUrl.trim();
  const needsInsecureGate = !useSshForward && isInsecurePlaintextLanUrl(effectiveHubUrl);

  useEffect(() => {
    if (!needsInsecureGate && allowInsecureLan) {
      setAllowInsecureLan(false);
    }
  }, [needsInsecureGate, allowInsecureLan]);

  const handleOpenChange = (open: boolean) => {
    if (!open && submitting) return;
    if (!open) {
      // Clear sensitive token immediately on close
      setToken("");
      setBanner(null);
      onClose();
    }
  };

  const handleSubmit = async () => {
    if (!source || submitting) return;

    const sshForward = buildSshForwardInput({
      enabled: useSshForward,
      sshTarget,
      remoteHost: sshRemoteHost,
      remotePort: sshRemotePort,
      localPort: sshLocalPort,
    });
    if (useSshForward && !sshForward) {
      setBanner({
        text: "已开启 SSH 加密转发，请填写 SSH 目标主机（例如 ubuntu-dev 或 user@host）。",
        tone: "warn",
      });
      return;
    }

    const rawHubUrl = hubUrl.trim();
    const rawNodeId = nodeId.trim();
    const rawToken = token.trim();

    if (!useSshForward && !rawHubUrl) {
      setBanner({
        text: "请填写手机入口 Hub 地址，或开启上方「自动建立 SSH 加密转发」。",
        tone: "warn",
      });
      return;
    }

    if (needsInsecureGate && !allowInsecureLan) {
      setBanner({
        text: "检测到非回环明文地址，请勾选风险确认项或改用 SSH 加密转发。",
        tone: "warn",
      });
      return;
    }

    let sendHubUrl: string | null = null;
    let sendNodeId: string | null = null;
    let sendToken: string | null = null;

    if (rawToken) {
      if (!rawNodeId) {
        setBanner({ text: "填写节点令牌时必须同时填写节点 ID（例如 wsl）。", tone: "warn" });
        return;
      }
      sendHubUrl = useSshForward ? null : rawHubUrl;
      sendNodeId = rawNodeId;
      sendToken = rawToken;
    } else if (!alreadyConfigured) {
      setBanner({
        text: !rawNodeId
          ? "首次配置共享入口需要填写节点 ID 与节点令牌。"
          : "首次配置共享入口需要填写节点令牌（不会回显或写入日志）。",
        tone: "warn",
      });
      return;
    } else {
      const nodeChanged = Boolean(rawNodeId && info?.nodeId && rawNodeId !== info.nodeId);
      const urlChanged = !useSshForward && Boolean(rawHubUrl && info?.hubUrl && rawHubUrl !== info.hubUrl);
      if (nodeChanged || urlChanged) {
        setBanner({ text: "修改 Hub 地址或节点 ID 需要重新填写节点令牌以写入配置。", tone: "warn" });
        return;
      }
    }

    setSubmitting(true);
    setBanner(null);
    try {
      await onSubmit({
        profileId: source.profileId,
        enabled: true,
        hubUrl: sendHubUrl,
        nodeId: sendNodeId,
        token: sendToken,
        allowInsecureLan: Boolean(!useSshForward && allowInsecureLan),
        sshForward,
      });
      // Immediately clear sensitive token from state
      setToken("");
      onClose();
    } catch (err) {
      const classified = classifyMigrationError(err);
      setBanner({
        text: `${classified.headline}：${classified.hint}`,
        tone: "err",
      });
      setLogExpanded(true);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={Boolean(source)} onOpenChange={handleOpenChange}>
      <DialogPopup data-testid="mobile-export-dialog" className="max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <DialogTitle>配置共享到手机入口</DialogTitle>
            {source && <Badge variant="secondary">{source.name}</Badge>}
          </div>
          <DialogDescription>
            将该设备以出站加密通道共享到统一手机入口 Hub，令牌仅用于写入配置且绝不回显。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="space-y-4">
          {banner && (
            <Alert variant={banner.tone === "err" ? "error" : "warning"}>
              <AlertTriangle aria-hidden="true" />
              <AlertTitle className="text-xs">{banner.text}</AlertTitle>
            </Alert>
          )}

          {alreadyConfigured && (
            <div className="rounded-lg border border-border bg-[var(--surface-sunken)]/60 px-3 py-2 text-xs text-muted-foreground">
              已保存共享配置：节点 <span className="font-mono text-foreground">{info?.nodeId || "未命名"}</span> →{" "}
              <span className="font-mono text-foreground">{info?.hubUrl || "未知地址"}</span>
              。令牌受保护不回显；仅改 SSH 转发可留空令牌。
            </div>
          )}

          {/* Optional SSH encrypted forward */}
          <div className="rounded-lg border border-border bg-[var(--surface-sunken)]/40 p-3 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium text-foreground">自动建立 SSH 加密转发（推荐）</div>
                <p className="text-[11px] text-muted-foreground">
                  通过加密隧道转发至本地回环端口，彻底避免局域网明文 WS。
                </p>
              </div>
              <Switch
                size="sm"
                checked={useSshForward}
                aria-label="自动建立 SSH 加密转发"
                data-testid="me-ssh-forward-switch"
                onCheckedChange={setUseSshForward}
              />
            </div>

            {useSshForward && (
              <div className="space-y-2.5 border-t border-border/70 pt-2.5">
                <div className="space-y-1">
                  <Label htmlFor="me-ssh-target">SSH 主机</Label>
                  <Input
                    id="me-ssh-target"
                    size="sm"
                    value={sshTarget}
                    onChange={(e) => setSshTarget(e.target.value)}
                    placeholder="ubuntu-dev 或 user@host"
                  />
                  {sshHosts.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {sshHosts.slice(0, 6).map((h) => (
                        <button
                          key={h}
                          type="button"
                          onClick={() => setSshTarget(h)}
                          className="cursor-pointer rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] hover:bg-accent"
                        >
                          {h}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor="me-ssh-rhost">远端主机</Label>
                    <Input
                      id="me-ssh-rhost"
                      size="sm"
                      value={sshRemoteHost}
                      onChange={(e) => setSshRemoteHost(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="me-ssh-rport">远端端口</Label>
                    <Input
                      id="me-ssh-rport"
                      size="sm"
                      value={sshRemotePort}
                      onChange={(e) => setSshRemotePort(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="me-ssh-lport">本地端口</Label>
                    <Input
                      id="me-ssh-lport"
                      size="sm"
                      value={sshLocalPort}
                      onChange={(e) => setSshLocalPort(e.target.value)}
                    />
                  </div>
                </div>

                <p className="font-mono text-[11px] text-muted-foreground">
                  生效地址：http://127.0.0.1:{localPortNum}
                </p>
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="me-hub-url">手机入口 Hub 地址</Label>
            <Input
              id="me-hub-url"
              disabled={useSshForward}
              value={useSshForward ? `http://127.0.0.1:${localPortNum}` : hubUrl}
              onChange={(e) => setHubUrl(e.target.value)}
              placeholder="例如：https://hub.example.com 或 http://127.0.0.1:14318"
              data-testid="me-hub-url-input"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="me-node-id">节点 ID</Label>
              <Input
                id="me-node-id"
                value={nodeId}
                onChange={(e) => setNodeId(e.target.value)}
                placeholder="例如：wsl"
                data-testid="me-node-id-input"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="me-token">节点令牌</Label>
              <Input
                id="me-token"
                type="password"
                autoComplete="new-password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={alreadyConfigured ? "输入新令牌以更新；否则留空" : "输入节点令牌（不回显）"}
                data-testid="me-token-input"
              />
            </div>
          </div>

          {/* Explicit allowInsecureLan security warning gate */}
          {needsInsecureGate && (
            <Alert variant="warning" data-testid="me-insecure-lan-gate">
              <ShieldAlert aria-hidden="true" />
              <AlertTitle className="text-xs">检测到非回环明文地址（{effectiveHubUrl}）</AlertTitle>
              <AlertDescription className="text-xs">
                <span>
                  明文 HTTP/WS 在非本机回环网络传输存在令牌泄露风险。建议改用 https:// 或上方 SSH 加密转发。
                </span>
                <label className="mt-1 flex cursor-pointer items-center gap-2 font-medium text-foreground">
                  <Checkbox
                    checked={allowInsecureLan}
                    data-testid="me-allow-insecure-lan-checkbox"
                    onCheckedChange={(v) => setAllowInsecureLan(Boolean(v))}
                  />
                  <span>我已了解风险，显式允许此明文局域网地址</span>
                </label>
              </AlertDescription>
            </Alert>
          )}

          {/* Collapsible live log while submitting or on error */}
          {(submitting || liveLogs.length > 0) && (
            <div className="overflow-hidden rounded-lg border border-border bg-[var(--surface-sunken)]">
              <button
                type="button"
                onClick={() => setLogExpanded((v) => !v)}
                className="flex w-full cursor-pointer items-center justify-between px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  {logExpanded ? (
                    <ChevronDown aria-hidden="true" className="size-3.5" />
                  ) : (
                    <ChevronRight aria-hidden="true" className="size-3.5" />
                  )}
                  <span>配置日志 ({liveLogs.length} 行)</span>
                </span>
                <span>{logExpanded ? "收起" : "展开"}</span>
              </button>
              {logExpanded && (
                <pre className="max-h-36 overflow-auto border-t border-border/70 px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-words">
                  {liveLogs.length > 0 ? liveLogs.join("\n") : "正在应用共享配置…"}
                </pre>
              )}
            </div>
          )}
        </DialogPanel>

        <DialogFooter>
          <Button
            size="sm"
            variant="ghost"
            disabled={submitting}
            onClick={() => handleOpenChange(false)}
          >
            取消
          </Button>
          <Button
            size="sm"
            variant="default"
            loading={submitting}
            disabled={needsInsecureGate && !allowInsecureLan}
            data-testid="me-submit-btn"
            onClick={() => void handleSubmit()}
          >
            保存并开启共享
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
