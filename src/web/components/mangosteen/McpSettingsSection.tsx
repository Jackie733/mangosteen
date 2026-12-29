import { useState } from "react";
import {
  CheckCircle2,
  Pencil,
  Play,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import {
  type McpServerTestResult,
  type McpServerUpsertInput,
  type McpTransportType,
  type SanitizedMcpServer,
} from "../../../core/mcp_types.ts";
import { api } from "../../api.ts";
import { queryClient, qk, useHubMcpQuery, useProjectMcpQuery } from "../../queries.ts";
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
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import { Textarea } from "../ui/textarea.tsx";

interface KvPair {
  key: string;
  value: string;
}

interface EditorState {
  mode: "create" | "edit";
  id: string;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  command: string;
  originalCommand?: string;
  argsText: string;
  cwd: string;
  url: string;
  originalUrl?: string;
  existingEnvKeys: string[];
  removedEnvKeys: string[];
  newEnvPairs: KvPair[];
  existingHeaderKeys: string[];
  removedHeaderKeys: string[];
  newHeaderPairs: KvPair[];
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
  };
}

function editorFromServer(server: SanitizedMcpServer): EditorState {
  return {
    mode: "edit",
    id: server.id,
    name: server.name,
    transport: server.transport,
    enabled: server.enabled,
    command: server.command ?? "",
    originalCommand: server.command ?? "",
    argsText: server.args.join("\n"),
    cwd: server.cwd ?? "",
    url: server.url ?? "",
    originalUrl: server.url ?? "",
    existingEnvKeys: [...server.envKeys],
    removedEnvKeys: [],
    newEnvPairs: [],
    existingHeaderKeys: [...server.headerKeys],
    removedHeaderKeys: [],
    newHeaderPairs: [],
  };
}

function getOriginSafe(raw?: string): string | null {
  if (!raw?.trim()) return null;
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return null;
  }
}

function parseArgsText(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function McpSettingsSection({
  scope,
  projectId,
  nodeId,
  open,
}: {
  scope: "project" | "global";
  projectId?: string | null;
  nodeId?: string;
  open: boolean;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const projectQuery = useProjectMcpQuery(projectId ?? null, open && scope === "project");
  const globalQuery = useHubMcpQuery(nodeId, open && scope === "global");

  const servers = scope === "project" ? (projectQuery.data?.servers ?? []) : (globalQuery.data?.servers ?? []);
  const inheritedGlobalServers = scope === "project" ? (projectQuery.data?.globalServers ?? []) : [];
  const isLoading = scope === "project" ? projectQuery.isLoading : globalQuery.isLoading;

  const [editor, setEditor] = useState<EditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpServerTestResult>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SanitizedMcpServer | null>(null);

  const invalidate = async () => {
    if (scope === "project") {
      await queryClient.invalidateQueries({ queryKey: qk.projectMcp(projectId ?? null) });
    } else {
      await queryClient.invalidateQueries({ queryKey: qk.hubMcp(nodeId) });
    }
  };

  const create = async (payload: McpServerUpsertInput) => {
    if (scope === "project") {
      await api.createProjectMcp(payload, projectId ?? null);
    } else {
      await api.createHubMcp(payload, nodeId);
    }
    await invalidate();
  };

  const upsert = async (payload: McpServerUpsertInput) => {
    if (scope === "project") {
      await api.upsertProjectMcp(payload, projectId ?? null);
    } else {
      await api.upsertHubMcp(payload, nodeId);
    }
    await invalidate();
  };

  const remove = async (serverId: string) => {
    if (scope === "project") {
      await api.deleteProjectMcp(serverId, projectId ?? null);
    } else {
      await api.deleteHubMcp(serverId, nodeId);
    }
    await invalidate();
  };

  const runTest = async (serverId: string) => {
    setTestingId(serverId);
    try {
      const res =
        scope === "project"
          ? await api.testProjectMcp(serverId, projectId ?? null)
          : await api.testHubMcp(serverId, nodeId);
      setTestResults((prev) => ({ ...prev, [serverId]: res }));
      if (res.ok) {
        const toolText = res.tools ? `，发现 ${res.tools.length} 个工具` : "";
        showToast(`MCP「${serverId}」连接正常 (${res.latencyMs}ms${toolText})`, "success");
      } else {
        showToast(res.error || `MCP「${serverId}」测试失败`, "error");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "测试失败", "error");
    } finally {
      setTestingId(null);
    }
  };

  const handleToggleEnabled = async (server: SanitizedMcpServer, nextEnabled: boolean) => {
    setBusyId(server.id);
    try {
      await upsert({
        id: server.id,
        name: server.name,
        transport: server.transport,
        enabled: nextEnabled,
        ...(server.transport === "stdio"
          ? {
              command: server.command,
              args: server.args,
              ...(server.cwd ? { cwd: server.cwd } : {}),
            }
          : { url: server.url }),
      });
      showToast(`${server.name} 已${nextEnabled ? "启用" : "停用"}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "更新失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (server: SanitizedMcpServer) => {
    setBusyId(server.id);
    try {
      await remove(server.id);
      if (editor?.id === server.id) setEditor(null);
      showToast(`已移除 MCP「${server.name}」`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "删除失败", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveEditor = async () => {
    if (!editor) return;
    const cleanId = editor.id.trim().toLowerCase();
    const cleanName = editor.name.trim() || cleanId;
    if (!cleanId) {
      showToast("请填写 MCP Server ID", "warning");
      return;
    }

    const envMap: Record<string, string> = {};
    for (const pair of editor.newEnvPairs) {
      const k = pair.key.trim();
      if (k) envMap[k] = pair.value;
    }
    const headerMap: Record<string, string> = {};
    for (const pair of editor.newHeaderPairs) {
      const k = pair.key.trim();
      if (k) headerMap[k] = pair.value;
    }

    const payload: McpServerUpsertInput = {
      id: cleanId,
      name: cleanName,
      transport: editor.transport,
      enabled: editor.enabled,
      ...(editor.transport === "stdio"
        ? {
            command: editor.command.trim(),
            args: parseArgsText(editor.argsText),
            ...(editor.cwd.trim() ? { cwd: editor.cwd.trim() } : {}),
            ...(Object.keys(envMap).length > 0 ? { env: envMap } : {}),
            ...(editor.removedEnvKeys.length > 0 ? { removeEnvKeys: editor.removedEnvKeys } : {}),
          }
        : {
            url: editor.url.trim(),
            ...(Object.keys(headerMap).length > 0 ? { headers: headerMap } : {}),
            ...(editor.removedHeaderKeys.length > 0 ? { removeHeaderKeys: editor.removedHeaderKeys } : {}),
          }),
    };

    setSaving(true);
    try {
      if (editor.mode === "create") {
        await create(payload);
      } else {
        await upsert(payload);
      }
      setEditor(null);
      showToast(`已保存 MCP「${cleanName}」`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存 MCP 配置失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const projectServerIds = new Set(servers.map((s) => s.id));
  const visibleInheritedGlobals = inheritedGlobalServers.filter((g) => !projectServerIds.has(g.id));

  return (
    <div className="flex flex-col gap-3.5 text-xs" data-testid={scope === "project" ? "project-pane-mcp" : "global-pane-mcp"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {scope === "project"
            ? "仅对当前项目生效，密钥保存在本机私有目录，不写入仓库。"
            : "默认对本机所有项目生效，可在单项目中按 ID 覆盖。"}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="mcp-add-btn"
            onClick={() => setEditor(emptyEditor())}
          >
            <Plus aria-hidden="true" className="size-3" />
            <span>添加 MCP</span>
          </Button>
        </div>
      </div>

      {/* Inline editor */}
      {editor && (
        <div
          className="flex flex-col gap-3 rounded-xl border border-border bg-muted/30 p-3.5"
          data-testid="mcp-editor-form"
        >
          <div className="flex items-center justify-between">
            <span className="font-medium text-foreground">
              {editor.mode === "create" ? "新增 MCP Server" : `编辑 MCP：${editor.id}`}
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="关闭编辑器"
              onClick={() => setEditor(null)}
            >
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mcp-id" className="text-xs text-muted-foreground">
                ID
              </Label>
              <Input
                id="mcp-id"
                size="sm"
                data-testid="mcp-input-id"
                disabled={editor.mode === "edit"}
                value={editor.id}
                onChange={(e) => setEditor({ ...editor, id: e.target.value })}
                placeholder="如 gitee-ent"
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mcp-name" className="text-xs text-muted-foreground">
                显示名称
              </Label>
              <Input
                id="mcp-name"
                size="sm"
                data-testid="mcp-input-name"
                value={editor.name}
                onChange={(e) => setEditor({ ...editor, name: e.target.value })}
                placeholder="如 Gitee 企业版"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mcp-transport" className="text-xs text-muted-foreground">
                传输方式
              </Label>
              <SimpleSelect
                id="mcp-transport"
                size="sm"
                value={editor.transport}
                onValueChange={(v) => setEditor({ ...editor, transport: v as McpTransportType })}
                options={[
                  { value: "stdio", label: "stdio（本地进程）" },
                  { value: "http", label: "http（Streamable HTTP）" },
                ]}
              />
            </div>
          </div>

          {editor.transport === "stdio" ? (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-command" className="text-xs text-muted-foreground">
                    启动命令
                  </Label>
                  <Input
                    id="mcp-command"
                    size="sm"
                    data-testid="mcp-input-command"
                    value={editor.command}
                    onChange={(e) => setEditor({ ...editor, command: e.target.value })}
                    placeholder="如 npx 或 /usr/local/bin/mcp-server"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-cwd" className="text-xs text-muted-foreground">
                    工作目录（可选）
                  </Label>
                  <Input
                    id="mcp-cwd"
                    size="sm"
                    value={editor.cwd}
                    onChange={(e) => setEditor({ ...editor, cwd: e.target.value })}
                    placeholder="留空默认当前工作区"
                    className="font-mono text-xs"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mcp-args" className="text-xs text-muted-foreground">
                  参数（每行一个）
                </Label>
                <Textarea
                  id="mcp-args"
                  rows={3}
                  data-testid="mcp-input-args"
                  value={editor.argsText}
                  onChange={(e) => setEditor({ ...editor, argsText: e.target.value })}
                  placeholder={"-y\n@gitee/mcp-gitee-ent@latest\n--enabled-toolsets=..."}
                  className="font-mono text-xs"
                />
              </div>

              {/* Secret env pairs */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">环境变量</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setEditor({ ...editor, newEnvPairs: [...editor.newEnvPairs, { key: "", value: "" }] })
                    }
                  >
                    <Plus aria-hidden="true" className="size-3" />
                    <span>新增环境变量</span>
                  </Button>
                </div>
                {editor.existingEnvKeys.length > 0 && (
                  <div className="flex flex-col gap-1">
                    {editor.mode === "edit" &&
                      editor.originalCommand !== undefined &&
                      editor.originalCommand.trim() !== editor.command.trim() && (
                        <p className="text-xs text-[var(--status-warning-text)]">
                          修改启动命令将清除已存环境变量，如需保留请重新输入。
                        </p>
                      )}
                    <div className="flex flex-wrap gap-1.5">
                      {editor.existingEnvKeys
                        .filter((k) => !editor.removedEnvKeys.includes(k))
                        .map((k) => (
                          <Badge key={k} size="sm" variant="secondary" className="gap-1 font-mono">
                            <span>{k}=••••</span>
                            <button
                              type="button"
                              aria-label={`移除环境变量 ${k}`}
                              className="ml-0.5 text-muted-foreground hover:text-destructive-foreground"
                              onClick={() =>
                                setEditor({ ...editor, removedEnvKeys: [...editor.removedEnvKeys, k] })
                              }
                            >
                              <X aria-hidden="true" className="size-3" />
                            </button>
                          </Badge>
                        ))}
                    </div>
                  </div>
                )}
                {editor.newEnvPairs.map((pair, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <Input
                      size="sm"
                      aria-label={`环境变量名 ${idx + 1}`}
                      placeholder="KEY"
                      value={pair.key}
                      onChange={(e) => {
                        const next = [...editor.newEnvPairs];
                        next[idx] = { ...pair, key: e.target.value };
                        setEditor({ ...editor, newEnvPairs: next });
                      }}
                      className="w-40 font-mono text-xs"
                    />
                    <Input
                      size="sm"
                      type="password"
                      autoComplete="off"
                      aria-label={`环境变量值 ${idx + 1}`}
                      placeholder="值"
                      value={pair.value}
                      onChange={(e) => {
                        const next = [...editor.newEnvPairs];
                        next[idx] = { ...pair, value: e.target.value };
                        setEditor({ ...editor, newEnvPairs: next });
                      }}
                      className="flex-1 font-mono text-xs"
                    />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label="删除行"
                      onClick={() =>
                        setEditor({ ...editor, newEnvPairs: editor.newEnvPairs.filter((_, i) => i !== idx) })
                      }
                    >
                      <Trash2 aria-hidden="true" className="size-3" />
                    </Button>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mcp-url" className="text-xs text-muted-foreground">
                  Endpoint URL
                </Label>
                <Input
                  id="mcp-url"
                  size="sm"
                  data-testid="mcp-input-url"
                  value={editor.url}
                  onChange={(e) => setEditor({ ...editor, url: e.target.value })}
                  placeholder="https://example.com/mcp"
                  className="font-mono text-xs"
                />
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">HTTP 请求头</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setEditor({ ...editor, newHeaderPairs: [...editor.newHeaderPairs, { key: "", value: "" }] })
                    }
                  >
                    <Plus aria-hidden="true" className="size-3" />
                    <span>新增请求头</span>
                  </Button>
                </div>
                {editor.existingHeaderKeys.length > 0 && (
                  <div className="flex flex-col gap-1">
                    {editor.mode === "edit" &&
                      editor.originalUrl &&
                      getOriginSafe(editor.originalUrl) !== getOriginSafe(editor.url) && (
                        <p className="text-xs text-[var(--status-warning-text)]">
                          修改目标域名将清除已存请求头凭据，如需保留请重新输入。
                        </p>
                      )}
                    <div className="flex flex-wrap gap-1.5">
                      {editor.existingHeaderKeys
                        .filter((k) => !editor.removedHeaderKeys.includes(k))
                        .map((k) => (
                          <Badge key={k} size="sm" variant="secondary" className="gap-1 font-mono">
                            <span>{k}: ••••</span>
                            <button
                              type="button"
                              aria-label={`移除请求头 ${k}`}
                              className="ml-0.5 text-muted-foreground hover:text-destructive-foreground"
                              onClick={() =>
                                setEditor({ ...editor, removedHeaderKeys: [...editor.removedHeaderKeys, k] })
                              }
                            >
                              <X aria-hidden="true" className="size-3" />
                            </button>
                          </Badge>
                        ))}
                    </div>
                  </div>
                )}
                {editor.newHeaderPairs.map((pair, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <Input
                      size="sm"
                      aria-label={`请求头名 ${idx + 1}`}
                      placeholder="Authorization"
                      value={pair.key}
                      onChange={(e) => {
                        const next = [...editor.newHeaderPairs];
                        next[idx] = { ...pair, key: e.target.value };
                        setEditor({ ...editor, newHeaderPairs: next });
                      }}
                      className="w-40 font-mono text-xs"
                    />
                    <Input
                      size="sm"
                      type="password"
                      autoComplete="off"
                      aria-label={`请求头值 ${idx + 1}`}
                      placeholder="Bearer ..."
                      value={pair.value}
                      onChange={(e) => {
                        const next = [...editor.newHeaderPairs];
                        next[idx] = { ...pair, value: e.target.value };
                        setEditor({ ...editor, newHeaderPairs: next });
                      }}
                      className="flex-1 font-mono text-xs"
                    />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label="删除行"
                      onClick={() =>
                        setEditor({ ...editor, newHeaderPairs: editor.newHeaderPairs.filter((_, i) => i !== idx) })
                      }
                    >
                      <Trash2 aria-hidden="true" className="size-3" />
                    </Button>
                  </div>
                ))}
              </div>
            </>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button type="button" size="xs" variant="ghost" onClick={() => setEditor(null)}>
              取消
            </Button>
            <Button
              type="button"
              size="xs"
              data-testid="mcp-editor-save-btn"
              loading={saving}
              onClick={() => void handleSaveEditor()}
            >
              保存 MCP
            </Button>
          </div>
        </div>
      )}

      {/* Configured list */}
      {isLoading ? (
        <div className="py-6 text-center text-muted-foreground">加载中…</div>
      ) : servers.length === 0 && visibleInheritedGlobals.length === 0 ? (
        <Empty className="gap-2 rounded-xl bg-muted/60 px-4 py-7">
          <EmptyHeader className="gap-1">
            <EmptyTitle className="text-sm font-medium">尚未配置 MCP Server</EmptyTitle>
            <EmptyDescription className="text-xs">
              添加外部 MCP 工具（如 Gitee、GitHub、Figma、数据库等）后，将自动注入给所有底层 Agent。
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex flex-wrap justify-center gap-2">
            <Button type="button" size="xs" variant="outline" onClick={() => setEditor(emptyEditor())}>
              <Plus aria-hidden="true" className="size-3" />
              <span>添加 MCP</span>
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <div className="flex flex-col gap-2">
          {servers.map((server) => {
            const tr = testResults[server.id];
            return (
              <div
                key={server.id}
                data-testid={`mcp-item-${server.id}`}
                className="flex flex-col gap-2 rounded-xl border border-border p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{server.name}</span>
                    <Badge size="sm" variant="outline" className="font-mono">
                      {server.id}
                    </Badge>
                    <Badge size="sm" variant="secondary">
                      {server.transport}
                    </Badge>
                    {server.envKeys.length > 0 && (
                      <Badge size="sm" variant="secondary" className="tabular-nums">
                        {server.envKeys.length} 个环境变量
                      </Badge>
                    )}
                    {server.headerKeys.length > 0 && (
                      <Badge size="sm" variant="secondary" className="tabular-nums">
                        {server.headerKeys.length} 个请求头
                      </Badge>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Switch
                      aria-label={`启用 ${server.name}`}
                      checked={server.enabled}
                      disabled={busyId === server.id}
                      onCheckedChange={(next) => void handleToggleEnabled(server, next)}
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      title="测试连接"
                      data-testid={`mcp-test-${server.id}`}
                      loading={testingId === server.id}
                      onClick={() => void runTest(server.id)}
                    >
                      <Play aria-hidden="true" className="size-3" />
                      <span>测试</span>
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`编辑 ${server.name}`}
                      onClick={() => setEditor(editorFromServer(server))}
                    >
                      <Pencil aria-hidden="true" className="size-3" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`删除 ${server.name}`}
                      disabled={busyId === server.id}
                      className="text-muted-foreground hover:text-destructive-foreground"
                      onClick={() => setDeleteTarget(server)}
                    >
                      <Trash2 aria-hidden="true" className="size-3" />
                    </Button>
                  </div>
                </div>
                <div className="truncate font-mono text-xs text-muted-foreground">
                  {server.transport === "stdio"
                    ? `${server.command ?? ""} ${server.args.join(" ")}`.trim()
                    : server.url}
                </div>
                {tr && (
                  <div
                    role={tr.ok ? "status" : "alert"}
                    className={`flex flex-wrap items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs tabular-nums ${
                      tr.ok
                        ? "bg-[var(--status-success-soft)] text-[var(--status-success-text)]"
                        : "bg-[var(--status-danger-soft)] text-[var(--status-danger-text)]"
                    }`}
                  >
                    {tr.ok ? (
                      <>
                        <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0" />
                        <span>
                          已连通 ({tr.latencyMs}ms)
                          {tr.serverName ? ` · ${tr.serverName}` : ""}
                          {tr.tools ? ` · ${tr.tools.length} 个工具` : ""}
                        </span>
                        {tr.tools && tr.tools.length > 0 && (
                          <span className="truncate font-mono text-xs opacity-80">
                            ({tr.tools.slice(0, 6).join(", ")}
                            {tr.tools.length > 6 ? "…" : ""})
                          </span>
                        )}
                      </>
                    ) : (
                      <span>测试失败：{tr.error || "未知错误"}</span>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {visibleInheritedGlobals.length > 0 && (
            <div className="mt-1 flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">继承自全局 MCP</span>
              {visibleInheritedGlobals.map((server) => (
                <div
                  key={server.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-dashed border-border bg-muted/20 px-3 py-2"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{server.name}</span>
                    <Badge size="sm" variant="outline" className="font-mono">
                      {server.id}
                    </Badge>
                    <Badge size="sm" variant="secondary">
                      全局 · {server.enabled ? "已启用" : "已停用"}
                    </Badge>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setEditor({
                        ...editorFromServer(server),
                        mode: "create",
                        existingEnvKeys: [],
                        existingHeaderKeys: [],
                      })
                    }
                  >
                    项目级覆盖
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>移除 MCP「{deleteTarget?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              将同时清除该 MCP 在本机保存的凭据，无法恢复。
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
                await handleDelete(target);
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
