# 执行权限与沙箱（本地高信任控制面）

Mangosteen 默认定位为**个人/可信内网本地开发机控制面**：

- **默认（本地高信任模式）**：普通对话（`Auto`）、Checks、沙箱预览和内置终端**不套外层 OS 沙箱（`bwrap` / `sandbox-exec`）**，保留完整宿主工具链与环境变量（仅黑名单剥离 Mangosteen Hub 自身内部控制密钥）。Worktree 提供 Git 分支与工作目录隔离，不限制本地工具链缓存、私有包认证、认证代理或 MCP 生态。
- **Plan 模式**：业务源码与 Git 元数据只读。Codex 在同线程内通过 per-turn 原生 `readOnly` 沙箱执行（支持与 `Auto` 热切不重启进程）；ACP / AGY 切换至原生 `plan` 模式并通过 `approval_policy` 拒绝源码写入，同时以轻量只读命令前缀白名单作为默认本地高信任模式下的软约束（如需内核级强制只读隔离，请开启 `MANGOSTEEN_UNTRUSTED_SANDBOX=1`）。Plan 轮产出的结构化 Markdown 方案由 Hub 自动落盘至任务目录 `plan.md`。
- **代码审查（`/review`）**：Codex 使用原生 `readOnly`（无网）沙箱；ACP / AGY 使用只读模式与轻量只读命令前缀白名单软约束（强隔离请开启 `MANGOSTEEN_UNTRUSTED_SANDBOX=1`）。
- **可选不可信强隔离模式（`MANGOSTEEN_UNTRUSTED_SANDBOX=1`）**：仅当部署于共享宿主机或处理外部不可信仓库时显式开启，重新启用外层 `bwrap`/`sandbox-exec`、严格环境变量白名单、`systemd-run` 资源限额与 `git push` 审批拦截。

| 操作 | 默认本地高信任模式 | `MANGOSTEEN_UNTRUSTED_SANDBOX=1` |
|---|---|---|
| 普通对话（`Auto`） | Full Access；不套外层 OS 沙箱；最小黑名单环境变量 | 外层写限定 OS 沙箱 + 严格环境变量白名单 |
| `Plan` | Codex 原生 per-turn `readOnly` / ACP 原生 `plan` 模式；Hub 自动持久化 `plan.md` | 叠加外层只读 OS 沙箱（锁死 `task.json`） |
| `/review` / 交付总结 | Codex 原生 `readOnly` / ACP 只读模式与只读命令白名单 | 非原生沙箱叠加外层只读 OS 沙箱 |
| Checks / Preview | 宿主 `bash -lc` 直接执行，保留本地工具链与缓存 | 叠加外层写限定 OS 沙箱 + 资源限额 |

> 安全提示：在默认本地高信任模式下，本机进程共享同一操作系统用户权限（`~/.mangosteen-hub/` 下凭证文件采用 `0600` 权限且不经环境变量注入子进程）。若开启局域网访问或经飞书远程审查外部不可信仓库，请评估宿主机信任边界或启用 `MANGOSTEEN_UNTRUSTED_SANDBOX=1` / 容器隔离。
