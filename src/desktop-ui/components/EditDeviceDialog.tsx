import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Alert, AlertTitle } from "../../web/components/ui/alert.tsx";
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
import { shortId, type StatusTone } from "../logic.ts";
import type { HubProbeResult, HubProfileView } from "../types.ts";

export interface EditDeviceDialogProps {
  profile: HubProfileView | null;
  busy: boolean;
  onClose: () => void;
  onTestHub: (args: {
    url: string;
    profileId: string;
    password: string | null;
  }) => Promise<HubProbeResult>;
  onSaveProfile: (input: {
    profile: HubProfileView;
    name: string;
    url: string;
    password: string | null;
    includeInWorkspace: boolean;
  }) => Promise<void>;
}

export function EditDeviceDialog({
  profile,
  busy,
  onClose,
  onTestHub,
  onSaveProfile,
}: EditDeviceDialogProps) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [password, setPassword] = useState("");
  const [includeInWorkspace, setIncludeInWorkspace] = useState(true);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: StatusTone } | null>(null);

  useEffect(() => {
    if (!profile) return;
    setName(profile.name);
    setUrl(profile.url);
    setPassword("");
    setIncludeInWorkspace(profile.includeInWorkspace);
    setNotice(null);
  }, [profile]);

  const urlChanged =
    Boolean(profile) &&
    url.trim().replace(/\/+$/, "") !== (profile?.url || "").trim().replace(/\/+$/, "");

  const handleOpenChange = (open: boolean) => {
    if (!open && !busy) {
      setPassword("");
      setNotice(null);
      onClose();
    }
  };

  const handleTest = async () => {
    if (!profile) return;
    const cleanUrl = url.trim();
    if (!cleanUrl) {
      setNotice({ text: "请先填写服务地址。", tone: "warn" });
      return;
    }
    setTesting(true);
    setNotice(null);
    try {
      const res = await onTestHub({
        url: cleanUrl,
        profileId: profile.id,
        password: password || null,
      });
      if (!res.reachable) {
        setNotice({ text: res.error || "无法连接到该服务地址。", tone: "err" });
      } else if (!res.authenticated) {
        setNotice({ text: res.error || "需要正确的访问密码。", tone: "warn" });
      } else if (res.identityMismatch) {
        setNotice({ text: "检测到 runtimeId 与已绑定身份不一致，请在列表中显式重新绑定。", tone: "err" });
      } else {
        setNotice({
          text: `连接正常${res.hubVersion ? `（v${res.hubVersion}）` : ""}${res.runtimeId ? ` · ${shortId(res.runtimeId)}` : ""}`,
          tone: "ok",
        });
      }
    } catch (err) {
      setNotice({ text: String(err), tone: "err" });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (!profile) return;
    const cleanName = name.trim();
    const cleanUrl = url.trim();
    if (!cleanName || !cleanUrl) {
      setNotice({ text: "请填写完整的名称和服务地址。", tone: "warn" });
      return;
    }
    setNotice(null);
    try {
      await onSaveProfile({
        profile,
        name: cleanName,
        url: cleanUrl,
        password: password || null,
        includeInWorkspace,
      });
      setPassword("");
      onClose();
    } catch (err) {
      setNotice({ text: String(err), tone: "err" });
    }
  };

  return (
    <Dialog open={Boolean(profile)} onOpenChange={handleOpenChange}>
      <DialogPopup data-testid="edit-device-dialog" className="max-w-md">
        <DialogHeader>
          <DialogTitle>编辑「{profile?.name}」</DialogTitle>
          <DialogDescription>更新显示名称、服务地址或访问密码。</DialogDescription>
        </DialogHeader>

        <DialogPanel className="space-y-3.5">
          {notice && (
            <Alert
              variant={
                notice.tone === "err"
                  ? "error"
                  : notice.tone === "warn"
                    ? "warning"
                    : notice.tone === "ok"
                      ? "success"
                      : "info"
              }
            >
              {notice.tone !== "ok" && <AlertTriangle aria-hidden="true" />}
              <AlertTitle className="text-xs">{notice.text}</AlertTitle>
            </Alert>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="edit-profile-name">设备名称</Label>
            <Input
              id="edit-profile-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="edit-profile-url">服务地址</Label>
            <Input
              id="edit-profile-url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="edit-profile-password">
              {urlChanged
                ? "访问密码（地址已变更，不会沿用旧密码）"
                : profile?.hasPassword
                  ? "访问密码（已保存在钥匙串，留空则不修改）"
                  : "访问密码（可选）"}
            </Label>
            <Input
              id="edit-profile-password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={profile?.hasPassword ? "留空保持原密码不变" : "本机回环可留空"}
            />
          </div>

          <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-foreground">
            <Checkbox
              checked={includeInWorkspace}
              onCheckedChange={(v) => setIncludeInWorkspace(Boolean(v))}
            />
            <span>加入工作空间</span>
          </label>
        </DialogPanel>

        <DialogFooter>
          <Button
            size="sm"
            variant="outline"
            loading={testing}
            disabled={busy}
            onClick={() => void handleTest()}
          >
            测试连接
          </Button>
          <Button
            size="sm"
            variant="default"
            loading={busy}
            data-testid="edit-profile-save-btn"
            onClick={() => void handleSave()}
          >
            保存更改
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
