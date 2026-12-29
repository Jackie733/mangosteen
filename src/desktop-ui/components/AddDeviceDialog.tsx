import { useEffect, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight } from "lucide-react";
import { Alert, AlertTitle } from "../../web/components/ui/alert.tsx";
import { Button } from "../../web/components/ui/button.tsx";
import { Checkbox } from "../../web/components/ui/checkbox.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../web/components/ui/collapsible.tsx";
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
import { SegmentedControl, SegmentedControlItem } from "../../web/components/ui/segmented-control.tsx";
import {
  buildSshForwardInput,
  parsePortOrDefault,
  shortId,
  type StatusTone,
} from "../logic.ts";
import type {
  ConnectWslProfileInput,
  DesktopEnvironmentInfo,
  HubProbeResult,
  MigrateDeviceRuntimeInput,
} from "../types.ts";

export type AddDeviceTab = "local" | "wsl" | "ssh" | "manual";

export interface AddDeviceDialogProps {
  open: boolean;
  initialTab?: AddDeviceTab;
  initialDistro?: string;
  envInfo: DesktopEnvironmentInfo | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onMigrateDevice: (input: MigrateDeviceRuntimeInput, targetLabel: string) => Promise<void>;
  onConnectWslOffline: (input: ConnectWslProfileInput) => Promise<void>;
  onProvisionLocalHub: (port: number, joinWorkspace: boolean) => Promise<void>;
  onConnectExistingSsh: (input: {
    sshTarget: string;
    name: string;
    remotePort: number;
    useTunnel: boolean;
    joinWorkspace: boolean;
  }) => Promise<void>;
  onTestManualUrl: (url: string, password: string | null) => Promise<HubProbeResult>;
  onSaveManualUrl: (input: {
    name: string;
    url: string;
    password: string | null;
    joinWorkspace: boolean;
  }) => Promise<void>;
}

export function AddDeviceDialog({
  open,
  initialTab = "wsl",
  initialDistro,
  envInfo,
  busy,
  onOpenChange,
  onMigrateDevice,
  onConnectWslOffline,
  onProvisionLocalHub,
  onConnectExistingSsh,
  onTestManualUrl,
  onSaveManualUrl,
}: AddDeviceDialogProps) {
  const isWindows = envInfo?.platform === "windows";
  const wslDistros = envInfo?.wslDistros ?? [];
  const sshHosts = envInfo?.sshHosts ?? [];

  const [tab, setTab] = useState<AddDeviceTab>(initialTab);
  const [error, setError] = useState<{ text: string; tone: StatusTone } | null>(null);

  // Native Windows local runtime state (default port 4319 to avoid WSL2 4318 forwarding collision)
  const [localWinPort, setLocalWinPort] = useState(() => String(envInfo?.defaultLocalPort ?? 4319));
  const [localWinJoin, setLocalWinJoin] = useState(true);

  // WSL / Local state
  const [wslDistro, setWslDistro] = useState("");
  const [wslName, setWslName] = useState("");
  const [wslPort, setWslPort] = useState("4318");
  const [wslMigrateLegacy, setWslMigrateLegacy] = useState(true);
  const [wslEnableExport, setWslEnableExport] = useState(true);
  const [wslKeepalive, setWslKeepalive] = useState(false);
  const [wslJoin, setWslJoin] = useState(true);
  const [wslAdvOpen, setWslAdvOpen] = useState(false);
  const [wslUseSshFwd, setWslUseSshFwd] = useState(false);
  const [wslFwdTarget, setWslFwdTarget] = useState("");
  const [wslFwdRemoteHost, setWslFwdRemoteHost] = useState("127.0.0.1");
  const [wslFwdRemotePort, setWslFwdRemotePort] = useState("4318");
  const [wslFwdLocalPort, setWslFwdLocalPort] = useState("14318");
  const [wslAllowInsecureLan, setWslAllowInsecureLan] = useState(false);

  // SSH state
  const [sshTarget, setSshTarget] = useState("");
  const [sshName, setSshName] = useState("");
  const [sshPort, setSshPort] = useState("4318");
  const [sshUseTunnel, setSshUseTunnel] = useState(true);
  const [sshMigrateLegacy, setSshMigrateLegacy] = useState(true);
  const [sshEnableExport, setSshEnableExport] = useState(true);
  const [sshJoin, setSshJoin] = useState(true);
  const [sshAdvOpen, setSshAdvOpen] = useState(false);
  const [sshUseSshFwd, setSshUseSshFwd] = useState(false);
  const [sshFwdTarget, setSshFwdTarget] = useState("");
  const [sshFwdRemoteHost, setSshFwdRemoteHost] = useState("127.0.0.1");
  const [sshFwdRemotePort, setSshFwdRemotePort] = useState("4318");
  const [sshFwdLocalPort, setSshFwdLocalPort] = useState("14318");
  const [sshAllowInsecureLan, setSshAllowInsecureLan] = useState(false);

  // Manual URL state
  const [manualName, setManualName] = useState("");
  const [manualUrl, setManualUrl] = useState("");
  const [manualPassword, setManualPassword] = useState("");
  const [manualJoin, setManualJoin] = useState(true);
  const [testingManual, setTestingManual] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setError(null);
    setWslDistro(initialDistro || wslDistros[0] || "");
    setLocalWinPort(String(envInfo?.defaultLocalPort ?? (isWindows ? 4319 : 4318)));
    setManualPassword("");
  }, [open, initialTab, initialDistro, wslDistros.join(","), envInfo?.defaultLocalPort, isWindows]);

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen && busy) return;
    if (!nextOpen) {
      setManualPassword("");
      setError(null);
    }
    onOpenChange(nextOpen);
  };

  const handleLocalWindowsProvision = async () => {
    setError(null);
    const port = parsePortOrDefault(localWinPort, envInfo?.defaultLocalPort ?? 4319);
    try {
      await onProvisionLocalHub(port, localWinJoin);
      onOpenChange(false);
    } catch (err) {
      setError({ text: String(err), tone: "err" });
    }
  };

  const handleWslMigrate = async () => {
    setError(null);
    const port = parsePortOrDefault(wslPort, 4318);
    if (!isWindows) {
      try {
        await onProvisionLocalHub(port, wslJoin);
        onOpenChange(false);
      } catch (err) {
        setError({ text: String(err), tone: "err" });
      }
      return;
    }

    const distro = wslDistro.trim();
    if (!distro) {
      setError({ text: "请先选择或填写 WSL2 发行版名称。", tone: "warn" });
      return;
    }

    const sshForward = buildSshForwardInput({
      enabled: wslUseSshFwd,
      sshTarget: wslFwdTarget,
      remoteHost: wslFwdRemoteHost,
      remotePort: wslFwdRemotePort,
      localPort: wslFwdLocalPort,
    });
    if (wslUseSshFwd && !sshForward) {
      setWslAdvOpen(true);
      setError({ text: "已开启 SSH 加密转发，请填写转发目标 SSH 主机。", tone: "warn" });
      return;
    }

    onOpenChange(false);
    await onMigrateDevice(
      {
        kind: "local_wsl",
        wslDistro: distro,
        sshTarget: null,
        port,
        useTunnel: null,
        name: wslName.trim() || null,
        joinWorkspace: wslJoin,
        migrateLegacyNode: wslMigrateLegacy,
        enableMobileExport: wslEnableExport,
        allowInsecureLan: wslAllowInsecureLan,
        sshForward,
        enableWslKeepalive: wslKeepalive,
        forceUpgrade: false,
      },
      `WSL2（${distro}）`,
    );
  };

  const handleWslOfflineConnect = async () => {
    setError(null);
    const distro = wslDistro.trim();
    if (!distro) {
      setError({ text: "请先选择或填写 WSL2 发行版名称。", tone: "warn" });
      return;
    }
    try {
      await onConnectWslOffline({
        distro,
        port: parsePortOrDefault(wslPort, 4318),
        name: wslName.trim() || null,
        joinWorkspace: wslJoin,
      });
      onOpenChange(false);
    } catch (err) {
      setError({ text: String(err), tone: "err" });
    }
  };

  const handleSshMigrate = async () => {
    setError(null);
    const target = sshTarget.trim();
    if (!target) {
      setError({ text: "请填写 SSH 主机（如 user@192.168.1.116 或 ~/.ssh/config 别名）。", tone: "warn" });
      return;
    }
    const sshForward = buildSshForwardInput({
      enabled: sshUseSshFwd,
      sshTarget: sshFwdTarget,
      remoteHost: sshFwdRemoteHost,
      remotePort: sshFwdRemotePort,
      localPort: sshFwdLocalPort,
    });
    if (sshUseSshFwd && !sshForward) {
      setSshAdvOpen(true);
      setError({ text: "已开启远端出站 SSH 转发，请填写目标主机。", tone: "warn" });
      return;
    }
    onOpenChange(false);
    await onMigrateDevice(
      {
        kind: "remote_ssh",
        wslDistro: null,
        sshTarget: target,
        port: parsePortOrDefault(sshPort, 4318),
        useTunnel: sshUseTunnel,
        name: sshName.trim() || null,
        joinWorkspace: sshJoin,
        migrateLegacyNode: sshMigrateLegacy,
        enableMobileExport: sshEnableExport,
        allowInsecureLan: sshAllowInsecureLan,
        sshForward,
        enableWslKeepalive: false,
        forceUpgrade: false,
      },
      `SSH（${target}）`,
    );
  };

  const handleSshConnectExisting = async () => {
    setError(null);
    const target = sshTarget.trim();
    if (!target) {
      setError({ text: "请填写 SSH 主机（如 user@192.168.1.116）。", tone: "warn" });
      return;
    }
    try {
      await onConnectExistingSsh({
        sshTarget: target,
        name: sshName.trim() || `SSH · ${target}`,
        remotePort: parsePortOrDefault(sshPort, 4318),
        useTunnel: sshUseTunnel,
        joinWorkspace: sshJoin,
      });
      onOpenChange(false);
    } catch (err) {
      setError({ text: String(err), tone: "err" });
    }
  };

  const handleTestManual = async () => {
    setError(null);
    const url = manualUrl.trim();
    if (!url) {
      setError({ text: "请先填写服务地址。", tone: "warn" });
      return;
    }
    setTestingManual(true);
    try {
      const res = await onTestManualUrl(url, manualPassword || null);
      if (!res.reachable) {
        setError({ text: res.error || "无法连接到该服务地址。", tone: "err" });
      } else if (!res.authenticated) {
        setError({ text: res.error || "连接可达，但需要正确的访问密码。", tone: "warn" });
      } else if (res.identityMismatch) {
        setError({ text: "检测到 runtimeId 与已绑定身份不一致。", tone: "err" });
      } else if (res.duplicateProfileId) {
        setError({
          text: `该设备已由连接「${res.duplicateProfileName || res.duplicateProfileId}」管理。`,
          tone: "warn",
        });
      } else if (res.supportsScopeLocal === false) {
        setError({
          text: `连接成功${res.hubVersion ? `（v${res.hubVersion}）` : ""}，但旧版本暂不支持 scope-local，保存后可一键升级或打开原聚合视图。`,
          tone: "warn",
        });
      } else {
        setError({
          text: `连接成功${res.hubVersion ? `（v${res.hubVersion}）` : ""}${res.runtimeId ? ` · runtime ${shortId(res.runtimeId)}` : ""}`,
          tone: "ok",
        });
      }
    } catch (err) {
      setError({ text: String(err), tone: "err" });
    } finally {
      setTestingManual(false);
    }
  };

  const handleSaveManual = async () => {
    setError(null);
    const name = manualName.trim();
    const url = manualUrl.trim();
    if (!name || !url) {
      setError({ text: "请填写完整的设备名称和服务地址。", tone: "warn" });
      return;
    }
    try {
      await onSaveManualUrl({
        name,
        url,
        password: manualPassword || null,
        joinWorkspace: manualJoin,
      });
      setManualPassword("");
      onOpenChange(false);
    } catch (err) {
      setError({ text: String(err), tone: "err" });
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogPopup data-testid="add-device-dialog" className="max-w-lg">
        <DialogHeader>
          <DialogTitle>添加 / 迁移设备</DialogTitle>
          <DialogDescription>
            选择一种接入方式，将本机或远端 Mangosteen Runtime 加入工作空间。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="space-y-4">
          {/* Clean SegmentedControl — ONLY ONE focused form visible at a time */}
          <SegmentedControl size="sm" className="w-full" aria-label="设备类型">
            {isWindows && (
              <SegmentedControlItem
                className="flex-1"
                data-testid="add-tab-local"
                data-checked={tab === "local" ? "" : undefined}
                onClick={() => {
                  setTab("local");
                  setError(null);
                }}
              >
                本机 Windows
              </SegmentedControlItem>
            )}
            <SegmentedControlItem
              className="flex-1"
              data-testid="add-tab-wsl"
              data-checked={tab === "wsl" ? "" : undefined}
              onClick={() => {
                setTab("wsl");
                setError(null);
              }}
            >
              {isWindows ? "本机 WSL2" : "本机服务"}
            </SegmentedControlItem>
            <SegmentedControlItem
              className="flex-1"
              data-testid="add-tab-ssh"
              data-checked={tab === "ssh" ? "" : undefined}
              onClick={() => {
                setTab("ssh");
                setError(null);
              }}
            >
              远程 SSH
            </SegmentedControlItem>
            <SegmentedControlItem
              className="flex-1"
              data-testid="add-tab-manual"
              data-checked={tab === "manual" ? "" : undefined}
              onClick={() => {
                setTab("manual");
                setError(null);
              }}
            >
              手动地址
            </SegmentedControlItem>
          </SegmentedControl>

          {error && (
            <Alert
              variant={
                error.tone === "err"
                  ? "error"
                  : error.tone === "warn"
                    ? "warning"
                    : error.tone === "ok"
                      ? "success"
                      : "info"
              }
            >
              {error.tone !== "ok" && <AlertTriangle aria-hidden="true" />}
              <AlertTitle className="text-xs">{error.text}</AlertTitle>
            </Alert>
          )}

          {/* TAB 0 (Windows): 原生本机 Windows Runtime */}
          {tab === "local" && isWindows && (
            <div data-testid="add-form-local" className="space-y-3.5">
              <p className="text-xs leading-relaxed text-muted-foreground">
                {envInfo?.localHubReachable
                  ? `检测到本机 Windows Runtime 运行中${envInfo.localHubVersion ? `（v${envInfo.localHubVersion}）` : ""}，可直接接管并加入工作空间。`
                  : envInfo?.bundledSeedAvailable
                    ? "将从桌面端内置离线组件释放 mgs.exe 至用户目录并启动本机 Windows Runtime（原生管理 C:\\ / D:\\ 仓库与本机 Agent CLI，默认端口 4319 以避开 WSL2 4318 转发冲突）。"
                    : "自动在本机安装并启动 Windows Runtime（原生管理 C:\\ / D:\\ 仓库与本机 Agent CLI，默认端口 4319 以避开 WSL2 4318 转发冲突）。"}
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="add-win-local-port">服务端口</Label>
                <Input
                  id="add-win-local-port"
                  value={localWinPort}
                  onChange={(e) => setLocalWinPort(e.target.value)}
                  placeholder="4319"
                />
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={localWinJoin}
                  onCheckedChange={(v) => setLocalWinJoin(Boolean(v))}
                />
                <span>完成后自动加入工作空间</span>
              </label>
            </div>
          )}

          {/* TAB 1: 本机 WSL2 / 本机服务 */}
          {tab === "wsl" && (
            <div data-testid="add-form-wsl" className="space-y-3.5">
              {isWindows ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="add-wsl-distro">WSL2 发行版</Label>
                    <Input
                      id="add-wsl-distro"
                      value={wslDistro}
                      onChange={(e) => setWslDistro(e.target.value)}
                      placeholder="例如：Ubuntu"
                    />
                    {wslDistros.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {wslDistros.map((d) => (
                          <button
                            key={d}
                            type="button"
                            onClick={() => setWslDistro(d)}
                            className="cursor-pointer rounded-md border border-border bg-[var(--surface-sunken)] px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-accent"
                          >
                            {d}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5 sm:col-span-2">
                      <Label htmlFor="add-wsl-name">显示名称（可选）</Label>
                      <Input
                        id="add-wsl-name"
                        value={wslName}
                        onChange={(e) => setWslName(e.target.value)}
                        placeholder={wslDistro ? `本机 WSL (${wslDistro})` : "本机 WSL"}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="add-wsl-port">服务端口</Label>
                      <Input
                        id="add-wsl-port"
                        value={wslPort}
                        onChange={(e) => setWslPort(e.target.value)}
                        placeholder="4318"
                      />
                    </div>
                  </div>

                  <div className="space-y-2 pt-1">
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                      <Checkbox
                        checked={wslMigrateLegacy}
                        onCheckedChange={(v) => setWslMigrateLegacy(Boolean(v))}
                      />
                      <span>自动从旧 mgs node 无损迁移并备份配置</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                      <Checkbox
                        checked={wslJoin}
                        onCheckedChange={(v) => setWslJoin(Boolean(v))}
                      />
                      <span>完成后自动加入工作空间</span>
                    </label>
                  </div>

                  {/* Collapsible Advanced Options */}
                  <Collapsible open={wslAdvOpen} onOpenChange={setWslAdvOpen}>
                    <CollapsibleTrigger className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
                      {wslAdvOpen ? (
                        <ChevronDown aria-hidden="true" className="size-3.5" />
                      ) : (
                        <ChevronRight aria-hidden="true" className="size-3.5" />
                      )}
                      <span>高级选项（保活、手机共享与 SSH 转发）</span>
                    </CollapsibleTrigger>
                    <CollapsiblePanel>
                      <div className="mt-2.5 space-y-2.5 rounded-lg border border-border bg-[var(--surface-sunken)]/50 p-3">
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                          <Checkbox
                            checked={wslEnableExport}
                            onCheckedChange={(v) => setWslEnableExport(Boolean(v))}
                          />
                          <span>保留并启用共享到手机入口</span>
                        </label>
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                          <Checkbox
                            checked={wslKeepalive}
                            onCheckedChange={(v) => setWslKeepalive(Boolean(v))}
                          />
                          <span>注册 Windows 登录任务保持此 WSL 在线（保活）</span>
                        </label>
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                          <Checkbox
                            checked={wslUseSshFwd}
                            onCheckedChange={(v) => setWslUseSshFwd(Boolean(v))}
                          />
                          <span>配置出站 SSH 加密转发（避免明文 LAN）</span>
                        </label>

                        {wslUseSshFwd && (
                          <div className="space-y-2.5 border-t border-border/70 pt-2.5">
                            <div className="space-y-1">
                              <Label htmlFor="add-wsl-fwd-target">SSH 转发主机</Label>
                              <Input
                                id="add-wsl-fwd-target"
                                size="sm"
                                value={wslFwdTarget}
                                onChange={(e) => setWslFwdTarget(e.target.value)}
                                placeholder="ubuntu-dev 或 user@host"
                              />
                              {sshHosts.length > 0 && (
                                <div className="flex flex-wrap gap-1 pt-0.5">
                                  {sshHosts.slice(0, 6).map((h) => (
                                    <button
                                      key={h}
                                      type="button"
                                      onClick={() => setWslFwdTarget(h)}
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
                                <Label htmlFor="add-wsl-fwd-rhost">远端主机</Label>
                                <Input
                                  id="add-wsl-fwd-rhost"
                                  size="sm"
                                  value={wslFwdRemoteHost}
                                  onChange={(e) => setWslFwdRemoteHost(e.target.value)}
                                />
                              </div>
                              <div className="space-y-1">
                                <Label htmlFor="add-wsl-fwd-rport">远端端口</Label>
                                <Input
                                  id="add-wsl-fwd-rport"
                                  size="sm"
                                  value={wslFwdRemotePort}
                                  onChange={(e) => setWslFwdRemotePort(e.target.value)}
                                />
                              </div>
                              <div className="space-y-1">
                                <Label htmlFor="add-wsl-fwd-lport">本地端口</Label>
                                <Input
                                  id="add-wsl-fwd-lport"
                                  size="sm"
                                  value={wslFwdLocalPort}
                                  onChange={(e) => setWslFwdLocalPort(e.target.value)}
                                />
                              </div>
                            </div>
                          </div>
                        )}

                        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                          <Checkbox
                            checked={wslAllowInsecureLan}
                            onCheckedChange={(v) => setWslAllowInsecureLan(Boolean(v))}
                          />
                          <span>显式允许非回环明文局域网共享地址</span>
                        </label>
                      </div>
                    </CollapsiblePanel>
                  </Collapsible>
                </>
              ) : (
                <>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {envInfo?.localHubReachable
                      ? `检测到本机 Mangosteen 服务运行中${envInfo.localHubVersion ? `（v${envInfo.localHubVersion}）` : ""}，可直接托管并加入工作空间。`
                      : "自动在本机安装、托管并启动 Mangosteen 服务（127.0.0.1）。"}
                  </p>
                  <div className="space-y-1.5">
                    <Label htmlFor="add-local-port">服务端口</Label>
                    <Input
                      id="add-local-port"
                      value={wslPort}
                      onChange={(e) => setWslPort(e.target.value)}
                      placeholder="4318"
                    />
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                    <Checkbox checked={wslJoin} onCheckedChange={(v) => setWslJoin(Boolean(v))} />
                    <span>完成后自动加入工作空间</span>
                  </label>
                </>
              )}
            </div>
          )}

          {/* TAB 2: 远程 SSH */}
          {tab === "ssh" && (
            <div data-testid="add-form-ssh" className="space-y-3.5">
              {sshHosts.length > 0 && (
                <div className="space-y-1">
                  <span className="text-xs text-muted-foreground">~/.ssh/config 快速选择</span>
                  <div className="flex flex-wrap gap-1.5">
                    {sshHosts.slice(0, 8).map((host) => (
                      <button
                        key={host}
                        type="button"
                        onClick={() => {
                          setSshTarget(host);
                          if (!sshName.trim()) setSshName(host);
                        }}
                        className="cursor-pointer rounded-md border border-border bg-[var(--surface-sunken)] px-2 py-0.5 font-mono text-xs text-foreground transition-colors hover:bg-accent"
                      >
                        {host}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="add-ssh-target">SSH 主机（支持 ~/.ssh/config 别名或 user@host）</Label>
                <Input
                  id="add-ssh-target"
                  value={sshTarget}
                  onChange={(e) => setSshTarget(e.target.value)}
                  placeholder="ubuntu-dev 或 user@192.168.1.116"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="add-ssh-name">显示名称（可选）</Label>
                  <Input
                    id="add-ssh-name"
                    value={sshName}
                    onChange={(e) => setSshName(e.target.value)}
                    placeholder={sshTarget ? `SSH · ${sshTarget}` : "远端开发机"}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="add-ssh-port">远端端口</Label>
                  <Input
                    id="add-ssh-port"
                    value={sshPort}
                    onChange={(e) => setSshPort(e.target.value)}
                    placeholder="4318"
                  />
                </div>
              </div>

              <div className="space-y-2 pt-1">
                <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Checkbox
                    checked={sshUseTunnel}
                    onCheckedChange={(v) => setSshUseTunnel(Boolean(v))}
                  />
                  <span>使用独立 SSH 本地加密隧道（推荐，失败不回退裸地址）</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Checkbox
                    checked={sshJoin}
                    onCheckedChange={(v) => setSshJoin(Boolean(v))}
                  />
                  <span>完成后自动加入工作空间</span>
                </label>
              </div>

              <Collapsible open={sshAdvOpen} onOpenChange={setSshAdvOpen}>
                <CollapsibleTrigger className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
                  {sshAdvOpen ? (
                    <ChevronDown aria-hidden="true" className="size-3.5" />
                  ) : (
                    <ChevronRight aria-hidden="true" className="size-3.5" />
                  )}
                  <span>高级选项（旧节点迁移与出站共享）</span>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="mt-2.5 space-y-2.5 rounded-lg border border-border bg-[var(--surface-sunken)]/50 p-3">
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                      <Checkbox
                        checked={sshMigrateLegacy}
                        onCheckedChange={(v) => setSshMigrateLegacy(Boolean(v))}
                      />
                      <span>自动从旧 mgs node 无损迁移</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                      <Checkbox
                        checked={sshEnableExport}
                        onCheckedChange={(v) => setSshEnableExport(Boolean(v))}
                      />
                      <span>保留并启用共享到手机入口</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                      <Checkbox
                        checked={sshUseSshFwd}
                        onCheckedChange={(v) => setSshUseSshFwd(Boolean(v))}
                      />
                      <span>配置远端出站 SSH 转发</span>
                    </label>
                    {sshUseSshFwd && (
                      <div className="space-y-2 border-t border-border/70 pt-2">
                        <Input
                          size="sm"
                          value={sshFwdTarget}
                          onChange={(e) => setSshFwdTarget(e.target.value)}
                          placeholder="聚合入口 SSH 目标"
                        />
                        <div className="grid grid-cols-3 gap-2">
                          <Input
                            size="sm"
                            value={sshFwdRemoteHost}
                            onChange={(e) => setSshFwdRemoteHost(e.target.value)}
                            placeholder="127.0.0.1"
                          />
                          <Input
                            size="sm"
                            value={sshFwdRemotePort}
                            onChange={(e) => setSshFwdRemotePort(e.target.value)}
                            placeholder="4318"
                          />
                          <Input
                            size="sm"
                            value={sshFwdLocalPort}
                            onChange={(e) => setSshFwdLocalPort(e.target.value)}
                            placeholder="14318"
                          />
                        </div>
                      </div>
                    )}
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                      <Checkbox
                        checked={sshAllowInsecureLan}
                        onCheckedChange={(v) => setSshAllowInsecureLan(Boolean(v))}
                      />
                      <span>显式允许非回环明文局域网共享地址</span>
                    </label>
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            </div>
          )}

          {/* TAB 3: 手动地址 */}
          {tab === "manual" && (
            <div data-testid="add-form-manual" className="space-y-3.5">
              <div className="space-y-1.5">
                <Label htmlFor="add-manual-name">设备名称</Label>
                <Input
                  id="add-manual-name"
                  value={manualName}
                  onChange={(e) => setManualName(e.target.value)}
                  placeholder="例如：公司开发机"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="add-manual-url">服务地址</Label>
                <Input
                  id="add-manual-url"
                  value={manualUrl}
                  onChange={(e) => setManualUrl(e.target.value)}
                  placeholder="http://127.0.0.1:4318 或 https://hub.example.com"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="add-manual-password">访问密码（可选，保存在系统钥匙串）</Label>
                <Input
                  id="add-manual-password"
                  type="password"
                  autoComplete="new-password"
                  value={manualPassword}
                  onChange={(e) => setManualPassword(e.target.value)}
                  placeholder="本机回环可留空"
                />
              </div>

              <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-foreground">
                <Checkbox
                  checked={manualJoin}
                  onCheckedChange={(v) => setManualJoin(Boolean(v))}
                />
                <span>保存后加入工作空间</span>
              </label>
            </div>
          )}
        </DialogPanel>

        <DialogFooter>
          {tab === "local" && isWindows && (
            <Button
              size="sm"
              variant="default"
              loading={busy}
              data-testid="add-local-submit-btn"
              onClick={() => void handleLocalWindowsProvision()}
            >
              {envInfo?.localHubReachable ? "接入本机 Windows 服务" : "一键启动并接入本机 Windows"}
            </Button>
          )}

          {tab === "wsl" && (
            <>
              {isWindows && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  data-testid="add-wsl-offline-btn"
                  onClick={() => void handleWslOfflineConnect()}
                >
                  仅连接已有服务（离线）
                </Button>
              )}
              <Button
                size="sm"
                variant="default"
                loading={busy}
                data-testid="add-wsl-submit-btn"
                onClick={() => void handleWslMigrate()}
              >
                {isWindows ? "安装 / 从旧节点迁移 Runtime" : "部署并连接本机服务"}
              </Button>
            </>
          )}

          {tab === "ssh" && (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                data-testid="add-ssh-existing-btn"
                onClick={() => void handleSshConnectExisting()}
              >
                连接已有服务
              </Button>
              <Button
                size="sm"
                variant="default"
                loading={busy}
                data-testid="add-ssh-migrate-btn"
                onClick={() => void handleSshMigrate()}
              >
                安装 / 升级 Runtime
              </Button>
            </>
          )}

          {tab === "manual" && (
            <>
              <Button
                size="sm"
                variant="outline"
                loading={testingManual}
                disabled={busy}
                data-testid="add-manual-test-btn"
                onClick={() => void handleTestManual()}
              >
                测试连接
              </Button>
              <Button
                size="sm"
                variant="default"
                loading={busy}
                data-testid="add-manual-save-btn"
                onClick={() => void handleSaveManual()}
              >
                保存并连接
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
