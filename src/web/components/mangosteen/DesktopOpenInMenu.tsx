import { useCallback, useEffect, useState } from "react";
import { Check, ChevronDown, Code2, FolderOpen, Terminal } from "lucide-react";
import { Button } from "../ui/button.tsx";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu.tsx";
import {
  canOpenPathLocally,
  type DesktopEditorEnvironment,
  type DesktopInfo,
  getDesktopInfo,
  isDesktopApp,
  listDesktopEditors,
  openInDesktopEditor,
  openInDesktopTerminal,
  revealInDesktopFileManager,
  setDesktopNodeWslDistro,
  setDesktopPreferredEditor,
} from "../../lib/desktopBridge.ts";
import { useUiStore } from "../../stores/uiStore.ts";

interface DesktopOpenInMenuProps {
  path: string | null | undefined;
  nodeId?: string | null;
}

export function DesktopOpenInMenu({ path, nodeId }: DesktopOpenInMenuProps) {
  const desktop = isDesktopApp();
  const showToast = useUiStore((s) => s.showToast);
  const [env, setEnv] = useState<DesktopEditorEnvironment | null>(null);
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [open, setOpen] = useState(false);

  const loadEnv = useCallback(() => {
    if (!desktop) return;
    void listDesktopEditors().then((res) => {
      if (res) setEnv(res);
    });
  }, [desktop]);

  useEffect(() => {
    if (!desktop) return;
    void getDesktopInfo().then((next) => {
      if (next) setInfo(next);
    });
    loadEnv();
  }, [desktop, loadEnv]);

  if (!desktop || !path || !info) return null;

  const editors = env?.editors ?? [];
  const preferredId = env?.preferredEditor ?? editors[0]?.id ?? null;
  const preferredEditor = editors.find((e) => e.id === preferredId) ?? editors[0] ?? null;
  const effectiveNodeKey = nodeId?.trim() || "local";
  const mappedWslDistro = env?.nodeWslMap?.[effectiveNodeKey] ?? null;
  const wslDistros = env?.wslDistros ?? [];

  const canOpenDirect = canOpenPathLocally({
    hubUrl: info.activeHubUrl,
    platform: info.platform,
    nodeId,
    path,
    nodeWslMap: env?.nodeWslMap,
    profileKind: info.activeProfileKind,
    usesSshTunnel: info.activeProfileUsesSshTunnel,
    isLocalHub: info.activeProfileIsLocal,
  });
  const canConfigureWsl = info.platform === "windows" && path.startsWith("/") && wslDistros.length > 0;

  // Hide completely for remote paths that are neither local to this desktop nor mappable to local WSL.
  if (!canOpenDirect && !canConfigureWsl) return null;

  const handleOpenEditor = async (editorId?: string) => {
    try {
      if (editorId) {
        await setDesktopPreferredEditor(editorId);
      }
      const label = await openInDesktopEditor({
        path,
        editorId: editorId ?? preferredEditor?.id ?? null,
        nodeId: nodeId ?? null,
        wslDistro: mappedWslDistro,
      });
      if (label) {
        showToast(`已在 ${label} 中打开`, "success");
      }
      loadEnv();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleOpenTerminal = async () => {
    try {
      await openInDesktopTerminal(path, { nodeId: nodeId ?? null, wslDistro: mappedWslDistro });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleRevealFolder = async () => {
    try {
      await revealInDesktopFileManager(path, { nodeId: nodeId ?? null, wslDistro: mappedWslDistro });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleBindWsl = async (distro: string | null) => {
    try {
      await setDesktopNodeWslDistro(effectiveNodeKey, distro);
      loadEnv();
      showToast(distro ? `已绑定 WSL 发行版：${distro}` : "已清除 WSL 发行版绑定", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const buttonLabel = canOpenDirect
    ? (preferredEditor ? preferredEditor.label : "本地打开")
    : "WSL 映射";

  return (
    <Menu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) loadEnv();
      }}
    >
      <MenuTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="desktop-open-in-btn"
            aria-label={canOpenDirect ? `在 ${buttonLabel} 中打开` : "配置 WSL 路径映射"}
            title={canOpenDirect ? `打开：${path}` : "配置 WSL 发行版映射"}
            className="hidden sm:inline-flex gap-1 text-muted-foreground"
          >
            <Code2 aria-hidden="true" className="size-3.5" />
            <span>{buttonLabel}</span>
            <ChevronDown aria-hidden="true" className="size-3 opacity-70" />
          </Button>
        }
      />
      <MenuPopup align="end" sideOffset={6} className="min-w-56">
        {canOpenDirect && editors.length > 0 && (
          <>
            <MenuGroup>
              <MenuGroupLabel>代码编辑器</MenuGroupLabel>
              {editors.map((editor) => (
                <MenuItem
                  key={editor.id}
                  onClick={() => void handleOpenEditor(editor.id)}
                >
                  <Code2 aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  <span className="flex-1">{editor.label}</span>
                  {editor.id === preferredEditor?.id && (
                    <Check aria-hidden="true" className="size-3.5 text-brand" />
                  )}
                </MenuItem>
              ))}
            </MenuGroup>
            <MenuSeparator />
          </>
        )}

        {canOpenDirect && (
          <>
            <MenuItem onClick={() => void handleOpenTerminal()}>
              <Terminal aria-hidden="true" className="size-3.5 text-muted-foreground" />
              <span>在本地终端打开</span>
            </MenuItem>
            <MenuItem onClick={() => void handleRevealFolder()}>
              <FolderOpen aria-hidden="true" className="size-3.5 text-muted-foreground" />
              <span>在文件夹中显示</span>
            </MenuItem>
          </>
        )}

        {canConfigureWsl && (
          <>
            {canOpenDirect && <MenuSeparator />}
            <MenuGroup>
              <MenuGroupLabel>WSL 发行版映射（本机）</MenuGroupLabel>
              {wslDistros.map((distro) => (
                <MenuItem key={distro} onClick={() => void handleBindWsl(distro)}>
                  <span className="flex-1 font-mono text-xs">{distro}</span>
                  {mappedWslDistro === distro && (
                    <Check aria-hidden="true" className="size-3.5 text-brand" />
                  )}
                </MenuItem>
              ))}
              {mappedWslDistro && (
                <MenuItem onClick={() => void handleBindWsl(null)}>
                  <span className="flex-1 text-xs text-muted-foreground">清除 WSL 绑定</span>
                </MenuItem>
              )}
            </MenuGroup>
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}
