# 执行权限与沙箱（本地高信任控制面）

Mangosteen 定位为**个人 / 可信内网本地开发机控制面**，不通过脆弱的宿主 OS 沙箱黑魔法（`bwrap` / `sandbox-exec` / `systemd-run`）阉割开发者本机环境，而是充分释放 Agent CLI 与大模型的原生协议能力：

- **默认（本地高信任模式）**：普通对话（`Auto`）、Checks、沙箱预览与内置终端保留完整宿主工具链、认证代理与 MCP 生态；`env_sanitizer.ts` 仅通过最小黑名单剥离 Mangosteen Hub 自身内部控制密钥并补充回环 `NO_PROXY`。Worktree 提供 Git 分支与工作目录隔离。
- **Plan 模式**：业务源码与 Git 元数据保持只读。Codex 在同线程内通过原生 `collaborationMode: "plan"` + per-turn `readOnly` 沙箱执行（支持与 `Auto` 热切不重启进程），并经由原生 `developerInstructions` 传递角色指令；ACP / AGY 切换至原生 `plan` 模式并通过 `_meta.antigravity.systemPrompt.append` 注入角色指令，同时以引号感知的 `approval_policy` 只读命令策略阻止源码与文件系统写入。Plan 轮产出的结构化 Markdown 方案由 Hub 自动落盘至任务目录 `plan.md`。
- **代码审查（`/review`）与交付总结**：Codex 使用原生 `readOnly` 沙箱；ACP / AGY 使用只读模式与引号感知只读命令策略，允许安全执行 `rg` / `git diff` / 测试与类型检查命令，同时拒绝重定向写盘、配置注入与破坏性命令。

| 操作 | 本地高信任控制面行为 |
|---|---|
| 普通对话（`Auto`） | Full Access；保留宿主工具链与生态；最小黑名单环境变量 |
| `Plan` | Codex 原生 `collaborationMode: "plan"` + per-turn `readOnly` / ACP 原生 `plan` 模式 + 引号感知只读审批策略；Hub 自动持久化 `plan.md` |
| `/review` / 交付总结 | Codex 原生 `readOnly` / ACP 只读模式与引号感知只读命令策略 |
| Checks / Preview | 宿主 `bash -lc` 直接执行；Preview 严格校验目标端口归属当前任务进程组（`-pgid`）且仅在 `running` 态放通，防止本地 SSRF |

> 安全边界提示：Mangosteen 面向单用户或可信团队开发机，本机进程共享同一操作系统用户权限（`~/.mangosteen-hub/` 下凭证文件采用 `0600` 权限且不经环境变量注入子进程）。如需在多租户共享宿主机上运行或自动审查外部不可信仓库，请在容器或独立 VM 内运行 Mangosteen。
