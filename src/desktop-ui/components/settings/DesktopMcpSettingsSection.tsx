import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Pencil, Play, Plug, Plus, Trash2, X } from "lucide-react";
import { Badge } from "../../../web/components/ui/badge.tsx";
import { Button } from "../../../web/components/ui/button.tsx";
import { Checkbox } from "../../../web/components/ui/checkbox.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../../web/components/ui/empty.tsx";
import { Input } from "../../../web/components/ui/input.tsx";
import { Label } from "../../../web/components/ui/label.tsx";
import { SimpleSelect } from "../../../web/components/ui/select.tsx";
import { Switch } from "../../../web/components/ui/switch.tsx";
import { desktopIpc, hasTauriIpc } from "../../ipc.ts";
import type { StatusTone } from "../../logic.ts";
import type {
  HubProfileView,
  SanitizedDesktopMcpServer,
  WorkspaceSourceSnapshot,
} from "../../types.ts";

interface KvPair {
  key: string;
  value: string;
}

interface EditorState {
  mode: "create" | "edit";
  id: string;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  command: string;
  argsText: string;
  cwd: string;
  url: string;
  existingEnvKeys: string[];
  removedEnvKeys: string[];
  newEnvPairs: KvPair[];
  existingHeaderKeys: string[];
  removedHeaderKeys: string[];
  newHeaderPairs: KvPair[];
  allDevices: boolean;
  targetProfileIds: string[];
}

function emptyEditor(): EditorState {
  return {
    mode: "create",
    id: "",
    name: "",
    transport: "stdio",
    enabled: true,
    command: "",
    argsText: "",
    cwd: "",
    url: "",
    existingEnvKeys: [],
    removedEnvKeys: [],
    newEnvPairs: [],
    existingHeaderKeys: [],
    removedHeaderKeys: [],
    newHeaderPairs: [],
    allDevices: true,
    targetProfileIds: [],
  };
}

function editorFromServer(server: SanitizedDesktopMcpServer): EditorState {
  return {
    mode: "edit",
    id: server.id,
    name: server.name,
    transport: server.transport,
    enabled: server.enabled,
    command: server.command ?? "",
    argsText: server.args.join("\n"),
    cwd: server.cwd ?? "",
    url: server.url ?? "",
    existingEnvKeys: [...server.envKeys],
    removedEnvKeys: [],
    newEnvPairs: [],
    existingHeaderKeys: [...server.headerKeys],
    removedHeaderKeys: [],
    newHeaderPairs: [],
    allDevices:
      server.scope === "selected" ? false : server.targetProfileIds.length === 0,
    targetProfileIds: [...server.targetProfileIds],
  };
}

export function DesktopMcpSettingsSection({
  profiles,
  sources,
  onFeedback,
}: {
  profiles: HubProfileView[];
  sources: WorkspaceSourceSnapshot[];
  onFeedback: (text: string, tone: StatusTone) => void;
}) {
  const [servers, setServers] = useState<SanitizedDesktopMcpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; detail: string }>
  >({});

  const onlineSources = useMemo(
    () => sources.filter((s) => s.status === "online" && !s.stale),
    [sources],
  );
  const profileNameMap = useMemo(
    () => new Map(profiles.map((p) => [p.id, p.name])),
    [profiles],
  );

  const onFeedbackRef = useRef(onFeedback);
  onFeedbackRef.current = onFeedback;

  const loadServers = useCallback(async () => {
    if (!hasTauriIpc()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await desktopIpc.listMcpServers();
      setServers(res.servers ?? []);
    } catch (err) {
      onFeedbackRef.current(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadServers();
  }, [loadServers]);

  const summarizeSync = (
    sync?: { syncedCount: number; failedProfiles: string[] } | null,
    baseText = "已保存 MCP 配置",
  ) => {
    if (!sync) {
      onFeedback(baseText, "ok");
      return;
    }
    if (sync.failedProfiles.length > 0) {
      onFeedback(
        `${baseText}（已同步 ${sync.syncedCount} 台在线设备，以下设备同步失败：${sync.failedProfiles.join("、")}）`,
        "warn",
      );
    } else if (sync.syncedCount > 0) {
      onFeedback(`${baseText}，已自动同步至 ${sync.syncedCount} 台在线设备。`, "ok");
    } else {
      onFeedback(`${baseText}，设备上线后将自动同步。`, "ok");
    }
  };

  const handleSaveEditor = async () => {
    if (!editor) return;
    if (!editor.allDevices && editor.targetProfileIds.length === 0) {
      onFeedback("选择「仅指定设备」时请至少勾选一台设备，或切换为「全部设备」。", "warn");
      return;
    }
    const env: Record<string, string> = {};
    for (const pair of editor.newEnvPairs) {
      if (pair.key.trim()) env[pair.key.trim()] = pair.value;
    }
    const headers: Record<string, string> = {};
    for (const pair of editor.newHeaderPairs) {
      if (pair.key.trim()) headers[pair.key.trim()] = pair.value;
    }
    const args = editor.argsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    setSaving(true);
    try {
      const res = await desktopIpc.upsertMcpServer({
        id: editor.id.trim(),
        name: editor.name.trim(),
        transport: editor.transport,
        enabled: editor.enabled,
        ...(editor.transport === "stdio"
          ? {
              command: editor.command.trim(),
              args,
              cwd: editor.cwd.trim() || null,
              env,
              removeEnvKeys: editor.removedEnvKeys,
            }
          : {
              url: editor.url.trim(),
              headers,
              removeHeaderKeys: editor.removedHeaderKeys,
            }),
        scope: editor.allDevices ? "all" : "selected",
        targetProfileIds: editor.allDevices ? [] : editor.targetProfileIds,
      });
      setServers(res.servers);
      setEditor(null);
      summarizeSync(res.sync, `已保存 MCP「${editor.name.trim() || editor.id.trim()}」`);
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (server: SanitizedDesktopMcpServer, nextEnabled: boolean) => {
    try {
      const res = await desktopIpc.upsertMcpServer({
        id: server.id,
        name: server.name,
        transport: server.transport,
        enabled: nextEnabled,
        command: server.command ?? null,
        args: server.args,
        cwd: server.cwd ?? null,
        url: server.url ?? null,
        scope:
          server.scope === "selected" || server.targetProfileIds.length > 0
            ? "selected"
            : "all",
        targetProfileIds: server.targetProfileIds,
      });
      setServers(res.servers);
      summarizeSync(res.sync, `${nextEnabled ? "已启用" : "已停用"} MCP「${server.name}」`);
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handleDelete = async (server: SanitizedDesktopMcpServer) => {
    try {
      const res = await desktopIpc.deleteMcpServer(server.id);
      setServers(res.servers);
      if (editor?.id === server.id) setEditor(null);
      summarizeSync(res.sync, `已删除 MCP「${server.name}」`);
    } catch (err) {
      onFeedback(err instanceof Error ? err.message : String(err), "err");
    }
  };

  const handleTest = async (server: SanitizedDesktopMcpServer) => {
    const candidate =
      onlineSources.find(
        (s) =>
          server.targetProfileIds.length === 0 ||
          server.targetProfileIds.includes(s.profileId),
      ) ?? null;
    if (!candidate) {
      onFeedback("暂无匹配的在线设备可用于测试该 MCP 连通性。", "warn");
      return;
    }
    setTestingId(server.id);
    try {
      const res = await desktopIpc.testMcpServer(server.id, candidate.profileId);
      const detail = res.ok
        ? `在「${candidate.name}」连接成功${typeof res.toolsCount === "number" ? `（${res.toolsCount} 工具）` : ""}${typeof res.latencyMs === "number" ? ` · ${res.latencyMs}ms` : ""}`
        : res.error || "连接测试失败";
      setTestResults((prev) => ({ ...prev, [server.id]: { ok: Boolean(res.ok), detail } }));
      onFeedback(detail, res.ok ? "ok" : "err");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      setTestResults((prev) => ({ ...prev, [server.id]: { ok: false, detail } }));
      onFeedback(detail, "err");
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div data-testid="settings-section-mcp" className="space-y-5">
      <div className="flex items-start justify-between gap-4 border-b border-border/70 pb-3.5">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-foreground">MCP</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            统一管理全局 MCP Server 清单，保存后自动同步至在线设备（支持按需限定生效设备）。
          </p>
        </div>
        {!editor && (
          <Button
            size="sm"
            variant="default"
            data-testid="desktop-mcp-add-btn"
            onClick={() => setEditor(emptyEditor())}
          >
            <Plus aria-hidden="true" className="size-3.5" />
            <span>添加 MCP</span>
          </Button>
        )}
      </div>

      {/* Inline Add / Edit Form */}
      {editor && (
        <div
          data-testid="desktop-mcp-editor"
          className="space-y-4 rounded-xl border border-border bg-[var(--surface-sunken)]/45 p-4"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-medium text-foreground">
              {editor.mode === "create" ? "新增全局 MCP Server" : `编辑 ${editor.name}`}
            </h3>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="取消编辑"
              onClick={() => setEditor(null)}
            >
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="mcp-id" className="text-xs text-muted-foreground">
                唯一 ID（小写字母/数字/-/_）
              </Label>
              <Input
                id="mcp-id"
                data-testid="desktop-mcp-id-input"
                size="sm"
                disabled={editor.mode === "edit"}
                value={editor.id}
                onChange={(e) => setEditor((p) => (p ? { ...p, id: e.target.value } : p))}
                placeholder="如 github / context7"
                className="font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="mcp-name" className="text-xs text-muted-foreground">
                显示名称
              </Label>
              <Input
                id="mcp-name"
                data-testid="desktop-mcp-name-input"
                size="sm"
                value={editor.name}
                onChange={(e) => setEditor((p) => (p ? { ...p, name: e.target.value } : p))}
                placeholder="如 GitHub MCP"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="mcp-transport" className="text-xs text-muted-foreground">
                传输方式
              </Label>
              <SimpleSelect
                id="mcp-transport"
                size="sm"
                value={editor.transport}
                onValueChange={(v) =>
                  setEditor((p) =>
                    p ? { ...p, transport: v === "http" ? "http" : "stdio" } : p,
                  )
                }
                options={[
                  { value: "stdio", label: "stdio（本地命令）" },
                  { value: "http", label: "http（远程 URL）" },
                ]}
              />
            </div>
            <div className="flex items-end justify-between rounded-lg border border-border/70 bg-[var(--surface-paper)] px-3 py-2">
              <Label htmlFor="mcp-enabled" className="cursor-pointer text-xs font-medium">
                启用该 MCP Server
              </Label>
              <Switch
                id="mcp-enabled"
                size="sm"
                checked={editor.enabled}
                onCheckedChange={(v) =>
                  setEditor((p) => (p ? { ...p, enabled: Boolean(v) } : p))
                }
              />
            </div>
          </div>

          {editor.transport === "stdio" ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="mcp-command" className="text-xs text-muted-foreground">
                    启动命令
                  </Label>
                  <Input
                    id="mcp-command"
                    data-testid="desktop-mcp-command-input"
                    size="sm"
                    value={editor.command}
                    onChange={(e) =>
                      setEditor((p) => (p ? { ...p, command: e.target.value } : p))
                    }
                    placeholder="npx"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="mcp-cwd" className="text-xs text-muted-foreground">
                    工作目录（可选）
                  </Label>
                  <Input
                    id="mcp-cwd"
                    size="sm"
                    value={editor.cwd}
                    onChange={(e) => setEditor((p) => (p ? { ...p, cwd: e.target.value } : p))}
                    placeholder="留空默认当前目录"
                    className="font-mono text-xs"
                  />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="mcp-args" className="text-xs text-muted-foreground">
                  命令参数（每行一个参数）
                </Label>
                <textarea
                  id="mcp-args"
                  rows={2}
                  value={editor.argsText}
                  onChange={(e) =>
                    setEditor((p) => (p ? { ...p, argsText: e.target.value } : p))
                  }
                  placeholder={"-y\n@modelcontextprotocol/server-github"}
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>

              {/* Secret-preserving Env Vars */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-muted-foreground">环境变量（密钥不回显）</span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setEditor((p) =>
                        p ? { ...p, newEnvPairs: [...p.newEnvPairs, { key: "", value: "" }] } : p,
                      )
                    }
                  >
                    <Plus aria-hidden="true" className="size-3" />
                    <span>添加变量</span>
                  </Button>
                </div>
                {editor.existingEnvKeys.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {editor.existingEnvKeys
                      .filter((k) => !editor.removedEnvKeys.includes(k))
                      .map((k) => (
                        <Badge key={k} size="sm" variant="secondary" className="gap-1 font-mono">
                          <span>{k}=••••</span>
                          <button
                            type="button"
                            aria-label={`移除环境变量 ${k}`}
                            onClick={() =>
                              setEditor((p) =>
                                p ? { ...p, removedEnvKeys: [...p.removedEnvKeys, k] } : p,
                              )
                            }
                            className="cursor-pointer opacity-70 hover:opacity-100"
                          >
                            <X aria-hidden="true" className="size-3" />
                          </button>
                        </Badge>
                      ))}
                  </div>
                )}
                {editor.newEnvPairs.map((pair, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <Input
                      size="sm"
                      placeholder="KEY"
                      value={pair.key}
                      onChange={(e) =>
                        setEditor((p) => {
                          if (!p) return p;
                          const next = [...p.newEnvPairs];
                          next[idx] = { ...next[idx]!, key: e.target.value };
                          return { ...p, newEnvPairs: next };
                        })
                      }
                      className="w-40 font-mono text-xs"
                    />
                    <Input
                      size="sm"
                      type="password"
                      placeholder="VALUE"
                      value={pair.value}
                      onChange={(e) =>
                        setEditor((p) => {
                          if (!p) return p;
                          const next = [...p.newEnvPairs];
                          next[idx] = { ...next[idx]!, value: e.target.value };
                          return { ...p, newEnvPairs: next };
                        })
                      }
                      className="flex-1 font-mono text-xs"
                    />
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      onClick={() =>
                        setEditor((p) =>
                          p
                            ? {
                                ...p,
                                newEnvPairs: p.newEnvPairs.filter((_, i) => i !== idx),
                              }
                            : p,
                        )
                      }
                    >
                      <X aria-hidden="true" className="size-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="mcp-url" className="text-xs text-muted-foreground">
                  MCP HTTP URL
                </Label>
                <Input
                  id="mcp-url"
                  data-testid="desktop-mcp-url-input"
                  size="sm"
                  value={editor.url}
                  onChange={(e) => setEditor((p) => (p ? { ...p, url: e.target.value } : p))}
                  placeholder="https://mcp.example.com/sse"
                  className="font-mono text-xs"
                />
              </div>

              {/* Secret-preserving Headers */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-muted-foreground">请求头（值不回显）</span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setEditor((p) =>
                        p
                          ? {
                              ...p,
                              newHeaderPairs: [...p.newHeaderPairs, { key: "", value: "" }],
                            }
                          : p,
                      )
                    }
                  >
                    <Plus aria-hidden="true" className="size-3" />
                    <span>添加请求头</span>
                  </Button>
                </div>
                {editor.existingHeaderKeys.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {editor.existingHeaderKeys
                      .filter((k) => !editor.removedHeaderKeys.includes(k))
                      .map((k) => (
                        <Badge key={k} size="sm" variant="secondary" className="gap-1 font-mono">
                          <span>{k}: ••••</span>
                          <button
                            type="button"
                            aria-label={`移除请求头 ${k}`}
                            onClick={() =>
                              setEditor((p) =>
                                p
                                  ? { ...p, removedHeaderKeys: [...p.removedHeaderKeys, k] }
                                  : p,
                              )
                            }
                            className="cursor-pointer opacity-70 hover:opacity-100"
                          >
                            <X aria-hidden="true" className="size-3" />
                          </button>
                        </Badge>
                      ))}
                  </div>
                )}
                {editor.newHeaderPairs.map((pair, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <Input
                      size="sm"
                      placeholder="Authorization"
                      value={pair.key}
                      onChange={(e) =>
                        setEditor((p) => {
                          if (!p) return p;
                          const next = [...p.newHeaderPairs];
                          next[idx] = { ...next[idx]!, key: e.target.value };
                          return { ...p, newHeaderPairs: next };
                        })
                      }
                      className="w-40 font-mono text-xs"
                    />
                    <Input
                      size="sm"
                      type="password"
                      placeholder="Bearer ..."
                      value={pair.value}
                      onChange={(e) =>
                        setEditor((p) => {
                          if (!p) return p;
                          const next = [...p.newHeaderPairs];
                          next[idx] = { ...next[idx]!, value: e.target.value };
                          return { ...p, newHeaderPairs: next };
                        })
                      }
                      className="flex-1 font-mono text-xs"
                    />
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      onClick={() =>
                        setEditor((p) =>
                          p
                            ? {
                                ...p,
                                newHeaderPairs: p.newHeaderPairs.filter((_, i) => i !== idx),
                              }
                            : p,
                        )
                      }
                    >
                      <X aria-hidden="true" className="size-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Optional Device Scope (only shown when > 1 device exists) */}
          {profiles.length > 1 && (
            <div className="space-y-2 border-t border-border/70 pt-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-foreground">生效设备范围</span>
                <div className="flex items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() =>
                      setEditor((p) => (p ? { ...p, allDevices: true, targetProfileIds: [] } : p))
                    }
                    className={`cursor-pointer rounded-md px-2 py-1 ${editor.allDevices ? "bg-brand-soft font-medium text-brand" : "text-muted-foreground hover:text-foreground"}`}
                  >
                    全部设备
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditor((p) => (p ? { ...p, allDevices: false } : p))}
                    className={`cursor-pointer rounded-md px-2 py-1 ${!editor.allDevices ? "bg-brand-soft font-medium text-brand" : "text-muted-foreground hover:text-foreground"}`}
                  >
                    仅指定设备
                  </button>
                </div>
              </div>
              {!editor.allDevices && (
                <div className="flex flex-wrap gap-3">
                  {profiles.map((p) => {
                    const checked = editor.targetProfileIds.includes(p.id);
                    return (
                      <Label
                        key={p.id}
                        className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-normal"
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(next) =>
                            setEditor((prev) => {
                              if (!prev) return prev;
                              const set = new Set(prev.targetProfileIds);
                              if (next) set.add(p.id);
                              else set.delete(p.id);
                              return { ...prev, targetProfileIds: Array.from(set) };
                            })
                          }
                        />
                        <span>{p.name}</span>
                      </Label>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setEditor(null)}>
              取消
            </Button>
            <Button
              size="sm"
              variant="default"
              loading={saving}
              data-testid="desktop-mcp-save-btn"
              onClick={() => void handleSaveEditor()}
            >
              保存并同步
            </Button>
          </div>
        </div>
      )}

      {/* Server List */}
      {loading ? (
        <div className="py-8 text-center text-xs text-muted-foreground">正在加载全局 MCP 清单…</div>
      ) : servers.length === 0 ? (
        <Empty className="rounded-xl border border-dashed border-border py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Plug aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>尚未配置全局 MCP Server</EmptyTitle>
            <EmptyDescription>
              在这里添加一次后，所有已连接的设备都会自动同步并使用这些工具能力。
            </EmptyDescription>
          </EmptyHeader>
          {!editor && (
            <EmptyContent>
              <Button size="sm" variant="default" onClick={() => setEditor(emptyEditor())}>
                <Plus aria-hidden="true" className="size-3.5" />
                <span>添加 MCP</span>
              </Button>
            </EmptyContent>
          )}
        </Empty>
      ) : (
        <div
          data-testid="desktop-mcp-list"
          className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-[var(--surface-paper)]"
        >
          {servers.map((srv) => {
            const testRes = testResults[srv.id];
            const scopeLabel =
              srv.targetProfileIds.length === 0
                ? "全部设备"
                : srv.targetProfileIds.map((id) => profileNameMap.get(id) ?? id).join("、");
            return (
              <div key={srv.id} data-testid={`desktop-mcp-row-${srv.id}`} className="px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {srv.name}
                      </span>
                      <Badge size="sm" variant="outline" className="font-mono text-[11px]">
                        {srv.id}
                      </Badge>
                      <Badge size="sm" variant="secondary" className="text-[11px]">
                        {srv.transport}
                      </Badge>
                      {profiles.length > 1 && (
                        <span className="text-[11px] text-muted-foreground">{scopeLabel}</span>
                      )}
                    </div>
                    <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                      {srv.transport === "stdio"
                        ? [srv.command, ...srv.args].filter(Boolean).join(" ")
                        : srv.url}
                    </p>
                    {testRes && (
                      <p
                        className={`mt-1 inline-flex items-center gap-1 text-xs ${testRes.ok ? "text-[var(--status-success-text)]" : "text-[var(--status-danger-text)]"}`}
                      >
                        {testRes.ok && <CheckCircle2 aria-hidden="true" className="size-3" />}
                        <span>{testRes.detail}</span>
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      title="测试连通性"
                      aria-label={`测试 ${srv.name}`}
                      disabled={testingId !== null || onlineSources.length === 0}
                      loading={testingId === srv.id}
                      onClick={() => void handleTest(srv)}
                    >
                      <Play aria-hidden="true" className="size-3.5" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      title="编辑"
                      aria-label={`编辑 ${srv.name}`}
                      onClick={() => setEditor(editorFromServer(srv))}
                    >
                      <Pencil aria-hidden="true" className="size-3.5" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      title="删除"
                      aria-label={`删除 ${srv.name}`}
                      data-testid={`desktop-mcp-delete-${srv.id}`}
                      onClick={() => void handleDelete(srv)}
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                    </Button>
                    <Switch
                      size="sm"
                      checked={srv.enabled}
                      aria-label={`切换启用 ${srv.name}`}
                      onCheckedChange={(v) => void handleToggleEnabled(srv, Boolean(v))}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
