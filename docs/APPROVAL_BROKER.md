# 执行权限与沙箱

普通对话和自动修复使用 Full Access。Agent 从任务 worktree 启动，Mangosteen 不套系统沙箱，也不弹工具审批卡片。Worktree 隔离改动，不限制 Agent 对宿主机的访问。旧任务的权限设置不再生效。

| 操作 | 权限 |
|---|---|
| 普通对话、自动修复 | Full Access；各 Agent 自带的强制限制仍可能生效 |
| Plan | 项目源码、任务 worktree 和 Git 元数据只读；可在任务目录创建或更新 `plan.md` |
| 自动审查、手动 `/review` | 审查源码和 diff，不允许修改源码；无需人工审批 |

Plan 只使用一层 Mangosteen 系统沙箱（Linux `bwrap` 或 macOS `sandbox-exec`），包括续接会话和 CLI 降级。沙箱不可用时拒绝启动，不回退到 Full Access。Codex Review 使用原生只读沙箱，其他 Review 仍需要 Mangosteen 系统沙箱。

合入与创建 PR 仍是用户操作。Mangosteen 拒绝收到的 Git push 权限请求，并尽力阻止自动推送；这些措施并不能隔离拥有宿主凭据和网络访问权的进程。
