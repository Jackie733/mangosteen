# 领域模型与存储契约规范

> 本文定义 Mangosteen 的磁盘存储格式、核心领域不变量与统一 API 契约。磁盘文件内部的 `schemaVersion` 字段为底层存储格式校验号，与产品发布版本号解耦。

---

## 1. 存储结构

### 1.1 仓库内项目存储（`<projectRoot>/.mangosteen/`）

项目任务统一持久化在 `.mangosteen/tasks/` 下：

```text
.mangosteen/
├── project.json                  # schemaVersion: 7（checks、worktree、github）
└── tasks/
    ├── index.json                # 轻量任务索引缓存（缺失/损坏时可由各 task.json 自动重建）
    └── task-<id>/
        ├── task.json             # schemaVersion: 7 完整任务状态（含 messages、queuedTurns、runs、providerSessions 四水印游标、compactedUpToMessageId/compactedFiles、latestChecks、latestReview、delivery）
        ├── plan.md               # 可选：按需生成的自由 Markdown 方案文档（≤120 行且 ≤4000 字符内联，超出注入大纲与路径指针）
        ├── handoff.md            # 常活跨模型交接档案（≤48KB 写入上限 / ≤128KB 校验上限，每轮成功结束与 /compact 后刷新）
        ├── attachments/          # 附件二进制（含 >32KB 大粘贴自动转存文本附件）
        ├── checks/               # Checks 原始输出日志（check-*.log）
        └── runs/                 # Agent 运行日志与结构化 Trace（run-*.log / .events.jsonl / .context.json）
```

项目配置不再保存模型路由与自动检查开关（旧版 `project.json` 中的 `routing`、`automation` 及 `checks.commands[*].runOnAutoCheck` 字段在读取时宽容忽略，再次保存时自动清理）。历史任务的档位与 `heal` 运行记录仍可读取，对话、手动代码审查和交付总结均按用户执行时选择的模型或最近一次对话运行决定；新任务、手动审查与交付总结各自记住该项目上次显式选择的模型（仅存于浏览器 `localStorage`，不写入项目配置）。

每个任务的 `plan.md` 是当前可编辑文档。历史回复正文保存在 `task.json` 的 `messages` 中，文件更新或缺失均不改写正文。客户端只把当前文档的快捷入口关联到最近一次未撤销的 Plan 轮次，旧回复不指向新版本。

### 1.2 全局 Hub 存储（`~/.mangosteen-hub/`）

- `hub.json`：本地项目注册表、全局输出语言、CLI/模型可见性、远端 Webhook 通知配置与远程终端开关（`terminal.allowRemote`，默认 `false`）；
- `acp.json`：可选自定义 ACP stdio Agent 列表（权限 `0600`，全文件 fail-closed 严格校验，映射至单一 `"acp"` Harness 与 `<agentId>/<model>` 模型标识）；
- `daemon.json` / `service.json` / `hub.log`：守护进程与用户级服务元数据（启动时检测残余死 PID 自动记录 `unclean_shutdown`，支持 `mgs diagnose --bundle` 离线脱敏导出）；
- `worktrees/<projHash>/<taskId>/`：隔离 Git Worktree 沙箱目录；
- `uploads/<attId>/`：附件暂存区（TTL 24h）；
- `telemetry/`：模型耗时、限流冷却与执行统计账本。

---

## 2. 核心领域不变量

1. **原子写入与单写者锁**：所有 JSON/Markdown 写入经由临时文件 `fsync` + `rename` 原子落盘；项目级写入受 `.lock` 互斥锁保护，并强制校验单调递增 `revision`（CAS 乐观锁）。
2. **极简 2 态持久 + 实时派生状态**：
   - 持久态仅 `open | closed`；
   - 展示态实时派生为 `needs_attention | running | checks_failed | review_concern | ready_to_deliver | idle | closed`。
3. **路径与权限安全**：严禁路径穿越或追踪越界符号链接；`Plan` 模式与 `Review` 模式通过原生只读沙箱 / 原生 `plan` 模式与同步权限策略阻止修改业务源码，`plan.md` 由 Hub 在 Plan 轮完成后自动落盘。
4. **Worktree 安全保护**：非 `force` 清理绝不静默丢弃含未提交改动或独有提交的 Worktree；合入主干前强制校验主仓无脏改动，遇冲突自动中止。
5. **跨 Harness 统一指令**：核心指令 `/plan`、`/review`、`/check`、`/compact` 与仓库 `SKILL.md` 均由 Mangosteen 统一解析调度，不依赖单家 CLI 私有斜杠语法。
6. **无 MCP Server**：Mangosteen 不暴露 MCP Server 边界，统一由 Hub 执行器主动驱动各 Coding Agent CLI。

## 3. 失败审查的恢复契约

本地项目接口 `POST /api/tasks/:id/retry` 仅接受 `runId`、正整数 `revision`、`idempotencyKey` 和可选的 `target`（`harness`、`model`、可选 `reasoningEffort`）。省略目标时沿用原运行模型。禁止提交动作、提示、权限和目录。公网询问入口不开放此接口。

- 仅处理本任务最近一次非总结运行，且须为未回退的失败 `slash_review`。任务须处于打开且空闲状态。成功返回 `{ runId }`，表示本次尝试的运行标识。
- 任务内同键同参数合并，已受理请求先查回执再校验版本。相同来源换键不得重复启动。非法字段返回 400，目标不可用或隔离降级返回 403，版本过期、来源不明、键冲突或任务忙返回 409。
- `AgentRunRecord.reviewInput` 保存原消息 ID、内容指纹、Diff 基线、上游 tip 和原生只读能力。`reviewRetry` 保存 `retryOfRunId`、幂等键及规范请求摘要，与已有握手重试的 `parentRunId` 独立。回执随运行记录保留，超出历史窗口后拒绝重放。
- 两个字段均为可选，沿用现有磁盘格式。旧任务可读，缺证据时重新发起审查。回退版本前等待运行结束，同步回退 Web 与 Hub，避免旧 Web 用普通消息恢复审查。

## 4. 模型恢复与交接

- `TaskDetail.recoveryTarget` 由执行节点在读取失败任务时计算。空值表示没有合格建议，字段缺失时客户端不推测候选。该字段不落盘，也不授予执行权限。启动前仍检查目录、可见性和所需的只读能力。
- `ProviderSessionCursor.reuseKey` 为可选的 SHA-256 指纹，磁盘版本不变。只存摘要，缺失或不匹配时不恢复旧游标，格式损坏时按现有记录校验规则报错。原生压缩另需匹配线程。只读与写入进程分池。
- 交接按用户消息 ID 引用来源，保留压缩边界前最后两条更正和最近四条用户补充并去重。历史材料经脱敏后进入提示，本轮请求不静默截断。此策略依赖有限的消息窗口，不能保证无限轮次后仍保留每个决定。
- 回退前暂停派发，等待运行结束。对需要隔断旧游标的任务执行带焦点的 `/compact`，确认本地摘要已写入并清空原生游标，停止 Hub 释放进程，再同步回退 Hub 与 Web。旧版本无法验证新指纹。
