import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, KeyRound, Plug, Trash2 } from "lucide-react";
import type { GiteeEnvironmentStatus } from "../../../core/gitee.ts";
import { api } from "../../api.ts";
import { queryClient, qk, useProjectGiteeQuery } from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertDescription } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";

export interface ProjectGiteeDraft {
  repo: string;
  enterprise: string;
  defaultBaseBranch: string;
}

export function ProjectGiteeSettings({
  projectId,
  open,
  draft,
  onChangeDraft,
  onJumpToMcp,
}: {
  projectId: string | null;
  open: boolean;
  draft: ProjectGiteeDraft;
  onChangeDraft: (next: ProjectGiteeDraft) => void;
  onJumpToMcp?: () => void;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const { data: statusData, isLoading } = useProjectGiteeQuery(projectId, open);

  const [tokenInput, setTokenInput] = useState("");
  const [savingToken, setSavingToken] = useState(false);
  const [clearingToken, setClearingToken] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<GiteeEnvironmentStatus | null>(null);

  useEffect(() => {
    if (!open) return;
    setTokenInput("");
    setTestResult(null);
  }, [open, projectId]);

  const tokenSourceLabel = () => {
    switch (statusData?.tokenSource) {
      case "project":
        return { label: "项目独立令牌", variant: "success" as const };
      case "env":
        return { label: "Hub 环境变量", variant: "info" as const };
      case "override":
        return { label: "自定义覆写", variant: "info" as const };
      default:
        return { label: "未配置令牌", variant: "secondary" as const };
    }
  };

  const handleSaveToken = async () => {
    const clean = tokenInput.trim();
    if (!clean) {
      showToast("请先输入 Gitee 企业访问令牌", "warning");
      return;
    }
    setSavingToken(true);
    try {
      await api.setProjectGiteeToken(clean, projectId);
      setTokenInput("");
      setTestResult(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.projectGitee(projectId) }),
        queryClient.invalidateQueries({ queryKey: qk.projectMcp(projectId) }),
      ]);
      showToast("项目级 Gitee 令牌已安全保存（仅存本机私有目录）", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存令牌失败", "error");
    } finally {
      setSavingToken(false);
    }
  };

  const handleClearToken = async () => {
    setClearingToken(true);
    try {
      await api.clearProjectGiteeToken(projectId);
      setTestResult(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.projectGitee(projectId) }),
        queryClient.invalidateQueries({ queryKey: qk.projectMcp(projectId) }),
      ]);
      showToast("已清除项目独立 Gitee 令牌", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "清除令牌失败", "error");
    } finally {
      setClearingToken(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await api.testProjectGitee(
        {
          repo: draft.repo.trim(),
          enterprise: draft.enterprise.trim(),
          defaultBaseBranch: draft.defaultBaseBranch.trim(),
          ...(tokenInput.trim() ? { token: tokenInput.trim() } : {}),
        },
        projectId,
      );
      setTestResult(res.status);
      if (res.status.ready) {
        showToast(`Gitee 连接正常（@${res.status.account} · ${res.status.repo}）`, "success");
      } else {
        showToast(res.status.reason || "Gitee 连接检查未通过", "warning");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "测试连接失败", "error");
    } finally {
      setTesting(false);
    }
  };

  const badge = tokenSourceLabel();

  return (
    <div className="flex flex-col gap-4 text-xs" data-testid="project-pane-gitee">
      {/* Status & test bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">Gitee 企业集成</span>
          <Badge size="sm" variant={badge.variant} data-testid="project-gitee-token-source">
            {isLoading ? "检测中…" : badge.label}
          </Badge>
          {statusData?.detectedRepo && (
            <span className="truncate font-mono text-[11px] text-muted-foreground">
              origin: {statusData.detectedRepo}
            </span>
          )}
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="project-gitee-test-btn"
          loading={testing}
          onClick={() => void handleTest()}
        >
          测试连接
        </Button>
      </div>

      {testResult && (
        <Alert variant={testResult.ready ? "success" : "warning"} data-testid="project-gitee-test-result">
          {testResult.ready ? <CheckCircle2 aria-hidden="true" /> : <AlertTriangle aria-hidden="true" />}
          <AlertDescription className="text-foreground">
            {testResult.ready ? (
              <span>
                认证成功：<strong>@{testResult.account}</strong>
                {testResult.accountName && testResult.accountName !== testResult.account
                  ? `（${testResult.accountName}）`
                  : ""}
                ，可访问企业 <code className="font-mono">{testResult.enterprise}</code> 与仓库{" "}
                <code className="font-mono">{testResult.repo}</code>。
              </span>
            ) : (
              <span>{testResult.reason || "Gitee 连接校验未通过"}</span>
            )}
          </AlertDescription>
        </Alert>
      )}

      {/* Repository & enterprise config (saved via modal Save button) */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="gitee-repo" className="text-xs font-medium text-foreground">
            Gitee 仓库（owner/repo）
          </Label>
          <Input
            id="gitee-repo"
            size="sm"
            data-testid="project-gitee-repo"
            value={draft.repo}
            onChange={(e) => onChangeDraft({ ...draft, repo: e.target.value })}
            placeholder={statusData?.detectedRepo || "自动从 origin 识别，如 acme/backend"}
            className="font-mono text-xs"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="gitee-enterprise" className="text-xs font-medium text-foreground">
            企业空间标识
          </Label>
          <Input
            id="gitee-enterprise"
            size="sm"
            data-testid="project-gitee-enterprise"
            value={draft.enterprise}
            onChange={(e) => onChangeDraft({ ...draft, enterprise: e.target.value })}
            placeholder={statusData?.detectedEnterprise || "留空默认取仓库 owner"}
            className="font-mono text-xs"
          />
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="gitee-base-branch" className="text-xs font-medium text-foreground">
          PR 默认目标分支
        </Label>
        <Input
          id="gitee-base-branch"
          size="sm"
          data-testid="project-gitee-base-branch"
          value={draft.defaultBaseBranch}
          onChange={(e) => onChangeDraft({ ...draft, defaultBaseBranch: e.target.value })}
          placeholder={statusData?.detectedBaseBranch || "master"}
          className="max-w-xs font-mono text-xs"
        />
      </div>

      {/* Per-project Gitee token (stored in ~/.mangosteen-hub/secrets/gitee, 0600) */}
      <div className="flex flex-col gap-2.5 rounded-xl border border-border p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <KeyRound aria-hidden="true" className="size-3.5 text-muted-foreground" />
            <span>项目独立企业访问令牌</span>
          </div>
          {statusData?.projectTokenSet && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="project-gitee-clear-token-btn"
              loading={clearingToken}
              className="text-muted-foreground hover:text-destructive-foreground"
              onClick={() => void handleClearToken()}
            >
              <Trash2 aria-hidden="true" className="size-3" />
              <span>清除项目令牌</span>
            </Button>
          )}
        </div>
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          用于该项目的 Gitee PR 创建/同步以及关联的 Gitee MCP。令牌仅保存在本机 Hub 私有目录（权限 0600），
          <strong className="font-medium text-foreground">不会写入仓库文件</strong>，也不会暴露给 Agent 的 Shell 环境。
          {statusData?.envTokenSet ? " 未设置项目令牌时将自动回退到环境变量 GITEE_ENT_MCP_ACCESS_TOKEN。" : ""}
        </p>
        <div className="flex items-center gap-2">
          <Input
            id="gitee-project-token"
            type="password"
            size="sm"
            autoComplete="off"
            data-testid="project-gitee-token-input"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder={
              statusData?.projectTokenSet
                ? "已配置项目令牌（输入新值即可替换）"
                : "输入 Gitee 企业访问令牌（留空沿用环境变量）"
            }
            className="flex-1 font-mono text-xs"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="project-gitee-save-token-btn"
            disabled={!tokenInput.trim() || savingToken}
            loading={savingToken}
            onClick={() => void handleSaveToken()}
          >
            保存令牌
          </Button>
        </div>
      </div>

      {/* Shortcut to MCP tab */}
      {onJumpToMcp && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/50 px-3.5 py-2.5 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-2">
            <Plug aria-hidden="true" className="size-3.5 shrink-0" />
            <span>需要让 Agent 在对话中读取 Gitee 需求与评论？可在「MCP」分区一键启用 Gitee 企业版官方 MCP，自动复用上方令牌。</span>
          </div>
          <Button type="button" size="xs" variant="outline" data-testid="project-gitee-jump-mcp" onClick={onJumpToMcp}>
            前往 MCP 配置
          </Button>
        </div>
      )}
    </div>
  );
}
